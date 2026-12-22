import type { Socket } from 'node:net'

import type { PairingInformation, PermissionTypes } from '../lib/model/AccessoryInfo.js'
import type { HAPEncryption, HAPUsername } from '../lib/util/eventedhttp.js'
import type {
  AccessoriesResponse,
  CharacteristicId,
  CharacteristicsReadResponse,
  CharacteristicsWriteRequest,
  CharacteristicsWriteResponse,
  PrepareWriteRequest,
  ResourceRequest,
} from '../types.js'
import type { HTTPResponse } from './httpResponse.js'

/* global NodeJS */
import assert from 'node:assert'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { createConnection } from 'node:net'

import { expect } from 'vitest'

import { HAPMimeTypes, PairingStates, PairMethods, TLVValues } from '../internal-types.js'
import { HAPHTTPCode, HAPPairingHTTPCode } from '../lib/HAPServer.js'
import * as hapCrypto from '../lib/util/hapCrypto.js'
import * as tlv from '../lib/util/tlv.js'
import { HAPHTTPError } from './HAPHTTPError.js'
import { parseHTTPResponse } from './httpResponse.js'
import { TLVError } from './tlvError.js'

// The response type lives beside its parser, and the client's module exports it too, because a caller of the client reads the responses it returns.
export type { HTTPResponse } from './httpResponse.js'

export interface HTTPRequestOptions {
  /**
   * Content-Type header applied when a request body is present. Defaults to "application/json".
   */
  contentType?: string
  /**
   * Additional request headers appended verbatim to the fixed header block (e.g. an authorization header).
   */
  headers?: Record<string, string>
}

// The absolute epoch-milliseconds time at which a wait given a time runs out. A wait given no time has no deadline.
function deadlineAfter(timeoutMs?: number): number | undefined {
  return timeoutMs === undefined
    ? undefined
    : Date.now() + timeoutMs
}

/**
 * A HAP HTTP client backed by a raw TCP connection it owns for the connection's entire lifetime - the client-side mirror
 * of the server's HAPConnection. Owning the socket end-to-end is what allows a single connection to carry the pairing
 * handshakes, the encrypted session traffic whose keys are bound to that exact connection, and unsolicited EVENT messages
 * the server pushes. A pooled http.Agent socket cannot serve this role: the agent's free-socket read guard destroys a
 * pooled connection the moment the server sends unsolicited data.
 *
 * A wait on the connection has no deadline of the client's own. The test runner's timeout bounds a row, and a second clock
 * here would fail a healthy row that a loaded machine only slows. A caller whose row checks a time gives the wait that time.
 */
export class HAPHTTPClient {
  private readonly address: string
  private readonly port: number

  private currentSocket?: Socket
  private encryption?: HAPEncryption
  private socketClosed = false
  // Settles when the underlying socket has fully closed. Captured at connect() so close observation stays valid for the
  // client's entire lifetime, even after destroy() has dropped the socket reference.
  private socketClosePromise?: Promise<void>
  private everConnected = false

  private currentDataListener?: (data: Buffer) => void
  private dataQueue: Buffer[] = []
  // Already-decrypted bytes trailing a parsed HTTP response that shared a TCP segment with subsequent data (e.g. a
  // coalesced EVENT message). Consumed by popReceiveBuffer before any further (still encrypted) segments.
  private leftoverPlaintext?: Buffer

  constructor(address: string, port: number) {
    this.address = address
    this.port = port
  }

  /**
   * Opens the TCP connection this client owns for its entire lifetime and installs the receive machinery. Mirrors the
   * server-side HAPConnection setup: Nagle is disabled so small request/response writes are not artificially delayed.
   */
  async connect(): Promise<void> {
    // One client instance models one connection for its entire lifetime - the client-side mirror of the server's
    // per-connection HAPConnection - so a client is never reconnected after use. A test needing a fresh connection
    // constructs a fresh client, which also keeps all receive state trivially clean.
    expect(this.everConnected).toBe(false)
    this.everConnected = true

    const socket = createConnection(this.port, this.address)
    socket.setNoDelay(true)

    // A permanent error listener must exist for the socket's lifetime: without one, a late ECONNRESET (e.g. the server
    // tearing down first in afterEach) would crash the process. The socket closes after an error, and a read still awaiting
    // bytes fails at that close.
    socket.on('error', () => {})
    this.socketClosePromise = new Promise((resolve) => {
      socket.once('close', () => {
        this.socketClosed = true
        resolve()
      })
    })

    this.currentDataListener = (data) => {
      this.dataQueue.push(data)
    }
    socket.on('data', this.currentDataListener)
    this.currentSocket = socket

    // once() rejects on a socket "error" while waiting, covering the failed-connect path.
    await once(socket, 'connect')
  }

