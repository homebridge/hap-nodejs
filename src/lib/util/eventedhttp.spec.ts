import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import os from 'node:os'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { callArguments } from '../../test-utils/callArguments.js'
import { fakeTime } from '../../test-utils/clock/fakeTime.js'
import { captureDebug } from '../../test-utils/engineDebug.js'
import { HAPHTTPClient } from '../../test-utils/HAPHTTPClient.js'
import { hasIPv6Loopback } from '../../test-utils/publishOnLoopback.js'
import { waitFor } from '../../test-utils/runner/waitFor.js'
import { detectLoopback } from '../../test-utils/shims/netUtils.js'
import { HAPHTTPCode } from '../HAPServer.js'
import { EventedHTTPServer, EventedHTTPServerEvent, HAPConnection, HAPConnectionEvent, HAPConnectionState } from './eventedhttp.js'
import { awaitEventOnce, PromiseTimeout } from './promise-utils.js'

describe('eventedhttp', () => {
  let clients: HAPHTTPClient[]
  let server: EventedHTTPServer

  const defaultRequestHandler = (_connection: any, _request: any, response: ServerResponse) => {
    response.writeHead(HAPHTTPCode.OK, { 'Content-Type': 'plain/text' })
    response.end('Hello World', 'ascii')
  }

  // Creates a connected client and registers it for teardown. One client instance owns one TCP connection, which is
  // exactly one server-side HAPConnection.
  const connectClient = async (): Promise<HAPHTTPClient> => {
    const { address, port } = server.address()
    const client = new HAPHTTPClient(address, port)
    await client.connect()
    clients.push(client)
    return client
  }

  beforeEach(async () => {
    clients = []

    server = new EventedHTTPServer()
    // @ts-expect-error: private access
    server.tcpServer.unref()

    // The server listens on the loopback address alone. The system can hand a listen on every address a port another program holds on the loopback address,
    // and a client then reaches that program. It is IPv6's address wherever the machine has IPv6, because the rows then notice a fault in how the library
    // reads a connection's IPv6 address, and it stands as a number, because `localhost` names 127.0.0.1 alone on some machines.
    server.listen(0, hasIPv6Loopback()
      ? '::1'
      : '127.0.0.1')
    await awaitEventOnce(server, EventedHTTPServerEvent.LISTENING)
  })

  afterEach(() => {
    for (const client of clients) {
      client.destroy()
    }
    server.stop()
    server.destroy()
  })

  it('simple http request', async () => {
    const connectionOpened: Promise<HAPConnection> = awaitEventOnce(server, EventedHTTPServerEvent.CONNECTION_OPENED)
    const connectionClosed: Promise<HAPConnection> = awaitEventOnce(server, EventedHTTPServerEvent.CONNECTION_CLOSED)

    server.on(EventedHTTPServerEvent.REQUEST, (_connection, request, response) => {
      assert.equal(request.method, 'GET')
      assert.ok(request.url!.endsWith('/test?query=true'))
      response.writeHead(HAPHTTPCode.OK, { 'Content-Type': 'plain/text' })
      response.end('Hello World', 'ascii')
    })

    const client = await connectClient()
    const result = await client.writeHTTPRequest('GET', '/test?query=true')
    assert.equal(result.statusCode, HAPHTTPCode.OK)
    assert.deepEqual(result.body.toString(), 'Hello World')
    const connection = await connectionOpened

    // we simulate the connection getting authenticated (e.g. through pair-verify)
    const username = 'XX:XX:XX:XX:XX'
    const authenticatedEvent: Promise<string> = awaitEventOnce(connection, HAPConnectionEvent.AUTHENTICATED)
    connection.connectionAuthenticated(username)
    assert.equal(await authenticatedEvent, username)

    assert.equal(connection.getLocalAddress('ipv4'), '127.0.0.1')
    assert.equal(connection.getLocalAddress('ipv6'), '::1')

    client.destroy() // disconnect HAPConnection

    await connectionClosed
  })

  it('ensure connection handling respects nature of unpair', async () => {
    // evented http server records the username of every authenticated HAPConnection.
    // For the same Apple ID (username) there might be multiple connections (iDevices, hubs, etc).
    // Once an unpair request happens, all other connections need to be torn down while the connection
    // that made the request must persist till the response is sent out!

    const username = 'XX:XX:XX:XX:XX:XX'

    // OPEN CONNECTIONS
    server.once(EventedHTTPServerEvent.REQUEST, defaultRequestHandler)
    const connectionOpened0: Promise<HAPConnection> = awaitEventOnce(server, EventedHTTPServerEvent.CONNECTION_OPENED)
    const client0 = await connectClient()
    const connection0 = await connectionOpened0
    const result0 = await client0.writeHTTPRequest('GET', '/')
    assert.equal(result0.statusCode, HAPHTTPCode.OK)
    assert.deepEqual(result0.body.toString(), 'Hello World')

    server.once(EventedHTTPServerEvent.REQUEST, defaultRequestHandler)
    const connectionOpened1: Promise<HAPConnection> = awaitEventOnce(server, EventedHTTPServerEvent.CONNECTION_OPENED)
    const client1 = await connectClient()
    const connection1 = await connectionOpened1
    const result1 = await client1.writeHTTPRequest('GET', '/')
    assert.equal(result1.statusCode, HAPHTTPCode.OK)
    assert.deepEqual(result1.body.toString(), 'Hello World')

    // AUTHENTICATE CONNECTIONS
    const authenticatedEvent0: Promise<string> = awaitEventOnce(connection0, HAPConnectionEvent.AUTHENTICATED)
    connection0.connectionAuthenticated(username)
    assert.equal(await authenticatedEvent0, username)

    const authenticatedEvent1: Promise<string> = awaitEventOnce(connection1, HAPConnectionEvent.AUTHENTICATED)
    connection1.connectionAuthenticated(username)
    assert.equal(await authenticatedEvent1, username)

    // we make a request that we don't answer yet!
    const queuedRequestPromise: Promise<[HAPConnection, IncomingMessage, ServerResponse]> = awaitEventOnce(server, EventedHTTPServerEvent.REQUEST)
    client0.write(client0.formatHTTPRequest('GET', '/')) // simulate a "unpair" request!
    const queuedResponse = (await queuedRequestPromise)[2]

    // do the unpair!!
    const connectionClosed: Promise<HAPConnection> = awaitEventOnce(server, EventedHTTPServerEvent.CONNECTION_CLOSED)
    EventedHTTPServer.destroyExistingConnectionsAfterUnpair(connection0, username)
    assert.equal(await connectionClosed, connection1)

    // the other connection's client side must observe the teardown, while the requesting connection stays open until
    // its response has been sent out
    await client1.waitForClose()
    assert.equal(client0.isClosed, false)

    // now finish the http request from above!
    defaultRequestHandler(undefined, undefined, queuedResponse!) // just reuse the request handler from above!
    const pendingResponse = await client0.readHTTPResponse()
    assert.equal(pendingResponse.statusCode, HAPHTTPCode.OK)
    assert.equal(pendingResponse.body.toString(), 'Hello World')

    // once the response is out the server tears the requesting connection down as well
    await client0.waitForClose()
  })

  it('event notifications', async () => {
    server.once(EventedHTTPServerEvent.REQUEST, defaultRequestHandler)

    const connectionOpened: Promise<HAPConnection> = awaitEventOnce(server, EventedHTTPServerEvent.CONNECTION_OPENED)
    const client = await connectClient()
    const connection = await connectionOpened

    const result = await client.writeHTTPRequest('GET', '/test?query=true')
    assert.equal(result.statusCode, HAPHTTPCode.OK)
    assert.deepEqual(result.body.toString(), 'Hello World')

    connection.enableEventNotifications(1, 1)
    // we implicitly test below that this event won't be delivered!
    connection.sendEvent(0, 0, 'string')

    assert.ok(connection.hasEventNotifications(1, 1))
    assert.ok(!connection.hasEventNotifications(0, 0))
    assert.deepEqual(connection.getRegisteredEvents(), new Set(['1.1']))

    connection.sendEvent(1, 1, 'Hello World!')
    connection.sendEvent(1, 1, 'Hello World!') // won't be sent (duplicate)
    connection.sendEvent(1, 1, 'Hello Mars!')
    connection.sendEvent(1, 1, 'Hello World!') // should send

    // Regular events are coalesced: nothing may be delivered before the coalescing window elapses. We wait a fraction of
    // that window - comfortably less than it, since a timer never fires early - and assert nothing has arrived yet.
    await PromiseTimeout(HAPConnection.EVENT_COALESCING_DELAY / 5)
    assert.equal(client.receiveBufferCount, 0)

    // Once the coalescing timer fires the batched events flush as a single notification. We await the actual arrival
    // rather than a fixed delay so the assertion holds regardless of how the runtime schedules the round-trip.
    await client.waitForData(1)
    assert.equal(client.receiveBufferCount, 1)
    assert.equal(client.popReceiveBuffer().toString(), 'EVENT/1.0 200 OK\r\n'
    + 'Content-Type: application/hap+json\r\n'
    + 'Content-Length: 143\r\n'
    + '\r\n'
    + '{"characteristics":['
    + '{"aid":1,"iid":1,"value":"Hello World!"}'
    + ',{"aid":1,"iid":1,"value":"Hello Mars!"},'
    + '{"aid":1,"iid":1,"value":"Hello World!"}'
    + ']}')

    server.broadcastEvent(1, 1, 'Hello Sun!', undefined, false)
    // An event flagged for immediate delivery flushes the currently queued events along with it. The wait is bounded well
    // below the coalescing window, so a regression to timer-based delivery fails loudly instead of passing late with the
    // same bytes.
    connection.sendEvent(1, 1, 'Hello Mars!', true)
    await client.waitForData(1, HAPConnection.EVENT_COALESCING_DELAY / 2)
    assert.equal(client.receiveBufferCount, 1)
    assert.equal(client.popReceiveBuffer().toString(), 'EVENT/1.0 200 OK\r\n'
    + 'Content-Type: application/hap+json\r\n'
    + 'Content-Length: 100\r\n'
    + '\r\n'
    + '{"characteristics":[{"aid":1,"iid":1,"value":"Hello Mars!"},{"aid":1,"iid":1,"value":"Hello Sun!"}]}')

    // The originating connection is excluded from its own broadcast, so it must receive nothing. Exclusion is decided
    // synchronously when the broadcast is dispatched, so a brief settle is enough to confirm non-delivery.
    server.broadcastEvent(1, 1, 'Hello Sun!', connection, true)
    await PromiseTimeout(HAPConnection.EVENT_COALESCING_DELAY / 5)
    assert.equal(client.receiveBufferCount, 0)

    // NOW we test event delivery when there is ongoing request
    const testEventDelivery = async (sendEvents: () => Promise<void>, assertResult: () => Promise<void>) => {
      const queuedRequestPromise: Promise<[HAPConnection, IncomingMessage, ServerResponse]> = awaitEventOnce(server, EventedHTTPServerEvent.REQUEST)
      // the request is deliberately left unanswered for now, so we write the raw bytes and defer reading the response
      client.write(client.formatHTTPRequest('GET', '/'))
      const queuedResponse: ServerResponse = (await queuedRequestPromise)[2]

      await sendEvents()

      defaultRequestHandler(undefined, undefined, queuedResponse!) // just reuse the request handler from above!

      // Each assertion awaits exactly the delivery it expects, so no fixed settle delay is needed here.
      await assertResult()
    }

    await testEventDelivery(
      async () => {
        // we expect both events to be delivered immediately as there is one which is required to be delivered immediately
        connection.sendEvent(1, 1, 'Hello World!', true)
        connection.sendEvent(1, 1, 'Hello Mars!')
      },
      async () => {
        // The immediate event forces the HTTP response and the EVENT message out together; they may share one TCP segment
        // or arrive as two, so we read until the EVENT marker is present rather than assuming a segment count. The read is
        // bounded well below the coalescing window so an event that wrongly arrives on the coalescing timer fails loudly.
        const received = await client.readUntil('EVENT/1.0', HAPConnection.EVENT_COALESCING_DELAY / 2)
        const event = received.substring(received.indexOf('EVENT')) // splicing away the http response!
        assert.equal(event, 'EVENT/1.0 200 OK\r\n'
        + 'Content-Type: application/hap+json\r\n'
        + 'Content-Length: 102\r\n'
        + '\r\n'
        + '{"characteristics":[{"aid":1,"iid":1,"value":"Hello Mars!"},{"aid":1,"iid":1,"value":"Hello World!"}]}')
      },
    )

    await testEventDelivery(
      async () => {
        connection.sendEvent(1, 1, 'Hello Mars!')
        connection.sendEvent(1, 1, 'Hello Sun!')
      },
      async () => {
        // These events are coalesced, so only the HTTP response returns with the request and it must not contain an EVENT.
        await client.waitForData(1)
        assert.ok(!client.popReceiveBuffer().toString().includes('EVENT'))

        // Nothing further may arrive before the coalescing window elapses - a flush-with-response regression lands here
        // regardless of whether the runtime coalesced it into the response segment or sent it as its own.
        await PromiseTimeout(HAPConnection.EVENT_COALESCING_DELAY / 5)
        assert.equal(client.receiveBufferCount, 0)

        // After the coalescing window the batched event is flushed as its own notification.
        await client.waitForData(1)
        assert.equal(client.popReceiveBuffer().toString(), 'EVENT/1.0 200 OK\r\n'
        + 'Content-Type: application/hap+json\r\n'
        + 'Content-Length: 100\r\n'
        + '\r\n'
        + '{"characteristics":[{"aid":1,"iid":1,"value":"Hello Sun!"},{"aid":1,"iid":1,"value":"Hello Mars!"}]}')
      },
    )

    await testEventDelivery(
      async () => {
        connection.sendEvent(1, 1, 'Hello Mars!')
        // Let the coalescing timer fire while the request is still open, exercising the path where queued events are
        // flushed together with the response instead of on their own timer.
        await PromiseTimeout(HAPConnection.EVENT_COALESCING_DELAY + 50)
      },
      async () => {
        // Response and coalesced event flush together and may or may not share a TCP segment, so read until the marker.
        const received = await client.readUntil('EVENT/1.0')
        const event = received.substring(received.indexOf('EVENT')) // splicing away the http response!
        assert.equal(event, 'EVENT/1.0 200 OK\r\n'
        + 'Content-Type: application/hap+json\r\n'
        + 'Content-Length: 61\r\n'
        + '\r\n'
        + '{"characteristics":[{"aid":1,"iid":1,"value":"Hello Mars!"}]}')
      },
    )
  })

  it('should show the characteristics of a notification in the order given in its debug line, though the notification sends them in reverse', async () => {
    server.once(EventedHTTPServerEvent.REQUEST, defaultRequestHandler)
    const connectionOpened: Promise<HAPConnection> = awaitEventOnce(server, EventedHTTPServerEvent.CONNECTION_OPENED)
    const client = await connectClient()
    const connection = await connectionOpened
    assert.equal((await client.writeHTTPRequest('GET', '/')).statusCode, HAPHTTPCode.OK)

    const lines = captureDebug('HAP-NodeJS:EventedHTTPServer:Connection')

    connection.enableEventNotifications(1, 1)
    connection.sendEvent(1, 1, 'Hello World!')
    connection.sendEvent(1, 1, 'Hello Mars!', true)

    assert.ok((await client.readUntil(']}')).includes('{"characteristics":[{"aid":1,"iid":1,"value":"Hello Mars!"},{"aid":1,"iid":1,"value":"Hello World!"}]}'))
    assert.deepEqual(lines, [
      `[${connection.remoteAddress}] Sending HAP event notifications [ { aid: 1, iid: 1, value: 'Hello World!' }, { aid: 1, iid: 1, value: 'Hello Mars!' } ]`,
    ])
  })

  // TODO test events not delivered while in a request!

  it('should not send an empty event notification when every queued event was unregistered', async () => {
    server.once(EventedHTTPServerEvent.REQUEST, defaultRequestHandler)
    const connectionOpened: Promise<HAPConnection> = awaitEventOnce(server, EventedHTTPServerEvent.CONNECTION_OPENED)
    const client = await connectClient()
    const connection = await connectionOpened
    assert.equal((await client.writeHTTPRequest('GET', '/')).statusCode, HAPHTTPCode.OK)

    connection.enableEventNotifications(1, 1)
    connection.sendEvent(1, 1, 'Hello World!')
    connection.disableEventNotifications(1, 1)

    await PromiseTimeout(HAPConnection.EVENT_COALESCING_DELAY + 50)
    assert.equal(client.receiveBufferCount, 0)
  })

  it('should not write an event into the middle of a response larger than 64 KiB', async () => {
    const body = 'x'.repeat(300_000)
    server.once(EventedHTTPServerEvent.REQUEST, (connection: HAPConnection, _request: IncomingMessage, response: ServerResponse) => {
      connection.enableEventNotifications(1, 1)
      // an event to be delivered immediately (like a ProgrammableSwitchEvent) arrives while the response is being produced
      connection.sendEvent(1, 1, 'Hello Mars!', true)
      response.writeHead(HAPHTTPCode.OK, { 'Content-Type': 'plain/text' })
      response.end(body)
    })

    const client = await connectClient()
    const response = await client.writeHTTPRequest('GET', '/accessories')
    assert.equal(response.statusCode, HAPHTTPCode.OK)
    assert.deepEqual(response.body.toString(), body)

    // the event follows once the whole response went out
    const received = await client.readUntil('EVENT/1.0')
    assert.ok(received.startsWith('EVENT/1.0 200 OK'))
  })

  describe('events and requests which do not come one at a time', () => {
    // a plain socket, to write bytes no well-behaved client would send
    function rawClient(): Promise<{ socket: net.Socket, received: () => string }> {
      return new Promise((resolve) => {
        const { address, port } = server.address()
        let data = ''
        const socket = net.connect(port, address, () => resolve({
          socket,
          received: () => data,
        }))
        socket.on('data', chunk => data += chunk.toString())
        socket.on('error', () => undefined)
      })
    }

    it('should still deliver events after stray bytes which are not a request', async () => {
      let connection: HAPConnection | undefined
      server.on(EventedHTTPServerEvent.REQUEST, (hapConnection: HAPConnection, request: IncomingMessage, response: ServerResponse) => {
        connection = hapConnection
        hapConnection.enableEventNotifications(1, 1)
        defaultRequestHandler(hapConnection, request, response)
      })
      const { socket, received } = await rawClient()
      try {
        socket.write('GET /a HTTP/1.1\r\nHost: test\r\n\r\n')
        await waitFor(() => assert.ok(received().includes('Hello World')))

        socket.write('\r\n') // the http parser skips an empty line: no request, so no response either
        await PromiseTimeout(50)
        connection!.sendEvent(1, 1, true, true)

        await waitFor(() => assert.ok(received().includes('EVENT/1.0 200 OK')), { timeout: 3000 })
      } finally {
        socket.destroy()
      }
    })

    it('should not write an event between two requests sent together and the second response', async () => {
      let connection: HAPConnection | undefined
      server.on(EventedHTTPServerEvent.REQUEST, (hapConnection: HAPConnection, request: IncomingMessage, response: ServerResponse) => {
        connection = hapConnection
        hapConnection.enableEventNotifications(1, 1)
        response.writeHead(HAPHTTPCode.OK, { 'Content-Type': 'plain/text' })
        if (request.url === '/a') {
          response.end('first')
        } else {
          setTimeout(() => response.end('second'), 300)
        }
      })
      const { socket, received } = await rawClient()
      try {
        socket.write('GET /a HTTP/1.1\r\nHost: test\r\n\r\nGET /b HTTP/1.1\r\nHost: test\r\n\r\n')
        await waitFor(() => assert.ok(received().includes('first')))
        connection!.sendEvent(1, 1, true, true)

        await waitFor(() => assert.ok(received().includes('EVENT/1.0 200 OK')), { timeout: 3000 })
        assert.ok(received().includes('second'))
        assert.ok(received().indexOf('second') < received().indexOf('EVENT/1.0'))
      } finally {
        socket.destroy()
      }
    })

    it('should not write an event between a request and its response when the event loop stalls', async () => {
      let connection: HAPConnection | undefined
      server.on(EventedHTTPServerEvent.REQUEST, (hapConnection: HAPConnection, request: IncomingMessage, response: ServerResponse) => {
        connection = hapConnection
        hapConnection.enableEventNotifications(1, 1)
        response.writeHead(HAPHTTPCode.OK, { 'Content-Type': 'plain/text' })
        response.end(request.url === '/a'
          ? 'first'
          : 'second')
      })
      const { socket, received } = await rawClient()
      try {
        socket.write('GET /a HTTP/1.1\r\nHost: test\r\n\r\n')
        await waitFor(() => assert.ok(received().includes('first')))

        // a busy plugin blocks the event loop for 600 ms right after the second request arrived
        // @ts-expect-error: private access
        const tcpSocket: net.Socket = connection!.tcpSocket
        tcpSocket.once('data', () => {
          connection!.sendEvent(1, 1, true, true) // queued, as a request is in progress
          const end = Date.now() + 600
          while (Date.now() < end) { /* busy */ }
        })
        socket.write('GET /b HTTP/1.1\r\nHost: test\r\n\r\n')

        await waitFor(() => assert.ok(received().includes('second')), { timeout: 3000 })
        await waitFor(() => assert.ok(received().includes('EVENT/1.0')), { timeout: 3000 })
        assert.ok(received().indexOf('second') < received().indexOf('EVENT/1.0'))
      } finally {
        socket.destroy()
      }
    })
  })

  describe('internal HTTP server', () => {
    // a local process connecting to the internal loopback port must not be able to send requests as this connection
    it('should reject a socket which is not the proxy socket', async () => {
      server.once(EventedHTTPServerEvent.REQUEST, defaultRequestHandler)
      const connectionOpened: Promise<HAPConnection> = awaitEventOnce(server, EventedHTTPServerEvent.CONNECTION_OPENED)
      const client = await connectClient()
      const connection = await connectionOpened
      assert.equal((await client.writeHTTPRequest('GET', '/')).statusCode, HAPHTTPCode.OK)

      const requestHandler = mock.fn(defaultRequestHandler)
      server.on(EventedHTTPServerEvent.REQUEST, requestHandler)

      // @ts-expect-error: private access
      const internalAddress = connection.internalHttpServer.address() as AddressInfo
      const foreignSocket = net.connect(internalAddress.port, internalAddress.address)
      foreignSocket.on('error', () => {})
      const received: Buffer[] = []
      foreignSocket.on('data', (data: Buffer) => received.push(data))
      const closed = new Promise<boolean>(resolve => foreignSocket.once('close', () => resolve(true)))
      foreignSocket.write('GET /accessories HTTP/1.1\r\nHost: localhost\r\n\r\n')
      const wasClosed = await Promise.race([
        closed,
        PromiseTimeout(1000).then(() => false),
      ])
      foreignSocket.destroy()

      assert.equal(wasClosed, true)
      assert.equal(requestHandler.mock.callCount(), 0)
      assert.equal(Buffer.concat(received).length, 0)

      // the real connection keeps working
      assert.equal((await client.writeHTTPRequest('GET', '/')).statusCode, HAPHTTPCode.OK)
      assert.equal(requestHandler.mock.callCount(), 1)
    })

    it('should reject a request from a socket which connected before the proxy socket was known', async () => {
      server.once(EventedHTTPServerEvent.REQUEST, defaultRequestHandler)
      const connectionOpened: Promise<HAPConnection> = awaitEventOnce(server, EventedHTTPServerEvent.CONNECTION_OPENED)
      const client = await connectClient()
      const connection = await connectionOpened
      assert.equal((await client.writeHTTPRequest('GET', '/')).statusCode, HAPHTTPCode.OK)

      const requestHandler = mock.fn()
      server.on(EventedHTTPServerEvent.REQUEST, requestHandler)

      // such a socket got past the connection check, so it is only caught once it sends a request
      const foreignSocket = {
        remoteAddress: '127.0.0.1',
        remotePort: 1,
        setNoDelay: mock.fn(),
        destroy: mock.fn(),
      }
      // @ts-expect-error: private access
      connection.handleHttpServerRequest({ socket: foreignSocket, url: '/accessories' }, {})

      assert.ok(foreignSocket.destroy.mock.callCount() > 0)
      assert.equal(requestHandler.mock.callCount(), 0)
    })

    it('should listen on the IPv4 loopback address when no loopback interface was detected', async () => {
      // the server asks for the address at each connection it opens
      detectLoopback(false)

      const freshServer = new EventedHTTPServer()
      try {
        freshServer.listen(0, '127.0.0.1')
        await awaitEventOnce(freshServer, EventedHTTPServerEvent.LISTENING)

        const connectionOpened: Promise<HAPConnection> = awaitEventOnce(freshServer, EventedHTTPServerEvent.CONNECTION_OPENED)
        const client = new HAPHTTPClient('127.0.0.1', freshServer.address().port)
        clients.push(client)
        await client.connect()
        const connection = await connectionOpened
        freshServer.once(EventedHTTPServerEvent.REQUEST, defaultRequestHandler)
        assert.equal((await client.writeHTTPRequest('GET', '/')).statusCode, HAPHTTPCode.OK)

        // without a detected loopback address, Node.js would otherwise listen on every interface
        // @ts-expect-error: private access
        assert.equal((connection.internalHttpServer.address() as AddressInfo).address, '127.0.0.1')
      } finally {
        freshServer.stop()
        freshServer.destroy()
        detectLoopback(true)
      }
    })
  })
})

