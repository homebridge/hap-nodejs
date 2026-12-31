import type { WrittenFragment } from '../recording/ProducerReferenceTimeWriter.js'
import type { Mp4Box } from './mp4Boxes.js'
import type { SplitSegment, SplitTrack } from './mp4TrackSplit.js'
import type { SegmentRun } from './mp4Writer.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { streamTracksOf, TIER_STREAM_PARAMETER_SETS, tierStreamInitialization } from '../../../test-utils/mp4Fixtures.js'
import { ntpSpan } from '../../util/ntp.js'
import { ProducerReferenceTimeWriter } from '../recording/ProducerReferenceTimeWriter.js'
import { readProducerReferenceTime, readTrackBoxEntryBytes, readTrackBoxes, readTrackSamples, walkBoxes } from './mp4Boxes.js'
import { splitFragment, splitInitialization } from './mp4TrackSplit.js'
import { box, writeInitializationSegment, writeSegment } from './mp4Writer.js'

const WALL_CLOCK = Date.parse('2026-11-12T00:00:00.000Z')

// A plugin's stream of an hvc1 picture whose hvcC holds its parameter sets, beside an Opus sound.
const STREAM = streamTracksOf(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))

// A picture run of synthetic samples whose decode time lies past 2^32 at 90 kHz, and a sound run of synthetic Opus packets at 48 kHz, each sample's
// octets its own.
const PICTURES: SegmentRun = {
  decodeTime: 2n ** 32n + 9000n,
  samples: [0x11, 0x22, 0x33].map((octet, index) => ({
    compositionOffset: 0,
    data: Buffer.alloc(2000 + index, octet),
    duration: 3000,
    sync: index === 0,
  })),
}
const SOUNDS: SegmentRun = {
  decodeTime: 96960n,
  samples: [0x44, 0x55].map(octet => ({
    compositionOffset: 0,
    data: Buffer.alloc(160, octet),
    duration: 960,
    sync: true,
  })),
}

// What a served recording keeps of a run: its initialization segment, and a fragment with its runs as the writer's walk read them.
interface StampedRun {
  fragment: Buffer
  initialization: Buffer
  runs: WrittenFragment['runs']
}

// A run in the recorder's form as the writer stamps it: its initialization segment, of the stream's sound unless told otherwise, and one fragment of the
// runs given.
function stamped({ audio, sound = true, video }: { audio?: SegmentRun, sound?: boolean, video: SegmentRun }): StampedRun {
  const writer = new ProducerReferenceTimeWriter()
  const opened = writer.writePacket(writeInitializationSegment({
    audio: sound ? STREAM.audio : undefined,
    video: STREAM.video!,
  }), WALL_CLOCK)
  const [{ bytes, runs }] = writer.writePacket(writeSegment({ audio, sequenceNumber: 7, video }), WALL_CLOCK).fragments

  return { fragment: bytes, initialization: opened.initialization!.bytes, runs }
}

// The one top-level box of a type a buffer holds.
function only(data: Buffer, type: string): Mp4Box {
  return walkBoxes(data).boxes.find(candidate => candidate.type === type)!
}

// The children of a box.
function childrenOf(data: Buffer, parent: Mp4Box): Mp4Box[] {
  return walkBoxes(data, parent.payload, parent.end).boxes
}

// The child of a type a box holds.
function childOf(data: Buffer, parent: Mp4Box, type: string): Mp4Box {
  return childrenOf(data, parent).find(candidate => candidate.type === type)!
}

// The trafs of a fragment's moof, in its order.
function trafsOf(fragment: Buffer): Mp4Box[] {
  return childrenOf(fragment, only(fragment, 'moof')).filter(({ type }) => type === 'traf')
}

// Each track's segment of a fragment, asked for track by track in the run's order, a track with no run in the fragment answering none.
function segmentsOf(fragment: Buffer, tracks: readonly SplitTrack[], runs: WrittenFragment['runs']): SplitSegment[] {
  return tracks.flatMap(({ id }) => splitFragment(fragment, tracks, runs, id) ?? [])
}

// A segment's parts joined, as the sealing reads them.
function joined(segment: SplitSegment): Buffer {
  return Buffer.concat(segment.parts)
}

