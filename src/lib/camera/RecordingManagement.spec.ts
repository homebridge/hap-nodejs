import type { Mock } from 'node:test'

import type { CameraControllerServiceMap, CameraRecordingDelegate, CameraRecordingEnd, CameraStreamingDelegate } from '../controller/index.js'
import type { AccessoryInformation } from '../definitions/index.js'
import type { CameraReporter } from './diagnostics/CameraReporter.js'
import type { BufferRecorder, LevelPacket, RecorderPacket, RecordingAdmission } from './recording/BufferRecorder.js'
import type { CameraRecordingConfiguration, RecordingManagementState, RecordingPacket } from './RecordingManagement.js'
import type { CameraSnapshotRequest } from './StreamingOptions.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import process from 'node:process'
import { ReadableStream } from 'node:stream/web'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { callArguments } from '../../test-utils/callArguments.js'
import {
  bufferCamera,
  createCameraControllerOptions,
  FIRST_VIDEO_SENSOR,
  frames,
  handPublishedContext,
  keptRunning,
  MockDelegate,
  mockRecordingOptions,
  mockStreamingOptions,
  NUMBERED_ACCESSORY_UUID,
  SECOND_VIDEO_SENSOR,
} from '../../test-utils/cameraFixtures.js'
import { fakeTime } from '../../test-utils/clock/fakeTime.js'
import { DataStreamClient } from '../../test-utils/dataStreamClient.js'
import { captureDebug, captureDebugEvents } from '../../test-utils/engineDebug.js'
import { hubWrite, unreadableWriteSentence } from '../../test-utils/hubWrite.js'
import { initializationSegment, mediaFragment, skeletonPackets, TIER_STREAM_PARAMETER_SETS, tierStreamInitialization } from '../../test-utils/mp4Fixtures.js'
import { onlyArgument } from '../../test-utils/onlyArgument.js'
import { problemsOf, REPORTER_ACCESSORY_UUID } from '../../test-utils/reporterFixtures.js'
import { afterRow } from '../../test-utils/runner/afterRow.js'
import { titleValue } from '../../test-utils/runner/titleValue.js'
import { deferred, settle } from '../../test-utils/settle.js'
import { withEmptyEntry, withoutEntry } from '../../test-utils/tlvFixtures.js'
import { Accessory } from '../Accessory.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { CameraController, ResourceRequestReason } from '../controller/index.js'
import {
  DataStreamManagement,
  HDSConnectionError,
  HDSConnectionErrorType,
  HDSProtocolError,
  HDSProtocolSpecificErrorReason,
  HDSStatus,
  Protocols,
  Topics,
} from '../datastream/index.js'
import { HAPStatus } from '../HAPServer.js'
import { ControllerStorage } from '../model/ControllerStorage.js'
import { Service, ServiceEventTypes } from '../Service.js'
import { inspectInline } from '../util/debug.js'
import { HapStatusError } from '../util/hapStatusError.js'
import * as tlv from '../util/tlv.js'
import * as uuid from '../util/uuid.js'
import { onCameraProblem } from './diagnostics/problems.js'
import { OperatingModePolicy } from './OperatingModePolicy.js'
import { ServedRecording, ServedRecordings } from './recording/ServedRecording.js'
import {
  AudioRecordingCodecType,
  AudioRecordingSamplerate,
  EventTriggerOption,
  MediaContainerType,
  PacketDataType,
  RecordingManagement,
} from './RecordingManagement.js'
import { AudioBitrate, H264Level, H264Profile, VideoCodecType } from './RTPStreamManagement.js'

const SELECTED_CONFIGURATION = 'AR0BBKAPAAACCAEAAAAAAAAAAwsBAQACBgEEoA8AAAIkAQEAAhIBAQECAQIDBNAHAAAEBKAPAAADCwECsAQCAkAGAwEYAxQBAQACDwEBAQIBAAMBAwQEQAAAAA=='
const OPEN_RECORDING = {
  reason: 'motion',
  streamId: 1,
  target: 'controller',
  type: 'ipcamera.recording',
}
const MAX_CHUNK = 0x40000

// How long a stream waits for its hub before it closes itself as cancelled.
const CLOSE_WAIT = 12000

type RecordingRequest = CameraRecordingDelegate['handleRecordingStreamRequest']

// A delegate whose recording is the row's own, every call it hears a spy.
type RecordingDelegate = MockDelegate & {
  acknowledgeStream: Mock<NonNullable<CameraRecordingDelegate['acknowledgeStream']>>
  closeRecordingStream: Mock<CameraRecordingDelegate['closeRecordingStream']>
  handleRecordingStreamRequest: Mock<RecordingRequest>
}

function recordingDelegate(record: RecordingRequest): RecordingDelegate {
  return Object.assign(new MockDelegate(), {
    acknowledgeStream: mock.fn<NonNullable<CameraRecordingDelegate['acknowledgeStream']>>(),
    closeRecordingStream: mock.fn<CameraRecordingDelegate['closeRecordingStream']>(),
    handleRecordingStreamRequest: mock.fn(record),
  })
}

// The recorded sensor of a row that hands capabilities, in lowercase as a camera holds it.
const SENSOR = FIRST_VIDEO_SENSOR.uuid.toLowerCase()

// The capabilities of a camera with the block that records one sensor through the recorder given: its feed, made with the reporter given unless the row
// hands one, that sensor's recorder, and that sensor the one the camera lists.
function oneSensor(
  reporter: CameraReporter,
  recorder: CameraRecordingDelegate & { admit?: (streamId: number) => RecordingAdmission },
  feed = new ServedRecordings({
    reporter,
    sensors: [SENSOR],
  }),
): NonNullable<ConstructorParameters<typeof RecordingManagement>[5]> {
  return {
    feed,
    recorders: new Map([
      [SENSOR, recorder],
    ]),
    reporter,
    sensors: [SENSOR],
  }
}

// A standalone camera that records: a configuration selected and recording switched on, each through its characteristic, its management made with the
// capabilities a row hands, and none otherwise.
function recordingCamera(delegate: CameraRecordingDelegate, capabilities?: ConstructorParameters<typeof RecordingManagement>[5]): RecordingManagement {
  const management = new RecordingManagement(mockRecordingOptions, delegate, new Set([EventTriggerOption.MOTION]), undefined, undefined, capabilities)

  management.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
  management.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)

  return management
}

function packet(length: number, isLast = false): RecordingPacket {
  return {
    data: crypto.randomBytes(length),
    isLast,
  }
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
}

function open(client: DataStreamClient, streamId = 1, overrides: Record<string, unknown> = {}): number {
  return client.request(Protocols.DATA_SEND, Topics.OPEN, {
    ...OPEN_RECORDING,
    streamId,
    ...overrides,
  })
}

function acknowledge(client: DataStreamClient, streamId = 1): void {
  client.event(Protocols.DATA_SEND, Topics.ACK, { endOfStream: true, streamId })
}

function hubClose(client: DataStreamClient, streamId: number, reason: HDSProtocolSpecificErrorReason): void {
  client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason, streamId })
}

// The status an open was answered with, and the reason a refusal carries.
function answer(client: DataStreamClient, id: number): { reason?: number, status?: number } {
  const written = client.answerTo(id)

  return { reason: written?.message.status, status: written?.header.status }
}

function dataEvents(client: DataStreamClient): Record<string, any>[] {
  return client.events(Protocols.DATA_SEND, Topics.DATA)
}

function closeEvents(client: DataStreamClient): Record<string, any>[] {
  return client.events(Protocols.DATA_SEND, Topics.CLOSE)
}

// Each data event's chunk as the hub reads it: its metadata and whether it ends the stream.
function chunks(client: DataStreamClient): Record<string, unknown>[] {
  return dataEvents(client).map(({ endOfStream, packets: [{ metadata }], streamId }) => ({ endOfStream, metadata, streamId }))
}

function signalOf(delegate: RecordingDelegate, call = 0): AbortSignal {
  return delegate.handleRecordingStreamRequest.mock.calls[call].arguments[1]!
}

// The management's one live recording stream, whichever sensor it records, absent once none stands.
function recordingStreamOf(management: RecordingManagement): unknown {
  // @ts-expect-error: private access
  const [stream] = management.recordingStreams.values()

  return stream
}

