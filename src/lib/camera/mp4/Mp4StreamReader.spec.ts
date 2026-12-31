import type { SampleFixture, SampleRunFixture, TrackFixture } from '../../../test-utils/mp4Fixtures.js'
import type { StreamTierMedium, TierFrame } from '../StreamingOptions.js'
import type { Mp4StreamAudioTrack, Mp4StreamConsumer, Mp4StreamSample, Mp4StreamTracks, Mp4StreamVideoTrack } from './Mp4StreamReader.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it, mock } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import {
  avcC,
  box,
  fullBox,
  hvcC,
  initializationSegment,
  int32,
  largeBox,
  mp4aSampleEntry,
  openBox,
  opusSampleEntry,
  prft,
  sampleFragment,
  uint32,
  uint64,
  visualSampleEntry,
} from '../../../test-utils/mp4Fixtures.js'
import { RTP_VECTORS, tierFrameData } from '../../../test-utils/rtpVectors.js'
import { walkBoxes } from './mp4Boxes.js'
import { frameOf, Mp4StreamReader } from './Mp4StreamReader.js'

// One sample as the reader handed it: its track's medium, whether its track is the one the latest tracks handed on describe, its octets in hexadecimal and
// its fields.
interface HandedSample {
  medium: StreamTierMedium
  described: boolean
  data: string
  decodeTime: bigint
  duration?: number
  compositionOffset: number
  sync: boolean
}

// What a reader handed its consumer, in order: each initialization segment's tracks, each sample, each fragment's end and each failure.
type Handed = { tracks: Mp4StreamTracks } | { sample: HandedSample } | 'end' | { fail: string }

// A consumer logging what it is handed, and the samples themselves.
function logging(): { consumer: Mp4StreamConsumer, handed: Handed[], samples: Mp4StreamSample[] } {
  const handed: Handed[] = []
  const samples: Mp4StreamSample[] = []
  let latest: Mp4StreamTracks = {}
  const consumer: Mp4StreamConsumer = {
    fail: (reason) => {
      handed.push({ fail: reason })
    },
    fragmentEnd: () => {
      handed.push('end')
    },
    sample: (sample) => {
      const { compositionOffset, data, decodeTime, duration, sync, track } = sample

      samples.push(sample)
      handed.push({
        sample: {
          compositionOffset,
          data: data.toString('hex'),
          decodeTime,
          described: track === latest[track.medium],
          medium: track.medium,
          sync,
          ...(duration === undefined
            ? {}
            : { duration }),
        },
      })
    },
    tracks: (tracks) => {
      latest = tracks
      handed.push({ tracks })
    },
  }

  return { consumer, handed, samples }
}

// A reader logging what it hands on, written each chunk given in turn.
function read(...chunks: Buffer[]): { handed: Handed[], reader: Mp4StreamReader, samples: Mp4StreamSample[] } {
  const { consumer, handed, samples } = logging()
  const reader = new Mp4StreamReader(consumer)

  for (const chunk of chunks) {
    reader.write(chunk)
  }

  return { handed, reader, samples }
}

// The vectors' frames, each its NAL units: a keyframe whose units open with its parameter sets, two frames after it and a second keyframe.
const HEVC = RTP_VECTORS.stream.frames.map(({ units }) => units.map(unit => Buffer.from(unit, 'hex')))

// The parameter sets the stream's keyframes open with, which an initialization segment carries in place of its samples.
const HEVC_SETS = HEVC[0].slice(0, 3)

// HEVC's access unit delimiter, of type 35, naming the picture types the access unit may hold.
const HEVC_DELIMITER = Buffer.from('460150', 'hex')

// The flags of a sync sample that depends on no other, and of a sample that is no sync sample and depends on one before it.
const SYNC = 0x02000000
const NON_SYNC = 0x01010000

const VIDEO_ENTRY = visualSampleEntry('hvc1', 64, 36, hvcC(HEVC_SETS.map((unit, index) => ({
  type: 32 + index,
  units: [unit],
}))))
const OPUS_ENTRY = opusSampleEntry()

// A video track 1 at 90 kHz and an Opus track 2 at 48 kHz.
const VIDEO: TrackFixture = {
  handler: 'vide',
  id: 1,
  sampleEntry: VIDEO_ENTRY,
  timescale: 90000,
}
const OPUS: TrackFixture = {
  handler: 'soun',
  id: 2,
  sampleEntry: OPUS_ENTRY,
  timescale: 48000,
}

const INITIALIZATION = initializationSegment(VIDEO, OPUS)

// The tracks the reader describes from that segment.
const VIDEO_TRACK: Mp4StreamVideoTrack = {
  height: 36,
  id: 1,
  medium: 'video',
  parameterSets: tierFrameData(HEVC_SETS),
  sampleEntry: VIDEO_ENTRY,
  timescale: 90000,
  width: 64,
}
const AUDIO_TRACK: Mp4StreamAudioTrack = {
  id: 2,
  medium: 'audio',
  sampleEntry: OPUS_ENTRY,
  timescale: 48000,
}

// A picture sample of the units given, 6000 ticks long at 90 kHz, a sync sample when it is a keyframe.
function picture(units: Buffer[], keyframe = false): SampleFixture {
  return {
    data: tierFrameData(units),
    duration: 6000,
    flags: keyframe
      ? SYNC
      : NON_SYNC,
  }
}

// A sound sample of two octets, an Opus TOC and a tag, 960 ticks long at 48 kHz.
function sound(tag: number): SampleFixture {
  return {
    data: Buffer.from([0xFC, tag]),
    duration: 960,
  }
}

// A fragment of track 1's video samples from a decode time.
function videoFragment(decodeTime: bigint | undefined, ...samples: SampleFixture[]): Buffer {
  return sampleFragment({ decodeTime, samples, trackId: 1 })
}

// A fragment of the samples given of track 2's Opus, each of one octet and 960 ticks long at 48 kHz, from a decode time of zero.
function opusFragment(count: number): Buffer {
  return sampleFragment({
    decodeTime: 0n,
    samples: Array.from({ length: count }, () => ({
      data: Buffer.from([0xFC]),
      duration: 960,
    })),
    trackId: 2,
  })
}

// An initialization segment of a video track 1 at 90 kHz with the sample entry given, beside an Opus track 2 at 48 kHz.
function initialization(videoEntry: Buffer, audioEntry = OPUS_ENTRY): Buffer {
  return initializationSegment(
    {
      ...VIDEO,
      sampleEntry: videoEntry,
    },
    {
      ...OPUS,
      sampleEntry: audioEntry,
    },
  )
}

// A synthetic sequence and picture parameter set, which a well-formed avcC of an entry the reader refuses holds.
const AVC_SEQUENCE = Buffer.from('674d401f', 'hex')
const AVC_PICTURE = Buffer.from('68ebef20', 'hex')

// The frame form of a sample of the units given at a time in microseconds.
function frame(units: Buffer[], time: number, keyframe = false): TierFrame {
  return {
    data: tierFrameData(units),
    keyframe,
    time,
  }
}

// A frame as a row keeps it, its bytes copied as it is handed, since they may be a view the reader reuses.
function kept(handed: TierFrame): TierFrame {
  return {
    ...handed,
    data: Buffer.from(handed.data),
  }
}

// A stream reader handing the frame form of each sample of a medium's track to the call given, and keeping each reason it fails with.
function frameReader(medium: StreamTierMedium, take: (handed: TierFrame) => void): { reader: Mp4StreamReader, reasons: string[] } {
  const reasons: string[] = []
  const reader = new Mp4StreamReader({
    fail: (reason) => {
      reasons.push(reason)
    },
    fragmentEnd: () => undefined,
    sample: (sample) => {
      if (sample.track.medium === medium) {
        take(frameOf(sample))
      }
    },
    tracks: () => undefined,
  })

  return { reader, reasons }
}

// A frame reader of a medium keeping each frame it is handed, written each chunk given in turn.
function readFrames(medium: StreamTierMedium, ...chunks: Buffer[]): { frames: TierFrame[], reader: Mp4StreamReader, reasons: string[] } {
  const frames: TierFrame[] = []
  const { reader, reasons } = frameReader(medium, handed => frames.push(kept(handed)))

  for (const chunk of chunks) {
    reader.write(chunk)
  }

  return { frames, reader, reasons }
}

// A sample the reader hands on, of the medium and octets given, with its fields; a sample with no stated duration leaves it out.
function handedSample(medium: StreamTierMedium, data: Buffer, fields: Omit<HandedSample, 'data' | 'described' | 'medium'>): { sample: HandedSample } {
  return {
    sample: {
      data: data.toString('hex'),
      described: true,
      medium,
      ...fields,
    },
  }
}

