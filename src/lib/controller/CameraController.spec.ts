import type { Mock } from 'node:test'

import type { BufferCamera, ScriptedTierDelegate } from '../../test-utils/cameraFixtures.js'
import type { CharacteristicValue, Nullable, WithUUID } from '../../types.js'
import type { SerializedAccessory } from '../Accessory.js'
import type { CameraReporter } from '../camera/diagnostics/CameraReporter.js'
import type { CameraProblem } from '../camera/diagnostics/problems.js'
import type { Resolution } from '../camera/index.js'
import type { OperatingModeChange, OperatingModePolicy, StreamingEnabledChange } from '../camera/OperatingModePolicy.js'
import type { BufferRecorder, RecordingAdmission } from '../camera/recording/BufferRecorder.js'
import type { ServedRecording, ServedRecordings } from '../camera/recording/ServedRecording.js'
import type { CameraVideoTier, MultiTierStreamingDelegate, TalkbackSink, TierStream } from '../camera/StreamingOptions.js'
import type { CharacteristicChange, CharacteristicProps } from '../Characteristic.js'
import type { RecordingProvisioningEntry } from '../model/RecordingProvisioning.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type {
  CameraBufferRecordingOptions,
  CameraControllerCapabilitiesOptions,
  CameraControllerOptions,
  CameraControllerServiceMap,
  CameraControllerState,
  CameraRecordingEnd,
  CameraSnapshotRefusal,
} from './index.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { generateKeyPairSync } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { callArguments } from '../../test-utils/callArguments.js'
import {
  bufferCamera,
  buildEmitterConnection,
  capabilitiesCameraOptions,
  createCameraControllerOptions,
  endedOf,
  endsOf,
  FIRST_VIDEO_SENSOR,
  frames,
  handPublishedContext,
  idleStreaming,
  keptRunning,
  MOCK_IMAGE,
  MockDelegate,
  mockRecordingOptions,
  mockStreamingOptions,
  motionZonesFunction,
  NUMBERED_ACCESSORY_UUID,
  NUMBERED_USERNAME,
  numberedAccessory,
  numbersOf,
  recordedAlone,
  recordingUses,
  restartHarness,
  savedMapOf,
  scriptedTierDelegate,
  SECOND_VIDEO_SENSOR,
  snapshotFunction,
  streamsOf,
  twoSensorCameraOptions,
  unscriptedStart,
  videoSensor,
} from '../../test-utils/cameraFixtures.js'
import { CertificateAuthority } from '../../test-utils/certificateAuthority.js'
import { fakeTime } from '../../test-utils/clock/fakeTime.js'
import { DataStreamClient } from '../../test-utils/dataStreamClient.js'
import { captureDebug, captureDebugEvents } from '../../test-utils/engineDebug.js'
import { TIER_STREAM_PARAMETER_SETS, tierPicture, tierStreamFragment, tierStreamInitialization } from '../../test-utils/mp4Fixtures.js'
import { problemsOf } from '../../test-utils/reporterFixtures.js'
import { afterRow } from '../../test-utils/runner/afterRow.js'
import { titleValue } from '../../test-utils/runner/titleValue.js'
import { deferred, settle } from '../../test-utils/settle.js'
import { failedWriteWarning, failWrites, storedText } from '../../test-utils/storeFixtures.js'
import { Accessory, Categories, MDNSAdvertiser } from '../Accessory.js'
import { Bridge } from '../Bridge.js'
import { TierKeeper } from '../camera/buffer/TierKeeper.js'
import { decodeCameraClientCertificateStatus } from '../camera/capabilities/provisioning.js'
import { CameraVideoQuality } from '../camera/capabilities/streamTiers.js'
import { CameraZoneApplicationMethod, encodeCameraZones } from '../camera/capabilities/zones.js'
import { onCameraProblem } from '../camera/diagnostics/problems.js'
import { CameraSensorIntent, EventTriggerOption, H264Profile } from '../camera/index.js'
import { MotionZonesManagement } from '../camera/MotionZonesManagement.js'
import { CMAFRecordingManagement } from '../camera/recording/CMAFRecordingManagement.js'
import { TierTable } from '../camera/TierTable.js'
import { Access, Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { HDSProtocolSpecificErrorReason, HDSStatus, Protocols, Topics } from '../datastream/index.js'
import { HAPStatus } from '../HAPServer.js'
import { AccessoryInfo, PermissionTypes } from '../model/AccessoryInfo.js'
import { ControllerStorage } from '../model/ControllerStorage.js'
import { HAPStorage } from '../model/HAPStorage.js'
import { RecordingProvisioning } from '../model/RecordingProvisioning.js'
import { Service, ServiceEventTypes } from '../Service.js'
import { generateEd25519KeyPair } from '../util/hapCrypto.js'
import { HapStatusError } from '../util/hapStatusError.js'
import * as uuid from '../util/uuid.js'
import { CameraController, CameraControllerEvents, DoorbellController, ResourceRequestReason } from './index.js'

import '../definitions/index.js'

const SELECTED_CONFIGURATION = 'AR0BBKAPAAACCAEAAAAAAAAAAwsBAQACBgEEoA8AAAIkAQEAAhIBAQECAQIDBNAHAAAEBKAPAAADCwECsAQCAkAGAwEYAxQBAQACDwEBAQIBAAMBAwQEQAAAAA=='

describe('CameraController', () => {
  let controller: CameraController

  beforeEach(() => {
    controller = new CameraController(createCameraControllerOptions())

    // basic controller init
    controller.constructServices()
    controller.configureServices()
  })

  it('init', () => {
    assert.equal(controller.recordingManagement?.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).value, Characteristic.HomeKitCameraActive.ON)
    assert.equal(controller.recordingManagement?.operatingModeService.getCharacteristic(Characteristic.PeriodicSnapshotsActive).value, 1)
    assert.equal(controller.recordingManagement?.operatingModeService.getCharacteristic(Characteristic.EventSnapshotsActive).value, 1)

    assert.equal(controller.recordingManagement?.recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive).value, 0)

    assert.equal(controller.recordingManagement?.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.INACTIVE)

    for (const streamManagement of controller.streamManagements) {
      assert.equal(streamManagement.getService().getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)
    }

    assert.ok(controller.motionService?.testCharacteristic(Characteristic.StatusActive))
    assert.deepEqual(controller.motionService!.getCharacteristic(Characteristic.StatusActive).value, true)

    assert.ok(controller.occupancyService?.testCharacteristic(Characteristic.StatusActive))
    assert.deepEqual(controller.occupancyService!.getCharacteristic(Characteristic.StatusActive).value, true)
  })

  describe('initWithServices', () => {
    it('should add a motion and occupancy sensor which were enabled for a saved camera', () => {
      const withoutSensors = createCameraControllerOptions()
      withoutSensors.sensors = undefined
      const savedServices = new CameraController(withoutSensors).constructServices()
      assert.equal(savedServices.motionService, undefined)
      assert.equal(savedServices.occupancyService, undefined)

      const restored = new CameraController(createCameraControllerOptions())
      const updated = restored.initWithServices(savedServices)

      assert.equal(updated?.motionService, restored.motionService)
      assert.equal(updated?.occupancyService, restored.occupancyService)
      assert.ok(updated?.motionService instanceof Service.MotionSensor)
      assert.ok(updated?.occupancyService instanceof Service.OccupancySensor)
    })

    it('should not report a change when the saved camera already has its sensors', () => {
      const savedServices = new CameraController(createCameraControllerOptions()).constructServices()

      assert.equal(new CameraController(createCameraControllerOptions()).initWithServices(savedServices), undefined)
    })

    it('should unlink a manually supplied sensor which was replaced or dropped from the recording management', () => {
      const suppliedMotion = new Service.MotionSensor('Supplied Motion', 'supplied-motion')
      const suppliedOccupancy = new Service.OccupancySensor('Supplied Occupancy', 'supplied-occupancy')
      const savedOptions = createCameraControllerOptions()
      savedOptions.sensors = { motion: suppliedMotion, occupancy: suppliedOccupancy }
      const savedServices = new CameraController(savedOptions).constructServices()
      const recordingManagement = savedServices.cameraEventRecordingManagement!
      assert.ok([suppliedMotion, suppliedOccupancy].every(sensor => recordingManagement.linkedServices.includes(sensor)))

      const replacement = new Service.MotionSensor('Replacement Motion', 'replacement-motion')
      const options = createCameraControllerOptions()
      options.sensors = { motion: replacement }
      new CameraController(options).initWithServices(savedServices)

      assert.ok(recordingManagement.linkedServices.includes(replacement))
      assert.ok(!recordingManagement.linkedServices.includes(suppliedMotion))
      assert.ok(!recordingManagement.linkedServices.includes(suppliedOccupancy))
    })

    it('should keep the links of the sensors the plugin supplies again and of the sensors the controller made', () => {
      const suppliedMotion = new Service.MotionSensor('Supplied Motion', 'supplied-motion')
      const savedOptions = createCameraControllerOptions()
      savedOptions.sensors = { motion: suppliedMotion, occupancy: true }
      const savedServices = new CameraController(savedOptions).constructServices()
      const recordingManagement = savedServices.cameraEventRecordingManagement!
      const madeOccupancy = savedServices.occupancyService!

      const options = createCameraControllerOptions()
      options.sensors = { motion: suppliedMotion, occupancy: true }
      new CameraController(options).initWithServices(savedServices)

      assert.ok([suppliedMotion, madeOccupancy].every(sensor => recordingManagement.linkedServices.includes(sensor)))
    })
  })

  describe('controllers made over one service map', () => {
    // Each listener a characteristic of the map's services holds, by service, characteristic and event, a count of none left out.
    function listenersOf(map: CameraControllerServiceMap): Record<string, number> {
      const counts: Record<string, number> = {}

      for (const service of Object.values(map).filter(candidate => candidate !== undefined)) {
        for (const characteristic of service.characteristics) {
          for (const event of [CharacteristicEventTypes.GET, CharacteristicEventTypes.SET, CharacteristicEventTypes.CHANGE]) {
            if (characteristic.listenerCount(event) > 0) {
              counts[`${service.getServiceId()} ${characteristic.displayName} ${event}`] = characteristic.listenerCount(event)
            }
          }
        }
      }

      return counts
    }

    for (const { form, options } of [
      {
        form: 'legacy',
        options: (): CameraControllerOptions => createCameraControllerOptions(),
      },
      {
        form: 'modern',
        options: (): CameraControllerOptions => bufferCamera().options,
      },
    ]) {
      it(`leaves each characteristic of a ${form} camera as many listeners as its first configure did, over three controllers torn down and made again`, () => {
        const first = new CameraController(options())
        const map = savedMapOf(first)

        first.configureServices()

        const afterFirst = listenersOf(map)
        let standing = first

        for (let round = 0; round < 3; round++) {
          standing.handleControllerRemoved()
          standing = new CameraController(options())
          standing.initWithServices(map)
          standing.configureServices()
        }

        assert.deepEqual(listenersOf(map), afterFirst)
        standing.handleControllerRemoved()
      })
    }
  })

  // The service map a camera with the block constructs, which holds its Camera Capabilities service, the camera torn down as the row ends.
  function modernMap(): { camera: CameraController, map: CameraControllerServiceMap } {
    const camera = new CameraController(bufferCamera().options)

    afterRow(() => camera.handleControllerRemoved())

    return {
      camera,
      map: savedMapOf(camera),
    }
  }

  describe('keptCapabilityKeys', () => {
    it('answers no key for a camera with the block, whose map holds its Camera Capabilities service', () => {
      const { camera, map } = modernMap()

      assert.ok(map['cameraCapabilities:cameraCapabilities'] instanceof Service.CameraCapabilities)
      assert.deepEqual(camera.keptCapabilityKeys(map), [])
    })

    it('answers the Camera Capabilities key for a camera without the block whose map holds the service', () => {
      const { map } = modernMap()

      assert.deepEqual(new CameraController(createCameraControllerOptions()).keptCapabilityKeys(map), ['cameraCapabilities:cameraCapabilities'])
    })

    it('answers no key for a camera without the block whose map holds no Camera Capabilities service', () => {
      const legacy = new CameraController(createCameraControllerOptions())

      assert.deepEqual(legacy.keptCapabilityKeys(savedMapOf(legacy)), [])
    })
  })

  describe('buildKeptCapabilities', () => {
    it('builds for a camera without the block the Camera Capabilities service listing no video sensors at the specification version, on the definition\'s '
      + 'characteristics alone and under its key in the map handed, which then leads with it', () => {
      const legacy = new CameraController(createCameraControllerOptions())
      const map = savedMapOf(legacy)
      const keys = Object.keys(map)
      const service = legacy.buildKeptCapabilities(map)

      assert.ok(service instanceof Service.CameraCapabilities)
      assert.equal(map['cameraCapabilities:cameraCapabilities'], service)
      assert.deepEqual(Object.keys(map), ['cameraCapabilities:cameraCapabilities', ...keys])
      assert.equal(service!.getCharacteristic(Characteristic.Version).value, '17.99')
      assert.equal(service!.getCharacteristic(Characteristic.CameraCapabilitiesData).value, Buffer.from('0101010200', 'hex').toString('base64'))
      assert.deepEqual(
        service!.characteristics.map(characteristic => characteristic.UUID),
        new Service.CameraCapabilities('', '').characteristics.map(characteristic => characteristic.UUID),
      )
      assert.deepEqual(legacy.keptCapabilityKeys(map), ['cameraCapabilities:cameraCapabilities'])
    })

    it('builds nothing for a camera with the block, and leaves the map as it was handed', () => {
      const { camera } = modernMap()
      const legacy = new CameraController(createCameraControllerOptions())
      const map = savedMapOf(legacy)
      const entries = Object.entries(map)

      assert.equal(camera.buildKeptCapabilities(map), undefined)
      assert.deepEqual(Object.entries(map), entries)
    })

    it('builds nothing for a camera without the block whose map holds a Camera Capabilities service, and leaves the map as it was handed', () => {
      const { map } = modernMap()
      const entries = Object.entries(map)

      assert.equal(new CameraController(createCameraControllerOptions()).buildKeptCapabilities(map), undefined)
      assert.deepEqual(Object.entries(map), entries)
    })
  })

  describe('retrieveEventTriggerOptions', () => {
    it('with motion service', () => {
      // @ts-expect-error (private access)
      assert.equal(controller.recordingManagement?.eventTriggerOptions, EventTriggerOption.MOTION)
    })

    it('with motion service and doorbell', () => {
      const doorbell = new DoorbellController(createCameraControllerOptions())
      doorbell.constructServices()
      doorbell.configureServices()

      // @ts-expect-error (private access)
      assert.equal(doorbell.recordingManagement?.eventTriggerOptions, EventTriggerOption.MOTION | EventTriggerOption.DOORBELL)
    })

    it('with motion service and doorbell and override', () => {
      const options = {
        ...mockRecordingOptions,
        overrideEventTriggerOptions: [EventTriggerOption.MOTION],
      }
      const doorbell = new DoorbellController(createCameraControllerOptions(options))
      doorbell.constructServices()
      doorbell.configureServices()

      // @ts-expect-error (private access)
      assert.equal(doorbell.recordingManagement?.eventTriggerOptions, EventTriggerOption.MOTION | EventTriggerOption.DOORBELL)
    })

    it('with motion service and doorbell specified as override', () => {
      const options = {
        ...mockRecordingOptions,
        overrideEventTriggerOptions: [EventTriggerOption.DOORBELL],
      }
      const camera = new CameraController(createCameraControllerOptions(options))
      camera.constructServices()
      camera.configureServices()

      // @ts-expect-error (private access)
      assert.equal(camera.recordingManagement?.eventTriggerOptions, EventTriggerOption.MOTION | EventTriggerOption.DOORBELL)
    })
  })

  describe('the forms of the options', () => {
    const delegate = new MockDelegate()
    const { recording } = createCameraControllerOptions()

    // The cameras a row builds, removed after it. No policy or keeper outlives its row.
    const cameras: CameraController[] = []

    afterEach(() => {
      for (const camera of cameras.splice(0)) {
        camera.handleControllerRemoved()
      }
    })

    // A camera with the block whose delegate is the one given, over the first sensor alone.
    function blockCamera(streamingDelegate: MultiTierStreamingDelegate): CameraController {
      const camera = new CameraController(capabilitiesCameraOptions({
        streaming: { delegate: streamingDelegate },
        videoSensors: [FIRST_VIDEO_SENSOR],
      }))

      cameras.push(camera)

      return camera
    }

    it('throws a TypeError naming each member of the other form, the legacyMode, a missing motion sensor and a block without its snapshot function, '
      + 'the block\'s own members first, and builds a doorbell with the block and no motion sensor', () => {
      const block = twoSensorCameraOptions()
      const beside = (member: string): TypeError => new TypeError(`A camera with the camera capabilities block streams through the block and takes no ${member} `
        + 'option.')
      const needs = (member: string): TypeError => new TypeError(`A camera without the camera capabilities block needs its ${member} option, since it streams `
        + 'through its legacy stream management.')
      const motion = new TypeError('A camera with the camera capabilities block that records needs a motion sensor in its sensors option, since a hub starts '
        + 'its recordings at motion.')
      const legacyMode = new TypeError('A camera with the camera capabilities block takes no legacyMode, since it always publishes its Microphone.')

      // @ts-expect-error The types refuse the legacy streaming delegate beside the block.
      assert.throws(() => new CameraController({ ...block, delegate }), (thrown: unknown) => isDeepStrictEqual(thrown, beside('delegate')))
      assert.throws(
        // @ts-expect-error The types refuse the legacy streaming options beside the block.
        () => new CameraController({ ...block, streamingOptions: mockStreamingOptions }),
        (thrown: unknown) => isDeepStrictEqual(thrown, beside('streamingOptions')),
      )
      // @ts-expect-error The types refuse a legacy stream count beside the block.
      assert.throws(() => new CameraController({ ...block, cameraStreamCount: 2 }), (thrown: unknown) => isDeepStrictEqual(thrown, beside('cameraStreamCount')))
      // @ts-expect-error The types refuse the top-level recording option beside the block.
      assert.throws(() => new CameraController({ ...block, recording }), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
        'A camera with the camera capabilities block states its recording in the block and takes no top-level recording option.',
      )))
      assert.throws(() => new CameraController(block, true), (thrown: unknown) => isDeepStrictEqual(thrown, legacyMode))

      for (const sensors of [
        undefined,
        { occupancy: true },
        { motion: false },
      ]) {
        assert.throws(() => new CameraController({ ...block, sensors }), (thrown: unknown) => isDeepStrictEqual(thrown, motion))
      }

      // @ts-expect-error The types refuse options of neither form.
      assert.throws(() => new CameraController({}), (thrown: unknown) => isDeepStrictEqual(thrown, needs('delegate')))
      // @ts-expect-error The types refuse a legacy streaming delegate without its options.
      assert.throws(() => new CameraController({ delegate }), (thrown: unknown) => isDeepStrictEqual(thrown, needs('streamingOptions')))
      // @ts-expect-error The types refuse legacy streaming options without their delegate.
      assert.throws(() => new CameraController({ streamingOptions: mockStreamingOptions }), (thrown: unknown) => isDeepStrictEqual(thrown, needs('delegate')))
      assert.throws(() => new CameraController({
        ...block,
        // @ts-expect-error The types refuse a block whose snapshot is no function.
        cameraCapabilities: { ...block.cameraCapabilities, snapshot: 'picture' },
      }), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
        'The camera capabilities block has no snapshot function, which answers every snapshot a hub asks for.',
      )))

      // The block's own members are read before the members beside it, those before the legacyMode, and the legacyMode before the motion sensor.
      assert.throws(() => new CameraController({
        ...block,
        // @ts-expect-error The types refuse a block whose snapshot is no function.
        cameraCapabilities: { ...block.cameraCapabilities, snapshot: undefined },
        delegate,
      }), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
        'The camera capabilities block has no snapshot function, which answers every snapshot a hub asks for.',
      )))
      // @ts-expect-error The types refuse the legacy streaming delegate beside the block.
      assert.throws(() => new CameraController({ ...block, delegate, sensors: {} }, true), (thrown: unknown) => isDeepStrictEqual(thrown, beside('delegate')))
      assert.throws(() => new CameraController({ ...block, sensors: {} }, true), (thrown: unknown) => isDeepStrictEqual(thrown, legacyMode))

      // A doorbell needs no motion sensor, and a plugin's own subclass of the camera controller is refused as the base is.
      class PluginCamera extends CameraController {}

      const doorbell = new DoorbellController({ ...block, sensors: undefined })

      cameras.push(doorbell)

      assert.equal(doorbell.motionService, undefined)
      assert.throws(() => new PluginCamera({ ...block, sensors: {} }), (thrown: unknown) => isDeepStrictEqual(thrown, motion))
    })

    it('builds a camera with the block with no legacy stream, its Microphone always and its Speaker exactly where its delegate has talkbackStarted, '
      + 'fresh and restored over a legacy camera\'s saved map, and saves no legacy stream', () => {
      // A delegate written as a class, whose prototype carries talkbackStarted, and one written as an object without it.
      class TalkingDelegate implements MultiTierStreamingDelegate {
        tierDemandStarted(): void {}

        talkbackStarted(): TalkbackSink | undefined {
          return undefined
        }
      }

      for (const [streamingDelegate, speaker] of [
        [
          new TalkingDelegate(),
          true,
        ],
        [
          {
            tierDemandStarted: () => undefined,
          },
          false,
        ],
      ] as const) {
        const fresh = blockCamera(streamingDelegate)
        const built = fresh.constructServices()

        fresh.configureServices()

        const legacy = new CameraController(createCameraControllerOptions())

        cameras.push(legacy)

        const saved = savedMapOf(legacy)

        assert.ok(['speaker', 'streamManagement0', 'streamManagement1'].every(key => Object.keys(saved).includes(key)))

        const restoredCamera = blockCamera(streamingDelegate)
        const restored = restoredCamera.initWithServices(saved)!

        restoredCamera.configureServices()

        for (const [camera, map] of [
          [fresh, built],
          [restoredCamera, restored],
        ] as const) {
          assert.deepEqual(Object.keys(map).filter(key => key.startsWith('streamManagement')), [])
          assert.deepEqual(camera.streamManagements, [])
          assert.equal(map.microphone?.UUID, Service.Microphone.UUID)
          assert.equal(map.speaker?.UUID, speaker ? Service.Speaker.UUID : undefined)
          assert.deepEqual(camera.serialize()!.streamManagements, [])
        }
      }
    })

    it('keeps a legacy camera\'s service map keys and order at a construct and at a restore from an empty map, and its saved state, as the base has '
      + 'them, the restore inserting the sensors it creates after the recording keys', () => {
      const constructed = new CameraController(createCameraControllerOptions())
      const restored = new CameraController(createCameraControllerOptions())
      const restoredMap: CameraControllerServiceMap = {}

      cameras.push(constructed, restored)

      assert.deepEqual(Object.keys(constructed.constructServices()), [
        'microphone',
        'speaker',
        'motionService',
        'occupancyService',
        'cameraEventRecordingManagement',
        'cameraOperatingMode',
        'dataStreamTransportManagement',
        'streamManagement0',
        'streamManagement1',
      ])

      restored.initWithServices(restoredMap)

      assert.deepEqual(Object.keys(restoredMap), [
        'streamManagement0',
        'streamManagement1',
        'microphone',
        'speaker',
        'cameraEventRecordingManagement',
        'cameraOperatingMode',
        'dataStreamTransportManagement',
        'motionService',
        'occupancyService',
      ])

      for (const camera of [constructed, restored]) {
        assert.equal(JSON.stringify(camera.serialize()), '{"streamManagements":[{"id":0,"active":true},{"id":1,"active":true}],"recordingManagement":'
        + '{"configurationHash":{"algorithm":"sha256","hash":"d1ccc6e88cfbb142ff81d235b3c9af110bca0a65c6b318d090d067c3d602f5eb"}},"operatingMode":'
        + '{"recordingActive":false,"recordingAudioActive":false,"eventSnapshotsActive":true,"homeKitCameraActive":true,"periodicSnapshotsActive":true}}')
      }
    })
  })

  describe('the switch at a restart', () => {
    /* The legacy camera, with its legacy streams, its Microphone and Speaker and its legacy recording, and the camera with the block over the first and
     * second video sensors, whose delegate takes talkback, which is why it keeps the Speaker. Each gives the motion sensor and the occupancy sensor where the row
     * says, and a switch into a camera that gives the occupancy sensor creates it at the restore.
     */
    const legacyCamera = (occupancy = true): CameraController => new CameraController({
      ...createCameraControllerOptions(),
      sensors: { motion: true, occupancy },
    })
    const blockCamera = (occupancy = true): CameraController => new CameraController({
      ...capabilitiesCameraOptions({
        videoSensors: [FIRST_VIDEO_SENSOR, SECOND_VIDEO_SENSOR],
        streaming: {
          delegate: scriptedTierDelegate(),
        },
      }),
      sensors: { motion: true, occupancy },
    })

    // The numbers of the recording configuration's characteristics, which only a legacy camera's recording service carries.
    const CONFIGURATION_TYPES = [
      Characteristic.SupportedCameraRecordingConfiguration,
      Characteristic.SupportedVideoRecordingConfiguration,
      Characteristic.SupportedAudioRecordingConfiguration,
      Characteristic.SelectedCameraRecordingConfiguration,
    ]
    const CONFIGURATION_IDS = CONFIGURATION_TYPES.map(({ UUID }) => `${Service.CameraRecordingManagement.UUID}|${UUID}`)

    // The Camera Capabilities service's key, and the value it carries on a camera without the block: the version and a Camera Sensors item of zero length.
    const CAMERA_CAPABILITIES = 'cameraCapabilities:cameraCapabilities'
    const NO_SENSORS = Buffer.from('0101010200', 'hex').toString('base64')

    // The keys of the camera's service map an accessory saved, the camera being its one controller.
    function savedKeysOf(accessory: Accessory): string[] {
      return Object.keys(Accessory.serialize(accessory).controllers![0].services)
    }

    // Every number one accessory holds that the other did not, each above every number the other held.
    function addedAbove(held: Record<string, number>, numbers: Record<string, number>): boolean {
      const highest = Math.max(...Object.values(held))

      return Object.entries(numbers).every(([id, number]) => (id in held) || (number > highest))
    }

    // The numbers an accessory holds under its Camera Capabilities service: the service's own and each of its characteristics'.
    function capabilityNumbersOf(accessory: Accessory): Record<string, number> {
      return Object.fromEntries(Object.entries(numbersOf(accessory)).filter(([id]) => id.startsWith(Service.CameraCapabilities.UUID)))
    }

    function motionCharacteristicsOf(accessory: Accessory): boolean[] {
      const sensor = accessory.getService(Service.MotionSensor)!

      return [Characteristic.ContributingSensors, Characteristic.MotionEnabled].map(type => sensor.testCharacteristic(type))
    }

    // The authority the provisioning rows' credentials are issued under.
    const authority = new CertificateAuthority()

    // A whole provisioning entry, as the hubs leave a camera that ran with the block: a credential valid for sixty days, a Camera Key, a publishing point
    // and the marks. A camera with the block that loads it reads no update needed.
    function wholeEntry(): RecordingProvisioningEntry {
      const day = 24 * 60 * 60 * 1000
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })

      return {
        cameraKey: {
          key: Buffer.alloc(32, 0x5A),
          keyNumber: 7n,
        },
        clipMark: 9n,
        credential: {
          ca: authority.certificate,
          certificate: authority.issue(publicKey, new Date(Date.now() - day), new Date(Date.now() + 60 * day)),
          privateKey,
        },
        publishingPoint: {
          serverCACertificates: [
            {
              certificate: Buffer.from('3082a1', 'hex'),
            },
          ],
          url: 'https://ingest.example/v1/token/',
        },
        sequenceMark: 5n,
      }
    }

    // Every camera's entry the record stores under a username, as stored.
    function storedEntries(username: string): Record<string, unknown> {
      const stored = HAPStorage.storage().getItem(RecordingProvisioning.persistKey(username)) as { accessories?: Record<string, unknown> } | undefined

      return stored?.accessories ?? {}
    }

    // Each switch row runs with the camera configured before its publish and after it, the order Homebridge restores a cached accessory in: it publishes
    // the accessory and then configures the camera, which means the number rises at the configure's pass rather than at the publish.
    const ORDERS = [
      ['before its publish', 'before'],
      ['after its publish, as Homebridge restores a cached accessory, publishes it and then configures it', 'after'],
    ] as const

    for (const [when, configure] of ORDERS) {
      it('drops the legacy streams of a legacy camera restored with the block and adds the block and the sensor it creates above every number '
        + 'held, keeping every other number but the recording configuration\'s, the motion sensor gaining the block\'s characteristics, the saved streams '
        + `and selection leaving, the operating mode carried and the configuration number raised once, the camera configured ${when}`, async () => {
        const harness = restartHarness()
        const legacy = legacyCamera(false)
        const first = await harness.run(legacy, configure, () => {
          legacy.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration)
            .setValue(SELECTED_CONFIGURATION)
          legacy.recordingManagement!.operatingModeService.setCharacteristic(Characteristic.EventSnapshotsActive, false)
        })
        const held = numbersOf(first.accessory)
        const stored = legacy.serialize()!

        assert.partialDeepStrictEqual(stored, {
          streamManagements: [
            { id: 0, active: true },
            { id: 1, active: true },
          ],
          recordingManagement: { selectedConfiguration: SELECTED_CONFIGURATION },
        })
        assert.equal(stored.streamManagements.length, 2)

        const block = blockCamera()
        const restore = mock.method(block, 'deserialize')
        const warn = mock.method(console, 'warn')

        afterRow(() => {
          warn.mock.restore()
        })

        const second = await harness.run(block, configure)
        const numbers = numbersOf(second.accessory)
        const kept = Object.fromEntries(Object.entries(held).filter(([id]) => !id.startsWith(Service.CameraRTPStreamManagement.UUID)
          && !CONFIGURATION_IDS.includes(id)))

        assert.deepEqual(savedKeysOf(second.accessory).filter(key => key.startsWith('streamManagement')), [])
        assert.deepEqual(Object.keys(numbers).filter(id => id.startsWith(Service.CameraRTPStreamManagement.UUID) || CONFIGURATION_IDS.includes(id)), [])
        assert.ok(savedKeysOf(second.accessory).some(key => key.startsWith('cameraCapabilities:')))
        assert.partialDeepStrictEqual(numbers, kept)
        assert.equal(addedAbove(held, numbers), true)
        assert.ok(Object.keys(kept).includes(second.accessory.getService(Service.Speaker)!.getServiceId()))
        assert.ok(second.accessory.services.includes(block.occupancyService!))
        assert.ok(block.occupancyService!.iid! > Math.max(...Object.values(held)))
        assert.deepEqual(motionCharacteristicsOf(first.accessory), [false, false])
        assert.deepEqual(motionCharacteristicsOf(second.accessory), [true, true])

        const restored = callArguments(restore).map(([state]) => state)

        assert.partialDeepStrictEqual(restored, [
          {
            streamManagements: [
              { id: 0, active: true },
              { id: 1, active: true },
            ],
            recordingManagement: { selectedConfiguration: SELECTED_CONFIGURATION },
          },
        ])
        assert.deepEqual(restored.map(({ streamManagements }) => streamManagements.length), [2])
        assert.deepEqual(callArguments(warn).filter(([line]) => String(line).startsWith('Could not initialize controller')), [])
        // @ts-expect-error: private access
        assert.equal(block.recordingManagement!.selectedConfiguration, undefined)
        assert.partialDeepStrictEqual(block.serialize()!.operatingMode, { eventSnapshotsActive: false })
        assert.deepEqual([second.atPublish, second.afterPass], configure === 'before'
          ? [first.afterPass + 1, first.afterPass + 1]
          : [first.afterPass, first.afterPass + 1])
      })
    }

    for (const [when, configure] of ORDERS) {
      it('drops every service of the block but Camera Capabilities from a camera restored without it and builds legacy streams and the sensor '
        + 'it creates above every number held, keeping every number held under an id it still carries, the recording service regaining the configuration\'s '
        + 'characteristics, the motion sensor losing the block\'s characteristics, the block\'s saved slices and its provisioning record\'s marks carried and '
        + `the configuration number raised once, the camera configured ${when}`, async () => {
        const harness = restartHarness()
        const block = blockCamera(false)
        const first = await harness.run(block, configure, (accessory) => {
          accessory.getServiceById(Service.CameraMultiTierRTPStreamManagement, FIRST_VIDEO_SENSOR.uuid.toLowerCase())!
            .setCharacteristic(Characteristic.StreamingEnabled, false)
        })
        const held = numbersOf(first.accessory)
        const slices = {
          multiTierStreamManagements: block.serialize()!.multiTierStreamManagements,
          webRTCStreamManagements: block.serialize()!.webRTCStreamManagements,
        }
        const savedServices = Accessory.serialize(first.accessory).controllers![0].services
        const blockIds = Object.keys(savedServices).filter(key => key.startsWith('cameraCapabilities:')).map(key => savedServices[key])

        RecordingProvisioning.save(harness.username, first.accessory.UUID, wholeEntry())

        const legacy = legacyCamera()
        const second = await harness.run(legacy, configure)
        const numbers = numbersOf(second.accessory)
        const kept = Object.fromEntries(Object.entries(held).filter(([id]) => id in numbers))
        const recording = second.accessory.getService(Service.CameraRecordingManagement)!

        assert.partialDeepStrictEqual(slices.multiTierStreamManagements, {
          [FIRST_VIDEO_SENSOR.uuid.toLowerCase()]: { streamingEnabled: false },
        })
        assert.ok(blockIds.length > 1)
        assert.deepEqual(savedKeysOf(second.accessory).filter(key => key.startsWith('cameraCapabilities:')), [CAMERA_CAPABILITIES])
        assert.deepEqual(blockIds.filter(id => second.accessory.services.some(service => service.getServiceId() === id)), [savedServices[CAMERA_CAPABILITIES]])
        assert.deepEqual(legacy.streamManagements.map(stream => stream.getService().iid! > Math.max(...Object.values(held))), [true, true])
        assert.ok(second.accessory.services.includes(legacy.occupancyService!))
        assert.ok(legacy.occupancyService!.iid! > Math.max(...Object.values(held)))
        assert.partialDeepStrictEqual(numbers, kept)
        assert.equal(addedAbove(held, numbers), true)
        assert.deepEqual(CONFIGURATION_TYPES.map(type => recording.testCharacteristic(type)), [true, true, true, true])
        assert.deepEqual(motionCharacteristicsOf(first.accessory), [true, true])
        assert.deepEqual(motionCharacteristicsOf(second.accessory), [false, false])
        assert.partialDeepStrictEqual(legacy.serialize(), slices)
        assert.deepEqual(RecordingProvisioning.load(harness.username, first.accessory.UUID), { clipMark: 9n, sequenceMark: 5n })
        assert.deepEqual([second.atPublish, second.afterPass], configure === 'before'
          ? [first.afterPass + 1, first.afterPass + 1]
          : [first.afterPass, first.afterPass + 1])
      })
    }

    for (const [when, configure] of ORDERS) {
      it('keeps the Camera Capabilities service of a camera restored without the block at every number it held, listing no video sensors at '
        + 'the specification version without the Manually Disabled its plugin gave it, the map leading with its key and holding no other key of the block, the '
        + `camera configured ${when}`, async () => {
        const harness = restartHarness()
        const first = await harness.run(blockCamera(false), configure, (accessory) => {
          accessory.getService(Service.CameraCapabilities)!.getCharacteristic(Characteristic.ManuallyDisabled)
        })
        const held = capabilityNumbersOf(first.accessory)
        const manuallyDisabled = `${first.accessory.getService(Service.CameraCapabilities)!.getServiceId()}|${Characteristic.ManuallyDisabled.UUID}`
        const second = await harness.run(legacyCamera(false), configure)
        const kept = second.accessory.getService(Service.CameraCapabilities)

        assert.ok(Object.keys(held).includes(manuallyDisabled))
        assert.deepEqual(capabilityNumbersOf(second.accessory), Object.fromEntries(Object.entries(held).filter(([id]) => id !== manuallyDisabled)))
        assert.equal(kept?.getCharacteristic(Characteristic.CameraCapabilitiesData).value, NO_SENSORS)
        assert.equal(kept?.getCharacteristic(Characteristic.Version).value, '17.99')
        assert.equal(kept?.testCharacteristic(Characteristic.ManuallyDisabled), false)
        assert.equal(savedKeysOf(second.accessory)[0], CAMERA_CAPABILITIES)
        assert.deepEqual(savedKeysOf(second.accessory).filter(key => key.startsWith('cameraCapabilities:')), [CAMERA_CAPABILITIES])
      })
    }

    for (const [when, configure] of ORDERS) {
      it('moves nothing at a later restore without the block, the kept Camera Capabilities service, the map, every number and the configuration '
        + `number standing and a Motion Enabled the plugin gave its motion sensor kept, the camera configured ${when}`, async () => {
        const harness = restartHarness()

        await harness.run(blockCamera(false), configure)

        const returned = await harness.run(legacyCamera(false), configure, (accessory) => {
          accessory.getService(Service.MotionSensor)!.addCharacteristic(Characteristic.MotionEnabled)
        })
        const again = await harness.run(legacyCamera(false), configure)

        assert.deepEqual(savedKeysOf(returned.accessory).filter(key => key.startsWith('cameraCapabilities:')), [CAMERA_CAPABILITIES])
        assert.deepEqual(savedKeysOf(again.accessory), savedKeysOf(returned.accessory))
        assert.deepEqual(numbersOf(again.accessory), numbersOf(returned.accessory))
        assert.deepEqual(motionCharacteristicsOf(again.accessory), [false, true])
        assert.deepEqual([again.atPublish, again.afterPass], [returned.afterPass, returned.afterPass])
      })
    }

    for (const [when, configure] of ORDERS) {
      it('adopts the kept Camera Capabilities service at every number it held for a camera restored with the block after a restore without it, '
        + `listing its video sensors again, the camera configured ${when}`, async () => {
        const harness = restartHarness()
        const first = await harness.run(blockCamera(false), configure)
        const advertised = first.accessory.getService(Service.CameraCapabilities)!

        await harness.run(legacyCamera(false), configure)

        const back = await harness.run(blockCamera(false), configure)

        assert.deepEqual(capabilityNumbersOf(back.accessory), capabilityNumbersOf(first.accessory))
        assert.equal(
          back.accessory.getService(Service.CameraCapabilities)!.getCharacteristic(Characteristic.CameraCapabilitiesData).value,
          advertised.getCharacteristic(Characteristic.CameraCapabilitiesData).value,
        )
      })
    }

    for (const [when, configure] of ORDERS) {
      it('builds no Camera Capabilities service for a legacy camera never run with the block and moves nothing of its map at a restart, the '
        + `camera configured ${when}`, async () => {
        const harness = restartHarness()
        const first = await harness.run(legacyCamera(false), configure)
        const second = await harness.run(legacyCamera(false), configure)

        assert.deepEqual([first, second].map(({ accessory }) => accessory.getService(Service.CameraCapabilities)), [undefined, undefined])
        assert.deepEqual(savedKeysOf(first.accessory), [
          'microphone',
          'speaker',
          'motionService',
          'cameraEventRecordingManagement',
          'cameraOperatingMode',
          'dataStreamTransportManagement',
          'streamManagement0',
          'streamManagement1',
        ])
        assert.deepEqual(savedKeysOf(second.accessory), savedKeysOf(first.accessory))
        assert.deepEqual(numbersOf(second.accessory), numbersOf(first.accessory))
        assert.deepEqual([second.atPublish, second.afterPass], [first.afterPass, first.afterPass])
      })
    }

    for (const [when, configure] of ORDERS) {
      it(`writes nothing to the provisioning record of a camera never run with the block, the camera configured ${when}`, async () => {
        const harness = restartHarness()
        const storage = HAPStorage.storage()
        const key = RecordingProvisioning.persistKey(harness.username)
        const setItem = mock.method(storage, 'setItem')
        const removeItem = mock.method(storage, 'removeItem')
        const erase = mock.method(storage, 'erase')

        // The storage is the suite's one store, which is why its spies go with the row.
        afterRow(() => {
          setItem.mock.restore()
          removeItem.mock.restore()
          erase.mock.restore()
        })

        await harness.run(legacyCamera(false), configure)
        await harness.run(legacyCamera(false), configure)

        assert.deepEqual([
          ...callArguments(setItem),
          ...callArguments(removeItem),
          ...callArguments(erase),
        ].filter(([written]) => written === key), [])
      })
    }

    for (const [when, configure] of ORDERS) {
      it('reads Camera Client Certificate Status as needing an update on a camera with the block run again after a run without it, the camera '
        + `configured ${when}`, async () => {
        const harness = restartHarness()

        await harness.run(blockCamera(false), configure)
        RecordingProvisioning.save(harness.username, NUMBERED_ACCESSORY_UUID, wholeEntry())
        await harness.run(legacyCamera(false), configure)

        const back = await harness.run(blockCamera(false), configure)
        const status = back.accessory.getService(Service.CameraClientCertificateManagement)!.getCharacteristic(Characteristic.CameraClientCertificateStatus)

        assert.deepEqual(decodeCameraClientCertificateStatus(status.value as string), { needsUpdate: true })
      })
    }

    for (const [when, configure] of ORDERS) {
      it('clears its own entry to its marks at a start without the block and leaves whole another camera\'s entry under the same username, the '
        + `camera configured ${when}`, async () => {
        const harness = restartHarness()
        const other = uuid.generate('another camera under the same username')

        RecordingProvisioning.save(harness.username, NUMBERED_ACCESSORY_UUID, wholeEntry())
        RecordingProvisioning.save(harness.username, other, wholeEntry())

        const before = storedEntries(harness.username)

        await harness.run(legacyCamera(false), configure)

        assert.deepEqual(storedEntries(harness.username), {
          [NUMBERED_ACCESSORY_UUID]: { clipMark: '9', sequenceMark: '5' },
          [other]: before[other],
        })
      })
    }

    for (const [when, configure] of ORDERS) {
      it('warns once where the clear of a start without the block fails in the background, and completes the restore, its recording delegate '
        + `told as where the clear lands, the camera configured ${when}`, async () => {
        const warn = mock.method(console, 'warn', () => undefined)
        const failing = restartHarness()
        const steady = restartHarness()
        const failingKey = RecordingProvisioning.persistKey(failing.username)

        // The console is every row's, which is why its spy goes with the row.
        afterRow(() => {
          warn.mock.restore()
        })

        // A first run of each camera turns recording on, which means the next run's restore has a recording state to report to the delegate once it completes. The
        // cameras run side by side, each under a username of its own.
        await Promise.all([failing, steady].map(async (harness) => {
          await harness.run(legacyCamera(false), configure, (accessory) => {
            accessory.getService(Service.CameraRecordingManagement)!.setCharacteristic(Characteristic.Active, Characteristic.Active.ACTIVE)
          })
          await RecordingProvisioning.save(harness.username, NUMBERED_ACCESSORY_UUID, wholeEntry())
        }))

        const stored = storedText(failingKey)
        let writes: ReturnType<typeof failWrites> | undefined
        let runs: { accessory: Accessory, heard: string[] }[]
        let afterRun: string | undefined

        // Every write of the failing camera's record fails, the clear's among them, and every other record is written as it stands. The clear is saved
        // with nothing waiting on it, which leaves its failure to the store's own warning, once for the record.
        try {
          writes = failWrites(failingKey, 'ENOSPC')
          runs = await Promise.all([failing, steady].map(async (harness) => {
            const heard: string[] = []
            const delegate = Object.assign(new MockDelegate(), {
              updateRecordingActive: (active: boolean) => heard.push(`active ${active}`),
            })
            const { accessory } = await harness.run(new CameraController({
              ...createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate),
              sensors: { motion: true },
            }), configure)

            return { accessory, heard }
          }))
          await HAPStorage.storage().idle()
          afterRun = storedText(failingKey)

          const failures = callArguments(warn).filter(([line]) => String(line).includes('HAP-NodeJS WARNING: The storage file'))
          const failure = failures[0]?.[0]

          assert.deepEqual(failures, [
            [failure],
          ])
          assert.ok(failure.includes(`${failedWriteWarning(failingKey)}ENOSPC: `))
          assert.equal(storedText(failingKey), stored)
        } finally {
          writes?.restore()
          await HAPStorage.storage().settled(failingKey)
        }

        assert.ok(runs[0].heard.includes('active true'))
        assert.deepEqual(runs[0].heard, runs[1].heard)
        assert.ok(Object.keys(JSON.parse(afterRun!).accessories[NUMBERED_ACCESSORY_UUID] as object).includes('certificate'))
      })
    }

    // The camera with the block over the first and second video sensors, as blockCamera states it, whose recording option is false.
    const silentCamera = (occupancy = true): CameraController => new CameraController({
      ...capabilitiesCameraOptions({
        recording: false,
        streaming: {
          delegate: scriptedTierDelegate(),
        },
        videoSensors: [FIRST_VIDEO_SENSOR, SECOND_VIDEO_SENSOR],
      }),
      sensors: { motion: true, occupancy },
    })

    // The recording services a camera with the block publishes while it records, and the ids of those an accessory holds.
    const RECORDING_SERVICES = [
      Service.CameraRecordingManagement,
      Service.CameraOperatingMode,
      Service.DataStreamTransportManagement,
      Service.CameraBufferManagement,
      Service.CameraKeyManagement,
      Service.CameraClientCertificateManagement,
    ]

    function recordingIdsOf(accessory: Accessory): string[] {
      return accessory.services.filter(service => RECORDING_SERVICES.some(({ UUID }) => UUID === service.UUID)).map(service => service.getServiceId())
    }

    for (const [when, configure] of ORDERS) {
      it('removes every recording service of a camera with the block that records restored with recording false, keeping every other number, '
        + `its stored recording switch dropped and the configuration number raised once, the camera configured ${when}`, async () => {
        const harness = restartHarness()
        const first = await harness.run(blockCamera(), configure, (accessory) => {
          accessory.getService(Service.CameraRecordingManagement)!.setCharacteristic(Characteristic.Active, Characteristic.Active.ACTIVE)
        })
        const held = numbersOf(first.accessory)
        const removed = recordingIdsOf(first.accessory)
        const silent = silentCamera()
        const second = await harness.run(silent, configure)

        assert.equal(removed.length, RECORDING_SERVICES.length)
        assert.deepEqual(recordingIdsOf(second.accessory), [])
        assert.deepEqual(numbersOf(second.accessory), Object.fromEntries(Object.entries(held).filter(([id]) => !removed.some(service => id.startsWith(service)))))
        assert.equal(silent.recordingAllowed, false)
        assert.partialDeepStrictEqual(silent.serialize()!.operatingMode, { recordingActive: false })
        assert.deepEqual([second.atPublish, second.afterPass], configure === 'before'
          ? [first.afterPass + 1, first.afterPass + 1]
          : [first.afterPass, first.afterPass + 1])
      })
    }

    for (const [when, configure] of ORDERS) {
      it('adds every recording service above every number held to a camera with the block restored from recording false, recording reading '
        + `off and the configuration number raised once, the camera configured ${when}`, async () => {
        const harness = restartHarness()
        const first = await harness.run(silentCamera(), configure)
        const held = numbersOf(first.accessory)
        const recorder = blockCamera()
        const second = await harness.run(recorder, configure)
        const numbers = numbersOf(second.accessory)

        assert.deepEqual(recordingIdsOf(first.accessory), [])
        assert.equal(recordingIdsOf(second.accessory).length, RECORDING_SERVICES.length)
        assert.partialDeepStrictEqual(numbers, held)
        assert.equal(addedAbove(held, numbers), true)
        assert.equal(recorder.recordingAllowed, false)
        assert.deepEqual([second.atPublish, second.afterPass], configure === 'before'
          ? [first.afterPass + 1, first.afterPass + 1]
          : [first.afterPass, first.afterPass + 1])
      })
    }

    for (const [when, configure] of ORDERS) {
      it('clears its own entry to its marks at a start with recording false, as a start without the block does, and reads its certificate as '
        + `needing an update when it records again, the camera configured ${when}`, async () => {
        const harness = restartHarness()

        await harness.run(blockCamera(), configure)
        RecordingProvisioning.save(harness.username, NUMBERED_ACCESSORY_UUID, wholeEntry())
        await harness.run(silentCamera(), configure)

        const cleared = storedEntries(harness.username)[NUMBERED_ACCESSORY_UUID]
        const back = await harness.run(blockCamera(), configure)
        const status = back.accessory.getService(Service.CameraClientCertificateManagement)!.getCharacteristic(Characteristic.CameraClientCertificateStatus)

        assert.deepEqual(cleared, { clipMark: '9', sequenceMark: '5' })
        assert.deepEqual(decodeCameraClientCertificateStatus(status.value as string), { needsUpdate: true })
      })
    }

    for (const [when, configure] of ORDERS) {
      it(`clears nothing of a camera with the block at its first context, the camera configured ${when}`, async () => {
        const harness = restartHarness()

        RecordingProvisioning.save(harness.username, NUMBERED_ACCESSORY_UUID, wholeEntry())

        // The entry's provisioned parts as stored, its marks left out, since the camera's clips may move them.
        const provisioned = (): Record<string, unknown> => Object.fromEntries(
          Object.entries(storedEntries(harness.username)[NUMBERED_ACCESSORY_UUID] as object).filter(([field]) => !['clipMark', 'sequenceMark'].includes(field)),
        )
        const before = provisioned()

        await harness.run(blockCamera(false), configure)

        assert.deepEqual(provisioned(), before)
      })
    }

    for (const [restart, from, to] of [
      ['a legacy camera restored with the block', legacyCamera, blockCamera],
      ['a camera with the block restored without it', blockCamera, legacyCamera],
      ['a camera with the block that records restored with recording false', blockCamera, silentCamera],
      ['a camera with the block restored from recording false', silentCamera, blockCamera],
    ] as const) {
      it(`moves nothing at a second restart in the same mode after ${restart}, its sensors adopted and its numbers, its saved state and its configuration `
        + 'number kept', async () => {
        const harness = restartHarness()

        await harness.run(from(false), 'before')

        const switched = to()
        const second = await harness.run(switched, 'before')
        const again = to()
        const third = await harness.run(again, 'before')

        assert.ok([again.motionService!, again.occupancyService!].every(sensor => third.accessory.services.includes(sensor)))
        assert.deepEqual(numbersOf(third.accessory), numbersOf(second.accessory))
        assert.deepEqual(savedKeysOf(third.accessory), savedKeysOf(second.accessory))
        assert.deepEqual(again.serialize(), switched.serialize())
        assert.deepEqual([third.atPublish, third.afterPass], [second.afterPass, second.afterPass])
      })
    }
  })

  describe('the configuration number', () => {
    // The types whose value the hashed representation writes, each a value that states a camera's configuration.
    const VALUE_TYPES = [
      Characteristic.CameraCapabilitiesData,
      Characteristic.SupportedVideoStreamTiers,
      Characteristic.SupportedAudioStreamTiers,
      Characteristic.WebRTCSupportedVideoStreamTiers,
      Characteristic.WebRTCSupportedAudioStreamTiers,
    ].map(({ UUID }) => UUID)

    // A camera removed at its row's end. No policy outlives the row.
    function removedAfter(camera: CameraController): CameraController {
      afterRow(() => camera.handleControllerRemoved())

      return camera
    }

    // The accessory's debounce of a configuration pass, one second, and a margin past it.
    async function passRun(): Promise<void> {
      await new Promise(resolve => setTimeout(resolve, 1100))
    }

    // Whether the accessory has a configuration pass queued.
    function passQueued(accessory: Accessory): boolean {
      // @ts-expect-error: private access
      return accessory.configurationChangeDebounceTimeout !== undefined
    }

    // Each characteristic of a numbered accessory: its type, the value it holds and the value its hashed representation writes.
    function hashedValuesOf(camera: CameraController): { hashed: unknown, held: unknown, UUID: string }[] {
      return numberedAccessory(removedAfter(camera)).services.flatMap(service => service.characteristics.map(characteristic => ({
        hashed: characteristic.internalHAPRepresentation().value,
        held: characteristic.value,
        UUID: characteristic.UUID,
      })))
    }

    // The two-sensor camera with the block, or a doorbell of the same options, the first sensor's second tier at the given bitrate, which records unless
    // the row states recording false.
    function cameraAt(bitrate: number, recording?: false, Controller: typeof CameraController = CameraController): CameraController {
      return new Controller(capabilitiesCameraOptions({
        recording,
        videoSensors: [
          videoSensor(FIRST_VIDEO_SENSOR.uuid, {
            tiers: FIRST_VIDEO_SENSOR.tiers.map((tier, index) => (index === 1)
              ? { ...tier, bitrate }
              : { ...tier }),
          }),
          SECOND_VIDEO_SENSOR,
        ],
        streaming: idleStreaming(),
      }))
    }

    it('hashes the values of Camera Capabilities Data and each tier list of a camera with the block and null for every other value, and null for '
      + 'every value of a legacy camera', () => {
      const block = hashedValuesOf(new CameraController(twoSensorCameraOptions()))
      const listed = block.filter(({ UUID }) => VALUE_TYPES.includes(UUID))

      assert.deepEqual(new Set(listed.map(({ UUID }) => UUID)), new Set(VALUE_TYPES))
      assert.equal(listed.every(({ hashed, held }) => (typeof held === 'string') && (hashed === held)), true)
      assert.deepEqual(block.filter(({ UUID }) => !VALUE_TYPES.includes(UUID)).map(({ hashed }) => hashed), block.filter(({ UUID }) => !VALUE_TYPES.includes(UUID))
        .map(() => null))
      assert.equal(hashedValuesOf(new CameraController(createCameraControllerOptions())).every(({ hashed }) => hashed === null), true)
    })

    for (const [when, configure] of [
      ['before its publish', 'before'],
      ['after its publish, as Homebridge restores a cached accessory, publishes it and then configures it', 'after'],
    ] as const) {
      it('keeps its number at a restart with the same tier lists and raises it once at a changed tier\'s bitrate, the camera '
        + `configured ${when}`, { timeout: 20000 }, async () => {
        const harness = restartHarness()
        const first = await harness.run(cameraAt(768), configure)
        const same = await harness.run(cameraAt(768), configure)
        const changed = await harness.run(cameraAt(900), configure)
        const again = await harness.run(cameraAt(900), configure)
        const raised = first.afterPass + 1

        assert.deepEqual([same.atPublish, same.afterPass], [first.afterPass, first.afterPass])
        assert.deepEqual([changed.atPublish, changed.afterPass], configure === 'before'
          ? [raised, raised]
          : [first.afterPass, raised])
        assert.deepEqual([again.atPublish, again.afterPass], [raised, raised])
      })
    }

    for (const [kind, Controller] of [
      ['camera', CameraController],
      ['doorbell', DoorbellController],
    ] as const) {
      it(`asks for a pass and raises its number once at a changed tier's bitrate, and asks for none at the same tier lists, where a cached ${kind} that `
        + 'records nothing and draws no zones is configured after the pass its accessory\'s construction queued', { timeout: 20000 }, async () => {
        // A restore of such a camera changes no service, moves no flag and sets no property, which leaves a changed tier list the one thing that asks for
        // a pass.
        const silentAt = (bitrate: number): CameraController => removedAfter(cameraAt(bitrate, false, Controller))
        const { username, run } = restartHarness()
        let { accessory: saved } = await run(silentAt(768), 'before')
        // A restart that configures the camera once no pass is queued: whether the configure asks for one, and by how much the number rises.
        const restartAt = async (bitrate: number): Promise<{ asked: boolean, raised: number }> => {
          const accessory = Accessory.deserialize(Accessory.serialize(saved))

          afterRow(() => accessory.unpublish())
          await accessory.publish({
            advertiser: MDNSAdvertiser.BONJOUR,
            category: Categories.CAMERA,
            pincode: '031-45-154',
            username,
          })
          await passRun()
          assert.equal(passQueued(accessory), false)

          const atPublish = accessory._accessoryInfo!.getConfigVersion()

          accessory.configureController(silentAt(bitrate))

          const asked = passQueued(accessory)

          await passRun()

          const raised = accessory._accessoryInfo!.getConfigVersion() - atPublish

          await accessory.unpublish()
          saved = accessory

          return { asked, raised }
        }

        assert.deepEqual(await restartAt(768), { asked: false, raised: 0 })
        assert.deepEqual(await restartAt(900), { asked: true, raised: 1 })
      })
    }

    it('keeps its number at a restart that adds a tier whose use is \'record\', which no list advertises, and raises it once at a restart that gives an '
      + 'offered tier the use \'record\'', { timeout: 20000 }, async () => {
      const harness = restartHarness()
      const [{ bitrate, frameRate, height, id, quality, width }, ...rest] = FIRST_VIDEO_SENSOR.tiers
      // The two-sensor camera with the block, its first sensor's tiers as given.
      const cameraOf = (tiers: CameraVideoTier[]): CameraController => new CameraController(capabilitiesCameraOptions({
        videoSensors: [
          videoSensor(FIRST_VIDEO_SENSOR.uuid, { tiers }),
          SECOND_VIDEO_SENSOR,
        ],
        streaming: idleStreaming(),
      }))
      const first = await harness.run(cameraOf(recordingUses([2, 3])), 'before')
      const added = await harness.run(cameraOf([
        ...recordingUses([2, 3]),
        recordedAlone(),
      ]), 'before')
      const moved = await harness.run(cameraOf([
        {
          bitrate,
          frameRate,
          height,
          id,
          quality,
          use: 'record',
          width,
        },
        ...rest,
      ]), 'before')
      const raised = first.afterPass + 1

      assert.deepEqual([
        added.atPublish,
        added.afterPass,
        moved.atPublish,
        moved.afterPass,
      ], [
        first.afterPass,
        first.afterPass,
        raised,
        raised,
      ])
    })
  })

  describe('the admin-only mark', () => {
    const ADMIN = 'AA:BB:CC:DD:EE:02'
    const USER = 'AA:BB:CC:DD:EE:03'

    // A camera removed at its row's end. No policy outlives the row.
    function removedAfter(camera: CameraController): CameraController {
      afterRow(() => camera.handleControllerRemoved())

      return camera
    }

    // A camera with the block that records from its camera buffer, its first sensor drawing its zones through a function.
    function zonedBufferCamera(): CameraControllerOptions {
      const { options } = bufferCamera()

      options.cameraCapabilities.videoSensors[0].motionZones = motionZonesFunction()

      return options
    }

    // The camera's accessory as its cache holds it once saved with no admin-only mark on any characteristic, read back through the cache's JSON and numbered
    // over a camera of the same options.
    function restoredWithoutMarks(options: () => CameraControllerOptions): Accessory {
      const json = JSON.parse(JSON.stringify(Accessory.serialize(numberedAccessory(removedAfter(new CameraController(options())))))) as SerializedAccessory

      for (const service of json.services) {
        for (const characteristic of [
          ...service.characteristics,
          ...(service.optionalCharacteristics ?? []),
        ]) {
          delete characteristic.props.adminOnlyAccess
        }
      }

      return numberedAccessory(removedAfter(new CameraController(options())), undefined, Accessory.deserialize(json))
    }

    // Each characteristic of the accessory whose writes need an admin, in the accessory's order.
    function adminWritten(accessory: Accessory): { characteristic: Characteristic, name: string }[] {
      return accessory.services.flatMap(service => service.characteristics
        .filter(characteristic => characteristic.props.adminOnlyAccess?.includes(Access.WRITE))
        .map(characteristic => ({ characteristic, name: `${service.constructor.name} ${characteristic.displayName}` })))
    }

    // The status a user pairing's write of each characteristic given is answered with, all of them in one request through the accessory.
    async function userWrites(accessory: Accessory, characteristics: readonly Characteristic[]): Promise<unknown[]> {
      const pairings = AccessoryInfo.create(NUMBERED_USERNAME)

      pairings.addPairedClient(ADMIN, Buffer.alloc(32, 1), PermissionTypes.ADMIN)
      pairings.addPairedClient(USER, Buffer.alloc(32, 2), PermissionTypes.USER)
      accessory._accessoryInfo = pairings

      const written = await new Promise<{ characteristics: { status?: number }[] }>((resolve) => {
        // @ts-expect-error: private access
        accessory.handleSetCharacteristics({ username: USER } as HAPConnection, {
          characteristics: characteristics.map(characteristic => ({ aid: accessory.aid!, iid: characteristic.iid!, value: 1 })),
        }, (_error: unknown, response: unknown) => resolve(response as { characteristics: { status?: number }[] }))
      })

      return written.characteristics.map(({ status }) => status)
    }

    for (const [which, options, names] of [
      [
        'a camera with the block that records from its camera buffer and draws its zones',
        zonedBufferCamera,
        [
          'CameraGlobalOperatingMode Camera Operating Mode Indicator',
          'CameraGlobalOperatingMode HomeKit Camera Active',
          'CameraGlobalOperatingMode Streaming Enabled',
          'CameraMultiTierRTPStreamManagement Streaming Enabled',
          'CameraMultiTierRTPStreamManagement Streaming Enabled',
          'CameraWebRTCStreamManagement Streaming Enabled',
          'CameraWebRTCStreamManagement Streaming Enabled',
          'CameraMotionZones Active',
          'CameraMotionZones Camera Zones',
          'CameraBufferManagement Buffer Activity Command',
          'CameraBufferManagement Buffer Upload Command',
          'CameraBufferManagement Buffer Event Command',
          'CameraBufferManagement Camera Recording Publishing Point',
          'CameraKeyManagement Camera Key',
          'CameraClientCertificateManagement Camera Client Certificate',
          'CameraClientCertificateManagement Camera Client CSR',
          'MotionSensor Motion Enabled',
          'CameraRecordingManagement Active',
          'CameraRecordingManagement Recording Audio Active',
          'CameraOperatingMode Event Snapshots Active',
          'CameraOperatingMode HomeKit Camera Active',
          'CameraOperatingMode Periodic Snapshots Active',
        ],
      ],
      [
        'a legacy camera that records',
        createCameraControllerOptions,
        [
          'CameraRecordingManagement Active',
          'CameraRecordingManagement Recording Audio Active',
          'CameraRecordingManagement Selected Camera Recording Configuration',
          'CameraOperatingMode Event Snapshots Active',
          'CameraOperatingMode HomeKit Camera Active',
          'CameraOperatingMode Periodic Snapshots Active',
          'CameraRTPStreamManagement Active',
          'CameraRTPStreamManagement Active',
        ],
      ],
    ] as const) {
      it(`refuses a user pairing's write of every characteristic it marks admin-only on ${which}, fresh and restored from a cache saved with no mark`, async () => {
        for (const accessory of [
          numberedAccessory(removedAfter(new CameraController(options()))),
          restoredWithoutMarks(options),
        ]) {
          const marked = adminWritten(accessory)

          assert.deepEqual(marked.map(({ name }) => name), names)
          assert.deepEqual(await userWrites(accessory, marked.map(({ characteristic }) => characteristic)), names.map(() => HAPStatus.INSUFFICIENT_PRIVILEGES))
        }
      })
    }
  })

  describe('a legacy camera\'s video lists past the part a device reads', () => {
    afterEach(() => {
      mock.reset()
    })

    // The issue's list of 26 sizes: a 4:3 ladder at 30 and 15 fps, its 320x240 at 30 alone and its 320x240 at 15 at the 24th place.
    const ISSUE_26: Resolution[] = [
      1440,
      1200,
      1080,
      960,
      864,
      768,
      720,
      540,
      480,
      384,
      360,
      240,
      180,
    ].flatMap((height): Resolution[] => (height === 240)
      ? [
          [320, 240, 30],
          [320, 240, 15],
        ]
      : [
          [height * 4 / 3, height, 30],
          [height * 4 / 3, height, 15],
        ])

    // The sizes no device reads of the issue's list as the camera sends it, the sizes R15 requires and 320x240 at 15 leading.
    const UNREAD_26 = '1024x768 at 15 fps, 960x720 at 30 fps, 960x720 at 15 fps, 720x540 at 30 fps, 720x540 at 15 fps, 640x480 at 15 fps, 512x384 at 30 fps, '
      + '512x384 at 15 fps, 480x360 at 15 fps, 240x180 at 30 fps, or 240x180 at 15 fps'

    const STREAMING_WARNING = `[Camera] Apple's devices read only the first part of the camera's list of streaming video resolutions, and no device reads ${UNREAD_26}.`

    // The sizes no device reads of the issue's list as the camera's recording sends it, in the plugin's order over three profiles.
    const UNREAD_RECORDING = '720x540 at 15 fps, 640x480 at 30 fps, 640x480 at 15 fps, 512x384 at 30 fps, 512x384 at 15 fps, 480x360 at 30 fps, '
      + '480x360 at 15 fps, 320x240 at 30 fps, 320x240 at 15 fps, 240x180 at 30 fps, or 240x180 at 15 fps'

    // A legacy camera of two streams whose streams, and whose recording where the row says, send the issue's list, removed at its row's end.
    function longLists(recording = false): CameraController {
      const camera = new CameraController(createCameraControllerOptions(
        recording
          ? {
              ...mockRecordingOptions,
              video: {
                ...mockRecordingOptions.video,
                resolutions: ISSUE_26,
              },
            }
          : mockRecordingOptions,
        {
          ...mockStreamingOptions,
          video: {
            ...mockStreamingOptions.video,
            codec: {
              levels: mockStreamingOptions.video.codec.levels,
              profiles: [H264Profile.BASELINE, H264Profile.MAIN],
            },
            resolutions: ISSUE_26,
          },
        },
      ))

      afterRow(() => camera.handleControllerRemoved())

      return camera
    }

    // Every warning of a list no device reads whole the console has printed in the row.
    function listWarnings(warn: Mock<(...args: any[]) => any>): string[] {
      return callArguments(warn).map(([line]) => String(line)).filter(line => line.includes('Apple\'s devices read only the first part'))
    }

    // Publishes an accessory through the advertiser the suite mocks, and destroys it as the row ends.
    async function published(target: Accessory, username: string): Promise<void> {
      afterRow(async () => {
        await target.destroy()
      })

      await target.publish({
        advertiser: MDNSAdvertiser.BONJOUR,
        category: Categories.CAMERA,
        pincode: '031-45-154',
        username,
      })
    }

    it('warns once of a camera of two streams at its first context, naming the camera and every size no device reads, alone and through a bridge, a '
      + 'publish\'s context warning no more', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const alone = new Accessory('Camera', uuid.generate('long-list-alone'))
      const bridge = new Bridge('Bridge', uuid.generate('long-list-bridge'))
      const bridged = new Accessory('Camera', uuid.generate('long-list-bridged'))

      alone.configureController(longLists())
      bridge.addBridgedAccessory(bridged)
      bridged.configureController(longLists())

      assert.deepEqual(listWarnings(warn), [STREAMING_WARNING, STREAMING_WARNING])

      await published(alone, 'AA:BB:CC:00:00:01')
      await published(bridge, 'AA:BB:CC:00:00:02')

      assert.deepEqual(listWarnings(warn), [STREAMING_WARNING, STREAMING_WARNING])
    })

    it('warns of a long recording list once beside the streaming list, again at a replacement as a restart does, and for a camera never published', () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const accessory = new Accessory('Camera', uuid.generate('long-list-replaced'))
      const camera = longLists(true)

      accessory.configureController(camera)

      const [streaming, recording] = listWarnings(warn)

      assert.equal(streaming, STREAMING_WARNING)
      assert.equal(recording, '[Camera] Apple\'s devices read only the first part of the camera\'s list of recording video resolutions, and no device reads '
      + `${UNREAD_RECORDING}.`)

      accessory.replaceController(camera, longLists(true))

      assert.deepEqual(listWarnings(warn), [
        streaming,
        recording,
        streaming,
        recording,
      ])
    })

    it('warns of nothing where a device reads every size of both lists', () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const camera = new CameraController(createCameraControllerOptions())

      afterRow(() => camera.handleControllerRemoved())
      new Accessory('Camera', uuid.generate('short-lists')).configureController(camera)

      assert.deepEqual(listWarnings(warn), [])
    })
  })

  describe('handleSnapshotRequest', () => {
    beforeEach(() => {
      controller.recordingManagement?.operatingModeService
        .setCharacteristic(Characteristic.PeriodicSnapshotsActive, true)
    })

    it('should not throw when the streams are gone after the controller was removed', async () => {
      controller.handleControllerRemoved()
      assert.equal(controller.streamManagements.length, 0)

      let result: Promise<Buffer> | undefined
      assert.doesNotThrow(() => result = controller.handleSnapshotRequest(100, 100, 'Camera'))
      assert.deepEqual(await result, MOCK_IMAGE)
    })

    it('simple handleSnapshotRequest', async () => {
      const result = controller.handleSnapshotRequest(100, 100, 'SomeAccessory', undefined)
      assert.deepEqual(await result, MOCK_IMAGE)
    })

    it('handleSnapshot considering PeriodicSnapshotsActive state', async () => {
      controller.recordingManagement?.operatingModeService.setCharacteristic(Characteristic.PeriodicSnapshotsActive, false)

      await assert.rejects(
        controller.handleSnapshotRequest(100, 100, 'SomeAccessory', undefined),
        (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE),
      )

      await assert.rejects(
        controller.handleSnapshotRequest(100, 100, 'SomeAccessory', ResourceRequestReason.PERIODIC),
        (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE),
      )

      assert.deepEqual(await controller.handleSnapshotRequest(100, 100, 'SomeAccessory', ResourceRequestReason.EVENT), MOCK_IMAGE)
    })

    it('handleSnapshot considering EventSnapshotsActive state', async () => {
      controller.recordingManagement?.operatingModeService.setCharacteristic(Characteristic.EventSnapshotsActive, false)

      await assert.rejects(
        controller.handleSnapshotRequest(100, 100, 'SomeAccessory', undefined),
        (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE),
      )

      assert.deepEqual(await controller.handleSnapshotRequest(100, 100, 'SomeAccessory', ResourceRequestReason.PERIODIC), MOCK_IMAGE)

      await assert.rejects(
        controller.handleSnapshotRequest(100, 100, 'SomeAccessory', ResourceRequestReason.EVENT),
        (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE),
      )
    })

    for (const [name, kind] of [
      ['PeriodicSnapshotsActive', Characteristic.PeriodicSnapshotsActive],
      ['EventSnapshotsActive', Characteristic.EventSnapshotsActive],
    ] as const) {
      it(`should serve a snapshot whose reason names neither kind while both kinds are on, and refuse it as not allowed once ${name} is off`, async () => {
        // A reason outside the kinds a hub names reads as no reason at all.
        const unknown = 2 as ResourceRequestReason

        assert.deepEqual(await controller.handleSnapshotRequest(100, 100, 'SomeAccessory', unknown), MOCK_IMAGE)

        controller.recordingManagement?.operatingModeService.setCharacteristic(kind, false)

        await assert.rejects(
          controller.handleSnapshotRequest(100, 100, 'SomeAccessory', unknown),
          (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE),
        )
      })
    }

    it('handleSnapshot considering HomeKitCameraActive state', async () => {
      controller.recordingManagement?.operatingModeService.setCharacteristic(Characteristic.HomeKitCameraActive, false)

      for (const reason of [undefined, ResourceRequestReason.PERIODIC, ResourceRequestReason.EVENT]) {
        await assert.rejects(
          controller.handleSnapshotRequest(100, 100, 'SomeAccessory', reason),
          (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE),
        )
      }
    })

    it('handleSnapshot considering RTPStreamManagement.Active state', async () => {
      for (const management of controller.streamManagements) {
        management.service.setCharacteristic(Characteristic.Active, false)
      }

      for (const reason of [undefined, ResourceRequestReason.PERIODIC, ResourceRequestReason.EVENT]) {
        await assert.rejects(
          controller.handleSnapshotRequest(100, 100, 'SomeAccessory', reason),
          (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE),
        )
      }
    })

    it('should answer each snapshot the legacy gate refuses as it does with no listener, and tell a listener of the snapshot-refused event nothing', async () => {
      const listener = mock.fn()
      controller.on(CameraControllerEvents.SNAPSHOT_REFUSED, listener)
      controller.recordingManagement!.operatingModeService.setCharacteristic(Characteristic.EventSnapshotsActive, false)

      await assert.rejects(
        controller.handleSnapshotRequest(100, 100, 'SomeAccessory', undefined),
        (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE),
      )
      await assert.rejects(
        controller.handleSnapshotRequest(100, 100, 'SomeAccessory', ResourceRequestReason.EVENT),
        (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE),
      )

      controller.recordingManagement!.operatingModeService.setCharacteristic(Characteristic.HomeKitCameraActive, false)

      await assert.rejects(
        controller.handleSnapshotRequest(100, 100, 'SomeAccessory', ResourceRequestReason.PERIODIC),
        (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE),
      )

      for (const management of controller.streamManagements) {
        management.service.setCharacteristic(Characteristic.Active, false)
      }

      await assert.rejects(
        controller.handleSnapshotRequest(100, 100, 'SomeAccessory', ResourceRequestReason.PERIODIC),
        (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE),
      )
      assert.equal(listener.mock.callCount(), 0)
    })
  })

  describe('serialization', () => {
    it('identity', () => {
      const serialized0 = controller.serialize()!
      controller.deserialize(serialized0)
      const serialized1 = controller.serialize()

      assert.deepEqual(serialized0, serialized1)
    })

    it('should restore existing configuration', () => {
      const selectedConfiguration = 'AR0BBKAPAAACCAEAAAAAAAAAAwsBAQACBgEEoA8AAAIkAQEAAhIBAQICAQIDBNAHAAAEBKAPAAADC'
        + 'wECgAcCAjgEAwEeAxQBAQECDwEBAQIBAAMBBQQEQAAAAA=='
      const data = JSON.parse(`{
        "type": "camera",
        "controllerData": {
          "data": {
            "streamManagements": [{
              "id": 1,
              "active": false
            }],
            "recordingManagement": {
              "configurationHash": {
                "algorithm": "sha256",
                "hash": "e1e3ae4966b9421850246b1842969d783b63796b97bfdccdc2937ea0472c6838"
              },
              "selectedConfiguration": "${selectedConfiguration}",
              "recordingActive": true,
              "recordingAudioActive": true,
              "eventSnapshotsActive": false,
              "homeKitCameraActive": false,
              "periodicSnapshotsActive": false
            }
          }
        }
      }`)

      controller.deserialize(data.controllerData.data)

      assert.equal(controller.streamManagements[0].service.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)
      assert.equal(controller.streamManagements[1].service.getCharacteristic(Characteristic.Active).value, Characteristic.Active.INACTIVE)

      // @ts-expect-error (private access)
      const { selectedConfiguration: restored } = controller.recordingManagement!

      // The hash is from a different configuration, we expect to drop selected config when the supported configuration changes!
      assert.equal(restored, undefined)

      assert.equal(controller.recordingManagement?.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)
      assert.equal(controller.recordingManagement?.recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive).value, 1)

      assert.equal(
        controller.recordingManagement?.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).value,
        Characteristic.HomeKitCameraActive.OFF,
      )
      assert.equal(controller.recordingManagement?.operatingModeService.getCharacteristic(Characteristic.PeriodicSnapshotsActive).value, 0)
      assert.equal(controller.recordingManagement?.operatingModeService.getCharacteristic(Characteristic.EventSnapshotsActive).value, 0)
    })
  })

  describe('handleFactoryReset', () => {
    it('default configuration', () => {
      const serialized0 = controller.serialize()
      controller.handleFactoryReset()
      const serialized1 = controller.serialize()

      assert.deepEqual(serialized0, serialized1)
    })

    it('runs once at an accessory\'s removal of a recording camera, its delegate told recording off and no configuration once each', () => {
      const delegate = new MockDelegate()
      const active = mock.method(delegate, 'updateRecordingActive')
      const configuration = mock.method(delegate, 'updateRecordingConfiguration')
      const camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const accessory = new Accessory('Camera', uuid.generate('camera removal reset'))

      accessory.configureController(camera)
      active.mock.resetCalls()
      configuration.mock.resetCalls()
      accessory.removeController(camera)

      assert.deepEqual(callArguments(active), [
        [false],
      ])
      assert.deepEqual(callArguments(configuration), [
        [undefined],
      ])
    })
  })

  describe('whether recording and streaming are allowed', () => {
    // The cameras a row builds, removed after it. No policy or hold outlives its row.
    const cameras: CameraController[] = []

    afterEach(() => {
      for (const camera of cameras.splice(0)) {
        camera.handleControllerRemoved()
      }
    })

    function configured(options: CameraControllerOptions): CameraController {
      const made = new CameraController(options)

      cameras.push(made)
      made.constructServices()
      made.configureServices()

      return made
    }

    // The two-sensor camera with the block, its delegate a script that settles each start. A tier the camera raises in service ends quietly.
    function blockOptions(): CameraControllerOptions {
      return bufferCamera().options
    }

    // The camera's policy, which every gate and each property reads, the one a removal makes among them.
    function policyOf(made: CameraController): OperatingModePolicy {
      // @ts-expect-error: private access
      return made.operatingMode
    }

    // What the properties read, streaming's first.
    function allowed(made: CameraController): boolean[] {
      return [made.streamingAllowed, made.recordingAllowed]
    }

    function cameraActive(made: CameraController): Characteristic {
      return made.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive)
    }

    function recordingActive(made: CameraController): Characteristic {
      return made.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)
    }

    for (const [which, options] of [
      ['with the camera capabilities block', blockOptions],
      ['without the block', createCameraControllerOptions],
    ] as const) {
      it(`reads the user's switches on a camera ${which}, the whole state a factory reset leaves inside an operating-mode-change listener, and the new policy `
        + 'after a removal', () => {
        const made = configured(options())
        const read: unknown[] = []
        // Reads the properties at each change of a switch they read.
        const heard = ({ field }: OperatingModeChange): void => {
          if (['homeKitCameraActive', 'recordingActive'].includes(field)) {
            read.push([
              field,
              ...allowed(made),
            ])
          }
        }

        handPublishedContext(made)
        read.push(allowed(made))
        recordingActive(made).updateValue(Characteristic.Active.ACTIVE)
        read.push(allowed(made))
        cameraActive(made).updateValue(Characteristic.HomeKitCameraActive.OFF)
        read.push(allowed(made))

        // The reset stores every switch before it raises the event for any: the listener reads the whole state it leaves at each change, the camera on and
        // recording off.
        made.on(CameraControllerEvents.OPERATING_MODE_CHANGED, heard)
        made.handleFactoryReset()
        made.off(CameraControllerEvents.OPERATING_MODE_CHANGED, heard)
        recordingActive(made).updateValue(Characteristic.Active.ACTIVE)
        read.push(allowed(made))

        // A removal resets the camera, the reset running before handleControllerRemoved as an accessory's removal runs it, and makes a new policy, which a
        // configure binds to the new services: recording turned on there reads on while the dropped policy, bound to the dropped services the removal's
        // reset turned off, reads off.
        const dropped = policyOf(made)

        made.handleFactoryReset()
        made.handleControllerRemoved()
        made.constructServices()
        made.configureServices()
        recordingActive(made).updateValue(Characteristic.Active.ACTIVE)
        read.push([
          ...allowed(made),
          dropped.recordingAllowed(),
        ])

        assert.notEqual(policyOf(made), dropped)
        assert.deepEqual(read, [
          [true, false],
          [true, true],
          [false, false],
          ['recordingActive', true, false],
          ['homeKitCameraActive', true, false],
          [true, true],
          [true, true, false],
        ])
      })
    }

    it('reads each property true on a camera with the block whose switches allow recording and streaming and which is out of service, handed no context '
      + 'and then stated away, while its own gates read it out of service', () => {
      const made = configured(blockOptions())
      const read: boolean[][] = []
      // What the properties read, then the policy's own in-service reads beside them.
      const reading = (): boolean[] => [
        ...allowed(made),
        policyOf(made).streamingInService(),
        policyOf(made).recordingInService(),
      ]

      recordingActive(made).updateValue(Characteristic.Active.ACTIVE)
      read.push(reading())
      made.updateSourceState('away')
      read.push(reading())

      assert.deepEqual(read, [
        [true, true, false, false],
        [true, true, false, false],
      ])
    })

    for (const { reading, which, disabled, options } of [
      {
        disabled: [false, false],
        options: blockOptions,
        reading: 'not allowed',
        which: 'with the camera capabilities block',
      },
      {
        disabled: [true, true],
        options: createCameraControllerOptions,
        reading: 'as its other switches read',
        which: 'without the block',
      },
    ]) {
      it(`reads recording and streaming ${reading} on a camera ${which} whose Camera Operating Mode service carries a Manually Disabled turned on`, () => {
        const made = configured(options())
        const read: boolean[][] = []

        recordingActive(made).updateValue(Characteristic.Active.ACTIVE)
        read.push(allowed(made))
        made.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.ManuallyDisabled).updateValue(1)
        read.push(allowed(made))

        assert.deepEqual(read, [
          [true, true],
          disabled,
        ])
      })
    }
  })

  describe('the recording state reported once the restore completes', () => {
    const USERNAME = 'AB:CD:EF:00:44:01'
    const BRIDGE_USERNAME = 'AB:CD:EF:00:44:02'
    const ACCESSORY_UUID = uuid.generate('camera restore report')
    const published: Accessory[] = []

    afterEach(async () => {
      for (const target of published.splice(0)) {
        await target.unpublish()
        await target.destroy()
      }

      for (const username of [USERNAME, BRIDGE_USERNAME]) {
        void Accessory.cleanupAccessoryData(username)
      }
    })

    // Publishes an accessory through the advertiser the suite mocks, and nothing is announced.
    async function publish(target: Accessory, username: string): Promise<void> {
      published.push(target)
      await target.publish({
        advertiser: MDNSAdvertiser.BONJOUR,
        category: Categories.CAMERA,
        pincode: '031-45-154',
        username,
      })
    }

    // A camera whose delegate records each recording state and configuration it hears, in order.
    function recordedCamera(): { camera: CameraController, heard: string[] } {
      const heard: string[] = []
      const delegate = Object.assign(new MockDelegate(), {
        updateRecordingActive: (active: boolean) => heard.push(`active ${active}`),
        updateRecordingConfiguration: (configuration: unknown) => heard.push(configuration === undefined
          ? 'no configuration'
          : 'configuration'),
      })

      return {
        camera: new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate)),
        heard,
      }
    }

    // The accessory a cache restores at startup, its camera's recording Active saved on.
    function cachedAccessory(): Accessory {
      const saved = new Accessory('Camera', ACCESSORY_UUID)
      const camera = new CameraController(createCameraControllerOptions())
      saved.configureController(camera)
      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value = Characteristic.Active.ACTIVE

      return Accessory.deserialize(Accessory.serialize(saved))
    }

    // A stored camera record in the layout that keeps the operating mode beside the selected configuration, with or without recording active.
    function storeRecord(recordingActive?: boolean): void {
      const reference = new CameraController(createCameraControllerOptions())
      reference.constructServices()
      const state: CameraControllerState = {
        streamManagements: [],
        recordingManagement: {
          configurationHash: reference.serialize()!.recordingManagement!.configurationHash,
          selectedConfiguration: SELECTED_CONFIGURATION,
          recordingActive,
          recordingAudioActive: false,
          eventSnapshotsActive: true,
          homeKitCameraActive: true,
          periodicSnapshotsActive: true,
        },
      }

      reference.handleControllerRemoved()
      HAPStorage.storage().setItemSync(ControllerStorage.persistKey(USERNAME), {
        accessories: {
          [ACCESSORY_UUID]: [
            {
              type: 'camera',
              controllerData: {
                data: state,
              },
            },
          ],
        },
      })
    }

    // Opens a recording the camera lets through and acknowledges its end as the hub does. The stream frees the camera.
    async function recordAndAcknowledge(camera: CameraController): Promise<void> {
      const connection = {
        addProtocolHandler: mock.fn<(...args: any[]) => any>(() => true),
        on: mock.fn<(...args: any[]) => any>(),
        remoteAddress: 'test',
        removeListener: mock.fn<(...args: any[]) => any>(),
        removeProtocolHandler: mock.fn<(...args: any[]) => any>(),
        sendEvent: mock.fn<(...args: any[]) => any>(() => true),
        sendResponse: mock.fn<(...args: any[]) => any>(),
      }

      // @ts-expect-error: private access
      camera.recordingManagement!.handleDataSendOpen(connection, 7, {
        reason: 'motion',
        streamId: 1,
        target: 'controller',
        type: 'ipcamera.recording',
      })
      await settle()
      connection.addProtocolHandler.mock.calls[0].arguments[1].eventHandler[Topics.ACK]({ endOfStream: true, streamId: 1 })
    }

    it('tells the delegate a cached recording Active once its published accessory\'s restore completes, after a configuration the restore replays', async () => {
      const bare = recordedCamera()
      const withoutRecord = cachedAccessory()
      withoutRecord.configureController(bare.camera)

      assert.deepEqual(bare.heard, [])

      await publish(withoutRecord, USERNAME)

      assert.deepEqual(bare.heard, ['active true'])

      await withoutRecord.unpublish()
      await withoutRecord.destroy()
      storeRecord()
      const replayed = recordedCamera()
      const withRecord = cachedAccessory()
      withRecord.configureController(replayed.camera)

      await publish(withRecord, USERNAME)

      assert.deepEqual(replayed.heard, ['configuration', 'active true'])
    })

    it('reports nothing more at the first recording once the restore reported the recording state', async () => {
      storeRecord()
      const { camera, heard } = recordedCamera()
      const target = cachedAccessory()
      target.configureController(camera)
      await publish(target, USERNAME)

      await recordAndAcknowledge(camera)

      assert.deepEqual(heard, ['configuration', 'active true'])
    })

    it('reports nothing at the context once a stored record restored and reported the recording state', async () => {
      storeRecord(true)
      const { camera, heard } = recordedCamera()
      const target = cachedAccessory()
      target.configureController(camera)

      await publish(target, USERNAME)

      assert.deepEqual(heard, ['configuration', 'active true'])
    })

    it('reports a cached recording Active again at the first context of a controller removed and configured again on its accessory', async () => {
      const bridge = new Bridge('Bridge', uuid.generate('camera restore report bridge'))
      await publish(bridge, BRIDGE_USERNAME)
      const { camera, heard } = recordedCamera()
      const target = new Accessory('Camera', ACCESSORY_UUID)
      const adopt = (): void => {
        camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value = Characteristic.Active.ACTIVE
      }
      target.configureController(camera)
      adopt()

      bridge.addBridgedAccessory(target)

      assert.deepEqual(heard, ['active true'])

      target.removeController(camera)
      bridge.removeBridgedAccessory(target)
      target.configureController(camera)
      adopt()
      heard.length = 0

      bridge.addBridgedAccessory(target)

      assert.deepEqual(heard, ['active true'])
    })
  })

  describe('the recording services of a camera with the capabilities block, which gives no legacy recording options', () => {
    const CONFIGURATION_CHARACTERISTICS = [
      Characteristic.SupportedCameraRecordingConfiguration,
      Characteristic.SupportedVideoRecordingConfiguration,
      Characteristic.SupportedAudioRecordingConfiguration,
      Characteristic.SelectedCameraRecordingConfiguration,
    ]

    // The cameras a row builds, removed after it. No policy or stream outlives its row.
    const cameras: CameraController[] = []

    afterEach(() => {
      for (const camera of cameras.splice(0)) {
        camera.handleControllerRemoved()
      }

      mock.reset()
    })

    // A camera built from the options given, its services constructed or adopted from a saved map and configured.
    function configured(options: CameraControllerOptions, saved?: CameraControllerServiceMap): CameraController {
      const camera = new CameraController(options)

      cameras.push(camera)

      if (saved) {
        camera.initWithServices(saved)
      } else {
        camera.constructServices()
      }

      camera.configureServices()

      return camera
    }

    function heldConfigurationCharacteristics(camera: CameraController): boolean[] {
      return CONFIGURATION_CHARACTERISTICS.map(type => camera.recordingManagement!.recordingManagementService.testCharacteristic(type))
    }

    it('keeps the legacy recording services under their keys, its recording service carrying Active and Recording Audio Active alone', () => {
      const camera = new CameraController(twoSensorCameraOptions())

      cameras.push(camera)

      const map = camera.constructServices()

      camera.configureServices()

      assert.equal(map.cameraEventRecordingManagement, camera.recordingManagement!.recordingManagementService)
      assert.equal(map.cameraOperatingMode, camera.recordingManagement!.operatingModeService)
      assert.equal(map.dataStreamTransportManagement, camera.recordingManagement!.dataStreamManagement.getService())
      assert.equal(camera.recordingManagement!.options, undefined)
      assert.deepEqual(camera.recordingManagement!.recordingManagementService.characteristics.map(({ UUID }) => UUID), [
        Characteristic.Active.UUID,
        Characteristic.RecordingAudioActive.UUID,
      ])
    })

    it('reports recording Active to its recorder and never a configuration, and saves no recording state, the factory reset\'s report included', async () => {
      const camera = configured(twoSensorCameraOptions())
      const recorder = camera.recordingManagement!.delegate
      const updateRecordingActive = mock.method(recorder, 'updateRecordingActive')
      const updateRecordingConfiguration = mock.method(recorder, 'updateRecordingConfiguration')

      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)
      await settle()

      const state = camera.serialize()!

      camera.handleFactoryReset()

      assert.equal(state.recordingManagement, undefined)
      assert.equal(state.operatingMode?.recordingActive, true)
      assert.deepEqual(callArguments(updateRecordingActive), [
        [true],
        [false],
      ])
      assert.equal(updateRecordingConfiguration.mock.callCount(), 0)
    })

    it('adopts the services a camera with the options saved, removing the configuration characteristics, ignoring the selection and forcing no stream on', async () => {
      const dual = new CameraController(createCameraControllerOptions())
      const saved = dual.constructServices()

      dual.configureServices()
      dual.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      dual.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)
      await settle()

      for (const stream of dual.streamManagements) {
        stream.service.updateCharacteristic(Characteristic.Active, false)
      }

      // The camera that saved the services leaves them, as a restart does, before the camera with the block adopts them.
      const state = dual.serialize()!
      const configurationChanges = mock.fn()

      dual.handleControllerRemoved()

      assert.equal(state.recordingManagement?.selectedConfiguration, SELECTED_CONFIGURATION)
      saved.cameraEventRecordingManagement!.on(ServiceEventTypes.SERVICE_CONFIGURATION_CHANGE, configurationChanges)

      const camera = configured(twoSensorCameraOptions(), saved)
      const updateRecordingConfiguration = mock.method(camera.recordingManagement!.delegate, 'updateRecordingConfiguration')

      camera.deserialize(state)

      assert.equal(camera.recordingManagement!.recordingManagementService, saved.cameraEventRecordingManagement)
      assert.deepEqual(heldConfigurationCharacteristics(camera), [false, false, false, false])
      assert.ok(configurationChanges.mock.callCount() > 0)
      assert.equal(updateRecordingConfiguration.mock.callCount(), 0)
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)

      for (const stream of camera.streamManagements) {
        assert.equal(stream.service.getCharacteristic(Characteristic.Active).value, Characteristic.Active.INACTIVE)
      }
    })

    it('restores its state on a camera that gives the options with no throw and no reset, its recording Active restored and nothing selected', async () => {
      const buffered = configured(twoSensorCameraOptions())

      buffered.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)
      await settle()

      const camera = configured(createCameraControllerOptions())
      const handleFactoryReset = mock.method(camera, 'handleFactoryReset')

      assert.doesNotThrow(() => camera.deserialize(buffered.serialize()!))
      assert.equal(handleFactoryReset.mock.callCount(), 0)
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)
      assert.deepEqual(heldConfigurationCharacteristics(camera), [true, true, true, true])
      // @ts-expect-error: private access
      assert.equal(camera.recordingManagement!.selectedConfiguration, undefined)
    })

    it('forces every stream on when its stored state meets a camera without recording', () => {
      const buffered = configured(twoSensorCameraOptions())
      const camera = configured({
        ...createCameraControllerOptions(),
        recording: undefined,
      })
      const stateChange = mock.fn()

      for (const stream of buffered.streamManagements) {
        stream.service.updateCharacteristic(Characteristic.Active, false)
      }

      camera.setupStateChangeDelegate(stateChange)
      camera.deserialize(buffered.serialize()!)

      for (const stream of camera.streamManagements) {
        assert.equal(stream.service.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)
      }

      assert.ok(stateChange.mock.callCount() > 0)
    })

    it('leaves its streams as they stand on a camera that gives the legacy recording options restoring a state saved with the capabilities block, which '
      + 'holds no stream, forcing none on while it records', () => {
      const state = configured(twoSensorCameraOptions()).serialize()!
      const camera = configured(createCameraControllerOptions())

      for (const stream of camera.streamManagements) {
        stream.service.updateCharacteristic(Characteristic.Active, false)
      }

      camera.deserialize(state)

      assert.equal(state.recordingManagement, undefined)
      assert.deepEqual(state.streamManagements, [])
      assert.equal(camera.streamManagements.length, 2)

      for (const stream of camera.streamManagements) {
        assert.equal(stream.service.getCharacteristic(Characteristic.Active).value, Characteristic.Active.INACTIVE)
      }
    })

    it('throws a TypeError naming the rule for a camera without the capabilities block whose recording option gives no recording options', () => {
      const delegate = new MockDelegate()

      assert.throws(() => new CameraController({
        ...createCameraControllerOptions(),
        // @ts-expect-error The types refuse a recording option without its options, which an untyped caller can still give.
        recording: { delegate },
      }), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
        'A camera without the camera capabilities block needs the recording option\'s options, because it records through them alone.',
      )))
    })
  })

  describe('a camera with the block whose recording option is false', () => {
    // The cameras a row builds, removed after it. No keeper or policy outlives its row.
    const cameras: CameraController[] = []

    afterEach(() => {
      for (const camera of cameras.splice(0)) {
        camera.handleControllerRemoved()
      }

      mock.reset()
    })

    function camera(options: CameraControllerOptions): CameraController {
      const made = new CameraController(options)

      cameras.push(made)

      return made
    }

    // The keys of every recording service a camera with the block publishes while it records, the legacy keys and the HKSV3 recording management's.
    const RECORDING_KEYS = [
      'cameraEventRecordingManagement',
      'cameraOperatingMode',
      'dataStreamTransportManagement',
      ...CMAFRecordingManagement.SERVICE_KEY_ORDER,
    ]

    // A camera with the block over the first and second video sensors, the first stating its motion zones, whose delegate takes talkback, with the
    // controller's motion and occupancy sensors, its recording option the one given.
    function options(recording?: false): CameraControllerCapabilitiesOptions {
      return capabilitiesCameraOptions({
        recording,
        streaming: {
          delegate: {
            talkbackStarted: () => undefined,
            tierDemandStarted: () => undefined,
          },
        },
        videoSensors: [
          {
            ...FIRST_VIDEO_SENSOR,
            motionZones: motionZonesFunction(),
          },
          SECOND_VIDEO_SENSOR,
        ],
      })
    }

    it('publishes none of its recording services, claiming no key of the HKSV3 recording management, and every other service a camera that records '
      + 'publishes', () => {
      const recorded = Object.keys(savedMapOf(camera(options())))
      const silent = camera(options(false))
      const keys = Object.keys(savedMapOf(silent))

      assert.deepEqual(RECORDING_KEYS.filter(key => recorded.includes(key)), RECORDING_KEYS)
      assert.deepEqual(keys, recorded.filter(key => !RECORDING_KEYS.includes(key)))
      assert.ok([
        'microphone',
        'speaker',
        'motionService',
        'occupancyService',
      ].every(key => keys.includes(key)))
      assert.equal(silent.recordingManagement, undefined)
    })

    it('publishes a sensor\'s motion zones service where the sensor states its motionZones function, as a camera that records does', () => {
      const keys = Object.keys(savedMapOf(camera(options(false))))

      assert.ok(keys.includes(MotionZonesManagement.serviceKey(FIRST_VIDEO_SENSOR.uuid)))
      assert.ok(!keys.includes(MotionZonesManagement.serviceKey(SECOND_VIDEO_SENSOR.uuid)))
    })

    it('builds without a motion sensor, publishing none, where the same camera that records is refused for its missing motion sensor', () => {
      const motion = new TypeError('A camera with the camera capabilities block that records needs a motion sensor in its sensors option, since a hub starts '
        + 'its recordings at motion.')

      for (const sensors of [
        undefined,
        { occupancy: true },
        { motion: false },
      ]) {
        assert.ok(!Object.keys(savedMapOf(camera({
          ...options(false),
          sensors,
        }))).includes('motionService'))
        assert.throws(() => new CameraController({
          ...options(),
          sensors,
        }), (thrown: unknown) => isDeepStrictEqual(thrown, motion))
      }
    })

    it('holds each tier marked keepRunning while streaming is allowed and the camera is in service, settling the use \'view\' on it and starting no other, '
      + 'a tier whose use is \'record\' used for nothing, neither held nor in its sensor\'s tier table', () => {
      const delegate = scriptedTierDelegate()
      const silent = camera(capabilitiesCameraOptions({
        recording: false,
        streaming: { delegate },
        videoSensors: [
          {
            ...FIRST_VIDEO_SENSOR,
            tiers: [
              ...FIRST_VIDEO_SENSOR.tiers.map(tier => keptRunning(tier, tier.id === 2)),
              recordedAlone(),
            ],
          },
          SECOND_VIDEO_SENSOR,
        ],
      }))

      silent.constructServices()
      silent.configureServices()
      handPublishedContext(silent)

      // @ts-expect-error: private access
      const table: TierTable = silent.tierTables.get(FIRST_VIDEO_SENSOR.uuid.toLowerCase())

      assert.deepEqual(callArguments(delegate.tierDemandStarted).map(([stream]) => [
        stream.tier.sensorUUID,
        stream.tier.id,
        stream.reason,
        stream.tier.use,
      ]), [
        [
          FIRST_VIDEO_SENSOR.uuid.toLowerCase(),
          2,
          'keepRunning',
          'view',
        ],
      ])
      assert.deepEqual(Array.from(table.videoTiers.keys()), [1, 2, 3])
    })

    it('raises no recording event and no recording problem while motion comes and goes and the camera is switched off and on', () => {
      const silent = camera(options(false))
      const { problems } = problemsOf(NUMBERED_ACCESSORY_UUID)
      const events: string[] = []
      const global = silent.constructServices()['cameraCapabilities:globalOperatingMode']!

      silent.configureServices()
      handPublishedContext(silent)
      silent.on(CameraControllerEvents.RECORDING_STARTED, () => events.push('started'))
      silent.on(CameraControllerEvents.RECORDING_ENDED, () => events.push('ended'))
      silent.updateMotionDetected(true)
      global.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      global.updateCharacteristic(Characteristic.HomeKitCameraActive, true)
      silent.updateMotionDetected(false)

      assert.deepEqual(events, [])
      assert.deepEqual(problems, [])
      // @ts-expect-error: private access
      assert.deepEqual([silent.bufferRecorders.size, silent.servedRecordings, silent.cmafRecordingManagement], [0, undefined, undefined])
    })

    it('throws a TypeError for a top-level recording of false beside the block, as for any top-level recording', () => {
      assert.throws(() => new CameraController({
        ...options(false),
        // @ts-expect-error The types refuse a top-level recording option beside the block, false among its values.
        recording: false,
      }), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
        'A camera with the camera capabilities block states its recording in the block and takes no top-level recording option.',
      )))
    })
  })

  describe('a camera that records from its camera buffer', () => {
    const USERNAME = 'AB:CD:EF:00:44:03'
    const ACCESSORY_UUID = uuid.generate('camera buffer recording')
    const SENSOR_UUID = FIRST_VIDEO_SENSOR.uuid.toLowerCase()

    // The accessories and cameras a row builds, destroyed and removed after it. No hold, recording or policy outlives its row.
    const accessories: Accessory[] = []
    const cameras: CameraController[] = []

    afterEach(async () => {
      for (const accessory of accessories.splice(0)) {
        await accessory.unpublish()
        await accessory.destroy()
      }

      for (const camera of cameras.splice(0)) {
        camera.handleControllerRemoved()
      }

      void Accessory.cleanupAccessoryData(USERNAME)
      mock.reset()
    })

    function camera(options: CameraControllerOptions): CameraController {
      const made = new CameraController(options)

      cameras.push(made)

      return made
    }

    // The fixture's camera recording from its camera buffer as the option given says, its first sensor recording the tiers given by their ids, each other
    // tier of it viewed alone and those listed as on demand stating recordOnDemand.
    function recordingCamera(tierIds: readonly number[], recording?: CameraBufferRecordingOptions, onDemand: readonly number[] = []): BufferCamera {
      const made = bufferCamera(recording)
      const [recordedSensor] = made.options.cameraCapabilities.videoSensors

      recordedSensor.tiers = recordingUses(tierIds, onDemand)

      return made
    }

    // Publishes an accessory through the advertiser the suite mocks, and nothing is announced.
    async function publish(target: Accessory): Promise<void> {
      accessories.push(target)
      await target.publish({
        advertiser: MDNSAdvertiser.BONJOUR,
        category: Categories.CAMERA,
        pincode: '031-45-154',
        username: USERNAME,
      })
    }

    // An accessory's multi-tier stream services, in its order.
    function multiTierOf(target: Accessory): Service[] {
      return target.services.filter(service => service.UUID === Service.CameraMultiTierRTPStreamManagement.UUID)
    }

    function statusActiveOf(services: readonly Service[]): unknown[] {
      return services.map(service => service.getCharacteristic(Characteristic.StatusActive).value)
    }

    // Each service of an accessory in order with its type and subtype, and each of its characteristics' types in order.
    function shapeOf(target: Accessory): unknown[] {
      return target.services.map(({ characteristics, subtype, UUID }) => [
        UUID,
        subtype,
        characteristics.map(({ UUID }) => UUID),
      ])
    }

    /* What the two-sensor camera saved at its first publish when it recorded through its plugin's recording delegate with no legacy recording options, a
     * setup the camera controller refuses beside the block, written out because no camera the library builds saves it: each service the camera built,
     * under its key and in its order, with each characteristic's value and the properties the library set on it beyond its type's own; the camera's
     * state; and the accessory record's configuration hash and number. The accessory's own services stand first and last, as its publish places them.
     */
    type SavedCharacteristic = readonly [WithUUID<new () => Characteristic>, Nullable<CharacteristicValue>, Partial<CharacteristicProps>?]

    type SavedService = readonly [
      string | undefined,
      WithUUID<new (displayName?: string, subtype?: string) => Service>,
      string | undefined,
      readonly SavedCharacteristic[],
    ]

    const ADMIN_WRITE = {
      adminOnlyAccess: [Access.WRITE],
    }

    function savedTierStream(sensorUUID: string, identifier: string): SavedService {
      return [
        `cameraCapabilities:multiTierStream:${sensorUUID}`,
        Service.CameraMultiTierRTPStreamManagement,
        sensorUUID,
        [
          [Characteristic.StreamingEnabled, true],
          [Characteristic.StatusActive, true],
          [
            Characteristic.SupportedVideoStreamTiers,
            'AQECAgFjAxoBBAEAAAACAQIDBKQGAAAEAoAHBQI4BAYBHgAAAxoBBAIAAAACAQMDBAADAAAEAgAFBQLQAgYBHgAAAxoBBAMAAAACAQQDBLQAAAAEAoACBQJoAQYBDw==',
          ],
          [Characteristic.SupportedAudioStreamTiers, 'AQEDAgFuAxgBBAEAAAACBMBdAAADAQQEAQIFARQGAQE='],
          [Characteristic.SupportedRTPConfiguration, 'AgEA'],
          [Characteristic.SetupEndpoints, null],
          [Characteristic.RTPStreamingControl, null],
          [Characteristic.SensorUUID, identifier],
        ],
      ]
    }

    const SAVED_SERVICES: readonly SavedService[] = [
      [
        'cameraCapabilities:cameraCapabilities',
        Service.CameraCapabilities,
        '',
        [
          [Characteristic.Version, '17.99'],
          [Characteristic.CameraCapabilitiesData, 'AQEBAk4BJAEIAQKABwICOAQCENEAAAEAAEAAgAAAAAAAAAEDAQEEAQEFAAAAASQBCAECAAUCAtACAhDSAAACAABAAIAAAAAAAAACAwH/BAECBQA='],
        ],
      ],
      [
        'cameraCapabilities:globalOperatingMode',
        Service.CameraGlobalOperatingMode,
        '',
        [
          [Characteristic.HomeKitCameraActive, 1, ADMIN_WRITE],
          [Characteristic.StreamingEnabled, true],
          [Characteristic.CameraOperatingModeIndicator, 1, ADMIN_WRITE],
        ],
      ],
      savedTierStream(FIRST_VIDEO_SENSOR.uuid.toLowerCase(), '0QAAAQAAQACAAAAAAAAAAQ=='),
      savedTierStream(SECOND_VIDEO_SENSOR.uuid.toLowerCase(), '0gAAAgAAQACAAAAAAAAAAg=='),
      [
        'cameraCapabilities:cameraBufferManagement',
        Service.CameraBufferManagement,
        '',
        [
          [Characteristic.BufferUploadCommand, null],
          [
            Characteristic.BufferActivityCommand,
            null,
            { transient: true },
          ],
          [Characteristic.BufferEventCommand, null],
          [Characteristic.BufferEventSequenceNumber, 0],
          [
            Characteristic.CameraRecordingPublishingPoint,
            null,
            {
              adminOnlyAccess: [Access.READ, Access.WRITE],
              sensitive: true,
              transient: true,
            },
          ],
        ],
      ],
      [
        'cameraCapabilities:cameraKeyManagement',
        Service.CameraKeyManagement,
        '',
        [
          [Characteristic.CameraKey, null, ADMIN_WRITE],
          [Characteristic.CameraKeyID, ''],
        ],
      ],
      [
        'cameraCapabilities:cameraClientCertificateManagement',
        Service.CameraClientCertificateManagement,
        '',
        [
          [Characteristic.CameraClientCSR, null],
          [
            Characteristic.CameraClientCertificate,
            null,
            {
              adminOnlyAccess: [Access.READ, Access.WRITE],
            },
          ],
          [Characteristic.CameraClientCertificateStatus, 'AQEB'],
        ],
      ],
      [
        'microphone',
        Service.Microphone,
        '',
        [
          [Characteristic.Mute, false],
          [Characteristic.Volume, 100],
        ],
      ],
      [
        'speaker',
        Service.Speaker,
        '',
        [
          [Characteristic.Mute, false],
          [Characteristic.Volume, 100],
        ],
      ],
      [
        'motionService',
        Service.MotionSensor,
        '',
        [
          [Characteristic.MotionDetected, false],
          [Characteristic.StatusActive, true],
          [Characteristic.MotionEnabled, true],
          [Characteristic.ContributingSensors, 'AQA='],
        ],
      ],
      [
        'occupancyService',
        Service.OccupancySensor,
        '',
        [
          [Characteristic.OccupancyDetected, 0],
          [Characteristic.StatusActive, true],
        ],
      ],
      [
        'cameraEventRecordingManagement',
        Service.CameraRecordingManagement,
        '',
        [
          [Characteristic.Active, 0, ADMIN_WRITE],
          [Characteristic.RecordingAudioActive, 0],
        ],
      ],
      [
        'cameraOperatingMode',
        Service.CameraOperatingMode,
        '',
        [
          [Characteristic.EventSnapshotsActive, 1, ADMIN_WRITE],
          [Characteristic.HomeKitCameraActive, 1, ADMIN_WRITE],
          [Characteristic.PeriodicSnapshotsActive, 1, ADMIN_WRITE],
        ],
      ],
      [
        'dataStreamTransportManagement',
        Service.DataStreamTransportManagement,
        '',
        [
          [Characteristic.SetupDataStreamTransport, ''],
          [Characteristic.SupportedDataStreamTransportConfiguration, 'AQMBAQA='],
          [Characteristic.Version, '1.0'],
        ],
      ],
      [
        undefined,
        Service.ProtocolInformation,
        undefined,
        [
          [Characteristic.Version, '1.1.0'],
        ],
      ],
    ]

    const SAVED_STATE: CameraControllerState = {
      streamManagements: [],
      operatingMode: {
        eventSnapshotsActive: true,
        globalStreamingEnabled: true,
        homeKitCameraActive: true,
        manuallyDisabled: false,
        motionEnabled: true,
        nightVision: false,
        operatingModeIndicator: true,
        periodicSnapshotsActive: true,
        recordingActive: false,
        recordingAudioActive: false,
        thirdPartyCameraActive: false,
      },
      multiTierStreamManagements: {
        [FIRST_VIDEO_SENSOR.uuid.toLowerCase()]: { streamingEnabled: true },
        [SECOND_VIDEO_SENSOR.uuid.toLowerCase()]: { streamingEnabled: true },
      },
    }

    // The accessory's record as the earlier start saved it, with keys generated for the suite, which a record holds to load at all.
    const SAVED_KEYS = generateEd25519KeyPair()
    const SAVED_RECORD = {
      configHash: 'd565436eb68211c1e8dbaf7556c74052d7babbab',
      configVersion: 2,
      signPk: Buffer.from(SAVED_KEYS.publicKey).toString('hex'),
      signSk: Buffer.from(SAVED_KEYS.secretKey).toString('hex'),
    }

    // The accessory as the accessory cache holds it, the camera's service map among its controllers, built from the saved services.
    function savedAccessory(): SerializedAccessory {
      const saved = new Accessory('Camera D598', ACCESSORY_UUID)
      const map: Record<string, Service> = {}

      for (const [key, type, subtype, characteristics] of SAVED_SERVICES) {
        const service = new type('', subtype)

        for (const characteristic of [...service.characteristics]) {
          if (!characteristics.some(([held]) => held.UUID === characteristic.UUID)) {
            service.removeCharacteristic(characteristic)
          }
        }

        for (const [held, value, props] of characteristics) {
          const characteristic = service.getCharacteristic(held)

          if (props) {
            characteristic.setProps(props)
          }

          characteristic.value = value
        }

        saved.addService(service)

        if (key !== undefined) {
          map[key] = service
        }
      }

      for (const key of ['dataStreamTransportManagement', 'motionService', 'occupancyService']) {
        map.cameraEventRecordingManagement.addLinkedService(map[key])
      }

      return {
        ...Accessory.serialize(saved),
        controllers: [
          {
            services: Object.fromEntries(Object.entries(map).map(([key, service]) => [
              key,
              service.getServiceId(),
            ])),
            type: 'camera',
          },
        ],
        lastKnownUsername: USERNAME,
      }
    }

    it('throws a TypeError naming the rule for a top-level recording option beside the block, with the block\'s own and without it, and a prebuffer that '
      + 'is neither a boolean nor a whole number from 0 to 30000: a negative number, a fraction, a number above 30000, NaN, a string and null', () => {
      const block = bufferCamera().options.cameraCapabilities
      const { recording } = createCameraControllerOptions()

      for (const own of [{}, undefined]) {
        // @ts-expect-error The types refuse the top-level recording option beside the block.
        assert.throws(() => new CameraController({
          ...twoSensorCameraOptions(),
          cameraCapabilities: { ...block, recording: own },
          recording,
        }), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
          'A camera with the camera capabilities block states its recording in the block and takes no top-level recording option.',
        )))
      }

      // An untyped caller alone can state a prebuffer that is no boolean and no number.
      for (const prebuffer of [
        -1,
        1.5,
        30001,
        Number.NaN,
        '5000',
        null,
      ] as unknown[]) {
        assert.throws(() => new CameraController(bufferCamera({ prebuffer: prebuffer as number }).options), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
          `The prebuffer of the camera capabilities block's recording option, ${String(prebuffer)}, is neither a boolean nor a whole number of milliseconds `
          + 'from 0 to 30000.',
        )))
      }
    })

    it('throws a TypeError naming a shouldRecord that is not a function, and throws it before refusing a member of the other form beside the block', () => {
      const { options } = bufferCamera({
        // @ts-expect-error The types refuse a shouldRecord that is not a function, which an untyped caller can still give.
        shouldRecord: 1,
      })
      const refusal = new TypeError('The recording option of the camera capabilities block has a shouldRecord that is not a function.')

      assert.throws(() => new CameraController(options), (thrown: unknown) => isDeepStrictEqual(thrown, refusal))
      // @ts-expect-error The types refuse a member of the other form beside the block.
      assert.throws(() => new CameraController({
        ...options,
        delegate: new MockDelegate(),
        recording: createCameraControllerOptions().recording,
      }), (thrown: unknown) => isDeepStrictEqual(thrown, refusal))
    })

    it('throws the same TypeError for a top-level recording option beside the block that carries a delegate and no recording options', () => {
      const delegate = new MockDelegate()

      assert.throws(() => new CameraController({
        ...bufferCamera().options,
        // @ts-expect-error The types refuse a top-level recording option without its options, which an untyped caller can still give beside the block.
        recording: { delegate },
      }), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
        'A camera with the camera capabilities block states its recording in the block and takes no top-level recording option.',
      )))
    })

    it('records every tier of the block\'s first sensor in that sensor\'s order where the second is viewed alone, served from its best, and throws nothing for '
      + 'a block with no recording option', () => {
      const options = bufferCamera().options
      const { cameraCapabilities: block } = options
      // The first sensor's tiers stated smallest first.
      const reordered = camera({
        ...options,
        cameraCapabilities: {
          ...block,
          videoSensors: block.videoSensors.map((sensor, index) => index === 0
            ? {
                ...sensor,
                tiers: [...sensor.tiers].reverse(),
              }
            : sensor),
        },
      })

      assert.doesNotThrow(() => camera({
        ...options,
        cameraCapabilities: { ...block, recording: undefined },
      }))
      // @ts-expect-error: private access
      assert.deepEqual(reordered.bufferRecording.sensors, [
        {
          prebuffer: 5000,
          prebuffers: new Map([
            [3, 5000],
            [2, 5000],
            [1, 5000],
          ]),
          sensorUUID: SENSOR_UUID,
          served: 1,
          tierIds: [3, 2, 1],
        },
      ])
    })

    it('records the second sensor alone where every tier of the first is viewed alone, and of its tiers the tier 2 alone, every other viewed alone, '
      + 'holding that tier while recording is allowed and settling the use \'both\' on that tier\'s entry alone', async () => {
      const { delegate, options } = bufferCamera()
      const [firstSensor, secondSensor] = options.cameraCapabilities.videoSensors

      firstSensor.tiers = recordingUses([])
      secondSensor.tiers = recordingUses([2])

      const named = camera(options)
      const second = SECOND_VIDEO_SENSOR.uuid.toLowerCase()

      named.constructServices()
      named.configureServices()
      handPublishedContext(named)
      named.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(Characteristic.Active.ACTIVE)
      await settle()

      // @ts-expect-error: private access
      assert.deepEqual(named.bufferRecording.sensors, [
        {
          prebuffer: 5000,
          prebuffers: new Map([
            [2, 5000],
          ]),
          sensorUUID: second,
          served: 2,
          tierIds: [2],
        },
      ])
      assert.deepEqual(streamsOf(delegate).map(({ tier }) => [tier.sensorUUID, tier.id]), [
        [
          second,
          2,
        ],
      ])
      // @ts-expect-error: private access
      const settled: TierStream['tier'][] = named.sensorStreamTiers().flatMap(({ tiers }) => Array.from(tiers.values()))

      assert.deepEqual(settled.filter(({ use }) => use !== 'view').map(({ id, sensorUUID }) => [sensorUUID, id]), [
        [
          second,
          2,
        ],
      ])
    })

    it('records the first sensor\'s one tier whose use is not \'view\' where the second is viewed alone, and every tier of the second sensor where none '
      + 'states a use and the first is viewed alone, that sensor\'s tiers stated smallest first, served from its best', () => {
      const { options } = bufferCamera()
      const block = options.cameraCapabilities
      const reordered = camera({
        ...options,
        cameraCapabilities: {
          ...block,
          videoSensors: block.videoSensors.map((sensor, index) => index === 1
            ? {
                ...SECOND_VIDEO_SENSOR,
                tiers: [...SECOND_VIDEO_SENSOR.tiers].reverse(),
              }
            : {
                ...sensor,
                tiers: recordingUses([]),
              }),
        },
      })
      const named = camera(recordingCamera([3]).options)

      // @ts-expect-error: private access
      assert.deepEqual(named.bufferRecording.sensors, [
        {
          prebuffer: 5000,
          prebuffers: new Map([
            [3, 5000],
          ]),
          sensorUUID: SENSOR_UUID,
          served: 3,
          tierIds: [3],
        },
      ])
      // @ts-expect-error: private access
      assert.deepEqual(reordered.bufferRecording.sensors, [
        {
          prebuffer: 5000,
          prebuffers: new Map([
            [3, 5000],
            [2, 5000],
            [1, 5000],
          ]),
          sensorUUID: SECOND_VIDEO_SENSOR.uuid.toLowerCase(),
          served: 1,
          tierIds: [3, 2, 1],
        },
      ])
    })

    it('settles a camera that states no prebuffer, an empty option, false or 0 as one on demand, every tier it records at a prebuffer of 0, true as one that '
      + 'buffers them at 5000 milliseconds and a whole number up to 30000 as one that buffers them at that number', () => {
      // The camera with its block's recording option exactly as given, the fixture's own prebuffer of true passed over.
      const settled = (recording: CameraBufferRecordingOptions | undefined): unknown => {
        const { options } = bufferCamera()
        const made = camera({
          ...options,
          cameraCapabilities: { ...options.cameraCapabilities, recording },
        })

        // @ts-expect-error: private access
        return made.bufferRecording.sensors[0]
      }
      const supply = (prebuffer: number): unknown => ({
        prebuffer,
        prebuffers: new Map([
          [1, prebuffer],
          [2, prebuffer],
          [3, prebuffer],
        ]),
        sensorUUID: SENSOR_UUID,
        served: 1,
        tierIds: [1, 2, 3],
      })

      assert.deepEqual([
        settled(undefined),
        settled({}),
        settled({ prebuffer: false }),
        settled({ prebuffer: 0 }),
        settled({ prebuffer: true }),
        settled({ prebuffer: 1 }),
        settled({ prebuffer: 30000 }),
      ], [0, 0, 0, 0, 5000, 1, 30000].map(supply))
    })

    it('settles each tier it records buffered at the camera\'s prebuffer unless it states recordOnDemand true, and on demand where it does or the camera '
      + 'states no prebuffer, a recordOnDemand of false forcing nothing', () => {
      // Each recorded tier's settled prebuffer, by its id, of a camera stating the prebuffer given over tier 1 stating no recordOnDemand, tier 2 stating
      // false and tier 3 stating true. The prebuffer is stated as given, undefined among them, which the fixture passes through.
      const prebuffersOf = (prebuffer: boolean | number | undefined): [number, number][] => {
        const { options } = bufferCamera({ prebuffer })
        const [recordedSensor] = options.cameraCapabilities.videoSensors

        recordedSensor.tiers = recordedSensor.tiers.map(({ bitrate, frameRate, height, id, quality, width }) => ({
          bitrate,
          frameRate,
          height,
          id,
          quality,
          recordOnDemand: [undefined, false, true][id - 1],
          width,
        }))

        const made = camera(options)
        // @ts-expect-error: private access
        const { prebuffers }: { prebuffers: ReadonlyMap<number, number> } = made.bufferRecording.sensors[0]

        return [...prebuffers]
      }

      assert.deepEqual([undefined, false, 0, true, 2000].map(prebuffersOf), [
        [
          [1, 0],
          [2, 0],
          [3, 0],
        ],
        [
          [1, 0],
          [2, 0],
          [3, 0],
        ],
        [
          [1, 0],
          [2, 0],
          [3, 0],
        ],
        [
          [1, 5000],
          [2, 5000],
          [3, 0],
        ],
        [
          [1, 2000],
          [2, 2000],
          [3, 0],
        ],
      ])
    })

    it('takes no sensorUUID in its recording option, which the types refuse, every sensor with a tier to record being recorded', () => {
      const recording: CameraBufferRecordingOptions = {
        prebuffer: true,
        // @ts-expect-error The types refuse a recorded sensor, since each tier's use decides which sensors the camera records.
        sensorUUID: SECOND_VIDEO_SENSOR.uuid,
      }

      assert.deepEqual(Object.keys(recording), ['prebuffer', 'sensorUUID'])
    })

    it('throws a TypeError naming the rule for a recording option that is not an object, a camera that records whose every tier on every sensor has the use '
      + '\'view\', naming the sensor of a camera of one, and two recorded tiers of one quality within one sensor, a tier no viewer is offered among them', () => {
      // The fixture's first sensor with its Medium tier restated as a second High tier.
      const twoHigh = (recording?: CameraBufferRecordingOptions): CameraControllerOptions => {
        const { options } = bufferCamera(recording)
        const block = options.cameraCapabilities

        return {
          ...options,
          cameraCapabilities: {
            ...block,
            videoSensors: block.videoSensors.map((sensor, index) => index === 0
              ? {
                  ...sensor,
                  tiers: sensor.tiers.map(tier => tier.id === 2
                    ? {
                        ...tier,
                        quality: CameraVideoQuality.HIGH,
                      }
                    : tier),
                }
              : sensor),
          },
        }
      }
      // The fixture's camera with its sensors' tiers as given, each as the fixture states it where the row gives none.
      const usedAs = (first?: CameraVideoTier[], second?: CameraVideoTier[]): CameraControllerOptions => {
        const { options } = bufferCamera()
        const [firstSensor, secondSensor] = options.cameraCapabilities.videoSensors

        firstSensor.tiers = first ?? firstSensor.tiers
        secondSensor.tiers = second ?? secondSensor.tiers

        return options
      }
      const refusals: [unknown, string][] = [
        [null, 'The recording option of the camera capabilities block is not an object.'],
        [5000, 'The recording option of the camera capabilities block is not an object.'],
      ]

      for (const [recording, sentence] of refusals) {
        assert.throws(
          () => new CameraController(bufferCamera(recording as CameraBufferRecordingOptions).options),
          (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(sentence)),
        )
      }

      // The fixture's camera of its first sensor alone, every tier of it viewed alone.
      const { options: alone } = bufferCamera()

      alone.cameraCapabilities.videoSensors = [
        {
          ...FIRST_VIDEO_SENSOR,
          tiers: recordingUses([]),
        },
      ]

      assert.throws(() => new CameraController(alone), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
        `The video sensor "${SENSOR_UUID}", which the camera records, gives every tier the use `
        + '\'view\', but the camera records at least one: give a tier the use \'both\' or \'record\', or give the recording option as false.',
      )))
      assert.throws(() => new CameraController(usedAs(recordingUses([]))), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
        'Every tier of every video sensor has the use \'view\', but a camera '
        + 'that records records at least one: give a tier the use \'both\' or \'record\', or give the recording option as false.',
      )))
      assert.throws(() => new CameraController(twoHigh()), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
        `The video sensor "${SENSOR_UUID}" records the tiers 1 and 2, which share the quality `
        + 'CameraVideoQuality.HIGH, but a camera records no two tiers of one quality: give the use \'view\' to a tier it need not record, or drop one.',
      )))
      assert.throws(() => new CameraController(usedAs([
        ...FIRST_VIDEO_SENSOR.tiers,
        recordedAlone(),
      ])), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
        `The video sensor "${SENSOR_UUID}" records the tiers 1 and 4, which share the quality CameraVideoQuality.HIGH, but a camera `
        + 'records no two tiers of one quality: give the use \'view\' to a tier it need not record, or drop one.',
      )))
      assert.doesNotThrow(() => new CameraController(usedAs([
        ...recordingUses([2, 3]),
        recordedAlone(),
      ])))
    })

    it('throws the first refusal of the block in its order: each tier\'s own in the sensor\'s order, its use among them, then its sensor\'s, then the '
      + 'recording option\'s shape, its prebuffer and each tier\'s use, each before the block\'s snapshot function and its shouldRecord after it', () => {
      // The fixture's first tier as an untyped caller can state it, its encoding with the members given.
      const untyped = (members: Record<string, unknown>): CameraVideoTier => ({
        ...FIRST_VIDEO_SENSOR.tiers[0],
        ...members,
      }) as unknown as CameraVideoTier
      // The camera with its block's recording option and its sensors' tiers as given, the snapshot function left out where the row says.
      const construct = (recording: unknown, { first, second, snapshotted = true }: {
        first?: CameraVideoTier[]
        second?: CameraVideoTier[]
        snapshotted?: boolean
      } = {}) => (): CameraController => {
        const { options } = bufferCamera(recording as CameraBufferRecordingOptions)
        const [firstSensor, secondSensor] = options.cameraCapabilities.videoSensors

        firstSensor.tiers = first ?? firstSensor.tiers
        secondSensor.tiers = second ?? secondSensor.tiers

        if (snapshotted) {
          return new CameraController(options)
        }

        return new CameraController({
          ...options,
          // @ts-expect-error The types refuse a block whose snapshot is no function.
          cameraCapabilities: { ...options.cameraCapabilities, snapshot: undefined },
        })
      }
      const prebuffer = new TypeError('The prebuffer of the camera capabilities block\'s recording option, -1, is neither a boolean nor a whole number of '
        + 'milliseconds from 0 to 30000.')
      const snapshot = new TypeError('The camera capabilities block has no snapshot function, which answers every snapshot a hub asks for.')
      const [, ...rest] = FIRST_VIDEO_SENSOR.tiers
      // Each step states the faults of the one before it but the first, which the step before it refused.
      const steps: [() => CameraController, TypeError][] = [
        [
          construct({ prebuffer: -1 }, {
            first: [
              untyped({
                keepRunning: 'yes',
                peakBitrate: 1,
                recordOnDemand: 'yes',
                use: 'all',
              }),
              ...rest,
            ],
          }),
          new TypeError(`The keepRunning of the tier 1 of the video sensor "${SENSOR_UUID}" is not a boolean.`),
        ],
        [
          construct({ prebuffer: -1 }, {
            first: [
              untyped({
                keepRunning: true,
                peakBitrate: 1,
                recordOnDemand: 'yes',
                use: 'all',
              }),
              ...rest,
            ],
          }),
          new TypeError(`The use of the tier 1 of the video sensor "${SENSOR_UUID}", all, is not 'view', 'record' or 'both'.`),
        ],
        [
          construct({ prebuffer: -1 }, {
            first: [
              untyped({
                keepRunning: true,
                peakBitrate: 1,
                recordOnDemand: 'yes',
                use: 'record',
              }),
              ...rest,
            ],
          }),
          new TypeError(`The recordOnDemand of the tier 1 of the video sensor "${SENSOR_UUID}" is not a boolean.`),
        ],
        [
          construct({ prebuffer: -1 }, {
            first: [
              untyped({
                keepRunning: true,
                peakBitrate: 1,
                recordOnDemand: true,
                use: 'record',
              }),
              ...rest,
            ],
          }),
          new TypeError(`The tier 1 of the video sensor "${SENSOR_UUID}" takes no keepRunning, since its use is 'record' and no viewer takes it: a prebuffer keeps `
            + 'a recorded tier running.'),
        ],
        [
          construct({ prebuffer: -1 }, {
            first: [
              untyped({ peakBitrate: 1, recordOnDemand: true, use: 'view' }),
              ...rest,
            ],
          }),
          new TypeError(`The tier 1 of the video sensor "${SENSOR_UUID}" takes no recordOnDemand, since its use is 'view' and the camera does not record it.`),
        ],
        [
          construct({ prebuffer: -1 }, {
            first: FIRST_VIDEO_SENSOR.tiers.map(tier => untyped({ id: tier.id, peakBitrate: 1, use: 'record' })),
          }),
          new TypeError(`The peakBitrate of the tier 1 of the video sensor "${SENSOR_UUID}", 1 kbps, is below its bitrate of 1700 kbps.`),
        ],
        [
          construct({ prebuffer: -1 }, {
            first: FIRST_VIDEO_SENSOR.tiers.map(tier => untyped({ id: tier.id, use: 'record' })),
          }),
          new TypeError(`The video sensor "${SENSOR_UUID}" offers a viewer no tier, since the use of each of its tiers is 'record', but each sensor offers at `
            + 'least one.'),
        ],
        [
          construct({ prebuffer: -1 }, {
            first: recordingUses([]),
          }),
          prebuffer,
        ],
        [
          construct({ prebuffer: true }, {
            first: recordingUses([]),
          }),
          new TypeError('Every tier of every video sensor has the use \'view\', but a camera that records records at least one: give a tier the use '
            + '\'both\' or \'record\', or give the recording option as false.'),
        ],
        [
          construct({ prebuffer: true }, {
            first: [
              ...FIRST_VIDEO_SENSOR.tiers,
              recordedAlone(),
            ],
            snapshotted: false,
          }),
          new TypeError(`The video sensor "${SENSOR_UUID}" records the tiers 1 and 4, which share the quality CameraVideoQuality.HIGH, but a camera records no two `
            + 'tiers of one quality: give the use \'view\' to a tier it need not record, or drop one.'),
        ],
        [
          construct({ prebuffer: -1 }, { snapshotted: false }),
          prebuffer,
        ],
        [
          construct({ prebuffer: true, shouldRecord: 1 }, { snapshotted: false }),
          snapshot,
        ],
      ]

      for (const [step, refusal] of steps) {
        assert.throws(step, (thrown: unknown) => isDeepStrictEqual(thrown, refusal))
      }

      assert.doesNotThrow(construct({ prebuffer: true }, {
        first: [
          ...recordingUses([2, 3]),
          recordedAlone(),
        ],
      }))
    })

    it('hands the snapshot function no keyframe of an on-demand camera before any open, and the keyframe of its recording\'s stream while it runs',
      async () => {
        const { delegate, options } = bufferCamera({ prebuffer: false })
        const made = camera(options)
        const snapshot = options.cameraCapabilities.snapshot as Mock<typeof options.cameraCapabilities.snapshot>

        made.constructServices()
        made.configureServices()
        handPublishedContext(made)
        made.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(Characteristic.Active.ACTIVE)
        await made.handleSnapshotRequest(360, 640, 'Camera')

        const admission = (made.recordingManagement!.delegate as BufferRecorder).admit(1) as Extract<RecordingAdmission, { admitted: true }>

        void admission.serve()
        await settle()

        const stream = streamsOf(delegate)[0]

        stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
        stream.write(tierStreamFragment({
          picture: [
            tierPicture({ keyframe: true }),
          ],
          pictureTime: 0n,
        }))
        await made.handleSnapshotRequest(360, 640, 'Camera')

        assert.deepEqual(callArguments(snapshot).map(([request]) => request.keyframe !== undefined), [false, true])
      })

    it('reaches nothing a configure advertises, holds or calls from a change to the plugin\'s entries after construction', async () => {
      const zones = motionZonesFunction()
      const later = motionZonesFunction()
      const options = bufferCamera().options
      const { delegate } = options.cameraCapabilities.streaming
      const sensors = [
        videoSensor(FIRST_VIDEO_SENSOR.uuid, { motionZones: zones }),
        videoSensor(SECOND_VIDEO_SENSOR.uuid, {
          dimensions: { width: 1280, height: 720 },
          intent: CameraSensorIntent.PACKAGE,
        }),
      ]
      const built = camera({
        ...options,
        cameraCapabilities: { ...options.cameraCapabilities, videoSensors: sensors },
      })
      const advertised = (map: CameraControllerServiceMap): unknown[] => Object.keys(map).filter(key => key.startsWith('cameraCapabilities:')).flatMap(key => [
        map[key]!.getCharacteristic(Characteristic.CameraCapabilitiesData).value,
        map[key]!.getCharacteristic(Characteristic.SupportedVideoStreamTiers).value,
        map[key]!.getCharacteristic(Characteristic.SupportedAudioStreamTiers).value,
      ])
      const first = advertised(built.constructServices())

      built.configureServices()
      sensors[0].tiers[0].bitrate = 900
      sensors[0].tiers[1].keepRunning = true
      sensors[0].audio.bitrate = 64
      sensors[0].motionZones = later
      built.handleControllerRemoved()

      const second = advertised(built.constructServices())

      built.configureServices()
      built.handleFactoryReset()
      await settle()

      assert.deepEqual(second, first)
      assert.equal(delegate.tierDemandStarted.mock.callCount(), 0)
      assert.ok(zones.mock.callCount() > 0)
      assert.equal(later.mock.callCount(), 0)
    })

    it('raises its hold once published on a restored camera recording is allowed on, and raises and releases it with each move of recording allowed, a '
      + 'reset and a removal releasing it', async () => {
      const saved = camera(recordingCamera([1]).options).constructServices()

      saved.cameraEventRecordingManagement!.getCharacteristic(Characteristic.Active).value = Characteristic.Active.ACTIVE

      const options = recordingCamera([1]).options
      const { delegate } = options.cameraCapabilities.streaming
      const restored = camera(options)
      const active = (): Characteristic => restored.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)
      const calls = (): number[] => [
        delegate.tierDemandStarted.mock.callCount(),
        endsOf(delegate),
      ]

      restored.initWithServices(saved)
      restored.configureServices()
      handPublishedContext(restored)
      await settle()

      assert.deepEqual(calls(), [1, 0])
      assert.deepEqual([streamsOf(delegate)[0].tier.sensorUUID, streamsOf(delegate)[0].tier.id], [SENSOR_UUID, 1])

      active().updateValue(Characteristic.Active.INACTIVE)
      await settle()

      assert.deepEqual(calls(), [1, 1])

      active().updateValue(Characteristic.Active.ACTIVE)
      await settle()
      restored.handleFactoryReset()
      await settle()

      assert.deepEqual(calls(), [2, 2])

      active().updateValue(Characteristic.Active.ACTIVE)
      await settle()
      restored.handleControllerRemoved()
      await settle()

      assert.deepEqual(calls(), [3, 3])
    })

    it('keeps its services and its state and gains each sensor\'s webrtc service, raising its configuration number once, when it moves from its '
      + 'plugin\'s recording delegate to its camera buffer', async () => {
      // A restart finds the accessory record, the cached accessory and the camera's state the camera saved, before the camera with the block adopts them.
      HAPStorage.storage().setItemSync(AccessoryInfo.persistKey(USERNAME), SAVED_RECORD)

      const restored = Accessory.deserialize(savedAccessory())
      const shape = shapeOf(restored)
      const buffered = camera(bufferCamera().options)
      const sensorUUIDs = [FIRST_VIDEO_SENSOR, SECOND_VIDEO_SENSOR].map(sensor => sensor.uuid.toLowerCase())

      restored.configureController(buffered)
      buffered.deserialize(SAVED_STATE)
      await publish(restored)

      // A camera with the block answers views from away, which is why the restore adds each sensor's WebRTC stream service after every service the accessory
      // held, with that service's streaming enabled in the camera's state, and the configuration number rises once for them.
      assert.equal(restored._accessoryInfo!.getConfigVersion(), SAVED_RECORD.configVersion + 1)
      assert.deepEqual(shapeOf(restored).slice(0, shape.length), shape)
      assert.deepEqual(
        restored.services.slice(shape.length).map(({ subtype, UUID }) => [UUID, subtype]),
        sensorUUIDs.map(sensorUUID => [Service.CameraWebRTCStreamManagement.UUID, sensorUUID]),
      )
      assert.deepEqual(buffered.serialize(), {
        ...SAVED_STATE,
        recordingManagement: undefined,
        webRTCStreamManagements: Object.fromEntries(sensorUUIDs.map(sensorUUID => [
          sensorUUID,
          { streamingEnabled: true },
        ])),
        microphoneMuted: false,
        speakerMuted: false,
      })
    })

    it('adds each segment its recorder sends to the served record, where the HKSV3 recording management\'s open finds it by its place', async () => {
      const options = bufferCamera().options
      const { delegate } = options.cameraCapabilities.streaming
      const buffered = camera(options)

      buffered.constructServices()
      buffered.configureServices()
      handPublishedContext(buffered)

      const { dataStreamManagement, recordingManagementService } = buffered.recordingManagement!

      recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(Characteristic.Active.ACTIVE)

      const stream = delegate.tierDemandStarted.mock.calls[0].arguments[0]

      stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))

      for (let index = 0; index < 241; index++) {
        stream.write(tierStreamFragment({
          picture: [
            tierPicture({ keyframe: index % 30 === 0 }),
          ],
          pictureTime: BigInt(index * 3000),
        }))
      }

      // @ts-expect-error: private access
      const feed: ServedRecordings = buffered.servedRecordings
      const begin = mock.method(feed, 'begin')
      const client = await DataStreamClient.connect(dataStreamManagement)

      client.request(Protocols.DATA_SEND, Topics.OPEN, {
        reason: 'motion',
        streamId: 1,
        target: 'controller',
        type: 'ipcamera.recording',
      })
      await settle()

      const recording = begin.mock.calls[0].result as ServedRecording
      const sent = client.events(Protocols.DATA_SEND, Topics.DATA).map(({ packets: [{ data }] }) => data as Buffer)
      const fragment = recording.fragment(0)!

      // The camera's default prebuffer of 5 seconds opens the recording at the keyframe of 3 seconds: one segment of 4 seconds stands whole at the open.
      assert.deepEqual(recording.run?.initialization, sent[0])
      assert.deepEqual([sent.length, recording.length, fragment.timescaleDuration], [2, 1, 120n * 3000n])
      assert.deepEqual(feed.fragmentAt(fragment.place, 'start'), { fragment, recording })
    })

    describe('its service, while its accessory is published', () => {
      // Each value the services' Status Active moves to from here on, in order, a write that leaves it as it stands recording nothing.
      function movesOf(services: readonly Service[]): unknown[] {
        const moves: unknown[] = []

        for (const service of services) {
          service.getCharacteristic(Characteristic.StatusActive).on(CharacteristicEventTypes.CHANGE, ({ newValue, oldValue }: CharacteristicChange) => {
            if (newValue !== oldValue) {
              moves.push(newValue)
            }
          })
        }

        return moves
      }

      // A Camera Zones value holding one triangle, which a row draws as a hub would.
      const DRAWN = encodeCameraZones({
        zoneData: [
          {
            method: CameraZoneApplicationMethod.NORMAL,
            polygons: [
              {
                identifier: 'a0000001-0000-4000-8000-00000000000a',
                vertices: [
                  [0, 0],
                  [100, 0],
                  [0, 100],
                ],
              },
            ],
          },
        ],
        zoneDataVersion: 2,
      })

      // A camera with the zones function on its first sensor, recording from its camera buffer or recording nothing as the row says.
      function zonedCamera(records: boolean): CameraController {
        const { options } = bufferCamera()

        options.cameraCapabilities.videoSensors[0].motionZones = motionZonesFunction()

        if (!records) {
          options.cameraCapabilities.recording = false
        }

        return camera(options)
      }

      for (const [what, records] of [
        ['records', true],
        ['records nothing', false],
      ] as const) {
        it(`tells a subscriber nothing of its sensors' Status Active or its zones as a switched-off camera with zones drawn that ${what} is restored after `
          + 'its accessory\'s publish', async () => {
          const first = new Accessory('Camera', ACCESSORY_UUID)

          const hub = buildEmitterConnection()

          first.configureController(zonedCamera(records))
          await publish(first)
          await first.getService(Service.CameraMotionZones)!.getCharacteristic(Characteristic.CameraZones).handleSetRequest(DRAWN, hub)

          const homeKitCameraActive = first.getService(Service.CameraGlobalOperatingMode)!.getCharacteristic(Characteristic.HomeKitCameraActive)

          await homeKitCameraActive.handleSetRequest(Characteristic.HomeKitCameraActive.OFF, hub)
          await settle()
          await first.unpublish()

          // The restart Homebridge makes: the cached accessory published, and its camera configured after it.
          const restored = Accessory.deserialize(Accessory.serialize(first))

          await publish(restored)

          const sensors = [Service.MotionSensor, Service.OccupancySensor].map(type => restored.getService(type)!)
          const zones = restored.getService(Service.CameraMotionZones)!
          const moves = movesOf(sensors)

          for (const type of [Characteristic.Active, Characteristic.CameraZones]) {
            zones.getCharacteristic(type).on(CharacteristicEventTypes.CHANGE, ({ newValue, oldValue }: CharacteristicChange) => {
              if (newValue !== oldValue) {
                moves.push(newValue)
              }
            })
          }

          restored.configureController(zonedCamera(records))
          await settle()

          assert.deepEqual(moves, [])
          assert.deepEqual([
            ...statusActiveOf(sensors),
            zones.getCharacteristic(Characteristic.CameraZones).value,
          ], [false, false, DRAWN])
        })
      }

      it('writes the default zones to a cached zones service holding a drawn value with no stored record behind it, its camera configured on the published '
        + 'accessory, a subscriber hearing that one move', async () => {
        const first = new Accessory('Camera', ACCESSORY_UUID)

        first.configureController(zonedCamera(true))
        first.getService(Service.CameraMotionZones)!.updateCharacteristic(Characteristic.CameraZones, DRAWN)

        // The cached accessory Homebridge publishes before it configures the camera, its zones service holding the drawn value and no record stored.
        const cached = Accessory.deserialize(Accessory.serialize(first))

        await publish(cached)

        const zones = cached.getService(Service.CameraMotionZones)!.getCharacteristic(Characteristic.CameraZones)
        const moves: unknown[] = []

        zones.on(CharacteristicEventTypes.CHANGE, ({ newValue, oldValue }: CharacteristicChange) => {
          if (newValue !== oldValue) {
            moves.push(newValue)
          }
        })
        cached.configureController(zonedCamera(true))
        await settle()

        const defaults = encodeCameraZones({ zoneData: [], zoneDataVersion: 2 })

        assert.deepEqual(moves, [defaults])
        assert.equal(zones.value, defaults)
      })

      it('writes a plugin\'s own sensor\'s Status Active at the camera\'s first context and none at its configure', () => {
        const own = new Service.MotionSensor('Own', 'own')
        const made = camera({
          ...bufferCamera().options,
          sensors: { motion: own },
        })

        own.setCharacteristic(Characteristic.StatusActive, false)
        made.constructServices()
        made.configureServices()

        const configured = own.getCharacteristic(Characteristic.StatusActive).value

        handPublishedContext(made)

        assert.deepEqual([configured, own.getCharacteristic(Characteristic.StatusActive).value], [false, true])
      })

      it('raises no kept tier and no recorded tier while its accessory is not published, recording and streaming on, leaving each multi-tier status active '
        + 'on, and raises each once its accessory is published', async () => {
        const { delegate, options } = bufferCamera({ prebuffer: 1 })
        const made = camera({
          ...options,
          cameraCapabilities: {
            ...options.cameraCapabilities,
            videoSensors: options.cameraCapabilities.videoSensors.map((sensor, index) => ({
              ...sensor,
              tiers: ((index === 0)
                ? recordingUses([1])
                : sensor.tiers).map(tier => keptRunning(tier, (index === 0) && (tier.id === 2))),
            })),
          },
        })
        const accessory = new Accessory('Camera', ACCESSORY_UUID)

        accessory.configureController(made)
        made.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(Characteristic.Active.ACTIVE)
        await settle()

        const unpublished = [
          streamsOf(delegate).length,
          statusActiveOf(multiTierOf(accessory)),
        ]

        await publish(accessory)
        await settle()

        assert.deepEqual(unpublished, [
          0,
          [true, true],
        ])
        assert.deepEqual([
          streamsOf(delegate).map(({ tier }) => [tier.sensorUUID, tier.id]),
          statusActiveOf(multiTierOf(accessory)),
        ], [
          [
            [SENSOR_UUID, 2],
            [SENSOR_UUID, 1],
          ],
          [true, true],
        ])
      })

      for (const [when, order, cached, moved] of [
        [
          'before its unpublish, the cache holding each true, moving none',
          'before',
          [true, true],
          [],
        ],
        [
          'after its unpublish, as Homebridge\'s shutdown saves it, the cache holding each true, moving none',
          'after',
          [true, true],
          [],
        ],
      ] as const) {
        it(`moves no multi-tier status active to false at a configure after its accessory's publish, the accessory saved ${when}`, async () => {
          const first = new Accessory('Camera', ACCESSORY_UUID)
          const earlier = camera(bufferCamera().options)
          let saved: SerializedAccessory

          first.configureController(earlier)
          await publish(first)
          await first.controllerStorage.save()

          if (order === 'before') {
            saved = Accessory.serialize(first)
            await first.unpublish()
          } else {
            await first.unpublish()
            saved = Accessory.serialize(first)
          }

          first.removeController(earlier)

          // Homebridge restores the cached accessory, publishes it and then configures its camera, which means the listeners stand before the configure.
          const restored = Accessory.deserialize(saved)

          await publish(restored)

          const services = multiTierOf(restored)
          const held = statusActiveOf(services)
          const moves = movesOf(services)

          restored.configureController(camera(bufferCamera().options))
          await settle()

          assert.deepEqual([
            held,
            moves,
            statusActiveOf(services),
          ], [
            cached,
            moved,
            [true, true],
          ])
        })
      }

      it('writes each multi-tier status active false at its first context for a camera its stored state reads off and its cache holds true, configured '
        + 'before its publish, and moves each to true once as the camera is switched on', async () => {
        const first = new Accessory('Camera', ACCESSORY_UUID)
        const earlier = camera(bufferCamera().options)
        const cameraActive = (target: Accessory): Characteristic => target.getService(Service.CameraGlobalOperatingMode)!
          .getCharacteristic(Characteristic.HomeKitCameraActive)

        // The accessory is saved with the camera on, and the camera's stored state with it switched off after.
        first.configureController(earlier)
        await publish(first)

        const saved = Accessory.serialize(first)

        cameraActive(first).setValue(false)
        await settle()
        await first.controllerStorage.save()
        await first.unpublish()
        first.removeController(earlier)

        const restored = Accessory.deserialize(saved)
        const services = multiTierOf(restored)
        const cached = statusActiveOf(services)

        restored.configureController(camera(bufferCamera().options))
        await publish(restored)
        await settle()

        const stored = statusActiveOf(services)
        const moves = movesOf(services)

        cameraActive(restored).setValue(true)
        await settle()

        assert.deepEqual([
          cached,
          stored,
          moves,
        ], [
          [true, true],
          [false, false],
          [true, true],
        ])
      })
    })

    describe('its source\'s state', () => {
      // The two-sensor camera with its first sensor's tier 2 marked keepRunning, recording its first sensor's tier 1 at a prebuffer of 1 millisecond, and
      // an accessory for it, which the row configures it on, its delegate's starts read by their tiers.
      function keptCamera(): { accessory: Accessory, made: CameraController, starts: () => number[] } {
        const { delegate, options } = bufferCamera({ prebuffer: 1 })
        const made = camera({
          ...options,
          cameraCapabilities: {
            ...options.cameraCapabilities,
            videoSensors: options.cameraCapabilities.videoSensors.map((sensor, index) => ({
              ...sensor,
              tiers: ((index === 0)
                ? recordingUses([1])
                : sensor.tiers).map(tier => keptRunning(tier, (index === 0) && (tier.id === 2))),
            })),
          },
        })

        return {
          accessory: new Accessory('Camera', ACCESSORY_UUID),
          made,
          starts: () => streamsOf(delegate).map(({ tier }) => tier.id),
        }
      }

      function recordingOn(made: CameraController): void {
        made.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(Characteristic.Active.ACTIVE)
      }

      it('raises no tier once published for a camera whose source was stated away before its configure, leaving each multi-tier status active on, and '
        + 'raises each tier it holds once its source is stated available', async () => {
        const { accessory, made, starts } = keptCamera()

        made.updateSourceState('away')
        accessory.configureController(made)
        recordingOn(made)
        await publish(accessory)
        await settle()

        const away = [
          starts(),
          statusActiveOf(multiTierOf(accessory)),
        ]

        made.updateSourceState('available')
        await settle()

        assert.deepEqual([
          away,
          [
            starts(),
            statusActiveOf(multiTierOf(accessory)),
          ],
        ], [
          [
            [],
            [true, true],
          ],
          [
            [2, 1],
            [true, true],
          ],
        ])
      })

      it('holds its source stated away through a factory reset, an unpublish and a publish, and a removal and a configure again, raising no tier until '
        + 'its source is stated available', async () => {
        const { accessory, made, starts } = keptCamera()

        accessory.configureController(made)
        await publish(accessory)
        await settle()
        made.updateSourceState('away')
        made.handleFactoryReset()
        await accessory.unpublish()
        await publish(accessory)
        accessory.removeController(made)
        accessory.configureController(made)
        await settle()

        const held = starts()

        made.updateSourceState('available')
        await settle()

        assert.deepEqual([
          held,
          starts().slice(held.length),
        ], [
          [2],
          [2],
        ])
      })

      it('reads recovering stated while its source is away as available, raising each tier it holds and reading each multi-tier status active true', async () => {
        const { accessory, made, starts } = keptCamera()

        accessory.configureController(made)
        recordingOn(made)
        await publish(accessory)
        made.updateSourceState('away')
        await settle()

        const away = starts().length

        made.updateSourceState('recovering')
        await settle()

        assert.deepEqual([
          starts().slice(away),
          statusActiveOf(multiTierOf(accessory)),
        ], [
          [2, 1],
          [true, true],
        ])
      })

      it('tells every keeper and then every tier table its source is recovering at a statement of recovering while its source is not away', async () => {
        const { accessory, made } = keptCamera()

        accessory.configureController(made)
        recordingOn(made)
        await publish(accessory)

        // @ts-expect-error: private access
        const { every }: { every: readonly TierKeeper[] } = made.keepers
        // @ts-expect-error: private access
        const tables: TierTable[] = Array.from(made.tierTables.values())
        const { sourceRecovering: tellKeeper } = TierKeeper.prototype
        const { sourceRecovering: tellTable } = TierTable.prototype
        const told: string[] = []

        // Each keeper and each table is listed by its place as its call begins.
        mock.method(TierKeeper.prototype, 'sourceRecovering', function (this: TierKeeper): void {
          told.push(`keeper ${every.indexOf(this)}`)
          tellKeeper.call(this)
        })
        mock.method(TierTable.prototype, 'sourceRecovering', function (this: TierTable): void {
          told.push(`table ${tables.indexOf(this)}`)
          tellTable.call(this)
        })
        made.updateSourceState('recovering')

        // Every keeper is told before any table, which keeps each keeper's gap ahead of its demand's end.
        assert.deepEqual(told, [
          'keeper 0',
          'keeper 1',
          'table 0',
          'table 1',
        ])
      })

      it('leaves a camera without the block as it stands at each statement of its source, and throws a TypeError naming the states for a value that is '
        + 'none of them, on a camera without the block and with it', async () => {
        const legacy = camera(createCameraControllerOptions())
        const map = legacy.constructServices()

        legacy.configureServices()

        // Every value the camera's services hold, its stored state and a snapshot it serves.
        const reading = async (): Promise<unknown[]> => [
          Object.values(map).map(service => service?.characteristics.map(({ UUID, value }) => [UUID, value])),
          legacy.serialize(),
          await legacy.handleSnapshotRequest(100, 100, 'SomeAccessory', ResourceRequestReason.EVENT),
        ]
        const before = await reading()

        legacy.updateSourceState('away')

        const away = await reading()

        legacy.updateSourceState('available')

        assert.deepEqual([
          away,
          await reading(),
        ], [
          before,
          before,
        ])

        for (const made of [
          legacy,
          camera(bufferCamera().options),
        ]) {
          // @ts-expect-error The types refuse a value that is none of the source's states.
          const statement = (): void => made.updateSourceState('gone')

          assert.throws(statement, TypeError)
          assert.throws(statement, (error: Error) => error.message.includes('The source state gone is none of \'available\', \'recovering\' and \'away\'.'))
        }
      })

      it('moves no motion or occupancy sensor\'s status active and writes none as its source is stated away and then available, its stream services\' '
        + 'status active staying on', async () => {
        const made = camera(bufferCamera().options)
        const accessory = new Accessory('Camera', ACCESSORY_UUID)

        accessory.configureController(made)
        await publish(accessory)

        const sensors = [made.motionService!, made.occupancyService!]
        const written: unknown[] = []

        for (const sensor of sensors) {
          sensor.getCharacteristic(Characteristic.StatusActive).on(CharacteristicEventTypes.CHANGE, ({ newValue }: CharacteristicChange) => {
            written.push(newValue)
          })
        }

        const held = [
          made.recordingManagement!.sensorServices,
          sensors.map(sensor => sensor.getCharacteristic(Characteristic.StatusActive).value),
        ]

        made.updateSourceState('away')

        const away = statusActiveOf(multiTierOf(accessory))

        made.updateSourceState('available')

        assert.deepEqual([
          held,
          away,
          statusActiveOf(multiTierOf(accessory)),
          written,
          sensors.map(sensor => sensor.getCharacteristic(Characteristic.StatusActive).value),
        ], [
          [
            sensors,
            [true, true],
          ],
          [true, true],
          [true, true],
          [],
          [true, true],
        ])
      })

      it('raises no kept tier after a start that states its source away, that tier\'s stream ending with no alert and no warning, and raises each kept '
        + 'tier once its source is stated available', async () => {
        const { delegate, options } = bufferCamera({ prebuffer: 1 })
        const made = camera({
          ...options,
          cameraCapabilities: {
            ...options.cameraCapabilities,
            videoSensors: options.cameraCapabilities.videoSensors.map((sensor, index) => ({
              ...sensor,
              tiers: sensor.tiers.map(tier => keptRunning(tier, (index === 0) && (tier.id !== 1))),
            })),
          },
        })
        const accessory = new Accessory('Camera', ACCESSORY_UUID)
        const warn = mock.method(console, 'warn', () => undefined)
        const { problems: alerts } = problemsOf(ACCESSORY_UUID)
        const starts = (): number[] => streamsOf(delegate).map(({ tier }) => tier.id)

        // The plugin's first start finds its source unreachable and states it away before it answers.
        delegate.tierDemandStarted.mock.mockImplementationOnce(async (stream, signal) => {
          made.updateSourceState('away')
          unscriptedStart(delegate, stream, signal)
        })
        accessory.configureController(made)
        await publish(accessory)
        await settle()

        const away = [
          starts(),
          endsOf(delegate, 2),
          alerts,
          statusActiveOf(multiTierOf(accessory)),
        ]

        made.updateSourceState('available')
        await settle()

        assert.deepEqual([
          away,
          callArguments(warn),
          starts().slice(1),
        ], [
          [
            [2],
            1,
            [],
            [true, true],
          ],
          [],
          [2, 3],
        ])
      })
    })

    describe('the tiers its sensors keep running', () => {
      interface Keeping {
        readonly camera: CameraController
        readonly delegate: ScriptedTierDelegate
        // The problems heard on the channel of the published context's accessory.
        readonly alerts: CameraProblem[]
        // Writes Recording Active, which with HomeKit Camera Active on decides whether recording is allowed, and the global Streaming Enabled, which
        // with it decides whether streaming is allowed.
        recording: (active: boolean) => void
        streaming: (enabled: boolean) => void
        // Each demand's start and end the delegate heard, as its sensor, the first or the second, and its tier, and the span of the first sensor's tier.
        starts: () => [string, number][]
        ends: () => [string, number][]
        span: (tierId: number) => number
      }

      // The two-sensor camera recording the first sensor's best tier, tier 1, each sensor's tiers in the list at its index marked keepRunning, constructed,
      // configured and handed a published context, whose accessory's problems it reads, its global Streaming Enabled turned off before the configure where a
      // row asks.
      function keeping(lists: readonly (number[] | undefined)[], { streamingEnabled = true }: { streamingEnabled?: boolean } = {}): Keeping {
        const { delegate, options } = bufferCamera()
        const kept = camera({
          ...options,
          cameraCapabilities: {
            ...options.cameraCapabilities,
            videoSensors: options.cameraCapabilities.videoSensors.map((sensor, index) => ({
              ...sensor,
              tiers: ((index === 0)
                ? recordingUses([1])
                : sensor.tiers).map(tier => keptRunning(tier, lists[index]?.includes(tier.id) ?? false)),
            })),
          },
        })
        const { problems: alerts } = problemsOf(NUMBERED_ACCESSORY_UUID)
        const map = kept.constructServices()
        const named = (streams: readonly TierStream[]): [string, number][] => streams.map(({ tier }) => [
          tier.sensorUUID === SENSOR_UUID
            ? 'first'
            : 'second',
          tier.id,
        ])

        if (!streamingEnabled) {
          map['cameraCapabilities:globalOperatingMode']!.updateCharacteristic(Characteristic.StreamingEnabled, false)
        }

        kept.configureServices()
        handPublishedContext(kept)

        return {
          alerts,
          camera: kept,
          delegate,
          ends: () => named(endedOf(delegate)),
          recording: (active) => {
            kept.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(active
              ? Characteristic.Active.ACTIVE
              : Characteristic.Active.INACTIVE)
          },
          // @ts-expect-error: private access
          span: tierId => kept.tierTables.get(SENSOR_UUID)!.videoTiers.get(tierId)!.buffer.span,
          starts: () => named(streamsOf(delegate)),
          streaming: (enabled) => {
            map['cameraCapabilities:globalOperatingMode']!.updateCharacteristic(Characteristic.StreamingEnabled, enabled)
          },
        }
      }

      it('holds each tier marked keepRunning once published while streaming is allowed, with one tierDemandStarted, releases it when streaming stops '
        + 'being allowed and raises it again when it returns', async () => {
        const { ends, starts, streaming } = keeping([
          [2],
          [3],
        ])

        await settle()

        assert.deepEqual([
          starts(),
          ends(),
        ], [
          [
            ['first', 2],
            ['second', 3],
          ],
          [],
        ])

        streaming(false)
        await settle()

        assert.deepEqual([
          starts().length,
          ends(),
        ], [
          2,
          [
            ['first', 2],
            ['second', 3],
          ],
        ])

        streaming(true)
        await settle()

        assert.deepEqual([
          starts().slice(2),
          ends().length,
        ], [
          [
            ['first', 2],
            ['second', 3],
          ],
          2,
        ])
      })

      it('answers the first sensor\'s newest keyframe with no sensor named and the named sensor\'s in any case, and nothing for a sensor the camera does '
        + 'not have, a camera not configured and a camera without the block', async () => {
        const { camera: kept, delegate } = keeping([
          [2],
          [3],
        ])

        await settle()

        // Each sensor's kept tier is written a keyframe of octets of its own, which the movie's one sample, its last octets, carries.
        const keyframes = new Map(streamsOf(delegate).map((stream) => {
          const keyframe = tierPicture({
            inBand: true,
            keyframe: true,
            octets: stream.tier.sensorUUID === SENSOR_UUID
              ? 120
              : 140,
          })

          stream.write(tierStreamInitialization())
          stream.write(tierStreamFragment({
            picture: [keyframe],
          }))

          return [stream.tier.sensorUUID, keyframe.data]
        }))
        const tail = (movie: Buffer, keyframe: Buffer): Buffer => movie.subarray(movie.length - keyframe.length)
        const first = keyframes.get(SENSOR_UUID)!
        const second = keyframes.get(SECOND_VIDEO_SENSOR.uuid.toLowerCase())!
        const legacy = camera(createCameraControllerOptions())

        legacy.constructServices()
        legacy.configureServices()

        assert.deepEqual(tail(kept.latestKeyframe()!.movie, first), first)
        assert.deepEqual(tail(kept.latestKeyframe(SECOND_VIDEO_SENSOR.uuid.toUpperCase())!.movie, second), second)
        assert.equal(kept.latestKeyframe('C0000003-0000-4000-8000-000000000003'), undefined)
        assert.equal(camera(bufferCamera().options).latestKeyframe(), undefined)
        assert.equal(legacy.latestKeyframe(), undefined)
      })

      it('raises none of the tiers marked keepRunning at a configure while streaming is not allowed, and each once streaming is allowed', async () => {
        const { ends, starts, streaming } = keeping([
          [2],
          [3],
        ], { streamingEnabled: false })

        await settle()

        assert.deepEqual([
          starts(),
          ends(),
        ], [
          [],
          [],
        ])

        streaming(true)
        await settle()

        assert.deepEqual([
          starts(),
          ends(),
        ], [
          [
            ['first', 2],
            ['second', 3],
          ],
          [],
        ])
      })

      it('takes one keeper for the recorded tier marked keepRunning too: one demand, one join and one set of alerts, its buffer spanning the prebuffer '
        + 'while recording is allowed and nothing while streaming alone holds it', async () => {
        const warn = mock.method(console, 'warn', () => undefined)
        const { alerts, delegate, ends, recording, span, starts } = keeping([
          [1],
        ])
        const readings: number[][] = []
        const read = (): void => {
          readings.push([
            starts().length,
            ends().length,
            delegate.tierDemandStarted.mock.calls[0].arguments[0].statistics().consumers,
            span(1),
          ])
        }

        await settle()
        read()
        recording(true)
        await settle()
        read()
        recording(false)
        await settle()
        read()
        recording(true)
        await settle()
        read()
        delegate.tierDemandStarted.mock.calls[0].arguments[0].fail('The camera went away.')

        assert.deepEqual(readings, [
          [1, 0, 1, 0],
          [1, 0, 1, 5000],
          [1, 0, 1, 0],
          [1, 0, 1, 5000],
        ])
        // The stream's failure is the tier table's problem and the keeper's one tier-failed follows it, each on the camera's channel: the console hears
        // neither.
        assert.deepEqual([
          alerts.map(({ kind, tierId }: Partial<Record<string, unknown>>) => [kind, tierId]),
          warn.mock.callCount(),
        ], [
          [
            ['stream-failed', 1],
            ['tier-failed', 1],
          ],
          0,
        ])
      })

      it('holds each listed tier again after a factory reset while streaming is allowed, where the reset moved streaming allowed and where it did not, '
        + 'leaves the recorded tier released, and raises no start and no tier-failed at a removal', async () => {
        const { alerts, camera: kept, ends, recording, starts, streaming } = keeping([
          [2],
          [3],
        ])

        recording(true)
        await settle()

        assert.deepEqual(starts(), [
          ['first', 2],
          ['second', 3],
          ['first', 1],
        ])

        // Streaming is allowed before the reset and after it: of what the policy tells its listeners the reset moves recording allowed alone, which falls
        // to its default of off.
        kept.handleFactoryReset()
        await settle()

        assert.deepEqual([
          starts().slice(3),
          ends(),
        ], [
          [
            ['first', 2],
            ['second', 3],
          ],
          [
            ['first', 1],
            ['first', 2],
            ['second', 3],
          ],
        ])

        // Streaming is not allowed before the reset, which moves it back to allowed.
        streaming(false)
        await settle()
        kept.handleFactoryReset()
        await settle()

        assert.deepEqual([
          starts().slice(5),
          ends().length,
        ], [
          [
            ['first', 2],
            ['second', 3],
          ],
          5,
        ])

        kept.handleControllerRemoved()
        await settle()

        assert.deepEqual([
          starts().length,
          ends().length,
          alerts.filter(({ kind }) => kind === 'tier-failed'),
        ], [7, 7, []])
      })

      it('calls both cleanups registered on a tier only its keeper holds before that tier\'s next tierDemandStarted, at a factory reset that ends the tier '
        + 'and raises it again in one call', async () => {
        const { camera: kept, delegate, starts } = keeping([
          [2],
        ])

        await settle()

        // The start registered its disposable, and a second cleanup is registered on its stream once it has started, as at a reconnect. The release
        // calls the newer cleanup and then the older.
        const [stream] = streamsOf(delegate)

        stream.defer(() => {
          delegate.calls.push({ name: 'newer cleanup', stream })
        })
        kept.handleFactoryReset()

        assert.deepEqual([
          starts(),
          delegate.calls.map(({ name }) => name),
        ], [
          [
            ['first', 2],
            ['first', 2],
          ],
          [
            'start',
            'newer cleanup',
            'end',
            'start',
          ],
        ])
      })

      it('releases each keeper at a factory reset ahead of its table\'s withdrawal', async () => {
        const { camera: kept, ends, starts } = keeping([
          [2],
          [3],
        ])

        await settle()

        const held = starts().length
        const { release } = TierKeeper.prototype
        const { withdraw } = TierTable.prototype
        const calls: string[] = []

        // Each release is listed by its reason, and each withdrawal, as its call begins.
        mock.method(TierKeeper.prototype, 'release', function (this: TierKeeper, ...handed: Parameters<TierKeeper['release']>): void {
          calls.push(`release ${handed[0]}`)
          release.apply(this, handed)
        })
        mock.method(TierTable.prototype, 'withdraw', function (this: TierTable, ...handed: Parameters<TierTable['withdraw']>): void {
          calls.push('withdraw')
          withdraw.apply(this, handed)
        })
        kept.handleFactoryReset()

        assert.deepEqual([held, ends().length], [2, 2])
        assert.deepEqual(calls, [
          'release recording',
          'release keepRunning',
          'release keepRunning',
          'release keepRunning',
          'withdraw',
          'withdraw',
        ])
      })

      /* The camera recording the first sensor's tier 1 buffered, at the prebuffer the option gives, that tier marked keepRunning where the row says, on
       * the fake clock, constructed, configured and handed a published context, recording allowed before that context where the row says: the reason each
       * start of the recorded tier read, in the order of the starts, the latest start's stream, and the write that allows recording.
       */
      function recordedTier(recording: CameraBufferRecordingOptions, { allowFirst = false, marked = false }: { allowFirst?: boolean, marked?: boolean }): {
        readonly allow: () => void
        readonly camera: CameraController
        readonly reasons: () => string[]
        readonly stream: () => TierStream
      } {
        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        afterRow(() => {
          fakeTime.uninstall()
        })
        mock.method(console, 'warn', () => undefined)

        const { delegate, options } = bufferCamera(recording)
        const [recordedSensor] = options.cameraCapabilities.videoSensors

        recordedSensor.tiers = recordedSensor.tiers.map(tier => keptRunning(tier, marked && (tier.id === 1)))

        const made = camera(options)
        const starts = (): TierStream[] => streamsOf(delegate, 1).filter(({ tier }) => tier.sensorUUID === SENSOR_UUID)
        const allow = (): void => {
          made.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(Characteristic.Active.ACTIVE)
        }

        made.constructServices()
        made.configureServices()

        if (allowFirst) {
          allow()
        }

        handPublishedContext(made)

        return {
          allow,
          camera: made,
          reasons: () => starts().map(({ reason }) => reason),
          stream: () => starts().at(-1)!,
        }
      }

      it('states keepRunning for a buffered camera\'s recorded tier marked keepRunning at the start its context makes, at its join after a failure and '
        + 'at its join after a factory reset', async () => {
        const held = recordedTier({ prebuffer: 2000 }, { allowFirst: true, marked: true })

        await fakeTime.advanceAsync(0)
        held.stream().fail('The camera went away.')
        await fakeTime.advanceAsync(1000)
        held.camera.handleFactoryReset()
        await fakeTime.advanceAsync(0)

        assert.deepEqual(held.reasons(), ['keepRunning', 'keepRunning', 'keepRunning'])
      })

      it('states keepRunning for a buffered camera\'s recorded tier left unmarked at the start allowing recording makes and at its join after a failure',
        async () => {
          const held = recordedTier({}, {})

          await fakeTime.advanceAsync(0)
          held.allow()
          await fakeTime.advanceAsync(0)
          held.stream().fail('The camera went away.')
          await fakeTime.advanceAsync(1000)

          assert.deepEqual(held.reasons(), ['keepRunning', 'keepRunning'])
        })
    })

    it('raises no stream-fault under strict for a tier no viewer is offered whose stream runs past twice its peak, a recording served from it, since the '
      + 'check reads a view\'s opening alone', async () => {
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      afterRow(() => {
        fakeTime.uninstall()
      })

      const lines = captureDebug('HAP-NodeJS:Camera:Tier')
      const warn = mock.method(console, 'warn', () => undefined)
      const { delegate, options } = bufferCamera({ prebuffer: 1000 })
      const [recordedSensor] = options.cameraCapabilities.videoSensors

      recordedSensor.tiers = [
        ...recordingUses([2, 3]),
        recordedAlone(),
      ]

      const strict = camera({
        ...options,
        cameraCapabilities: {
          ...options.cameraCapabilities,
          strict: true,
        },
      })
      const { problems } = problemsOf(NUMBERED_ACCESSORY_UUID)

      strict.constructServices()
      strict.configureServices()
      handPublishedContext(strict)
      strict.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(Characteristic.Active.ACTIVE)
      await fakeTime.advanceAsync(0)

      // The tier recorded alone, whose peak is its class's maximum of 5000 kbps, is written a second and a half at 12000 kbps, which serves the recording.
      const served = streamsOf(delegate, 4)[0]

      served.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
      frames(served, 0, 45, { octets: 50000 })
      await fakeTime.advanceAsync(1500)

      const admission = (strict.recordingManagement!.delegate as BufferRecorder).admit(1) as Extract<RecordingAdmission, { admitted: true }>
      const packets: unknown[] = []

      // The camera's removal after the row cancels the recording, which ends its packets with the hub's protocol error, and the row reads none of it.
      void (async () => {
        for await (const packet of admission.serve()) {
          packets.push(packet)
        }
      })().catch(() => undefined)
      frames(served, 45, 90, { octets: 50000 })
      await fakeTime.advanceAsync(1500)

      assert.deepEqual([
        admission.admitted,
        packets.length > 0,
        problems.filter(({ kind }) => kind === 'stream-fault'),
        callArguments(warn),
        lines.filter(line => line.includes('past twice the peak')),
      ], [true, true, [], [], []])
    })

    it('warns once of a stream past twice its tier\'s peak for a camera given strict, writing no debug line', async () => {
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      afterRow(() => {
        fakeTime.uninstall()
      })

      const lines = captureDebug('HAP-NodeJS:Camera:Tier')
      const warn = mock.method(console, 'warn', () => undefined)
      const { options, stream } = bufferCamera()
      const strict = camera({
        ...options,
        cameraCapabilities: {
          ...options.cameraCapabilities,
          strict: true,
        },
      })

      strict.constructServices()
      strict.configureServices()

      // The first sensor's tier 1, whose peak is its class's maximum of 1800 kbps, is held by a viewer of the live releases and written a keyframe alone of
      // 625000 octets, read as a second long at 5000 kbps, which a viewer joining once it is released opens on.
      // @ts-expect-error: private access
      const table: TierTable = strict.tierTables.get(SENSOR_UUID)
      const tier = table.videoTiers.get(1)!
      const holder = {
        tierFailed: (): void => undefined,
      }
      const consumer = {
        take: (): void => undefined,
      }
      const live = table.joinFrames(tier, 'video', holder, consumer)

      stream().write(tierStreamInitialization())
      stream().write(tierStreamFragment({
        picture: [
          tierPicture({ inBand: true, keyframe: true, octets: 625000 }),
        ],
      }))
      await fakeTime.advanceAsync(50)

      const opening = table.joinFrames(tier, 'video', holder, consumer)

      await fakeTime.advanceAsync(10)
      opening.release()
      live.release()

      assert.deepEqual([
        callArguments(warn),
        lines,
      ], [
        [
          [`The stream of the video tier 1 of the video sensor "${SENSOR_UUID}" runs at 5000 kbps over the stretch a view opens on, read over a second at least, `
            + 'past twice the peak of 1800 kbps its tier advertises.'],
        ],
        [],
      ])
    })

    describe('the tiers it records', () => {
      // The warnings and failures of the cameras a row makes stay off the console.
      beforeEach(() => {
        mock.method(console, 'error', () => undefined)
        mock.method(console, 'warn', () => undefined)
      })

      interface Recording {
        readonly alerts: CameraProblem[]
        readonly client: DataStreamClient
        readonly delegate: ScriptedTierDelegate
        readonly ends: CameraRecordingEnd[]
        readonly made: CameraController
        readonly recorder: BufferRecorder
        // Writes Recording Active, which with HomeKit Camera Active on decides whether recording is allowed, and the global Streaming Enabled.
        allow: (allowed: boolean) => void
        streaming: (enabled: boolean) => void
      }

      // Each start the delegate heard on the first sensor, as its tier, its reason and its settled use, in the order of the starts.
      function startsOf(delegate: ScriptedTierDelegate): [number, string, string][] {
        return streamsOf(delegate).filter(({ tier }) => tier.sensorUUID === SENSOR_UUID).map(({ reason, tier }) => [tier.id, reason, tier.use])
      }

      // The span of the buffer of the first sensor's tier given.
      function spanOf(made: CameraController, tierId: number): number {
        // @ts-expect-error: private access
        return (made.tierTables as Map<string, TierTable>).get(SENSOR_UUID)!.videoTiers.get(tierId)!.buffer.span
      }

      // Writes a tier stream's initialization segment and its first frames, a second and a half of them.
      function begin(stream: TierStream): void {
        stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
        frames(stream, 0, 45)
      }

      // A hub's recording open of the stream given.
      function hubOpen(client: DataStreamClient, streamId: number): void {
        client.request(Protocols.DATA_SEND, Topics.OPEN, {
          reason: 'motion',
          streamId,
          target: 'controller',
          type: 'ipcamera.recording',
        })
      }

      /* The two-sensor camera recording the tiers of its first sensor the row's uses leave recorded, every tier where it states none, its first sensor's
       * tiers given marked keepRunning, its global Streaming Enabled turned off before its configure where the row asks, constructed, configured and handed a
       * published context, whose accessory's problems it reads, its recording allowed unless the row says otherwise, and a hub's client connected to its
       * recording management. The start of the tier the row names runs the row's act inside its call, ahead of the delegate's own start.
       */
      async function recordingTiers(recording: CameraBufferRecordingOptions, { allowed = true, inside, kept = [], streaming = true, tiers }: {
        allowed?: boolean
        inside?: { readonly act: (made: CameraController) => void, readonly tierId: number }
        kept?: readonly number[]
        streaming?: boolean
        tiers?: readonly CameraVideoTier[]
      } = {}): Promise<Recording> {
        const { delegate, options } = bufferCamera(recording)
        const [recordedSensor] = options.cameraCapabilities.videoSensors

        recordedSensor.tiers = (tiers ?? recordedSensor.tiers).map(tier => keptRunning(tier, kept.includes(tier.id)))

        const made = camera(options)
        const { problems: alerts } = problemsOf(NUMBERED_ACCESSORY_UUID)
        const ends: CameraRecordingEnd[] = []
        const map = made.constructServices()
        const operatingMode = map['cameraCapabilities:globalOperatingMode']!

        if (inside !== undefined) {
          delegate.tierDemandStarted.mock.mockImplementation(async (stream, signal) => {
            if (stream.tier.id === inside.tierId) {
              inside.act(made)
            }

            unscriptedStart(delegate, stream, signal)
          })
        }

        if (!streaming) {
          operatingMode.updateCharacteristic(Characteristic.StreamingEnabled, false)
        }

        made.configureServices()
        handPublishedContext(made)
        made.on('recording-ended', end => ends.push(end))

        const { dataStreamManagement, recordingManagementService } = made.recordingManagement!
        const allow = (value: boolean): void => {
          recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(value
            ? Characteristic.Active.ACTIVE
            : Characteristic.Active.INACTIVE)
        }

        if (allowed) {
          allow(true)
        }

        await settle()

        return {
          alerts,
          allow,
          client: await DataStreamClient.connect(dataStreamManagement),
          delegate,
          ends,
          made,
          recorder: made.recordingManagement!.delegate as BufferRecorder,
          streaming: (enabled) => {
            operatingMode.updateCharacteristic(Characteristic.StreamingEnabled, enabled)
          },
        }
      }

      it('holds every tier it records while recording is allowed on a camera that buffers them, the served tier first, each start reading keepRunning and '
        + 'the use \'both\', each buffer spanning the prebuffer, and releases each as recording is turned off', async () => {
        const { allow, delegate, made } = await recordingTiers({ prebuffer: 2000 })
        const held = startsOf(delegate)
        const spans = [1, 2, 3].map(tierId => spanOf(made, tierId))

        allow(false)
        await settle()

        // The served tier is the fixture's best, tier 1, which is held first, a tier viewed alone held by nothing.
        const named = await recordingTiers({ prebuffer: 2000 }, {
          tiers: recordingUses([1, 3]),
        })

        assert.deepEqual([
          held,
          spans,
          [1, 2, 3].map(tierId => endsOf(delegate, tierId)),
          startsOf(named.delegate),
        ], [
          [
            [1, 'keepRunning', 'both'],
            [2, 'keepRunning', 'both'],
            [3, 'keepRunning', 'both'],
          ],
          [2000, 2000, 2000],
          [1, 1, 1],
          [
            [1, 'keepRunning', 'both'],
            [3, 'keepRunning', 'both'],
          ],
        ])
      })

      it('raises no later tier it buffers once a start of an earlier one states the source away inside its call', async () => {
        const { allow, delegate } = await recordingTiers({ prebuffer: 2000 }, {
          allowed: false,
          inside: {
            act: made => made.updateSourceState('away'),
            tierId: 2,
          },
        })

        allow(true)
        await settle()

        assert.deepEqual(startsOf(delegate).map(([tierId]) => tierId), [1, 2])
      })

      it('holds a tier marked keepRunning that it does not record for streaming alone, its start reading keepRunning and the use \'view\' and its buffer '
        + 'spanning nothing, and takes one keeper for a recorded tier marked keepRunning', async () => {
        const { delegate, made, streaming } = await recordingTiers({ prebuffer: 2000 }, {
          kept: [1, 3],
          streaming: false,
          tiers: recordingUses([1]),
        })
        const recorded = startsOf(delegate)

        streaming(true)
        await settle()

        assert.deepEqual([
          recorded,
          startsOf(delegate),
          [
            spanOf(made, 1),
            spanOf(made, 3),
          ],
        ], [
          [
            [1, 'keepRunning', 'both'],
          ],
          [
            [1, 'keepRunning', 'both'],
            [3, 'keepRunning', 'view'],
          ],
          [2000, 0],
        ])
      })

      it('starts every tier it records at an open it admits on demand, the served tier first, each start reading recording, none at an open it declines, '
        + 'and ends each demand after the recording\'s end with motion not raised', async () => {
        const answers = [false, true]
        const { client, delegate } = await recordingTiers({
          prebuffer: false,
          shouldRecord: () => answers.shift()!,
        })

        hubOpen(client, 1)
        await settle()

        const declined = startsOf(delegate)

        hubOpen(client, 2)
        await settle()

        const admitted = startsOf(delegate)

        client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: HDSProtocolSpecificErrorReason.NORMAL, streamId: 2 })
        await settle()

        // The served tier is the fixture's best, tier 1, which is started first, a tier viewed alone started by nothing.
        const named = await recordingTiers({ prebuffer: false }, {
          tiers: recordingUses([1, 3]),
        })

        hubOpen(named.client, 1)
        await settle()

        assert.deepEqual([
          declined,
          admitted,
          [1, 2, 3].map(tierId => endsOf(delegate, tierId)),
          startsOf(named.delegate),
        ], [
          [],
          [
            [1, 'recording', 'both'],
            [2, 'recording', 'both'],
            [3, 'recording', 'both'],
          ],
          [1, 1, 1],
          [
            [1, 'recording', 'both'],
            [3, 'recording', 'both'],
          ],
        ])
      })

      it('raises no later tier it records on demand once a start of an earlier one ends the recording inside its call', async () => {
        const { client, delegate } = await recordingTiers({ prebuffer: false }, {
          inside: {
            act: (made) => {
              made.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(Characteristic.Active.INACTIVE)
            },
            tierId: 2,
          },
        })

        hubOpen(client, 1)
        await settle()

        assert.deepEqual(startsOf(delegate).map(([tierId]) => tierId), [1, 2])
      })

      it('admits a buffered open on the served tier\'s ready buffer alone, every other tier it records empty, raising no recording-declined', async () => {
        const { alerts, delegate, recorder } = await recordingTiers({ prebuffer: 1000 })

        begin(streamsOf(delegate, 1)[0])

        assert.deepEqual([
          recorder.admit(1).admitted,
          alerts.filter(({ kind }) => kind === 'recording-declined'),
        ], [true, []])
      })

      it('leaves an open on demand waiting on the served tier alone, the pictures of every other tier it records opening nothing, until its failsafe ends '
        + 'it', async () => {
        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        afterRow(() => {
          fakeTime.uninstall()
        })

        const { client, delegate, ends } = await recordingTiers({ prebuffer: false })

        hubOpen(client, 1)
        await settle()

        for (const tierId of [2, 3]) {
          begin(streamsOf(delegate, tierId)[0])
        }

        await fakeTime.advanceAsync(29999)

        const waiting = ends.length

        await fakeTime.advanceAsync(1)
        await settle()

        assert.deepEqual([
          waiting,
          client.events(Protocols.DATA_SEND, Topics.DATA).length,
          ends.map(({ outcome, segments, tierIds }) => [outcome, segments, tierIds]),
        ], [
          0,
          0,
          [
            [
              'failed',
              0,
              [1, 2, 3],
            ],
          ],
        ])
      })

      it('ends no recording at the long gap of a tier it records other than the served one, the recording running on and telling of no end', async () => {
        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        afterRow(() => {
          fakeTime.uninstall()
        })

        const { delegate, ends, recorder } = await recordingTiers({ prebuffer: 1000 })
        const served = streamsOf(delegate, 1)[0]

        for (const tierId of [1, 2, 3]) {
          begin(streamsOf(delegate, tierId)[0])
        }

        const admission = recorder.admit(1) as Extract<RecordingAdmission, { admitted: true }>
        const packets: { readonly isLast: boolean }[] = []

        void (async () => {
          for await (const packet of admission.serve()) {
            packets.push(packet)
          }
        })()

        // The served tier hands over its pictures a second at a time while every other tier stays silent past the long-gap time.
        for (let second = 0; second < 12; second++) {
          frames(served, 45 + (second * 30), 75 + (second * 30))
          await fakeTime.advanceAsync(1000)
        }

        // @ts-expect-error: private access
        const open: unknown = recorder.recording

        assert.deepEqual([
          ends,
          open !== undefined,
          packets.length > 1,
          packets.some(({ isLast }) => isLast),
        ], [[], true, true, false])
      })

      it('names the served tier on a declined open\'s and a TIMEOUT close\'s problem and the recorded tiers on a shouldRecord throw\'s', async () => {
        const { alerts, client, delegate } = await recordingTiers({
          prebuffer: 1000,
          shouldRecord: () => {
            throw new Error('The plugin\'s shouldRecord failed.')
          },
        }, {
          tiers: recordingUses([2, 3]),
        })

        hubOpen(client, 1)
        await settle()
        begin(streamsOf(delegate, 2)[0])
        hubOpen(client, 2)
        await settle()
        client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: HDSProtocolSpecificErrorReason.TIMEOUT, streamId: 2 })
        await settle()

        assert.deepEqual(alerts.filter(({ kind }) => ['plugin-failure', 'recording-declined', 'recording-timed-out'].includes(kind))
          .map(({ kind, tierId, tierIds }: Partial<Record<string, unknown>>) => [kind, tierId, tierIds]), [
          ['recording-declined', 2, undefined],
          [
            'plugin-failure',
            undefined,
            [2, 3],
          ],
          ['recording-timed-out', 2, undefined],
        ])
      })

      // A camera that buffers its best tier, tier 1, at a prebuffer of a second and records its other tiers on demand, each stating recordOnDemand: its
      // served tier is tier 1, the best buffered tier, and its tiers on demand start in the sensor's order.
      const MIXED: CameraBufferRecordingOptions = { prebuffer: 1000 }
      const MIXED_TIERS: { readonly tiers: readonly CameraVideoTier[] } = {
        tiers: recordingUses([1, 2, 3], [2, 3]),
      }

      // Each start the delegate hears from here on, as its tier and its reason, written to the moments given in the order the starts run.
      function heardStarts(delegate: ScriptedTierDelegate, moments: string[]): void {
        delegate.tierDemandStarted.mock.mockImplementation(async (stream, signal) => {
          moments.push(`start ${stream.tier.id} ${stream.reason}`)
          unscriptedStart(delegate, stream, signal)
        })
      }

      it('holds the buffered tier alone while recording is allowed on a camera that records its other tiers on demand, at the configure and as recording is '
        + 'turned on, and releases every tier it records as recording is turned off, at a factory reset, each tier on demand there before the reset turns '
        + 'recording off with Motion Detected raised, and at the removal', async () => {
        const configured = await recordingTiers(MIXED, MIXED_TIERS)
        const turnedOn = await recordingTiers(MIXED, { ...MIXED_TIERS, allowed: false })
        const before = startsOf(turnedOn.delegate)

        turnedOn.allow(true)
        await settle()

        // A recording holds each tier on demand too, as each of these ends it and releases every tier.
        const ended = await Promise.all([0, 1, 2].map(async () => {
          const made = await recordingTiers(MIXED, MIXED_TIERS)

          begin(streamsOf(made.delegate, 1)[0])
          hubOpen(made.client, 1)
          await settle()

          return made
        }))
        const [turnedOff, reset, removed] = ended
        // Each tier's ends at the moment the reset's policy turns recording off, read as it writes Recording Active. Motion Detected raised keeps the
        // recording's end from releasing any tier on demand, which leaves each such release to the reset alone.
        const atOff: number[][] = []

        reset.made.updateMotionDetected(true)
        reset.made.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).on(CharacteristicEventTypes.CHANGE, () => {
          atOff.push([1, 2, 3].map(tierId => endsOf(reset.delegate, tierId)))
        })
        turnedOff.allow(false)
        reset.made.handleFactoryReset()
        removed.made.handleControllerRemoved()
        await settle()

        assert.deepEqual([
          startsOf(configured.delegate),
          before,
          startsOf(turnedOn.delegate),
          ended.map(({ delegate }) => [1, 2, 3].map(tierId => endsOf(delegate, tierId))),
          atOff,
        ], [
          [
            [1, 'keepRunning', 'both'],
          ],
          [],
          [
            [1, 'keepRunning', 'both'],
          ],
          [
            [1, 1, 1],
            [1, 1, 1],
            [1, 1, 1],
          ],
          [
            [1, 1, 1],
          ],
        ])
      })

      it('declines an open of a camera that records its other tiers on demand while its buffered served tier\'s buffer is not ready, raising one '
        + 'recording-declined naming that tier and starting no tier on demand', async () => {
        const { alerts, client, delegate } = await recordingTiers(MIXED, MIXED_TIERS)

        hubOpen(client, 1)
        await settle()

        assert.deepEqual([
          alerts.filter(({ kind }) => kind === 'recording-declined').map(({ tierId }: Partial<Record<string, unknown>>) => tierId),
          startsOf(delegate),
        ], [
          [1],
          [
            [1, 'keepRunning', 'both'],
          ],
        ])
      })

      it('admits an open of a camera that records its other tiers on demand at once on its buffered served tier, asking its shouldRecord first, telling '
        + 'recording-started and then starting each tier on demand in the sensor\'s order, and starts none at an open its shouldRecord declines', async () => {
        const moments: string[] = []
        const answers = [false, true]
        const { client, delegate, made } = await recordingTiers({
          ...MIXED,
          shouldRecord: () => {
            moments.push('asked')

            return answers.shift()!
          },
        }, MIXED_TIERS)

        heardStarts(delegate, moments)
        made.on('recording-started', ({ tierIds }) => moments.push(`started ${tierIds.join(' ')}`))
        begin(streamsOf(delegate, 1)[0])
        hubOpen(client, 1)
        await settle()
        hubOpen(client, 2)
        await settle()

        assert.deepEqual(moments, [
          'asked',
          'asked',
          'started 1 2 3',
          'start 2 recording',
          'start 3 recording',
        ])
      })

      it('starts no later tier on demand of a camera that buffers its served tier once a start of an earlier one ends the recording inside its call, and '
        + 'none once a recording-started listener ends it', async () => {
        const inside = await recordingTiers(MIXED, {
          ...MIXED_TIERS,
          inside: {
            act: (made) => {
              made.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(Characteristic.Active.INACTIVE)
            },
            tierId: 2,
          },
        })

        begin(streamsOf(inside.delegate, 1)[0])
        hubOpen(inside.client, 1)
        await settle()

        const listened = await recordingTiers(MIXED, MIXED_TIERS)

        listened.made.on('recording-started', () => listened.allow(false))
        begin(streamsOf(listened.delegate, 1)[0])
        hubOpen(listened.client, 1)
        await settle()

        assert.deepEqual([
          startsOf(inside.delegate).map(([tierId]) => tierId),
          startsOf(listened.delegate).map(([tierId]) => tierId),
        ], [
          [1, 2],
          [1],
        ])
      })

      it('ends each tier on demand after a recording\'s end with motion not raised and at motion\'s fall with no recording open, holding its buffered '
        + 'tier throughout', async () => {
        const { client, delegate, made } = await recordingTiers(MIXED, MIXED_TIERS)
        const ends = (): number[] => [1, 2, 3].map(tierId => endsOf(delegate, tierId))

        begin(streamsOf(delegate, 1)[0])
        hubOpen(client, 1)
        await settle()
        client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: HDSProtocolSpecificErrorReason.NORMAL, streamId: 1 })
        await settle()

        const afterEnd = ends()

        // A recording that ends while Motion Detected reads raised leaves each tier on demand held until the fall.
        made.updateMotionDetected(true)
        hubOpen(client, 2)
        await settle()
        client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: HDSProtocolSpecificErrorReason.NORMAL, streamId: 2 })
        await settle()

        const whileRaised = ends()

        made.updateMotionDetected(false)
        await settle()

        assert.deepEqual([
          afterEnd,
          whileRaised,
          ends(),
        ], [
          [0, 1, 1],
          [0, 1, 1],
          [0, 2, 2],
        ])
      })

      it('holds every tier at motion\'s fall while a recording served from its buffered tier is open, and arms no failsafe for that recording, which runs '
        + 'on past 30 seconds', async () => {
        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        afterRow(() => {
          fakeTime.uninstall()
        })

        const { client, delegate, ends, made } = await recordingTiers(MIXED, MIXED_TIERS)
        const served = streamsOf(delegate, 1)[0]

        begin(served)
        made.updateMotionDetected(true)
        hubOpen(client, 1)
        await settle()
        made.updateMotionDetected(false)
        await settle()

        const held = [1, 2, 3].map(tierId => endsOf(delegate, tierId))

        // The served tier hands over its pictures a second at a time past the failsafe's 30 seconds.
        for (let second = 0; second < 31; second++) {
          frames(served, 45 + (second * 30), 75 + (second * 30))
          await fakeTime.advanceAsync(1000)
        }

        assert.deepEqual([
          held,
          ends,
        ], [
          [0, 0, 0],
          [],
        ])
      })

      it('ends no recording served from its buffered tier at the long gap or the failure of a tier it records on demand, the recording running on and '
        + 'telling of no end', async () => {
        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        afterRow(() => {
          fakeTime.uninstall()
        })

        const { client, delegate, ends, recorder } = await recordingTiers(MIXED, MIXED_TIERS)
        const served = streamsOf(delegate, 1)[0]

        begin(served)
        hubOpen(client, 1)
        await settle()

        // Tier 3 hands over its first pictures and falls silent past the long-gap time, and tier 2's stream fails.
        begin(streamsOf(delegate, 3)[0])
        streamsOf(delegate, 2)[0].fail('The camera went away.')

        for (let second = 0; second < 12; second++) {
          frames(served, 45 + (second * 30), 75 + (second * 30))
          await fakeTime.advanceAsync(1000)
        }

        // @ts-expect-error: private access
        const open: unknown = recorder.recording

        assert.deepEqual([
          ends,
          open !== undefined,
        ], [[], true])
      })

      it('states recording on each start of a tier it records on demand and keepRunning on its buffered tier\'s, each buffer spanning its own tier\'s '
        + 'prebuffer while a recording holds it', async () => {
        const { client, delegate, made } = await recordingTiers(MIXED, MIXED_TIERS)

        begin(streamsOf(delegate, 1)[0])
        hubOpen(client, 1)
        await settle()

        assert.deepEqual([
          startsOf(delegate),
          [1, 2, 3].map(tierId => spanOf(made, tierId)),
        ], [
          [
            [1, 'keepRunning', 'both'],
            [2, 'recording', 'both'],
            [3, 'recording', 'both'],
          ],
          [1000, 0, 0],
        ])
      })

      it('records a camera that states a prebuffer and every tier it records recordOnDemand as one on demand: no tier held before an open, no decline on '
        + 'an empty buffer, each tier started at the open, the recording waiting until its failsafe ends it, and a target duration of 10 seconds', async () => {
        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        afterRow(() => {
          fakeTime.uninstall()
        })

        const { alerts, client, delegate, ends, made } = await recordingTiers({ prebuffer: 5000 }, {
          tiers: recordingUses([1, 2, 3], [1, 2, 3]),
        })
        const configured = startsOf(delegate)

        hubOpen(client, 1)
        await settle()

        const opened = startsOf(delegate)

        await fakeTime.advanceAsync(30000)
        await settle()

        assert.deepEqual([
          configured,
          opened,
          alerts.filter(({ kind }) => kind === 'recording-declined'),
          ends.map(({ outcome, segments }) => [outcome, segments]),
          // @ts-expect-error: private access
          (made.cmafRecordingManagement as CMAFRecordingManagement).clipContext.recorded.get(SENSOR_UUID).targetDuration,
        ], [
          [],
          [
            [1, 'recording', 'both'],
            [2, 'recording', 'both'],
            [3, 'recording', 'both'],
          ],
          [],
          [
            ['failed', 0],
          ],
          10,
        ])
      })

      it('holds and serves a tier no viewer is offered as any tier it records: it holds the buffered tiers served first, its 4K tier recorded alone, '
        + 'admits an open on that tier\'s ready buffer, tells recording-started of every recorded tier in the sensor\'s order and starts its tier on demand '
        + 'after it', async () => {
        const moments: string[] = []
        const { delegate, made, recorder } = await recordingTiers({ prebuffer: 1000 }, {
          tiers: [
            ...recordingUses([2, 3], [3]),
            recordedAlone(),
          ],
        })
        const held = startsOf(delegate)

        heardStarts(delegate, moments)
        made.on('recording-started', ({ tierIds }) => moments.push(`started ${tierIds.join(' ')}`))
        begin(streamsOf(delegate, 4)[0])

        const admission = recorder.admit(1) as Extract<RecordingAdmission, { admitted: true }>

        void admission.serve()
        await settle()

        assert.deepEqual([
          held,
          admission.admitted,
          moments,
          spanOf(made, 4),
        ], [
          [
            [4, 'keepRunning', 'record'],
            [2, 'keepRunning', 'both'],
          ],
          true,
          [
            'started 2 3 4',
            'start 3 recording',
          ],
          1000,
        ])
      })

      it('builds one keeper for each tier it holds at each configure, none again at a restore, and none once removed', () => {
        const { options } = bufferCamera()
        const kept = {
          ...options,
          cameraCapabilities: {
            ...options.cameraCapabilities,
            videoSensors: options.cameraCapabilities.videoSensors.map((sensor, index) => ({
              ...sensor,
              tiers: sensor.tiers.map(tier => keptRunning(tier, (index === 1) && (tier.id === 2))),
            })),
          },
        }
        // Each keeper the camera holds, as its sensor, the first or the second, and its tier.
        const keepersOf = (made: CameraController): TierKeeper[] => {
          // @ts-expect-error: private access
          return [...made.keepers.every]
        }
        const named = (keepers: readonly TierKeeper[]): [string, number][] => keepers.map((keeper) => {
          // @ts-expect-error: private access
          const { sensorUUID, tierId } = keeper.options

          return [
            sensorUUID === SENSOR_UUID
              ? 'first'
              : 'second',
            tierId,
          ]
        })
        // Each configure's build of its keepers, a restore's among them.
        const createKeepers = mock.method(CameraController.prototype as unknown as { createKeepers: () => void }, 'createKeepers')
        const made = camera(kept)
        const saved = made.constructServices()

        made.configureServices()

        const first = keepersOf(made)

        made.handleControllerRemoved()

        const removed = keepersOf(made)

        made.constructServices()
        made.configureServices()

        const again = keepersOf(made)
        const restored = camera(kept)

        restored.initWithServices(saved)
        restored.configureServices()

        const held = [
          ['first', 1],
          ['first', 2],
          ['first', 3],
          ['second', 2],
        ]

        assert.deepEqual([
          named(first),
          removed,
          named(again),
          again.some(keeper => first.includes(keeper)),
          named(keepersOf(restored)),
          createKeepers.mock.callCount(),
        ], [held, [], held, false, held, 3])
      })
    })

    describe('its problems', () => {
      // A problem the camera's reporter raises at the step named, its sentence naming the step.
      function raise(reporter: CameraReporter, step: string): void {
        reporter.problem({ kind: 'value-refused', level: 'warning', sentence: `The synthetic value was refused at the ${step}.` })
      }

      // The reporter the camera holds as the row reads it.
      function reporterOf(made: CameraController): CameraReporter {
        // @ts-expect-error: private access
        return made.reporter
      }

      it('reports each problem on the channel of the accessory it is configured on through its publish, its unpublish and its destroy, prints its bare '
        + 'sentence before its configure and once removed, and reports on the channel of the accessory it is configured on next', async () => {
        const warn = mock.method(console, 'warn', () => undefined)
        const first = new Accessory('Camera', ACCESSORY_UUID)
        const second = new Accessory('Camera', uuid.generate('camera buffer recording, configured again'))
        const heard: string[] = []
        const subscriptions = [first, second].map(({ UUID }, index) => onCameraProblem(UUID, ({ accessoryUUID, sentence }) => {
          heard.push(`${['first', 'second'][index]} ${accessoryUUID === UUID} ${sentence}`)
        }))
        const made = camera(bufferCamera().options)

        afterRow(() => {
          for (const subscription of subscriptions) {
            subscription[Symbol.dispose]()
          }
        })
        raise(reporterOf(made), 'construction')
        first.configureController(made)
        raise(reporterOf(made), 'configure')
        await publish(first)
        raise(reporterOf(made), 'publish')
        await first.unpublish()
        raise(reporterOf(made), 'unpublish')
        await first.destroy()
        raise(reporterOf(made), 'destroy')
        first.removeController(made)
        raise(reporterOf(made), 'removal')
        second.configureController(made)
        raise(reporterOf(made), 'second configure')
        await settle()

        assert.deepEqual(heard, [
          'first true The synthetic value was refused at the configure.',
          'first true The synthetic value was refused at the publish.',
          'first true The synthetic value was refused at the unpublish.',
          'first true The synthetic value was refused at the destroy.',
          'second true The synthetic value was refused at the second configure.',
        ])
        assert.deepEqual(callArguments(warn).filter(([line]) => String(line).startsWith('The synthetic')), [
          ['The synthetic value was refused at the construction.'],
          ['The synthetic value was refused at the removal.'],
        ])
      })

      it('keeps the accessory a part of a removed configuration reports for, after the removal and once the camera is configured on another accessory', () => {
        const first = new Accessory('Camera', ACCESSORY_UUID)
        const second = new Accessory('Camera', uuid.generate('camera buffer recording, configured again'))
        const { problems } = problemsOf(first.UUID)
        const made = camera(bufferCamera().options)

        first.configureController(made)

        // @ts-expect-error: private access
        const held: CameraReporter = (made.recordingManagement!.delegate as BufferRecorder).options.reporter

        first.removeController(made)
        raise(held, 'removal')
        second.configureController(made)
        raise(held, 'second configure')

        assert.deepEqual(problems.map(({ accessoryUUID, sentence }) => [accessoryUUID, sentence]), [
          [first.UUID, 'The synthetic value was refused at the removal.'],
          [first.UUID, 'The synthetic value was refused at the second configure.'],
        ])
      })

      describe('a restore before its first context', () => {
        // The opening of the sentence of the problem the first sensor's saved zones raise at the restore.
        const REFUSED_ZONES = `The saved motion zones of video sensor ${SENSOR_UUID} cannot be restored because`

        /* Stores a camera record whose saved zones the first sensor refuses, since they are no canonical base64, under the accessory, which its controller
         * storage loads at its publish. The camera's configure on the published accessory restores them before the accessory hands it its first
         * context, as Homebridge configures a cached accessory's camera.
         */
        function storeRefusedZones(): void {
          const state: CameraControllerState = {
            motionZonesManagements: {
              [SENSOR_UUID]: { active: true, zones: 'not canonical base64' },
            },
            streamManagements: [],
          }

          HAPStorage.storage().setItemSync(ControllerStorage.persistKey(USERNAME), {
            accessories: {
              [ACCESSORY_UUID]: [
                {
                  controllerData: {
                    data: state,
                  },
                  type: 'camera',
                },
              ],
            },
          })
        }

        // Every problem a subscriber by the accessory's UUID hears while the row runs.
        function subscribed(): CameraProblem[] {
          const heard: CameraProblem[] = []
          const subscription = onCameraProblem(ACCESSORY_UUID, problem => heard.push(problem))

          afterRow(() => {
            subscription[Symbol.dispose]()
          })

          return heard
        }

        for (const [who, subscribing] of [
          ['a subscriber by the accessory\'s UUID', true],
          ['no subscriber', false],
        ] as const) {
          it(`reports the problem of saved zones its restore refuses as its accessory hands it its first context, with ${who}`, async () => {
            const warn = mock.method(console, 'warn', () => undefined)
            const heard = subscribing
              ? subscribed()
              : []
            const accessory = new Accessory('Camera', ACCESSORY_UUID)

            storeRefusedZones()
            await publish(accessory)
            accessory.configureController(camera(twoSensorCameraOptions({
              first: motionZonesFunction(),
            })))
            await settle()

            // The camera's name, as its accessory's Accessory Information carries it once published.
            const name = accessory.getService(Service.AccessoryInformation)!.getCharacteristic(Characteristic.Name).value
            const printed = callArguments(warn).map(([line]) => String(line)).filter(line => line.includes(REFUSED_ZONES))

            assert.deepEqual(heard.map(({ accessoryUUID, kind, level, sentence, ...fields }) => ({
              accessoryUUID,
              fields,
              kind,
              level,
              refused: sentence.startsWith(REFUSED_ZONES),
            })), subscribing
              ? [
                  {
                    accessoryUUID: ACCESSORY_UUID,
                    fields: { sensorUUID: SENSOR_UUID },
                    kind: 'value-refused',
                    level: 'warning',
                    refused: true,
                  },
                ]
              : [])
            assert.deepEqual(printed.map(line => line.startsWith(`[${String(name)}] ${REFUSED_ZONES}`)), subscribing
              ? []
              : [true])
          })
        }

        it('reports the refusal of its saved zones and then the failure of its zones function at that restore, in that order', async () => {
          const heard = subscribed()
          const accessory = new Accessory('Camera', ACCESSORY_UUID)
          const motionZones = motionZonesFunction()

          motionZones.mock.mockImplementation(async () => {
            throw new Error('The synthetic zones function failed.')
          })
          storeRefusedZones()
          await publish(accessory)
          accessory.configureController(camera(twoSensorCameraOptions({
            first: motionZones,
          })))
          await settle()

          assert.deepEqual(callArguments(motionZones).map(([, reason]) => reason), ['restore'])
          assert.deepEqual(heard.map(({ kind, sentence }) => ({
            kind,
            refused: sentence.startsWith(REFUSED_ZONES),
          })), [
            { kind: 'value-refused', refused: true },
            { kind: 'plugin-failure', refused: false },
          ])
        })
      })
    })

    describe('the debug events of its settings', () => {
      // A hub's write, which carries a connection: each change reads its reason as a write.
      const HUB = {} as HAPConnection

      for (const { setting, before, field, value } of [
        {
          before: Characteristic.Active.INACTIVE,
          field: 'recordingActive',
          setting: 'recording\'s Active on',
          value: Characteristic.Active.ACTIVE,
        },
        {
          before: Characteristic.Active.ACTIVE,
          field: 'recordingActive',
          setting: 'recording\'s Active off',
          value: Characteristic.Active.INACTIVE,
        },
        {
          before: Characteristic.HomeKitCameraActive.ON,
          field: 'homeKitCameraActive',
          setting: 'HomeKit Camera Active off',
          value: Characteristic.HomeKitCameraActive.OFF,
        },
      ] as const) {
        it(`publishes one debug event and calls its listener once for a hub's write of ${setting}`, async () => {
          const made = camera(bufferCamera().options)
          const accessory = new Accessory('Camera', ACCESSORY_UUID)
          const heard: OperatingModeChange[] = []

          accessory.configureController(made)

          const characteristic = (field === 'recordingActive')
            ? made.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)
            : accessory.getService(Service.CameraGlobalOperatingMode)!.getCharacteristic(Characteristic.HomeKitCameraActive)

          characteristic.updateValue(before)

          const events = captureDebugEvents('HAP-NodeJS:Camera:Controller')

          made.on(CameraControllerEvents.OPERATING_MODE_CHANGED, change => heard.push(change))
          await characteristic.handleSetRequest(value, HUB)

          const change = { field, reason: 'write', value: value === 1 }

          assert.deepEqual(events.filter(({ kind }) => kind === 'operating-mode-change'), [
            {
              ...change,
              accessoryUUID: ACCESSORY_UUID,
              kind: 'operating-mode-change',
              sentence: `The camera's ${field} reads ${String(change.value)}, its reason write.`,
            },
          ])
          assert.deepEqual(heard, [change])
        })
      }

      it('publishes one debug event and calls its listener once for a hub\'s write of a multi-tier stream service\'s streaming enabled', async () => {
        const made = camera(bufferCamera().options)
        const accessory = new Accessory('Camera', ACCESSORY_UUID)
        const heard: StreamingEnabledChange[] = []

        accessory.configureController(made)

        const events = captureDebugEvents('HAP-NodeJS:Camera:Controller')

        made.on(CameraControllerEvents.STREAMING_ENABLED_CHANGED, change => heard.push(change))
        await multiTierOf(accessory)[0].getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, HUB)

        const change = {
          reason: 'write',
          sensorUUID: SENSOR_UUID,
          value: false,
          where: 'home',
        }

        assert.deepEqual(events.filter(({ kind }) => kind === 'streaming-enabled-change'), [
          {
            ...change,
            accessoryUUID: ACCESSORY_UUID,
            kind: 'streaming-enabled-change',
            sentence: `Streaming Enabled for views at home of the video sensor ${SENSOR_UUID} reads false, its reason write.`,
          },
        ])
        assert.deepEqual(heard, [change])
      })

      for (const { setting, own, place } of [
        {
          own: false,
          place: (made: CameraController): Characteristic => made.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active),
          setting: 'recording\'s Active',
        },
        {
          own: true,
          place: (made: CameraController): Characteristic => made.recordingManagement!.recordingManagementService.getCharacteristic(
            Characteristic.RecordingAudioActive,
          ),
          setting: 'Recording Audio Active',
        },
        {
          own: true,
          place: (made: CameraController): Characteristic => made.recordingManagement!.operatingModeService.getCharacteristic(
            Characteristic.EventSnapshotsActive,
          ),
          setting: 'Event Snapshots Active',
        },
        {
          own: true,
          place: (made: CameraController): Characteristic => made.recordingManagement!.operatingModeService.getCharacteristic(
            Characteristic.PeriodicSnapshotsActive,
          ),
          setting: 'Periodic Snapshots Active',
        },
        {
          own: true,
          place: (_made: CameraController, accessory: Accessory): Characteristic => accessory.getService(Service.CameraGlobalOperatingMode)!.getCharacteristic(
            Characteristic.HomeKitCameraActive,
          ),
          setting: 'HomeKit Camera Active',
        },
        {
          own: true,
          place: (_made: CameraController, accessory: Accessory): Characteristic => accessory.getService(Service.CameraGlobalOperatingMode)!.getCharacteristic(
            Characteristic.StreamingEnabled,
          ),
          setting: 'the camera\'s Streaming Enabled',
        },
        {
          own: true,
          place: (_made: CameraController, accessory: Accessory): Characteristic => accessory.getService(Service.CameraGlobalOperatingMode)!.getCharacteristic(
            Characteristic.NightVision,
          ),
          setting: 'night vision',
        },
        {
          own: true,
          place: (_made: CameraController, accessory: Accessory): Characteristic => multiTierOf(accessory)[0].getCharacteristic(Characteristic.StreamingEnabled),
          setting: 'a multi-tier stream service\'s Streaming Enabled',
        },
      ]) {
        it(`publishes no debug event, calls no listener and saves nothing at a hub's write that leaves ${titleValue(setting)} as it stands`, async () => {
          const made = camera(bufferCamera().options)
          const accessory = new Accessory('Camera', ACCESSORY_UUID)
          const heard: unknown[] = []
          const saves = mock.fn()
          const handler = mock.fn()

          accessory.configureController(made)
          made.setupStateChangeDelegate(saves)

          const characteristic = place(made, accessory)
          const held = characteristic.value!

          // A plugin's own set handler on a setting the library sets none on runs at every write, the one that leaves the setting as it stands among them.
          if (own) {
            characteristic.onSet(handler)
          }

          const events = captureDebugEvents('HAP-NodeJS:Camera:Controller')

          made.on(CameraControllerEvents.OPERATING_MODE_CHANGED, change => heard.push(change))
          made.on(CameraControllerEvents.STREAMING_ENABLED_CHANGED, change => heard.push(change))
          await characteristic.handleSetRequest(held, HUB)

          assert.deepEqual(events.filter(({ kind }) => ['operating-mode-change', 'streaming-enabled-change'].includes(kind)), [])
          assert.deepEqual(heard, [])
          assert.equal(saves.mock.callCount(), 0)
          assert.deepEqual(callArguments(handler).map(([value]) => value), own
            ? [held]
            : [])
        })
      }

      it('emits a multi-tier stream service\'s unchanged Streaming Enabled at a factory reset, its reason reset', () => {
        const made = camera(bufferCamera().options)
        const accessory = new Accessory('Camera', ACCESSORY_UUID)
        const heard: StreamingEnabledChange[] = []

        accessory.configureController(made)
        made.on(CameraControllerEvents.STREAMING_ENABLED_CHANGED, change => heard.push(change))
        made.handleFactoryReset()

        assert.equal(multiTierOf(accessory)[0].getCharacteristic(Characteristic.StreamingEnabled).value, true)
        assert.ok(heard.some(item => isDeepStrictEqual(item, {
          reason: 'reset',
          sensorUUID: SENSOR_UUID,
          value: true,
          where: 'home',
        })))
      })
    })

    describe('a plugin\'s set handler on a setting', () => {
      // A hub's write, which carries a connection.
      const HUB = {} as HAPConnection

      for (const { setting, field, held, type, written } of [
        {
          field: 'operatingModeIndicator',
          held: 1,
          setting: 'the operating mode indicator',
          type: Characteristic.CameraOperatingModeIndicator,
          written: 0,
        },
        {
          field: 'nightVision',
          held: false,
          setting: 'night vision',
          type: Characteristic.NightVision,
          written: true,
        },
      ] as const) {
        it(`refuses a hub's write of ${setting} before the camera stores it, at each service that carries it`, async () => {
          const made = camera(bufferCamera().options)
          const accessory = new Accessory('Camera', ACCESSORY_UUID)
          const heard: OperatingModeChange[] = []

          accessory.configureController(made)

          // The setting on the camera-wide service and on the recording camera's operating mode, where a plugin that adds it to both puts its handler on each.
          const places = [
            accessory.getService(Service.CameraGlobalOperatingMode)!,
            made.recordingManagement!.operatingModeService,
          ].map(service => service.getCharacteristic(type))
          const refuse = mock.fn((): void => {
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
          })

          for (const place of places) {
            place.onSet(refuse)
          }

          const events = captureDebugEvents('HAP-NodeJS:Camera:Controller')
          const saved = made.serialize()

          made.on(CameraControllerEvents.OPERATING_MODE_CHANGED, change => heard.push(change))

          for (const place of places) {
            await assert.rejects(place.handleSetRequest(written, HUB), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
          }

          assert.equal(refuse.mock.callCount(), places.length)
          assert.deepEqual(places.map(place => place.value), places.map(() => held))
          assert.deepEqual(heard, [])
          assert.deepEqual(events.filter(({ kind }) => kind === 'operating-mode-change'), [])
          assert.deepEqual(made.serialize(), saved)

          // A write the handler lets through is stored and told once, and the camera's copy to the other service calls no handler.
          refuse.mock.mockImplementation(() => {})
          await places[0].handleSetRequest(written, HUB)

          assert.equal(refuse.mock.callCount(), places.length + 1)
          assert.deepEqual(places.map(place => place.value), places.map(() => written))
          assert.deepEqual(heard, [
            {
              field,
              reason: 'write',
              value: Boolean(written),
            },
          ])
        })
      }
    })

    describe('the snapshot function', () => {
      // The sentences of the function's warnings, and the function's lines as the camera prints them where nothing subscribes, opened by the Name of the
      // accessory the camera holds.
      const SLOW_SENTENCE = 'The image snapshot function for the given accessory is slow to respond! See https://homebridge.io/w/JtMGR for more info.'
      const SILENT_SENTENCE = 'The image snapshot function for the given accessory didn\'t respond at all! See https://homebridge.io/w/JtMGR for more info.'
      const SLOW = `[Camera] ${SLOW_SENTENCE}`
      const SILENT = `[Camera] ${SILENT_SENTENCE}`
      const NO_PICTURE = '[Camera] The snapshot function answered no picture, and the snapshot failed.'

      afterEach(() => {
        fakeTime.uninstall()
      })

      interface Snapshotting {
        readonly camera: CameraController
        readonly map: CameraControllerServiceMap
        readonly snapshot: ReturnType<typeof snapshotFunction>
        readonly streamDelegate: ScriptedTierDelegate
      }

      // The two-sensor camera with the block, constructed, configured and handed a published context, its snapshot function a mock answering the mock
      // picture, and the first sensor's tiers in the list given marked keepRunning.
      function snapshotting(kept: readonly number[] = []): Snapshotting {
        const { delegate: streamDelegate, options } = bufferCamera()
        const snapshot = snapshotFunction()
        const made = camera({
          ...options,
          cameraCapabilities: {
            ...options.cameraCapabilities,
            snapshot,
            videoSensors: options.cameraCapabilities.videoSensors.map((sensor, index) => ({
              ...sensor,
              tiers: sensor.tiers.map(tier => keptRunning(tier, (index === 0) && kept.includes(tier.id))),
            })),
          },
        })
        const map = made.constructServices()

        made.configureServices()
        handPublishedContext(made)

        return {
          camera: made,
          map,
          snapshot,
          streamDelegate,
        }
      }

      // A snapshot's outcome as the row reads it, its picture or the status it was refused or failed with, each pushed as it settles.
      function outcomes(pending: Promise<Buffer>, settled: unknown[]): void {
        pending.then(picture => settled.push(picture), status => settled.push(status))
      }

      it('answers a resource request through its function for the first sensor, handed the size, the reason, the newest keyframe and a signal, refused '
        + 'while streaming is not allowed or the request\'s kind is switched off, where a legacy camera meets its legacy gate alone', async () => {
        const { camera: made, map, snapshot, streamDelegate } = snapshotting([2])

        await settle()

        const [stream] = streamsOf(streamDelegate, 2)

        stream.write(tierStreamInitialization())
        stream.write(tierStreamFragment({
          picture: [
            tierPicture({ inBand: true, keyframe: true, octets: 120 }),
          ],
        }))

        assert.equal(await made.handleSnapshotRequest(360, 640, 'Front Door', ResourceRequestReason.EVENT), MOCK_IMAGE)

        const [[request, signal]] = callArguments(snapshot)
        const age = request.keyframe?.age

        assert.deepEqual(callArguments(snapshot), [
          [
            {
              height: 360,
              keyframe: {
                age,
                height: 36,
                movie: made.latestKeyframe()!.movie,
                width: 64,
              },
              reason: ResourceRequestReason.EVENT,
              sensorUUID: SENSOR_UUID,
              width: 640,
            },
            signal,
          ],
        ])
        assert.equal(typeof age, 'number')
        assert.ok(signal instanceof AbortSignal)

        map['cameraCapabilities:globalOperatingMode']!.updateCharacteristic(Characteristic.StreamingEnabled, false)

        for (const reason of [undefined, ResourceRequestReason.PERIODIC, ResourceRequestReason.EVENT]) {
          await assert.rejects(made.handleSnapshotRequest(360, 640, 'Front Door', reason), (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
        }

        map['cameraCapabilities:globalOperatingMode']!.updateCharacteristic(Characteristic.StreamingEnabled, true)
        made.recordingManagement!.operatingModeService.setCharacteristic(Characteristic.EventSnapshotsActive, false)
        made.recordingManagement!.operatingModeService.setCharacteristic(Characteristic.PeriodicSnapshotsActive, false)

        for (const reason of [undefined, ResourceRequestReason.PERIODIC, ResourceRequestReason.EVENT]) {
          await assert.rejects(made.handleSnapshotRequest(360, 640, 'Front Door', reason), (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
        }

        assert.equal(snapshot.mock.callCount(), 1)

        // A legacy camera never reads whether its policy allows streaming, and one whose policy reads false is served as its legacy gate lets it.
        const legacy = camera(createCameraControllerOptions())

        legacy.constructServices()
        legacy.configureServices()
        // @ts-expect-error: private access
        mock.method(legacy.operatingMode, 'streamingAllowed', () => false)

        assert.equal(await legacy.handleSnapshotRequest(360, 640, 'Front Door'), MOCK_IMAGE)
      })

      it('refuses a snapshot with HAP status -70412 and over the data stream as not allowed while the global streaming enabled is off, with -70402 and '
        + 'as busy while its source is stated away, and with -70412 and as not allowed while both hold, the user\'s switch read first, calling no snapshot '
        + 'function and publishing one debug event of each open\'s refusal', async () => {
        const { camera: made, map, snapshot } = snapshotting()
        const events = captureDebugEvents('HAP-NodeJS:Camera:RecordingManagement')
        const client = await DataStreamClient.connect(made.recordingManagement!.dataStreamManagement)
        const globalOperatingMode = map['cameraCapabilities:globalOperatingMode']!

        // A data stream open of a snapshot under the given stream ID, answered before the row moves the camera on, and the reason its answer carries.
        async function opened(streamId: number): Promise<{ reason?: number, status?: number }> {
          const id = client.request(Protocols.DATA_SEND, Topics.OPEN, {
            metadata: { imageHeight: 360, imageWidth: 640, reason: ResourceRequestReason.EVENT },
            reason: 'snapshot',
            streamId,
            target: 'controller',
            type: 'ipcamera.snapshot',
          })

          await settle()

          const written = client.answerTo(id)

          return { reason: written?.message.status, status: written?.header.status }
        }

        globalOperatingMode.updateCharacteristic(Characteristic.StreamingEnabled, false)

        await assert.rejects(
          made.handleSnapshotRequest(360, 640, 'Front Door', ResourceRequestReason.EVENT),
          (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
        )
        assert.deepEqual(await opened(2), { reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })

        globalOperatingMode.updateCharacteristic(Characteristic.StreamingEnabled, true)
        made.updateSourceState('away')

        await assert.rejects(
          made.handleSnapshotRequest(360, 640, 'Front Door', ResourceRequestReason.EVENT),
          (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
        )
        assert.deepEqual(await opened(3), { reason: HDSProtocolSpecificErrorReason.BUSY, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })

        globalOperatingMode.updateCharacteristic(Characteristic.StreamingEnabled, false)

        await assert.rejects(
          made.handleSnapshotRequest(360, 640, 'Front Door', ResourceRequestReason.EVENT),
          (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
        )
        assert.deepEqual(await opened(4), { reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })
        assert.deepEqual(client.events(Protocols.DATA_SEND, Topics.DATA), [])
        assert.equal(snapshot.mock.callCount(), 0)
        assert.deepEqual(events, [
          [2, 'snapshot-open-not-allowed', 'as snapshots are not allowed.'],
          [3, 'snapshot-open-out-of-service', 'as the camera is out of service.'],
          [4, 'snapshot-open-not-allowed', 'as snapshots are not allowed.'],
        ].map(([streamId, kind, ending]) => ({
          accessoryUUID: NUMBERED_ACCESSORY_UUID,
          kind,
          remoteAddress: events[0]?.remoteAddress,
          sentence: `[HDS ${String(events[0]?.remoteAddress)}] Rejecting DATA_SEND OPEN of snapshot stream ${streamId} ${ending}`,
          streamId,
        })))
      })

      for (const { setting, off, refused, served, switched } of [
        {
          off: 'event',
          refused: ResourceRequestReason.EVENT,
          served: ResourceRequestReason.PERIODIC,
          setting: 'event snapshots active',
          switched: Characteristic.EventSnapshotsActive,
        },
        {
          off: 'periodic',
          refused: ResourceRequestReason.PERIODIC,
          served: ResourceRequestReason.EVENT,
          setting: 'periodic snapshots active',
          switched: Characteristic.PeriodicSnapshotsActive,
        },
      ]) {
        it(`refuses with HAP status -70412 a resource request of ${off} snapshots while ${setting} is off, one naming no reason and one naming neither kind, `
          + 'and as not allowed a data stream open of that kind and one naming no reason, serving the other kind on each path and publishing one debug event '
          + 'naming the switched off kind for each refusal', async () => {
          const { camera: made, snapshot } = snapshotting()

          made.recordingManagement!.operatingModeService.setCharacteristic(switched, false)

          // The capture begins after the switch-off: it reads every event the channel publishes from there on.
          const events = captureDebugEvents('HAP-NodeJS:Camera:Controller')

          // A resource request's reason reaches the controller as the request carries it, and one naming neither kind is read as naming none.
          for (const reason of [refused, undefined, 2 as ResourceRequestReason]) {
            await assert.rejects(made.handleSnapshotRequest(360, 640, 'Front Door', reason), (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
          }

          assert.equal(await made.handleSnapshotRequest(360, 640, 'Front Door', served), MOCK_IMAGE)

          const client = await DataStreamClient.connect(made.recordingManagement!.dataStreamManagement)
          const size = { imageHeight: 360, imageWidth: 640 }

          // The data stream's opens name the switched off kind, no reason and the other kind in their metadata.
          const opens = [
            { ...size, reason: refused },
            size,
            { ...size, reason: served },
          ].map((metadata, index) => client.request(Protocols.DATA_SEND, Topics.OPEN, {
            metadata,
            reason: 'snapshot',
            streamId: index + 2,
            target: 'controller',
            type: 'ipcamera.snapshot',
          }))

          await settle()

          assert.deepEqual(opens.map(id => client.answerTo(id)).map(written => ({ reason: written?.message.status, status: written?.header.status })), [
            { reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR },
            { reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR },
            { reason: HDSStatus.SUCCESS, status: HDSStatus.SUCCESS },
          ])
          assert.deepEqual(callArguments(snapshot).map(([{ reason }]) => reason), [served, served])
          // The resource requests name their accessory as the request hands it, and the data stream's opens by the Name the camera's context holds.
          assert.deepEqual(events, [
            'Front Door',
            'Front Door',
            'Front Door',
            'Camera',
            'Camera',
          ].map(accessoryName => ({
            accessoryName,
            accessoryUUID: NUMBERED_ACCESSORY_UUID,
            kind: 'snapshot-switched-off',
            sentence: `[${accessoryName}] Rejecting snapshot as ${off} snapshots are switched off.`,
            switchedOff: off,
          })))
        })
      }

      it('refuses a resource request of a width or height of 0, -1, 1.5 or NaN as an invalid value without calling its function, where a legacy camera '
        + 'hands the same request to its handler', async () => {
        const { camera: made, snapshot } = snapshotting()
        const delegate = new MockDelegate()
        const legacyHandler = mock.method(delegate, 'handleSnapshotRequest')
        const legacy = camera(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
        const sizes = [0, -1, 1.5, Number.NaN].flatMap(size => [
          [size, 360],
          [640, size],
        ])

        legacy.constructServices()
        legacy.configureServices()

        for (const [width, height] of sizes) {
          await assert.rejects(made.handleSnapshotRequest(height, width, 'Front Door'), (reason: unknown) => reason === HAPStatus.INVALID_VALUE_IN_REQUEST)
          assert.equal(await legacy.handleSnapshotRequest(height, width, 'Front Door'), MOCK_IMAGE)
        }

        assert.equal(snapshot.mock.callCount(), 0)
        assert.deepEqual(callArguments(legacyHandler).map(([{ height, width }]) => [width, height]), sizes)
      })

      it('publishes its refusal of a size no picture has as a debug event carrying its accessory\'s UUID', async () => {
        const { camera: made } = snapshotting()
        const events = captureDebugEvents('HAP-NodeJS:Camera:Controller')

        await assert.rejects(made.handleSnapshotRequest(360, 0, 'Front Door'), (reason: unknown) => reason === HAPStatus.INVALID_VALUE_IN_REQUEST)
        assert.deepEqual(events, [
          {
            accessoryName: 'Front Door',
            accessoryUUID: NUMBERED_ACCESSORY_UUID,
            kind: 'snapshot-size-refused',
            sentence: '[Front Door] Rejecting snapshot as it names no valid picture size.',
          },
        ])
      })

      it('fails a snapshot whose function throws or rejects with its HapStatusError\'s status or a communication failure, logging each once, and one whose '
        + 'function answers no picture with a communication failure, writing its sentence once and the answer nowhere', async () => {
        const error = mock.method(console, 'error', () => undefined)
        const { camera: made, snapshot } = snapshotting()

        snapshot.mock.mockImplementationOnce(async () => {
          throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
        }, snapshot.mock.callCount())
        snapshot.mock.mockImplementationOnce(async () => {
          throw new Error('The camera has no picture.')
        }, snapshot.mock.callCount() + 1)
        snapshot.mock.mockImplementationOnce(() => {
          throw new Error('The camera is unreachable.')
        }, snapshot.mock.callCount() + 2)

        await assert.rejects(made.handleSnapshotRequest(360, 640, 'Front Door'), (reason: unknown) => reason === HAPStatus.RESOURCE_BUSY)
        await assert.rejects(made.handleSnapshotRequest(360, 640, 'Front Door'), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        await assert.rejects(made.handleSnapshotRequest(360, 640, 'Front Door'), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        await settle()

        const [busy, empty, unreachable] = callArguments(error).map(([line]) => line)

        assert.deepEqual(callArguments(error), [
          [busy],
          [empty],
          [unreachable],
        ])
        assert.match(busy, /^\[Camera\] The snapshot function failed: HapStatusError: HAP Status Error: -70403/)
        assert.match(empty, /^\[Camera\] The snapshot function failed: Error: The camera has no picture\./)
        assert.match(unreachable, /^\[Camera\] The snapshot function failed: Error: The camera is unreachable\./)

        error.mock.resetCalls()

        const answers = [
          'a picture',
          Buffer.alloc(0),
          undefined,
        ]

        for (const answer of answers) {
          snapshot.mock.mockImplementationOnce(async () => answer as Buffer)

          await assert.rejects(made.handleSnapshotRequest(360, 640, 'Front Door'), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        }

        await settle()

        assert.deepEqual(callArguments(error), [
          [NO_PICTURE],
          [NO_PICTURE],
          [NO_PICTURE],
        ])
      })

      it('warns of a function that never settles at 8 seconds and fails its snapshot as timed out at 25, aborting its signal then, dropping its later '
        + 'answer and logging no later rejection', async () => {
        fakeTime.install({
          fake: ['setTimeout'],
        })

        const warn = mock.method(console, 'warn', () => undefined)
        const error = mock.method(console, 'error', () => undefined)
        const { camera: made, snapshot } = snapshotting()
        const answers = [
          deferred<Buffer>(),
          deferred<Buffer>(),
        ]
        const settled: unknown[] = []

        for (const answer of answers) {
          snapshot.mock.mockImplementationOnce(async () => await answer.promise)
          outcomes(made.handleSnapshotRequest(360, 640, 'Front Door'), settled)
        }

        const signals = callArguments(snapshot).map(([, signal]) => signal)

        await fakeTime.advanceAsync(7999)

        assert.equal(warn.mock.callCount(), 0)

        await fakeTime.advanceAsync(1)

        assert.deepEqual(callArguments(warn), [
          [SLOW],
          [SLOW],
        ])

        await fakeTime.advanceAsync(16999)

        assert.deepEqual(settled, [])
        assert.deepEqual(signals.map(signal => signal.aborted), [false, false])

        await fakeTime.advanceAsync(1)

        assert.deepEqual(settled, [HAPStatus.OPERATION_TIMED_OUT, HAPStatus.OPERATION_TIMED_OUT])
        assert.deepEqual(signals.map(signal => signal.aborted), [true, true])
        assert.deepEqual(callArguments(warn).slice(2), [
          [SILENT],
          [SILENT],
        ])

        answers[0].reject(new Error('The camera answered too late.'))
        answers[1].resolve(MOCK_IMAGE)
        await settle()

        assert.equal(settled.length, 2)
        assert.equal(error.mock.callCount(), 0)
      })

      it('reports a function that never settles as the plugin\'s failure on the channel of the camera\'s accessory at 8 seconds and at 25, printing '
        + 'nothing while the channel has a subscriber', async () => {
        fakeTime.install({
          fake: ['setTimeout'],
        })

        const warn = mock.method(console, 'warn', () => undefined)
        const { camera: made, snapshot } = snapshotting()
        const answer = deferred<Buffer>()
        const problems: CameraProblem[] = []
        const settled: unknown[] = []
        const subscription = onCameraProblem(NUMBERED_ACCESSORY_UUID, problem => problems.push(problem))

        afterRow(() => {
          subscription[Symbol.dispose]()
        })
        snapshot.mock.mockImplementationOnce(async () => await answer.promise)
        outcomes(made.handleSnapshotRequest(360, 640, 'Front Door'), settled)

        await fakeTime.advanceAsync(8000)

        assert.deepEqual(problems.map(({ sentence }) => sentence), [SLOW_SENTENCE])

        await fakeTime.advanceAsync(17000)

        assert.deepEqual(settled, [HAPStatus.OPERATION_TIMED_OUT])
        assert.deepEqual(problems, [
          {
            accessoryUUID: NUMBERED_ACCESSORY_UUID,
            kind: 'plugin-failure',
            level: 'warning',
            sensorUUID: SENSOR_UUID,
            sentence: SLOW_SENTENCE,
          },
          {
            accessoryUUID: NUMBERED_ACCESSORY_UUID,
            kind: 'plugin-failure',
            level: 'warning',
            sensorUUID: SENSOR_UUID,
            sentence: SILENT_SENTENCE,
          },
        ])
        assert.equal(warn.mock.callCount(), 0)

        answer.resolve(MOCK_IMAGE)
        await settle()
      })

      it('aborts a pending call\'s signal at the camera\'s removal, failing its snapshot and logging none of the rejection that follows', async () => {
        const error = mock.method(console, 'error', () => undefined)
        const { camera: made, snapshot } = snapshotting()

        snapshot.mock.mockImplementationOnce(async (_request, signal) => await new Promise<Buffer>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('The fetch was cut.')), { once: true })
        }))

        const pending = made.handleSnapshotRequest(360, 640, 'Front Door')
        const [[, signal]] = callArguments(snapshot)

        await settle()

        assert.equal(signal.aborted, false)

        made.handleControllerRemoved()

        assert.equal(signal.aborted, true)
        await assert.rejects(pending, (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        await settle()

        assert.equal(error.mock.callCount(), 0)
      })

      it('leaves a pending call\'s signal unaborted at a factory reset, and aborts it at the removal after', async () => {
        const { camera: made, snapshot } = snapshotting()
        const answer = deferred<Buffer>()

        snapshot.mock.mockImplementationOnce(async () => await answer.promise)

        const pending = made.handleSnapshotRequest(360, 640, 'Front Door')
        const [[, signal]] = callArguments(snapshot)

        made.handleFactoryReset()
        await settle()

        assert.equal(signal.aborted, false)

        made.handleControllerRemoved()

        assert.equal(signal.aborted, true)
        await assert.rejects(pending, (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      })

      it('settles a pending call at once when its asker goes at 1 second and when the camera is removed, each leaving the timers as they stood before it '
        + 'and drawing no warning through 30 seconds', async () => {
        fakeTime.install({
          fake: ['setTimeout'],
        })

        const warn = mock.method(console, 'warn', () => undefined)
        const { camera: made, snapshot } = snapshotting()
        const asker = new AbortController()
        const settled: unknown[] = []

        snapshot.mock.mockImplementation(async () => await deferred<Buffer>().promise)

        const timers = fakeTime.pending

        outcomes(made.handleSnapshotRequest(360, 640, 'Front Door', undefined, asker.signal), settled)
        await fakeTime.advanceAsync(1000)

        assert.deepEqual(settled, [])

        asker.abort()
        await fakeTime.advanceAsync(0)

        assert.deepEqual(settled, [HAPStatus.SERVICE_COMMUNICATION_FAILURE])
        assert.equal(fakeTime.pending, timers)

        outcomes(made.handleSnapshotRequest(360, 640, 'Front Door'), settled)
        await fakeTime.advanceAsync(1000)
        made.handleControllerRemoved()
        await fakeTime.advanceAsync(0)

        assert.deepEqual(settled, [HAPStatus.SERVICE_COMMUNICATION_FAILURE, HAPStatus.SERVICE_COMMUNICATION_FAILURE])
        assert.equal(fakeTime.pending, timers)

        await fakeTime.advanceAsync(30000)

        assert.equal(warn.mock.callCount(), 0)
        assert.deepEqual(callArguments(snapshot).map(([, signal]) => signal.aborted), [true, true])
      })

      it('hands the snapshot function a signal that reads aborted where its asker\'s signal has aborted already, failing the snapshot at once and '
        + 'leaving no listener on the asker\'s signal', async () => {
        const { camera: made, snapshot } = snapshotting()
        const asker = new AbortController()
        const handed: boolean[] = []

        snapshot.mock.mockImplementationOnce(async (_request, signal) => {
          handed.push(signal.aborted)

          return await deferred<Buffer>().promise
        })
        asker.abort()

        const outcome: unknown[] = []

        made.handleSnapshotRequest(360, 640, 'Front Door', undefined, asker.signal).then(() => outcome.push('answered'), (status: unknown) => outcome.push(status))
        await settle()

        assert.deepEqual([
          handed,
          outcome,
          getEventListeners(asker.signal, 'abort'),
        ], [
          [true],
          [HAPStatus.SERVICE_COMMUNICATION_FAILURE],
          [],
        ])
      })

      it('keeps the signal of a call that answered unaborted when its asker goes and when the camera is removed after the answer', async () => {
        const { camera: made, snapshot } = snapshotting()
        const asker = new AbortController()

        assert.equal(await made.handleSnapshotRequest(360, 640, 'Front Door', undefined, asker.signal), MOCK_IMAGE)

        const [[, signal]] = callArguments(snapshot)

        asker.abort()
        made.handleControllerRemoved()

        assert.equal(signal.aborted, false)
      })

      // A data stream open of a snapshot under each stream ID from 2, its metadata given, and the reason and status each answer carries once the opens settle.
      async function opensAnswered(client: DataStreamClient, metadata: readonly Record<string, unknown>[]): Promise<{ reason?: number, status?: number }[]> {
        const ids = metadata.map((entry, index) => client.request(Protocols.DATA_SEND, Topics.OPEN, {
          metadata: entry,
          reason: 'snapshot',
          streamId: index + 2,
          target: 'controller',
          type: 'ipcamera.snapshot',
        }))

        await settle()

        return ids.map(id => client.answerTo(id)).map(written => ({ reason: written?.message.status, status: written?.header.status }))
      }

      for (const { cause, open, status } of [
        {
          cause: 'not-allowed',
          open: HDSProtocolSpecificErrorReason.NOT_ALLOWED,
          status: HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
        },
        {
          cause: 'switched-off',
          open: HDSProtocolSpecificErrorReason.NOT_ALLOWED,
          status: HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
        },
        {
          cause: 'out-of-service',
          open: HDSProtocolSpecificErrorReason.BUSY,
          status: HAPStatus.SERVICE_COMMUNICATION_FAILURE,
        },
        {
          cause: 'size-refused',
          open: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE,
          status: HAPStatus.INVALID_VALUE_IN_REQUEST,
        },
      ] as const) {
        it(`tells one snapshot-refused event of the cause ${cause}, with the request's reason where it names one, for each resource request and `
          + 'data stream open it refuses, answering each as it does with no listener and calling no snapshot function', async () => {
          const { camera: made, map, snapshot } = snapshotting()
          const refusals: CameraSnapshotRefusal[] = []
          const width = (cause === 'size-refused')
            ? 0
            : 640

          made.on(CameraControllerEvents.SNAPSHOT_REFUSED, refusal => refusals.push(refusal))

          // Each arm makes its ground, the size's being the width of 0 its requests and opens name.
          switch (cause) {
            case 'not-allowed': {
              map['cameraCapabilities:globalOperatingMode']!.updateCharacteristic(Characteristic.StreamingEnabled, false)
              break
            }

            case 'switched-off': {
              made.recordingManagement!.operatingModeService.setCharacteristic(Characteristic.EventSnapshotsActive, false)
              break
            }

            case 'out-of-service': {
              made.updateSourceState('away')
              break
            }
          }

          for (const reason of [ResourceRequestReason.EVENT, undefined]) {
            await assert.rejects(made.handleSnapshotRequest(360, width, 'Front Door', reason), (reason: unknown) => reason === status)
          }

          const client = await DataStreamClient.connect(made.recordingManagement!.dataStreamManagement)

          assert.deepEqual(await opensAnswered(client, [
            { imageHeight: 360, imageWidth: width, reason: ResourceRequestReason.EVENT },
            { imageHeight: 360, imageWidth: width },
          ]), [
            { reason: open, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR },
            { reason: open, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR },
          ])
          assert.equal(snapshot.mock.callCount(), 0)
          assert.deepEqual(refusals, [
            { cause, reason: ResourceRequestReason.EVENT },
            { cause },
            { cause, reason: ResourceRequestReason.EVENT },
            { cause },
          ])
        })
      }

      it('tells no snapshot-refused event for a snapshot the gates let through, whether its function rejects, throws, answers or never settles, over a '
        + 'resource request and the data stream alike', async () => {
        fakeTime.install({
          fake: ['setTimeout'],
        })
        mock.method(console, 'error', () => undefined)
        mock.method(console, 'warn', () => undefined)

        const { camera: made, snapshot } = snapshotting()
        const refusals: CameraSnapshotRefusal[] = []
        const settled: unknown[] = []

        made.on(CameraControllerEvents.SNAPSHOT_REFUSED, refusal => refusals.push(refusal))
        snapshot.mock.mockImplementationOnce(async () => {
          throw new Error('The camera has no picture.')
        }, snapshot.mock.callCount())
        snapshot.mock.mockImplementationOnce(() => {
          throw new Error('The camera is unreachable.')
        }, snapshot.mock.callCount() + 1)

        for (const answer of [HAPStatus.SERVICE_COMMUNICATION_FAILURE, HAPStatus.SERVICE_COMMUNICATION_FAILURE]) {
          await assert.rejects(made.handleSnapshotRequest(360, 640, 'Front Door', ResourceRequestReason.EVENT), (reason: unknown) => reason === answer)
        }

        assert.equal(await made.handleSnapshotRequest(360, 640, 'Front Door', ResourceRequestReason.EVENT), MOCK_IMAGE)

        // Over the data stream, an open whose function rejects and one whose function answers.
        const client = await DataStreamClient.connect(made.recordingManagement!.dataStreamManagement)

        snapshot.mock.mockImplementationOnce(async () => {
          throw new Error('The camera has no picture.')
        })

        const opened = await opensAnswered(client, [
          { imageHeight: 360, imageWidth: 640, reason: ResourceRequestReason.EVENT },
          { imageHeight: 360, imageWidth: 640, reason: ResourceRequestReason.EVENT },
        ])

        await settle()

        const closes = client.events(Protocols.DATA_SEND, Topics.CLOSE).map(({ reason, streamId }) => [streamId, reason])
        const sent = client.events(Protocols.DATA_SEND, Topics.DATA).map(({ streamId }) => streamId)

        // A function that never settles fails its resource request at its bound of 25 seconds.
        snapshot.mock.mockImplementationOnce(async () => await deferred<Buffer>().promise)
        outcomes(made.handleSnapshotRequest(360, 640, 'Front Door', ResourceRequestReason.EVENT), settled)
        await fakeTime.advanceAsync(25000)

        assert.deepEqual([
          opened,
          closes,
          sent,
          settled,
          refusals,
        ], [
          [
            { reason: HDSStatus.SUCCESS, status: HDSStatus.SUCCESS },
            { reason: HDSStatus.SUCCESS, status: HDSStatus.SUCCESS },
          ],
          [
            [2, HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
          ],
          [3],
          [HAPStatus.OPERATION_TIMED_OUT],
          [],
        ])
        assert.equal(snapshot.mock.callCount(), 6)
      })

      it('calls every listener of the snapshot-refused event in turn through the guard, a throw and a rejection each a plugin-failure problem of the '
        + 'camera\'s, and answers each refusal as it does with no listener', async () => {
        const { problems } = problemsOf(NUMBERED_ACCESSORY_UUID)
        const { camera: made, map, snapshot } = snapshotting()
        const heard: string[] = []

        made.on(CameraControllerEvents.SNAPSHOT_REFUSED, () => {
          throw new Error('The listener failed.')
        })
        made.on(CameraControllerEvents.SNAPSHOT_REFUSED, async () => {
          throw new Error('The listener rejected.')
        })
        made.on(CameraControllerEvents.SNAPSHOT_REFUSED, ({ cause }: CameraSnapshotRefusal) => heard.push(cause))
        map['cameraCapabilities:globalOperatingMode']!.updateCharacteristic(Characteristic.StreamingEnabled, false)

        await assert.rejects(
          made.handleSnapshotRequest(360, 640, 'Front Door', ResourceRequestReason.EVENT),
          (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
        )

        const client = await DataStreamClient.connect(made.recordingManagement!.dataStreamManagement)
        const opened = await opensAnswered(client, [
          { imageHeight: 360, imageWidth: 640, reason: ResourceRequestReason.EVENT },
        ])

        await settle()

        assert.deepEqual([
          opened,
          heard,
          problems.map(({ kind, sentence }) => [
            kind,
            sentence.startsWith('A listener of the camera controller\'s snapshot-refused event failed'),
          ]),
          snapshot.mock.callCount(),
        ], [
          [
            { reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR },
          ],
          ['not-allowed', 'not-allowed'],
          [
            ['plugin-failure', true],
            ['plugin-failure', true],
            ['plugin-failure', true],
            ['plugin-failure', true],
          ],
          0,
        ])
      })
    })

    describe('its mutes', () => {
      const HUB = {} as HAPConnection

      // The two-sensor camera with the block, constructed, configured and handed a published context, its delegate taking talkback: it publishes its
      // Speaker beside its Microphone.
      function muting(): { readonly made: CameraController, readonly map: CameraControllerServiceMap } {
        const made = camera(bufferCamera().options)
        const map = made.constructServices()

        made.configureServices()
        handPublishedContext(made)

        return { made, map }
      }

      // The tier tables a camera holds, one for each video sensor.
      function tablesOf(made: CameraController): TierTable[] {
        // @ts-expect-error: private access
        return Array.from(made.tierTables.values())
      }

      // The flag the sound half of each table's demands reads, as each table holds it.
      function microphoneFlags(tables: readonly TierTable[]): boolean[] {
        return tables.map(table => table.audioTier.context.microphoneMuted)
      }

      it('raises one event and one change for a HomeKit write of each mute and one change and no event for the plugin\'s setter, sets the field, Mute and '
        + 'every tier table at a restore, and unmutes them at a reset', async () => {
        const { made, map } = muting()
        const mutes = [map.microphone!, map.speaker!].map(service => service.getCharacteristic(Characteristic.Mute))
        const heard: string[] = []
        // Each mute's field, which its GET handler answers.
        const fields = async (): Promise<unknown[]> => Promise.all(mutes.map(async mute => mute.handleGetRequest(HUB)))

        made.on(CameraControllerEvents.MICROPHONE_PROPERTIES_CHANGED, muted => heard.push(`microphone-change ${muted}`))
        made.on(CameraControllerEvents.SPEAKER_PROPERTIES_CHANGED, muted => heard.push(`speaker-change ${muted}`))

        for (const [index, mute] of mutes.entries()) {
          const name = ['microphone', 'speaker'][index]

          mute.on(CharacteristicEventTypes.CHANGE, ({ newValue, reason }: CharacteristicChange) => heard.push(`${name} ${String(newValue)} ${reason}`))
        }

        for (const mute of mutes) {
          assert.equal(await mute.handleSetRequest(true, HUB), undefined)
        }

        assert.deepEqual(heard.splice(0), [
          'microphone true write',
          'microphone-change true',
          'speaker true write',
          'speaker-change true',
        ])
        assert.deepEqual(microphoneFlags(tablesOf(made)), [true, true])

        made.setMicrophoneMuted(false)
        made.setSpeakerMuted(false)

        assert.deepEqual(heard.splice(0), [
          'microphone false update',
          'speaker false update',
        ])
        assert.deepEqual(microphoneFlags(tablesOf(made)), [false, false])

        made.deserialize({
          ...made.serialize()!,
          microphoneMuted: true,
          speakerMuted: true,
        })

        assert.deepEqual(heard.splice(0), [
          'microphone true update',
          'speaker true update',
        ])
        assert.deepEqual(await fields(), [true, true])
        assert.deepEqual(microphoneFlags(tablesOf(made)), [true, true])

        made.handleFactoryReset()

        assert.deepEqual(heard.splice(0), [
          'microphone false update',
          'speaker false update',
        ])
        assert.deepEqual(await fields(), [false, false])
        assert.deepEqual(microphoneFlags(tablesOf(made)), [false, false])
      })

      it('tells the state-change delegate once for a HomeKit write and for the plugin\'s setter of each mute that moves its value, and nothing for one '
        + 'that leaves it as it stands', async () => {
        const { made, map } = muting()
        const stateChange = mock.fn<() => void>()
        const mutes = [map.microphone!, map.speaker!].map(service => service.getCharacteristic(Characteristic.Mute))
        const setters = [
          (muted: boolean): void => made.setMicrophoneMuted(muted),
          (muted: boolean): void => made.setSpeakerMuted(muted),
        ]
        const calls: number[] = []
        // The delegate's calls one step makes, read once the step has returned.
        const step = async (act: () => unknown): Promise<void> => {
          stateChange.mock.resetCalls()
          await act()
          calls.push(stateChange.mock.callCount())
        }

        made.setupStateChangeDelegate(stateChange)

        for (const [index, mute] of mutes.entries()) {
          await step(async () => mute.handleSetRequest(true, HUB))
          await step(async () => mute.handleSetRequest(true, HUB))
          await step(() => setters[index](false))
          await step(() => setters[index](false))
        }

        assert.deepEqual(calls, [1, 0, 1, 0, 1, 0, 1, 0])
      })

      it('tells the state-change delegate nothing at its removal, whose reset unmutes a muted camera and moves every part back to its first state', () => {
        const { made } = muting()
        const stateChange = mock.fn<() => void>()

        made.setMicrophoneMuted(true)
        made.setSpeakerMuted(true)
        made.setupStateChangeDelegate(stateChange)
        made.handleControllerRemoved()

        assert.equal(stateChange.mock.callCount(), 0)
      })

      it('stores its mutes on a camera with the block and drops them through a run without the block, whose stored state carries no mute and reads as '
        + 'one never muted: the block\'s next run restores each unmuted', () => {
        const { made } = muting()

        made.setMicrophoneMuted(true)
        made.setSpeakerMuted(true)

        const stored = made.serialize()!

        assert.deepEqual([stored.microphoneMuted, stored.speakerMuted], [true, true])

        // Runs without the block restore the record, as at a restart that switches the camera, one of them muted through its own setters.
        const [legacy, neverMuted] = [true, false].map((muted) => {
          const run = camera(createCameraControllerOptions())

          run.constructServices()
          run.configureServices()
          run.deserialize(stored)

          if (muted) {
            run.setMicrophoneMuted(true)
            run.setSpeakerMuted(true)
          }

          return run.serialize()!
        })

        assert.ok(!('microphoneMuted' in legacy))
        assert.ok(!('speakerMuted' in legacy))
        assert.equal(JSON.stringify(legacy), JSON.stringify(neverMuted))

        const { made: back } = muting()

        back.deserialize(legacy)

        assert.deepEqual([back.serialize()!.microphoneMuted, back.serialize()!.speakerMuted], [false, false])
        assert.deepEqual(microphoneFlags(tablesOf(back)), [false, false])
      })

      it('hands each tier table a configure makes again after a removal the Microphone\'s mute as it stands, and the next mute reaches that table and not '
        + 'the one the removal dropped', () => {
        const { made } = muting()

        made.setMicrophoneMuted(true)

        const dropped = tablesOf(made)

        // The removal's reset runs before handleControllerRemoved, as an accessory's removal runs it.
        made.handleFactoryReset()
        made.handleControllerRemoved()
        made.constructServices()
        made.configureServices()
        handPublishedContext(made)

        const remade = tablesOf(made)

        // The removal's reset unmuted the camera, and each table made again reads unmuted, as the field does.
        assert.equal(remade.some(table => dropped.includes(table)), false)
        assert.equal(made.serialize()!.microphoneMuted, false)
        assert.deepEqual(microphoneFlags(remade), [false, false])

        made.setMicrophoneMuted(true)

        assert.deepEqual(microphoneFlags(remade), [true, true])
        assert.deepEqual(microphoneFlags(dropped), [false, false])
      })
    })
  })
})
