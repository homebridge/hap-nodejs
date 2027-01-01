import type { Mock } from 'node:test'

import type { DataStreamConnection } from '../datastream/index.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { CameraControllerLegacyOptions, CameraControllerOptions, CameraControllerServiceMap, CameraControllerState, PrepareStreamCallback } from './index.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
import {
  buildMockConnection,
  buildSetupEndpointsTlv,
  capabilitiesCameraOptions,
  createCameraControllerOptions,
  FIRST_VIDEO_SENSOR,
  idleStreaming,
  MOCK_IMAGE,
  MockDelegate,
  mockRecordingOptions,
  mockStreamingOptions,
  savedMapOf,
} from '../../test-utils/cameraFixtures.js'
import { fakeTime } from '../../test-utils/clock/fakeTime.js'
import { onlyArgument } from '../../test-utils/onlyArgument.js'
import { settle } from '../../test-utils/settle.js'
import { Accessory } from '../Accessory.js'
import { decodeSetupEndpointsResponse, SetupEndpointsStatus } from '../camera/capabilities/setupEndpoints.js'
import { GlobalOperatingMode } from '../camera/GlobalOperatingMode.js'
import { CMAFRecordingManagement } from '../camera/recording/CMAFRecordingManagement.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { HDSProtocolSpecificErrorReason, HDSStatus, Protocols, Topics } from '../datastream/index.js'
import { HAPStatus } from '../HAPServer.js'
import { ControllerStorage } from '../model/ControllerStorage.js'
import { Service } from '../Service.js'
import { HapStatusError } from '../util/hapStatusError.js'
import * as uuid from '../util/uuid.js'
import { CameraController, DoorbellController } from './index.js'

import '../definitions/index.js'

const SETUP_ENDPOINTS_ERROR = 'AgEC'
const SELECTED_CONFIGURATION = 'AR0BBKAPAAACCAEAAAAAAAAAAwsBAQACBgEEoA8AAAIkAQEAAhIBAQECAQIDBNAHAAAEBKAPAAADCwECsAQCAkAGAwEYAxQBAQACDwEBAQIBAAMBAwQEQAAAAA=='

// END_SESSION is a SelectedRTPStreamConfiguration write that ends the session SESSION_ID names.
const SESSION_ID = '22222222-2222-2222-2222-222222222222'
const END_SESSION = 'ARUBECIiIiIiIiIiIiIiIiIiIiICAQA='

function legacyOptions(overrides: Partial<CameraControllerLegacyOptions> = {}): CameraControllerLegacyOptions {
  return {
    ...createCameraControllerOptions(),
    ...overrides,
  }
}

function configured(options: CameraControllerOptions = legacyOptions()): CameraController {
  const controller = new CameraController(options)
  controller.constructServices()
  controller.configureServices()
  return controller
}

function fakeConnection(): DataStreamConnection & { sendResponse: Mock<(...args: any[]) => any> } {
  return {
    remoteAddress: 'test',
    sendResponse: mock.fn(),
  } as unknown as DataStreamConnection & { sendResponse: Mock<(...args: any[]) => any> }
}

const OPEN_MESSAGE = {
  streamId: 1,
  type: 'ipcamera.recording',
  target: 'controller',
  reason: 'test',
}

function openRecording(controller: CameraController): Mock<(...args: any[]) => any> {
  const connection = fakeConnection()
  // @ts-expect-error: private access
  controller.recordingManagement!.handleDataSendOpen(connection, 7, OPEN_MESSAGE)
  return connection.sendResponse
}

function refusal(status: HDSProtocolSpecificErrorReason): unknown[] {
  return [
    Protocols.DATA_SEND,
    Topics.OPEN,
    7,
    HDSStatus.PROTOCOL_SPECIFIC_ERROR,
    { status },
  ]
}

// What a restart restores for recording active: the state serialize writes, read back into a camera that restores it.
function restartedRecordingActive(controller: CameraController): unknown {
  const restarted = configured()
  restarted.deserialize(controller.serialize()!)
  return restarted.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value
}

// A camera whose cached recording service reads Active on, adopted by the reconcile with no stored record restored over it.
function adoptedActiveCamera(delegate: MockDelegate): CameraController {
  const saved = savedMapOf(new CameraController(legacyOptions()))
  saved.cameraEventRecordingManagement!.getCharacteristic(Characteristic.Active).value = Characteristic.Active.ACTIVE
  const camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
  camera.initWithServices(saved)
  camera.configureServices()
  return camera
}

// The layout an older library saves once it has restored the operating-mode slice: the legacy fields, recording active dropped because it holds it undefined.
function legacyLayoutWithoutRecordingActive(camera: CameraController): CameraControllerState {
  return {
    streamManagements: [],
    recordingManagement: {
      configurationHash: camera.serialize()!.recordingManagement!.configurationHash,
      selectedConfiguration: SELECTED_CONFIGURATION,
      recordingAudioActive: false,
      eventSnapshotsActive: true,
      homeKitCameraActive: true,
      periodicSnapshotsActive: true,
    },
  }
}

// Opens a recording the camera lets through, then acknowledges its end as the hub does. The stream closes and frees the camera for the next open.
async function recordAndAcknowledge(controller: CameraController): Promise<void> {
  const connection = {
    remoteAddress: 'test',
    on: mock.fn<(...args: any[]) => any>(),
    removeListener: mock.fn<(...args: any[]) => any>(),
    addProtocolHandler: mock.fn<(...args: any[]) => any>(() => true),
    removeProtocolHandler: mock.fn<(...args: any[]) => any>(),
    sendResponse: mock.fn<(...args: any[]) => any>(),
    sendEvent: mock.fn<(...args: any[]) => any>(() => true),
  }
  // @ts-expect-error: private access
  controller.recordingManagement!.handleDataSendOpen(connection, 7, OPEN_MESSAGE)
  await settle()
  connection.addProtocolHandler.mock.calls[0].arguments[1].eventHandler[Topics.ACK]({ streamId: OPEN_MESSAGE.streamId, endOfStream: true })
}

// Lists what a delegate hears of its recording in the order it is told, each call as it begins by its name and what it was handed. The delegate's own method then runs.
function recordingCalls(delegate: MockDelegate): unknown[][] {
  const calls: unknown[][] = []

  for (const name of ['updateRecordingConfiguration', 'updateRecordingActive', 'handleRecordingStreamRequest'] as const) {
    const method: (...handed: unknown[]) => unknown = delegate[name].bind(delegate)

    mock.method(delegate as Record<typeof name, typeof method>, name, (...handed: unknown[]) => {
      calls.push([name, ...handed])

      return method(...handed)
    })
  }

  return calls
}

// The delegate answers each stream preparation at once with its ports, SSRCs, keys and salts. A Setup Endpoints write on a camera's stream holds an answer.
function answerPreparations(): void {
  mock.method(MockDelegate.prototype, 'prepareStream', ((_request: unknown, callback: PrepareStreamCallback) => {
    callback(undefined, {
      video: {
        port: 51010,
        ssrc: 0x0A0B0C0D,
        srtp_key: Buffer.alloc(16, 0xA1),
        srtp_salt: Buffer.alloc(14, 0xB1),
      },
      audio: {
        port: 51012,
        ssrc: 0x0E0F1011,
        srtp_key: Buffer.alloc(16, 0xC1),
        srtp_salt: Buffer.alloc(14, 0xD1),
      },
    })
  }) as () => void)
}

// A delegate handler that is async and rejects, as a plugin's async implementation of a handler the contract types as returning nothing does. It leaves its
// rejection to whoever called it, as a plugin's does.
function rejectsWith(message: string): () => Promise<never> {
  return async () => {
    throw new Error(message)
  }
}

afterEach(() => {
  mock.reset()
})

