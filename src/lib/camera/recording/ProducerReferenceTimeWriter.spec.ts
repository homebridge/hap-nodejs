import type { TrackFixture } from '../../../test-utils/mp4Fixtures.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { performance } from 'node:perf_hooks'
import { describe, it } from 'node:test'

import {
  box,
  initializationSegment,
  mediaFragment,
  mp4aSampleEntry,
  opusSampleEntry,
  prft,
  skeletonPackets,
  STYP,
  visualSampleEntry,
} from '../../../test-utils/mp4Fixtures.js'
import { walkBoxes } from '../mp4/mp4Boxes.js'
import { ProducerReferenceTimeWriter } from './ProducerReferenceTimeWriter.js'

const WALL_CLOCK = Date.parse('2026-11-12T00:00:00.000Z')
const VIDEO: TrackFixture = { handler: 'vide', id: 1, timescale: 90000 }

const BEFORE_INITIALIZATION = 'The recording yielded a media fragment before any initialization segment.'
const NO_VIDEO_TRACK = 'The recording yielded an initialization segment with no video track.'
const UNREADABLE = 'The recording yielded a packet whose boxes cannot be read.'
const UNTIMEABLE = 'The recording yielded a media fragment with no decode time for its video track.'

// The longest one call of the writer may take, in milliseconds.
const CALL_LIMIT = 2000

// A writer that has read an initialization segment of the tracks given.
function initialized(...tracks: TrackFixture[]): ProducerReferenceTimeWriter {
  const writer = new ProducerReferenceTimeWriter()

  writer.write(initializationSegment(...tracks), WALL_CLOCK)

  return writer
}

/* Answers what a call of the writer answered, and fails the row where the call ran past its limit. The limit is held here because Node's runner applies a row's own
 * only while the row awaits, and a row that calls the writer awaits nothing. The packet is built before the call, whose time is then the writer's alone.
 */
function withinLimit<T>(call: () => T): T {
  const start = performance.now()
  const answer = call()
  const taken = performance.now() - start

  if (taken > CALL_LIMIT) {
    throw new Error(`The writer's call took ${Math.round(taken)} ms, and its limit is ${CALL_LIMIT} ms.`)
  }

  return answer
}

// The fields of the box written at an offset of a packet.
function written(packet: Buffer, offset = 0): { media: bigint, ntp: bigint, track: number, type: string, versionAndFlags: number } {
  return {
    media: packet.readBigUInt64BE(offset + 24),
    ntp: packet.readBigUInt64BE(offset + 16),
    track: packet.readUInt32BE(offset + 12),
    type: packet.toString('latin1', offset + 4, offset + 8),
    versionAndFlags: packet.readUInt32BE(offset + 8),
  }
}

