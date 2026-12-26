import type { Buffer } from 'node:buffer'

import type { CameraReporter, FailureFields } from '../diagnostics/CameraReporter.js'
import type { Mp4StreamSample, Mp4StreamTrack, Mp4StreamTracks } from '../mp4/Mp4StreamReader.js'
import type { StreamTierMedium } from '../StreamingOptions.js'

import { timeOf } from '../mp4/Mp4StreamReader.js'
import { decodable } from '../rtp/FrameCutter.js'

/* The camera buffer: the recent samples of each running tier, kept as the stream reader hands them over and never copied, since a chunk a plugin writes
 * belongs to the library. Every comparison of times is made on the stream's own times, each track's decode times converted from its timescale to
 * microseconds: picture and sound are compared on one scale and the arrival of a sample decides nothing but a jump. The wall clock a recording is stamped
 * with is read on the clock each run of a tier's buffer keeps, from the wall clock its stream states or, where it states none, its pictures' arrivals.
 */

// The keyframe allowance, which a buffer may reach back beyond its span for one late keyframe, and the rate a buffer's octets are bounded at over its
// reach: a segment's cap over the segment target, 2.5 MB a second, read as 2,500,000 octets a second.
const KEYFRAME_ALLOWANCE = 10 * 1000
const OCTETS_PER_MILLISECOND = 2500

// A sample more than a second ahead of the time available for its track marks a restart its source did not mark.
// The stream reader already refuses decode times that do not increase.
const JUMP_LIMIT = 1000000

// The most a run's clock moves later for each second of presentation time the run's pictures pass, in milliseconds: a reading later than the clock moves it
// that slowly, which keeps one late fragment from moving the dates of the run by more than that.
const CLOCK_ALLOWANCE = 2

const MICROSECONDS = 1000000n

/**
 * One sample a tier's buffer keeps, with its times as the stream states them in its track's timescale.
 */
export interface BufferedSample {
  /**
   * The track the sample belongs to, as the initialization segment it follows describes it.
   */
  readonly track: Mp4StreamTrack
  /**
   * The sample's octets as the stream reader handed them over: a view of the plugin's chunk, or the reader's own joined copy for a sample that spanned
   * chunks.
   */
  readonly data: Buffer
  /**
   * The sample's decode time.
   */
  readonly decodeTime: bigint
  /**
   * The sample's duration: the distance to its track's next decode time in its run once that sample has arrived, whatever the stream states, since a
   * stream's stated durations need not follow its decode times. While the sample is unsettled, its run's newest, it is a stand-in: the stream's own, or
   * for a sample that states 0 or none the duration of the sample before it, and absent for a run's first sample that states 0 or none. A recording
   * writes a picture's stand-in, and for an unsettled sound the duration its own packet states wherever the packet says one.
   */
  readonly duration?: number
  /**
   * Whether the sample's duration is settled, its track's next decode time in its run having arrived.
   */
  readonly settled: boolean
  /**
   * The time from the sample's decode time to its presentation.
   */
  readonly compositionOffset: number
  /**
   * Whether the sample is a sync sample, a picture's keyframe.
   */
  readonly sync: boolean
  /**
   * The moment the sample arrived, in milliseconds of the steady clock.
   */
  readonly arrival: number
  /**
   * The wall clock the sample was taken at, in whole milliseconds since the Unix epoch, as its stream states it: present only where the stream reader
   * handed the sample one.
   */
  readonly wallClock?: number
  /**
   * Whether the sample is a recording's lead-up, video or sound its stream states as taken before an on-demand recording's start, or a sound that states
   * no time handed over on such a stream ahead of its first live picture, whether or not any lead-up video comes with it, which the recorder reads and no
   * viewer is sent: present, as `true`, only on such a sample.
   */
  readonly leadUp?: true
  /**
   * The sample's decode time in whole microseconds, which the buffer compares its tracks on.
   */
  readonly time: number
  /**
   * The sample's presentation time in whole microseconds, its decode time plus its composition offset, which the live path places it by and its run's
   * clock dates it by.
   */
  readonly presentation: number
  /**
   * The fragment the sample arrived in, counted by the buffer's fragment ends. The sample's fragment has ended once the buffer's count passes it.
   */
  readonly fragment: number
  /**
   * The sample's place in the order the stream delivered its samples, counted over every sample the buffer read since its making, kept or passed over,
   * and a sample delivered earlier than another has the lower.
   */
  readonly order: number
}

/**
 * What a tier's buffer dates a sample by: the moment it arrived, its presentation time, and the wall clock its stream states for it, where it states one.
 */
export type DatedSample = Pick<BufferedSample, 'arrival' | 'presentation' | 'wallClock'>

/**
 * The samples a walk of a tier's buffer from a keyframe on reads: the pictures from the keyframe on in the order the stream delivered them, and every sound
 * the buffer keeps timed at or after the keyframe, in that order too.
 */
export interface BufferWalk {
  readonly pictures: readonly BufferedSample[]
  readonly sounds: readonly BufferedSample[]
}

