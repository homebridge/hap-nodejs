import type { Buffer } from 'node:buffer'

// A box header: a 32-bit size and a four-character type, then, when the size reads 1, the size as 64 bits.
const HEADER_SIZE = 8
export const LARGE_HEADER_SIZE = 16

/**
 * One box of a buffer, read in place: its type and where it starts, where its payload starts and where it ends, each an offset into that buffer.
 */
export interface Mp4Box {
  /**
   * The box's four-character type.
   */
  type: string
  /**
   * The offset of the box's first byte.
   */
  start: number
  /**
   * The offset of the box's payload, past its header.
   */
  payload: number
  /**
   * The offset just past the box's last byte.
   */
  end: number
}

/**
 * A box's header, as its first octets give it before the rest of the box is read.
 */
export interface Mp4BoxHeader {
  /**
   * The box's four-character type.
   */
  type: string
  /**
   * The octets the header takes: 16 when a 64-bit size follows the type, else 8.
   */
  length: number
  /**
   * The size the header declares, its own octets included, absent for a box whose 32-bit size of 0 runs it to the end of what holds it. A 64-bit size reads
   * exactly below 2^53 and, above it, still past any buffer's length. Every comparison with a length reads as the 64-bit size would.
   */
  size?: number
}

/**
 * The boxes one walk read in order, and whether they span every byte the walk was given.
 */
export interface Mp4BoxWalk {
  /**
   * Each box read before the walk ended.
   */
  boxes: Mp4Box[]
  /**
   * Whether every byte was read as a box. A size under its header's, a box running past the end, or a trailing fragment of a header ends the walk short.
   */
  complete: boolean
}

/**
 * A track of an initialization segment, as its `trak` box describes it.
 */
export interface Mp4Track {
  /**
   * The track's identifier, from its `tkhd` box.
   */
  id: number
  /**
   * The track's timescale in units per second, from its `mdhd` box.
   */
  timescale: number
  /**
   * The track's handler type from its `hdlr` box, `vide` for video and `soun` for audio.
   */
  handler: string
}

/**
 * A track of an initialization segment beside the `trak` box it was read from, which its sample entry and parameter sets are read from.
 */
export interface Mp4TrackBox {
  /**
   * The track, as its `trak` box describes it.
   */
  track: Mp4Track
  /**
   * The `trak` box the track was read from.
   */
  trak: Mp4Box
}

/**
 * A track's run of a media fragment, as its `traf` box describes it.
 */
export interface Mp4TrackFragment {
  /**
   * The identifier of the track the run belongs to, from its `tfhd` box.
   */
  trackId: number
  /**
   * The decode time of the run's first sample in the track's timescale, from its `tfdt` box, when it has one.
   */
  baseMediaDecodeTime?: bigint
  /**
   * The run's duration in the track's timescale, the sum of its samples' durations across its `trun` boxes, read whenever every sample's duration has a
   * source: the sample's own, else the run's default from `tfhd`, else the track's default from `trex` when the caller passes the initialization
   * segment's track defaults.
   */
  duration?: bigint
}

/**
 * A producer reference time box, `prft`, as the box reader reads it: the NTP time that stands at a media time of one track.
 */
export interface Mp4ProducerReferenceTime {
  /**
   * The identifier of the track whose timescale the media time counts in.
   */
  readonly trackId: number
  /**
   * The NTP time, a 64-bit value in 32.32 fixed point.
   */
  readonly ntpTime: bigint
  /**
   * The media time the NTP time stands at, in the track's timescale: 32 bits in version 0 and 64 bits in version 1.
   */
  readonly mediaTime: bigint
  /**
   * The box's version, which decides the width of its media time.
   */
  readonly version: 0 | 1
}

/**
 * A track's first sample entry, as its `stsd` box describes it.
 */
export interface Mp4SampleEntry {
  /**
   * The entry's four-character type, like `avc1` or `mp4a`.
   */
  type: string
  /**
   * A video entry's width in pixels.
   */
  width?: number
  /**
   * A video entry's height in pixels.
   */
  height?: number
  /**
   * The entry's codec as an RFC 6381 codecs parameter names it: an `avc1` entry's profile, compatibility and level from its `avcC` box, an `hvc1` or
   * `hev1` entry's profile, compatibility, tier, level and constraints from its `hvcC` box as ISO/IEC 14496-15 writes them, an `mp4a` entry's MPEG-4
   * audio object type from its `esds` box, or an `Opus` entry's own type, which carries no parameters. Any other entry has none.
   */
  codec?: string
  /**
   * An `Opus` entry's output channel count, from its `dOps` box, absent for an entry holding none.
   */
  channels?: number
}

/**
 * A sample's defaults, as a `trex` box gives them for every sample of its track or a `tfhd` box for every sample of its run, each absent where the box
 * names none.
 */
export interface Mp4SampleDefaults {
  /**
   * The sample's duration in the track's timescale.
   */
  duration?: number
  /**
   * The sample's size in octets.
   */
  size?: number
  /**
   * The sample's flags, whose non-sync bit marks a sample that is no sync sample.
   */
  flags?: number
}

/**
 * An HEVC sample entry's parameter sets, as its `hvcC` decoder configuration record holds them, and the octets each NAL unit's length takes in its samples.
 */
export interface Mp4ParameterSets {
  /**
   * The octets each NAL unit's length takes before the unit in a sample, from the record's length size field.
   */
  nalLengthSize: number
  /**
   * The parameter sets in the record's order, each a view of the buffer holding the box: each array's units of an `hvcC` box.
   */
  units: Buffer[]
}

/**
 * One sample of a track's run, as a fragment's `trun` box and the defaults behind it describe it.
 */
export interface Mp4Sample {
  /**
   * The offset of the sample's first octet from the first octet of the `moof` box describing it.
   */
  offset: number
  /**
   * The sample's size in octets.
   */
  size: number
  /**
   * The sample's decode time in the track's timescale.
   */
  decodeTime: bigint
  /**
   * The sample's duration in the track's timescale, its own in its `trun`, else its run's default in `tfhd`, else its track's in `trex`, absent when none
   * of them states one.
   */
  duration?: number
  /**
   * The time from the sample's decode time to its presentation in the track's timescale, unsigned in a version 0 `trun` and signed in version 1.
   */
  compositionOffset: number
  /**
   * Whether the sample is a sync sample, one decoded with nothing before it: its flags' non-sync bit is clear.
   */
  sync: boolean
}

/**
 * What the sample reader takes beside a `moof` box: the track whose samples it reads, the defaults its initialization segment gives, the decode time its
 * fragments so far end at, and the most of the track's samples one fragment may hold.
 */
