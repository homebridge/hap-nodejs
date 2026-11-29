import type { Mp4Box, Mp4SampleEntry, Mp4Track, Mp4TrackBox, Mp4TrackFragment } from '../mp4/mp4Boxes.js'

import { Buffer } from 'node:buffer'

import { ntpSpan, ntpTime } from '../../util/ntp.js'
import { readTrackBoxEntry, readTrackBoxes, readTrackDefaults, readTrackFragments, readVideoTrackBox, walkBoxes } from '../mp4/mp4Boxes.js'

/**
 * What the writer read of an initialization segment in the walk that wrote it.
 */
export interface WrittenInitialization {
  /**
   * The segment's bytes in the written packet, every box up to and including its `moov`.
   */
  bytes: Buffer
  /**
   * The video track the writer times.
   */
  video: Mp4Track
  /**
   * Each track's default sample duration, by track identifier.
   */
  trackDefaults: ReadonlyMap<number, number>
  /**
   * Each track's first sample entry, by track identifier, every track of the segment keyed and one whose entry is absent or does not read holding none.
   */
  sampleEntries: ReadonlyMap<number, Mp4SampleEntry | undefined>
}

/**
 * What the writer read of a media fragment in the walk that wrote it.
 */
export interface WrittenFragment {
  /**
   * The fragment's bytes in the written packet, from the `prft` box written before it to the end of its `mdat`.
   */
  bytes: Buffer
  /**
   * The NTP time the written `prft` box carries, reduced modulo 2^64.
   */
  ntpTime: bigint
  /**
   * The fragment's runs, each with its duration when its samples give one.
   */
  runs: Mp4TrackFragment[]
}

/**
 * A packet as the writer wrote it, with what its one walk read.
 */
export interface WrittenPacket {
  /**
   * The bytes to send.
   */
  bytes: Buffer
  /**
   * The initialization segment the packet holds, when it holds one.
   */
  initialization?: WrittenInitialization
  /**
   * Each fragment the packet holds, in order, none for a packet passed as it came.
   */
  fragments: WrittenFragment[]
}

// The box written before each fragment: version 1 with flags 24, then the video track's identifier, the NTP time and the media time, 32 bytes in all.
const PRFT_SIZE = 32
const PRFT_VERSION_AND_FLAGS = 0x01000018

// The contract each refused packet breaks. A fragment the writer cannot time would break the clock a hub counts from the recording's first box onward.
const CONTRACT_ERRORS = {
  beforeInitialization: 'The recording yielded a media fragment before any initialization segment.',
  noVideoTrack: 'The recording yielded an initialization segment with no video track.',
  unreadable: 'The recording yielded a packet whose boxes cannot be read.',
  untimeable: 'The recording yielded a media fragment with no decode time for its video track.',
} as const

// Reads boxes through the box reader, whose refusal of a malformed box is the unreadable packet's contract error.
function readable<T>(read: () => T): T {
  try {
    return read()
  } catch (error) {
    throw new Error(CONTRACT_ERRORS.unreadable, { cause: error })
  }
}

// A track's sample entry informs a playlist and times nothing: a track that describes none, or an entry the box reader refuses, holds none rather than
// refusing the recording a hub pulls. Every track is keyed from the one read of the moov's tracks the video track is taken from. A playlist names each
// track's codec or none of them, and a track whose identifier an earlier track carries keeps the earlier track's entry.
function sampleEntriesOf(packet: Buffer, trackBoxes: readonly Mp4TrackBox[]): Map<number, Mp4SampleEntry | undefined> {
  const entries = new Map<number, Mp4SampleEntry | undefined>()

  for (const trackBox of trackBoxes) {
    const { id } = trackBox.track

    if (entries.has(id)) {
      continue
    }

    let entry: Mp4SampleEntry | undefined

    try {
      entry = readTrackBoxEntry(packet, trackBox)
    } catch {
      // An entry the box reader refuses leaves the track holding none.
    }

    entries.set(id, entry)
  }

  return entries
}

/**
 * Writes a producer reference time box before each media fragment of one recording stream, the box a hub reads the recording's clock from. The video
 * track and its timescale come from the latest initialization segment. The clock is one anchor plus each fragment's decode time: the anchor is the wall
 * clock handed with the stream's first stamped fragment, the one its first picture is stamped at, less that fragment's decode time, and every later box
 * counts on from the first by the recording's own timeline.
 *
 * A packet holding no boxes, the one-byte end marker among them, or boxes holding neither an initialization segment nor a fragment, goes out as it came.
 * Every other packet the writer cannot place a box in, or time, is refused with an error naming the contract it breaks.
 *
 * The walk that writes a packet is the only walk of it on the stream, which is why it also answers what it read, for the served recording a camera keeps for its
 * clips: each initialization segment's tracks and each fragment's place in the written bytes, its time and its runs' durations.
 */
export class ProducerReferenceTimeWriter {
  private video?: { id: number, timescale: bigint }

  private trackDefaults: ReadonlyMap<number, number> = new Map()

  private anchor?: bigint

