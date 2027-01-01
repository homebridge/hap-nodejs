import type { Mock } from 'node:test'

import type { CameraControllerOptions, PrepareStreamCallback, StreamRequestCallback } from '../controller/index.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { CameraStreamingOptions, PrepareStreamRequest, PrepareStreamResponse, StreamingRequest } from './RTPStreamManagement.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { callArguments } from '../../test-utils/callArguments.js'
import {
  buildEmitterConnection,
  buildMockConnection,
  buildSetupEndpointsTlv,
  createCameraControllerOptions,
  MockDelegate,
  mockRecordingOptions,
  mockStreamingOptions,
  SETUP_ENDPOINTS_DISABLED_SUITE,
  SETUP_ENDPOINTS_HUB_ANSWER,
  SETUP_ENDPOINTS_HUB_REQUEST,
  SETUP_ENDPOINTS_NARROW_PORTS,
} from '../../test-utils/cameraFixtures.js'
import { fakeTime } from '../../test-utils/clock/fakeTime.js'
import { captureDebug } from '../../test-utils/engineDebug.js'
import { HAPHTTPClient } from '../../test-utils/HAPHTTPClient.js'
import { hubWrite, unreadableWriteSentence } from '../../test-utils/hubWrite.js'
import { onlyArgument } from '../../test-utils/onlyArgument.js'
import { PairVerifyClient } from '../../test-utils/PairVerifyClient.js'
import { publishOnLoopback } from '../../test-utils/publishOnLoopback.js'
import { waitFor } from '../../test-utils/runner/waitFor.js'
import { settle } from '../../test-utils/settle.js'
import { withEmptyEntry } from '../../test-utils/tlvFixtures.js'
import { Accessory, AccessoryEventTypes, Categories, CharacteristicWarningType, MDNSAdvertiser } from '../Accessory.js'
import {
  AudioStreamingCodecType,
  AudioStreamingSamplerate,
} from '../camera/index.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { CameraController } from '../controller/index.js'
import { HAPHTTPCode, HAPStatus } from '../HAPServer.js'
import { AccessoryInfo, PermissionTypes } from '../model/AccessoryInfo.js'
import { IdentifierCache } from '../model/IdentifierCache.js'
import { generateEd25519KeyPair } from '../util/hapCrypto.js'
import * as tlv from '../util/tlv.js'
import * as uuid from '../util/uuid.js'
import { decodeSetupEndpointsResponse, encodeSetupEndpointsRequest, SetupEndpointsStatus } from './capabilities/setupEndpoints.js'
import RTPProxy from './RTPProxy.js'
import { RTPStreamManagement, SRTPCryptoSuites, StreamRequestTypes } from './RTPStreamManagement.js'

import '../definitions/index.js'

// The keys and salts of the hub request and of the hub answer, each run of bytes counting up from its first.
const HUB_REQUEST_KEYS = {
  videoKey: Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex'),
  videoSalt: Buffer.from('1112131415161718191a1b1c1d1e', 'hex'),
  audioKey: Buffer.from('2122232425262728292a2b2c2d2e2f30', 'hex'),
  audioSalt: Buffer.from('3132333435363738393a3b3c3d3e', 'hex'),
}
const HUB_ANSWER_KEYS = {
  videoKey: Buffer.from('a1a2a3a4a5a6a7a8a9aaabacadaeafb0', 'hex'),
  videoSalt: Buffer.from('b1b2b3b4b5b6b7b8b9babbbcbdbe', 'hex'),
  audioKey: Buffer.from('c1c2c3c4c5c6c7c8c9cacbcccdcecfd0', 'hex'),
  audioSalt: Buffer.from('d1d2d3d4d5d6d7d8d9dadbdcddde', 'hex'),
}

// The session the hub request names.
const HUB_SESSION = 'a1b2c3d4-0000-4000-8000-0000000000b1'

// The prepared stream the hub answer encodes: its ports, SSRCs, keys and salts.
const HUB_PREPARE_RESPONSE: PrepareStreamResponse = {
  video: {
    port: 51010,
    ssrc: 0x0A0B0C0D,
    srtp_key: HUB_ANSWER_KEYS.videoKey,
    srtp_salt: HUB_ANSWER_KEYS.videoSalt,
  },
  audio: {
    port: 51012,
    ssrc: 0x0E0F1011,
    srtp_key: HUB_ANSWER_KEYS.audioKey,
    srtp_salt: HUB_ANSWER_KEYS.audioSalt,
  },
}

// The delegate answers each preparation with the hub answer's ports, SSRCs, keys and salts.
function answerWithHubAnswer(): Mock<(...args: any[]) => any> {
  return mock.method(MockDelegate.prototype, 'prepareStream', ((_request: unknown, callback: PrepareStreamCallback) => {
    callback(undefined, HUB_PREPARE_RESPONSE)
  }) as () => void)
}

function buildControllerOptions(streamingOptions: CameraStreamingOptions): CameraControllerOptions {
  return createCameraControllerOptions(mockRecordingOptions, streamingOptions)
}

function prepareOk(_request: unknown, callback: PrepareStreamCallback) {
  callback(undefined, {
    video: {
      port: 5000,
      ssrc: 1,
      srtp_key: Buffer.alloc(16),
      srtp_salt: Buffer.alloc(14),
    },
    audio: {
      port: 5001,
      ssrc: 2,
      srtp_key: Buffer.alloc(16),
      srtp_salt: Buffer.alloc(14),
    },
  })
}

function buildClosableConnection() {
  const listeners: Record<string, ((...a: unknown[]) => void)[]> = {}
  const c = {
    localAddress: '127.0.0.1',
    getLocalAddress: mock.fn(() => '127.0.0.1'),
    setMaxListeners: mock.fn(),
    getMaxListeners: mock.fn(() => 10),
    on: mock.fn((e: string, l: (...a: unknown[]) => void) => {
      (listeners[e] ??= []).push(l)
    }),
    removeListener: mock.fn((e: string, l: (...a: unknown[]) => void) => {
      listeners[e] = (listeners[e] ?? []).filter(x => x !== l)
    }),
    close: () => {
      for (const l of [
        ...(listeners.closed ?? []),
      ]) {
        l()
      }
    },
  }
  return c as unknown as HAPConnection & { close: () => void }
}

function startTlv(sessionId: string, command = 0x01): string {
  // only session control matters for END; START with garbage parameters fails synchronously, so we use END/START via delegate
  return selectedConfiguration(sessionId, command)
}

// The session the rows below set up, which buildSetupEndpointsTlv names where a row names none.
const SESSION = '11111111-1111-1111-1111-111111111111'

// The commands of a Selected RTP Stream Configuration write's session control.
const END_SESSION = 0x00
const START_SESSION = 0x01
const RECONFIGURE_SESSION = 0x04

// A TLV entry whose declared length runs past the bytes it holds, which no decode reads.
const CUT_SHORT = Buffer.from([0x01, 0x05, 0x00])

/* The selected video and audio parameters of a start, and the selected video parameters of a reconfigure. The video is H.264: its codec type, its codec
 * parameters (profile, level and packetization mode), its attributes (width, height and frame rate) and its RTP parameters (payload type, SSRC, maximum
 * bitrate and RTCP interval). The audio is Opus: its codec type, its codec parameters (channels, bitrate mode, sample rate and packet time), its RTP
 * parameters (payload type, SSRC, maximum bitrate, RTCP interval and comfort noise payload type) and its comfort noise flag.
 */
const VIDEO_ATTRIBUTES = tlv.encode(0x01, tlv.writeUInt16(1280), 0x02, tlv.writeUInt16(720), 0x03, 30)
const START_VIDEO_PARAMETERS = tlv.encode(
  0x01, 0x00,
  0x02, tlv.encode(0x01, 0x00, 0x02, 0x00, 0x03, 0x00),
  0x03, VIDEO_ATTRIBUTES,
  0x04, tlv.encode(0x01, 99, 0x02, tlv.writeUInt32(1), 0x03, tlv.writeUInt16(300), 0x04, tlv.writeFloat32LE(0.5)),
)
const START_AUDIO_PARAMETERS = tlv.encode(
  0x01, 0x03,
  0x02, tlv.encode(0x01, 1, 0x02, 0x00, 0x03, 0x01, 0x04, 20),
  0x03, tlv.encode(0x01, 110, 0x02, tlv.writeUInt32(2), 0x03, tlv.writeUInt16(24), 0x04, tlv.writeFloat32LE(0.5), 0x06, 13),
  0x04, 0x00,
)
const RECONFIGURE_VIDEO_PARAMETERS = tlv.encode(
  0x03, VIDEO_ATTRIBUTES,
  0x04, tlv.encode(0x03, tlv.writeUInt16(300), 0x04, tlv.writeFloat32LE(0.5)),
)

// A Selected RTP Stream Configuration value: its session control, naming the session and the command, then each parameters entry by its type.
function selectedConfiguration(sessionId: string, command: number, parameters: Record<number, Buffer> = {}): string {
  return Buffer.concat([
    tlv.encode(0x01, tlv.encode(0x01, uuid.write(sessionId), 0x02, command)),
    ...Object.entries(parameters).map(([type, value]) => tlv.encode(Number(type), value)),
  ]).toString('base64')
}

// Records each stream request the delegate hears as its type and session, answering it at once.
function recordStreamRequests(): string[] {
  const requests: string[] = []
  mock.method(MockDelegate.prototype, 'handleStreamRequest', ((request: StreamingRequest, callback: StreamRequestCallback) => {
    requests.push(`${request.type}:${request.sessionID}`)
    callback()
  }) as () => void)

  return requests
}

// The stream requests a mock of the delegate was called with: each call's arguments, the callback it was handed told by its type.
function requestsOf(handleStreamRequest: Mock<(...args: any[]) => unknown>): unknown[][] {
  return callArguments(handleStreamRequest).map(([request, callback, ...rest]) => [request, typeof callback, ...rest])
}