export interface Mp4SampleOptions {
  /**
   * The identifier of the track whose samples are read.
   */
  trackId: number
  /**
   * Each track's defaults, as {@link readSampleDefaults} reads them, the last source of a sample's size, duration and flags, after the sample's own and the
   * run's `tfhd` default. Another track's sizes place a run that follows its data.
   */
  defaults?: ReadonlyMap<number, Mp4SampleDefaults>
  /**
   * The decode time the track's last run ended at, which a `traf` with no `tfdt` continues from.
   */
  decodeTime?: bigint
  /**
   * Reads a version 0 `tfdt`'s decode time, a 32-bit counter, on the track's own timeline, for a caller that carries the counter on across its wrap. A
   * version 1 `tfdt`'s 64 bits are read as they stand, and without this a version 0 one's are too.
   */
  counter?: (value: bigint) => bigint
  /**
   * The most samples of the track one fragment may hold, counted across every `traf` and `trun` of the track in the box. A run that would take the
   * track's samples past it is refused before any of its samples is read.
   */
  limit: number
}

/**
 * What the parameter set reader takes beside a track's `trak` box: the octets its caller puts before each set and the most octets the sets may take with their lengths,
 * the bound the caller puts on what it copies the sets into.
 */
export interface Mp4ParameterSetOptions {
  /**
   * The octets of the length the caller puts before each set.
   */
  lengthSize: number
  /**
   * The most octets the sets may take, each behind its length. A record whose sets pass it is refused as the set that passes it is read, before any set
   * after it is.
   */
  limit: number
}

/**
 * A track's samples in one `moof` box, and the decode time they end at.
 */
export interface Mp4TrackSamples {
  /**
   * The track's samples in the box's order.
   */
  samples: Mp4Sample[]
  /**
   * The decode time the track's last sample ends at, which the next fragment's runs continue from: the decode time handed in for a box holding none of
   * the track's samples, and absent when the last sample's duration has no source.
   */
  decodeTime?: bigint
}

// The trun flags of the fields a run carries before its samples, and of each field a sample carries, in the order a sample holds them.
const TRUN_DATA_OFFSET = 0x1
const TRUN_FIRST_SAMPLE_FLAGS = 0x4
const TRUN_SAMPLE_DURATION = 0x100
const TRUN_SAMPLE_SIZE = 0x200
const TRUN_SAMPLE_FLAGS = 0x400
const TRUN_SAMPLE_COMPOSITION_OFFSET = 0x800
const TRUN_SAMPLE_FIELDS = [
  TRUN_SAMPLE_DURATION,
  TRUN_SAMPLE_SIZE,
  TRUN_SAMPLE_FLAGS,
  TRUN_SAMPLE_COMPOSITION_OFFSET,
] as const

// The tfhd flags of the fields after its track ID, each beside the octets it takes, in the order the box holds them, and of the base its runs count from.
const TFHD_BASE_DATA_OFFSET = 0x1
const TFHD_SAMPLE_DESCRIPTION_INDEX = 0x2
const TFHD_DEFAULT_SAMPLE_DURATION = 0x8
const TFHD_DEFAULT_SAMPLE_SIZE = 0x10
const TFHD_DEFAULT_SAMPLE_FLAGS = 0x20
const TFHD_FIELDS = [
  [TFHD_BASE_DATA_OFFSET, 8],
  [TFHD_SAMPLE_DESCRIPTION_INDEX, 4],
  [TFHD_DEFAULT_SAMPLE_DURATION, 4],
  [TFHD_DEFAULT_SAMPLE_SIZE, 4],
  [TFHD_DEFAULT_SAMPLE_FLAGS, 4],
] as const
const TFHD_DEFAULT_BASE_IS_MOOF = 0x20000

// The bit of a sample's flags that marks it as no sync sample, which ISO/IEC 14496-12 calls sample_is_non_sync_sample.
const SAMPLE_IS_NON_SYNC = 0x10000

// The refusal of a fragment whose runs count their data from an absolute place in a file, which a stream's reader has no file offsets to resolve.
const ABSOLUTE_DATA_OFFSET = 'An MP4 fragment places its data by an absolute file offset, which a stream cannot follow, and ffmpeg writes the layout a '
  + 'stream needs under its default_base_moof muxer flag.'

// The octets an hvcC record holds before its parameter sets, through its count of arrays, as ISO/IEC 14496-15 lays them out.
const HVCC_FIXED_FIELDS = 23

// The fixed fields of a video and of an audio sample entry, before the boxes it holds.
const VISUAL_ENTRY_FIELDS = 78
const AUDIO_ENTRY_FIELDS = 28

// The sample entry types an hvcC box describes, the bytes of a version 1 hvcC through its level, and the letter each profile space writes before its profile.
const HEVC_ENTRY_TYPES: ReadonlySet<string> = new Set(['hev1', 'hvc1'])
const HVCC_CODEC_FIELDS = 13
const HEVC_PROFILE_SPACES = ['', 'A', 'B', 'C'] as const

// The esds descriptor tags the audio object type is read through, and the object type indication of MPEG-4 audio.
const ES_DESCRIPTOR = 0x03
const DECODER_CONFIG_DESCRIPTOR = 0x04
const DECODER_SPECIFIC_INFO = 0x05
const MPEG4_AUDIO = 0x40

// The octets of a dOps box through its output channel count: its version, then the count.
const OPUS_CHANNELS_FIELDS = 2

/**
 * Walks the boxes laid end to end in a buffer, or in one stretch of it.
 * @param data - The buffer.
 * @param start - The offset the walk starts at.
 * @param end - The offset the walk ends at.
 * @returns The boxes read, and whether they span the stretch.
 */
export function walkBoxes(data: Buffer, start = 0, end = data.length): Mp4BoxWalk {
  const boxes: Mp4Box[] = []
  let offset = start

  while (offset < end) {
    const remaining = end - offset
    const header = readBoxHeader(data, offset, end)

    if (header === undefined) {
      return { boxes, complete: false }
    }

    const size = header.size ?? remaining

    if (size < header.length || size > remaining) {
      return { boxes, complete: false }
    }

    boxes.push({
      end: offset + size,
      payload: offset + header.length,
      start: offset,
      type: header.type,
    })
    offset += size
  }

  return { boxes, complete: true }
}

/**
 * Reads the header of the box at an offset, before the rest of the box is read: a 32-bit size and a four-character type, then, when the size reads 1, the
 * size as 64 bits.
 * @param data - The buffer.
 * @param start - The offset of the box's first octet.
 * @param end - The offset past the last octet the buffer holds of it.
 * @returns The header, or `undefined` when the stretch ends inside it.
 */