describe('EventedHTTPServer', () => {
  describe('idle connection timeout', () => {
    it('should schedule the next check for the connection which becomes idle first', () => {
      fakeTime.install()
      const server = new EventedHTTPServer()
      try {
        // @ts-expect-error: private access
        server.tcpServer = { listening: true }
        const now = Date.now()
        const hour = 60 * 60 * 1000
        for (let i = 0; i < 16; i++) {
          // one connection is a minute away from the idle time, all others were just used
          // @ts-expect-error: private access
          server.connections.add({
            lastSocketOperation: i === 0
              ? now - hour + 60_000
              : now,
            close: mock.fn(),
          })
        }

        const setTimeoutSpy = mock.method(globalThis, 'setTimeout')
        // @ts-expect-error: private access
        server.scheduleNextConnectionIdleTimeout()
        assert.ok(callArguments(setTimeoutSpy).some(([callback, delay, ...rest]) => typeof callback === 'function' && delay === 60_000 && rest.length === 0))
        // @ts-expect-error: private access
        assert.equal(server.connectionIdleTimeout.hasRef(), false) // must not keep the process alive
      } finally {
        // @ts-expect-error: private access
        clearTimeout(server.connectionIdleTimeout)
        mock.reset()
        fakeTime.uninstall()
      }
    })
  })
})

