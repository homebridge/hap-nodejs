import type { TierFrame } from '../StreamingOptions.js'
import type { Mp4Box, Mp4BoxHeader, Mp4ProducerReferenceTime, Mp4Sample, Mp4SampleDefaults, Mp4TrackBox } from './mp4Boxes.js'

import { Buffer } from 'node:buffer'

import { counted } from '../../util/counted.js'
import { ntpSpan, wallClockOf } from '../../util/ntp.js'
import { HEVC_PARAMETER_SETS, parameterSetsIn } from '../rtp/FrameCutter.js'
import { FRAME_LENGTH_SIZE, HEVC_HEADER_LENGTH, HEVC_TYPE_MASK } from '../StreamingOptions.js'
import {
  LARGE_HEADER_SIZE,
  readBoxHeader,
  readProducerReferenceTime,
  readSampleDefaults,
  readTrackBoxEntry,
  readTrackBoxEntryBytes,
  readTrackBoxes,
  readTrackBoxParameterSets,
  readTrackSamples,
  readVideoTrackBox,
} from './mp4Boxes.js'

// The largest box the reader holds, the most samples of each track it takes from one fragment and the most octets of parameter sets a video track may
// carry, which together bound what a corrupt stream can make it keep: a box's octets, a sample for each sample of a fragment's tracks, and the parameter
// sets each keyframe's frame copies.
const LARGEST_BOX = 16 * 1024 * 1024
const LARGEST_FRAGMENT_SAMPLES = 4096
const LARGEST_PARAMETER_SETS = 16 * 1024

// The microseconds of a second, which a frame's time counts in.
const MICROSECONDS = 1000000n

// The range of a version 0 tfdt's 32-bit decode time, which wraps to zero past its last value, and the fall past half of it that reads as that wrap.
const COUNTER_RANGE = 0x100000000n
const COUNTER_FALL = COUNTER_RANGE / 2n

// HEVC's access unit delimiter's NAL unit type.
const HEVC_DELIMITER = 35

/**
 * What an initialization segment says of a track the stream reader reads.
 */
interface Mp4StreamTrackFields {
  /**
   * The track's identifier, which its fragments' runs name.
   */
  readonly id: number
  /**
   * The track's timescale in units per second, never 0.
   */
  readonly timescale: number
  /**
   * The track's first sample entry whole, its header, its fields and the boxes it holds, as a view of the initialization segment.
   */
  readonly sampleEntry: Buffer
}

/**
 * The stream's picture: its first video track, HEVC under an `hev1` or `hvc1` sample entry whose samples write each NAL unit's length in four octets.
 */
export interface Mp4StreamVideoTrack extends Mp4StreamTrackFields {
  readonly medium: 'video'
  /**
   * The picture's width in pixels, from the sample entry.
   */
  readonly width: number
  /**
   * The picture's height in pixels, from the sample entry.
   */
  readonly height: number
  /**
   * The parameter sets of the entry's `hvcC`, in the record's order, each behind its four-octet length as a keyframe carries them, and no octets when the
   * record holds none.
   */
  readonly parameterSets: Buffer
}

/**
 * The stream's sound: its first track whose sample entry is `Opus`.
 */
export interface Mp4StreamAudioTrack extends Mp4StreamTrackFields {
  readonly medium: 'audio'
}

/**
 * A track the stream reader reads, tagged by its medium.
 */
export type Mp4StreamTrack = Mp4StreamVideoTrack | Mp4StreamAudioTrack

/**
 * The tracks an initialization segment holds of those the stream reader reads, each absent when the segment holds none.
 */
export interface Mp4StreamTracks {
  readonly video?: Mp4StreamVideoTrack
  readonly audio?: Mp4StreamAudioTrack
}

/**
 * One sample of a track the stream reader reads, with its times as the stream states them in its track's timescale.
 */
