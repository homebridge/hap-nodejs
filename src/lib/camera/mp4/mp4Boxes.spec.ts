import type { Mp4SampleOptions, Mp4TrackSamples } from './mp4Boxes.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import {
  audioSampleEntry,
  avc1SampleEntry,
  avcC,
  box,
  fullBox,
  hvc1SampleEntry,
  hvcC,
  initializationSegment,
  int32,
  largeBox,
  mediaFragment,
  mp4aSampleEntry,
  openBox,
  prft,
  sampleFragment,
  skeletonPackets,
  trun,
  uint32,
  uint64,
  visualSampleEntry,
} from '../../../test-utils/mp4Fixtures.js'
import {
  readProducerReferenceTime,
  readSampleDefaults,
  readTrackBoxEntry,
  readTrackBoxEntryBytes,
  readTrackBoxes,
  readTrackBoxParameterSets,
  readTrackDefaults,
  readTrackFragments,
  readTrackSamples,
  readVideoTrackBox,
  walkBoxes,
} from './mp4Boxes.js'

function types(packet: Buffer): string[] {
  return walkBoxes(packet).boxes.map(({ type }) => type)
}

// The one top-level box of a type a packet holds.
function only(packet: Buffer, type: string): ReturnType<typeof walkBoxes>['boxes'][number] {
  return walkBoxes(packet).boxes.find(candidate => candidate.type === type)!
}

