import type {
  CameraBufferRecordingOptions,
  CameraRecordingDelegate,
  CameraRecordingEnd,
  CameraRecordingOutcome,
  CameraRecordingStart,
} from '../../controller/index.js'
import type { BufferedSample, BufferPlace, BufferWalk, TierBuffer } from '../buffer/CameraBuffer.js'
import type { TierKeeper } from '../buffer/TierKeeper.js'
import type { CameraReporter } from '../diagnostics/CameraReporter.js'
import type { CameraProblem } from '../diagnostics/problems.js'
import type { Mp4StreamAudioTrack, Mp4StreamTrack, Mp4StreamTracks, Mp4StreamVideoTrack } from '../mp4/Mp4StreamReader.js'
import type { SegmentSample } from '../mp4/mp4Writer.js'
import type { OperatingModePolicy } from '../OperatingModePolicy.js'
import type { RecordingPacket } from '../RecordingManagement.js'
import type { ValidatedVideoSensors } from '../StreamingOptions.js'
import type { TierTable } from '../TierTable.js'

import { Buffer } from 'node:buffer'

import { HDSProtocolError, HDSProtocolSpecificErrorReason } from '../../datastream/DataStreamServer.js'
import { counted } from '../../util/counted.js'
import { longestReach, takenAt } from '../buffer/CameraBuffer.js'
import { debugChannel } from '../diagnostics/debugChannels.js'
import { readSampleEntryBoxes } from '../mp4/mp4Boxes.js'
import { segmentLength, writeKeyframeInitializationSegment, writeSegment } from '../mp4/mp4Writer.js'
import { decodable } from '../rtp/FrameCutter.js'
import { DELEGATE_CALL_TIMEOUT } from '../session/settleWithin.js'
import { OPUS_TICKS_PER_MILLISECOND, readOpusVoice } from '../webrtc/voice/opusVoice.js'

const BUFFER_RECORDER_DEBUG = debugChannel('HAP-NodeJS:Camera:BufferRecorder')

// The prebuffer a camera records with unless its plugin gives another, and the longest it may give, in milliseconds.
const DEFAULT_PREBUFFER = 5000
const LONGEST_PREBUFFER = 30 * 1000

/* A segment's target length in microseconds of the stream's times, and the cap on its moof and mdat: the most an uploaded segment is known to be taken at,
 * which this testing shows is 10 MB, read as 10,000,000 octets.
 */
const SEGMENT_TARGET = 4 * 1000000
const SEGMENT_CAP = 10000000

// How far the stream's picture runs past a segment's closing keyframe before the segment stops waiting for its sound, in microseconds of the stream's
// times: half a second, which waits out a sound that arrives frames behind its picture. A segment leaves only at a fragment's end, which means one whose
// sound has stopped leaves at the first fragment's end at or past this.
const SOUND_WAIT = 1000000 / 2

// The codec box of each medium's sample entry, which a description is compared by.
const CODEC_BOXES = { audio: 'dOps', video: 'hvcC' } as const

// Opus's clock of 48 kHz, the units the voice reader states a packet's duration in.
const OPUS_RATE = OPUS_TICKS_PER_MILLISECOND * 1000

/**
 * Validates a camera's recording from its camera buffer and settles its mode and prebuffer, the prebuffered mode where the option names none, its prebuffer
 * at its default where it gives none and the on-demand mode's at 0, beside the recorded sensor and tier the options boundary settled and the plugin's
 * shouldRecord.
 * @param options - The block's recording option, absent when the block gives none.
 * @param recorded - The recorded sensor in lowercase and its recorded tier, as the options boundary settled them.
 * @returns The mode, the prebuffer, the recorded sensor in lowercase, the recorded tier and the shouldRecord the option gives, if any.
 * @throws TypeError for a mode that is neither `'prebuffered'` nor `'onDemand'`, a prebuffer beside the mode `'onDemand'`, a prebuffer of 0, one that is
 * not a whole number from 1 to 30000, and for a shouldRecord that is not a function.
 */
export function validateBufferRecordingOptions(options: CameraBufferRecordingOptions = {}, recorded: ValidatedVideoSensors['recorded']): BufferRecording {
  // An untyped caller can give any member beside any mode, which is why the option is read as one shape: a prebuffer beside the mode 'onDemand' cannot be
  // typed, and is refused here as every optional member reads, by whether it is given at all.
  const { mode = 'prebuffered', prebuffer, shouldRecord }: {
    readonly mode?: unknown
    readonly prebuffer?: number
    readonly shouldRecord?: (start: CameraRecordingStart) => boolean
  } = options

  if ((mode !== 'prebuffered') && (mode !== 'onDemand')) {
    throw new TypeError(`The mode of the camera capabilities block's recording option, ${String(mode)}, is neither 'prebuffered' nor 'onDemand'.`)
  }

  if ((mode === 'onDemand') && (prebuffer !== undefined)) {
    throw new TypeError('The recording option of the camera capabilities block states a prebuffer beside the mode \'onDemand\', which keeps none.')
  }

  if (prebuffer === 0) {
    throw new TypeError('The prebuffer of the camera capabilities block\'s recording option is 0, but a prebuffered recording reaches back at least 1 '
      + 'millisecond: a camera that keeps no prebuffer states the mode \'onDemand\'.')
  }

  const settled = (mode === 'onDemand')
    ? 0
    : (prebuffer === undefined)
        ? DEFAULT_PREBUFFER
        : prebuffer

  if ((mode === 'prebuffered') && (!Number.isInteger(settled) || (settled < 1) || (settled > LONGEST_PREBUFFER))) {
    throw new TypeError(`The prebuffer of the camera capabilities block's recording option, ${String(prebuffer)}, is not a whole number of milliseconds from 1 `
      + `to ${LONGEST_PREBUFFER}.`)
  }

  if ((shouldRecord !== undefined) && (typeof shouldRecord !== 'function')) {
    throw new TypeError('The recording option of the camera capabilities block has a shouldRecord that is not a function.')
  }

  return {
    mode,
    prebuffer: settled,
    sensorUUID: recorded.sensorUUID,
    shouldRecord,
    tierId: recorded.tierId,
  }
}

/**
 * What a camera's recorder is made with, at the camera controller, its composition root: the callbacks of its recording events, the keeper that holds
 * the recorded tier, the mode, the reader of Motion Detected, the policy whose recording state and in-service fact drive the keeper's recording reason,
 * the recorded tier and its prebuffer, the camera's reporter, the plugin's shouldRecord, and the lookup the sensor's tier table, which holds the recorded
 * tier's buffer, is reached through, since the tables are built after the recorder.
 */