export interface Mp4StreamSample {
  /**
   * The track the sample belongs to, as the initialization segment the sample follows describes it.
   */
  readonly track: Mp4StreamTrack
  /**
   * The sample's octets: a view of the one chunk holding them all, or the reader's own copy when they span chunks.
   */
  readonly data: Buffer
  /**
   * The sample's decode time.
   */
  readonly decodeTime: bigint
  /**
   * The sample's duration, absent when the stream states none.
   */
  readonly duration?: number
  /**
   * The time from the sample's decode time to its presentation.
   */
  readonly compositionOffset: number
  /**
   * Whether the sample is a sync sample, one decoded with nothing before it.
   */
  readonly sync: boolean
  /**
   * The wall clock the sample was taken at, in whole milliseconds since the Unix epoch, as the `prft` box in front of its fragment states it: present only
   * where that box states its fragment's clock.
   */
  readonly wallClock?: number
}

/**
 * What the stream reader hands what it reads to, each call in the stream's order, outside the reading.
 */
export interface Mp4StreamConsumer {
  /**
   * Takes the tracks an initialization segment holds, before any sample of the fragments after it.
   * @param tracks - The tracks.
   */
  tracks(tracks: Mp4StreamTracks): void
  /**
   * Takes one sample whose octets have arrived with those of every sample the stream places before it.
   * @param sample - The sample.
   */
  sample(sample: Mp4StreamSample): void
  /**
   * Marks the end of a fragment, once its `mdat` box is whole and each of its samples is handed on.
   */
  fragmentEnd(): void
  /**
   * Takes the reason the stream failed, once, after which nothing more is handed on.
   * @param reason - Why the stream failed.
   */
  fail(reason: string): void
}

/**
 * What a stream reader reads of its stream beside its picture.
 */
export interface Mp4StreamReaderOptions {
  /**
   * Whether the reader reads the stream's sound, its first Opus track, `true` by default. A reader made with `false` reads that track as none: none of
   * its samples is read, and a stream whose sound comes from another stream meets no fault of a track it never reads.
   */
  readonly sound?: boolean
}

// A track the reader reads, as the latest initialization segment describes it, with the decode time its next run with no tfdt continues from, absent when
// its last run ends at a sample with no duration, the decode time of the last sample it took in its run, which the next must rise past, a run opening at
// an initialization segment and at a discontinuity, and the range its version 0 decode times have wrapped past in that run.
interface ReaderTrack {
  readonly description: Mp4StreamTrack
  decodeTime?: bigint
  last?: bigint
  wrapped: bigint
}

// The tracks the latest initialization segment gives the reader, picture first, and each track's sample defaults, which place its fragments' samples.
interface ReaderMovie {
  readonly tracks: readonly ReaderTrack[]
  readonly defaults: ReadonlyMap<number, Mp4SampleDefaults>
}

// A moof waiting for its mdat, read in place, with the offset from its first octet at which the next box starts, and the prft box read in front of it.
interface PendingFragment {
  data: Buffer
  moof: Mp4Box
  end: number
  readonly stated?: Mp4ProducerReferenceTime
}

// One track's samples a fragment places in its mdat, each checked to lie inside it, and the next to hand on.
interface ArrivingRun {
  readonly track: ReaderTrack
  readonly samples: Mp4Sample[]
  next: number
}

// The clock a fragment's prft box states: the NTP time at its tracks' time zero, and the wall clock read as its media started, which settles the NTP era
// each of its samples' wall clocks is read in.
interface FragmentClock {
  readonly origin: bigint
  readonly near: number
}

// A fragment's media as its mdat's octets arrive: each track's run of samples, the offset of the mdat's first octet from the moof's, and the clock the
// fragment's box states, absent where it states none.
interface ArrivingMedia {
  readonly runs: readonly ArrivingRun[]
  readonly base: number
  readonly clock?: FragmentClock
}

// What one step of the reading hands on, in the stream's order, once the step is done.
type ReaderEvent = { readonly kind: 'tracks', readonly tracks: Mp4StreamTracks }
  | { readonly kind: 'sample', readonly sample: Mp4StreamSample }
  | { readonly kind: 'end' }

const FRAGMENT_END: ReaderEvent = { kind: 'end' }

