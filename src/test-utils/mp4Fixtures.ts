/* The MP4 boxes the box reader's, the stream reader's and the producer reference time writer's suites share, and the tier streams the suites of a tier's
 * stream write. Boxes built by hand reach every edge deterministically: each size form, each version, audio as track 1, two fragments in a packet, a
 * segment type or a segment index before a fragment, decoder configuration records holding parameter sets, and fragments whose media data carries each
 * sample's own bytes. The skeleton beside them proves
 * the reader on a real muxer's box set, with what no hand-built box carries: its user data, and a track fragment header that names a default sample size
 * and default sample flags beside its default duration.
 */
import type { Mp4StreamTracks } from '../lib/camera/mp4/Mp4StreamReader.js'
import type { StreamTierMedium, TierFrame, TierStream } from '../lib/camera/StreamingOptions.js'

import { Buffer } from 'node:buffer'

import { Mp4StreamReader } from '../lib/camera/mp4/Mp4StreamReader.js'

export function uint16(value: number): Buffer {
  const buffer = Buffer.alloc(2)

  buffer.writeUInt16BE(value)

  return buffer
}

export function int32(value: number): Buffer {
  const buffer = Buffer.alloc(4)

  buffer.writeInt32BE(value)

  return buffer
}

export function uint32(value: number): Buffer {
  const buffer = Buffer.alloc(4)

  buffer.writeUInt32BE(value)

  return buffer
}

export function uint64(value: bigint): Buffer {
  const buffer = Buffer.alloc(8)

  buffer.writeBigUInt64BE(value)

  return buffer
}

// A box with a 32-bit size.
export function box(type: string, ...payload: Uint8Array[]): Buffer {
  const body = Buffer.concat(payload)

  return Buffer.concat([
    uint32(8 + body.length),
    Buffer.from(type, 'latin1'),
    body,
  ])
}

// A box whose size is 1 and whose 64-bit size follows its type.
export function largeBox(type: string, ...payload: Uint8Array[]): Buffer {
  const body = Buffer.concat(payload)

  return Buffer.concat([
    uint32(1),
    Buffer.from(type, 'latin1'),
    uint64(BigInt(16 + body.length)),
    body,
  ])
}

// A box whose size is 0: it runs to the end of what holds it.
export function openBox(type: string, ...payload: Uint8Array[]): Buffer {
  return Buffer.concat([
    uint32(0),
    Buffer.from(type, 'latin1'),
    ...payload,
  ])
}

// A box with a version and 24 bits of flags before its fields.
export function fullBox(type: string, version: number, flags: number, ...fields: Uint8Array[]): Buffer {
  return box(type, uint32((version << 24) | flags), ...fields)
}

export interface TrackFixture {
  // The track's default sample duration, written in a trex box of the segment's mvex.
  defaultDuration?: number
  handler: string
  id: number
  // The track's one sample entry, written in its stsd box.
  sampleEntry?: Buffer
  timescale: number
  version?: 0 | 1
}

// A video sample entry: eight bytes of sample entry, sixteen of pre-definition, its width and height, and the rest of its 78 bytes of fields, then its boxes.
export function visualSampleEntry(type: string, width: number, height: number, ...boxes: Buffer[]): Buffer {
  const fields = Buffer.alloc(78)

  fields.writeUInt16BE(1, 6)
  fields.writeUInt16BE(width, 24)
  fields.writeUInt16BE(height, 26)
  fields.writeUInt32BE(0x00480000, 28)
  fields.writeUInt32BE(0x00480000, 32)
  fields.writeUInt16BE(1, 40)
  fields.writeUInt16BE(0x18, 74)
  fields.writeInt16BE(-1, 76)

  return box(type, fields, ...boxes)
}

// An audio sample entry of 28 bytes of fields, one channel of 16-bit samples at 16 kHz, then its boxes.
export function audioSampleEntry(type: string, ...boxes: Buffer[]): Buffer {
  const fields = Buffer.alloc(28)

  fields.writeUInt16BE(1, 6)
  fields.writeUInt16BE(1, 16)
  fields.writeUInt16BE(16, 18)
  fields.writeUInt32BE(16000 * 65536, 24)

  return box(type, fields, ...boxes)
}