export interface BufferRecorderOptions {
  /**
   * Tells of a recording's end, as it is decided.
   */
  readonly ended: (end: CameraRecordingEnd) => void
  /**
   * The keeper of the recorded tier, the tier's one keeper whatever other reason holds it.
   */
  readonly keeper: TierKeeper
  /**
   * How the recorded tier's stream is supplied: in the prebuffered mode the keeper holds the tier while the user's switch allows recording and the camera
   * is in service, and in the on-demand mode a hub's open raises the hold, which stands while a recording is open or Motion Detected reads raised.
   */
  readonly mode: NonNullable<CameraBufferRecordingOptions['mode']>
  /**
   * Reads whether Motion Detected reads raised, not raised on a camera without the library's motion sensor, which the on-demand mode's hold reads as a
   * recording ends.
   */
  readonly motion: () => boolean
  /**
   * The camera's operating-mode policy, whose recording state and in-service fact the keeper's recording reason follows, and whose in-service fact and
   * Recording Audio Active an open reads.
   */
  readonly policy: OperatingModePolicy
  /**
   * How far back each recording reaches, in milliseconds, 0 in the on-demand mode.
   */
  readonly prebuffer: number
  /**
   * The camera's reporter, through which the recorder raises the problems of the recorded tier on the camera's channel.
   */
  readonly reporter: CameraReporter
  /**
   * The video sensor recorded, in lowercase.
   */
  readonly sensorUUID: string
  /**
   * The plugin's answer to whether a hub's recording opens, asked with the start the recorder would tell of before the open is answered, once the camera
   * is in service and, in the prebuffered mode, the recorded tier's buffer is ready. A recording whose call stopped the recorder, the camera leaving
   * service even for a moment, recording turned off, the camera switched off or manually disabled, or the camera reset or removed, is refused whatever
   * the answer. Absent, every such recording opens.
   */
  readonly shouldRecord?: (start: CameraRecordingStart) => boolean
  /**
   * Tells of a recording the recorder begins to serve.
   */
  readonly started: (start: CameraRecordingStart) => void
  /**
   * The video tier recorded.
   */
  readonly tierId: number
  /**
   * Finds a sensor's tier table.
   */
  readonly tierTable: (sensorUUID: string) => TierTable | undefined
}

/**
 * A camera's recording from its camera buffer as its constructor settles it: the mode, the prebuffer, 0 in the on-demand mode, the recorded sensor in
 * lowercase, the recorded tier and the plugin's shouldRecord.
 */
export type BufferRecording = Pick<BufferRecorderOptions, 'mode' | 'prebuffer' | 'sensorUUID' | 'shouldRecord' | 'tierId'>

/**
 * A packet the recorder yields: a recording packet, and for a media segment the wall clock its first picture was taken at, which the recording's
 * producer reference time box is anchored at. The initialization segment and the end marker carry none.
 */
export interface RecorderPacket extends RecordingPacket {
  /**
   * The wall clock the segment's first picture was taken at, in whole milliseconds since the Unix epoch.
   */
  readonly wallClock?: number
}

/**
 * The recorder's answer to a hub's recording open, decided once before the recording management answers the open: a refusal, carrying the reason the
 * open's answer names, or an admission, carrying the function that serves the recording from what the decision read, called once the open is answered
 * with the stream's signal, which a close aborts, and the route of the hub's own close of that stream, which hands the recorder the reason the hub named.
 */
export type RecordingAdmission = {
  readonly admitted: false
  readonly reason: HDSProtocolSpecificErrorReason
} | {
  readonly admitted: true
  readonly hubClosed: (reason: HDSProtocolSpecificErrorReason | undefined) => void
  readonly serve: (signal?: AbortSignal) => AsyncIterable<RecorderPacket>
}

// The one refusal the recorder gives, as busy, whatever it declined the open for.
const REFUSED: RecordingAdmission = { admitted: false, reason: HDSProtocolSpecificErrorReason.BUSY }

// The cause a recording-declined problem names and the one a recording-timed-out problem names, as their arms of the problem state them.
type DeclinedCause = Extract<CameraProblem, { readonly kind: 'recording-declined' }>['cause']
type TimedOutCause = Extract<CameraProblem, { readonly kind: 'recording-timed-out' }>['cause']

/* What an admission read, which the admitted recording opens on: the recorded tier's buffer and the start the recording events carry, and in the
 * prebuffered mode the keyframe at the buffer's head with its picture's description. The on-demand mode reads neither: its recording reads the buffer as
 * it is served, opening at once on a ready buffer and otherwise at the stream's first decodable keyframe.
 */
interface AdmittedRecording {
  readonly opening?: { readonly head: BufferedSample, readonly video: Mp4StreamVideoTrack }
  readonly start: CameraRecordingStart
  readonly tier: TierBuffer
}

// What an open recording reaches in its recorder: the problem of a segment that reached the cap, and its own end.
interface RecordingRoutes {
  readonly capped: () => void
  readonly end: (outcome: CameraRecordingOutcome) => void
}

// One segment as an open recording cuts it: its pictures from its opening keyframe and the duration it writes for each, its sound, the keyframe the next
// segment opens on, absent for a segment closed as it stands, whether it reached the cap, and for a segment closed as it stands the end of its sound on
// the stream's sound ticks, which its last sound ends no later than.
interface Segment {
  readonly pictures: readonly BufferedSample[]
  readonly durations: readonly number[]
  readonly sounds: readonly BufferedSample[]
  readonly next?: BufferedSample
  readonly overCap: boolean
  readonly end?: bigint
}

// The end of a recording the recorder ends itself once it has sent a media segment: one zero octet marked last, which ends the stream after the segments
// a hub took.
function endMarker(): RecordingPacket {
  return {
    data: Buffer.alloc(1),
    isLast: true,
  }
}

// A close's outcome by its reason: a normal close ended the recording, one as not allowed cancelled it, and any other reason, or the connection's close,
// failed it.
function outcomeOf(reason: HDSProtocolSpecificErrorReason | undefined): CameraRecordingOutcome {
  switch (reason) {
    case HDSProtocolSpecificErrorReason.NORMAL:
      return 'ended'

    case HDSProtocolSpecificErrorReason.NOT_ALLOWED:
      return 'cancelled'

    default:
      return 'failed'
  }
}

// A track's codec box, its hvcC or its dOps, or undefined for an entry that holds none.
function codecBoxOf(track: Mp4StreamTrack): Buffer | undefined {
  const found = readSampleEntryBoxes(track.sampleEntry, track.medium).find(({ type }) => type === CODEC_BOXES[track.medium])

  return found && track.sampleEntry.subarray(found.start, found.end)
}

// Whether a new description of a track a recording carries matches the one it opened with: the same timescale and codec box, and for a picture the same
// size. The timescale counts because the recording's initialization segment states the one it opened with, and each later sample's times are written in
// the ticks of the track the sample came from.
function matches(carried: Mp4StreamTrack, track: Mp4StreamTrack | undefined): boolean {
  if ((track === undefined) || (carried.timescale !== track.timescale)) {
    return false
  }

  if ((carried.medium === 'video') && (track.medium === 'video') && ((carried.width !== track.width) || (carried.height !== track.height))) {
    return false
  }

  const [left, right] = [
    codecBoxOf(carried),
    codecBoxOf(track),
  ]

  return (left === undefined)
    ? right === undefined
    : (right !== undefined) && left.equals(right)
}

// What a recording opened on, set once at its opening: its picture's description, its sound, absent for a recording without sound, and the longest a
// segment closed as it stands spans, in the picture's ticks rounded down: the camera buffer's longest reach at the recording's prebuffer.
interface OpenedTracks {
  readonly audio?: Mp4StreamAudioTrack
  readonly longest: bigint
  readonly video: Mp4StreamVideoTrack
}