describe('HAPConnection', () => {
  describe('listener registration debugging', () => {
    for (const method of ['off', 'removeListener'] as const) {
      it(`${method}() should report the listener count from before the removal`, () => {
        const connection = Object.create(HAPConnection.prototype) as HAPConnection
        EventEmitter.call(connection)
        const debugListenerRegistration = mock.method(connection as any, 'debugListenerRegistration', () => undefined)

        const listener = (): void => undefined
        connection.on(HAPConnectionEvent.CLOSED, listener)
        connection[method](HAPConnectionEvent.CLOSED, listener)

        assert.deepEqual(debugListenerRegistration.mock.calls.at(-1)?.arguments, [HAPConnectionEvent.CLOSED, false, 1])
      })
    }
  })

  describe('listener registration debugging when the debug namespace is disabled', () => {
    for (const method of [
      'on',
      'addListener',
      'off',
      'removeListener',
    ] as const) {
      it(`${method}() should not capture a stack trace`, () => {
        const connection = Object.create(HAPConnection.prototype) as HAPConnection
        EventEmitter.call(connection)

        // V8 calls this hook the first time the stack of an error is read
        const prepareStackTrace = Error.prepareStackTrace
        const prepare = mock.fn(() => '')
        Error.prepareStackTrace = prepare
        try {
          connection[method](HAPConnectionEvent.CLOSED, () => undefined)
        } finally {
          Error.prepareStackTrace = prepareStackTrace
        }

        assert.equal(prepare.mock.callCount(), 0)
      })
    }
  })

  describe('getLocalNetworkInterface', () => {
    it('should warn only once about a local address it cannot match to an interface', () => {
      // Node.js leaves out an interface that is up but has no link, like an unused docker0 bridge (#1131)
      const interfaces: ReturnType<typeof os.networkInterfaces> = {
        eth0: [
          {
            address: '192.168.1.5',
            netmask: '255.255.255.0',
            family: 'IPv4',
            mac: '00:00:00:00:00:00',
            internal: false,
            cidr: '192.168.1.5/24',
          },
        ],
      }
      const networkInterfaces = mock.method(os, 'networkInterfaces', () => interfaces)
      const log = mock.method(console, 'log', () => undefined)

      try {
        const socket = { localAddress: '::ffff:172.17.0.1', remoteAddress: '::ffff:192.168.1.5', remotePort: 51612 }
        for (let i = 0; i < 3; i++) {
          // @ts-expect-error: private access
          assert.deepEqual(HAPConnection.getLocalNetworkInterface(socket), 'eth0')
        }

        const warnings = callArguments(log).filter(([message]) => String(message).includes('unable to determine which interface'))
        assert.equal(warnings.length, 1)
      } finally {
        log.mock.restore()
        networkInterfaces.mock.restore()
      }
    })
  })

  it('disableStaleEventNotifications removes only the registrations of characteristics which do not exist anymore', () => {
    const registeredEvents = new Set(['2.9', '2.10', '12.9', '1.9'])
    const connection = { registeredEvents } as unknown as HAPConnection
    const exists = mock.fn((aid: number, iid: number) => !(aid === 2 && iid === 10) && aid !== 12)

    assert.deepEqual(HAPConnection.prototype.disableStaleEventNotifications.call(connection, exists), ['2.10', '12.9'])
    assert.deepEqual([...registeredEvents], ['2.9', '1.9'])
    assert.ok(callArguments(exists).some(given => isDeepStrictEqual(given, [2, 10])))
  })

  it('disableEventNotificationsForAccessory removes only the registrations of that accessory', () => {
    const registeredEvents = new Set(['2.9', '2.10', '12.9', '1.9'])
    const connection = { registeredEvents } as unknown as HAPConnection

    assert.deepEqual(HAPConnection.prototype.disableEventNotificationsForAccessory.call(connection, 2), [9, 10])
    assert.deepEqual([...registeredEvents], ['12.9', '1.9'])
  })

  for (const { alive, authenticated, state } of [
    { alive: true, authenticated: false, state: 'CONNECTING' as const },
    { alive: true, authenticated: false, state: 'FULLY_SET_UP' as const },
    { alive: true, authenticated: true, state: 'AUTHENTICATED' as const },
    { alive: false, authenticated: false, state: 'TO_BE_TEARED_DOWN' as const },
    { alive: false, authenticated: false, state: 'CLOSING' as const },
    { alive: false, authenticated: false, state: 'CLOSED' as const },
  ]) {
    it(`isAlive answers ${alive} and isAuthenticated ${authenticated} for a connection in the state ${state}`, () => {
      const connection = { state: HAPConnectionState[state] } as unknown as HAPConnection

      assert.deepEqual([
        HAPConnection.prototype.isAlive.call(connection),
        HAPConnection.prototype.isAuthenticated.call(connection),
      ], [alive, authenticated])
    })
  }
})