/**
 * Reads an fMP4 stream, the fragmented MP4 an encoder or a camera's controller delivers, from its bytes cut anywhere, with nothing decoded: its picture, the
 * first video track, and its sound, the first Opus track where the reader reads sound, read together in one pass. Each initialization segment's tracks are
 * handed on as it is read, and each sample as its octets complete, in the order the stream's `mdat` places them across the tracks, each track's samples in
 * its own order. No sample goes out ahead of one placed before it. A fragment's end is told once its `mdat` is whole.
 *
 * The bytes are the initialization segment first and then fragments in the `default_base_moof` layout, whose runs count their data from their own `moof`.
 * A later initialization segment replaces everything read from the one before it, and each track's first sample after it, or after a discontinuity, opens
 * a new run, inside which the track's decode times rise: a fragment holding a sample timed at or before the one before it in its track fails the stream
 * before any of its samples is handed on. A version 0 `tfdt` holds its decode time in a 32-bit counter, which wraps to zero past its last
 * value: one that falls from the counter's upper half to its lower by more than half its range is read as that wrap, and its track's decode times run on
 * past it. The reader refuses no stream for a track it lacks: it hands on the tracks it finds, and its consumer refuses a stream that lacks one it needs.
 * What the reader cannot read fails the stream once, through the consumer's `fail` with a reason saying what was wrong, after which every chunk is ignored.
 *
 * A `prft` box states the clock of the next `moof` in the stream's order, wherever it stands, and of no other fragment: a later box replaces it, a `moof`
 * that replaces a waiting one takes only the box read since that one, and a later initialization segment or a discontinuity drops a box waiting for its
 * fragment. The box's NTP time stands at its media time, a presentation time on the track it names, read at its distance from that track's first sample
 * in the fragment modulo 2^32, the short way round, which reads a 32-bit media time or decode time true past its wrap. Each sample of the fragment,
 * picture and sound alike, then states the wall clock at its own presentation time, each track on its own timescale, in the NTP era nearest the moment
 * the fragment's media started. A box naming a track the reader does not read, or one whose track has no sample in the fragment, states nothing, as no
 * box does, and a box of a version the reader does not know or too short for its fields states nothing and fails nothing.
 */
export class Mp4StreamReader {
  private readonly consumer: Mp4StreamConsumer
  // Whether the reader reads the stream's first Opus track, which a reader made to read no sound reads as none.
  private readonly sound: boolean
  // The octets of a box header spanning chunks, copied together to be read.
  private readonly header = Buffer.alloc(LARGE_HEADER_SIZE)
  // What one step of the reading completes, handed to the consumer once the step is done.
  private readonly events: ReaderEvent[] = []
  // The chunks holding the box being read from its first octet, each beside the box's offset it starts at, the octets they hold, and the box's size,
  // header length and type once its header is read.
  private parts: Buffer[] = []
  private starts: number[] = []
  private held = 0
  private size = 0
  private headerLength = 0
  private type = ''
  private movie?: ReaderMovie
  private pending?: PendingFragment
  // The prft box read since the last moof, whose clock the next moof takes.
  private stated?: Mp4ProducerReferenceTime
  private media?: ArrivingMedia
  private failed = false

  /**
   * Makes a reader handing what it reads to a consumer.
   * @param consumer - The consumer.
   * @param options - What the reader reads beside the picture, its sound by default.
   * @param options.sound - Whether the reader reads the stream's first Opus track.
   */
  constructor(consumer: Mp4StreamConsumer, { sound = true }: Mp4StreamReaderOptions = {}) {
    this.consumer = consumer
    this.sound = sound
  }

  /**
   * Reads the stream's next bytes, which may end anywhere in a box, and hands the consumer what the chunk completes, in the stream's order. What the reader
   * cannot read fails the stream rather than throwing, and a chunk written after it failed is ignored. When the consumer throws, the reader hands it nothing
   * more in that call, reads the chunk to its end, keeping what it reads in order, and then lets that first throw reach the caller; what was kept goes out
   * first at the next call unless the stream fails before it, which drops it. Nothing is handed twice.
   * @param chunk - The bytes, which the reader leaves unchanged and its caller never changes or reuses once written, since a sample's octets may be a
   * view of them.
   */
  write(chunk: Buffer): void {
    if (this.failed) {
      return
    }

    let thrown = this.handOn()
    let at = 0

    while (!this.failed && (at < chunk.length)) {
      try {
        at = this.size === 0
          ? this.readHeader(chunk, at)
          : this.readBox(chunk, at)
      } catch (error) {
        if (!(error instanceof RangeError)) {
          throw error
        }

        this.fail(error.message)

        break
      }

      thrown ??= this.handOn()
    }

    if (thrown) {
      throw thrown.error
    }
  }

