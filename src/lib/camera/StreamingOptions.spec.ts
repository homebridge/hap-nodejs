import type { CameraBufferRecordingOptions, CameraCapabilitiesOptions, CameraControllerOptions } from '../controller/index.js'
import type { CameraVideoSensor, CameraVideoTier, MultiTierStreamingOptions } from './StreamingOptions.js'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { capabilitiesCameraOptions, idleStreaming, savedMapOf, videoSensor } from '../../test-utils/cameraFixtures.js'
import { captureDebug, captureDebugEvents } from '../../test-utils/engineDebug.js'
import { Characteristic } from '../Characteristic.js'
import { CameraController, DoorbellController } from '../controller/index.js'
import * as uuid from '../util/uuid.js'
import { CameraSensorIntent, CameraSensorType, decodeCameraCapabilities } from './capabilities/cameraSensors.js'
import {
  CameraVideoQuality,
  decodeSupportedAudioStreamTiers,
  decodeSupportedVideoStreamTiers,
  TieredAudioBitDepth,
  TieredAudioCodecType,
  TieredAudioSampleRate,
  TieredVideoCodecType,
} from './capabilities/streamTiers.js'
import { MultiTierStreamManagement } from './MultiTierStreamManagement.js'
import { SensorRegistry } from './SensorRegistry.js'
import { validateVideoSensors } from './StreamingOptions.js'

import '../definitions/index.js'

const SENSOR_A = videoSensor('a1b2c3d4-0000-4000-8000-000000000001')
const SENSOR_B = videoSensor('b0000002-0000-4000-8000-000000000002')

function withCapabilities(videoSensors: CameraVideoSensor[], streaming: MultiTierStreamingOptions = idleStreaming(), strict?: boolean): CameraControllerOptions {
  return capabilitiesCameraOptions({
    videoSensors,
    streaming,
    strict,
  })
}

// The first sensor with its tiers changed by the row.
function tiersWith(change: (tiers: CameraVideoTier[]) => CameraVideoTier[]): CameraVideoSensor {
  return {
    ...SENSOR_A,
    tiers: change(SENSOR_A.tiers),
  }
}

// A sensor whose audio states the source given.
function sourced(sensor: CameraVideoSensor, source: CameraVideoSensor['audio']['source']): CameraVideoSensor {
  return {
    ...sensor,
    audio: { ...sensor.audio, source },
  }
}

// The supply a row expects the boundary to settle: the camera's prebuffer, and each recorded tier by its id with its own, in the order given.
function supplied(prebuffer: number, prebuffers: readonly (readonly [number, number])[]): { prebuffer: number, prebuffers: Map<number, number> } {
  return {
    prebuffer,
    prebuffers: new Map(prebuffers),
  }
}

// The second sensor advertising its tiers smallest first, its identifiers reversed: its best tier is its last, tier 3.
const SMALLEST_FIRST: CameraVideoSensor = {
  ...SENSOR_B,
  tiers: SENSOR_B.tiers.map(tier => ({ ...tier, id: 4 - tier.id })).reverse(),
}

/* The cases of a sensor's sound, each named short enough to print whole in a title: the sensors a camera states, the recording option naming its recorded
 * tiers, if any, the one whose tier set a row reads, by its index, the source and the sound tier the options boundary settles on that set, and the tiers
 * whose settled entry reads that their stream must carry the sensor's sound. A lesser tier is one that is not its sensor's best. The case of a sensor that
 * is not the recorded sensor records the first sensor's tier 2, which means the second sensor's best tier is neither its first nor the one whose
 * identifier the served tier carries.
 */