/**
 * A reader's place in a tier's buffer: the keyframe it stands at, which the span rule never moves the head past, where the pictures it holds back from its
 * readers begin, which the buffer asks at a fragment's end, and what the reader is told of the buffer's steps, each call
 * made inside the step, but for a displacement, told once the step has finished. A reader hears only the calls it implements.
 */
export interface BufferPlace {
  /**
   * The keyframe the place stands at, absent for a place that holds no keyframe, which holds no head and which no trim displaces.
   */
  readonly keyframe?: BufferedSample
  /**
   * The place in the delivery order of the first picture whose release has not fallen due, `Infinity` while every picture the place was told has fallen
   * due. The buffer keeps the pictures its span rule drops from the latest keyframe before that place on while the head's keyframe stands at or past it.
   * @returns The picture's order, or `Infinity`.
   */
  heldFrom?(): number
  /**
   * Takes each sample the buffer read, once it kept or passed over it.
   * @param sample - The sample.
   */
  taken(sample: BufferedSample): void
  /**
   * Marks the end of a fragment, once the buffer has every sample of it.
   */
  fragmentEnd?(): void
  /**
   * Takes the tracks of a new initialization segment, before the run they end empties the buffer.
   * @param tracks - The tracks.
   */
  describing?(tracks: Mp4StreamTracks): void
  /**
   * Marks the end of a run, while the buffer still holds its samples, each track's newest sample unsettled with its stand-in duration.
   */
  ending?(): void
  /**
   * Takes the sentence of a ceiling's trim, told to each place once for each episode of trims.
   * @param sentence - The trim's sentence, naming the tier and the ceiling it passed.
   */
  trimmed?(sentence: string): void
  /**
   * Marks the place taken off the buffer, by a ceiling's trim past its keyframe or by a throw from one of its own calls, told once the buffer's step has
   * finished.
   */
  displaced(): void
}

/**
 * What a tier's buffer is made with: the tier it keeps, which its sentences name, and the camera's reporter.
 */
export interface TierBufferOptions {
  /**
   * The camera's reporter, through which a reader's failure inside the buffer's step is the library's.
   */
  readonly reporter: CameraReporter
  /**
   * The video sensor whose tier the buffer keeps, in lowercase.
   */
  readonly sensorUUID: string
  /**
   * The video tier the buffer keeps.
   */
  readonly tierId: number
}

// A kept sample, whose duration the buffer settles as its track's next decode time arrives.
type KeptSample = Omit<BufferedSample, 'duration' | 'settled'> & { duration?: number, settled: boolean }

// What the buffer reads of one track since it last emptied: its newest sample, which a jump is read from and whose duration the next decode time settles.
interface TrackRun {
  newest: KeptSample
  delay: number
}

// A run's clock: the earliest any picture of the run has stood against its presentation time as the clock's rule reads it, in whole microseconds of the
// wall clock in a run that states its wall clock and of the steady clock in one that states none, and the highest presentation time it has read.
interface RunClock {
  origin: number
  highest: number
  readonly stated: boolean
}