export function readBoxHeader(data: Buffer, start = 0, end = data.length): Mp4BoxHeader | undefined {
  if (end - start < HEADER_SIZE) {
    return undefined
  }

  const declared = data.readUInt32BE(start)
  const type = data.toString('latin1', start + 4, start + HEADER_SIZE)

  switch (declared) {
    case 0:
      return { length: HEADER_SIZE, type }

    case 1:
      return end - start < LARGE_HEADER_SIZE
        ? undefined
        : {
            length: LARGE_HEADER_SIZE,
            size: Number(data.readBigUInt64BE(start + HEADER_SIZE)),
            type,
          }

    default:
      return { length: HEADER_SIZE, size: declared, type }
  }
}

// The child boxes of a box, which must span its payload.
function childrenOf(data: Buffer, box: Mp4Box): Mp4Box[] {
  const walk = walkBoxes(data, box.payload, box.end)

  if (!walk.complete) {
    throw new RangeError(`An MP4 ${box.type} box holds a malformed box.`)
  }

  return walk.boxes
}

// The one child of a type a box must hold.
function childOf(data: Buffer, box: Mp4Box, type: string, children = childrenOf(data, box)): Mp4Box {
  const child = children.find(candidate => candidate.type === type)

  if (child === undefined) {
    throw new RangeError(`An MP4 ${box.type} box holds no ${type} box.`)
  }

  return child
}

// A full box's version and the offset of its fields, or why they cannot be read: a payload too short for its version, a version past 1, or a payload
// shorter than the fields its version holds.
function readFields(data: Buffer, box: Mp4Box, lengths: readonly [number, number]): { offset: number, version: 0 | 1 } | { refusal: string } {
  if (box.end - box.payload < 4) {
    return { refusal: `An MP4 ${box.type} box is too short for its version.` }
  }

  const version = data.readUInt8(box.payload)

  if (version !== 0 && version !== 1) {
    return { refusal: `An MP4 ${box.type} box has version ${version}, which the library does not read.` }
  }

  if (box.end - box.payload - 4 < lengths[version]) {
    return { refusal: `An MP4 ${box.type} box is too short for its fields.` }
  }

  return { offset: box.payload + 4, version }
}

// A full box's version, refused past 1, and the offset of its fields, refused when the payload is shorter than the fields a version holds.
function fieldsOf(data: Buffer, box: Mp4Box, lengths: readonly [number, number]): { offset: number, version: 0 | 1 } {
  const fields = readFields(data, box, lengths)

  if ('refusal' in fields) {
    throw new RangeError(fields.refusal)
  }

  return fields
}

// The 24 bits of flags after a full box's version, read once the box is known to hold them.
function flagsOf(data: Buffer, box: Mp4Box): number {
  return data.readUIntBE(box.payload + 1, 3)
}

// The offset past a full box's creation and modification times, 32 bits each in version 0 and 64 bits each in version 1.
function pastTimes({ offset, version }: { offset: number, version: 0 | 1 }): number {
  return version === 1
    ? offset + 16
    : offset + 8
}

// A track's identifier, timescale and handler type, from its trak's tkhd, mdia/mdhd and mdia/hdlr.
function readTrack(data: Buffer, trak: Mp4Box): Mp4Track {
  // A tkhd's track ID and an mdhd's timescale each follow the box's two times.
  const tkhd = fieldsOf(data, childOf(data, trak, 'tkhd'), [12, 20])
  const mdia = childOf(data, trak, 'mdia')
  const mdhd = fieldsOf(data, childOf(data, mdia, 'mdhd'), [12, 20])
  // An hdlr's handler type follows 32 bits of pre-definition, the same in either version.
  const hdlr = fieldsOf(data, childOf(data, mdia, 'hdlr'), [8, 8])

  return {
    handler: data.toString('latin1', hdlr.offset + 4, hdlr.offset + 8),
    id: data.readUInt32BE(pastTimes(tkhd)),
    timescale: data.readUInt32BE(pastTimes(mdhd)),
  }
}

/**
 * Reads each track of a `moov` box once, its identifier, timescale and handler type from `tkhd`, `mdia`/`mdhd` and `mdia`/`hdlr`, versions 0 and 1, beside
 * the `trak` box it came from: its sample entry and parameter sets are read from that box alone, a track whose identifier an earlier track carries among
 * them.
 * @param data - The buffer holding the box.
 * @param moov - The `moov` box.
 * @returns The tracks and their `trak` boxes in order.
 * @throws RangeError for a malformed box, a box missing or a version past 1.
 */
export function readTrackBoxes(data: Buffer, moov: Mp4Box): Mp4TrackBox[] {
  return childrenOf(data, moov).filter(box => box.type === 'trak').map(trak => ({
    track: readTrack(data, trak),
    trak,
  }))
}

/**
 * Reads each track's default sample duration from a `moov` box's `mvex`/`trex` boxes, which a fragmented file's runs fall back on.
 * @param data - The buffer holding the box.
 * @param moov - The `moov` box.
 * @returns Each default sample duration by track identifier, none when the box holds no `mvex`.
 * @throws RangeError for a malformed box or a `trex` too short for its fields.
 */
export function readTrackDefaults(data: Buffer, moov: Mp4Box): Map<number, number> {
  return new Map(Array.from(trackExtendsOf(data, moov), ([trackId, { duration }]) => [trackId, duration]))
}

/**
 * Reads each track's sample defaults from a `moov` box's `mvex`/`trex` boxes, which a fragmented file's samples fall back on: the default duration, and
 * the default size and flags a `trex` long enough for them holds.
 * @param data - The buffer holding the box.
 * @param moov - The `moov` box.
 * @returns Each track's defaults by track identifier, none when the box holds no `mvex`.
 * @throws RangeError for a malformed box or a `trex` too short for its default duration.
 */
export function readSampleDefaults(data: Buffer, moov: Mp4Box): Map<number, Mp4SampleDefaults> {
  return trackExtendsOf(data, moov)
}

// A track's defaults as its trex gives them, every trex holding a default duration.
type TrackExtends = Mp4SampleDefaults & { duration: number }

/* Each trex of a moov's mvex, by track identifier: the one parse of the box, which every reader of the track defaults answers from. A trex holds the track
 * ID and the default sample description index before the default sample duration, size and flags. One too short for its duration is refused, and one too
 * short for its size or its flags names none.
 */