// An Opus entry whose Opus Specific Box names one channel, no pre-skip, an input rate of 48 kHz, no output gain and channel mapping family 0.
export function opusSampleEntry(): Buffer {
  return audioSampleEntry('Opus', box('dOps', Buffer.from([0, 1, 0, 0]), uint32(48000), Buffer.from([0, 0, 0])))
}

// An avc1 entry whose avcC carries the profile, compatibility and level given.
export function avc1SampleEntry(width: number, height: number, profile: number, compatibility: number, level: number): Buffer {
  return visualSampleEntry('avc1', width, height, box('avcC', Buffer.from([
    1,
    profile,
    compatibility,
    level,
    0xFF,
    0xE0,
  ])))
}

// An hvc1 entry whose hvcC opens with the thirteen bytes given, its configuration version, profile, compatibility, constraint and level fields, then the
// rest of a record's fixed fields for 8-bit 4:2:0 video with no parameter set arrays. The default names the Main profile at the main tier and level 4.0.
export function hvc1SampleEntry(width: number, height: number, head: Buffer = Buffer.from('01016000000090000000000078', 'hex')): Buffer {
  return visualSampleEntry('hvc1', width, height, box('hvcC', head, Buffer.from('f000fcfdf8f800000f00', 'hex')))
}

// A decoder configuration record's NAL units, each behind its 16-bit length.
function lengthPrefixed(units: Buffer[]): Buffer[] {
  return units.flatMap(unit => [
    uint16(unit.length),
    unit,
  ])
}

// An avcC of the Main profile at level 3.1 holding the sequence and picture parameter sets given, its samples' NAL unit lengths in the octets given.
export function avcC(sequence: Buffer[], picture: Buffer[], nalLengthSize = 4): Buffer {
  return box(
    'avcC',
    Buffer.from([
      1,
      0x4D,
      0x40,
      0x1F,
      0xFC | (nalLengthSize - 1),
      0xE0 | sequence.length,
    ]),
    ...lengthPrefixed(sequence),
    Buffer.from([picture.length]),
    ...lengthPrefixed(picture),
  )
}

// One array of an hvcC: the type of its NAL units, the units, and whether the array is marked complete, as it is unless it says otherwise.
export interface NalUnitArray {
  complete?: boolean
  type: number
  units: Buffer[]
}

// An hvcC of the Main profile at the main tier and level 4.0 holding the arrays given in order, each marked complete unless it says otherwise, its samples'
// NAL unit lengths in the octets given: the fixed fields of hvc1SampleEntry's default record, then its byte of frame rate, temporal layers and length size,
// and its count of arrays.
export function hvcC(arrays: NalUnitArray[], nalLengthSize = 4): Buffer {
  return box(
    'hvcC',
    Buffer.from('01016000000090000000000078f000fcfdf8f80000', 'hex'),
    Buffer.from([0x0C | (nalLengthSize - 1), arrays.length]),
    ...arrays.flatMap(({ complete = true, type, units }) => [
      Buffer.from([(complete ? 0x80 : 0) | type]),
      uint16(units.length),
      ...lengthPrefixed(units),
    ]),
  )
}

// One esds descriptor, its length written in four bytes of seven bits each as muxers write it.
function descriptor(tag: number, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload)

  return Buffer.concat([
    Buffer.from([tag, 0x80, 0x80, 0x80, body.length]),
    body,
  ])
}

// An mp4a entry whose esds names MPEG-4 audio and an audio specific config opening with the audio object type given, escaped past 30 as the format does.
// Its ES descriptor carries the flags given after its ES ID, with the optional fields they name, and none by default.
export function mp4aSampleEntry(audioObjectType: number, flagged: Buffer = Buffer.from([0])): Buffer {
  const config = audioObjectType < 31
    ? Buffer.from([(audioObjectType << 3) | 0x04, 0x08])
    : Buffer.from([0xF8 | ((audioObjectType - 32) >> 3), ((audioObjectType - 32) & 0x07) << 5])
  const decoderConfig = Buffer.concat([
    Buffer.from([0x40, 0x15, 0, 0, 0]),
    uint32(64000),
    uint32(64000),
  ])

  return audioSampleEntry('mp4a', fullBox('esds', 0, 0, descriptor(0x03, Buffer.from([0, 1]), flagged, descriptor(0x04, decoderConfig, descriptor(0x05, config)))))
}