describe('RTPStreamManagement', () => {
  describe('streaming options shared by all streams', () => {
    it('should leave the lists of the plugin alone', () => {
      const options: CameraStreamingOptions = {
        ...mockStreamingOptions,
        supportedCryptoSuites: [],
        audio: {
          codecs: [],
        },
      }

      const controller = new CameraController(buildControllerOptions(options))
      controller.constructServices()

      assert.deepEqual(options.audio?.codecs, [])
      assert.deepEqual(options.supportedCryptoSuites, [])
      // without a codec there is no audio, and that holds for every stream, not only for the first
      assert.deepEqual(controller.streamManagements.map(management => management.videoOnly), [true, true])
      controller.handleFactoryReset()
    })

    it('should not merge legacy codec entries inside the options of the plugin', () => {
      const codecs = [
        { type: AudioStreamingCodecType.OPUS, samplerate: AudioStreamingSamplerate.KHZ_16 },
        { type: AudioStreamingCodecType.OPUS, samplerate: AudioStreamingSamplerate.KHZ_24 },
      ]
      const options: CameraStreamingOptions = {
        ...mockStreamingOptions,
        audio: { codecs },
      }

      const controller = new CameraController(buildControllerOptions(options))
      controller.constructServices()

      assert.deepEqual(codecs, [
        { type: AudioStreamingCodecType.OPUS, samplerate: AudioStreamingSamplerate.KHZ_16 },
        { type: AudioStreamingCodecType.OPUS, samplerate: AudioStreamingSamplerate.KHZ_24 },
      ])
      controller.handleFactoryReset()
    })
  })

  describe('_handleStartStream malformed TLV', () => {
    let controller: CameraController

    beforeEach(() => {
      controller = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
    })

    afterEach(() => {
      controller.handleFactoryReset()
    })

    it('empty video configuration should call callback with INVALID_VALUE_IN_REQUEST', () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const callback = mock.fn();

      // Empty video and audio parameters decode to empty records, and every indexed buffer access (e.g.
      // `videoParameters[VideoCodecParametersTypes.PROFILE_ID][0]`) would throw outside the parse's try.

      (rtp as any)._handleStartStream(Buffer.alloc(0), Buffer.alloc(0), callback)

      assert.equal(callback.mock.callCount(), 1)

      const { hapStatus, name } = callback.mock.calls[0].arguments[0]
      assert.deepEqual({ hapStatus, name }, { hapStatus: HAPStatus.INVALID_VALUE_IN_REQUEST, name: 'UnreadableWriteError' })
    })

    it('video configuration missing CODEC_PARAMETERS should not throw', () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const callback = mock.fn()

      // SelectedVideoParametersTypes.CODEC_TYPE = 0x01 is given, and CODEC_PARAMETERS, ATTRIBUTES and RTP_PARAMETERS are left out, which means the
      // inner `tlv.decode(undefined)` would throw outside the parse's try.
      const videoParameters = tlv.encode(0x01, 0x00)

      assert.doesNotThrow(() => {
        (rtp as any)._handleStartStream(videoParameters, Buffer.alloc(0), callback)
      })

      assert.equal(callback.mock.callCount(), 1)

      const { hapStatus, name } = callback.mock.calls[0].arguments[0]
      assert.deepEqual({ hapStatus, name }, { hapStatus: HAPStatus.INVALID_VALUE_IN_REQUEST, name: 'UnreadableWriteError' })
    })

    it('should answer a selected stream configuration write cut short, written as a hub does, as an invalid value with one warning of the library\'s', async () => {
      const accessory = new Accessory('Camera', uuid.generate('rtp stream management spec'))
      const camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      const warn = mock.method(console, 'warn', () => undefined)

      accessory.configureController(camera)

      const characteristic = camera.streamManagements[0].getService().getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)

      try {
        assert.equal(
          await hubWrite(accessory, characteristic, Buffer.from(startTlv(SESSION), 'base64').subarray(0, -1).toString('base64')),
          HAPStatus.INVALID_VALUE_IN_REQUEST,
        )
        assert.deepEqual(callArguments(warn), [
          [
            unreadableWriteSentence('Camera', characteristic.displayName),
          ],
        ])
      } finally {
        warn.mock.restore()
        accessory.removeController(camera)
      }
    })

    it('should answer a reconfigure of the running session whose video parameters cannot be read, written as a hub does, as an invalid value with one '
      + 'warning of the library\'s', async () => {
      const accessory = new Accessory('Camera', uuid.generate('rtp stream management reconfigure'))
      const camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      const warn = mock.method(console, 'warn', () => undefined)

      mock.method(MockDelegate.prototype, 'prepareStream', prepareOk as () => void)
      recordStreamRequests()
      accessory.configureController(camera)

      const service = camera.streamManagements[0].getService()
      const characteristic = service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)

      try {
        assert.equal(await hubWrite(accessory, service.getCharacteristic(Characteristic.SetupEndpoints), buildSetupEndpointsTlv()), HAPStatus.SUCCESS)
        assert.equal(await hubWrite(accessory, characteristic, selectedConfiguration(SESSION, START_SESSION, {
          0x02: START_VIDEO_PARAMETERS,
          0x03: START_AUDIO_PARAMETERS,
        })), HAPStatus.SUCCESS)
        assert.equal(
          await hubWrite(accessory, characteristic, selectedConfiguration(SESSION, RECONFIGURE_SESSION, { 0x02: CUT_SHORT })),
          HAPStatus.INVALID_VALUE_IN_REQUEST,
        )
        assert.deepEqual(callArguments(warn), [
          [
            unreadableWriteSentence('Camera', characteristic.displayName),
          ],
        ])
      } finally {
        warn.mock.restore()
        mock.reset()
        accessory.removeController(camera)
      }
    })

    // Each one-octet entry a start's reads take is named here with the types that lead to it in the value. The delegate hears no request at a command the
    // write cannot read, and only the stop of the session at a start the library could not read, which ends the session as any refused start does.
    for (const [entry, path] of Object.entries({
      'Command': [0x01, 0x02],
      'Profile ID': [0x02, 0x02, 0x01],
      'Level': [0x02, 0x02, 0x02],
      'Packetization Mode': [0x02, 0x02, 0x03],
      'Codec Type': [0x03, 0x01],
      'Channel': [0x03, 0x02, 0x01],
      'Bit Rate': [0x03, 0x02, 0x02],
      'Sample Rate': [0x03, 0x02, 0x03],
    })) {
      it(`should refuse a start whose ${entry} entry is empty, written as a hub does on a session whose endpoints are set up, as an invalid value with one `
        + 'warning of the library\'s, no start reaching the delegate and a read answering as it did before', async () => {
        const accessory = new Accessory('Camera', uuid.generate('rtp stream management empty entry'))
        const camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
        const warn = mock.method(console, 'warn', () => undefined)
        const start = Buffer.from(selectedConfiguration(SESSION, START_SESSION, {
          0x02: START_VIDEO_PARAMETERS,
          0x03: START_AUDIO_PARAMETERS,
        }), 'base64')

        mock.method(MockDelegate.prototype, 'prepareStream', prepareOk as () => void)
        accessory.configureController(camera)

        const service = camera.streamManagements[0].getService()
        const characteristic = service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)

        try {
          assert.equal(await hubWrite(accessory, service.getCharacteristic(Characteristic.SetupEndpoints), buildSetupEndpointsTlv()), HAPStatus.SUCCESS)

          const requests = recordStreamRequests()
          const before = await characteristic.handleGetRequest()

          assert.equal(await hubWrite(accessory, characteristic, withEmptyEntry(start, path).toString('base64')), HAPStatus.INVALID_VALUE_IN_REQUEST)
          assert.deepEqual([
            requests,
            await characteristic.handleGetRequest(),
            callArguments(warn),
          ], [
            (entry === 'Command')
              ? []
              : [`stop:${SESSION}`],
            before,
            [
              [
                unreadableWriteSentence('Camera', characteristic.displayName),
              ],
            ],
          ])
        } finally {
          warn.mock.restore()
          mock.reset()
          accessory.removeController(camera)
        }
      })
    }

    // Node's decoder reads each value below as the start it was made from, which leaves the canonical check alone to refuse it. That start, written as it
    // was made once the refusal is answered, reaches the delegate, which tells that the refusal left the session standing.
    for (const [how, rewritten] of [
      [
        'without its padding',
        start => start.replace(/=+$/, ''),
      ],
      [
        'with a line break in it',
        start => `${start.slice(0, 76)}\n${start.slice(76)}`,
      ],
    ] as [string, (start: string) => string][]) {
      it(`should refuse a start in base64 ${how}, written as a hub does on a session whose endpoints are set up, as an invalid value with one warning of `
        + 'HAP-NodeJS\'s, nothing reaching the delegate and the session taking the start in canonical base64 after it', async () => {
        const accessory = new Accessory('Camera', uuid.generate('rtp stream management canonical'))
        const camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
        const warn = mock.method(console, 'warn', () => undefined)
        const start = selectedConfiguration(SESSION, START_SESSION, {
          0x02: START_VIDEO_PARAMETERS,
          0x03: START_AUDIO_PARAMETERS,
        })

        mock.method(MockDelegate.prototype, 'prepareStream', prepareOk as () => void)
        accessory.configureController(camera)

        const service = camera.streamManagements[0].getService()
        const characteristic = service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)

        try {
          assert.equal(await hubWrite(accessory, service.getCharacteristic(Characteristic.SetupEndpoints), buildSetupEndpointsTlv()), HAPStatus.SUCCESS)

          const requests = recordStreamRequests()
          const before = await characteristic.handleGetRequest()

          assert.equal(await hubWrite(accessory, characteristic, rewritten(start)), HAPStatus.INVALID_VALUE_IN_REQUEST)
          assert.deepEqual(requests, [])
          assert.equal(await characteristic.handleGetRequest(), before)

          assert.equal(await hubWrite(accessory, characteristic, start), HAPStatus.SUCCESS)
          assert.deepEqual(requests, [`start:${SESSION}`])
          assert.deepEqual(callArguments(warn), [
            [
              unreadableWriteSentence('Camera', characteristic.displayName),
            ],
          ])
        } finally {
          warn.mock.restore()
          mock.reset()
          accessory.removeController(camera)
        }
      })
    }
  })

  // Each integer of a start and of a reconfigure is written as its row's hex, and every other entry in one form. An integer that takes more bytes than its
  // table gives has a byte past them set. Each SSRC of the full width has its highest bit set, which a signed read answers as a negative number.
  describe('the widths of a selected stream configuration\'s integers', () => {
    afterEach(() => {
      mock.reset()
    })

    const FEWER_BYTES = {
      width: 'f0',
      height: '87',
      videoSSRC: '010203',
      videoBitrate: '84',
      mtu: 'fa',
      audioSSRC: '0506',
      audioBitrate: '18',
    }
    const TABLE_BYTES = {
      width: '0005',
      height: 'd002',
      videoSSRC: '010203f4',
      videoBitrate: '2c01',
      mtu: '6205',
      audioSSRC: '050607f8',
      audioBitrate: '9001',
    }
    const MORE_BYTES = {
      width: '00050001',
      height: 'd0020001',
      videoSSRC: '010203f400000001',
      videoBitrate: '2c010001',
      mtu: '62050001',
      audioSSRC: '050607f800000001',
      audioBitrate: '90010001',
    }
    const TABLE_VALUES = {
      width: 1280,
      height: 720,
      videoSSRC: 0xF4030201,
      videoBitrate: 300,
      mtu: 1378,
      audioSSRC: 0xF8070605,
      audioBitrate: 400,
    }
    const FORMS = [
      {
        form: 'in fewer bytes than their tables give',
        integers: FEWER_BYTES,
        expected: {
          width: 240,
          height: 135,
          videoSSRC: 0x030201,
          videoBitrate: 132,
          mtu: 250,
          audioSSRC: 0x0605,
          audioBitrate: 24,
        },
      },
      { form: 'in the bytes their tables give', integers: TABLE_BYTES, expected: TABLE_VALUES },
      { form: 'in more bytes than their tables give', integers: MORE_BYTES, expected: TABLE_VALUES },
    ]
    type Integers = typeof TABLE_BYTES

    const INTERVAL = tlv.writeFloat32LE(0.5)
    const SHORT_INTERVAL = INTERVAL.subarray(2)

    function attributes({ width, height }: Integers): Buffer {
      return tlv.encode(0x01, Buffer.from(width, 'hex'), 0x02, Buffer.from(height, 'hex'), 0x03, 30)
    }

    function start(integers: Integers, videoInterval = INTERVAL, audioInterval = INTERVAL): string {
      return selectedConfiguration(SESSION, START_SESSION, {
        0x02: tlv.encode(
          0x01, 0x00,
          0x02, tlv.encode(0x01, 0x00, 0x02, 0x00, 0x03, 0x00),
          0x03, attributes(integers),
          0x04, tlv.encode(
            0x01, 99,
            0x02, Buffer.from(integers.videoSSRC, 'hex'),
            0x03, Buffer.from(integers.videoBitrate, 'hex'),
            0x04, videoInterval,
            0x05, Buffer.from(integers.mtu, 'hex'),
          ),
        ),
        0x03: tlv.encode(
          0x01, 0x03,
          0x02, tlv.encode(0x01, 1, 0x02, 0x00, 0x03, 0x01, 0x04, 20),
          0x03, tlv.encode(
            0x01, 110,
            0x02, Buffer.from(integers.audioSSRC, 'hex'),
            0x03, Buffer.from(integers.audioBitrate, 'hex'),
            0x04, audioInterval,
            0x06, 13,
          ),
          0x04, 0x00,
        ),
      })
    }

    function reconfigure(integers: Integers, interval = INTERVAL): string {
      return selectedConfiguration(SESSION, RECONFIGURE_SESSION, {
        0x02: tlv.encode(0x03, attributes(integers), 0x04, tlv.encode(0x03, Buffer.from(integers.videoBitrate, 'hex'), 0x04, interval)),
      })
    }

    // Writes each value as a hub does, in turn, on a session whose endpoints are set up: the status of each write, and the requests the delegate heard.
    async function written(...values: string[]): Promise<{ statuses: HAPStatus[], requests: StreamingRequest[] }> {
      const accessory = new Accessory('Camera', uuid.generate('rtp stream management widths'))
      const camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      const requests: StreamingRequest[] = []
      const statuses: HAPStatus[] = []

      mock.method(console, 'warn', () => undefined)
      mock.method(MockDelegate.prototype, 'prepareStream', prepareOk as () => void)
      mock.method(MockDelegate.prototype, 'handleStreamRequest', ((request: StreamingRequest, callback: StreamRequestCallback) => {
        requests.push(request)
        callback()
      }) as () => void)
      accessory.configureController(camera)

      const service = camera.streamManagements[0].getService()

      await hubWrite(accessory, service.getCharacteristic(Characteristic.SetupEndpoints), buildSetupEndpointsTlv())
      for (const value of values) {
        statuses.push(await hubWrite(accessory, service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration), value))
      }

      // The camera's removal stops a session that still stands, and that stop answers no write.
      const heard = [...requests]

      accessory.removeController(camera)

      return { statuses, requests: heard }
    }

    for (const { form, integers, expected } of FORMS) {
      it(`should start a stream whose integers are written ${form}, handing the delegate the value of each`, async () => {
        const { statuses, requests } = await written(start(integers))

        assert.deepEqual(statuses, [HAPStatus.SUCCESS])
        assert.equal(requests.length, 1)
        assert.partialDeepStrictEqual(requests, [
          {
            type: StreamRequestTypes.START,
            video: {
              width: expected.width,
              height: expected.height,
              ssrc: expected.videoSSRC,
              max_bit_rate: expected.videoBitrate,
              rtcp_interval: 0.5,
              mtu: expected.mtu,
            },
            audio: {
              ssrc: expected.audioSSRC,
              max_bit_rate: expected.audioBitrate,
              rtcp_interval: 0.5,
            },
          },
        ])
      })
    }

    for (const { form, integers, expected } of FORMS) {
      it(`should reconfigure a stream whose integers are written ${form}, handing the delegate the value of each`, async () => {
        const { statuses, requests } = await written(start(TABLE_BYTES), reconfigure(integers))

        assert.deepEqual(statuses, [HAPStatus.SUCCESS, HAPStatus.SUCCESS])
        assert.equal(requests.length, 2)
        assert.partialDeepStrictEqual(requests, [
          { type: StreamRequestTypes.START },
          {
            type: StreamRequestTypes.RECONFIGURE,
            video: {
              width: expected.width,
              height: expected.height,
              max_bit_rate: expected.videoBitrate,
              rtcp_interval: 0.5,
            },
          },
        ])
      })
    }

    // A float always takes four bytes, which leaves a shorter one unreadable where a short integer is read.
    for (const { interval, values, heard } of [
      {
        interval: 'the video of a start',
        values: [
          start(TABLE_BYTES, SHORT_INTERVAL),
        ],
        heard: [StreamRequestTypes.STOP],
      },
      {
        interval: 'the audio of a start',
        values: [
          start(TABLE_BYTES, INTERVAL, SHORT_INTERVAL),
        ],
        heard: [StreamRequestTypes.STOP],
      },
      {
        interval: 'the video of a reconfigure',
        values: [
          start(TABLE_BYTES),
          reconfigure(TABLE_BYTES, SHORT_INTERVAL),
        ],
        heard: [StreamRequestTypes.START, StreamRequestTypes.STOP],
      },
    ]) {
      it(`should refuse a Min RTCP Interval of two bytes for ${interval} as an invalid value`, async () => {
        const { statuses, requests } = await written(...values)

        assert.equal(statuses.at(-1), HAPStatus.INVALID_VALUE_IN_REQUEST)
        assert.deepEqual(requests.map(request => request.type), heard)
      })
    }
  })

  describe('debug output', () => {
    it('should not contain the SRTP keys of a stream', () => {
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      mock.method(MockDelegate.prototype, 'prepareStream', () => undefined)
      // Each stream's key and salt is a run of bytes no other field of the request holds, so finding one in the output can only mean it was printed.
      const request = encodeSetupEndpointsRequest({
        sessionIdentifier: '11111111-1111-1111-1111-111111111111',
        controllerAddress: {
          addressVersion: 'ipv4',
          address: '127.0.0.1',
          videoRTPPort: 5000,
          audioRTPPort: 5001,
        },
        videoSRTPParameters: {
          cryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
          masterKey: HUB_REQUEST_KEYS.videoKey,
          masterSalt: HUB_REQUEST_KEYS.videoSalt,
        },
        audioSRTPParameters: {
          cryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
          masterKey: HUB_REQUEST_KEYS.audioKey,
          masterSalt: HUB_REQUEST_KEYS.audioSalt,
        },
      })

      const lines = captureDebug('HAP-NodeJS:Camera:RTPStreamManagement')

      try {
        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(request, mock.fn(), buildMockConnection())

        const output = lines.join('\n')
        assert.ok(output.includes('11111111-1111-1111-1111-111111111111')) // the line with the session was written
        // Every form a debug line could print a secret in: hex, the spaced hex of a buffer's inspection, base64, the raw bytes and the decimal bytes.
        for (const secret of Object.values(HUB_REQUEST_KEYS)) {
          for (const form of [
            secret.toString('hex'),
            [...secret].map(byte => byte.toString(16).padStart(2, '0')).join(' '),
            secret.toString('base64'),
            secret.toString('latin1'),
            [...secret].join(','),
          ]) {
            assert.ok(!output.includes(form))
          }
        }
        assert.ok(!output.includes('<Buffer'))
      } finally {
        mock.reset()
        controller.handleFactoryReset()
      }
    })
  })

  describe('debug output of the accessory', () => {
    it('should not contain the SetupEndpoints value of a write, which holds the SRTP keys', async () => {
      const accessory = new Accessory('Cam', uuid.generate('srtp keys in the accessory debug log'))
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      accessory.configureController(controller)
      const setup = controller.streamManagements[0].getService().getCharacteristic(Characteristic.SetupEndpoints)
      mock.method(MockDelegate.prototype, 'prepareStream', prepareOk as () => void)

      const value = buildSetupEndpointsTlv()
      const lines = captureDebug('HAP-NodeJS:*')

      try {
        // The write is answered before the row ends, because one left unanswered keeps the accessory's wait on it running into the rows after this one.
        assert.equal(await hubWrite(accessory, setup, value), HAPStatus.SUCCESS)

        const output = lines.join('\n')
        assert.ok(output.includes('Processing characteristic set')) // the lines were written
        assert.ok(!output.includes(value))
      } finally {
        mock.reset()
        controller.handleFactoryReset()
      }
    })
  })

  describe('a failed reconfigure', () => {
    it('should tell the delegate to stop the stream of the session it gives up', () => {
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const sessionId = '11111111-1111-1111-1111-111111111111'
      rtp.sessionIdentifier = sessionId // a stream is running

      const requests: string[] = []
      const handleStreamRequest = (request: { type: string }, callback: (error?: Error) => void) => {
        requests.push(request.type)
        callback(request.type === 'reconfigure'
          ? new Error('could not change the resolution')
          : undefined)
      }
      mock.method(MockDelegate.prototype, 'handleStreamRequest', handleStreamRequest as () => void)

      const maxBitRate = Buffer.alloc(2)
      maxBitRate.writeUInt16LE(300)
      const reconfigure = tlv.encode(
        0x01, tlv.encode(0x01, uuid.write(sessionId), 0x02, 0x04), // session control: RECONFIGURE_SESSION
        0x02, tlv.encode(
          0x03, tlv.encode(0x01, tlv.writeUInt16(1280), 0x02, tlv.writeUInt16(720), 0x03, 30), // attributes
          0x04, tlv.encode(0x03, maxBitRate, 0x04, tlv.writeFloat32LE(0.5)), // rtp parameters
        ),
      ).toString('base64')
      const callback = mock.fn()

      try {
        // @ts-expect-error: private method access
        rtp._handleSelectedStreamConfigurationWrite(reconfigure, callback)

        assert.equal(callback.mock.callCount(), 1)
        assert.ok(callback.mock.calls[0].arguments[0] instanceof Error)
        assert.deepEqual(requests, ['reconfigure', 'stop'])
        assert.equal(rtp.sessionIdentifier, undefined)
      } finally {
        mock.reset()
        controller.handleFactoryReset()
      }
    })
  })

  describe('handleSetupEndpoints proxy rejection', () => {
    let controller: CameraController
    let setupSpy: Mock<(...args: any[]) => any>

    beforeEach(() => {
      const proxyOptions: CameraStreamingOptions = {
        ...mockStreamingOptions,
        proxy: true,
      }
      controller = new CameraController(createCameraControllerOptions(mockRecordingOptions, proxyOptions))
      controller.constructServices()
      controller.configureServices()
    })

    afterEach(() => {
      setupSpy?.mock.restore()
      controller.handleFactoryReset()
    })

    it('should free the stream and answer when the local address can not be found', () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const connection = buildMockConnection()
      const getLocalAddress = connection.getLocalAddress as Mock<HAPConnection['getLocalAddress']>
      getLocalAddress.mock.mockImplementation(() => {
        throw new Error('Could not find ipv4 address for interface en0')
      })
      const callback = mock.fn()

      assert.doesNotThrow(() => {
        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, connection)
      })

      assert.equal(callback.mock.callCount(), 1)
      assert.ok(callback.mock.calls[0].arguments[0] instanceof Error)
      assert.equal(rtp.streamStatus, 0) // StreamingStatus.AVAILABLE
      assert.equal(rtp.sessionIdentifier, undefined)
    })

    it('should fail gracefully when RTPProxy.setup rejects', async () => {
      setupSpy = mock.method(RTPProxy.prototype, 'setup', () => Promise.reject(new Error('socket creation failed')))

      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const error = await new Promise<Error | undefined>((resolve) => {
        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), (err) => {
          resolve(err as Error | undefined)
        }, buildMockConnection())
      })

      assert.ok(error instanceof Error)
      assert.equal(error!.message, 'socket creation failed')
    })

    it('answers a read with an ERROR status when proxy setup rejects', async () => {
      setupSpy = mock.method(RTPProxy.prototype, 'setup', () => Promise.reject(new Error('bind failed')))

      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const setupEndpoints = rtp.service.getCharacteristic(Characteristic.SetupEndpoints)
      const connection = buildMockConnection()

      await assert.rejects(setupEndpoints.handleSetRequest(buildSetupEndpointsTlv(), connection), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      const response = await setupEndpoints.handleGetRequest(connection) as string
      const decoded = tlv.decode(Buffer.from(response, 'base64'))
      // SetupEndpointsResponseTypes.STATUS = 0x02; SetupEndpointsStatus.ERROR = 0x02
      assert.equal(decoded[0x02].readUInt8(0), 0x02)
    })
  })

  describe('handleSetupEndpoints with a session which ends while the proxy sockets are bound', () => {
    let controller: CameraController

    beforeEach(() => {
      controller = new CameraController(buildControllerOptions({
        ...mockStreamingOptions,
        proxy: true,
      }))
      controller.constructServices()
      controller.configureServices()
    })

    afterEach(() => {
      mock.reset()
      controller.handleFactoryReset()
    })

    it('should not ask the delegate to prepare the ended session, also when the next session started', async () => {
      const bound: (() => void)[] = []
      mock.method(RTPProxy.prototype, 'setup', () => new Promise<void>(resolve => bound.push(resolve)))
      mock.method(RTPProxy.prototype, 'incomingRTPPort', () => 10000)
      mock.method(RTPProxy.prototype, 'incomingRTCPPort', () => 10001)
      const prepareStream = mock.method(MockDelegate.prototype, 'prepareStream', () => undefined)
      const handleStreamRequest = mock.method(MockDelegate.prototype, 'handleStreamRequest', () => undefined)

      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const first = mock.fn()
      const second = mock.fn()
      const firstConnection = buildClosableConnection()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), first, firstConnection)
      firstConnection.close() // the HAP connection closes while the sockets are bound, and the delegate hears STOP
      assert.deepEqual(requestsOf(handleStreamRequest), [
        [
          {
            sessionID: '11111111-1111-1111-1111-111111111111',
            type: StreamRequestTypes.STOP,
          },
          'function',
        ],
      ])
      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(true, '22222222-2222-2222-2222-222222222222'), second, buildMockConnection())

      assert.equal(bound.length, 4) // video and audio of both sessions
      // the sockets of the ended session are ready last
      for (const resolve of bound.reverse()) {
        resolve()
      }
      await new Promise(resolve => setImmediate(resolve))

      assert.deepEqual(callArguments(first), [
        [HAPStatus.SERVICE_COMMUNICATION_FAILURE],
      ])
      assert.equal(prepareStream.mock.callCount(), 1)
      assert.partialDeepStrictEqual((prepareStream.mock.calls[0]?.arguments as unknown[])[0], {
        sessionID: '22222222-2222-2222-2222-222222222222',
        video: { proxy_rtp: 10000, proxy_rtcp: 10001 },
        audio: { proxy_rtp: 10000, proxy_rtcp: 10001 },
      })
      assert.equal(second.mock.callCount(), 0) // still waits for the delegate
      assert.equal(handleStreamRequest.mock.callCount(), 1)
    })
  })

  describe('handleSetupEndpoints malformed TLV', () => {
    let controller: CameraController

    beforeEach(() => {
      controller = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
    })

    afterEach(() => {
      controller.handleFactoryReset()
    })

    it('should reject a request without ports and not keep the stream busy', async () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const callback = mock.fn()

      assert.doesNotThrow(() => {
        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(buildSetupEndpointsTlv(false), callback, buildMockConnection())
      })

      assert.equal(callback.mock.callCount(), 1)

      const { hapStatus, name } = callback.mock.calls[0].arguments[0]
      assert.deepEqual({ hapStatus, name }, { hapStatus: HAPStatus.INVALID_VALUE_IN_REQUEST, name: 'UnreadableWriteError' })
      assert.equal(rtp.streamStatus, 0) // StreamingStatus.AVAILABLE
      assert.equal(rtp.sessionIdentifier, undefined)

      // the next valid request must not be answered with BUSY
      const setupEndpoints = rtp.service.getCharacteristic(Characteristic.SetupEndpoints)
      const connection = buildMockConnection()
      await assert.rejects(setupEndpoints.handleSetRequest(buildSetupEndpointsTlv(), connection), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      const decoded = tlv.decode(Buffer.from(await setupEndpoints.handleGetRequest(connection) as string, 'base64'))
      // SetupEndpointsResponseTypes.STATUS = 0x02; SetupEndpointsStatus.BUSY = 0x01
      assert.notEqual(decoded[0x02].readUInt8(0), 0x01)
    })
  })

  describe('handleSetupEndpoints while another session holds the stream', () => {
    let controller: CameraController

    beforeEach(() => {
      controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
    })

    afterEach(() => {
      mock.reset()
      controller.handleFactoryReset()
    })

    it('should answer busy to the connection which asked and keep the response of the active session', async () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      mock.method(MockDelegate.prototype, 'prepareStream', ((_request: unknown, callback: PrepareStreamCallback) => callback(undefined, {
        video: {
          port: 5000,
          ssrc: 1,
          srtp_key: Buffer.alloc(16),
          srtp_salt: Buffer.alloc(14),
        },
        audio: {
          port: 5001,
          ssrc: 2,
          srtp_key: Buffer.alloc(16),
          srtp_salt: Buffer.alloc(14),
        },
      })) as () => void)
      const characteristic = rtp.getService().getCharacteristic(Characteristic.SetupEndpoints)
      const read = async (connection: HAPConnection) => tlv.decode(Buffer.from(await characteristic.handleGetRequest(connection) as string, 'base64'))
      const sessionA = '11111111-1111-1111-1111-111111111111'
      const sessionB = '22222222-2222-2222-2222-222222222222'
      const connectionA = buildMockConnection()
      const connectionB = buildMockConnection()

      await characteristic.handleSetRequest(buildSetupEndpointsTlv(true, sessionA), connectionA)
      const responseA = await read(connectionA)
      // SetupEndpointsResponseTypes: SESSION_ID = 0x01, STATUS = 0x02; SetupEndpointsStatus: SUCCESS = 0x00, BUSY = 0x01
      assert.equal(uuid.unparse(responseA[0x01]), sessionA)
      assert.equal(responseA[0x02].readUInt8(0), 0x00)

      assert.equal(await characteristic.handleSetRequest(buildSetupEndpointsTlv(true, sessionB), connectionB), undefined)

      // the controller which asked reads the answer for its own request, like before
      const responseB = await read(connectionB)
      assert.equal(uuid.unparse(responseB[0x01]), sessionB)
      assert.equal(responseB[0x02].readUInt8(0), 0x01)
      assert.deepEqual(Object.keys(responseB), ['1', '2'])

      // the session which holds the stream still has its response
      assert.deepEqual(await read(connectionA), responseA)
      assert.deepEqual(await read(connectionB), responseB)

      // once the stream is free again, everybody reads the default response, like before
      // @ts-expect-error: private method access
      rtp.handleSessionClosed()
      const idle = await read(buildMockConnection())
      assert.deepEqual(await read(connectionB), idle)
      assert.deepEqual(await read(connectionA), idle)
    })
  })

  describe('handleSetupEndpoints invalid PrepareStreamResponse', () => {
    let controller: CameraController

    beforeEach(() => {
      controller = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
    })

    afterEach(() => {
      mock.reset()
      controller.handleFactoryReset()
    })

    it('should answer a setup with an error when the delegate gives neither an error nor a response', async () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      mock.method(MockDelegate.prototype, 'prepareStream', ((_request: unknown, callback: PrepareStreamCallback) => {
        callback()
      }) as () => void)

      const result = await new Promise(resolve => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(), (error: unknown) => resolve(error), buildMockConnection()))
      assert.equal(result, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(rtp.sessionIdentifier, undefined)
    })

    for (const [what, answer, stops] of [
      [
        'an error',
        (callback: PrepareStreamCallback) => callback(new Error('camera offline')),
        1,
      ],
      [
        'a response',
        (callback: PrepareStreamCallback) => callback(undefined, {
          video: {
            port: 5000,
            ssrc: 1,
            srtp_key: Buffer.alloc(16),
            srtp_salt: Buffer.alloc(14),
          },
          audio: {
            port: 5001,
            ssrc: 2,
            srtp_key: Buffer.alloc(16),
            srtp_salt: Buffer.alloc(14),
          },
        }),
        2,
      ],
    ] as const) {
      it(`should ignore ${what} for a session which ended while it was prepared`, async () => {
        const rtp = controller.streamManagements[0] as RTPStreamManagement
        const prepareCallbacks: PrepareStreamCallback[] = []
        const prepareStream = (_request: unknown, callback: PrepareStreamCallback) => {
          prepareCallbacks.push(callback)
        }
        mock.method(MockDelegate.prototype, 'prepareStream', prepareStream as () => void)
        const handleStreamRequest = mock.method(MockDelegate.prototype, 'handleStreamRequest', () => undefined)
        const characteristic = rtp.getService().getCharacteristic(Characteristic.SetupEndpoints)
        const answers = async (connections: HAPConnection[]) => Promise.all(connections.map(async connection => characteristic.handleGetRequest(connection)))
        const sessionA = '11111111-1111-1111-1111-111111111111'
        const sessionB = '22222222-2222-2222-2222-222222222222'
        const connectionA = buildClosableConnection()
        const connectionB = buildMockConnection()
        const callbackA = mock.fn()
        const callbackB = mock.fn()

        // each write goes through the characteristic, which holds the answer its connection reads
        characteristic.handleSetRequest(buildSetupEndpointsTlv(true, sessionA), connectionA).then(() => callbackA(), callbackA)
        await waitFor(() => assert.equal(prepareCallbacks.length, 1))
        connectionA.close() // the HAP connection closes while the delegate is still preparing, and the delegate hears STOP
        assert.deepEqual(requestsOf(handleStreamRequest), [
          [
            { sessionID: sessionA, type: StreamRequestTypes.STOP },
            'function',
          ],
        ])
        characteristic.handleSetRequest(buildSetupEndpointsTlv(true, sessionB), connectionB).then(() => callbackB(), callbackB)
        await waitFor(() => assert.equal(prepareCallbacks.length, 2))
        const answersBefore = await answers([connectionA, connectionB])

        answer(prepareCallbacks[0]) // the late answer for the first session

        await waitFor(() => assert.deepEqual(callArguments(callbackA), [
          [HAPStatus.SERVICE_COMMUNICATION_FAILURE],
        ]))
        await settle()
        // A late success leaves the delegate streaming for the ended session, which it is told to stop once more. A late error hears nothing more.
        assert.deepEqual(
          callArguments(handleStreamRequest).map(call => (call as unknown[])[0]),
          Array.from({ length: stops }, () => ({ sessionID: sessionA, type: StreamRequestTypes.STOP })),
        )
        assert.equal(callbackB.mock.callCount(), 0)
        assert.deepEqual(rtp.sessionIdentifier, sessionB)
        assert.equal(rtp.streamStatus, 1) // StreamingStatus.IN_USE
        assert.deepEqual(await answers([connectionA, connectionB]), answersBefore)
      })
    }

    it('should answer with an error when a delayed response is missing the audio info', async () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const prepareStream = (_request: unknown, callback: PrepareStreamCallback) => {
        // like most plugins, call back after some asynchronous work
        setTimeout(() => callback(undefined, {
          video: {
            port: 5000,
            ssrc: 1,
            srtp_key: Buffer.alloc(16),
            srtp_salt: Buffer.alloc(14),
          },
        }), 1)
      }
      mock.method(MockDelegate.prototype, 'prepareStream', prepareStream as () => void)

      const setupEndpoints = rtp.service.getCharacteristic(Characteristic.SetupEndpoints)
      const connection = buildMockConnection()
      const errors: Error[] = []
      const onUncaught = (error: Error) => errors.push(error)
      process.on('uncaughtException', onUncaught)
      fakeTime.install()

      // The write must settle: a callback the management never calls fails the row rather than its timeout.
      const neverAnswered = new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error('SetupEndpoints callback was never called')), 500)
      })

      try {
        const written = setupEndpoints.handleSetRequest(buildSetupEndpointsTlv(), connection)
        const advanced = fakeTime.advanceAsync(500)

        await assert.rejects(Promise.race([
          written,
          neverAnswered,
        ]), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        await advanced
      } finally {
        fakeTime.uninstall()
        process.off('uncaughtException', onUncaught)
      }

      assert.deepEqual(errors, [])
      assert.equal(rtp.streamStatus, 0) // StreamingStatus.AVAILABLE
      const decoded = tlv.decode(Buffer.from(await setupEndpoints.handleGetRequest(connection) as string, 'base64'))
      // SetupEndpointsResponseTypes.STATUS = 0x02; SetupEndpointsStatus.ERROR = 0x02
      assert.equal(decoded[0x02].readUInt8(0), 0x02)
    })
  })

  describe('handleSetupEndpoints over the setup endpoints codec', () => {
    const ACCESSORY_ADDRESS = '192.0.2.130'

    let controller: CameraController
    let rtp: RTPStreamManagement
    let prepareStream: Mock<(...args: any[]) => any>

    beforeEach(() => {
      controller = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      rtp = controller.streamManagements[0]
      prepareStream = answerWithHubAnswer()
    })

    afterEach(() => {
      mock.reset()
      controller.handleFactoryReset()
    })

    // A connection whose local address is the accessory address the answer names.
    function hubConnection(): HAPConnection {
      return {
        ...buildMockConnection(),
        localAddress: ACCESSORY_ADDRESS,
        getLocalAddress: mock.fn(() => ACCESSORY_ADDRESS),
      } as unknown as HAPConnection
    }

    async function writeSetupEndpoints(value: string, connection: HAPConnection = hubConnection()): Promise<void> {
      await rtp.service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest(value, connection)
    }

    async function readSetupEndpoints(connection: HAPConnection): Promise<unknown> {
      return rtp.service.getCharacteristic(Characteristic.SetupEndpoints).handleGetRequest(connection)
    }

    it('answers a hub request with the hub answer and prepares its stream', async () => {
      const connection = hubConnection()
      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST, connection)

      assert.equal(await readSetupEndpoints(connection), SETUP_ENDPOINTS_HUB_ANSWER)
      assert.equal(prepareStream.mock.callCount(), 1)
      assert.deepEqual(prepareStream.mock.calls[0].arguments[0], {
        sessionID: HUB_SESSION,
        sourceAddress: ACCESSORY_ADDRESS,
        targetAddress: '192.0.2.19',
        addressVersion: 'ipv4',
        video: {
          port: 50010,
          srtpCryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
          srtp_key: HUB_REQUEST_KEYS.videoKey,
          srtp_salt: HUB_REQUEST_KEYS.videoSalt,
        },
        audio: {
          port: 50012,
          srtpCryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
          srtp_key: HUB_REQUEST_KEYS.audioKey,
          srtp_salt: HUB_REQUEST_KEYS.audioSalt,
        },
      } satisfies PrepareStreamRequest)
    })

    it('answers a second request while busy and an error once the session ends', async () => {
      const first = hubConnection()
      const second = hubConnection()
      const neverWrote = hubConnection()
      await writeSetupEndpoints(buildSetupEndpointsTlv(), first)
      await writeSetupEndpoints(buildSetupEndpointsTlv(), second)

      assert.partialDeepStrictEqual(decodeSetupEndpointsResponse(await readSetupEndpoints(first) as string), {
        status: SetupEndpointsStatus.SUCCESS,
        sessionIdentifier: '11111111-1111-1111-1111-111111111111',
      })
      assert.equal(await readSetupEndpoints(second), 'ARARERERERERERERERERERERAgEB')

      rtp.forceStop()

      assert.equal(await readSetupEndpoints(first), 'AgEC')
      assert.equal(await readSetupEndpoints(second), 'AgEC')
      assert.equal(await readSetupEndpoints(neverWrote), 'AgEC')
    })

    it('releases a held answer at a factory reset, its writer then reading an error, and another at destroy, which leaves no listener of its own', async () => {
      mock.method(MockDelegate.prototype, 'handleStreamRequest', () => undefined)
      const reset = hubConnection()
      const destroyed = hubConnection()

      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST, reset)
      assert.equal(await readSetupEndpoints(reset), SETUP_ENDPOINTS_HUB_ANSWER)

      rtp.handleFactoryReset()

      assert.equal(await readSetupEndpoints(reset), 'AgEC')

      // The reset ended the session with one STOP. The next writer prepares anew and holds a success answer.
      await writeSetupEndpoints(buildSetupEndpointsTlv(), destroyed)
      assert.partialDeepStrictEqual(decodeSetupEndpointsResponse(await readSetupEndpoints(destroyed) as string), {
        status: SetupEndpointsStatus.SUCCESS,
        sessionIdentifier: '11111111-1111-1111-1111-111111111111',
      })

      rtp.destroy()

      // The destroy released the held answer and then every listener the management added, which means a read reaches the characteristic's own value, and
      // each characteristic keeps only its service's own change listener.
      assert.equal(await readSetupEndpoints(destroyed), '')
      for (const characteristic of rtp.service.characteristics) {
        assert.deepEqual(
          [CharacteristicEventTypes.GET, CharacteristicEventTypes.SET, CharacteristicEventTypes.CHANGE].map(event => characteristic.listenerCount(event)),
          [0, 0, 1],
        )
      }
    })

    it('holds no answer from a prepare that settles after the stream turns off: its writer is refused then and reads an error once it is back on', async () => {
      const handleStreamRequest = mock.method(MockDelegate.prototype, 'handleStreamRequest', () => undefined)
      const connection = hubConnection()
      const on = connection.on as Mock<HAPConnection['on']>
      const prepared = new Promise<PrepareStreamCallback>((resolve) => {
        prepareStream.mock.mockImplementationOnce((_request: unknown, callback: PrepareStreamCallback) => resolve(callback))
      })
      const written = rtp.service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest(SETUP_ENDPOINTS_HUB_REQUEST, connection)
      const answer = await prepared

      rtp.service.updateCharacteristic(Characteristic.Active, false)
      answer(undefined, HUB_PREPARE_RESPONSE)

      assert.equal(handleStreamRequest.mock.callCount(), 0)
      assert.equal(await written, undefined)
      await assert.rejects(readSetupEndpoints(connection), (reason: unknown) => reason === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      // The session ends with one STOP, sent once the prepare callback has returned, and its close listener stays the connection's only one, because the
      // late answer holds nothing.
      assert.equal(rtp.streamStatus, 0)
      assert.equal(handleStreamRequest.mock.callCount(), 1)
      assert.deepEqual(requestsOf(handleStreamRequest), [
        [
          { sessionID: HUB_SESSION, type: StreamRequestTypes.STOP },
          'function',
        ],
      ])
      assert.equal(on.mock.callCount(), 1)

      rtp.service.updateCharacteristic(Characteristic.Active, true)

      assert.equal(await readSetupEndpoints(connection), 'AgEC')

      const second = hubConnection()
      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST, second)

      assert.equal(await readSetupEndpoints(second), SETUP_ENDPOINTS_HUB_ANSWER)
    })

    it('tells the delegate stop once for a live session at a force-stop and never for a stream without one', async () => {
      const handleStreamRequest = mock.method(MockDelegate.prototype, 'handleStreamRequest', () => undefined)

      rtp.forceStop()

      assert.equal(handleStreamRequest.mock.callCount(), 0)

      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST)
      rtp.forceStop()
      rtp.forceStop()

      assert.equal(handleStreamRequest.mock.callCount(), 1)
      assert.deepEqual(requestsOf(handleStreamRequest), [
        [
          { sessionID: HUB_SESSION, type: StreamRequestTypes.STOP },
          'function',
        ],
      ])
      assert.equal(rtp.streamStatus, 0)
    })

    it('tells the delegate stop once for a live session at a factory reset', async () => {
      const handleStreamRequest = mock.method(MockDelegate.prototype, 'handleStreamRequest', () => undefined)
      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST)

      rtp.handleFactoryReset()
      rtp.handleFactoryReset()

      assert.equal(handleStreamRequest.mock.callCount(), 1)
      assert.deepEqual(requestsOf(handleStreamRequest), [
        [
          { sessionID: HUB_SESSION, type: StreamRequestTypes.STOP },
          'function',
        ],
      ])
      assert.equal(rtp.streamStatus, 0)
    })

    it('prepares a stream from one-byte ports and an ipv6 address', async () => {
      await writeSetupEndpoints(SETUP_ENDPOINTS_NARROW_PORTS)

      assert.equal(prepareStream.mock.callCount(), 1)
      assert.partialDeepStrictEqual(prepareStream.mock.calls[0].arguments[0], {
        targetAddress: 'fe80::1',
        addressVersion: 'ipv6',
        video: { port: 80 },
        audio: { port: 81 },
      })
    })

    it('prepares a stream under the disabled suite with zero-length keys and salts', async () => {
      await writeSetupEndpoints(SETUP_ENDPOINTS_DISABLED_SUITE)

      const { audio, video } = prepareStream.mock.calls[0].arguments[0] as PrepareStreamRequest
      for (const source of [video, audio]) {
        assert.deepEqual(source.srtp_key, Buffer.alloc(0))
        assert.deepEqual(source.srtp_salt, Buffer.alloc(0))
      }
    })

    it('logs the length of each key and salt and never their bytes', async () => {
      const messages = captureDebug('HAP-NodeJS:Camera:RTPStreamManagement')

      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST)

      const output = messages.join('\n')
      assert.ok(!output.includes('<Buffer'))
      for (const secret of Object.values(HUB_REQUEST_KEYS)) {
        assert.ok(!output.includes(secret.toString('hex')))
        assert.ok(!output.includes(secret.toString('base64')))
      }
      assert.match(output, /Video Master Key Length: +16\b/)
      assert.match(output, /Video Master Salt Length: +14\b/)
      assert.match(output, /Audio Master Key Length: +16\b/)
      assert.match(output, /Audio Master Salt Length: +14\b/)
    })
  })

  describe('supported RTP configuration', () => {
    // The value a management advertises for a streaming configuration's suites, the video options shared and the suites the row's own.
    function advertised(srtp: { srtp: boolean } | { supportedCryptoSuites: SRTPCryptoSuites[] }): string {
      return new RTPStreamManagement(0, { video: mockStreamingOptions.video, ...srtp } as CameraStreamingOptions, new MockDelegate()).supportedRTPConfiguration
    }

    it('advertises AgEA for srtp, AgEC without it and for an empty suite list, and both suites delimited', () => {
      assert.equal(advertised({ srtp: true }), 'AgEA')
      assert.equal(advertised({ srtp: false }), 'AgEC')
      assert.equal(advertised({ supportedCryptoSuites: [] }), 'AgEC')
      assert.equal(advertised({
        supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80, SRTPCryptoSuites.NONE],
      }), 'AgEAAAACAQI=')
    })
  })

  describe('setup endpoints over paired connections', () => {
    const serverUsername = 'CA:FE:00:00:00:01'
    const clientUsername = 'CA:FE:00:00:00:02'

    let accessory: Accessory
    let accessoryInfo: AccessoryInfo
    let camera: CameraController
    let clients: HAPHTTPClient[]
    let clientInfo: { username: string, privateKey: Buffer, publicKey: Buffer }

    beforeEach(async () => {
      accessoryInfo = AccessoryInfo.create(serverUsername)
      // @ts-expect-error: private access
      accessoryInfo.setupID = Accessory._generateSetupID()
      accessoryInfo.displayName = 'Camera'
      accessoryInfo.category = Categories.IP_CAMERA
      accessoryInfo.pincode = '031-45-154'
      accessoryInfo.save = mock.fn()

      const clientKeyPair = generateEd25519KeyPair()
      clientInfo = {
        username: clientUsername,
        privateKey: Buffer.from(clientKeyPair.secretKey),
        publicKey: Buffer.from(clientKeyPair.publicKey),
      }
      accessoryInfo.addPairedClient(clientUsername, clientInfo.publicKey, PermissionTypes.ADMIN)

      // The published accessory loads the paired record above in place of a stored one, as the published switch service of the Accessory spec does.
      const paired = accessoryInfo
      mock.method(AccessoryInfo, 'load', () => paired)
      answerWithHubAnswer()

      accessory = new Accessory('Camera', uuid.generate('setup endpoints over paired connections'))
      camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      accessory.configureController(camera)
      clients = []
    })

    afterEach(async () => {
      for (const client of clients) {
        client.destroy()
      }
      await accessory.destroy()
      mock.reset()
    })

    // Publishes the camera and answers the port its server listens on.
    async function publishCamera(): Promise<number> {
      return publishOnLoopback(accessory, {
        username: serverUsername,
        pincode: accessoryInfo.pincode,
        category: Categories.IP_CAMERA,
        advertiser: MDNSAdvertiser.BONJOUR,
        port: 0,
      })
    }

    // A connection that pair-verifies with the published accessory, as a hub's does, and keeps its encrypted session.
    async function pairedClient(port: number): Promise<HAPHTTPClient> {
      const client = new HAPHTTPClient('127.0.0.1', port)
      await client.connect()
      clients.push(client)
      client.enableEncryption(await new PairVerifyClient(client).sendPairVerify({
        username: serverUsername,
        publicKey: Buffer.from(accessoryInfo.signPk),
      }, clientInfo))

      return client
    }

    it('answers the writer\'s read with its own answer and another paired connection\'s read with an error', async () => {
      const port = await publishCamera()
      const writer = await pairedClient(port)
      const other = await pairedClient(port)
      const id = {
        aid: accessory.aid!,
        iid: camera.streamManagements[0].service.getCharacteristic(Characteristic.SetupEndpoints).iid!,
      }

      await writer.sendCharacteristicWrite({
        characteristics: [
          { ...id, value: SETUP_ENDPOINTS_HUB_REQUEST },
        ],
      })

      // A read's value, or the empty string for a read the accessory refused, which no row expects.
      const read = async (client: HAPHTTPClient): Promise<string> => {
        const [data] = (await client.sendCharacteristicRead([id])).body.characteristics

        return 'value' in data
          ? data.value as string
          : ''
      }

      assert.partialDeepStrictEqual(decodeSetupEndpointsResponse(await read(writer)), {
        status: SetupEndpointsStatus.SUCCESS,
        sessionIdentifier: HUB_SESSION,
      })
      assert.equal(await read(other), 'AgEC')
    })

    it('answers a read of Setup Endpoints and Selected RTP Stream Configuration with 207 and -70412 while the camera is off', async () => {
      const client = await pairedClient(await publishCamera())
      const { service } = camera.streamManagements[0]
      const ids = [Characteristic.SetupEndpoints, Characteristic.SelectedRTPStreamConfiguration].map(type => ({
        aid: accessory.aid!,
        iid: service.getCharacteristic(type).iid!,
      }))

      camera.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)

      const { statusCode, body } = await client.sendCharacteristicRead(ids)

      assert.equal(statusCode, HAPHTTPCode.MULTI_STATUS)
      assert.equal(body.characteristics.length, ids.length)
      assert.ok(ids.every(id => body.characteristics.some(data => isDeepStrictEqual(data, { ...id, status: HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE }))))
    })
  })

  describe('a late error answer of a session which already ended', () => {
    it('should leave the next session alone when the stop of an ended session fails late', async () => {
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      mock.method(MockDelegate.prototype, 'prepareStream', prepareOk as () => void)
      const pending: ((e?: Error) => void)[] = []
      const requests: string[] = []
      mock.method(MockDelegate.prototype, 'handleStreamRequest', ((req: { type: string, sessionID: string }, cb: (e?: Error) => void) => {
        requests.push(`${req.type}:${req.sessionID.slice(0, 4)}`)
        pending.push(cb)
      }) as () => void)
      const A = '11111111-1111-1111-1111-111111111111'
      const B = '22222222-2222-2222-2222-222222222222'
      const connA = buildClosableConnection()
      const connB = buildClosableConnection()
      try {
        await new Promise<void>(r => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(true, A), () => r(), connA))
        const endCb = mock.fn();
        (rtp as any)._handleSelectedStreamConfigurationWrite(startTlv(A, 0x00), endCb) // END_SESSION
        assert.equal(rtp.sessionIdentifier, undefined)
        await new Promise<void>(r => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(true, B), () => r(), connB))
        assert.equal(rtp.sessionIdentifier, B, 'after B setup')
        pending[0](new Error('ffmpeg kill failed')) // the delegate answers A's stop late, with an error
        assert.equal(endCb.mock.callCount(), 1)
        assert.deepEqual(requests, ['stop:1111'])
        assert.equal(rtp.sessionIdentifier, B, 'final')
      } finally {
        mock.reset()
        controller.handleFactoryReset()
      }
    })

    it('should leave the next session alone when the start of an ended session fails late', async () => {
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      mock.method(MockDelegate.prototype, 'prepareStream', prepareOk as () => void)
      const pending: ((e?: Error) => void)[] = []
      const requests: string[] = []
      mock.method(MockDelegate.prototype, 'handleStreamRequest', ((req: { type: string, sessionID: string }, cb: (e?: Error) => void) => {
        requests.push(`${req.type}:${req.sessionID.slice(0, 4)}`)
        pending.push(cb)
      }) as () => void)
      const A = '11111111-1111-1111-1111-111111111111'
      const B = '22222222-2222-2222-2222-222222222222'
      const connA = buildClosableConnection()
      const connB = buildClosableConnection()
      try {
        await new Promise<void>(r => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(true, A), () => r(), connA))
        // START reaches the delegate: call the private start with a stub to bypass the parameter parsing
        const startCb = mock.fn()
        const streamCallbackHolder: { cb?: (e?: Error) => void } = {}
        mock.method(rtp as any, '_handleStartStream', ((_v: unknown, _a: unknown, cb: (e?: Error) => void) => {
          (MockDelegate.prototype.handleStreamRequest as any)({ type: 'start', sessionID: A }, cb)
          streamCallbackHolder.cb = cb
        }) as () => void)
        const startValue = tlv.encode(0x01, tlv.encode(0x01, uuid.write(A), 0x02, 0x01), 0x02, Buffer.alloc(0), 0x03, Buffer.alloc(0)).toString('base64');
        (rtp as any)._handleSelectedStreamConfigurationWrite(startValue, startCb)
        connA.close() // controller goes away: stop:1111
        await new Promise<void>(r => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(true, B), () => r(), connB))
        assert.equal(rtp.sessionIdentifier, B, 'after B setup')
        pending[0](new Error('ffmpeg failed to start')) // late start error for A
        assert.deepEqual(requests, ['start:1111', 'stop:1111'])
        assert.equal(rtp.sessionIdentifier, B, 'final')
      } finally {
        mock.reset()
        controller.handleFactoryReset()
      }
    })
  })

  describe('a change listener that throws under the stream\'s own update', () => {
    it('reports a Selected RTP Stream Configuration listener\'s throw at a connection\'s close as its warning, and ends the session', async () => {
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))

      controller.constructServices()
      controller.configureServices()

      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const selected = rtp.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)
      const connection = buildClosableConnection()
      const requests = recordStreamRequests()
      const warnings: string[] = []

      mock.method(MockDelegate.prototype, 'prepareStream', prepareOk as () => void)

      try {
        // @ts-expect-error: private method access
        await new Promise<void>(resolve => rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), () => resolve(), connection))
        selected.once(CharacteristicEventTypes.CHANGE, () => {
          throw new Error('The listener failed.')
        })
        selected.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (_type, message) => warnings.push(message))

        assert.doesNotThrow(() => connection.close())
        assert.deepEqual(warnings, ['Unhandled error thrown inside change listener for characteristic: The listener failed.'])
        // A Streaming Status of AVAILABLE, its one entry's status 0.
        assert.equal(rtp.service.getCharacteristic(Characteristic.StreamingStatus).value, tlv.encode(0x01, 0x00).toString('base64'))
        assert.deepEqual(requests, [`stop:${SESSION}`])
      } finally {
        mock.reset()
        controller.handleFactoryReset()
      }
    })
  })

  describe('handleSetupEndpoints in proxy mode for a camera without audio', () => {
    it('should answer the setup instead of failing on the missing audio response', async () => {
      const options: CameraStreamingOptions = {
        ...mockStreamingOptions,
        proxy: true,
        audio: { codecs: [] },
      }
      const controller = new CameraController(buildControllerOptions(options))
      controller.constructServices()
      controller.configureServices()
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      assert.equal(rtp.videoOnly, true)
      mock.method(MockDelegate.prototype, 'prepareStream', ((_request: unknown, callback: PrepareStreamCallback) => callback(undefined, {
        video: {
          proxy_pt: 99,
          proxy_server_address: '127.0.0.1',
          proxy_server_rtp: 6000,
          proxy_server_rtcp: 6001,
        },
      })) as () => void)
      try {
        const result = await new Promise(resolve => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(), (error: unknown) => resolve(error), buildMockConnection()))
        assert.equal(result, undefined)
        assert.equal(rtp.sessionIdentifier, '11111111-1111-1111-1111-111111111111')
      } finally {
        mock.reset()
        controller.handleFactoryReset()
        for (const management of controller.streamManagements) {
          management.forceStop()
        }
      }
    })
  })

  describe('the cut of a prepare the delegate has not answered', () => {
    let controller: CameraController
    let rtp: RTPStreamManagement
    let requests: string[]

    // Builds the camera whose first stream the row drives, under the streaming options the row names.
    function build(options: CameraStreamingOptions = mockStreamingOptions): void {
      controller = new CameraController(buildControllerOptions(options))
      controller.constructServices()
      controller.configureServices()
      rtp = controller.streamManagements[0]
    }

    beforeEach(() => {
      fakeTime.install()
      build()
      requests = recordStreamRequests()
    })

    afterEach(() => {
      mock.reset()
      controller.handleFactoryReset()
      fakeTime.uninstall()
    })

    // Collects each prepare callback the delegate is handed, answering none.
    function holdPreparations(): PrepareStreamCallback[] {
      const callbacks: PrepareStreamCallback[] = []
      mock.method(MockDelegate.prototype, 'prepareStream', ((_request: unknown, callback: PrepareStreamCallback) => {
        callbacks.push(callback)
      }) as () => void)

      return callbacks
    }

    it('should end a session whose prepare never answers once the write has timed out, leaving the write unanswered and nothing standing', async () => {
      holdPreparations()
      const connection = buildEmitterConnection()
      const listeners = connection.listenerCount('closed')
      const allowance = connection.getMaxListeners()
      const callback = mock.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, connection)
      await fakeTime.advanceAsync(8999)

      assert.equal(callback.mock.callCount(), 0)
      assert.deepEqual(requests, [])
      assert.equal(rtp.streamStatus, 1) // StreamingStatus.IN_USE

      await fakeTime.advanceAsync(1)

      assert.equal(callback.mock.callCount(), 0)
      assert.deepEqual(requests, [`stop:${SESSION}`])
      assert.equal(rtp.streamStatus, 0) // StreamingStatus.AVAILABLE
      assert.equal(connection.listenerCount('closed'), listeners)
      assert.equal(connection.getMaxListeners(), allowance)
      assert.equal(fakeTime.pending, 0)
    })

    it('should clear the cut of a prepare answered with success after the call, and stop nothing', async () => {
      mock.method(MockDelegate.prototype, 'prepareStream', ((request: unknown, callback: PrepareStreamCallback) => {
        setTimeout(prepareOk, 1000, request, callback)
      }) as () => void)
      const callback = mock.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, buildMockConnection())
      await fakeTime.advanceAsync(1000)

      assert.equal(callback.mock.callCount(), 1)
      assert.equal(callback.mock.calls[0].arguments[0], undefined)
      assert.equal(fakeTime.pending, 0)

      await fakeTime.advanceAsync(8000)

      assert.deepEqual(requests, [])
      assert.equal(rtp.sessionIdentifier, SESSION)
    })

    it('should clear the cut of a prepare answered with success inside the call, and stop nothing', async () => {
      mock.method(MockDelegate.prototype, 'prepareStream', prepareOk as () => void)
      const callback = mock.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, buildMockConnection())
      await fakeTime.advanceAsync(0)

      assert.equal(callback.mock.callCount(), 1)
      assert.equal(callback.mock.calls[0].arguments[0], undefined)
      assert.equal(fakeTime.pending, 0)

      await fakeTime.advanceAsync(9000)

      assert.deepEqual(requests, [])
      assert.equal(rtp.sessionIdentifier, SESSION)
    })

    for (const [ending, end] of [
      [
        'the close of its HAP connection',
        (_rtp: RTPStreamManagement, connection: ReturnType<typeof buildClosableConnection>) => connection.close(),
      ],
      [
        'END_SESSION',
        // @ts-expect-error: private method access
        (management: RTPStreamManagement) => management._handleSelectedStreamConfigurationWrite(startTlv(SESSION, END_SESSION), mock.fn()),
      ],
      [
        'a force-stop',
        (management: RTPStreamManagement) => management.forceStop(),
      ],
      [
        'a factory reset',
        (management: RTPStreamManagement) => management.handleFactoryReset(),
      ],
      [
        'its destroy',
        (management: RTPStreamManagement) => management.destroy(),
      ],
    ] as const) {
      it(`should clear the cut of a pending prepare whose session ends at ${ending}, which stops it once`, async () => {
        holdPreparations()
        const connection = buildClosableConnection()

        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), mock.fn(), connection)
        await fakeTime.advanceAsync(1000)
        end(rtp, connection)

        assert.deepEqual(requests, [`stop:${SESSION}`])
        assert.equal(fakeTime.pending, 0)

        await fakeTime.advanceAsync(8000)

        assert.deepEqual(requests, [`stop:${SESSION}`])
      })
    }

    it('should leave the cut of the next session armed when the ended session\'s prepare answers late', async () => {
      const callbacks = holdPreparations()
      const sessionB = '22222222-2222-2222-2222-222222222222'
      const connectionA = buildClosableConnection()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), mock.fn(), connectionA)
      await fakeTime.advanceAsync(1000)
      connectionA.close()
      await fakeTime.advanceAsync(1000)
      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(true, sessionB), mock.fn(), buildClosableConnection())
      await fakeTime.advanceAsync(1000)
      prepareOk(undefined, callbacks[0])
      await fakeTime.advanceAsync(7999)

      // The first session heard its STOP at the close and a second one after its late success, and the second session has heard nothing.
      assert.deepEqual(requests, [`stop:${SESSION}`, `stop:${SESSION}`])

      await fakeTime.advanceAsync(1)

      assert.deepEqual(requests, [`stop:${SESSION}`, `stop:${SESSION}`, `stop:${sessionB}`])
    })

    it('should arm no cut for a session that ended while its proxy sockets were bound, also when the next session started', async () => {
      controller.handleFactoryReset()
      build({ ...mockStreamingOptions, proxy: true })
      const bound: (() => void)[] = []
      mock.method(RTPProxy.prototype, 'setup', () => new Promise<void>(resolve => bound.push(resolve)))
      mock.method(RTPProxy.prototype, 'incomingRTPPort', () => 10000)
      mock.method(RTPProxy.prototype, 'incomingRTCPPort', () => 10001)
      const prepareStream = mock.method(MockDelegate.prototype, 'prepareStream', () => undefined)
      const sessionB = '22222222-2222-2222-2222-222222222222'
      const connectionA = buildClosableConnection()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), mock.fn(), connectionA)
      connectionA.close()
      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(true, sessionB), mock.fn(), buildClosableConnection())
      // The sockets of the ended session are ready last.
      for (const resolve of bound.reverse()) {
        resolve()
      }
      await fakeTime.advanceAsync(0)

      assert.equal(prepareStream.mock.callCount(), 1)
      assert.partialDeepStrictEqual((prepareStream.mock.calls[0]?.arguments as unknown[])[0], { sessionID: sessionB })

      rtp.forceStop()

      assert.deepEqual(requests, [`stop:${SESSION}`, `stop:${sessionB}`])
      assert.equal(fakeTime.pending, 0)
    })

    it('should keep the cut of a pending session when a setup finds the stream busy', async () => {
      holdPreparations()
      const busy = mock.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), mock.fn(), buildClosableConnection())
      await fakeTime.advanceAsync(1000)
      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(true, '22222222-2222-2222-2222-222222222222'), busy, buildClosableConnection())

      assert.partialDeepStrictEqual(decodeSetupEndpointsResponse(busy.mock.calls[0].arguments[1] as string), { status: SetupEndpointsStatus.BUSY })

      await fakeTime.advanceAsync(8000)

      assert.deepEqual(requests, [`stop:${SESSION}`])
    })

    it('should answer a prepare that succeeds after the cut with a communication failure, and tell the delegate STOP once its callback returned', async () => {
      const callbacks = holdPreparations()
      const callback = mock.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, buildMockConnection())
      await fakeTime.advanceAsync(9000)

      assert.deepEqual(requests, [`stop:${SESSION}`])
      assert.doesNotThrow(() => prepareOk(undefined, callbacks[0]))
      assert.deepEqual(callArguments(callback), [
        [HAPStatus.SERVICE_COMMUNICATION_FAILURE],
      ])
      assert.deepEqual(requests, [`stop:${SESSION}`])

      await Promise.resolve()

      assert.deepEqual(requests, [`stop:${SESSION}`, `stop:${SESSION}`])
    })
  })

  describe('a prepare the delegate never answers, written through the accessory', () => {
    it('should leave the write to the accessory, which answers it as timed out with its warning, and end the session once it has', async () => {
      fakeTime.install()
      const accessory = new Accessory('Cam', uuid.generate('a prepare the delegate never answers'))
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      accessory.configureController(controller)
      accessory._identifierCache = new IdentifierCache('AA:BB:CC:DD:EE:FF')
      accessory._assignIDs(accessory._identifierCache)
      const rtp = controller.streamManagements[0]
      const setup = rtp.getService().getCharacteristic(Characteristic.SetupEndpoints)
      mock.method(MockDelegate.prototype, 'prepareStream', () => undefined)
      const requests = recordStreamRequests()
      const warnings: CharacteristicWarningType[] = []
      accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, warning => warnings.push(warning.type))
      const callback = mock.fn()

      try {
        // @ts-expect-error: private method access
        accessory.handleSetCharacteristics(buildMockConnection(), {
          characteristics: [
            {
              aid: 1,
              iid: setup.iid!,
              value: buildSetupEndpointsTlv(),
            },
          ],
        }, callback)
        await fakeTime.advanceAsync(8999)

        assert.equal(callback.mock.callCount(), 0)
        assert.deepEqual(requests, [])
        assert.equal(rtp.streamStatus, 1) // StreamingStatus.IN_USE

        await fakeTime.advanceAsync(1)

        assert.deepEqual(callArguments(callback), [
          [
            undefined,
            {
              characteristics: [
                { aid: 1, iid: setup.iid, status: HAPStatus.OPERATION_TIMED_OUT },
              ],
            },
          ],
        ])
        assert.equal(warnings.filter(type => type === CharacteristicWarningType.TIMEOUT_WRITE).length, 1)
        assert.deepEqual(requests, [`stop:${SESSION}`])
        assert.equal(rtp.streamStatus, 0) // StreamingStatus.AVAILABLE
      } finally {
        mock.reset()
        controller.handleFactoryReset()
        fakeTime.uninstall()
      }
    })
  })

  describe('a delegate that fails a stream preparation', () => {
    const FAILURE = new Error('The camera is offline.')

    let controller: CameraController
    let rtp: RTPStreamManagement
    let requests: string[]
    let error: Mock<(...args: any[]) => any>
    let lines: string[]

    beforeEach(() => {
      fakeTime.install()
      controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      rtp = controller.streamManagements[0]
      requests = recordStreamRequests()
      error = mock.method(console, 'error', () => undefined)
      lines = captureDebug('HAP-NodeJS:Camera:RTPStreamManagement')
    })

    afterEach(() => {
      mock.reset()
      controller.handleFactoryReset()
      fakeTime.uninstall()
    })

    for (const [failure, prepareStream] of [
      [
        'throws',
        (): void => {
          throw FAILURE
        },
      ],
      [
        'returns a promise that rejects',
        async (): Promise<void> => {
          throw FAILURE
        },
      ],
    ] as const) {
      it(`should answer the write with the failure of a delegate that ${failure} before it answers, freeing the stream with no STOP`, async () => {
        mock.method(MockDelegate.prototype, 'prepareStream', prepareStream as () => void)
        const callback = mock.fn()

        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, buildMockConnection())
        await fakeTime.advanceAsync(0)

        assert.deepEqual(callArguments(callback), [
          [FAILURE],
        ])
        const line = onlyArgument(error)
        assert.ok(line.includes('CameraStreamingDelegate failed to prepare a stream: Error: The camera is offline.'))
        assert.ok(lines.some(written => written.includes('ControllerAddress:')))
        assert.deepEqual(lines.filter(line => line.includes('RTP proxy setup failed')), [])
        assert.equal(rtp.streamStatus, 0) // StreamingStatus.AVAILABLE
        assert.equal(rtp.sessionIdentifier, undefined)
        assert.deepEqual(requests, [])
        assert.equal(fakeTime.pending, 0)
      })
    }

    for (const [failure, prepareStream] of [
      [
        'throws',
        (request: unknown, callback: PrepareStreamCallback): void => {
          prepareOk(request, callback)
          throw FAILURE
        },
      ],
      [
        'returns a promise that rejects',
        async (request: unknown, callback: PrepareStreamCallback): Promise<void> => {
          prepareOk(request, callback)
          throw FAILURE
        },
      ],
    ] as const) {
      it(`should keep the answer and the session of a delegate that answers with success and then ${failure}, logging the failure`, async () => {
        mock.method(MockDelegate.prototype, 'prepareStream', prepareStream as () => void)
        const callback = mock.fn()

        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, buildMockConnection())
        await fakeTime.advanceAsync(0)

        assert.equal(callback.mock.callCount(), 1)
        assert.equal(callback.mock.calls[0].arguments[0], undefined)
        const line = onlyArgument(error)
        assert.ok(line.includes('CameraStreamingDelegate failed to prepare a stream: Error: The camera is offline.'))
        assert.equal(rtp.sessionIdentifier, SESSION)
        assert.equal(rtp.streamStatus, 1) // StreamingStatus.IN_USE
        assert.deepEqual(requests, [])
        assert.equal(fakeTime.pending, 0)
      })
    }

    it('should answer the write once and leave the next session standing when a prepare rejects after its HAP connection closed and the next session '
      + 'started', async () => {
      const rejections: ((error: Error) => void)[] = []
      mock.method(MockDelegate.prototype, 'prepareStream', (() => new Promise<void>((_resolve, reject) => {
        rejections.push(reject)
      })) as () => void)
      const sessionB = '22222222-2222-2222-2222-222222222222'
      const connectionA = buildClosableConnection()
      const callbackA = mock.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callbackA, connectionA)
      await fakeTime.advanceAsync(1000)
      connectionA.close()
      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(true, sessionB), mock.fn(), buildClosableConnection())
      await fakeTime.advanceAsync(1000)
      rejections[0](FAILURE)
      await fakeTime.advanceAsync(0)

      assert.equal(callbackA.mock.callCount(), 1)
      assert.deepEqual(requests, [`stop:${SESSION}`])
      assert.equal(rtp.sessionIdentifier, sessionB)
      assert.equal(rtp.streamStatus, 1)
    })
  })

  describe('a delegate that fails a stream request', () => {
    let controller: CameraController
    let rtp: RTPStreamManagement
    let error: Mock<(...args: any[]) => any>

    beforeEach(() => {
      controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      rtp = controller.streamManagements[0]
      rtp.sessionIdentifier = SESSION // a stream is running
      error = mock.method(console, 'error', () => undefined)
    })

    afterEach(() => {
      mock.reset()
      controller.handleFactoryReset()
    })

    // Scripts the delegate's handleStreamRequest by request type, recording each type it hears: a STOP is answered at once, and every other request runs
    // the row's own handler.
    function script(handle: (callback: StreamRequestCallback) => unknown): string[] {
      const requests: string[] = []
      mock.method(MockDelegate.prototype, 'handleStreamRequest', ((request: StreamingRequest, callback: StreamRequestCallback) => {
        requests.push(request.type)

        return request.type === StreamRequestTypes.STOP
          ? callback()
          : handle(callback)
      }) as () => void)

      return requests
    }

    const throwing = (): void => {
      throw new Error('The camera could not stream.')
    }
    const rejecting = async (): Promise<void> => {
      throw new Error('The camera could not stream.')
    }

    for (const [failure, handle] of [
      ['throws', throwing],
      ['returns a promise that rejects before it calls back', rejecting],
    ] as const) {
      it(`should answer a start whose delegate ${failure} with a communication failure, and stop the session`, async () => {
        const requests = script(handle)
        const callback = mock.fn()

        // @ts-expect-error: private method access
        rtp._handleSelectedStreamConfigurationWrite(selectedConfiguration(SESSION, START_SESSION, {
          0x02: START_VIDEO_PARAMETERS,
          0x03: START_AUDIO_PARAMETERS,
        }), callback)
        await settle()

        assert.equal(callback.mock.callCount(), 1)
        assert.equal(callback.mock.calls[0].arguments[0], HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        const line = onlyArgument(error)
        assert.ok(line.includes('CameraStreamingDelegate failed to handle a start stream request: Error: The camera could not stream.'))
        assert.deepEqual(requests, ['start', 'stop'])
        assert.equal(rtp.sessionIdentifier, undefined)
      })
    }

    it('should keep the answer of a delegate that answers a start and then throws, logging the failure', async () => {
      const requests = script((callback) => {
        callback()
        throwing()
      })
      const callback = mock.fn()

      // @ts-expect-error: private method access
      rtp._handleSelectedStreamConfigurationWrite(selectedConfiguration(SESSION, START_SESSION, {
        0x02: START_VIDEO_PARAMETERS,
        0x03: START_AUDIO_PARAMETERS,
      }), callback)
      await settle()

      assert.equal(callback.mock.callCount(), 1)
      assert.equal(callback.mock.calls[0].arguments[0], undefined)
      const line = onlyArgument(error)
      assert.ok(line.includes('CameraStreamingDelegate failed to handle a start stream request: Error: The camera could not stream.'))
      assert.deepEqual(requests, ['start'])
      assert.equal(rtp.sessionIdentifier, SESSION)
    })

    it('should throw at a delegate that calls a start\'s callback a second time, the write answered once', async () => {
      const callbacks: StreamRequestCallback[] = []
      const requests = script((callback) => {
        callbacks.push(callback)
      })
      const callback = mock.fn()

      // @ts-expect-error: private method access
      rtp._handleSelectedStreamConfigurationWrite(selectedConfiguration(SESSION, START_SESSION, {
        0x02: START_VIDEO_PARAMETERS,
        0x03: START_AUDIO_PARAMETERS,
      }), callback)
      await settle()
      callbacks[0]()

      assert.throws(
        () => callbacks[0](),
        (error: Error) => error.message.includes('This callback function has already been called by someone else; it can only be called one time.'),
      )
      assert.equal(callback.mock.callCount(), 1)
      assert.equal(callback.mock.calls[0].arguments[0], undefined)
      assert.deepEqual(callArguments(error), [])
      assert.deepEqual(requests, ['start'])
      assert.equal(rtp.sessionIdentifier, SESSION)
    })

    for (const [failure, handle] of [
      ['throws', throwing],
      ['returns a promise that rejects before it calls back', rejecting],
    ] as const) {
      it(`should answer a reconfigure whose delegate ${failure} with a communication failure and no characteristic warning, and stop the session`, async () => {
        const requests = script(handle)
        const characteristic = rtp.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)
        const warnings = mock.fn()
        characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warnings)

        await assert.rejects(
          characteristic.handleSetRequest(selectedConfiguration(SESSION, RECONFIGURE_SESSION, { 0x02: RECONFIGURE_VIDEO_PARAMETERS })),
          (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
        )
        await settle()

        assert.equal(warnings.mock.callCount(), 0)
        const line = onlyArgument(error)
        assert.ok(line.includes('CameraStreamingDelegate failed to handle a reconfigure stream request: Error: The camera could not stream.'))
        assert.deepEqual(requests, ['reconfigure', 'stop'])
        assert.equal(rtp.sessionIdentifier, undefined)
      })
    }

    for (const [what, value, stops] of [
      [
        'a value whose TLV is cut short',
        CUT_SHORT.toString('base64'),
        [],
      ],
      [
        'a reconfigure whose parameters are cut short',
        selectedConfiguration(SESSION, RECONFIGURE_SESSION, { 0x02: CUT_SHORT }),
        ['stop'],
      ],
      [
        'a start whose selected video parameters are missing',
        selectedConfiguration(SESSION, START_SESSION, { 0x03: START_AUDIO_PARAMETERS }),
        ['stop'],
      ],
      [
        'a start whose selected video parameters are cut short',
        selectedConfiguration(SESSION, START_SESSION, {
          0x02: CUT_SHORT,
          0x03: START_AUDIO_PARAMETERS,
        }),
        ['stop'],
      ],
    ] as const) {
      it(`should answer ${what} as an invalid request with no characteristic warning`, async () => {
        const requests = script(throwing)
        const characteristic = rtp.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)
        const warnings = mock.fn()
        characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warnings)

        await assert.rejects(characteristic.handleSetRequest(value), (reason: unknown) => reason === HAPStatus.INVALID_VALUE_IN_REQUEST)

        assert.equal(warnings.mock.callCount(), 0)
        assert.deepEqual(requests, stops)
        assert.deepEqual(callArguments(error), [])
      })
    }
  })
})