  /**
   * Marks the source's restart, at a reconnect: the octets of a box read so far, a fragment waiting for its media data and a `prft` box waiting for its
   * fragment are dropped, the tracks read stay, and each track's next sample opens a new run of decode times, a fragment with no decode time of its own
   * counting from zero. Inside a fragment's media data, the samples already handed on stand and the rest of the box is dropped, with no end told for it,
   * and the next chunk is read from a box's first octet.
   */
  discontinuity(): void {
    this.release()
    this.pending = undefined
    this.stated = undefined

    for (const track of this.movie?.tracks ?? []) {
      track.decodeTime = 0n
      track.last = undefined
      track.wrapped = 0n
    }
  }

  /**
   * Fails the stream once with a reason: everything held and not yet handed on is dropped, the consumer's `fail` is called, and every later chunk is
   * ignored. A consumer refuses a stream it cannot take this way, and the reader its own unreadable bytes. A no-op on repeat.
   * @param reason - Why the stream failed.
   */
  fail(reason: string): void {
    if (this.failed) {
      return
    }

    this.failed = true
    this.release()
    this.pending = undefined
    this.stated = undefined
    this.events.length = 0
    this.consumer.fail(reason)
  }

  /* Hands the consumer what the reading completed, in order, outside the reading, which is why the consumer's own work is never taken for the stream's. The reader stops
   * at the first call that throws, answering that throw. Each event leaves the list as it is handed on: the one the consumer threw on is never handed again
   * and the events after it stay for the next call.
   */
  private handOn(): { error: unknown } | undefined {
    const { consumer, events } = this

    for (let event = events.shift(); event !== undefined; event = events.shift()) {
      try {
        switch (event.kind) {
          case 'tracks':
            consumer.tracks(event.tracks)
            break

          case 'sample':
            consumer.sample(event.sample)
            break

          case 'end':
            consumer.fragmentEnd()
            break
        }
      } catch (error) {
        return { error }
      }
    }

    return undefined
  }

  // Reads a box's header, wholly in the chunk or spanning the chunks before it, and holds what is read of a header the chunk ends inside. An mdat's header
  // starts the media of the moof waiting for it.
  private readHeader(chunk: Buffer, at: number): number {
    const header = this.held === 0
      ? readBoxHeader(chunk, at)
      : this.spanningHeader(chunk, at)

    if (header === undefined) {
      this.keep(chunk.subarray(at))

      return chunk.length
    }

    const { length, size, type } = header

    if (size === undefined) {
      throw new RangeError('The stream holds a box that runs to the end of its file, and a stream has no end for it to run to.')
    }

    if (size < length) {
      throw new RangeError('The stream holds a malformed box, whose size is under its header\'s.')
    }

    if (size > LARGEST_BOX) {
      throw new RangeError(`The stream's ${type} box of ${size} octets is larger than the ${LARGEST_BOX} octets the reader holds.`)
    }

    this.size = size
    this.headerLength = length
    this.type = type

    if (type === 'mdat') {
      this.startMedia()
    }

    return at
  }

  // A header spanning chunks, read from its octets held so far, which never reach a large header's, and the chunk's first octets copied together.
  private spanningHeader(chunk: Buffer, at: number): Mp4BoxHeader | undefined {
    let copied = 0

    for (const part of this.parts) {
      copied += part.copy(this.header, copied)
    }

    copied += chunk.copy(this.header, copied, at, at + LARGE_HEADER_SIZE - copied)

    return readBoxHeader(this.header, 0, copied)
  }

  /* Reads the rest of the box whose header is read. A fragment's media is read as its octets arrive, each sample they complete handed on in turn, and its
   * end told as its last octet arrives. Any other box is read whole, in place when the chunk holds it whole, else joined once from its chunks when its last
   * arrives.
   */
  private readBox(chunk: Buffer, at: number): number {
    const end = Math.min(chunk.length, at + this.size - this.held)
    const { headerLength, type } = this

    if (this.media !== undefined) {
      this.keep(chunk.subarray(at, end))
      this.readArrived(this.media)

      // Every sample lies inside the mdat, which means each is handed on by the time its last octet arrives.
      if (this.held === this.size) {
        this.events.push(FRAGMENT_END)
        this.release()
      }

      return end
    }

    if ((this.held === 0) && (end - at === this.size)) {
      this.release()
      this.readWhole(chunk.subarray(at, end), type, headerLength)

      return end
    }

    this.keep(chunk.subarray(at, end))

    if (this.held === this.size) {
      const box = Buffer.concat(this.parts, this.size)

      this.release()
      this.readWhole(box, type, headerLength)
    }

    return end
  }