describe('mp4StreamReader', () => {
  // A fragment whose sound run stands before its picture run, a picture sample with a composition offset among them.
  const soundFirst = sampleFragment(
    {
      decodeTime: 48000n,
      samples: [
        sound(1),
        sound(2),
      ],
      trackId: 2,
    },
    {
      decodeTime: 0n,
      samples: [
        {
          ...picture(HEVC[0].slice(3), true),
          compositionOffset: 6000,
        },
        {
          ...picture(HEVC[1]),
          compositionOffset: 0,
        },
      ],
      trackId: 1,
    },
  )
  // A fragment interleaving its tracks' runs, each track's second run continuing from its first, the last sound sample's duration stated nowhere.
  const interleaved = sampleFragment(
    {
      decodeTime: 12000n,
      samples: [
        picture(HEVC[2]),
      ],
      trackId: 1,
    },
    {
      decodeTime: 50880n,
      samples: [
        sound(3),
      ],
      trackId: 2,
    },
    {
      samples: [
        picture(HEVC[3].slice(3), true),
      ],
      trackId: 1,
    },
    {
      samples: [
        {
          data: Buffer.from([0xFC, 4]),
        },
      ],
      trackId: 2,
    },
  )
  // A fragment after a discontinuity, its sound run with no decode time of its own.
  const afterDiscontinuity = sampleFragment(
    {
      decodeTime: 90000n,
      samples: [
        picture(HEVC[1]),
      ],
      trackId: 1,
    },
    {
      samples: [
        sound(5),
      ],
      trackId: 2,
    },
  )
  // A fragment after a second initialization segment.
  const afterInitialization = sampleFragment(
    {
      decodeTime: 0n,
      samples: [
        picture(HEVC[0].slice(3), true),
      ],
      trackId: 1,
    },
    {
      decodeTime: 0n,
      samples: [
        sound(6),
      ],
      trackId: 2,
    },
  )
  // The stream before its discontinuity and after it.
  const before = Buffer.concat([INITIALIZATION, soundFirst, interleaved])
  const after = Buffer.concat([afterDiscontinuity, INITIALIZATION, afterInitialization])
  const expected: Handed[] = [
    {
      tracks: { audio: AUDIO_TRACK, video: VIDEO_TRACK },
    },
    handedSample('audio', Buffer.from([0xFC, 1]), {
      compositionOffset: 0,
      decodeTime: 48000n,
      duration: 960,
      sync: true,
    }),
    handedSample('audio', Buffer.from([0xFC, 2]), {
      compositionOffset: 0,
      decodeTime: 48960n,
      duration: 960,
      sync: true,
    }),
    handedSample('video', tierFrameData(HEVC[0].slice(3)), {
      compositionOffset: 6000,
      decodeTime: 0n,
      duration: 6000,
      sync: true,
    }),
    handedSample('video', tierFrameData(HEVC[1]), {
      compositionOffset: 0,
      decodeTime: 6000n,
      duration: 6000,
      sync: false,
    }),
    'end',
    handedSample('video', tierFrameData(HEVC[2]), {
      compositionOffset: 0,
      decodeTime: 12000n,
      duration: 6000,
      sync: false,
    }),
    handedSample('audio', Buffer.from([0xFC, 3]), {
      compositionOffset: 0,
      decodeTime: 50880n,
      duration: 960,
      sync: true,
    }),
    handedSample('video', tierFrameData(HEVC[3].slice(3)), {
      compositionOffset: 0,
      decodeTime: 18000n,
      duration: 6000,
      sync: true,
    }),
    handedSample('audio', Buffer.from([0xFC, 4]), {
      compositionOffset: 0,
      decodeTime: 51840n,
      sync: true,
    }),
    'end',
    handedSample('video', tierFrameData(HEVC[1]), {
      compositionOffset: 0,
      decodeTime: 90000n,
      duration: 6000,
      sync: false,
    }),
    handedSample('audio', Buffer.from([0xFC, 5]), {
      compositionOffset: 0,
      decodeTime: 0n,
      duration: 960,
      sync: true,
    }),
    'end',
    {
      tracks: { audio: AUDIO_TRACK, video: VIDEO_TRACK },
    },
    handedSample('video', tierFrameData(HEVC[0].slice(3)), {
      compositionOffset: 0,
      decodeTime: 0n,
      duration: 6000,
      sync: true,
    }),
    handedSample('audio', Buffer.from([0xFC, 6]), {
      compositionOffset: 0,
      decodeTime: 0n,
      duration: 960,
      sync: true,
    }),
    'end',
  ]

  // What a reader hands on written the stream's bytes before the discontinuity as the chunks given, then the discontinuity, then the rest as the chunks
  // given.
  function handedOf(first: Buffer[], second: Buffer[]): Handed[] {
    const { handed, reader } = read(...first)

    reader.discontinuity()

    for (const chunk of second) {
      reader.write(chunk)
    }

    return handed
  }

  // A stretch's top-level boxes, each a chunk of its own.
  function boxesOf(bytes: Buffer): Buffer[] {
    return walkBoxes(bytes).boxes.map(({ end, start }) => bytes.subarray(start, end))
  }

  // A stretch an octet at a time.
  function octetsOf(bytes: Buffer): Buffer[] {
    return Array.from(bytes, octet => Buffer.from([octet]))
  }

  it('hands each sample of both tracks in the order the mdat places them, with its decode time, stated duration, composition offset and sync flag, beside '
    + 'each track\'s description and each fragment\'s end, from the bytes written whole, an octet at a time, at every box boundary and cut at every offset '
    + 'of a fragment', () => {
    assert.deepEqual(handedOf([before], [after]), expected)
    assert.deepEqual(handedOf(boxesOf(before), boxesOf(after)), expected)
    assert.deepEqual(handedOf(octetsOf(before), octetsOf(after)), expected)

    for (const fragment of [soundFirst, interleaved]) {
      for (let cut = 1; cut < fragment.length; cut++) {
        const chunks = [INITIALIZATION, soundFirst, interleaved].flatMap(part => part === fragment
          ? [
              part.subarray(0, cut),
              part.subarray(cut),
            ]
          : [part])

        assert.deepEqual(handedOf(chunks, [after]), expected)
      }
    }
  })

  it('reads a stream with no Opus track as picture alone and hands on a stream with no video track with the tracks it has, failing neither, and leaves '
    + 'the refusal of a stream that lacks a track to its consumer', () => {
    const mp4a: TrackFixture = {
      handler: 'soun',
      id: 2,
      sampleEntry: mp4aSampleEntry(2),
      timescale: 16000,
    }
    const fragment = sampleFragment(
      {
        decodeTime: 0n,
        samples: [
          picture(HEVC[0].slice(3), true),
        ],
        trackId: 1,
      },
      {
        decodeTime: 0n,
        samples: [
          sound(1),
        ],
        trackId: 2,
      },
    )
    const pictureAlone = read(initializationSegment(VIDEO, mp4a), fragment)
    const soundAlone = read(initializationSegment(OPUS), fragment)

    assert.deepEqual(pictureAlone.handed, [
      {
        tracks: { video: VIDEO_TRACK },
      },
      handedSample('video', tierFrameData(HEVC[0].slice(3)), {
        compositionOffset: 0,
        decodeTime: 0n,
        duration: 6000,
        sync: true,
      }),
      'end',
    ])
    assert.deepEqual(soundAlone.handed, [
      {
        tracks: { audio: AUDIO_TRACK },
      },
      handedSample('audio', Buffer.from([0xFC, 1]), {
        compositionOffset: 0,
        decodeTime: 0n,
        duration: 960,
        sync: true,
      }),
      'end',
    ])
    assert.deepEqual(Object.keys((pictureAlone.handed[0] as { tracks: Mp4StreamTracks }).tracks), ['video'])
    assert.deepEqual(Object.keys((soundAlone.handed[0] as { tracks: Mp4StreamTracks }).tracks), ['audio'])
  })

  it('makes each sample\'s frame form as the live path sends it: its time in microseconds from its decode time and composition offset, a keyframe\'s '
    + 'parameter sets first or after its delimiter, its keyframe flag', () => {
    const otherSets = [
      Buffer.from('40010c02ff', 'hex'),
      Buffer.from('42010102ff', 'hex'),
      Buffer.from('440102ff', 'hex'),
    ]
    const otherInitialization = initializationSegment({
      ...VIDEO,
      sampleEntry: visualSampleEntry('hev1', 64, 36, hvcC(otherSets.map((unit, index) => ({
        type: 32 + index,
        units: [unit],
      })))),
    }, OPUS)
    const wide = 2n ** 32n + 9000n
    const { reader, samples } = read(
      INITIALIZATION,
      sampleFragment(
        {
          decodeTime: 48000n,
          samples: [
            sound(1),
            sound(2),
          ],
          trackId: 2,
        },
        {
          decodeTime: 0n,
          samples: [
            picture(HEVC[0].slice(3), true),
            picture(HEVC[1]),
            picture(HEVC[2]),
          ],
          trackId: 1,
        },
      ),
      sampleFragment({
        decodeTime: 18000n,
        samples: [
          picture([
            HEVC_DELIMITER,
            ...HEVC[3].slice(3),
          ], true),
        ],
        trackId: 1,
      }),
      sampleFragment({
        decodeTime: 90000n,
        samples: [
          {
            ...picture(HEVC[1]),
            compositionOffset: 6000,
          },
        ],
        trackId: 1,
        version: 0,
      }),
      sampleFragment({
        decodeTime: wide,
        samples: [
          picture(HEVC[2]),
        ],
        trackId: 1,
      }),
      sampleFragment({
        samples: [
          picture(HEVC[1]),
        ],
        trackId: 1,
      }),
    )

    reader.discontinuity()
    reader.write(sampleFragment({
      samples: [
        picture(HEVC[2]),
      ],
      trackId: 1,
    }))
    reader.write(otherInitialization)
    reader.write(sampleFragment({
      decodeTime: 0n,
      samples: [
        picture(HEVC[3].slice(3), true),
      ],
      trackId: 1,
    }))

    assert.deepEqual(samples.map(sample => frameOf(sample)), [
      {
        data: Buffer.from([0xFC, 1]),
        time: 1000000,
      },
      {
        data: Buffer.from([0xFC, 2]),
        time: 1020000,
      },
      frame(HEVC[0], 0, true),
      frame(HEVC[1], 66666),
      frame(HEVC[2], 133333),
      frame([
        HEVC_DELIMITER,
        ...HEVC_SETS,
        ...HEVC[3].slice(3),
      ], 200000, true),
      frame(HEVC[1], 1066666),
      frame(HEVC[2], Number(wide * 1000000n / 90000n)),
      frame(HEVC[1], Number((wide + 6000n) * 1000000n / 90000n)),
      frame(HEVC[2], 0),
      frame([
        ...otherSets,
        ...HEVC[3].slice(3),
      ], 0, true),
    ])
  })

  it('hands a keyframe of a track that carries no parameter sets, and one that holds each of them, as the very octets its sample holds, and one holding '
    + 'fewer of a track that carries them as a copy with the track\'s whole block of sets before its first unit or after its access unit delimiter', () => {
    // A stream that carries its parameter sets in its keyframes alone, and one that carries them in its initialization segment.
    const { samples: [inBand] } = read(initialization(visualSampleEntry('hvc1', 64, 36, hvcC([]))), videoFragment(0n, picture(HEVC[0], true)))
    const { samples: [described] } = read(INITIALIZATION, videoFragment(0n, picture(HEVC[0].slice(3), true)))
    // On the track that carries the sets, keyframes holding each of them, alone and after an access unit delimiter, and keyframes holding its sequence and
    // picture parameter sets without its video one before the keyframe's slice, alone and after a delimiter.
    const slice = HEVC[0].slice(3)
    const fewer = HEVC_SETS.slice(1)
    const holding = [
      HEVC[0],
      [
        HEVC_DELIMITER,
        ...HEVC[0],
      ],
    ]
    const lacking = [
      [
        ...fewer,
        ...slice,
      ],
      [
        HEVC_DELIMITER,
        ...fewer,
        ...slice,
      ],
    ]
    const keyframes = (runs: readonly Buffer[][]): Mp4StreamSample[] => runs.map((units) => {
      const { samples: [sample] } = read(INITIALIZATION, videoFragment(0n, picture(units, true)))

      return sample
    })
    // On a track that carries no sets, a keyframe holding a sequence and a picture parameter set without a video one, which the track has no block of
    // sets to complete.
    const { samples: [fewerInBand] } = read(initialization(visualSampleEntry('hvc1', 64, 36, hvcC([]))), videoFragment(0n, picture([
      ...fewer,
      ...slice,
    ], true)))

    assert.equal(frameOf(inBand).data, inBand.data)
    assert.equal(frameOf(fewerInBand).data, fewerInBand.data)
    assert.deepEqual(frameOf(inBand), frame(HEVC[0], 0, true))
    assert.notEqual(frameOf(described).data, described.data)
    assert.deepEqual(frameOf(described), frame(HEVC[0], 0, true))
    assert.deepEqual(keyframes(holding).map(sample => frameOf(sample).data === sample.data), [true, true])
    assert.deepEqual(keyframes(lacking).map(sample => frameOf(sample)), [
      frame([
        ...HEVC_SETS,
        ...fewer,
        ...slice,
      ], 0, true),
      frame([
        HEVC_DELIMITER,
        ...HEVC_SETS,
        ...fewer,
        ...slice,
      ], 0, true),
    ])
  })

  // A fragment of a keyframe on track 1 at decode time zero beside the sound runs given, the picture run first in its mdat.
  function pictureBeside(...sounds: SampleRunFixture[]): Buffer {
    return sampleFragment(
      {
        decodeTime: 0n,
        samples: [
          picture(HEVC[0].slice(3), true),
        ],
        trackId: 1,
      },
      ...sounds,
    )
  }

  // The keyframe that fragment hands on, the first of its track.
  const besideKeyframe = handedSample('video', tierFrameData(HEVC[0].slice(3)), {
    compositionOffset: 0,
    decodeTime: 0n,
    duration: 6000,
    sync: true,
  })

  it('passes over an Opus track of timescale 0 beside a video track for a later Opus track, and reads a stream whose one Opus track has timescale 0 as '
    + 'picture alone', () => {
    const untimed: TrackFixture = {
      ...OPUS,
      timescale: 0,
    }
    const later: TrackFixture = {
      ...OPUS,
      id: 3,
    }
    const fragment = pictureBeside(
      {
        decodeTime: 0n,
        samples: [
          sound(1),
        ],
        trackId: 2,
      },
      {
        decodeTime: 48000n,
        samples: [
          sound(2),
        ],
        trackId: 3,
      },
    )
    const passed = read(initializationSegment(VIDEO, untimed, later), fragment)
    const alone = read(initializationSegment(VIDEO, untimed), fragment)

    assert.deepEqual(passed.handed, [
      {
        tracks: {
          audio: {
            ...AUDIO_TRACK,
            id: 3,
          },
          video: VIDEO_TRACK,
        },
      },
      besideKeyframe,
      handedSample('audio', Buffer.from([0xFC, 2]), {
        compositionOffset: 0,
        decodeTime: 48000n,
        duration: 960,
        sync: true,
      }),
      'end',
    ])
    assert.deepEqual(alone.handed, [
      {
        tracks: { video: VIDEO_TRACK },
      },
      besideKeyframe,
      'end',
    ])
  })

  it('fails the stream once in the reader\'s sentence for a sound sample a fragment places outside its mdat, past its end or inside its header, handing '
    + 'on no sample of that fragment', () => {
    const keyframeOctets = tierFrameData(HEVC[0].slice(3)).length

    // A sound sample placed one octet past the mdat's end, and one placed from the last octet of its header.
    for (const moved of [1, -keyframeOctets - 1]) {
      const fragment = Buffer.from(pictureBeside({
        decodeTime: 0n,
        samples: [
          sound(1),
        ],
        trackId: 2,
      }))
      const [moof] = walkBoxes(fragment).boxes
      const [, soundRun] = walkBoxes(fragment, moof.payload, moof.end).boxes.filter(({ type }) => type === 'traf')
      const trun = walkBoxes(fragment, soundRun.payload, soundRun.end).boxes.find(({ type }) => type === 'trun')!

      // The sound run's data offset, after its version, flags and sample count, moved by the octets given.
      fragment.writeInt32BE(fragment.readInt32BE(trun.payload + 8) + moved, trun.payload + 8)

      const { handed, reader } = read(INITIALIZATION, fragment)

      reader.write(pictureBeside())

      assert.deepEqual(handed, [
        {
          tracks: { audio: AUDIO_TRACK, video: VIDEO_TRACK },
        },
        { fail: 'The stream holds a sample outside its fragment\'s mdat box.' },
      ])
    }
  })

  it('continues a sound run with no decode time of its own from where its track\'s run ended in the fragment before it', () => {
    const { handed, samples } = read(
      INITIALIZATION,
      pictureBeside({
        decodeTime: 48000n,
        samples: [
          sound(1),
          sound(2),
        ],
        trackId: 2,
      }),
      sampleFragment(
        {
          decodeTime: 6000n,
          samples: [
            picture(HEVC[1]),
          ],
          trackId: 1,
        },
        {
          samples: [
            sound(3),
          ],
          trackId: 2,
        },
      ),
    )

    assert.deepEqual(samples.filter(({ track }) => track.medium === 'audio').map(({ data, decodeTime }) => [data[1], decodeTime]), [
      [1, 48000n],
      [2, 48960n],
      [3, 49920n],
    ])
    assert.deepEqual(handed.filter(entry => (typeof entry === 'object') && ('fail' in entry)), [])
  })

  it('fails the stream once in the reader\'s sentence, handing on no sample of the fragment, for a picture or a sound repeating a decode time inside a '
    + 'fragment or across two, or stepping back, and takes a lower decode time after an initialization segment and after a discontinuity', () => {
    // A fragment of one medium's samples from a decode time, each stating the duration given: a duration of 0 times the next sample at its own.
    const run = (medium: StreamTierMedium, decodeTime: bigint, ...durations: number[]): Buffer => sampleFragment({
      decodeTime,
      samples: durations.map(duration => ({
        ...(medium === 'video'
          ? picture(HEVC[1])
          : sound(1)),
        duration,
      })),
      trackId: medium === 'video'
        ? 1
        : 2,
    })
    const failures = (handed: Handed[]): Handed[] => handed.filter(entry => (typeof entry === 'object') && ('fail' in entry))

    for (const medium of ['video', 'audio'] as const) {
      // Each refused stream, after its initialization segment, with the samples handed on before the fragment that fails it: a sample stating 0 inside
      // a fragment, a fragment repeating the last decode time before it, and one stepping back before it.
      const refused: [Buffer[], number][] = [
        [
          [
            run(medium, 0n, 0, 10),
          ],
          0,
        ],
        [
          [
            run(medium, 0n, 10, 10),
            run(medium, 10n, 10),
          ],
          2,
        ],
        [
          [
            run(medium, 0n, 10, 10),
            run(medium, 5n, 10),
          ],
          2,
        ],
      ]

      for (const [chunks, before] of refused) {
        const { handed, reader, samples } = read(INITIALIZATION, ...chunks)

        reader.write(run(medium, 100n, 10))

        assert.deepEqual([
          failures(handed),
          samples.length,
        ], [
          [
            { fail: `The stream's ${medium} track's decode times do not rise: a sample is timed at or before the one before it.` },
          ],
          before,
        ])
      }

      // A lower decode time opens a new run after an initialization segment and after a discontinuity.
      const renewed = read(INITIALIZATION, run(medium, 0n, 10, 10), INITIALIZATION, run(medium, 5n, 10))
      const marked = read(INITIALIZATION, run(medium, 0n, 10, 10))

      marked.reader.discontinuity()
      marked.reader.write(run(medium, 5n, 10))

      for (const { handed, samples } of [renewed, marked]) {
        assert.deepEqual([
          failures(handed),
          samples.map(({ decodeTime }) => decodeTime),
        ], [
          [],
          [0n, 10n, 5n],
        ])
      }
    }
  })

  it('carries a track\'s run on across the wrap of a version 0 tfdt\'s 32-bit decode time, and fails the stream for a smaller version 0 fall and for any '
    + 'version 1 step back', () => {
    // The 32-bit counter's range, and a fragment of one picture from a decode time in a tfdt of the version given.
    const range = 2n ** 32n
    const at = (decodeTime: bigint, version: 0 | 1): Buffer => sampleFragment({
      decodeTime,
      samples: [
        picture(HEVC[1]),
      ],
      trackId: 1,
      version,
    })
    const failures = (handed: Handed[]): Handed[] => handed.filter(entry => (typeof entry === 'object') && ('fail' in entry))
    const wrapped = read(INITIALIZATION, at(range - 12000n, 0), at(range - 6000n, 0), at(0n, 0), at(6000n, 0))

    assert.deepEqual(failures(wrapped.handed), [])
    assert.deepEqual(wrapped.samples.map(({ decodeTime }) => decodeTime), [
      range - 12000n,
      range - 6000n,
      range,
      range + 6000n,
    ])

    // A version 0 fall from the counter's upper half to its lower by less than half its range, one inside its lower half, and a version 1 fall of more.
    for (const chunks of [
      [
        at(range / 4n * 3n, 0),
        at(range / 4n + 6000n, 0),
      ],
      [
        at(90000n, 0),
        at(60000n, 0),
      ],
      [
        at(range - 6000n, 1),
        at(0n, 1),
      ],
    ]) {
      const { handed, samples } = read(INITIALIZATION, ...chunks)

      assert.deepEqual([
        failures(handed),
        samples.length,
      ], [
        [
          { fail: 'The stream\'s video track\'s decode times do not rise: a sample is timed at or before the one before it.' },
        ],
        1,
      ])
    }
  })

  it('tells no end for a fragment a discontinuity cuts inside its mdat, and tells the next fragment\'s end', () => {
    const fragment = sampleFragment(
      {
        decodeTime: 0n,
        samples: [
          picture(HEVC[0].slice(3), true),
          picture(HEVC[1]),
        ],
        trackId: 1,
      },
      {
        decodeTime: 0n,
        samples: [
          sound(1),
        ],
        trackId: 2,
      },
    )
    const [moof, mdat] = walkBoxes(fragment).boxes.map(({ end, start }) => fragment.subarray(start, end))
    const { handed, reader } = read(INITIALIZATION, moof, mdat.subarray(0, 8 + tierFrameData(HEVC[0].slice(3)).length))

    reader.discontinuity()
    reader.write(sampleFragment(
      {
        decodeTime: 90000n,
        samples: [
          picture(HEVC[2]),
        ],
        trackId: 1,
      },
      {
        decodeTime: 48000n,
        samples: [
          sound(2),
        ],
        trackId: 2,
      },
    ))

    assert.deepEqual(handed, [
      {
        tracks: { audio: AUDIO_TRACK, video: VIDEO_TRACK },
      },
      besideKeyframe,
      handedSample('video', tierFrameData(HEVC[2]), {
        compositionOffset: 0,
        decodeTime: 90000n,
        duration: 6000,
        sync: false,
      }),
      handedSample('audio', Buffer.from([0xFC, 2]), {
        compositionOffset: 0,
        decodeTime: 48000n,
        duration: 960,
        sync: true,
      }),
      'end',
    ])
  })

  describe('a stream\'s stated time', () => {
    // The NTP time of 2026-11-12T00:00:00.000Z, as the producer reference time writer's vectors hold it, and of the minute after it.
    const STATED_NTP = 0xEE9F800000000000n
    const MINUTE_LATER_NTP = STATED_NTP + (60n << 32n)

    // Each sample a reader handed on, its medium beside the wall clock it states in ISO text, or `none` for a sample that carries none.
    function statedOf(samples: readonly Mp4StreamSample[]): [StreamTierMedium, string][] {
      return samples.map(sample => [
        sample.track.medium,
        Object.hasOwn(sample, 'wallClock')
          ? new Date(sample.wallClock!).toISOString()
          : 'none',
      ])
    }

    // A keyframe and the picture after it, from a decode time on track 1.
    function pictures(decodeTime: bigint): Buffer {
      return videoFragment(decodeTime, picture(HEVC[0].slice(3), true), picture(HEVC[1]))
    }

    it('states each sample of the fragment a box fronts at the wall clock of its own presentation time, picture and sound each on its own timescale, a '
      + 'picture with a composition offset among them, and nothing for the next fragment, which no box fronts', () => {
      const fragment = sampleFragment(
        {
          decodeTime: 90000n,
          samples: [
            {
              ...picture(HEVC[0].slice(3), true),
              compositionOffset: 12000,
            },
            {
              ...picture(HEVC[1]),
              compositionOffset: 0,
            },
          ],
          trackId: 1,
        },
        {
          decodeTime: 48000n,
          samples: [
            sound(1),
            sound(2),
          ],
          trackId: 2,
        },
      )
      // The box states its time at the keyframe's presentation time, 102000 ticks at 90 kHz.
      const { samples } = read(INITIALIZATION, prft({ mediaTime: 102000n, ntpTime: STATED_NTP }), fragment, videoFragment(102000n, picture(HEVC[2])))

      assert.deepEqual(statedOf(samples), [
        ['video', '2026-11-12T00:00:00.000Z'],
        ['video', '2026-11-11T23:59:59.933Z'],
        ['audio', '2026-11-11T23:59:59.867Z'],
        ['audio', '2026-11-11T23:59:59.887Z'],
        ['video', 'none'],
      ])
    })

    it('times a fragment from a box naming the sound track on that track\'s timescale, picture and sound each stating the box\'s time at its own '
      + 'presentation time', () => {
      const fragment = sampleFragment(
        {
          decodeTime: 90000n,
          samples: [
            picture(HEVC[0].slice(3), true),
            picture(HEVC[1]),
          ],
          trackId: 1,
        },
        {
          decodeTime: 48000n,
          samples: [
            sound(1),
            sound(2),
          ],
          trackId: 2,
        },
      )
      // The box states its time on track 2 at the first sound's presentation time, 48000 ticks at 48 kHz, which is one second, as the keyframe's 90000
      // ticks at 90 kHz are.
      const { samples } = read(INITIALIZATION, prft({ mediaTime: 48000n, ntpTime: STATED_NTP, trackId: 2 }), fragment)

      assert.deepEqual(statedOf(samples), [
        ['video', '2026-11-12T00:00:00.000Z'],
        ['video', '2026-11-12T00:00:00.067Z'],
        ['audio', '2026-11-12T00:00:00.000Z'],
        ['audio', '2026-11-12T00:00:00.020Z'],
      ])
    })

    it('hands each sample the duration its stream states and the wall clock its fragment\'s box states, each present only where it is stated: a duration '
      + 'and a wall clock, a wall clock alone, and neither', () => {
      const { data, flags } = picture(HEVC[0].slice(3), true)
      // Pictures that state their durations behind a box, then a picture that states none behind a box, then one that states none behind no box.
      const { samples } = read(
        INITIALIZATION,
        prft({ mediaTime: 0n, ntpTime: STATED_NTP }),
        pictures(0n),
        prft({ mediaTime: 12000n, ntpTime: MINUTE_LATER_NTP }),
        videoFragment(12000n, { data, flags }),
        videoFragment(18000n, { data, flags }),
      )

      assert.deepEqual(samples.map(sample => [
        Object.hasOwn(sample, 'duration')
          ? sample.duration
          : 'none',
        Object.hasOwn(sample, 'wallClock')
          ? new Date(sample.wallClock!).toISOString()
          : 'none',
      ]), [
        [6000, '2026-11-12T00:00:00.000Z'],
        [6000, '2026-11-12T00:00:00.067Z'],
        ['none', '2026-11-12T00:01:00.000Z'],
        ['none', 'none'],
      ])
    })

    it('reads a version 0 box\'s 32-bit media time true against a track whose decode times have passed 2^32 ticks', () => {
      const { samples } = read(INITIALIZATION, prft({ mediaTime: 90000n, ntpTime: STATED_NTP, version: 0 }), pictures(2n ** 32n + 90000n))

      assert.deepEqual(statedOf(samples), [
        ['video', '2026-11-12T00:00:00.000Z'],
        ['video', '2026-11-12T00:00:00.067Z'],
      ])
    })

    it('reads a box stating a time past the NTP era\'s wrap in the era of the wall clock now, the clock set past the wrap for the read', () => {
      // 2040-01-01T00:00:00.000Z, past the wrap on 2036-02-07, and its NTP time, which a 64-bit field holds as its seconds since the wrap.
      const pastWrap = Date.parse('2040-01-01T00:00:00.000Z')
      const pastWrapNtp = 0x0754FD0000000000n
      const clock = mock.method(Date, 'now', () => pastWrap)
      let samples: Mp4StreamSample[]

      try {
        ({ samples } = read(INITIALIZATION, prft({ mediaTime: 0n, ntpTime: pastWrapNtp }), pictures(0n)))
      } finally {
        clock.mock.restore()
      }

      assert.deepEqual(statedOf(samples), [
        ['video', '2040-01-01T00:00:00.000Z'],
        ['video', '2040-01-01T00:00:00.067Z'],
      ])
    })

    it('states nothing for a box naming a track the reader does not read, or one whose track has no sample in the fragment', () => {
      const unread = read(
        INITIALIZATION,
        prft({ mediaTime: 0n, ntpTime: STATED_NTP, trackId: 3 }),
        pictures(0n),
        prft({ mediaTime: 0n, ntpTime: STATED_NTP, trackId: 2 }),
        videoFragment(12000n, picture(HEVC[2])),
      )
      const { consumer, samples } = logging()
      const silent = new Mp4StreamReader(consumer, { sound: false })

      silent.write(Buffer.concat([
        INITIALIZATION,
        prft({ mediaTime: 48000n, ntpTime: STATED_NTP, trackId: 2 }),
        sampleFragment(
          {
            decodeTime: 48000n,
            samples: [
              sound(1),
            ],
            trackId: 2,
          },
          {
            decodeTime: 90000n,
            samples: [
              picture(HEVC[0].slice(3), true),
            ],
            trackId: 1,
          },
        ),
      ]))

      assert.deepEqual(statedOf(unread.samples), [
        ['video', 'none'],
        ['video', 'none'],
        ['video', 'none'],
      ])
      assert.deepEqual(statedOf(samples), [
        ['video', 'none'],
      ])
    })

    it('times a fragment by the latest box in front of it, another box between them changing nothing and a box it cannot read stating nothing', () => {
      const { samples } = read(
        INITIALIZATION,
        prft({ mediaTime: 0n, ntpTime: MINUTE_LATER_NTP }),
        prft({ mediaTime: 0n, ntpTime: STATED_NTP }),
        box('free', Buffer.alloc(6)),
        pictures(0n),
        prft({ mediaTime: 12000n, ntpTime: STATED_NTP }),
        fullBox('prft', 2, 24, uint32(1), uint64(STATED_NTP), uint64(12000n)),
        videoFragment(12000n, picture(HEVC[2])),
      )

      assert.deepEqual(statedOf(samples), [
        ['video', '2026-11-12T00:00:00.000Z'],
        ['video', '2026-11-12T00:00:00.067Z'],
        ['video', 'none'],
      ])
    })

    it('gives a moof that replaces a waiting one only the box read since that one, and drops a box waiting for its moof at an initialization segment and '
      + 'at a discontinuity', () => {
      const [waiting] = boxesOf(pictures(0n))
      const replaced = read(INITIALIZATION, prft({ mediaTime: 0n, ntpTime: STATED_NTP }), waiting, pictures(0n))
      const restated = read(INITIALIZATION, prft({ mediaTime: 0n, ntpTime: MINUTE_LATER_NTP }), waiting, prft({ mediaTime: 0n, ntpTime: STATED_NTP }), pictures(0n))
      const described = read(INITIALIZATION, prft({ mediaTime: 0n, ntpTime: STATED_NTP }), INITIALIZATION, pictures(0n))
      const restarted = read(INITIALIZATION, prft({ mediaTime: 0n, ntpTime: STATED_NTP }))

      restarted.reader.discontinuity()
      restarted.reader.write(pictures(0n))

      assert.deepEqual([
        replaced,
        restated,
        described,
        restarted,
      ].map(({ samples }) => statedOf(samples)), [
        [
          ['video', 'none'],
          ['video', 'none'],
        ],
        [
          ['video', '2026-11-12T00:00:00.000Z'],
          ['video', '2026-11-12T00:00:00.067Z'],
        ],
        [
          ['video', 'none'],
          ['video', 'none'],
        ],
        [
          ['video', 'none'],
          ['video', 'none'],
        ],
      ])
    })

    it('reads a fragment whose runs count their data past a box between its moof and its mdat, the box stating the next fragment\'s clock and not that '
      + 'one\'s', () => {
      const between = prft({ mediaTime: 12000n, ntpTime: STATED_NTP })
      const [moof, mdat] = boxesOf(pictures(0n)).map(part => Buffer.from(part))
      const traf = walkBoxes(moof, 8).boxes.find(({ type }) => type === 'traf')!
      const trun = walkBoxes(moof, traf.payload, traf.end).boxes.find(({ type }) => type === 'trun')!

      // The run's data offset, after its version, flags and sample count, counted on past the box between, as a muxer writing that box counts it.
      moof.writeInt32BE(moof.readInt32BE(trun.payload + 8) + between.length, trun.payload + 8)

      const { handed, samples } = read(INITIALIZATION, moof, between, mdat, videoFragment(12000n, picture(HEVC[2])))

      assert.deepEqual(handed.filter(step => (typeof step === 'object') && ('fail' in step)), [])
      assert.deepEqual(samples.map(({ data }) => data), [
        tierFrameData(HEVC[0].slice(3)),
        tierFrameData(HEVC[1]),
        tierFrameData(HEVC[2]),
      ])
      assert.deepEqual(statedOf(samples), [
        ['video', 'none'],
        ['video', 'none'],
        ['video', '2026-11-12T00:00:00.000Z'],
      ])
    })
  })
})