describe('camera controller characterization', () => {
  describe('restore path', () => {
    it('adopts every saved key and reports no change', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))
      const copy = { ...saved }
      const camera = new CameraController(legacyOptions())

      assert.equal(camera.initWithServices(saved), undefined)

      camera.configureServices()
      camera.setMicrophoneMuted(true)
      camera.setSpeakerMuted(true)

      assert.deepEqual(saved, copy)
      assert.equal(camera.streamManagements[0].getService(), copy.streamManagement0)
      assert.equal(camera.streamManagements[1].getService(), copy.streamManagement1)
      assert.equal(camera.recordingManagement!.recordingManagementService, copy.cameraEventRecordingManagement)
      assert.equal(camera.motionService, copy.motionService)
      assert.equal(camera.occupancyService, copy.occupancyService)
      assert.equal(copy.microphone!.getCharacteristic(Characteristic.Mute).value, true)
      assert.equal(copy.speaker!.getCharacteristic(Characteristic.Mute).value, true)
    })

    it('creates and inserts a stream service the saved map lacks', () => {
      const saved = savedMapOf(new CameraController(legacyOptions({ cameraStreamCount: 1 })))

      assert.equal(new CameraController(legacyOptions({ cameraStreamCount: 2 })).initWithServices(saved), saved)
      assert.equal(saved.streamManagement1!.subtype, '1')
    })

    it('deletes a saved stream service past the stream count', () => {
      const saved = savedMapOf(new CameraController(legacyOptions({ cameraStreamCount: 3 })))

      assert.equal(new CameraController(legacyOptions({ cameraStreamCount: 2 })).initWithServices(saved), saved)
      assert.ok(!('streamManagement2' in saved))
    })

    it('deletes every saved stream at or past the stream count whatever gap the saved indexes leave, with a count of one and with none', () => {
      // A legacy camera's saved map holding the streams 0 and 2, the stream 1 between them missing.
      const gapped = (): CameraControllerServiceMap => {
        const saved = savedMapOf(new CameraController(legacyOptions({ cameraStreamCount: 3 })))
        delete saved.streamManagement1

        return saved
      }
      const streamKeys = (map: CameraControllerServiceMap): string[] => Object.keys(map).filter(key => key.startsWith('streamManagement'))
      const one = gapped()
      const first = one.streamManagement0

      assert.equal(new CameraController(legacyOptions({ cameraStreamCount: 1 })).initWithServices(one), one)
      assert.deepEqual(streamKeys(one), ['streamManagement0'])
      assert.equal(one.streamManagement0, first)

      // A camera with the camera capabilities block runs no legacy stream.
      const none = gapped()
      const block = new CameraController(capabilitiesCameraOptions({
        videoSensors: [FIRST_VIDEO_SENSOR],
        streaming: idleStreaming(),
      }))

      assert.equal(block.initWithServices(none), none)
      assert.deepEqual(streamKeys(none), [])

      block.handleControllerRemoved()
    })

    it('creates the microphone and speaker when audio arrives and deletes them when it goes', () => {
      const silent = {
        ...mockStreamingOptions,
        audio: undefined,
      }
      const saved = savedMapOf(new CameraController(legacyOptions({ streamingOptions: silent })))

      assert.equal(new CameraController(legacyOptions()).initWithServices(saved), saved)
      assert.equal(saved.microphone!.getCharacteristic(Characteristic.Volume).value, 100)
      assert.ok(saved.speaker instanceof Service.Speaker)

      assert.equal(new CameraController(legacyOptions({ streamingOptions: silent })).initWithServices(saved), saved)
      assert.ok(!('microphone' in saved))
      assert.ok(!('speaker' in saved))
    })

    it('inserts each service a saved map lacks in the order of the reconcile', () => {
      const saved: CameraControllerServiceMap = {}

      assert.equal(new CameraController(legacyOptions()).initWithServices(saved), saved)
      assert.deepEqual(Object.keys(saved), [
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
    })

    it('deletes the microphone and speaker when it restores in legacy mode', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))

      assert.equal(new CameraController(legacyOptions(), true).initWithServices(saved), saved)
      assert.ok(!('microphone' in saved))
      assert.ok(!('speaker' in saved))
    })

    it('rebuilds every recording service when one is missing', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))
      const recordingService = saved.cameraEventRecordingManagement
      delete saved.dataStreamTransportManagement

      assert.equal(new CameraController(legacyOptions()).initWithServices(saved), saved)
      assert.notEqual(saved.cameraEventRecordingManagement, recordingService)
      assert.notEqual(saved.dataStreamTransportManagement, undefined)
    })

    it('deletes the recording services when recording goes', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))

      assert.equal(new CameraController(legacyOptions({ recording: undefined })).initWithServices(saved), saved)
      assert.ok(!('cameraEventRecordingManagement' in saved))
      assert.ok(!('cameraOperatingMode' in saved))
      assert.ok(!('dataStreamTransportManagement' in saved))
    })

    it('deletes every recording service of a camera with the block restored with recording false, those under the block\'s keys by the sweep, and '
      + 'builds each again for a restore that records', () => {
      const keys = [
        'cameraEventRecordingManagement',
        'cameraOperatingMode',
        'dataStreamTransportManagement',
        ...CMAFRecordingManagement.SERVICE_KEY_ORDER,
      ]
      const block = (recording?: false): CameraController => new CameraController(capabilitiesCameraOptions({
        recording,
        streaming: idleStreaming(),
        videoSensors: [FIRST_VIDEO_SENSOR],
      }))
      const recorder = block()
      const saved = savedMapOf(recorder)
      const kept = Object.keys(saved).filter(key => !keys.includes(key))
      const off = block(false)
      const again = block()

      assert.deepEqual(keys.filter(key => saved[key] !== undefined), keys)
      assert.equal(off.initWithServices(saved), saved)
      assert.deepEqual(Object.keys(saved).filter(key => keys.includes(key)), [])
      assert.deepEqual(Object.keys(saved), kept)
      assert.equal(again.initWithServices(saved), saved)
      assert.deepEqual(keys.filter(key => saved[key] !== undefined), keys)

      for (const camera of [recorder, off, again]) {
        camera.handleControllerRemoved()
      }
    })

    it('creates a boolean sensor the saved map lacks and inserts it under its key, which the restored accessory then holds', () => {
      const saved = savedMapOf(new CameraController(legacyOptions({ sensors: undefined })))
      const camera = new CameraController(legacyOptions())

      assert.equal(camera.initWithServices(saved), saved)
      assert.equal(saved.motionService, camera.motionService)
      assert.equal(saved.occupancyService, camera.occupancyService)
      assert.equal(camera.motionService!.getCharacteristic(Characteristic.StatusActive).value, true)
      assert.ok(camera.recordingManagement!.recordingManagementService.linkedServices.includes(camera.motionService!))
      assert.ok(camera.recordingManagement!.recordingManagementService.linkedServices.includes(camera.occupancyService!))

      // A cached accessory whose camera ran with no sensors gains the sensors its camera creates at the restore.
      const first = new Accessory('Camera', uuid.generate('camera-characterization-created-sensor'))
      first.configureController(new CameraController(legacyOptions({ sensors: undefined })))
      const restored = Accessory.deserialize(Accessory.serialize(first))
      const sensing = new CameraController(legacyOptions())
      restored.configureController(sensing)

      assert.ok(restored.services.includes(sensing.motionService!))
      assert.ok(restored.services.includes(sensing.occupancyService!))
    })

    it('unlinks and deletes a saved sensor an external service replaces', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))
      const savedMotion = saved.motionService
      const external = new Service.MotionSensor('External', 'external')
      const camera = new CameraController(legacyOptions({
        sensors: { motion: external, occupancy: true },
      }))

      assert.equal(camera.initWithServices(saved), saved)
      assert.ok(!('motionService' in saved))
      assert.equal(camera.motionService, external)
      assert.ok(camera.recordingManagement!.recordingManagementService.linkedServices.includes(external))
      assert.ok(!camera.recordingManagement!.recordingManagementService.linkedServices.includes(savedMotion!))
    })

    it('deletes a saved sensor its option leaves out', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))
      const savedMotion = saved.motionService
      const savedOccupancy = saved.occupancyService
      const camera = new CameraController(legacyOptions({
        sensors: { motion: true },
      }))

      assert.equal(camera.initWithServices(saved), saved)
      assert.ok(!('occupancyService' in saved))
      assert.equal(saved.motionService, savedMotion)
      assert.equal(camera.motionService, savedMotion)
      assert.ok(!camera.recordingManagement!.recordingManagementService.linkedServices.includes(savedOccupancy!))
    })

    it('deletes a doorbell key on a camera and keeps a key it does not know', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))
      const other = new Service.Switch('Other', 'other')
      saved.doorbell = new Service.Doorbell('Doorbell', '')
      saved.someOtherKey = other

      assert.equal(new CameraController(legacyOptions()).initWithServices(saved), saved)
      assert.ok(!('doorbell' in saved))
      assert.equal(saved.someOtherKey, other)
    })
  })

  describe('doorbell restore', () => {
    it('adopts a saved doorbell and marks it primary', () => {
      const saved = savedMapOf(new DoorbellController(legacyOptions()))
      const savedDoorbell = saved.doorbell
      const doorbell = new DoorbellController(legacyOptions())

      assert.equal(doorbell.initWithServices(saved), undefined)
      assert.equal(saved.doorbell, savedDoorbell)
      assert.equal(savedDoorbell!.isPrimaryService, true)
      // @ts-expect-error: private access
      assert.equal(doorbell.recordingManagement!.eventTriggerOptions, 3)
    })

    it('creates and inserts a doorbell a camera map lacks', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))

      assert.equal(new DoorbellController(legacyOptions()).initWithServices(saved), saved)
      assert.ok(saved.doorbell instanceof Service.Doorbell)
    })

    it('deletes a saved doorbell an external service replaces', () => {
      const saved = savedMapOf(new DoorbellController(legacyOptions()))
      const external = new Service.Doorbell('External', 'external')
      const doorbell = new DoorbellController({
        ...legacyOptions(),
        externalDoorbellService: external,
      })

      assert.equal(doorbell.initWithServices(saved), saved)
      assert.ok(!('doorbell' in saved))
      assert.equal(external.isPrimaryService, true)
    })
  })

  describe('operating-mode gates', () => {
    it('refuses a stream\'s reads and writes while its active flag is off', async () => {
      const camera = configured()
      const stream = camera.streamManagements[0]
      const connection = buildMockConnection()
      answerPreparations()
      stream.selectedConfiguration = 'selected'
      await stream.service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest(buildSetupEndpointsTlv(), connection)
      stream.service.updateCharacteristic(Characteristic.Active, false)

      await assert.rejects(
        stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration).handleGetRequest(),
        (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
      )
      await assert.rejects(
        stream.service.getCharacteristic(Characteristic.SetupEndpoints).handleGetRequest(connection),
        (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
      )
      await assert.rejects(
        stream.service.getCharacteristic(Characteristic.SetupEndpoints).handleGetRequest(),
        (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
      )
      await assert.rejects(
        stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration).handleSetRequest('AAAA'),
        (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
      )
      await assert.rejects(
        stream.service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest('AAAA', {} as HAPConnection),
        (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
      )
    })

    it('refuses every stream\'s reads and writes while the camera is off, and answers its reads once the camera is back on', async () => {
      const camera = configured()
      const operatingMode = camera.recordingManagement!.operatingModeService

      for (const stream of camera.streamManagements) {
        const selected = stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)
        const setupEndpoints = stream.service.getCharacteristic(Characteristic.SetupEndpoints)
        stream.selectedConfiguration = 'selected'
        operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, false)

        await assert.rejects(selected.handleGetRequest(), (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
        await assert.rejects(setupEndpoints.handleGetRequest(), (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
        await assert.rejects(setupEndpoints.handleSetRequest('AAAA', {} as HAPConnection), (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

        operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, true)

        assert.equal(await selected.handleGetRequest(), 'selected')
        assert.equal(await setupEndpoints.handleGetRequest(), SETUP_ENDPOINTS_ERROR)
      }
    })

    it('releases a stream\'s held answer when the camera turns off: its writer is refused then and reads an error once the camera is back on', async () => {
      const camera = configured()
      const setupEndpoints = camera.streamManagements[0].service.getCharacteristic(Characteristic.SetupEndpoints)
      const operatingMode = camera.recordingManagement!.operatingModeService
      const connection = buildMockConnection()
      answerPreparations()
      await setupEndpoints.handleSetRequest(buildSetupEndpointsTlv(), connection)

      assert.equal(decodeSetupEndpointsResponse(await setupEndpoints.handleGetRequest(connection) as string).status, SetupEndpointsStatus.SUCCESS)

      operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, false)

      await assert.rejects(setupEndpoints.handleGetRequest(connection), (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

      operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, true)

      assert.equal(await setupEndpoints.handleGetRequest(connection), SETUP_ENDPOINTS_ERROR)
    })

    it('serves a stream and parses its write on a camera without recording', async () => {
      const camera = configured(legacyOptions({ recording: undefined }))
      const stream = camera.streamManagements[0]
      stream.selectedConfiguration = 'selected'

      assert.equal(await stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration).handleGetRequest(), 'selected')
      await assert.rejects(
        stream.service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest('AAAA', {} as HAPConnection),
        (reason: unknown) => reason === HAPStatus.INVALID_VALUE_IN_REQUEST,
      )
    })

    it('serves a snapshot while one stream of two is on', async () => {
      const camera = configured()
      camera.streamManagements[0].service.updateCharacteristic(Characteristic.Active, false)

      assert.notEqual(await camera.handleSnapshotRequest(100, 100, 'test'), undefined)
    })

    it('refuses a recording open in the order of its checks', async () => {
      const camera = configured()
      const recording = camera.recordingManagement!
      const connection = fakeConnection()

      // @ts-expect-error: private access
      recording.handleDataSendOpen(connection, 7, { ...OPEN_MESSAGE, target: 'accessory' })
      assert.deepEqual(connection.sendResponse.mock.calls.at(-1)?.arguments, [
        ...refusal(HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE),
      ])

      assert.deepEqual(openRecording(camera).mock.calls.at(-1)?.arguments, [
        ...refusal(HDSProtocolSpecificErrorReason.NOT_ALLOWED),
      ])

      recording.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(true)
      await settle()
      recording.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      assert.deepEqual(openRecording(camera).mock.calls.at(-1)?.arguments, [
        ...refusal(HDSProtocolSpecificErrorReason.NOT_ALLOWED),
      ])

      recording.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, true)
      const busy = {
        connection: { remoteAddress: 'other' },
        streamId: 2,
      }
      // @ts-expect-error: private access
      recording.recordingStreams.set(undefined, busy)
      assert.deepEqual(openRecording(camera).mock.calls.at(-1)?.arguments, [
        ...refusal(HDSProtocolSpecificErrorReason.BUSY),
      ])

      // @ts-expect-error: private access
      recording.recordingStreams.delete(undefined)
      assert.deepEqual(openRecording(camera).mock.calls.at(-1)?.arguments, [
        ...refusal(HDSProtocolSpecificErrorReason.INVALID_CONFIGURATION),
      ])
    })
  })

  describe('legacy snapshots', () => {
    const SLOW = '[test] The image snapshot handler for the given accessory is slow to respond! See https://homebridge.io/w/JtMGR for more info.'
    const SILENT = '[test] The image snapshot handler for the given accessory didn\'t respond at all! See https://homebridge.io/w/JtMGR for more info.'

    afterEach(() => {
      fakeTime.uninstall()
    })

    // A legacy camera whose streaming delegate answers each snapshot request as the row's handler does.
    function answering(handler: MockDelegate['handleSnapshotRequest']): CameraController {
      const delegate = new MockDelegate()

      mock.method(delegate, 'handleSnapshotRequest', handler)

      return configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
    }

    it('warns of a handler that never answers at 8 seconds and not before, and fails its snapshot as timed out at 25 seconds and not before, warning '
      + 'again', async () => {
      fakeTime.install({
        fake: ['setTimeout'],
      })

      const warn = mock.method(console, 'warn', () => undefined)
      const snapshot = answering(() => undefined).handleSnapshotRequest(100, 100, 'test')
      const outcomes: unknown[] = []

      snapshot.then(undefined, (status: unknown) => {
        outcomes.push(status)
      })

      await fakeTime.advanceAsync(7999)

      assert.equal(warn.mock.callCount(), 0)

      await fakeTime.advanceAsync(1)

      assert.deepEqual(callArguments(warn), [
        [SLOW],
      ])

      await fakeTime.advanceAsync(16999)

      assert.deepEqual(outcomes, [])

      await fakeTime.advanceAsync(1)

      assert.deepEqual(outcomes, [HAPStatus.OPERATION_TIMED_OUT])
      assert.deepEqual(callArguments(warn), [
        [SLOW],
        [SILENT],
      ])
    })

    it('fails a snapshot whose handler answers an empty picture with a communication failure, warning once', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const camera = answering((_request, callback) => callback(undefined, Buffer.alloc(0)))

      await assert.rejects(camera.handleSnapshotRequest(100, 100, 'test'), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      assert.deepEqual(callArguments(warn), [
        ['[test] Snapshot request handler provided empty image buffer!'],
      ])
    })

    it('answers a snapshot whose handler calls back a status with that status, and one whose handler calls back an error with a communication failure',
      async () => {
        await assert.rejects(
          answering((_request, callback) => callback(HAPStatus.RESOURCE_BUSY)).handleSnapshotRequest(100, 100, 'test'),
          (reason: unknown) => reason === HAPStatus.RESOURCE_BUSY,
        )
        await assert.rejects(
          answering((_request, callback) => callback(new Error('The camera has no picture.'))).handleSnapshotRequest(100, 100, 'test'),
          (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
        )
      })

    it('fails a snapshot at once whose async handler rejects before it answers, with the status its HapStatusError names or a communication failure and '
      + 'the warning of a handler that throws, clearing its bound\'s timers', async () => {
      fakeTime.install({
        fake: ['setTimeout'],
      })

      const warn = mock.method(console, 'warn', () => undefined)
      const error = mock.method(console, 'error', () => undefined)
      const busy = answering(async () => {
        throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
      })
      const failing = answering(rejectsWith('The camera has no picture.'))
      const timers = fakeTime.pending
      const outcomes: unknown[] = []

      for (const camera of [busy, failing]) {
        camera.handleSnapshotRequest(100, 100, 'test').then(undefined, (status: unknown) => {
          outcomes.push(status)
        })
      }

      await settle()

      assert.deepEqual(outcomes, [HAPStatus.RESOURCE_BUSY, HAPStatus.SERVICE_COMMUNICATION_FAILURE])
      assert.equal(fakeTime.pending, timers)

      const [refused, failed] = callArguments(warn).map(([line]) => line)

      assert.deepEqual(callArguments(warn), [
        [refused],
        [failed],
      ])
      assert.match(refused, /^\[test\] Unhandled error thrown inside snapshot request handler: HapStatusError: HAP Status Error: -70403\n/)
      assert.match(failed, /^\[test\] Unhandled error thrown inside snapshot request handler: Error: The camera has no picture\./)
      assert.equal(error.mock.callCount(), 0)
    })
  })

  describe('operating-mode side effects', () => {
    it('reports recording active to the delegate once per change', async () => {
      const delegate = new MockDelegate()
      const active = mock.method(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)

      characteristic.setValue(true)
      await settle()
      characteristic.setValue(true)
      await settle()

      assert.deepEqual(callArguments(active), [
        [true],
      ])
    })

    it('mirrors the camera state onto the sensors and closes a recording at a write that moves it, and at none that leaves it as it stands', () => {
      const camera = configured()
      const recording = camera.recordingManagement!
      const close = mock.fn()
      const stream = { close }
      // @ts-expect-error: private access
      recording.recordingStreams.set(undefined, stream)
      const statusActive = mock.fn()
      camera.motionService!.getCharacteristic(Characteristic.StatusActive).on(CharacteristicEventTypes.CHANGE, statusActive)

      recording.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      recording.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)

      assert.equal(camera.motionService!.getCharacteristic(Characteristic.StatusActive).value, false)
      assert.equal(camera.occupancyService!.getCharacteristic(Characteristic.StatusActive).value, false)
      assert.deepEqual(callArguments(close), [
        [HDSProtocolSpecificErrorReason.NOT_ALLOWED],
      ])
      assert.equal(statusActive.mock.callCount(), 1)
    })

    it('mirrors the camera state onto the sensors of a camera with the block that records nothing, at a change, a restore and a factory reset', () => {
      const camera = new CameraController(capabilitiesCameraOptions({
        recording: false,
        streaming: idleStreaming(),
        videoSensors: [FIRST_VIDEO_SENSOR],
      }))
      const global = camera.constructServices()[GlobalOperatingMode.SERVICE_KEY]!
      const states = (): unknown[] => [camera.motionService, camera.occupancyService].map(sensor => sensor!.getCharacteristic(Characteristic.StatusActive).value)
      const read: unknown[][] = []

      camera.configureServices()

      const stored = camera.serialize()!
      const restore = (homeKitCameraActive: boolean): void => camera.deserialize({
        ...stored,
        operatingMode: { ...stored.operatingMode!, homeKitCameraActive },
      })

      global.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      read.push(states())
      global.updateCharacteristic(Characteristic.HomeKitCameraActive, true)
      read.push(states())

      // A restore and a factory reset each write the state they leave, whether or not they move HomeKit Camera Active, which a sensor written out of step
      // by hand shows.
      camera.motionService!.updateCharacteristic(Characteristic.StatusActive, false)
      restore(true)
      read.push(states())
      restore(false)
      read.push(states())
      camera.handleFactoryReset()
      read.push(states())
      camera.motionService!.updateCharacteristic(Characteristic.StatusActive, false)
      camera.handleFactoryReset()
      read.push(states())

      assert.equal(camera.recordingManagement, undefined)
      assert.deepEqual(read, [
        [false, false],
        [true, true],
        [true, true],
        [false, false],
        [true, true],
        [true, true],
      ])

      camera.handleControllerRemoved()
    })

    it('reports a state change for each write of an operating-mode characteristic', () => {
      const camera = configured()
      const recording = camera.recordingManagement!
      const stateChange = mock.fn()
      camera.setupStateChangeDelegate(stateChange)

      recording.recordingManagementService.updateCharacteristic(Characteristic.Active, true)
      recording.recordingManagementService.updateCharacteristic(Characteristic.RecordingAudioActive, true)
      recording.operatingModeService.updateCharacteristic(Characteristic.EventSnapshotsActive, false)
      recording.operatingModeService.updateCharacteristic(Characteristic.PeriodicSnapshotsActive, false)
      recording.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      camera.streamManagements[0].service.updateCharacteristic(Characteristic.Active, false)

      assert.equal(stateChange.mock.callCount(), 6)
    })

    it('adds an active flag a saved stream service lacks', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))
      const stream = saved.streamManagement0!
      stream.removeCharacteristic(stream.getCharacteristic(Characteristic.Active))

      new CameraController(legacyOptions()).initWithServices(saved)

      assert.equal(stream.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)
    })
  })

  describe('persistence', () => {
    it('serializes every stream and the operating mode beside the recording state', () => {
      const state = configured().serialize()!

      assert.deepEqual(state.streamManagements, [
        { id: 0, active: true },
        { id: 1, active: true },
      ])

      const { hash } = state.recordingManagement!.configurationHash

      assert.deepEqual(state.recordingManagement, {
        configurationHash: { algorithm: 'sha256', hash },
        selectedConfiguration: undefined,
      })
      assert.equal(typeof hash, 'string')
      assert.deepEqual(state.operatingMode, {
        recordingActive: false,
        recordingAudioActive: false,
        eventSnapshotsActive: true,
        homeKitCameraActive: true,
        periodicSnapshotsActive: true,
      })
    })

    it('writes no operating mode for a camera without recording', () => {
      assert.equal(configured(legacyOptions({ recording: undefined })).serialize()!.operatingMode, undefined)
    })

    it('restores the operating-mode slice over the legacy fields', () => {
      const camera = configured()
      const operatingModeService = camera.recordingManagement!.operatingModeService
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        homeKitCameraActive: true,
        eventSnapshotsActive: true,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        homeKitCameraActive: false,
        eventSnapshotsActive: false,
      }

      camera.deserialize(state)

      assert.equal(operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).value, Characteristic.HomeKitCameraActive.OFF)
      assert.equal(operatingModeService.getCharacteristic(Characteristic.EventSnapshotsActive).value, 0)
    })

    it('tells the delegate the configuration before recording active when it restores the legacy layout', () => {
      const delegate = new MockDelegate()
      const calls = recordingCalls(delegate)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.deserialize({
        streamManagements: [],
        recordingManagement: {
          configurationHash: camera.serialize()!.recordingManagement!.configurationHash,
          selectedConfiguration: SELECTED_CONFIGURATION,
          recordingActive: true,
          recordingAudioActive: false,
          eventSnapshotsActive: true,
          homeKitCameraActive: true,
          periodicSnapshotsActive: true,
        },
      })

      assert.deepEqual(calls, [
        ['updateRecordingConfiguration', calls[0]?.[1]],
        ['updateRecordingActive', true],
      ])
      assert.partialDeepStrictEqual(calls[0][1], { prebufferLength: 4000 })
    })

    it('tells the delegate the configuration before recording active when it restores the operating-mode slice', () => {
      const delegate = new MockDelegate()
      const calls = recordingCalls(delegate)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.deserialize({
        streamManagements: [],
        recordingManagement: {
          configurationHash: camera.serialize()!.recordingManagement!.configurationHash,
          selectedConfiguration: SELECTED_CONFIGURATION,
        },
        operatingMode: {
          recordingActive: true,
          recordingAudioActive: false,
          eventSnapshotsActive: true,
          homeKitCameraActive: true,
          periodicSnapshotsActive: true,
        },
      })

      assert.deepEqual(calls, [
        ['updateRecordingConfiguration', calls[0]?.[1]],
        ['updateRecordingActive', true],
      ])
      assert.partialDeepStrictEqual(calls[0][1], { prebufferLength: 4000 })
    })

    it('turns recording off over an adopted active camera and tells the delegate the configuration alone when it restores the legacy layout', () => {
      const delegate = new MockDelegate()
      const configuration = mock.method(delegate, 'updateRecordingConfiguration')
      const active = mock.method(delegate, 'updateRecordingActive')
      const camera = adoptedActiveCamera(delegate)
      const state = legacyLayoutWithoutRecordingActive(camera)
      state.recordingManagement = {
        ...state.recordingManagement!,
        recordingActive: false,
      }

      camera.deserialize(state)

      assert.equal(configuration.mock.callCount(), 1)
      assert.equal(active.mock.callCount(), 0)
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.INACTIVE)
    })

    it('turns recording off over an adopted active camera and tells the delegate the configuration alone when it restores the operating-mode slice', () => {
      const delegate = new MockDelegate()
      const configuration = mock.method(delegate, 'updateRecordingConfiguration')
      const active = mock.method(delegate, 'updateRecordingActive')
      const camera = adoptedActiveCamera(delegate)
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        recordingActive: false,
      }

      camera.deserialize(state)

      assert.equal(configuration.mock.callCount(), 1)
      assert.equal(active.mock.callCount(), 0)
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.INACTIVE)
    })

    it('tells the delegate recording off after the configuration when it restores the legacy layout over a plugin update turning recording on', () => {
      const delegate = new MockDelegate()
      const calls = recordingCalls(delegate)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      camera.recordingManagement!.recordingManagementService.updateCharacteristic(Characteristic.Active, true)
      const state = legacyLayoutWithoutRecordingActive(camera)
      state.recordingManagement = {
        ...state.recordingManagement!,
        recordingActive: false,
      }

      camera.deserialize(state)

      assert.deepEqual(calls, [
        ['updateRecordingActive', true],
        ['updateRecordingConfiguration', calls[1]?.[1]],
        ['updateRecordingActive', false],
      ])
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.INACTIVE)
    })

    it('tells the delegate recording off after the configuration when it restores the operating-mode slice over a plugin update turning recording on', () => {
      const delegate = new MockDelegate()
      const calls = recordingCalls(delegate)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      camera.recordingManagement!.recordingManagementService.updateCharacteristic(Characteristic.Active, true)
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        recordingActive: false,
      }

      camera.deserialize(state)

      assert.deepEqual(calls, [
        ['updateRecordingActive', true],
        ['updateRecordingConfiguration', calls[1]?.[1]],
        ['updateRecordingActive', false],
      ])
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.INACTIVE)
    })

    it('tells the delegate recording active once when it restores the operating-mode slice over a plugin update turning recording on', () => {
      const delegate = new MockDelegate()
      const configuration = mock.method(delegate, 'updateRecordingConfiguration')
      const active = mock.method(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      camera.recordingManagement!.recordingManagementService.updateCharacteristic(Characteristic.Active, true)
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }

      camera.deserialize(state)

      assert.equal(configuration.mock.callCount(), 1)
      assert.deepEqual(callArguments(active), [
        [true],
      ])
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)
    })

    it('tells the delegate recording active past a configuration replay that throws, and logs the throw, when it restores the operating-mode slice', () => {
      const delegate = new MockDelegate()
      mock.method(delegate, 'updateRecordingConfiguration', () => {
        throw new Error('The delegate failed to configure.')
      })
      const active = mock.method(delegate, 'updateRecordingActive')
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        recordingActive: true,
      }

      camera.deserialize(state)

      assert.deepEqual(callArguments(active), [
        [true],
      ])

      const line = onlyArgument(error)
      assert.ok(line.includes('Failed to properly initialize CameraRecordingDelegate from persistent storage: Error: The delegate failed to configure.'))
    })

    it('logs a delegate that throws at the report and keeps the restore when it restores the operating-mode slice', () => {
      const delegate = new MockDelegate()
      const active = mock.method(delegate, 'updateRecordingActive', () => {
        throw new Error('The delegate failed to update recording active.')
      })
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        recordingActive: true,
      }

      camera.deserialize(state)

      assert.equal(active.mock.callCount(), 1)

      const line = onlyArgument(error)
      assert.ok(line.includes('CameraRecordingDelegate failed to update state after a restore: Error: The delegate failed to update recording active.'))
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)
    })

    it('tells the delegate the configuration alone for a legacy layout without recording active, and recording active at the first recording', async () => {
      const delegate = new MockDelegate()
      const calls = recordingCalls(delegate)
      const camera = adoptedActiveCamera(delegate)

      camera.deserialize(legacyLayoutWithoutRecordingActive(camera))

      assert.deepEqual(calls, [
        ['updateRecordingConfiguration', calls[0]?.[1]],
      ])
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)

      await recordAndAcknowledge(camera)

      assert.deepEqual(calls, [
        ['updateRecordingConfiguration', calls[0]?.[1]],
        ['updateRecordingActive', true],
        ['handleRecordingStreamRequest', OPEN_MESSAGE.streamId, calls[2]?.[2]],
      ])
    })

    it('reports no recording state for a legacy layout without recording active over a camera with recording off', () => {
      const delegate = new MockDelegate()
      const configuration = mock.method(delegate, 'updateRecordingConfiguration')
      const active = mock.method(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.deserialize(legacyLayoutWithoutRecordingActive(camera))

      assert.equal(configuration.mock.callCount(), 1)
      assert.equal(active.mock.callCount(), 0)
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.INACTIVE)
    })

    it('restores every other operating-mode field and mirrors the camera state onto the sensors from a legacy layout without recording active', () => {
      const camera = configured()
      const recording = camera.recordingManagement!
      const state = legacyLayoutWithoutRecordingActive(camera)
      state.recordingManagement = {
        ...state.recordingManagement!,
        recordingAudioActive: true,
        eventSnapshotsActive: false,
        homeKitCameraActive: false,
        periodicSnapshotsActive: false,
      }

      camera.deserialize(state)

      assert.equal(recording.recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive).value, Characteristic.RecordingAudioActive.ENABLE)
      assert.equal(recording.operatingModeService.getCharacteristic(Characteristic.EventSnapshotsActive).value, Characteristic.EventSnapshotsActive.DISABLE)
      assert.equal(recording.operatingModeService.getCharacteristic(Characteristic.PeriodicSnapshotsActive).value, Characteristic.PeriodicSnapshotsActive.DISABLE)
      assert.equal(recording.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).value, Characteristic.HomeKitCameraActive.OFF)
      assert.equal(camera.motionService!.getCharacteristic(Characteristic.StatusActive).value, false)
      assert.equal(camera.occupancyService!.getCharacteristic(Characteristic.StatusActive).value, false)
    })

    it('restores the camera off beside every other field at its default and mirrors it onto the sensors from a legacy layout without recording active', () => {
      const camera = configured()
      const recording = camera.recordingManagement!
      const state = legacyLayoutWithoutRecordingActive(camera)
      state.recordingManagement = {
        ...state.recordingManagement!,
        homeKitCameraActive: false,
      }

      camera.deserialize(state)

      assert.equal(recording.recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive).value, Characteristic.RecordingAudioActive.DISABLE)
      assert.equal(recording.operatingModeService.getCharacteristic(Characteristic.EventSnapshotsActive).value, Characteristic.EventSnapshotsActive.ENABLE)
      assert.equal(recording.operatingModeService.getCharacteristic(Characteristic.PeriodicSnapshotsActive).value, Characteristic.PeriodicSnapshotsActive.ENABLE)
      assert.equal(recording.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).value, Characteristic.HomeKitCameraActive.OFF)
      assert.equal(camera.motionService!.getCharacteristic(Characteristic.StatusActive).value, false)
      assert.equal(camera.occupancyService!.getCharacteristic(Characteristic.StatusActive).value, false)
    })

    it('fires a change for every value a restore writes, unchanged values included', () => {
      const camera = configured()
      const homeKitCameraActive = mock.fn()
      const statusActive = mock.fn()
      camera.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).on(CharacteristicEventTypes.CHANGE, homeKitCameraActive)
      camera.motionService!.getCharacteristic(Characteristic.StatusActive).on(CharacteristicEventTypes.CHANGE, statusActive)

      camera.deserialize(camera.serialize()!)

      assert.equal(homeKitCameraActive.mock.callCount(), 1)
      assert.equal(statusActive.mock.callCount(), 1)
    })

    it('forces every stream on when saved recording state meets a camera without recording', () => {
      const recordingCamera = configured()
      for (const stream of recordingCamera.streamManagements) {
        stream.service.updateCharacteristic(Characteristic.Active, false)
      }
      const camera = configured(legacyOptions({ recording: undefined }))
      const stateChange = mock.fn()
      camera.setupStateChangeDelegate(stateChange)

      camera.deserialize(recordingCamera.serialize()!)

      for (const stream of camera.streamManagements) {
        assert.equal(stream.service.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)
      }
      assert.ok(stateChange.mock.callCount() > 0)
    })

    it('drops the saves a camera restore requests and saves its layout at the next change', () => {
      const accessory = new Accessory('Camera', uuid.generate('camera-characterization-restore-guard'))
      const storage = new ControllerStorage(accessory)
      const controller = configured()
      storage.trackController(controller)
      const record = {
        streamManagements: [
          { id: 0, active: false },
          { id: 1, active: true },
        ],
        recordingManagement: {
          configurationHash: { algorithm: 'sha256', hash: 'stale' },
          recordingActive: false,
          recordingAudioActive: true,
          eventSnapshotsActive: false,
          homeKitCameraActive: false,
          periodicSnapshotsActive: true,
        },
      }

      // @ts-expect-error: private access
      storage.init([
        {
          type: 'camera',
          controllerData: { data: record },
        },
      ])

      // @ts-expect-error: private access
      assert.deepEqual(storage.controllerData.camera.data, record)

      controller.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.EventSnapshotsActive, true)

      // @ts-expect-error: private access
      assert.deepEqual(storage.controllerData.camera.data, controller.serialize())
      // @ts-expect-error: private access
      assert.deepEqual(storage.controllerData.camera.data.operatingMode, {
        recordingActive: false,
        recordingAudioActive: true,
        eventSnapshotsActive: true,
        homeKitCameraActive: false,
        periodicSnapshotsActive: true,
      })
      // @ts-expect-error: private access
      const { recordingManagement } = storage.controllerData.camera.data
      const { hash } = recordingManagement.configurationHash

      assert.deepEqual(recordingManagement, {
        configurationHash: { algorithm: 'sha256', hash },
        selectedConfiguration: undefined,
      })
      assert.equal(typeof hash, 'string')
    })

    // The state a camera switched off with a recording configuration selected stores.
    function storedState(): CameraControllerState {
      const state = configured().serialize()!

      return {
        ...state,
        operatingMode: { ...state.operatingMode!, homeKitCameraActive: false },
        recordingManagement: { ...state.recordingManagement!, selectedConfiguration: SELECTED_CONFIGURATION },
      }
    }

    // What a camera stores once its accessory's storage has restored the given state over it, as the disk holds that state, and the warnings the restore printed.
    function restoredOver(data: unknown): { state: CameraControllerState, warnings: unknown[][] } {
      const warn = mock.method(console, 'warn', () => undefined)
      const storage = new ControllerStorage(new Accessory('Camera', uuid.generate('camera-characterization-partial')))
      const camera = configured()
      storage.trackController(camera)

      // @ts-expect-error: private access
      storage.init([
        {
          type: 'camera',
          controllerData: {
            data: JSON.parse(JSON.stringify(data)),
          },
        },
      ])

      return {
        state: camera.serialize()!,
        warnings: callArguments(warn),
      }
    }

    for (const { label, streamManagements, active } of [
      {
        label: 'absent',
        streamManagements: undefined,
        active: [true, true],
      },
      {
        label: 'null',
        streamManagements: null,
        active: [true, true],
      },
      {
        label: 'an object',
        streamManagements: {
          1: { id: 1, active: false },
        },
        active: [true, true],
      },
      {
        label: 'a null entry beside a whole one',
        streamManagements: [
          null,
          { id: 1, active: false },
        ],
        active: [true, false],
      },
    ]) {
      it(`restores the operating mode and the selected configuration of a stored state whose stream managements are ${label}`, () => {
        const { state, warnings } = restoredOver({
          ...storedState(),
          streamManagements,
        })

        assert.deepEqual(warnings, [])
        assert.equal(state.operatingMode!.homeKitCameraActive, false)
        assert.equal(state.recordingManagement!.selectedConfiguration, SELECTED_CONFIGURATION)
        assert.deepEqual(state.streamManagements.map(stream => stream.active), active)
      })
    }

    for (const { label, change } of [
      {
        label: 'is absent',
        change: () => undefined,
      },
      {
        label: 'is null',
        change: () => null,
      },
      {
        label: 'names an unknown algorithm',
        change: (hash: string) => ({ algorithm: 'unknown', hash }),
      },
      {
        label: 'names a number as its algorithm',
        change: (hash: string) => ({ algorithm: 256, hash }),
      },
      {
        label: 'holds a number as its hash',
        change: () => ({ algorithm: 'sha256', hash: 256 }),
      },
    ]) {
      it(`restores the operating mode and drops the selected configuration of a stored state whose configuration hash ${label}`, () => {
        const stored = storedState()
        const { state, warnings } = restoredOver({
          ...stored,
          recordingManagement: {
            ...stored.recordingManagement!,
            configurationHash: change(stored.recordingManagement!.configurationHash.hash),
          },
        })

        assert.deepEqual(warnings, [])
        assert.equal(state.operatingMode!.homeKitCameraActive, false)
        assert.equal(state.recordingManagement!.selectedConfiguration, undefined)
      })
    }

    // A write of this text is refused as one that is not canonical base64, and a restore reads it as it was stored.
    it('restores a stored selected configuration in base64 without its padding, its recording left on', () => {
      const configuration = mock.method(MockDelegate.prototype, 'updateRecordingConfiguration')
      const selectedConfiguration = SELECTED_CONFIGURATION.replace(/=+$/, '')
      const stored = storedState()
      const { state, warnings } = restoredOver({
        ...stored,
        operatingMode: { ...stored.operatingMode!, recordingActive: true },
        recordingManagement: { ...stored.recordingManagement!, selectedConfiguration },
      })

      assert.deepEqual(warnings, [])
      assert.equal(state.operatingMode!.recordingActive, true)
      assert.equal(state.recordingManagement!.selectedConfiguration, selectedConfiguration)

      assert.partialDeepStrictEqual(onlyArgument(configuration), { prebufferLength: 4000 })
    })
  })

  describe('reset and unpair', () => {
    it('turns recording off for a restart and the recording gate after a factory reset', async () => {
      const delegate = new MockDelegate()
      const active = mock.method(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)

      characteristic.setValue(true)
      await settle()
      camera.handleFactoryReset()

      assert.equal(characteristic.value, Characteristic.Active.INACTIVE)
      assert.equal(restartedRecordingActive(camera), Characteristic.Active.INACTIVE)
      assert.deepEqual(openRecording(camera).mock.calls.at(-1)?.arguments, [
        ...refusal(HDSProtocolSpecificErrorReason.NOT_ALLOWED),
      ])

      characteristic.setValue(true)
      await settle()

      assert.deepEqual(callArguments(active), [
        [true],
        [false],
        [true],
      ])
    })

    it('fires a change for every value a factory reset writes, unchanged values included', () => {
      const camera = configured()
      const homeKitCameraActive = mock.fn()
      const motionStatus = mock.fn()
      const occupancyStatus = mock.fn()
      camera.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).on(CharacteristicEventTypes.CHANGE, homeKitCameraActive)
      camera.motionService!.getCharacteristic(Characteristic.StatusActive).on(CharacteristicEventTypes.CHANGE, motionStatus)
      camera.occupancyService!.getCharacteristic(Characteristic.StatusActive).on(CharacteristicEventTypes.CHANGE, occupancyStatus)

      camera.handleFactoryReset()

      assert.equal(homeKitCameraActive.mock.callCount(), 1)
      assert.equal(motionStatus.mock.callCount(), 1)
      assert.equal(occupancyStatus.mock.callCount(), 1)
    })

    it('turns recording on for a restart, the recording gate and the delegate after a plugin update', () => {
      const delegate = new MockDelegate()
      const active = mock.method(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.recordingManagement!.recordingManagementService.updateCharacteristic(Characteristic.Active, true)

      assert.equal(restartedRecordingActive(camera), Characteristic.Active.ACTIVE)
      assert.deepEqual(openRecording(camera).mock.calls.at(-1)?.arguments, [
        ...refusal(HDSProtocolSpecificErrorReason.INVALID_CONFIGURATION),
      ])
      assert.deepEqual(callArguments(active), [
        [true],
      ])
    })

    it('reads recording on for a restart and the recording gate when it adopts an active recording service', () => {
      const delegate = new MockDelegate()
      const active = mock.method(delegate, 'updateRecordingActive')
      const camera = adoptedActiveCamera(delegate)

      assert.equal(restartedRecordingActive(camera), Characteristic.Active.ACTIVE)
      assert.deepEqual(openRecording(camera).mock.calls.at(-1)?.arguments, [
        ...refusal(HDSProtocolSpecificErrorReason.INVALID_CONFIGURATION),
      ])
      assert.equal(active.mock.callCount(), 0)
    })

    it('tells the delegate recording active once at the first recording when it adopts an active recording service', async () => {
      const delegate = new MockDelegate()
      const calls = recordingCalls(delegate)
      const camera = adoptedActiveCamera(delegate)
      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      await settle()

      await recordAndAcknowledge(camera)
      await recordAndAcknowledge(camera)

      assert.deepEqual(calls, [
        ['updateRecordingConfiguration', calls[0]?.[1]],
        ['updateRecordingActive', true],
        ['handleRecordingStreamRequest', OPEN_MESSAGE.streamId, calls[2]?.[2]],
        ['handleRecordingStreamRequest', OPEN_MESSAGE.streamId, calls[3]?.[2]],
      ])
    })

    it('tells a throwing delegate recording active once, logs its throw and lets each recording through', async () => {
      const delegate = new MockDelegate()
      const active = mock.method(delegate, 'updateRecordingActive', () => {
        throw new Error('The delegate failed to update recording active.')
      })
      const request = mock.method(delegate, 'handleRecordingStreamRequest')
      const error = mock.method(console, 'error', () => undefined)
      const camera = adoptedActiveCamera(delegate)
      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      await settle()

      await recordAndAcknowledge(camera)
      await recordAndAcknowledge(camera)

      assert.equal(active.mock.callCount(), 1)
      assert.equal(request.mock.callCount(), 2)

      const line = onlyArgument(error)
      assert.ok(line.includes('CameraRecordingDelegate failed to update state before a recording request: Error: The delegate failed to update recording active.'))
    })

    it('resets the operating mode and purges the record when the last pairing goes', () => {
      const accessory = new Accessory('Camera', uuid.generate('camera-characterization-unpair'))
      const camera = new CameraController(legacyOptions())
      accessory.configureController(camera)
      const operatingMode = camera.recordingManagement!.operatingModeService

      operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      operatingMode.updateCharacteristic(Characteristic.EventSnapshotsActive, false)
      // @ts-expect-error: private access
      accessory.handleAccessoryUnpairedForControllers()

      assert.equal(operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive).value, Characteristic.HomeKitCameraActive.ON)
      assert.equal(operatingMode.getCharacteristic(Characteristic.EventSnapshotsActive).value, 1)
      assert.equal(camera.motionService!.getCharacteristic(Characteristic.StatusActive).value, true)
      // @ts-expect-error: private access
      assert.equal(accessory.controllerStorage.controllerData.camera, undefined)
    })

    it('leaves no listener of a stream the camera removed, a read of its selected configuration reaching the characteristic alone', async () => {
      const accessory = new Accessory('Camera', uuid.generate('camera-characterization-removed-stream'))
      const camera = new CameraController(legacyOptions())
      accessory.configureController(camera)
      const stream = camera.streamManagements[0]
      const selected = stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)

      accessory.removeController(camera)
      stream.selectedConfiguration = 'selected'

      const { value } = selected

      assert.equal(await selected.handleGetRequest(), value)
      assert.notEqual(selected.value, 'selected')
      assert.deepEqual([CharacteristicEventTypes.GET, CharacteristicEventTypes.SET].map(event => selected.listenerCount(event)), [0, 0])
    })

    it('keeps the record purged while a removed camera resets', () => {
      const accessory = new Accessory('Camera', uuid.generate('camera-characterization-removed-record'))
      const camera = new CameraController(legacyOptions())
      accessory.configureController(camera)

      camera.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.EventSnapshotsActive, false)
      // @ts-expect-error: private access
      assert.notEqual(accessory.controllerStorage.controllerData.camera, undefined)

      accessory.removeController(camera)

      // @ts-expect-error: private access
      assert.equal(accessory.controllerStorage.controllerData.camera, undefined)
    })

    it('resets and saves a camera whose stored state fails to restore', () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const accessory = new Accessory('Camera', uuid.generate('camera-characterization-unreadable'))
      const storage = new ControllerStorage(accessory)
      const controller = configured()
      controller.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      storage.trackController(controller)

      // @ts-expect-error: private access
      storage.init([
        {
          type: 'camera',
          controllerData: { data: null },
        },
      ])

      assert.equal(warn.mock.callCount(), 1)
      assert.equal(
        controller.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).value,
        Characteristic.HomeKitCameraActive.ON,
      )
      // @ts-expect-error: private access
      assert.deepEqual(storage.controllerData.camera.data, controller.serialize())
    })

    it('comes back with recording when the same instance is configured again', () => {
      const camera = new CameraController(legacyOptions())
      const first = new Accessory('First', uuid.generate('camera-characterization-first'))
      first.configureController(camera)
      first.removeController(camera)
      const second = new Accessory('Second', uuid.generate('camera-characterization-second'))

      second.configureController(camera)

      assert.notEqual(camera.recordingManagement, undefined)
      assert.equal(camera.streamManagements.length, 2)
      assert.notEqual(camera.serialize()!.operatingMode, undefined)
    })

    it('builds a new motion sensor when the same instance is configured again, holding none between its removal and the second configure', () => {
      const camera = new CameraController(legacyOptions())
      const first = new Accessory('First', uuid.generate('camera-characterization-first'))
      first.configureController(camera)
      const sensor = camera.motionService

      first.removeController(camera)

      assert.equal(camera.motionService, undefined)

      const second = new Accessory('Second', uuid.generate('camera-characterization-second'))
      second.configureController(camera)

      assert.notEqual(sensor, undefined)
      assert.notEqual(camera.motionService, undefined)
      assert.notEqual(camera.motionService, sensor)
    })

    it('fires a change on Mute at each call of the plugin\'s setter and no mute event, and leaves Mute muted at a factory reset that unmutes the field, on a '
      + 'camera without the block', () => {
      const camera = new CameraController(legacyOptions())
      const map = camera.constructServices()
      const heard: string[] = []

      camera.configureServices()

      const mute = map.microphone!.getCharacteristic(Characteristic.Mute)

      mute.on(CharacteristicEventTypes.CHANGE, ({ newValue }: { newValue: unknown }) => heard.push(`change ${String(newValue)}`))
      camera.on('microphone-change', muted => heard.push(`microphone-change ${muted}`))

      camera.setMicrophoneMuted(true)
      camera.setMicrophoneMuted(true)
      camera.handleFactoryReset()

      assert.deepEqual(heard, [
        'change true',
        'change true',
      ])
      assert.equal(mute.value, true)
      // @ts-expect-error: private access
      assert.equal(camera.microphoneMuted, false)
    })
  })

  describe('delegate failures', () => {
    // The listener collects each rejection no handler takes during a row, any of which would end a Homebridge process.
    const unhandled: unknown[] = []
    const collect = (reason: unknown): void => {
      unhandled.push(reason)
    }

    beforeEach(() => {
      unhandled.length = 0
      process.on('unhandledRejection', collect)
    })

    afterEach(() => {
      process.off('unhandledRejection', collect)
    })

    it('logs a delegate that rejects at a write of Active and keeps the write', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingActive = rejectsWith('The delegate failed to update recording active.')
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)

      characteristic.setValue(true)
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(error)
      assert.ok(line.includes('CameraRecordingDelegate failed to update state at a write of Active: Error: The delegate failed to update recording active.'))
      assert.equal(characteristic.value, Characteristic.Active.ACTIVE)
    })

    it('logs a delegate that rejects without a reason at a write of Active and keeps the write', async () => {
      const delegate = new MockDelegate()
      // eslint-disable-next-line prefer-promise-reject-errors -- a plugin rejecting with no reason
      delegate.updateRecordingActive = () => Promise.reject()
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)

      characteristic.setValue(true)
      await settle()

      assert.deepEqual(unhandled, [])
      assert.deepEqual(callArguments(error), [
        ['CameraRecordingDelegate failed to update state at a write of Active: undefined'],
      ])
      assert.equal(characteristic.value, Characteristic.Active.ACTIVE)
    })

    it('answers a write of Active whose delegate throws with a communication failure and stores a retry that reaches the delegate', async () => {
      const delegate = new MockDelegate()
      const active = mock.method(delegate, 'updateRecordingActive')
      active.mock.mockImplementationOnce(() => {
        throw new Error('The delegate failed to update recording active.')
      })
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)

      await assert.rejects(characteristic.handleSetRequest(Characteristic.Active.ACTIVE), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(characteristic.value, Characteristic.Active.INACTIVE)

      assert.equal(await characteristic.handleSetRequest(Characteristic.Active.ACTIVE), undefined)
      await settle()

      assert.deepEqual(unhandled, [])
      assert.deepEqual(callArguments(error), [])
      assert.deepEqual(callArguments(active), [
        [true],
        [true],
      ])
      assert.equal(characteristic.value, Characteristic.Active.ACTIVE)
    })

    it('answers a write turning Active off whose delegate throws with a communication failure and stores a retry that reaches the delegate', async () => {
      const delegate = new MockDelegate()
      const active = mock.method(delegate, 'updateRecordingActive')
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)
      await characteristic.handleSetRequest(Characteristic.Active.ACTIVE)
      active.mock.mockImplementationOnce(() => {
        throw new Error('The delegate failed to update recording active.')
      })

      await assert.rejects(characteristic.handleSetRequest(Characteristic.Active.INACTIVE), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(characteristic.value, Characteristic.Active.ACTIVE)

      assert.equal(await characteristic.handleSetRequest(Characteristic.Active.INACTIVE), undefined)
      await settle()

      assert.deepEqual(unhandled, [])
      assert.deepEqual(callArguments(error), [])
      assert.deepEqual(callArguments(active), [
        [true],
        [false],
        [false],
      ])
      assert.equal(characteristic.value, Characteristic.Active.INACTIVE)
    })

    it('tells a delegate that writes Active from inside its call at a write of Active once', async () => {
      const delegate = new MockDelegate()
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const service = camera.recordingManagement!.recordingManagementService
      const active = mock.method(delegate, 'updateRecordingActive', () => {
        service.updateCharacteristic(Characteristic.Active, true)
      })

      assert.equal(await service.getCharacteristic(Characteristic.Active).handleSetRequest(Characteristic.Active.ACTIVE), undefined)
      await settle()

      assert.deepEqual(unhandled, [])
      assert.deepEqual(callArguments(active), [
        [true],
      ])
    })

    it('logs a delegate that rejects at a plugin update of Active and keeps the update', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingActive = rejectsWith('The delegate failed to update recording active.')
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)

      camera.recordingManagement!.recordingManagementService.updateCharacteristic(Characteristic.Active, true)
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(error)
      assert.ok(line.includes('CameraRecordingDelegate failed to update state after an update of Active: Error: The delegate failed to update recording active.'))
      assert.equal(characteristic.value, Characteristic.Active.ACTIVE)
    })

    it('logs a delegate that rejects before the first recording request and lets the recording through', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingActive = rejectsWith('The delegate failed to update recording active.')
      const request = mock.method(delegate, 'handleRecordingStreamRequest')
      const error = mock.method(console, 'error', () => undefined)
      const camera = adoptedActiveCamera(delegate)
      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      await settle()

      await recordAndAcknowledge(camera)
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(error)
      assert.ok(line.includes('CameraRecordingDelegate failed to update state before a recording request: Error: The delegate failed to update recording active.'))
      assert.equal(request.mock.callCount(), 1)
    })

    it('logs a delegate that rejects at the report of a restore and keeps the restore', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingActive = rejectsWith('The delegate failed to update recording active.')
      const configuration = mock.method(delegate, 'updateRecordingConfiguration')
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        recordingActive: true,
      }

      camera.deserialize(state)
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(error)
      assert.ok(line.includes('CameraRecordingDelegate failed to update state after a restore: Error: The delegate failed to update recording active.'))
      assert.equal(configuration.mock.callCount(), 1)
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)
    })

    it('logs a delegate that rejects at a write of the selected configuration and saves the configuration', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingConfiguration = rejectsWith('The delegate failed to configure.')
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const stateChange = mock.fn()
      camera.setupStateChangeDelegate(stateChange)

      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(error)
      assert.ok(line.includes(
        'CameraRecordingDelegate failed to update state at a write of the selected recording configuration: Error: The delegate failed to configure.',
      ))
      assert.equal(stateChange.mock.callCount(), 1)
      assert.equal(camera.serialize()!.recordingManagement!.selectedConfiguration, SELECTED_CONFIGURATION)
    })

    it('answers a write of the selected configuration whose delegate throws with a communication failure and saves a retry that reaches the delegate', async () => {
      const delegate = new MockDelegate()
      const configure = mock.method(delegate, 'updateRecordingConfiguration')
      configure.mock.mockImplementationOnce(() => {
        throw new Error('The delegate failed to configure.')
      })
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration)
      const stateChange = mock.fn()
      camera.setupStateChangeDelegate(stateChange)

      await assert.rejects(characteristic.handleSetRequest(SELECTED_CONFIGURATION), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(stateChange.mock.callCount(), 0)
      assert.equal(camera.serialize()!.recordingManagement!.selectedConfiguration, undefined)

      assert.equal(await characteristic.handleSetRequest(SELECTED_CONFIGURATION), undefined)
      await settle()

      assert.deepEqual(unhandled, [])
      assert.deepEqual(callArguments(error), [])
      assert.equal(configure.mock.callCount(), 2)
      assert.equal(stateChange.mock.callCount(), 1)
      assert.equal(camera.serialize()!.recordingManagement!.selectedConfiguration, SELECTED_CONFIGURATION)
    })

    it('tells a delegate that writes the selected configuration from inside its call at a write of it once', async () => {
      const delegate = new MockDelegate()
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const service = camera.recordingManagement!.recordingManagementService
      const configure = mock.method(delegate, 'updateRecordingConfiguration', () => {
        service.setCharacteristic(Characteristic.SelectedCameraRecordingConfiguration, SELECTED_CONFIGURATION)
      })

      assert.equal(await service.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).handleSetRequest(SELECTED_CONFIGURATION), undefined)
      await settle()

      assert.deepEqual(unhandled, [])
      assert.equal(configure.mock.callCount(), 1)
    })

    it('logs a delegate that rejects at the configuration replay of a restore and reports recording active', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingConfiguration = rejectsWith('The delegate failed to configure.')
      const active = mock.method(delegate, 'updateRecordingActive')
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        recordingActive: true,
      }

      camera.deserialize(state)
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(error)
      assert.ok(line.includes('Failed to properly initialize CameraRecordingDelegate from persistent storage: Error: The delegate failed to configure.'))
      assert.deepEqual(callArguments(active), [
        [true],
      ])
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)
    })

    it('logs a delegate that rejects at the recording report of a factory reset and completes the reset', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingActive = rejectsWith('The delegate failed to update recording active.')
      const configuration = mock.method(delegate, 'updateRecordingConfiguration')
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.handleFactoryReset()
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(error)
      assert.ok(line.includes('CameraRecordingDelegate failed to update state after handleFactoryReset: Error: The delegate failed to update recording active.'))
      assert.deepEqual(callArguments(configuration), [
        [undefined],
      ])
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.INACTIVE)
    })

    it('logs a delegate that rejects at the configuration report of a factory reset and completes the reset', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingConfiguration = rejectsWith('The delegate failed to configure.')
      const active = mock.method(delegate, 'updateRecordingActive')
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.handleFactoryReset()
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(error)
      assert.ok(line.includes('CameraRecordingDelegate failed to update state after handleFactoryReset: Error: The delegate failed to configure.'))
      assert.deepEqual(callArguments(active), [
        [false],
      ])
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.INACTIVE)
    })

    it('logs a delegate that throws a symbol at the recording report of a factory reset and completes the reset', () => {
      const delegate = new MockDelegate()
      mock.method(delegate, 'updateRecordingActive', () => {
        throw Symbol('The delegate failed to update recording active.')
      })
      const configuration = mock.method(delegate, 'updateRecordingConfiguration')
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.handleFactoryReset()

      assert.deepEqual(callArguments(error), [
        ['CameraRecordingDelegate failed to update state after handleFactoryReset: Symbol(The delegate failed to update recording active.)'],
      ])
      assert.deepEqual(callArguments(configuration), [
        [undefined],
      ])
      assert.equal(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.INACTIVE)
    })

    it('logs a recording request that throws without an error and frees the camera for the next', async () => {
      const delegate = new MockDelegate()
      delegate.handleRecordingStreamRequest = () => {
        // eslint-disable-next-line no-throw-literal -- a plugin throwing something that is not an Error
        throw undefined
      }
      const error = mock.method(console, 'error', () => undefined)
      const camera = adoptedActiveCamera(delegate)
      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      await settle()
      const connection = {
        remoteAddress: 'test',
        on: mock.fn(),
        removeListener: mock.fn(),
        addProtocolHandler: mock.fn(() => true),
        removeProtocolHandler: mock.fn(),
        sendResponse: mock.fn(),
        sendEvent: mock.fn(() => true),
        isConsideredClosed: () => false,
      }

      // @ts-expect-error: private access
      camera.recordingManagement!.handleDataSendOpen(connection, 7, OPEN_MESSAGE)
      await settle()

      assert.deepEqual(unhandled, [])
      assert.deepEqual(callArguments(error), [
        ['[HDS test] Encountered unexpected error for recording stream 1: undefined'],
      ])
      // @ts-expect-error: private access
      assert.equal(camera.recordingManagement!.recordingStreams.size, 0)
    })

    it('logs a delegate that rejects when the hub acknowledges a recording and frees the camera for the next', async () => {
      const delegate = Object.assign(new MockDelegate(), {
        acknowledgeStream: rejectsWith('The delegate failed to acknowledge the recording.'),
      })
      const error = mock.method(console, 'error', () => undefined)
      const camera = adoptedActiveCamera(delegate)
      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      await settle()

      await recordAndAcknowledge(camera)
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(error)
      assert.ok(line.includes('[HDS test] CameraRecordingDelegate failed to handle closing the stream 1: Error: The delegate failed to acknowledge the recording.'))
      // @ts-expect-error: private access
      assert.equal(camera.recordingManagement!.recordingStreams.size, 0)
    })

    it('logs a delegate that rejects after it answers a snapshot request and keeps the answer', async () => {
      const delegate = new MockDelegate()
      delegate.handleSnapshotRequest = async (_request, callback) => {
        callback(undefined, MOCK_IMAGE)
        throw new Error('The delegate failed to publish the snapshot.')
      }
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      assert.equal(await camera.handleSnapshotRequest(100, 100, 'test'), MOCK_IMAGE)
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(error)
      assert.ok(line.includes('[test] Unhandled error thrown inside snapshot request handler: Error: The delegate failed to publish the snapshot.'))
    })

    it('answers a snapshot request whose delegate throws with a communication failure', async () => {
      const delegate = new MockDelegate()
      mock.method(delegate, 'handleSnapshotRequest', () => {
        throw new Error('The delegate failed to take a snapshot.')
      })
      const warn = mock.method(console, 'warn', () => undefined)
      const error = mock.method(console, 'error', () => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      await assert.rejects(camera.handleSnapshotRequest(100, 100, 'test'), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(warn)
      assert.ok(line.includes('[test] Unhandled error thrown inside snapshot request handler: Error: The delegate failed to take a snapshot.'))
      assert.deepEqual(callArguments(error), [])
    })

    it('answers and logs a delegate that rejects at a stream preparation', async () => {
      const delegate = new MockDelegate()
      delegate.prepareStream = rejectsWith('The delegate failed to prepare the stream.')
      const error = mock.method(console, 'error', () => undefined)
      const stream = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate)).streamManagements[0]
      const callback = mock.fn()

      // @ts-expect-error: private access
      stream.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, buildMockConnection())
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(error)
      assert.ok(line.includes('CameraStreamingDelegate failed to prepare a stream: Error: The delegate failed to prepare the stream.'))
      assert.equal(callback.mock.callCount(), 1)
      assert.deepEqual(callback.mock.calls[0].arguments[0], new Error('The delegate failed to prepare the stream.'))
      // The stream is free again, its status 0 being StreamingStatus.AVAILABLE.
      assert.equal(stream.streamStatus, 0)
    })

    it('answers and logs a delegate that rejects at a stream request that ends a session', async () => {
      const delegate = new MockDelegate()
      delegate.handleStreamRequest = rejectsWith('The delegate failed to stop the stream.')
      const error = mock.method(console, 'error', () => undefined)
      const stream = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate)).streamManagements[0]
      stream.sessionIdentifier = SESSION_ID

      await assert.rejects(
        stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration).handleSetRequest(END_SESSION),
        (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      )
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(error)
      assert.ok(line.includes('CameraStreamingDelegate failed to handle a stop stream request: Error: The delegate failed to stop the stream.'))
      assert.equal(stream.sessionIdentifier, undefined)
    })

    it('answers a write whose stream request throws with a communication failure', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const stream = configured().streamManagements[0]
      stream.sessionIdentifier = SESSION_ID

      await assert.rejects(
        stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration).handleSetRequest(END_SESSION),
        (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      )
      await settle()

      assert.deepEqual(unhandled, [])

      const line = onlyArgument(error)
      assert.ok(line.includes('CameraStreamingDelegate failed to handle a stop stream request: Error: Unsupported!'))
      assert.equal(stream.sessionIdentifier, undefined)
    })

    it('logs a delegate that throws at the stream request a closed connection sends', () => {
      const error = mock.method(console, 'error', () => undefined)
      const stream = configured().streamManagements[0]

      // @ts-expect-error: private access
      assert.doesNotThrow(() => stream.activeConnectionClosedListener())

      const line = onlyArgument(error)
      assert.ok(line.includes('CameraStreamingDelegate failed to handle a stop stream request: Error: Unsupported!'))
    })
  })
})
