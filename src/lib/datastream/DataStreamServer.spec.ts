import type { Socket } from 'node:net'
import type { Mock } from 'vitest'

import type { HAPConnection } from '../util/eventedhttp.js'
import type { DataStreamConnection, PreparedDataStreamSession, PrepareSessionCallback, ResponseHandler } from './DataStreamServer.js'

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { expect, vi } from 'vitest'

import { fakeTime } from '../../test-utils/clock/fakeTime.js'
import {
  DataStreamClient,
  encryptedFrame,
  FAKE_SERVER_PORT,
  FakeServer,
  FakeSocket,
  messagePayload,
  sentFrame,
  verifiedConnection,
} from '../../test-utils/dataStreamClient.js'
import { settle } from '../../test-utils/settle.js'
import { HAPConnectionEvent } from '../util/eventedhttp.js'
import { DataStreamManagement } from './DataStreamManagement.js'
import {
  DataStreamServer,
  DataStreamServerEvent,
  HDSConnectionError,
  HDSConnectionErrorType,
  HDSProtocolSpecificErrorReason,
  HDSStatus,
  Protocols,
  Topics,
} from './DataStreamServer.js'

interface TestSession {
  server: DataStreamServer
  socket: FakeSocket
  connection: DataStreamConnection
  prepared: PreparedDataStreamSession
  nonce: number
}

function setupSession(): TestSession {
  const server = new DataStreamServer()
  const hapConnection = new EventEmitter() as unknown as HAPConnection
  const prepared: PreparedDataStreamSession = {
    connection: hapConnection,
    accessoryToControllerEncryptionKey: crypto.randomBytes(32),
    controllerToAccessoryEncryptionKey: crypto.randomBytes(32),
    accessoryKeySalt: crypto.randomBytes(32),
  }
  server.preparedSessions.push(prepared)

  const socket = new FakeSocket()
  // @ts-expect-error: private method access
  server.onConnection(socket as unknown as Socket)
  // @ts-expect-error: private property access
  const connection: DataStreamConnection = server.connections[0]

  return {
    server,
    socket,
    connection,
    prepared,
    nonce: 0,
  }
}

// A session whose connection was identified by its hello, the hello's answer the first frame the accessory wrote.
function identifiedSession(): TestSession {
  const session = setupSession()
  session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'control', request: 'hello', id: 1 })))
  return session
}

