import type { SerializedAccessory } from '../Accessory.js'
import type { CharacteristicChange } from '../Characteristic.js'
import type { CameraControllerOptions, CameraControllerServiceMap } from '../controller/index.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { CameraReporter } from './diagnostics/CameraReporter.js'
import type { CameraProblem } from './diagnostics/problems.js'
import type { OperatingModeChange } from './OperatingModePolicy.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { afterEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
import {
  createCameraControllerOptions,
  definedEntries,
  FIRST_VIDEO_SENSOR,
  handPublishedContext,
  NUMBERED_ACCESSORY_UUID,
  numberedAccessory,
  SECOND_VIDEO_SENSOR,
  twoSensorCameraOptions,
} from '../../test-utils/cameraFixtures.js'
import { detachedReporter, problemsOf } from '../../test-utils/reporterFixtures.js'
import { afterRow } from '../../test-utils/runner/afterRow.js'
import { titleValue } from '../../test-utils/runner/titleValue.js'
import { settle } from '../../test-utils/settle.js'
import { Accessory } from '../Accessory.js'
import { Access, Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { CameraController, CameraControllerEvents, DoorbellController } from '../controller/index.js'
import { HAPStatus } from '../HAPServer.js'
import { AccessoryInfo, PermissionTypes } from '../model/AccessoryInfo.js'
import { IdentifierCache } from '../model/IdentifierCache.js'
import { Service, ServiceEventTypes } from '../Service.js'
import { decodeContributingSensors, encodeContributingSensors } from './capabilities/cameraSensors.js'
import { onCameraProblem } from './diagnostics/problems.js'
import { MotionAttribution } from './MotionAttribution.js'
import { CMAFRecordingManagement } from './recording/CMAFRecordingManagement.js'

// The first and the second video sensor's UUIDs in the registry's order and in lowercase, as the attribution takes them, and one no camera here has.
const FIRST = FIRST_VIDEO_SENSOR.uuid.toLowerCase()
const SECOND = SECOND_VIDEO_SENSOR.uuid.toLowerCase()
const SENSOR_UUIDS = [FIRST, SECOND]
const UNKNOWN = 'e0000009-0000-4000-8000-000000000009'
const ANOTHER_UNKNOWN = 'e000000a-0000-4000-8000-00000000000a'

const HUB = {} as HAPConnection

// The cameras a row wires, removed after it. No listener outlives its row.
const wiredCameras: CameraController[] = []

afterEach(() => {
  for (const camera of wiredCameras.splice(0)) {
    camera.handleControllerRemoved()
  }

  mock.reset()
})

// An attribution over the given motion sensor and the fixture's video sensors, which hears no edge of Motion Detected, its reporter one of no camera
// unless a row hands its own.
function attributed(sensor = new Service.MotionSensor('', ''), reporter: CameraReporter = detachedReporter()): { attribution: MotionAttribution, sensor: Service } {
  return {
    attribution: new MotionAttribution(sensor, SENSOR_UUIDS, reporter),
    sensor,
  }
}

// The attribution of a configured two-sensor camera whose motion sensor is the given one: each edge of Motion Detected reaches it through the camera
// controller's own listener.
function wired(sensor = new Service.MotionSensor('', '')): { attribution: MotionAttribution, camera: CameraController, sensor: Service } {
  const camera = new CameraController({
    ...twoSensorCameraOptions(),
    sensors: { motion: sensor },
  })

  wiredCameras.push(camera)
  camera.constructServices()
  camera.configureServices()

  // @ts-expect-error: private access
  return { attribution: camera.motionAttribution!, camera, sensor }
}

// The video sensors a motion sensor's Contributing Sensors lists, in its order, as the codec decodes them.
function listed(sensor: Service): string[] {
  return decodeContributingSensors(sensor.getCharacteristic(Characteristic.ContributingSensors).value as string).sensorList.map(({ sensorUUID }) => sensorUUID)
}

// Each write of Contributing Sensors and Motion Detected from here on, in the order their change events arrive.
function writesOf(sensor: Service): string[] {
  const writes: string[] = []

  sensor.getCharacteristic(Characteristic.ContributingSensors).on(CharacteristicEventTypes.CHANGE, () => writes.push('contributing sensors'))
  sensor.getCharacteristic(Characteristic.MotionDetected).on(CharacteristicEventTypes.CHANGE, () => writes.push('motion detected'))

  return writes
}

describe('motion attribution', () => {
  it('adds contributing sensors listing none to a sensor at rest, and lists every sensor in registry order on one with motion and a stale list', () => {
    const sensor = new Service.MotionSensor('', '')

    assert.equal(sensor.testCharacteristic(Characteristic.ContributingSensors), false)

    attributed(sensor)

    assert.equal(sensor.testCharacteristic(Characteristic.ContributingSensors), true)
    assert.deepEqual(listed(sensor), [])

    const stale = new Service.MotionSensor('', '')
    const staleList = encodeContributingSensors({
      sensorList: [
        { sensorUUID: SECOND },
      ],
    })
    stale.updateCharacteristic(Characteristic.MotionDetected, true)
    stale.getCharacteristic(Characteristic.ContributingSensors).updateValue(staleList)

    attributed(stale)

    assert.deepEqual(listed(stale), [FIRST, SECOND])
  })

  it('lists every sensor in registry order at a direct write of motion detected true', () => {
    const { sensor } = wired()

    sensor.updateCharacteristic(Characteristic.MotionDetected, true)

    assert.deepEqual(listed(sensor), [FIRST, SECOND])
  })

  it('lists no sensor at a direct write of motion detected false', () => {
    const { sensor } = wired()
    sensor.updateCharacteristic(Characteristic.MotionDetected, true)

    sensor.updateCharacteristic(Characteristic.MotionDetected, false)

    assert.deepEqual(listed(sensor), [])
  })

  it('writes the list before the service forwards the motion change at a direct write of motion detected, raised and cleared alike', () => {
    const { sensor } = wired()
    const forwarded: string[] = []
    sensor.on(ServiceEventTypes.CHARACTERISTIC_CHANGE, ({ characteristic }) => forwarded.push(characteristic.UUID))

    sensor.updateCharacteristic(Characteristic.MotionDetected, true)
    sensor.updateCharacteristic(Characteristic.MotionDetected, false)

    assert.deepEqual(forwarded, [
      Characteristic.ContributingSensors.UUID,
      Characteristic.MotionDetected.UUID,
      Characteristic.ContributingSensors.UUID,
      Characteristic.MotionDetected.UUID,
    ])
  })

  it('lists every sensor for a report of motion that names none', () => {
    const { attribution, sensor } = attributed()

    attribution.report(true)

    assert.deepEqual(listed(sensor), [FIRST, SECOND])

    attribution.report(true, [SECOND])
    attribution.report(true, [])

    assert.deepEqual(listed(sensor), [FIRST, SECOND])
  })

  it('lists each named sensor once in registry order whatever its case, leaving out an unknown one with one warning, and every sensor for all unknown', () => {
    const { attribution, sensor } = attributed()
    const warn = mock.method(console, 'warn', () => undefined)

    attribution.report(true, [
      SECOND_VIDEO_SENSOR.uuid,
      FIRST,
      SECOND,
      UNKNOWN,
    ])

    assert.deepEqual(listed(sensor), [FIRST, SECOND])
    assert.equal(warn.mock.callCount(), 1)
    assert.ok(warn.mock.calls[0].arguments[0].includes(UNKNOWN))

    warn.mock.resetCalls()
    attribution.report(true, [UNKNOWN, ANOTHER_UNKNOWN])

    assert.deepEqual(listed(sensor), [FIRST, SECOND])
    assert.equal(warn.mock.callCount(), 2)
    assert.ok(warn.mock.calls[0].arguments[0].includes(UNKNOWN))
    assert.ok(warn.mock.calls[1].arguments[0].includes(ANOTHER_UNKNOWN))
  })

  it('rewrites the list and writes no motion detected for a report of motion while motion is detected', () => {
    const { attribution, sensor } = attributed()
    attribution.report(true)
    const writes = writesOf(sensor)

    attribution.report(true, [FIRST])

    assert.deepEqual(listed(sensor), [FIRST])
    assert.deepEqual(writes, ['contributing sensors'])
    assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, true)
  })

  it('lists no sensor and warns nothing for a report of cleared motion naming an unknown sensor', () => {
    const { attribution, sensor } = attributed()
    attribution.report(true)
    const warn = mock.method(console, 'warn', () => undefined)

    attribution.report(false, [UNKNOWN])

    assert.deepEqual(listed(sensor), [])
    assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, false)
    assert.equal(warn.mock.callCount(), 0)
  })

  it('writes the list once and then motion detected once for a report of motion at rest', () => {
    const { attribution, sensor } = attributed()
    const writes = writesOf(sensor)

    attribution.report(true, [SECOND])

    assert.deepEqual(writes, ['contributing sensors', 'motion detected'])
    assert.deepEqual(listed(sensor), [SECOND])
  })

  it('writes the list once and then motion detected once for a report of cleared motion while motion is detected', () => {
    const { attribution, sensor } = attributed()
    attribution.report(true)
    const writes = writesOf(sensor)

    attribution.report(false)

    assert.deepEqual(writes, ['contributing sensors', 'motion detected'])
    assert.deepEqual(listed(sensor), [])
  })

  it('lists no sensor at a direct write of motion detected false after a report of motion naming the second sensor', () => {
    const { attribution, sensor } = wired()
    attribution.report(true, [SECOND])

    sensor.updateCharacteristic(Characteristic.MotionDetected, false)

    assert.deepEqual(listed(sensor), [])
  })

  it('leaves the list at a motion detected write after its camera\'s removal, the service keeping its own listener alone', () => {
    const sensor = new Service.MotionSensor('', '')
    const motionDetected = sensor.getCharacteristic(Characteristic.MotionDetected)
    const own = motionDetected.listenerCount(CharacteristicEventTypes.CHANGE)
    const { attribution, camera } = wired(sensor)

    assert.equal(motionDetected.listenerCount(CharacteristicEventTypes.CHANGE), own + 1)

    attribution.report(true, [SECOND])
    camera.handleControllerRemoved()
    sensor.updateCharacteristic(Characteristic.MotionDetected, false)

    assert.equal(motionDetected.listenerCount(CharacteristicEventTypes.CHANGE), own)
    assert.deepEqual(listed(sensor), [SECOND])
  })

  it('keeps a named list at a direct write that leaves motion detected as it stands, and writes no motion detected for cleared motion at rest', () => {
    const { attribution, sensor } = wired()
    attribution.report(true, [SECOND])

    sensor.updateCharacteristic(Characteristic.MotionDetected, true)

    assert.deepEqual(listed(sensor), [SECOND])

    attribution.report(false)
    const writes = writesOf(sensor)
    attribution.report(false)

    assert.deepEqual(writes, ['contributing sensors'])
    assert.deepEqual(listed(sensor), [])
  })

  it('lists every sensor for a report whose names are no list, and leaves out an entry that is no string, each with one warning', () => {
    const { attribution, sensor } = attributed()
    const warn = mock.method(console, 'warn', () => undefined)

    attribution.report(true, SECOND as unknown as readonly string[])

    assert.deepEqual(listed(sensor), [FIRST, SECOND])
    assert.equal(warn.mock.callCount(), 1)

    warn.mock.resetCalls()
    attribution.report(true, [SECOND, 7] as unknown as readonly string[])

    assert.deepEqual(listed(sensor), [SECOND])
    assert.equal(warn.mock.callCount(), 1)
    assert.ok(warn.mock.calls[0].arguments[0].includes('7'))
  })

  for (const { refusal, named } of [
    {
      named: [UNKNOWN],
      refusal: 'an unknown sensor',
    },
    {
      named: SECOND as unknown as readonly string[],
      refusal: 'names that are no list',
    },
    {
      named: [7] as unknown as readonly string[],
      refusal: 'an entry that is no string',
    },
  ]) {
    it(`raises one value-refused problem at the level warning, carrying no field but its accessory, for a report naming ${refusal}`, () => {
      const { problems, reporter } = problemsOf()
      const { attribution } = attributed(new Service.MotionSensor('', ''), reporter)

      attribution.report(true, named)

      const { accessoryUUID, sentence } = problems[0]

      // Each problem is read whole, its sentence's wording aside, and a field it gains or loses is read too.
      assert.deepEqual(problems, [
        {
          accessoryUUID,
          kind: 'value-refused',
          level: 'warning',
          sentence,
        },
      ])
      assert.equal(typeof accessoryUUID, 'string')
      assert.equal(typeof sentence, 'string')
    })
  }

  describe('camera controller wiring', () => {
    // The username of an accessory a row pairs and numbers, and the pairings a write arrives under. Each row numbers over an identifier cache of its own.
    const USERNAME = 'AA:BB:CC:DD:EE:01'
    const ADMIN = 'AA:BB:CC:DD:EE:02'
    const USER = 'AA:BB:CC:DD:EE:03'

    // The cameras a row builds, removed after it. No policy or attribution listener outlives its row.
    const cameras: CameraController[] = []

    afterEach(() => {
      for (const camera of cameras.splice(0)) {
        camera.handleControllerRemoved()
      }
    })

    // A camera built from the given options, by default the two-sensor camera with the capabilities block.
    function cameraOf(options: CameraControllerOptions = twoSensorCameraOptions()): CameraController {
      const camera = new CameraController(options)

      cameras.push(camera)
      return camera
    }

    // A camera's services, constructed and configured as a first run of the accessory configures them.
    function configured(camera: CameraController): CameraControllerServiceMap {
      const map = camera.constructServices()
      camera.configureServices()

      return map
    }

    // A saved accessory as a cached accessory restores at startup, its camera not yet configured.
    function cachedAccessory(saved: Accessory): Accessory {
      return Accessory.deserialize(Accessory.serialize(saved))
    }

    // Each change of Motion Detected the sensor's service forwards from here on, by its old and new values.
    function motionForwarded(sensor: Service): Pick<CharacteristicChange, 'newValue' | 'oldValue'>[] {
      const forwarded: Pick<CharacteristicChange, 'newValue' | 'oldValue'>[] = []

      sensor.on(ServiceEventTypes.CHARACTERISTIC_CHANGE, ({ characteristic, newValue, oldValue }) => {
        if (characteristic.UUID === Characteristic.MotionDetected.UUID) {
          forwarded.push({ newValue, oldValue })
        }
      })

      return forwarded
    }

    // Each way a plugin writes motion on a motion sensor's Motion Detected, or answers it to a hub's read through a read handler.
    const WRITERS = [
      {
        read: false,
        write: async (sensor: Service) => sensor.getCharacteristic(Characteristic.MotionDetected).updateValue(true),
        writer: 'updateValue of true',
      },
      {
        read: false,
        write: async (sensor: Service) => sensor.getCharacteristic(Characteristic.MotionDetected).updateValue(1),
        writer: 'updateValue of 1',
      },
      {
        read: false,
        write: async (sensor: Service) => sensor.getCharacteristic(Characteristic.MotionDetected).setValue(true),
        writer: 'setValue',
      },
      {
        read: false,
        write: async (sensor: Service) => sensor.getCharacteristic(Characteristic.MotionDetected).sendEventNotification(true),
        writer: 'sendEventNotification',
      },
      {
        read: false,
        write: async (sensor: Service) => sensor.updateCharacteristic(Characteristic.MotionDetected, true),
        writer: 'the service\'s updateCharacteristic',
      },
      {
        read: false,
        write: async (sensor: Service) => sensor.setCharacteristic(Characteristic.MotionDetected, true),
        writer: 'the service\'s setCharacteristic',
      },
      {
        read: true,
        write: async (sensor: Service) => sensor.getCharacteristic(Characteristic.MotionDetected).onGet(() => true).handleGetRequest(HUB),
        writer: 'an onGet handler\'s answer to a hub\'s read',
      },
      {
        read: true,
        write: async (sensor: Service) => sensor.getCharacteristic(Characteristic.MotionDetected)
          .on(CharacteristicEventTypes.GET, callback => callback(null, true))
          .handleGetRequest(HUB),
        writer: 'a get listener\'s answer to a hub\'s read',
      },
    ]

    it('adds contributing sensors listing none and motion enabled reading on to a block camera\'s own motion sensor', () => {
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!

      assert.equal(sensor.testCharacteristic(Characteristic.ContributingSensors), true)
      assert.deepEqual(listed(sensor), [])
      assert.equal(sensor.getCharacteristic(Characteristic.MotionEnabled).value, true)
    })

    it('adds neither characteristic to the motion sensor of a camera without the block', () => {
      const camera = cameraOf(createCameraControllerOptions())
      configured(camera)

      assert.equal(camera.motionService!.testCharacteristic(Characteristic.ContributingSensors), false)
      assert.equal(camera.motionService!.testCharacteristic(Characteristic.MotionEnabled), false)
    })

    it('raises motion naming the second sensor and clears it, listing the second sensor and then none', () => {
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!

      camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])

      assert.deepEqual(listed(sensor), [SECOND])
      assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, true)

      camera.updateMotionDetected(false)

      assert.deepEqual(listed(sensor), [])
      assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, false)
    })

    it('hands the attribution each edge of a direct write of motion detected once, from the controller\'s one listener', () => {
      const motionChanged = mock.method(MotionAttribution.prototype, 'motionChanged')
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!

      sensor.updateCharacteristic(Characteristic.MotionDetected, true)

      assert.deepEqual(listed(sensor), [FIRST, SECOND])

      sensor.updateCharacteristic(Characteristic.MotionDetected, false)

      assert.deepEqual(listed(sensor), [])
      assert.deepEqual(callArguments(motionChanged), [
        [true],
        [false],
      ])
    })

    it('hands the attribution the edge of a report once, which leaves the list the report named', () => {
      const motionChanged = mock.method(MotionAttribution.prototype, 'motionChanged')
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!

      camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])

      assert.deepEqual(listed(sensor), [SECOND])
      assert.deepEqual(callArguments(motionChanged), [
        [true],
      ])
    })

    it('hands the attribution nothing for a repeat, and releases the controller\'s listener at a removal', () => {
      const motionChanged = mock.method(MotionAttribution.prototype, 'motionChanged')
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!
      const motionDetected = sensor.getCharacteristic(Characteristic.MotionDetected)
      const listening = motionDetected.listenerCount(CharacteristicEventTypes.CHANGE)
      camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])
      motionChanged.mock.resetCalls()

      sensor.updateCharacteristic(Characteristic.MotionDetected, true)
      camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])

      assert.equal(motionChanged.mock.callCount(), 0)
      assert.deepEqual(listed(sensor), [SECOND])

      camera.handleControllerRemoved()

      assert.equal(motionDetected.listenerCount(CharacteristicEventTypes.CHANGE), listening - 1)
    })

    it('writes motion detected alone on a camera without the block', () => {
      const camera = cameraOf(createCameraControllerOptions())
      configured(camera)

      camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])

      assert.equal(camera.motionService!.getCharacteristic(Characteristic.MotionDetected).value, true)
      assert.equal(camera.motionService!.testCharacteristic(Characteristic.ContributingSensors), false)
    })

    it('warns once and changes nothing for a motion update on a camera without a motion sensor', () => {
      // A camera with the block needs its motion sensor unless it is a doorbell, which is why the camera without one is a doorbell with the block.
      const camera = new DoorbellController({
        ...twoSensorCameraOptions(),
        sensors: { occupancy: true },
      })

      cameras.push(camera)

      const map = configured(camera)
      const before = camera.serialize()
      const warn = mock.method(console, 'warn', () => undefined)

      camera.updateMotionDetected(true, [FIRST])

      assert.equal(warn.mock.callCount(), 1)
      assert.equal(camera.motionService, undefined)
      assert.equal(Object.values(map).some(service => service?.UUID === Service.MotionSensor.UUID), false)
      assert.deepEqual(camera.serialize(), before)
    })

    it('reports a motion update on a camera with the block and without a motion sensor as a refused value, printed bare before its configure and '
      + 'published on its accessory\'s channel once it holds that accessory and the channel has a subscriber', async () => {
      const sentence = 'The camera has no motion sensor, which means the motion update reaches nothing.'
      const camera = new DoorbellController({
        ...twoSensorCameraOptions(),
        sensors: { occupancy: true },
      })
      const warn = mock.method(console, 'warn', () => undefined)
      const problems: CameraProblem[] = []

      cameras.push(camera)
      camera.updateMotionDetected(true)

      assert.deepEqual(callArguments(warn), [
        [sentence],
      ])

      configured(camera)
      handPublishedContext(camera)

      const subscription = onCameraProblem(NUMBERED_ACCESSORY_UUID, problem => problems.push(problem))

      afterRow(() => {
        subscription[Symbol.dispose]()
      })
      camera.updateMotionDetected(true, [FIRST])
      await settle()

      assert.deepEqual(problems, [
        {
          accessoryUUID: NUMBERED_ACCESSORY_UUID,
          kind: 'value-refused',
          level: 'warning',
          sentence,
        },
      ])
      assert.equal(warn.mock.callCount(), 1)
    })

    it('adds each characteristic only the block adds to a plugin\'s own motion sensor and removes them from it at a restore without the block, where a '
      + 'camera that never had the block keeps what the plugin gave its sensor', () => {
      const supplied = new Service.MotionSensor('', '')
      const map = configured(cameraOf({
        ...twoSensorCameraOptions(),
        sensors: { motion: supplied, occupancy: true },
      }))

      assert.equal(supplied.testCharacteristic(Characteristic.ContributingSensors), true)
      assert.equal(supplied.testCharacteristic(Characteristic.MotionEnabled), true)

      const legacy = cameraOf({
        ...createCameraControllerOptions(),
        sensors: { motion: supplied, occupancy: true },
      })
      legacy.initWithServices(definedEntries(map))
      legacy.configureServices()

      assert.equal(legacy.motionService, supplied)
      assert.equal(supplied.testCharacteristic(Characteristic.ContributingSensors), false)
      assert.equal(supplied.testCharacteristic(Characteristic.MotionEnabled), false)

      // A plugin's own sensor on a camera that never had the block carries the Motion Enabled its plugin gave it, and the map that camera saved carries no
      // key under the capability prefix.
      const own = new Service.MotionSensor('', '')
      own.getCharacteristic(Characteristic.MotionEnabled)
      const ownOptions = {
        ...createCameraControllerOptions(),
        sensors: { motion: own, occupancy: true },
      }
      const legacySaved = definedEntries(configured(cameraOf(ownOptions)))

      cameraOf(ownOptions).initWithServices(legacySaved)

      assert.deepEqual(Object.keys(legacySaved).filter(key => key.startsWith('cameraCapabilities:')), [])
      assert.equal(own.testCharacteristic(Characteristic.MotionEnabled), true)
    })

    it('adopts a block camera\'s saved owned sensor a plugin hands back as its own at a restore without the block, removing each characteristic only the '
      + 'block adds', () => {
      const saved = definedEntries(configured(cameraOf()))
      const owned = saved.motionService!

      const restored = cameraOf({
        ...createCameraControllerOptions(),
        sensors: { motion: owned, occupancy: true },
      })
      restored.initWithServices(saved)

      assert.equal(restored.motionService, owned)
      assert.equal(owned.testCharacteristic(Characteristic.ContributingSensors), false)
      assert.equal(owned.testCharacteristic(Characteristic.MotionEnabled), false)
    })

    it('drops each characteristic only the block adds from an owned sensor a block camera saved at a restore without the block, and keeps a legacy camera\'s', () => {
      const saved = definedEntries(configured(cameraOf()))
      const owned = saved.motionService!

      assert.equal(owned.testCharacteristic(Characteristic.ContributingSensors), true)
      assert.equal(owned.testCharacteristic(Characteristic.MotionEnabled), true)

      const restored = cameraOf(createCameraControllerOptions())
      restored.initWithServices(saved)

      assert.equal(restored.motionService, owned)
      assert.equal(owned.testCharacteristic(Characteristic.ContributingSensors), false)
      assert.equal(owned.testCharacteristic(Characteristic.MotionEnabled), false)

      // A legacy camera's plugin gave its own sensor Motion Enabled, and the map it saved carries no key under the capability prefix.
      const legacySaved = definedEntries(configured(cameraOf(createCameraControllerOptions())))
      const legacy = legacySaved.motionService!
      legacy.getCharacteristic(Characteristic.MotionEnabled)

      assert.deepEqual(Object.keys(legacySaved).filter(key => key.startsWith('cameraCapabilities:')), [])

      cameraOf(createCameraControllerOptions()).initWithServices(legacySaved)

      assert.equal(legacy.testCharacteristic(Characteristic.MotionEnabled), true)
    })

    it('reports motion enabled for a hub write, a factory reset and a restore, each under its reason, and serializes the value each leaves', async () => {
      const camera = cameraOf()
      configured(camera)
      const motionEnabled = camera.motionService!.getCharacteristic(Characteristic.MotionEnabled)
      const changes: OperatingModeChange[] = []
      camera.on(CameraControllerEvents.OPERATING_MODE_CHANGED, change => changes.push(change))
      const heard = (): OperatingModeChange[] => changes.filter(({ field }) => field === 'motionEnabled')

      await motionEnabled.handleSetRequest(false, HUB)

      assert.deepEqual(heard(), [
        { field: 'motionEnabled', value: false, reason: 'write' },
      ])
      assert.equal(camera.serialize()!.operatingMode!.motionEnabled, false)

      camera.handleFactoryReset()

      assert.deepEqual(heard().at(-1), { field: 'motionEnabled', value: true, reason: 'reset' })
      assert.equal(camera.serialize()!.operatingMode!.motionEnabled, true)

      camera.deserialize({
        streamManagements: [],
        operatingMode: {
          ...camera.serialize()!.operatingMode!,
          motionEnabled: false,
        },
      })

      assert.deepEqual(heard().at(-1), { field: 'motionEnabled', value: false, reason: 'restore' })
      assert.equal(heard().length, 3)
      assert.equal(camera.serialize()!.operatingMode!.motionEnabled, false)
      assert.equal(motionEnabled.value, false)
    })

    it('refuses a user pairing\'s write of a motion enabled cached without the admin-only mark, leaving the value and the policy', async () => {
      // The accessory as its cache holds it once saved with no admin-only mark on Motion Enabled, read back through the cache's JSON.
      const json = JSON.parse(JSON.stringify(Accessory.serialize(numberedAccessory(cameraOf())))) as SerializedAccessory
      const sensor = json.services.find(service => service.UUID === Service.MotionSensor.UUID)!
      const saved = sensor.characteristics.find(characteristic => characteristic.UUID === Characteristic.MotionEnabled.UUID)!

      delete saved.props.adminOnlyAccess

      const restored = Accessory.deserialize(json)
      const motionEnabled = restored.getService(Service.MotionSensor)!.getCharacteristic(Characteristic.MotionEnabled)

      assert.deepEqual(motionEnabled.props.adminOnlyAccess, [Access.WRITE])

      const camera = cameraOf()
      const accessory = numberedAccessory(camera, new IdentifierCache(USERNAME), restored)
      const changes = mock.fn()
      camera.on(CameraControllerEvents.OPERATING_MODE_CHANGED, changes)
      const pairings = AccessoryInfo.create(USERNAME)
      pairings.addPairedClient(ADMIN, Buffer.alloc(32, 1), PermissionTypes.ADMIN)
      pairings.addPairedClient(USER, Buffer.alloc(32, 2), PermissionTypes.USER)
      accessory._accessoryInfo = pairings

      const response = await new Promise((resolve) => {
        // @ts-expect-error: private access
        accessory.handleSetCharacteristics({ username: USER } as HAPConnection, {
          characteristics: [
            { aid: accessory.aid!, iid: motionEnabled.iid!, value: false },
          ],
        }, (_error: unknown, written: unknown) => resolve(written))
      })

      assert.deepEqual(response, {
        characteristics: [
          { aid: accessory.aid, iid: motionEnabled.iid, status: HAPStatus.INSUFFICIENT_PRIVILEGES },
        ],
      })
      assert.deepEqual(motionEnabled.props.adminOnlyAccess, [Access.WRITE])
      assert.equal(motionEnabled.value, true)
      assert.equal(camera.serialize()!.operatingMode!.motionEnabled, true)
      assert.equal(changes.mock.callCount(), 0)
    })

    it('leaves motion detected and motion enabled their service\'s listener alone after a removal, a motion detected write rewriting no list', () => {
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!
      camera.updateMotionDetected(true, [SECOND])

      camera.handleControllerRemoved()

      assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).listenerCount(CharacteristicEventTypes.CHANGE), 1)
      assert.equal(sensor.getCharacteristic(Characteristic.MotionEnabled).listenerCount(CharacteristicEventTypes.CHANGE), 1)

      sensor.updateCharacteristic(Characteristic.MotionDetected, false)

      assert.deepEqual(listed(sensor), [SECOND])
    })

    for (const { writer, write } of WRITERS) {
      it(`stores motion written by ${titleValue(writer)} while motion enabled reads on, the service forwarding one change to it`, async () => {
        const camera = cameraOf()
        configured(camera)
        const sensor = camera.motionService!
        const forwarded = motionForwarded(sensor)

        await write(sensor)

        assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, true)
        assert.deepEqual(forwarded, [
          {
            newValue: true,
            oldValue: false,
          },
        ])
      })
    }

    it('stores motion written on its motion detected after a removal, whatever motion enabled is written to after it', () => {
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!

      // Motion Enabled reads on as configured, so only a write of off after the removal shows a guard left behind.
      camera.handleControllerRemoved()
      sensor.getCharacteristic(Characteristic.MotionEnabled).updateValue(false)

      const forwarded = motionForwarded(sensor)

      sensor.getCharacteristic(Characteristic.MotionDetected).updateValue(true)

      assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, true)
      assert.deepEqual(forwarded, [
        {
          newValue: true,
          oldValue: false,
        },
      ])
    })

    it('adopts a cached owned sensor with one of each characteristic, its cached motion enabled off standing until the restore writes the field', () => {
      const saved = numberedAccessory(cameraOf())
      saved.getService(Service.MotionSensor)!.getCharacteristic(Characteristic.MotionEnabled).updateValue(false)
      const camera = cameraOf()
      const sensor = numberedAccessory(camera, new IdentifierCache(USERNAME), cachedAccessory(saved)).getService(Service.MotionSensor)!
      const motionEnabled = sensor.getCharacteristic(Characteristic.MotionEnabled)

      assert.equal(sensor.characteristics.filter(({ UUID }) => UUID === Characteristic.ContributingSensors.UUID).length, 1)
      assert.equal(sensor.characteristics.filter(({ UUID }) => UUID === Characteristic.MotionEnabled.UUID).length, 1)
      assert.equal(motionEnabled.value, false)

      camera.deserialize({
        streamManagements: [],
        operatingMode: {
          ...camera.serialize()!.operatingMode!,
          motionEnabled: true,
        },
      })

      assert.equal(motionEnabled.value, true)
    })

    describe('motion enabled off', () => {
      /* A cached accessory saved with its motion standing and its Motion Enabled as the row asks, each written into its serialized form, since the saved
       * camera's guard stores no motion written while Motion Enabled reads off, and a fresh camera configured on it, as a cached accessory restores at
       * startup with no stored operating mode.
       */
      function restoredStanding(motionEnabled: boolean): { camera: CameraController, sensor: Service } {
        const serialized = Accessory.serialize(numberedAccessory(cameraOf()))
        const savedSensor = serialized.services.find(({ UUID }) => UUID === Service.MotionSensor.UUID)!

        for (const characteristic of savedSensor.characteristics) {
          if (characteristic.UUID === Characteristic.MotionDetected.UUID) {
            characteristic.value = true
          }

          if (characteristic.UUID === Characteristic.MotionEnabled.UUID) {
            characteristic.value = motionEnabled
          }
        }

        const camera = cameraOf()

        return {
          camera,
          sensor: numberedAccessory(camera, new IdentifierCache(USERNAME), Accessory.deserialize(serialized)).getService(Service.MotionSensor)!,
        }
      }

      it('holds back reported motion and motion written directly, writing no characteristic and raising no problem for a refused report, and lets a '
        + 'reported clear through', async () => {
        const camera = cameraOf()
        configured(camera)
        const sensor = camera.motionService!

        await sensor.getCharacteristic(Characteristic.MotionEnabled).handleSetRequest(false, HUB)

        const writes = writesOf(sensor)
        const warn = mock.method(console, 'warn', () => undefined)

        // The refused report names a sensor the camera does not have beside its own, and reads neither.
        camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid, UNKNOWN])

        assert.deepEqual(writes, [])
        assert.equal(warn.mock.callCount(), 0)
        assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, false)

        // Motion the plugin writes directly is stored as no motion, and a reported clear lists none.
        sensor.updateCharacteristic(Characteristic.MotionDetected, true)

        assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, false)

        camera.updateMotionDetected(false)

        assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, false)
        assert.deepEqual(listed(sensor), [])
      })

      for (const { writer, read, write } of WRITERS) {
        it(`stores no motion for motion written by ${titleValue(writer)}, which the clip path does not hear and a read answers as none`, async () => {
          const camera = cameraOf()
          configured(camera)
          const sensor = camera.motionService!

          await sensor.getCharacteristic(Characteristic.MotionEnabled).handleSetRequest(false, HUB)

          const clip = mock.method(CMAFRecordingManagement.prototype, 'motionChanged')
          const forwarded = motionForwarded(sensor)
          const motionDetected = sensor.getCharacteristic(Characteristic.MotionDetected)

          await write(sensor)

          assert.equal(motionDetected.value, false)
          // A write forwards one change of no motion to no motion, and a read handler's answer forwards none.
          assert.deepEqual(forwarded, read
            ? []
            : [
                {
                  newValue: false,
                  oldValue: false,
                },
              ])
          assert.deepEqual(listed(sensor), [])
          assert.equal(clip.mock.callCount(), 0)
          assert.equal(await motionDetected.handleGetRequest(HUB), false)
        })
      }

      it('answers no motion to a hub\'s read of motion assigned directly to motion detected\'s value, with no read handler', async () => {
        const camera = cameraOf()
        configured(camera)
        const sensor = camera.motionService!
        const motionDetected = sensor.getCharacteristic(Characteristic.MotionDetected)

        await sensor.getCharacteristic(Characteristic.MotionEnabled).handleSetRequest(false, HUB)
        motionDetected.value = true

        assert.equal(await motionDetected.handleGetRequest(HUB), false)
      })

      it('clears standing motion at a hub write of motion enabled off, writing an empty list and then motion detected false, and hands the clip path '
        + 'the clear', async () => {
        const clip = mock.method(CMAFRecordingManagement.prototype, 'motionChanged')
        const camera = cameraOf()
        configured(camera)
        const sensor = camera.motionService!

        camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])

        const writes = writesOf(sensor)

        await sensor.getCharacteristic(Characteristic.MotionEnabled).handleSetRequest(false, HUB)

        assert.deepEqual(writes, ['contributing sensors', 'motion detected'])
        assert.deepEqual(listed(sensor), [])
        assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, false)
        assert.deepEqual(callArguments(clip), [
          [true],
          [false],
        ])
      })

      it('clears the motion a cached accessory restored standing at a restore of motion enabled off', () => {
        const { camera, sensor } = restoredStanding(true)

        assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, true)
        assert.deepEqual(listed(sensor), [FIRST, SECOND])

        camera.deserialize({
          streamManagements: [],
          operatingMode: {
            ...camera.serialize()!.operatingMode!,
            motionEnabled: false,
          },
        })

        assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, false)
        assert.deepEqual(listed(sensor), [])
      })

      it('clears the motion a cached accessory restored standing beside motion enabled off at its configure, with no stored operating mode', () => {
        const { sensor } = restoredStanding(false)

        assert.equal(sensor.getCharacteristic(Characteristic.MotionEnabled).value, false)
        assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, false)
        assert.deepEqual(listed(sensor), [])
      })

      it('raises nothing as motion enabled turns on again, and the next report of motion passes', async () => {
        const camera = cameraOf()
        configured(camera)
        const sensor = camera.motionService!
        const motionEnabled = sensor.getCharacteristic(Characteristic.MotionEnabled)

        await motionEnabled.handleSetRequest(false, HUB)
        camera.updateMotionDetected(true)

        const writes = writesOf(sensor)

        await motionEnabled.handleSetRequest(true, HUB)

        assert.deepEqual(writes, [])
        assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, false)

        camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])

        assert.equal(sensor.getCharacteristic(Characteristic.MotionDetected).value, true)
        assert.deepEqual(listed(sensor), [SECOND])
      })
    })

    it('serializes the base fields alone in the operating mode of a camera without the block', () => {
      const camera = cameraOf(createCameraControllerOptions())
      configured(camera)

      assert.deepEqual(Object.keys(camera.serialize()!.operatingMode!), [
        'recordingActive',
        'recordingAudioActive',
        'eventSnapshotsActive',
        'homeKitCameraActive',
        'periodicSnapshotsActive',
      ])
    })
  })
})