function trackExtendsOf(data: Buffer, moov: Mp4Box): Map<number, TrackExtends> {
  const defaults = new Map<number, TrackExtends>()
  const mvex = childrenOf(data, moov).find(box => box.type === 'mvex')

  if (mvex === undefined) {
    return defaults
  }

  for (const trex of childrenOf(data, mvex).filter(box => box.type === 'trex')) {
    const { offset } = fieldsOf(data, trex, [12, 12])
    const track: TrackExtends = {
      duration: data.readUInt32BE(offset + 8),
    }

    if (trex.end - offset >= 16) {
      track.size = data.readUInt32BE(offset + 12)
    }

    if (trex.end - offset >= 20) {
      track.flags = data.readUInt32BE(offset + 16)
    }

    defaults.set(data.readUInt32BE(offset), track)
  }

  return defaults
}

// One byte of an esds box, refused at or past the end of the descriptor holding it.
function esdsByte(data: Buffer, at: number, end: number): number {
  if (at >= end) {
    throw new RangeError('An MP4 esds box is too short for its fields.')
  }

  return data.readUInt8(at)
}

// One descriptor of an esds box: its tag, then its length in up to four bytes of seven bits each, a set high bit saying another byte follows.
function readDescriptor(data: Buffer, start: number, end: number): Mp4Box & { tag: number } {
  const tag = esdsByte(data, start, end)
  let cursor = start + 1
  let length = 0

  for (let read = 0; read < 4; read++) {
    const byte = esdsByte(data, cursor++, end)

    length = (length << 7) | (byte & 0x7F)

    if ((byte & 0x80) === 0) {
      break
    }
  }

  if (cursor + length > end) {
    throw new RangeError('An MP4 esds box is too short for its fields.')
  }

  return {
    end: cursor + length,
    payload: cursor,
    start,
    tag,
    type: 'esds',
  }
}

/* An mp4a entry's codec from its esds box. The ES descriptor holds its flags' optional fields, then the decoder config descriptor, whose object type
 * indication names MPEG-4 audio and whose decoder specific info opens with the audio object type: five bits, or 32 plus the next six when those read 31.
 */
function audioCodecOf(data: Buffer, esds: Mp4Box): string | undefined {
  const { offset } = fieldsOf(data, esds, [0, 0])
  const es = readDescriptor(data, offset, esds.end)

  if (es.tag !== ES_DESCRIPTOR) {
    return undefined
  }

  // The ES ID, then the flags naming a dependency's ES ID, a URL and an OCR ES ID.
  const flags = esdsByte(data, es.payload + 2, es.end)
  let cursor = es.payload + 3

  cursor += (flags & 0x80) === 0
    ? 0
    : 2
  cursor += (flags & 0x40) === 0
    ? 0
    : 1 + esdsByte(data, cursor, es.end)
  cursor += (flags & 0x20) === 0
    ? 0
    : 2

  const config = readDescriptor(data, cursor, es.end)

  // The object type indication, then the stream type, buffer size and two bitrates, before the decoder specific info.
  if (config.tag !== DECODER_CONFIG_DESCRIPTOR || esdsByte(data, config.payload, config.end) !== MPEG4_AUDIO) {
    return undefined
  }

  const info = readDescriptor(data, config.payload + 13, config.end)

  if (info.tag !== DECODER_SPECIFIC_INFO) {
    return undefined
  }

  const audioObjectType = esdsByte(data, info.payload, info.end) >> 3

  if (audioObjectType !== 31) {
    return `mp4a.40.${audioObjectType}`
  }

  const word = (esdsByte(data, info.payload, info.end) << 8) | esdsByte(data, info.payload + 1, info.end)

  return `mp4a.40.${32 + ((word >> 5) & 0x3F)}`
}

// A codec's byte as the two lowercase hexadecimal digits RFC 6381 writes.
function hexByte(value: number): string {
  return value.toString(16).padStart(2, '0')
}

/* An hvc1 or hev1 entry's codec from its hvcC box, as ISO/IEC 14496-15 Annex E.3 writes it: the entry's type; the profile space's letter, none for space 0,
 * before the profile in decimal; the 32 compatibility flags in reversed bit order, in hexadecimal with leading zeros dropped; L for the main tier or H for
 * the high one before the level in decimal; and each constraint byte in hexadecimal, trailing zero bytes dropped. A version 1 record holds the
 * configuration version, then one byte of profile space, tier and profile, four of compatibility flags, six of constraints and one of level. A record of
 * another version has a layout this reader does not know, which is why it names no codec.
 */
function hevcCodecOf(data: Buffer, hvcC: Mp4Box, type: string): string | undefined {
  const length = hvcC.end - hvcC.payload

  if (length > 0 && data.readUInt8(hvcC.payload) !== 1) {
    return undefined
  }

  if (length < HVCC_CODEC_FIELDS) {
    throw new RangeError('An MP4 hvcC box is too short for its fields.')
  }

  const profile = data.readUInt8(hvcC.payload + 1)
  const compatibility = data.readUInt32BE(hvcC.payload + 2)
  const tier = (profile & 0x20) === 0
    ? 'L'
    : 'H'
  const constraints = Array.from(data.subarray(hvcC.payload + 6, hvcC.payload + 12))
  let reversed = 0

  for (let bit = 0; bit < 32; bit++) {
    reversed = (reversed << 1) | ((compatibility >>> bit) & 1)
  }

  while (constraints.at(-1) === 0) {
    constraints.pop()
  }

  return [
    type,
    `${HEVC_PROFILE_SPACES[profile >> 6]}${profile & 0x1F}`,
    (reversed >>> 0).toString(16),
    `${tier}${data.readUInt8(hvcC.payload + 12)}`,
    ...constraints.map(hexByte),
  ].join('.')
}

/**
 * Reads one track's first sample entry from its own `trak` box's `mdia`/`minf`/`stbl`/`stsd`: its type, a video entry's size, an `avc1`, `hvc1`, `hev1`,
 * `mp4a` or `Opus` entry's codec, and an `Opus` entry's output channel count from its `dOps` box.
 * @param data - The buffer holding the box.
 * @param trackBox - The track and its `trak` box, as {@link readTrackBoxes} reads them.
 * @returns The entry, or `undefined` when the track holds no entry.
 * @throws RangeError for a malformed box, a box missing, a version past 1, or an entry or a box it holds too short for its fields.
 */