// A track: its header with its identifier, then its media with its header's timescale and its handler type, the identifier and the timescale each following
// creation and modification times of its version's width, and, when it has a sample entry, its sample table's description of it.
export function trak({ handler, id, sampleEntry, timescale, version = 0 }: TrackFixture): Buffer {
  const times = Buffer.alloc(version === 1
    ? 16
    : 8)
  const media = [
    fullBox('mdhd', version, 0, times, uint32(timescale), uint32(0)),
    fullBox('hdlr', 0, 0, Buffer.alloc(4), Buffer.from(handler, 'latin1'), Buffer.alloc(12)),
  ]

  if (sampleEntry !== undefined) {
    media.push(box('minf', box('stbl', fullBox('stsd', 0, 0, uint32(1), sampleEntry))))
  }

  return box('trak', fullBox('tkhd', version, 3, times, uint32(id), Buffer.alloc(4)), box('mdia', ...media))
}

// A track's default sample duration as a movie extends box holds it.
export function trex(trackId: number, defaultDuration: number): Buffer {
  return fullBox('trex', 0, 0, uint32(trackId), uint32(1), uint32(defaultDuration), uint32(0), uint32(0))
}

// An initialization segment of the tracks given, in their order, with a movie extends box when a track has a default sample duration.
export function initializationSegment(...tracks: TrackFixture[]): Buffer {
  const defaults = tracks.filter(({ defaultDuration }) => defaultDuration !== undefined).map(({ defaultDuration, id }) => trex(id, defaultDuration!))

  return Buffer.concat([
    box('ftyp', Buffer.from('iso5', 'latin1'), uint32(512)),
    box('moov', ...tracks.map(trak), ...(defaults.length === 0
      ? []
      : [
          box('mvex', ...defaults),
        ])),
  ])
}

// The tracks a stream reader reads from an initialization segment.
export function streamTracksOf(initialization: Buffer): Mp4StreamTracks {
  let read: Mp4StreamTracks = {}

  new Mp4StreamReader({
    fail: (reason) => {
      throw new Error(reason)
    },
    fragmentEnd: () => undefined,
    sample: () => undefined,
    tracks: (tracks) => {
      read = tracks
    },
  }).write(initialization)

  return read
}

export interface TrackFragmentFixture {
  decodeTime?: bigint
  // The run's default sample duration, written in its tfhd.
  defaultDuration?: number
  // A trun of this many samples carrying no duration, or of samples carrying these durations.
  samples?: number | number[]
  trackId: number
  version?: 0 | 1
}

// A run's samples: a data offset, then each sample's size, beside its duration when the durations are given.
export function trun(samples: number | number[]): Buffer {
  if (typeof samples === 'number') {
    return fullBox('trun', 0, 0x201, uint32(samples), uint32(0), ...Array.from({ length: samples }, () => uint32(16)))
  }

  return fullBox('trun', 0, 0x301, uint32(samples.length), uint32(0), ...samples.flatMap(duration => [
    uint32(duration),
    uint32(16),
  ]))
}

// A track's run: its header with the track's identifier and any default duration, then, when it has them, its decode time in the width of its version
// and its samples.
export function traf({ decodeTime, defaultDuration, samples, trackId, version = 1 }: TrackFragmentFixture): Buffer {
  const parts = [
    defaultDuration === undefined
      ? fullBox('tfhd', 0, 0x20000, uint32(trackId))
      : fullBox('tfhd', 0, 0x20008, uint32(trackId), uint32(defaultDuration)),
  ]

  if (decodeTime !== undefined) {
    parts.push(fullBox('tfdt', version, 0, version === 1
      ? uint64(decodeTime)
      : uint32(Number(decodeTime))))
  }

  if (samples !== undefined) {
    parts.push(trun(samples))
  }

  return box('traf', ...parts)
}

