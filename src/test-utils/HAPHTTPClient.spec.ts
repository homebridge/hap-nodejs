import type { AddressInfo, Server, Socket } from 'node:net'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { fakeTime } from './clock/fakeTime.js'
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

    assert.equal(response.statusCode, 200)
    assert.equal(response.body.toString(), BODY)
    assert.equal(client.receiveBufferCount, 1)
    assert.deepEqual(client.popReceiveBuffer(), EVENT)
  })

  // The client holds the first part before the rest is written: the response reaches it over separate reads on every run.
  it('reads a response that arrives over separate reads', async () => {
    const split = RESPONSE.indexOf(BODY) + 1

    peer.write(RESPONSE.subarray(0, split))
    await client.waitForData(1)
    peer.write(RESPONSE.subarray(split))
    await client.waitForData(2)

    const response = await client.readHTTPResponse()

    assert.equal(response.statusCode, 200)
    assert.equal(response.body.toString(), BODY)
    assert.equal(client.receiveBufferCount, 0)
  })

  // The close itself ends the first read. The second begins once the close has been emitted, after which nothing on the connection could end it, and the
  // client refuses it at once.
  it('fails a read given no time once its connection closes, and refuses a read begun after the close', async () => {
    const waiting = client.readHTTPResponse()

    peer.destroy()

    await assert.rejects(waiting, (error: Error) => error.message.includes('Connection closed while awaiting incoming data.'))
    await assert.rejects(client.readHTTPResponse(), (error: Error) => error.message.includes('Connection closed while awaiting incoming data.'))
  })

  describe('a wait and its time', () => {
    // Each wait the client offers: its call over the time a row gives it, what the server does to settle it, what it then answers, and the sentence it
    // fails with at its time.
    const waits = [
      {
        name: 'waitForClose',
        wait: async (timeoutMs?: number): Promise<unknown> => await client.waitForClose(timeoutMs),
        settle: () => peer.destroy(),
        answer: undefined,
        sentence: 'Timed out awaiting the connection to close.',
      },
      {
        name: 'waitForData',
        wait: async (timeoutMs?: number): Promise<unknown> => await client.waitForData(1, timeoutMs),
        settle: () => peer.write(EVENT),
        answer: undefined,
        sentence: 'Timed out awaiting incoming data on the connection.',
      },
      {
        name: 'readUntil',
        wait: async (timeoutMs?: number): Promise<unknown> => await client.readUntil('EVENT/1.0', timeoutMs),
        settle: () => peer.write(EVENT),
        answer: EVENT.toString(),
        sentence: 'Timed out awaiting incoming data on the connection.',
      },
      {
        name: 'readHTTPResponse',
        wait: async (timeoutMs?: number): Promise<unknown> => (await client.readHTTPResponse(timeoutMs)).body.toString(),
        settle: () => peer.write(RESPONSE),
        answer: BODY,
        sentence: 'Timed out awaiting incoming data on the connection.',
      },
    ]

    // The wait's outcome so far, 'waiting' until it settles, and its answer or its failure's sentence after.
    function outcomeOf(waiting: Promise<unknown>): { settled: Promise<void>, read: () => unknown } {
      let outcome: unknown = 'waiting'

      return {
        read: () => outcome,
        settled: waiting.then((answer) => {
          outcome = { answer }
        }, (error: Error) => {
          outcome = { failure: error.message }
        }),
      }
    }

    // The clock a wait's time runs on is faked and nothing else is, which leaves the connection its own real reads and writes.
    beforeEach(() => {
      fakeTime.install({
        fake: ['Date', 'setTimeout'],
      })
    })

    afterEach(() => {
      fakeTime.uninstall()
    })

    for (const { name, wait, settle, answer } of waits) {
      it(`${name} given no time still waits after a minute and settles once the server acts`, async () => {
        const outcome = outcomeOf(wait())

        await fakeTime.advanceAsync(60000)

        assert.equal(outcome.read(), 'waiting')

        settle()
        await outcome.settled

        assert.deepEqual(outcome.read(), { answer })
      })
    }

    for (const { name, wait, sentence } of waits) {
      it(`${name} given a time waits until that time and fails at it`, async () => {
        const outcome = outcomeOf(wait(5000))

        await fakeTime.advanceAsync(4999)

        assert.equal(outcome.read(), 'waiting')

        await fakeTime.advanceAsync(1)

        assert.deepEqual(outcome.read(), { failure: sentence })
      })
    }
  })
})