export function readTrackBoxEntry(data: Buffer, trackBox: Mp4TrackBox): Mp4SampleEntry | undefined {
  const found = sampleEntryOf(data, trackBox)

  if (found === undefined) {
    return undefined
  }

  const { children, entry, handler } = found
  const sampleEntry: Mp4SampleEntry = { type: entry.type }

  // A video entry's width and height follow its eight bytes of sample entry and sixteen of pre-definition.
  if (handler === 'vide') {
    sampleEntry.width = data.readUInt16BE(entry.payload + 24)
    sampleEntry.height = data.readUInt16BE(entry.payload + 26)
  }

  const avcC = entry.type === 'avc1'
    ? children.find(box => box.type === 'avcC')
    : undefined
  const hvcC = HEVC_ENTRY_TYPES.has(entry.type)
    ? children.find(box => box.type === 'hvcC')
    : undefined
  const esds = entry.type === 'mp4a'
    ? children.find(box => box.type === 'esds')
    : undefined
  const dOps = entry.type === 'Opus'
    ? children.find(box => box.type === 'dOps')
    : undefined

  // An avcC's configuration version comes before its profile, compatibility and level.
  if (avcC !== undefined) {
    if (avcC.end - avcC.payload < 4) {
      throw new RangeError('An MP4 avcC box is too short for its fields.')
    }

    sampleEntry.codec = `avc1.${[1, 2, 3].map(at => hexByte(data.readUInt8(avcC.payload + at))).join('')}`
  }

  if (hvcC !== undefined) {
    const codec = hevcCodecOf(data, hvcC, entry.type)

    if (codec !== undefined) {
      sampleEntry.codec = codec
    }
  }

  if (esds !== undefined) {
    const codec = audioCodecOf(data, esds)

    if (codec !== undefined) {
      sampleEntry.codec = codec
    }
  }

  // An Opus entry's codec is its four-character type, the name the MP4 registration authority gives it and RFC 6381 reads case sensitively.
  if (entry.type === 'Opus') {
    sampleEntry.codec = entry.type
  }

  // A dOps box opens with its version and then the output channel count, one octet each, as the Opus encapsulation in ISO base media files lays it out.
  if (dOps !== undefined) {
    if (dOps.end - dOps.payload < OPUS_CHANNELS_FIELDS) {
      throw new RangeError('An MP4 dOps box is too short for its fields.')
    }

    sampleEntry.channels = data.readUInt8(dOps.payload + 1)
  }

  return sampleEntry
}

/**
 * Reads one track's first sample entry whole from its own `trak` box's `mdia`/`minf`/`stbl`/`stsd`: the entry box's octets, its header, its fields and the
 * boxes it holds, as a view of the buffer holding the box.
 * @param data - The buffer holding the box.
 * @param trackBox - The track and its `trak` box, as {@link readTrackBoxes} reads them.
 * @returns The entry's octets, or `undefined` when the track holds no entry.
 * @throws RangeError for a malformed box, a box missing, a version past 1 or an entry too short for its fields.
 */
export function readTrackBoxEntryBytes(data: Buffer, trackBox: Mp4TrackBox): Buffer | undefined {
  const found = sampleEntryOf(data, trackBox)

  return found === undefined
    ? undefined
    : data.subarray(found.entry.start, found.entry.end)
}

/**
 * The boxes a sample entry holds past its fields, a picture's `hvcC` or a sound's `dOps` among them, read from an entry {@link readTrackBoxEntryBytes}
 * answered, whose header and fields it has read whole.
 * @param entry - The sample entry whole, its header, its fields and the boxes it holds.
 * @param medium - The entry's medium, which sets its fields: a visual entry's for a picture and an audio entry's for a sound.
 * @returns The boxes the entry holds, each placed in the entry.
 */
export function readSampleEntryBoxes(entry: Buffer, medium: 'audio' | 'video'): Mp4Box[] {
  const fields = medium === 'video'
    ? VISUAL_ENTRY_FIELDS
    : AUDIO_ENTRY_FIELDS

  return walkBoxes(entry, readBoxHeader(entry)!.length + fields).boxes
}

// A track's first sample entry from its trak's mdia/minf/stbl/stsd, its track's handler type, which sets the entry's fields, and the boxes the entry holds
// past them, or undefined when the track holds no entry.
function sampleEntryOf(data: Buffer, { trak, track: { handler } }: Mp4TrackBox): { children: Mp4Box[], entry: Mp4Box, handler: string } | undefined {
  const stbl = childOf(data, childOf(data, childOf(data, trak, 'mdia'), 'minf'), 'stbl')
  const stsdBox = childOf(data, stbl, 'stsd')
  // An stsd's entry count comes before its entries.
  const stsd = fieldsOf(data, stsdBox, [4, 4])
  const [entry] = childrenOf(data, { ...stsdBox, payload: stsd.offset + 4 })

  if (entry === undefined) {
    return undefined
  }

  const fields = handler === 'vide'
    ? VISUAL_ENTRY_FIELDS
    : AUDIO_ENTRY_FIELDS

  if (entry.end - entry.payload < fields) {
    throw new RangeError(`An MP4 ${entry.type} box is too short for its fields.`)
  }

  return {
    children: childrenOf(data, { ...entry, payload: entry.payload + fields }),
    entry,
    handler,
  }
}

// The parameter sets a record's walk has read so far, the octets they take behind the caller's lengths, and the caller's bound on those octets.
interface ParameterSetWalk {
  readonly options: Mp4ParameterSetOptions
  readonly units: Buffer[]
  taken: number
}

/* A decoder configuration record's NAL units from a cursor on, each behind its 16-bit length, refused when the record ends before the units it announces.
 * Each unit's octets behind the caller's length count against the caller's bound as its length is read. A record past the bound is refused at the unit
 * that passes it, before any unit after it is built, however many more it announces.
 */
function parameterSetsOf(data: Buffer, record: Mp4Box, cursor: number, count: number, walk: ParameterSetWalk): number {
  const { options: { lengthSize, limit }, units } = walk
  let at = cursor

  for (let unit = 0; unit < count; unit++) {
    if (at + 2 > record.end) {
      throw new RangeError(`An MP4 ${record.type} box is too short for the parameter sets it announces.`)
    }

    const length = data.readUInt16BE(at)

    walk.taken += lengthSize + length

    if (walk.taken > limit) {
      throw new RangeError(`An MP4 ${record.type} box holds parameter sets that take more than the ${limit} octets its reader puts in a keyframe.`)
    }

    if (at + 2 + length > record.end) {
      throw new RangeError(`An MP4 ${record.type} box is too short for the parameter sets it announces.`)
    }

    units.push(data.subarray(at + 2, at + 2 + length))
    at += 2 + length
  }

  return at
}