  /**
   * Destroys the owned connection. Safe to call multiple times and on a never-connected client, so tests can place it in
   * finally blocks and afterEach hooks unconditionally.
   */
  destroy(): void {
    if (this.currentSocket) {
      if (this.currentDataListener) {
        this.currentSocket.removeListener('data', this.currentDataListener)
        this.currentDataListener = undefined
      }
      this.currentSocket.destroy()
      this.currentSocket = undefined
    }
  }

  /**
   * True once the underlying socket has fully closed - regardless of which side initiated it. Lets tests assert
   * server-initiated teardown directly on the connection instead of inferring it from client-library internals.
   */
  get isClosed(): boolean {
    return this.socketClosed
  }

  /**
   * Resolves once the underlying socket has fully closed. Given a {@link timeoutMs}, it rejects at that time if the socket is
   * still open, and given none, it waits with no deadline. Close observation is anchored to the promise captured at
   * {@link connect}, so it is valid at any point in the client's lifetime - including immediately after {@link destroy} -
   * regardless of which side initiates the teardown.
   */
  async waitForClose(timeoutMs?: number): Promise<void> {
    expect(this.socketClosePromise).toBeDefined()

    if (timeoutMs === undefined) {
      await this.socketClosePromise
      return
    }

    let timeoutId: NodeJS.Timeout | undefined

    const timeout = new Promise<void>((_resolve, reject) => {
      timeoutId = setTimeout(() => reject(new Error('Timed out awaiting the connection to close.')), timeoutMs)
    })

    try {
      await Promise.race([this.socketClosePromise, timeout])
    } finally {
      clearTimeout(timeoutId)
    }
  }

  get receiveBufferCount(): number {
    return this.dataQueue.length + (this.leftoverPlaintext ? 1 : 0)
  }

  enableEncryption(encryption: HAPEncryption): void {
    this.encryption = encryption
  }

  disableEncryption(): void {
    this.encryption = undefined
  }

  popReceiveBuffer(): Buffer {
    expect(this.currentSocket).toBeDefined()
    if (this.leftoverPlaintext) {
      const buffer = this.leftoverPlaintext
      this.leftoverPlaintext = undefined
      return buffer
    }
    expect(this.dataQueue.length > 0).toBeTruthy()
    const buffer = this.dataQueue.splice(0, 1)[0]
    if (this.encryption) {
      return hapCrypto.layerDecrypt(buffer, this.encryption)
    }
    return buffer
  }

  /**
   * Waits for the next TCP segment to arrive, rejecting once the connection closes or a given {@link deadline} (an absolute
   * epoch-milliseconds timestamp) passes. A closed socket can never deliver the awaited bytes, so failing fast on close
   * beats waiting out a deadline and obscuring the real cause.
   */
  private awaitIncomingData(deadline?: number): Promise<void> {
    expect(this.currentSocket).toBeDefined()

    // A connection that has already closed can never deliver the awaited bytes and emits no second close, which would leave a
    // wait without a deadline pending forever. The wait is refused here, with its real cause named.
    if (this.socketClosed) {
      return Promise.reject(new Error('Connection closed while awaiting incoming data.'))
    }

    const socket = this.currentSocket!

    return new Promise((resolve, reject) => {
      let settled = false

      const cleanups: (() => void)[] = []

      // Whichever outcome settles first tears down every registration the wait made, which leaves no timer or listener to
      // outlive it.
      const settle = (error?: Error) => {
        if (settled) {
          return
        }
        settled = true
        for (const cleanup of cleanups) {
          cleanup()
        }
        if (error) {
          reject(error)
        } else {
          resolve()
        }
      }

      if (deadline !== undefined) {
        const timeoutId = setTimeout(() => settle(new Error('Timed out awaiting incoming data on the connection.')), Math.max(0, deadline - Date.now()))

        cleanups.push(() => clearTimeout(timeoutId))
      }

      const onData = () => settle()
      const onClose = () => settle(new Error('Connection closed while awaiting incoming data.'))

      cleanups.push(() => socket.removeListener('data', onData))
      cleanups.push(() => socket.removeListener('close', onClose))

      socket.on('data', onData)
      socket.on('close', onClose)
    })
  }