/* One recording the recorder serves, from a hub's open to its end, and its place in the recorded tier's buffer, held at the keyframe its segment in
 * progress opens on.
 *
 * A recording opens at a keyframe its initialization segment is written from: at the buffer's head as it is served, or in the on-demand mode on a buffer
 * not yet ready, at the first keyframe the buffer opens on while it is ready, a keyframe whose units and description hold HEVC's parameter sets. Until
 * then it waits: its place holds no keyframe, a new description is its first and ends nothing, a keyframe a decoder cannot read is passed over, and its
 * length reads 0. A recording its serve leaves waiting holds the failsafe, one timer that ends it as failed `DELEGATE_CALL_TIMEOUT` after the hub's open
 * whatever its stream does, cleared at its opening and at its finish, which every end of a recording passes through.
 *
 * It cuts each segment at a keyframe, from the place on: at the first keyframe at or past the segment target from the opening one, or earlier at the last
 * keyframe once the segment would reach the cap, and a stretch between two keyframes that alone reaches the cap at the keyframe that closes it, with one
 * `segment-over-cap` problem. A segment leaves once the fragment holding its closing keyframe has ended and its sound is whole, at the open where the buffer holds it
 * so already and at a fragment's end after that: every sound timed inside it has arrived, or the newest picture stands `SOUND_WAIT` past its closing keyframe or
 * within `SOUND_WAIT` of the recording's longest reach, and a recording without sound waits for none. The sound a later fragment brings for a segment goes with it,
 * and a stream whose sound has stopped holds its segment back no further than the bound. The reach is read at each picture as well as at a fragment's end,
 * which keeps a held place out of the buffer's trim whatever a fragment's length. An end that drops the segment in progress drops a held segment with it,
 * and one that closes the segment in progress as it stands closes a held segment with what follows it. Each segment's sound is the sound timed from its opening
 * keyframe up to its closing one. Sound timed inside a segment already sent is dropped. The picture's decode times start at zero and run on by each sample's duration,
 * across a discontinuity and a short gap alike, which reads as the duration of the picture before it, and each segment's sound is placed against its
 * opening keyframe on the stream's own times. An unsettled sound lasts as long as its own packet says: the next segment's first sound stands where it ends
 * whatever the stream stated for it, and a run's lone sound whose length nothing tells, with no sound sent before it, is not written. Each track's decode
 * times on the recording rise as the stream's own do, which the stream reader holds within a run, and across a run's end.
 *
 * The end of a run closes the segment in progress as it stands, and so does an end the stream caused before the recording ends: the camera's source
 * stated away, a long gap or a new description that does not match. The segment's sound ends at the least decode time the next run's first sound can take
 * on the recording, the picture's end on the sound's timescale: a sound standing there or after is left out, and the last sound carried ends no later,
 * since no later sample of the run follows it. Such a segment spans no more than the camera buffer's longest reach at the recording's prebuffer, which a
 * segment cut at a keyframe keeps within already, the buffer dropping a keyframe its newest picture reaches back past: its newest picture's stand-in is
 * cut to the time that reach leaves it, and a newest picture it leaves none is left out and counted as dropped. A segment under the reach is written as
 * it stands. A segment whose pictures span no time, a run's lone picture of no length before any picture's length is known, is not sent, and the next
 * run's first picture takes the decode time it would have held. After a run's end the recording carries on from the next keyframe the buffer keeps, the
 * lead-up a restart brings included, which means a clip can repeat video the restart hands over again and loses none, the repeat standing in the clip's
 * time like any other video. Its packets wait in a queue its iterable reads, the initialization segment first, each segment's packet carrying the wall
 * clock its first picture was taken at. An end the recorder makes itself ends its iterable with the end marker once a media segment has gone, and before
 * any, the recording waiting or opened on its initialization segment alone, with a throw naming the close's reason, which the recording stream turns into
 * a close to the hub.
 */
class OpenRecording implements BufferPlace {
  keyframe?: BufferedSample
  readonly streamId: number
  // The media segments sent, which the recording's end reports.
  segments = 0
  private readonly buffer: TierBuffer
  // Whether the recording carries the stream's sound, as Recording Audio Active read at the hub's open.
  private readonly sound: boolean
  private readonly prebuffer: number
  // What the recording opened on, absent while it waits.
  private opened?: OpenedTracks
  private readonly routes: RecordingRoutes
  private readonly queue: RecorderPacket[] = []
  // How the recording's iterable ends once its queue is read: with the end marker, with a throw of the close's reason, or with nothing more.
  private finished?: { readonly close?: HDSProtocolSpecificErrorReason, readonly marked: boolean }
  // The failsafe's timer, which ends a recording still waiting for its first keyframe, absent where the recording's serve armed none.
  private failsafe?: ReturnType<typeof setTimeout>
  // Resolves the wait of the recording's iterable for its next packet.
  private wake?: () => void
  // The decode time the stream's own times give the next picture the recording sends, in the picture's timescale, from zero at the recording's first.
  private pictureTime = 0n
  private sequenceNumber = 1
  // The durations a sample with none takes: the last its track sent, a sound's own before a segment's end bounds it.
  private pictureDuration = 0
  private soundDuration = 0
  // The stream's time in microseconds the last segment sent closed at, before which sound arriving later is dropped, and the samples the recording dropped.
  private sentUpTo?: number
  private droppedSamples = 0
  // Whether the recording's stream has handed it a picture since it took its place at the hub's open, which a hub's TIMEOUT close reads.
  private pictured = false

  // Makes a recording that waits until it opens, its place not yet taken.
  constructor(buffer: TierBuffer, { prebuffer, routes, sound, streamId }: {
    readonly prebuffer: number
    readonly routes: RecordingRoutes
    readonly sound: boolean
    readonly streamId: number
  }) {
    this.buffer = buffer
    this.prebuffer = prebuffer
    this.routes = routes
    this.sound = sound
    this.streamId = streamId
  }

  /* Opens the recording at a keyframe the buffer opens on, its initialization segment queued first and written from that keyframe, which carries the
   * parameter sets of a stream whose header holds none, as the buffer's readiness found in its head. The recording carries the stream's sound where
   * Recording Audio Active read on at the open and the stream describes a sound track.
   */
  open(head: BufferedSample, video: Mp4StreamVideoTrack): void {
    // The one place a waiting recording stops waiting, which is why the failsafe is cleared here: its fire carries no check of its own, and a timer left
    // standing would end a recording that has opened.
    clearTimeout(this.failsafe)

    const audio = this.sound
      ? this.buffer.tracks?.audio
      : undefined

    this.opened = {
      audio,
      longest: BigInt(longestReach(this.prebuffer)) * BigInt(video.timescale) / 1000n,
      video,
    }
    this.keyframe = head
    this.queue.push({
      data: writeKeyframeInitializationSegment({ audio, keyframe: head.data, video }),
      isLast: false,
    })
    this.wake?.()
  }

  // Sends the segments the buffer already holds whole, once the recording has begun.
  begin(): void {
    this.cut()
  }

  /* Arms the failsafe of a recording its serve leaves waiting, on one unreferenced timer: the start the open asked for is cut at the same delegate bound
   * from its call, imported and never copied, and a recording still waiting then has its fire take the recording's own route to the recorder's one end,
   * closed to the hub with a reason, since no media segment has left.
   */
  armFailsafe(): void {
    this.failsafe = setTimeout(() => this.routes.end('failed'), DELEGATE_CALL_TIMEOUT).unref()
  }

  // Whether the recording still waits for the keyframe it opens on.
  get waiting(): boolean {
    return this.opened === undefined
  }

  /* What a hub's TIMEOUT close had not received of the recording: no media segment from one that opened, no keyframe a decoder can read from one still
   * waiting whose stream handed it a picture, and no picture from one still waiting whose stream handed it none. A recording that sent a media segment
   * names nothing, since the library cannot tell why the hub gave up.
   */
  get timeoutCause(): TimedOutCause {
    if (this.segments > 0) {
      return undefined
    }

    if (!this.waiting) {
      return 'no-segment'
    }

    return this.pictured
      ? 'no-keyframe'
      : 'no-picture'
  }

  // The samples the recording dropped, which its end reports.
  get dropped(): number {
    return this.droppedSamples
  }

  // The length in seconds of the media segments the recording counts, which its end reports: the durations of their pictures summed over the picture's
  // timescale, media time and never the wall time the recording stayed open, 0 for a recording that never opened.
  get seconds(): number {
    return (this.opened === undefined)
      ? 0
      : Number(this.pictureTime) / this.opened.video.timescale
  }