  /**
   * Answers the packet to send in place of one the recording yielded.
   * @param packet - The packet as the delegate yielded it.
   * @param wallClock - The wall clock the packet's first picture is stamped at, in whole milliseconds since the Unix epoch, which only the stream's first
   * stamped fragment uses.
   * @returns The packet with a `prft` box written immediately before each `moof` box, or the packet itself.
   * @throws Error naming the contract a packet breaks: a fragment before any initialization segment, one with no decode time for the video track, an
   * initialization segment with no video track, or boxes that cannot be read.
   */
  write(packet: Buffer, wallClock: number): Buffer {
    return this.writePacket(packet, wallClock).bytes
  }

  /**
   * Writes a packet as {@link write} does and answers what its walk read beside the bytes to send.
   * @param packet - The packet as the delegate yielded it.
   * @param wallClock - The wall clock the packet's first picture is stamped at, in whole milliseconds since the Unix epoch, which only the stream's first
   * stamped fragment uses.
   * @returns The bytes to send, and the initialization segment and fragments they hold; a packet passed as it came carries no reading.
   * @throws Error naming the contract a packet breaks, as {@link write} does.
   */
  writePacket(packet: Buffer, wallClock: number): WrittenPacket {
    const walk = walkBoxes(packet)
    const fragment = walk.boxes.some(box => box.type === 'moof')
    const moov = walk.boxes.find(box => box.type === 'moov')

    // A walk that read an initialization segment or a fragment and then ended short is refused here, because passing it would leave the stream's next
    // fragment refused as one before any initialization segment, a contract the plugin did not break.
    if (!walk.complete) {
      if (fragment || moov !== undefined) {
        throw new Error(CONTRACT_ERRORS.unreadable)
      }

      return { bytes: packet, fragments: [] }
    }

    if (moov === undefined && !fragment) {
      return { bytes: packet, fragments: [] }
    }

    let initialization: Omit<WrittenInitialization, 'bytes'> | undefined

    if (moov !== undefined) {
      const trackBoxes = readable(() => readTrackBoxes(packet, moov))
      const video = readVideoTrackBox(trackBoxes)?.track

      if (video === undefined) {
        throw new Error(CONTRACT_ERRORS.noVideoTrack)
      }

      this.video = {
        id: video.id,
        timescale: BigInt(video.timescale),
      }
      this.trackDefaults = readable(() => readTrackDefaults(packet, moov))
      initialization = {
        sampleEntries: sampleEntriesOf(packet, trackBoxes),
        trackDefaults: this.trackDefaults,
        video,
      }
    }

    // Each part written and where the readings lie in the written bytes: the initialization segment's end, and each fragment from its box to its mdat.
    const parts: Buffer[] = []
    const stamped: { end: number, ntpTime: bigint, runs: Mp4TrackFragment[], start: number }[] = []
    let length = 0
    let initializationEnd = 0
    let open: (typeof stamped)[number] | undefined

    for (const box of walk.boxes) {
      if (box.type === 'moof') {
        const { bytes, ntpTime, runs } = this.stamp(packet, box, wallClock)

        open = { end: 0, ntpTime, runs, start: length }
        stamped.push(open)
        parts.push(bytes)
        length += bytes.length
      }

      parts.push(packet.subarray(box.start, box.end))
      length += box.end - box.start

      if (box.type === 'moov') {
        initializationEnd = length
      }

      // A fragment's bytes run to the end of its moof, and on to the end of the first mdat that follows it.
      if (open !== undefined && (box.type === 'moof' || box.type === 'mdat')) {
        open.end = length
        open = box.type === 'mdat'
          ? undefined
          : open
      }
    }

    const bytes = Buffer.concat(parts, length)

    return {
      bytes,
      fragments: stamped.map(({ end, ntpTime, runs, start }) => ({
        bytes: bytes.subarray(start, end),
        ntpTime,
        runs,
      })),
      initialization: initialization === undefined
        ? undefined
        : {
            ...initialization,
            bytes: bytes.subarray(0, initializationEnd),
          },
    }
  }

  // The box for one fragment, the anchor set at the stream's first, with the time it carries and the fragment's runs. Each 64-bit word is written modulo
  // 2^64: the NTP time wraps with its era.
  private stamp(packet: Buffer, moof: Mp4Box, wallClock: number): { bytes: Buffer, ntpTime: bigint, runs: Mp4TrackFragment[] } {
    const video = this.video

    if (video === undefined) {
      throw new Error(CONTRACT_ERRORS.beforeInitialization)
    }

    const runs = readable(() => readTrackFragments(packet, moof, this.trackDefaults))
    const decodeTime = runs.find(run => run.trackId === video.id)?.baseMediaDecodeTime

    if (decodeTime === undefined) {
      throw new Error(CONTRACT_ERRORS.untimeable)
    }

    const elapsed = ntpSpan(decodeTime, video.timescale)

    this.anchor ??= ntpTime(wallClock) - elapsed

    const time = BigInt.asUintN(64, this.anchor + elapsed)
    const box = Buffer.alloc(PRFT_SIZE)

    box.writeUInt32BE(PRFT_SIZE, 0)
    box.write('prft', 4, 'latin1')
    box.writeUInt32BE(PRFT_VERSION_AND_FLAGS, 8)
    box.writeUInt32BE(video.id, 12)
    box.writeBigUInt64BE(time, 16)
    box.writeBigUInt64BE(BigInt.asUintN(64, decodeTime), 24)

    return { bytes: box, ntpTime: time, runs }
  }
}