describe('producerReferenceTimeWriter', () => {
  describe('packets it passes as they came', () => {
    it('passes a packet holding no boxes, the one-byte end marker among them', () => {
      const writer = initialized(VIDEO)

      for (const packet of [
        Buffer.alloc(1),
        Buffer.alloc(0),
        Buffer.from('00000004', 'hex'),
      ]) {
        assert.equal(writer.write(packet, WALL_CLOCK), packet)
      }
    })

    it('passes boxes holding neither an initialization segment nor a fragment, a producer reference time box among them kept', () => {
      const writer = initialized(VIDEO)

      for (const packet of [
        Buffer.concat([
          box('free'),
          prft(),
        ]),
        prft(),
        STYP,
      ]) {
        assert.equal(writer.write(packet, WALL_CLOCK), packet)
      }
    })
  })

  describe('initialization segments', () => {
    it('reads a fresh initialization segment\'s track and timescale, keeping the stream\'s anchor', () => {
      const writer = initialized(VIDEO)
      const first = writer.write(mediaFragment({ decodeTime: 0n, trackId: 1 }), WALL_CLOCK)

      writer.write(initializationSegment({ handler: 'vide', id: 2, timescale: 15360 }), WALL_CLOCK + 60000)

      const later = writer.write(mediaFragment({ decodeTime: 15360n, trackId: 2 }), WALL_CLOCK + 60000)

      assert.partialDeepStrictEqual(written(later), { media: 15360n, ntp: written(first).ntp + 2n ** 32n, track: 2 })
    })

    it('times the video track when audio is track 1', () => {
      const writer = initialized({ handler: 'soun', id: 1, timescale: 16000 }, { handler: 'vide', id: 2, timescale: 90000 })
      const packet = writer.write(mediaFragment({ decodeTime: 32000n, trackId: 1 }, { decodeTime: 180000n, trackId: 2 }), WALL_CLOCK)

      assert.partialDeepStrictEqual(written(packet), { media: 180000n, ntp: 0xEE9F800000000000n, track: 2 })
    })

    it('times the first of two video tracks, and refuses a video track of timescale 0 or a movie of audio alone as no video track', () => {
      const writer = initialized(VIDEO, { handler: 'vide', id: 2, timescale: 15360 })

      assert.equal(written(writer.write(mediaFragment({ decodeTime: 0n, trackId: 1 }, { decodeTime: 0n, trackId: 2 }), WALL_CLOCK)).track, 1)

      for (const track of [
        { ...VIDEO, timescale: 0 },
        { handler: 'soun', id: 1, timescale: 16000 },
      ]) {
        assert.throws(() => new ProducerReferenceTimeWriter().write(initializationSegment(track), WALL_CLOCK), { message: NO_VIDEO_TRACK })
      }
    })
  })

  describe('fragments', () => {
    it('writes a version 1 box with flags 24 immediately before a fragment, carrying the video track, the clock and the decode time', () => {
      const fragment = mediaFragment({ decodeTime: 0n, trackId: 1 })
      const packet = initialized(VIDEO).write(fragment, WALL_CLOCK)

      assert.equal(packet.length, 32 + fragment.length)
      assert.equal(packet.readUInt32BE(0), 32)
      assert.deepEqual(written(packet), {
        media: 0n,
        ntp: 0xEE9F800000000000n,
        track: 1,
        type: 'prft',
        versionAndFlags: 0x01000018,
      })
      assert.deepEqual(packet.subarray(32), fragment)
    })

    it('reads a decode time of version 0', () => {
      const packet = initialized(VIDEO).write(mediaFragment({ decodeTime: 360000n, trackId: 1, version: 0 }), WALL_CLOCK)

      assert.equal(written(packet).media, 360000n)
    })

    it('writes a box before each of two fragments in one packet', () => {
      const first = mediaFragment({ decodeTime: 0n, trackId: 1 })
      const second = mediaFragment({ decodeTime: 90000n, trackId: 1 })
      const packet = initialized(VIDEO).write(Buffer.concat([first, second]), WALL_CLOCK)

      assert.deepEqual(packet.subarray(32, 32 + first.length), first)
      assert.deepEqual(packet.subarray(64 + first.length), second)
      assert.partialDeepStrictEqual(written(packet, 32 + first.length), { media: 90000n, ntp: written(packet).ntp + 2n ** 32n })
    })

    it('reads an initialization segment and stamps the fragment that follows it in one packet', () => {
      const initialization = initializationSegment(VIDEO)
      const fragment = mediaFragment({ decodeTime: 0n, trackId: 1 })
      const packet = new ProducerReferenceTimeWriter().write(Buffer.concat([initialization, fragment]), WALL_CLOCK)

      assert.deepEqual(packet.subarray(0, initialization.length), initialization)
      assert.equal(written(packet, initialization.length).track, 1)
      assert.deepEqual(packet.subarray(initialization.length + 32), fragment)
    })

    it('writes the box after a segment type box, immediately before the fragment', () => {
      const fragment = mediaFragment({ decodeTime: 0n, trackId: 1 })
      const packet = initialized(VIDEO).write(Buffer.concat([STYP, fragment]), WALL_CLOCK)

      assert.deepEqual(packet.subarray(0, STYP.length), STYP)
      assert.equal(written(packet, STYP.length).type, 'prft')
      assert.deepEqual(packet.subarray(STYP.length + 32), fragment)
    })
  })

  describe('contract errors', () => {
    it('refuses a fragment before any initialization segment, first or after the end marker', () => {
      const fragment = mediaFragment({ decodeTime: 0n, trackId: 1 })
      const afterMarker = new ProducerReferenceTimeWriter()

      afterMarker.write(Buffer.alloc(1), WALL_CLOCK)

      assert.throws(() => new ProducerReferenceTimeWriter().write(fragment, WALL_CLOCK), { message: BEFORE_INITIALIZATION })
      assert.throws(() => afterMarker.write(fragment, WALL_CLOCK), { message: BEFORE_INITIALIZATION })
    })

    it('refuses a fragment with no run of the video track, or a video run with no decode time', () => {
      const writer = initialized(VIDEO)

      assert.throws(() => writer.write(mediaFragment({ decodeTime: 0n, trackId: 2 }), WALL_CLOCK), { message: UNTIMEABLE })
      assert.throws(() => writer.write(mediaFragment({ trackId: 1 }), WALL_CLOCK), { message: UNTIMEABLE })
    })

    it('refuses a fragment followed by a box running past the packet', () => {
      const packet = Buffer.concat([
        mediaFragment({ decodeTime: 0n, trackId: 1 }),
        Buffer.from('0000004066726565', 'hex'),
      ])

      assert.throws(() => initialized(VIDEO).write(packet, WALL_CLOCK), { message: UNREADABLE })
    })

    it('refuses an initialization segment followed by a box running past the packet', () => {
      const packet = Buffer.concat([
        initializationSegment(VIDEO),
        Buffer.from('0000004066726565', 'hex'),
      ])

      assert.throws(() => new ProducerReferenceTimeWriter().write(packet, WALL_CLOCK), { message: UNREADABLE })
    })

    it('refuses a malformed box inside an initialization segment and inside a fragment', () => {
      const movie = box('moov', Buffer.from('0000004074726166', 'hex'))
      const fragment = box('moof', box('traf', Buffer.from('0000000474666864', 'hex')))

      assert.throws(() => new ProducerReferenceTimeWriter().write(movie, WALL_CLOCK), { message: UNREADABLE })
      assert.throws(() => initialized(VIDEO).write(fragment, WALL_CLOCK), { message: UNREADABLE })
    })
  })

  describe('the clock', () => {
    for (const [how, wallClock, track, decodeTimes, boxes] of [
      [
        'at whole seconds',
        '2026-11-12T00:00:00.000Z',
        VIDEO,
        [0n, 360000n],
        ['00000020707266740100001800000001ee9f8000000000000000000000000000', '00000020707266740100001800000001ee9f8004000000000000000000057e40'],
      ],
      [
        'from a first fragment past its track\'s start',
        '2026-11-12T00:00:00.250Z',
        { handler: 'vide', id: 2, timescale: 15360 },
        [61440n, 122880n],
        ['00000020707266740100001800000002ee9f800040000000000000000000f000', '00000020707266740100001800000002ee9f800440000000000000000001e000'],
      ],
      [
        'across the NTP era\'s wrap',
        '2036-02-07T06:28:16.000Z',
        VIDEO,
        [0n, 360000n],
        ['0000002070726674010000180000000100000000000000000000000000000000', '0000002070726674010000180000000100000004000000000000000000057e40'],
      ],
      [
        'with a 64-bit decode time',
        '2026-11-12T00:00:00.000Z',
        VIDEO,
        [4295057296n],
        ['00000020707266740100001800000001ee9f8000000000000000000100015f90'],
      ],
      [
        'flooring each fraction, as one anchor plus each decode time',
        '2026-11-12T00:00:00.003Z',
        VIDEO,
        [1n, 3001n],
        ['00000020707266740100001800000001ee9f800000c49ba50000000000000001', '00000020707266740100001800000001ee9f8000094d242e0000000000000bb9'],
      ],
    ] as const) {
      it(`writes the clock ${how}`, () => {
        const writer = initialized(track)
        const start = Date.parse(wallClock)

        // Every later fragment is written at a later wall clock, which the box never reads.
        const written = decodeTimes.map((decodeTime, index) => writer.write(mediaFragment({ decodeTime, trackId: track.id }), start + index * 7000))

        assert.deepEqual(written.map(packet => packet.subarray(0, 32).toString('hex')), boxes)
      })
    }
  })

  describe('readings', () => {
    it('reads the skeleton in the bytes it writes: each fragment from its box to its mdat\'s end at its box\'s time with its runs\' durations', () => {
      const [muxed, first, muxedSecond] = skeletonPackets()
      // The skeleton's packets without the muxer's own producer reference time boxes, as the library's recorder writes none.
      const initialization = muxed.subarray(0, muxed.length - 32)
      const second = muxedSecond.subarray(32)
      const writer = new ProducerReferenceTimeWriter()
      const written = writer.writePacket(initialization, WALL_CLOCK)

      assert.deepEqual(written.fragments, [])
      assert.deepEqual(written.initialization?.bytes, initialization)
      assert.deepEqual(written.initialization?.video, { handler: 'vide', id: 1, timescale: 15360 })
      assert.deepEqual([
        ...written.initialization!.sampleEntries.values(),
      ].map(entry => entry?.codec), ['avc1.4d400a', 'mp4a.40.2'])

      for (const [packet, duration] of [
        [first, 62424n],
        [second, 61440n],
      ] as const) {
        const { bytes, fragments } = writer.writePacket(packet, WALL_CLOCK)

        assert.equal(fragments.length, 1)
        assert.deepEqual(fragments[0].bytes, bytes)
        assert.deepEqual(walkBoxes(fragments[0].bytes).boxes.map(({ type }) => type), ['prft', 'moof', 'mdat'])
        assert.equal(fragments[0].ntpTime, bytes.readBigUInt64BE(16))
        assert.equal(fragments[0].runs.find(({ trackId }) => trackId === 1)?.duration, duration)
      }
    })

    it('reads each fragment of a packet from its own box, leaving out the segment type before it, and no reading from the end marker', () => {
      const writer = initialized(VIDEO)
      const packet = Buffer.concat([
        STYP,
        mediaFragment({
          decodeTime: 0n,
          samples: [3000],
          trackId: 1,
        }),
        STYP,
        mediaFragment({
          decodeTime: 3000n,
          samples: [3000],
          trackId: 1,
        }),
      ])
      const { bytes, fragments } = writer.writePacket(packet, WALL_CLOCK)
      const fragmentLength = (bytes.length - 2 * STYP.length) / 2

      assert.deepEqual(fragments.map(fragment => fragment.bytes), [
        bytes.subarray(STYP.length, STYP.length + fragmentLength),
        bytes.subarray(2 * STYP.length + fragmentLength),
      ])
      assert.deepEqual(fragments.map(({ ntpTime }) => ntpTime), [0xEE9F800000000000n, 0xEE9F800000000000n + (3000n << 32n) / 90000n])
      assert.deepEqual(writer.writePacket(Buffer.alloc(1), WALL_CLOCK), {
        bytes: Buffer.alloc(1),
        fragments: [],
      })
    })

    it('keys every track of an initialization segment, a video track whose avcC is too short holding no entry beside its audio track\'s entry', () => {
      const shortVideo = visualSampleEntry('avc1', 64, 36, box('avcC', Buffer.from([1, 0x4D])))
      const audio: TrackFixture = {
        handler: 'soun',
        id: 2,
        sampleEntry: mp4aSampleEntry(2),
        timescale: 16000,
      }
      const { initialization } = new ProducerReferenceTimeWriter().writePacket(initializationSegment({ ...VIDEO, sampleEntry: shortVideo }, audio), WALL_CLOCK)

      assert.deepEqual(initialization?.sampleEntries, new Map([
        [1, undefined],
        [
          2,
          { codec: 'mp4a.40.2', type: 'mp4a' },
        ],
      ]))
    })

    it('keys every track of an initialization segment of many tracks, a video track first, reading each track once', () => {
      const tracks: TrackFixture[] = [
        VIDEO,
        ...Array.from({ length: 6000 }, (_, index) => ({
          handler: 'soun',
          id: index + 2,
          sampleEntry: mp4aSampleEntry(2),
          timescale: 16000,
        })),
      ]
      const segment = initializationSegment(...tracks)
      const { initialization } = withinLimit(() => new ProducerReferenceTimeWriter().writePacket(segment, WALL_CLOCK))

      assert.equal(initialization?.sampleEntries.size, 6001)
      assert.deepEqual(Array.from(initialization!.sampleEntries.keys()), tracks.map(({ id }) => id))
      assert.deepEqual(initialization?.sampleEntries.get(6001), { codec: 'mp4a.40.2', type: 'mp4a' })
    })

    it('keys an identifier an mp4a track and a later Opus track share with the mp4a track\'s entry', () => {
      const tracks: TrackFixture[] = [
        VIDEO,
        {
          handler: 'soun',
          id: 2,
          sampleEntry: mp4aSampleEntry(2),
          timescale: 16000,
        },
        {
          handler: 'soun',
          id: 2,
          sampleEntry: opusSampleEntry(),
          timescale: 48000,
        },
      ]
      const { initialization } = new ProducerReferenceTimeWriter().writePacket(initializationSegment(...tracks), WALL_CLOCK)

      assert.deepEqual(initialization?.sampleEntries, new Map([
        [1, undefined],
        [
          2,
          { codec: 'mp4a.40.2', type: 'mp4a' },
        ],
      ]))
    })

    it('writes with write exactly the bytes writePacket answers, for every packet of the clock\'s vectors and the skeleton', () => {
      const vectors: { decodeTimes: bigint[], track: TrackFixture, wallClock: string }[] = [
        {
          decodeTimes: [0n, 360000n],
          track: VIDEO,
          wallClock: '2026-11-12T00:00:00.000Z',
        },
        {
          decodeTimes: [61440n, 122880n],
          track: { handler: 'vide', id: 2, timescale: 15360 },
          wallClock: '2026-11-12T00:00:00.250Z',
        },
        {
          decodeTimes: [0n, 360000n],
          track: VIDEO,
          wallClock: '2036-02-07T06:28:16.000Z',
        },
        {
          decodeTimes: [4295057296n],
          track: VIDEO,
          wallClock: '2026-11-12T00:00:00.000Z',
        },
        {
          decodeTimes: [1n, 3001n],
          track: VIDEO,
          wallClock: '2026-11-12T00:00:00.003Z',
        },
      ]
      const sequences = [
        ...vectors.map(({ decodeTimes, track, wallClock }) => ({
          packets: [
            initializationSegment(track),
            ...decodeTimes.map(decodeTime => mediaFragment({ decodeTime, trackId: track.id })),
          ],
          wallClock: Date.parse(wallClock),
        })),
        {
          packets: skeletonPackets(),
          wallClock: WALL_CLOCK,
        },
      ]

      for (const { packets, wallClock } of sequences) {
        const writer = new ProducerReferenceTimeWriter()
        const reader = new ProducerReferenceTimeWriter()

        for (const [index, packet] of packets.entries()) {
          assert.deepEqual(writer.write(packet, wallClock + index * 7000), reader.writePacket(packet, wallClock + index * 7000).bytes)
        }
      }
    })
  })

  describe('video levels', () => {
    // A level's tracks as a level writer writes them: its picture track 1, as every writer names it, on a timescale and a default duration of its own.
    const LEVEL: TrackFixture = {
      defaultDuration: 1500,
      handler: 'vide',
      id: 1,
      timescale: 45000,
    }
    const ANCHOR = 0xEE9F800000000000n

    it('stamps a level\'s fragment on the stream\'s one anchor by the level\'s own track, its box naming track 1 at the anchor plus its own decode time, and '
      + 'reads its runs with its own track defaults, the stream timed by its own tracks still', () => {
      const writer = initialized({ ...VIDEO, defaultDuration: 3000 })

      writer.write(mediaFragment({ decodeTime: 0n, trackId: 1 }), WALL_CLOCK)
      writer.writeLevel(2, initializationSegment(LEVEL))

      // Two and a half seconds at 45 kHz, and four samples of the level's default duration.
      const level = writer.writeLevel(2, mediaFragment({ decodeTime: 112500n, samples: 4, trackId: 1 }))
      const served = writer.writePacket(mediaFragment({ decodeTime: 90000n, samples: 4, trackId: 1 }), WALL_CLOCK + 7000)

      assert.deepEqual([
        written(level.bytes),
        level.fragments[0].runs[0].duration,
        written(served.bytes).ntp,
        served.fragments[0].runs[0].duration,
      ], [
        {
          media: 112500n,
          ntp: ANCHOR + (5n << 31n),
          track: 1,
          type: 'prft',
          versionAndFlags: 0x01000018,
        },
        6000n,
        ANCHOR + (1n << 32n),
        12000n,
      ])
    })

    it('refuses a level\'s fragment before the stream\'s first stamped fragment and before the level\'s own initialization segment, and never a level\'s '
      + 'initialization segment or the end packet of its run', () => {
      const writer = initialized(VIDEO)
      const early = mediaFragment({ decodeTime: 0n, trackId: 1 })

      assert.equal(writer.writeLevel(2, initializationSegment(LEVEL)).initialization?.video.timescale, 45000)
      assert.deepEqual(writer.writeLevel(2, Buffer.alloc(0)), {
        bytes: Buffer.alloc(0),
        fragments: [],
      })
      assert.throws(() => writer.writeLevel(2, early), {
        message: 'The recording yielded a media fragment of a video level before the stream\'s first stamped fragment.',
      })

      writer.write(mediaFragment({ decodeTime: 0n, trackId: 1 }), WALL_CLOCK)

      assert.equal(written(writer.writeLevel(2, early).bytes).ntp, ANCHOR)
      assert.throws(() => writer.writeLevel(3, early), { message: BEFORE_INITIALIZATION })
    })
  })
})