  /**
   * Resolves once at least {@link count} buffers have arrived - immediately if they already have - and rejects once
   * the connection closes while waiting or a given {@link timeoutMs} has elapsed overall. Given none, it waits with no
   * deadline. Callers await the genuine arrival of bytes instead of sleeping for a fixed interval and hoping the loopback
   * encrypt/decrypt round-trip has completed by then; that is what keeps the suite robust across Node major versions whose
   * event-loop scheduling differs, and a genuinely missing response fails the row at the runner's timeout instead of
   * silently reading an empty buffer.
   */
  async waitForData(count = 1, timeoutMs?: number): Promise<void> {
    const deadline = deadlineAfter(timeoutMs)

    while (this.receiveBufferCount < count) {
      await this.awaitIncomingData(deadline)
    }
  }

  /**
   * Drains and returns every buffered message as one string once the received data contains {@link marker}, awaiting
   * further TCP segments until it does (rejecting once the connection closes or a given {@link timeoutMs} has elapsed
   * overall, and waiting with no deadline where none is given).
   * HomeKit may coalesce an HTTP response and a trailing EVENT message into a single TCP segment or split them across
   * two, so matching on content rather than on a fixed segment count keeps event assertions independent of that
   * nondeterminism.
   */
  async readUntil(marker: string, timeoutMs?: number): Promise<string> {
    const deadline = deadlineAfter(timeoutMs)

    let received = ''
    while (this.receiveBufferCount > 0) {
      received += this.popReceiveBuffer().toString()
    }
    while (!received.includes(marker)) {
      await this.awaitIncomingData(deadline)
      while (this.receiveBufferCount > 0) {
        received += this.popReceiveBuffer().toString()
      }
    }
    return received
  }

  formatHTTPRequest(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    route: string,
    data?: Buffer,
    options: HTTPRequestOptions = {},
  ): Buffer {
    const contentType = options.contentType ?? 'application/json'

    let extraHeaders = ''
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      extraHeaders += `${name}: ${value}\r\n`
    }

    // A body-less non-GET request is legitimate (e.g. POST /identify) and carries an explicit zero Content-Length so the
    // server's parser can frame the message without ambiguity.
    const bodyHeaders = data
      ? `Content-Type: ${contentType}\r\n` + `Content-Length: ${data.length}\r\n`
      : (method === 'GET'
          ? ''
          : 'Content-Length: 0\r\n')

    const buffer = Buffer.from(`${method} ${route} HTTP/1.1\r\n`
      + 'Accept: application/json, text/plain, */*\r\n'
      + 'User-Agent: test-util\r\n'
      + `Host: ${this.address}:${this.port}\r\n`
      + `Connection: keep-alive\r\n${
        extraHeaders
      }${bodyHeaders
      }\r\n`)

    if (data) {
      return Buffer.concat([buffer, data])
    }