/**
 * One tier's buffer: its samples in delivery order, picture and sound, beside the tier's latest track descriptions.
 *
 * The span rule: the buffer reaches back to the latest picture keyframe whose time is at or before its newest picture's less its span, and holds no sound
 * timed before that keyframe, which means it always opens on a keyframe. It fills from a keyframe: a picture that arrives while it holds none is passed over,
 * and sound that arrives then is kept only until its fragment ends, for the keyframe that fragment may still hold.
 *
 * Its span is nothing until the tier's keeper sets one, and a tier only viewers hold keeps the samples since its latest keyframe, beside the pictures
 * before its head that the rule below keeps apart. Its ceilings bound a source that misbehaves: the buffer never reaches back further than
 * its span and the keyframe allowance, and never holds more octets than that reach at the segment rate, the pictures before its head counted. Past a
 * ceiling it lets those pictures go first, every one, which is no trim, and then drops from its head to its next keyframe, or drops everything when it
 * holds no later one, and tells each place of the trim once for the episode, which ends once the buffer holds its span again inside its ceilings with
 * nothing dropped, or as its tier's demand leaves.
 *
 * The buffer empties at a new initialization segment, at the end of a run, and as its tier's demand leaves the tier. A run ends at a restart its demand
 * marks, read at the next sample the buffer takes, of whichever track, while it holds a run of some track, and at a leap ahead in a track's times on a
 * track it holds a run of, the two read together on the runs as they stood before that sample, which is why one restart ends the run once. A run is held from a
 * track's first sample until the run ends, whatever a fragment's end or a ceiling drops. It is ready while it holds its span, a keyframe at or before its
 * newest picture's time less its span, and each of HEVC's video, sequence and picture parameter sets in the picture's description or in that keyframe.
 *
 * Each run keeps one clock, which dates its samples: the earliest any picture of the run has stood against its presentation time, by the wall clock its
 * stream states where it states one and by its arrival on the steady clock in a run that states none. A picture read earlier than the clock moves it there
 * at once, and one read later moves it later by no more than 2 milliseconds for each second of presentation time since the clock last read a picture,
 * never past that reading. The run's first picture that states a wall clock starts the clock again from its own reading, and after it a picture that
 * states none reads nothing. Sound reads nothing and is dated on the clock. The clock ends with the run, once each place has heard of the end.
 *
 * Each reader of its steps keeps a place in it, given up by the reader alone. An open recording's stands at its segment in progress: the span rule
 * moves the head no further than the earliest keyframe a place stands at and the buffer reaches back past its span while the segment grows, and a place
 * that holds no keyframe hears the buffer's steps and holds no head. The ceilings still trim past a place's keyframe, which takes the place off. A place
 * whose call throws is taken off too, and reported once as a library-failure problem. No reader's fault reaches the plugin's write. A place taken off
 * is told it is displaced once the buffer's step has finished, never inside it: a reader that acts on being told cannot re-enter the step. A place
 * given up lets the buffer fall back to its span at once.
 *
 * The pictures before the head are a rule of their own, kept apart from everything a recording reads, for a place that holds pictures back from its
 * readers, as a tier's pacer holds back what has not fallen due. As the span rule moves the head, the pictures it drops, from the keyframe it moved from
 * on, are kept apart in the order the stream delivered them, and none of the sound with them, while a ceiling's drop and the drop of sound before a first
 * keyframe keep nothing. At each fragment's end, the moment a place that holds pictures back schedules them, once every place has heard of that end
 * and before any place is told it is displaced, the buffer asks each place where the pictures it holds back begin and reads the lowest answer: every
 * picture before the head goes where the head's keyframe stands before that answer, and otherwise those before the latest keyframe
 * among them that stands before it go, all of them staying where none does. The question goes through the buffer's one guarded call of its places,
 * which means a place whose answer throws is taken off as any other throwing place is, and counts as holding nothing back. A fragment's end that finds
 * no picture before the head asks no place, and a sample taken, the span's setter and a place given up ask nothing: the next fragment's end reads what
 * their moves kept, one question a fragment and none on the path every sample takes. From the moment the release of a run's first keyframe falls due,
 * the buffer therefore keeps a keyframe whose release has fallen due until the run ends, its tier's demand leaves or a ceiling is passed, however long a
 * newer keyframe is held back, which means a view opens at once. The
 * head, the samples, their octets, the span, readiness, the reach and every trim read the buffer's own samples alone; the keyframe lookup reads the
 * pictures before the head after the buffer's own keyframes, the keep check reads them as the start of what the buffer keeps, a walk from a keyframe
 * among them reads on from it into the buffer's own pictures, and every emptying lets them go with the rest.
 *
 * The buffer offers one walk from a keyframe on, which a recording's segments read and a view's opening reads. A view's opening holds no place: it reads
 * the walk from its keyframe while the buffer keeps that keyframe, one before the head among them, and once the buffer lets it go reads the buffer's
 * keyframes again.
 *
 * A sample its tier's demand hands over as a recording's lead-up is kept with that mark, and the buffer treats it as any other sample in every rule
 * above. The recorder reads it, while its keyframe lookup answers no keyframe that is lead-up, which means no view opens on one.
 */
export class TierBuffer {
  /**
   * The video sensor whose tier the buffer keeps, in lowercase.
   */
  readonly sensorUUID: string
  /**
   * The video tier the buffer keeps.
   */
  readonly tierId: number
  private readonly reporter: CameraReporter
  // What a reader's failure concerns: the buffer's sensor and its tier.
  private readonly fields: FailureFields
  // How far back the buffer reaches from its newest picture, in milliseconds.
  private spanTime = 0
  // The places the buffer holds, in the order they were taken. Each change replaces the array, which is why a step's walk reads the places as the step found them.
  private places: readonly BufferPlace[] = []
  // The places a step took off, each told it is displaced once the step has finished.
  private displacing: BufferPlace[] = []
  private kept: KeptSample[] = []
  // The picture keyframes kept, oldest first, the first the buffer's head.
  private keyframes: KeptSample[] = []
  // The pictures the span rule dropped from before the head, in delivery order, and their octets. The pictures are held as stretches, each a keyframe and
  // the pictures after it up to the next keyframe: every let-go takes whole stretches, and the keyframe lookup, the keep check and the question at a
  // fragment's end read a stretch's first picture.
  private beforeHead: KeptSample[][] = []
  private beforeHeadOctets = 0
  private newest?: KeptSample
  private octetCount = 0
  private described?: Mp4StreamTracks
  private runs: Partial<Record<StreamTierMedium, TrackRun>> = {}
  // The run's clock, absent until the run's first picture and once the run ends.
  private clock?: RunClock
  // Whether the demand marked a restart the buffer has not yet read, which the next sample it takes reads.
  private marked = false
  // Whether a ceiling has dropped samples since the buffer last held its span inside its ceilings or emptied as its tier's demand left.
  private trimming = false
  private fragmentCount = 0
  // The samples the buffer has read since its making, which gives each the next place in the delivery order.
  private sampleCount = 0