// The octets of each sample of a track a segment holds, read at its offset from its moof, which follows the segment's box.
function sampleOctets(segment: Buffer, trackId: number): Buffer[] {
  const moof = only(segment, 'moof')
  const { samples } = readTrackSamples(segment, moof, { limit: 4096, trackId })

  return samples.map(({ offset, size }) => segment.subarray(moof.start + offset, moof.start + offset + size))
}

describe('mp4TrackSplit', () => {
  it('splits a run of picture and sound into each track as served, its initialization segment the served ftyp and a moov of every child but the other '
    + 'track\'s trak and trex, the sound\'s Opus entry carried whole under the stream\'s track identifier', () => {
    const { initialization } = stamped({ audio: SOUNDS, video: PICTURES })
    const servedMoov = only(initialization, 'moov')
    const servedChildren = childrenOf(initialization, servedMoov)
    const [servedVideo, servedAudio] = readTrackBoxes(initialization, servedMoov)
    const tracks = splitInitialization(initialization)

    assert.deepEqual(tracks.map(({ id, medium, timescale }) => ({ id, medium, timescale })), [
      { id: 1, medium: 'video', timescale: 90000 },
      { id: 2, medium: 'audio', timescale: 48000 },
    ])

    for (const [track, servedTrack] of [
      [tracks[0], servedVideo],
      [tracks[1], servedAudio],
    ] as const) {
      const segment = track.initialization
      const moov = only(segment, 'moov')
      const children = childrenOf(segment, moov)
      const trackBoxes = readTrackBoxes(segment, moov)
      const mvex = children.find(({ type }) => type === 'mvex')!
      const trexes = childrenOf(segment, mvex)

      assert.equal(walkBoxes(segment).complete, true)
      assert.deepEqual(segment.subarray(0, servedMoov.start), initialization.subarray(0, servedMoov.start))
      assert.deepEqual(children.map(({ type }) => type), ['mvhd', 'trak', 'mvex'])
      assert.deepEqual(segment.subarray(children[0].start, children[0].end), initialization.subarray(servedChildren[0].start, servedChildren[0].end))
      assert.deepEqual(trackBoxes.map(({ track }) => track.id), [track.id])
      assert.deepEqual(segment.subarray(trackBoxes[0].trak.start, trackBoxes[0].trak.end), initialization.subarray(servedTrack.trak.start, servedTrack.trak.end))
      assert.deepEqual(trexes.map(({ payload }) => segment.readUInt32BE(payload + 4)), [track.id])
    }

    assert.deepEqual(
      readTrackBoxEntryBytes(tracks[1].initialization, readTrackBoxes(tracks[1].initialization, only(tracks[1].initialization, 'moov'))[0]),
      readTrackBoxEntryBytes(initialization, servedAudio),
    )
  })

  it('answers a run of picture alone with its one track and the very initialization segment handed in', () => {
    const { initialization } = stamped({ sound: false, video: PICTURES })
    const [track, ...others] = splitInitialization(initialization)

    assert.deepEqual(others, [])
    assert.partialDeepStrictEqual(track, { id: 1, medium: 'video', timescale: 90000 })
    assert.equal(track.initialization, initialization)
  })

  it('splits a fragment of picture and sound into a segment of each, each parsing whole to its samples\' octets, the picture under the served box, the '
    + 'sound under its own track\'s box at its decode time on the stream\'s anchor, and each segment\'s run a view of the served mdat', () => {
    const { fragment, initialization, runs } = stamped({ audio: SOUNDS, video: PICTURES })
    const tracks = splitInitialization(initialization)
    const segments = segmentsOf(fragment, tracks, runs)
    const mdat = only(fragment, 'mdat')
    const servedBox = readProducerReferenceTime(fragment, only(fragment, 'prft'))!

    assert.deepEqual(segments.map(({ id }) => id), [1, 2])

    for (const segment of segments) {
      const bytes = joined(segment)
      const [run] = segment.parts.slice(1)
      const written = segment.id === 1
        ? PICTURES
        : SOUNDS

      assert.partialDeepStrictEqual(walkBoxes(bytes), { complete: true })
      assert.deepEqual(walkBoxes(bytes).boxes.map(({ type }) => type), ['prft', 'moof', 'mdat'])
      assert.deepEqual(childrenOf(bytes, only(bytes, 'moof')).map(({ type }) => type), ['mfhd', 'traf'])
      assert.deepEqual(sampleOctets(bytes, segment.id), written.samples.map(({ data }) => data))

      // The run is the served mdat's own memory, which a copy cannot be even where the buffer pool hands it the same backing store.
      assert.equal(segment.parts.length, 2)
      assert.equal(run.buffer, fragment.buffer)
      assert.ok(run.byteOffset >= (fragment.byteOffset + mdat.payload))
      assert.ok((run.byteOffset + run.length) <= (fragment.byteOffset + mdat.end))
    }

    const [picture, sound] = segments.map(joined)

    assert.deepEqual(picture.subarray(0, 32), fragment.subarray(0, 32))
    assert.deepEqual(readProducerReferenceTime(sound, only(sound, 'prft')), {
      mediaTime: SOUNDS.decodeTime,
      ntpTime: BigInt.asUintN(64, servedBox.ntpTime - ntpSpan(PICTURES.decodeTime, 90000n) + ntpSpan(SOUNDS.decodeTime, 48000n)),
      trackId: 2,
      version: 1,
    })
  })

  it('answers segments whose lengths are their parts\' summed, together the fragment\'s and the second segment\'s own box, moof header, mfhd and mdat '
    + 'header', () => {
    const { fragment, initialization, runs } = stamped({ audio: SOUNDS, video: PICTURES })
    const segments = segmentsOf(fragment, splitInitialization(initialization), runs)

    for (const segment of segments) {
      assert.equal(segment.length, segment.parts.reduce((total, part) => total + part.length, 0))
    }

    assert.equal(segments.reduce((total, { length }) => total + length, 0), fragment.length + 32 + (8 + 16) + 8)
  })

  it('answers a fragment of a run of picture alone with one segment whose one part is the very fragment handed in', () => {
    const { fragment, initialization, runs } = stamped({ sound: false, video: PICTURES })
    const segments = segmentsOf(fragment, splitInitialization(initialization), runs)

    assert.equal(segments.length, 1)
    assert.partialDeepStrictEqual(segments[0], { id: 1, length: fragment.length })
    assert.equal(segments[0].parts.length, 1)
    assert.equal(segments[0].parts[0], fragment)
  })

  it('answers a fragment that holds no sound run, in a run with sound, with the picture\'s segment alone', () => {
    const { fragment, initialization, runs } = stamped({ video: PICTURES })
    const tracks = splitInitialization(initialization)

    assert.equal(splitFragment(fragment, tracks, runs, tracks[1].id), undefined)

    const segments = segmentsOf(fragment, tracks, runs)

    assert.deepEqual(segments.map(({ id }) => id), [1])
    assert.deepEqual(sampleOctets(joined(segments[0]), 1), PICTURES.samples.map(({ data }) => data))
  })

  for (const [what, write, id, sentence] of [
    [
      'a fragment not laid out as the recorder writes one',
      // A box between the moof and the mdat, where the recorder writes none.
      (fragment: Buffer): Buffer => Buffer.concat([
        fragment.subarray(0, only(fragment, 'mdat').start),
        box('free'),
        fragment.subarray(only(fragment, 'mdat').start),
      ]),
      1,
      'A served fragment is not laid out as the recorder writes one: a prft box, a moof of an mfhd and a traf for each track, then one mdat.',
    ],
    [
      'a traf of a track the run\'s tracks do not hold, the picture asked for whose own traf comes first',
      // The sound's traf names a track of its own.
      (fragment: Buffer): Buffer => {
        fragment.writeUInt32BE(3, childOf(fragment, trafsOf(fragment)[1], 'tfhd').payload + 4)

        return fragment
      },
      1,
      'A served fragment holds a run of a track its initialization segment does not hold.',
    ],
    [
      'the asked track\'s run outside the mdat',
      // The sound's trun states a data offset past the mdat's end.
      (fragment: Buffer): Buffer => {
        fragment.writeInt32BE(fragment.length, childOf(fragment, trafsOf(fragment)[1], 'trun').payload + 8)

        return fragment
      },
      2,
      'A served fragment holds a run outside its mdat.',
    ],
  ] as const) {
    it(`refuses ${what}, asked for one track, with a RangeError of its sentence`, () => {
      const { fragment, initialization, runs } = stamped({ audio: SOUNDS, video: PICTURES })
      const tracks = splitInitialization(initialization)
      const written = write(Buffer.from(fragment))

      assert.throws(() => splitFragment(written, tracks, runs, id), RangeError)
      assert.throws(() => splitFragment(written, tracks, runs, id), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(sentence)))
    })
  }
})
