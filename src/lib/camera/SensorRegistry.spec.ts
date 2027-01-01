import type { CameraControllerOptions, CameraControllerState, ControllerServiceMap } from '../controller/index.js'
import type { SensorConfiguration } from './capabilities/cameraSensors.js'
import type { CameraVideoSensor } from './StreamingOptions.js'
import type { WebRTCStreamingOptions } from './WebRTCStreamManagement.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import {
  capabilitiesCameraOptions,
  idleStreaming,
  savedMapOf,
  videoSensor,
  webRTCStreamingOptions,
} from '../../test-utils/cameraFixtures.js'
import { thrownBy } from '../../test-utils/thrownBy.js'
import { Characteristic } from '../Characteristic.js'
import { CameraController, DoorbellController } from '../controller/index.js'
import { HAPStatus } from '../HAPServer.js'
import { Service } from '../Service.js'
import { CameraSensorIntent, CameraSensorType, decodeCameraCapabilities } from './capabilities/cameraSensors.js'
import { CameraVideoQuality } from './capabilities/streamTiers.js'
import { SensorRegistry } from './SensorRegistry.js'

import '../definitions/index.js'

const SENSOR_A_UUID = 'A1B2C3D4-0000-4000-8000-000000000001'
const SENSOR_A: SensorConfiguration = {
  sensorDimensions: { width: 1920, height: 1080 },
  sensorUUID: SENSOR_A_UUID,
  sensorType: CameraSensorType.PRIMARY,
  sensorIntent: CameraSensorIntent.MAIN,
  videoStreamCapabilities: [
    {
      identifier: 'c0000001-0000-4000-8000-000000000001',
      videoQuality: CameraVideoQuality.HIGH,
      width: 1920,
      height: 1080,
      framesPerSecond: 30,
      averageBitRate: 2000,
      peakBitRate: 2500,
    },
  ],
}

// The camera rows' entry at the registry rows' first sensor UUID.
const ENTRY_A = videoSensor(SENSOR_A_UUID)

const SENSOR_B: SensorConfiguration = {
  sensorDimensions: { width: 640, height: 480 },
  sensorUUID: 'b0000002-0000-4000-8000-000000000002',
  sensorType: CameraSensorType.GENERIC,
  sensorIntent: CameraSensorIntent.PACKAGE,
  videoStreamCapabilities: [
    {
      identifier: 'c0000002-0000-4000-8000-000000000002',
      videoQuality: CameraVideoQuality.LOW,
      width: 640,
      height: 480,
      framesPerSecond: 15,
      averageBitRate: 300,
      peakBitRate: 400,
    },
    {
      identifier: 'c0000003-0000-4000-8000-000000000003',
      videoQuality: CameraVideoQuality.LOW,
      width: 320,
      height: 240,
      framesPerSecond: 15,
      averageBitRate: 150,
      peakBitRate: 200,
    },
  ],
}

// What the Camera Capabilities codec throws at a width of 70000, which is Node's own error for a number past the two bytes the codec writes it in. It is taken from
// Node, because a release of Node may word it another way.
const PAST_TWO_BYTES = thrownBy(() => Buffer.alloc(2).writeUInt16LE(70000))