  /**
   * Makes a tier's buffer, which holds nothing until its first keyframe and reaches back no further than that keyframe until its span is set.
   * @param options - The buffer's options.
   */
  constructor(options: TierBufferOptions) {
    this.sensorUUID = options.sensorUUID
    this.tierId = options.tierId
    this.reporter = options.reporter
    this.fields = { sensorUUID: options.sensorUUID, tierId: options.tierId }
  }

  /**
   * How far back the buffer reaches from its newest picture, in milliseconds: nothing until the tier's keeper sets its prebuffer. Setting it moves the
   * head at once as far as the new span allows.
   */
  get span(): number {
    return this.spanTime
  }

  set span(span: number) {
    this.spanTime = span
    this.advance()
  }

  /**
   * The tier's latest track descriptions, absent until the buffer is handed its first.
   */
  get tracks(): Mp4StreamTracks | undefined {
    return this.described
  }

  /**
   * The samples the buffer keeps from its head on, in the order the stream delivered them, none of the pictures it keeps before its head among them.
   */
  get samples(): readonly BufferedSample[] {
    return this.kept
  }

  /**
   * The octets of every sample the buffer keeps from its head on, the pictures it keeps before its head left out.
   */
  get octets(): number {
    return this.octetCount
  }

  /**
   * The keyframe the buffer opens on, which its samples begin at, absent while it holds none. The pictures it keeps before its head stand outside what it
   * opens on.
   */
  get head(): BufferedSample | undefined {
    return this.keyframes[0]
  }

  /**
   * How many fragments have ended since the buffer was made. A sample's fragment has ended once this count passes the sample's.
   */
  get fragments(): number {
    return this.fragmentCount
  }

  /**
   * Whether the buffer holds its span, a keyframe at or before its newest picture's time less its span, and the parameter sets a decoder needs for that
   * keyframe: the keyframe's own units and its track's description hold between them each of HEVC's video, sequence and picture parameter sets.
   */
  get ready(): boolean {
    const video = this.described?.video

    if (!this.holdsSpan || (video === undefined)) {
      return false
    }

    return decodable(this.keyframes[0].data, video.parameterSets)
  }

  /**
   * Takes the tracks of the stream's latest initialization segment, each place told of them first, which end the run before them and empty the buffer.
   * @param tracks - The tracks.
   */
  describe(tracks: Mp4StreamTracks): void {
    this.tell(place => place.describing?.(tracks))
    this.described = tracks
    this.endRun()
    this.displace()
  }

  /**
   * Takes one sample of the picture or the sound, in the stream's order, and tells each place of it. The sample first reads the runs as they stand: a
   * restart marked since the buffer took its last sample ends the run while the buffer holds a run of some track, and a leap ahead in the sample's times
   * ends it on a track it holds a run of, a sample that brings a mark and a leap ending it once. The mark is spent at this sample whatever it ends. A
   * picture then reads into its run's clock, whether the buffer keeps it or passes it over, before any place is told of it.
   * @param sample - The sample, whose octets the buffer keeps as they are.
   * @param moment - The moment the sample arrived, in milliseconds of the steady clock.
   * @param leadUp - Whether the sample is a recording's lead-up, as the tier's demand reads it, which the kept sample is marked with.
   */
  take(sample: Mp4StreamSample, moment: number, leadUp = false): void {
    const kept = keptOf(sample, moment, this.fragmentCount, this.sampleCount++, leadUp)
    const { medium } = sample.track
    const run = this.runs[medium]
    const restarted = this.marked && this.holdsRun

    this.marked = false

    if (restarted || ((run !== undefined) && jumped(run, kept))) {
      this.endRun()
    }

    this.follow(medium, kept)

    if (medium === 'video') {
      this.readClock(kept)
      this.keepPicture(kept)
    } else {
      this.keepSound(kept)
    }

    this.tell(place => place.taken(kept))
    this.displace()
  }

  /**
   * Marks the end of a fragment: sound kept while the buffer holds no keyframe is dropped, its fragment having brought none.
   */
  endFragment(): void {
    if (this.keyframes.length === 0) {
      this.clear()
    }

    this.fragmentCount++
    this.tell(place => place.fragmentEnd?.())
    this.askHeldFrom()
    this.displace()
  }

  /**
   * Marks the stream's restart, as the tier's demand tells of it, which the buffer reads at the next sample it takes, of whichever track, and records
   * nothing more: that sample ends the run where the buffer holds a run of some track, and ends nothing where it holds a run of none.
   */
  mark(): void {
    this.marked = true
  }

  /**
   * Ends the run and empties the buffer, which fills again from the next keyframe, as the tier's demand leaves the tier. Each place is told of the end while
   * the buffer still holds the run, each track's newest sample unsettled with its stand-in duration. The descriptions stay, and a trim episode ends, which means the
   * next demand's first trim is told.
   */
  empty(): void {
    this.trimming = false
    this.endRun()
    this.displace()
  }