const SOUND_CASES: {
  readonly name: string
  readonly sensors: CameraVideoSensor[]
  readonly recording?: CameraBufferRecordingOptions | false
  readonly read: number
  readonly audioSource: 'shared' | 'tier'
  readonly soundTierId: number
  readonly sounding: number[]
}[] = [
  {
    audioSource: 'tier',
    name: 'states no source',
    read: 0,
    sensors: [SENSOR_A],
    soundTierId: 1,
    sounding: [1, 2, 3],
  },
  {
    audioSource: 'tier',
    name: 'states \'tier\'',
    read: 0,
    sensors: [
      sourced(SENSOR_A, 'tier'),
    ],
    soundTierId: 1,
    sounding: [1, 2, 3],
  },
  {
    audioSource: 'shared',
    name: 'is shared and recorded by default',
    read: 0,
    sensors: [
      sourced(SENSOR_A, 'shared'),
    ],
    soundTierId: 1,
    sounding: [1],
  },
  {
    audioSource: 'shared',
    name: 'is shared and recorded on a lesser tier',
    read: 0,
    recording: {
      tiers: [
        { id: 2 },
      ],
    },
    sensors: [
      sourced(SENSOR_A, 'shared'),
    ],
    soundTierId: 2,
    sounding: [2],
  },
  {
    audioSource: 'shared',
    name: 'is shared and not the recorded sensor',
    read: 1,
    recording: {
      sensorUUID: SENSOR_A.uuid,
      tiers: [
        { id: 2 },
      ],
    },
    sensors: [
      SENSOR_A,
      sourced(SMALLEST_FIRST, 'shared'),
    ],
    soundTierId: 3,
    sounding: [3],
  },
  {
    audioSource: 'shared',
    name: 'is shared and recorded on two lesser tiers',
    read: 0,
    recording: {
      tiers: [
        { id: 3 },
        { id: 2 },
      ],
    },
    sensors: [
      sourced(SENSOR_A, 'shared'),
    ],
    soundTierId: 2,
    sounding: [2],
  },
  {
    audioSource: 'shared',
    name: 'is shared and records nothing',
    read: 0,
    recording: false,
    sensors: [
      sourced(SMALLEST_FIRST, 'shared'),
    ],
    soundTierId: 3,
    sounding: [3],
  },
  {
    audioSource: 'tier',
    name: 'states \'tier\', recorded on a lesser tier',
    read: 0,
    recording: {
      tiers: [
        { id: 2 },
      ],
    },
    sensors: [
      sourced(SENSOR_A, 'tier'),
    ],
    soundTierId: 1,
    sounding: [1, 2, 3],
  },
]

interface MinimumOutcome {
  debug: string[]
  strict: unknown
  warnings: unknown[][]
}

// What a minimum does to a construction by default and then under strict: the lines it adds to the row's one capture of the camera controller's debug
// name, the warnings it prints and the error it throws under strict, which a minimum writes as one debug line, warns of never and throws as a TypeError.
function minimumOutcome(lines: string[], sensor: CameraVideoSensor, streaming: MultiTierStreamingOptions = idleStreaming()): MinimumOutcome {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const written = lines.length
  const warned = warn.mock.calls.length
  const construct = (strict?: boolean): CameraController => new CameraController(withCapabilities([sensor], streaming, strict))
  const outcome = (strict: unknown): MinimumOutcome => ({
    debug: lines.slice(written),
    strict,
    warnings: warn.mock.calls.slice(warned),
  })

  construct()

  try {
    construct(true)
  } catch (error) {
    return outcome(error)
  }

  return outcome(undefined)
}

function minimum(sentence: string): MinimumOutcome {
  return {
    debug: [sentence],
    strict: new TypeError(sentence),
    warnings: [],
  }
}