// An hvcC record's fixed fields, refused when it is too short for them, and its configuration version, which comes first, refused when it is not 1, the
// one version whose layout ISO/IEC 14496-15 defines.
function checkRecord(data: Buffer, record: Mp4Box): void {
  if (record.end - record.payload < HVCC_FIXED_FIELDS) {
    throw new RangeError(`An MP4 ${record.type} box is too short for its fields.`)
  }

  const version = data.readUInt8(record.payload)

  if (version !== 1) {
    throw new RangeError(`An MP4 ${record.type} box has version ${version}, which the library does not read.`)
  }
}

/* An hvcC's parameter sets. Its fixed fields end in a byte whose low two bits hold the length size less one and a byte counting its arrays, and each array
 * opens with a byte naming its NAL unit type and two counting its units.
 */
function hevcParameterSetsOf(data: Buffer, hvcC: Mp4Box, options: Mp4ParameterSetOptions): Mp4ParameterSets {
  checkRecord(data, hvcC)

  const walk: ParameterSetWalk = { options, taken: 0, units: [] }
  let cursor = hvcC.payload + HVCC_FIXED_FIELDS

  for (let array = 0, arrays = data.readUInt8(hvcC.payload + 22); array < arrays; array++) {
    if (cursor + 3 > hvcC.end) {
      throw new RangeError('An MP4 hvcC box is too short for the parameter sets it announces.')
    }

    cursor = parameterSetsOf(data, hvcC, cursor + 3, data.readUInt16BE(cursor + 1), walk)
  }

  return { nalLengthSize: (data.readUInt8(hvcC.payload + 21) & 0x03) + 1, units: walk.units }
}

/**
 * Reads one HEVC video track's parameter sets and NAL length size from its own `trak` box's first sample entry, an `hvc1` or `hev1` entry's `hvcC`, each
 * array's units in the record's order, within the caller's bound on the octets they take behind its lengths.
 * @param data - The buffer holding the box.
 * @param trackBox - The track and its `trak` box, as {@link readTrackBoxes} reads them.
 * @param options - The length the caller puts before each set, and the most octets the sets may take behind it.
 * @returns The parameter sets, or `undefined` when the track holds no entry or an entry of any other type than `hvc1` and `hev1`, an `avc1` entry's
 * among them.
 * @throws RangeError for a malformed box, a box missing, a record of a version other than 1, a record too short for its fields or for the parameter sets
 * it announces, or a record whose sets pass the caller's bound.
 */
export function readTrackBoxParameterSets(data: Buffer, trackBox: Mp4TrackBox, options: Mp4ParameterSetOptions): Mp4ParameterSets | undefined {
  const found = sampleEntryOf(data, trackBox)

  if ((found === undefined) || !HEVC_ENTRY_TYPES.has(found.entry.type)) {
    return undefined
  }

  const { children, entry } = found

  return hevcParameterSetsOf(data, childOf(data, entry, 'hvcC', children), options)
}

/**
 * Picks the video track of a `moov` box's tracks: the first track whose handler is `vide`, read as no video track when its timescale is 0, which times
 * nothing.
 * @param trackBoxes - The tracks and their `trak` boxes, as {@link readTrackBoxes} reads them.
 * @returns The video track and its `trak` box, or `undefined` when the tracks hold none.
 */
export function readVideoTrackBox(trackBoxes: readonly Mp4TrackBox[]): Mp4TrackBox | undefined {
  const video = trackBoxes.find(({ track }) => track.handler === 'vide')

  return video?.track.timescale === 0
    ? undefined
    : video
}

// A tfhd's 32-bit default its flags name, after the track ID and each field before it the flags name, refused when the box is too short for it, or
// undefined when the flags name none.
function runDefault(data: Buffer, tfhd: Mp4Box, field: number): number | undefined {
  const flags = flagsOf(data, tfhd)

  if ((flags & field) === 0) {
    return undefined
  }

  let before = 4

  for (const [flag, octets] of TFHD_FIELDS) {
    if (flag === field) {
      break
    }

    if ((flags & flag) !== 0) {
      before += octets
    }
  }

  const { offset } = fieldsOf(data, tfhd, [before + 4, before + 4])

  return data.readUInt32BE(offset + before)
}

// A tfdt's base decode time, 64 bits in version 1, and in version 0 a 32-bit counter, read on a caller's timeline where it gives one.
function decodeTimeOf(data: Buffer, tfdtBox: Mp4Box, counter?: (value: bigint) => bigint): bigint {
  const tfdt = fieldsOf(data, tfdtBox, [4, 8])

  if (tfdt.version === 1) {
    return data.readBigUInt64BE(tfdt.offset)
  }

  const value = BigInt(data.readUInt32BE(tfdt.offset))

  return counter?.(value) ?? value
}

// A trun's samples as its fields lay them out: their count, the data offset and first sample flags the run carries, where the first sample's fields start,
// the octets each sample's fields take, and where among them each field the samples carry sits, by its flag.
interface TrackRun {
  count: number
  dataOffset?: number
  firstSampleFlags?: number
  samples: number
  stride: number
  fields: ReadonlyMap<number, number>
  version: 0 | 1
}

/* The one walk of a trun's fields, which every reader of a run's samples takes. A run is read only once its length is known to hold the sample count its
 * fields say: a count no box can hold is refused before any sample is read. The data offset is signed, as ISO/IEC 14496-12 writes it.
 */
function trackRunOf(data: Buffer, trun: Mp4Box): TrackRun {
  const { offset, version } = fieldsOf(data, trun, [4, 4])
  const flags = flagsOf(data, trun)
  const count = data.readUInt32BE(offset)
  const leading = ((flags & TRUN_DATA_OFFSET) === 0
    ? 0
    : 4) + ((flags & TRUN_FIRST_SAMPLE_FLAGS) === 0
    ? 0
    : 4)
  const fields = new Map<number, number>()
  let stride = 0

  for (const field of TRUN_SAMPLE_FIELDS) {
    if ((flags & field) !== 0) {
      fields.set(field, stride)
      stride += 4
    }
  }

  fieldsOf(data, trun, [4 + leading + count * stride, 4 + leading + count * stride])

  const run: TrackRun = {
    count,
    fields,
    samples: offset + 4 + leading,
    stride,
    version,
  }
  let cursor = offset + 4

  if ((flags & TRUN_DATA_OFFSET) !== 0) {
    run.dataOffset = data.readInt32BE(cursor)
    cursor += 4
  }

  if ((flags & TRUN_FIRST_SAMPLE_FLAGS) !== 0) {
    run.firstSampleFlags = data.readUInt32BE(cursor)
  }

  return run
}