  /**
   * Takes a reader's place, which holds the buffer's head at or before its keyframe and is told of the buffer's steps until its reader gives it up, a
   * ceiling trims past its keyframe or one of its calls throws.
   * @param place - The place.
   */
  takePlace(place: BufferPlace): void {
    this.places = [...this.places, place]
  }

  /**
   * Gives up a reader's place, and moves the buffer's head as far as its span and the places left allow at once.
   * @param place - The place.
   */
  givePlaceUp(place: BufferPlace): void {
    this.places = this.places.filter(other => other !== place)
    this.advance()
  }

  /**
   * Walks the buffer from a keyframe on, the one walk that a recording's segments read and a view's opening reads: the pictures from the keyframe on in the
   * order the stream delivered them, and every sound the buffer keeps timed at or after the keyframe, wherever it stands, since the buffer keeps such a
   * sound that arrived ahead of its keyframe. A walk from a keyframe before the head, which a view's opening alone reads, reads the pictures before the
   * head from it on and then every picture from the head on, and every sound the buffer keeps.
   * @param keyframe - The keyframe, one the buffer keeps.
   * @returns The walk's pictures and sounds.
   */
  walk(keyframe: BufferedSample): BufferWalk {
    const pictures: BufferedSample[] = []
    const sounds: BufferedSample[] = []

    for (const stretch of this.beforeHead) {
      for (const sample of stretch) {
        if ((pictures.length > 0) || (sample === keyframe)) {
          pictures.push(sample)
        }
      }
    }

    for (const sample of this.kept) {
      if (sample.track.medium === 'video') {
        if ((pictures.length > 0) || (sample === keyframe)) {
          pictures.push(sample)
        }
      } else if (sample.time >= keyframe.time) {
        sounds.push(sample)
      }
    }

    return { pictures, sounds }
  }

  /**
   * The latest keyframe the buffer keeps that the stream delivered before a place in its delivery order, read among its own keyframes and, with none
   * there, among the pictures it keeps before its head, and none where that keyframe is a recording's lead-up: a demand's lead-up video comes ahead of all
   * its live video, which means no live keyframe stands before the place then. Every view's opening, every answer to a viewer's keyframe request and every
   * snapshot reads its keyframe here.
   * @param before - The place, a sample's order, which the keyframe stands before.
   * @returns The keyframe, or `undefined` when the buffer keeps none before that place or the latest it keeps there is a recording's lead-up.
   */
  keyframeBefore(before: number): BufferedSample | undefined {
    const keyframe = this.keyframes.findLast(kept => kept.order < before) ?? this.beforeHead.findLast(stretch => stretch[0].order < before)?.[0]

    return (keyframe?.leadUp === true)
      ? undefined
      : keyframe
  }

  /**
   * Whether the buffer still keeps a keyframe it kept, and with it everything a walk from that keyframe reads, since the buffer lets its pictures go only
   * from the oldest it keeps, those before its head first, or all at once.
   * @param keyframe - The keyframe.
   * @returns Whether the buffer keeps it.
   */
  keeps(keyframe: BufferedSample): boolean {
    const first = this.beforeHead.at(0)?.[0] ?? this.keyframes.at(0)

    return (first !== undefined) && (first.order <= keyframe.order)
  }

  /**
   * The wall clock a sample, or a keyframe's mark, was taken at, in whole milliseconds since the Unix epoch, read on the run's clock as it stands at the
   * call: in a run that states its wall clock, the clock plus the sample's presentation time, rounded to a whole millisecond, or the sample's own stated
   * wall clock where it stands within a millisecond of that; in a run that states none, the same sum on the steady clock, turned into a wall clock at the
   * call, which keeps the answer true across a step of the wall clock; and while the buffer's run has read no picture, the sample's stated wall clock, or
   * its arrival turned into a wall clock at the call.
   * @param sample - The sample.
   * @returns The wall clock.
   */
  takenAt(sample: DatedSample): number {
    const { clock } = this

    if (clock === undefined) {
      return sample.wallClock ?? wallClockAt(sample.arrival)
    }

    const moment = clock.origin + sample.presentation

    if (!clock.stated) {
      return wallClockAt(moment / 1000)
    }

    const date = Math.round(moment / 1000)

    return (sample.wallClock !== undefined) && (Math.abs(sample.wallClock - date) <= 1)
      ? sample.wallClock
      : date
  }

  // The buffer's tier as its sentences name it.
  private get tierName(): string {
    return `the video tier ${this.tierId} of the video sensor "${this.sensorUUID}"`
  }

  // Whether the head keyframe stands at or before the newest picture's time less the span.
  private get holdsSpan(): boolean {
    const head = this.keyframes[0]

    return (head !== undefined) && (this.newest !== undefined) && (head.time <= this.newest.time - this.spanTime * 1000)
  }