  // Reads a whole box by its type: a moov for its tracks, a moof held for its mdat and a prft held for the next moof. An mdat read whole is one no moof
  // describes, which is passed over.
  private readWhole(box: Buffer, type: string, headerLength: number): void {
    switch (type) {
      case 'moov':
        this.readMovie(box, {
          end: box.length,
          payload: headerLength,
          start: 0,
          type,
        })
        break

      case 'moof':
        if (this.movie === undefined) {
          throw new RangeError('The stream holds a fragment before any initialization segment.')
        }

        // A moof arriving while another waits for its mdat replaces it, the replaced fragment's prft box going with it, and takes the prft box read since the
        // moof before it.
        this.pending = {
          data: box,
          end: box.length,
          moof: {
            end: box.length,
            payload: headerLength,
            start: 0,
            type,
          },
          stated: this.stated,
        }
        this.stated = undefined
        break

      case 'mdat':
        break

      default:
        // Every other box is passed over, and one between a moof and its mdat moves the mdat away from the moof. A prft is held besides for the next moof,
        // a later one replacing it, and one the box reader cannot read holds no clock.
        if (type === 'prft') {
          this.stated = readProducerReferenceTime(box, {
            end: box.length,
            payload: headerLength,
            start: 0,
            type,
          })
        }

        if (this.pending !== undefined) {
          this.pending.end += box.length
        }
    }
  }

  /* Reads the tracks an initialization segment holds, which replace everything read from the segment before it. The moov's tracks are read once, and each
   * track's entry from its own trak: a track sharing an earlier track's identifier reads as itself. The picture is the first video track, refused when it
   * is no HEVC the reader can put in a keyframe, and the sound the first Opus track, which a reader made to read no sound reads as none, and no fragment's
   * samples of it are read. A track of timescale 0 times nothing, which is why an Opus track of it reads as none, as the box reader reads a video track of it.
   */
  private readMovie(data: Buffer, moov: Mp4Box): void {
    const trackBoxes = readTrackBoxes(data, moov)
    const videoBox = readVideoTrackBox(trackBoxes)
    const video = videoBox === undefined
      ? undefined
      : videoOf(data, videoBox)
    const audioBox = this.sound
      ? trackBoxes.find(trackBox => (trackBox.track.timescale > 0) && (readTrackBoxEntry(data, trackBox)?.type === 'Opus'))
      : undefined
    const audio = audioBox === undefined
      ? undefined
      : audioOf(data, audioBox)
    const defaults = readSampleDefaults(data, moov)
    const tracks: { video?: Mp4StreamVideoTrack, audio?: Mp4StreamAudioTrack } = {}
    const read: ReaderTrack[] = []

    if (video !== undefined) {
      tracks.video = video
      read.push({
        decodeTime: 0n,
        description: video,
        wrapped: 0n,
      })
    }

    if (audio !== undefined) {
      tracks.audio = audio
      read.push({
        decodeTime: 0n,
        description: audio,
        wrapped: 0n,
      })
    }

    this.movie = { defaults, tracks: read }
    this.pending = undefined
    this.stated = undefined
    this.events.push({ kind: 'tracks', tracks })
  }