  /* A recording holding no keyframe takes its place at the first the buffer keeps: a waiting recording opens there where the buffer is ready, a keyframe
   * a decoder cannot read passed over, its lead-up's first where the stream brings one, and an opened one carries on there after a run's end, the
   * lead-up a restart brings included. A clip can therefore repeat video the restart hands over again, and it loses none: the repeat stands in the clip's
   * time like any other video. Sound timed inside a segment already sent is counted as dropped.
   */
  taken(sample: BufferedSample): void {
    if (sample.track.medium === 'video') {
      this.pictured = true

      if ((this.keyframe === undefined) && (sample === this.buffer.head)) {
        const video = this.buffer.tracks?.video

        if (this.opened !== undefined) {
          this.keyframe = sample
        } else if (this.buffer.ready && (video !== undefined)) {
          this.open(sample, video)
        }
      }

      // A place this picture brings within `SOUND_WAIT` of the reach sends what it can at this picture, with no wait for the fragment's end: the pictures
      // still to come in a fragment seconds long would otherwise carry a segment held for its sound into the buffer's trim, which ends the recording.
      if ((this.keyframe !== undefined) && this.pressed(this.keyframe, sample)) {
        this.cut()
      }

      return
    }

    if ((this.opened?.audio !== undefined) && (this.sentUpTo !== undefined) && (sample.time < this.sentUpTo)) {
      this.droppedSamples++
    }
  }

  fragmentEnd(): void {
    this.cut()
  }

  /* A new description of a track the recording carries that does not match ends the recording, since it would need a second initialization segment,
   * after the segment in progress closed as it stands, written under the description the recording opened on while the buffer still holds its run. A
   * waiting recording takes a new description as its first, and it ends nothing.
   */
  describing(tracks: Mp4StreamTracks): void {
    const { opened } = this

    if (opened === undefined) {
      return
    }

    if (!matches(opened.video, tracks.video) || ((opened.audio !== undefined) && !matches(opened.audio, tracks.audio))) {
      this.closeAsItStands()
      this.routes.end('failed')
    }
  }

  // The end of a run closes the segment in progress as it stands, and the recording waits for the next keyframe.
  ending(): void {
    this.closeAsItStands()
  }

  /* Closes the segment in progress as it stands, from the place's keyframe to the newest picture the buffer took, bounded at the longest reach, the sound
   * that would stand at or past the end of its sound dropped, which is why its last sound ends no later than its picture's end. The call does nothing for
   * a place that holds no keyframe. A segment whose pictures span no time is dropped whole, since a later run's first picture would take its picture's
   * decode time.
   */
  closeAsItStands(): void {
    const open = this.keyframe

    if (open === undefined) {
      return
    }

    const { pictures: walked, sounds } = this.stretch(open)
    const { durations, pictures } = this.standing(walked)
    const span = durations.reduce((total, duration) => total + BigInt(duration), 0n)

    if (span === 0n) {
      this.droppedSamples += walked.length + sounds.length
      this.keyframe = undefined
      this.sentUpTo = undefined
      return
    }

    const end = this.soundEnd(open, this.pictureTime + span)
    const carried = sounds.filter(({ decodeTime }) => decodeTime < end)

    this.droppedSamples += walked.length - pictures.length + sounds.length - carried.length
    this.send({
      durations,
      end,
      overCap: this.length(pictures, pictures.length, carried, carried.length) >= SEGMENT_CAP,
      pictures,
      sounds: carried,
    })
  }

  displaced(): void {
    this.routes.end('failed')
  }

  /* Ends the recording's packets after the whole segments already queued, and gives up its place in the buffer, which falls back to its span at once. An
   * end the recorder makes itself is read from what the hub has received once the end's own closing has run: after a media segment its packets end with
   * the end marker, and before any with a close naming CANCELLED for an end cancelled and UNEXPECTED_FAILURE for any other, since a hub leaves a stream
   * open that brings the end marker alone, and the close frees it at once.
   */
  finish(outcome: CameraRecordingOutcome, marked: boolean): void {
    const sent = this.segments > 0

    this.finished = {
      close: marked && !sent
        ? (outcome === 'cancelled')
            ? HDSProtocolSpecificErrorReason.CANCELLED
            : HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE
        : undefined,
      marked: marked && sent,
    }
    // Every end of a recording passes here, which is why this one clear leaves no end with the failsafe standing.
    clearTimeout(this.failsafe)
    this.keyframe = undefined
    this.buffer.givePlaceUp(this)
    this.wake?.()
  }

  /**
   * The recording's packets as the recording management reads them: each queued packet in turn, waiting for the next until the recording finishes or its
   * stream's signal aborts. A close never waits on the next segment.
   * @param signal - The stream's signal, which a close aborts.
   * @yields Each packet.
   * @throws HDSProtocolError naming the close's reason, once the queue is read, for an end the recorder made before any media segment went.
   */
  async* packets(signal?: AbortSignal): AsyncGenerator<RecorderPacket> {
    signal?.addEventListener('abort', () => this.wake?.(), { once: true })

    for (;;) {
      if (signal?.aborted === true) {
        return
      }

      const packet = this.queue.shift()

      if (packet !== undefined) {
        yield packet
        continue
      }

      if (this.finished !== undefined) {
        const { close, marked } = this.finished

        if (close !== undefined) {
          throw new HDSProtocolError(close)
        }

        if (marked) {
          yield endMarker()
        }

        return
      }

      await new Promise<void>((resolve) => {
        this.wake = resolve
      })
      this.wake = undefined
    }
  }

  // What the recording opened on, which every step that cuts, closes or sends a segment reads: those steps start from the keyframe the place holds, and a
  // place holds one only once its recording has opened.
  private get tracks(): OpenedTracks {
    return this.opened!
  }

  // Sends each segment the buffer holds whole from the place on.
  private cut(): void {
    for (let segment = this.closing(); segment !== undefined; segment = this.closing()) {
      this.send(segment)
    }
  }

  /* The segment the place opens that can leave now, if one can: closed at the first keyframe at or past the target, or at the last keyframe before the
   * segment would reach the cap, or, for a stretch that alone reaches the cap, at the keyframe that closes it. A segment whose closing keyframe arrived in a
   * fragment that has not ended waits for that fragment's end, and then for its sound: it leaves at the first fragment's end that finds every sound timed
   * inside it arrived, or the newest picture standing `SOUND_WAIT` past its closing keyframe, which bounds the wait of a stream whose sound has stopped,
   * or within `SOUND_WAIT` of the recording's longest reach, which `taken` reads at each picture too. The call keeps no state and arms no timer, reading
   * the buffer's walk again each time, which is why a held segment whose late sound takes it to the cap is cut by the cap's own rule at the next call. An
   * end that drops the segment in progress drops a held segment with it, and one that closes it as it stands closes a held segment with what follows it.
   */
  private closing(): Segment | undefined {
    const open = this.keyframe

    if (open === undefined) {
      return undefined
    }

    const { pictures, sounds } = this.stretch(open)
    const { fragments } = this.buffer
    let last: number | undefined
    let sounded = 0

    for (let index = 1; index < pictures.length; index++) {
      const keyframe = pictures[index]

      if (!keyframe.sync) {
        continue
      }

      while ((sounded < sounds.length) && (sounds[sounded].time < keyframe.time)) {
        sounded++
      }

      if ((last !== undefined) && (this.length(pictures, index, sounds, sounded) >= SEGMENT_CAP)) {
        return this.segment(pictures, sounds, last, false)
      }

      if (keyframe.fragment >= fragments) {
        return undefined
      }

      if ((last === undefined) && (this.length(pictures, index, sounds, sounded) >= SEGMENT_CAP)) {
        return this.segment(pictures, sounds, index, true)
      }

      if (keyframe.time - open.time >= SEGMENT_TARGET) {
        return this.segment(pictures, sounds, index, false)
      }

      last = index
    }

    // A segment that would reach the cap before its next keyframe arrives closes at its last keyframe.
    return (last !== undefined) && (this.length(pictures, pictures.length, sounds, sounds.length) >= SEGMENT_CAP)
      ? this.segment(pictures, sounds, last, false)
      : undefined
  }

