import type { MockInstance } from 'vitest'

import type { CameraControllerOptions, PrepareStreamCallback } from '../controller/index.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { CameraStreamingOptions, PrepareStreamRequest, PrepareStreamResponse } from './RTPStreamManagement.js'

import { Buffer } from 'node:buffer'
import { format } from 'node:util'

import createDebug from 'debug'
import tweetnacl from 'tweetnacl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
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
import { HAPHTTPClient } from '../../test-utils/HAPHTTPClient.js'
import { PairVerifyClient } from '../../test-utils/PairVerifyClient.js'
import { Accessory, AccessoryEventTypes, Categories, MDNSAdvertiser } from '../Accessory.js'
import {
  AudioStreamingCodecType,
  AudioStreamingSamplerate,
} from '../camera/index.js'
import { Characteristic } from '../Characteristic.js'
import { CameraController } from '../controller/index.js'
import { HAPStatus } from '../HAPServer.js'
import { AccessoryInfo, PermissionTypes } from '../model/AccessoryInfo.js'
import { IdentifierCache } from '../model/IdentifierCache.js'
import { awaitEventOnce } from '../util/promise-utils.js'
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
function answerWithHubAnswer(): MockInstance {
  return vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(((_request: unknown, callback: PrepareStreamCallback) => {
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
    getLocalAddress: vi.fn().mockReturnValue('127.0.0.1'),
    setMaxListeners: vi.fn(),
    getMaxListeners: vi.fn().mockReturnValue(10),
    on: vi.fn((e: string, l: (...a: unknown[]) => void) => {
      (listeners[e] ??= []).push(l)
    }),
    removeListener: vi.fn((e: string, l: (...a: unknown[]) => void) => {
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
  return tlv.encode(0x01, tlv.encode(0x01, uuid.write(sessionId), 0x02, command)).toString('base64')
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

      expect(options.audio?.codecs).toEqual([])
      expect(options.supportedCryptoSuites).toEqual([])
      // without a codec there is no audio, and that holds for every stream, not only for the first
      expect(controller.streamManagements.map(management => management.videoOnly)).toEqual([true, true])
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

      expect(codecs).toEqual([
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
      const callback = vi.fn();

      // empty video/audio config — every indexed buffer access (e.g.
      // `videoParameters[VideoCodecParametersTypes.PROFILE_ID][0]`) would
      // throw without the try/catch from 34056583.

      (rtp as any)._handleStartStream({}, {}, callback)

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
    })

    it('video configuration missing CODEC_PARAMETERS should not throw', () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const callback = vi.fn()

      // SelectedVideoParametersTypes.CODEC_TYPE = 0x01 — provide that but
      // omit CODEC_PARAMETERS / ATTRIBUTES / RTP_PARAMETERS so the inner
      // `tlv.decode(undefined)` would have crashed without the guard.
      const videoConfig = {
        0x01: Buffer.from([0x00]),
      }

      expect(() => {
        (rtp as any)._handleStartStream(videoConfig, {}, callback)
      }).not.toThrow()

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
    })
  })

  describe('debug output', () => {
    it('should not contain the SRTP keys of a stream', () => {
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(() => undefined)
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

      const namespaces = createDebug.disable()
      createDebug.enable('HAP-NodeJS:Camera:RTPStreamManagement')
      const lines: string[] = []
      const log = vi.spyOn(createDebug, 'log').mockImplementation((...args: unknown[]) => {
        lines.push(format(...args))
      })
      try {
        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(request, vi.fn(), buildMockConnection())

        const output = lines.join('\n')
        expect(output).toContain('11111111-1111-1111-1111-111111111111') // the line with the session was written
        // Every form a debug line could print a secret in: hex, the spaced hex of a buffer's inspection, base64, the raw bytes and the decimal bytes.
        for (const secret of Object.values(HUB_REQUEST_KEYS)) {
          for (const form of [
            secret.toString('hex'),
            [...secret].map(byte => byte.toString(16).padStart(2, '0')).join(' '),
            secret.toString('base64'),
            secret.toString('latin1'),
            [...secret].join(','),
          ]) {
            expect(output).not.toContain(form)
          }
        }
        expect(output).not.toContain('<Buffer')
      } finally {
        log.mockRestore()
        createDebug.enable(namespaces)
        vi.restoreAllMocks()
        controller.handleFactoryReset()
      }
    })
  })

  describe('debug output of the accessory', () => {
    it('should not contain the SetupEndpoints value of a write, which holds the SRTP keys', async () => {
      const accessory = new Accessory('Cam', uuid.generate('srtp keys in the accessory debug log'))
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      accessory.configureController(controller)
      accessory._identifierCache = new IdentifierCache('AA:BB:CC:DD:EE:FF')
      accessory._assignIDs(accessory._identifierCache)
      const setup = controller.streamManagements[0].getService().getCharacteristic(Characteristic.SetupEndpoints)
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(() => undefined)

      const value = buildSetupEndpointsTlv()
      const namespaces = createDebug.disable()
      createDebug.enable('HAP-NodeJS:*')
      const lines: string[] = []
      const log = vi.spyOn(createDebug, 'log').mockImplementation((...args: unknown[]) => {
        lines.push(format(...args))
      })
      try {
        // @ts-expect-error: private method access
        accessory.handleSetCharacteristics(buildMockConnection(), {
          characteristics: [
            { aid: 1, iid: setup.iid!, value },
          ],
        }, vi.fn())
        await new Promise(resolve => setTimeout(resolve, 10))

        const output = lines.join('\n')
        expect(output).toContain('Processing characteristic set') // the lines were written
        expect(output).not.toContain(value)
      } finally {
        log.mockRestore()
        createDebug.enable(namespaces)
        vi.restoreAllMocks()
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
      vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(handleStreamRequest as () => void)

      const maxBitRate = Buffer.alloc(2)
      maxBitRate.writeUInt16LE(300)
      const reconfigure = tlv.encode(
        0x01, tlv.encode(0x01, uuid.write(sessionId), 0x02, 0x04), // session control: RECONFIGURE_SESSION
        0x02, tlv.encode(
          0x03, tlv.encode(0x01, tlv.writeUInt16(1280), 0x02, tlv.writeUInt16(720), 0x03, 30), // attributes
          0x04, tlv.encode(0x03, maxBitRate, 0x04, tlv.writeFloat32LE(0.5)), // rtp parameters
        ),
      ).toString('base64')
      const callback = vi.fn()

      try {
        // @ts-expect-error: private method access
        rtp._handleSelectedStreamConfigurationWrite(reconfigure, callback)

        expect(callback).toHaveBeenCalledTimes(1)
        expect(callback.mock.calls[0][0]).toBeInstanceOf(Error)
        expect(requests).toEqual(['reconfigure', 'stop'])
        expect(rtp.sessionIdentifier).toBeUndefined()
      } finally {
        vi.restoreAllMocks()
        controller.handleFactoryReset()
      }
    })
  })

  describe('handleSetupEndpoints proxy rejection', () => {
    let controller: CameraController
    let setupSpy: MockInstance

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
      setupSpy?.mockRestore()
      controller.handleFactoryReset()
    })

    it('should free the stream and answer when the local address can not be found', () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const connection = buildMockConnection()
      vi.mocked(connection.getLocalAddress).mockImplementation(() => {
        throw new Error('Could not find ipv4 address for interface en0')
      })
      const callback = vi.fn()

      expect(() => {
        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, connection)
      }).not.toThrow()

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toBeInstanceOf(Error)
      expect(rtp.streamStatus).toBe(0) // StreamingStatus.AVAILABLE
      expect(rtp.sessionIdentifier).toBeUndefined()
    })

    it('should fail gracefully when RTPProxy.setup rejects', async () => {
      setupSpy = vi.spyOn(RTPProxy.prototype, 'setup')
        .mockImplementation(() => Promise.reject(new Error('socket creation failed')))

      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const error = await new Promise<Error | undefined>((resolve) => {
        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), (err) => {
          resolve(err as Error | undefined)
        }, buildMockConnection())
      })

      expect(error).toBeInstanceOf(Error)
      expect(error!.message).toBe('socket creation failed')
    })

    it('answers a read with an ERROR status when proxy setup rejects', async () => {
      setupSpy = vi.spyOn(RTPProxy.prototype, 'setup')
        .mockImplementation(() => Promise.reject(new Error('bind failed')))

      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const setupEndpoints = rtp.service.getCharacteristic(Characteristic.SetupEndpoints)
      const connection = buildMockConnection()

      await expect(setupEndpoints.handleSetRequest(buildSetupEndpointsTlv(), connection)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      const response = await setupEndpoints.handleGetRequest(connection) as string
      const decoded = tlv.decode(Buffer.from(response, 'base64'))
      // SetupEndpointsResponseTypes.STATUS = 0x02; SetupEndpointsStatus.ERROR = 0x02
      expect(decoded[0x02].readUInt8(0)).toBe(0x02)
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
      vi.restoreAllMocks()
      controller.handleFactoryReset()
    })

    it('should not ask the delegate to prepare the ended session, also when the next session started', async () => {
      const bound: (() => void)[] = []
      vi.spyOn(RTPProxy.prototype, 'setup').mockImplementation(() => new Promise<void>(resolve => bound.push(resolve)))
      vi.spyOn(RTPProxy.prototype, 'incomingRTPPort').mockReturnValue(10000)
      vi.spyOn(RTPProxy.prototype, 'incomingRTCPPort').mockReturnValue(10001)
      const prepareStream = vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(() => undefined)

      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const first = vi.fn()
      const second = vi.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), first, buildMockConnection())
      // @ts-expect-error: private method access
      rtp.handleSessionClosed() // e.g. the connection closed
      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(true, '22222222-2222-2222-2222-222222222222'), second, buildMockConnection())

      expect(bound).toHaveLength(4) // video and audio of both sessions
      bound.reverse().forEach(resolve => resolve()) // the sockets of the ended session are ready last
      await new Promise(resolve => setImmediate(resolve))

      expect(first).toHaveBeenCalledExactlyOnceWith(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(prepareStream).toHaveBeenCalledTimes(1)
      expect((prepareStream.mock.calls[0] as unknown[])[0]).toMatchObject({
        sessionID: '22222222-2222-2222-2222-222222222222',
        video: { proxy_rtp: 10000, proxy_rtcp: 10001 },
        audio: { proxy_rtp: 10000, proxy_rtcp: 10001 },
      })
      expect(second).not.toHaveBeenCalled() // still waits for the delegate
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
      const callback = vi.fn()

      expect(() => {
        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(buildSetupEndpointsTlv(false), callback, buildMockConnection())
      }).not.toThrow()

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect(rtp.streamStatus).toBe(0) // StreamingStatus.AVAILABLE
      expect(rtp.sessionIdentifier).toBeUndefined()

      // the next valid request must not be answered with BUSY
      const setupEndpoints = rtp.service.getCharacteristic(Characteristic.SetupEndpoints)
      const connection = buildMockConnection()
      await expect(setupEndpoints.handleSetRequest(buildSetupEndpointsTlv(), connection)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      const decoded = tlv.decode(Buffer.from(await setupEndpoints.handleGetRequest(connection) as string, 'base64'))
      // SetupEndpointsResponseTypes.STATUS = 0x02; SetupEndpointsStatus.BUSY = 0x01
      expect(decoded[0x02].readUInt8(0)).not.toBe(0x01)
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
      vi.restoreAllMocks()
      controller.handleFactoryReset()
    })

    it('should answer busy to the connection which asked and keep the response of the active session', async () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(((_request: unknown, callback: PrepareStreamCallback) => callback(undefined, {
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
      expect(uuid.unparse(responseA[0x01])).toBe(sessionA)
      expect(responseA[0x02].readUInt8(0)).toBe(0x00)

      await expect(characteristic.handleSetRequest(buildSetupEndpointsTlv(true, sessionB), connectionB)).resolves.toBeUndefined()

      // the controller which asked reads the answer for its own request, like before
      const responseB = await read(connectionB)
      expect(uuid.unparse(responseB[0x01])).toBe(sessionB)
      expect(responseB[0x02].readUInt8(0)).toBe(0x01)
      expect(Object.keys(responseB)).toEqual(['1', '2'])

      // the session which holds the stream still has its response
      expect(await read(connectionA)).toEqual(responseA)
      expect(await read(connectionB)).toEqual(responseB)

      // once the stream is free again, everybody reads the default response, like before
      // @ts-expect-error: private method access
      rtp.handleSessionClosed()
      const idle = await read(buildMockConnection())
      expect(await read(connectionB)).toEqual(idle)
      expect(await read(connectionA)).toEqual(idle)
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
      vi.restoreAllMocks()
      controller.handleFactoryReset()
    })

    it('should answer a setup with an error when the delegate gives neither an error nor a response', async () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(((_request: unknown, callback: PrepareStreamCallback) => {
        callback()
      }) as () => void)

      const result = await new Promise(resolve => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(), (error: unknown) => resolve(error), buildMockConnection()))
      expect(result).toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(rtp.sessionIdentifier).toBeUndefined()
    })

    it.each([
      [
        'an error',
        (callback: PrepareStreamCallback) => callback(new Error('camera offline')),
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
      ],
    ])('should ignore %s for a session which ended while it was prepared', async (_name, answer) => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const prepareCallbacks: PrepareStreamCallback[] = []
      const prepareStream = (_request: unknown, callback: PrepareStreamCallback) => {
        prepareCallbacks.push(callback)
      }
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareStream as () => void)
      const characteristic = rtp.getService().getCharacteristic(Characteristic.SetupEndpoints)
      const answers = async (connections: HAPConnection[]) => Promise.all(connections.map(async connection => characteristic.handleGetRequest(connection)))
      const sessionA = '11111111-1111-1111-1111-111111111111'
      const sessionB = '22222222-2222-2222-2222-222222222222'
      const connectionA = buildMockConnection()
      const connectionB = buildMockConnection()
      const callbackA = vi.fn()
      const callbackB = vi.fn()

      // each write goes through the characteristic, which holds the answer its connection reads
      characteristic.handleSetRequest(buildSetupEndpointsTlv(true, sessionA), connectionA).then(() => callbackA(), callbackA)
      await vi.waitFor(() => expect(prepareCallbacks).toHaveLength(1))
      // @ts-expect-error: private method access
      rtp.handleSessionClosed() // e.g. the HAP connection closed while the delegate is still preparing
      characteristic.handleSetRequest(buildSetupEndpointsTlv(true, sessionB), connectionB).then(() => callbackB(), callbackB)
      await vi.waitFor(() => expect(prepareCallbacks).toHaveLength(2))
      const answersBefore = await answers([connectionA, connectionB])

      answer(prepareCallbacks[0]) // the late answer for the first session

      await vi.waitFor(() => expect(callbackA).toHaveBeenCalledExactlyOnceWith(HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      expect(callbackB).not.toHaveBeenCalled()
      expect(rtp.sessionIdentifier).toEqual(sessionB)
      expect(rtp.streamStatus).toBe(1) // StreamingStatus.IN_USE
      expect(await answers([connectionA, connectionB])).toEqual(answersBefore)
    })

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
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareStream as () => void)

      const setupEndpoints = rtp.service.getCharacteristic(Characteristic.SetupEndpoints)
      const connection = buildMockConnection()
      const errors: Error[] = []
      const onUncaught = (error: Error) => errors.push(error)
      process.on('uncaughtException', onUncaught)

      // The write must settle: a callback the management never calls fails the row rather than its timeout.
      let timer: ReturnType<typeof setTimeout> | undefined
      const neverAnswered = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('SetupEndpoints callback was never called')), 500)
      })

      try {
        await expect(Promise.race([
          setupEndpoints.handleSetRequest(buildSetupEndpointsTlv(), connection),
          neverAnswered,
        ]))
          .rejects
          .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      } finally {
        clearTimeout(timer)
        process.off('uncaughtException', onUncaught)
      }

      expect(errors).toEqual([])
      expect(rtp.streamStatus).toBe(0) // StreamingStatus.AVAILABLE
      const decoded = tlv.decode(Buffer.from(await setupEndpoints.handleGetRequest(connection) as string, 'base64'))
      // SetupEndpointsResponseTypes.STATUS = 0x02; SetupEndpointsStatus.ERROR = 0x02
      expect(decoded[0x02].readUInt8(0)).toBe(0x02)
    })
  })

  describe('handleSetupEndpoints over the setup endpoints codec', () => {
    const ACCESSORY_ADDRESS = '192.0.2.130'

    let controller: CameraController
    let rtp: RTPStreamManagement
    let prepareStream: MockInstance

    beforeEach(() => {
      controller = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      rtp = controller.streamManagements[0]
      prepareStream = answerWithHubAnswer()
    })

    afterEach(() => {
      vi.restoreAllMocks()
      controller.handleFactoryReset()
    })

    // A connection whose local address is the accessory address the answer names.
    function hubConnection(): HAPConnection {
      return {
        ...buildMockConnection(),
        localAddress: ACCESSORY_ADDRESS,
        getLocalAddress: vi.fn().mockReturnValue(ACCESSORY_ADDRESS),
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

      await expect(readSetupEndpoints(connection)).resolves.toBe(SETUP_ENDPOINTS_HUB_ANSWER)
      expect(prepareStream).toHaveBeenCalledTimes(1)
      expect(prepareStream.mock.calls[0][0]).toEqual({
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

      expect(decodeSetupEndpointsResponse(await readSetupEndpoints(first) as string)).toMatchObject({
        status: SetupEndpointsStatus.SUCCESS,
        sessionIdentifier: '11111111-1111-1111-1111-111111111111',
      })
      await expect(readSetupEndpoints(second)).resolves.toBe('ARARERERERERERERERERERERAgEB')

      rtp.forceStop()

      await expect(readSetupEndpoints(first)).resolves.toBe('AgEC')
      await expect(readSetupEndpoints(second)).resolves.toBe('AgEC')
      await expect(readSetupEndpoints(neverWrote)).resolves.toBe('AgEC')
    })

    it('releases a held answer at a factory reset, its writer then reading an error, and another at destroy the same way', async () => {
      vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(() => undefined)
      const reset = hubConnection()
      const destroyed = hubConnection()

      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST, reset)
      await expect(readSetupEndpoints(reset)).resolves.toBe(SETUP_ENDPOINTS_HUB_ANSWER)

      rtp.handleFactoryReset()

      await expect(readSetupEndpoints(reset)).resolves.toBe('AgEC')

      // The reset ended the session with one STOP. The next writer prepares anew and holds a success answer.
      await writeSetupEndpoints(buildSetupEndpointsTlv(), destroyed)
      expect(decodeSetupEndpointsResponse(await readSetupEndpoints(destroyed) as string)).toMatchObject({
        status: SetupEndpointsStatus.SUCCESS,
        sessionIdentifier: '11111111-1111-1111-1111-111111111111',
      })

      rtp.destroy()

      await expect(readSetupEndpoints(destroyed)).resolves.toBe('AgEC')
    })

    it('holds no answer from a prepare that settles after the stream turns off: its writer reads an error then and once the stream is back on', async () => {
      const handleStreamRequest = vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(() => undefined)
      const connection = hubConnection()
      const prepared = new Promise<PrepareStreamCallback>((resolve) => {
        prepareStream.mockImplementationOnce((_request: unknown, callback: PrepareStreamCallback) => resolve(callback))
      })
      const written = rtp.service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest(SETUP_ENDPOINTS_HUB_REQUEST, connection)
      const answer = await prepared

      rtp.service.updateCharacteristic(Characteristic.Active, false)
      answer(undefined, HUB_PREPARE_RESPONSE)

      expect(handleStreamRequest).not.toHaveBeenCalled()
      await expect(written).resolves.toBeUndefined()
      await expect(readSetupEndpoints(connection)).resolves.toBe('AgEC')
      // The session ends with one STOP, sent once the prepare callback has returned, and its close listener stays the connection's only one, because the
      // late answer holds nothing.
      expect(rtp.streamStatus).toBe(0)
      expect(handleStreamRequest).toHaveBeenCalledTimes(1)
      expect(handleStreamRequest).toHaveBeenCalledWith({ sessionID: HUB_SESSION, type: StreamRequestTypes.STOP }, expect.any(Function))
      expect(connection.on).toHaveBeenCalledTimes(1)

      rtp.service.updateCharacteristic(Characteristic.Active, true)

      await expect(readSetupEndpoints(connection)).resolves.toBe('AgEC')

      const second = hubConnection()
      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST, second)

      await expect(readSetupEndpoints(second)).resolves.toBe(SETUP_ENDPOINTS_HUB_ANSWER)
    })

    it('tells the delegate stop once for a live session at a force-stop and never for a stream without one', async () => {
      const handleStreamRequest = vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(() => undefined)

      rtp.forceStop()

      expect(handleStreamRequest).not.toHaveBeenCalled()

      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST)
      rtp.forceStop()
      rtp.forceStop()

      expect(handleStreamRequest).toHaveBeenCalledTimes(1)
      expect(handleStreamRequest).toHaveBeenCalledWith({ sessionID: HUB_SESSION, type: StreamRequestTypes.STOP }, expect.any(Function))
      expect(rtp.streamStatus).toBe(0)
    })

    it('tells the delegate stop once for a live session at a factory reset', async () => {
      const handleStreamRequest = vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(() => undefined)
      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST)

      rtp.handleFactoryReset()
      rtp.handleFactoryReset()

      expect(handleStreamRequest).toHaveBeenCalledTimes(1)
      expect(handleStreamRequest).toHaveBeenCalledWith({ sessionID: HUB_SESSION, type: StreamRequestTypes.STOP }, expect.any(Function))
      expect(rtp.streamStatus).toBe(0)
    })

    it('prepares a stream from one-byte ports and an ipv6 address', async () => {
      await writeSetupEndpoints(SETUP_ENDPOINTS_NARROW_PORTS)

      expect(prepareStream).toHaveBeenCalledTimes(1)
      expect(prepareStream.mock.calls[0][0]).toMatchObject({
        targetAddress: 'fe80::1',
        addressVersion: 'ipv6',
        video: { port: 80 },
        audio: { port: 81 },
      })
    })

    it('prepares a stream under the disabled suite with zero-length keys and salts', async () => {
      await writeSetupEndpoints(SETUP_ENDPOINTS_DISABLED_SUITE)

      const { audio, video } = prepareStream.mock.calls[0][0] as PrepareStreamRequest
      for (const source of [video, audio]) {
        expect(source.srtp_key).toEqual(Buffer.alloc(0))
        expect(source.srtp_salt).toEqual(Buffer.alloc(0))
      }
    })

    it('logs the length of each key and salt and never their bytes', async () => {
      const previousNamespaces = createDebug.disable()
      const originalLog = createDebug.log
      const messages: string[] = []

      createDebug.enable('HAP-NodeJS:Camera:RTPStreamManagement')
      createDebug.log = (...args: unknown[]) => {
        messages.push(format(...args))
      }

      try {
        await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST)
      } finally {
        createDebug.log = originalLog
        createDebug.enable(previousNamespaces)
      }

      const output = messages.join('\n')
      expect(output).not.toContain('<Buffer')
      for (const secret of Object.values(HUB_REQUEST_KEYS)) {
        expect(output).not.toContain(secret.toString('hex'))
        expect(output).not.toContain(secret.toString('base64'))
      }
      expect(output).toMatch(/Video Master Key Length: +16\b/)
      expect(output).toMatch(/Video Master Salt Length: +14\b/)
      expect(output).toMatch(/Audio Master Key Length: +16\b/)
      expect(output).toMatch(/Audio Master Salt Length: +14\b/)
    })
  })

  describe('supported RTP configuration', () => {
    // The value a management advertises for a streaming configuration's suites, the video options shared and the suites the row's own.
    function advertised(srtp: { srtp: boolean } | { supportedCryptoSuites: SRTPCryptoSuites[] }): string {
      return new RTPStreamManagement(0, { video: mockStreamingOptions.video, ...srtp } as CameraStreamingOptions, new MockDelegate()).supportedRTPConfiguration
    }

    it('advertises AgEA for srtp, AgEC without it and for an empty suite list, and both suites delimited', () => {
      expect(advertised({ srtp: true })).toBe('AgEA')
      expect(advertised({ srtp: false })).toBe('AgEC')
      expect(advertised({ supportedCryptoSuites: [] })).toBe('AgEC')
      expect(advertised({
        supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80, SRTPCryptoSuites.NONE],
      })).toBe('AgEAAAACAQI=')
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
      accessoryInfo.save = vi.fn()

      const clientKeyPair = tweetnacl.sign.keyPair()
      clientInfo = {
        username: clientUsername,
        privateKey: Buffer.from(clientKeyPair.secretKey),
        publicKey: Buffer.from(clientKeyPair.publicKey),
      }
      accessoryInfo.addPairedClient(clientUsername, clientInfo.publicKey, PermissionTypes.ADMIN)

      // The published accessory loads the paired record above in place of a stored one, as the published switch service of the Accessory spec does.
      vi.spyOn(AccessoryInfo, 'load').mockReturnValue(accessoryInfo)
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
      vi.restoreAllMocks()
    })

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
      const listening: Promise<[port: number, hostname: string]> = awaitEventOnce(accessory, AccessoryEventTypes.LISTENING)
      await accessory.publish({
        username: serverUsername,
        pincode: accessoryInfo.pincode,
        category: Categories.IP_CAMERA,
        advertiser: MDNSAdvertiser.BONJOUR,
        port: 0,
      })
      const [port] = await listening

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

      expect(decodeSetupEndpointsResponse(await read(writer))).toMatchObject({
        status: SetupEndpointsStatus.SUCCESS,
        sessionIdentifier: HUB_SESSION,
      })
      expect(await read(other)).toBe('AgEC')
    })
  })

  describe('a late error answer of a session which already ended', () => {
    it('should leave the next session alone when the stop of an ended session fails late', async () => {
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareOk as () => void)
      const pending: ((e?: Error) => void)[] = []
      const requests: string[] = []
      vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(((req: { type: string, sessionID: string }, cb: (e?: Error) => void) => {
        requests.push(`${req.type}:${req.sessionID.slice(0, 4)}`)
        pending.push(cb)
      }) as () => void)
      const A = '11111111-1111-1111-1111-111111111111'
      const B = '22222222-2222-2222-2222-222222222222'
      const connA = buildClosableConnection()
      const connB = buildClosableConnection()
      try {
        await new Promise<void>(r => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(true, A), () => r(), connA))
        const endCb = vi.fn();
        (rtp as any)._handleSelectedStreamConfigurationWrite(startTlv(A, 0x00), endCb) // END_SESSION
        expect(rtp.sessionIdentifier).toBeUndefined()
        await new Promise<void>(r => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(true, B), () => r(), connB))
        expect(rtp.sessionIdentifier, 'after B setup').toBe(B)
        pending[0](new Error('ffmpeg kill failed')) // the delegate answers A's stop late, with an error
        expect(endCb).toHaveBeenCalledTimes(1)
        expect(requests).toEqual(['stop:1111'])
        expect(rtp.sessionIdentifier, 'final').toBe(B)
      } finally {
        vi.restoreAllMocks()
        controller.handleFactoryReset()
      }
    })

    it('should leave the next session alone when the start of an ended session fails late', async () => {
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareOk as () => void)
      const pending: ((e?: Error) => void)[] = []
      const requests: string[] = []
      vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(((req: { type: string, sessionID: string }, cb: (e?: Error) => void) => {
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
        const startCb = vi.fn()
        const streamCallbackHolder: { cb?: (e?: Error) => void } = {}
        vi.spyOn(rtp as any, '_handleStartStream').mockImplementation(((_v: unknown, _a: unknown, cb: (e?: Error) => void) => {
          (MockDelegate.prototype.handleStreamRequest as any)({ type: 'start', sessionID: A }, cb)
          streamCallbackHolder.cb = cb
        }) as () => void)
        const startValue = tlv.encode(0x01, tlv.encode(0x01, uuid.write(A), 0x02, 0x01), 0x02, Buffer.alloc(0), 0x03, Buffer.alloc(0)).toString('base64');
        (rtp as any)._handleSelectedStreamConfigurationWrite(startValue, startCb)
        connA.close() // controller goes away: stop:1111
        await new Promise<void>(r => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(true, B), () => r(), connB))
        expect(rtp.sessionIdentifier, 'after B setup').toBe(B)
        pending[0](new Error('ffmpeg failed to start')) // late start error for A
        expect(requests).toEqual(['start:1111', 'stop:1111'])
        expect(rtp.sessionIdentifier, 'final').toBe(B)
      } finally {
        vi.restoreAllMocks()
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
      expect(rtp.videoOnly).toBe(true)
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(((_request: unknown, callback: PrepareStreamCallback) => callback(undefined, {
        video: {
          proxy_pt: 99,
          proxy_server_address: '127.0.0.1',
          proxy_server_rtp: 6000,
          proxy_server_rtcp: 6001,
        },
      })) as () => void)
      try {
        const result = await new Promise(resolve => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(), (error: unknown) => resolve(error), buildMockConnection()))
        expect(result).toBeUndefined()
        expect(rtp.sessionIdentifier).toBe('11111111-1111-1111-1111-111111111111')
      } finally {
        vi.restoreAllMocks()
        controller.handleFactoryReset()
        controller.streamManagements.forEach(management => management.forceStop())
      }
    })
  })
})