// A configured camera's Camera Capabilities value, decoded.
function capabilitiesOf(camera: CameraController): ReturnType<typeof decodeCameraCapabilities> {
  const service = savedMapOf(camera)[SensorRegistry.SERVICE_KEY]!

  return decodeCameraCapabilities(service.getCharacteristic(Characteristic.CameraCapabilitiesData).value as string)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('multi-tier streaming options', () => {
  it('constructs a camera with the fixture streaming and warns nothing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    expect(() => new CameraController(withCapabilities([SENSOR_A, SENSOR_B]))).not.toThrow()
    expect(warn).not.toHaveBeenCalled()
  })

  it('refuses a block without video sensors', () => {
    const construct = (): CameraController => new CameraController(withCapabilities([]))

    expect(construct).toThrow(TypeError)
    expect(construct).toThrow('The camera capabilities block lists no video sensors, but it needs at least one.')
  })

  it('refuses a videoSensors that is no array, a streaming that is no object, a streaming delegate without tierDemandStarted and an entry that is no '
    + 'object, naming its index, each in that order and before any sensor\'s UUID is read', () => {
    // A camera whose block holds the members given in place of the fixture's, as an untyped caller can give them.
    const construct = (members: Partial<Record<'streaming' | 'videoSensors', unknown>>) => (): CameraController => new CameraController(
      capabilitiesCameraOptions({
        streaming: idleStreaming(),
        videoSensors: [SENSOR_A],
        ...members,
      } as CameraCapabilitiesOptions),
    )
    const videoSensors = new TypeError('The camera capabilities block has no videoSensors list, which states each video sensor.')
    const streaming = new TypeError('The camera capabilities block has no streaming member, which states the multi-tier streaming delegate.')
    const tierDemandStarted = new TypeError('The camera capabilities block\'s streaming delegate has no tierDemandStarted function, which starts each video '
      + 'tier\'s stream.')

    for (const members of [
      { videoSensors: undefined },
      { videoSensors: SENSOR_A },
      { streaming: undefined, videoSensors: 'sensors' },
    ]) {
      expect(construct(members)).toThrow(videoSensors)
    }

    for (const members of [
      { streaming: undefined },
      { streaming: null },
      {
        streaming: 5,
        videoSensors: [null],
      },
    ]) {
      expect(construct(members)).toThrow(streaming)
    }

    for (const delegate of [
      undefined,
      {},
      { tierDemandStarted: 'start' },
    ]) {
      expect(construct({
        streaming: { delegate },
      })).toThrow(tierDemandStarted)
    }

    expect(construct({
      streaming: { delegate: {} },
      videoSensors: [null],
    })).toThrow(tierDemandStarted)
    expect(construct({
      videoSensors: [null],
    })).toThrow(new TypeError('The video sensor at index 0 is not an object.'))
    expect(construct({
      videoSensors: [SENSOR_A, 7],
    })).toThrow(new TypeError('The video sensor at index 1 is not an object.'))
    expect(construct({
      videoSensors: [
        { ...SENSOR_A, uuid: 'not a UUID' },
        null,
      ],
    })).toThrow(new TypeError('The video sensor at index 1 is not an object.'))
  })

  it('refuses two video tiers sharing an identifier', () => {
    const sensor = tiersWith(tiers => tiers.map(tier => ({
      ...tier,
      id: Math.min(tier.id, 2),
    })))
    const construct = (): CameraController => new CameraController(withCapabilities([sensor]))

    expect(construct).toThrow(TypeError)
    expect(construct).toThrow('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" has two tiers with the id 2.')
  })

  it('refuses a video sensor whose intent is not a sensor intent, and accepts it once its intent is one', () => {
    const construct = (intent: CameraSensorIntent): CameraController => new CameraController(withCapabilities([
      { ...SENSOR_A, intent },
    ]))

    expect(() => construct(7 as CameraSensorIntent))
      .toThrow(new TypeError('The intent of the video sensor "a1b2c3d4-0000-4000-8000-000000000001", 7, is not a sensor intent.'))

    for (const intent of Object.values(CameraSensorIntent)) {
      expect(() => construct(intent)).not.toThrow()
    }
  })

  it('refuses a video tier whose quality is not a video quality, and accepts it once its quality is one', () => {
    const construct = (quality: CameraVideoQuality): CameraController => new CameraController(withCapabilities([
      tiersWith(tiers => tiers.map(tier => tier.id === 2
        ? { ...tier, quality }
        : tier)),
    ]))

    expect(() => construct(7 as CameraVideoQuality))
      .toThrow(new TypeError('The quality of the tier 2 of the video sensor "a1b2c3d4-0000-4000-8000-000000000001", 7, is not a video quality.'))
    expect(() => construct(CameraVideoQuality.MEDIUM)).not.toThrow()
  })

  it('refuses stream tiers the stream tier codec cannot encode, carrying the codec\'s error', () => {
    const sensor = tiersWith(tiers => tiers.map(tier => ({
      ...tier,
      frameRate: 300,
    })))
    const construct = (): CameraController => new CameraController(withCapabilities([sensor]))

    expect(construct).toThrow(TypeError)
    expect(construct).toThrow('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" has tiers the stream tier codec cannot encode.')
    expect(construct).toThrow(expect.objectContaining({
      cause: expect.any(RangeError),
    }))
  })

  it('advertises each entry in the plugin\'s order, the first Primary and the rest Generic, with one capability for each tier and the values only the '
    + 'library fills in', () => {
    const packageSensor = videoSensor('C3000003-0000-4000-8000-000000000003', {
      dimensions: { width: 1280, height: 720 },
      intent: CameraSensorIntent.PACKAGE,
    })
    const mainSensor = videoSensor('a1b2c3d4-0000-4000-8000-000000000001', {
      audio: { bitrate: 32, packetTime: 40 },
      tiers: SENSOR_A.tiers.map(tier => tier.id === 2
        ? { ...tier, peakBitrate: 900 }
        : tier),
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const camera = new CameraController(withCapabilities([packageSensor, mainSensor]))
    const map = savedMapOf(camera)
    const capabilityOf = (sensor: CameraVideoSensor, tier: CameraVideoTier, peakBitRate: number): object => ({
      identifier: uuid.generate(`${sensor.uuid.toLowerCase()}:${tier.id}`),
      videoQuality: tier.quality,
      width: tier.width,
      height: tier.height,
      framesPerSecond: tier.frameRate,
      averageBitRate: tier.bitrate,
      peakBitRate,
    })

    expect(capabilitiesOf(camera)).toEqual({
      version: 1,
      cameraSensors: [
        {
          sensorDimensions: { width: 1280, height: 720 },
          sensorUUID: 'c3000003-0000-4000-8000-000000000003',
          sensorType: CameraSensorType.PRIMARY,
          sensorIntent: CameraSensorIntent.PACKAGE,
          videoStreamCapabilities: [
            capabilityOf(packageSensor, packageSensor.tiers[0], 1800),
            capabilityOf(packageSensor, packageSensor.tiers[1], 800),
            capabilityOf(packageSensor, packageSensor.tiers[2], 190),
          ],
        },
        {
          sensorDimensions: { width: 1920, height: 1080 },
          sensorUUID: 'a1b2c3d4-0000-4000-8000-000000000001',
          sensorType: CameraSensorType.GENERIC,
          sensorIntent: CameraSensorIntent.MAIN,
          videoStreamCapabilities: [
            capabilityOf(mainSensor, mainSensor.tiers[0], 1800),
            capabilityOf(mainSensor, mainSensor.tiers[1], 900),
            capabilityOf(mainSensor, mainSensor.tiers[2], 190),
          ],
        },
      ],
    })

    for (const [sensor, packetTime, bitrate] of [
      [packageSensor, 20, 24000],
      [mainSensor, 40, 32000],
    ] as const) {
      const service = map[MultiTierStreamManagement.serviceKey(sensor.uuid)]!

      expect(decodeSupportedVideoStreamTiers(service.getCharacteristic(Characteristic.SupportedVideoStreamTiers).value as string)).toEqual({
        codec: TieredVideoCodecType.H265,
        payloadType: 99,
        tiers: sensor.tiers.map(tier => ({
          identifier: tier.id,
          quality: tier.quality,
          targetAverageBitrate: tier.bitrate,
          width: tier.width,
          height: tier.height,
          frameRate: tier.frameRate,
        })),
      })
      expect(decodeSupportedAudioStreamTiers(service.getCharacteristic(Characteristic.SupportedAudioStreamTiers).value as string)).toEqual({
        codec: TieredAudioCodecType.OPUS,
        payloadType: 110,
        tiers: [
          {
            identifier: 1,
            targetAverageBitrate: bitrate,
            sampleRate: TieredAudioSampleRate.KHZ_48,
            bitDepth: TieredAudioBitDepth.BITS_16,
            packetTime,
            numberOfChannels: 1,
          },
        ],
      })
    }
  })

  it('advertises each tier\'s peak as given, or as its class\'s maximum where its bitrate is at or under it, or as its bitrate otherwise', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const peaksOf = (tier: Partial<CameraVideoTier>): number[] => {
      const sensor = tiersWith(tiers => tiers.map(candidate => candidate.id === 1
        ? {
            ...candidate,
            ...tier,
          }
        : candidate))

      return capabilitiesOf(new CameraController(withCapabilities([sensor]))).cameraSensors[0].videoStreamCapabilities.map(({ peakBitRate }) => peakBitRate)
    }

    expect(peaksOf({})[0]).toBe(1800)
    expect(peaksOf({ bitrate: 2000 })[0]).toBe(2000)
    expect(peaksOf({ bitrate: 900, height: 500, width: 1000 })[0]).toBe(900)
    expect(peaksOf({ peakBitrate: 2500 })[0]).toBe(2500)
  })

  it('refuses each entry the boundary cannot state with a TypeError naming its member, warning nothing, a UUID that is no UUID ahead of every other', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const a = 'a1b2c3d4-0000-4000-8000-000000000001'
    const unencodable = tiersWith(tiers => tiers.map(tier => ({ ...tier, frameRate: 300 })))
    const cases: [CameraVideoSensor[], string][] = [
      [
        [
          { ...SENSOR_A, tiers: undefined as unknown as CameraVideoTier[] },
        ],
        `The tiers of the video sensor "${a}" are missing or empty, but each sensor takes at least one.`,
      ],
      [
        [
          { ...SENSOR_A, tiers: [] },
        ],
        `The tiers of the video sensor "${a}" are missing or empty, but each sensor takes at least one.`,
      ],
      [
        [
          tiersWith(tiers => [
            ...tiers,
            { ...tiers[0] },
          ]),
        ],
        `The video sensor "${a}" has two tiers with the id 1.`,
      ],
      [
        [
          tiersWith(tiers => tiers.map(tier => ({ ...tier, peakBitrate: tier.bitrate - 100 }))),
        ],
        `The peakBitrate of the tier 1 of the video sensor "${a}", 1600 kbps, is below its bitrate of 1700 kbps.`,
      ],
      [
        [
          { ...SENSOR_A, motionZones: 'zones' as unknown as CameraVideoSensor['motionZones'] },
        ],
        `The motionZones of the video sensor "${a}" is not a function.`,
      ],
      [
        [
          tiersWith(tiers => tiers.map(tier => ({ ...tier, keepRunning: 'yes' as unknown as boolean }))),
        ],
        `The keepRunning of the tier 1 of the video sensor "${a}" is not a boolean.`,
      ],
      [
        [
          { ...SENSOR_A, audio: undefined as unknown as CameraVideoSensor['audio'] },
        ],
        `The video sensor "${a}" has no audio, which each sensor states with its bitrate.`,
      ],
      [
        [
          { ...SENSOR_A, audio: {} as CameraVideoSensor['audio'] },
        ],
        `The audio of the video sensor "${a}" has no bitrate, which each sensor's audio states.`,
      ],
      [
        [
          sourced(SENSOR_A, 'every' as unknown as CameraVideoSensor['audio']['source']),
        ],
        `The audio of the video sensor "${a}" takes a source of 'shared' or 'tier', but every is neither.`,
      ],
      [
        [
          { ...SENSOR_A, dimensions: undefined as unknown as CameraVideoSensor['dimensions'] },
        ],
        `The video sensor "${a}" has no dimensions, which each sensor states with its width and height.`,
      ],
      [
        [
          { ...SENSOR_A, dimensions: null as unknown as CameraVideoSensor['dimensions'] },
        ],
        `The video sensor "${a}" has no dimensions, which each sensor states with its width and height.`,
      ],
      [
        [
          tiersWith(tiers => [null as unknown as CameraVideoTier, ...tiers]),
        ],
        `The tiers of the video sensor "${a}" hold an entry at index 0 that is not an object.`,
      ],
      [
        [
          tiersWith(tiers => [
            tiers[0],
            7 as unknown as CameraVideoTier,
            ...tiers.slice(1),
          ]),
        ],
        `The tiers of the video sensor "${a}" hold an entry at index 1 that is not an object.`,
      ],
      [
        [unencodable],
        `The video sensor "${a}" has tiers the stream tier codec cannot encode.`,
      ],
      [
        [
          { ...SENSOR_A, tiers: [] },
          { ...SENSOR_B, uuid: undefined as unknown as string },
        ],
        'The video sensor at index 1 has the sensor UUID "undefined", which is not a UUID.',
      ],
    ]

    for (const [sensors, sentence] of cases) {
      expect(() => new CameraController(withCapabilities(sensors))).toThrow(new TypeError(sentence))
    }

    expect(() => new CameraController(withCapabilities([unencodable]))).toThrow(expect.objectContaining({
      cause: expect.any(RangeError),
    }))
    expect(warn).not.toHaveBeenCalled()
  })

  it('reads nothing of a recorded member a JavaScript plugin gives its tiers, two marked true and one marked 1, and records every tier of the first sensor '
    + 'by default', () => {
    // An untyped caller can still write the member on its tiers, none of them the first sensor's best.
    const marked = (sensor: CameraVideoSensor, marks: Record<number, unknown>): CameraVideoSensor => ({
      ...sensor,
      tiers: sensor.tiers.map(tier => (tier.id in marks)
        ? { ...tier, recorded: marks[tier.id] } as CameraVideoTier
        : tier),
    })
    const sensors = [
      marked(SENSOR_A, { 2: true, 3: true }),
      marked(SENSOR_B, { 1: 1 }),
    ]

    const { recorded, tierSets } = validateVideoSensors(sensors, idleStreaming(), false)

    expect(() => new CameraController(withCapabilities(sensors))).not.toThrow()
    expect(recorded).toEqual({
      ...supplied(0, [
        [1, 0],
        [2, 0],
        [3, 0],
      ]),
      sensorUUID: SENSOR_A.uuid,
      served: 1,
      tierIds: [1, 2, 3],
    })
    expect(tierSets.map(({ tiers }) => Array.from(tiers.values(), entry => entry.recorded))).toEqual([
      [true, true, true],
      [false, false, false],
    ])
  })

  it('settles every tier of the recorded sensor in the sensor\'s order where the option names none, and the tiers it names in the plugin\'s order, the '
    + 'served tier the best of them and never the first named', () => {
    // The second sensor advertises its tiers smallest first, which means its best tier, tier 3, is the last in its order.
    const sensors = [SENSOR_A, SMALLEST_FIRST]
    const settled = (recording?: CameraBufferRecordingOptions): unknown => validateVideoSensors(sensors, idleStreaming(), false, recording).recorded

    expect([
      settled(),
      settled({
        tiers: [
          { id: 3 },
          { id: 1 },
        ],
      }),
      settled({ sensorUUID: SMALLEST_FIRST.uuid }),
      settled({
        sensorUUID: SMALLEST_FIRST.uuid,
        tiers: [
          { id: 1 },
          { id: 2 },
        ],
      }),
    ]).toEqual([
      {
        ...supplied(0, [
          [1, 0],
          [2, 0],
          [3, 0],
        ]),
        sensorUUID: SENSOR_A.uuid,
        served: 1,
        tierIds: [1, 2, 3],
      },
      {
        ...supplied(0, [
          [3, 0],
          [1, 0],
        ]),
        sensorUUID: SENSOR_A.uuid,
        served: 1,
        tierIds: [3, 1],
      },
      {
        ...supplied(0, [
          [1, 0],
          [2, 0],
          [3, 0],
        ]),
        sensorUUID: SMALLEST_FIRST.uuid,
        served: 3,
        tierIds: [1, 2, 3],
      },
      {
        ...supplied(0, [
          [1, 0],
          [2, 0],
        ]),
        sensorUUID: SMALLEST_FIRST.uuid,
        served: 2,
        tierIds: [1, 2],
      },
    ])
  })

  it('settles the served tier the best buffered tier the camera records, a better tier it records on demand passed over, and the best tier it records '
    + 'where every one is on demand, a shared sound following the served tier', () => {
    // The served tier and the sound tier the boundary settles for a camera of the first sensor, its sound shared, recording as given.
    const servedOf = (recording: CameraBufferRecordingOptions): [number, number] => {
      const { recorded, tierSets } = validateVideoSensors([
        sourced(SENSOR_A, 'shared'),
      ], idleStreaming(), false, recording)

      return [recorded!.served, tierSets[0].soundTierId]
    }

    expect([
      servedOf({
        prebuffer: true,
        tiers: [
          { id: 1, onDemand: true },
          { id: 2 },
          { id: 3 },
        ],
      }),
      servedOf({
        prebuffer: 2000,
        tiers: [
          { id: 3 },
          { id: 1, onDemand: true },
        ],
      }),
      servedOf({
        prebuffer: true,
        tiers: [
          { id: 1, onDemand: true },
          { id: 2, onDemand: true },
          { id: 3, onDemand: true },
        ],
      }),
      servedOf({
        tiers: [
          { id: 3 },
          { id: 2 },
        ],
      }),
    ]).toEqual([
      [2, 2],
      [3, 3],
      [1, 1],
      [2, 2],
    ])
  })

  it('marks recorded true on the settled entry of every tier the camera records and false on every other, every tier of the first sensor by default and '
    + 'the tier its option names alone', () => {
    const marks = (recording?: CameraBufferRecordingOptions): boolean[][] => validateVideoSensors([SENSOR_A, SENSOR_B], idleStreaming(), false, recording)
      .tierSets
      .map(({ tiers }) => Array.from(tiers.values(), ({ recorded }) => recorded))

    expect([
      marks(),
      marks({
        tiers: [
          { id: 2 },
        ],
      }),
      marks({
        sensorUUID: SENSOR_B.uuid,
        tiers: [
          { id: 3 },
          { id: 1 },
        ],
      }),
    ]).toEqual([
      [
        [true, true, true],
        [false, false, false],
      ],
      [
        [false, true, false],
        [false, false, false],
      ],
      [
        [false, false, false],
        [true, false, true],
      ],
    ])
  })

  it('settles no recorded tier for a recording option of false, every tier\'s recorded mark false, and refuses true as an option that is not an object', () => {
    const { recorded, tierSets } = validateVideoSensors([SENSOR_A, SENSOR_B], idleStreaming(), false, false)

    expect(recorded).toBeUndefined()
    expect(tierSets.map(({ tiers }) => Array.from(tiers.values(), entry => entry.recorded))).toEqual([
      [false, false, false],
      [false, false, false],
    ])
    // @ts-expect-error The types refuse a recording option of true, which an untyped caller can still give.
    expect(() => validateVideoSensors([SENSOR_A], idleStreaming(), false, true)).toThrow(new TypeError(
      'The recording option of the camera capabilities block is not an object.',
    ))
  })

  it.each(SOUND_CASES)('settles on its tier set the source and the sound tier of a sensor that $name', ({ audioSource, read, recording, sensors, soundTierId }) => {
    const { tierSets } = validateVideoSensors(sensors, idleStreaming(), false, recording)

    expect({ audioSource: tierSets[read].audioSource, soundTierId: tierSets[read].soundTierId }).toEqual({ audioSource, soundTierId })
  })

  it.each(SOUND_CASES)('freezes on each settled entry of a sensor that $name whether its stream must carry the sensor\'s sound', ({
    read,
    recording,
    sensors,
    sounding,
  }) => {
    const { tiers } = validateVideoSensors(sensors, idleStreaming(), false, recording).tierSets[read]
    const entries = Array.from(tiers.values(), entry => ({
      frozen: Object.isFrozen(entry),
      sound: entry.sound,
      tierId: entry.id,
    }))

    expect(entries).toEqual(Array.from(tiers.keys(), tierId => ({
      frozen: true,
      sound: sounding.includes(tierId),
      tierId,
    })))
  })

  it('writes a debug line and no warning for fewer than three video tiers, and throws it under strict', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    expect(minimumOutcome(lines, tiersWith(tiers => tiers.slice(0, 2))))
      .toEqual(minimum('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers 2 video stream tiers, but the specification requires at least three.'))
  })

  it('names a single video tier in the singular in its minimum', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    expect(minimumOutcome(lines, tiersWith(tiers => tiers.slice(0, 1))))
      .toEqual(minimum('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers 1 video stream tier, but the specification requires at least three.'))
  })

  it('publishes a minimum as a below-minimum debug event carrying no accessory UUID, since the camera holds no accessory while it is built', () => {
    const events = captureDebugEvents('HAP-NodeJS:Camera:Controller')
    const sensor = tiersWith(tiers => tiers.slice(0, 2))

    expect(() => new CameraController(withCapabilities([sensor]))).not.toThrow()
    expect(events).toStrictEqual([
      {
        kind: 'below-minimum',
        sentence: 'The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers 2 video stream tiers, but the specification requires at least three.',
      },
    ])
  })

  it('writes a debug line and no warning for an opus audio tier at a packet time of 40 ms as one not at 48 kHz with a 20 ms packet time and one channel, '
    + 'and throws it under strict', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    expect(minimumOutcome(lines, {
      ...SENSOR_A,
      audio: { bitrate: 24, packetTime: 40 },
    })).toEqual(minimum(`The audio stream tier 1 of the video sensor "${SENSOR_A.uuid}" is not at 48 kHz with a 20 ms packet time and one channel.`))
  })

  it('writes a debug line and no warning for a highest tier without both a 4K and a 2K tier, and throws it under strict', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    expect(minimumOutcome(lines, tiersWith(tiers => [
      {
        bitrate: 4500,
        frameRate: 30,
        height: 2160,
        id: 4,
        quality: CameraVideoQuality.HIGHEST,
        width: 3840,
      },
      ...tiers,
    ]))).toEqual(minimum('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers a Highest video stream tier without both a 4K and a 2K tier.'))
  })

  it('writes a debug line and no warning for a video tier above its resolution\'s maximum bitrate, and throws it under strict', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    expect(minimumOutcome(lines, tiersWith(tiers => tiers.map(tier => tier.id === 1
      ? { ...tier, bitrate: 1900 }
      : tier))))
      .toEqual(minimum(`The video stream tier 1 of the video sensor "${SENSOR_A.uuid}" targets 1900 kbps, above the specification's maximum of 1800 kbps.`))
  })

  it('refuses a maxSessions that is not a positive integer whatever the switch', () => {
    for (const maxSessions of [0, 2.5, Number.NaN]) {
      const construct = (strict?: boolean): CameraController => new CameraController(withCapabilities([SENSOR_A], {
        ...idleStreaming(),
        maxSessions,
      }, strict))

      expect(() => construct()).toThrow(new TypeError(`The multi-tier streaming takes a maxSessions that is a positive integer, but ${maxSessions} is not one.`))
      expect(() => construct(true)).toThrow(TypeError)
    }
  })

  it('writes a debug line and no warning for a maxSessions below five, and throws it under strict, and does neither at five or by default', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')
    const neither = { debug: [], strict: undefined, warnings: [] }

    expect(minimumOutcome(lines, SENSOR_A, {
      ...idleStreaming(),
      maxSessions: 5,
    })).toEqual(neither)
    expect(minimumOutcome(lines, SENSOR_A)).toEqual(neither)
    expect(minimumOutcome(lines, SENSOR_A, {
      ...idleStreaming(),
      maxSessions: 4,
    }))
      .toEqual(minimum('The multi-tier streaming holds at most 4 sessions per video sensor, but the specification requires at least five.'))
  })

  it('names a maxSessions of one in the singular in its minimum', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    expect(minimumOutcome(lines, SENSOR_A, {
      ...idleStreaming(),
      maxSessions: 1,
    }))
      .toEqual(minimum('The multi-tier streaming holds at most 1 session per video sensor, but the specification requires at least five.'))
  })

  it('reads the minimums once every refusal has passed, which is why a camera below one with a bad prebuffer throws the prebuffer\'s refusal, under strict too, '
    + 'and writes no minimum', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const construct = (strict: boolean, prebuffer: number | null = -1) => (): CameraController => new CameraController(capabilitiesCameraOptions({
      // An untyped caller alone can state a prebuffer of null.
      recording: { prebuffer: prebuffer as number },
      streaming: idleStreaming(),
      strict,
      videoSensors: [
        tiersWith(tiers => tiers.slice(0, 2)),
      ],
    }))
    const refusal = new TypeError('The prebuffer of the camera capabilities block\'s recording option, -1, is neither a boolean nor a whole number of '
      + 'milliseconds from 0 to 30000.')
    const nullRefusal = new TypeError('The prebuffer of the camera capabilities block\'s recording option, null, is neither a boolean nor a whole number of '
      + 'milliseconds from 0 to 30000.')

    expect(construct(false)).toThrow(refusal)
    expect(construct(true)).toThrow(refusal)
    expect(construct(false, null)).toThrow(nullRefusal)
    expect(construct(true, null)).toThrow(nullRefusal)
    expect(lines).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it('throws the registry\'s sentence before validating the streaming options', () => {
    const construct = (): CameraController => new CameraController(withCapabilities([
      { ...SENSOR_A, tiers: [] },
      videoSensor('front door'),
    ]))

    expect(construct).toThrow(TypeError)
    expect(construct).toThrow('The video sensor at index 1 has the sensor UUID "front door", which is not a UUID.')
  })

  it('validates the streaming options from the doorbell constructor', () => {
    const construct = (): DoorbellController => new DoorbellController(withCapabilities([]))

    expect(construct).toThrow(TypeError)
    expect(construct).toThrow('The camera capabilities block lists no video sensors, but it needs at least one.')
  })
})