  // Whether the buffer holds a run of some track, from that track's first sample until the run ends.
  private get holdsRun(): boolean {
    return (this.runs.video !== undefined) || (this.runs.audio !== undefined)
  }

  // How far back the buffer reaches from its newest picture to its head keyframe, in microseconds.
  private get reach(): number {
    const head = this.keyframes[0]

    return (head === undefined) || (this.newest === undefined)
      ? 0
      : this.newest.time - head.time
  }

  /* Reads a sample into its track's run. The sample before it takes the distance to this decode time as its duration, whatever the stream stated, since a
   * muxer that cuts a fragment at every frame can state 0, or half a step, before a decode time that moves on by a whole one, and is settled. The sample
   * stands unsettled until the next arrives, with the duration the stream states as its stand-in, or the duration of the sample before it when it states
   * 0 or none, and a run's newest picture holds one too, which a segment closed as it stands at the end of a run reads.
   */
  private follow(medium: StreamTierMedium, kept: KeptSample): void {
    const run = this.runs[medium]

    if (run !== undefined) {
      run.newest.duration = Number(kept.decodeTime - run.newest.decodeTime)
      run.newest.settled = true
    }

    if ((kept.duration === undefined) || (kept.duration === 0)) {
      kept.duration = run?.newest.duration
    }

    if (run === undefined) {
      this.runs[medium] = { newest: kept, delay: 0 }

      return
    }

    run.newest = kept
  }

  /* Reads a picture into its run's clock. Its reading is its moment less its presentation time, in whole microseconds: its stated wall clock where it
   * carries one, and its arrival on the steady clock, rounded to a whole microsecond, while its run states none. The run's first picture sets the clock,
   * and its first that states a wall clock starts it again from its own reading, after which a picture that states none reads nothing. A reading earlier
   * than the clock moves it there at once, and a later one moves it later by the allowance for the presentation time the run's highest has risen by since
   * the clock last read a picture, rounded down, never past the reading, which means a picture presented before an earlier one passes none.
   */
  private readClock({ arrival, presentation, wallClock }: KeptSample): void {
    const { clock } = this
    const stated = wallClock !== undefined

    if (!stated && (clock?.stated === true)) {
      return
    }

    const reading = stated
      ? wallClock * 1000 - presentation
      : Math.round(arrival * 1000) - presentation

    if ((clock === undefined) || (stated && !clock.stated)) {
      this.clock = { highest: presentation, origin: reading, stated }

      return
    }

    const passed = Math.max(presentation - clock.highest, 0)

    clock.highest += passed
    clock.origin = Math.min(reading, clock.origin + Math.floor(passed * CLOCK_ALLOWANCE / 1000))
  }

  /* Keeps a picture: one that arrives while the buffer holds no keyframe is passed over unless it is one, which opens the buffer and drops the sound kept
   * before it timed before it. The head then moves to the latest keyframe the span rule allows, and the ceilings are read.
   */
  private keepPicture(kept: KeptSample): void {
    if (this.keyframes.length === 0) {
      if (!kept.sync) {
        return
      }

      this.dropBefore(kept)
    }

    this.kept.push(kept)
    this.octetCount += kept.data.length
    this.newest = kept

    if (kept.sync) {
      this.keyframes.push(kept)
    }

    this.advance()
    this.bound()
  }

  // Moves the head to the latest keyframe at or before the newest picture's time less the span, and no further than the earliest keyframe a place stands
  // at, setting the pictures before it apart and dropping the sound timed before it.
  private advance(): void {
    if (this.newest === undefined) {
      return
    }

    const latest = this.newest.time - this.spanTime * 1000
    let head = 0

    while ((head + 1 < this.keyframes.length) && (this.keyframes[head + 1].time <= latest) && !this.standsAt(this.keyframes[head])) {
      head++
    }

    if (head > 0) {
      this.keyframes.splice(0, head)
      this.dropBefore(this.keyframes[0], true)
    }
  }

  /* Asks each place, at a fragment's end, where the pictures it holds back begin, and keeps of the pictures before the head
   * only those a reader may still open from: every one goes where the head's keyframe stands before the lowest answer, and otherwise
   * those before the latest keyframe among them that stands before it, all of them staying where none does.
   */
  private askHeldFrom(): void {
    if (this.beforeHead.length === 0) {
      return
    }

    let heldFrom = Number.POSITIVE_INFINITY

    this.tell((place) => {
      heldFrom = Math.min(heldFrom, place.heldFrom?.() ?? Number.POSITIVE_INFINITY)
    })

    if (this.keyframes[0].order < heldFrom) {
      this.letGoBeforeHead()

      return
    }

    const from = this.beforeHead.findLastIndex(stretch => stretch[0].order < heldFrom)

    if (from > 0) {
      for (const stretch of this.beforeHead.splice(0, from)) {
        for (const sample of stretch) {
          this.beforeHeadOctets -= sample.data.length
        }
      }
    }
  }