// A field of one of a run's samples, or undefined when the run's samples carry no such field. A composition offset is unsigned in a version 0 trun and
// signed in version 1.
function sampleField(data: Buffer, run: TrackRun, sample: number, field: (typeof TRUN_SAMPLE_FIELDS)[number]): number | undefined {
  const at = run.fields.get(field)

  if (at === undefined) {
    return undefined
  }

  const offset = run.samples + (sample * run.stride) + at

  return (field === TRUN_SAMPLE_COMPOSITION_OFFSET) && (run.version === 1)
    ? data.readInt32BE(offset)
    : data.readUInt32BE(offset)
}

/* A run's duration: the sum of its samples' durations across its trun boxes, each sample's own when a trun carries them, else the default the run or its
 * track gives. A run with no trun, or a sample whose duration has no source, has none.
 */
function runDuration(data: Buffer, children: readonly Mp4Box[], tfhd: Mp4Box, trackDefault: number | undefined): bigint | undefined {
  const truns = children.filter(box => box.type === 'trun')

  if (truns.length === 0) {
    return undefined
  }

  const fallback = runDefault(data, tfhd, TFHD_DEFAULT_SAMPLE_DURATION) ?? trackDefault
  let duration = 0n

  for (const trun of truns) {
    const run = trackRunOf(data, trun)

    if (run.fields.has(TRUN_SAMPLE_DURATION)) {
      for (let sample = 0; sample < run.count; sample++) {
        duration += BigInt(sampleField(data, run, sample, TRUN_SAMPLE_DURATION)!)
      }
    } else if (fallback === undefined) {
      return undefined
    } else {
      duration += BigInt(run.count) * BigInt(fallback)
    }
  }

  return duration
}

/**
 * Reads each track's run of a `moof` box: its track identifier from `tfhd`, its base decode time from `tfdt`, versions 0 and 1, and its duration from its
 * `trun` boxes wherever its samples' durations have a source.
 * @param data - The buffer holding the box.
 * @param moof - The `moof` box.
 * @param trackDefaults - Each track's default sample duration, as {@link readTrackDefaults} reads them, the last source of a sample's duration, after the
 * sample's own and the run's `tfhd` default; without them a run whose samples carry neither has no duration.
 * @returns The runs in order.
 * @throws RangeError for a malformed box, a `traf` without `tfhd`, a version past 1 or a box too short for its fields.
 */
export function readTrackFragments(data: Buffer, moof: Mp4Box, trackDefaults?: ReadonlyMap<number, number>): Mp4TrackFragment[] {
  return childrenOf(data, moof).filter(box => box.type === 'traf').map((traf) => {
    const children = childrenOf(data, traf)
    const tfhdBox = childOf(data, traf, 'tfhd', children)
    const tfhd = fieldsOf(data, tfhdBox, [4, 4])
    const run: Mp4TrackFragment = {
      trackId: data.readUInt32BE(tfhd.offset),
    }
    const tfdtBox = children.find(box => box.type === 'tfdt')

    if (tfdtBox !== undefined) {
      run.baseMediaDecodeTime = decodeTimeOf(data, tfdtBox)
    }

    const duration = runDuration(data, children, tfhdBox, trackDefaults?.get(run.trackId))

    if (duration !== undefined) {
      run.duration = duration
    }

    return run
  })
}

/**
 * Reads where a track's run of a `moof` box lies, from the run's `traf` box alone: its one `trun`'s data offset from the `moof` box's first octet, and the
 * sum of its samples' sizes, each sample's own in the `trun` or else the default its `tfhd` names. It reads the layout the library's recorder writes, one
 * `trun` in each `traf` stating its data offset from the `moof`, and refuses any other rather than walk it: each refusal is parser hygiene no recording
 * the library writes can reach.
 * @param data - The buffer holding the box.
 * @param traf - The `traf` box.
 * @returns The offset of the run's first octet from the `moof` box's first octet, and the run's octets.
 * @throws RangeError for a malformed box, a `traf` without `tfhd`, with no `trun` or with more than one, a version past 1, a box too short for its
 * fields, a `tfhd` naming a base data offset of its own or not counting its data from the `moof`, a `trun` with no data offset, or a sample with no size.
 */
export function readTrackRunData(data: Buffer, traf: Mp4Box): { length: number, offset: number } {
  const children = childrenOf(data, traf)
  const tfhd = childOf(data, traf, 'tfhd', children)
  const truns = children.filter(box => box.type === 'trun')

  fieldsOf(data, tfhd, [4, 4])

  const flags = flagsOf(data, tfhd)

  if ((flags & TFHD_BASE_DATA_OFFSET) !== 0) {
    throw new RangeError(ABSOLUTE_DATA_OFFSET)
  }

  if ((flags & TFHD_DEFAULT_BASE_IS_MOOF) === 0) {
    throw new RangeError('An MP4 traf box counts its data from somewhere other than its moof.')
  }

  if (truns.length !== 1) {
    throw new RangeError(truns.length === 0
      ? 'An MP4 traf box holds no trun box.'
      : 'An MP4 traf box holds more than one trun box, where its data is read as one run.')
  }

  const run = trackRunOf(data, truns[0])

  if (run.dataOffset === undefined) {
    throw new RangeError('An MP4 trun box states no data offset.')
  }

  // A run whose samples carry no size of their own gives each the one size its tfhd names.
  if (!run.fields.has(TRUN_SAMPLE_SIZE)) {
    const size = runDefault(data, tfhd, TFHD_DEFAULT_SAMPLE_SIZE)

    if ((size === undefined) && (run.count > 0)) {
      throw new RangeError('An MP4 trun box holds a sample with no size.')
    }

    return { length: run.count * (size ?? 0), offset: run.dataOffset }
  }

  let length = 0

  for (let sample = 0; sample < run.count; sample++) {
    length += sampleField(data, run, sample, TRUN_SAMPLE_SIZE)!
  }

  return { length, offset: run.dataOffset }
}

/**
 * Reads a `prft` box by its own version: a track identifier and a 64-bit NTP time, then a media time of 32 bits in version 0 and of 64 bits in version 1.
 * The reading answers and never throws, which is why a box the stream reader meets never fails the stream it reads.
 * @param data - The buffer holding the box.
 * @param prft - The `prft` box.
 * @returns The box's track, NTP time, media time and version, or `undefined` for a version past 1 or a box too short for its version's fields.
 */