describe('DataStreamServer', () => {
  beforeEach(() => {
    fakeTime.install()
  })

  afterEach(() => {
    fakeTime.uninstall()
    vi.restoreAllMocks()
  })

  describe('tcp server errors', () => {
    it('should answer the waiting sessions with the error when the server can not listen', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const server = new DataStreamServer()
        const first = vi.fn()
        const second = vi.fn()
        server.prepareSession(verifiedConnection(), crypto.randomBytes(32), first)
        server.prepareSession(verifiedConnection(), crypto.randomBytes(32), second)
        const tcpServer = (server as any).tcpServer

        const error = new Error('listen EMFILE: too many open files')
        expect(() => tcpServer.emit('error', error)).not.toThrow()

        expect(first).toHaveBeenCalledExactlyOnceWith(error)
        expect(second).toHaveBeenCalledExactlyOnceWith(error)
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('listen EMFILE'))
        expect((server as any).preparedSessions).toHaveLength(0)
        expect((server as any).tcpServer).toBeUndefined() // the next attempt starts a new server
        expect((server as any).state).toBe(0)
      } finally {
        warn.mockRestore()
      }
    })

    it('should keep running when the listening server reports an error', async () => {
      fakeTime.uninstall()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const server = new DataStreamServer()
        const session = await new Promise<PreparedDataStreamSession | undefined>((resolve, reject) => {
          server.prepareSession(verifiedConnection(), crypto.randomBytes(32), (error, prepared) => error
            ? reject(error)
            : resolve(prepared))
        })
        const tcpServer = (server as any).tcpServer

        expect(session?.port).toBeGreaterThan(0)
        expect(() => tcpServer.emit('error', new Error('accept EMFILE'))).not.toThrow()
        expect((server as any).tcpServer).toBe(tcpServer)

        server.destroy()
        clearTimeout(session?.connectTimeout)
      } finally {
        warn.mockRestore()
      }
    })
  })

  describe('destroy of a server which never started', () => {
    it('should refuse a session prepared afterwards', () => {
      const server = new DataStreamServer()
      const callback = vi.fn()

      server.destroy()
      expect((server as any).state).toBe(4) // destroyed, although there is no tcp server which could report that it closed

      server.prepareSession(verifiedConnection(), crypto.randomBytes(32), callback)

      expect(callback).toHaveBeenCalledExactlyOnceWith(new Error('The data stream server was destroyed.'))
      expect((server as any).tcpServer).toBeUndefined()
      expect((server as any).preparedSessions).toHaveLength(0)
    })

    it('should remove all listeners', () => {
      const server = new DataStreamServer()
      server.on(DataStreamServerEvent.CONNECTION_OPENED, () => undefined)
      server.onRequestMessage('control', 'hello', () => undefined)

      server.destroy()

      expect(server.listenerCount(DataStreamServerEvent.CONNECTION_OPENED)).toBe(0)
      expect((server as any).internalEventEmitter.eventNames()).toEqual([])
    })

    it('should not try to close a tcp server which does not exist when the last prepared session timed out', () => {
      const server = new DataStreamServer()

      expect(() => (server as any).checkCloseable()).not.toThrow()
      expect((server as any).state).toBe(0)
    })
  })

  describe('destroy of a server which is still binding', () => {
    it('should answer every waiting session once with an error', async () => {
      fakeTime.uninstall()
      const server = new DataStreamServer()
      const first = vi.fn()
      const second = vi.fn()
      server.prepareSession(verifiedConnection(), crypto.randomBytes(32), first)
      server.prepareSession(verifiedConnection(), crypto.randomBytes(32), second)
      const tcpServer = (server as any).tcpServer
      expect((server as any).state).toBe(1) // binding
      const closed = new Promise(resolve => tcpServer.once('close', resolve))

      server.destroy()
      await closed
      await new Promise(resolve => setTimeout(resolve, 50)) // a late `listening` event would have arrived by now

      for (const callback of [first, second]) {
        expect(callback).toHaveBeenCalledTimes(1)
        expect(callback.mock.calls[0]).toHaveLength(1) // an error and no session
        expect(callback.mock.calls[0][0]).toBeInstanceOf(Error)
      }
      expect((server as any).preparedSessions).toHaveLength(0)
      expect((server as any).pendingBinds).toHaveLength(0)
      expect((server as any).state).toBe(4) // destroyed: every later session is refused
    })

    it('should answer a prepare still waiting on a closing server once with the destroyed error', async () => {
      const server = new DataStreamServer()
      const first = vi.fn()
      server.prepareSession(verifiedConnection(), crypto.randomBytes(32), first)
      const tcpServer = (server as any).tcpServer
      const closed = new Promise(resolve => tcpServer.once('close', resolve))

      // The server binds (state 1) with the first prepare waiting for its port. That session's connect timer runs out before the server listens, which
      // answers it, and the server begins to close (state 3).
      expect((server as any).state).toBe(1)
      fakeTime.advance(10000)
      expect((server as any).state).toBe(3)
      expect(first).toHaveBeenCalledExactlyOnceWith(new Error('The data stream session timed out before its controller connected.'))

      // A prepare made while the server closes waits for the next server, and the destroy answers it once at the destroy itself, before the closing
      // server's close, and the server reads destroyed (state 4).
      const callback = vi.fn()
      server.prepareSession(verifiedConnection(), crypto.randomBytes(32), callback)
      expect(callback).not.toHaveBeenCalled()

      server.destroy()
      expect(callback).toHaveBeenCalledExactlyOnceWith(new Error('The data stream server was destroyed.'))
      expect((server as any).state).toBe(4)

      // Nothing starts once the closing server closed.
      await closed
      fakeTime.advance(10)
      expect((server as any).tcpServer).toBeUndefined()
      expect(callback).toHaveBeenCalledTimes(1)
    })
  })

  describe('connection identification', () => {
    it('should close an unidentified connection without crashing on its undecryptable first frame', () => {
      const { socket } = setupSession()

      // someone without any keys: a frame header (type 1, length 0) followed by a junk 16-byte auth tag
      const junk = Buffer.concat([
        Buffer.from([0x01, 0, 0, 0]),
        Buffer.alloc(16),
      ])

      expect(() => socket.emit('data', junk)).not.toThrow()
      expect(socket.destroy).toHaveBeenCalled()
    })

    it('should accept a hello request from an identified connection', () => {
      const session = setupSession()

      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'control', request: 'hello', id: 1 })))

      expect(session.socket.end).not.toHaveBeenCalled()
      expect(session.socket.write).toHaveBeenCalledTimes(1) // the hello response
    })
  })

  describe('malformed frames', () => {
    for (const [what, payload] of [
      [
        'an empty payload',
        Buffer.alloc(0),
      ],
      [
        'a header length longer than the payload',
        Buffer.from([0x05, 0x04]),
      ],
      [
        'an undecodable header',
        Buffer.from([0x01, 0x00]),
      ],
      [
        'a header which is not a dictionary',
        Buffer.from([0x01, 0x04, 0xE0]),
      ],
    ] as const) {
      it(`should drop a first frame with ${what} and close the connection`, () => {
        const session = setupSession()

        expect(() => session.socket.emit('data', encryptedFrame(session, payload))).not.toThrow()
        expect(session.socket.end).toHaveBeenCalled()
      })
    }

    for (const [what, payload] of [
      [
        'an empty payload',
        Buffer.alloc(0),
      ],
      [
        'a header length longer than the payload',
        Buffer.from([0x05, 0x04]),
      ],
      [
        'a header which is not a dictionary',
        Buffer.from([0x01, 0x04, 0xE0]),
      ],
    ] as const) {
      it(`should drop a later frame with ${what}`, () => {
        const session = identifiedSession()

        expect(() => session.socket.emit('data', encryptedFrame(session, payload))).not.toThrow()
        expect(session.socket.end).not.toHaveBeenCalled()
      })
    }
  })

  describe('frames which arrive in chunks', () => {
    // hello, an event, a frame of an unknown type (it is skipped) and a second event
    function sessionWithStream(): { session: TestSession, stream: Buffer, events: unknown[] } {
      const session = setupSession()
      const events: unknown[] = []
      session.server.onEventMessage('test', 'event', (_connection, message) => events.push(message))

      const unknownFrame = Buffer.concat([
        Buffer.from([0x02, 0, 0, 5]),
        Buffer.alloc(5 + 16),
      ])
      const stream = Buffer.concat([
        encryptedFrame(session, messagePayload({ protocol: 'control', request: 'hello', id: 1 })),
        encryptedFrame(session, messagePayload({ protocol: 'test', event: 'event' }, {
          number: 1,
          data: Buffer.alloc(40, 0xAB),
        })),
        unknownFrame,
        encryptedFrame(session, messagePayload({ protocol: 'test', event: 'event' }, { number: 2, text: 'second' })),
      ])

      return { session, stream, events }
    }

    function expectedEvents(): unknown[] {
      const { session, stream, events } = sessionWithStream()
      session.socket.emit('data', stream)
      expect(events).toHaveLength(2)
      return events
    }

    it('should decode the same messages when the data is split at any offset', () => {
      const expected = expectedEvents()
      const length = sessionWithStream().stream.length

      for (let offset = 1; offset < length; offset++) {
        const { session, stream, events } = sessionWithStream()
        session.socket.emit('data', stream.subarray(0, offset))
        session.socket.emit('data', stream.subarray(offset))

        expect(events, `split at offset ${offset}`).toEqual(expected)
        expect(session.socket.write, `split at offset ${offset}`).toHaveBeenCalledTimes(1) // the hello response
        expect(session.socket.end, `split at offset ${offset}`).not.toHaveBeenCalled()
      }
    })

    for (const size of [1, 2, 3, 5, 7, 16]) {
      it(`should decode the same messages when the data arrives in chunks of ${size} bytes`, () => {
        const expected = expectedEvents()
        const { session, stream, events } = sessionWithStream()

        for (let offset = 0; offset < stream.length; offset += size) {
          session.socket.emit('data', stream.subarray(offset, offset + size))
        }

        expect(events).toEqual(expected)
        expect(session.socket.write).toHaveBeenCalledTimes(1) // the hello response
        expect(session.socket.end).not.toHaveBeenCalled()
      })
    }

    it('should hold the bytes of a frame which arrives in tiny chunks without an object for every chunk', () => {
      const session = setupSession()
      session.socket.emit('data', Buffer.from([0x01, 0x0F, 0xFF, 0xFF])) // a frame of the largest size, not sent yet
      const chunks = 10_000
      for (let i = 0; i < chunks; i++) {
        session.socket.emit('data', Buffer.alloc(1))
      }

      // every chunk which is still referenced from here costs a Buffer object of its own
      const held: unknown[] = Object.values(session.connection).filter(value => Array.isArray(value))
      expect(held.every(list => (list as unknown[]).length < 100)).toBe(true)
      // @ts-expect-error: private property access
      expect(session.connection.incompleteFrameLength).toBe(4 + chunks)
    })

    it('should not copy the bytes it already holds again for every chunk of a large frame', () => {
      const session = setupSession()
      const events: any[] = []
      session.server.onEventMessage('test', 'event', (_connection, message) => events.push(message))
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'control', request: 'hello', id: 1 })))

      const data = crypto.randomBytes(0x10000)
      const frame = encryptedFrame(session, messagePayload({ protocol: 'test', event: 'event' }, { data }))
      const chunkSize = 64

      // Every byte joined or copied into another buffer counts, whether through Buffer.concat or a buffer's own copy.
      let copiedBytes = 0
      const realConcat = Buffer.concat
      const realCopy = Buffer.prototype.copy
      const concatSpy = vi.spyOn(Buffer, 'concat').mockImplementation((list, totalLength) => {
        copiedBytes += list.reduce((sum, entry) => sum + entry.length, 0)
        return realConcat.call(Buffer, list, totalLength)
      })
      const copySpy = vi.spyOn(Buffer.prototype, 'copy').mockImplementation(function (this: Buffer, ...args: unknown[]) {
        const copied = Reflect.apply(realCopy, this, args) as number
        copiedBytes += copied
        return copied
      })
      try {
        for (let offset = 0; offset < frame.length; offset += chunkSize) {
          session.socket.emit('data', frame.subarray(offset, offset + chunkSize))
        }
      } finally {
        concatSpy.mockRestore()
        copySpy.mockRestore()
      }

      expect(events).toHaveLength(1)
      expect(events[0].data.equals(data)).toBe(true)
      // More than a thousand chunks: growing the held bytes to each chunk's exact size, or joining them, copies about 500 times the frame. Grown by
      // doubling, every byte is copied a few times at most, and the rest of the allowance is for the copies of the decryption.
      expect(copiedBytes).toBeLessThan(4 * frame.length)
    })
  })

  describe('closing', () => {
    it('should destroy a closed socket which the remote never closes', () => {
      const { socket, connection } = identifiedSession()

      connection.close()
      expect(socket.end).toHaveBeenCalledTimes(1)
      expect(socket.destroy).not.toHaveBeenCalled()

      fakeTime.advance(5000)
      expect(socket.destroy).toHaveBeenCalledTimes(1)
    })

    it('should not destroy a socket which the remote closed in time', () => {
      const { socket, connection } = identifiedSession()

      connection.close()
      socket.emit('close')

      fakeTime.advance(5000)
      expect(socket.destroy).not.toHaveBeenCalled()
    })

    it('should leave the server\'s connections alone when a connection it does not hold closes', () => {
      const { server, connection } = identifiedSession()
      const stranger = setupSession().connection

      // @ts-expect-error: private method access
      server.connectionClosed(stranger)

      // @ts-expect-error: private property access
      expect(server.connections).toEqual([connection])
    })
  })

  describe('a drain wait', () => {
    // A wait that has nothing to wait for settles within a turn of the event loop, which a turn of the real timers measures.
    beforeEach(() => {
      fakeTime.uninstall()
    })

    for (const [asked, waiting] of [
      [
        'with its signal aborted on a ready connection',
        (): [TestSession, AbortSignal] => [
          identifiedSession(),
          AbortSignal.abort(),
        ],
      ],
      [
        'on a closed connection',
        (): [TestSession, AbortSignal] => {
          const session = identifiedSession()

          session.socket.emit('close')

          return [session, new AbortController().signal]
        },
      ],
    ] as const) {
      it(`settles within a turn when asked ${asked}, leaving the socket's drain and close listeners as they stood`, async () => {
        const [{ connection, socket }, signal] = waiting()
        const listeners = (): number[] => [
          socket.listenerCount('drain'),
          socket.listenerCount('close'),
        ]
        const counts = listeners()
        let settled = false

        void connection.drained(signal).then(() => {
          settled = true
        })
        await settle()

        expect([
          settled,
          listeners(),
        ]).toEqual([
          true,
          counts,
        ])
      })
    }
  })

  describe('hello', () => {
    it('should end a connection that sends no hello at 10 seconds, not before', () => {
      const { socket } = setupSession()

      fakeTime.advance(9999)
      expect(socket.destroy).not.toHaveBeenCalled()

      fakeTime.advance(1)
      expect(socket.destroy).toHaveBeenCalledTimes(1)
    })

    it('should stop the hello timer of a connection whose socket closed before its hello, which then writes and ends nothing', () => {
      const { socket } = setupSession()

      socket.emit('close')
      expect(fakeTime.pending).toBe(0)

      fakeTime.advance(10000)
      expect(socket.write).not.toHaveBeenCalled()
      expect(socket.end).not.toHaveBeenCalled()
    })
  })

  describe('destroying', () => {
    // Every TCP server the data stream server creates, in order.
    let tcpServers: FakeServer[]

    beforeEach(() => {
      tcpServers = []
      vi.spyOn(net, 'createServer').mockImplementation(() => {
        const tcpServer = new FakeServer()
        tcpServers.push(tcpServer)
        return tcpServer as unknown as net.Server
      })
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    function prepare(server: DataStreamServer, hapConnection: HAPConnection = verifiedConnection()): Mock<PrepareSessionCallback> {
      const callback = vi.fn<PrepareSessionCallback>()
      server.prepareSession(hapConnection, crypto.randomBytes(32), callback)
      return callback
    }

    // Prepares a session on a TCP server that binds, opens the server's one connection on it and identifies that connection by its hello.
    function listeningSession(server: DataStreamServer, hapConnection: HAPConnection = verifiedConnection()): TestSession {
      const callback = prepare(server, hapConnection)
      const tcpServer = tcpServers.at(-1)!
      tcpServer.emit('listening')

      const socket = new FakeSocket()
      tcpServer.emit('connection', socket)
      // @ts-expect-error: private property access
      const connection: DataStreamConnection = server.connections[0]
      const session: TestSession = {
        server,
        socket,
        connection,
        prepared: callback.mock.calls[0][1]!,
        nonce: 0,
      }
      socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'control', request: 'hello', id: 1 })))

      return session
    }

    it('should let a connection closing after the TCP server closed reach its listeners, and only then drop them', () => {
      const server = new DataStreamServer()
      const { connection, socket } = listeningSession(server)
      const heard: { connection: DataStreamConnection, listeners: number }[] = []
      server.on('connection-closed', (closed) => {
        heard.push({
          connection: closed,
          listeners: server.listenerCount('connection-closed'),
        })
      })

      server.destroy()
      expect(socket.end).toHaveBeenCalledTimes(1)

      // The TCP server's close arrives ahead of its last connection's close.
      tcpServers[0].emit('close')
      expect(server.listenerCount('connection-closed')).toBe(1)

      expect(() => socket.emit('close')).not.toThrow()
      expect(heard).toHaveLength(1)
      expect(heard[0].connection).toBe(connection)
      expect(heard[0].listeners).toBe(1)
      expect(server.listenerCount('connection-closed')).toBe(0)
      expect(tcpServers[0].close).toHaveBeenCalledTimes(1)
      expect(tcpServers).toHaveLength(1)
    })

    it('should drop a pending prepared session, and its timeout after the TCP server closed closes nothing', () => {
      const server = new DataStreamServer()
      prepare(server)
      tcpServers[0].emit('listening')

      server.destroy()
      expect(server.preparedSessions).toHaveLength(0)
      expect(fakeTime.pending).toBe(0)

      tcpServers[0].emit('close')
      expect(() => fakeTime.advance(10000)).not.toThrow()
      expect(tcpServers[0].close).toHaveBeenCalledTimes(1)
      expect(tcpServers).toHaveLength(1)
    })

    it('should answer each prepare waiting for the TCP server to bind with the error a later prepare gets', () => {
      const server = new DataStreamServer()
      const first = prepare(server)
      const second = prepare(server)

      server.destroy()
      // A TCP server closed while it binds emits close and never listening.
      tcpServers[0].emit('close')

      expect(first).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
      expect(second).toHaveBeenCalledExactlyOnceWith(first.mock.calls[0][0])
      expect(prepare(server)).toHaveBeenCalledExactlyOnceWith(first.mock.calls[0][0])
      expect(server.preparedSessions).toHaveLength(0)
      expect(fakeTime.pending).toBe(0)
      expect(tcpServers).toHaveLength(1)
    })

    for (const [when, destroy] of [
      [
        'after its TCP server listened and closed',
        (server: DataStreamServer): void => {
          prepare(server)
          tcpServers[0].emit('listening')
          server.destroy()
          tcpServers[0].emit('close')
        },
      ],
      [
        'before it ever started a TCP server',
        (server: DataStreamServer): void => {
          server.destroy()
        },
      ],
    ] as const) {
      it(`should answer a prepare on a server destroyed ${when} with an error, holding no prepared session, timer or TCP server`, () => {
        const server = new DataStreamServer()
        destroy(server)
        const created = tcpServers.length
        const callback = vi.fn<PrepareSessionCallback>()

        expect(() => server.prepareSession(verifiedConnection(), crypto.randomBytes(32), callback)).not.toThrow()
        expect(callback).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
        expect(server.preparedSessions).toHaveLength(0)
        expect(fakeTime.pending).toBe(0)
        expect(tcpServers).toHaveLength(created)
      })
    }

    it('should serve a new prepared session on a new TCP server once it closed after its last connection closed', () => {
      const server = new DataStreamServer()
      const first = listeningSession(server)

      first.socket.emit('close')
      expect(tcpServers[0].close).toHaveBeenCalledTimes(1)
      tcpServers[0].emit('close')

      const next = listeningSession(server)
      expect(tcpServers).toHaveLength(2)
      expect(next.prepared.port).toBe(FAKE_SERVER_PORT)
      // The one write is the hello response.
      expect(next.socket.write).toHaveBeenCalledTimes(1)
      expect(next.socket.end).not.toHaveBeenCalled()
    })

    it('should drop its own listeners at once when destroyed holding no connection', () => {
      const server = new DataStreamServer()

      server.on(DataStreamServerEvent.CONNECTION_OPENED, vi.fn())
      server.on(DataStreamServerEvent.CONNECTION_CLOSED, vi.fn())
      prepare(server)
      tcpServers[0].emit('listening')
      server.destroy()

      expect(server.eventNames()).toEqual([])
    })

    it('should answer a prepare made while the TCP server closes with the next TCP server\'s port, once the old one closed and 10 ms passed', () => {
      const server = new DataStreamServer()
      const first = listeningSession(server)

      first.socket.emit('close')
      expect(tcpServers[0].close).toHaveBeenCalledTimes(1)

      const callback = prepare(server)
      tcpServers[0].emit('close')

      fakeTime.advance(9)
      expect(tcpServers).toHaveLength(1)

      fakeTime.advance(1)
      expect(tcpServers).toHaveLength(2)

      tcpServers[1].address.mockReturnValue({ address: '0.0.0.0', family: 'IPv4', port: FAKE_SERVER_PORT + 1 })
      tcpServers[1].emit('listening')
      expect(callback).toHaveBeenCalledExactlyOnceWith(undefined, expect.objectContaining({ port: FAKE_SERVER_PORT + 1 }))
    })

    it('should answer a prepare whose TCP server never listens once with the timed-out error, and serve the next prepare on the next TCP server alone', () => {
      const server = new DataStreamServer()
      const callback = prepare(server)

      fakeTime.advance(9999)
      expect(callback).not.toHaveBeenCalled()

      fakeTime.advance(1)
      expect(callback).toHaveBeenCalledExactlyOnceWith(new Error('The data stream session timed out before its controller connected.'))
      expect((server as any).pendingBinds).toHaveLength(0)
      expect(tcpServers[0].close).toHaveBeenCalledTimes(1)

      tcpServers[0].emit('close')
      const next = prepare(server)
      tcpServers[1].emit('listening')

      expect(next).toHaveBeenCalledExactlyOnceWith(undefined, expect.objectContaining({ port: FAKE_SERVER_PORT }))
      expect(callback).toHaveBeenCalledTimes(1)
    })

    it('should answer a prepare made while the TCP server closes once with the timed-out error, and start no TCP server once the old one closed', () => {
      const server = new DataStreamServer()
      const first = listeningSession(server)

      first.socket.emit('close')
      expect(tcpServers[0].close).toHaveBeenCalledTimes(1)

      const callback = prepare(server)
      fakeTime.advance(10000)
      expect(callback).toHaveBeenCalledExactlyOnceWith(new Error('The data stream session timed out before its controller connected.'))

      tcpServers[0].emit('close')
      fakeTime.advance(10)

      expect(tcpServers).toHaveLength(1)
      expect(fakeTime.pending).toBe(0)
      expect(callback).toHaveBeenCalledTimes(1)
    })

    it('should answer a prepare waiting for the restart and one made before it with the port of the one TCP server the later prepare started', () => {
      const server = new DataStreamServer()
      const first = listeningSession(server)

      first.socket.emit('close')
      const waiting = prepare(server)
      tcpServers[0].emit('close')

      // The first server's close arms the restart, and a prepare before the restart comes due starts a server at once, which the restart then leaves alone.
      fakeTime.advance(5)
      const later = prepare(server)
      expect(tcpServers).toHaveLength(2)

      fakeTime.advance(5)
      expect(tcpServers).toHaveLength(2)

      tcpServers[1].address.mockReturnValue({ address: '0.0.0.0', family: 'IPv4', port: FAKE_SERVER_PORT + 1 })
      tcpServers[1].emit('listening')
      expect(waiting).toHaveBeenCalledExactlyOnceWith(undefined, expect.objectContaining({ port: FAKE_SERVER_PORT + 1 }))
      expect(later).toHaveBeenCalledExactlyOnceWith(undefined, expect.objectContaining({ port: FAKE_SERVER_PORT + 1 }))
    })

    it('should refuse a prepare made from inside the destroyed answer of a waiting prepare at once, with the destroyed error', () => {
      const server = new DataStreamServer()
      const again = vi.fn<PrepareSessionCallback>()

      server.prepareSession(verifiedConnection(), crypto.randomBytes(32), () => {
        server.prepareSession(verifiedConnection(), crypto.randomBytes(32), again)
      })
      server.destroy()

      expect(again).toHaveBeenCalledExactlyOnceWith(new Error('The data stream server was destroyed.'))
      expect(server.preparedSessions).toHaveLength(0)
      expect((server as any).pendingBinds).toHaveLength(0)
      expect(fakeTime.pending).toBe(0)
    })

    it('should answer a prepare still waiting for the port once with the HAP-closed error when its HAP connection closes, and close the binding TCP server', () => {
      const server = new DataStreamServer()
      const hapConnection = verifiedConnection()
      const listeners = hapConnection.listenerCount(HAPConnectionEvent.CLOSED)
      const maxListeners = hapConnection.getMaxListeners()
      const callback = prepare(server, hapConnection)

      expect(hapConnection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(listeners + 1)
      expect(hapConnection.getMaxListeners()).toBe(maxListeners + 1)

      hapConnection.emit(HAPConnectionEvent.CLOSED)

      expect(callback).toHaveBeenCalledExactlyOnceWith(new Error('The HAP connection of the data stream session closed before its controller connected.'))
      expect(server.preparedSessions).toHaveLength(0)
      expect(fakeTime.pending).toBe(0)
      expect(tcpServers[0].close).toHaveBeenCalledTimes(1)
    })

    it('should drop a session answered with its port when its HAP connection closes, answering it nothing more, and close the TCP server', () => {
      const server = new DataStreamServer()
      const hapConnection = verifiedConnection()
      const callback = prepare(server, hapConnection)

      tcpServers[0].emit('listening')
      expect(callback).toHaveBeenCalledExactlyOnceWith(undefined, expect.objectContaining({ port: FAKE_SERVER_PORT }))

      hapConnection.emit(HAPConnectionEvent.CLOSED)

      expect(callback).toHaveBeenCalledTimes(1)
      expect(server.preparedSessions).toHaveLength(0)
      expect(fakeTime.pending).toBe(0)
      expect(tcpServers[0].close).toHaveBeenCalledTimes(1)
    })

    it('should destroy an unidentified connection at once when the last prepared session\'s HAP connection closes, and close the TCP server after its socket', () => {
      const server = new DataStreamServer()
      const hapConnection = verifiedConnection()
      prepare(server, hapConnection)
      tcpServers[0].emit('listening')
      const socket = new FakeSocket()
      tcpServers[0].emit('connection', socket)

      hapConnection.emit(HAPConnectionEvent.CLOSED)

      expect(socket.destroy).toHaveBeenCalledTimes(1)
      expect(socket.end).not.toHaveBeenCalled()
      expect(tcpServers[0].close).not.toHaveBeenCalled()

      socket.emit('close')

      expect(tcpServers[0].close).toHaveBeenCalledTimes(1)
      expect(fakeTime.pending).toBe(0)
    })

    it('should leave an unidentified connection standing when a HAP connection closes while another session is prepared', () => {
      const server = new DataStreamServer()
      const hapConnection = verifiedConnection()
      prepare(server, hapConnection)
      prepare(server)
      tcpServers[0].emit('listening')
      const socket = new FakeSocket()
      tcpServers[0].emit('connection', socket)

      hapConnection.emit(HAPConnectionEvent.CLOSED)

      expect(server.preparedSessions).toHaveLength(1)
      expect(socket.destroy).not.toHaveBeenCalled()
      expect(socket.end).not.toHaveBeenCalled()
    })

    it('should destroy a connection accepted while no session is prepared at once, which leaves the list at its socket\'s close', () => {
      const server = new DataStreamServer()
      const identified = listeningSession(server)
      expect(server.preparedSessions).toHaveLength(0)

      const socket = new FakeSocket()
      tcpServers[0].emit('connection', socket)

      expect(socket.destroy).toHaveBeenCalledTimes(1)
      expect(socket.end).not.toHaveBeenCalled()

      socket.emit('close')

      expect((server as any).connections).toEqual([identified.connection])
      expect(identified.socket.end).not.toHaveBeenCalled()
      expect(tcpServers[0].close).not.toHaveBeenCalled()
    })

    it('should answer a prepare made while the TCP server closes once with the HAP-closed error when its HAP connection closes, and start no TCP server', () => {
      const server = new DataStreamServer()
      const first = listeningSession(server)
      first.socket.emit('close')
      const hapConnection = verifiedConnection()
      const callback = prepare(server, hapConnection)

      hapConnection.emit(HAPConnectionEvent.CLOSED)
      expect(callback).toHaveBeenCalledExactlyOnceWith(new Error('The HAP connection of the data stream session closed before its controller connected.'))

      tcpServers[0].emit('close')
      fakeTime.advance(10)

      expect(tcpServers).toHaveLength(1)
      expect(fakeTime.pending).toBe(0)
      expect(callback).toHaveBeenCalledTimes(1)
    })

    it('should answer a prepare waiting for the restart once with the HAP-closed error when its HAP connection closes within the 10 ms, and start no TCP server', () => {
      const server = new DataStreamServer()
      const first = listeningSession(server)
      first.socket.emit('close')
      const hapConnection = verifiedConnection()
      const callback = prepare(server, hapConnection)

      tcpServers[0].emit('close')
      fakeTime.advance(5)
      hapConnection.emit(HAPConnectionEvent.CLOSED)
      expect(callback).toHaveBeenCalledExactlyOnceWith(new Error('The HAP connection of the data stream session closed before its controller connected.'))

      fakeTime.advance(5)

      expect(tcpServers).toHaveLength(1)
      expect(fakeTime.pending).toBe(0)
      expect(callback).toHaveBeenCalledTimes(1)
    })

    for (const [what, drop] of [
      [
        'its timeout',
        (server: DataStreamServer, hapConnection: HAPConnection): void => {
          prepare(server, hapConnection)
          fakeTime.advance(10000)
        },
      ],
      [
        'its HAP connection\'s close',
        (server: DataStreamServer, hapConnection: HAPConnection): void => {
          prepare(server, hapConnection)
          hapConnection.emit(HAPConnectionEvent.CLOSED)
        },
      ],
      [
        'a failed listen',
        (server: DataStreamServer, hapConnection: HAPConnection): void => {
          vi.spyOn(console, 'warn').mockImplementation(() => undefined)
          prepare(server, hapConnection)
          tcpServers[0].emit('error', new Error('listen EADDRINUSE: address already in use'))
        },
      ],
      [
        'a destroy',
        (server: DataStreamServer, hapConnection: HAPConnection): void => {
          prepare(server, hapConnection)
          tcpServers[0].emit('listening')
          server.destroy()
        },
      ],
      [
        'a prepare on a server already destroyed',
        (server: DataStreamServer, hapConnection: HAPConnection): void => {
          server.destroy()
          prepare(server, hapConnection)
        },
      ],
    ] as const) {
      it(`should return the HAP connection's close listeners and listener allowance to their values before the prepare when ${what} drops the session`, () => {
        const server = new DataStreamServer()
        const hapConnection = verifiedConnection()
        const listeners = hapConnection.listenerCount(HAPConnectionEvent.CLOSED)
        const maxListeners = hapConnection.getMaxListeners()

        drop(server, hapConnection)

        expect(server.preparedSessions).toHaveLength(0)
        expect(hapConnection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(listeners)
        expect(hapConnection.getMaxListeners()).toBe(maxListeners)
      })
    }

    it('should list a connection and call every later listener when a connection-opened listener throws, logging the failure once', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const server = new DataStreamServer()
      const later = vi.fn()

      server.on(DataStreamServerEvent.CONNECTION_OPENED, () => {
        throw new Error('The listener failed.')
      })
      server.on(DataStreamServerEvent.CONNECTION_OPENED, later)
      prepare(server)
      tcpServers[0].emit('listening')

      expect(() => tcpServers[0].emit('connection', new FakeSocket())).not.toThrow()
      expect((server as any).connections).toHaveLength(1)
      expect(later).toHaveBeenCalledExactlyOnceWith((server as any).connections[0])
      expect(error.mock.calls.map(([line]) => String(line).split('\n')[0])).toEqual([
        'A listener of the data stream server\'s connection-opened event failed: Error: The listener failed.',
      ])
    })

    it('should call every later listener, close the TCP server and release the connection when a connection-closed listener throws', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const server = new DataStreamServer()
      const hapConnection = verifiedConnection()
      const listeners = hapConnection.listenerCount(HAPConnectionEvent.CLOSED)
      const { connection, socket } = listeningSession(server, hapConnection)
      const later = vi.fn()

      server.on(DataStreamServerEvent.CONNECTION_CLOSED, () => {
        throw new Error('The listener failed.')
      })
      server.on(DataStreamServerEvent.CONNECTION_CLOSED, later)

      expect(() => socket.emit('close')).not.toThrow()
      expect(later).toHaveBeenCalledExactlyOnceWith(connection)
      expect(tcpServers[0].close).toHaveBeenCalledTimes(1)
      expect((connection as any).stack.disposed).toBe(true)
      expect(hapConnection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(listeners)
      expect(error.mock.calls.map(([line]) => String(line).split('\n')[0])).toEqual([
        'A listener of the data stream server\'s connection-closed event failed: Error: The listener failed.',
      ])
    })

    it('should hand the HAP connection from the identified session to its connection, which returns its close listeners and allowance once its socket closes', () => {
      const server = new DataStreamServer()
      const hapConnection = verifiedConnection()
      const listeners = hapConnection.listenerCount(HAPConnectionEvent.CLOSED)
      const maxListeners = hapConnection.getMaxListeners()
      const { socket } = listeningSession(server, hapConnection)

      // The identification dropped the session, whose listener went with it, and the identified connection holds one of its own.
      expect(server.preparedSessions).toHaveLength(0)
      expect(hapConnection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(listeners + 1)
      expect(hapConnection.getMaxListeners()).toBe(maxListeners + 1)

      socket.emit('close')

      expect(hapConnection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(listeners)
      expect(hapConnection.getMaxListeners()).toBe(maxListeners)
    })
  })

  describe('messages after a close', () => {
    it('should not hand on the messages which follow a close in the same chunk', () => {
      const session = setupSession()
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'control', request: 'hello', id: 1 })))
      const seen: string[] = []
      session.connection.addProtocolHandler('test', {
        eventHandler: {
          first: () => {
            seen.push('first')
            session.connection.close()
          },
          second: () => seen.push('second'),
        },
      })

      session.socket.emit('data', Buffer.concat([
        encryptedFrame(session, messagePayload({ protocol: 'test', event: 'first' })),
        encryptedFrame(session, messagePayload({ protocol: 'test', event: 'second' })),
      ]))

      expect(seen).toEqual(['first'])
    })
  })

  describe('unknown frame types', () => {
    it('should skip a frame of an unknown type without allocating a buffer for its payload', () => {
      const { socket } = setupSession()
      const payloadLength = 0x10000
      const header = Buffer.from([0x02, 0, 0, 0]) // payload type 2 is unknown
      header.writeUIntBE(payloadLength, 1, 3)

      const allocSpy = vi.spyOn(Buffer, 'alloc')
      try {
        expect(() => socket.emit('data', Buffer.concat([
          header,
          Buffer.alloc(payloadLength + 16),
        ]))).not.toThrow()
        expect(allocSpy.mock.calls.filter(call => call[0] === payloadLength)).toHaveLength(0)
      } finally {
        allocSpy.mockRestore()
      }
      expect(socket.end).not.toHaveBeenCalled()
    })
  })

  describe('requests sent by the accessory', () => {
    function identifiedSession(): TestSession {
      const session = setupSession()
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'control', request: 'hello', id: 1 })))
      return session
    }

    it('should throw a data stream error, not a crypto error, for a message on a connection which is not identified yet', () => {
      const session = setupSession()
      const callback = vi.fn()

      expect(() => session.connection.sendResponse('control', 'hello', 1)).toThrow(HDSConnectionError)
      expect(() => session.connection.sendRequest('dataSend', 'open', {}, callback)).toThrow('not identified yet')
      fakeTime.advance(11000)
      expect(callback).not.toHaveBeenCalled()
    })

    it('should not let an error of a response handler escape the timer of a request which timed out', () => {
      const session = identifiedSession()
      // @ts-expect-error: the session was set up without the tcp server, which is closed with its last connection
      session.server.tcpServer = {
        close: vi.fn(),
      }
      const callback = vi.fn(() => {
        throw new Error('handler bug')
      })
      session.connection.sendRequest('dataSend', 'open', {}, callback)

      expect(() => fakeTime.advance(10001)).not.toThrow()
      expect(callback).toHaveBeenCalledTimes(1)
    })

    it('should answer a waiting request once, and at once, when the socket closes', () => {
      const session = identifiedSession()
      // @ts-expect-error: the session was set up without the tcp server, which is closed with its last connection
      session.server.tcpServer = {
        close: vi.fn(),
      }
      const callback = vi.fn()
      session.connection.sendRequest('dataSend', 'open', {}, callback)

      session.socket.emit('close')

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toBeInstanceOf(Error)
      fakeTime.advance(11000)
      expect(callback).toHaveBeenCalledTimes(1)
      expect(fakeTime.pending).toBe(0)
    })

    it('should stop waiting for the hello message when the socket closes', () => {
      const session = setupSession()
      expect(fakeTime.pending).toBeGreaterThan(0)

      session.socket.emit('close')

      expect(fakeTime.pending).toBe(0)
    })

    it('should only throw, and not time out later, for a request on a closing connection', () => {
      const session = identifiedSession()
      session.connection.close()
      const callback = vi.fn()

      expect(() => session.connection.sendRequest('dataSend', 'open', {}, callback)).toThrow('closing/closed socket')
      fakeTime.advance(11000)

      expect(callback).not.toHaveBeenCalled()
      // @ts-expect-error: private property access
      expect(Object.keys(session.connection.responseHandlers)).toHaveLength(0)
      // @ts-expect-error: private property access
      expect(Object.keys(session.connection.responseTimers)).toHaveLength(0)
    })

    it('should only throw, and not time out later, for a request which is too large to send', () => {
      const session = identifiedSession()
      const callback = vi.fn()

      expect(() => session.connection.sendRequest('dataSend', 'open', {
        data: Buffer.alloc(0x100000),
      }, callback))
        .toThrow('larger than the maximum')
      fakeTime.advance(11000)

      expect(callback).not.toHaveBeenCalled()
      expect(session.socket.end).not.toHaveBeenCalled() // the timeout would have closed the connection
    })
  })

  describe('messages of an unexpected shape', () => {
    function sessionWithHandlers() {
      const session = setupSession()
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'control', request: 'hello', id: 1 })))

      const eventHandler = vi.fn()
      const requestHandler = vi.fn()
      session.connection.addProtocolHandler('test', {
        eventHandler: { topic: eventHandler },
        requestHandler: { topic: requestHandler },
      })

      return { session, eventHandler, requestHandler }
    }

    for (const [kind, body] of [
      ['null', null],
      ['a number', 5],
      ['a string', 'text'],
      [
        'a list',
        [1],
      ],
      [
        'data',
        Buffer.from([1]),
      ],
    ]) {
      it(`should drop a message whose body is ${kind} and not a dictionary`, () => {
        const { session, eventHandler, requestHandler } = sessionWithHandlers()

        expect(() => {
          session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', event: 'topic' }, body)))
          session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', request: 'topic', id: 2 }, body)))
        }).not.toThrow()

        expect(eventHandler).not.toHaveBeenCalled()
        expect(requestHandler).not.toHaveBeenCalled()
        // the hello response and the request's answer: the request still carries an id, so it is answered with a payload error, and the event is not
        expect(session.socket.write).toHaveBeenCalledTimes(2)
        expect(sentFrame(session, 1).header).toEqual({
          protocol: 'test',
          response: 'topic',
          id: 2,
          status: HDSStatus.PAYLOAD_ERROR,
        })
        expect(session.socket.end).not.toHaveBeenCalled()

        // the connection still works
        session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', event: 'topic' }, { value: 1 })))
        session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', request: 'topic', id: 3 }, { value: 2 })))
        expect(eventHandler).toHaveBeenCalledExactlyOnceWith({ value: 1 })
        expect(requestHandler).toHaveBeenCalledExactlyOnceWith(3, { value: 2 })
      })
    }

    it('should answer a request whose body does not decode with a payload error, and drop an event whose body does not decode', () => {
      const { session, eventHandler, requestHandler } = sessionWithHandlers()
      // An empty dictionary is written as its one tag byte, and a zero tag in its place does not decode.
      const undecodable = (header: Record<string, unknown>): Buffer => Buffer.concat([
        messagePayload(header).subarray(0, -1),
        Buffer.from([0x00]),
      ])

      session.socket.emit('data', encryptedFrame(session, undecodable({ protocol: 'test', event: 'topic' })))
      session.socket.emit('data', encryptedFrame(session, undecodable({ protocol: 'test', request: 'topic', id: 2 })))

      expect(eventHandler).not.toHaveBeenCalled()
      expect(requestHandler).not.toHaveBeenCalled()
      expect(session.socket.write).toHaveBeenCalledTimes(2) // the hello response and the request's answer
      expect(sentFrame(session, 1).header).toEqual({
        protocol: 'test',
        response: 'topic',
        id: 2,
        status: HDSStatus.PAYLOAD_ERROR,
      })
      expect(session.socket.end).not.toHaveBeenCalled()
    })

    it('should close a connection whose first frame names the hello with a body that is not a dictionary, answering nothing', () => {
      const session = setupSession()

      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'control', request: 'hello', id: 1 }, 5)))

      expect(session.socket.end).toHaveBeenCalledTimes(1)
      expect(session.socket.write).not.toHaveBeenCalled()
    })

    for (const [what, header, answers] of [
      [
        'a protocol which is not a string',
        { protocol: 5, event: 'topic' },
        [],
      ],
      [
        'an event name which is not a string',
        { protocol: 'test', event: 5 },
        [],
      ],
      [
        'a request name which is not a string',
        { protocol: 'test', request: 5, id: 2 },
        // The request still carries an id, so it is answered with a header error that echoes its header as it came.
        [
          {
            protocol: 'test',
            response: 5,
            id: 2,
            status: HDSStatus.HEADER_ERROR,
          },
        ],
      ],
      [
        'a request id which is not a number',
        { protocol: 'test', request: 'topic', id: 'two' },
        [],
      ],
      [
        'a request without an id',
        { protocol: 'test', request: 'topic' },
        [],
      ],
    ] as const) {
      it(`should drop a message with ${what}`, () => {
        const { session, eventHandler, requestHandler } = sessionWithHandlers()
        const globalHandler = vi.fn()
        session.connection.on('handle-message-globally', globalHandler)

        expect(() => session.socket.emit('data', encryptedFrame(session, messagePayload(header)))).not.toThrow()

        expect(eventHandler).not.toHaveBeenCalled()
        expect(requestHandler).not.toHaveBeenCalled()
        expect(globalHandler).not.toHaveBeenCalled()
        expect(session.socket.end).not.toHaveBeenCalled()
        // every write after the hello response is an answer to the dropped message
        expect(session.socket.write.mock.calls.slice(1).map((_call, index) => sentFrame(session, index + 1).header)).toEqual(answers)
      })
    }

    it('should keep waiting when a response has a status which is not a number', () => {
      const { session } = sessionWithHandlers()
      const callback = vi.fn()
      session.connection.sendRequest('test', 'topic', {}, callback)
      // @ts-expect-error: private property access
      const id = Number(Object.keys(session.connection.responseHandlers)[0])

      session.socket.emit('data', encryptedFrame(session, messagePayload({
        protocol: 'test',
        response: 'topic',
        id,
        status: 'zero',
      })))
      expect(callback).not.toHaveBeenCalled()

      session.socket.emit('data', encryptedFrame(session, messagePayload({
        protocol: 'test',
        response: 'topic',
        id,
        status: 0,
      }, { value: 1 })))
      expect(callback).toHaveBeenCalledExactlyOnceWith(undefined, 0, { value: 1 })
    })
  })

  describe('unhandled requests', () => {
    for (const [where, protocol] of [
      ['an unknown protocol', 'unknownProtocol'],
      ['a known protocol', 'control'],
    ]) {
      it(`should answer a request with an unknown topic on ${where}`, () => {
        const session = identifiedSession()

        session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol, request: 'unknownTopic', id: 7 })))

        expect(session.socket.write).toHaveBeenCalledTimes(2) // hello response + our answer
        expect(sentFrame(session, 1).header).toEqual({
          protocol,
          response: 'unknownTopic',
          id: 7,
          status: HDSStatus.MISSING_PROTOCOL,
        })
      })
    }

    for (const [protocol, topic] of [
      ['control', 'toString'],
      ['control', 'constructor'],
      ['toString', 'hello'],
      ['__proto__', 'hello'],
    ]) {
      it(`should answer the request ${protocol}/${topic}, named like an inherited property, as unhandled`, () => {
        const session = identifiedSession()

        session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol, request: topic, id: 7 })))

        expect(session.socket.write).toHaveBeenCalledTimes(2) // hello response + our answer
        expect(sentFrame(session, 1).header).toMatchObject({
          response: topic,
          id: 7,
          status: HDSStatus.MISSING_PROTOCOL,
        })
      })
    }

    it('should call a global request handler of the protocol toString for a request of that protocol, writing nothing beyond the hello\'s answer', () => {
      const session = identifiedSession()
      const handler = vi.fn()

      session.server.onRequestMessage('toString', 'hello', handler)
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'toString', request: 'hello', id: 7 })))

      expect(handler).toHaveBeenCalledExactlyOnceWith(session.connection, 7, {})
      expect(session.socket.write).toHaveBeenCalledTimes(1) // only the hello response
    })

    it('should not answer an unhandled event or a request without an id', () => {
      const session = identifiedSession()

      expect(() => {
        session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'unknownProtocol', event: 'unknownTopic' })))
        session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'unknownProtocol', request: 'unknownTopic' })))
      }).not.toThrow()

      expect(session.socket.write).toHaveBeenCalledTimes(1) // only the hello response
    })
  })

  describe('requests', () => {
    it('should hand a response to its request\'s handler once and clear the request\'s timer', () => {
      const session = identifiedSession()
      const handler = vi.fn<ResponseHandler>()

      session.connection.sendRequest('test', 'ping', { value: 1 }, handler)

      const { header } = sentFrame(session, 1)
      const response = messagePayload({
        protocol: 'test',
        response: 'ping',
        id: header.id,
        status: HDSStatus.SUCCESS,
      }, { value: 2 })

      session.socket.emit('data', encryptedFrame(session, response))
      session.socket.emit('data', encryptedFrame(session, response))

      expect(header).toMatchObject({ protocol: 'test', request: 'ping' })
      expect(handler).toHaveBeenCalledExactlyOnceWith(undefined, HDSStatus.SUCCESS, { value: 2 })
      expect(fakeTime.pending).toBe(0)
    })

    it('should end the socket at a request unanswered for 10 seconds and tell its handler of the timeout', () => {
      const session = identifiedSession()
      const handler = vi.fn<ResponseHandler>()

      session.connection.sendRequest('test', 'ping', {}, handler)

      fakeTime.advance(9999)
      expect(session.socket.end).not.toHaveBeenCalled()
      expect(handler).not.toHaveBeenCalled()

      fakeTime.advance(1)
      expect(session.socket.end).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledExactlyOnceWith(new Error('timeout'), undefined, {})
    })

    it('should hand a request waiting at its socket\'s close the closed socket error, with no status and an empty message', async () => {
      const client = await DataStreamClient.connect(new DataStreamManagement())
      const handler = vi.fn<ResponseHandler>()

      client.connection.sendRequest('test', 'ping', {}, handler)
      client.closeSocket()

      expect(handler).toHaveBeenCalledExactlyOnceWith(new HDSConnectionError('The connection was closed', HDSConnectionErrorType.CLOSED_SOCKET), undefined, {})
      expect(handler.mock.calls[0][0]).toHaveProperty('type', HDSConnectionErrorType.CLOSED_SOCKET)
    })
  })

  describe('the HAP connection', () => {
    it('should end the socket when its HAP connection closes, and drop its listener and its listener allowance once the socket closes', async () => {
      const hapConnection = verifiedConnection()
      const listeners = hapConnection.listenerCount(HAPConnectionEvent.CLOSED)
      const maxListeners = hapConnection.getMaxListeners()
      const client = await DataStreamClient.connect(new DataStreamManagement(), hapConnection)

      // After a connect through the management the HAP connection carries one close listener and one listener allowance for each holder: the data stream
      // connection, and the answer Setup Data Stream Transport holds for its writer, which the HAP connection's close releases.
      expect(hapConnection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(listeners + 2)
      expect(hapConnection.getMaxListeners()).toBe(maxListeners + 2)

      hapConnection.emit(HAPConnectionEvent.CLOSED)
      expect(client.socket.end).toHaveBeenCalledTimes(1)

      client.closeSocket()
      expect(hapConnection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(listeners)
      expect(hapConnection.getMaxListeners()).toBe(maxListeners)
    })
  })

  describe('listeners of a connection\'s own events', () => {
    it('should call every later closed listener and release the connection when a listener of its closed event throws', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { connection, socket } = identifiedSession()
      const later = vi.fn()

      connection.on('closed', () => {
        throw new Error('The listener failed.')
      })
      connection.on('closed', later)

      expect(() => socket.emit('close')).not.toThrow()
      expect(later).toHaveBeenCalledOnce()
      expect((connection as any).stack.disposed).toBe(true)
      expect(connection.listenerCount('closed')).toBe(0)
      expect(error.mock.calls.map(([line]) => String(line).split('\n')[0])).toEqual([
        'A listener of the data stream connection\'s closed event failed: Error: The listener failed.',
      ])
    })

    it('should answer a request no handler takes once, and a hello, when a listener of the connection\'s handle-message-globally or identification event throws', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const session = identifiedSession()

      // The server's own listener, added when the connection was accepted, answers the request before the throwing listener runs.
      session.connection.on('handle-message-globally', () => {
        throw new Error('The listener failed.')
      })

      const request = encryptedFrame(session, messagePayload({ protocol: 'unknownProtocol', request: 'unknownTopic', id: 7 }))

      expect(() => session.socket.emit('data', request)).not.toThrow()
      expect(session.socket.write).toHaveBeenCalledTimes(2)
      expect(sentFrame(session, 1).header).toEqual({
        protocol: 'unknownProtocol',
        response: 'unknownTopic',
        id: 7,
        status: HDSStatus.MISSING_PROTOCOL,
      })
      expect((session.connection as any).unansweredRequests.has(7)).toBe(false)

      // A fresh connection whose identification listener throws after the server's own identified it.
      const fresh = setupSession()
      fresh.connection.on('identification', () => {
        throw new Error('The listener failed.')
      })

      expect(() => fresh.socket.emit('data', encryptedFrame(fresh, messagePayload({ protocol: 'control', request: 'hello', id: 1 })))).not.toThrow()
      expect(fresh.socket.write).toHaveBeenCalledTimes(1)
      expect(sentFrame(fresh, 0).header).toEqual({
        protocol: 'control',
        response: 'hello',
        id: 1,
        status: HDSStatus.SUCCESS,
      })
      expect(error.mock.calls.map(([line]) => String(line).split('\n')[0])).toEqual([
        'A listener of the data stream connection\'s handle-message-globally event failed: Error: The listener failed.',
        'A listener of the data stream connection\'s identification event failed: Error: The listener failed.',
      ])
    })
  })

  describe('dispatch', () => {
    it('should answer a request once with an unexpected failure when its global handler throws', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const session = identifiedSession()

      session.server.onRequestMessage('test', 'fail', () => {
        throw new Error('The handler failed.')
      })
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', request: 'fail', id: 7 })))

      expect(session.socket.write).toHaveBeenCalledTimes(2) // the hello response and the answer
      expect(sentFrame(session, 1)).toEqual({
        header: {
          protocol: 'test',
          response: 'fail',
          id: 7,
          status: HDSStatus.PROTOCOL_SPECIFIC_ERROR,
        },
        message: { status: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE },
      })
      expect(error).toHaveBeenCalledOnce()
    })

    it('should answer a request once with an unexpected failure when its connection-level handler throws', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const session = identifiedSession()

      session.connection.addProtocolHandler('test', {
        requestHandler: {
          fail: () => {
            throw new Error('The handler failed.')
          },
        },
      })
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', request: 'fail', id: 7 })))

      expect(session.socket.write).toHaveBeenCalledTimes(2) // the hello response and the answer
      expect(sentFrame(session, 1)).toEqual({
        header: {
          protocol: 'test',
          response: 'fail',
          id: 7,
          status: HDSStatus.PROTOCOL_SPECIFIC_ERROR,
        },
        message: { status: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE },
      })
      expect(error).toHaveBeenCalledOnce()
    })

    it('should answer a request once, with its handler\'s own answer, when a global or a connection-level handler answers and then throws', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const session = identifiedSession()

      session.server.onRequestMessage('test', 'global', (connection, id) => {
        connection.sendResponse('test', 'global', id)
        throw new Error('The handler failed after it answered.')
      })
      session.connection.addProtocolHandler('local', {
        requestHandler: {
          own: (id) => {
            session.connection.sendResponse('local', 'own', id)
            throw new Error('The handler failed after it answered.')
          },
        },
      })
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', request: 'global', id: 7 })))
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'local', request: 'own', id: 8 })))

      expect(session.socket.write).toHaveBeenCalledTimes(3) // the hello response and each handler's own answer
      expect(sentFrame(session, 1).header).toEqual({
        protocol: 'test',
        response: 'global',
        id: 7,
        status: HDSStatus.SUCCESS,
      })
      expect(sentFrame(session, 2).header).toEqual({
        protocol: 'local',
        response: 'own',
        id: 8,
        status: HDSStatus.SUCCESS,
      })
      expect(error).toHaveBeenCalledTimes(2)
    })

    it('should answer a request once with an unexpected failure when the promise its global handler returns rejects before any answer', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const session = identifiedSession()

      session.server.onRequestMessage('test', 'fail', async () => {
        await Promise.resolve()
        throw new Error('The handler rejected.')
      })
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', request: 'fail', id: 7 })))
      await fakeTime.advanceAsync(0)

      expect(session.socket.write).toHaveBeenCalledTimes(2) // the hello response and the answer
      expect(sentFrame(session, 1)).toEqual({
        header: {
          protocol: 'test',
          response: 'fail',
          id: 7,
          status: HDSStatus.PROTOCOL_SPECIFIC_ERROR,
        },
        message: { status: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE },
      })
      expect(error).toHaveBeenCalledOnce()
    })

    it('should answer a request once with an unexpected failure when the promise its connection-level handler returns rejects before any answer', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const session = identifiedSession()

      session.connection.addProtocolHandler('test', {
        requestHandler: {
          fail: async () => {
            await Promise.resolve()
            throw new Error('The handler rejected.')
          },
        },
      })
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', request: 'fail', id: 7 })))
      await fakeTime.advanceAsync(0)

      expect(session.socket.write).toHaveBeenCalledTimes(2) // the hello response and the answer
      expect(sentFrame(session, 1)).toEqual({
        header: {
          protocol: 'test',
          response: 'fail',
          id: 7,
          status: HDSStatus.PROTOCOL_SPECIFIC_ERROR,
        },
        message: { status: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE },
      })
      expect(error).toHaveBeenCalledOnce()
    })

    it('should answer a request once, with its handler\'s own answer, when a global or a connection-level handler\'s promise rejects after it answered', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const session = identifiedSession()

      session.server.onRequestMessage('test', 'global', async (connection, id) => {
        connection.sendResponse('test', 'global', id)
        await Promise.resolve()
        throw new Error('The handler rejected after it answered.')
      })
      session.connection.addProtocolHandler('local', {
        requestHandler: {
          own: async (id) => {
            session.connection.sendResponse('local', 'own', id)
            await Promise.resolve()
            throw new Error('The handler rejected after it answered.')
          },
        },
      })
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', request: 'global', id: 7 })))
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'local', request: 'own', id: 8 })))
      await fakeTime.advanceAsync(0)

      expect(session.socket.write).toHaveBeenCalledTimes(3) // the hello response and each handler's own answer
      expect(sentFrame(session, 1).header).toEqual({
        protocol: 'test',
        response: 'global',
        id: 7,
        status: HDSStatus.SUCCESS,
      })
      expect(sentFrame(session, 2).header).toEqual({
        protocol: 'local',
        response: 'own',
        id: 8,
        status: HDSStatus.SUCCESS,
      })
      expect(error).toHaveBeenCalledTimes(2)
    })

    it('should answer a request with the answer of a later global handler alone when an earlier one throws before it', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const session = identifiedSession()

      session.server.onRequestMessage('test', 'pair', () => {
        throw new Error('The first handler failed.')
      })
      session.server.onRequestMessage('test', 'pair', (connection, id) => {
        connection.sendResponse('test', 'pair', id)
      })
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', request: 'pair', id: 7 })))

      expect(session.socket.write).toHaveBeenCalledTimes(2) // the hello response and the second handler's answer
      expect(sentFrame(session, 1).header).toEqual({
        protocol: 'test',
        response: 'pair',
        id: 7,
        status: HDSStatus.SUCCESS,
      })
      expect(error).toHaveBeenCalledOnce()
    })

    it('should keep the first protocol handler when a second is added for its protocol', () => {
      const session = identifiedSession()
      const first = {
        eventHandler: {
          tick: vi.fn(),
        },
      }
      const second = {
        eventHandler: {
          tick: vi.fn(),
        },
      }

      expect(session.connection.addProtocolHandler('test', first)).toBe(true)
      expect(session.connection.addProtocolHandler('test', second)).toBe(false)

      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', event: 'tick' }, { value: 1 })))
      expect(first.eventHandler.tick).toHaveBeenCalledExactlyOnceWith({ value: 1 })
      expect(second.eventHandler.tick).not.toHaveBeenCalled()
    })

    for (const protocol of ['toString', '__proto__']) {
      it(`should register a protocol handler for the protocol ${protocol}, send it the protocol's events and remove it`, () => {
        const session = identifiedSession()
        const handler = {
          eventHandler: {
            tick: vi.fn(),
          },
        }
        const globalTick = vi.fn()

        session.server.onEventMessage(protocol, 'tick', globalTick)

        expect(session.connection.addProtocolHandler(protocol, handler)).toBe(true)
        session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol, event: 'tick' }, { value: 1 })))
        expect(handler.eventHandler.tick).toHaveBeenCalledExactlyOnceWith({ value: 1 })
        expect(globalTick).not.toHaveBeenCalled()

        session.connection.removeProtocolHandler(protocol, handler)
        session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol, event: 'tick' }, { value: 2 })))
        expect(handler.eventHandler.tick).toHaveBeenCalledTimes(1)
        expect(globalTick).toHaveBeenCalledExactlyOnceWith(session.connection, { value: 2 })
      })
    }

    it('should send a protocol\'s messages to its connection handler alone, refusing a request it cannot take, and to the global handlers once removed', async () => {
      const management = new DataStreamManagement()
      const handler = {
        eventHandler: {
          [Topics.DATA]: vi.fn(),
        },
      }
      const whoami = vi.fn((connection: DataStreamConnection) => {
        connection.addProtocolHandler(Protocols.DATA_SEND, handler)
      })
      const globalData = vi.fn()
      const globalOpen = vi.fn()
      const closed = vi.fn()

      management.onEventMessage(Protocols.TARGET_CONTROL, Topics.WHOAMI, whoami)
      management.onEventMessage(Protocols.DATA_SEND, Topics.DATA, globalData)
      management.onRequestMessage(Protocols.DATA_SEND, Topics.OPEN, globalOpen)
      management.onServerEvent(DataStreamServerEvent.CONNECTION_CLOSED, closed)

      const client = await DataStreamClient.connect(management)

      client.event(Protocols.TARGET_CONTROL, Topics.WHOAMI, { identifier: 1 })
      client.event(Protocols.DATA_SEND, Topics.DATA, { streamId: 1 })

      const refused = client.request(Protocols.DATA_SEND, Topics.OPEN, { streamId: 1 })

      expect(whoami).toHaveBeenCalledExactlyOnceWith(client.connection, { identifier: 1 })
      expect(handler.eventHandler[Topics.DATA]).toHaveBeenCalledExactlyOnceWith({ streamId: 1 })
      expect(client.answerTo(refused)?.header).toEqual({
        protocol: Protocols.DATA_SEND,
        response: Topics.OPEN,
        id: refused,
        status: HDSStatus.MISSING_PROTOCOL,
      })
      expect(globalData).not.toHaveBeenCalled()
      expect(globalOpen).not.toHaveBeenCalled()

      client.connection.removeProtocolHandler(Protocols.DATA_SEND, handler)
      client.event(Protocols.DATA_SEND, Topics.DATA, { streamId: 2 })

      const heard = client.request(Protocols.DATA_SEND, Topics.OPEN, { streamId: 2 })

      expect(globalData).toHaveBeenCalledExactlyOnceWith(client.connection, { streamId: 2 })
      expect(globalOpen).toHaveBeenCalledExactlyOnceWith(client.connection, heard, { streamId: 2 })

      client.closeSocket()
      expect(closed).toHaveBeenCalledExactlyOnceWith(client.connection)
    })

    it('should call the next global handler of a request when the first throws, and log that throw and a global event handler\'s rejection', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const session = identifiedSession()
      const second = vi.fn()

      session.server.onRequestMessage('test', 'fail', () => {
        throw new Error('The handler failed.')
      })
      session.server.onRequestMessage('test', 'fail', second)
      session.server.onEventMessage('test', 'tick', async () => {
        throw new Error('The handler rejected.')
      })

      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', request: 'fail', id: 7 })))
      expect(second).toHaveBeenCalledExactlyOnceWith(session.connection, 7, {})

      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', event: 'tick' })))
      await Promise.resolve()
      await Promise.resolve()

      expect(error.mock.calls.map(([line]) => String(line).split('\n')[0])).toEqual([
        'A handler of the data stream\'s test fail request failed: Error: The handler failed.',
        'A handler of the data stream\'s test tick event failed: Error: The handler rejected.',
      ])
    })

    it('should log the rejection of a connection-level event handler and of a response handler', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const session = identifiedSession()

      session.connection.addProtocolHandler('test', {
        eventHandler: {
          tick: async () => {
            throw new Error('The event handler rejected.')
          },
        },
      })
      session.connection.sendRequest('test', 'ping', {}, async () => {
        throw new Error('The response handler rejected.')
      })
      const { header } = sentFrame(session, 1)

      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'test', event: 'tick' })))
      session.socket.emit('data', encryptedFrame(session, messagePayload({
        protocol: 'test',
        response: 'ping',
        id: header.id,
        status: HDSStatus.SUCCESS,
      })))
      await Promise.resolve()
      await Promise.resolve()

      expect(error.mock.calls.map(([line]) => String(line).split('\n')[0])).toEqual([
        'A handler of the data stream\'s test tick event failed: Error: The event handler rejected.',
        'A response handler of a data stream request failed: Error: The response handler rejected.',
      ])
    })

    it('should not call a global handler of the protocol p-e-q and the event r for the event q-e-r of the protocol p', () => {
      const session = identifiedSession()
      const handler = vi.fn()

      session.server.onEventMessage('p-e-q', 'r', handler)
      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'p', event: 'q-e-r' })))
      expect(handler).not.toHaveBeenCalled()

      session.socket.emit('data', encryptedFrame(session, messagePayload({ protocol: 'p-e-q', event: 'r' })))
      expect(handler).toHaveBeenCalledExactlyOnceWith(session.connection, {})
    })
  })
})
