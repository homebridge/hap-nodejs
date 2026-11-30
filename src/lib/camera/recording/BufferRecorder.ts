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

// The codec box of each medium's sample entry, which a description is compared by.
const CODEC_BOXES = { audio: 'dOps', video: 'hvcC' } as const

// Opus's clock of 48 kHz, the units the voice reader states a packet's duration in.
const OPUS_RATE = OPUS_TICKS_PER_MILLISECOND * 1000

/**
 * Validates a camera's recording from its camera buffer and settles the prebuffer it leaves out at its default, beside the recorded sensor and tier the
 * options boundary settled and the plugin's shouldRecord.
 * @param options - The block's recording option, absent when the block gives none.
 * @param recorded - The recorded sensor in lowercase and its recorded tier, as the options boundary settled them.
 * @returns The recorded sensor in lowercase, the recorded tier, the prebuffer and the shouldRecord the option gives, if any.
 * @throws TypeError for a prebuffer that is not a whole number from 0 to 30000, and for a shouldRecord that is not a function.
 */
export function validateBufferRecordingOptions(options: CameraBufferRecordingOptions = {}, recorded: ValidatedVideoSensors['recorded']): BufferRecording {
  const { prebuffer = DEFAULT_PREBUFFER, shouldRecord } = options

  if (!Number.isInteger(prebuffer) || (prebuffer < 0) || (prebuffer > LONGEST_PREBUFFER)) {
    throw new TypeError(`The prebuffer of the camera capabilities block's recording option, ${String(prebuffer)}, is not a whole number of milliseconds from 0 `
      + `to ${LONGEST_PREBUFFER}.`)
  }

  if ((shouldRecord !== undefined) && (typeof shouldRecord !== 'function')) {
    throw new TypeError('The recording option of the camera capabilities block has a shouldRecord that is not a function.')
  }

  return {
    prebuffer,
    sensorUUID: recorded.sensorUUID,
    shouldRecord,
    tierId: recorded.tierId,
  }
}

/**
 * What a camera's recorder is made with, at the camera controller, its composition root: the callbacks of its recording events, the keeper that holds
 * the recorded tier, the policy whose recording state and in-service fact drive the keeper's recording reason, the recorded tier and its prebuffer, the
 * camera's reporter, the plugin's shouldRecord, and the lookup the sensor's tier table, which holds the recorded tier's buffer, is reached through, since
 * the tables are built after the recorder.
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
   * The camera's operating-mode policy, whose recording state and in-service fact the keeper's recording reason follows, and whose in-service fact and
   * Recording Audio Active an open reads.
   */
  readonly policy: OperatingModePolicy
  /**
   * How far back each recording reaches, in milliseconds.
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
   * is in service and the recorded tier's buffer is ready. A recording whose call stopped the recorder, the camera leaving service even for a moment,
   * recording turned off, the camera switched off or manually disabled, or the camera reset or removed, is refused whatever the answer. Absent, every
   * such recording opens.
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
 * A camera's recording from its camera buffer as its constructor settles it: the recorded sensor in lowercase, the recorded tier, the prebuffer and the
 * plugin's shouldRecord.
 */
export type BufferRecording = Pick<BufferRecorderOptions, 'prebuffer' | 'sensorUUID' | 'shouldRecord' | 'tierId'>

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