// A fragment of the runs given and its media data.
export function mediaFragment(...runs: TrackFragmentFixture[]): Buffer {
  return Buffer.concat([
    box('moof', fullBox('mfhd', 0, 0, uint32(1)), ...runs.map(traf)),
    box('mdat', Buffer.alloc(16, 0xA5)),
  ])
}

export interface SampleFixture {
  // The sample's bytes, which the fragment's media data carries.
  data: Buffer
  compositionOffset?: number
  duration?: number
  flags?: number
}

export interface SampleRunFixture {
  // The run's decode time, written in a tfdt of its version.
  decodeTime?: bigint
  samples: SampleFixture[]
  trackId: number
  // The trun's version, whose composition offsets are signed in version 1.
  trunVersion?: 0 | 1
  version?: 0 | 1
}

/* A track's run carrying its samples: a tfhd counting the run's data from the moof, its decode time when it has one, and a trun naming the data offset
 * given and each sample's size, with each sample's duration, flags and composition offset wherever one of the run's samples has one, 0 for the others.
 */
function sampleTraf({ decodeTime, samples, trackId, trunVersion = 0, version = 1 }: SampleRunFixture, dataOffset: number): Buffer {
  const present = {
    compositionOffset: samples.some(sample => sample.compositionOffset !== undefined),
    duration: samples.some(sample => sample.duration !== undefined),
    flags: samples.some(sample => sample.flags !== undefined),
  }
  let flags = 0x201
  const fields: Buffer[] = []

  flags |= present.duration ? 0x100 : 0
  flags |= present.flags ? 0x400 : 0
  flags |= present.compositionOffset ? 0x800 : 0

  for (const { compositionOffset = 0, data, duration = 0, flags: sampleFlags = 0 } of samples) {
    if (present.duration) {
      fields.push(uint32(duration))
    }

    fields.push(uint32(data.length))

    if (present.flags) {
      fields.push(uint32(sampleFlags))
    }

    if (present.compositionOffset) {
      fields.push(int32(compositionOffset))
    }
  }

  const parts = [
    fullBox('tfhd', 0, 0x20000, uint32(trackId)),
  ]

  if (decodeTime !== undefined) {
    parts.push(fullBox('tfdt', version, 0, version === 1
      ? uint64(decodeTime)
      : uint32(Number(decodeTime))))
  }

  parts.push(fullBox('trun', trunVersion, flags, uint32(samples.length), int32(dataOffset), ...fields))

  return box('traf', ...parts)
}

// A fragment of the runs given and a media data box of their samples' bytes in order, each run's data offset counted from the moof to its first sample.
export function sampleFragment(...runs: SampleRunFixture[]): Buffer {
  const moofOf = (offsets: number[]): Buffer => box('moof', fullBox('mfhd', 0, 0, uint32(1)), ...runs.map((run, index) => sampleTraf(run, offsets[index])))
  const sampleBytes = runs.map(({ samples }) => Buffer.concat(samples.map(({ data }) => data)))
  const media = moofOf(runs.map(() => 0)).length + 8
  const offsets = sampleBytes.map((_, index) => media + sampleBytes.slice(0, index).reduce((sum, bytes) => sum + bytes.length, 0))

  return Buffer.concat([
    moofOf(offsets),
    box('mdat', ...sampleBytes),
  ])
}

// The flags of a sync sample that depends on no other, and of a sample that is no sync sample and depends on one before it.
const SYNC_SAMPLE = 0x02000000
const DEPENDENT_SAMPLE = 0x01010000

// A tier's stream as a plugin writes it to its TierStream: its picture on track 1 at 90 kHz and its sound on track 2 at 48 kHz.
export const TIER_STREAM_PICTURE = 1
export const TIER_STREAM_SOUND = 2

/* A tier's stream's initialization segment: an hvc1 picture track whose hvcC holds the parameter sets given, each its NAL unit with its header, in an array
 * of its own type, on the timescale given, 90 kHz unless named, beside an Opus sound track unless the stream has none.
 */