describe('mp4Boxes', () => {
  describe('walkBoxes', () => {
    it('reads a 32-bit size, a 64-bit size after the type, and a size of 0 that runs to the end', () => {
      const packet = Buffer.concat([
        box('styp', Buffer.alloc(4)),
        largeBox('moof', Buffer.alloc(8)),
        openBox('mdat', Buffer.alloc(5)),
      ])

      assert.deepEqual(walkBoxes(packet), {
        boxes: [
          {
            end: 12,
            payload: 8,
            start: 0,
            type: 'styp',
          },
          {
            end: 36,
            payload: 28,
            start: 12,
            type: 'moof',
          },
          {
            end: 49,
            payload: 44,
            start: 36,
            type: 'mdat',
          },
        ],
        complete: true,
      })
    })

    it('reads an empty packet as complete and holding no box', () => {
      assert.deepEqual(walkBoxes(Buffer.alloc(0)), { boxes: [], complete: true })
    })

    for (const [where, packet] of [
      [
        'a size under its header\'s',
        Buffer.concat([
          box('free'),
          Buffer.from('0000000466726565', 'hex'),
        ]),
      ],
      [
        'a 64-bit size under its header\'s',
        Buffer.concat([
          box('free'),
          Buffer.from('000000016672656500000000000000000f', 'hex'),
        ]),
      ],
      [
        'a size running past the packet',
        Buffer.concat([
          box('free'),
          Buffer.from('0000004066726565', 'hex'),
        ]),
      ],
      [
        'a 64-bit size running past the packet',
        Buffer.concat([
          box('free'),
          Buffer.from('00000001667265650000000000000040', 'hex'),
        ]),
      ],
      [
        'a trailing fragment of a header',
        Buffer.concat([
          box('free'),
          Buffer.from('000000', 'hex'),
        ]),
      ],
      [
        'a trailing fragment of a 64-bit header',
        Buffer.concat([
          box('free'),
          Buffer.from('000000016672656500', 'hex'),
        ]),
      ],
    ] as const) {
      it(`ends the walk short at ${where}, keeping the boxes before it`, () => {
        assert.deepEqual(walkBoxes(packet), {
          boxes: [
            {
              end: 8,
              payload: 8,
              start: 0,
              type: 'free',
            },
          ],
          complete: false,
        })
      })
    }

    it('reads the one-byte end marker as no box', () => {
      assert.deepEqual(walkBoxes(Buffer.alloc(1)), { boxes: [], complete: false })
    })

    it('walks one stretch of a buffer', () => {
      const packet = box('moof', box('mfhd', Buffer.alloc(8)), box('traf'))
      const moof = only(packet, 'moof')

      assert.deepEqual(walkBoxes(packet, moof.payload, moof.end).boxes.map(({ type }) => type), ['mfhd', 'traf'])
    })
  })

  describe('tracks', () => {
    it('reads each track\'s identifier, timescale and handler, in versions 0 and 1', () => {
      const packet = initializationSegment(
        { handler: 'soun', id: 1, timescale: 16000 },
        {
          handler: 'vide',
          id: 2,
          timescale: 90000,
          version: 1,
        },
      )

      assert.deepEqual(readTrackBoxes(packet, only(packet, 'moov')).map(({ track }) => track), [
        { handler: 'soun', id: 1, timescale: 16000 },
        { handler: 'vide', id: 2, timescale: 90000 },
      ])
    })

    it('reads the first video track as the video track', () => {
      const packet = initializationSegment(
        { handler: 'soun', id: 1, timescale: 16000 },
        { handler: 'vide', id: 2, timescale: 90000 },
        { handler: 'vide', id: 3, timescale: 15360 },
      )

      const trackBoxes = readTrackBoxes(packet, only(packet, 'moov'))

      assert.equal(readVideoTrackBox(trackBoxes), trackBoxes[1])
      assert.deepEqual(trackBoxes[1].track, { handler: 'vide', id: 2, timescale: 90000 })
    })

    it('reads no video track from a movie of audio alone, or from a video track of timescale 0', () => {
      const audio = initializationSegment({ handler: 'soun', id: 1, timescale: 16000 })
      const stopped = initializationSegment({ handler: 'vide', id: 1, timescale: 0 })

      assert.equal(readVideoTrackBox(readTrackBoxes(audio, only(audio, 'moov'))), undefined)
      assert.equal(readVideoTrackBox(readTrackBoxes(stopped, only(stopped, 'moov'))), undefined)
    })

    for (const [what, packet] of [
      [
        'a track with no header',
        box('moov', box('trak', box('mdia'))),
      ],
      [
        'a track header of version 2',
        box('moov', box('trak', fullBox('tkhd', 2, 0, Buffer.alloc(20)))),
      ],
      [
        'a malformed box inside the movie',
        box('moov', Buffer.from('0000004074726166', 'hex')),
      ],
    ] as const) {
      it(`refuses ${what}`, () => {
        assert.throws(() => readTrackBoxes(packet, only(packet, 'moov')), RangeError)
      })
    }

    // A track header with its two times and no identifier, followed inside the track by its media box. A read past the header would land in that box.
    it('refuses a track header too short for its identifier', () => {
      const mdia = box(
        'mdia',
        fullBox('mdhd', 0, 0, Buffer.alloc(8), Buffer.from('00003a98', 'hex'), Buffer.alloc(4)),
        fullBox('hdlr', 0, 0, Buffer.alloc(4), Buffer.from('vide', 'latin1'), Buffer.alloc(12)),
      )
      const packet = box('moov', box('trak', fullBox('tkhd', 0, 0, Buffer.alloc(8)), mdia))

      assert.throws(() => readTrackBoxes(packet, only(packet, 'moov')), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(
        'An MP4 tkhd box is too short for its fields.',
      )))
    })
  })

  describe('track fragments', () => {
    it('reads each run\'s track and decode time, from 32 bits in version 0 and 64 bits in version 1, and a run with no decode time', () => {
      const packet = mediaFragment(
        { decodeTime: 4294967295n, trackId: 1, version: 0 },
        { decodeTime: 2n ** 64n - 1n, trackId: 2 },
        { trackId: 3 },
      )

      assert.deepEqual(readTrackFragments(packet, only(packet, 'moof')), [
        { baseMediaDecodeTime: 4294967295n, trackId: 1 },
        { baseMediaDecodeTime: 2n ** 64n - 1n, trackId: 2 },
        { trackId: 3 },
      ])
    })

    for (const [what, packet] of [
      [
        'a run with no header',
        box('moof', box('traf')),
      ],
      [
        'a decode time of version 2',
        box('moof', box('traf', fullBox('tfhd', 0, 0, Buffer.alloc(4)), fullBox('tfdt', 2, 0, Buffer.alloc(8)))),
      ],
      [
        'a malformed box inside the run',
        box('moof', box('traf', Buffer.from('0000000474666864', 'hex'))),
      ],
    ] as const) {
      it(`refuses ${what}`, () => {
        assert.throws(() => readTrackFragments(packet, only(packet, 'moof')), RangeError)
      })
    }

    // A version 1 decode time of 32 bits, followed in the fragment by another run. A 64-bit read would take its low half from that run's header.
    it('refuses a version 1 decode time of 32 bits', () => {
      const packet = box(
        'moof',
        box('traf', fullBox('tfhd', 0, 0, Buffer.alloc(4)), fullBox('tfdt', 1, 0, Buffer.alloc(4))),
        box('traf', fullBox('tfhd', 0, 0, Buffer.from('00000002', 'hex'))),
      )

      assert.throws(() => readTrackFragments(packet, only(packet, 'moof')), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(
        'An MP4 tfdt box is too short for its fields.',
      )))
    })
  })

  describe('producer reference times', () => {
    it('reads a prft box of either version, its media time from 32 bits in version 0 and 64 bits in version 1, beside its track and NTP time', () => {
      const [first, second] = [
        prft({
          mediaTime: 0x89ABCDEFn,
          ntpTime: 0xEE9F800000000000n,
          trackId: 2,
          version: 0,
        }),
        prft({
          mediaTime: 0x123456789ABCDEFn,
          ntpTime: 0xFFFFFFFFFFBE76C8n,
          trackId: 1,
          version: 1,
        }),
      ]

      assert.deepEqual([first, second].map(packet => packet.length), [28, 32])
      assert.deepEqual(readProducerReferenceTime(first, only(first, 'prft')), {
        mediaTime: 0x89ABCDEFn,
        ntpTime: 0xEE9F800000000000n,
        trackId: 2,
        version: 0,
      })
      assert.deepEqual(readProducerReferenceTime(second, only(second, 'prft')), {
        mediaTime: 0x123456789ABCDEFn,
        ntpTime: 0xFFFFFFFFFFBE76C8n,
        trackId: 1,
        version: 1,
      })
    })

    for (const [how, packet] of [
      [
        'of version 2',
        fullBox('prft', 2, 24, uint32(1), uint64(0xEE9F800000000000n), uint64(1234n)),
      ],
      [
        'too short for its version',
        box('prft', Buffer.alloc(3)),
      ],
      [
        'of version 0 too short for its media time',
        fullBox('prft', 0, 24, uint32(1), uint64(0xEE9F800000000000n), Buffer.alloc(3)),
      ],
      [
        'of version 1 holding a 32-bit media time',
        fullBox('prft', 1, 24, uint32(1), uint64(0xEE9F800000000000n), uint32(1234)),
      ],
    ] as const) {
      it(`reads nothing from a prft box ${how}, and throws nothing`, () => {
        assert.equal(readProducerReferenceTime(packet, only(packet, 'prft')), undefined)
      })
    }
  })

  describe('durations', () => {
    const NO_DEFAULTS = new Map<number, number>()

    it('sums a run\'s own sample durations across its truns whether or not the caller passes track defaults, and reads none for a run with no trun', () => {
      const packet = box('moof', box('traf', fullBox('tfhd', 0, 0x20008, Buffer.from('0000000100000001', 'hex')), trun([3000, 3003]), trun([2997])))
      const bare = mediaFragment({ trackId: 1 })

      assert.deepEqual(readTrackFragments(packet, only(packet, 'moof'), NO_DEFAULTS), [
        { duration: 9000n, trackId: 1 },
      ])
      assert.deepEqual(readTrackFragments(bare, only(bare, 'moof'), NO_DEFAULTS), [
        { trackId: 1 },
      ])
      assert.deepEqual(readTrackFragments(packet, only(packet, 'moof')), [
        { duration: 9000n, trackId: 1 },
      ])
    })

    it('reads a run\'s duration from its tfhd default with no track defaults passed, and none for a run whose samples have neither source then', () => {
      const packet = mediaFragment({ defaultDuration: 3000, samples: 5, trackId: 1 }, { samples: 4, trackId: 2 })

      assert.deepEqual(readTrackFragments(packet, only(packet, 'moof')), [
        { duration: 15000n, trackId: 1 },
        { trackId: 2 },
      ])
    })

    it('takes a run\'s default sample duration from its tfhd before its track\'s default', () => {
      const packet = mediaFragment({ defaultDuration: 3000, samples: 5, trackId: 1 })

      assert.deepEqual(readTrackFragments(packet, only(packet, 'moof'), new Map([
        [1, 1],
      ])), [
        { duration: 15000n, trackId: 1 },
      ])
    })

    it('takes a track\'s default sample duration from its trex, and reads none for a run whose samples have no duration anywhere', () => {
      const initialization = initializationSegment(
        {
          defaultDuration: 3000,
          handler: 'vide',
          id: 1,
          timescale: 90000,
        },
        { handler: 'soun', id: 2, timescale: 16000 },
      )
      const packet = mediaFragment({ samples: 4, trackId: 1 }, { samples: 4, trackId: 2 })
      const defaults = readTrackDefaults(initialization, only(initialization, 'moov'))

      assert.deepEqual(defaults, new Map([
        [1, 3000],
      ]))
      assert.deepEqual(readTrackFragments(packet, only(packet, 'moof'), defaults), [
        { duration: 12000n, trackId: 1 },
        { trackId: 2 },
      ])
    })

    it('reads each run\'s duration past a tfhd\'s base data offset and description index, and past a trun\'s first sample flags and composition offsets', () => {
      // The tfhd names a base data offset, a sample description index and a default duration; the trun a data offset, first sample flags and, for each
      // sample, its duration, size and composition offset.
      const described = fullBox('tfhd', 0, 0x0B, uint32(1), uint64(8n), uint32(1), uint32(3000))
      const offsets = fullBox('trun', 0, 0xB05, uint32(2), uint32(0), uint32(0x02000000), uint32(3000), uint32(16), uint32(0), uint32(3003), uint32(16), uint32(1000))
      const packet = box('moof', box('traf', described, trun(5)), box('traf', fullBox('tfhd', 0, 0x20000, uint32(2)), offsets))

      assert.deepEqual(readTrackFragments(packet, only(packet, 'moof'), NO_DEFAULTS).map(({ duration }) => duration), [15000n, 6003n])
    })

    for (const [what, packet, message] of [
      [
        'a trun whose sample count runs past its box',
        box('moof', box('traf', fullBox('tfhd', 0, 0, Buffer.alloc(4)), fullBox('trun', 0, 0x100, Buffer.from('00000003', 'hex'), Buffer.alloc(8)))),
        'An MP4 trun box is too short for its fields.',
      ],
      [
        'a tfhd whose flags name a default duration it does not hold',
        box('moof', box('traf', fullBox('tfhd', 0, 0x8, Buffer.alloc(4)), trun(1))),
        'An MP4 tfhd box is too short for its fields.',
      ],
    ] as const) {
      it(`refuses ${what}`, () => {
        assert.throws(() => readTrackFragments(packet, only(packet, 'moof'), NO_DEFAULTS), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(message)))
      })
    }

    it('refuses a trex too short for its default duration', () => {
      const packet = box('moov', box('mvex', fullBox('trex', 0, 0, Buffer.alloc(8))))

      assert.throws(() => readTrackDefaults(packet, only(packet, 'moov')), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(
        'An MP4 trex box is too short for its fields.',
      )))
    })
  })

  describe('sample entries', () => {
    function entryOf(sampleEntry: Buffer, handler = 'vide'): ReturnType<typeof readTrackBoxEntry> {
      const packet = initializationSegment({
        handler,
        id: 7,
        sampleEntry,
        timescale: 90000,
      })
      const [trackBox] = readTrackBoxes(packet, only(packet, 'moov'))

      return readTrackBoxEntry(packet, trackBox)
    }

    it('reads an avc1 entry\'s size and its codec from its avcC', () => {
      assert.deepEqual(entryOf(avc1SampleEntry(1920, 1080, 0x4D, 0x00, 0x28)), {
        codec: 'avc1.4d0028',
        height: 1080,
        type: 'avc1',
        width: 1920,
      })
    })

    it('reads an hvc1 entry\'s size and its codec from its hvcC', () => {
      assert.deepEqual(entryOf(hvc1SampleEntry(1920, 1080)), {
        codec: 'hvc1.1.6.L120.90',
        height: 1080,
        type: 'hvc1',
        width: 1920,
      })
    })

    it('reads an hev1 entry\'s codec from its hvcC as it reads an hvc1 entry\'s, under the entry\'s own type', () => {
      assert.deepEqual(entryOf(visualSampleEntry('hev1', 1920, 1080, box('hvcC', Buffer.from('01016000000090000000000078', 'hex')))), {
        codec: 'hev1.1.6.L120.90',
        height: 1080,
        type: 'hev1',
        width: 1920,
      })
    })

    // The records libx265 and VideoToolbox wrote for test patterns, each beside the label FFmpeg derives from the same bytes: the high tier, the Main 10
    // profile and a constraint byte written with a letter among them.
    for (const [head, codec] of [
      ['01216000000090000000000078', 'hvc1.1.6.H120.90'],
      ['0122200000009000000000007b', 'hvc1.2.4.H123.90'],
      ['01216000000090000000000099', 'hvc1.1.6.H153.90'],
      ['010160000000b0000000000078', 'hvc1.1.6.L120.b0'],
      ['010220000000b0000000000078', 'hvc1.2.4.L120.b0'],
    ]) {
      it(`reads an hvcC opening ${head} as ${codec}`, () => {
        assert.equal(entryOf(hvc1SampleEntry(1920, 1080, Buffer.from(head, 'hex')))?.codec, codec)
      })
    }

    it('reads an mp4a entry\'s codec from its esds, an escaped audio object type among them', () => {
      assert.deepEqual(entryOf(mp4aSampleEntry(2), 'soun'), { codec: 'mp4a.40.2', type: 'mp4a' })
      assert.deepEqual(entryOf(mp4aSampleEntry(42), 'soun'), { codec: 'mp4a.40.42', type: 'mp4a' })
    })

    it('reads an mp4a entry\'s codec past its ES descriptor\'s dependency, URL and OCR stream fields', () => {
      // The flags name all three: a dependency's ES ID, a URL of three bytes after its length and an OCR ES ID.
      const flagged = Buffer.concat([
        Buffer.from([0xE0, 0, 2, 3]),
        Buffer.from('abc', 'latin1'),
        Buffer.from([0, 3]),
      ])

      assert.deepEqual(entryOf(mp4aSampleEntry(2, flagged), 'soun'), { codec: 'mp4a.40.2', type: 'mp4a' })
    })

    it('reads an Opus entry\'s codec as the entry\'s own type', () => {
      // An Opus Specific Box: its version, channel count, pre-skip, input sample rate, output gain and channel mapping family.
      const opus = audioSampleEntry('Opus', box('dOps', Buffer.from([0, 1, 0x01, 0x38]), uint32(16000), Buffer.from([0, 0, 0])))

      assert.deepEqual(entryOf(opus, 'soun'), { channels: 1, codec: 'Opus', type: 'Opus' })
    })

    it('reads an Opus entry\'s output channel count from its dOps, the octet after the box\'s version, and none from an entry holding no dOps', () => {
      const stereo = audioSampleEntry('Opus', box('dOps', Buffer.from([0, 2, 0x01, 0x38]), uint32(48000), Buffer.from([0, 0, 0])))

      assert.deepEqual(entryOf(stereo, 'soun'), { channels: 2, codec: 'Opus', type: 'Opus' })
      assert.deepEqual(entryOf(audioSampleEntry('Opus'), 'soun'), { codec: 'Opus', type: 'Opus' })
    })

    it('reads an entry of another type with its size and no codec', () => {
      const hevc = visualSampleEntry('hvc1', 1920, 1080, box('hvcC', Buffer.alloc(23)))

      assert.deepEqual(entryOf(hevc), { height: 1080, type: 'hvc1', width: 1920 })
    })

    it('reads a track\'s first sample entry whole as a view of the segment, and none from a track holding no entry', () => {
      const sampleEntry = hvc1SampleEntry(1920, 1080)
      const packet = initializationSegment(
        {
          handler: 'vide',
          id: 1,
          sampleEntry,
          timescale: 90000,
        },
        {
          handler: 'soun',
          id: 2,
          sampleEntry: Buffer.alloc(0),
          timescale: 48000,
        },
      )
      const [video, empty] = readTrackBoxes(packet, only(packet, 'moov'))
      const bytes = readTrackBoxEntryBytes(packet, video)

      assert.deepEqual(bytes, sampleEntry)
      assert.equal(bytes?.buffer, packet.buffer)
      assert.equal(readTrackBoxEntryBytes(packet, empty), undefined)
    })

    for (const [what, sampleEntry, handler, message] of [
      [
        'a video entry too short for its fields',
        box('avc1', Buffer.alloc(40)),
        'vide',
        'An MP4 avc1 box is too short for its fields.',
      ],
      [
        'an avcC too short for its level',
        visualSampleEntry('avc1', 64, 36, box('avcC', Buffer.from([1, 0x4D]))),
        'vide',
        'An MP4 avcC box is too short for its fields.',
      ],
      [
        'an hvcC too short for its level',
        visualSampleEntry('hvc1', 64, 36, box('hvcC', Buffer.from([1, 0x01, 0x60]))),
        'vide',
        'An MP4 hvcC box is too short for its fields.',
      ],
      [
        'an esds cut inside its decoder config',
        audioSampleEntry('mp4a', fullBox('esds', 0, 0, Buffer.from([0x03, 0x05, 0, 1, 0, 0x04, 0x0D]))),
        'soun',
        'An MP4 esds box is too short for its fields.',
      ],
      [
        'a dOps too short for its channel count',
        audioSampleEntry('Opus', box('dOps', Buffer.from([0]))),
        'soun',
        'An MP4 dOps box is too short for its fields.',
      ],
    ] as const) {
      it(`refuses ${what}`, () => {
        assert.throws(() => entryOf(sampleEntry, handler), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(message)))
      })
    }
  })

  describe('parameter sets', () => {
    const VPS = Buffer.from('40010c01ffff016000000300', 'hex')
    const SPS = Buffer.from('420101016000000300900000', 'hex')
    const PPS = Buffer.from('4401c172b462', 'hex')
    const SEI = Buffer.from('4e01050a', 'hex')

    // A synthetic H.264 sequence and picture parameter set, which a well-formed avcC holds.
    const AVC_SEQUENCE = Buffer.from('674d401f', 'hex')
    const AVC_PICTURE = Buffer.from('68ebef20', 'hex')

    // The bound the stream reader hands the box reader: each set behind a four-octet length, in at most 16 KiB.
    const BOUND = { lengthSize: 4, limit: 16 * 1024 }

    function setsOf(sampleEntry: Buffer): ReturnType<typeof readTrackBoxParameterSets> {
      const packet = initializationSegment({
        handler: 'vide',
        id: 7,
        sampleEntry,
        timescale: 90000,
      })
      const [trackBox] = readTrackBoxes(packet, only(packet, 'moov'))

      return readTrackBoxParameterSets(packet, trackBox, BOUND)
    }

    it('reads an hvcC\'s units array by array with each length size, and no parameter sets from an entry of another type, the skeleton\'s avc1 among them, '
      + 'and refuses a record too short for what it announces', () => {
      const arrays = [
        {
          type: 32,
          units: [VPS],
        },
        {
          type: 33,
          units: [SPS],
        },
        {
          type: 34,
          units: [
            PPS,
            PPS.subarray(0, 4),
          ],
        },
        {
          type: 39,
          units: [SEI],
        },
      ]
      const [initialization] = skeletonPackets()
      const skeletonTracks = readTrackBoxes(initialization, only(initialization, 'moov'))

      // An hvcC announcing two arrays and holding one, one whose array announces two units and holds one, one whose unit's length runs past its record,
      // and one of version 0, each written over a record of one array.
      const twoArrays = hvcC(arrays.slice(0, 1))
      const twoUnits = hvcC(arrays.slice(0, 1))
      const longUnit = hvcC(arrays.slice(0, 1))
      const versionZero = hvcC(arrays.slice(0, 1))

      twoArrays.writeUInt8(2, 30)
      twoUnits.writeUInt16BE(2, 32)
      longUnit.writeUInt16BE(VPS.length + 1, 34)
      versionZero.writeUInt8(0, 8)

      // The hvcC records above, and an entry holding no record.
      const refusals: [string, Buffer[], string][] = [
        [
          'hvc1',
          [twoArrays],
          'An MP4 hvcC box is too short for the parameter sets it announces.',
        ],
        [
          'hvc1',
          [twoUnits],
          'An MP4 hvcC box is too short for the parameter sets it announces.',
        ],
        [
          'hev1',
          [longUnit],
          'An MP4 hvcC box is too short for the parameter sets it announces.',
        ],
        [
          'hvc1',
          [versionZero],
          'An MP4 hvcC box has version 0, which HAP-NodeJS does not read.',
        ],
        ['hvc1', [], 'An MP4 hvc1 box holds no hvcC box.'],
      ]

      assert.deepEqual(setsOf(visualSampleEntry('hvc1', 64, 36, hvcC(arrays))), {
        nalLengthSize: 4,
        units: [
          VPS,
          SPS,
          PPS,
          PPS.subarray(0, 4),
          SEI,
        ],
      })
      assert.deepEqual(setsOf(visualSampleEntry('hev1', 64, 36, hvcC(arrays.slice(0, 1), 2))), {
        nalLengthSize: 2,
        units: [VPS],
      })
      // An avc3 entry carrying a well-formed avcC holds no HEVC parameter sets.
      assert.equal(setsOf(visualSampleEntry('avc3', 64, 36, avcC([AVC_SEQUENCE], [AVC_PICTURE]))), undefined)
      // The skeleton's video entry is avc1, whose avcC the box reader reads for its codec alone, and its audio track is AAC, whose entry holds no parameter
      // sets.
      assert.deepEqual(skeletonTracks.map(trackBox => readTrackBoxParameterSets(initialization, trackBox, BOUND)), [undefined, undefined])

      for (const [type, boxes, message] of refusals) {
        assert.throws(() => setsOf(visualSampleEntry(type, 64, 36, ...boxes)), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(message)))
      }
    })

    it('refuses an hvcC whose sets pass the reader\'s bound at the set that passes it, though the record runs out before the sets it announces', () => {
      // One array announcing 10,000 units of no octets and holding 4,100: the bound's 16 KiB take 4,096 of them behind their four-octet lengths, and the
      // 4,097th passes it while the record still holds it, where a walk reading every unit first meets the record's end at the 4,101st.
      const record = hvcC([
        {
          type: 39,
          units: Array.from({ length: 4100 }, () => Buffer.alloc(0)),
        },
      ])

      record.writeUInt16BE(10000, 32)

      assert.throws(
        () => setsOf(visualSampleEntry('hvc1', 64, 36, record)),
        (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(
          'An MP4 hvcC box holds parameter sets that take more than the 16384 octets its reader puts in a keyframe.',
        )),
      )
    })

    // A version 1 record one octet short of its fixed fields, its entry's last box, which means a read past its end meets the buffer's end.
    it('refuses an hvcC too short for its fixed fields with the box module\'s message', () => {
      const sampleEntry = visualSampleEntry('hvc1', 64, 36, box('hvcC', Buffer.from('01016000000090000000000078f000fcfdf8f800000f', 'hex')))

      assert.throws(() => setsOf(sampleEntry), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError('An MP4 hvcC box is too short for its fields.')))
    })
  })

  describe('samples', () => {
    // A limit far past the samples of the track any row's fragment holds, but for the rows refusing a fragment past it.
    const LIMIT = 4096

    // A fragment's samples for track 1.
    function samplesIn(packet: Buffer, options: Partial<Mp4SampleOptions> = {}): Mp4TrackSamples {
      return readTrackSamples(packet, only(packet, 'moof'), { limit: LIMIT, trackId: 1, ...options })
    }

    // The flags of a sync sample that depends on no other, and of a sample that is no sync sample and depends on one before it.
    const SYNC = 0x02000000
    const NON_SYNC = 0x01010000

    it('takes a sample\'s size, duration and flags from its trun, else its tfhd, else its trex, a run\'s first sample flags over every other, flags with no '
      + 'source as zero, and a version 1 trun\'s signed composition offset, refusing a size or a needed duration with no source', () => {
      const own = sampleFragment({
        decodeTime: 9000n,
        samples: [
          {
            compositionOffset: 6000,
            data: Buffer.alloc(4, 1),
            duration: 3000,
            flags: SYNC,
          },
          {
            data: Buffer.alloc(2, 2),
            duration: 3003,
            flags: NON_SYNC,
          },
        ],
        trackId: 1,
      })
      const offset = own.length - 6
      const runDefaults = box('moof', box(
        'traf',
        fullBox('tfhd', 0, 0x20038, uint32(1), uint32(3000), uint32(5), uint32(NON_SYNC)),
        fullBox('tfdt', 1, 0, uint64(0n)),
        fullBox('trun', 0, 0x1, uint32(2), int32(100)),
      ))
      const trex = box('moov', box('mvex', fullBox('trex', 0, 0, uint32(1), uint32(1), uint32(1024), uint32(7), uint32(NON_SYNC))))
      const trackDefaults = readSampleDefaults(trex, only(trex, 'moov'))
      const bare = box('moof', box('traf', fullBox('tfhd', 0, 0x20000, uint32(1)), fullBox('tfdt', 0, 0, uint32(0)), fullBox('trun', 0, 0x1, uint32(2), int32(100))))
      // A trun naming its first sample flags and each sample's size and flags, and a tfhd whose default flags name no sync sample.
      const first = box('moof', box(
        'traf',
        fullBox('tfhd', 0, 0x20028, uint32(1), uint32(3000), uint32(NON_SYNC)),
        fullBox('tfdt', 0, 0, uint32(0)),
        fullBox('trun', 0, 0x605, uint32(2), int32(100), uint32(SYNC), uint32(3), uint32(NON_SYNC), uint32(3), uint32(NON_SYNC)),
      ))
      const unflagged = box('moof', box('traf', fullBox('tfhd', 0, 0x20018, uint32(1), uint32(3000), uint32(4)), fullBox('trun', 0, 0, uint32(2))))
      const [, skeleton] = skeletonPackets()

      assert.deepEqual(samplesIn(own), {
        decodeTime: 15003n,
        samples: [
          {
            compositionOffset: 6000,
            decodeTime: 9000n,
            duration: 3000,
            offset,
            size: 4,
            sync: true,
          },
          {
            compositionOffset: 0,
            decodeTime: 12000n,
            duration: 3003,
            offset: offset + 4,
            size: 2,
            sync: false,
          },
        ],
      })
      assert.deepEqual(samplesIn(runDefaults, {
        defaults: new Map([
          [
            1,
            { duration: 1, flags: 0, size: 1 },
          ],
        ]),
      }), {
        decodeTime: 6000n,
        samples: [
          {
            compositionOffset: 0,
            decodeTime: 0n,
            duration: 3000,
            offset: 100,
            size: 5,
            sync: false,
          },
          {
            compositionOffset: 0,
            decodeTime: 3000n,
            duration: 3000,
            offset: 105,
            size: 5,
            sync: false,
          },
        ],
      })
      assert.deepEqual(trackDefaults, new Map([
        [
          1,
          { duration: 1024, flags: NON_SYNC, size: 7 },
        ],
      ]))
      assert.deepEqual(samplesIn(bare, { defaults: trackDefaults }), {
        decodeTime: 2048n,
        samples: [
          {
            compositionOffset: 0,
            decodeTime: 0n,
            duration: 1024,
            offset: 100,
            size: 7,
            sync: false,
          },
          {
            compositionOffset: 0,
            decodeTime: 1024n,
            duration: 1024,
            offset: 107,
            size: 7,
            sync: false,
          },
        ],
      })
      assert.deepEqual(samplesIn(first).samples.map(({ sync }) => sync), [true, false])
      // The skeleton's video run names its first sample flags, a sync sample's, over its tfhd's default flags, which name no sync sample.
      assert.deepEqual(readTrackSamples(skeleton, only(skeleton, 'moof'), { limit: LIMIT, trackId: 1 }).samples.slice(0, 3).map(({ sync }) => sync), [true, false, false])
      assert.deepEqual(samplesIn(unflagged, { decodeTime: 90000n }), {
        decodeTime: 96000n,
        samples: [
          {
            compositionOffset: 0,
            decodeTime: 90000n,
            duration: 3000,
            offset: 0,
            size: 4,
            sync: true,
          },
          {
            compositionOffset: 0,
            decodeTime: 93000n,
            duration: 3000,
            offset: 4,
            size: 4,
            sync: true,
          },
        ],
      })

      // A composition offset of -3003 reads signed from a version 1 trun and unsigned from a version 0 one.
      const negative = (trunVersion: 0 | 1): Buffer => sampleFragment({
        decodeTime: 3003n,
        samples: [
          {
            compositionOffset: -3003,
            data: Buffer.alloc(1),
          },
        ],
        trackId: 1,
        trunVersion,
      })

      assert.equal(samplesIn(negative(1)).samples[0].compositionOffset, -3003)
      assert.equal(samplesIn(negative(0)).samples[0].compositionOffset, 2 ** 32 - 3003)

      // A trex too short for its default size and flags names neither, and a run it sizes has no size.
      const short = box('moov', box('mvex', fullBox('trex', 0, 0, uint32(1), uint32(1), uint32(1024))))

      assert.deepEqual(readSampleDefaults(short, only(short, 'moov')), new Map([
        [
          1,
          { duration: 1024 },
        ],
      ]))
      assert.throws(() => samplesIn(bare), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError('An MP4 trun box holds a sample with no size.')))
      assert.throws(() => samplesIn(bare, {
        defaults: readSampleDefaults(short, only(short, 'moov')),
      }), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError('An MP4 trun box holds a sample with no size.')))

      // Two samples with no duration anywhere: the second's decode time has no source, and a run of one sample ends with no decode time.
      const untimed = box('moof', box('traf', fullBox('tfhd', 0, 0x20010, uint32(1), uint32(4)), fullBox('tfdt', 0, 0, uint32(0)), fullBox('trun', 0, 0, uint32(2))))
      const single = box('moof', box('traf', fullBox('tfhd', 0, 0x20010, uint32(1), uint32(4)), fullBox('tfdt', 0, 0, uint32(0)), fullBox('trun', 0, 0, uint32(1))))

      assert.throws(() => samplesIn(untimed), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(
        'An MP4 fragment holds a sample whose decode time has no source, neither a tfdt box nor the duration of the sample before it.',
      )))
      assert.deepEqual(samplesIn(single), {
        samples: [
          {
            compositionOffset: 0,
            decodeTime: 0n,
            offset: 0,
            size: 4,
            sync: true,
          },
        ],
      })
      assert.throws(() => samplesIn(unflagged), RangeError)
    })

    it('reads a sample\'s size, duration and flags from a trun carrying each beside a tfhd naming other defaults', () => {
      // A tfhd naming a default duration of 3000, size of 5 and flags of no sync sample, and a trun naming each sample's own duration, size and flags.
      const packet = box('moof', box(
        'traf',
        fullBox('tfhd', 0, 0x20038, uint32(1), uint32(3000), uint32(5), uint32(NON_SYNC)),
        fullBox('tfdt', 0, 0, uint32(0)),
        fullBox('trun', 0, 0x701, uint32(2), int32(100), uint32(1000), uint32(3), uint32(SYNC), uint32(2000), uint32(6), uint32(SYNC)),
      ))

      assert.deepEqual(samplesIn(packet), {
        decodeTime: 3000n,
        samples: [
          {
            compositionOffset: 0,
            decodeTime: 0n,
            duration: 1000,
            offset: 100,
            size: 3,
            sync: true,
          },
          {
            compositionOffset: 0,
            decodeTime: 1000n,
            duration: 2000,
            offset: 103,
            size: 6,
            sync: true,
          },
        ],
      })
    })

    it('reads a sample whose flags set the dependency on another sample alone as a sync sample, and one whose flags set the non-sync bit alone as none', () => {
      const packet = box('moof', box(
        'traf',
        fullBox('tfhd', 0, 0x20018, uint32(1), uint32(1), uint32(4)),
        fullBox('tfdt', 0, 0, uint32(0)),
        fullBox('trun', 0, 0x401, uint32(2), int32(0), uint32(0x01000000), uint32(0x00010000)),
      ))

      assert.deepEqual(samplesIn(packet).samples.map(({ sync }) => sync), [true, false])
    })

    it('reads a sample whose duration has no source with none, and one whose trun states a duration of zero with that duration', () => {
      // One sample sized 4 by its tfhd, its duration in neither its trun, its tfhd nor a trex.
      const unstated = box('moof', box('traf', fullBox('tfhd', 0, 0x20010, uint32(1), uint32(4)), fullBox('tfdt', 0, 0, uint32(0)), fullBox('trun', 0, 0, uint32(1))))
      // One sample whose trun states its duration as zero and its size as 4.
      const zero = box('moof', box('traf', fullBox('tfhd', 0, 0x20000, uint32(1)), fullBox('tfdt', 0, 0, uint32(0)), fullBox('trun', 0, 0x300, uint32(1), uint32(0),
        uint32(4))))
      const [none] = samplesIn(unstated).samples
      const [stated] = samplesIn(zero).samples

      assert.ok(!('duration' in none))
      assert.equal(stated.duration, 0)
    })

    it('continues a traf of the track with no tfdt from the decode time handed in, though another track\'s traf before it carries one', () => {
      const packet = box(
        'moof',
        box('traf', fullBox('tfhd', 0, 0x20000, uint32(2)), fullBox('tfdt', 0, 0, uint32(5000))),
        box('traf', fullBox('tfhd', 0, 0x20018, uint32(1), uint32(1), uint32(4)), fullBox('trun', 0, 0, uint32(2))),
      )

      assert.deepEqual(samplesIn(packet, { decodeTime: 90000n }), {
        decodeTime: 90002n,
        samples: [
          {
            compositionOffset: 0,
            decodeTime: 90000n,
            duration: 1,
            offset: 0,
            size: 4,
            sync: true,
          },
          {
            compositionOffset: 0,
            decodeTime: 90001n,
            duration: 1,
            offset: 4,
            size: 4,
            sync: true,
          },
        ],
      })
    })

    it('reads a trex holding a default size and no default flags as naming that size, which sizes a run', () => {
      const sized = box('moov', box('mvex', fullBox('trex', 0, 0, uint32(1), uint32(1), uint32(1024), uint32(7))))
      const defaults = readSampleDefaults(sized, only(sized, 'moov'))
      const bare = box('moof', box('traf', fullBox('tfhd', 0, 0x20000, uint32(1)), fullBox('tfdt', 0, 0, uint32(0)), fullBox('trun', 0, 0x1, uint32(2), int32(100))))

      assert.deepEqual(defaults, new Map([
        [
          1,
          { duration: 1024, size: 7 },
        ],
      ]))
      assert.deepEqual(samplesIn(bare, { defaults }).samples.map(({ offset, size }) => [offset, size]), [
        [100, 7],
        [107, 7],
      ])
    })

    it('counts a trun\'s data from its data offset past the moof, a trun with none after the one before it, a traf after the one before it, and refuses a '
      + 'tfhd naming a base data offset of its own with the muxer flag that writes the layout a stream needs', () => {
      const placed = sampleFragment({
        decodeTime: 0n,
        samples: [
          {
            data: Buffer.from('aabbcc', 'hex'),
            duration: 1,
          },
          {
            data: Buffer.from('dd', 'hex'),
            duration: 1,
          },
        ],
        trackId: 1,
      })
      const decodeTime = fullBox('tfdt', 0, 0, uint32(0))
      // Track 1's tfhd naming a default duration of 1 and size of 4, counting its runs' data from the moof or from where the traf before it ends.
      const fromMoofHeader = fullBox('tfhd', 0, 0x20018, uint32(1), uint32(1), uint32(4))
      const followingHeader = fullBox('tfhd', 0, 0x18, uint32(1), uint32(1), uint32(4))
      // Track 2's run of three samples of 10 octets from 300, then track 1's runs, counted from where track 2's data ends unless their tfhd says otherwise.
      const other = box('traf', fullBox('tfhd', 0, 0x20010, uint32(2), uint32(10)), fullBox('trun', 0, 0x1, uint32(3), int32(300)))
      const unsizedOther = box('traf', fullBox('tfhd', 0, 0, uint32(2)), fullBox('trun', 0, 0x1, uint32(3), int32(300)))
      const runs = [
        decodeTime,
        fullBox('trun', 0, 0x1, uint32(2), int32(6)),
        fullBox('trun', 0, 0, uint32(1)),
      ]
      const following = box('moof', other, box('traf', followingHeader, ...runs))
      const fromMoof = box('moof', other, box('traf', fromMoofHeader, ...runs))
      const first = box('moof', box('traf', followingHeader, decodeTime, fullBox('trun', 0, 0, uint32(2))))
      const unsized = box('moof', unsizedOther, box('traf', followingHeader, ...runs))
      const absoluteHeader = fullBox('tfhd', 0, 0x1, uint32(1), uint64(4096n))
      const absolute = box('moof', box('traf', absoluteHeader, decodeTime, fullBox('trun', 0, 0x201, uint32(1), int32(0), uint32(4))))
      const offsets = (packet: Buffer): number[] => samplesIn(packet).samples.map(({ offset }) => offset)

      assert.deepEqual(samplesIn(placed).samples.map(({ offset, size }) => placed.subarray(offset, offset + size).toString('hex')), ['aabbcc', 'dd'])
      assert.deepEqual(offsets(following), [336, 340, 344])
      assert.deepEqual(offsets(fromMoof), [6, 10, 14])
      assert.deepEqual(offsets(first), [0, 4])
      assert.throws(() => offsets(unsized), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(
        'An MP4 traf box follows a run whose sample sizes have no source.',
      )))
      assert.deepEqual(readTrackSamples(unsized, only(unsized, 'moof'), { limit: LIMIT, trackId: 3 }), { samples: [] })
      assert.throws(() => offsets(absolute), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(
        'An MP4 fragment places its data by an absolute file offset, which a stream cannot follow, and ffmpeg '
        + 'writes the layout a stream needs under its default_base_moof muxer flag.',
      )))
      assert.throws(() => offsets(absolute), { message: /default_base_moof/ })
    })

    describe('refuses a sample count past a trun\'s fields or past the limit across its fragment, and places another track\'s run of one sample size with no '
      + 'walk', () => {
      const decodeTime = fullBox('tfdt', 0, 0, uint32(0))
      // Track 1's tfhd naming a default duration of 1 and size of 4, counting its runs' data from where the traf before it ends.
      const followingHeader = fullBox('tfhd', 0, 0x18, uint32(1), uint32(1), uint32(4))

      // A trun of the samples given, carrying no fields.
      function run(count: number): Buffer {
        return fullBox('trun', 0, 0, uint32(count))
      }

      // Track 2's traf of one run of the samples given, carrying a data offset and no per-sample fields, its data from 300 and each sample of the size its
      // tfhd gives.
      function otherTraf(count: number, size: number): Buffer {
        return box('traf', fullBox('tfhd', 0, 0x20010, uint32(2), uint32(size)), fullBox('trun', 0, 0x1, uint32(count), int32(300)))
      }

      // The refusal of a fragment holding more samples of the track than the limit, which it names.
      function limitError(limit: number): RangeError {
        return new RangeError(`An MP4 fragment holds more samples of a track than the ${limit} its reader takes from one fragment.`)
      }

      it('refuses a run whose per-sample fields claim more samples than its box holds', () => {
        // A trun announcing more sizes than it holds.
        const fields = box('moof', box('traf', fullBox('tfhd', 0, 0x20000, uint32(1)), decodeTime, fullBox('trun', 0, 0x200, uint32(3), uint32(4), uint32(4))))

        assert.throws(() => samplesIn(fields), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError('An MP4 trun box is too short for its fields.')))
      })

      it('reads runs of the track holding as many samples as the limit and refuses one sample more, in one traf and across two', () => {
        const oneTraf = (first: number, second: number): Buffer => box('moof', box('traf', followingHeader, decodeTime, run(first), run(second)))
        const twoTrafs = (first: number, second: number): Buffer => box('moof', box('traf', followingHeader, decodeTime, run(first)), box('traf', followingHeader,
          run(second)))
        const times = (packet: Buffer): bigint[] => samplesIn(packet, { limit: 4 }).samples.map(sample => sample.decodeTime)

        assert.deepEqual(times(oneTraf(2, 2)), [0n, 1n, 2n, 3n])
        assert.deepEqual(times(twoTrafs(2, 2)), [0n, 1n, 2n, 3n])
        assert.throws(() => times(oneTraf(2, 3)), (thrown: unknown) => isDeepStrictEqual(thrown, limitError(4)))
        assert.throws(() => times(twoTrafs(2, 3)), (thrown: unknown) => isDeepStrictEqual(thrown, limitError(4)))
      })

      it('refuses a run of the track announcing more samples than the limit, though its samples hold no octets', () => {
        // Samples far past the limit, each sized 0 by their tfhd, which a fragment of any length holds.
        const emptyHeader = fullBox('tfhd', 0, 0x20018, uint32(1), uint32(1), uint32(0))
        const empty = box('moof', box('traf', emptyHeader, decodeTime, run(1000000)))
        // One sample past the limit, then a trun announcing three sizes and holding one, which only a walk of the first run's samples would reach: the
        // limit's refusal says the run was refused before any of its samples was read.
        const beforeWalk = box('moof', box('traf', emptyHeader, decodeTime, run(LIMIT + 1), fullBox('trun', 0, 0x200, uint32(3), uint32(4))))

        assert.throws(() => samplesIn(empty), (thrown: unknown) => isDeepStrictEqual(thrown, limitError(LIMIT)))
        assert.throws(() => samplesIn(beforeWalk), (thrown: unknown) => isDeepStrictEqual(thrown, limitError(LIMIT)))
      })

      it('places the track\'s samples where another track\'s run of the most samples a count holds begins, its samples holding no octets, without walking '
        + 'it', () => {
        const packet = box('moof', otherTraf(0xFFFFFFFF, 0), box('traf', followingHeader, decodeTime, run(2)))

        assert.deepEqual(samplesIn(packet).samples.map(({ offset }) => offset), [300, 304])
      })

      it('places the track\'s traf after another track\'s run carrying no sizes at its count times the size its tfhd gives', () => {
        const packet = box('moof', otherTraf(3, 5), box('traf', followingHeader, decodeTime, run(2)))
        // The offsets of the track's samples in a traf following another track's traf given.
        const offsets = (other: Buffer, options: Partial<Mp4SampleOptions> = {}): number[] => {
          const fragment = box('moof', other, box('traf', followingHeader, decodeTime, run(2)))

          return samplesIn(fragment, options).samples.map(({ offset }) => offset)
        }
        // Another track's run carrying sizes of 7 and 9 over a tfhd default of 5, which is walked by its own sizes.
        const sized = box('traf', fullBox('tfhd', 0, 0x20010, uint32(2), uint32(5)), fullBox('trun', 0, 0x201, uint32(2), int32(300), uint32(7), uint32(9)))
        // Another track's run of no samples and no size source, which moves nothing.
        const none = box('traf', fullBox('tfhd', 0, 0x20000, uint32(2)), fullBox('trun', 0, 0x1, uint32(0), int32(300)))
        // Another track's run of three samples sized 5 by its trex alone.
        const unsized = box('traf', fullBox('tfhd', 0, 0x20000, uint32(2)), fullBox('trun', 0, 0x1, uint32(3), int32(300)))

        assert.deepEqual(samplesIn(packet).samples.map(({ offset }) => offset), [315, 319])
        assert.deepEqual(offsets(sized), [316, 320])
        assert.deepEqual(offsets(none), [300, 304])
        assert.deepEqual(offsets(unsized, {
          defaults: new Map([
            [
              2,
              { duration: 1, size: 5 },
            ],
          ]),
        }), [315, 319])
      })
    })
  })

  describe('a real muxer\'s boxes', () => {
    it('walks the skeleton\'s packets and reads its tracks, their decode times and the muxer\'s own boxes', () => {
      const [initialization, first, second] = skeletonPackets()

      assert.deepEqual([initialization, first, second].map(types), [
        ['ftyp', 'moov', 'prft'],
        ['moof', 'mdat'],
        ['prft', 'moof', 'mdat'],
      ])
      assert.deepEqual(readTrackBoxes(initialization, only(initialization, 'moov')).map(({ track }) => track), [
        { handler: 'vide', id: 1, timescale: 15360 },
        { handler: 'soun', id: 2, timescale: 16000 },
      ])
      assert.deepEqual(readTrackFragments(first, only(first, 'moof')), [
        { baseMediaDecodeTime: 0n, duration: 62424n, trackId: 1 },
        { baseMediaDecodeTime: 0n, duration: 65536n, trackId: 2 },
      ])
      assert.deepEqual(readTrackFragments(second, only(second, 'moof')), [
        { baseMediaDecodeTime: 62424n, duration: 60n * 1024n, trackId: 1 },
        { baseMediaDecodeTime: 65536n, duration: 62n * 1024n, trackId: 2 },
      ])

      for (const packet of [initialization, second]) {
        const muxerBox = only(packet, 'prft')

        assert.equal(muxerBox.end - muxerBox.start, 32)
        assert.equal(packet.readUInt32BE(muxerBox.payload), 0x01000018)
        assert.equal(packet.readUInt32BE(muxerBox.payload + 4), 1)
      }
    })

    // A run's duration carries its track to the next run's decode time, which the muxer wrote on its own.
    it('reads the skeleton\'s runs\' durations, each first run ending at the next run\'s decode time, and its sample entries', () => {
      const [initialization, first, second] = skeletonPackets()
      const moov = only(initialization, 'moov')
      const defaults = readTrackDefaults(initialization, moov)

      assert.deepEqual(readTrackFragments(first, only(first, 'moof'), defaults), [
        { baseMediaDecodeTime: 0n, duration: 62424n, trackId: 1 },
        { baseMediaDecodeTime: 0n, duration: 65536n, trackId: 2 },
      ])
      // The last runs have no next decode time: sixty video samples and sixty-two AAC frames, each at the 1024 its tfhd gives.
      assert.deepEqual(readTrackFragments(second, only(second, 'moof'), defaults).map(({ duration }) => duration), [60n * 1024n, 62n * 1024n])
      const [video, audio] = readTrackBoxes(initialization, moov)

      assert.deepEqual(readTrackBoxEntry(initialization, video), {
        codec: 'avc1.4d400a',
        height: 36,
        type: 'avc1',
        width: 64,
      })
      assert.deepEqual(readTrackBoxEntry(initialization, audio), { codec: 'mp4a.40.2', type: 'mp4a' })
    })
  })
})