describe('RecordingManagement', () => {
  it('leaves each sensor\'s status active at the policy\'s camera state when it restores a legacy layout without one', () => {
    const policy = new OperatingModePolicy()
    const management = new RecordingManagement(mockRecordingOptions, new MockDelegate(), new Set([EventTriggerOption.MOTION]), undefined, policy)
    const sensor = new Service.MotionSensor('', '')
    const legacyLayout = {
      configurationHash: { algorithm: 'sha256' as const, hash: '' },
      recordingAudioActive: false,
      eventSnapshotsActive: true,
      periodicSnapshotsActive: true,
    }
    sensor.setCharacteristic(Characteristic.StatusActive, false)
    management.sensorServices.push(sensor)

    management.deserialize(legacyLayout)

    assert.equal(sensor.getCharacteristic(Characteristic.StatusActive).value, true)

    management.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    sensor.setCharacteristic(Characteristic.StatusActive, true)
    management.deserialize(legacyLayout)

    assert.equal(policy.homeKitCameraActive, false)
    assert.equal(sensor.getCharacteristic(Characteristic.StatusActive).value, false)
  })

  it('handleSelectedCameraRecordingConfiguration', () => {
    const base64Input = 'AR0BBKAPAAACCAEAAAAAAAAAAwsBAQACBgEEoA8AAAIkAQEAAhIBAQECAQIDBNAHAAAEBKAPAAADCwECsAQCAkAGAwEYAxQBAQACDwEBAQIBAAMBAwQEQAAAAA=='

    const management = new RecordingManagement(
      mockRecordingOptions,
      new MockDelegate(),
      new Set([EventTriggerOption.MOTION, EventTriggerOption.DOORBELL]),
    )

    // @ts-expect-error: private access
    management.handleSelectedCameraRecordingConfigurationWrite(base64Input)

    // @ts-expect-error: private access
    assert.deepEqual(management.handleSelectedCameraRecordingConfigurationRead(), base64Input)

    // @ts-expect-error: private access
    const configuration = management.selectedConfiguration
    assert.notEqual(configuration, undefined)
    assert.deepEqual(configuration!.base64, base64Input)

    const expected: CameraRecordingConfiguration = {
      prebufferLength: 4000,
      eventTriggerTypes: [EventTriggerOption.MOTION],
      mediaContainerConfiguration: { type: MediaContainerType.FRAGMENTED_MP4, fragmentLength: 4000 },
      videoCodec: {
        type: VideoCodecType.H264,
        parameters: {
          profile: H264Profile.MAIN,
          level: H264Level.LEVEL4_0,
          bitRate: 2000,
          iFrameInterval: 4000,
        },
        resolution: [1200, 1600, 24],
      },
      audioCodec: {
        type: AudioRecordingCodecType.AAC_LC,
        audioChannels: 1,
        samplerate: AudioRecordingSamplerate.KHZ_32,
        bitrateMode: AudioBitrate.VARIABLE,
        bitrate: 64,
      },
    }
    assert.deepEqual(configuration!.parsed, expected)
  })

  it('should reject a selected configuration which is not a string as an invalid value', () => {
    const management = new RecordingManagement(
      mockRecordingOptions,
      new MockDelegate(),
      new Set([EventTriggerOption.MOTION, EventTriggerOption.DOORBELL]),
    )

    // @ts-expect-error: private access
    assert.throws(() => management.handleSelectedCameraRecordingConfigurationWrite(5), (thrown: unknown) => isDeepStrictEqual(
      thrown,
      new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST),
    ))
    // @ts-expect-error: private access
    assert.equal(management.selectedConfiguration, undefined)
  })

  it('answers a selected recording configuration write cut short as an invalid value, with no characteristic warning, its configuration as it stood, no '
    + 'delegate call and one warning', async () => {
    const delegate = new MockDelegate()
    const updateRecordingConfiguration = mock.method(delegate, 'updateRecordingConfiguration')
    const management = recordingCamera(delegate)
    const accessory = new Accessory('Camera', uuid.generate('recording management spec'))
    const characteristic = management.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration)
    const warning = mock.fn()
    const warn = mock.method(console, 'warn', () => undefined)

    accessory.addService(management.recordingManagementService)
    characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)
    updateRecordingConfiguration.mock.resetCalls()

    try {
      assert.equal(
        await hubWrite(accessory, characteristic, Buffer.from(SELECTED_CONFIGURATION, 'base64').subarray(0, -1).toString('base64')),
        HAPStatus.INVALID_VALUE_IN_REQUEST,
      )
      assert.deepEqual([
        // @ts-expect-error: private access
        management.selectedConfiguration?.base64,
        callArguments(updateRecordingConfiguration),
        callArguments(warning),
        callArguments(warn),
      ], [
        SELECTED_CONFIGURATION,
        [],
        [],
        [
          [
            unreadableWriteSentence('Camera', characteristic.displayName),
          ],
        ],
      ])
    } finally {
      warn.mock.restore()
    }
  })

  // Each one-octet entry the selection's parse reads is named here with the types that lead to it in the value. Node's decoder reads each value that is not
  // canonical base64 as the selection it was made from, which leaves the canonical check alone to refuse it.
  for (const [how, value] of [
    ...Object.entries({
      'Media Container Type': [0x01, 0x03, 0x01],
      'Video Codec Type': [0x02, 0x01],
      'Profile ID': [0x02, 0x02, 0x01],
      'Level': [0x02, 0x02, 0x02],
      'Frame Rate': [0x02, 0x03, 0x03],
      'Audio Codec Type': [0x03, 0x01],
      'Channel': [0x03, 0x02, 0x01],
      'Bit Rate': [0x03, 0x02, 0x02],
      'Sample Rate': [0x03, 0x02, 0x03],
    }).map(([entry, path]) => [
      `whose ${entry} entry is empty`,
      withEmptyEntry(Buffer.from(SELECTED_CONFIGURATION, 'base64'), path).toString('base64'),
    ]),
    [
      'in base64 without its padding',
      SELECTED_CONFIGURATION.replace(/=+$/, ''),
    ],
    ['in base64 with a line break in it', `${SELECTED_CONFIGURATION.slice(0, 76)}\n${SELECTED_CONFIGURATION.slice(76)}`],
  ]) {
    it(`answers a selected recording configuration write ${how} as an invalid value, with no delegate call, a read answering the `
      + 'configuration as it stood and one warning', async () => {
      const delegate = new MockDelegate()
      const updateRecordingConfiguration = mock.method(delegate, 'updateRecordingConfiguration')
      const management = recordingCamera(delegate)
      const accessory = new Accessory('Camera', uuid.generate('recording management spec empty entry'))
      const characteristic = management.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration)
      const warn = mock.method(console, 'warn', () => undefined)

      accessory.addService(management.recordingManagementService)
      updateRecordingConfiguration.mock.resetCalls()

      try {
        assert.equal(await hubWrite(accessory, characteristic, value), HAPStatus.INVALID_VALUE_IN_REQUEST)
        assert.deepEqual([
          await characteristic.handleGetRequest(),
          callArguments(updateRecordingConfiguration),
          callArguments(warn),
        ], [
          SELECTED_CONFIGURATION,
          [],
          [
            [
              unreadableWriteSentence('Camera', characteristic.displayName),
            ],
          ],
        ])
      } finally {
        warn.mock.restore()
      }
    })
  }

  // Each integer wider than one byte is written as its row's hex, and every other entry as SELECTED_CONFIGURATION writes it. An integer that takes more
  // bytes than its reader has a byte past them set. A row expects one event trigger for each bit its reader finds set.
  for (const { form, integers, expected } of [
    {
      form: 'in fewer bytes than its table gives',
      integers: {
        prebuffer: 'a00f',
        trigger: '01',
        fragment: 'a10f',
        bitRate: 'd007',
        iFrameInterval: 'a20f',
        width: 'f0',
        height: '87',
        audioBitRate: '40',
      },
      expected: {
        prebuffer: 4000,
        triggers: [EventTriggerOption.MOTION],
        fragment: 4001,
        bitRate: 2000,
        iFrameInterval: 4002,
        width: 240,
        height: 135,
        audioBitRate: 64,
      },
    },
    {
      form: 'in the bytes its reader takes',
      integers: {
        prebuffer: '01020304',
        trigger: '01000001',
        fragment: '02020304',
        bitRate: '03020304',
        iFrameInterval: '04020304',
        width: 'b004',
        height: '4006',
        audioBitRate: '05020304',
      },
      expected: {
        prebuffer: 0x04030201,
        triggers: [EventTriggerOption.MOTION, 1 << 24],
        fragment: 0x04030202,
        bitRate: 0x04030203,
        iFrameInterval: 0x04030204,
        width: 1200,
        height: 1600,
        audioBitRate: 0x04030205,
      },
    },
    {
      form: 'in more bytes than its reader takes',
      integers: {
        prebuffer: 'a00f000000000001',
        trigger: '0100000000000001',
        fragment: 'a10f000000000001',
        bitRate: 'd007000000000001',
        iFrameInterval: 'a20f000000000001',
        width: 'b0040001',
        height: '40060001',
        audioBitRate: '4000000000000001',
      },
      expected: {
        prebuffer: 4000,
        triggers: [EventTriggerOption.MOTION],
        fragment: 4001,
        bitRate: 2000,
        iFrameInterval: 4002,
        width: 1200,
        height: 1600,
        audioBitRate: 64,
      },
    },
  ]) {
    describe(`a selected recording configuration with each integer written ${form}`, () => {
      const bytes = (integer: keyof typeof integers): Buffer => Buffer.from(integers[integer], 'hex')
      const value = tlv.encode(
        0x01, tlv.encode(
          0x01, bytes('prebuffer'),
          0x02, bytes('trigger'),
          0x03, tlv.encode(0x01, 0x00, 0x02, tlv.encode(0x01, bytes('fragment'))),
        ),
        0x02, tlv.encode(
          0x01, 0x00,
          0x02, tlv.encode(0x01, 0x01, 0x02, 0x02, 0x03, bytes('bitRate'), 0x04, bytes('iFrameInterval')),
          0x03, tlv.encode(0x01, bytes('width'), 0x02, bytes('height'), 0x03, 24),
        ),
        0x03, tlv.encode(0x01, 0x00, 0x02, tlv.encode(0x01, 1, 0x02, 0x00, 0x03, 0x03, 0x04, bytes('audioBitRate'))),
      ).toString('base64')
      const configuration: CameraRecordingConfiguration = {
        prebufferLength: expected.prebuffer,
        eventTriggerTypes: expected.triggers,
        mediaContainerConfiguration: { type: MediaContainerType.FRAGMENTED_MP4, fragmentLength: expected.fragment },
        videoCodec: {
          type: VideoCodecType.H264,
          parameters: {
            profile: H264Profile.MAIN,
            level: H264Level.LEVEL4_0,
            bitRate: expected.bitRate,
            iFrameInterval: expected.iFrameInterval,
          },
          resolution: [expected.width, expected.height, 24],
        },
        audioCodec: {
          type: AudioRecordingCodecType.AAC_LC,
          audioChannels: 1,
          samplerate: AudioRecordingSamplerate.KHZ_32,
          bitrateMode: AudioBitrate.VARIABLE,
          bitrate: expected.audioBitRate,
        },
      }

      it('is taken at a hub\'s write, the delegate told the value of each and a read answering the write', async () => {
        const delegate = new MockDelegate()
        const updateRecordingConfiguration = mock.method(delegate, 'updateRecordingConfiguration')
        const management = recordingCamera(delegate)
        const accessory = new Accessory('Camera', uuid.generate('recording management widths written'))
        const characteristic = management.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration)

        accessory.addService(management.recordingManagementService)
        updateRecordingConfiguration.mock.resetCalls()

        assert.equal(await hubWrite(accessory, characteristic, value), HAPStatus.SUCCESS)
        assert.deepEqual(callArguments(updateRecordingConfiguration), [
          [configuration],
        ])
        assert.equal(await characteristic.handleGetRequest(), value)
      })

      it('is restored from the accessory\'s storage, the delegate told the value of each and recording left on', () => {
        const delegate = new MockDelegate()
        const updateRecordingConfiguration = mock.method(delegate, 'updateRecordingConfiguration')
        const storage = new ControllerStorage(new Accessory('Camera', uuid.generate('recording management widths restored')))
        const camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
        const warn = mock.method(console, 'warn', () => undefined)

        camera.constructServices()
        camera.configureServices()
        storage.trackController(camera)

        const state = camera.serialize()!

        try {
          // @ts-expect-error: private access
          storage.init([
            {
              type: 'camera',
              controllerData: {
                data: JSON.parse(JSON.stringify({
                  ...state,
                  operatingMode: { ...state.operatingMode!, recordingActive: true },
                  recordingManagement: { ...state.recordingManagement!, selectedConfiguration: value },
                })),
              },
            },
          ])

          assert.deepEqual(callArguments(updateRecordingConfiguration), [
            [configuration],
          ])
          assert.deepEqual([
            camera.serialize()!.recordingManagement!.selectedConfiguration,
            camera.serialize()!.operatingMode!.recordingActive,
            callArguments(warn),
          ], [value, true, []])
        } finally {
          warn.mock.restore()
        }
      })
    })
  }

  it('throws at the restore of a stored selection whose Profile ID entry is empty, as at one whose entry is missing, and holds no selection after '
    + 'either', () => {
    const stored = recordingCamera(new MockDelegate()).serialize()!
    const value = Buffer.from(SELECTED_CONFIGURATION, 'base64')
    // A fresh management's restore of the stored state with the selection given: whether it threw, and the selection it holds after.
    const restored = (selection: Buffer): [boolean, unknown] => {
      const management = new RecordingManagement(mockRecordingOptions, new MockDelegate(), new Set([EventTriggerOption.MOTION]))
      let threw = false

      try {
        management.deserialize({
          ...stored,
          selectedConfiguration: selection.toString('base64'),
        })
      } catch {
        threw = true
      }

      // @ts-expect-error: private access
      return [threw, management.selectedConfiguration]
    }

    assert.deepEqual([
      restored(withEmptyEntry(value, [0x02, 0x02, 0x01])),
      restored(withoutEntry(value, [0x02, 0x02, 0x01])),
    ], [
      [true, undefined],
      [true, undefined],
    ])
  })

  it('should tell the delegate when recording is turned on again after a factory reset', async () => {
    const delegate = new MockDelegate()
    const updateRecordingActive = mock.method(delegate, 'updateRecordingActive')
    const management = new RecordingManagement(
      mockRecordingOptions,
      delegate,
      new Set([EventTriggerOption.MOTION, EventTriggerOption.DOORBELL]),
    )
    const active = management.recordingManagementService.getCharacteristic(Characteristic.Active)

    await active.handleSetRequest(1)
    management.handleFactoryReset()
    assert.ok(!management.serialize()?.recordingActive)

    updateRecordingActive.mock.resetCalls()
    await active.handleSetRequest(1)

    assert.deepEqual(callArguments(updateRecordingActive), [
      [true],
    ])
  })

  describe('dataSend open', () => {
    afterEach(() => {
      mock.reset()
    })

    // A recording that yields one packet and then holds until the row releases it.
    function heldRecording(): { delegate: RecordingDelegate, release: () => void } {
      const held = deferred()

      return {
        delegate: recordingDelegate(async function* () {
          yield packet(10)
          await held.promise
        }),
        release: () => held.resolve(),
      }
    }

    it('should free the stream instead of rejecting when the open response can not be sent', async () => {
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => unhandled.push(reason)
      process.on('unhandledRejection', onUnhandled)
      try {
        const management = recordingCamera(recordingDelegate(async function* () {
          yield packet(10, true)
        }))
        const client = await DataStreamClient.connect(management.dataStreamManagement)
        const sendResponse = mock.method(client.connection, 'sendResponse')
        sendResponse.mock.mockImplementationOnce(() => {
          throw new Error('Cannot send message on closing/closed socket!')
        })

        open(client, 5)
        await settle()

        assert.equal(sendResponse.mock.callCount(), 1)
        assert.deepEqual(unhandled, [])
        assert.equal(recordingStreamOf(management), undefined) // the next open is not answered with "busy"
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })

    it('should signal the end of the stream when the last packet has no data', async () => {
      const management = recordingCamera(recordingDelegate(async function* () {
        yield {
          data: Buffer.alloc(100, 1),
          isLast: false,
        }
        yield {
          data: Buffer.alloc(0),
          isLast: false,
        } // skipped, without using up a sequence number
        yield {
          data: Buffer.alloc(50, 2),
          isLast: false,
        }
        yield {
          data: Buffer.alloc(0),
          isLast: true,
        }
      }))
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client, 5)
      await settle()

      assert.deepEqual(dataEvents(client).map(({ endOfStream, packets: [{ data, metadata }] }) => ({
        length: data.length,
        sequenceNumber: metadata.dataSequenceNumber,
        endOfStream,
      })), [
        { length: 100, sequenceNumber: 1, endOfStream: false },
        { length: 50, sequenceNumber: 2, endOfStream: false },
        { length: 0, sequenceNumber: 3, endOfStream: true },
      ])
      acknowledge(client, 5)
    })

    it('should ignore an acknowledgment for another stream', async () => {
      const { delegate, release } = heldRecording()
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client, 5)
      await settle()
      const stream = recordingStreamOf(management)

      acknowledge(client, 999)
      assert.equal(delegate.acknowledgeStream.mock.callCount(), 0)
      assert.equal(recordingStreamOf(management), stream)

      acknowledge(client, 5)
      assert.deepEqual(callArguments(delegate.acknowledgeStream), [
        [5],
      ])
      assert.equal(recordingStreamOf(management), undefined)
      release()
    })

    it('should not keep the process alive while it waits for the home hub to close a finished stream', async () => {
      const management = recordingCamera(recordingDelegate(async function* () {
        yield packet(10, true)
      }))
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const timers = mock.method(globalThis, 'setTimeout')

      open(client, 5)
      await settle()

      // The close wait is the 12 second timer the finished stream armed, read through the handle setTimeout answered.
      const closeWait = callArguments(timers).findLastIndex(([, delay]) => delay === CLOSE_WAIT)

      assert.ok(closeWait >= 0)
      assert.equal((timers.mock.calls[closeWait].result as ReturnType<typeof setTimeout>).hasRef(), false)
      acknowledge(client, 5)
    })

    it('should not keep the process alive while it waits for the generator of a closed stream', async () => {
      const { delegate, release } = heldRecording()
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client, 5)
      await settle()
      const stream = recordingStreamOf(management) as { generatorTimeout?: ReturnType<typeof setTimeout> }

      hubClose(client, 5, HDSProtocolSpecificErrorReason.NORMAL)
      assert.equal(stream.generatorTimeout?.hasRef(), false)
      release()
      await settle()
    })

    it('should hand a close reason which is not a number to the delegate as a missing reason', async () => {
      const { delegate, release } = heldRecording()
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client, 5)
      await settle()
      client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: 'because', streamId: 5 })

      assert.deepEqual(callArguments(delegate.closeRecordingStream), [
        [5, undefined],
      ])
      assert.equal(recordingStreamOf(management), undefined)
      release()
    })

    it('should reject an open without a numeric stream id', async () => {
      const management = recordingCamera(recordingDelegate(async function* () {
        yield packet(10, true)
      }))
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const id = open(client, 1, { streamId: 'five' })

      assert.deepEqual(answer(client, id), { reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })
      assert.equal(client.written.filter(({ header }) => header.response !== undefined && header.id === id).length, 1)
      assert.equal(recordingStreamOf(management), undefined)
    })
  })

  it('supported configuration', () => {
    const management = new RecordingManagement(
      {
        prebufferLength: 8000,
        mediaContainerConfiguration: {
          type: MediaContainerType.FRAGMENTED_MP4,
          fragmentLength: 4000,
        },
        video: {
          type: VideoCodecType.H264,
          parameters: {
            profiles: [H264Profile.MAIN],
            levels: [H264Level.LEVEL3_1, H264Level.LEVEL4_0],
          },
          resolutions: [
            [1600, 1200, 24],
            [1440, 1080, 24],
            [1280, 960, 24],
            [1024, 768, 24],
            [1600, 1200, 15],
            [1440, 1080, 15],
            [1280, 960, 15],
            [1024, 768, 15],
            [1200, 1600, 24],
            [1080, 1440, 24],
            [960, 1280, 24],
            [768, 1024, 24],
            [1200, 1600, 15],
            [1080, 1440, 15],
            [960, 1280, 15],
            [768, 1024, 15],
          ],
        },
        audio: {
          codecs: [
            {
              type: AudioRecordingCodecType.AAC_LC,
              audioChannels: 1,
              bitrateMode: AudioBitrate.VARIABLE,
              samplerate: AudioRecordingSamplerate.KHZ_32,
            },
          ],
        },
      },
      new MockDelegate(),
      new Set([EventTriggerOption.MOTION, EventTriggerOption.DOORBELL]),
    )

    const supportedRecording = management.recordingManagementService
      .getCharacteristic(Characteristic.SupportedCameraRecordingConfiguration)
      .value
    const supportedVideo = management.recordingManagementService
      .getCharacteristic(Characteristic.SupportedVideoRecordingConfiguration)
      .value
    const supportedAudio = management.recordingManagementService
      .getCharacteristic(Characteristic.SupportedAudioRecordingConfiguration)
      .value

    assert.deepEqual(supportedRecording, 'AQRAHwAAAggDAAAAAAAAAAMLAQEAAgYBBKAPAAA=')
    assert.deepEqual(supportedVideo, 'Af4BAQACCwEBAQIBAAAAAgECAwsBAkAGAgKwBAMBGAAAAwsBAqAFAgI4BAMBGAAAAwsBAgAFAgLAAwMBGAAAAwsBAgAEAgIAAwMBGAAAAwsBAk'
    + 'AGAgKwBAMBDwAAAwsBAqAFAgI4BAMBDwAAAwsBAgAFAgLAAwMBDwAAAwsBAgAEAgIAAwMBDwAAAwsBArAEAgJABgMBGAAAAwsBAjgEAgKgBQMBGAAAAwsBAsADAgIABQMBGAAAAwsBAgADAgIABA'
    + 'MBGAAAAwsBArAEAgJABgMBDwAAAwsBAjgEAgKgBQMBDwAAAwsBAsADAgIABQMBDwAAAwsBAgADAgIABAMBDw==')
    assert.deepEqual(supportedAudio, 'AQ4BAQACCQEBAQIBAAMBAw==')
  })

  describe('a recording management without the legacy recording options', () => {
    const CONFIGURATION_CHARACTERISTICS = [
      Characteristic.SupportedCameraRecordingConfiguration,
      Characteristic.SupportedVideoRecordingConfiguration,
      Characteristic.SupportedAudioRecordingConfiguration,
      Characteristic.SelectedCameraRecordingConfiguration,
    ]

    // The cameras a row builds, removed after it. No stream or policy outlives its row.
    const cameras: CameraController[] = []

    afterEach(() => {
      for (const camera of cameras.splice(0)) {
        camera.handleControllerRemoved()
      }

      mock.reset()
    })

    function slim(delegate: CameraRecordingDelegate = new MockDelegate(), policy?: OperatingModePolicy): RecordingManagement {
      return new RecordingManagement(undefined, delegate, new Set([EventTriggerOption.MOTION]), undefined, policy)
    }

    function configurationCharacteristics(service: Service): boolean[] {
      return CONFIGURATION_CHARACTERISTICS.map(type => service.testCharacteristic(type))
    }

    it('builds its recording service with Active and Recording Audio Active and none of the configuration characteristics', () => {
      const management = slim()

      assert.equal(management.options, undefined)
      assert.deepEqual(management.recordingManagementService.characteristics.map(({ UUID }) => UUID), [
        Characteristic.Active.UUID,
        Characteristic.RecordingAudioActive.UUID,
      ])
      assert.deepEqual(configurationCharacteristics(management.recordingManagementService), [false, false, false, false])
    })

    it('removes the configuration characteristics from an adopted recording service that carries them, each raising the service\'s configuration change', async () => {
      const legacy = new RecordingManagement(mockRecordingOptions, new MockDelegate(), new Set([EventTriggerOption.MOTION]))
      const { recordingManagementService, operatingModeService } = legacy
      // Each configuration change is read with the configuration characteristics the service still holds at it, and each removal's own change shows.
      const heldAtChange: number[] = []

      recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)
      await settle()
      legacy.destroy()
      recordingManagementService.on(ServiceEventTypes.SERVICE_CONFIGURATION_CHANGE, () => {
        heldAtChange.push(configurationCharacteristics(recordingManagementService).filter(Boolean).length)
      })

      const management = new RecordingManagement(undefined, new MockDelegate(), new Set([EventTriggerOption.MOTION]), {
        dataStreamManagement: new DataStreamManagement(legacy.dataStreamManagement.getService()),
        operatingMode: operatingModeService,
        recordingManagement: recordingManagementService,
      })

      assert.deepEqual(configurationCharacteristics(management.recordingManagementService), [false, false, false, false])
      assert.ok([3, 2, 1, 0].every(held => heldAtChange.includes(held)))
      assert.equal(management.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)
    })

    it('serves a recording with none selected, the open\'s other checks standing', async () => {
      const delegate = recordingDelegate(async function* () {
        yield packet(100, true)
      })
      const management = slim(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const refused = open(client)

      await settle()

      assert.deepEqual(answer(client, refused), { reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })

      management.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)
      await settle()

      const served = open(client)

      await settle()

      assert.deepEqual(answer(client, served), { reason: HDSStatus.SUCCESS, status: HDSStatus.SUCCESS })

      const signal = signalOf(delegate)

      assert.deepEqual(callArguments(delegate.handleRecordingStreamRequest), [
        [1, signal],
      ])
      assert.ok(signal instanceof AbortSignal)
      assert.deepEqual(chunks(client).map(({ endOfStream }) => endOfStream), [true])

      acknowledge(client)

      assert.deepEqual(callArguments(delegate.acknowledgeStream), [
        [1],
      ])
    })

    it('answers an open its capabilities\' admit refuses with the refusal\'s reason, telling the delegate nothing and holding no stream, and serves one it '
      + 'admits through the admission\'s serving function, while a management whose capabilities hold no admit asks its delegate', async () => {
      const { reporter } = problemsOf()
      const serve = mock.fn(async function* (signal?: AbortSignal): AsyncGenerator<RecordingPacket> {
        await aborted(signal!)
      })
      const answers: RecordingAdmission[] = [
        { admitted: false, reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED },
        { admitted: false, reason: HDSProtocolSpecificErrorReason.BUSY },
        {
          admitted: true,
          closing: () => [],
          hubClosed: mock.fn(),
          levelRefused: mock.fn(),
          serve,
        },
      ]
      const admit = mock.fn<(streamId: number) => RecordingAdmission>(() => answers.shift()!)
      const delegate = recordingDelegate(async function* () {
        yield packet(100, true)
      })
      const updateRecordingActive = mock.method(delegate, 'updateRecordingActive')
      const capabilities = oneSensor(reporter, Object.assign(delegate, { admit }))
      const management = new RecordingManagement(undefined, delegate, new Set([EventTriggerOption.MOTION]), undefined, undefined, capabilities)

      // Active is assigned directly: the policy reads recording allowed and the delegate has heard nothing of it before an open the management lets
      // through.
      management.recordingManagementService.getCharacteristic(Characteristic.Active).value = Characteristic.Active.ACTIVE

      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const refusals = [
        open(client, 1),
        open(client, 2),
      ]

      await settle()

      assert.deepEqual(refusals.map(id => answer(client, id)), [
        { reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR },
        { reason: HDSProtocolSpecificErrorReason.BUSY, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR },
      ])
      assert.equal(updateRecordingActive.mock.callCount(), 0)
      assert.equal(recordingStreamOf(management), undefined)

      const admitted = open(client, 3)

      await settle()

      assert.deepEqual(answer(client, admitted), { reason: HDSStatus.SUCCESS, status: HDSStatus.SUCCESS })
      assert.deepEqual(callArguments(admit), [
        [1],
        [2],
        [3],
      ])
      assert.deepEqual(callArguments(updateRecordingActive), [
        [true],
      ])

      const signal = onlyArgument(serve)
      assert.ok(signal instanceof AbortSignal)
      assert.equal(signal!.aborted, false)

      hubClose(client, 3, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()

      assert.equal(signal!.aborted, true)
      assert.equal(delegate.handleRecordingStreamRequest.mock.callCount(), 0)

      const asked = recordingDelegate(async function* () {
        yield packet(100, true)
      })
      const plain = new RecordingManagement(undefined, asked, new Set([EventTriggerOption.MOTION]), undefined, undefined, oneSensor(reporter, asked))

      plain.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)

      const plainClient = await DataStreamClient.connect(plain.dataStreamManagement)
      const served = open(plainClient)

      await settle()

      assert.deepEqual(answer(plainClient, served), { reason: HDSStatus.SUCCESS, status: HDSStatus.SUCCESS })

      const askedSignal = signalOf(asked)

      assert.deepEqual(callArguments(asked.handleRecordingStreamRequest), [
        [1, askedSignal],
      ])
      assert.ok(askedSignal instanceof AbortSignal)

      acknowledge(plainClient)
    })

    it('hands a hub\'s close of a stream its capabilities\' admit served to the admission\'s route with the reason the hub named, and not to the '
      + 'delegate\'s closeRecordingStream, while the stream\'s connection\'s close still reaches the delegate', async () => {
      const { reporter } = problemsOf()
      const hubClosed = mock.fn<(reason: HDSProtocolSpecificErrorReason | undefined) => void>()
      const serve = mock.fn(async function* (signal?: AbortSignal): AsyncGenerator<RecordingPacket> {
        await aborted(signal!)
      })
      const delegate = recordingDelegate(async function* () {
        yield packet(100, true)
      })
      const triggers = new Set([EventTriggerOption.MOTION])
      const management = new RecordingManagement(undefined, delegate, triggers, undefined, undefined, oneSensor(reporter, Object.assign(delegate, {
        admit: (): RecordingAdmission => ({
          admitted: true,
          closing: () => [],
          hubClosed,
          levelRefused: mock.fn(),
          serve,
        }),
      })))

      management.recordingManagementService.getCharacteristic(Characteristic.Active).value = Characteristic.Active.ACTIVE

      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client, 1)
      await settle()
      hubClose(client, 1, HDSProtocolSpecificErrorReason.TIMEOUT)
      await settle()

      assert.deepEqual(callArguments(hubClosed), [
        [HDSProtocolSpecificErrorReason.TIMEOUT],
      ])
      assert.equal(delegate.closeRecordingStream.mock.callCount(), 0)

      open(client, 2)
      await settle()
      client.closeSocket()
      await settle()

      assert.equal(hubClosed.mock.callCount(), 1)
      assert.deepEqual(callArguments(delegate.closeRecordingStream), [
        [2, undefined],
      ])
    })

    it('hands its admission\'s video level packets to the served recording alone, drops one the stamp refuses through the admission\'s route with the '
      + 'hub\'s stream going on, and carries the admission\'s last level packets at the stream\'s close ahead of the served recording\'s end', async () => {
      const { reporter } = problemsOf()
      const video = { handler: 'vide', id: 1, timescale: 90000 }
      const levelRefused = mock.fn<(tierId: number, error: unknown) => void>()
      const serve = mock.fn(async function* (signal?: AbortSignal): AsyncGenerator<RecorderPacket> {
        yield {
          data: initializationSegment(video),
          isLast: false,
          level: { tierId: 2 },
        }
        yield {
          data: mediaFragment({ decodeTime: 0n, trackId: 1 }),
          isLast: false,
          level: { tierId: 2 },
        }
        yield {
          data: initializationSegment(video),
          isLast: false,
        }
        yield {
          data: mediaFragment({
            decodeTime: 0n,
            defaultDuration: 3000,
            samples: 120,
            trackId: 1,
          }),
          isLast: false,
          wallClock: Date.parse('2026-12-01T00:00:00.000Z'),
        }
        yield {
          data: Buffer.alloc(0),
          isLast: false,
          level: { end: 0n, tierId: 2 },
        }
        await aborted(signal!)
      })
      const feed = Object.assign(new ServedRecordings({
        reporter,
        sensors: [SENSOR],
      }), { holding: true })
      const begin = mock.method(feed, 'begin')
      const delegate = recordingDelegate(async function* () {
        yield packet(100, true)
      })
      const last: LevelPacket[] = [
        {
          data: initializationSegment(video),
          isLast: false,
          level: { tierId: 3 },
        },
      ]
      const triggers = new Set([EventTriggerOption.MOTION])
      const management = new RecordingManagement(undefined, delegate, triggers, undefined, undefined, oneSensor(reporter, Object.assign(delegate, {
        admit: (): RecordingAdmission => ({
          admitted: true,
          closing: () => last,
          hubClosed: mock.fn(),
          levelRefused,
          serve,
        }),
      }), feed))

      management.recordingManagementService.getCharacteristic(Characteristic.Active).value = Characteristic.Active.ACTIVE

      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client, 1)
      await settle()

      const served = begin.mock.calls[0].result as ServedRecording

      assert.deepEqual([
        callArguments(levelRefused).map(([tierId, error]) => [tierId, (error as Error).message]),
        dataEvents(client).map(({ packets: [{ metadata }] }) => [metadata.dataType, metadata.dataSequenceNumber]),
        closeEvents(client),
        served.levels.get(2)!.map(({ fragments, settled }) => [fragments.length, settled]),
      ], [
        [
          [2, 'The recording yielded a media fragment of a video level before the stream\'s first stamped fragment.'],
        ],
        [
          [PacketDataType.MEDIA_INITIALIZATION, 1],
          [PacketDataType.MEDIA_FRAGMENT, 2],
        ],
        [],
        [
          [0, Infinity],
        ],
      ])

      hubClose(client, 1, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()

      assert.deepEqual([
        ...served.levels.keys(),
      ], [2, 3])
    })

    it('saves no recording state', () => {
      assert.equal(slim().serialize(), undefined)
    })

    it('reports recording Active to its delegate and never a configuration, its factory reset\'s report included', async () => {
      const delegate = new MockDelegate()
      const updateRecordingActive = mock.method(delegate, 'updateRecordingActive')
      const updateRecordingConfiguration = mock.method(delegate, 'updateRecordingConfiguration')
      const management = slim(delegate)

      management.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)
      await settle()
      management.handleFactoryReset()

      assert.deepEqual(callArguments(updateRecordingActive), [
        [true],
        [false],
      ])
      assert.equal(updateRecordingConfiguration.mock.callCount(), 0)
    })

    it('restores the operating mode, the sensors\' Status Active and recording Active, reading neither a stored configuration hash nor a selection', () => {
      const delegate = new MockDelegate()
      const updateRecordingActive = mock.method(delegate, 'updateRecordingActive')
      const updateRecordingConfiguration = mock.method(delegate, 'updateRecordingConfiguration')
      const policy = new OperatingModePolicy()
      const management = slim(delegate, policy)
      const sensor = new Service.MotionSensor('', '')

      management.sensorServices.push(sensor)
      management.deserialize({
        configurationHash: { algorithm: 'sha256', hash: 'a hash of the options the camera gave before' },
        selectedConfiguration: SELECTED_CONFIGURATION,
      }, {
        eventSnapshotsActive: false,
        homeKitCameraActive: false,
        periodicSnapshotsActive: true,
        recordingActive: true,
        recordingAudioActive: true,
      })

      assert.equal(management.recordingManagementService.getCharacteristic(Characteristic.Active).value, Characteristic.Active.ACTIVE)
      assert.equal(management.recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive).value, Characteristic.RecordingAudioActive.ENABLE)
      assert.equal(management.operatingModeService.getCharacteristic(Characteristic.EventSnapshotsActive).value, Characteristic.EventSnapshotsActive.DISABLE)
      assert.equal(policy.homeKitCameraActive, false)
      assert.equal(sensor.getCharacteristic(Characteristic.StatusActive).value, false)
      assert.deepEqual(callArguments(updateRecordingActive), [
        [true],
      ])
      assert.equal(updateRecordingConfiguration.mock.callCount(), 0)
      assert.deepEqual(configurationCharacteristics(management.recordingManagementService), [false, false, false, false])

      // A state with no configuration hash, which no camera with the options writes, restores as well.
      assert.doesNotThrow(() => management.deserialize({} as RecordingManagementState))
    })
  })

  describe('a recording over a data stream connection', () => {
    beforeEach(() => {
      fakeTime.install({
        fake: ['setTimeout'],
      })
    })

    // A spy on the fake setTimeout is restored ahead of the real timers, which its restore would otherwise put the fake back over.
    afterEach(() => {
      mock.reset()
      fakeTime.uninstall()
    })

    it('answers the open, then sends each packet in chunks of 256 KiB labeled by position, numbered and sized as the hub reads them', async () => {
      const packets = [
        packet(MAX_CHUNK + 1),
        packet(MAX_CHUNK),
        packet(100, true),
      ]
      const delegate = recordingDelegate(async function* () {
        yield* packets
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const id = open(client)

      await settle()

      assert.deepEqual(client.written[1], {
        header: {
          id,
          protocol: Protocols.DATA_SEND,
          response: Topics.OPEN,
          status: HDSStatus.SUCCESS,
        },
        message: { status: HDSStatus.SUCCESS },
      })
      assert.deepEqual(chunks(client), [
        {
          endOfStream: undefined,
          metadata: {
            dataChunkSequenceNumber: 1,
            dataSequenceNumber: 1,
            dataTotalSize: MAX_CHUNK + 1,
            dataType: PacketDataType.MEDIA_INITIALIZATION,
            isLastDataChunk: false,
          },
          streamId: 1,
        },
        {
          endOfStream: false,
          metadata: {
            dataChunkSequenceNumber: 2,
            dataSequenceNumber: 1,
            dataType: PacketDataType.MEDIA_INITIALIZATION,
            isLastDataChunk: true,
          },
          streamId: 1,
        },
        {
          endOfStream: false,
          metadata: {
            dataChunkSequenceNumber: 1,
            dataSequenceNumber: 2,
            dataTotalSize: MAX_CHUNK,
            dataType: PacketDataType.MEDIA_FRAGMENT,
            isLastDataChunk: true,
          },
          streamId: 1,
        },
        {
          endOfStream: true,
          metadata: {
            dataChunkSequenceNumber: 1,
            dataSequenceNumber: 3,
            dataTotalSize: 100,
            dataType: PacketDataType.MEDIA_FRAGMENT,
            isLastDataChunk: true,
          },
          streamId: 1,
        },
      ])

      const sent = dataEvents(client).map(({ packets: [{ data }] }) => data)

      assert.deepEqual(Buffer.concat(sent.slice(0, 2)), packets[0].data)
      assert.deepEqual(sent[2], packets[1].data)
      assert.deepEqual(sent[3], packets[2].data)
    })

    it('sends each packet of a muxer\'s recording byte for byte on a camera without the capabilities block', async () => {
      const packets = skeletonPackets()
      const delegate = recordingDelegate(async function* () {
        yield { data: packets[0], isLast: false }
        yield { data: packets[1], isLast: false }
        yield { data: packets[2], isLast: true }
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()

      assert.deepEqual(dataEvents(client).map(({ packets: [{ data }] }) => data), packets)
    })

    it('ends a delegate\'s stream at its packet marked last, sending nothing the delegate yields after it', async () => {
      const packets = [
        packet(100),
        packet(100, true),
        packet(100),
      ]
      const delegate = recordingDelegate(async function* () {
        yield* packets
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()

      assert.deepEqual(dataEvents(client).map(({ endOfStream, packets: [{ data }] }) => [data, endOfStream]), [
        [packets[0].data, false],
        [packets[1].data, true],
      ])
    })

    it('writes its own producer reference time box before each fragment, with a capability camera\'s box writing turned on', async () => {
      const [muxed, first, muxedSecond] = skeletonPackets()
      // The skeleton's packets without the muxer's own producer reference time boxes, as the library's recorder writes none.
      const initialization = muxed.subarray(0, muxed.length - 32)
      const second = muxedSecond.subarray(32)
      const delegate = recordingDelegate(async function* () {
        yield { data: initialization, isLast: false }
        yield { data: first, isLast: false }
        yield { data: second, isLast: true }
      })
      const management = recordingCamera(delegate)

      // @ts-expect-error: private access
      management.producerReferenceTime = true

      const writtenAt = Date.parse('2026-11-12T00:00:00.000Z')

      mock.method(Date, 'now', () => writtenAt)

      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()

      const sent = dataEvents(client).map(({ packets: [{ data }] }) => data as Buffer)

      assert.deepEqual(sent[0], initialization)
      assert.equal(sent[1].subarray(0, 32).toString('hex'), '00000020707266740100001800000001ee9f8000000000000000000000000000')
      assert.deepEqual(sent[1].subarray(32), first)
      assert.equal(sent[2].subarray(0, 32).toString('hex'), '00000020707266740100001800000001ee9f800410666666000000000000f3d8')
      assert.deepEqual(sent[2].subarray(32), second)
      assert.deepEqual(chunks(client).map(({ metadata }) => metadata), sent.map((data, index) => ({
        dataChunkSequenceNumber: 1,
        dataSequenceNumber: index + 1,
        dataTotalSize: data.length,
        dataType: index === 0
          ? PacketDataType.MEDIA_INITIALIZATION
          : PacketDataType.MEDIA_FRAGMENT,
        isLastDataChunk: true,
      })))
    })

    it('stamps a delegate\'s recording at the moment its first fragment is written, with a capability camera\'s box writing turned on, whatever wall '
      + 'clock its packets carry', async () => {
      const [muxed, first, muxedSecond] = skeletonPackets()
      // The skeleton's packets without the muxer's own producer reference time boxes, each carrying a member named as the recorder's wall clock is.
      const wallClock = Date.parse('2020-01-01T00:00:00.000Z')
      const delegate = recordingDelegate(async function* () {
        yield {
          data: muxed.subarray(0, muxed.length - 32),
          isLast: false,
          wallClock,
        }
        yield { data: first, isLast: false, wallClock }
        yield {
          data: muxedSecond.subarray(32),
          isLast: true,
          wallClock,
        }
      })
      const management = recordingCamera(delegate)

      // @ts-expect-error: private access
      management.producerReferenceTime = true

      const writtenAt = Date.parse('2026-11-12T00:00:00.000Z')

      mock.method(Date, 'now', () => writtenAt)

      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()

      const sent = dataEvents(client).map(({ packets: [{ data }] }) => data as Buffer)

      assert.equal(sent[1].subarray(0, 32).toString('hex'), '00000020707266740100001800000001ee9f8000000000000000000000000000')
      assert.equal(sent[2].subarray(0, 32).toString('hex'), '00000020707266740100001800000001ee9f800410666666000000000000f3d8')
    })

    it('closes a recording as an unexpected failure at a fragment before any initialization segment, with a capability camera\'s box writing turned on', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const [, first] = skeletonPackets()
      const delegate = recordingDelegate(async function* () {
        yield { data: first, isLast: false }
      })
      const management = recordingCamera(delegate)

      // @ts-expect-error: private access
      management.producerReferenceTime = true

      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()

      assert.deepEqual(dataEvents(client), [])
      assert.deepEqual(closeEvents(client), [
        { reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE, streamId: 1 },
      ])
      assert.deepEqual(callArguments(delegate.closeRecordingStream), [
        [1, HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
      ])

      const line = onlyArgument(error)
      assert.ok(line.includes('[HDS 192.0.2.1] Encountered unexpected error for recording stream 1: Error: '
        + 'The recording yielded a media fragment before any initialization segment.'))
    })

    it('sends nothing for an empty packet, which takes no sequence number, ends the stream at once at an empty last packet, and closes it as cancelled once the '
      + 'hub has left it open 12 seconds', async () => {
      const delegate = recordingDelegate(async function* () {
        yield packet(100)
        yield packet(0)
        yield packet(100)
        yield packet(0, true)
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()

      assert.deepEqual(chunks(client).map(({ endOfStream, metadata }) => ({ endOfStream, sequence: (metadata as { dataSequenceNumber: number }).dataSequenceNumber })), [
        { endOfStream: false, sequence: 1 },
        { endOfStream: false, sequence: 2 },
        { endOfStream: true, sequence: 3 },
      ])

      fakeTime.advance(CLOSE_WAIT)

      assert.deepEqual(closeEvents(client), [
        { reason: HDSProtocolSpecificErrorReason.CANCELLED, streamId: 1 },
      ])
    })

    it('stamps and serves each packet with data on a stamping camera, an empty packet taking no sequence number and an empty last packet ending the stream '
      + 'at once with no data', async () => {
      const [muxed, first, muxedSecond] = skeletonPackets()
      // The skeleton's packets without the muxer's own producer reference time boxes, as the library's recorder writes none.
      const initialization = muxed.subarray(0, muxed.length - 32)
      const second = muxedSecond.subarray(32)
      const delegate = recordingDelegate(async function* () {
        yield { data: initialization, isLast: false }
        yield { data: first, isLast: false }
        yield packet(0)
        yield { data: second, isLast: false }
        yield packet(0, true)
      })
      const { reporter } = problemsOf()
      const management = recordingCamera(delegate, oneSensor(reporter, delegate))
      const served = mock.method(ServedRecording.prototype, 'add')
      const writtenAt = Date.parse('2026-11-12T00:00:00.000Z')

      mock.method(Date, 'now', () => writtenAt)

      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()

      const sent = dataEvents(client).map(({ packets: [{ data }] }) => data as Buffer)

      assert.deepEqual(chunks(client).map(({ endOfStream, metadata }) => ({ endOfStream, sequence: (metadata as { dataSequenceNumber: number }).dataSequenceNumber })), [
        { endOfStream: false, sequence: 1 },
        { endOfStream: false, sequence: 2 },
        { endOfStream: false, sequence: 3 },
        { endOfStream: true, sequence: 4 },
      ])
      assert.equal(sent[1].subarray(0, 32).toString('hex'), '00000020707266740100001800000001ee9f8000000000000000000000000000')
      assert.deepEqual(sent[1].subarray(32), first)
      assert.equal(sent[2].subarray(0, 32).toString('hex'), '00000020707266740100001800000001ee9f800410666666000000000000f3d8')
      assert.deepEqual(sent[2].subarray(32), second)
      assert.equal(sent[3].length, 0)
      assert.deepEqual(callArguments(served).map(([written]) => written.bytes), sent)
    })

    it('tells the delegate of the hub\'s acknowledgement alone, aborts nothing and frees the camera', async () => {
      const delegate = recordingDelegate(async function* () {
        yield packet(100, true)
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()
      acknowledge(client)

      assert.deepEqual(callArguments(delegate.acknowledgeStream), [
        [1],
      ])
      assert.equal(delegate.closeRecordingStream.mock.callCount(), 0)
      assert.equal(signalOf(delegate).aborted, false)

      const next = open(client, 2)

      await settle()

      assert.equal(answer(client, next).status, HDSStatus.SUCCESS)
    })

    it('ignores an acknowledgement naming another stream, after its loop and while it runs', async () => {
      const finished = recordingDelegate(async function* () {
        yield packet(100, true)
      })
      const first = recordingCamera(finished)
      const firstClient = await DataStreamClient.connect(first.dataStreamManagement)

      open(firstClient)
      await settle()
      acknowledge(firstClient, 99)
      fakeTime.advance(CLOSE_WAIT)

      assert.equal(finished.acknowledgeStream.mock.callCount(), 0)
      assert.deepEqual(closeEvents(firstClient), [
        { reason: HDSProtocolSpecificErrorReason.CANCELLED, streamId: 1 },
      ])
      assert.deepEqual(callArguments(finished.closeRecordingStream), [
        [1, HDSProtocolSpecificErrorReason.CANCELLED],
      ])

      const held = deferred()
      const running = recordingDelegate(async function* () {
        yield packet(100)
        await held.promise
        yield packet(100, true)
      })
      const second = recordingCamera(running)
      const secondClient = await DataStreamClient.connect(second.dataStreamManagement)

      open(secondClient)
      await settle()
      acknowledge(secondClient, 99)
      held.resolve()
      await settle()

      assert.equal(running.acknowledgeStream.mock.callCount(), 0)
      assert.equal(signalOf(running).aborted, false)
      assert.deepEqual(chunks(secondClient).map(({ endOfStream }) => endOfStream), [false, true])
    })

    it('stops a recording at the hub\'s close: the delegate told its reason while the camera is busy, its signal aborted and no packet sent after', async () => {
      let reached = 0
      let released = false
      const delegate = recordingDelegate(async function* (_streamId, signal) {
        try {
          yield packet(100)
          await aborted(signal!)
          reached++
          yield packet(100)
          reached++
          yield packet(100, true)
        } finally {
          released = true
        }
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const atCall: unknown[] = []

      delegate.closeRecordingStream.mock.mockImplementation(() => {
        atCall.push({ aborted: signalOf(delegate).aborted, busy: recordingStreamOf(management) !== undefined })
      })

      open(client)
      await settle()
      hubClose(client, 99, HDSProtocolSpecificErrorReason.TIMEOUT)
      await settle()

      assert.equal(delegate.closeRecordingStream.mock.callCount(), 0)

      hubClose(client, 1, HDSProtocolSpecificErrorReason.TIMEOUT)
      await settle()

      assert.deepEqual(callArguments(delegate.closeRecordingStream), [
        [1, HDSProtocolSpecificErrorReason.TIMEOUT],
      ])
      assert.deepEqual(atCall, [
        { aborted: true, busy: true },
      ])
      assert.equal(released, true)
      assert.equal(reached, 1)
      assert.equal(dataEvents(client).length, 1)
      assert.equal(answer(client, open(client, 2)).status, HDSStatus.SUCCESS)
    })

    it('stops a recording when its connection closes: the delegate told with no reason while the camera is busy, its signal aborted', async () => {
      const delegate = recordingDelegate(async function* (_streamId, signal) {
        yield packet(100)
        await aborted(signal!)
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const other = await DataStreamClient.connect(management.dataStreamManagement)
      const atCall: unknown[] = []

      delegate.closeRecordingStream.mock.mockImplementation(() => {
        atCall.push({ aborted: signalOf(delegate).aborted, busy: recordingStreamOf(management) !== undefined })
      })

      open(client)
      await settle()
      client.closeSocket()
      await settle()

      assert.deepEqual(callArguments(delegate.closeRecordingStream), [
        [1, undefined],
      ])
      assert.deepEqual(atCall, [
        { aborted: true, busy: true },
      ])
      assert.equal(answer(other, open(other)).status, HDSStatus.SUCCESS)
    })

    it('reports a delegate\'s throw at a stream\'s close as the library\'s failure on the channel of a camera whose management holds its reporter, and logs '
      + 'it where the management holds none', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const { problems, reporter } = problemsOf()
      const failure = new Error('The delegate failed to close the recording.')
      // A recording that waits for its close, whose delegate throws as it is told of it.
      const closing = (): RecordingDelegate => {
        const delegate = recordingDelegate(async function* (_streamId, signal) {
          await aborted(signal!)
        })

        delegate.closeRecordingStream.mock.mockImplementation(() => {
          throw failure
        })

        return delegate
      }
      const reportingDelegate = closing()
      const reporting = recordingCamera(reportingDelegate, oneSensor(reporter, reportingDelegate))
      const legacy = recordingCamera(closing())
      const sentence = '[HDS 192.0.2.1] CameraRecordingDelegate failed to handle closing the stream 1: Error: The delegate failed to close the recording.'

      for (const management of [reporting, legacy]) {
        const client = await DataStreamClient.connect(management.dataStreamManagement)

        open(client)
        await settle()
        hubClose(client, 1, HDSProtocolSpecificErrorReason.NORMAL)
        await settle()
      }

      assert.deepEqual(problems.map(problem => ({ ...problem, sentence: problem.sentence.split('\n')[0] })), [
        {
          accessoryUUID: REPORTER_ACCESSORY_UUID,
          error: failure,
          kind: 'library-failure',
          level: 'error',
          sentence,
        },
      ])
      assert.deepEqual(callArguments(error).map(([line]) => String(line).split('\n')[0]), [sentence])
    })

    it('closes a recording with not allowed at a write of HomeKit Camera Active off, the close sent before the delegate hears it', async () => {
      const delegate = recordingDelegate(async function* (_streamId, signal) {
        yield packet(100)
        await aborted(signal!)
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const atCall: unknown[] = []

      delegate.closeRecordingStream.mock.mockImplementation(() => {
        atCall.push({
          busy: recordingStreamOf(management) !== undefined,
          closes: closeEvents(client),
        })
      })

      open(client)
      await settle()
      management.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).setValue(Characteristic.HomeKitCameraActive.OFF)

      assert.deepEqual(callArguments(delegate.closeRecordingStream), [
        [1, HDSProtocolSpecificErrorReason.NOT_ALLOWED],
      ])
      assert.deepEqual(atCall, [
        {
          busy: true,
          closes: [
            { reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED, streamId: 1 },
          ],
        },
      ])
    })

    it('closes a finished recording the hub does not acknowledge as cancelled 12 seconds after its loop, warning of one that ends without its last packet', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const marked = recordingDelegate(async function* () {
        yield packet(100, true)
      })
      const unmarked = recordingDelegate(async function* () {
        yield packet(100)
      })

      for (const delegate of [marked, unmarked]) {
        const management = recordingCamera(delegate)
        const client = await DataStreamClient.connect(management.dataStreamManagement)

        open(client)
        await settle()
        fakeTime.advance(11999)

        assert.deepEqual(closeEvents(client), [])
        assert.equal(delegate.closeRecordingStream.mock.callCount(), 0)

        fakeTime.advance(1)

        assert.deepEqual(closeEvents(client), [
          { reason: HDSProtocolSpecificErrorReason.CANCELLED, streamId: 1 },
        ])
        assert.deepEqual(callArguments(delegate.closeRecordingStream), [
          [1, HDSProtocolSpecificErrorReason.CANCELLED],
        ])
        assert.equal(signalOf(delegate).aborted, false)
      }

      assert.deepEqual(callArguments(warn), [
        ['[HDS 192.0.2.1] Delegate finished streaming for 1 without setting RecordingPacket.isLast. Can\'t notify Controller about endOfStream!'],
      ])
    })

    it('logs a delegate still running 10 seconds after its recording closed, and not one that settles at its signal', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const held = deferred()
      const ignoring = recordingDelegate(async function* () {
        yield packet(100)
        await held.promise
      })
      const settling = recordingDelegate(async function* (_streamId, signal) {
        yield packet(100)
        await aborted(signal!)
      })
      const first = recordingCamera(ignoring)
      const firstClient = await DataStreamClient.connect(first.dataStreamManagement)

      open(firstClient)
      await settle()
      hubClose(firstClient, 1, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()
      fakeTime.advance(9999)

      assert.equal(error.mock.callCount(), 0)

      fakeTime.advance(1)

      assert.deepEqual(callArguments(error), [
        [
          '[HDS %s] Recording download stream %d is still awaiting generator although stream was closed 10s ago! '
          + 'This is a programming mistake by the camera implementation which prevents freeing up resources.',
          '192.0.2.1',
          1,
        ],
      ])

      held.resolve()
      error.mock.resetCalls()

      const second = recordingCamera(settling)
      const secondClient = await DataStreamClient.connect(second.dataStreamManagement)

      open(secondClient)
      await settle()
      hubClose(secondClient, 1, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()
      fakeTime.advance(10000)

      assert.equal(error.mock.callCount(), 0)
    })

    it('closes a recording whose delegate throws with the reason it names, as an unexpected failure, or at 12 seconds for a closed socket', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const warn = mock.method(console, 'warn', () => undefined)
      const throwing = (failure: Error): RecordingDelegate => recordingDelegate(async function* () {
        yield packet(100)
        throw failure
      })
      const named = throwing(new HDSProtocolError(HDSProtocolSpecificErrorReason.TIMEOUT))
      const unexpected = throwing(new Error('The recording failed.'))
      const closedSocket = throwing(new HDSConnectionError('The socket closed.', HDSConnectionErrorType.CLOSED_SOCKET))

      for (const [delegate, reason] of [
        [named, HDSProtocolSpecificErrorReason.TIMEOUT],
        [unexpected, HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
      ] as const) {
        const management = recordingCamera(delegate)
        const client = await DataStreamClient.connect(management.dataStreamManagement)

        open(client)
        await settle()

        assert.deepEqual(closeEvents(client), [
          { reason, streamId: 1 },
        ])
        assert.deepEqual(callArguments(delegate.closeRecordingStream), [
          [1, reason],
        ])
      }

      const line = onlyArgument(error)
      assert.ok(line.includes('[HDS 192.0.2.1] Encountered unexpected error for recording stream 1: Error: The recording failed.'))
      error.mock.resetCalls()

      const management = recordingCamera(closedSocket)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()
      fakeTime.advance(11999)

      assert.deepEqual(closeEvents(client), [])
      assert.equal(closedSocket.closeRecordingStream.mock.callCount(), 0)

      fakeTime.advance(1)

      assert.deepEqual(closeEvents(client), [
        { reason: HDSProtocolSpecificErrorReason.CANCELLED, streamId: 1 },
      ])
      assert.deepEqual(callArguments(closedSocket.closeRecordingStream), [
        [1, HDSProtocolSpecificErrorReason.CANCELLED],
      ])
      assert.equal(error.mock.callCount(), 0)
      assert.equal(warn.mock.callCount(), 0)
    })

    it('closes a running recording as cancelled at destroy, the hub reading the close before its connection ends and the delegate told once, and reads '
      + 'no later frame', async () => {
      const delegate = recordingDelegate(async function* (_streamId, signal) {
        yield packet(100)
        await aborted(signal!)
        yield packet(100, true)
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const closesAtEnd: number[] = []

      client.socket.end.mock.mockImplementation(() => {
        closesAtEnd.push(closeEvents(client).length)
      })
      open(client)
      await settle()
      management.destroy()
      await settle()

      assert.deepEqual([
        closesAtEnd,
        closeEvents(client),
        dataEvents(client).length,
      ], [
        [1],
        [
          { reason: HDSProtocolSpecificErrorReason.CANCELLED, streamId: 1 },
        ],
        1,
      ])
      assert.deepEqual(callArguments(delegate.closeRecordingStream), [
        [1, HDSProtocolSpecificErrorReason.CANCELLED],
      ])

      acknowledge(client)
      client.closeSocket()

      assert.equal(delegate.acknowledgeStream.mock.callCount(), 0)
      assert.equal(delegate.closeRecordingStream.mock.callCount(), 1)
    })

    it('closes a running recording its delegate serves as cancelled at a factory reset, the delegate told once before the reset\'s calls', async () => {
      const held = deferred()
      const delegate = recordingDelegate(async function* () {
        yield packet(100)
        await held.promise
        yield packet(100, true)
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const updateRecordingActive = delegate.updateRecordingActive.bind(delegate)
      const told: string[] = []

      delegate.closeRecordingStream.mock.mockImplementation(() => {
        told.push('closeRecordingStream')
      })
      mock.method(delegate, 'updateRecordingActive', () => {
        told.push('updateRecordingActive')
        updateRecordingActive()
      })

      open(client)
      await settle()
      management.handleFactoryReset()
      held.resolve()
      await settle()

      assert.deepEqual([
        dataEvents(client).length,
        closeEvents(client),
        recordingStreamOf(management),
      ], [
        1,
        [
          { reason: HDSProtocolSpecificErrorReason.CANCELLED, streamId: 1 },
        ],
        undefined,
      ])
      assert.deepEqual(callArguments(delegate.closeRecordingStream), [
        [1, HDSProtocolSpecificErrorReason.CANCELLED],
      ])
      assert.deepEqual(told, ['closeRecordingStream', 'updateRecordingActive'])
    })

    it('writes nothing more to a socket that answers a chunk full until it drains, and ends the wait at the stream\'s close and at the socket\'s close, '
      + 'the socket\'s drain and close listeners back as they stood', async () => {
      // A camera recording a packet that spans several chunks and a last packet, over a connection whose socket answers each write full.
      const fullSocket = async (): Promise<{ client: DataStreamClient, delegate: RecordingDelegate, listeners: () => number[] }> => {
        const delegate = recordingDelegate(async function* () {
          yield packet(3 * MAX_CHUNK)
          yield packet(100, true)
        })
        const client = await DataStreamClient.connect(recordingCamera(delegate).dataStreamManagement)
        const { socket } = client

        socket.write.mock.mockImplementation(() => false)

        return {
          client,
          delegate,
          listeners: () => [
            socket.listenerCount('drain'),
            socket.listenerCount('close'),
          ],
        }
      }

      const drained = await fullSocket()
      const [drain, close] = drained.listeners()
      const before = drained.client.socket.write.mock.callCount()
      const written: number[] = []

      open(drained.client)
      await settle()
      written.push(drained.client.socket.write.mock.callCount() - before)

      assert.deepEqual(drained.listeners(), [drain + 1, close + 1])

      for (let count = 0; count < 4; count++) {
        drained.client.socket.emit('drain')
        await settle()
        written.push(drained.client.socket.write.mock.callCount() - before)
      }

      // The open's answer and the first chunk, then one chunk at each drain: the packet's second and third and the last packet's one, whose drain ends
      // the loop.
      assert.deepEqual(written, [2, 3, 4, 5, 5])
      assert.deepEqual(drained.listeners(), [drain, close])

      for (const end of ['stream', 'socket'] as const) {
        const { client, delegate, listeners } = await fullSocket()
        const counts = listeners()

        open(client)
        await settle()

        const sent = client.socket.write.mock.callCount()

        if (end === 'stream') {
          hubClose(client, 1, HDSProtocolSpecificErrorReason.CANCELLED)
        } else {
          client.closeSocket()
        }

        await settle()

        assert.deepEqual(listeners(), counts)
        assert.equal(client.socket.write.mock.callCount(), sent)
        assert.deepEqual(callArguments(delegate.closeRecordingStream), [
          [
            1,
            end === 'stream'
              ? HDSProtocolSpecificErrorReason.CANCELLED
              : undefined,
          ],
        ])
      }
    })

    it('settles a drain wait when its connection closes, the socket emitting its close at the end timer\'s destroy, and leaves nothing subscribed', async () => {
      const delegate = recordingDelegate(async function* () {
        yield packet(3 * MAX_CHUNK)
        yield packet(100, true)
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const { socket } = client
      const listeners = (): number[] => [
        socket.listenerCount('drain'),
        socket.listenerCount('close'),
      ]
      const counts = listeners()

      socket.write.mock.mockImplementation(() => false)
      open(client)
      await settle()

      const stream = recordingStreamOf(management)

      client.connection.close()
      await settle()

      // A socket that is ending emits no drain, and the wait stands until the end timer's destroy closes the socket.
      assert.equal(socket.end.mock.callCount(), 1)
      assert.deepEqual(listeners(), [counts[0] + 1, counts[1] + 1])

      fakeTime.advance(5000)
      await settle()

      assert.equal(socket.destroy.mock.callCount(), 1)
      assert.deepEqual(listeners(), counts)
      // The loop has left the wait and exited, which clears its controller.
      assert.equal((stream as { loop?: AbortController }).loop, undefined)
      assert.deepEqual(callArguments(delegate.closeRecordingStream), [
        [1, undefined],
      ])
    })

    it('closes a recording as cancelled once its wait on a full socket that never drains lasts the close wait, telling the delegate once, with the '
      + 'socket\'s listeners back, the loop ended, the wait\'s timer keeping no process alive and the camera free for the next open', async () => {
      const delegate = recordingDelegate(async function* () {
        yield packet(3 * MAX_CHUNK)
        yield packet(100, true)
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const { socket } = client
      const listeners = (): number[] => [
        socket.listenerCount('drain'),
        socket.listenerCount('close'),
      ]
      const counts = listeners()
      const timers = mock.method(globalThis, 'setTimeout')

      socket.write.mock.mockImplementation(() => false)
      open(client)
      await settle()

      const stream = recordingStreamOf(management)

      fakeTime.advance(CLOSE_WAIT - 1)
      await settle()

      assert.deepEqual([
        closeEvents(client),
        callArguments(delegate.closeRecordingStream),
      ], [
        [],
        [],
      ])

      fakeTime.advance(1)
      await settle()

      // Each timer of the close wait the row armed, read through the handle setTimeout answered: the wait's own, and no other.
      const limits = callArguments(timers).flatMap(([, delay], index) => (delay === CLOSE_WAIT)
        ? [timers.mock.calls[index].result as ReturnType<typeof setTimeout>]
        : [])

      assert.deepEqual([
        closeEvents(client),
        listeners(),
        (stream as { loop?: AbortController }).loop,
        limits.map(limit => limit.hasRef()),
      ], [
        [
          { reason: HDSProtocolSpecificErrorReason.CANCELLED, streamId: 1 },
        ],
        counts,
        undefined,
        [false],
      ])
      assert.deepEqual(callArguments(delegate.closeRecordingStream), [
        [1, HDSProtocolSpecificErrorReason.CANCELLED],
      ])

      const next = open(client, 2)

      await settle()

      assert.equal(answer(client, next).status, HDSStatus.SUCCESS)
    })

    it('gives each wait on a full socket the whole close wait, a drain inside the first leaving the stream open past its bound and the next full answer '
      + 'closing it as cancelled once at its own', async () => {
      const delegate = recordingDelegate(async function* (_streamId, signal) {
        yield packet(3 * MAX_CHUNK)
        await aborted(signal!)
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      // The closes the hub was sent and the delegate heard so far, which read empty while the stream is open.
      const closes = (): unknown[] => [
        closeEvents(client),
        [
          ...callArguments(delegate.closeRecordingStream),
        ],
      ]

      client.socket.write.mock.mockImplementation(() => false)
      open(client)
      await settle()

      // A drain a second short of the first wait's bound sends the next chunk, which the socket answers full again.
      fakeTime.advance(CLOSE_WAIT - 1000)
      client.socket.emit('drain')
      await settle()
      fakeTime.advance(1000)
      await settle()

      const pastFirst = closes()

      fakeTime.advance(CLOSE_WAIT - 2000)
      await settle()

      const insideSecond = closes()

      fakeTime.advance(1000)
      await settle()

      assert.deepEqual([
        pastFirst,
        insideSecond,
        closes(),
      ], [
        [[], []],
        [[], []],
        [
          [
            { reason: HDSProtocolSpecificErrorReason.CANCELLED, streamId: 1 },
          ],
          [
            [1, HDSProtocolSpecificErrorReason.CANCELLED],
          ],
        ],
      ])
    })

    it('leaves no timer behind at a hub\'s close during a wait on a full socket, the delegate told once with the hub\'s reason and no close sent', async () => {
      const delegate = recordingDelegate(async function* () {
        yield packet(3 * MAX_CHUNK)
        yield packet(100, true)
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const timers = fakeTime.pending

      client.socket.write.mock.mockImplementation(() => false)
      open(client)
      await settle()
      hubClose(client, 1, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()

      const left = fakeTime.pending

      fakeTime.advance(CLOSE_WAIT)
      await settle()

      assert.deepEqual([
        left,
        closeEvents(client),
        callArguments(delegate.closeRecordingStream),
      ], [
        timers,
        [],
        [
          [1, HDSProtocolSpecificErrorReason.NORMAL],
        ],
      ])
    })

    it('releases the delegate\'s recording at the break that follows its last packet', async () => {
      let released = false
      const delegate = recordingDelegate(async function* () {
        try {
          yield packet(100, true)
          yield packet(100)
        } finally {
          released = true
        }
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()

      assert.equal(released, true)
    })

    it('answers each open on a running recording\'s own connection by the open\'s checks, the recording running on', async () => {
      const delegate = recordingDelegate(async function* (_streamId, signal) {
        yield packet(100)
        await aborted(signal!)
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()

      const second = open(client, 2)
      const snapshot = open(client, 3, { type: 'ipcamera.snapshot' })

      management.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.INACTIVE)
      await settle()

      const switchedOff = open(client, 4)

      assert.deepEqual([second, snapshot, switchedOff].map(id => answer(client, id)), [
        { reason: HDSProtocolSpecificErrorReason.BUSY, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR },
        { reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR },
        { reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR },
      ])
      assert.notEqual(recordingStreamOf(management), undefined)
      assert.equal(delegate.closeRecordingStream.mock.callCount(), 0)
    })

    it('refuses an open as not allowed unless recording is active and the camera is on, and lets one through with both', async () => {
      const answers: unknown[] = []

      for (const recordingActive of [false, true]) {
        for (const cameraActive of [false, true]) {
          const management = recordingCamera(recordingDelegate(async function* () {
            yield packet(100, true)
          }))

          management.recordingManagementService.getCharacteristic(Characteristic.Active)
            .setValue(recordingActive ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE)
          management.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive)
            .setValue(cameraActive ? Characteristic.HomeKitCameraActive.ON : Characteristic.HomeKitCameraActive.OFF)

          const client = await DataStreamClient.connect(management.dataStreamManagement)

          answers.push(answer(client, open(client)))
        }
      }

      const notAllowed = { reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR }

      assert.deepEqual(answers, [
        notAllowed,
        notAllowed,
        notAllowed,
        { reason: HDSStatus.SUCCESS, status: HDSStatus.SUCCESS },
      ])
    })

    it('refuses an open by the first check it fails: target, recording allowed, busy, configuration, a later check failing too where it can', async () => {
      const delegate = recordingDelegate(async function* (_streamId, signal) {
        yield packet(100)
        await aborted(signal!)
      })
      const management = recordingCamera(delegate)
      const recording = await DataStreamClient.connect(management.dataStreamManagement)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const refused = (overrides: Record<string, unknown> = {}): { reason?: number, status?: number } => answer(client, open(client, 2, overrides))
      const specificError = (reason: HDSProtocolSpecificErrorReason): { reason: number, status: number } => ({
        reason,
        status: HDSStatus.PROTOCOL_SPECIFIC_ERROR,
      })

      open(recording)
      await settle()

      assert.deepEqual(refused(), specificError(HDSProtocolSpecificErrorReason.BUSY))

      // A factory reset closes the running recording, clears the configuration and switches recording off.
      management.handleFactoryReset()

      assert.deepEqual(refused({ target: 'accessory' }), specificError(HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE))
      assert.deepEqual(refused(), specificError(HDSProtocolSpecificErrorReason.NOT_ALLOWED))

      management.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)
      await settle()

      // HomeKit Camera Active off refuses an open as not allowed.
      management.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).setValue(Characteristic.HomeKitCameraActive.OFF)

      assert.deepEqual(refused(), specificError(HDSProtocolSpecificErrorReason.NOT_ALLOWED))

      management.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).setValue(Characteristic.HomeKitCameraActive.ON)

      assert.deepEqual(refused(), specificError(HDSProtocolSpecificErrorReason.INVALID_CONFIGURATION))
    })

    it('lets a stream go from its route and the camera at a delegate\'s synchronous throw, and a route go from the management at its connection\'s close', async () => {
      mock.method(console, 'error', () => undefined)

      const delegate = recordingDelegate(() => {
        throw new Error('The recording could not start.')
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()

      // @ts-expect-error: private access
      const routes: Map<unknown, { streams: Map<number, unknown> }> = management.routes

      assert.equal(routes.get(client.connection)?.streams.size, 0)
      assert.equal(recordingStreamOf(management), undefined)

      client.closeSocket()

      assert.equal(routes.size, 0)
    })

    it('serves a second recording on one connection after the first, its acknowledgement its own', async () => {
      const delegate = recordingDelegate(async function* () {
        yield packet(100, true)
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()
      acknowledge(client)

      assert.deepEqual(answer(client, open(client, 9, { type: 'ipcamera.snapshot' })), {
        reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE,
        status: HDSStatus.PROTOCOL_SPECIFIC_ERROR,
      })

      open(client, 2)
      await settle()
      acknowledge(client, 2)
      fakeTime.advance(CLOSE_WAIT)

      assert.deepEqual(callArguments(delegate.acknowledgeStream), [
        [1],
        [2],
      ])
      assert.deepEqual(closeEvents(client), [])
    })

    it('closes a recording as an unexpected failure when its release at the last packet throws, after the end was sent', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const delegate = recordingDelegate(async function* () {
        try {
          yield packet(100, true)
        } finally {
          // eslint-disable-next-line no-unsafe-finally
          throw new Error('The recording could not be released.')
        }
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()

      const topics = client.written.slice(2).map(({ header, message }) => [header.event, message.endOfStream ?? message.reason])

      assert.deepEqual(topics, [
        [Topics.DATA, true],
        [Topics.CLOSE, HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
      ])
      assert.deepEqual(callArguments(delegate.closeRecordingStream), [
        [1, HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
      ])

      const line = onlyArgument(error)
      assert.ok(line.includes('[HDS 192.0.2.1] Encountered unexpected error for recording stream 1: Error: The recording could not be released.'))
    })

    it('keeps the error of a recording\'s packet over the error of its release', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const delegate = recordingDelegate(async function* () {
        try {
          yield undefined as unknown as RecordingPacket
        } finally {
          // eslint-disable-next-line no-unsafe-finally
          throw new Error('The recording could not be released.')
        }
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()

      const line = onlyArgument(error)
      assert.ok(line.includes('[HDS 192.0.2.1] Encountered unexpected error for recording stream 1: TypeError: '))
      assert.ok(!line.includes('The recording could not be released.'))
      assert.deepEqual(closeEvents(client), [
        { reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE, streamId: 1 },
      ])
      assert.deepEqual(callArguments(delegate.closeRecordingStream), [
        [1, HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
      ])
    })

    it('streams a synchronous recording, an array or a generator of promised packets, as it streams a generator', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const warn = mock.method(console, 'warn', () => undefined)
      const array = recordingDelegate(() => [
        packet(100),
        packet(100, true),
      ] as unknown as AsyncGenerator<RecordingPacket>)
      const promised = recordingDelegate(function* () {
        yield Promise.resolve(packet(100))
        yield Promise.resolve(packet(100, true))
      } as unknown as RecordingRequest)

      for (const delegate of [array, promised]) {
        const management = recordingCamera(delegate)
        const client = await DataStreamClient.connect(management.dataStreamManagement)

        open(client)
        await settle()
        acknowledge(client)

        assert.deepEqual(chunks(client).map(({ endOfStream, metadata }) => [(metadata as { dataSequenceNumber: number }).dataSequenceNumber, endOfStream]), [
          [1, false],
          [2, true],
        ])
        assert.deepEqual(callArguments(delegate.acknowledgeStream), [
          [1],
        ])
      }

      assert.equal(error.mock.callCount(), 0)
      assert.equal(warn.mock.callCount(), 0)
    })
  })

  describe('a recording\'s timers', () => {
    afterEach(() => {
      fakeTime.uninstall()
    })

    it('leaves no timer holding the process once a recording closes at the hub\'s acknowledgement, the hub\'s close or the connection\'s close', async () => {
      const finished = recordingDelegate(async function* () {
        yield packet(100)
        yield packet(100, true)
      })
      // Parked on its signal: each close comes while the loop runs and arms the watchdog the loop's exit clears.
      const parked = recordingDelegate(async function* (_streamId, signal) {
        yield packet(100)
        await aborted(signal!)
      })
      const closes: [RecordingDelegate, (client: DataStreamClient) => void][] = [
        [
          finished,
          client => acknowledge(client),
        ],
        [
          parked,
          client => hubClose(client, 1, HDSProtocolSpecificErrorReason.NORMAL),
        ],
        [
          parked,
          client => client.closeSocket(),
        ],
      ]

      // The fake clock, installed after the connect, counts each timer armed through the global setTimeout from then on, referenced or not, and none armed
      // through Node's own timers, as the runner's are. The count at the close reads the recording's timers alone.
      for (const [delegate, close] of closes) {
        const management = recordingCamera(delegate)
        const client = await DataStreamClient.connect(management.dataStreamManagement)

        fakeTime.install({
          fake: ['setTimeout'],
        })

        const before = fakeTime.pending

        open(client)
        await settle()
        close(client)
        await settle()

        assert.equal(fakeTime.pending, before)
        fakeTime.uninstall()
      }
    })
  })

  describe('a recording\'s failures that reach the process', () => {
    // The listener collects each rejection no handler takes during a row, any of which would end a Homebridge process.
    const unhandled: unknown[] = []
    const collect = (reason: unknown): void => {
      unhandled.push(reason)
    }

    // The debug lines of the data stream server, whose dispatch reports a handler that throws, and of the recording management, which reports a failed
    // return of a closed recording.
    let logged: string[]

    beforeEach(() => {
      fakeTime.install({
        fake: ['setTimeout'],
      })
      unhandled.length = 0
      process.on('unhandledRejection', collect)
      logged = captureDebug('HAP-NodeJS:DataStream:Server', 'HAP-NodeJS:Camera:RecordingManagement')
    })

    afterEach(() => {
      process.off('unhandledRejection', collect)
      fakeTime.uninstall()
      mock.reset()
    })

    // An answer whose iterator is an object of its own with no return: it hands one packet and then waits for the row.
    function iterableWithoutReturn(held: Promise<void>): AsyncGenerator<RecordingPacket> {
      return {
        [Symbol.asyncIterator]: () => {
          let sent = false

          return {
            next: async (): Promise<IteratorResult<RecordingPacket>> => {
              if (!sent) {
                sent = true

                return {
                  done: false,
                  value: packet(100),
                }
              }

              await held

              return { done: true, value: undefined }
            },
          }
        },
      } as unknown as AsyncGenerator<RecordingPacket>
    }

    // An answer that is its own iterator, handing one packet and then waiting, with the return the row gives it.
    function selfIterator(onReturn: () => unknown): AsyncGenerator<RecordingPacket> {
      let sent = false
      const iterator = {
        [Symbol.asyncIterator]: () => iterator,
        next: async (): Promise<IteratorResult<RecordingPacket>> => {
          if (!sent) {
            sent = true

            return {
              done: false,
              value: packet(100),
            }
          }

          return new Promise(() => undefined)
        },
        return: onReturn,
      }

      return iterator as unknown as AsyncGenerator<RecordingPacket>
    }

    it('ends a stream whose open\'s answer finds its connection closing, with no close event, nothing told to the delegate and nothing unhandled', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const error = mock.method(console, 'error', () => undefined)
      const delegate = recordingDelegate(async function* () {
        yield packet(100, true)
      })
      const management = recordingCamera(delegate)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const other = await DataStreamClient.connect(management.dataStreamManagement)

      management.dataStreamManagement.onEventMessage('test', 'shut', connection => connection.close())
      client.send(client.eventFrame('test', 'shut'), client.requestFrame(Protocols.DATA_SEND, Topics.OPEN, OPEN_RECORDING))
      await settle()

      assert.deepEqual(unhandled, [])
      assert.equal(delegate.handleRecordingStreamRequest.mock.callCount(), 0)
      assert.equal(recordingStreamOf(management), undefined)

      client.closeSocket()

      assert.deepEqual(closeEvents(client), [])
      assert.equal(delegate.closeRecordingStream.mock.callCount(), 0)
      assert.equal(answer(other, open(other)).status, HDSStatus.SUCCESS)
      assert.equal(warn.mock.callCount(), 0)
      assert.equal(error.mock.callCount(), 0)
    })

    describe('a recording whose answer is not a generator', () => {
      it('frees the camera with the delegate told at the hub\'s close, the library\'s close and the connection\'s close of an iterator with no return', async () => {
        const held = deferred()
        const delegate = recordingDelegate(() => iterableWithoutReturn(held.promise))
        const hub = recordingCamera(delegate)
        const hubClient = await DataStreamClient.connect(hub.dataStreamManagement)

        open(hubClient)
        await settle()
        hubClose(hubClient, 1, HDSProtocolSpecificErrorReason.NORMAL)
        await settle()

        assert.equal(answer(hubClient, open(hubClient, 2)).status, HDSStatus.SUCCESS)

        const library = recordingCamera(delegate)
        const libraryClient = await DataStreamClient.connect(library.dataStreamManagement)

        open(libraryClient)
        await settle()

        assert.equal(
          await library.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).handleSetRequest(Characteristic.HomeKitCameraActive.OFF),
          undefined,
        )
        assert.deepEqual(closeEvents(libraryClient), [
          { reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED, streamId: 1 },
        ])
        assert.equal(recordingStreamOf(library), undefined)

        const connection = recordingCamera(delegate)
        const connectionClient = await DataStreamClient.connect(connection.dataStreamManagement)
        const other = await DataStreamClient.connect(connection.dataStreamManagement)

        open(connectionClient)
        await settle()

        assert.doesNotThrow(() => connectionClient.closeSocket())
        assert.equal(answer(other, open(other)).status, HDSStatus.SUCCESS)
        assert.deepEqual(callArguments(delegate.closeRecordingStream), [
          [1, HDSProtocolSpecificErrorReason.NORMAL],
          [1, HDSProtocolSpecificErrorReason.NOT_ALLOWED],
          [1, undefined],
        ])
        assert.ok(logged.some(item => isDeepStrictEqual(item, '[192.0.2.1] DataStream connection closed')))
        assert.ok(logged.some(item => isDeepStrictEqual(item, '[HDS 192.0.2.1] Received DATA_SEND CLOSE for streamId 1 with reason NORMAL')))
        assert.ok(!logged.join('\n').includes('TypeError'))
        assert.deepEqual(unhandled, [])
      })

      it('frees the camera with the delegate told at an iterator whose next rejects and at a delegate answering a promise, closing as unexpected', async () => {
        const error = mock.method(console, 'error', () => undefined)
        const rejecting = recordingDelegate(() => ({
          [Symbol.asyncIterator]: () => ({
            next: async (): Promise<IteratorResult<RecordingPacket>> => {
              throw new Error('The recording failed.')
            },
          }),
        }) as unknown as AsyncGenerator<RecordingPacket>)
        const promising = recordingDelegate((async () => packet(100, true)) as unknown as RecordingRequest)

        for (const delegate of [rejecting, promising]) {
          const management = recordingCamera(delegate)
          const client = await DataStreamClient.connect(management.dataStreamManagement)

          open(client)
          await settle()

          assert.deepEqual(closeEvents(client), [
            { reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE, streamId: 1 },
          ])
          assert.equal(recordingStreamOf(management), undefined)
          assert.deepEqual(callArguments(delegate.closeRecordingStream), [
            [1, HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
          ])
        }

        const [failed, refused] = callArguments(error).map(([line]) => line)

        assert.deepEqual(callArguments(error), [
          [failed],
          [refused],
        ])
        assert.ok(failed.includes('[HDS 192.0.2.1] Encountered unexpected error for recording stream 1: Error: The recording failed.'))
        assert.ok(refused.includes('[HDS 192.0.2.1] Encountered unexpected error for recording stream 1: TypeError: '))
        assert.deepEqual(unhandled, [])
      })

      it('frees the camera with the delegate told at the hub\'s close of an iterator whose return throws, answers a plain object or rejects', async () => {
        const throwing = recordingDelegate(() => selfIterator(() => {
          throw new Error('The recording could not stop.')
        }))
        const plain = recordingDelegate(() => selfIterator(() => ({ done: true, value: undefined })))
        const rejecting = recordingDelegate(() => selfIterator(async () => {
          throw new Error('The recording could not stop.')
        }))

        for (const [delegate, failed] of [
          [throwing, true],
          [plain, false],
          [rejecting, true],
        ] as const) {
          const management = recordingCamera(delegate)
          const client = await DataStreamClient.connect(management.dataStreamManagement)

          logged.length = 0
          open(client)
          await settle()
          hubClose(client, 1, HDSProtocolSpecificErrorReason.NORMAL)
          await settle()

          assert.deepEqual(callArguments(delegate.closeRecordingStream), [
            [1, HDSProtocolSpecificErrorReason.NORMAL],
          ])
          assert.equal(answer(client, open(client, 2)).status, HDSStatus.SUCCESS)
          assert.equal(logged.join('\n').includes('Error while closing the recording of stream 1: Error: The recording could not stop.'), failed)
        }

        assert.deepEqual(unhandled, [])
      })

      it('takes one iterator from a recording that makes a fresh one at each call, and asks that one to stop at the hub\'s close', async () => {
        let made = 0
        let returned = 0
        const delegate = recordingDelegate(() => ({
          [Symbol.asyncIterator]: () => {
            let sent = false

            made++

            return {
              next: async (): Promise<IteratorResult<RecordingPacket>> => {
                if (!sent) {
                  sent = true

                  return {
                    done: false,
                    value: packet(100),
                  }
                }

                return new Promise(() => undefined)
              },
              return: async (): Promise<IteratorResult<RecordingPacket>> => {
                returned++

                return { done: true, value: undefined }
              },
            }
          },
        }) as unknown as AsyncGenerator<RecordingPacket>)
        const management = recordingCamera(delegate)
        const client = await DataStreamClient.connect(management.dataStreamManagement)

        open(client)
        await settle()
        hubClose(client, 1, HDSProtocolSpecificErrorReason.NORMAL)
        await settle()

        assert.equal(made, 1)
        assert.equal(returned, 1)
        assert.deepEqual(callArguments(delegate.closeRecordingStream), [
          [1, HDSProtocolSpecificErrorReason.NORMAL],
        ])
        assert.deepEqual(unhandled, [])
      })

      it('streams an answer whose async iterator method reads undefined or null by its iterator, and closes at a non-object with the library\'s sentence', async () => {
        const error = mock.method(console, 'error', () => undefined)

        for (const method of [undefined, null]) {
          const synchronous = recordingDelegate(() => ({
            [Symbol.asyncIterator]: method,
            * [Symbol.iterator]() {
              yield packet(100)
              yield packet(100, true)
            },
          }) as unknown as AsyncGenerator<RecordingPacket>)
          const management = recordingCamera(synchronous)
          const client = await DataStreamClient.connect(management.dataStreamManagement)

          open(client)
          await settle()
          acknowledge(client)

          assert.deepEqual(chunks(client).map(({ endOfStream }) => endOfStream), [false, true])
          assert.deepEqual(callArguments(synchronous.acknowledgeStream), [
            [1],
          ])
        }

        for (const value of [undefined, 'a recording']) {
          const delegate = recordingDelegate(() => value as unknown as AsyncGenerator<RecordingPacket>)
          const refused = recordingCamera(delegate)
          const refusedClient = await DataStreamClient.connect(refused.dataStreamManagement)

          open(refusedClient)
          await settle()

          assert.deepEqual(closeEvents(refusedClient), [
            { reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE, streamId: 1 },
          ])
          assert.equal(recordingStreamOf(refused), undefined)
          assert.deepEqual(callArguments(delegate.closeRecordingStream), [
            [1, HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
          ])
        }

        const sentence = '[HDS 192.0.2.1] Encountered unexpected error for recording stream 1: TypeError: '
          + 'The recording delegate answered a value that is neither an async iterable nor an iterable.'

        const [first, second] = callArguments(error).map(([line]) => line)

        assert.deepEqual(callArguments(error), [
          [first],
          [second],
        ])
        assert.ok(first.includes(sentence))
        assert.ok(second.includes(sentence))
        assert.deepEqual(unhandled, [])
      })

      // The delegate is typed against the interface with no cast, and the spec typecheck reads whether the interface takes an async iterable that is no
      // generator.
      it('streams a recording a delegate answers as a readable stream, an async iterable that is no generator', async () => {
        const delegate = recordingDelegate(() => new ReadableStream<RecordingPacket>({
          start(controller) {
            controller.enqueue(packet(100))
            controller.enqueue(packet(100, true))
            controller.close()
          },
        }))
        const management = recordingCamera(delegate)
        const client = await DataStreamClient.connect(management.dataStreamManagement)

        open(client)
        await settle()
        acknowledge(client)

        assert.deepEqual(chunks(client).map(({ endOfStream }) => endOfStream), [false, true])
        assert.deepEqual(callArguments(delegate.acknowledgeStream), [
          [1],
        ])
        assert.equal(recordingStreamOf(management), undefined)
        assert.deepEqual(unhandled, [])
      })
    })
  })

  describe('a snapshot over a data stream connection', () => {
    const PICTURE = crypto.randomBytes(1000)

    // The cameras a row builds, removed after it. No stream or policy outlives its row.
    const cameras: CameraController[] = []

    beforeEach(() => {
      fakeTime.install({
        fake: ['setTimeout'],
      })
    })

    afterEach(() => {
      for (const camera of cameras.splice(0)) {
        camera.handleControllerRemoved()
      }

      mock.reset()
      fakeTime.uninstall()
    })

    type SnapshotHandler = CameraStreamingDelegate['handleSnapshotRequest']

    type SnapshotDelegate = RecordingDelegate & { handleSnapshotRequest: Mock<SnapshotHandler> }

    type SnapshotFunction = (request: CameraSnapshotRequest, signal: AbortSignal) => Promise<Buffer>

    // The calls of a camera's recording delegate a row reads, each a spy.
    type RecordingCalls = { [Method in 'acknowledgeStream' | 'closeRecordingStream' | 'handleRecordingStreamRequest']: Mock<(...args: any[]) => any> }

    /* A recording camera, handed a published context, its recording switched on and its services kept, whose snapshots are answered with the row's
     * picture, each call a spy. With the capabilities block the block's snapshot function answers them, the camera keeping the legacy delegate its fixture
     * gives, and it records from its camera buffer on demand, its recorded tier marked keepRunning and holding a keyframe, which its recorder serves a
     * recording from at once. It lists the fixture's two sensors, recording the first and viewing the second alone, or the first alone where the row asks
     * for a camera of one sensor. A legacy camera, when the row asks for one, answers them through its delegate's handler and records through that delegate,
     * whose recording yields an initialization segment and then waits on its signal. The delegate is handed to no camera with the block, and the function
     * to no legacy camera.
     */
    function snapshotCamera(capabilities = true, picture = PICTURE, alone = false): {
      camera: CameraController
      delegate: SnapshotDelegate
      management: RecordingManagement
      map: CameraControllerServiceMap
      recording: RecordingCalls
      snapshot: Mock<SnapshotFunction>
    } {
      const delegate: SnapshotDelegate = Object.assign(recordingDelegate(async function* (_streamId, signal) {
        yield { data: skeletonPackets()[0], isLast: false }
        await aborted(signal!)
      }), {
        handleSnapshotRequest: mock.fn<SnapshotHandler>((_request, callback) => callback(undefined, picture)),
      })
      const snapshot = mock.fn<SnapshotFunction>(async () => picture)
      const buffered = bufferCamera({ prebuffer: false })
      const [recordedSensor] = buffered.options.cameraCapabilities.videoSensors

      recordedSensor.tiers = recordedSensor.tiers.map(tier => keptRunning(tier, tier.id === 1))

      const camera = new CameraController(capabilities
        ? {
            ...buffered.options,
            cameraCapabilities: {
              ...buffered.options.cameraCapabilities,
              snapshot,
              videoSensors: alone
                ? [recordedSensor]
                : buffered.options.cameraCapabilities.videoSensors,
            },
          }
        : createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      cameras.push(camera)

      const map = camera.constructServices()

      camera.configureServices()
      handPublishedContext(camera)

      const management = camera.recordingManagement!

      if (!capabilities) {
        management.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
        management.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)

        return {
          camera,
          delegate,
          management,
          map,
          recording: delegate,
          snapshot,
        }
      }

      const recorder = management.delegate as BufferRecorder

      management.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(Characteristic.Active.ACTIVE)
      buffered.stream().write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
      frames(buffered.stream(), 0, 1)

      return {
        camera,
        delegate,
        management,
        map,
        recording: Object.assign(recorder, {
          acknowledgeStream: mock.fn(recorder.acknowledgeStream.bind(recorder)),
          closeRecordingStream: mock.fn(recorder.closeRecordingStream.bind(recorder)),
          handleRecordingStreamRequest: mock.fn(recorder.handleRecordingStreamRequest.bind(recorder)),
        }),
        snapshot,
      }
    }

    function openSnapshot(client: DataStreamClient, streamId = 2, metadata: Record<string, unknown> = { imageHeight: 360, imageWidth: 640, reason: 1 }): number {
      return client.request(Protocols.DATA_SEND, Topics.OPEN, {
        metadata,
        reason: 'snapshot',
        streamId,
        target: 'controller',
        type: 'ipcamera.snapshot',
      })
    }

    function streamEvents(client: DataStreamClient, topic: string, streamId = 2): Record<string, any>[] {
      return client.events(Protocols.DATA_SEND, topic).filter(event => event.streamId === streamId)
    }

    it('waits for the hub\'s acknowledgement of a sent snapshot on a timer that keeps no process alive', async () => {
      const { management } = snapshotCamera()
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const timers = mock.method(globalThis, 'setTimeout')

      openSnapshot(client)
      await settle()

      // The wait is the 12 second timer the sent snapshot armed, read through the handle setTimeout answered.
      const wait = callArguments(timers).findLastIndex(([, delay]) => delay === CLOSE_WAIT)

      assert.equal(streamEvents(client, Topics.DATA).length, 1)
      assert.ok(wait >= 0)
      assert.equal((timers.mock.calls[wait].result as ReturnType<typeof setTimeout>).hasRef(), false)
    })

    it('refuses a recording open and a snapshot open as unexpected failures on a connection whose dataSend another handler holds, asking the recorder '
      + 'nothing and making no snapshot stream, with one debug line each', async () => {
      const logged = captureDebug('HAP-NodeJS:Camera:RecordingManagement')

      const { management, snapshot } = snapshotCamera()
      const admit = mock.method(management.delegate as BufferRecorder, 'admit')
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      mock.method(client.connection, 'addProtocolHandler', () => false)

      const answers = [
        open(client, 1),
        openSnapshot(client, 2),
      ].map(id => answer(client, id))

      await settle()

      const unexpected = { reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR }

      assert.deepEqual(answers, [unexpected, unexpected])
      assert.deepEqual([
        callArguments(admit),
        callArguments(snapshot),
        recordingStreamOf(management),
      ], [[], [], undefined])
      // @ts-expect-error: private access
      assert.equal(management.snapshotStreams.size, 0)

      const rejections = logged.filter(line => line.includes('as another handler holds'))

      assert.equal(rejections.length, 2)
      assert.ok(rejections[0].includes('[HDS 192.0.2.1] Rejecting DATA_SEND OPEN of stream 1 as another handler holds the connection\'s dataSend.'))
      assert.ok(rejections[1].includes('[HDS 192.0.2.1] Rejecting DATA_SEND OPEN of stream 2 as another handler holds the connection\'s dataSend.'))
    })

    it('publishes a recording\'s plain lines, each a kind and a sentence alone, and a snapshot\'s own event, naming its camera, side by side on the debug name '
      + 'they share', async () => {
      const { management } = snapshotCamera()
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const events = captureDebugEvents('HAP-NodeJS:Camera:RecordingManagement')

      open(client)
      await settle()
      openSnapshot(client, 1)
      await settle()

      const sent = streamEvents(client, Topics.DATA, 1).map(({ endOfStream, packets: [{ data, metadata }] }) =>
        `Sending DATA_SEND DATA for stream 1 with metadata: ${inspectInline(metadata)} and length ${data.length}; EoS: ${endOfStream}`)

      assert.ok(sent.length > 0)
      assert.deepEqual(events, [
        ...[
          'HDS DATA_SEND Open with reason \'motion\'.',
          'Sending DATA_SEND OPEN response for streamId 1',
          ...sent,
        ].map(text => ({ kind: 'line', sentence: `[HDS 192.0.2.1] ${text}` })),
        {
          accessoryUUID: NUMBERED_ACCESSORY_UUID,
          kind: 'snapshot-open-busy',
          remoteAddress: '192.0.2.1',
          sentence: '[HDS 192.0.2.1] Rejecting DATA_SEND OPEN of snapshot stream 1 as the connection already runs a stream with that ID.',
          streamId: 1,
        },
      ])
    })

    it('answers a snapshot open with one data event carrying no data type while a recording runs on the same connection', async () => {
      const { management, snapshot } = snapshotCamera()
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      open(client)
      await settle()

      const id = openSnapshot(client)

      await settle()

      assert.deepEqual(answer(client, id), { reason: HDSStatus.SUCCESS, status: HDSStatus.SUCCESS })

      const [[{ keyframe }, signal]] = callArguments(snapshot)

      assert.deepEqual(callArguments(snapshot), [
        [
          {
            height: 360,
            keyframe,
            reason: ResourceRequestReason.EVENT,
            sensorUUID: FIRST_VIDEO_SENSOR.uuid.toLowerCase(),
            width: 640,
          },
          signal,
        ],
      ])
      assert.partialDeepStrictEqual(keyframe, { height: 36, width: 64 })
      assert.ok(signal instanceof AbortSignal)
      assert.deepEqual(streamEvents(client, Topics.DATA), [
        {
          endOfStream: true,
          packets: [
            {
              data: PICTURE,
              metadata: {
                dataChunkSequenceNumber: 1,
                dataSequenceNumber: 1,
                dataTotalSize: PICTURE.length,
                isLastDataChunk: true,
              },
            },
          ],
          streamId: 2,
        },
      ])
      assert.notEqual(recordingStreamOf(management), undefined)
    })

    it('sends a picture above 256 KiB in chunks of one data sequence, the last alone ending it', async () => {
      const picture = crypto.randomBytes(MAX_CHUNK + 100)
      const { management } = snapshotCamera(true, picture)
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      openSnapshot(client)
      await settle()

      assert.deepEqual(streamEvents(client, Topics.DATA).map(({ endOfStream, packets: [{ data, metadata }] }) => ({ endOfStream, length: data.length, metadata })), [
        {
          endOfStream: undefined,
          length: MAX_CHUNK,
          metadata: {
            dataChunkSequenceNumber: 1,
            dataSequenceNumber: 1,
            dataTotalSize: picture.length,
            isLastDataChunk: false,
          },
        },
        {
          endOfStream: true,
          length: 100,
          metadata: { dataChunkSequenceNumber: 2, dataSequenceNumber: 1, isLastDataChunk: true },
        },
      ])
    })

    it('serves a snapshot while the global service allows streaming, and refuses one while its Streaming Enabled reads off', async () => {
      const { management, map, snapshot } = snapshotCamera()
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      openSnapshot(client)
      await settle()

      assert.equal(streamEvents(client, Topics.DATA).length, 1)

      map['cameraCapabilities:globalOperatingMode']!.updateCharacteristic(Characteristic.StreamingEnabled, false)

      const refused = openSnapshot(client, 3)

      await settle()

      assert.deepEqual(answer(client, refused), { reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })
      assert.deepEqual(streamEvents(client, Topics.DATA, 3), [])
      assert.equal(snapshot.mock.callCount(), 1)
    })

    it('refuses a snapshot of a camera out of service as busy over the data stream and with the communication failure over the resource request, '
      + 'calling no snapshot function and writing why to the debug log', async () => {
      const { camera, management, snapshot } = snapshotCamera()
      // The capture begins after the camera's setup, and it reads every line the channel writes from there on.
      const lines = captureDebug('HAP-NodeJS:Camera:Controller')
      const accessoryInformation = new Service.AccessoryInformation() as AccessoryInformation

      // The camera's accessory is unpublished: its context reads not published, under the name the data stream's refusal reads.
      accessoryInformation.setCharacteristic(Characteristic.Name, 'Front Door')
      camera.handleAccessoryContext({
        accessoryInformation,
        accessoryUUID: 'b1b2c3d4-0000-4000-8000-000000000002',
        published: false,
        username: undefined,
      })

      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const refused = openSnapshot(client)

      await settle()

      assert.deepEqual(answer(client, refused), { reason: HDSProtocolSpecificErrorReason.BUSY, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })
      assert.deepEqual(streamEvents(client, Topics.DATA), [])
      await assert.rejects(
        camera.handleSnapshotRequest(360, 640, 'Front Door', ResourceRequestReason.EVENT),
        (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      )
      assert.equal(snapshot.mock.callCount(), 0)
      assert.deepEqual(lines, [
        '[Front Door] Rejecting snapshot as the camera is out of service.',
        '[Front Door] Rejecting snapshot as the camera is out of service.',
      ])
    })

    it('refuses a snapshot of a camera whose source is stated away as busy over the data stream and with the communication failure over the resource '
      + 'request, calling no snapshot function, and refuses its recording in the answer to the hub\'s open as busy, raising no alert and telling of no '
      + 'recording, as it does for a camera out of service', async () => {
      const { camera, management, snapshot } = snapshotCamera()
      // The capture begins after the camera's setup, and it reads every line the channel writes from there on.
      const lines = captureDebug('HAP-NodeJS:Camera:Controller')
      const told: string[] = []
      const problems = onCameraProblem(NUMBERED_ACCESSORY_UUID, ({ kind }) => told.push(kind))

      afterRow(() => {
        problems[Symbol.dispose]()
      })
      camera.on('recording-started', () => told.push('recording-started'))
      camera.on('recording-ended', () => told.push('recording-ended'))
      camera.updateSourceState('away')

      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const refused = openSnapshot(client)
      const recordingRefused = open(client)

      await settle()

      assert.deepEqual(answer(client, refused), { reason: HDSProtocolSpecificErrorReason.BUSY, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })
      await assert.rejects(
        camera.handleSnapshotRequest(360, 640, 'Front Door', ResourceRequestReason.EVENT),
        (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      )
      assert.equal(snapshot.mock.callCount(), 0)
      assert.deepEqual(streamEvents(client, Topics.DATA, 2), [])
      assert.deepEqual(answer(client, recordingRefused), { reason: HDSProtocolSpecificErrorReason.BUSY, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })
      assert.deepEqual(streamEvents(client, Topics.DATA, 1), [])
      assert.deepEqual(told, [])
      assert.deepEqual(lines.map(line => line.slice(line.indexOf('] ') + 2)), [
        'Rejecting snapshot as the camera is out of service.',
        'Rejecting snapshot as the camera is out of service.',
      ])
    })

    it('hands the snapshot function a request\'s reason 0 as periodic, 1 as an event and any other value as none', async () => {
      const { management, snapshot } = snapshotCamera()
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      for (const [streamId, reason] of [
        [2, 0],
        [3, 1],
        [4, 7],
      ]) {
        openSnapshot(client, streamId, { imageHeight: 720, imageWidth: 1280, reason })
      }

      await settle()

      assert.deepEqual(callArguments(snapshot).map(([{ height, reason, width }]) => ({ height, reason, width })), [
        { height: 720, reason: ResourceRequestReason.PERIODIC, width: 1280 },
        { height: 720, reason: ResourceRequestReason.EVENT, width: 1280 },
        { height: 720, reason: undefined, width: 1280 },
      ])
    })

    for (const { what, alone, keyframe, named, shown } of [
      {
        alone: false,
        keyframe: undefined,
        named: SECOND_VIDEO_SENSOR.uuid,
        shown: SECOND_VIDEO_SENSOR.uuid,
        what: 'the second sensor, which the camera views alone and does not record, with the keyframe its tiers hold, none',
      },
      {
        alone: false,
        keyframe: { height: 36, width: 64 },
        named: 'D3000003-0000-4000-8000-000000000003',
        shown: FIRST_VIDEO_SENSOR.uuid,
        what: 'a sensor the camera does not list, which reads as the first sensor',
      },
      {
        alone: false,
        keyframe: { height: 36, width: 64 },
        named: undefined,
        shown: FIRST_VIDEO_SENSOR.uuid,
        what: 'no sensor, which reads as the first sensor',
      },
      {
        alone: true,
        keyframe: { height: 36, width: 64 },
        named: FIRST_VIDEO_SENSOR.uuid,
        shown: FIRST_VIDEO_SENSOR.uuid,
        what: 'the one sensor of a camera of one sensor',
      },
    ]) {
      it(`hands the snapshot function the sensor an open names, ${titleValue(what)}`, async () => {
        const { management, snapshot } = snapshotCamera(true, PICTURE, alone)
        const client = await DataStreamClient.connect(management.dataStreamManagement)
        const sensor = (named === undefined)
          ? {}
          : {
              sensorUUID: uuid.write(named),
            }

        openSnapshot(client, 2, {
          imageHeight: 360,
          imageWidth: 640,
          reason: 1,
          ...sensor,
        })
        await settle()

        // The keyframe each request carries, read by its size.
        assert.deepEqual(callArguments(snapshot).map(([request]) => ({
          ...request,
          keyframe: request.keyframe && { height: request.keyframe.height, width: request.keyframe.width },
        })), [
          {
            height: 360,
            keyframe,
            reason: ResourceRequestReason.EVENT,
            sensorUUID: shown.toLowerCase(),
            width: 640,
          },
        ])
      })
    }

    for (const [failure, fail] of [
      [
        'an empty answer',
        async (): Promise<Buffer> => Buffer.alloc(0),
      ],
      [
        'a rejection',
        async (): Promise<Buffer> => {
          throw new Error('The camera failed.')
        },
      ],
    ] as const) {
      it(`names the sensor an open names in the problem of its snapshot function's failure, ${failure}`, async () => {
        const { problems } = problemsOf(NUMBERED_ACCESSORY_UUID)
        const { management, snapshot } = snapshotCamera()
        const client = await DataStreamClient.connect(management.dataStreamManagement)

        mock.method(console, 'error', () => undefined)
        snapshot.mock.mockImplementation(fail)
        openSnapshot(client, 2, {
          imageHeight: 360,
          imageWidth: 640,
          reason: 1,
          sensorUUID: uuid.write(SECOND_VIDEO_SENSOR.uuid),
        })
        await settle()

        assert.deepEqual(problems.filter(({ kind }) => kind === 'plugin-failure').map(problem => ('sensorUUID' in problem) && problem.sensorUUID), [
          SECOND_VIDEO_SENSOR.uuid.toLowerCase(),
        ])
      })
    }

    it('ends a snapshot at the hub\'s ack, sending nothing more, and closes one the hub leaves unacknowledged as cancelled twelve seconds after its send', async () => {
      const { management } = snapshotCamera()
      const client = await DataStreamClient.connect(management.dataStreamManagement)

      openSnapshot(client)
      openSnapshot(client, 3)
      await settle()
      client.event(Protocols.DATA_SEND, Topics.ACK, { endOfStream: true, streamId: 2 })
      await fakeTime.advanceAsync(11999)

      assert.deepEqual(client.events(Protocols.DATA_SEND, Topics.CLOSE), [])

      await fakeTime.advanceAsync(1)

      assert.deepEqual(client.events(Protocols.DATA_SEND, Topics.CLOSE), [
        { reason: HDSProtocolSpecificErrorReason.CANCELLED, streamId: 3 },
      ])
    })

    it('closes a snapshot whose function rejects as an unexpected failure, sending no picture and logging the rejection once', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const { management, snapshot } = snapshotCamera()
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const failure = new Error('The camera has no picture.')

      snapshot.mock.mockImplementation(async () => {
        throw failure
      })
      openSnapshot(client)
      await settle()

      assert.deepEqual(streamEvents(client, Topics.DATA), [])
      assert.deepEqual(streamEvents(client, Topics.CLOSE), [
        { reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE, streamId: 2 },
      ])

      const line = onlyArgument(error)
      assert.ok(line.includes('The snapshot function failed: Error: The camera has no picture.'))
    })

    for (const [what, metadata] of [
      [
        'no size',
        { reason: 1 },
      ],
      [
        'a width of zero',
        { imageHeight: 360, imageWidth: 0, reason: 1 },
      ],
      [
        'a negative height',
        { imageHeight: -360, imageWidth: 640, reason: 1 },
      ],
      [
        'a fractional width',
        { imageHeight: 360, imageWidth: 640.5, reason: 1 },
      ],
      [
        'a height that is no number',
        { imageHeight: 'tall', imageWidth: 640, reason: 1 },
      ],
    ] as const) {
      it(`refuses a snapshot open naming ${what} as an unexpected failure, joining no stream and fetching nothing`, async () => {
        const { management, snapshot } = snapshotCamera()
        const client = await DataStreamClient.connect(management.dataStreamManagement)
        const refused = openSnapshot(client, 2, metadata)

        await settle()

        assert.deepEqual(answer(client, refused), { reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })
        assert.equal(snapshot.mock.callCount(), 0)
        assert.deepEqual(streamEvents(client, Topics.DATA), [])

        // The refused open left no stream under its ID. An open naming the same ID with a valid size is served.
        const served = openSnapshot(client)

        await settle()

        assert.deepEqual(answer(client, served), { reason: HDSStatus.SUCCESS, status: HDSStatus.SUCCESS })
      })
    }

    it('closes a snapshot whose function answers an empty picture as an unexpected failure, naming the camera in its error', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const { camera, management } = snapshotCamera(true, Buffer.alloc(0))
      const accessoryInformation = new Service.AccessoryInformation() as AccessoryInformation

      accessoryInformation.setCharacteristic(Characteristic.Name, 'Front Door')
      camera.handleAccessoryContext({
        accessoryInformation,
        accessoryUUID: 'b1b2c3d4-0000-4000-8000-000000000002',
        published: true,
        username: undefined,
      })

      const client = await DataStreamClient.connect(management.dataStreamManagement)

      openSnapshot(client)
      await settle()

      assert.deepEqual(streamEvents(client, Topics.DATA), [])
      assert.deepEqual(streamEvents(client, Topics.CLOSE), [
        { reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE, streamId: 2 },
      ])
      assert.deepEqual(callArguments(error), [
        ['[Front Door] The snapshot function answered no picture, and the snapshot failed.'],
      ])
    })

    it('refuses a legacy camera\'s snapshot open as an unexpected failure, a type it does not serve, fetching nothing', async () => {
      const { delegate, management } = snapshotCamera(false)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const id = openSnapshot(client)

      await settle()

      assert.deepEqual(answer(client, id), { reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })
      assert.equal(delegate.handleSnapshotRequest.mock.callCount(), 0)
    })

    it('aborts a pending snapshot function\'s signal at the hub\'s close, the connection\'s close or the destroy, which closes it as cancelled, and '
      + 'discards the picture arriving after, sending none', async () => {
      for (const close of ['hub', 'connection', 'destroy'] as const) {
        const { management, snapshot } = snapshotCamera()
        const client = await DataStreamClient.connect(management.dataStreamManagement)
        const answered = deferred<Buffer>()

        snapshot.mock.mockImplementation(async () => await answered.promise)
        openSnapshot(client)
        await settle()

        const [[, signal]] = callArguments(snapshot)
        const closers = {
          connection: () => client.closeSocket(),
          destroy: () => management.destroy(),
          hub: () => hubClose(client, 2, HDSProtocolSpecificErrorReason.NORMAL),
        }

        assert.equal(signal.aborted, false)

        closers[close]()
        await settle()

        assert.equal(signal.aborted, true)

        answered.resolve(PICTURE)
        await settle()

        assert.deepEqual(streamEvents(client, Topics.DATA), [])
        assert.deepEqual(streamEvents(client, Topics.CLOSE), close === 'destroy'
          ? [
              { reason: HDSProtocolSpecificErrorReason.CANCELLED, streamId: 2 },
            ]
          : [])
      }
    })

    it('keeps a pending snapshot function\'s signal unaborted and its stream open through a factory reset and then its source stated away, and aborts it '
      + 'at the hub\'s close, logging none of its later rejection and leaving the camera no pending call and no timer', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const { camera, management, snapshot } = snapshotCamera()
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const answered = deferred<Buffer>()

      snapshot.mock.mockImplementation(async () => await answered.promise)
      openSnapshot(client)
      await settle()

      const [[, signal]] = callArguments(snapshot)

      camera.handleFactoryReset()
      await settle()

      assert.equal(signal.aborted, false)
      // @ts-expect-error: private access
      assert.equal(management.snapshotStreams.size, 1)

      camera.updateSourceState('away')
      await settle()

      assert.equal(signal.aborted, false)
      // @ts-expect-error: private access
      assert.equal(management.snapshotStreams.size, 1)

      hubClose(client, 2, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()

      assert.equal(signal.aborted, true)

      answered.reject(new Error('The camera answered after the hub had gone.'))
      await settle()

      assert.equal(error.mock.callCount(), 0)
      // @ts-expect-error: private access
      assert.equal(camera.snapshotCalls.size, 0)
      assert.equal(fakeTime.pending, 0)
    })

    it('keeps an answered snapshot function\'s signal unaborted through the close of its stream after the picture, by the hub\'s ack, the hub\'s close '
      + 'or the twelve-second wait', async () => {
      for (const close of ['ack', 'hub', 'wait'] as const) {
        const { management, snapshot } = snapshotCamera()
        const client = await DataStreamClient.connect(management.dataStreamManagement)

        openSnapshot(client)
        await settle()

        const [[, signal]] = callArguments(snapshot)
        const closers = {
          ack: async () => client.event(Protocols.DATA_SEND, Topics.ACK, { endOfStream: true, streamId: 2 }),
          hub: async () => hubClose(client, 2, HDSProtocolSpecificErrorReason.NORMAL),
          wait: async () => await fakeTime.advanceAsync(CLOSE_WAIT),
        }

        assert.equal(streamEvents(client, Topics.DATA).length, 1)

        await closers[close]()
        await settle()

        // @ts-expect-error: private access
        assert.equal(management.snapshotStreams.size, 0)
        assert.equal(signal.aborted, false)
      }
    })

    // An ack ends the recording a later close would name, which is why the ack and the close each reach it in a case of their own. The ack reaches the
    // recorder's acknowledgeStream, and the hub's close the admission's route, which tells the recording's end the reason the hub named.
    for (const { kind, hub, reached, reason } of [
      {
        hub: (client: DataStreamClient): void => acknowledge(client),
        kind: 'ack',
        reached: {
          acknowledgeStream: [
            [1],
          ],
          closeRecordingStream: [],
        },
        reason: undefined,
      },
      {
        hub: (client: DataStreamClient): void => hubClose(client, 1, HDSProtocolSpecificErrorReason.NORMAL),
        kind: 'close',
        reached: { acknowledgeStream: [], closeRecordingStream: [] },
        reason: HDSProtocolSpecificErrorReason.NORMAL,
      },
    ]) {
      it(`refuses as busy a snapshot open naming the running recording's stream, whose ${kind} still reaches the recording`, async () => {
        const { camera, management, recording, snapshot } = snapshotCamera()
        const client = await DataStreamClient.connect(management.dataStreamManagement)
        const ends: CameraRecordingEnd[] = []

        camera.on('recording-ended', end => ends.push(end))

        open(client)
        await settle()

        const id = openSnapshot(client, 1)

        await settle()

        assert.deepEqual(answer(client, id), { reason: HDSProtocolSpecificErrorReason.BUSY, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })
        assert.equal(snapshot.mock.callCount(), 0)

        hub(client)
        await settle()

        assert.deepEqual({
          acknowledgeStream: callArguments(recording.acknowledgeStream),
          closeRecordingStream: callArguments(recording.closeRecordingStream),
        }, reached)
        assert.deepEqual(ends.map(({ outcome, reason: named, streamId }) => ({ outcome, reason: named, streamId })), [
          {
            outcome: 'ended',
            reason,
            streamId: 1,
          },
        ])
        assert.equal(recordingStreamOf(management), undefined)
      })
    }

    it('refuses as busy a recording open naming a held snapshot\'s stream, starting no recording, the picture still sent under its ID', async () => {
      const { management, snapshot } = snapshotCamera()
      const admit = mock.method(management.delegate as BufferRecorder, 'admit')
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const answered = deferred<Buffer>()

      snapshot.mock.mockImplementation(async () => await answered.promise)
      openSnapshot(client, 1)
      await settle()

      const id = open(client)

      await settle()

      assert.deepEqual(answer(client, id), { reason: HDSProtocolSpecificErrorReason.BUSY, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })
      assert.equal(admit.mock.callCount(), 0)
      assert.equal(recordingStreamOf(management), undefined)

      answered.resolve(PICTURE)
      await settle()

      assert.deepEqual(streamEvents(client, Topics.DATA, 1), [
        {
          endOfStream: true,
          packets: [
            {
              data: PICTURE,
              metadata: {
                dataChunkSequenceNumber: 1,
                dataSequenceNumber: 1,
                dataTotalSize: PICTURE.length,
                isLastDataChunk: true,
              },
            },
          ],
          streamId: 1,
        },
      ])
    })
  })

  describe('a camera of more than one sensor', () => {
    const FIRST = 'd1000001-0000-4000-8000-000000000001'
    const SECOND = 'd2000002-0000-4000-8000-000000000002'
    const UNRECORDED = 'd3000003-0000-4000-8000-000000000003'
    const BUSY = { reason: HDSProtocolSpecificErrorReason.BUSY, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR }
    const SUCCESS = { reason: HDSStatus.SUCCESS, status: HDSStatus.SUCCESS }

    // An open's metadata naming the sensor given by its 16 bytes, as a hub sends it.
    function named(sensorUUID: string): { metadata: { sensorUUID: Buffer } } {
      return {
        metadata: {
          sensorUUID: uuid.write(sensorUUID),
        },
      }
    }

    // A camera with the block that lists three sensors and records the first two, each through a recorder of its own whose recording runs until its
    // stream closes, with recording allowed unless the row says otherwise, and the lines its management's debug name prints.
    function twoRecorded(allowed = true): { logged: string[], management: RecordingManagement, recorders: RecordingDelegate[] } {
      const logged = captureDebug('HAP-NodeJS:Camera:RecordingManagement')
      const { reporter } = problemsOf()
      const recorders = [FIRST, SECOND].map(() => recordingDelegate(async function* (_streamId, signal) {
        await aborted(signal!)
      }))
      const management = new RecordingManagement(undefined, recorders[0], new Set([EventTriggerOption.MOTION]), undefined, undefined, {
        feed: new ServedRecordings({
          reporter,
          sensors: [FIRST, SECOND],
        }),
        recorders: new Map([
          [FIRST, recorders[0]],
          [SECOND, recorders[1]],
        ]),
        reporter,
        sensors: [FIRST, SECOND, UNRECORDED],
      })

      if (allowed) {
        management.recordingManagementService.getCharacteristic(Characteristic.Active).value = Characteristic.Active.ACTIVE
      }

      return { logged, management, recorders }
    }

    // The stream IDs each recorder was asked to serve.
    function servedBy(recorders: readonly RecordingDelegate[]): number[][] {
      return recorders.map(recorder => callArguments(recorder.handleRecordingStreamRequest).map(([streamId]) => streamId!))
    }

    it('serves an open naming a recorded sensor from that sensor\'s recorder, one naming none, a sensor the camera does not list or anything but 16 bytes '
      + 'from the first, one recording at a time for each sensor, and refuses one naming a listed sensor it does not record as busy once recording is '
      + 'allowed, with a debug line naming that sensor', async () => {
      const { logged, management, recorders } = twoRecorded(false)
      const client = await DataStreamClient.connect(management.dataStreamManagement)
      const refused = open(client, 9, named(UNRECORDED))

      management.recordingManagementService.getCharacteristic(Characteristic.Active).value = Characteristic.Active.ACTIVE

      const ids = [
        open(client, 1, named(UNRECORDED)),
        open(client, 2, named(SECOND)),
        open(client, 3, named(SECOND)),
        open(client, 4),
        open(client, 5, named('e5000005-0000-4000-8000-000000000005')),
        open(client, 6, {
          metadata: {
            sensorUUID: Buffer.alloc(15),
          },
        }),
      ]

      await settle()

      assert.deepEqual(answer(client, refused), { reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED, status: HDSStatus.PROTOCOL_SPECIFIC_ERROR })
      assert.deepEqual(ids.map(id => answer(client, id)), [
        BUSY,
        SUCCESS,
        BUSY,
        SUCCESS,
        BUSY,
        BUSY,
      ])
      assert.deepEqual(servedBy(recorders), [
        [4],
        [2],
      ])

      const rejections = logged.filter(line => line.includes('does not record'))

      assert.equal(rejections.length, 1)
      assert.ok(rejections[0].includes(
        `Rejecting DATA_SEND OPEN of recording stream 1 as busy, because the camera does not record the video sensor "${UNRECORDED}".`,
      ))
    })

    it('hands each stream\'s acknowledgment and its connection\'s close to its own sensor\'s recorder, two hubs using one stream ID on two connections', async () => {
      const { management, recorders } = twoRecorded()
      const hubs = [
        await DataStreamClient.connect(management.dataStreamManagement),
        await DataStreamClient.connect(management.dataStreamManagement),
      ]

      open(hubs[0], 1, named(FIRST))
      open(hubs[1], 1, named(SECOND))
      await settle()

      assert.deepEqual(servedBy(recorders), [
        [1],
        [1],
      ])

      acknowledge(hubs[1])
      await settle()

      assert.deepEqual(recorders.map(recorder => callArguments(recorder.acknowledgeStream)), [
        [],
        [
          [1],
        ],
      ])

      hubs[0].closeSocket()
      await settle()

      assert.deepEqual(recorders.map(recorder => callArguments(recorder.closeRecordingStream)), [
        [
          [1, undefined],
        ],
        [],
      ])
    })

    it('closes every sensor\'s recording at HomeKit Camera Active off as not allowed, and at its destroy as cancelled', async () => {
      const closed = await Promise.all([
        (management: RecordingManagement) => management.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false),
        (management: RecordingManagement) => management.destroy(),
      ].map(async (end) => {
        const { management, recorders } = twoRecorded()
        const client = await DataStreamClient.connect(management.dataStreamManagement)

        open(client, 1, named(FIRST))
        open(client, 2, named(SECOND))
        await settle()
        end(management)
        await settle()

        return {
          events: closeEvents(client).map(({ reason, streamId }) => [streamId, reason]),
          recorders,
        }
      }))

      assert.deepEqual(closed.map(({ events, recorders }) => [
        events,
        recorders.map(recorder => callArguments(recorder.closeRecordingStream)),
      ]), [
        [
          [
            [1, HDSProtocolSpecificErrorReason.NOT_ALLOWED],
            [2, HDSProtocolSpecificErrorReason.NOT_ALLOWED],
          ],
          [
            [
              [1, HDSProtocolSpecificErrorReason.NOT_ALLOWED],
            ],
            [
              [2, HDSProtocolSpecificErrorReason.NOT_ALLOWED],
            ],
          ],
        ],
        [
          [
            [1, HDSProtocolSpecificErrorReason.CANCELLED],
            [2, HDSProtocolSpecificErrorReason.CANCELLED],
          ],
          [
            [
              [1, HDSProtocolSpecificErrorReason.CANCELLED],
            ],
            [
              [2, HDSProtocolSpecificErrorReason.CANCELLED],
            ],
          ],
        ],
      ])
    })
  })
})
