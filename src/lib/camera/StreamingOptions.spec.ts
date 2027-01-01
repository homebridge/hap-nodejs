import type { CameraBufferRecordingOptions, CameraCapabilitiesOptions, CameraControllerOptions } from '../controller/index.js'
import type { CameraTierUse, CameraVideoSensor, CameraVideoTier, CameraVideoTierOptions, MultiTierStreamingOptions } from './StreamingOptions.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { afterEach, describe, it, mock } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { callArguments } from '../../test-utils/callArguments.js'
import {
  capabilitiesCameraOptions,
  idleStreaming,
  keptRunning,
  recordedAlone,
  recordingUses,
  savedMapOf,
  videoSensor,
} from '../../test-utils/cameraFixtures.js'
import { captureDebug, captureDebugEvents } from '../../test-utils/engineDebug.js'
import { titleValue } from '../../test-utils/runner/titleValue.js'
import { thrownBy } from '../../test-utils/thrownBy.js'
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

// What the stream tier codec throws at a frame rate of 300, which is Node's own error for a number past the one byte the codec writes it in. It is taken from
// Node, because a release of Node may word it another way.
const PAST_ONE_BYTE = thrownBy(() => Buffer.alloc(1).writeUInt8(300)) as Error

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

// The first sensor stating the uses of a camera that records the tiers given by their identifiers, each other tier viewed alone, those listed as on
// demand stating recordOnDemand.
function recordingOf(tierIds: readonly number[], onDemand: readonly number[] = []): CameraVideoSensor {
  return {
    ...SENSOR_A,
    tiers: recordingUses(tierIds, onDemand),
  }
}

/* The first sensor of the form's own example: tier 1, High, viewed alone, tiers 2 and 3 viewed and recorded, tier 3 on demand, and a 4K High tier 4
 * recorded alone, which a camera that buffers serves from, its sound under 'tier' taken from tier 1, the best tier a viewer is offered. Tier 4 on demand
 * where the row says, which serves from tier 2.
 */
function formExample(onDemand = false): CameraVideoSensor {
  return {
    ...SENSOR_A,
    tiers: [
      ...recordingUses([2, 3], [3]),
      recordedAlone(onDemand),
    ],
  }
}

// The first sensor with each tier offered to viewers alone and a 4K tier 4 recorded alone, the camera's one recorded tier.
const RECORDED_ALONE_ONLY: CameraVideoSensor = {
  ...SENSOR_A,
  tiers: [
    ...recordingUses([]),
    recordedAlone(),
  ],
}

// A sensor whose tiers given by their identifiers state the use given, each such tier its encoding and its use alone, and whose every other tier is as it is.
function withUses(sensor: CameraVideoSensor, uses: Readonly<Record<number, CameraTierUse>>): CameraVideoSensor {
  return {
    ...sensor,
    tiers: sensor.tiers.map(({ bitrate, frameRate, height, id, quality, width }, index) => (id in uses)
      ? {
          bitrate,
          frameRate,
          height,
          id,
          quality,
          use: uses[id],
          width,
        }
      : sensor.tiers[index]),
  }
}

// A sensor every one of whose tiers states the use 'view', which a camera that records views alone.
function viewedAlone(sensor: CameraVideoSensor): CameraVideoSensor {
  return withUses(sensor, Object.fromEntries(sensor.tiers.map(({ id }) => [id, 'view'])))
}

// The first sensor's tiers as their encodings alone, on which a row states a member a tier's use refuses, as an untyped caller can.
const ENCODINGS = SENSOR_A.tiers.map(({ bitrate, frameRate, height, id, quality, width }) => ({
  bitrate,
  frameRate,
  height,
  id,
  quality,
  width,
}))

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

