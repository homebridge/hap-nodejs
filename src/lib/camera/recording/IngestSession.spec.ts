import type { ClientHttp2Session, SecureClientSessionOptions } from 'node:http2'
import type { AddressInfo, Socket } from 'node:net'

import type { IngestSessionOptions } from './IngestSession.js'

import { Buffer } from 'node:buffer'
import { createPrivateKey, X509Certificate } from 'node:crypto'
import { getEventListeners } from 'node:events'
import http2 from 'node:http2'
import net from 'node:net'
import process from 'node:process'
import { describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { expect, vi } from 'vitest'

import { INGEST_CERTIFICATES, MockIngestServer } from '../../../test-utils/MockIngestServer.js'
import { detachedReporter } from '../../../test-utils/reporterFixtures.js'
import { waitFor } from '../../../test-utils/runner/waitFor.js'
import { CMAFError } from '../capabilities/cameraBuffer.js'
import { IngestError, IngestSession } from './IngestSession.js'

const PLAYLIST = 'session_1/index.m3u8'
const PLAYLIST_TYPE = 'application/vnd.apple.mpegurl'
const SEGMENT_TYPE = 'video/iso.segment'
const BODY = Buffer.from('#EXTM3U\n#EXT-X-VERSION:7\n')
const USER_AGENT = 'HKSV/3.0 HAP-NodeJS-Test (HAP-NodeJS; Test Camera; 1.0.0)'

// Each option an ingest session refuses before it connects, by what is wrong with it.
const REFUSED_OPTIONS: Record<string, Partial<IngestSessionOptions>> = {
  'a URL that does not parse': { url: 'publishing point' },
  'a URL that is not https': { url: 'http://localhost/point/' },
  'a URL without a trailing slash': { url: 'https://localhost/point' },
  'a URL with a query': { url: 'https://localhost/point/?token=1' },
  'a URL with a fragment': { url: 'https://localhost/point/#token' },
  'a URL with credentials': { url: 'https://user:secret@localhost/point/' },
  'no server CA': { serverCAs: [] },
  'an empty user agent': { userAgent: '' },
  'a window of 0': { window: 0 },
  'a fractional window': { window: 1.5 },
  'a connect timeout of 0': { connectTimeout: 0 },
  'a negative response timeout': { responseTimeout: -1 },
}

function der(pem: string): Buffer {
  return new X509Certificate(pem).raw
}

function sessionOptions(url: string, overrides: Partial<IngestSessionOptions> = {}): IngestSessionOptions {
  return {
    clientCA: der(INGEST_CERTIFICATES.hubCA),
    clientCertificate: der(INGEST_CERTIFICATES.clientCertificate),
    privateKey: createPrivateKey(INGEST_CERTIFICATES.clientKey),
    reporter: detachedReporter(),
    serverCAs: [
      der(INGEST_CERTIFICATES.serverCA),
    ],
    url,
    userAgent: USER_AGENT,
    ...overrides,
  }
}

// The error a promise rejects with, which a row then reads field by field.
async function rejectionOf(pending: Promise<unknown>): Promise<unknown> {
  return pending.then(() => undefined, (error: unknown) => error)
}

// A TCP listener that accepts connections and never speaks: a TLS handshake against it waits forever.
async function silentListener(): Promise<AsyncDisposable & { port: number }> {
  const sockets = new Set<Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

  return {
    async [Symbol.asyncDispose]() {
      for (const socket of sockets) {
        socket.destroy()
      }

      await new Promise<void>(resolve => server.close(() => resolve()))
    },
    port: (server.address() as AddressInfo).port,
  }
}

// A loopback port nothing listens on: one the system handed out and that was closed again.
async function closedPort(): Promise<number> {
  const server = net.createServer()

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

  const { port } = server.address() as AddressInfo

  await new Promise<void>(resolve => server.close(() => resolve()))

  return port
}

describe('ingestSession', () => {
  describe('uploads', () => {
    it('puts an object beneath the publishing point with its type, length and user agent', async () => {
      await using mock = await MockIngestServer.start()
      await using session = await IngestSession.open(sessionOptions(mock.url))

      await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)
      await session.finish()

      expect(mock.requests).toHaveLength(1)
      expect(mock.requests[0].method).toBe('PUT')
      expect(mock.requests[0].path).toBe('/point/session_1/index.m3u8')
      expect(mock.requests[0].headers['content-type']).toBe(PLAYLIST_TYPE)
      expect(mock.requests[0].headers['content-length']).toBe(String(BODY.length))
      expect(mock.requests[0].headers['user-agent']).toBe(USER_AGENT)
      expect(mock.requests[0].body).toEqual(BODY)
    })

    it('sends the next object of a window of one only after the publishing point answered the last', async () => {
      const DELAY = 100
      const order: string[] = []

      await using mock = await MockIngestServer.start({
        answer: (request) => {
          order.push(`received ${request.path}`)

          if (request.path.endsWith('first.m4s')) {
            // The mock answers on a timer of the same delay set just after this one: the marker runs immediately before the answer is sent.
            setTimeout(() => order.push('answered first'), DELAY)

            return { delay: DELAY, status: 201 }
          }

          return { status: 201 }
        },
      })
      await using session = await IngestSession.open(sessionOptions(mock.url))

      await session.put('clip/first.m4s', SEGMENT_TYPE, BODY)
      await session.put('clip/second.m4s', SEGMENT_TYPE, BODY).then(() => order.push('second put resolved'))
      await session.finish()

      expect(order.slice(0, 2)).toEqual(['received /point/clip/first.m4s', 'answered first'])
      expect(order.slice(2).sort()).toEqual(['received /point/clip/second.m4s', 'second put resolved'])
    })

    it('sends the next object of a window of two while the last one\'s answer is held', async () => {
      await using mock = await MockIngestServer.start({
        answer: (request) => {
          if (request.path.endsWith('first.m4s')) {
            return { hold: true }
          }

          return { status: 201 }
        },
      })
      await using session = await IngestSession.open(sessionOptions(mock.url, { window: 2 }))

      await session.put('clip/first.m4s', SEGMENT_TYPE, BODY)
      await session.put('clip/second.m4s', SEGMENT_TYPE, BODY)

      await waitFor(() => expect(mock.requests).toHaveLength(2))
      expect(mock.requests.map(request => request.path)).toEqual(['/point/clip/first.m4s', '/point/clip/second.m4s'])
    })

    it('completes a slow but moving upload that lasts well past its response bound', async () => {
      const RESPONSE_TIMEOUT = 500
      const segment = Buffer.alloc(1024 * 1024, 0x2A)

      await using mock = await MockIngestServer.start({ drainDelay: 20 })
      await using session = await IngestSession.open(sessionOptions(mock.url, { responseTimeout: RESPONSE_TIMEOUT }))

      const started = performance.now()

      await session.put('clip/segment_1.m4s', SEGMENT_TYPE, segment)
      await session.finish()

      expect(performance.now() - started).toBeGreaterThan(2 * RESPONSE_TIMEOUT)
      expect(mock.requests[0].body).toEqual(segment)
    })

    it('gives back the slot of a request refused as it is made, and the next object is sent', async () => {
      await using mock = await MockIngestServer.start()
      await using session = await IngestSession.open(sessionOptions(mock.url))

      // A content type given as an array is a header HTTP/2 refuses as the request is made.
      const refused = await rejectionOf(session.put('clip/first.m4s', [SEGMENT_TYPE, PLAYLIST_TYPE] as unknown as string, BODY))

      expect(refused).toBeInstanceOf(Error)

      await session.put('clip/second.m4s', SEGMENT_TYPE, BODY)
      await session.finish()

      expect(mock.requests.map(request => request.path)).toEqual(['/point/clip/second.m4s'])
    })

    it('sends an object\'s extra headers on its request alone, beside the session\'s own, which they do not replace', async () => {
      await using mock = await MockIngestServer.start()
      await using session = await IngestSession.open(sessionOptions(mock.url))

      await session.put('clip/segment_1001.m4s', SEGMENT_TYPE, BODY, {
        'user-agent': 'Another Agent',
        'x-extinf-duration': '4.00000',
      })
      await session.put('clip/segment_1002.m4s', SEGMENT_TYPE, BODY)
      await session.finish()

      expect(mock.requests.map(({ headers }) => headers['x-extinf-duration'])).toEqual(['4.00000', undefined])

      for (const { headers } of mock.requests) {
        expect(headers['content-type']).toBe(SEGMENT_TYPE)
        expect(headers['content-length']).toBe(String(BODY.length))
        expect(headers['user-agent']).toBe(USER_AGENT)
      }
    })
  })

  describe('trust', () => {
    it('refuses a publishing point under a CA the hub did not name', async () => {
      await using mock = await MockIngestServer.start()

      const error = await rejectionOf(IngestSession.open(sessionOptions(mock.url, {
        serverCAs: [
          der(INGEST_CERTIFICATES.strangerCA),
        ],
      })))

      expect(error).toBeInstanceOf(IngestError)
      expect((error as IngestError).cmafError).toBe(CMAFError.CERT_CONNECTION_FAILURE)
    })

    it('refuses a publishing point whose certificate does not name the host connected to', async () => {
      await using mock = await MockIngestServer.start()

      const error = await rejectionOf(IngestSession.open(sessionOptions(mock.url.replace('localhost', '127.0.0.1'))))

      expect(error).toBeInstanceOf(IngestError)
      expect((error as IngestError).cmafError).toBe(CMAFError.CERT_CONNECTION_FAILURE)
    })

    it('fails on a publishing point that refuses the client certificate, and succeeds where none is required', async () => {
      await using refusing = await MockIngestServer.start({ clientCAs: INGEST_CERTIFICATES.strangerCA })
      await using lenient = await MockIngestServer.start({ clientCAs: INGEST_CERTIFICATES.strangerCA, requireClientCertificate: false })

      // TLS 1.3 finishes client authentication after the session connects. The refusal reaches the first request, as an alert or a reset the
      // platform chooses between.
      const error = await rejectionOf((async () => {
        await using session = await IngestSession.open(sessionOptions(refusing.url))

        await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)
        await session.finish()
      })())

      expect(error).toBeInstanceOf(IngestError)
      expect([CMAFError.CERT_CONNECTION_FAILURE, CMAFError.CONNECTION_FAILED]).toContain((error as IngestError).cmafError)

      await using session = await IngestSession.open(sessionOptions(lenient.url))

      await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)
      await session.finish()

      expect(lenient.requests).toHaveLength(1)
    })

    it('trusts exactly the CAs the hub named, in their order, with nothing that changes how the chain is verified', async () => {
      const serverCAs = [
        der(INGEST_CERTIFICATES.serverCA),
        der(INGEST_CERTIFICATES.strangerCA),
      ]
      const connect = vi.spyOn(http2, 'connect')

      await using mock = await MockIngestServer.start()
      await using session = await IngestSession.open(sessionOptions(mock.url, { serverCAs }))

      const options = connect.mock.calls[0][1] as SecureClientSessionOptions

      connect.mockRestore()

      expect(options.ca).toEqual([
        new X509Certificate(INGEST_CERTIFICATES.serverCA).toString(),
        new X509Certificate(INGEST_CERTIFICATES.strangerCA).toString(),
      ])
      expect(options).not.toHaveProperty('rejectUnauthorized')
      expect(options).not.toHaveProperty('checkServerIdentity')
      expect(options).not.toHaveProperty('secureContext')

      await session.finish()
    })
  })

  describe('answers', () => {
    for (const [status, cmafError] of [
      [400, CMAFError.HTTP_BAD_REQUEST],
      [401, CMAFError.HTTP_INVALID_TOKEN],
      [403, CMAFError.HTTP_BLOCKED],
      [404, CMAFError.HTTP_NOT_FOUND],
      [415, CMAFError.HTTP_UNSUPPORTED_MEDIA_TYPE],
      [429, CMAFError.REQUIRES_RETRY],
      [418, CMAFError.HTTP_BAD_REQUEST],
      [500, CMAFError.HTTP_INTERNAL_SERVER_ERROR],
      [502, CMAFError.HTTP_SERVICE_UNAVAILABLE],
      [503, CMAFError.HTTP_SERVICE_UNAVAILABLE],
      [504, CMAFError.HTTP_SERVICE_UNAVAILABLE],
      [599, CMAFError.HTTP_INTERNAL_SERVER_ERROR],
    ]) {
      it(`maps an answer of ${status} to CMAF error ${cmafError}`, async () => {
        await using mock = await MockIngestServer.start({
          answer: () => ({ status }),
        })
        await using session = await IngestSession.open(sessionOptions(mock.url))

        await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)

        const error = await rejectionOf(session.finish())

        expect(error).toBeInstanceOf(IngestError)
        expect((error as IngestError).cmafError).toBe(cmafError)
        expect((error as IngestError).status).toBe(status)
      })
    }

    it('never follows a redirect', async () => {
      await using elsewhere = await MockIngestServer.start()
      await using mock = await MockIngestServer.start({
        answer: () => ({ location: `${elsewhere.url}${PLAYLIST}`, status: 307 }),
      })
      await using session = await IngestSession.open(sessionOptions(mock.url))

      await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)

      const error = await rejectionOf(session.finish())

      expect((error as IngestError).cmafError).toBe(CMAFError.UNKNOWN)
      expect((error as IngestError).status).toBe(307)
      expect(elsewhere.requests).toEqual([])
    })

    it('keeps the first 4 KiB of a refusal\'s body', async () => {
      await using mock = await MockIngestServer.start({
        answer: () => ({
          body: 'x'.repeat(10000),
          status: 400,
        }),
      })
      await using session = await IngestSession.open(sessionOptions(mock.url))

      await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)

      const error = await rejectionOf(session.finish())

      expect((error as IngestError).body).toBe('x'.repeat(4096))
    })

    it('asks for a retry when the publishing point refuses the stream', async () => {
      await using mock = await MockIngestServer.start({
        answer: () => ({ reset: http2.constants.NGHTTP2_REFUSED_STREAM }),
      })
      await using session = await IngestSession.open(sessionOptions(mock.url))

      await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)

      const error = await rejectionOf(session.finish())

      expect((error as IngestError).cmafError).toBe(CMAFError.REQUIRES_RETRY)
    })

    it('fails the connection when the publishing point sends GOAWAY while an answer is held', async () => {
      await using mock = await MockIngestServer.start({
        answer: () => ({ hold: true }),
      })
      await using session = await IngestSession.open(sessionOptions(mock.url))

      await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)
      await waitFor(() => expect(mock.requests).toHaveLength(1))
      mock.goaway()

      const error = await rejectionOf(session.finish())

      expect((error as IngestError).cmafError).toBe(CMAFError.CONNECTION_FAILED)
    })

    it('finishes a session the publishing point ends with GOAWAY once every object is answered, and fails a later put', async () => {
      await using mock = await MockIngestServer.start()
      await using session = await IngestSession.open(sessionOptions(mock.url))

      const object = await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)

      await expect(object.answer).resolves.toBe(201)
      mock.goaway()

      // The mock keeps its side of a session the client closed, and the client's held failure is what says the GOAWAY arrived.
      await waitFor(() => {
        // @ts-expect-error: private access
        expect(session.failure).toBeDefined()
      })

      const failure = await rejectionOf(session.put('clip/segment_1001.m4s', SEGMENT_TYPE, BODY))

      expect((failure as IngestError).cmafError).toBe(CMAFError.CONNECTION_FAILED)
      await expect(session.finish()).resolves.toBeUndefined()
      expect(mock.requests).toHaveLength(1)
    })

    it('never reads a GOAWAY with an answer held as an idle end, which means finish called once it arrived still rejects', async () => {
      await using mock = await MockIngestServer.start({
        answer: () => ({ hold: true }),
      })
      await using session = await IngestSession.open(sessionOptions(mock.url))

      const object = await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)

      await waitFor(() => expect(mock.requests).toHaveLength(1))
      mock.goaway()
      await waitFor(() => {
        // @ts-expect-error: private access
        expect(session.failure).toBeDefined()
      })

      await expect(object.answer).resolves.toBeUndefined()
      expect((await rejectionOf(session.finish()) as IngestError).cmafError).toBe(CMAFError.CONNECTION_FAILED)
    })

    it('never reads a cancel by the caller\'s signal or by disposal as an idle end, which means finish rejects after either', async () => {
      await using mock = await MockIngestServer.start()
      const controller = new AbortController()
      await using signaled = await IngestSession.open(sessionOptions(mock.url, { signal: controller.signal }))

      await (await signaled.put(PLAYLIST, PLAYLIST_TYPE, BODY)).answer
      controller.abort()

      expect((await rejectionOf(signaled.finish()) as IngestError).cmafError).toBe(CMAFError.CANCELED)

      const disposed = await IngestSession.open(sessionOptions(mock.url))

      await (await disposed.put(PLAYLIST, PLAYLIST_TYPE, BODY)).answer
      await disposed[Symbol.asyncDispose]()

      expect((await rejectionOf(disposed.finish()) as IngestError).cmafError).toBe(CMAFError.CANCELED)
    })

    it('holds the first failure and hands it to every later call without sending again', async () => {
      await using mock = await MockIngestServer.start({
        answer: () => ({ status: 400 }),
      })
      await using session = await IngestSession.open(sessionOptions(mock.url))

      await session.put('clip/first.m4s', SEGMENT_TYPE, BODY)

      const failure = await rejectionOf(session.put('clip/second.m4s', SEGMENT_TYPE, BODY))

      expect((failure as IngestError).cmafError).toBe(CMAFError.HTTP_BAD_REQUEST)
      await expect(session.put('clip/third.m4s', SEGMENT_TYPE, BODY)).rejects.toBe(failure)
      await expect(session.finish()).rejects.toBe(failure)
      expect(mock.requests.map(request => request.path)).toEqual(['/point/clip/first.m4s'])
    })

    for (const status of [201, 208]) {
      it(`answers an object the publishing point answered ${status} with that status`, async () => {
        await using mock = await MockIngestServer.start({
          answer: () => ({ status }),
        })
        await using session = await IngestSession.open(sessionOptions(mock.url))

        const object = await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)

        await expect(object.answer).resolves.toBe(status)
        await session.finish()
      })
    }

    it('answers none for an object held when the session fails and for the object that failed it, rejecting nothing unhandled', async () => {
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason)
      }

      process.on('unhandledRejection', onUnhandled)

      try {
        await using mock = await MockIngestServer.start({
          answer: request => request.path.endsWith('first.m4s')
            ? { hold: true }
            : { status: 400 },
        })
        await using session = await IngestSession.open(sessionOptions(mock.url, { window: 2 }))

        const first = await session.put('clip/first.m4s', SEGMENT_TYPE, BODY)
        const second = await session.put('clip/second.m4s', SEGMENT_TYPE, BODY)

        await expect(second.answer).resolves.toBeUndefined()
        await expect(first.answer).resolves.toBeUndefined()
        expect((await rejectionOf(session.finish()) as IngestError).cmafError).toBe(CMAFError.HTTP_BAD_REQUEST)

        // A held answer no caller reads, ended by the session's disposal.
        await using held = await MockIngestServer.start({
          answer: () => ({ hold: true }),
        })
        const disposed = await IngestSession.open(sessionOptions(held.url))

        await disposed.put(PLAYLIST, PLAYLIST_TYPE, BODY)
        await waitFor(() => expect(held.requests).toHaveLength(1))
        await disposed[Symbol.asyncDispose]()
        await delay(50)
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }

      expect(unhandled).toEqual([])
    })
  })

  describe('bounds and cancellation', () => {
    it('times out a connection that never completes its handshake', async () => {
      await using listener = await silentListener()

      const error = await rejectionOf(IngestSession.open(sessionOptions(`https://127.0.0.1:${listener.port}/point/`, { connectTimeout: 50 })))

      expect((error as IngestError).cmafError).toBe(CMAFError.TIMEOUT)
    })

    it('bounds a request whose answer never comes', async () => {
      await using mock = await MockIngestServer.start({
        answer: () => ({ hold: true }),
      })
      await using session = await IngestSession.open(sessionOptions(mock.url, { responseTimeout: 50 }))

      await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)

      const error = await rejectionOf(session.finish())

      expect((error as IngestError).cmafError).toBe(CMAFError.NO_RESPONSE)
    })

    it('cancels an object in flight when the caller\'s signal aborts', async () => {
      const controller = new AbortController()

      await using mock = await MockIngestServer.start({
        answer: () => ({ hold: true }),
      })
      await using session = await IngestSession.open(sessionOptions(mock.url, { signal: controller.signal }))

      await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)
      controller.abort()

      const error = await rejectionOf(session.finish())

      expect((error as IngestError).cmafError).toBe(CMAFError.CANCELED)
    })

    it('refuses the first object once the caller\'s signal aborted after the session opened', async () => {
      const controller = new AbortController()

      await using mock = await MockIngestServer.start()
      await using session = await IngestSession.open(sessionOptions(mock.url, { signal: controller.signal }))

      controller.abort()

      const error = await rejectionOf(session.put(PLAYLIST, PLAYLIST_TYPE, BODY))

      expect((error as IngestError).cmafError).toBe(CMAFError.CANCELED)
      expect(mock.requests).toEqual([])
    })

    it('cancels a put waiting on the window when the session is disposed', async () => {
      await using mock = await MockIngestServer.start({
        answer: () => ({ hold: true }),
      })
      await using session = await IngestSession.open(sessionOptions(mock.url))

      await session.put('clip/first.m4s', SEGMENT_TYPE, BODY)

      const waiting = rejectionOf(session.put('clip/second.m4s', SEGMENT_TYPE, BODY))

      await session[Symbol.asyncDispose]()

      expect(((await waiting) as IngestError).cmafError).toBe(CMAFError.CANCELED)
    })

    it('fails the connection to a closed port', async () => {
      const error = await rejectionOf(IngestSession.open(sessionOptions(`https://127.0.0.1:${await closedPort()}/point/`)))

      expect((error as IngestError).cmafError).toBe(CMAFError.CONNECTION_FAILED)
    })

    it('fails with Cannot Find Host for a host whose name does not resolve', async () => {
      const error = await rejectionOf(IngestSession.open(sessionOptions('https://ingest.invalid/point/')))

      expect((error as IngestError).cmafError).toBe(CMAFError.CANNOT_FIND_HOST)
    })

    it('fails with Cannot Certify for a key the client certificate does not certify', async () => {
      await using mock = await MockIngestServer.start()

      const error = await rejectionOf(IngestSession.open(sessionOptions(mock.url, {
        privateKey: createPrivateKey(INGEST_CERTIFICATES.strangerKey),
      })))

      expect((error as IngestError).cmafError).toBe(CMAFError.CANNOT_CERTIFY)
    })

    it('fails a put on a session destroyed before its own event says so, sending nothing', async () => {
      await using mock = await MockIngestServer.start()
      await using session = await IngestSession.open(sessionOptions(mock.url))

      // No public call reaches a session destroyed before its own close event sets the failure, which is why the row destroys the session the client holds.
      const held = (session as unknown as { session: ClientHttp2Session }).session

      held.destroy()

      const error = await rejectionOf(session.put(PLAYLIST, PLAYLIST_TYPE, BODY))

      await delay(100)

      expect(error).toBeInstanceOf(IngestError)
      expect((error as IngestError).cmafError).toBe(CMAFError.CONNECTION_FAILED)
      expect(mock.requests).toEqual([])
    })

    it('reads an abort in the same turn as a put that took a free slot, sending nothing', async () => {
      const controller = new AbortController()

      await using mock = await MockIngestServer.start()
      await using session = await IngestSession.open(sessionOptions(mock.url, { signal: controller.signal }))

      const put = rejectionOf(session.put(PLAYLIST, PLAYLIST_TYPE, BODY))

      controller.abort()

      expect(((await put) as IngestError).cmafError).toBe(CMAFError.CANCELED)
      expect(((await rejectionOf(session.finish())) as IngestError).cmafError).toBe(CMAFError.CANCELED)

      await delay(200)

      expect(mock.requests).toEqual([])
    })

    it('reads a disposal in the same turn as a put that took a free slot, sending nothing', async () => {
      await using mock = await MockIngestServer.start()

      const session = await IngestSession.open(sessionOptions(mock.url))
      const put = rejectionOf(session.put(PLAYLIST, PLAYLIST_TYPE, BODY))

      await session[Symbol.asyncDispose]()

      const error = await put

      await delay(200)

      expect(error).toBeInstanceOf(IngestError)
      expect((error as IngestError).cmafError).toBe(CMAFError.CANCELED)
      expect(mock.requests).toEqual([])
    })

    it('reads the caller\'s abort during the connect wait as a cancel, not a timeout', async () => {
      const controller = new AbortController()

      await using listener = await silentListener()

      const opening = rejectionOf(IngestSession.open(sessionOptions(`https://127.0.0.1:${listener.port}/point/`, {
        connectTimeout: 5000,
        signal: controller.signal,
      })))

      await delay(50)
      controller.abort()

      expect(((await opening) as IngestError).cmafError).toBe(CMAFError.CANCELED)
    })

    it('refuses to open with a signal already aborted', async () => {
      await using mock = await MockIngestServer.start()

      const signal = AbortSignal.abort()
      const error = await rejectionOf(IngestSession.open(sessionOptions(mock.url, { signal })))

      expect((error as IngestError).cmafError).toBe(CMAFError.CANCELED)
    })

    it('times out a connect bound shorter than the handshake and leaves no session open at the publishing point', async () => {
      await using mock = await MockIngestServer.start()

      const error = await rejectionOf(IngestSession.open(sessionOptions(mock.url, { connectTimeout: 1 })))

      expect((error as IngestError).cmafError).toBe(CMAFError.TIMEOUT)

      await delay(300)

      expect(mock.openSessions).toBe(0)
    })
  })

  describe('refusals and disposal', () => {
    for (const [what, overrides] of Object.entries(REFUSED_OPTIONS)) {
      it(`refuses ${what}`, async () => {
        await expect(IngestSession.open(sessionOptions('https://localhost/point/', overrides))).rejects.toThrow(TypeError)
      })
    }

    it('refuses an object path that leaves the publishing point, and any object once finishing', async () => {
      await using mock = await MockIngestServer.start()
      await using session = await IngestSession.open(sessionOptions(mock.url))

      for (const path of ['../x', '/x', 'a//b', 'a/./b', '']) {
        await expect(session.put(path, SEGMENT_TYPE, BODY)).rejects.toThrow(TypeError)
      }

      await session.finish()
      await expect(session.put(PLAYLIST, PLAYLIST_TYPE, BODY)).rejects.toThrow(TypeError)
      expect(mock.requests).toEqual([])
    })

    it('closes its session on disposal, and a second disposal does nothing', async () => {
      await using mock = await MockIngestServer.start()

      const session = await IngestSession.open(sessionOptions(mock.url))

      await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)
      await session.finish()
      await waitFor(() => expect(mock.openSessions).toBe(1))
      await session[Symbol.asyncDispose]()
      await waitFor(() => expect(mock.openSessions).toBe(0))
      await expect(session[Symbol.asyncDispose]()).resolves.toBeUndefined()
    })

    it('holds one abort listener on the caller\'s signal while open and none after disposal', async () => {
      const controller = new AbortController()

      await using mock = await MockIngestServer.start()

      const session = await IngestSession.open(sessionOptions(mock.url, { signal: controller.signal }))

      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1)

      await session[Symbol.asyncDispose]()

      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    })

    it('closes at once on disposal after an abort cancelled the stream whose answer was held', async () => {
      const controller = new AbortController()

      await using mock = await MockIngestServer.start({
        answer: () => ({ hold: true }),
      })

      const session = await IngestSession.open(sessionOptions(mock.url, { signal: controller.signal }))

      await session.put(PLAYLIST, PLAYLIST_TYPE, BODY)
      controller.abort()

      expect(((await rejectionOf(session.finish())) as IngestError).cmafError).toBe(CMAFError.CANCELED)

      const started = performance.now()

      await session[Symbol.asyncDispose]()

      // Disposal asks the session to close and waits for it up to CLOSE_TIMEOUT. A close that is never asked for takes the whole bound.
      expect(performance.now() - started).toBeLessThan(1000)
    })
  })

  describe('the mock publishing point', () => {
    it('holds its port on both loopback addresses, which leaves no other listener to answer a session in its place', async () => {
      await using mock = await MockIngestServer.start()
      const stranger = net.createServer()

      const refusal = await new Promise<string | undefined>((resolve) => {
        stranger.once('error', (error: { code?: string }) => resolve(error.code))
        stranger.listen(Number(new URL(mock.url).port), '::1', () => stranger.close(() => resolve(undefined)))
      })

      // A host with no IPv6 loopback refuses the address itself, and there no listener can hold it.
      expect(['EADDRINUSE', 'EADDRNOTAVAIL']).toContain(refusal)
    })
  })
})