  /* Reads each track's samples the waiting moof places in the mdat whose header is read, each checked to lie inside the extent the mdat's header announces
   * and to rise past the decode time before it in its track's run before any sample is handed on, and fixes the clock the moof's prft box states, which
   * the media carries until its end. A fragment the reader cannot read whole hands on nothing, however its octets arrive, and no consumer reads a sample
   * timed at or before the one before it. An mdat no moof describes is passed over.
   */
  private startMedia(): void {
    const { headerLength, movie, pending } = this

    if ((pending === undefined) || (movie === undefined)) {
      return
    }

    this.pending = undefined

    const media = pending.end + headerLength
    const dataEnd = pending.end + this.size
    const read = movie.tracks.map(track => ({
      track,
      ...readTrackSamples(pending.data, pending.moof, {
        counter: value => carried(track, value),
        decodeTime: track.decodeTime,
        defaults: movie.defaults,
        limit: LARGEST_FRAGMENT_SAMPLES,
        trackId: track.description.id,
      }),
    }))

    if (read.some(({ samples }) => samples.some(({ offset, size }) => (offset < media) || (offset + size > dataEnd)))) {
      throw new RangeError('The stream holds a sample outside its fragment\'s mdat box.')
    }

    const unrisen = read.find(({ samples, track }) => !rises(samples, track.last))

    if (unrisen !== undefined) {
      throw new RangeError(`The stream's ${unrisen.track.description.medium} track's decode times do not rise: a sample is timed at or before the one before it.`)
    }

    for (const { decodeTime, samples, track } of read) {
      track.decodeTime = decodeTime
      track.last = samples.at(-1)?.decodeTime ?? track.last
    }

    this.media = {
      base: pending.end,
      clock: clockOf(pending.stated, read),
      runs: read.map(({ samples, track }) => ({ next: 0, samples, track })),
    }
  }

  /* Hands on each sample of the arriving media whose octets have arrived with those of every sample before it, taking at each step the track whose next
   * sample the mdat places first: the samples go out in the mdat's order across the tracks and in each track's own order within it.
   */
  private readArrived({ base, clock, runs }: ArrivingMedia): void {
    for (let run = nextRun(runs); run !== undefined; run = nextRun(runs)) {
      const sample = run.samples[run.next]
      const start = sample.offset - base
      const end = start + sample.size

      if (end > this.held) {
        return
      }

      run.next++
      this.events.push({
        kind: 'sample',
        sample: sampleOf(this.octets(start, end), sample, run.track, clock),
      })
    }
  }

  // The octets of the box being read from one offset to another, all of which have arrived: a view of the one chunk holding them all, or joined once from
  // the chunks they span.
  private octets(start: number, end: number): Buffer {
    const { parts, starts } = this
    let first = 0

    // The last part starting at or before the first octet, found by halving, since a box read an octet at a time holds a part for each.
    for (let last = parts.length - 1; first < last;) {
      const middle = (first + last + 1) >>> 1

      if (starts[middle] <= start) {
        first = middle
      } else {
        last = middle - 1
      }
    }

    if (end <= starts[first] + parts[first].length) {
      return parts[first].subarray(start - starts[first], end - starts[first])
    }

    const joined = Buffer.allocUnsafe(end - start)
    let copied = 0

    for (let index = first; copied < joined.length; index++) {
      copied += parts[index].copy(joined, copied, Math.max(start - starts[index], 0), Math.min(parts[index].length, end - starts[index]))
    }

    return joined
  }

  // Holds one more of the chunks the box being read spans, beside the box's offset it starts at.
  private keep(part: Buffer): void {
    this.parts.push(part)
    this.starts.push(this.held)
    this.held += part.length
  }

  // Drops the box being read, its chunks, its header and the media it was handing on.
  private release(): void {
    this.parts = []
    this.starts = []
    this.held = 0
    this.size = 0
    this.media = undefined
  }
}

/**
 * The fields of a sample its time and its frame are read from, which a sample the reader hands on carries, as does one the camera buffer keeps. The
 * live path reads a kept sample as it stands.
 */
export type Mp4TimedSample = Pick<Mp4StreamSample, 'compositionOffset' | 'data' | 'decodeTime' | 'sync' | 'track'>

/**
 * A sample's presentation time in whole microseconds, from its decode time and composition offset at its track's timescale, which the live path places it
 * by.
 * @param sample - The sample.
 * @returns The time.
 */
export function timeOf(sample: Mp4TimedSample): number {
  const { compositionOffset, decodeTime, track } = sample

  return Number((decodeTime + BigInt(compositionOffset)) * MICROSECONDS / BigInt(track.timescale))
}