  // The buffer's walk from a keyframe on, which a view's opening reads too, its sound left out of a recording without sound.
  private stretch(open: BufferedSample): BufferWalk {
    const walked = this.buffer.walk(open)

    return (this.tracks.audio === undefined)
      ? { pictures: walked.pictures, sounds: [] }
      : walked
  }

  // The segment of the pictures before a closing keyframe, each at the duration the buffer settled, and the sound timed before it, once that sound is
  // whole, and none while the segment waits for it. Every cut at a keyframe returns through here, which is why one check serves each of them.
  private segment(pictures: readonly BufferedSample[], sounds: readonly BufferedSample[], close: number, overCap: boolean): Segment | undefined {
    const next = pictures[close]

    if (!this.soundWhole(pictures, sounds, next)) {
      return undefined
    }

    const cut = pictures.slice(0, close)

    return {
      durations: this.pictureDurations(cut),
      next,
      overCap,
      pictures: cut,
      sounds: sounds.filter(({ time }) => time < next.time),
    }
  }

  /* Whether the sound timed inside a segment cut at a keyframe is whole, read from the walk of its place, the segment's opening keyframe first: the
   * recording carries no sound, or the walk's newest sound is timed at or after the segment's closing keyframe, which means every sound timed before it has
   * arrived, a run's sound times rising in the order they arrive, or the walk's newest picture stands `SOUND_WAIT` or more past that keyframe, or within
   * `SOUND_WAIT` of the recording's longest reach from the opening keyframe. The bound sends the segment of a stream whose sound has stopped, or runs
   * further behind, with the sound that has arrived. The reach's clause keeps a held place out of the buffer's trim, which would end the recording:
   * `taken` reads it at each picture as well, which means a held segment leaves before pictures less than `SOUND_WAIT` apart can carry its place past
   * the reach, whatever a fragment's length.
   */
  private soundWhole(pictures: readonly BufferedSample[], sounds: readonly BufferedSample[], close: BufferedSample): boolean {
    if (this.tracks.audio === undefined) {
      return true
    }

    const [open] = pictures
    const newest = pictures.at(-1)!
    const heard = sounds.at(-1)

    return ((heard !== undefined) && (heard.time >= close.time))
      || (newest.time - close.time >= SOUND_WAIT)
      || this.pressed(open, newest)
  }

  // Whether a picture stands within `SOUND_WAIT` of the recording's longest reach from a place's keyframe, the buffer's own trim limit at the
  // recording's prebuffer: a place held past it would be lost to the trim before pictures less than `SOUND_WAIT` apart brought the next reading.
  private pressed(open: BufferedSample, newest: BufferedSample): boolean {
    return newest.time - open.time >= longestReach(this.prebuffer) * 1000 - SOUND_WAIT
  }

  /* The pictures a segment closed as it stands carries and the duration it writes for each, which its span sums: each picture from its opening keyframe
   * at the duration the recording writes for it but the newest, whose stand-in is cut to the time the longest reach leaves it past the pictures before
   * it, and which is left out where the reach leaves it none. Every picture before the newest starts within the reach as the buffer compares times, since
   * it keeps no keyframe its newest picture reaches back past.
   */
  private standing(walked: readonly BufferedSample[]): Pick<Segment, 'durations' | 'pictures'> {
    const durations = this.pictureDurations(walked)
    const newest = durations.pop()
    const left = this.tracks.longest - durations.reduce((total, duration) => total + BigInt(duration), 0n)

    if ((newest !== undefined) && (left > 0n)) {
      durations.push(Math.min(newest, Number(left)))
    }

    return {
      durations,
      pictures: walked.slice(0, durations.length),
    }
  }

  // The duration the recording writes for each picture: the one the buffer settled, or its stand-in, or for a run's lone picture that states none the last
  // its track sent.
  private pictureDurations(pictures: readonly BufferedSample[]): number[] {
    let last = this.pictureDuration

    return pictures.map(({ duration }) => {
      last = duration ?? last

      return last
    })
  }

  /* Where a segment closed as it stands ends its sound, on the stream's sound ticks, at a run's end and at an end the stream caused alike: the least
   * decode time the next run's first sound can take on the recording, read back through this segment's own anchor. The next run's sound is anchored by
   * the same division from the recording's picture time at the end of this segment, and its first sound stands at or after the keyframe its segment opens
   * on, which means it takes no decode time on the recording below that picture time on the sound's timescale, rounded down, however each anchor rounds. A close
   * that ends the recording has no next run, and the same bound ends its last sound no later than its picture's end. A recording without sound carries
   * none to end, and reads it on the picture's own timescale.
   */
  private soundEnd(open: BufferedSample, pictureEnd: bigint): bigint {
    const { timescale } = this.tracks.audio ?? this.tracks.video

    return pictureEnd * BigInt(timescale) / BigInt(this.tracks.video.timescale) - this.soundOffset(open)
  }

  // How far a segment's sound stands on the recording from its stream's own decode times, on the sound's timescale: the recording's picture time at the
  // segment's opening keyframe less that keyframe's own decode time, divided toward zero.
  private soundOffset(open: BufferedSample): bigint {
    const { timescale } = this.tracks.audio ?? this.tracks.video

    return (this.pictureTime - open.decodeTime) * BigInt(timescale) / BigInt(this.tracks.video.timescale)
  }

  /* The duration a segment writes for a sound: the one the buffer settled, the distance to its track's next decode time, or for an unsettled sound, its
   * run's newest, the duration its own packet states, converted from Opus's clock to its track's timescale. The packet is read only here, for the few
   * sounds a segment carries unsettled, and one whose duration the voice reader cannot read keeps the buffer's stand-in, or the last its track sent.
   */
  private durationOf({ data, duration = this.soundDuration, settled, track }: BufferedSample): number {
    if (!settled) {
      const stated = readOpusVoice(data).duration

      if (stated > 0) {
        return Math.round(stated * track.timescale / OPUS_RATE)
      }
    }

    return duration
  }

  // The octets of a segment's moof and mdat for the first pictures and sounds given.
  private length(pictures: readonly BufferedSample[], pictureCount: number, sounds: readonly BufferedSample[], soundCount: number): number {
    const octets = (samples: readonly BufferedSample[], count: number): number => samples.slice(0, count).reduce((total, { data }) => total + data.length, 0)

    return segmentLength([
      {
        octets: octets(pictures, pictureCount),
        samples: pictureCount,
      },
      {
        octets: octets(sounds, soundCount),
        samples: soundCount,
      },
    ])
  }

