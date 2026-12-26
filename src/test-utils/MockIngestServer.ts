import type { Http2SecureServer, IncomingHttpHeaders, ServerHttp2Session, ServerHttp2Stream } from 'node:http2'
import type { AddressInfo, Server } from 'node:net'

import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import http2 from 'node:http2'
import net from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'

/* The mock's certificates are fixtures generated once and committed: no run needs openssl and nothing is minted in-process. They were made in a scratch
 * directory by these commands, each certificate valid for a hundred years, and the CA keys were discarded:
 *
 *   # OpenSSL 3.0 or later: LibreSSL's x509 -req fails here for want of a serial file.
 *   ca() { openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$1.key" -out "$1.pem" -days 36500 -subj "/CN=$2" \
 *     -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign; }
 *   leaf() { openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$1.key" -out "$1.csr" -subj "/CN=$2" && \
 *     openssl x509 -req -in "$1.csr" -CA "$3.pem" -CAkey "$3.key" -out "$1.pem" -days 36500 -extfile <(printf "$4"); }
 *   ca server-ca "Mock Ingest Server CA"; ca hub-ca "Mock Hub CA"; ca stranger-ca "Untrusted CA"
 *   leaf server localhost server-ca "subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth"
 *   leaf client 0E:AE:FC:45:7B:91 hub-ca "extendedKeyUsage=clientAuth"
 *   leaf stranger 0E:AE:FC:45:7B:92 stranger-ca "extendedKeyUsage=clientAuth"
 *
 * They are read from the source folder, because the compile that writes what Node's test runner runs copies none of them.
 */
function fixture(name: string): string {
  return readFileSync(new URL(`../../src/test-utils/ingest/${name}`, import.meta.url), 'utf8')
}

/**
 * The PEM fixtures of an ingest test: the server's CA, the hub's CA with the client certificate and key it issued, and a stranger's CA, certificate and key
 * no mock trusts by default.
 */
export const INGEST_CERTIFICATES = Object.freeze({
  clientCertificate: fixture('client.pem'),
  clientKey: fixture('client.key'),
  hubCA: fixture('hub-ca.pem'),
  serverCA: fixture('server-ca.pem'),
  strangerCA: fixture('stranger-ca.pem'),
  strangerCertificate: fixture('stranger.pem'),
  strangerKey: fixture('stranger.key'),
})

const SERVER_CERTIFICATE = fixture('server.pem')
const SERVER_KEY = fixture('server.key')

// The stretch of a request's body one drain pause stands for, 16 KiB: a chunk pauses once for each stretch it starts.
const DRAIN_STRETCH = 16384

/**
 * One request the mock read whole.
 */
export interface MockIngestRequest {
  method: string
  path: string
  headers: IncomingHttpHeaders
  body: Buffer
}

/**
 * How the mock answers a request: a status with an optional body, `location` and delay, answered once a promise it is given settles where it is given one,
 * a reset of the stream with an HTTP/2 error code, or no answer at all, the stream held open.
 */
export type MockIngestAnswer
  = | { body?: string, delay?: number, location?: string, status: number, until?: Promise<unknown> }
    | { reset: number }
    | { hold: true }

/**
 * The mock's options.
 */
export interface MockIngestServerOptions {
  /**
   * Whether a client without a certificate under the client CAs is refused, true by default.
   */
  requireClientCertificate?: boolean
  /**
   * The CAs the mock trusts for client certificates, as PEM, the hub's CA by default.
   */
  clientCAs?: string
  /**
   * The answer to each request once its body is read, 201 by default.
   */
  answer?: (request: MockIngestRequest) => MockIngestAnswer
  /**
   * A pause per 16 KiB of a request's body the mock reads, in milliseconds, taken after each chunk once for every 16 KiB stretch the chunk starts. A body
   * drains slowly whatever chunking the runtime delivers.
   */
  drainDelay?: number
}