/**
 * The frame the live path takes for one sample: its time in whole microseconds from its decode time and composition offset, and for a picture its keyframe
 * flag. A sync sample that holds fewer than all of HEVC's video, sequence and picture parameter sets, of a track that carries them, is handed as a copy
 * with the track's whole block of them put in, after its access unit delimiter or at its front, and every other sample is handed as the very octets it
 * holds: a keyframe that holds the sets itself, one of a track that carries none, whose stream puts them in its keyframes, a picture that is no keyframe
 * and a sound. The sets a keyframe holds are read through its units' headers once, which allocates nothing.
 * @param sample - The sample.
 * @param time - The sample's time, for a caller that has read it already.
 * @returns The frame.
 */
export function frameOf(sample: Mp4TimedSample, time: number = timeOf(sample)): TierFrame {
  const { data, sync, track } = sample

  if (track.medium === 'audio') {
    return { data, time }
  }

  return {
    data: sync && (track.parameterSets.length > 0) && (parameterSetsIn(data) !== HEVC_PARAMETER_SETS)
      ? keyframeOf(data, track.parameterSets)
      : data,
    keyframe: sync,
    time,
  }
}

// The run whose next sample the mdat places first, the earlier run on a tie, or undefined once every run's samples are handed on.
function nextRun(runs: readonly ArrivingRun[]): ArrivingRun | undefined {
  let next: ArrivingRun | undefined

  for (const run of runs) {
    if ((run.next < run.samples.length) && ((next === undefined) || (run.samples[run.next].offset < next.samples[next.next].offset))) {
      next = run
    }
  }

  return next
}

/* A version 0 tfdt's 32-bit decode time on its track's run: past the range the counter has wrapped past in the run, and past one more range where it
 * falls from the counter's upper half to its lower by more than half the range below the last decode time the track took, which is the counter wrapping,
 * and the run's decode times rise on across it. Any smaller fall is a step back, which the run refuses.
 */
function carried(track: ReaderTrack, value: bigint): bigint {
  const read = value + track.wrapped

  if ((track.last === undefined) || (track.last - read <= COUNTER_FALL)) {
    return read
  }

  track.wrapped += COUNTER_RANGE

  return read + COUNTER_RANGE
}

// Whether a run's samples each rise past the decode time before them, the first past the last its track took in its run, when it took one.
function rises(samples: readonly Mp4Sample[], last: bigint | undefined): boolean {
  let before = last

  for (const { decodeTime } of samples) {
    if ((before !== undefined) && (decodeTime <= before)) {
      return false
    }

    before = decodeTime
  }

  return true
}

/* The clock a fragment's prft box states, fixed as its media starts: the box's NTP time stands at its media time on the track it names, a presentation time,
 * read at its distance from the presentation time of that track's first sample in the fragment modulo 2^32, the short way round. A box fronts the fragment
 * it times, and a fragment spans far less than half that range: a 32-bit media time, or a 32-bit decode time the reader carries past its wrap, reads true.
 * A box naming a track the reader does not read, or one whose track has no sample in the fragment, states nothing, as no box does.
 */
function clockOf(stated: Mp4ProducerReferenceTime | undefined, read: readonly { samples: readonly Mp4Sample[], track: ReaderTrack }[]): FragmentClock | undefined {
  if (stated === undefined) {
    return undefined
  }

  const named = read.find(({ track }) => track.description.id === stated.trackId)
  const first = named?.samples[0]

  if ((named === undefined) || (first === undefined)) {
    return undefined
  }

  const presentation = first.decodeTime + BigInt(first.compositionOffset)
  const mediaTime = presentation - BigInt.asIntN(32, presentation - stated.mediaTime)

  return {
    near: Date.now(),
    origin: stated.ntpTime - ntpSpan(mediaTime, BigInt(named.track.description.timescale)),
  }
}

