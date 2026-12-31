/* The data stream harness the data stream and recording suites share: an in-memory socket and TCP server, the frames a controller encrypts and decodes,
 * and a client that sets a session up through a management's Setup Data Stream Transport write and then talks to the accessory as a controller does.
 * Every byte passes through the accessory's own decoding, decryption, dispatch, encoding and encryption; only the TCP transport is in memory, and a row's
 * fake timers drive every timer of the session exactly.
 */
import type { Mock } from 'node:test'

import type { DataStreamManagement } from '../lib/datastream/DataStreamManagement.js'
import type { DataStreamConnection, DataStreamServer, PreparedDataStreamSession } from '../lib/datastream/DataStreamServer.js'
import type { HAPConnection } from '../lib/util/eventedhttp.js'

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import process from 'node:process'
import { mock } from 'node:test'

import { Characteristic } from '../lib/Characteristic.js'
import { DataStreamParser, DataStreamReader, DataStreamWriter } from '../lib/datastream/DataStreamParser.js'
import * as hapCrypto from '../lib/util/hapCrypto.js'
import * as tlv from '../lib/util/tlv.js'
import { buildEmitterConnection } from './connectionFixtures.js'
import { afterRow } from './runner/afterRow.js'

/* Stands in for a TCP socket as a real one behaves where a row reads it: a write is taken with room to spare and answers true unless the row fills the
 * socket, and a destroy emits the socket's close once, on the next tick, however often it is called.
 */
export class FakeSocket extends EventEmitter {
  remoteAddress = '192.0.2.1'
  setNoDelay: Mock<() => void> = mock.fn()
  setKeepAlive: Mock<() => void> = mock.fn()
  write: Mock<(data: Buffer) => boolean> = mock.fn(() => true)
  end: Mock<() => void> = mock.fn()
  destroy: Mock<() => void> = mock.fn(() => {
    if (this.destroyed) {
      return
    }

    this.destroyed = true
    process.nextTick(() => this.emit('close'))
  })

  private destroyed = false
}

export const FAKE_SERVER_PORT = 49152

// Stands in for the TCP server. A row or the client emits its listening, connection and close events itself: every order the row reads is forced.
export class FakeServer extends EventEmitter {
  listen: Mock<() => void> = mock.fn()
  close: Mock<() => void> = mock.fn()
  address: Mock<() => { address: string, family: string, port: number }> = mock.fn(() => ({ address: '0.0.0.0', family: 'IPv4', port: FAKE_SERVER_PORT }))
}

// The keys of one data stream session, each named for the direction it encrypts.
export type SessionKeys = Pick<PreparedDataStreamSession, 'accessoryToControllerEncryptionKey' | 'controllerToAccessoryEncryptionKey'>

// What a controller holds to write frames on a session: its keys, and the nonce of the next frame it writes.
export interface FrameWriter {
  prepared: SessionKeys
  nonce: number
}

// What a controller reads the accessory's frames with: the socket the accessory wrote them to, and the session's keys.
export interface FrameReader {
  prepared: SessionKeys
  socket: FakeSocket
}

// One message the accessory wrote, its header and its message decoded.
export interface WrittenMessage {
  header: Record<string, any>
  message: Record<string, any>
}

// The values of a Setup Data Stream Transport write: its salt, and its command and transport, which default to what a controller starting a session writes.
export interface SetupWrite {
  command?: number
  salt: Buffer
  transport?: number
}

// What a Setup Data Stream Transport answer reads as: its status, its port and, from a write, the accessory's key salt.
export interface SetupAnswer {
  port?: number
  salt?: Buffer
  status: number
}

const ACCESSORY_TO_CONTROLLER_INFO = Buffer.from('HDS-Read-Encryption-Key')
const CONTROLLER_TO_ACCESSORY_INFO = Buffer.from('HDS-Write-Encryption-Key')

// Builds a frame encrypted with the controller-to-accessory key of the session, taking the session's next nonce.
export function encryptedFrame(session: FrameWriter, payload: Buffer): Buffer {
  const header = Buffer.from([0x01, 0, 0, 0])
  header.writeUIntBE(payload.length, 1, 3)

  const nonce = Buffer.alloc(8)
  hapCrypto.writeUInt64LE(session.nonce++, nonce)
  const encrypted = hapCrypto.chacha20_poly1305_encryptAndSeal(session.prepared.controllerToAccessoryEncryptionKey, nonce, header, payload)

  return Buffer.concat([header, encrypted.ciphertext, encrypted.authTag])
}