  /* Writes a segment and queues it with the wall clock its first picture was taken at: its picture from the recording's own decode time on at the
   * durations the segment carries, each sound's duration the one the buffer settled, the distance to its track's next decode time, or for a run's lone
   * sound that states none the last its track sent, and its sound placed against its opening keyframe on the stream's times, an unsettled sound lasting as
   * its packet states and the last sound of a segment closed as it stands ending no later than the segment's end. A run's lone sound whose length nothing
   * tells, neither the stream, its packet nor a sound sent before it, is dropped: every sound the recording writes lasts some time. The place moves to the
   * next segment's keyframe, or waits for the next keyframe after a segment a run's end closed as it stands, and the recording ends after a segment any
   * other end closes as it stands.
   */
  private send({ durations, end, next, overCap, pictures, sounds }: Segment): void {
    const [open] = pictures
    const pictureTime = this.pictureTime
    const offset = this.soundOffset(open)
    const timed = sounds.map(sound => ({
      own: this.durationOf(sound),
      sound,
    })).filter(({ own }) => own > 0)
    const video: SegmentSample[] = []
    const audio: SegmentSample[] = []

    for (const [index, { compositionOffset, data, sync }] of pictures.entries()) {
      video.push({
        compositionOffset,
        data,
        duration: durations[index],
        sync,
      })
    }

    this.pictureDuration = durations.at(-1)!
    this.droppedSamples += sounds.length - timed.length

    for (const [index, { own, sound }] of timed.entries()) {
      const { compositionOffset, data, decodeTime, sync } = sound

      audio.push({
        compositionOffset,
        data,
        duration: (end !== undefined) && (index === timed.length - 1)
          ? Math.min(own, Number(end - decodeTime))
          : own,
        sync,
      })
      this.soundDuration = own
    }

    this.queue.push({
      data: writeSegment({
        audio: (this.tracks.audio !== undefined) && (timed.length > 0)
          ? {
              decodeTime: timed[0].sound.decodeTime + offset,
              samples: audio,
            }
          : undefined,
        sequenceNumber: this.sequenceNumber++,
        video: { decodeTime: pictureTime, samples: video },
      }),
      isLast: false,
      wallClock: takenAt(open),
    })
    // The segment is counted and its pictures' time taken together, once it is queued: the length the end reports is that of the segments it counts.
    this.pictureTime = pictureTime + BigInt(durations.reduce((total, duration) => total + duration, 0))
    this.segments++
    this.keyframe = next
    this.sentUpTo = next?.time

    if (overCap) {
      this.routes.capped()
    }

    this.wake?.()
  }
}

/**
 * The recorder of a camera that records from its camera buffer: the recording delegate its recording management serves a hub's recording through, and the
 * driver of the recording reason of the recorded tier's keeper, which holds the tier, in the prebuffered mode while the user's switch allows recording and
 * the camera is in service, its accessory published and its source not stated away, and in the on-demand mode from a hub's open while a recording is
 * open or Motion Detected reads raised.
 *
 * In the prebuffered mode the recording reason follows the policy's `recordingInService`, recording allowed and the camera in service: read once as
 * {@link configure} subscribes it and raised when it reads true, raised at each move to true and released at each move to false, at a reset and at a
 * removal. In the on-demand mode the open the recorder serves raises it, asking for the stream at once where the keeper waits to ask again, and the
 * recorder releases it where no recording is open and Motion Detected does not read raised: in a later turn after a recording's end, and at Motion
 * Detected's fall. A move of `recordingInService` to false, a reset and a removal release it in every mode. Neither the recording state nor a
 * configuration reaches the recorder through the delegate's calls, which do nothing.
 *
 * The recorder decides a hub's open once, through {@link admit}, before the recording management answers it, and each open it declines is refused in that
 * answer as busy: no stream opens and no recording event is told. An open on a camera out of service is refused with no problem, and in the prebuffered
 * mode one on a buffer that is not ready with one `recording-declined` problem. An open the recorder would serve asks the plugin's shouldRecord, where it
 * gives one, with the start `recording-started` would carry, and one it declines is refused with no problem, as is one whose call stopped the recorder
 * whatever it answered: the camera left service, even for a moment, recording was turned off, the camera was switched off or manually disabled, or the
 * camera was reset or removed. An open it admits begins a recording once it is answered, told of through `recording-started` with that same start,
 * which yields an initialization segment of the picture and, unless Recording Audio Active reads off at the open, the sound, and then segments, those the
 * buffer holds whole at once and each later one at the end of a fragment, once the fragment holding its closing keyframe has ended and the sound timed
 * inside the segment has arrived, or its newest picture stands `SOUND_WAIT` past that keyframe, the bound on how long a stream whose sound has stopped
 * holds a segment back, or within `SOUND_WAIT` of the buffer's longest reach, read at each picture too, which keeps a held segment's place out of the
 * buffer's trim whatever a fragment's length. In the on-demand mode a recording on a buffer that is not ready waits through every failure of its stream
 * for the stream's first decodable keyframe, its lead-up's where the stream brings one, and opens on it, and the failsafe ends a recording still waiting
 * `DELEGATE_CALL_TIMEOUT` after the hub's open, whatever its stream does.
 *
 * A recording ends once, after its last whole segment, its `recording-ended` emitted as the end is decided: at the hub's acknowledgement or close, a close
 * telling the reason the hub named and a close with the reason TIMEOUT raising one `recording-timed-out` problem, and at an end the recorder makes itself,
 * at recording no longer allowed or the camera going out of service, a reset or a removal, a long gap, a change of a carried track's description, a
 * ceiling's trim past its place, a throw from its own reading of the buffer, which takes its place off, and the failsafe's end of a recording still
 * waiting. An end the recorder makes itself yields the end marker after a media segment, and before any, in every mode, a close naming a reason. An end
 * the stream caused, the camera's source stated away while recording is still allowed and the accessory published, a long gap or a change of a carried
 * track's description, comes after the segment in progress closed as it stands, as a run's end closes it, a segment held for its sound with what
 * follows it, and every other end, a hub's among them, drops that segment, a held one with it.
 */
export class BufferRecorder implements CameraRecordingDelegate, Disposable {
  private readonly options: BufferRecorderOptions
  private recording?: OpenRecording
  // Whether the plugin's shouldRecord has answered with neither true nor false, which is reported as a plugin-failure problem once for the recorder.
  private answeredOtherwise = false
  /* How many times the recorder has stopped: at each move of the policy's `recordingInService` to false, which the camera leaving service, recording
   * turned off and the camera switched off or manually disabled each make, at a reset and at a removal. An open compares its reading before the plugin's
   * call with its reading after it, within that one call alone: a stop inside the call refuses the open whatever the plugin answered, and the count is
   * never reset, since no reading outlives its call.
   */
  private stops = 0

  /**
   * Makes a recorder, which holds nothing until it is configured.
   * @param options - The recorder's options.
   */
  constructor(options: BufferRecorderOptions) {
    this.options = options
  }

  // The recorded tier as the recorder's sentences name it.
  private get tierName(): string {
    const { sensorUUID, tierId } = this.options

    return `the video tier ${tierId} of the video sensor "${sensorUUID}"`
  }

  /**
   * Subscribes the policy's `recordingInService`, which at each move to false stops the recorder and then releases the keeper's recording reason, and in
   * the prebuffered mode raises the reason at each move to true and now when the user's switch allows recording and the camera is in service already. The
   * on-demand mode raises nothing here, its hold raised by a hub's open alone. A move to false while `recordingPublished` still reads true, recording
   * allowed and the accessory published, is the camera's source stated away: the stop serves the segment in progress before the recording's end, and
   * every other move drops it. The reason is released only where the camera still reads out of service once the stop returns, since a listener of the
   * recording's end may state the source available again or turn recording on inside its call, which raises the reason while the stop runs.
   */
  configure(): void {
    const { keeper, mode, policy } = this.options
    const prebuffered = mode === 'prebuffered'

    policy.subscribeDerivation('recordingInService', (allowed) => {
      if (allowed) {
        if (prebuffered) {
          keeper.raise('recording')
        }
      } else {
        this.stop(policy.recordingPublished())

        if (!policy.recordingInService()) {
          keeper.release('recording')
        }
      }
    })

    if (prebuffered && policy.recordingInService()) {
      keeper.raise('recording')
    }
  }