// Resolves once a server listens on the port and address given, and rejects with the error its listen meets.
async function listening(server: Server, port: number, host: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

/**
 * A local HTTP/2 publishing point with mutual TLS, serving `https://localhost:<port>/point/` under the server fixture certificate. It records each request
 * it reads whole, answers as its options say, and follows the sessions clients hold open with it.
 *
 * It listens on both loopback addresses at one port, because `localhost` resolves to both and a client tries either first: a port number is free on one
 * address while a listener holds it on the other, and another test's listener on the address a mock left free would answer a session in the mock's place.
 * On a host with no IPv6 loopback the mock listens on 127.0.0.1 alone, where nothing can hold the other address.
 */
export class MockIngestServer implements AsyncDisposable {
  /**
   * Every request read whole, in the order the mock read them.
   */
  readonly requests: MockIngestRequest[] = []

  /**
   * The publishing point's URL.
   */
  readonly url: string

  private readonly server: Http2SecureServer

  // The listener on the IPv6 loopback address, which hands each connection it accepts to the server.
  private readonly twin: Server

  private readonly options: MockIngestServerOptions

  private readonly sessions = new Set<ServerHttp2Session>()

  private disposed = false

  private constructor(server: Http2SecureServer, twin: Server, options: MockIngestServerOptions) {
    this.server = server
    this.twin = twin
    this.options = options
    this.url = `https://localhost:${(server.address() as AddressInfo).port}/point/`

    server.on('session', (session) => {
      this.sessions.add(session)
      session.on('close', () => this.sessions.delete(session))
      session.on('stream', (stream, headers) => void this.serve(stream, headers))
    })
  }

  /**
   * Starts a mock on a free port.
   * @param options - The mock's options.
   * @returns The listening mock.
   */
  static async start(options: MockIngestServerOptions = {}): Promise<MockIngestServer> {
    const { clientCAs = INGEST_CERTIFICATES.hubCA, requireClientCertificate = true } = options
    const server = http2.createSecureServer({
      allowHTTP1: false,
      ca: clientCAs,
      cert: SERVER_CERTIFICATE + INGEST_CERTIFICATES.serverCA,
      key: SERVER_KEY,
      rejectUnauthorized: requireClientCertificate,
      requestCert: true,
    })

    const twin = net.createServer(socket => server.emit('connection', socket))

    // A port the system hands out on 127.0.0.1 may be held on the IPv6 loopback address already, and the mock then asks for another.
    for (;;) {
      await listening(server, 0, '127.0.0.1')

      const held = await listening(twin, (server.address() as AddressInfo).port, '::1')
        .then(() => false, (error: { code?: unknown }) => error.code === 'EADDRINUSE')

      if (!held) {
        break
      }

      await new Promise<void>(resolve => server.close(() => resolve()))
    }

    return new MockIngestServer(server, twin, options)
  }

  /**
   * The sessions clients hold open with the mock.
   */
  get openSessions(): number {
    return this.sessions.size
  }

  /**
   * Sends GOAWAY on every open session.
   */
  goaway(): void {
    for (const session of this.sessions) {
      session.goaway()
    }
  }

  /**
   * Destroys every open session and closes the server.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    if (this.disposed) {
      return
    }

    this.disposed = true

    for (const session of this.sessions) {
      session.destroy()
    }

    await Promise.all([this.server, this.twin].map(async server => await new Promise<void>(resolve => server.close(() => resolve()))))
  }

  private async serve(stream: ServerHttp2Stream, headers: IncomingHttpHeaders): Promise<void> {
    // A stream the mock resets errors on its own side as well, and a client may cancel any stream, which is why every stream carries a listener.
    stream.on('error', () => {})

    const chunks: Buffer[] = []

    try {
      for await (const chunk of stream) {
        chunks.push(chunk)

        if (this.options.drainDelay !== undefined) {
          await sleep(this.options.drainDelay * Math.ceil(chunk.length / DRAIN_STRETCH))
        }
      }
    } catch {
      return
    }

    const request: MockIngestRequest = {
      body: Buffer.concat(chunks),
      headers,
      method: String(headers[':method']),
      path: String(headers[':path']),
    }

    this.requests.push(request)

    const answer = this.options.answer?.(request) ?? { status: 201 }

    if ('hold' in answer) {
      return
    }

    if ('reset' in answer) {
      stream.close(answer.reset)

      return
    }

    await answer.until?.catch(() => undefined)

    if (answer.delay !== undefined) {
      await sleep(answer.delay)
    }

    if (stream.destroyed) {
      return
    }

    stream.respond({
      ':status': answer.status,
      ...(answer.location === undefined
        ? {}
        : { location: answer.location }),
    })
    stream.end(answer.body)
  }
}