export function readProducerReferenceTime(data: Buffer, prft: Mp4Box): Mp4ProducerReferenceTime | undefined {
  const fields = readFields(data, prft, [16, 20])

  if ('refusal' in fields) {
    return undefined
  }

  const { offset, version } = fields

  return {
    mediaTime: version === 1
      ? data.readBigUInt64BE(offset + 12)
      : BigInt(data.readUInt32BE(offset + 12)),
    ntpTime: data.readBigUInt64BE(offset + 4),
    trackId: data.readUInt32BE(offset),
    version,
  }
}

/**
 * Reads one track's samples from a `moof` box: each sample's offset from the box's first octet, its size, decode time, duration where one has a source, and
 * composition offset, and whether it is a sync sample. A sample's size, duration and flags are its own in its `trun`, else the run's default in `tfhd`, else
 * the track's in `trex`, and a run's first sample takes its `trun`'s first sample flags when the run carries them. Flags with no source read as zero, and
 * a sample is a sync sample when their non-sync bit is clear.
 *
 * A `traf` counts its data from the `moof` box's first octet when its `tfhd` says so or it is the box's first, and otherwise from where the previous
 * `traf`'s data ends, which another track's sizes place. A `trun` starts its data at its data offset from that base, and one with no data offset follows
 * the `trun` before it, or starts at the base when it is the first. A `traf` with a `tfdt` starts its decode times there, a version 0 one's 32-bit counter
 * read on the caller's timeline where it gives one, and one with none continues from the track's previous run, in the box or before it.
 * @param data - The buffer holding the box.
 * @param moof - The `moof` box.
 * @param options - The track, its defaults, the decode time it continues from, the reading of a 32-bit decode time, and the most of its samples one
 * fragment may hold.
 * @returns The track's samples in order, and the decode time they end at.
 * @throws RangeError for a malformed box, a `traf` without `tfhd`, a version past 1, a box too short for its fields, a `tfhd` naming a base data offset of
 * its own, a sample with no size, a sample whose decode time has no source, or more samples of the track than the limit.
 */
export function readTrackSamples(data: Buffer, moof: Mp4Box, options: Mp4SampleOptions): Mp4TrackSamples {
  const { defaults, limit, trackId } = options
  const samples: Mp4Sample[] = []
  // The decode time the track's next sample takes, undefined while it has no source.
  let time = options.decodeTime
  // Where the previous traf's data ends, from the moof's first octet, undefined when a size placing it has no source. It starts at the moof's first octet,
  // which the first traf counts from.
  let previousEnd: number | undefined = 0

  for (const traf of childrenOf(data, moof).filter(box => box.type === 'traf')) {
    const children = childrenOf(data, traf)
    const tfhd = childOf(data, traf, 'tfhd', children)
    const { offset } = fieldsOf(data, tfhd, [4, 4])
    const flags = flagsOf(data, tfhd)

    if ((flags & TFHD_BASE_DATA_OFFSET) !== 0) {
      throw new RangeError(ABSOLUTE_DATA_OFFSET)
    }

    const id = data.readUInt32BE(offset)
    const own = id === trackId
    const base: number | undefined = (flags & TFHD_DEFAULT_BASE_IS_MOOF) !== 0
      ? 0
      : previousEnd

    // A traf whose base follows data no size places has no place of its own, which only the track's own samples need.
    if (base === undefined) {
      if (own) {
        throw new RangeError('An MP4 traf box follows a run whose sample sizes have no source.')
      }

      continue
    }

    const tfdt = children.find(box => box.type === 'tfdt')

    if (own && (tfdt !== undefined)) {
      time = decodeTimeOf(data, tfdt, options.counter)
    }

    const runDefaults: Mp4SampleDefaults = {
      duration: runDefault(data, tfhd, TFHD_DEFAULT_SAMPLE_DURATION),
      flags: runDefault(data, tfhd, TFHD_DEFAULT_SAMPLE_FLAGS),
      size: runDefault(data, tfhd, TFHD_DEFAULT_SAMPLE_SIZE),
    }
    const trackDefaults = defaults?.get(id)
    let position: number | undefined = base

    for (const trun of children.filter(box => box.type === 'trun')) {
      const layout = trackRunOf(data, trun)

      if (own && ((samples.length + layout.count) > limit)) {
        throw new RangeError(`An MP4 fragment holds more samples of a track than the ${limit} its reader takes from one fragment.`)
      }

      if (layout.dataOffset !== undefined) {
        position = base + layout.dataOffset
      }

      // Another track's run whose samples carry no size of their own gives each the one size its tfhd or its track's trex gives: its data is its count
      // times that size, placed with no walk. A run holding samples whose size has no source leaves what follows it unplaced, and a run of none holds no data.
      if (!own && !layout.fields.has(TRUN_SAMPLE_SIZE)) {
        const size = runDefaults.size ?? trackDefaults?.size

        if ((position !== undefined) && (layout.count > 0)) {
          position = size === undefined
            ? undefined
            : position + (layout.count * size)
        }

        continue
      }

      for (let sample = 0; (sample < layout.count) && (position !== undefined); sample++) {
        const size = sampleField(data, layout, sample, TRUN_SAMPLE_SIZE) ?? runDefaults.size ?? trackDefaults?.size

        if (size === undefined) {
          throw new RangeError('An MP4 trun box holds a sample with no size.')
        }

        if (own) {
          if (time === undefined) {
            throw new RangeError('An MP4 fragment holds a sample whose decode time has no source, neither a tfdt box nor the duration of the sample before it.')
          }

          // A run's first sample takes the run's first sample flags over every other source of its flags.
          const first = sample === 0
            ? layout.firstSampleFlags
            : undefined
          const duration = sampleField(data, layout, sample, TRUN_SAMPLE_DURATION) ?? runDefaults.duration ?? trackDefaults?.duration
          const sampleFlags = first ?? sampleField(data, layout, sample, TRUN_SAMPLE_FLAGS) ?? runDefaults.flags ?? trackDefaults?.flags ?? 0
          const read: Mp4Sample = {
            compositionOffset: sampleField(data, layout, sample, TRUN_SAMPLE_COMPOSITION_OFFSET) ?? 0,
            decodeTime: time,
            offset: position,
            size,
            sync: (sampleFlags & SAMPLE_IS_NON_SYNC) === 0,
          }

          // A duration with no source stays absent rather than reading as zero, which is why a sample the stream times is told apart from one it does not.
          if (duration !== undefined) {
            read.duration = duration
          }

          samples.push(read)
          time = duration === undefined
            ? undefined
            : time + BigInt(duration)
        }

        position += size
      }
    }

    previousEnd = position
  }

  return time === undefined
    ? { samples }
    : { decodeTime: time, samples }
}