  // Lets every picture kept before the head go.
  private letGoBeforeHead(): void {
    this.beforeHead = []
    this.beforeHeadOctets = 0
  }

  // Whether a place stands at a keyframe.
  private standsAt(keyframe: KeptSample): boolean {
    for (const place of this.places) {
      if (place.keyframe === keyframe) {
        return true
      }
    }

    return false
  }

  // Keeps a sound unless it is timed before the head keyframe, and reads the ceilings.
  private keepSound(kept: KeptSample): void {
    const head = this.keyframes[0]

    if ((head !== undefined) && (kept.time < head.time)) {
      return
    }

    this.kept.push(kept)
    this.octetCount += kept.data.length
    this.bound()
  }

  /* Drops from the head to the next keyframe while the buffer passes a ceiling, and everything once it holds no later keyframe, telling each place of the
   * trim once for an episode, named by the first ceiling it passed. The pictures before the head count toward the octet ceiling, and a ceiling passed
   * while the buffer keeps any lets every one of them go first, a drop that is no trim: it tells no place, opens no episode and takes no place off, since
   * no place stands among them, and the ceilings are then read again. An episode ends at a sample that drops nothing from the head while the buffer holds
   * its span. A drop of a place's keyframe takes the place off before the places are told, and the place is told it is displaced once the step has
   * finished. The sentence says the buffer holds less than its prebuffer only for a span that has one.
   */
  private bound(): void {
    const longest = longestReach(this.spanTime)
    const reachLimit = longest * 1000
    const octetLimit = longest * OCTETS_PER_MILLISECOND
    let passed: 'octets' | 'reach' | undefined

    for (;;) {
      const over = this.reach > reachLimit
        ? 'reach'
        : this.octetCount + this.beforeHeadOctets > octetLimit
          ? 'octets'
          : undefined

      if (over === undefined) {
        break
      }

      if (this.beforeHead.length > 0) {
        this.letGoBeforeHead()
        continue
      }

      passed ??= over

      if (this.keyframes.length > 1) {
        this.displaceAt(this.keyframes[0])
        this.keyframes.shift()
        this.dropBefore(this.keyframes[0])
      } else {
        this.displaceAt()
        this.clear()
      }
    }

    if (passed === undefined) {
      if (this.trimming && this.holdsSpan) {
        this.trimming = false
      }

      return
    }

    if (this.trimming) {
      return
    }

    this.trimming = true

    const prebuffer = this.spanTime > 0
    const ceiling = passed === 'reach'
      ? `reached back more than ${prebuffer ? 'its prebuffer and ' : ''}the ${KEYFRAME_ALLOWANCE / 1000}-second keyframe allowance between the stream's `
      + 'keyframes'
      : `held more than its ceiling of ${octetLimit} octets`
    const sentence = `The camera buffer of ${this.tierName} ${ceiling}: it dropped its oldest samples up to a later keyframe, or every sample without `
      + `one${prebuffer ? ', and holds less than its prebuffer' : ''}.`

    this.tell(place => place.trimmed?.(sentence))
  }

  // Takes off each place a trim passes: the places standing at the keyframe the trim drops, or with none given, every place that stands at a keyframe.
  private displaceAt(dropped?: KeptSample): void {
    for (const place of this.places) {
      if ((place.keyframe !== undefined) && ((dropped === undefined) || (place.keyframe === dropped))) {
        this.takeOff(place)
      }
    }
  }

  /* Makes one call of each place in the order the places were taken, skipping a place given up or taken off since the walk began. No place is told
   * anything once it is off the buffer, whatever a reader does inside its call. A call that throws takes its place off and is reported once as a
   * library-failure problem: it never reaches the plugin's write, and the place is told it is displaced once the step has finished.
   */
  private tell(call: (place: BufferPlace) => void): void {
    for (const place of this.places) {
      if (!this.places.includes(place)) {
        continue
      }

      try {
        call(place)
      } catch (error) {
        this.takeOff(place)
        this.reporter.failure('library-failure', `A reader of the camera buffer of ${this.tierName} failed to take the buffer's step, and its place is taken off`,
          error, this.fields)
      }
    }
  }

  // Takes a place off the buffer, which then holds no head for it and tells it nothing more but its displacement once the step has finished.
  private takeOff(place: BufferPlace): void {
    this.places = this.places.filter(other => other !== place)
    this.displacing.push(place)
  }

  // Tells each place a step took off that it is displaced, once the step has finished. A throw from that call is reported once as a library-failure
  // problem and goes no further.
  private displace(): void {
    if (this.displacing.length === 0) {
      return
    }

    const displaced = this.displacing

    this.displacing = []

    for (const place of displaced) {
      try {
        place.displaced()
      } catch (error) {
        this.reporter.failure('library-failure', `A reader of the camera buffer of ${this.tierName} failed to take the end of its place`, error, this.fields)
      }
    }
  }