    return buffer
  }

  async writeHTTPRequest(method: 'GET' | 'POST' | 'PUT' | 'DELETE', route: string, data?: Buffer, options?: HTTPRequestOptions): Promise<HTTPResponse> {
    const httpRequest = this.formatHTTPRequest(method, route, data, options)
    this.write(httpRequest)
    return this.readHTTPResponse()
  }

  write(data: Buffer): void {
    if (this.encryption) {
      data = hapCrypto.layerEncrypt(data, this.encryption)
    }
    expect(this.currentSocket).toBeDefined()
    this.currentSocket!.write(data)
  }

  /**
   * Reads exactly one complete HTTP response off the connection, appending each segment to the bytes held so far and
   * parsing them after every append until they hold a whole response (rejecting once the connection closes or a given
   * {@link timeoutMs} has elapsed overall, and waiting with no deadline where none is given). Parsing after every append
   * removes any assumption about how the runtime segments the response across TCP packets - segmentation is exactly the kind
   * of behavior that shifts between Node major versions.
   * Bytes trailing the parsed message (e.g. a coalesced EVENT notification) are retained for the next read rather than lost.
   */
  async readHTTPResponse(timeoutMs?: number): Promise<HTTPResponse> {
    const deadline = deadlineAfter(timeoutMs)
    let received = Buffer.alloc(0)

    for (;;) {
      if (this.receiveBufferCount === 0) {
        await this.awaitIncomingData(deadline)
      }

      const segment = this.popReceiveBuffer()

      received = Buffer.concat([received, segment])
      const parsed = parseHTTPResponse(received)

      if (parsed) {
        // Bytes beyond the response belong to the next message (e.g. a coalesced EVENT notification): retain them for the
        // next read.
        if (parsed.length < received.length) {
          this.leftoverPlaintext = received.subarray(parsed.length)
        }

        return parsed.response
      }
    }
  }

  async sendAddPairingRequest(identifier: HAPUsername, publicKey: Buffer, permission: PermissionTypes): Promise<void> {
    const requestTLV = tlv.encode(
      TLVValues.METHOD, PairMethods.ADD_PAIRING,
      TLVValues.STATE, PairingStates.M1,
      TLVValues.IDENTIFIER, identifier,
      TLVValues.PUBLIC_KEY, publicKey,
      TLVValues.PERMISSIONS, permission,
    )

    await this.sendPairingsRequest(requestTLV)
  }

  async sendRemovePairingRequest(identifier: HAPUsername): Promise<void> {
    const requestTLV = tlv.encode(
      TLVValues.METHOD, PairMethods.REMOVE_PAIRING,
      TLVValues.STATE, PairingStates.M1,
      TLVValues.IDENTIFIER, identifier,
    )

    await this.sendPairingsRequest(requestTLV)
  }

  async sendListPairingsRequest(): Promise<PairingInformation[]> {
    const requestTLV = tlv.encode(
      TLVValues.METHOD, PairMethods.LIST_PAIRINGS,
      TLVValues.STATE, PairingStates.M1,
    )

    const responseBody = await this.sendPairingsRequest(requestTLV)
    const tlvDataList = tlv.decodeList(responseBody.subarray(3), TLVValues.IDENTIFIER)

    const result: PairingInformation[] = []

    for (const element of tlvDataList) {
      result.push({
        username: element[TLVValues.IDENTIFIER].toString(),
        publicKey: element[TLVValues.PUBLIC_KEY],
        permission: element[TLVValues.PERMISSIONS].readUInt8(0),
      })
    }

    return result
  }

  private async sendPairingsRequest(requestTLV: Buffer): Promise<Buffer> {
    const httpResponse = await this.writeHTTPRequest('POST', '/pairings', requestTLV, { contentType: HAPMimeTypes.PAIRING_TLV8 })

    // `/pairings` errors are transported via the tlv8 record
    expect(httpResponse.statusCode).toEqual(HAPPairingHTTPCode.OK)
    expect(httpResponse.headers['Content-Type']).toEqual(HAPMimeTypes.PAIRING_TLV8)

    const tlvData = tlv.decode(httpResponse.body)
    expect(tlvData[TLVValues.STATE].readUInt8(0)).toEqual(PairingStates.M2)

    if (tlvData[TLVValues.ERROR_CODE]) {
      throw new TLVError(tlvData[TLVValues.ERROR_CODE].readUInt8(0))
    }

    // we return the raw buffer because LIST_PAIRINGS has some custom decoding strategies!
    return httpResponse.body
  }

  public async sendAccessoriesRequest(): Promise<AccessoriesResponse> {
    const httpResponse = await this.writeHTTPRequest('GET', '/accessories')
    expect(httpResponse.headers['Content-Type']).toEqual(HAPMimeTypes.HAP_JSON)
    const jsonBody = JSON.parse(httpResponse.body.toString())

    if (httpResponse.statusCode !== HAPPairingHTTPCode.OK) {
      throw new HAPHTTPError(httpResponse.statusCode, jsonBody.status)
    }

    return jsonBody
  }

  public async sendCharacteristicRead(
    ids: CharacteristicId[],
    includeMeta?: boolean,
    includePerms?: boolean,
    includeType?: boolean,
    includeEvent?: boolean,
  ): Promise<HTTPResponse<CharacteristicsReadResponse>> {
    assert(ids.length > 0)
    let query = `?id=${ids.map(id => `${id.aid}.${id.iid}`).join(',')}`

    if (includeMeta) {
      query += `&meta=${includeMeta ? 'true' : 'false'}`
    }
    if (includePerms) {
      query += `&perms=${includePerms ? '1' : '0'}`
    }
    if (includeType) {
      query += `&type=${includeType ? 'true' : 'false'}`
    }
    if (includeEvent) {
      query += `&ev=${includeEvent ? '1' : '0'}`
    }

    const httpResponse = await this.writeHTTPRequest('GET', `/characteristics${query}`)
    expect(httpResponse.headers['Content-Type']).toEqual(HAPMimeTypes.HAP_JSON)

    const body = JSON.parse(httpResponse.body.toString())
    if (!httpResponse.statusCode.toString().startsWith('2')) {
      throw new HAPHTTPError(httpResponse.statusCode, body.status)
    }

    return {
      ...httpResponse,
      body,
    }
  }

  public async sendCharacteristicWrite(writeRequest: CharacteristicsWriteRequest): Promise<HTTPResponse<CharacteristicsWriteResponse | undefined>> {
    const httpResponse = await this.writeHTTPRequest(
      'PUT', '/characteristics', Buffer.from(JSON.stringify(writeRequest)), { contentType: HAPMimeTypes.HAP_JSON },
    )
    if (httpResponse.statusCode !== HAPHTTPCode.NO_CONTENT) {
      expect(httpResponse.headers['Content-Type']).toEqual(HAPMimeTypes.HAP_JSON)
    }

    if (!httpResponse.statusCode.toString().startsWith('2')) {
      const jsonBody = JSON.parse(httpResponse.body.toString())
      throw new HAPHTTPError(httpResponse.statusCode, jsonBody.status)
    }

    return {
      ...httpResponse,
      body: httpResponse.body.length > 0
        ? JSON.parse(httpResponse.body.toString())
        : undefined,
    }
  }

  public async sendPrepareWrite(prepareWrite: PrepareWriteRequest): Promise<void> {
    const httpResponse = await this.writeHTTPRequest(
      'PUT', '/prepare', Buffer.from(JSON.stringify(prepareWrite)), { contentType: HAPMimeTypes.HAP_JSON },
    )
    expect(httpResponse.headers['Content-Type']).toEqual(HAPMimeTypes.HAP_JSON)

    if (httpResponse.statusCode !== HAPHTTPCode.OK) {
      const jsonBody = JSON.parse(httpResponse.body.toString())
      throw new HAPHTTPError(httpResponse.statusCode, jsonBody.status)
    }
  }

  public async sendResourceRequest(resourceRequest: ResourceRequest): Promise<Buffer> {
    const httpResponse = await this.writeHTTPRequest(
      'POST', '/resource', Buffer.from(JSON.stringify(resourceRequest)), { contentType: HAPMimeTypes.HAP_JSON },
    )

    if (httpResponse.statusCode !== HAPHTTPCode.OK) {
      expect(httpResponse.headers['Content-Type']).toEqual(HAPMimeTypes.HAP_JSON)
      const jsonBody = JSON.parse(httpResponse.body.toString())
      throw new HAPHTTPError(httpResponse.statusCode, jsonBody.status)
    }

    expect(httpResponse.headers['Content-Type']).toEqual(HAPMimeTypes.IMAGE_JPEG)
    return httpResponse.body
  }
}
