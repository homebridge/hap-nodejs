import type { AddressInfo, Server, Socket } from 'node:net'

import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { createServer } from 'node:net'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { HAPHTTPClient } from './HAPHTTPClient.js'

// A message's bytes from its lines, each ended in CRLF but the last.
function message(...lines: string[]): Buffer {
  return Buffer.from(lines.join('\r\n'), 'latin1')
}

const BODY = '{"characteristics":[]}'

// A response as HAP-NodeJS's server frames it through Node's HTTP server, its body one chunk.
const RESPONSE = message(
  'HTTP/1.1 200 OK',
  'Content-Type: application/hap+json',
  'Transfer-Encoding: chunked',
  '',
  Buffer.byteLength(BODY).toString(16),
  BODY,
  '0',
  '',
  '',
)

// An event notification, the bytes that most often follow a response on a HAP connection.
const EVENT = message(
  'EVENT/1.0 200 OK',
  'Content-Type: application/hap+json',
  'Content-Length: 61',
  '',
  '{"characteristics":[{"aid":1,"iid":1,"value":"Hello Mars!"}]}',
)

describe('HAPHTTPClient', () => {
  let server: Server
  let client: HAPHTTPClient

  // The server's end of the client's connection, which each row writes the server's bytes to.
  let peer: Socket

  beforeEach(async () => {
    server = createServer()
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')

    const connection = once(server, 'connection')

    client = new HAPHTTPClient('127.0.0.1', (server.address() as AddressInfo).port)
    await client.connect()
    peer = (await connection)[0] as Socket
  })

  afterEach(async () => {
    client.destroy()
    peer.destroy()
    server.close()
    await once(server, 'close')
  })

  // The response and the event travel in one write, which the loopback delivers as one read: the client meets the event in the response's own bytes on every
  // run and must keep it for the read after the response.
  it('keeps the bytes after a response for the next read', async () => {
    peer.write(Buffer.concat([RESPONSE, EVENT]))

    const response = await client.readHTTPResponse()

    expect(response.statusCode).toBe(200)
    expect(response.body.toString()).toBe(BODY)
    expect(client.receiveBufferCount).toBe(1)
    expect(client.popReceiveBuffer()).toEqual(EVENT)
  })

  // The client holds the first part before the rest is written: the response reaches it over separate reads on every run.
  it('reads a response that arrives over separate reads', async () => {
    const split = RESPONSE.indexOf(BODY) + 1

    peer.write(RESPONSE.subarray(0, split))
    await client.waitForData(1)
    peer.write(RESPONSE.subarray(split))
    await client.waitForData(2)

    const response = await client.readHTTPResponse()

    expect(response.statusCode).toBe(200)
    expect(response.body.toString()).toBe(BODY)
    expect(client.receiveBufferCount).toBe(0)
  })
})