  // Keeps the pictures from a keyframe on, in their order, and the sound timed at or after it, recounting the octets kept, and where the span rule moved
  // the head, sets the pictures before it apart behind those already set apart, each keyframe among them opening a stretch the pictures after it join.
  private dropBefore(head: KeptSample, setApart = false): void {
    const kept: KeptSample[] = []
    let reached = false
    let octets = 0

    for (const sample of this.kept) {
      reached ||= sample === head

      const picture = sample.track.medium === 'video'
      const keep = picture
        ? reached
        : sample.time >= head.time

      if (keep) {
        kept.push(sample)
        octets += sample.data.length
      } else if (setApart && picture) {
        // A stretch is always open for a picture that is no keyframe: the buffer passes over such a picture while it holds no keyframe and keeps the
        // pictures from its head on, which means the first picture a move sets apart is the head it moves from, a keyframe.
        if (sample.sync) {
          this.beforeHead.push([sample])
        } else {
          this.beforeHead.at(-1)!.push(sample)
        }

        this.beforeHeadOctets += sample.data.length
      }
    }

    this.kept = kept
    this.octetCount = octets
  }

  // Ends the run and drops every sample, each place told of the end while the buffer still holds the run. The run's clock ends once each place has heard
  // of the end, since a place dates the run's samples inside that call.
  private endRun(): void {
    this.runs = {}
    this.tell(place => place.ending?.())
    this.clock = undefined
    this.clear()
  }

  // Drops every sample, the pictures before the head among them, the run's reading of each track staying.
  private clear(): void {
    this.kept = []
    this.keyframes = []
    this.letGoBeforeHead()
    this.newest = undefined
    this.octetCount = 0
  }
}

/**
 * How far back a tier's buffer of a span may reach from its newest picture: its span and the keyframe allowance. A buffer reaching back further drops its
 * head keyframe, which means no stretch from a keyframe it keeps to its newest picture reaches back further.
 * @param span - The buffer's span, in milliseconds.
 * @returns The reach, in milliseconds.
 */
export function longestReach(span: number): number {
  return span + KEYFRAME_ALLOWANCE
}

// The wall clock at a moment of the steady clock, in whole milliseconds since the Unix epoch: the wall clock less the steady clock's time since that moment,
// each clock read at the call, which keeps the answer true across a step of the wall clock since the moment.
function wallClockAt(moment: number): number {
  return Date.now() - Math.round(performance.now() - moment)
}

// A sample as the buffer keeps it: its own octets and times, with its decode time in microseconds and its `presentation`, its presentation time in
// microseconds read once here as the stream reader reads it for the live path, the moment it arrived, the fragment it arrived in, its place in the delivery
// order, the wall clock its stream states for it, where it states one, and the mark of a recording's lead-up, where its demand marks it. Each shape is a
// literal of its own, which builds a kept sample once and leaves out a wall clock its stream does not state and a mark the sample does not carry rather
// than holding them undefined. A marked sample with no wall clock is a sound that states no time, which a recording's demand marks inside its lead-up
// window up to its first video that is no lead-up, whether or not lead-up video came before it.
function keptOf(sample: Mp4StreamSample, moment: number, fragment: number, order: number, leadUp: boolean): KeptSample {
  const { compositionOffset, data, decodeTime, duration, sync, track, wallClock } = sample
  const time = Number(decodeTime * MICROSECONDS / BigInt(track.timescale))
  // A sample with no composition offset is presented at its decode time, which spares it a second division on the path every sample takes.
  const presentation = (compositionOffset === 0)
    ? time
    : timeOf(sample)

  if (leadUp) {
    return wallClock === undefined
      ? {
          arrival: moment,
          compositionOffset,
          data,
          decodeTime,
          duration,
          fragment,
          leadUp,
          order,
          presentation,
          settled: false,
          sync,
          time,
          track,
        }
      : {
          arrival: moment,
          compositionOffset,
          data,
          decodeTime,
          duration,
          fragment,
          leadUp,
          order,
          presentation,
          settled: false,
          sync,
          time,
          track,
          wallClock,
        }
  }

  return wallClock === undefined
    ? {
        arrival: moment,
        compositionOffset,
        data,
        decodeTime,
        duration,
        fragment,
        order,
        presentation,
        settled: false,
        sync,
        time,
        track,
      }
    : {
        arrival: moment,
        compositionOffset,
        data,
        decodeTime,
        duration,
        fragment,
        order,
        presentation,
        settled: false,
        sync,
        time,
        track,
        wallClock,
      }
}

// A muxer can release the last samples before a pause alongside the first after it. Keep the unused part of the wait on this track until its
// decode time catches up. Taking the longer wait rather than adding the two keeps ordinary arrival jitter from accumulating across the run.
function jumped(run: TrackRun, kept: KeptSample): boolean {
  const elapsed = (kept.arrival - run.newest.arrival) * 1000
  const advance = kept.time - run.newest.time
  const available = Math.max(elapsed, run.delay)

  run.delay = Math.max(0, available - advance)

  return advance > available + JUMP_LIMIT
}