// A message's payload, its header and its body each encoded, the body of any shape a row hands, a malformed one among them.
export function messagePayload(header: Record<string, unknown>, message: unknown = {}): Buffer {
  const headerWriter = new DataStreamWriter()
  const messageWriter = new DataStreamWriter()
  DataStreamParser.encode(header, headerWriter)
  DataStreamParser.encode(message, messageWriter)

  return Buffer.concat([
    Buffer.from([
      headerWriter.length(),
    ]),
    headerWriter.getData(),
    messageWriter.getData(),
  ])
}

// Decrypts the n-th frame the accessory wrote and decodes its header and message. The accessory takes one nonce per frame from 0, which means the frame's index
// among the socket's writes is its nonce.
export function sentFrame(session: FrameReader, index: number): WrittenMessage {
  const frame: Buffer = session.socket.write.mock.calls[index].arguments[0]
  const header = frame.subarray(0, 4)
  const ciphertext = frame.subarray(4, frame.length - 16)
  const authTag = frame.subarray(frame.length - 16)

  const nonce = Buffer.alloc(8)
  hapCrypto.writeUInt64LE(index, nonce)
  const payload = hapCrypto.chacha20_poly1305_decryptAndVerify(session.prepared.accessoryToControllerEncryptionKey, nonce, header, ciphertext, authTag)
  const headerLength = payload.readUInt8(0)

  // The accessory writes a dictionary for each, which is what a row reads.
  return {
    header: DataStreamParser.decode(new DataStreamReader(payload.subarray(1, 1 + headerLength))) as WrittenMessage['header'],
    message: DataStreamParser.decode(new DataStreamReader(payload.subarray(1 + headerLength))) as WrittenMessage['message'],
  }
}

// A HAP connection's events on a plain emitter, carrying the shared secret and the session ID the data stream server reads from a verified connection.
export function verifiedConnection(): HAPConnection {
  return Object.assign(buildEmitterConnection(), {
    encryption: {
      sharedSecret: crypto.randomBytes(32),
    },
    sessionID: crypto.randomUUID(),
  })
}

// The base64 TLV of a Setup Data Stream Transport write.
export function setupWrite({ command = 0, salt, transport = 0 }: SetupWrite): string {
  return Buffer.concat([
    tlv.encode(1, command),
    tlv.encode(2, transport),
    tlv.encode(3, salt),
  ]).toString('base64')
}

// Reads a Setup Data Stream Transport answer's base64 TLV.
export function setupAnswer(value: string): SetupAnswer {
  const answer = tlv.decode(Buffer.from(value, 'base64'))
  const parameters = answer[2] === undefined
    ? undefined
    : tlv.decode(answer[2])

  return {
    port: parameters?.[1]?.readUInt16LE(0),
    salt: answer[3],
    status: answer[1].readUInt8(0),
  }
}

// The stand-in for net.createServer made last, which tells whether it is still on.
let createServerStandIn: typeof net.createServer | undefined

// Makes every TCP server created until the row ends a fake one. A call made while the stand-in is on makes no second one. A second would wrap the first, and a
// restore of them in the order they were made would leave the first in place for the rest of the file.
function fakeServers(): void {
  if (net.createServer === createServerStandIn) {
    return
  }

  const standIn = mock.method(net, 'createServer', () => new FakeServer() as unknown as net.Server)

  createServerStandIn = standIn
  afterRow(() => standIn.mock.restore())
}

// The TCP server a management's data stream server holds, read through private access.
function tcpServerOf(management: DataStreamManagement): FakeServer {
  const server = (management as unknown as { dataStreamServer: DataStreamServer }).dataStreamServer

  return (server as unknown as { tcpServer: FakeServer }).tcpServer
}

/**
 * A controller's side of one data stream session on a management, from its Setup Data Stream Transport write to its socket's close.
 */
export class DataStreamClient implements FrameReader, FrameWriter {
  readonly hapConnection: HAPConnection
  readonly setup: SetupAnswer
  readonly prepared: SessionKeys
  readonly socket: FakeSocket
  readonly connection: DataStreamConnection
  nonce = 0