  // The policy's recording state drives the keeper's recording reason, which is why the call does nothing.
  updateRecordingActive(): void {
    // Nothing to do.
  }

  // A camera that records from its buffer offers no configuration to select, and the call never comes.
  updateRecordingConfiguration(): void {
    // Nothing to do.
  }

  /**
   * Decides a hub's recording open, which the recording management asks before it answers the open: refused as busy while the camera is out of service,
   * in the prebuffered mode while the buffer is not ready, or where the plugin's shouldRecord answers false or its call stopped the recorder, and
   * otherwise admitted with the function that serves the recording from what the decision read and the route of the hub's own close of the stream. The
   * decision is made once and the recorder holds nothing until it is served, which means in the on-demand mode that a declined open starts no stream.
   * @param streamId - The hub's recording stream.
   * @returns The refusal, or the admission, its serving function and its route of the hub's close.
   */
  admit(streamId: number): RecordingAdmission {
    const { mode, policy, reporter, sensorUUID, tierId, tierTable } = this.options

    // A camera out of service holds no tier, which is why its refusal comes first and raises no problem, the plugin having done nothing wrong.
    if (!policy.inService()) {
      return this.refused(streamId, 'the camera is out of service')
    }

    const tier = tierTable(sensorUUID)?.videoTiers.get(tierId)?.buffer
    let opening: AdmittedRecording['opening']

    // In the prebuffered mode a ready buffer holds a picture's description and a keyframe at its head, which the recording opens on. The on-demand mode
    // reads no readiness, since its recording waits for its stream.
    if (mode === 'prebuffered') {
      const video = tier?.tracks?.video
      const head = tier?.head

      if ((tier?.ready !== true) || (video === undefined) || (head === undefined)) {
        const cause = this.declinedCause(tier)

        reporter.problem({
          cause,
          kind: 'recording-declined',
          level: 'warning',
          sensorUUID,
          sentence: this.declinedSentence(cause),
          tierId,
        })

        return this.refused(streamId, 'the camera buffer is not ready')
      }

      opening = { head, video }
    }

    // The sensor's tier table stands from the camera's configuration on, which is why a camera in service finds the recorded tier's buffer.
    if (tier === undefined) {
      return this.refused(streamId, 'the camera holds no buffer of its recorded tier')
    }

    // The plugin is asked only once the library would record, with the start the recording-started event then carries, and its decline raises no problem,
    // since the plugin chose it. Plugin code inside the call can stop the recorder, taking the camera out of service even for a moment, turning recording
    // off, or resetting or removing the camera. The stop count is read around the call and such an open is refused whatever the answer.
    const start: CameraRecordingStart = { sensorUUID, streamId, tierId }
    const stops = this.stops

    if (!this.pluginAllows(start) || (this.stops !== stops)) {
      return this.refused(streamId, (this.stops !== stops)
        ? 'the recorder stopped during the plugin\'s shouldRecord'
        : 'the plugin\'s shouldRecord declined it')
    }

    return {
      admitted: true,
      hubClosed: reason => this.closed(streamId, outcomeOf(reason), reason),
      serve: signal => this.serve({ opening, start, tier }, signal),
    }
  }

  /**
   * Serves a hub's recording from the recorded tier's buffer as {@link admit} decides it, for a caller that asks the delegate alone: the recording's packets
   * for an open it admits, and a throw of the refusal for one it refuses.
   * @param streamId - The hub's recording stream.
   * @param signal - The stream's signal, which a close aborts.
   * @returns The recording's packets.
   * @throws HDSProtocolError carrying the refusal's reason, busy, for an open the recorder refuses.
   */
  handleRecordingStreamRequest(streamId: number, signal?: AbortSignal): AsyncIterable<RecordingPacket> {
    const admission = this.admit(streamId)

    if (!admission.admitted) {
      throw new HDSProtocolError(admission.reason)
    }

    return admission.serve(signal)
  }

  /* Serves an admitted recording. In the prebuffered mode it opens at the keyframe the admission read at the buffer's head, takes its place on the tier,
   * is told of and begins. In the on-demand mode it opens at once at the head of a ready buffer, its stream running for a viewer or under keepRunning, and
   * otherwise waits; it takes its place and is told of, and only where it is still the open one once the event returns does it raise the keeper's
   * recording reason, asking for the stream at once, begin, and arm its failsafe where it still waits. A listener of the event runs in the same turn and
   * may stop the recorder, turning recording off or stating the source away, which would otherwise leave the tier held out of service.
   */
  private serve({ opening, start, tier }: AdmittedRecording, signal?: AbortSignal): AsyncIterable<RecorderPacket> {
    const { keeper, policy, prebuffer, reporter, sensorUUID, started, tierId } = this.options
    const { streamId } = start
    const recording: OpenRecording = new OpenRecording(tier, {
      prebuffer,
      routes: {
        capped: () => {
          reporter.problem({
            kind: 'segment-over-cap',
            level: 'warning',
            sensorUUID,
            sentence: `The recording of ${this.tierName} sent a segment whose stretch from one keyframe to the next reached the cap of ${SEGMENT_CAP} `
              + 'octets on an uploaded segment: it left as it stood.',
            tierId,
          })
        },
        end: (outcome) => {
          this.end(recording, outcome, true)
        },
      },
      sound: policy.recordingAudioActive,
      streamId,
    })

    if (opening !== undefined) {
      recording.open(opening.head, opening.video)
      this.recording = recording
      tier.takePlace(recording)
      started(start)
      recording.begin()

      return recording.packets(signal)
    }

    const { head } = tier
    const video = tier.tracks?.video

    if (tier.ready && (head !== undefined) && (video !== undefined)) {
      recording.open(head, video)
    }

    this.recording = recording
    tier.takePlace(recording)
    started(start)

    if (this.recording === recording) {
      keeper.raiseNow('recording')
      recording.begin()

      // Plugin code runs inside the raise and may open the recording on a keyframe it writes inside its start, or end it, and either arms nothing.
      if ((this.recording === recording) && recording.waiting) {
        recording.armFailsafe()
      }
    }

    return recording.packets(signal)
  }

  /**
   * Ends the recording the hub acknowledged, and does nothing for one already ended.
   * @param streamId - The hub's recording stream.
   */
  acknowledgeStream(streamId: number): void {
    this.closed(streamId, 'ended')
  }

  /**
   * Ends the recording a close names, by the close's reason, and does nothing for one already ended. The library's own closes and the connection's reach
   * the recorder here, and the end they make carries no reason, while a hub's own close of an admitted stream takes the admission's route, whose end
   * carries the reason the hub named.
   * @param streamId - The hub's recording stream.
   * @param reason - The close's reason, absent for the connection's close.
   */
  closeRecordingStream(streamId: number, reason: HDSProtocolSpecificErrorReason | undefined): void {
    this.closed(streamId, outcomeOf(reason))
  }

  /**
   * Ends a recording that has opened at the long gap, after its segment in progress closed as it stands, which the keeper tells of once the long-gap time
   * passes since the last picture it read from the tier's buffer, while the buffer still holds the run. That order rests on the keeper reading each picture
   * first, inside the buffer's take and before the tier's demand moves its own clock on, and on a reconnect telling each keeper before each tier table:
   * at the deadline the keeper's clock and the demand's share, the gap is told before the demand's end empties the buffer. A recording that still waits
   * is left waiting, since it has sent no video a gap could describe, and its failsafe ends it at its own time.
   */
  lapsed(): void {
    const { recording } = this

    if ((recording === undefined) || recording.waiting) {
      return
    }

    this.closeSegment()
    this.end(recording, 'gap', true)
  }