// A sample as the consumer takes it, beside its track's description, stating a duration only where the stream states one, and the wall clock at its
// presentation time only where its fragment's box states a clock. Each shape is a literal of its own, which builds a sample once and leaves out a member
// it does not state rather than holding it undefined.
function sampleOf(data: Buffer, { compositionOffset, decodeTime, duration, sync }: Mp4Sample, { description }: ReaderTrack, clock?: FragmentClock): Mp4StreamSample {
  if (clock === undefined) {
    return duration === undefined
      ? {
          compositionOffset,
          data,
          decodeTime,
          sync,
          track: description,
        }
      : {
          compositionOffset,
          data,
          decodeTime,
          duration,
          sync,
          track: description,
        }
  }

  const wallClock = wallClockOf(clock.origin + ntpSpan(decodeTime + BigInt(compositionOffset), BigInt(description.timescale)), clock.near)

  return duration === undefined
    ? {
        compositionOffset,
        data,
        decodeTime,
        sync,
        track: description,
        wallClock,
      }
    : {
        compositionOffset,
        data,
        decodeTime,
        duration,
        sync,
        track: description,
        wallClock,
      }
}

/* A video track's description, its parameter sets each behind the four-octet length a frame's units stand behind, as every keyframe carries them. Sets a
 * keyframe would carry more octets of than the reader takes are refused by the box reader as it reads them, and a set shorter than HEVC's NAL unit header,
 * which is no NAL unit, is refused here, each at the initialization segment, before any keyframe copies them.
 */
function videoOf(data: Buffer, trackBox: Mp4TrackBox): Mp4StreamVideoTrack {
  const sets = readTrackBoxParameterSets(data, trackBox, { lengthSize: FRAME_LENGTH_SIZE, limit: LARGEST_PARAMETER_SETS })
  const entry = readTrackBoxEntry(data, trackBox)
  const sampleEntry = readTrackBoxEntryBytes(data, trackBox)

  // A track whose entry holds no HEVC parameter sets is refused, its entry naming why.
  if ((sets === undefined) || (entry === undefined) || (sampleEntry === undefined)) {
    throw new RangeError(entry === undefined
      ? 'The stream\'s video track holds no sample entry.'
      : `The stream's video track's sample entry is ${entry.type}, which is neither hev1 nor hvc1.`)
  }

  const { nalLengthSize, units } = sets

  if (nalLengthSize !== FRAME_LENGTH_SIZE) {
    throw new RangeError(`The stream's video track writes each NAL unit's length in ${counted(nalLengthSize, 'octet')}, and the library takes a length of `
      + `${counted(FRAME_LENGTH_SIZE, 'octet')}.`)
  }

  if (units.some(unit => unit.length < HEVC_HEADER_LENGTH)) {
    throw new RangeError(`The stream's video track holds a parameter set shorter than the ${HEVC_HEADER_LENGTH} octets of HEVC's NAL unit header.`)
  }

  const { id, timescale } = trackBox.track

  // A video track's entry always states the picture's size, which the box reader reads from every entry of a video track.
  return {
    height: entry.height!,
    id,
    medium: 'video',
    parameterSets: Buffer.concat(units.flatMap((unit) => {
      const length = Buffer.alloc(FRAME_LENGTH_SIZE)
      length.writeUInt32BE(unit.length)

      return [length, unit]
    })),
    sampleEntry,
    timescale,
    width: entry.width!,
  }
}

// An Opus track's description, its entry found by its type. The entry is there to read whole.
function audioOf(data: Buffer, trackBox: Mp4TrackBox): Mp4StreamAudioTrack {
  const { id, timescale } = trackBox.track

  return {
    id,
    medium: 'audio',
    sampleEntry: readTrackBoxEntryBytes(data, trackBox)!,
    timescale,
  }
}

/* A keyframe's bytes: the sample with its track's parameter sets put before its first unit, or after that unit when it is an access unit delimiter, which
 * opens its access unit.
 */
function keyframeOf(sample: Buffer, parameterSets: Buffer): Buffer {
  const split = delimiterEnd(sample)

  return Buffer.concat([
    sample.subarray(0, split),
    parameterSets,
    sample.subarray(split),
  ])
}

// The offset past a sample's first unit when that unit is an access unit delimiter, and 0 for a sample opening with any other unit or with none it holds.
function delimiterEnd(sample: Buffer): number {
  const end = sample.length > FRAME_LENGTH_SIZE
    ? FRAME_LENGTH_SIZE + sample.readUInt32BE(0)
    : 0

  if ((end <= FRAME_LENGTH_SIZE) || (end > sample.length)) {
    return 0
  }

  return ((sample[FRAME_LENGTH_SIZE] >> 1) & HEVC_TYPE_MASK) === HEVC_DELIMITER
    ? end
    : 0
}