export function tierStreamInitialization({ parameterSets = [], sound = true, timescale = 90000 }: {
  parameterSets?: readonly Buffer[]
  sound?: boolean
  timescale?: number
} = {}): Buffer {
  const tracks: TrackFixture[] = [
    {
      handler: 'vide',
      id: TIER_STREAM_PICTURE,
      sampleEntry: visualSampleEntry('hvc1', 64, 36, hvcC(parameterSets.map(unit => ({
        type: (unit[0] >> 1) & 0x3F,
        units: [unit],
      })))),
      timescale,
    },
  ]

  if (sound) {
    tracks.push({
      handler: 'soun',
      id: TIER_STREAM_SOUND,
      sampleEntry: opusSampleEntry(),
      timescale: 48000,
    })
  }

  return initializationSegment(...tracks)
}

// A picture sample of a tier's stream: a frame's bytes, each NAL unit behind its four-octet length, 3000 ticks long at 90 kHz, a sync sample when it is a
// keyframe.
export function pictureSample(data: Buffer, keyframe = false): SampleFixture {
  return {
    data,
    duration: 3000,
    flags: keyframe
      ? SYNC_SAMPLE
      : DEPENDENT_SAMPLE,
  }
}

// A sound sample of a tier's stream: one Opus packet, 960 ticks long at 48 kHz.
export function soundSample(data: Buffer): SampleFixture {
  return {
    data,
    duration: 960,
  }
}

// HEVC's video, sequence and picture parameter sets, each a NAL unit of 12 octets with its header, which a tier's stream carries in its hvcC or in band.
export const TIER_STREAM_PARAMETER_SETS: readonly Buffer[] = [32, 33, 34].map(type => Buffer.concat([
  Buffer.from([type << 1, 0x01]),
  Buffer.alloc(10, type),
]))

// A frame's units, each behind its four-octet length, after those parameter sets in band, as a keyframe that opens a viewer's pictures carries them.
export function withParameterSets(units: Buffer): Buffer {
  return Buffer.concat([
    ...TIER_STREAM_PARAMETER_SETS.flatMap(unit => [
      uint32(unit.length),
      unit,
    ]),
    units,
  ])
}

export interface TierPictureFixture {
  // A sync sample, its picture an IDR slice, carrying in band before its slice each of the parameter sets where asked, or those listed alone.
  inBand?: boolean | readonly Buffer[]
  keyframe?: boolean
  // The sample's octets, 100 by default.
  octets?: number
  // A sample that states no duration of its own.
  untimed?: boolean
}

/* A picture sample of a tier's stream of the octets given, each NAL unit behind its four-octet length: a keyframe's IDR slice, after the parameter sets
 * when it carries them in band, or a later picture's TRAIL_R slice, each slice in the lowest temporal sub-layer.
 */
export function tierPicture({ inBand = false, keyframe = false, octets = 100, untimed = false }: TierPictureFixture = {}): SampleFixture {
  const carried = inBand === true
    ? TIER_STREAM_PARAMETER_SETS
    : inBand || []
  const units = keyframe
    ? [...carried]
    : []
  const used = units.reduce((sum, unit) => sum + 4 + unit.length, 0)

  units.push(Buffer.concat([
    Buffer.from(keyframe
      ? [0x26, 0x01]
      : [0x02, 0x01]),
    Buffer.alloc(octets - used - 6, 0xA5),
  ]))

  const { data, duration, flags } = pictureSample(Buffer.concat(units.flatMap(unit => [
    uint32(unit.length),
    unit,
  ])), keyframe)

  return untimed
    ? { data, flags }
    : { data, duration, flags }
}

// A fragment of a tier's stream: its picture samples from one decode time and its sound samples from another, each run only when it has samples, picture
// first.
export function tierStreamFragment({ picture = [], pictureTime = 0n, sound = [], soundTime = 0n }: {
  picture?: SampleFixture[]
  pictureTime?: bigint
  sound?: SampleFixture[]
  soundTime?: bigint
}): Buffer {
  const runs: SampleRunFixture[] = []

  if (picture.length > 0) {
    runs.push({ decodeTime: pictureTime, samples: picture, trackId: TIER_STREAM_PICTURE })
  }

  if (sound.length > 0) {
    runs.push({ decodeTime: soundTime, samples: sound, trackId: TIER_STREAM_SOUND })
  }

  return sampleFragment(...runs)
}