  /**
   * Takes each edge of Motion Detected, which the camera's one listener hands the recorder: in the on-demand mode its fall releases the keeper's
   * recording reason where no recording is open.
   * @param detected - Whether Motion Detected now reads raised.
   */
  motionChanged(detected: boolean): void {
    if ((this.options.mode === 'onDemand') && !detected && (this.recording === undefined)) {
      this.options.keeper.release('recording')
    }
  }

  /**
   * Ends an open recording as cancelled, dropping its segment in progress, and releases the keeper's recording reason, at a factory reset.
   */
  reset(): void {
    this.stop()
    this.options.keeper.release('recording')
  }

  // A removal ends the recorder as a factory reset does.
  [Symbol.dispose](): void {
    this.reset()
  }

  /* Recording is no longer allowed or the camera went out of service, or the camera resets or is removed: the stop is counted and an open recording ends
   * as cancelled, after its segment in progress closed as it stands where the camera's source alone took the camera out of service, and without it at
   * every other stop. The caller releases the keeper's recording reason after the stop: the buffer still holds the run as the segment closes.
   */
  private stop(sourceAway = false): void {
    this.stops++

    if (sourceAway) {
      this.closeSegment()
    }

    this.end(this.recording, 'cancelled', true)
  }

  /* Closes the open recording's segment in progress as it stands, and does nothing where no recording is open. An end the stream caused, the camera's
   * source stated away, a long gap or a changed description, serves the segment in progress before the end marker, which means the recording keeps the event's
   * last seconds. An end the user or HomeKit asked for drops that segment. The source's close and the gap's run here, through the reporter's guard as the
   * library's failure, since the keeper calls the gap's end from a timer with no guard of its own and the stop runs inside the recompute a statement of
   * the source makes: a throw raises one library-failure problem, and the caller goes on to end the recording with its marker, without that segment. A
   * changed description's close runs inside the buffer's own guarded step.
   */
  private closeSegment(): void {
    const { recording } = this

    if (recording === undefined) {
      return
    }

    const { reporter, sensorUUID, tierId } = this.options

    reporter.guard('library-failure', () => recording.closeAsItStands(),
      `The recording of ${this.tierName} failed to close its segment in progress and ends without that segment`, { sensorUUID, tierId })
  }

  // Ends the open recording a close names, with the reason a hub's own close named, and does nothing for a stream that names no open recording.
  private closed(streamId: number, outcome: CameraRecordingOutcome, reason?: HDSProtocolSpecificErrorReason): void {
    const { recording } = this

    if (recording?.streamId === streamId) {
      this.end(recording, outcome, false, reason)
    }
  }

  /* Ends a recording once, while it is the open one: its packets finish, its place is given up in the same turn, and its end is told as it is decided. The
   * reason a hub's own close named is carried on the debug event and the event alike, and every other end carries no reason. A hub's close with the reason
   * TIMEOUT raises one recording-timed-out problem before the end is told, and a close of a recording already ended raises none, since it ends nothing.
   */
  private end(recording: OpenRecording | undefined, outcome: CameraRecordingOutcome, marked: boolean, reason?: HDSProtocolSpecificErrorReason): void {
    if ((recording === undefined) || (recording !== this.recording)) {
      return
    }

    const { ended, reporter, sensorUUID, tierId } = this.options
    const { dropped, seconds, segments, streamId } = recording
    const named = (reason === undefined)
      ? {}
      : { reason }

    this.recording = undefined
    recording.finish(outcome, marked)
    reporter.debug(BUFFER_RECORDER_DEBUG, 'recording-ended', () => ({
      dropped,
      outcome,
      ...named,
      seconds,
      segments,
      sensorUUID,
      sentence: `The recording of stream ${streamId} ended ${outcome} after ${counted(segments, 'segment')}, ${seconds.toFixed(3)} seconds long, `
        + `${dropped} of its samples dropped.`,
      streamId,
      tierId,
    }))

    if (reason === HDSProtocolSpecificErrorReason.TIMEOUT) {
      const cause = recording.timeoutCause
      const caused = (cause === undefined)
        ? {}
        : { cause }

      reporter.problem({
        ...caused,
        kind: 'recording-timed-out',
        level: 'warning',
        sensorUUID,
        sentence: `A hub closed the recording of stream ${streamId} of ${this.tierName} with the reason TIMEOUT after ${counted(segments, 'segment')}.`,
        tierId,
      })
    }

    ended({
      outcome,
      ...named,
      segments,
      sensorUUID,
      streamId,
      tierId,
    })

    /* In the on-demand mode the end releases the recording reason in a later turn, where no recording is open and Motion Detected does not read raised
     * then, as the keeper releases a failed join. The later turn keeps the release out of the buffer's own step: a recording whose description changes
     * ends inside the plugin's write, and a release there would end the demand and release the plugin's registrations inside that write.
     */
    if (this.options.mode === 'onDemand') {
      queueMicrotask(() => {
        if ((this.recording === undefined) && !this.options.motion()) {
          this.options.keeper.release('recording')
        }
      })
    }
  }

  // Answers an open the recorder refuses, after one debug event naming the cause it read, since a refused open makes no stream and writes none of a
  // stream's lines.
  private refused(streamId: number, cause: string): RecordingAdmission {
    this.options.reporter.debug(BUFFER_RECORDER_DEBUG, 'recording-refused', () => ({
      cause,
      sentence: `Refusing the recording of stream ${streamId} as busy: ${cause}.`,
      streamId,
    }))

    return REFUSED
  }

  /* Whether the plugin lets a recording the library would serve open, by its shouldRecord where it gives one, asked on the spot: false declines it, and
   * every other answer lets it through. An answer that is neither true nor false is the plugin's failure, reported as a plugin-failure problem once for
   * the recorder, and a promise among such answers has its rejection reported as one too, which means none goes unhandled. A throw is reported as one at each call,
   * each with its own error.
   */
  private pluginAllows(start: CameraRecordingStart): boolean {
    const { reporter, sensorUUID, shouldRecord, tierId } = this.options

    if (shouldRecord === undefined) {
      return true
    }

    const failure = `The shouldRecord function failed for a recording of ${this.tierName}, and the library records it`
    let answer: unknown

    try {
      answer = shouldRecord(start)
    } catch (error) {
      reporter.failure('plugin-failure', failure, error, { sensorUUID, tierId })

      return true
    }

    if (typeof answer === 'boolean') {
      return answer
    }

    if (!this.answeredOtherwise) {
      this.answeredOtherwise = true
      reporter.problem({
        kind: 'plugin-failure',
        level: 'error',
        sensorUUID,
        sentence: `The shouldRecord function answered a recording of ${this.tierName} with neither true nor false, and the library records it.`,
        tierId,
      })
    }

    reporter.rejection('plugin-failure', answer, failure, undefined, { sensorUUID, tierId })

    return true
  }

  // Why an open is declined: a stream whose head keyframe a decoder cannot read, or a buffer still filling.
  private declinedCause(tier: TierBuffer | undefined): DeclinedCause {
    const video = tier?.tracks?.video
    const head = tier?.head

    return (video !== undefined) && (head !== undefined) && !decodable(head.data, video.parameterSets)
      ? 'undecodable-keyframe'
      : 'buffer-filling'
  }

  // The sentence of a declined open, read from its cause: a keyframe a decoder cannot read is named in the words of the demand's own stream-fault problem.
  private declinedSentence(cause: DeclinedCause): string {
    const why = (cause === 'undecodable-keyframe')
      ? 'its stream carries a keyframe without its video, sequence and picture parameter sets, in its sample or its initialization segment'
      : `its camera buffer does not yet hold the prebuffer of ${counted(this.options.prebuffer, 'millisecond')}`

    return `The library declined a hub's recording of ${this.tierName}, because ${why}.`
  }
}