  private nextRequestId = 1

  private constructor({ connection, hapConnection, prepared, setup, socket }: {
    connection: DataStreamConnection
    hapConnection: HAPConnection
    prepared: SessionKeys
    setup: SetupAnswer
    socket: FakeSocket
  }) {
    this.hapConnection = hapConnection
    this.setup = setup
    this.prepared = prepared
    this.socket = socket
    this.connection = connection
  }

  /**
   * Sets a session up through the management's Setup Data Stream Transport write, derives its keys as a controller does, opens its socket on the
   * management's TCP server, which is a fake that binds no port, and says hello.
   * @param management - The data stream management to connect to.
   * @param hapConnection - The verified HAP connection the write comes from.
   * @returns The client, its hello answered.
   */
  static async connect(management: DataStreamManagement, hapConnection: HAPConnection = verifiedConnection()): Promise<DataStreamClient> {
    fakeServers()

    const controllerKeySalt = crypto.randomBytes(32)
    const characteristic = management.getService().getCharacteristic(Characteristic.SetupDataStreamTransport)
    const writing = characteristic.handleSetRequest(setupWrite({ salt: controllerKeySalt }), hapConnection)
    const tcpServer = tcpServerOf(management)

    // The first prepare on a server starts its TCP server and waits for it to bind; a later one finds it listening.
    if (tcpServer.listenerCount('listening') > 0) {
      tcpServer.emit('listening')
    }

    const setup = setupAnswer(await writing as string)
    const salt = Buffer.concat([controllerKeySalt, setup.salt!])
    const sharedSecret = hapConnection.encryption!.sharedSecret
    const prepared: SessionKeys = {
      accessoryToControllerEncryptionKey: hapCrypto.HKDF('sha512', salt, sharedSecret, ACCESSORY_TO_CONTROLLER_INFO, 32),
      controllerToAccessoryEncryptionKey: hapCrypto.HKDF('sha512', salt, sharedSecret, CONTROLLER_TO_ACCESSORY_INFO, 32),
    }
    const socket = new FakeSocket()

    tcpServer.emit('connection', socket)

    const connections = (management as unknown as { dataStreamServer: { connections: DataStreamConnection[] } }).dataStreamServer.connections
    const client = new DataStreamClient({
      connection: connections.at(-1)!,
      hapConnection,
      prepared,
      setup,
      socket,
    })

    client.send(client.requestFrame('control', 'hello'))

    return client
  }

  // An encrypted frame of a request, taking the client's next request ID.
  requestFrame(protocol: string, topic: string, message: Record<string, any> = {}): Buffer {
    return encryptedFrame(this, messagePayload({ id: this.nextRequestId++, protocol, request: topic }, message))
  }

  // An encrypted frame of an event.
  eventFrame(protocol: string, topic: string, message: Record<string, any> = {}): Buffer {
    return encryptedFrame(this, messagePayload({ event: topic, protocol }, message))
  }

  // Writes frames to the accessory in one socket read.
  send(...frames: Buffer[]): void {
    this.socket.emit('data', Buffer.concat(frames))
  }

  // Sends a request in a read of its own and returns its request ID.
  request(protocol: string, topic: string, message: Record<string, any> = {}): number {
    const id = this.nextRequestId

    this.send(this.requestFrame(protocol, topic, message))

    return id
  }

  // Sends an event in a read of its own.
  event(protocol: string, topic: string, message: Record<string, any> = {}): void {
    this.send(this.eventFrame(protocol, topic, message))
  }

  // Every message the accessory wrote, in order, the hello's answer first.
  get written(): WrittenMessage[] {
    return this.socket.write.mock.calls.map((_call, index) => sentFrame(this, index))
  }

  // The messages of every event of a protocol and topic the accessory wrote, in order.
  events(protocol: string, topic: string): Record<string, any>[] {
    return this.written.filter(({ header }) => header.protocol === protocol && header.event === topic).map(({ message }) => message)
  }

  // The accessory's answer to a request, or undefined while it has none.
  answerTo(id: number): WrittenMessage | undefined {
    return this.written.find(({ header }) => header.response !== undefined && header.id === id)
  }

  // Closes the socket from the controller's side.
  closeSocket(): void {
    this.socket.emit('close')
  }
}