/* The cases of a sensor's sound, each named short enough to print whole in a title: the sensors a camera states, each tier stating its use or following
 * the camera, the recording option, if any, the one whose tier set a row reads, by its index, the source and the sound tier the options boundary settles
 * on that set, and the tiers whose settled entry reads that their stream must carry the sensor's sound. A lesser tier is one that is not its sensor's
 * best. The case of a sensor that is not the recorded sensor records the first sensor's tier 2, which means the second sensor's best tier is neither its
 * first nor the one whose identifier the served tier carries.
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
    sensors: [
      sourced(recordingOf([2]), 'shared'),
    ],
    soundTierId: 2,
    sounding: [2],
  },
  {
    audioSource: 'shared',
    name: 'is shared and not the recorded sensor',
    read: 1,
    sensors: [
      recordingOf([2]),
      sourced(viewedAlone(SMALLEST_FIRST), 'shared'),
    ],
    soundTierId: 3,
    sounding: [3],
  },
  {
    audioSource: 'shared',
    name: 'is shared and recorded on two lesser tiers',
    read: 0,
    sensors: [
      sourced(recordingOf([2, 3]), 'shared'),
    ],
    soundTierId: 2,
    sounding: [2],
  },
  {
    audioSource: 'shared',
    name: 'is shared and served from a tier no viewer is offered',
    read: 0,
    recording: { prebuffer: true },
    sensors: [
      sourced(formExample(), 'shared'),
    ],
    soundTierId: 4,
    sounding: [4],
  },
  {
    audioSource: 'shared',
    name: 'is shared and records a tier no viewer is offered alone',
    read: 0,
    sensors: [
      sourced(RECORDED_ALONE_ONLY, 'shared'),
    ],
    soundTierId: 4,
    sounding: [4],
  },
  {
    audioSource: 'shared',
    name: 'is shared, a tier alone on demand',
    read: 0,
    recording: { prebuffer: true },
    sensors: [
      sourced(formExample(true), 'shared'),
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
    sensors: [
      sourced(recordingOf([2]), 'tier'),
    ],
    soundTierId: 1,
    sounding: [1, 2, 3],
  },
  {
    audioSource: 'tier',
    name: 'states \'tier\' and is served from a better tier no viewer is offered',
    read: 0,
    recording: { prebuffer: true },
    sensors: [
      formExample(),
    ],
    soundTierId: 1,
    sounding: [1, 2, 3, 4],
  },
  {
    audioSource: 'tier',
    name: 'states \'tier\' and records on demand a tier no viewer is offered',
    read: 0,
    recording: { prebuffer: true },
    sensors: [
      formExample(true),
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
  const warn = mock.method(console, 'warn', () => undefined)
  const written = lines.length
  const construct = (strict?: boolean): CameraController => new CameraController(withCapabilities([sensor], streaming, strict))

  construct()

  const thrown = thrownBy(() => construct(true))
  const warnings = callArguments(warn)

  warn.mock.restore()

  return {
    debug: lines.slice(written),
    strict: thrown,
    warnings,
  }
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
  mock.reset()
})

describe('multi-tier streaming options', () => {
  it('constructs a camera with the fixture streaming and warns nothing', () => {
    const warn = mock.method(console, 'warn', () => undefined)

    assert.doesNotThrow(() => new CameraController(withCapabilities([SENSOR_A, SENSOR_B])))
    assert.equal(warn.mock.callCount(), 0)
  })

  it('refuses a block without video sensors', () => {
    const construct = (): CameraController => new CameraController(withCapabilities([]))

    assert.throws(construct, TypeError)
    assert.throws(construct, (error: Error) => error.message.includes('The camera capabilities block lists no video sensors, but it needs at least one.'))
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
      assert.throws(construct(members), (thrown: unknown) => isDeepStrictEqual(thrown, videoSensors))
    }

    for (const members of [
      { streaming: undefined },
      { streaming: null },
      {
        streaming: 5,
        videoSensors: [null],
      },
    ]) {
      assert.throws(construct(members), (thrown: unknown) => isDeepStrictEqual(thrown, streaming))
    }

    for (const delegate of [
      undefined,
      {},
      { tierDemandStarted: 'start' },
    ]) {
      assert.throws(construct({
        streaming: { delegate },
      }), (thrown: unknown) => isDeepStrictEqual(thrown, tierDemandStarted))
    }

    assert.throws(construct({
      streaming: { delegate: {} },
      videoSensors: [null],
    }), (thrown: unknown) => isDeepStrictEqual(thrown, tierDemandStarted))
    assert.throws(construct({
      videoSensors: [null],
    }), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError('The video sensor at index 0 is not an object.')))
    assert.throws(construct({
      videoSensors: [SENSOR_A, 7],
    }), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError('The video sensor at index 1 is not an object.')))
    assert.throws(construct({
      videoSensors: [
        { ...SENSOR_A, uuid: 'not a UUID' },
        null,
      ],
    }), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError('The video sensor at index 1 is not an object.')))
  })

  it('refuses two video tiers sharing an identifier', () => {
    const sensor = tiersWith(tiers => tiers.map(tier => ({
      ...tier,
      id: Math.min(tier.id, 2),
    })))
    const construct = (): CameraController => new CameraController(withCapabilities([sensor]))

    assert.throws(construct, TypeError)
    assert.throws(construct, (error: Error) => error.message.includes('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" has two tiers with the id 2.'))
  })

  it('refuses a video sensor whose intent is not a sensor intent, and accepts it once its intent is one', () => {
    const construct = (intent: CameraSensorIntent): CameraController => new CameraController(withCapabilities([
      { ...SENSOR_A, intent },
    ]))

    assert.throws(() => construct(7 as CameraSensorIntent), (thrown: unknown) => isDeepStrictEqual(
      thrown,
      new TypeError('The intent of the video sensor "a1b2c3d4-0000-4000-8000-000000000001", 7, is not a sensor intent.'),
    ))

    for (const intent of Object.values(CameraSensorIntent)) {
      assert.doesNotThrow(() => construct(intent))
    }
  })

  it('refuses a video tier whose quality is not a video quality, and accepts it once its quality is one', () => {
    const construct = (quality: CameraVideoQuality): CameraController => new CameraController(withCapabilities([
      tiersWith(tiers => tiers.map(tier => tier.id === 2
        ? { ...tier, quality }
        : tier)),
    ]))

    assert.throws(() => construct(7 as CameraVideoQuality), (thrown: unknown) => isDeepStrictEqual(
      thrown,
      new TypeError('The quality of the tier 2 of the video sensor "a1b2c3d4-0000-4000-8000-000000000001", 7, is not a video quality.'),
    ))
    assert.doesNotThrow(() => construct(CameraVideoQuality.MEDIUM))
  })

  it('refuses stream tiers the stream tier codec cannot encode, carrying the codec\'s error', () => {
    const sensor = tiersWith(tiers => tiers.map(tier => ({
      ...tier,
      frameRate: 300,
    })))
    const construct = (): CameraController => new CameraController(withCapabilities([sensor]))

    assert.throws(construct, TypeError)
    assert.throws(
      construct,
      (error: Error) => error.message.includes('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" has tiers the stream tier codec cannot encode.'),
    )
    assert.throws(construct, (error: Error) => error.cause instanceof RangeError)
  })

  it('refuses a tier whose use is \'record\' the stream tier codec cannot encode on a camera that records nothing, as it refuses any tier', () => {
    const sensor: CameraVideoSensor = {
      ...SENSOR_A,
      tiers: [
        ...SENSOR_A.tiers,
        {
          ...recordedAlone(),
          frameRate: 300,
        },
      ],
    }
    const construct = (): ReturnType<typeof validateVideoSensors> => validateVideoSensors([sensor], idleStreaming(), false, false)

    assert.throws(construct, (thrown: unknown) => isDeepStrictEqual(
      thrown,
      new TypeError('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" has tiers the stream tier codec cannot encode.', { cause: PAST_ONE_BYTE }),
    ))
    assert.throws(construct, (error: Error) => error.cause instanceof RangeError)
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
    mock.method(console, 'warn', () => undefined)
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

    assert.deepEqual(capabilitiesOf(camera), {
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

      assert.deepEqual(decodeSupportedVideoStreamTiers(service.getCharacteristic(Characteristic.SupportedVideoStreamTiers).value as string), {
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
      assert.deepEqual(decodeSupportedAudioStreamTiers(service.getCharacteristic(Characteristic.SupportedAudioStreamTiers).value as string), {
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

  it('advertises a capability and a stream tier for each tier a viewer is offered, in the sensor\'s order, and none for a tier whose use is \'record\'', () => {
    mock.method(console, 'warn', () => undefined)
    const sensor = formExample()
    const camera = new CameraController(withCapabilities([sensor]))
    const service = savedMapOf(camera)[MultiTierStreamManagement.serviceKey(sensor.uuid)]!
    const offered = [1, 2, 3]

    assert.deepEqual(
      capabilitiesOf(camera).cameraSensors[0].videoStreamCapabilities.map(({ identifier }) => identifier),
      offered.map(id => uuid.generate(`${sensor.uuid}:${id}`)),
    )
    assert.deepEqual(decodeSupportedVideoStreamTiers(service.getCharacteristic(Characteristic.SupportedVideoStreamTiers).value as string).tiers
      .map(({ identifier }) => identifier), offered)
  })

  it('advertises each tier\'s peak as given, or as its class\'s maximum where its bitrate is at or under it, or as its bitrate otherwise', () => {
    mock.method(console, 'warn', () => undefined)
    const peaksOf = (change: Partial<CameraVideoTierOptions>): number[] => {
      const sensor = tiersWith(tiers => tiers.map(candidate => candidate.id === 1
        ? {
            ...candidate,
            ...change,
          } as CameraVideoTier
        : candidate))

      return capabilitiesOf(new CameraController(withCapabilities([sensor]))).cameraSensors[0].videoStreamCapabilities.map(({ peakBitRate }) => peakBitRate)
    }

    assert.equal(peaksOf({})[0], 1800)
    assert.equal(peaksOf({ bitrate: 2000 })[0], 2000)
    assert.equal(peaksOf({ bitrate: 900, height: 500, width: 1000 })[0], 900)
    assert.equal(peaksOf({ peakBitrate: 2500 })[0], 2500)
  })

  it('refuses each entry the boundary cannot state with a TypeError naming its member, warning nothing, a UUID that is no UUID ahead of every other', () => {
    const warn = mock.method(console, 'warn', () => undefined)
    const a = 'a1b2c3d4-0000-4000-8000-000000000001'
    const unencodable = tiersWith(tiers => tiers.map(tier => ({ ...tier, frameRate: 300 })))
    const cases: [CameraVideoSensor[], string, Error?][] = [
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
          tiersWith(tiers => tiers.map(tier => keptRunning(tier, 'yes' as unknown as boolean))),
        ],
        `The keepRunning of the tier 1 of the video sensor "${a}" is not a boolean.`,
      ],
      [
        [
          {
            ...SENSOR_A,
            tiers: [
              { ...ENCODINGS[0], use: 'all' as unknown as CameraTierUse },
              ...ENCODINGS.slice(1),
            ],
          },
        ],
        `The use of the tier 1 of the video sensor "${a}", all, is not 'view', 'record' or 'both'.`,
      ],
      [
        [
          {
            ...SENSOR_A,
            tiers: [
              { ...ENCODINGS[0], recordOnDemand: 'yes' as unknown as boolean },
              ...ENCODINGS.slice(1),
            ],
          },
        ],
        `The recordOnDemand of the tier 1 of the video sensor "${a}" is not a boolean.`,
      ],
      [
        [
          {
            ...SENSOR_A,
            tiers: [
              // @ts-expect-error The types refuse a keepRunning on a tier whose use is 'record', which an untyped caller can still give.
              { ...ENCODINGS[0], keepRunning: false, use: 'record' },
              ...ENCODINGS.slice(1),
            ],
          },
        ],
        `The tier 1 of the video sensor "${a}" takes no keepRunning, since its use is 'record' and no viewer takes it: a prebuffer keeps a recorded tier `
        + 'running.',
      ],
      [
        [
          {
            ...SENSOR_A,
            tiers: [
              // @ts-expect-error The types refuse a recordOnDemand on a tier whose use is 'view', which an untyped caller can still give.
              { ...ENCODINGS[0], recordOnDemand: false, use: 'view' },
              ...ENCODINGS.slice(1),
            ],
          },
        ],
        `The tier 1 of the video sensor "${a}" takes no recordOnDemand, since its use is 'view' and the camera does not record it.`,
      ],
      [
        [
          withUses(SENSOR_A, { 1: 'record', 2: 'record', 3: 'record' }),
        ],
        `The video sensor "${a}" offers a viewer no tier, since the use of each of its tiers is 'record', but each sensor offers at least one.`,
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
        PAST_ONE_BYTE,
      ],
      [
        [
          { ...SENSOR_A, tiers: [] },
          { ...SENSOR_B, uuid: undefined as unknown as string },
        ],
        'The video sensor at index 1 has the sensor UUID "undefined", which is not a UUID.',
      ],
    ]

    for (const [sensors, sentence, cause] of cases) {
      assert.throws(
        () => new CameraController(withCapabilities(sensors)),
        (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(sentence, cause && { cause })),
      )
    }

    assert.throws(() => new CameraController(withCapabilities([unencodable])), (error: Error) => error.cause instanceof RangeError)
    assert.equal(warn.mock.callCount(), 0)
  })

  it('reads nothing of a recorded member a JavaScript plugin gives its tiers, two marked true and one marked 1, and records every tier of a sensor that '
    + 'states no use, settling the use \'both\' on each of them and \'view\' on every other', () => {
    // An untyped caller can still write the member on its tiers, none of them the first sensor's best.
    const marked = (sensor: CameraVideoSensor, marks: Record<number, unknown>): CameraVideoSensor => ({
      ...sensor,
      tiers: sensor.tiers.map(tier => (tier.id in marks)
        ? { ...tier, recorded: marks[tier.id] } as unknown as CameraVideoTier
        : tier),
    })
    const sensors = [
      marked(SENSOR_A, { 2: true, 3: true }),
      marked(viewedAlone(SENSOR_B), { 1: 1 }),
    ]

    const { recorded, tierSets } = validateVideoSensors(sensors, idleStreaming(), false)

    assert.doesNotThrow(() => new CameraController(withCapabilities(sensors)))
    assert.deepEqual(recorded, [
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
    ])
    assert.deepEqual(tierSets.map(({ tiers }) => Array.from(tiers.values(), ({ recordOnDemand, use }) => [use, recordOnDemand])), [
      [
        ['both', true],
        ['both', true],
        ['both', true],
      ],
      [
        ['view', false],
        ['view', false],
        ['view', false],
      ],
    ])
  })

  it('settles each tier of the recorded sensor whose use is \'both\' or \'record\' in the sensor\'s order, every tier where none states one, the served '
    + 'tier the best of them and never the first in that order', () => {
    // The second sensor advertises its tiers smallest first, which means its best tier, tier 3, is the last in its order.
    const settled = (sensors: CameraVideoSensor[], recording?: CameraBufferRecordingOptions): unknown => validateVideoSensors(sensors, idleStreaming(), false,
      recording).recorded

    assert.deepEqual([
      settled([
        SENSOR_A,
        viewedAlone(SMALLEST_FIRST),
      ]),
      settled([
        withUses(SENSOR_A, { 2: 'view' }),
        viewedAlone(SMALLEST_FIRST),
      ]),
      settled([
        viewedAlone(SENSOR_A),
        SMALLEST_FIRST,
      ]),
      settled([
        viewedAlone(SENSOR_A),
        withUses(SMALLEST_FIRST, { 3: 'view' }),
      ]),
    ], [
      [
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
      ],
      [
        {
          ...supplied(0, [
            [1, 0],
            [3, 0],
          ]),
          sensorUUID: SENSOR_A.uuid,
          served: 1,
          tierIds: [1, 3],
        },
      ],
      [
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
      ],
      [
        {
          ...supplied(0, [
            [1, 0],
            [2, 0],
          ]),
          sensorUUID: SMALLEST_FIRST.uuid,
          served: 2,
          tierIds: [1, 2],
        },
      ],
    ])
  })

  it('settles the served tier the best buffered tier the camera records, a better tier it records on demand passed over, and the best tier it records '
    + 'where every one is on demand, a shared sound following the served tier', () => {
    // The served tier and the sound tier the boundary settles for a camera of the first sensor, its sound shared, recording the tiers given, those listed
    // as on demand stating recordOnDemand, at the prebuffer given.
    const servedOf = (tierIds: readonly number[], onDemand: readonly number[], prebuffer?: boolean | number): [number, number] => {
      const { recorded, tierSets } = validateVideoSensors([
        sourced(recordingOf(tierIds, onDemand), 'shared'),
      ], idleStreaming(), false, { prebuffer })

      return [recorded[0].served, tierSets[0].soundTierId]
    }

    assert.deepEqual([
      servedOf([1, 2, 3], [1], true),
      servedOf([1, 3], [1], 2000),
      servedOf([1, 2, 3], [1, 2, 3], true),
      servedOf([2, 3], []),
    ], [
      [2, 2],
      [3, 3],
      [1, 1],
      [2, 2],
    ])
  })

  it('settles the use \'both\' on the entry of every tier the camera records and offers and \'view\' on every other, every tier of a sensor that '
    + 'states no use by default, and recordOnDemand true on a tier it records on demand alone', () => {
    const uses = (sensors: CameraVideoSensor[], recording?: CameraBufferRecordingOptions): [CameraTierUse, boolean][][] => validateVideoSensors(sensors,
      idleStreaming(), false, recording).tierSets.map(({ tiers }) => Array.from(tiers.values(), ({ recordOnDemand, use }) => [use, recordOnDemand]))

    assert.deepEqual([
      uses([
        SENSOR_A,
        viewedAlone(SENSOR_B),
      ], { prebuffer: true }),
      uses([
        recordingOf([2]),
        viewedAlone(SENSOR_B),
      ], { prebuffer: true }),
      uses([
        viewedAlone(SENSOR_A),
        withUses(SENSOR_B, { 2: 'view' }),
      ]),
      uses([
        recordingOf([1, 2], [2]),
        viewedAlone(SENSOR_B),
      ], { prebuffer: true }),
    ], [
      [
        [
          ['both', false],
          ['both', false],
          ['both', false],
        ],
        [
          ['view', false],
          ['view', false],
          ['view', false],
        ],
      ],
      [
        [
          ['view', false],
          ['both', false],
          ['view', false],
        ],
        [
          ['view', false],
          ['view', false],
          ['view', false],
        ],
      ],
      [
        [
          ['view', false],
          ['view', false],
          ['view', false],
        ],
        [
          ['both', true],
          ['view', false],
          ['both', true],
        ],
      ],
      [
        [
          ['both', false],
          ['both', true],
          ['view', false],
        ],
        [
          ['view', false],
          ['view', false],
          ['view', false],
        ],
      ],
    ])
  })

  it('serves the best buffered tier over every tier the camera records, offered or not, recording them in the sensor\'s order: the form\'s example from '
    + 'its 4K tier, no viewer offered it, its sound under \'tier\' from tier 1, from tier 2 where its 4K tier is on demand, and a camera recording that '
    + 'tier alone from it, a shared sound beside it', () => {
    const example = validateVideoSensors([
      formExample(),
    ], idleStreaming(), false, { prebuffer: true })
    const onDemand = validateVideoSensors([
      formExample(true),
    ], idleStreaming(), false, { prebuffer: true })
    const alone = validateVideoSensors([
      sourced(RECORDED_ALONE_ONLY, 'shared'),
    ], idleStreaming(), false)

    assert.deepEqual([example.recorded, example.tierSets[0].soundTierId], [
      [
        {
          ...supplied(5000, [
            [2, 5000],
            [3, 0],
            [4, 5000],
          ]),
          sensorUUID: SENSOR_A.uuid,
          served: 4,
          tierIds: [2, 3, 4],
        },
      ],
      1,
    ])
    assert.deepEqual(onDemand.recorded, [
      {
        ...supplied(5000, [
          [2, 5000],
          [3, 0],
          [4, 0],
        ]),
        sensorUUID: SENSOR_A.uuid,
        served: 2,
        tierIds: [2, 3, 4],
      },
    ])
    assert.deepEqual([alone.recorded, alone.tierSets[0].soundTierId], [
      [
        {
          ...supplied(0, [
            [4, 0],
          ]),
          sensorUUID: SENSOR_A.uuid,
          served: 4,
          tierIds: [4],
        },
      ],
      4,
    ])
  })

  it('reads each tier\'s use alone: the default written out on every tier records as no use does, and a use of \'view\' on one tier changes no other', () => {
    const settledOf = (sensors: CameraVideoSensor[]): ReturnType<typeof validateVideoSensors> => validateVideoSensors(sensors, idleStreaming(), false,
      { prebuffer: true })
    const unmarked = settledOf([
      SENSOR_A,
      viewedAlone(SENSOR_B),
    ])

    assert.deepEqual(settledOf([
      withUses(SENSOR_A, { 1: 'both', 2: 'both', 3: 'both' }),
      withUses(SENSOR_B, { 1: 'view', 2: 'view', 3: 'view' }),
    ]), unmarked)
    assert.deepEqual(settledOf([
      withUses(SENSOR_A, { 2: 'view' }),
      viewedAlone(SENSOR_B),
    ]).recorded[0].tierIds, [1, 3])
    assert.deepEqual(Array.from(settledOf([
      withUses(SENSOR_A, { 2: 'view' }),
      viewedAlone(SENSOR_B),
    ]).tierSets[0].tiers.values(), ({ use }) => use), ['both', 'view', 'both'])
  })

  it('records every sensor that has a tier whose use is \'both\' or \'record\', one entry each in the sensors\' order, a tier that states no use reading '
    + '\'both\' on every sensor, and views alone a sensor whose every tier reads \'view\', refusing it nothing', () => {
    const settledOf = (sensors: CameraVideoSensor[]): ReturnType<typeof validateVideoSensors> => validateVideoSensors(sensors, idleStreaming(), false,
      { prebuffer: true })
    const both = settledOf([SENSOR_A, SENSOR_B])
    const entry = (sensorUUID: string): unknown => ({
      ...supplied(5000, [
        [1, 5000],
        [2, 5000],
        [3, 5000],
      ]),
      sensorUUID,
      served: 1,
      tierIds: [1, 2, 3],
    })

    assert.deepEqual(both.recorded, [
      entry(SENSOR_A.uuid),
      entry(SENSOR_B.uuid),
    ])
    assert.deepEqual(both.tierSets.map(({ tiers }) => Array.from(tiers.values(), ({ use }) => use)), [
      ['both', 'both', 'both'],
      ['both', 'both', 'both'],
    ])
    assert.deepEqual(settledOf([
      viewedAlone(SENSOR_A),
      SENSOR_B,
    ]).recorded, [
      entry(SENSOR_B.uuid),
    ])
  })

  it('reads two recorded tiers of one quality within each sensor alone: a High tier recorded on each of two sensors records both, and a second High tier '
    + 'on the second sensor is refused naming that sensor', () => {
    const second = {
      ...SENSOR_B,
      tiers: [
        ...SENSOR_B.tiers,
        recordedAlone(),
      ],
    }

    assert.deepEqual(validateVideoSensors([SENSOR_A, SENSOR_B], idleStreaming(), false).recorded.map(({ tierIds }) => tierIds), [
      [1, 2, 3],
      [1, 2, 3],
    ])
    assert.throws(() => validateVideoSensors([SENSOR_A, second], idleStreaming(), false), (thrown: unknown) => isDeepStrictEqual(
      thrown,
      new TypeError(`The video sensor "${SENSOR_B.uuid}" records the `
        + 'tiers 1 and 4, which share the quality CameraVideoQuality.HIGH, but a camera records no two tiers of one quality: give the use \'view\' to a tier '
        + 'it need not record, or drop one.'),
    ))
  })

  it('takes a shared sound on each recorded sensor from that sensor\'s own served tier', () => {
    const { recorded, tierSets } = validateVideoSensors([
      sourced(recordingOf([2]), 'shared'),
      sourced({
        ...SENSOR_B,
        tiers: recordingUses([3]),
      }, 'shared'),
    ], idleStreaming(), false)

    assert.deepEqual([
      recorded.map(({ served }) => served),
      tierSets.map(({ soundTierId }) => soundTierId),
      tierSets.map(({ tiers }) => Array.from(tiers.values()).filter(({ sound }) => sound).map(({ id }) => id)),
    ], [
      [2, 3],
      [2, 3],
      [
        [2],
        [3],
      ],
    ])
  })

  it('settles no recorded tier for a recording option of false, the use of every tier \'view\', one stated \'both\' among them, a tier whose use is '
    + '\'record\' used for nothing and in no tier set, and refuses true as an option that is not an object', () => {
    const sensor: CameraVideoSensor = {
      ...withUses(SENSOR_A, { 1: 'both' }),
      tiers: [
        ...withUses(SENSOR_A, { 1: 'both' }).tiers,
        recordedAlone(),
      ],
    }
    const { configurations, recorded, tierSets, unused } = validateVideoSensors([sensor, SENSOR_B], idleStreaming(), false, false)

    assert.deepEqual(recorded, [])
    assert.deepEqual(tierSets.map(({ tiers }) => Array.from(tiers.values(), ({ recordOnDemand, use }) => [use, recordOnDemand])), [
      [
        ['view', false],
        ['view', false],
        ['view', false],
      ],
      [
        ['view', false],
        ['view', false],
        ['view', false],
      ],
    ])
    assert.deepEqual(tierSets.map(({ encodings, tiers, videoStreamTiers }) => [
      Array.from(tiers.keys()),
      Array.from(encodings.keys()),
      videoStreamTiers.tiers.map(({ identifier }) => identifier),
    ]), [
      [
        [1, 2, 3],
        [1, 2, 3],
        [1, 2, 3],
      ],
      [
        [1, 2, 3],
        [1, 2, 3],
        [1, 2, 3],
      ],
    ])
    assert.deepEqual(unused, [
      {
        sensorUUID: SENSOR_A.uuid,
        tierId: 4,
      },
    ])
    assert.deepEqual(configurations.map(({ videoStreamCapabilities }) => videoStreamCapabilities.length), [3, 3])
    // @ts-expect-error The types refuse a recording option of true, which an untyped caller can still give.
    assert.throws(() => validateVideoSensors([SENSOR_A], idleStreaming(), false, true), (thrown: unknown) => isDeepStrictEqual(
      thrown,
      new TypeError('The recording option of the camera capabilities block is not an object.'),
    ))
  })

  for (const { name, audioSource, read, recording, sensors, soundTierId } of SOUND_CASES) {
    it(`settles on its tier set the source and the sound tier of a sensor that ${titleValue(name)}`, () => {
      const { tierSets } = validateVideoSensors(sensors, idleStreaming(), false, recording)

      assert.deepEqual({ audioSource: tierSets[read].audioSource, soundTierId: tierSets[read].soundTierId }, { audioSource, soundTierId })
    })
  }

  for (const { name, read, recording, sensors, sounding } of SOUND_CASES) {
    it(`freezes on each settled entry of a sensor that ${titleValue(name)} whether its stream must carry the sensor's sound`, () => {
      const { tiers } = validateVideoSensors(sensors, idleStreaming(), false, recording).tierSets[read]
      const entries = Array.from(tiers.values(), entry => ({
        frozen: Object.isFrozen(entry),
        sound: entry.sound,
        tierId: entry.id,
      }))

      assert.deepEqual(entries, Array.from(tiers.keys(), tierId => ({
        frozen: true,
        sound: sounding.includes(tierId),
        tierId,
      })))
    })
  }

  it('writes a debug line and no warning for fewer than three video tiers, and throws it under strict', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    assert.deepEqual(
      minimumOutcome(lines, tiersWith(tiers => tiers.slice(0, 2))),
      minimum('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers 2 video stream tiers, but the specification requires at least three.'),
    )
  })

  it('names a single video tier in the singular in its minimum', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    assert.deepEqual(
      minimumOutcome(lines, tiersWith(tiers => tiers.slice(0, 1))),
      minimum('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers 1 video stream tier, but the specification requires at least three.'),
    )
  })

  it('counts the tiers a viewer is offered toward the minimum of three, a tier whose use is \'record\' beside three of them writing no minimum and beside '
    + 'two the minimum of two', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')
    const beside = (offered: CameraVideoTier[]): CameraVideoSensor => ({
      ...SENSOR_A,
      tiers: [
        ...offered,
        recordedAlone(),
      ],
    })

    assert.deepEqual(minimumOutcome(lines, beside(recordingUses([2, 3]))), { debug: [], strict: undefined, warnings: [] })
    assert.deepEqual(
      minimumOutcome(lines, beside(recordingUses([2, 3]).slice(1))),
      minimum('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers 2 video stream tiers, but the specification requires at least three.'),
    )
  })

  it('publishes a minimum as a below-minimum debug event carrying no accessory UUID, since the camera holds no accessory while it is built', () => {
    const events = captureDebugEvents('HAP-NodeJS:Camera:Controller')
    const sensor = tiersWith(tiers => tiers.slice(0, 2))

    assert.doesNotThrow(() => new CameraController(withCapabilities([sensor])))
    assert.deepEqual(events, [
      {
        kind: 'below-minimum',
        sentence: 'The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers 2 video stream tiers, but the specification requires at least three.',
      },
    ])
  })

  it('publishes a tier-unused debug event for each tier whose use is \'record\' on a camera that records nothing, before strict throws its first minimum',
    () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:Controller')
      const construct = (strict: boolean) => (): CameraController => new CameraController(capabilitiesCameraOptions({
        recording: false,
        streaming: idleStreaming(),
        strict,
        videoSensors: [
          {
            ...SENSOR_A,
            tiers: [
              ...recordingUses([2]).slice(1),
              recordedAlone(),
            ],
          },
        ],
      }))
      const unused = {
        kind: 'tier-unused',
        sensorUUID: SENSOR_A.uuid,
        sentence: `The tier 4 of the video sensor "${SENSOR_A.uuid}" is used for nothing: its use is 'record' and the camera records nothing.`,
        tierId: 4,
      }
      const offers = `The video sensor "${SENSOR_A.uuid}" offers 2 video stream tiers, but the specification requires at least three.`

      assert.doesNotThrow(construct(false))
      assert.throws(construct(true), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(offers)))
      assert.deepEqual(events, [
        unused,
        {
          kind: 'below-minimum',
          sentence: offers,
        },
        unused,
      ])
    })

  it('writes a debug line and no warning for an opus audio tier at a packet time of 40 ms as one not at 48 kHz with a 20 ms packet time and one channel, '
    + 'and throws it under strict', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    assert.deepEqual(minimumOutcome(lines, {
      ...SENSOR_A,
      audio: { bitrate: 24, packetTime: 40 },
    }), minimum(`The audio stream tier 1 of the video sensor "${SENSOR_A.uuid}" is not at 48 kHz with a 20 ms packet time and one channel.`))
  })

  it('writes a debug line and no warning for a highest tier without both a 4K and a 2K tier, and throws it under strict', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    assert.deepEqual(minimumOutcome(lines, tiersWith(tiers => [
      {
        bitrate: 4500,
        frameRate: 30,
        height: 2160,
        id: 4,
        quality: CameraVideoQuality.HIGHEST,
        width: 3840,
      },
      ...tiers,
    ])), minimum('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers a Highest video stream tier without both a 4K and a 2K tier.'))
  })

  it('writes a debug line and no warning for a video tier above its resolution\'s maximum bitrate, and throws it under strict', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    assert.deepEqual(minimumOutcome(lines, tiersWith(tiers => tiers.map(tier => tier.id === 1
      ? { ...tier, bitrate: 1900 }
      : tier))), minimum(`The video stream tier 1 of the video sensor "${SENSOR_A.uuid}" targets 1900 kbps, above the specification's maximum of 1800 kbps.`))
  })

  it('writes a debug line and no warning for a tier no viewer is offered above its resolution\'s maximum bitrate, saying so, and throws it under strict',
    () => {
      const lines = captureDebug('HAP-NodeJS:Camera:Controller')

      assert.deepEqual(minimumOutcome(lines, {
        ...SENSOR_A,
        tiers: [
          ...recordingUses([2, 3]),
          {
            ...recordedAlone(),
            bitrate: 5200,
          },
        ],
      }), minimum(`The video tier 4 of the video sensor "${SENSOR_A.uuid}", which no viewer is offered, targets 5200 kbps, above the `
        + 'specification\'s maximum of 5000 kbps.'))
    })

  it('types a tier by its use, refusing a keepRunning on a tier whose use is \'record\', a recordOnDemand on one whose use is \'view\' and a widened use '
    + 'beside either, and taking a widened use alone and both on a tier that states no use or the use \'both\'', () => {
    const [tier] = ENCODINGS
    const use = 'view' as CameraTierUse
    // @ts-expect-error The types refuse a keepRunning on a tier whose use is 'record', at any value.
    const keptRecording: CameraVideoTier = { ...tier, keepRunning: false, use: 'record' }
    // @ts-expect-error The types refuse a recordOnDemand on a tier whose use is 'view', at any value.
    const viewedOnDemand: CameraVideoTier = { ...tier, recordOnDemand: false, use: 'view' }
    // @ts-expect-error The types refuse a widened use beside a keepRunning.
    const widenedKept: CameraVideoTier = { ...tier, keepRunning: true, use }
    // @ts-expect-error The types refuse a widened use beside a recordOnDemand.
    const widenedOnDemand: CameraVideoTier = { ...tier, recordOnDemand: true, use }
    const widened: CameraVideoTier = { ...tier, use }
    const unmarked: CameraVideoTier = { ...tier, keepRunning: true, recordOnDemand: true }
    const both: CameraVideoTier = {
      ...tier,
      keepRunning: true,
      recordOnDemand: true,
      use: 'both',
    }

    assert.deepEqual([
      keptRecording,
      viewedOnDemand,
      widenedKept,
      widenedOnDemand,
      widened,
      unmarked,
      both,
    ].map(({ id }) => id), [1, 1, 1, 1, 1, 1, 1])
  })

  it('refuses a maxSessions that is not a positive integer whatever the switch', () => {
    for (const maxSessions of [0, 2.5, Number.NaN]) {
      const construct = (strict?: boolean): CameraController => new CameraController(withCapabilities([SENSOR_A], {
        ...idleStreaming(),
        maxSessions,
      }, strict))

      assert.throws(() => construct(), (thrown: unknown) => isDeepStrictEqual(
        thrown,
        new TypeError(`The multi-tier streaming takes a maxSessions that is a positive integer, but ${maxSessions} is not one.`),
      ))
      assert.throws(() => construct(true), TypeError)
    }
  })

  it('writes a debug line and no warning for a maxSessions below five, and throws it under strict, and does neither at five or by default', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')
    const neither = { debug: [], strict: undefined, warnings: [] }

    assert.deepEqual(minimumOutcome(lines, SENSOR_A, {
      ...idleStreaming(),
      maxSessions: 5,
    }), neither)
    assert.deepEqual(minimumOutcome(lines, SENSOR_A), neither)
    assert.deepEqual(minimumOutcome(lines, SENSOR_A, {
      ...idleStreaming(),
      maxSessions: 4,
    }), minimum('The multi-tier streaming holds at most 4 sessions per video sensor, but the specification requires at least five.'))
  })

  it('names a maxSessions of one in the singular in its minimum', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    assert.deepEqual(minimumOutcome(lines, SENSOR_A, {
      ...idleStreaming(),
      maxSessions: 1,
    }), minimum('The multi-tier streaming holds at most 1 session per video sensor, but the specification requires at least five.'))
  })

  it('reads the minimums once every refusal has passed, which is why a camera below one with a bad prebuffer throws the prebuffer\'s refusal, under strict too, '
    + 'and writes no minimum', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')
    const warn = mock.method(console, 'warn', () => undefined)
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

    assert.throws(construct(false), (thrown: unknown) => isDeepStrictEqual(thrown, refusal))
    assert.throws(construct(true), (thrown: unknown) => isDeepStrictEqual(thrown, refusal))
    assert.throws(construct(false, null), (thrown: unknown) => isDeepStrictEqual(thrown, nullRefusal))
    assert.throws(construct(true, null), (thrown: unknown) => isDeepStrictEqual(thrown, nullRefusal))
    assert.deepEqual(lines, [])
    assert.equal(warn.mock.callCount(), 0)
  })

  it('throws the registry\'s sentence before validating the streaming options', () => {
    const construct = (): CameraController => new CameraController(withCapabilities([
      { ...SENSOR_A, tiers: [] },
      videoSensor('front door'),
    ]))

    assert.throws(construct, TypeError)
    assert.throws(construct, (error: Error) => error.message.includes('The video sensor at index 1 has the sensor UUID "front door", which is not a UUID.'))
  })

  it('validates the streaming options from the doorbell constructor', () => {
    const construct = (): DoorbellController => new DoorbellController(withCapabilities([]))

    assert.throws(construct, TypeError)
    assert.throws(construct, (error: Error) => error.message.includes('The camera capabilities block lists no video sensors, but it needs at least one.'))
  })
})