// What an admission read, which the admitted recording opens on: the recorded tier's buffer, its picture's description, the keyframe at its head and the
// start the recording events carry.
interface AdmittedRecording {
  readonly head: BufferedSample
  readonly start: CameraRecordingStart
  readonly tier: TierBuffer
  readonly video: Mp4StreamVideoTrack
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

// The end of a recording the recorder ends itself: one zero octet marked last, which a hub reads as the end of the stream.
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

/* One recording the recorder serves, from a hub's open to its end, and its place in the recorded tier's buffer, held at the keyframe its segment in
 * progress opens on.
 *
 * It cuts each segment at a keyframe, from the place on: at the first keyframe at or past the segment target from the opening one, or earlier at the last
 * keyframe once the segment would reach the cap, and a stretch between two keyframes that alone reaches the cap at the keyframe that closes it, with one
 * `segment-over-cap` problem. A segment leaves once the fragment holding its closing keyframe has ended, which is why the sound that fragment brings after the
 * keyframe goes with it. Each segment's sound is the sound timed from its opening keyframe up to its closing one. Sound timed inside a segment
 * already sent is dropped. The picture's decode times start at zero and run on by each sample's duration, across a discontinuity and a short gap alike,
 * which reads as the duration of the picture before it, and each segment's sound is placed against its opening keyframe on the stream's own times. An
 * unsettled sound lasts as long as its own packet says: the next segment's first sound stands where it ends whatever the stream stated for it, and a
 * run's lone sound whose length nothing tells, with no sound sent before it, is not written. Each track's decode times on the recording rise as the
 * stream's own do, which the stream reader holds within a run, and across a run's end.
 *
 * The end of a run closes the segment in progress as it stands, and so does an end the stream caused before the recording ends: the camera's source
 * stated away, a long gap or a new description that does not match. The segment's sound ends at the least decode time the next run's first sound can take
 * on the recording, the picture's end on the sound's timescale: a sound standing there or after is left out, and the last sound carried ends no later,
 * since no later sample of the run follows it. Such a segment spans no more than the camera buffer's longest reach at the recording's prebuffer, which a
 * segment cut at a keyframe keeps within already, the buffer dropping a keyframe its newest picture reaches back past: its newest picture's stand-in is
 * cut to the time that reach leaves it, and a newest picture it leaves none is left out and counted as dropped. A segment under the reach is written as
 * it stands. A segment whose pictures span no time, a run's lone picture of no length before any picture's length is known, is not sent, and the next
 * run's first picture takes the decode time it would have held. After a run's end the recording carries on from the next keyframe the buffer keeps. Its
 * packets wait in a queue its iterable reads, the initialization segment first, each segment's packet carrying the wall clock its first picture was
 * taken at.
 */
class OpenRecording implements BufferPlace {
  keyframe?: BufferedSample
  readonly streamId: number
  // The media segments sent, which the recording's end reports.
  segments = 0
  private readonly buffer: TierBuffer
  private readonly video: Mp4StreamVideoTrack
  // The sound the recording carries, absent for a recording without sound.
  private readonly audio?: Mp4StreamAudioTrack
  private readonly routes: RecordingRoutes
  private readonly queue: RecorderPacket[] = []
  // How the recording ended, and whether its iterable ends with the end marker.
  private finished?: { readonly marked: boolean }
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
  // The longest a segment closed as it stands spans, in the picture's ticks rounded down: the camera buffer's longest reach at the recording's prebuffer.
  private readonly longest: bigint

  // Opens the recording at the keyframe the buffer opens on, its initialization segment queued first and written from that keyframe, which carries the
  // parameter sets of a stream whose header holds none, as the buffer's readiness found in its head.
  constructor(buffer: TierBuffer, video: Mp4StreamVideoTrack, head: BufferedSample, { audio, prebuffer, routes, streamId }: {
    readonly audio?: Mp4StreamAudioTrack
    readonly prebuffer: number
    readonly routes: RecordingRoutes
    readonly streamId: number
  }) {
    this.buffer = buffer
    this.video = video
    this.audio = audio
    this.routes = routes
    this.streamId = streamId
    this.longest = BigInt(longestReach(prebuffer)) * BigInt(video.timescale) / 1000n
    this.keyframe = head
    this.queue.push({
      data: writeKeyframeInitializationSegment({ audio, keyframe: head.data, video }),
      isLast: false,
    })
  }

  // Sends the segments the buffer already holds whole, once the recording has begun.
  begin(): void {
    this.cut()
  }

  // The samples the recording dropped, which its end reports.
  get dropped(): number {
    return this.droppedSamples
  }

  // The length in seconds of the media segments the recording counts, which its end reports: the durations of their pictures summed over the picture's
  // timescale, media time and never the wall time the recording stayed open.
  get seconds(): number {
    return Number(this.pictureTime) / this.video.timescale
  }

  // A recording waiting for a keyframe takes its place at the first the buffer keeps, and sound timed inside a segment already sent is counted as dropped.
  taken(sample: BufferedSample): void {
    if (sample.track.medium === 'video') {
      if ((this.keyframe === undefined) && (sample === this.buffer.head)) {
        this.keyframe = sample
      }

      return
    }

    if ((this.audio !== undefined) && (this.sentUpTo !== undefined) && (sample.time < this.sentUpTo)) {
      this.droppedSamples++
    }
  }

  fragmentEnd(): void {
    this.cut()
  }