// The initialization segment a suite's frames are written after: an hvc1 picture whose hvcC holds no parameter set beside an Opus sound, each track
// counting microseconds, which means a frame's time is its sample's decode time exactly.
const MICROSECOND_TRACKS = initializationSegment({
  handler: 'vide',
  id: TIER_STREAM_PICTURE,
  sampleEntry: visualSampleEntry('hvc1', 64, 36, hvcC([])),
  timescale: 1000000,
}, {
  handler: 'soun',
  id: TIER_STREAM_SOUND,
  sampleEntry: opusSampleEntry(),
  timescale: 1000000,
})

// The streams a suite has written that initialization segment to: a frame it writes follows one.
const described = new WeakSet<TierStream>()

// A frame a row writes to a tier's stream, in the form the live path sends it, and whether the plugin marks a discontinuity before it.
export interface WrittenFrame extends TierFrame {
  readonly discontinuity?: boolean
}

/* Writes one frame of a medium to a tier's stream as a plugin writes fMP4: the stream's initialization segment first, the first time a suite writes the
 * stream, then a fragment of the frame's one sample, its decode time the frame's time, a picture a sync sample for a keyframe, and a discontinuity marked
 * before it for a frame that asks for one. The tier's pacer releases it in a later turn.
 */
export function writeTierFrame(stream: TierStream, medium: StreamTierMedium, frame: WrittenFrame): void {
  if (!described.has(stream)) {
    described.add(stream)
    stream.write(MICROSECOND_TRACKS)
  }

  if (frame.discontinuity === true) {
    stream.discontinuity()
  }

  const decodeTime = BigInt(frame.time)

  stream.write(medium === 'video'
    ? tierStreamFragment({
        picture: [
          pictureSample(frame.data, frame.keyframe === true),
        ],
        pictureTime: decodeTime,
      })
    : tierStreamFragment({
        sound: [
          soundSample(frame.data),
        ],
        soundTime: decodeTime,
      }))
}

// A producer reference time box as a plugin or a muxer writes one, the NTP time given standing at the media time given on the track given: a version 1 box
// writes its media time in 64 bits, and a version 0 box in 32 bits, which takes the media time modulo 2^32.
export function prft({ mediaTime = 1234n, ntpTime = 0xE000000000000000n, trackId = 1, version = 1 }: {
  mediaTime?: bigint
  ntpTime?: bigint
  trackId?: number
  version?: 0 | 1
} = {}): Buffer {
  return fullBox('prft', version, 24, uint32(trackId), uint64(ntpTime), version === 1
    ? uint64(mediaTime)
    : uint32(Number(BigInt.asUintN(32, mediaTime))))
}

export const STYP = box('styp', Buffer.from('msdh', 'latin1'), uint32(0), Buffer.from('msdhmsix', 'latin1'))

/* The box skeleton of an eight second test pattern ffmpeg generated, a 64 by 36 picture at 15 frames per second as H.264 Main beside a 440 Hz tone as
 * AAC, fragmented at each keyframe with ffmpeg's own producer reference time boxes. Each media data box is cut to 16 bytes, and the file is split as a
 * plugin's assembler splits a recording: the initialization segment ends at the first fragment, and each later packet ends after its media data. The
 * first packet holds ftyp, moov and ffmpeg's trailing prft, the second moof and mdat, the third prft, moof and mdat.
 */
const SKELETON_BASE64 = [
  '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',
].join('')

const SKELETON_PACKET_LENGTHS = [1248, 940, 724]

// The skeleton's packets, in the order a recording yields them.
export function skeletonPackets(): Buffer[] {
  const skeleton = Buffer.from(SKELETON_BASE64, 'base64')
  let offset = 0

  return SKELETON_PACKET_LENGTHS.map((length) => {
    const packet = skeleton.subarray(offset, offset + length)

    offset += length

    return packet
  })
}