describe('sensorRegistry', () => {
  it('lists the Primary sensor\'s UUID and configuration first for a Generic sensor given first', () => {
    const registry = new SensorRegistry([SENSOR_B, SENSOR_A])

    assert.deepEqual(registry.sensorUUIDs, ['a1b2c3d4-0000-4000-8000-000000000001', 'b0000002-0000-4000-8000-000000000002'])
    assert.deepEqual(decodeCameraCapabilities(registry.advertise().getCharacteristic(Characteristic.CameraCapabilitiesData).value as string), {
      version: 1,
      cameraSensors: [
        {
          ...SENSOR_A,
          sensorUUID: SENSOR_A.sensorUUID.toLowerCase(),
        },
        SENSOR_B,
      ],
    })
  })

  it('keeps the plugin\'s order among several Primary sensors and among the rest, whatever their types, and with no Primary sensor at all', () => {
    const secondPrimary: SensorConfiguration = {
      ...SENSOR_A,
      sensorUUID: 'a2000003-0000-4000-8000-000000000003',
    }
    const unknown: SensorConfiguration = {
      ...SENSOR_B,
      sensorUUID: 'c0000004-0000-4000-8000-000000000004',
      sensorType: CameraSensorType.UNKNOWN,
      sensorIntent: CameraSensorIntent.UNKNOWN,
    }
    // The sensors a registry advertises in its Camera Capabilities value, in the value's order, which states the order apart from the registry's UUIDs.
    const advertisedOf = (registry: SensorRegistry): SensorConfiguration[] =>
      decodeCameraCapabilities(registry.advertise().getCharacteristic(Characteristic.CameraCapabilitiesData).value as string).cameraSensors
    const configurationsOf = (sensors: SensorConfiguration[]): SensorConfiguration[] => sensors.map(sensor => ({
      ...sensor,
      sensorUUID: sensor.sensorUUID.toLowerCase(),
    }))
    const uuidsOf = (sensors: SensorConfiguration[]): string[] => sensors.map(sensor => sensor.sensorUUID.toLowerCase())

    const mixed = new SensorRegistry([
      SENSOR_B,
      secondPrimary,
      unknown,
      SENSOR_A,
    ])
    const expected = [
      secondPrimary,
      SENSOR_A,
      SENSOR_B,
      unknown,
    ]

    assert.deepEqual(mixed.sensorUUIDs, uuidsOf(expected))
    assert.deepEqual(advertisedOf(mixed), configurationsOf(expected))

    const unlabelled = new SensorRegistry([unknown, SENSOR_B])

    assert.deepEqual(unlabelled.sensorUUIDs, uuidsOf([unknown, SENSOR_B]))
    assert.deepEqual(advertisedOf(unlabelled), configurationsOf([unknown, SENSOR_B]))
  })

  it('names each fault by the plugin\'s index and finds the first in the plugin\'s order when a Primary sensor is given later', () => {
    const unencodable = (sensor: SensorConfiguration): SensorConfiguration => ({
      ...sensor,
      sensorDimensions: {
        ...sensor.sensorDimensions,
        width: 70000,
      },
    })

    assert.throws(() => new SensorRegistry([
      SENSOR_B,
      {
        ...SENSOR_A,
        sensorUUID: 'front door',
      },
      SENSOR_A,
    ]), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError('The video sensor at index 1 has the sensor UUID "front door", which is not a UUID.')))
    assert.throws(() => new SensorRegistry([SENSOR_B, SENSOR_A, SENSOR_B]), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
      'The video sensors at index 0 and index 2 share the sensor UUID "b0000002-0000-4000-8000-000000000002", but each sensor needs its own.',
    )))
    assert.throws(() => new SensorRegistry([
      unencodable(SENSOR_B),
      unencodable(SENSOR_A),
    ]), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
      'The video sensor "b0000002-0000-4000-8000-000000000002" has a configuration that Camera Capabilities cannot encode.',
      { cause: PAST_TWO_BYTES },
    )))
  })

  it('refuses a sensor UUID that is not a UUID', () => {
    const refuse = (): SensorRegistry => new SensorRegistry([
      SENSOR_A,
      {
        ...SENSOR_B,
        sensorUUID: 'front door',
      },
    ])

    assert.throws(refuse, TypeError)
    assert.throws(refuse, (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
      'The video sensor at index 1 has the sensor UUID "front door", which is not a UUID.',
    )))
  })

  it('refuses two sensors that share a UUID in any case', () => {
    const refuse = (): SensorRegistry => new SensorRegistry([
      SENSOR_A,
      SENSOR_B,
      {
        ...SENSOR_B,
        sensorUUID: SENSOR_A.sensorUUID.toLowerCase(),
      },
    ])

    assert.throws(refuse, TypeError)
    assert.throws(refuse, (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
      'The video sensors at index 0 and index 2 share the sensor UUID "a1b2c3d4-0000-4000-8000-000000000001", but each sensor needs its own.',
    )))
  })

  it('refuses a configuration Camera Capabilities cannot encode', () => {
    const refuse = (): SensorRegistry => new SensorRegistry([
      {
        ...SENSOR_A,
        sensorDimensions: {
          ...SENSOR_A.sensorDimensions,
          width: 70000,
        },
      },
    ])

    assert.throws(refuse, TypeError)
    assert.throws(refuse, (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
      'The video sensor "a1b2c3d4-0000-4000-8000-000000000001" has a configuration that Camera Capabilities cannot encode.',
      { cause: PAST_TWO_BYTES },
    )))
    assert.throws(refuse, (error: Error) => error.cause instanceof RangeError)
  })

  it('answers each sensor\'s dimensions for its UUID in either case and none for an unknown one, whatever the plugin changes afterward', () => {
    const first: SensorConfiguration = {
      ...SENSOR_A,
      sensorDimensions: { ...SENSOR_A.sensorDimensions },
    }
    const second: SensorConfiguration = {
      ...SENSOR_B,
      sensorDimensions: { ...SENSOR_B.sensorDimensions },
    }
    const registry = new SensorRegistry([first, second])

    assert.deepEqual(registry.sensorDimensions(first.sensorUUID.toUpperCase()), { width: 1920, height: 1080 })
    assert.deepEqual(registry.sensorDimensions(first.sensorUUID.toLowerCase()), { width: 1920, height: 1080 })
    assert.deepEqual(registry.sensorDimensions(second.sensorUUID.toUpperCase()), { width: 640, height: 480 })
    assert.equal(registry.sensorDimensions('e0000009-0000-4000-8000-000000000009'), undefined)

    first.sensorDimensions.width = 1
    second.sensorDimensions = { width: 2, height: 2 }

    assert.deepEqual(registry.sensorDimensions(first.sensorUUID), { width: 1920, height: 1080 })
    assert.deepEqual(registry.sensorDimensions(second.sensorUUID), { width: 640, height: 480 })
  })

  describe('camera controller', () => {
    const minimal = {
      delegate: {
        handleSnapshotRequest: (): void => undefined,
        prepareStream: (): void => undefined,
        handleStreamRequest: (): void => undefined,
      },
      streamingOptions: {
        supportedCryptoSuites: [],
        video: {
          codec: {
            profiles: [],
            levels: [],
          },
          resolutions: [],
        },
      },
    }

    it('throws the registry\'s TypeError from the camera and doorbell constructors', () => {
      const options = capabilitiesCameraOptions({
        videoSensors: [
          ENTRY_A,
          videoSensor('front door'),
        ],
        streaming: idleStreaming(),
      })

      assert.throws(() => new CameraController(options), TypeError)
      assert.throws(() => new DoorbellController(options), TypeError)
    })

    it('writes no video sensor inventory, and drops the one a stored record holds at the next save, on a camera with the block and on one without it',
      () => {
        // A record an earlier run stored, which held the inventory beside the camera's other state.
        const stored = {
          streamManagements: [],
          sensorRegistry: {
            sensorUUIDs: [
              SENSOR_A_UUID.toLowerCase(),
            ],
            capabilityHash: {
              algorithm: 'sha256',
              hash: 'fb9bc463fd4db3cd9c1d5bf303b93633a577f8b4a207f8aaec58d63369aea94f',
            },
          },
        } as CameraControllerState
        const block = new CameraController(capabilitiesCameraOptions({
          videoSensors: [ENTRY_A],
          streaming: idleStreaming(),
        }))
        const legacy = new CameraController(minimal)

        assert.ok(!('sensorRegistry' in block.serialize()!))

        for (const camera of [block, legacy]) {
          camera.deserialize(stored)

          assert.ok(!('sensorRegistry' in camera.serialize()!))
        }

        assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(legacy.serialize()))), ['streamManagements'])
      })
  })

  describe('camera capabilities advertisement', () => {
    const CAMERA_CAPABILITIES = 'cameraCapabilities:cameraCapabilities'

    function withSensors(sensors: CameraVideoSensor[], webrtc?: WebRTCStreamingOptions): CameraControllerOptions {
      return capabilitiesCameraOptions({
        videoSensors: sensors,
        streaming: idleStreaming(),
        webrtc,
      })
    }

    it('advertises the specification version and a value carrying the data version and every sensor', () => {
      const service = new SensorRegistry([SENSOR_A, SENSOR_B]).advertise()

      assert.equal(service.getCharacteristic(Characteristic.Version).value, '17.99')
      assert.deepEqual(decodeCameraCapabilities(service.getCharacteristic(Characteristic.CameraCapabilitiesData).value as string), {
        version: 1,
        cameraSensors: [
          {
            ...SENSOR_A,
            sensorUUID: SENSOR_A.sensorUUID.toLowerCase(),
          },
          SENSOR_B,
        ],
      })
    })

    it('overwrites an adopted service\'s cached version and value', () => {
      const saved = new Service.CameraCapabilities('', '')
      saved.setCharacteristic(Characteristic.Version, '1.0')
      saved.setCharacteristic(Characteristic.CameraCapabilitiesData, 'AQEA')
      const registry = new SensorRegistry([SENSOR_A])

      assert.equal(registry.advertise(saved), saved)
      assert.equal(saved.getCharacteristic(Characteristic.Version).value, '17.99')
      assert.equal(
        saved.getCharacteristic(Characteristic.CameraCapabilitiesData).value,
        registry.advertise().getCharacteristic(Characteristic.CameraCapabilitiesData).value,
      )
    })

    it('restates a saved camera capabilities service for a camera without the block as listing no sensors, removing its manually disabled, and builds '
      + 'none for a map without one, answering each map unchanged', () => {
      const saved = new SensorRegistry([SENSOR_A]).advertise()
      const withService: ControllerServiceMap = { [CAMERA_CAPABILITIES]: saved }
      const without: ControllerServiceMap = {}

      saved.setCharacteristic(Characteristic.Version, '1.0')
      saved.getCharacteristic(Characteristic.ManuallyDisabled).updateValue(1)

      assert.equal(SensorRegistry.reconcileWithoutSensors(withService), false)
      assert.deepEqual(Object.keys(withService), [CAMERA_CAPABILITIES])
      assert.equal(withService[CAMERA_CAPABILITIES], saved)
      assert.equal(saved.getCharacteristic(Characteristic.Version).value, '17.99')
      assert.equal(Buffer.from(saved.getCharacteristic(Characteristic.CameraCapabilitiesData).value as string, 'base64').toString('hex'), '0101010200')
      assert.equal(saved.testCharacteristic(Characteristic.ManuallyDisabled), false)
      assert.equal(SensorRegistry.reconcileWithoutSensors(without), false)
      assert.deepEqual(without, {})
    })

    it('constructs the camera capabilities service under its prefixed key and adopts a saved one', () => {
      const saved = savedMapOf(new CameraController(withSensors([ENTRY_A])))
      const service = saved[CAMERA_CAPABILITIES]

      assert.equal(service!.UUID, Service.CameraCapabilities.UUID)
      assert.equal(new CameraController(withSensors([ENTRY_A])).initWithServices(saved), undefined)
      assert.equal(saved[CAMERA_CAPABILITIES], service)
    })

    it('reads the camera capabilities service\'s manually disabled as an operating-mode projection', async () => {
      const camera = new CameraController(withSensors([ENTRY_A]))
      const map = camera.constructServices()
      camera.configureServices()

      map[CAMERA_CAPABILITIES]!.getCharacteristic(Characteristic.ManuallyDisabled).updateValue(1)

      assert.equal(camera.serialize()!.operatingMode!.manuallyDisabled, true)
      await assert.rejects(camera.handleSnapshotRequest(360, 640, 'Camera'), (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    })

    it('keeps every claimed key and deletes an unclaimed prefixed key', () => {
      const saved = savedMapOf(new CameraController(withSensors([ENTRY_A], webRTCStreamingOptions())))
      saved['cameraCapabilities:retired'] = new Service.CameraCapabilities('', '')

      const restored = new CameraController(withSensors([ENTRY_A], webRTCStreamingOptions())).initWithServices(saved)

      assert.deepEqual(Object.keys(restored!).filter(key => key.startsWith('cameraCapabilities:')), [
        CAMERA_CAPABILITIES,
        'cameraCapabilities:globalOperatingMode',
        'cameraCapabilities:multiTierStream:a1b2c3d4-0000-4000-8000-000000000001',
        'cameraCapabilities:webRTCStream:a1b2c3d4-0000-4000-8000-000000000001',
        'cameraCapabilities:cameraBufferManagement',
        'cameraCapabilities:cameraKeyManagement',
        'cameraCapabilities:cameraClientCertificateManagement',
      ])
    })
  })
})
