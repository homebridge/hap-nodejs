import type { AddressInfo } from 'node:net'

import type {
  AccessoriesResponse,
  CharacteristicId,
  CharacteristicReadData,
  CharacteristicsWriteRequest,
  CharacteristicsWriteResponse,
  ResourceRequest,
} from '../types.js'
import type { IdentifyCallback } from './HAPServer.js'
import type { PairingInformation } from './model/AccessoryInfo.js'
import type { HAPConnection, HAPEncryption } from './util/eventedhttp.js'

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import net from 'node:net'

import createDebug from 'debug'
import { SRP, SrpServer } from 'fast-srp-hap'
import tweetnacl from 'tweetnacl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { HAPMimeTypes, PairingStates, PairMethods, TLVValues } from '../internal-types.js'
import { HAPHTTPClient } from '../test-utils/HAPHTTPClient.js'
import { PairSetupClient } from '../test-utils/PairSetupClient.js'
import { PairVerifyClient } from '../test-utils/PairVerifyClient.js'
import {
  ResourceRequestType,
} from '../types.js'
import { Accessory } from './Accessory.js'
import { Characteristic, Formats, Perms } from './Characteristic.js'
import {
  HAPHTTPCode,
  HAPPairingHTTPCode,
  HAPServer,
  HAPServerEventTypes,
  HAPStatus,
  IsKnownHAPStatusError,
  TLVErrorCode,
} from './HAPServer.js'
import { AccessoryInfo, PermissionTypes } from './model/AccessoryInfo.js'
import { Service } from './Service.js'
import { EventedHTTPServerEvent } from './util/eventedhttp.js'
import * as hapCrypto from './util/hapCrypto.js'
import { awaitEventOnce, PromiseTimeout } from './util/promise-utils.js'
import * as tlv from './util/tlv.js'