describe('the live path\'s frames', () => {
  it('writes the frames an initialization segment\'s fragments hold, with their times and keyframe flags, a keyframe\'s parameter sets first, and after its '
    + 'delimiter when it opens with one', () => {
    const hevc = readFrames(
      'video',
      INITIALIZATION,
      videoFragment(0n, picture(HEVC[0].slice(3), true), picture(HEVC[1]), picture(HEVC[2])),
      videoFragment(18000n, picture(HEVC[3].slice(3), true)),
      videoFragment(24000n, picture([
        HEVC_DELIMITER,
        ...HEVC[3].slice(3),
      ], true)),
    )

    assert.deepEqual(hevc.reasons, [])
    assert.deepEqual(hevc.frames, [
      frame(HEVC[0], 0, true),
      frame(HEVC[1], 66666),
      frame(HEVC[2], 133333),
      frame([
        ...HEVC_SETS,
        ...HEVC[3].slice(3),
      ], 200000, true),
      frame([
        HEVC_DELIMITER,
        ...HEVC_SETS,
        ...HEVC[3].slice(3),
      ], 266666, true),
    ])
  })

  it('writes the same frames from the same bytes written one octet at a time, and cut at every offset of one fragment', () => {
    const fragments = [
      videoFragment(0n, picture(HEVC[0].slice(3), true), picture(HEVC[1])),
      // A box of a 64-bit size between fragments, which the reader passes over.
      largeBox('free', Buffer.alloc(5)),
      videoFragment(12000n, picture(HEVC[2]), picture([
        HEVC_DELIMITER,
        ...HEVC[3].slice(3),
      ], true)),
    ]
    const bytes = Buffer.concat([INITIALIZATION, ...fragments])
    const whole = readFrames('video', INITIALIZATION, ...fragments).frames
    const octets = readFrames('video', ...Array.from(bytes, octet => Buffer.from([octet])))

    assert.equal(whole.length, 4)
    assert.deepEqual(octets.reasons, [])
    assert.deepEqual(octets.frames, whole)

    for (let cut = 1; cut < fragments[0].length; cut++) {
      const { frames, reasons } = readFrames('video', INITIALIZATION, fragments[0].subarray(0, cut), fragments[0].subarray(cut), fragments[1], fragments[2])

      assert.deepEqual(reasons, [])
      assert.deepEqual(frames, whole)
    }
  })

  it('writes a fragment\'s three video samples beside its audio run to a video reader, and its Opus samples alone to an audio reader', () => {
    const opus = [
      Buffer.from('fc0102', 'hex'),
      Buffer.from('fc03', 'hex'),
      Buffer.from('fc040506', 'hex'),
    ]
    const fragment = sampleFragment(
      {
        decodeTime: 48000n,
        samples: opus.map(data => ({ data, duration: 960 })),
        trackId: 2,
      },
      {
        decodeTime: 0n,
        samples: [
          picture(HEVC[0].slice(3), true),
          picture(HEVC[1]),
          picture(HEVC[2]),
        ],
        trackId: 1,
      },
    )

    assert.deepEqual(readFrames('video', INITIALIZATION, fragment).frames, [
      frame(HEVC[0], 0, true),
      frame(HEVC[1], 66666),
      frame(HEVC[2], 133333),
    ])
    assert.deepEqual(readFrames('audio', INITIALIZATION, fragment).frames, [
      { data: opus[0], time: 1000000 },
      { data: opus[1], time: 1020000 },
      { data: opus[2], time: 1040000 },
    ])
  })

  it('hands each medium the frames of its own track from one stream of an HEVC track and an Opus track', () => {
    const opus = Buffer.from('fc0102', 'hex')
    const bytes = Buffer.concat([
      INITIALIZATION,
      sampleFragment(
        {
          decodeTime: 0n,
          samples: [
            picture(HEVC[0].slice(3), true),
          ],
          trackId: 1,
        },
        {
          decodeTime: 0n,
          samples: [
            { data: opus, duration: 960 },
          ],
          trackId: 2,
        },
      ),
    ])

    assert.deepEqual(readFrames('audio', bytes).frames, [
      { data: opus, time: 0 },
    ])
    assert.deepEqual(readFrames('video', bytes).frames, [
      frame(HEVC[0], 0, true),
    ])
  })

  it('writes an audio reader the Opus track\'s samples alone from an initialization segment carrying an mp4a track ahead of its Opus track', () => {
    const opus = [
      Buffer.from('fc0102', 'hex'),
      Buffer.from('fc03', 'hex'),
    ]
    const initialization = initializationSegment(
      {
        handler: 'vide',
        id: 1,
        sampleEntry: visualSampleEntry('hvc1', 64, 36, hvcC([])),
        timescale: 90000,
      },
      {
        handler: 'soun',
        id: 2,
        sampleEntry: mp4aSampleEntry(2),
        timescale: 16000,
      },
      {
        handler: 'soun',
        id: 3,
        sampleEntry: opusSampleEntry(),
        timescale: 48000,
      },
    )
    const fragment = sampleFragment(
      {
        decodeTime: 0n,
        samples: [
          {
            data: Buffer.from('2110', 'hex'),
            duration: 1024,
          },
        ],
        trackId: 2,
      },
      {
        decodeTime: 48000n,
        samples: opus.map(data => ({ data, duration: 960 })),
        trackId: 3,
      },
    )
    const { frames, reasons } = readFrames('audio', initialization, fragment)

    assert.deepEqual(reasons, [])
    assert.deepEqual(frames, [
      { data: opus[0], time: 1000000 },
      { data: opus[1], time: 1020000 },
    ])
  })

  it('takes parameter sets of exactly the octets the reader puts in a keyframe and fails the stream for one octet more, and for a set shorter than HEVC\'s NAL '
    + 'unit header, each at the initialization segment', () => {
    // An SEI of exactly a NAL unit header's two octets, which is taken.
    const header = Buffer.from('4e01', 'hex')
    // An initialization segment whose parameter sets take the octets given as a keyframe carries them, each behind its four-octet length: the stream's own
    // sets, the SEI above and a second SEI of the length that makes up the rest.
    const holding = (octets: number): Buffer => {
      const held = [
        ...HEVC_SETS,
        header,
      ].reduce((total, unit) => total + 4 + unit.length, 0)
      const filler = Buffer.concat([
        header,
        Buffer.alloc(octets - held - 4 - header.length),
      ])

      return initialization(visualSampleEntry('hvc1', 64, 36, hvcC([
        ...HEVC_SETS.map((unit, index) => ({
          type: 32 + index,
          units: [unit],
        })),
        {
          type: 39,
          units: [header, filler],
        },
      ])))
    }
    const largest = readFrames('video', holding(16384), videoFragment(0n, picture(HEVC[0].slice(3), true)))
    const larger = readFrames('video', holding(16385))
    const short = readFrames('video', initialization(visualSampleEntry('hvc1', 64, 36, hvcC([
      {
        type: 32,
        units: [
          Buffer.from('40', 'hex'),
        ],
      },
    ]))))

    assert.deepEqual(largest.reasons, [])
    assert.deepEqual(largest.frames.map(({ data }) => data.length), [16384 + tierFrameData(HEVC[0].slice(3)).length])
    assert.deepEqual(larger.reasons, ['An MP4 hvcC box holds parameter sets that take more than the 16384 octets its reader puts in a keyframe.'])
    assert.deepEqual(short.reasons, ['The stream\'s video track holds a parameter set shorter than the 2 octets of HEVC\'s NAL unit header.'])
  })

  it('opens a new run at the first frame after a second initialization segment, its parameter sets replacing the first\'s, and drops a fragment the '
    + 'segment cut off from its media or a later moof replaced', () => {
    // A second initialization segment of an hev1 entry, whose synthetic parameter sets the first segment does not carry.
    const otherSets = [
      Buffer.from('40010c02ff', 'hex'),
      Buffer.from('42010102ff', 'hex'),
      Buffer.from('440102ff', 'hex'),
    ]
    const secondInitialization = initialization(visualSampleEntry('hev1', 64, 36, hvcC(otherSets.map((unit, index) => ({
      type: 32 + index,
      units: [unit],
    })))))
    const second = videoFragment(0n, picture(HEVC[3].slice(3), true), picture(HEVC[1]))
    const [moof, mdat] = walkBoxes(second).boxes.map(({ end, start }) => second.subarray(start, end))
    // A moof of one sample, which the next fragment's moof replaces before any mdat arrives.
    const stale = videoFragment(12000n, picture(HEVC[2]))
    // The fragment that replaces the stale moof, one fragment after the second segment's own, which means its decode times rise past that fragment's.
    const later = videoFragment(12000n, picture(HEVC[3].slice(3), true), picture(HEVC[1]))
    const { frames, reasons } = readFrames(
      'video',
      INITIALIZATION,
      videoFragment(0n, picture(HEVC[0].slice(3), true), picture(HEVC[1])),
      moof,
      secondInitialization,
      mdat,
      second,
      stale.subarray(0, walkBoxes(stale).boxes[0].end),
      later,
    )
    const keyframe = [
      ...otherSets,
      ...HEVC[3].slice(3),
    ]

    assert.deepEqual(reasons, [])
    assert.deepEqual(frames, [
      frame(HEVC[0], 0, true),
      frame(HEVC[1], 66666),
      frame(keyframe, 0, true),
      frame(HEVC[1], 66666),
      frame(keyframe, 133333, true),
      frame(HEVC[1], 200000),
    ])
  })

  it('drops the box being read and a fragment waiting for its media at a discontinuity, keeps the track, and opens a new run at the next whole fragment\'s first frame',
    () => {
      const first = videoFragment(0n, picture(HEVC[0].slice(3), true))
      const cut = videoFragment(6000n, picture(HEVC[1]))
      const next = videoFragment(90000n, picture(HEVC[2]), picture(HEVC[3].slice(3), true))
      const [moof, mdat] = walkBoxes(cut).boxes.map(({ end, start }) => cut.subarray(start, end))
      const { frames, reader, reasons } = readFrames('video', INITIALIZATION, first, cut.subarray(0, 20))

      reader.discontinuity()
      reader.write(next)
      reader.write(moof)
      reader.discontinuity()
      reader.write(mdat)
      reader.write(next)

      assert.deepEqual(reasons, [])
      assert.deepEqual(frames, [
        frame(HEVC[0], 0, true),
        frame(HEVC[2], 1000000),
        frame([
          ...HEVC_SETS,
          ...HEVC[3].slice(3),
        ], 1066666, true),
        frame(HEVC[2], 1000000),
        frame([
          ...HEVC_SETS,
          ...HEVC[3].slice(3),
        ], 1066666, true),
      ])
    })

  it('hands each frame of a fragment written its moof, its mdat\'s header and then each sample in a write of its own on at the write that completes it, in '
    + 'order', () => {
    const fragment = videoFragment(0n, picture(HEVC[0].slice(3), true), picture(HEVC[1]), picture(HEVC[2]))
    const [moof, mdat] = walkBoxes(fragment).boxes.map(({ end, start }) => fragment.subarray(start, end))
    const whole = readFrames('video', INITIALIZATION, fragment).frames
    const { frames, reader, reasons } = readFrames('video', INITIALIZATION, moof, mdat.subarray(0, 8))
    const handed = [frames.length]
    let at = 8

    for (const units of [
      HEVC[0].slice(3),
      HEVC[1],
      HEVC[2],
    ]) {
      const size = tierFrameData(units).length

      reader.write(mdat.subarray(at, at + size))
      at += size
      handed.push(frames.length)
    }

    assert.deepEqual(reasons, [])
    assert.deepEqual(handed, [0, 1, 2, 3])
    assert.equal(whole.length, 3)
    assert.deepEqual(frames, whole)
  })

  it('hands a frame cut across two writes at the second, its bytes whole, and a frame wholly inside one write at that write as a view of it', () => {
    const fragment = videoFragment(0n, picture(HEVC[0].slice(3), true), picture(HEVC[1]))
    const [moof, mdat] = walkBoxes(fragment).boxes.map(({ end, start }) => fragment.subarray(start, end))
    const whole = readFrames('video', INITIALIZATION, fragment).frames
    const kept: TierFrame[] = []
    const { reader } = frameReader('video', frame => kept.push(frame))
    // The mdat's header and half the first sample in one write, and the first sample's rest and the whole second sample in the next.
    const cut = 8 + (tierFrameData(HEVC[0].slice(3)).length >> 1)
    const rest = mdat.subarray(cut)

    reader.write(INITIALIZATION)
    reader.write(moof)
    reader.write(mdat.subarray(0, cut))

    assert.equal(kept.length, 0)

    reader.write(rest)

    const second = kept[1].data

    assert.deepEqual(kept, whole)
    assert.equal(second.buffer === rest.buffer && (second.byteOffset >= rest.byteOffset) && (second.byteOffset + second.length <= rest.byteOffset + rest.length), true)
  })

  it('hands each frame that is no keyframe, its sample written whole in a write of its own, as a view of that write\'s chunk from its first octet', () => {
    const fragment = videoFragment(0n, picture(HEVC[0].slice(3), true), picture(HEVC[1]), picture(HEVC[2]))
    const [moof, mdat] = walkBoxes(fragment).boxes.map(({ end, start }) => fragment.subarray(start, end))
    const kept: TierFrame[] = []
    const chunks: Buffer[] = []
    const { reader } = frameReader('video', frame => kept.push(frame))
    let at = 8

    reader.write(INITIALIZATION)
    reader.write(moof)
    reader.write(mdat.subarray(0, at))

    for (const units of [
      HEVC[0].slice(3),
      HEVC[1],
      HEVC[2],
    ]) {
      const chunk = mdat.subarray(at, at + tierFrameData(units).length)

      reader.write(chunk)
      chunks.push(chunk)
      at += chunk.length
    }

    assert.deepEqual(kept.map(({ keyframe }) => keyframe), [true, false, false])
    assert.deepEqual(
      [1, 2].map(index => [kept[index].data.buffer === chunks[index].buffer, kept[index].data.byteOffset, kept[index].data.length]),
      [1, 2].map(index => [true, chunks[index].byteOffset, chunks[index].length]),
    )
  })

  it('fails the stream at the mdat\'s header for a fragment whose second sample lies past the mdat\'s end, written a frame at a time, handing nothing', () => {
    const fragment = Buffer.from(videoFragment(0n, picture(HEVC[0].slice(3), true), picture(HEVC[1])))
    const [moof, mdat] = walkBoxes(fragment).boxes.map(({ end, start }) => fragment.subarray(start, end))
    const first = tierFrameData(HEVC[0].slice(3)).length

    // The mdat's header announces an extent one octet short of the second sample's end.
    mdat.writeUInt32BE(mdat.length - 1, 0)

    const { frames, reader, reasons } = readFrames('video', INITIALIZATION, moof, mdat.subarray(0, 8))

    assert.deepEqual(reasons, ['The stream holds a sample outside its fragment\'s mdat box.'])

    reader.write(mdat.subarray(8, 8 + first))
    reader.write(mdat.subarray(8 + first))

    assert.deepEqual(frames, [])
    assert.equal(reasons.length, 1)
  })

  it('keeps the frames a fragment handed on before a discontinuity inside its mdat, drops the rest, and reads the next fragment from its own first octet',
    () => {
      const fragment = videoFragment(0n, picture(HEVC[0].slice(3), true), picture(HEVC[1]), picture(HEVC[2]))
      const [moof, mdat] = walkBoxes(fragment).boxes.map(({ end, start }) => fragment.subarray(start, end))
      const { frames, reader, reasons } = readFrames('video', INITIALIZATION, moof, mdat.subarray(0, 8 + tierFrameData(HEVC[0].slice(3)).length))

      assert.deepEqual(frames, [
        frame(HEVC[0], 0, true),
      ])

      reader.discontinuity()
      reader.write(videoFragment(90000n, picture(HEVC[2])))

      assert.deepEqual(reasons, [])
      assert.deepEqual(frames, [
        frame(HEVC[0], 0, true),
        frame(HEVC[2], 1000000),
      ])
    })

  it('rethrows a range error the consumer\'s own call throws from the reader\'s write, failing nothing', () => {
    const { reader, reasons } = frameReader('video', () => {
      throw new RangeError('The consumer refused the frame.')
    })

    reader.write(INITIALIZATION)

    assert.throws(() => reader.write(videoFragment(0n, picture(HEVC[1]))), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(
      'The consumer refused the frame.',
    )))
    assert.deepEqual(reasons, [])
  })

  it('hands a consumer that throws at a step\'s second frame the first frame and the second once each, and the step\'s rest at the next write', () => {
    const first = videoFragment(0n, picture(HEVC[0].slice(3), true), picture(HEVC[1]), picture(HEVC[2]))
    const second = videoFragment(18000n, picture(HEVC[3].slice(3), true))
    const [moof, mdat] = walkBoxes(second).boxes.map(({ end, start }) => second.subarray(start, end))
    const whole = readFrames('video', INITIALIZATION, first, second).frames
    const frames: TierFrame[] = []
    const { reader, reasons } = frameReader('video', (frame) => {
      frames.push(kept(frame))

      if (frames.length === 2) {
        throw new Error('The consumer refused the frame.')
      }
    })

    reader.write(INITIALIZATION)

    // The whole fragment is one write, whose media completes every frame of the fragment in one step.
    assert.throws(() => reader.write(first), (thrown: unknown) => isDeepStrictEqual(thrown, new Error('The consumer refused the frame.')))
    assert.deepEqual(frames, whole.slice(0, 2))

    // The next write, a moof that completes no frame of its own, hands the step's third frame alone.
    reader.write(moof)

    assert.deepEqual(frames, whole.slice(0, 3))

    reader.write(mdat)

    assert.equal(whole.length, 4)
    assert.deepEqual(frames, whole)
    assert.deepEqual(reasons, [])
  })

  it('reads the whole chunk when a consumer throws on its first frame, the throw reaching the caller after, and hands every later frame in order at the '
    + 'next write', () => {
    const first = videoFragment(0n, picture(HEVC[0].slice(3), true), picture(HEVC[1]), picture(HEVC[2]))
    const second = videoFragment(18000n, picture(HEVC[3].slice(3), true))
    const third = videoFragment(36000n, picture(HEVC[1]))
    const whole = readFrames('video', INITIALIZATION, first, second, third).frames
    const frames: TierFrame[] = []
    const { reader, reasons } = frameReader('video', (frame) => {
      frames.push(kept(frame))

      if (frames.length === 1) {
        throw new Error('The consumer refused the frame.')
      }
    })

    reader.write(INITIALIZATION)

    // One chunk holds the first fragment and the second: the frame the consumer throws on is the first of the chunk's first step, and the second
    // fragment is a later step.
    assert.throws(() => reader.write(Buffer.concat([first, second])), (thrown: unknown) => isDeepStrictEqual(thrown, new Error('The consumer refused the frame.')))
    assert.deepEqual(frames, whole.slice(0, 1))

    reader.write(third)

    assert.equal(whole.length, 5)
    assert.deepEqual(frames, whole)
    assert.deepEqual(reasons, [])
  })

  it('reads a fragment whose runs count their data past a box between its moof and its mdat, and fails the stream for a sample past its mdat\'s end', () => {
    const fragment = videoFragment(0n, picture(HEVC[0].slice(3), true), picture(HEVC[1]))
    const [moof, mdat] = walkBoxes(fragment).boxes.map(({ end, start }) => Buffer.from(fragment.subarray(start, end)))
    const between = box('free', Buffer.alloc(6))
    const traf = walkBoxes(moof, 8).boxes.find(({ type }) => type === 'traf')!
    const trun = walkBoxes(moof, traf.payload, traf.end).boxes.find(({ type }) => type === 'trun')!
    // A moof placing its one sample of 4 octets at a data offset from its first octet.
    const placing = (dataOffset: number): Buffer => box('moof', box(
      'traf',
      fullBox('tfhd', 0, 0x20000, uint32(1)),
      fullBox('tfdt', 0, 0, uint32(0)),
      fullBox('trun', 0, 0x301, uint32(1), int32(dataOffset), uint32(6000), uint32(4)),
    ))
    const media = placing(0).length + 8

    // The run's data offset, after its version, flags and sample count, counted on past the box between, as a muxer writing that box counts it.
    moof.writeInt32BE(moof.readInt32BE(trun.payload + 8) + between.length, trun.payload + 8)

    const moved = readFrames('video', INITIALIZATION, moof, between, mdat)
    const last = readFrames('video', INITIALIZATION, placing(media), box('mdat', Buffer.alloc(4)))
    const past = readFrames('video', INITIALIZATION, placing(media + 1), box('mdat', Buffer.alloc(4)))

    assert.deepEqual(moved.reasons, [])
    assert.deepEqual(moved.frames, [
      frame(HEVC[0], 0, true),
      frame(HEVC[1], 66666),
    ])
    assert.deepEqual(last.reasons, [])
    assert.equal(last.frames.length, 1)
    assert.deepEqual(past.reasons, ['The stream holds a sample outside its fragment\'s mdat box.'])
    assert.deepEqual(past.frames, [])
  })

  it('holds and reads through a box of the largest size the reader holds, and fails the stream for a box one octet larger', () => {
    const largest = 16 * 1024 * 1024
    const header = (size: number): Buffer => Buffer.concat([
      uint32(size),
      Buffer.from('mdat', 'latin1'),
    ])
    // An mdat no moof describes, which the reader holds whole and passes over, before a fragment it reads.
    const held = readFrames('video', INITIALIZATION, header(largest), Buffer.alloc(largest - 8), videoFragment(0n, picture(HEVC[0].slice(3), true)))
    const larger = readFrames('video', INITIALIZATION, header(largest + 1))

    assert.deepEqual(held.reasons, [])
    assert.deepEqual(held.frames, [
      frame(HEVC[0], 0, true),
    ])
    assert.deepEqual(larger.reasons, ['The stream\'s mdat box of 16777217 octets is larger than the 16777216 octets the reader holds.'])
  })

  it('writes every frame of a fragment holding as many samples of its track as the reader takes from one fragment', () => {
    const { frames, reasons } = readFrames('audio', INITIALIZATION, opusFragment(4096))

    assert.deepEqual(reasons, [])
    assert.deepEqual(frames, Array.from({ length: 4096 }, (_, index) => ({
      data: Buffer.from([0xFC]),
      time: index * 20000,
    })))
  })

  // A run placing its one sample of 4 octets at the moof's first octet, outside the mdat after it.
  const misplacedRun = fullBox('trun', 0, 0x301, uint32(1), int32(0), uint32(6000), uint32(4))
  const misplaced = box('traf', fullBox('tfhd', 0, 0x20000, uint32(1)), fullBox('tfdt', 0, 0, uint32(0)), misplacedRun)
  // A moof of track 2's runs, each announcing more samples of no octets than the reader takes from one fragment, all at the data offset given, the first
  // octet of the media past the header of the mdat after it.
  const emptyRuns = (dataOffset: number): Buffer => box('moof', box(
    'traf',
    fullBox('tfhd', 0, 0x20018, uint32(2), uint32(960), uint32(0)),
    fullBox('tfdt', 0, 0, uint32(0)),
    ...Array.from({ length: 4 }, () => fullBox('trun', 0, 0x1, uint32(100000), int32(dataOffset))),
  ))
  const limitReason = 'An MP4 fragment holds more samples of a track than the 4096 its reader takes from one fragment.'

  for (const [what, medium, chunks, reason] of [
    [
      'a fragment before any initialization segment',
      'video',
      [
        videoFragment(0n, picture(HEVC[1])),
      ],
      'The stream holds a fragment before any initialization segment.',
    ],
    [
      'a video track whose sample description holds no entry',
      'video',
      [
        initialization(Buffer.alloc(0)),
      ],
      'The stream\'s video track holds no sample entry.',
    ],
    [
      'a video sample entry of another type',
      'video',
      [
        initialization(visualSampleEntry('mp4v', 64, 36)),
      ],
      'The stream\'s video track\'s sample entry is mp4v, which is neither hev1 nor hvc1.',
    ],
    [
      'an avc1 video sample entry',
      'video',
      [
        initialization(visualSampleEntry('avc1', 64, 36, avcC([AVC_SEQUENCE], [AVC_PICTURE]))),
      ],
      'The stream\'s video track\'s sample entry is avc1, which is neither hev1 nor hvc1.',
    ],
    [
      'an avc3 video sample entry',
      'video',
      [
        initialization(visualSampleEntry('avc3', 64, 36, avcC([AVC_SEQUENCE], [AVC_PICTURE]))),
      ],
      'The stream\'s video track\'s sample entry is avc3, which is neither hev1 nor hvc1.',
    ],
    [
      'NAL unit lengths of one octet',
      'video',
      [
        initialization(visualSampleEntry('hev1', 64, 36, hvcC([], 1))),
      ],
      'The stream\'s video track writes each NAL unit\'s length in 1 octet, and HAP-NodeJS takes a length of 4 octets.',
    ],
    [
      'NAL unit lengths of two octets',
      'video',
      [
        initialization(visualSampleEntry('hev1', 64, 36, hvcC([], 2))),
      ],
      'The stream\'s video track writes each NAL unit\'s length in 2 octets, and HAP-NodeJS takes a length of 4 octets.',
    ],
    [
      'a malformed box',
      'video',
      [
        INITIALIZATION,
        Buffer.from('0000000466726565', 'hex'),
      ],
      'The stream holds a malformed box, whose size is under its header\'s.',
    ],
    [
      'a box the box reader refuses',
      'video',
      [
        box('moov', Buffer.from('0000004074726166', 'hex')),
      ],
      'An MP4 moov box holds a malformed box.',
    ],
    [
      'a fragment placing its data by an absolute file offset',
      'video',
      [
        INITIALIZATION,
        box('moof', box('traf', fullBox('tfhd', 0, 0x1, uint32(1), uint64(4096n)), fullBox('trun', 0, 0x201, uint32(1), int32(0), uint32(4)))),
        box('mdat', Buffer.alloc(4)),
      ],
      'An MP4 fragment places its data by an absolute file offset, which a stream cannot follow, and ffmpeg writes the layout a stream needs under its '
      + 'default_base_moof muxer flag.',
    ],
    [
      'a box that runs to the end of its file',
      'video',
      [
        INITIALIZATION,
        openBox('mdat', Buffer.alloc(4)),
      ],
      'The stream holds a box that runs to the end of its file, and a stream has no end for it to run to.',
    ],
    [
      'a box larger than the reader holds',
      'video',
      [
        INITIALIZATION,
        uint32(16 * 1024 * 1024 + 1),
        Buffer.from('mdat', 'latin1'),
      ],
      'The stream\'s mdat box of 16777217 octets is larger than the 16777216 octets the reader holds.',
    ],
    [
      'a sample outside its mdat',
      'video',
      [
        INITIALIZATION,
        box('moof', misplaced),
        box('mdat', Buffer.alloc(4)),
      ],
      'The stream holds a sample outside its fragment\'s mdat box.',
    ],
    [
      'a fragment holding one sample of its track more than the reader takes from one fragment',
      'audio',
      [
        INITIALIZATION,
        opusFragment(4097),
      ],
      limitReason,
    ],
    [
      'a fragment of runs announcing samples of no octets past what the reader takes from one fragment',
      'audio',
      [
        INITIALIZATION,
        emptyRuns(emptyRuns(0).length + 8),
        box('mdat'),
      ],
      limitReason,
    ],
  ] as [string, StreamTierMedium, Buffer[], string][]) {
    it(`fails the stream once for ${what}, throwing nothing and ignoring every later chunk`, () => {
      const { frames, reader, reasons } = readFrames(medium, ...chunks)

      assert.doesNotThrow(() => {
        reader.write(INITIALIZATION)
        reader.write(videoFragment(0n, picture(HEVC[0].slice(3), true)))
        reader.discontinuity()
        reader.write(videoFragment(0n, picture(HEVC[0].slice(3), true)))
      })
      assert.deepEqual(reasons, [reason])
      assert.deepEqual(frames, [])
    })
  }

  it('times frames by decode times of both tfdt versions and their composition offsets, a run with no tfdt continuing from the last, and from zero after a '
    + 'discontinuity', () => {
    const offsetSamples = [
      {
        ...picture(HEVC[0].slice(3), true),
        compositionOffset: 6000,
      },
      {
        ...picture(HEVC[1]),
        compositionOffset: 0,
      },
    ]
    const wide = 2n ** 32n + 9000n
    const { frames, reader, reasons } = readFrames(
      'video',
      INITIALIZATION,
      sampleFragment({
        decodeTime: 90000n,
        samples: offsetSamples,
        trackId: 1,
        version: 0,
      }),
      sampleFragment({
        decodeTime: wide,
        samples: [
          picture(HEVC[2]),
        ],
        trackId: 1,
        version: 1,
      }),
      videoFragment(undefined, picture(HEVC[1])),
    )

    reader.discontinuity()
    reader.write(videoFragment(undefined, picture(HEVC[2]), picture(HEVC[1])))

    assert.deepEqual(reasons, [])
    assert.deepEqual(frames.map(({ time }) => ({ time })), [
      { time: 1066666 },
      { time: 1066666 },
      {
        time: Number(wide * 1000000n / 90000n),
      },
      {
        time: Number((wide + 6000n) * 1000000n / 90000n),
      },
      { time: 0 },
      { time: 66666 },
    ])
  })
})