  /* A new description of a track the recording carries that does not match ends the recording, since it would need a second initialization segment,
   * after the segment in progress closed as it stands, written under the description the recording opened on while the buffer still holds its run.
   */
  describing(tracks: Mp4StreamTracks): void {
    if (!matches(this.video, tracks.video) || ((this.audio !== undefined) && !matches(this.audio, tracks.audio))) {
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

  // Ends the recording's packets, after the whole segments already queued and, for an end the recorder makes itself, with the end marker, and gives up its
  // place in the buffer, which falls back to its span at once.
  finish(marked: boolean): void {
    this.finished = { marked }
    this.keyframe = undefined
    this.buffer.givePlaceUp(this)
    this.wake?.()
  }

  /**
   * The recording's packets as the recording management reads them: each queued packet in turn, waiting for the next until the recording finishes or its
   * stream's signal aborts. A close never waits on the next segment.
   * @param signal - The stream's signal, which a close aborts.
   * @yields Each packet.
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
        if (this.finished.marked) {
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

  // Sends each segment the buffer holds whole from the place on.
  private cut(): void {
    for (let segment = this.closing(); segment !== undefined; segment = this.closing()) {
      this.send(segment)
    }
  }

  /* The segment the place opens that can leave now, if one can: closed at the first keyframe at or past the target, or at the last keyframe before the
   * segment would reach the cap, or, for a stretch that alone reaches the cap, at the keyframe that closes it. A segment whose closing keyframe arrived in a
   * fragment that has not ended waits for that fragment's end.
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

    return (this.audio === undefined)
      ? { pictures: walked.pictures, sounds: [] }
      : walked
  }

  // The segment of the pictures before a closing keyframe, each at the duration the buffer settled, and the sound timed before it.
  private segment(pictures: readonly BufferedSample[], sounds: readonly BufferedSample[], close: number, overCap: boolean): Segment {
    const next = pictures[close]
    const cut = pictures.slice(0, close)

    return {
      durations: this.pictureDurations(cut),
      next,
      overCap,
      pictures: cut,
      sounds: sounds.filter(({ time }) => time < next.time),
    }
  }

  /* The pictures a segment closed as it stands carries and the duration it writes for each, which its span sums: each picture from its opening keyframe
   * at the duration the recording writes for it but the newest, whose stand-in is cut to the time the longest reach leaves it past the pictures before
   * it, and which is left out where the reach leaves it none. Every picture before the newest starts within the reach as the buffer compares times, since
   * it keeps no keyframe its newest picture reaches back past.
   */
  private standing(walked: readonly BufferedSample[]): Pick<Segment, 'durations' | 'pictures'> {
    const durations = this.pictureDurations(walked)
    const newest = durations.pop()
    const left = this.longest - durations.reduce((total, duration) => total + BigInt(duration), 0n)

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
    const { timescale } = this.audio ?? this.video

    return pictureEnd * BigInt(timescale) / BigInt(this.video.timescale) - this.soundOffset(open)
  }

  // How far a segment's sound stands on the recording from its stream's own decode times, on the sound's timescale: the recording's picture time at the
  // segment's opening keyframe less that keyframe's own decode time, divided toward zero.
  private soundOffset(open: BufferedSample): bigint {
    const { timescale } = this.audio ?? this.video

    return (this.pictureTime - open.decodeTime) * BigInt(timescale) / BigInt(this.video.timescale)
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
        audio: (this.audio !== undefined) && (timed.length > 0)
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
 * driver of the recording reason of the recorded tier's keeper, which holds the tier while the user's switch allows recording and the camera is in
 * service, its accessory published and its source not stated away.
 *
 * The recording reason follows the policy's `recordingInService`, recording allowed and the camera in service: read once as {@link configure}
 * subscribes it and raised when it reads true, raised at each move to true and released at each move to false, at a reset and at a removal. Neither the
 * recording state nor a configuration reaches the recorder through the delegate's calls, which do nothing.
 *
 * The recorder decides a hub's open once, through {@link admit}, before the recording management answers it, and each open it declines is refused in that
 * answer as busy: no stream opens and no recording event is told. An open on a camera out of service is refused with no problem, and one on a buffer
 * that is not ready with one `recording-declined` problem. An open on a ready buffer asks the plugin's shouldRecord, where it gives one, with the start
 * `recording-started` would carry, and one it declines is refused with no problem, as is one whose call stopped the recorder whatever it answered: the
 * camera left service, even for a moment, recording was turned off, the camera was switched off or manually disabled, or the camera was reset or
 * removed. An open it admits begins a recording once it is answered, told of through `recording-started` with that same start, which yields an
 * initialization segment of the picture and, unless Recording Audio Active reads off at the open, the sound, and then segments, those the buffer holds
 * whole at once and each later one as the fragment holding its closing keyframe ends. A recording ends once, after its last whole segment, its
 * `recording-ended` emitted as the end is decided: at the hub's acknowledgement or close, a close telling the reason the hub named and a close with the
 * reason TIMEOUT raising one `recording-timed-out` problem, and at an end the recorder makes itself, which yields the end marker, at recording no longer
 * allowed or the camera going out of service, a reset or a removal, a long gap, a change of a carried track's description, a ceiling's trim past its
 * place, and a throw from its own reading of the buffer, which takes its place off. An end the stream caused, the camera's source stated away while
 * recording is still allowed and the accessory published, a long gap or a change of a carried track's description, comes after the segment in progress
 * closed as it stands, as a run's end closes it, and every other end the recorder makes drops that segment.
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
   * Subscribes the policy's `recordingInService`, which raises the keeper's recording reason at each move to true, and at each move to false stops the
   * recorder and then releases the reason, and raises it now when the user's switch allows recording and the camera is in service already. A move to
   * false while `recordingPublished` still reads true, recording allowed and the accessory published, is the camera's source stated away: the stop
   * serves the segment in progress before the recording's end, and every other move drops it. The reason is released only where the camera still reads
   * out of service once the stop returns, since a listener of the recording's end may state the source available again or turn recording on inside its
   * call, which raises the reason while the stop runs.
   */
  configure(): void {
    const { keeper, policy } = this.options

    policy.subscribeDerivation('recordingInService', (allowed) => {
      if (allowed) {
        keeper.raise('recording')
      } else {
        this.stop(policy.recordingPublished())

        if (!policy.recordingInService()) {
          keeper.release('recording')
        }
      }
    })

    if (policy.recordingInService()) {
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
   * while the buffer is not ready, or where the plugin's shouldRecord answers false or its call stopped the recorder, and otherwise admitted with the
   * function that serves the recording from what the decision read and the route of the hub's own close of the stream. The decision is made once and the
   * recorder holds nothing until it is served.
   * @param streamId - The hub's recording stream.
   * @returns The refusal, or the admission, its serving function and its route of the hub's close.
   */
  admit(streamId: number): RecordingAdmission {
    const { policy, reporter, sensorUUID, tierId, tierTable } = this.options

    // A camera out of service holds no tier, which is why its refusal comes first and raises no problem, the plugin having done nothing wrong.
    if (!policy.inService()) {
      return this.refused(streamId, 'the camera is out of service')
    }

    const tier = tierTable(sensorUUID)?.videoTiers.get(tierId)?.buffer
    const video = tier?.tracks?.video
    const head = tier?.head

    // A ready buffer holds a picture's description and a keyframe at its head.
    if ((tier?.ready !== true) || (video === undefined) || (head === undefined)) {
      reporter.problem({
        kind: 'recording-declined',
        level: 'warning',
        sensorUUID,
        sentence: this.declinedSentence(tier),
        tierId,
      })

      return this.refused(streamId, 'the camera buffer is not ready')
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
      serve: signal => this.serve({ head, start, tier, video }, signal),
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

  // Serves an admitted recording: it opens at the keyframe the admission read at the buffer's head, takes its place on the tier, is told of and begins.
  private serve({ head, start, tier, video }: AdmittedRecording, signal?: AbortSignal): AsyncIterable<RecorderPacket> {
    const { policy, prebuffer, reporter, sensorUUID, started, tierId } = this.options
    const { streamId } = start
    const recording: OpenRecording = new OpenRecording(tier, video, head, {
      audio: policy.recordingAudioActive
        ? tier.tracks?.audio
        : undefined,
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
      streamId,
    })

    this.recording = recording
    tier.takePlace(recording)
    started(start)
    recording.begin()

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
   * Ends an open recording at the long gap, after its segment in progress closed as it stands, which the keeper tells of once the long-gap time passes
   * since the last picture it read from the tier's buffer, while the buffer still holds the run. That order rests on the keeper reading each picture
   * first, inside the buffer's take and before the tier's demand moves its own clock on, and on a reconnect telling each keeper before each tier table:
   * at the deadline the keeper's clock and the demand's share, the gap is told before the demand's end empties the buffer.
   */
  lapsed(): void {
    this.closeSegment()
    this.end(this.recording, 'gap', true)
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
    recording.finish(marked)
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
      reporter.problem({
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

  // Why an open is declined: a stream whose head keyframe a decoder cannot read, named in the words of the demand's own stream-fault problem, or a buffer
  // still filling.
  private declinedSentence(tier: TierBuffer | undefined): string {
    const video = tier?.tracks?.video
    const head = tier?.head
    const why = (video !== undefined) && (head !== undefined) && !decodable(head.data, video.parameterSets)
      ? 'its stream carries a keyframe without its video, sequence and picture parameter sets, in its sample or its initialization segment'
      : `its camera buffer does not yet hold the prebuffer of ${counted(this.options.prebuffer, 'millisecond')}`

    return `The library declined a hub's recording of ${this.tierName}, because ${why}.`
  }
}