describe('HAPServer', () => {
  const serverUsername = 'AA:AA:AA:AA:AA:AA'
  const clientUsername = 'BB:BB:BB:BB:BB:BB'
  const thirdUsername = 'CC:CC:CC:CC:CC:CC'

  let accessoryInfoUnpaired: AccessoryInfo
  const serverInfoUnpaired = {
    username: serverUsername,
    publicKey: Buffer.alloc(0),
  }

  let accessoryInfoPaired: AccessoryInfo
  const serverInfoPaired = {
    username: serverUsername,
    publicKey: Buffer.alloc(0),
  }

  const clientInfo = {
    username: clientUsername,
    privateKey: Buffer.alloc(0),
    publicKey: Buffer.alloc(0),
  }

  let clients: HAPHTTPClient[]
  let server: HAPServer

  async function bindServer(server: HAPServer, port = 0, host = 'localhost'): Promise<[port: number, address: string]> {
    const listenPromise: Promise<[number, string]> = awaitEventOnce(server, HAPServerEventTypes.LISTENING)
    server.listen(port, host)
    return await listenPromise
  }

  // Creates a connected client and registers it for teardown. One client instance owns one TCP connection for its
  // entire lifetime, which is what binds the server's per-connection pairing state to the requests a test sends.
  async function connectClient(port: number, address = 'localhost'): Promise<HAPHTTPClient> {
    const client = new HAPHTTPClient(address, port)
    await client.connect()
    clients.push(client)
    return client
  }

  beforeEach(() => {
    accessoryInfoUnpaired = AccessoryInfo.create(serverUsername)
    // @ts-expect-error: private access
    accessoryInfoUnpaired.setupID = Accessory._generateSetupID()
    accessoryInfoUnpaired.displayName = 'Outlet'
    accessoryInfoUnpaired.category = 7
    accessoryInfoUnpaired.pincode = ' 031-45-154'
    serverInfoUnpaired.publicKey = Buffer.from(accessoryInfoUnpaired.signPk)

    accessoryInfoPaired = AccessoryInfo.create(serverUsername)
    // @ts-expect-error: private access
    accessoryInfoPaired.setupID = Accessory._generateSetupID()
    accessoryInfoPaired.displayName = 'Outlet'
    accessoryInfoPaired.category = 7
    accessoryInfoPaired.pincode = ' 031-45-154'
    serverInfoPaired.publicKey = Buffer.from(accessoryInfoPaired.signPk)

    const clientKeyPair = tweetnacl.sign.keyPair()
    clientInfo.privateKey = Buffer.from(clientKeyPair.secretKey)
    clientInfo.publicKey = Buffer.from(clientKeyPair.publicKey)
    accessoryInfoPaired.addPairedClient(clientUsername, clientInfo.publicKey, PermissionTypes.ADMIN)

    clients = []
  })

  afterEach(() => {
    for (const client of clients) {
      client.destroy()
    }
    server?.stop()
    server?.destroy()
  })

  it('names the accessory and the port when the port is already in use, and still throws', async () => {
    const blocker = net.createServer()
    await new Promise<void>(resolve => blocker.listen(0, 'localhost', resolve))
    const port = (blocker.address() as AddressInfo).port

    try {
      accessoryInfoUnpaired.displayName = 'Test Bridge'
      server = new HAPServer(accessoryInfoUnpaired)

      // Node.js emits the error on the next tick, and what the emit throws is the uncaught exception which ends the process.
      // Catching it here, at the emit, is the only place a test can look at it without ending the test run.
      // @ts-expect-error: private access
      const tcpServer: net.Server = server.httpServer.tcpServer
      const emit = tcpServer.emit.bind(tcpServer)
      const thrown = new Promise<unknown>((resolve) => {
        vi.spyOn(tcpServer, 'emit').mockImplementation((event: string | symbol, ...args: unknown[]) => {
          if (event !== 'error') {
            return emit(event, ...args)
          }
          try {
            emit(event, ...args)
            resolve(undefined) // nothing was thrown: the error was swallowed
          } catch (error) {
            resolve(error)
          }
          return true
        })
      })

      server.listen(port, 'localhost')

      const error = await thrown as Error & { code?: string, syscall?: string, port?: number }
      expect(error).toBeInstanceOf(Error)
      expect(error.message).toMatch(new RegExp(`^\\[Test Bridge ${serverUsername}\\] The HAP server could not start on port ${port}: .*EADDRINUSE`))
      expect((error.cause as Error).message).toContain('EADDRINUSE')
      expect(error.code).toBe('EADDRINUSE')
      expect(error.syscall).toBe('listen')
      expect(error.port).toBe(port)
    } finally {
      vi.restoreAllMocks()
      await new Promise(resolve => blocker.close(resolve))
    }
  })

  it('simple unpaired identify', async () => {
    server = new HAPServer(accessoryInfoUnpaired)
    const [port] = await bindServer(server)

    const promise: Promise<IdentifyCallback> = awaitEventOnce(server, HAPServerEventTypes.IDENTIFY)

    // The identify response is only sent once the event callback fires, so the request bytes go out first, the event is
    // handled, and only then is the response read off the connection.
    const client = await connectClient(port)
    client.write(client.formatHTTPRequest('POST', '/identify'))

    const callback = await promise
    callback() // signal successful identify!

    const response = await client.readHTTPResponse()
    expect(response.statusCode).toBe(HAPHTTPCode.NO_CONTENT)
    expect(response.body.length).toBe(0)
  })

  it('reject unpaired identify on paired server', async () => {
    server = new HAPServer(accessoryInfoPaired)
    const [port] = await bindServer(server)

    const client = await connectClient(port)

    const response = await client.writeHTTPRequest('POST', '/identify')
    expect(response.statusCode).toBe(HAPPairingHTTPCode.BAD_REQUEST)
    expect(JSON.parse(response.body.toString())).toEqual({ status: HAPStatus.INSUFFICIENT_PRIVILEGES })
  })

  it('test-utils successful /pair-setup', async () => {
    server = new HAPServer(accessoryInfoUnpaired)
    const [port] = await bindServer(server)

    server.on(HAPServerEventTypes.PAIR, (username, clientLTPK, callback) => {
      expect(username).toEqual(clientUsername)
      expect(clientLTPK).toEqual(clientInfo.publicKey)
      callback()
    })

    const pairSetup = new PairSetupClient(await connectClient(port))

    const M6 = await pairSetup.sendPairSetup(accessoryInfoPaired.pincode, clientInfo)

    expect(M6.accessoryIdentifier).toEqual(serverUsername)
    expect(M6.accessoryLTPK).toEqual(accessoryInfoUnpaired.signPk)
  })

  it('reject pair-setup after already paired', async () => {
    server = new HAPServer(accessoryInfoPaired)
    const [port] = await bindServer(server)

    const pairSetup = new PairSetupClient(await connectClient(port))

    const response = await pairSetup.sendM1()
    expect(response.statusCode).toBe(HAPPairingHTTPCode.OK)
    const objectsM2 = tlv.decode(response.body)
    expect(objectsM2[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
    expect(objectsM2[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNAVAILABLE)
  })

  it('reject pair-setup with state M3', async () => {
    server = new HAPServer(accessoryInfoUnpaired)
    const [port] = await bindServer(server)

    const pairSetup = new PairSetupClient(await connectClient(port))

    const M3 = await pairSetup.prepareM3({
      salt: crypto.randomBytes(16),
      serverPublicKey: crypto.randomBytes(384),
    }, accessoryInfoUnpaired.pincode)

    const response = await pairSetup.sendM3(M3)
    expect(response.statusCode).toBe(HAPHTTPCode.BAD_REQUEST)

    const objectsM4 = tlv.decode(response.body)
    expect(objectsM4[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M4)
    expect(objectsM4[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
  })

  it('reject pair-setup with state M5', async () => {
    server = new HAPServer(accessoryInfoUnpaired)
    const [port] = await bindServer(server)

    const pairSetup = new PairSetupClient(await connectClient(port))

    const M5 = await pairSetup.prepareM5({
      sharedSecret: crypto.randomBytes(256),
    }, clientInfo)

    const response = await pairSetup.sendM5(M5)
    expect(response.statusCode).toBe(HAPHTTPCode.BAD_REQUEST)

    const objectsM4 = tlv.decode(response.body)
    expect(objectsM4[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M6)
    expect(objectsM4[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
  })

  it('pair-setup does not use the random key as the srp secret as it is, and still pairs', async () => {
    const key = crypto.randomBytes(32)
    vi.spyOn(SRP, 'genKey').mockResolvedValueOnce(key)
    server = new HAPServer(accessoryInfoUnpaired)
    const [port] = await bindServer(server)

    const pairSetup = new PairSetupClient(await connectClient(port))
    const responseM1 = await pairSetup.sendM1()
    const M2 = pairSetup.parseM2(responseM1.body)

    // the B a server would send if it used the random key as b. From that B and the key, the verifier can be worked out
    const plainB = new SrpServer(SRP.params.hap, M2.salt, Buffer.from('Pair-Setup'), Buffer.from(accessoryInfoUnpaired.pincode), key).computeB()
    expect(M2.serverPublicKey.equals(plainB)).toBe(false)

    // the controller does not see a difference: the setup code is accepted and the server proves it knows it too
    const M3 = await pairSetup.prepareM3(M2, accessoryInfoUnpaired.pincode)
    const responseM3 = await pairSetup.sendM3(M3)
    pairSetup.parseM4(responseM3.body, M3) // checks there is no error and the proof of the server is right
  })

  describe('the srp session of a pair-setup', () => {
    // the connection of the server, as the server sees it, once the first request of the client has been answered
    async function startPairSetup(): Promise<[PairSetupClient, () => HAPConnection]> {
      server = new HAPServer(accessoryInfoUnpaired)
      const [port] = await bindServer(server)
      let connection: HAPConnection | undefined
      // @ts-expect-error: private access
      server.httpServer.once(EventedHTTPServerEvent.CONNECTION_OPENED, (opened: HAPConnection) => {
        connection = opened
      })
      const pairSetup = new PairSetupClient(await connectClient(port))
      return [
        pairSetup,
        () => connection!,
      ]
    }

    it('is dropped from the connection once pair-setup worked', async () => {
      const [pairSetup, connection] = await startPairSetup()
      server.on(HAPServerEventTypes.PAIR, (_username, _clientLTPK, callback) => callback())

      await pairSetup.sendPairSetup(accessoryInfoUnpaired.pincode, clientInfo)

      expect(connection().srpServer).toBeUndefined()
      expect(connection()._pairSetupState).toBeUndefined()
    })

    it('is dropped from the connection after a wrong setup code', async () => {
      const [pairSetup, connection] = await startPairSetup()

      const M2 = pairSetup.parseM2((await pairSetup.sendM1()).body)
      expect(connection().srpServer).toBeDefined()

      const response = await pairSetup.sendM3(await pairSetup.prepareM3(M2, '111-22-333'))
      expect(tlv.decode(response.body)[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.AUTHENTICATION)

      expect(connection().srpServer).toBeUndefined()
      expect(connection()._pairSetupState).toBeUndefined()
    })
  })

  it('successful /pair-verify', async () => {
    server = new HAPServer(accessoryInfoPaired)
    const [port] = await bindServer(server)

    const pairVerify = new PairVerifyClient(await connectClient(port))
    await expect(pairVerify.sendPairVerify(serverInfoPaired, clientInfo)).resolves.not.toThrow()
  })

  it('/pair-verify with not being paired', async () => {
    server = new HAPServer(accessoryInfoUnpaired)
    const [port] = await bindServer(server)

    const pairVerify = new PairVerifyClient(await connectClient(port))

    // M1
    const responseM1 = await pairVerify.sendM1()

    // M2
    const M2 = pairVerify.parseM2(responseM1.body, serverInfoUnpaired)

    // M3
    const M3 = pairVerify.prepareM3(M2, clientInfo)

    const responseM3 = await pairVerify.sendM3(M3)
    expect(responseM3.statusCode).toBe(HAPPairingHTTPCode.OK)
    const objectsM4 = tlv.decode(responseM3.body)

    expect(objectsM4[TLVValues.STATE].readUInt8(0)).toBe(PairingStates.M4)
    expect(objectsM4[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.AUTHENTICATION)
  })

  describe('encrypted data length validation', () => {
    it('/pair-setup M5 should reject when ENCRYPTED_DATA is missing', async () => {
      server = new HAPServer(accessoryInfoUnpaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)
      const pairSetup = new PairSetupClient(client)

      // advance the connection state to M4 via real SRP M1 + M3
      const responseM1 = await pairSetup.sendM1()
      const M2 = pairSetup.parseM2(responseM1.body)
      const M3 = await pairSetup.prepareM3(M2, accessoryInfoUnpaired.pincode)
      const responseM3 = await pairSetup.sendM3(M3)
      pairSetup.parseM4(responseM3.body, M3)

      // craft an M5 with no ENCRYPTED_DATA TLV, riding the same connection whose state the handshake advanced
      const response = await client.writeHTTPRequest(
        'POST',
        '/pair-setup',
        tlv.encode(TLVValues.STATE, PairingStates.M5),
        { contentType: HAPMimeTypes.PAIRING_TLV8 },
      )
      expect(response.statusCode).toBe(HAPPairingHTTPCode.OK)

      const objects = tlv.decode(response.body)
      expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M6) // an error in answer to M5 is an M6
      expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.AUTHENTICATION)
    })

    it('/pair-setup M5 should reject when ENCRYPTED_DATA is shorter than the auth tag (16 bytes)', async () => {
      server = new HAPServer(accessoryInfoUnpaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)
      const pairSetup = new PairSetupClient(client)
      const responseM1 = await pairSetup.sendM1()
      const M2 = pairSetup.parseM2(responseM1.body)
      const M3 = await pairSetup.prepareM3(M2, accessoryInfoUnpaired.pincode)
      const responseM3 = await pairSetup.sendM3(M3)
      pairSetup.parseM4(responseM3.body, M3)

      // 8 bytes is below the 16-byte minimum; without the guard this would underflow Buffer.alloc()
      const response = await client.writeHTTPRequest(
        'POST',
        '/pair-setup',
        tlv.encode(
          TLVValues.STATE, PairingStates.M5,
          TLVValues.ENCRYPTED_DATA, Buffer.alloc(8),
        ),
        { contentType: HAPMimeTypes.PAIRING_TLV8 },
      )
      expect(response.statusCode).toBe(HAPPairingHTTPCode.OK)

      const objects = tlv.decode(response.body)
      expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M6) // an error in answer to M5 is an M6
      expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.AUTHENTICATION)
    })

    it('/pair-verify M3 should reject when ENCRYPTED_DATA is missing', async () => {
      server = new HAPServer(accessoryInfoPaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)
      const pairVerify = new PairVerifyClient(client)
      // advance connection state to M2 via M1
      const responseM1 = await pairVerify.sendM1()
      pairVerify.parseM2(responseM1.body, serverInfoPaired)

      const response = await client.writeHTTPRequest(
        'POST',
        '/pair-verify',
        tlv.encode(TLVValues.STATE, PairingStates.M3),
        { contentType: HAPMimeTypes.PAIRING_TLV8 },
      )
      expect(response.statusCode).toBe(HAPPairingHTTPCode.OK)

      const objects = tlv.decode(response.body)
      expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M4)
      expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.AUTHENTICATION)
    })

    it('/pair-verify M3 should reject when ENCRYPTED_DATA is shorter than the auth tag (16 bytes)', async () => {
      server = new HAPServer(accessoryInfoPaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)
      const pairVerify = new PairVerifyClient(client)
      const responseM1 = await pairVerify.sendM1()
      pairVerify.parseM2(responseM1.body, serverInfoPaired)

      const response = await client.writeHTTPRequest(
        'POST',
        '/pair-verify',
        tlv.encode(
          TLVValues.STATE, PairingStates.M3,
          TLVValues.ENCRYPTED_DATA, Buffer.alloc(15),
        ),
        { contentType: HAPMimeTypes.PAIRING_TLV8 },
      )
      expect(response.statusCode).toBe(HAPPairingHTTPCode.OK)

      const objects = tlv.decode(response.body)
      expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M4)
      expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.AUTHENTICATION)
    })
  })

  describe('constant-time pincode comparison', () => {
    it('PUT /characteristics with no authorization header should be rejected', async () => {
      server = new HAPServer(accessoryInfoUnpaired)
      server.allowInsecureRequest = true
      const [port] = await bindServer(server)

      const client = await connectClient(port)

      const response = await client.writeHTTPRequest(
        'PUT',
        '/characteristics',
        Buffer.from(JSON.stringify({
          characteristics: [
            { aid: 1, iid: 9, value: true },
          ],
        })),
      )
      expect(response.statusCode).toBe(HAPPairingHTTPCode.CONNECTION_AUTHORIZATION_REQUIRED)
      expect(JSON.parse(response.body.toString())).toEqual({ status: HAPStatus.INSUFFICIENT_PRIVILEGES })
    })

    it('PUT /characteristics with wrong-length authorization should not crash timingSafeEqual', async () => {
      server = new HAPServer(accessoryInfoUnpaired)
      server.allowInsecureRequest = true
      const [port] = await bindServer(server)

      const client = await connectClient(port)

      // 5 bytes — different length to the 11-byte pincode. Without the
      // length guard added in 12aea013, crypto.timingSafeEqual throws
      // RangeError and the connection would be killed.
      const response = await client.writeHTTPRequest(
        'PUT',
        '/characteristics',
        Buffer.from(JSON.stringify({
          characteristics: [
            { aid: 1, iid: 9, value: true },
          ],
        })),
        {
          headers: { authorization: 'short' },
        },
      )
      expect(response.statusCode).toBe(HAPPairingHTTPCode.CONNECTION_AUTHORIZATION_REQUIRED)
    })

    it('PUT /characteristics with same-length wrong pincode should be rejected', async () => {
      // use a pincode without leading whitespace — node's HTTP parser trims
      // header values, so the fixture's " 031-45-154" can't round-trip and
      // any wrong value with the same leading space hits the wrong-length
      // branch on the server, not the constant-time same-length comparison.
      const info = AccessoryInfo.create(serverUsername)
      // @ts-expect-error: private access
      info.setupID = Accessory._generateSetupID()
      info.displayName = 'Outlet'
      info.category = 7
      info.pincode = '031-45-154'

      server = new HAPServer(info)
      server.allowInsecureRequest = true
      const [port] = await bindServer(server)

      const wrongPincode = '999-99-999' // same length as "031-45-154", different content
      const client = await connectClient(port)

      const response = await client.writeHTTPRequest(
        'PUT',
        '/characteristics',
        Buffer.from(JSON.stringify({
          characteristics: [
            { aid: 1, iid: 9, value: true },
          ],
        })),
        {
          headers: { authorization: wrongPincode },
        },
      )
      expect(response.statusCode).toBe(HAPPairingHTTPCode.CONNECTION_AUTHORIZATION_REQUIRED)
    })

    it('PUT /characteristics with correct pincode should be authorized', async () => {
      // use a pincode without leading whitespace — HTTP header values get trimmed
      // by node's parser so the global test fixture's " 031-45-154" can't round-trip.
      const info = AccessoryInfo.create(serverUsername)
      // @ts-expect-error: private access
      info.setupID = Accessory._generateSetupID()
      info.displayName = 'Outlet'
      info.category = 7
      info.pincode = '031-45-154'

      server = new HAPServer(info)
      server.allowInsecureRequest = true
      const [port] = await bindServer(server)

      server.on(HAPServerEventTypes.SET_CHARACTERISTICS, (_connection, writeRequest, callback) => {
        callback(undefined, {
          characteristics: writeRequest.characteristics.map(c => ({ aid: c.aid, iid: c.iid, status: HAPStatus.SUCCESS })),
        })
      })

      const client = await connectClient(port)

      const response = await client.writeHTTPRequest(
        'PUT',
        '/characteristics',
        Buffer.from(JSON.stringify({
          characteristics: [
            { aid: 1, iid: 9, value: true },
          ],
        })),
        {
          headers: { authorization: info.pincode },
        },
      )
      // a successful insecure PUT returns 204 NO_CONTENT (or 200 if there's a response body)
      expect(response.statusCode).toBeGreaterThanOrEqual(200)
      expect(response.statusCode).toBeLessThan(300)
    })

    it('POST /resource with wrong-length authorization should not crash timingSafeEqual', async () => {
      server = new HAPServer(accessoryInfoUnpaired)
      server.allowInsecureRequest = true
      const [port] = await bindServer(server)

      const client = await connectClient(port)

      const response = await client.writeHTTPRequest(
        'POST',
        '/resource',
        Buffer.from(JSON.stringify({ 'resource-type': 'image', 'image-width': 100, 'image-height': 100 })),
        {
          headers: { authorization: 'short' },
        },
      )
      expect(response.statusCode).toBe(HAPPairingHTTPCode.CONNECTION_AUTHORIZATION_REQUIRED)
      expect(JSON.parse(response.body.toString())).toEqual({ status: HAPStatus.INSUFFICIENT_PRIVILEGES })
    })
  })

  describe('pairing requests with a missing or malformed key', () => {
    function expectPairingError(response: { statusCode: number, headers: Record<string, string>, body: Buffer }, state: PairingStates): void {
      expect(response.statusCode).toBe(HAPPairingHTTPCode.OK)
      expect(response.headers['Content-Type']).toEqual(HAPMimeTypes.PAIRING_TLV8)
      const objects = tlv.decode(response.body)
      expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(state)
      expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
    }

    it.each([
      [
        'no public key',
        tlv.encode(TLVValues.STATE, PairingStates.M1),
      ],
      [
        'a public key of 5 bytes',
        tlv.encode(TLVValues.STATE, PairingStates.M1, TLVValues.PUBLIC_KEY, Buffer.alloc(5, 1)),
      ],
    ])('/pair-verify M1 with %s should be answered with a pairing error', async (_name, body) => {
      server = new HAPServer(accessoryInfoPaired)
      const [port] = await bindServer(server)
      const client = await connectClient(port)

      const response = await client.writeHTTPRequest('POST', '/pair-verify', body, { contentType: HAPMimeTypes.PAIRING_TLV8 })

      expect(response.statusCode).not.toBe(HAPHTTPCode.INTERNAL_SERVER_ERROR)
      expectPairingError(response, PairingStates.M2)
    })

    it.each([
      [
        'no public key',
        tlv.encode(TLVValues.STATE, PairingStates.M3, TLVValues.PASSWORD_PROOF, Buffer.alloc(64, 1)),
      ],
      [
        'no proof',
        tlv.encode(TLVValues.STATE, PairingStates.M3, TLVValues.PUBLIC_KEY, Buffer.alloc(384, 1)),
      ],
      [
        'a public key of only zero bytes',
        tlv.encode(
          TLVValues.STATE,
          PairingStates.M3,
          TLVValues.PUBLIC_KEY,
          Buffer.alloc(384),
          TLVValues.PASSWORD_PROOF,
          Buffer.alloc(64, 1),
        ),
      ],
    ])('/pair-setup M3 with %s should be answered with a pairing error', async (_name, body) => {
      server = new HAPServer(accessoryInfoUnpaired)
      const [port] = await bindServer(server)
      const client = await connectClient(port)
      await new PairSetupClient(client).sendM1()

      const response = await client.writeHTTPRequest('POST', '/pair-setup', body, { contentType: HAPMimeTypes.PAIRING_TLV8 })

      expectPairingError(response, PairingStates.M4)
      // @ts-expect-error: private access
      expect(server.unsuccessfulPairAttempts).toBe(0) // only a wrong pincode counts as an attempt
    })
  })

  describe('prepare write pid', () => {
    it.each([
      [0, HAPHTTPCode.OK, HAPStatus.SUCCESS],
      [11122333, HAPHTTPCode.OK, HAPStatus.SUCCESS],
      ['11122333', HAPHTTPCode.BAD_REQUEST, HAPStatus.INVALID_VALUE_IN_REQUEST],
    ])('PUT /prepare with pid %j should be answered with %d', async (pid, httpCode, status) => {
      server = new HAPServer(accessoryInfoUnpaired)
      server.allowInsecureRequest = true
      const [port] = await bindServer(server)
      const client = await connectClient(port)

      const response = await client.writeHTTPRequest('PUT', '/prepare', Buffer.from(JSON.stringify({ ttl: 1000, pid })))

      expect(response.statusCode).toBe(httpCode)
      expect(JSON.parse(response.body.toString())).toEqual({ status })
    })
  })

  describe('malformed JSON bodies', () => {
    it.each([
      ['PUT', '/prepare', '{'],
      ['PUT', '/prepare', 'null'],
      ['PUT', '/prepare', '[]'],
      ['POST', '/resource', 'nope'],
      ['POST', '/resource', '"text"'],
      ['PUT', '/characteristics', '{"characteristics":'],
      ['PUT', '/characteristics', '{}'],
      ['PUT', '/characteristics', '{"characteristics":{}}'],
    ] as const)('%s %s with body %s should be answered with an invalid value status', async (method, route, body) => {
      // a pincode without the leading whitespace of the fixture, which can't be sent in a header
      const info = AccessoryInfo.create(serverUsername)
      info.displayName = 'Outlet'
      info.category = 7
      info.pincode = '031-45-154'
      server = new HAPServer(info)
      server.allowInsecureRequest = true
      const [port] = await bindServer(server)
      const client = await connectClient(port)

      const response = await client.writeHTTPRequest(method, route, Buffer.from(body), {
        headers: { authorization: info.pincode },
      })

      expect(response.statusCode).toBe(HAPHTTPCode.BAD_REQUEST)
      expect(JSON.parse(response.body.toString())).toEqual({ status: HAPStatus.INVALID_VALUE_IN_REQUEST })
    })
  })

  describe('error argument in pairing debug logs', () => {
    let originalEnable: string
    let originalLog: (...args: unknown[]) => void
    let captured: unknown[][]

    beforeEach(() => {
      captured = []
      // createDebug.disable() returns the namespaces it just disabled, so we
      // can faithfully restore them via createDebug.enable() in afterEach.
      originalEnable = createDebug.disable()
      // route all enabled debug output through our capture function

      originalLog = (createDebug as any).log;

      (createDebug as any).log = function (this: { namespace: string }, ...args: unknown[]) {
        captured.push([this.namespace, ...args])
      }
      createDebug.enable('HAP-NodeJS:HAPServer')
    })

    afterEach(() => {
      (createDebug as any).log = originalLog
      createDebug.disable()
      if (originalEnable) {
        createDebug.enable(originalEnable)
      }
    })

    it('m5 decrypt failure should pass the error to the debug logger', async () => {
      server = new HAPServer(accessoryInfoUnpaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)
      const pairSetup = new PairSetupClient(client)
      const responseM1 = await pairSetup.sendM1()
      const M2 = pairSetup.parseM2(responseM1.body)
      const M3 = await pairSetup.prepareM3(M2, accessoryInfoUnpaired.pincode)
      const responseM3 = await pairSetup.sendM3(M3)
      pairSetup.parseM4(responseM3.body, M3)

      // craft an M5 with bogus ciphertext+tag (passes the >=16 length check
      // from 0719059b but fails MAC verification). Awaiting the response
      // sequences the server handler before the captured-log assertions below.
      const response = await client.writeHTTPRequest(
        'POST',
        '/pair-setup',
        tlv.encode(
          TLVValues.STATE, PairingStates.M5,
          TLVValues.ENCRYPTED_DATA, Buffer.alloc(48), // 32-byte payload + 16-byte tag, all zeros
        ),
        { contentType: HAPMimeTypes.PAIRING_TLV8 },
      )
      expect(response.statusCode).toBe(HAPPairingHTTPCode.OK)

      // captured rows: [namespace, formatString, ...formatArgs]
      const m5Lines = captured.filter(line => typeof line[1] === 'string'
        && (line[1] as string).includes('Error while decrypting and verifying M5 subTlv'))
      expect(m5Lines.length).toBeGreaterThan(0)

      // the format string contains two %s — the first is the username, the
      // second is the error. Without the fix only the username was passed.
      const line = m5Lines[0]
      expect(line[2]).toBe(accessoryInfoUnpaired.username)
      // line[3] should be the error caught from decipher.final() — the
      // exact constructor varies by Node version / openssl binding, so
      // just assert it's a thrown error-like object with a message.
      expect(line[3]).toBeDefined()
      expect((line[3] as Error).message).toEqual(expect.any(String))
    })

    it('pair-verify M3 decrypt failure should pass the error to the debug logger', async () => {
      server = new HAPServer(accessoryInfoPaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)
      const pairVerify = new PairVerifyClient(client)
      const responseM1 = await pairVerify.sendM1()
      pairVerify.parseM2(responseM1.body, serverInfoPaired)

      // Awaiting the response sequences the server handler before the
      // captured-log assertions below.
      const response = await client.writeHTTPRequest(
        'POST',
        '/pair-verify',
        tlv.encode(
          TLVValues.STATE, PairingStates.M3,
          TLVValues.ENCRYPTED_DATA, Buffer.alloc(48),
        ),
        { contentType: HAPMimeTypes.PAIRING_TLV8 },
      )
      expect(response.statusCode).toBe(HAPPairingHTTPCode.OK)

      const m3Lines = captured.filter(line => typeof line[1] === 'string'
        && (line[1] as string).includes('M3: Failed to decrypt and/or verify'))
      expect(m3Lines.length).toBeGreaterThan(0)
      const line = m3Lines[0]
      expect(line[2]).toBe(accessoryInfoPaired.username)
      // line[3] should be the error caught from decipher.final() — the
      // exact constructor varies by Node version / openssl binding, so
      // just assert it's a thrown error-like object with a message.
      expect(line[3]).toBeDefined()
      expect((line[3] as Error).message).toEqual(expect.any(String))
    })
  })

  describe('M1 reset prevention', () => {
    it('/pair-setup should reject a second M1 on a connection with in-progress state', async () => {
      server = new HAPServer(accessoryInfoUnpaired)
      const [port] = await bindServer(server)

      const pairSetup = new PairSetupClient(await connectClient(port))

      // first M1 succeeds → connection state advances to M2
      const firstResponse = await pairSetup.sendM1()
      const firstObjects = tlv.decode(firstResponse.body)
      expect(firstObjects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
      expect(firstObjects[TLVValues.ERROR_CODE]).toBeUndefined()

      // second M1 on the same connection — without the guard this would
      // restart pair-setup and overwrite the in-progress SRP server
      const secondResponse = await pairSetup.sendM1()
      expect(secondResponse.statusCode).toBe(HAPHTTPCode.BAD_REQUEST)
      const objects = tlv.decode(secondResponse.body)
      // sequence + 1 = M2; UNKNOWN error
      expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
      expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
    })

    it('/pair-setup should still accept M1 on a fresh connection after a previous setup completed', async () => {
      server = new HAPServer(accessoryInfoUnpaired)
      const [port] = await bindServer(server)

      // first connection: do an M1 and abort by tearing the connection down
      const firstConnection = await connectClient(port)
      const firstClient = new PairSetupClient(firstConnection)
      await firstClient.sendM1()
      firstConnection.destroy()

      // second connection: a fresh M1 should still succeed (no state pollution)
      const secondClient = new PairSetupClient(await connectClient(port))
      const response = await secondClient.sendM1()
      const objects = tlv.decode(response.body)
      expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
      expect(objects[TLVValues.ERROR_CODE]).toBeUndefined()
    })
  })

  describe('SEQUENCE_NUM check in pair handlers', () => {
    it('/pair-setup should reject when SEQUENCE_NUM TLV is missing', async () => {
      server = new HAPServer(accessoryInfoUnpaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)

      // a TLV containing only METHOD (no SEQUENCE_NUM/STATE) — without the
      // guard this would crash on `tlvData[SEQUENCE_NUM][0]` of `undefined`.
      const response = await client.writeHTTPRequest(
        'POST',
        '/pair-setup',
        tlv.encode(TLVValues.METHOD, PairMethods.PAIR_SETUP),
        { contentType: HAPMimeTypes.PAIRING_TLV8 },
      )
      expect(response.statusCode).toBe(HAPHTTPCode.BAD_REQUEST)
      const objects = tlv.decode(response.body)
      expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
      expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
    })

    it('/pair-verify should reject when SEQUENCE_NUM TLV is missing', async () => {
      server = new HAPServer(accessoryInfoPaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)

      const response = await client.writeHTTPRequest(
        'POST',
        '/pair-verify',
        tlv.encode(TLVValues.PUBLIC_KEY, Buffer.alloc(32)),
        { contentType: HAPMimeTypes.PAIRING_TLV8 },
      )
      expect(response.statusCode).toBe(HAPHTTPCode.BAD_REQUEST)
      const objects = tlv.decode(response.body)
      expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
      expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
    })

    it('/pair-setup should reject an empty SEQUENCE_NUM TLV as it rejects a missing one', async () => {
      server = new HAPServer(accessoryInfoUnpaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)

      const response = await client.writeHTTPRequest(
        'POST',
        '/pair-setup',
        tlv.encode(TLVValues.METHOD, PairMethods.PAIR_SETUP, TLVValues.SEQUENCE_NUM, Buffer.alloc(0)),
        { contentType: HAPMimeTypes.PAIRING_TLV8 },
      )
      expect(response.statusCode).toBe(HAPHTTPCode.BAD_REQUEST)
      const objects = tlv.decode(response.body)
      expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
      expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
    })

    it('/pair-verify should reject an empty SEQUENCE_NUM TLV as it rejects a missing one', async () => {
      server = new HAPServer(accessoryInfoPaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)

      const response = await client.writeHTTPRequest(
        'POST',
        '/pair-verify',
        tlv.encode(TLVValues.SEQUENCE_NUM, Buffer.alloc(0), TLVValues.PUBLIC_KEY, Buffer.alloc(32)),
        { contentType: HAPMimeTypes.PAIRING_TLV8 },
      )
      expect(response.statusCode).toBe(HAPHTTPCode.BAD_REQUEST)
      const objects = tlv.decode(response.body)
      expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
      expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
    })
  })

  describe('required TLV fields validation in pairing handlers', () => {
    it('/pair-setup M5 should reject when decrypted payload is missing IDENTIFIER', async () => {
      server = new HAPServer(accessoryInfoUnpaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)
      const pairSetup = new PairSetupClient(client)

      const responseM1 = await pairSetup.sendM1()
      const M2 = pairSetup.parseM2(responseM1.body)
      const M3 = await pairSetup.prepareM3(M2, accessoryInfoUnpaired.pincode)
      const responseM3 = await pairSetup.sendM3(M3)
      const M4 = pairSetup.parseM4(responseM3.body, M3)

      // build a sub-TLV missing IDENTIFIER (only PUBLIC_KEY + SIGNATURE)
      const malformedSubTLV = tlv.encode(
        TLVValues.PUBLIC_KEY, clientInfo.publicKey,
        TLVValues.SIGNATURE, Buffer.alloc(64),
      )

      const sessionKey = hapCrypto.HKDF(
        'sha512',
        Buffer.from('Pair-Setup-Encrypt-Salt'),
        M4.sharedSecret,
        Buffer.from('Pair-Setup-Encrypt-Info'),
        32,
      )
      const encrypted = hapCrypto.chacha20_poly1305_encryptAndSeal(
        sessionKey, Buffer.from('PS-Msg05'), null, malformedSubTLV,
      )

      const response = await client.writeHTTPRequest(
        'POST',
        '/pair-setup',
        tlv.encode(
          TLVValues.STATE, PairingStates.M5,
          TLVValues.ENCRYPTED_DATA, Buffer.concat([encrypted.ciphertext, encrypted.authTag]),
        ),
        { contentType: HAPMimeTypes.PAIRING_TLV8 },
      )
      expect(response.statusCode).toBe(HAPPairingHTTPCode.OK)

      const objects = tlv.decode(response.body)
      expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M6) // an error in answer to M5 is an M6
      expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
    })

    it('/pair-verify M3 should reject when decrypted payload is missing PROOF', async () => {
      server = new HAPServer(accessoryInfoPaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)
      const pairVerify = new PairVerifyClient(client)
      const responseM1 = await pairVerify.sendM1()
      const M2 = pairVerify.parseM2(responseM1.body, serverInfoPaired)

      // build a sub-TLV missing PROOF/SIGNATURE (only IDENTIFIER)
      const malformedSubTLV = tlv.encode(
        TLVValues.IDENTIFIER, Buffer.from(clientInfo.username),
      )

      const encrypted = hapCrypto.chacha20_poly1305_encryptAndSeal(
        M2.sessionKey, Buffer.from('PV-Msg03'), null, malformedSubTLV,
      )

      const response = await client.writeHTTPRequest(
        'POST',
        '/pair-verify',
        tlv.encode(
          TLVValues.STATE, PairingStates.M3,
          TLVValues.ENCRYPTED_DATA, Buffer.concat([encrypted.ciphertext, encrypted.authTag]),
        ),
        { contentType: HAPMimeTypes.PAIRING_TLV8 },
      )
      expect(response.statusCode).toBe(HAPPairingHTTPCode.OK)

      const objects = tlv.decode(response.body)
      expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M4)
      expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
    })
  })

  describe('tests with paired and pair-verified connection', () => {
    let port: number
    let address: string
    let encryption: HAPEncryption
    let client: HAPHTTPClient

    beforeEach(async () => {
      server = new HAPServer(accessoryInfoPaired)
      const addressInformation = await bindServer(server)
      port = addressInformation[0]
      address = addressInformation[1]

      // The client owns the connection end-to-end: pair-verify rides it, and the session keys the handshake derives are
      // bound server-side to exactly this connection - which is why the encrypted session must continue on it.
      client = await connectClient(port, address)

      const pairVerify = new PairVerifyClient(client)
      encryption = await pairVerify.sendPairVerify(serverInfoPaired, clientInfo)

      client.enableEncryption(encryption)
    })

    it('rejects pair-verify on the already verified connection and keeps it encrypted', async () => {
      const response = await client.writeHTTPRequest('POST', '/pair-verify', tlv.encode(
        TLVValues.STATE,
        PairingStates.M1,
        TLVValues.PUBLIC_KEY,
        Buffer.from(hapCrypto.generateCurve25519KeyPair().publicKey),
      ), { contentType: HAPMimeTypes.PAIRING_TLV8 })
      expect(response.statusCode).toBe(HAPPairingHTTPCode.BAD_REQUEST)
      const objects = tlv.decode(response.body)
      expect(objects[TLVValues.STATE]).toEqual(Buffer.from([PairingStates.M2]))
      expect(objects[TLVValues.ERROR_CODE]).toEqual(Buffer.from([TLVErrorCode.UNKNOWN]))

      // the session still uses its keys
      server.on(HAPServerEventTypes.ACCESSORIES, (_connection, callback) => callback(undefined, { accessories: [] }))
      await expect(client.sendAccessoriesRequest()).resolves.toEqual({ accessories: [] })
    })

    it('/pairings ADD_PAIRING', async () => {
      const exampleKey = crypto.randomBytes(32)

      server.on(HAPServerEventTypes.ADD_PAIRING, (connection, username, publicKey, permission, callback) => {
        expect(connection.encryption).toBeDefined()
        expect(username).toEqual(thirdUsername)
        expect(publicKey).toEqual(exampleKey)
        expect(permission).toEqual(PermissionTypes.ADMIN)
        callback(0)
      })

      await client.sendAddPairingRequest(thirdUsername, exampleKey, PermissionTypes.ADMIN)
    })

    it('/pairings REMOVE_PAIRING', async () => {
      server.on(HAPServerEventTypes.REMOVE_PAIRING, (connection, username, callback) => {
        expect(connection.encryption).toBeDefined()
        expect(username).toEqual(thirdUsername)
        callback(0)
      })

      await client.sendRemovePairingRequest(thirdUsername)
    })

    it('/pairings LIST_PAIRINGS', async () => {
      const list: PairingInformation[] = [
        {
          username: clientUsername,
          publicKey: clientInfo.publicKey,
          permission: PermissionTypes.ADMIN,
        },
        {
          username: thirdUsername,
          publicKey: crypto.randomBytes(32),
          permission: PermissionTypes.USER,
        },
      ]

      server.on(HAPServerEventTypes.LIST_PAIRINGS, (connection, callback) => {
        expect(connection.encryption).toBeDefined()
        callback(0, list)
      })

      const response = await client.sendListPairingsRequest()
      expect(response).toEqual(list)
    })

    describe('/pairings required TLV fields', () => {
      it('should reject when METHOD is missing', async () => {
        const malformed = tlv.encode(TLVValues.STATE, PairingStates.M1)
        const httpResponse = await client.writeHTTPRequest('POST', '/pairings', malformed, { contentType: HAPMimeTypes.PAIRING_TLV8 })
        expect(httpResponse.statusCode).toEqual(HAPPairingHTTPCode.OK)
        const objects = tlv.decode(httpResponse.body)
        expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
        expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
      })

      it('should reject when STATE is missing', async () => {
        const malformed = tlv.encode(TLVValues.METHOD, PairMethods.LIST_PAIRINGS)
        const httpResponse = await client.writeHTTPRequest('POST', '/pairings', malformed, { contentType: HAPMimeTypes.PAIRING_TLV8 })
        expect(httpResponse.statusCode).toEqual(HAPPairingHTTPCode.OK)
        const objects = tlv.decode(httpResponse.body)
        expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
        expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
      })

      it.each([
        [
          'METHOD',
          tlv.encode(TLVValues.METHOD, Buffer.alloc(0), TLVValues.STATE, PairingStates.M1),
        ],
        [
          'STATE',
          tlv.encode(TLVValues.METHOD, PairMethods.LIST_PAIRINGS, TLVValues.STATE, Buffer.alloc(0)),
        ],
      ])('should reject an empty %s as it rejects a missing one', async (_field, malformed) => {
        const httpResponse = await client.writeHTTPRequest('POST', '/pairings', malformed, { contentType: HAPMimeTypes.PAIRING_TLV8 })
        expect(httpResponse.statusCode).toEqual(HAPPairingHTTPCode.OK)
        const objects = tlv.decode(httpResponse.body)
        expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
        expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
      })

      it.each([
        ['an unexpected STATE', PairMethods.LIST_PAIRINGS, PairingStates.M3],
        ['an unsupported METHOD', PairMethods.PAIR_VERIFY, PairingStates.M1],
      ])('should reject %s instead of never answering', async (_, method, state) => {
        const request = tlv.encode(TLVValues.METHOD, method, TLVValues.STATE, state)
        const httpResponse = await client.writeHTTPRequest('POST', '/pairings', request, { contentType: HAPMimeTypes.PAIRING_TLV8 })
        expect(httpResponse.statusCode).toEqual(HAPPairingHTTPCode.OK)
        const objects = tlv.decode(httpResponse.body)
        expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
        expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
      })

      it('ADD_PAIRING should reject when IDENTIFIER is missing', async () => {
        const malformed = tlv.encode(
          TLVValues.METHOD, PairMethods.ADD_PAIRING,
          TLVValues.STATE, PairingStates.M1,
          TLVValues.PUBLIC_KEY, crypto.randomBytes(32),
          TLVValues.PERMISSIONS, PermissionTypes.ADMIN,
        )
        const httpResponse = await client.writeHTTPRequest('POST', '/pairings', malformed, { contentType: HAPMimeTypes.PAIRING_TLV8 })
        const objects = tlv.decode(httpResponse.body)
        expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
        expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
      })

      it('ADD_PAIRING should reject when PUBLIC_KEY is missing', async () => {
        const malformed = tlv.encode(
          TLVValues.METHOD, PairMethods.ADD_PAIRING,
          TLVValues.STATE, PairingStates.M1,
          TLVValues.IDENTIFIER, thirdUsername,
          TLVValues.PERMISSIONS, PermissionTypes.ADMIN,
        )
        const httpResponse = await client.writeHTTPRequest('POST', '/pairings', malformed, { contentType: HAPMimeTypes.PAIRING_TLV8 })
        const objects = tlv.decode(httpResponse.body)
        expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
        expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
      })

      it.each([
        [
          'an empty PERMISSIONS value',
          crypto.randomBytes(32),
          Buffer.alloc(0),
        ],
        [
          'a PERMISSIONS value which is neither user nor admin',
          crypto.randomBytes(32),
          Buffer.from([2]),
        ],
        [
          'a PERMISSIONS value of two bytes',
          crypto.randomBytes(32),
          Buffer.from([1, 0]),
        ],
        [
          'an empty PUBLIC_KEY',
          Buffer.alloc(0),
          Buffer.from([PermissionTypes.ADMIN]),
        ],
        [
          'a PUBLIC_KEY which is not 32 bytes long',
          crypto.randomBytes(31),
          Buffer.from([PermissionTypes.ADMIN]),
        ],
      ])('ADD_PAIRING should reject %s', async (_title, publicKey, permissions) => {
        const listener = vi.fn()
        server.on(HAPServerEventTypes.ADD_PAIRING, listener)
        const malformed = tlv.encode(
          TLVValues.METHOD, PairMethods.ADD_PAIRING,
          TLVValues.STATE, PairingStates.M1,
          TLVValues.IDENTIFIER, thirdUsername,
          TLVValues.PUBLIC_KEY, publicKey,
          TLVValues.PERMISSIONS, permissions,
        )
        const httpResponse = await client.writeHTTPRequest('POST', '/pairings', malformed, { contentType: HAPMimeTypes.PAIRING_TLV8 })
        const objects = tlv.decode(httpResponse.body)
        expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
        expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
        expect(listener).not.toHaveBeenCalled()
      })

      it('REMOVE_PAIRING should reject when IDENTIFIER is missing', async () => {
        const malformed = tlv.encode(
          TLVValues.METHOD, PairMethods.REMOVE_PAIRING,
          TLVValues.STATE, PairingStates.M1,
        )
        const httpResponse = await client.writeHTTPRequest('POST', '/pairings', malformed, { contentType: HAPMimeTypes.PAIRING_TLV8 })
        const objects = tlv.decode(httpResponse.body)
        expect(objects[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)
        expect(objects[TLVValues.ERROR_CODE].readUInt8(0)).toEqual(TLVErrorCode.UNKNOWN)
      })
    })

    describe('GET /characteristics aid.iid format validation', () => {
      it.each([
        ['non-numeric aid', 'abc.5'],
        ['non-numeric iid', '1.xyz'],
        ['missing dot', '1'],
        ['too many dots', '1.2.3'],
        ['empty parts', '.'],
        ['empty aid', '.5'],
        ['empty iid', '1.'],
        ['whitespace', '1. 5'],
      ])('should reject id=%s (%s) with INVALID_VALUE_IN_REQUEST', async (_label, idValue) => {
        const httpResponse = await client.writeHTTPRequest('GET', `/characteristics?id=${encodeURIComponent(idValue)}`)
        expect(httpResponse.statusCode).toBe(HAPHTTPCode.BAD_REQUEST)
        const body = JSON.parse(httpResponse.body.toString())
        expect(body.status).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      })

      it('should reject when one entry in a comma-separated list is malformed', async () => {
        const httpResponse = await client.writeHTTPRequest('GET', '/characteristics?id=1.5,abc.def')
        expect(httpResponse.statusCode).toBe(HAPHTTPCode.BAD_REQUEST)
        const body = JSON.parse(httpResponse.body.toString())
        expect(body.status).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      })
    })

    it('/accessories', async () => {
      const accessoryResponse: AccessoriesResponse = {
        accessories: [
          {
            aid: 1,
            services: [
              {
                iid: 2,
                type: Service.Switch.UUID,
                characteristics: [
                  {
                    iid: 3,
                    format: Formats.STRING,
                    perms: [Perms.PAIRED_READ],
                    value: 'Hello World',
                    type: Characteristic.Name.UUID,
                  },
                ],
              },
            ],
          },
        ],
      }

      server.on(HAPServerEventTypes.ACCESSORIES, (connection, callback) => {
        expect(connection.encryption).toBeDefined()
        callback(undefined, accessoryResponse)
      })

      const accessories = await client.sendAccessoriesRequest()
      expect(accessories).toEqual(accessoryResponse)
    })

    it('successful GET /characteristics', async () => {
      const ids: CharacteristicId[] = [
        { aid: 1, iid: 9 },
        { aid: 2, iid: 14 },
      ]
      const readData: CharacteristicReadData[] = [
        {
          ...ids[0],
          value: 'Hello World',
          type: Characteristic.Name.UUID,
          ev: true,
        },
        {
          ...ids[1],
          value: true,
          type: Characteristic.Active.UUID,
          ev: false,
        },
      ]

      server.on(HAPServerEventTypes.GET_CHARACTERISTICS, (connection, request, callback) => {
        expect(connection.encryption).toBeDefined()
        expect(request.ids).toEqual(ids)
        expect(request.includeMeta).toBeFalsy()
        expect(request.includePerms).toBeFalsy()
        expect(request.includeType).toBeTruthy()
        expect(request.includeEvent).toBeTruthy()
        callback(undefined, { characteristics: readData })
      })

      const httpResponse = await client.sendCharacteristicRead(ids, false, false, true, true)
      expect(httpResponse.statusCode).toEqual(HAPHTTPCode.OK)
      expect(httpResponse.body).toEqual({ characteristics: readData })
    })

    it('GET /characteristics with errors', async () => {
      const ids: CharacteristicId[] = [
        { aid: 1, iid: 9 },
        { aid: 2, iid: 14 },
      ]
      const readData: CharacteristicReadData[] = [
        {
          ...ids[0],
          value: 'Hello World',
        },
        {
          ...ids[1],
          status: HAPStatus.SERVICE_COMMUNICATION_FAILURE,
        },
      ]

      server.on(HAPServerEventTypes.GET_CHARACTERISTICS, (connection, request, callback) => {
        expect(connection.encryption).toBeDefined()
        expect(request.ids).toEqual(ids)
        expect(request.includeMeta).toBeFalsy()
        expect(request.includePerms).toBeFalsy()
        expect(request.includeType).toBeFalsy()
        expect(request.includeEvent).toBeFalsy()
        callback(undefined, { characteristics: readData })
      })

      const httpResponse = await client.sendCharacteristicRead(ids)
      expect(httpResponse.statusCode).toEqual(HAPHTTPCode.MULTI_STATUS)
      expect(httpResponse.body).toEqual({
        characteristics: [
          {
            ...readData[0],
            status: HAPStatus.SUCCESS,
          },
          readData[1],
        ],
      })
    })

    it('successful PUT /characteristics value write NO_CONTENT', async () => {
      const writeRequest: CharacteristicsWriteRequest = {
        characteristics: [
          {
            aid: 1,
            iid: 9,
            value: 'Hello World',
          },
          {
            aid: 2,
            iid: 14,
            value: true,
          },
        ],
      }

      const hapResponse: CharacteristicsWriteResponse = {
        characteristics: [
          {
            aid: 1,
            iid: 9,
            status: HAPStatus.SUCCESS,
          },
          {
            aid: 2,
            iid: 14,
            status: HAPStatus.SUCCESS,
          },
        ],
      }

      server.on(HAPServerEventTypes.SET_CHARACTERISTICS, (connection, request, callback) => {
        expect(connection.encryption).toBeDefined()
        expect(request).toEqual(writeRequest)
        callback(undefined, hapResponse)
      })

      const httpResponse = await client.sendCharacteristicWrite(writeRequest)
      expect(httpResponse.statusCode).toEqual(HAPHTTPCode.NO_CONTENT)
    })

    it('accepts a request body above the unauthenticated limit once pair-verified', async () => {
      const writeRequest: CharacteristicsWriteRequest = {
        characteristics: [
          {
            aid: 1,
            iid: 9,
            value: 'x'.repeat(100 * 1024),
          },
        ],
      }

      server.on(HAPServerEventTypes.SET_CHARACTERISTICS, (_connection, request, callback) => {
        expect(request).toEqual(writeRequest)
        callback(undefined, {
          characteristics: [
            { aid: 1, iid: 9, status: HAPStatus.SUCCESS },
          ],
        })
      })

      const httpResponse = await client.sendCharacteristicWrite(writeRequest)
      expect(httpResponse.statusCode).toEqual(HAPHTTPCode.NO_CONTENT)
    })

    it('PUT /characteristics value with MULTI_STATUS', async () => {
      const ids: CharacteristicId[] = [
        { aid: 1, iid: 9 },
        { aid: 2, iid: 14 },
      ]
      const writeRequest: CharacteristicsWriteRequest = {
        characteristics: [
          {
            ...ids[0],
            value: 'Hello World',
          },
          {
            ...ids[1],
            value: true,
            ev: true,
          },
        ],
        pid: 1337,
      }

      const hapResponse: CharacteristicsWriteResponse = {
        characteristics: [
          {
            ...ids[0],
            status: HAPStatus.SUCCESS,
          },
          {
            ...ids[1],
            status: HAPStatus.SERVICE_COMMUNICATION_FAILURE,
          },
        ],
      }

      server.on(HAPServerEventTypes.SET_CHARACTERISTICS, (connection, request, callback) => {
        expect(connection.encryption).toBeDefined()
        expect(request).toEqual(writeRequest)
        callback(undefined, hapResponse)
      })

      const httpResponse = await client.sendCharacteristicWrite(writeRequest)
      expect(httpResponse.statusCode).toEqual(HAPHTTPCode.MULTI_STATUS)
    })

    it('PUT /characteristics value with write response', async () => {
      const ids: CharacteristicId[] = [
        { aid: 1, iid: 9 },
      ]
      const writeRequest: CharacteristicsWriteRequest = {
        characteristics: [
          {
            ...ids[0],
            value: 'Hello',
          },
        ],
      }

      const hapResponse: CharacteristicsWriteResponse = {
        characteristics: [
          {
            ...ids[0],
            status: HAPStatus.SUCCESS,
            value: 'World',
          },
        ],
      }

      server.on(HAPServerEventTypes.SET_CHARACTERISTICS, (connection, request, callback) => {
        expect(connection.encryption).toBeDefined()
        expect(request).toEqual(writeRequest)
        callback(undefined, hapResponse)
      })

      const httpResponse = await client.sendCharacteristicWrite(writeRequest)
      expect(httpResponse.statusCode).toEqual(HAPHTTPCode.MULTI_STATUS)
    })

    it('prepare write request', async () => {
      await client.sendPrepareWrite({
        pid: 1337,
        ttl: 1000,
      })

      await PromiseTimeout(50)

      // testing that pid is overwritten!
      await client.sendPrepareWrite({
        pid: 13337,
        ttl: 100,
      })

      // we just do a /accessories request to get hold onto the HAPConnection object
      let hapConnection!: HAPConnection
      server.on(HAPServerEventTypes.ACCESSORIES, (connection, callback) => {
        hapConnection = connection
        callback(undefined, { accessories: [] })
      })
      await client.sendAccessoriesRequest()

      expect(hapConnection.timedWriteTimeout).toBeDefined()
      expect(hapConnection.timedWritePid).toBe(13337)

      await PromiseTimeout(120)

      expect(hapConnection.timedWriteTimeout).toBeUndefined()
      expect(hapConnection.timedWritePid).toBeUndefined()
    })

    it.each([0, -1, 2 ** 32, '1000'])('rejects a prepare write request with the ttl %s', async (ttl) => {
      // @ts-expect-error: a string ttl is the wrong type on purpose
      await expect(client.sendPrepareWrite({ pid: 1337, ttl })).rejects.toThrow()
    })

    async function prepareTimedWrite(): Promise<HAPConnection> {
      await client.sendPrepareWrite({ pid: 1337, ttl: 60_000 })

      // we just do a /accessories request to get hold onto the HAPConnection object
      let hapConnection!: HAPConnection
      server.on(HAPServerEventTypes.ACCESSORIES, (connection, callback) => {
        hapConnection = connection
        callback(undefined, { accessories: [] })
      })
      await client.sendAccessoriesRequest()
      return hapConnection
    }

    it('does not keep the process alive for a pending timed write', async () => {
      const hapConnection = await prepareTimedWrite()
      expect(hapConnection.timedWriteTimeout!.hasRef()).toBe(false)
    })

    it('clears a pending timed write when the connection closes', async () => {
      const hapConnection = await prepareTimedWrite()
      expect(hapConnection.timedWriteTimeout).toBeDefined()

      const closed = awaitEventOnce(server, HAPServerEventTypes.CONNECTION_CLOSED)
      client.destroy()
      await closed
      expect(hapConnection.timedWriteTimeout).toBeUndefined()
      expect(hapConnection.timedWritePid).toBeUndefined()
    })

    it('resource request', async () => {
      const image = crypto.randomBytes(256)
      const request: ResourceRequest = {
        'image-height': 256,
        'image-width': 512,
        'resource-type': ResourceRequestType.IMAGE,
      }

      const connections: HAPConnection[] = []

      server.on(HAPServerEventTypes.ACCESSORIES, (connection, callback) => {
        connections.push(connection)
        callback(undefined, { accessories: [] })
      })
      server.on(HAPServerEventTypes.REQUEST_RESOURCE, (resource, callback, connection) => {
        expect(resource).toEqual(request)
        connections.push(connection)
        callback(undefined, image)
      })

      await client.sendAccessoriesRequest()

      const result = await client.sendResourceRequest(request)
      expect(result).toEqual(image)

      // The listener is handed the connection the request arrived on, the one the client's earlier request reached.
      expect(connections).toHaveLength(2)
      expect(connections[1]).toBe(connections[0])
    })
  })

  it.each([
    'pairings',
    'accessories',
    'characteristics',
    'prepare',
    'resource',
  ])(
    'request to "/%s" should be rejected in unpaired and unverified state',
    async (route: string) => {
      server = new HAPServer(accessoryInfoUnpaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)

      const response = await client.writeHTTPRequest('POST', `/${route}`)
      expect(response.statusCode).toBe(HAPPairingHTTPCode.CONNECTION_AUTHORIZATION_REQUIRED)
      expect(JSON.parse(response.body.toString())).toEqual({ status: HAPStatus.INSUFFICIENT_PRIVILEGES })
    },
  )

  it.each([
    'pairings',
    'accessories',
    'characteristics',
    'prepare',
    'resource',
  ])(
    'request to "/%s" should be rejected in paired and unverified state',
    async (route: string) => {
      server = new HAPServer(accessoryInfoPaired)
      const [port] = await bindServer(server)

      const client = await connectClient(port)

      const response = await client.writeHTTPRequest('POST', `/${route}`)
      expect(response.statusCode).toBe(HAPPairingHTTPCode.CONNECTION_AUTHORIZATION_REQUIRED)
      expect(JSON.parse(response.body.toString())).toEqual({ status: HAPStatus.INSUFFICIENT_PRIVILEGES })
    },
  )

  it('non-existence resource', async () => {
    server = new HAPServer(accessoryInfoUnpaired)
    const [port] = await bindServer(server)

    const client = await connectClient(port)

    const response = await client.writeHTTPRequest('POST', '/non-existent')
    expect(response.statusCode).toBe(HAPHTTPCode.NOT_FOUND)
    expect(JSON.parse(response.body.toString())).toEqual({ status: HAPStatus.RESOURCE_DOES_NOT_EXIST })
  })

  it('rejects an oversized request body on an unauthenticated connection and closes it', async () => {
    server = new HAPServer(accessoryInfoUnpaired)
    const [port] = await bindServer(server)

    const client = await connectClient(port)

    const response = await client.writeHTTPRequest('POST', '/pair-setup', Buffer.alloc(64 * 1024 + 1, 0x41), { contentType: HAPMimeTypes.PAIRING_TLV8 })
    expect(response.statusCode).toBe(HAPHTTPCode.BAD_REQUEST)
    expect(JSON.parse(response.body.toString())).toEqual({ status: HAPStatus.OUT_OF_RESOURCE })
    await client.waitForClose()
  })

  it.each(['//[', '//a:99999'])('answers the unparseable url %s with 400 instead of crashing', async (route) => {
    server = new HAPServer(accessoryInfoUnpaired)
    const [port] = await bindServer(server)

    const client = await connectClient(port)

    const response = await client.writeHTTPRequest('GET', route)
    expect(response.statusCode).toBe(HAPHTTPCode.BAD_REQUEST)
    expect(JSON.parse(response.body.toString())).toEqual({ status: HAPStatus.INVALID_VALUE_IN_REQUEST })
  })
})

describe('isKnownHAPStatusError', () => {
  it('should approve all defined error codes', () => {
    const errorValues = Object.values(HAPStatus)
      .filter(error => typeof error === 'number') // .values will actually include both the enum values and enum names
      .filter(error => error !== 0) // filter out HAPStatus.SUCCESS

    for (const error of errorValues) {
      expect(IsKnownHAPStatusError(error), `error code ${error}`).toBe(true)
    }
  })

  it('should reject non defined error codes', () => {
    expect(IsKnownHAPStatusError(23 as HAPStatus)).toBe(false)
    expect(IsKnownHAPStatusError(-3 as HAPStatus)).toBe(false)
    expect(IsKnownHAPStatusError(-72037 as HAPStatus)).toBe(false)
    expect(IsKnownHAPStatusError(HAPStatus.SUCCESS as HAPStatus)).toBe(false)
  })

  it('should reject invalid user input', () => {
    // @ts-expect-error: deliberate illegal input
    expect(IsKnownHAPStatusError('aaaa')).toBe(false)
    // @ts-expect-error: deliberate illegal input
    expect(IsKnownHAPStatusError({ key: 'value' })).toBe(false)
    // @ts-expect-error: deliberate illegal input
    expect(IsKnownHAPStatusError([])).toBe(false)
  })
})
