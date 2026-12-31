import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import { parseHTTPResponse } from './httpResponse.js'

// A message's bytes from its lines, each ended in CRLF but the last, which holds the body or nothing.
function message(...lines: string[]): Buffer {
  return Buffer.from(lines.join('\r\n'), 'latin1')
}

// A response its Content-Length frames.
const SIZED = message(
  'HTTP/1.1 400 Bad Request',
  'Content-Type: application/hap+json',
  'Content-Length: 17',
  '',
  '{"status":-70409}',
)

// The bytes Node's HTTP server writes for a response written with writeHead and end, its body one chunk whose hexadecimal size a decimal reading gets wrong.
const NODE_CHUNKED = message(
  'HTTP/1.1 200 OK',
  'Content-Type: application/hap+json',
  'Date: Sun, 06 Dec 2026 12:00:00 GMT',
  'Connection: keep-alive',
  'Transfer-Encoding: chunked',
  '',
  '16',
  '{"characteristics":[]}',
  '0',
  '',
  '',
)

// The bytes Node's HTTP server writes for a 204.
const NODE_NO_CONTENT = message(
  'HTTP/1.1 204 No Content',
  'Date: Sun, 06 Dec 2026 12:00:00 GMT',
  'Connection: keep-alive',
  '',
  '',
)

// A chunked body of several chunks, one size in uppercase hexadecimal and one carrying an extension, then a trailer section.
const SEVERAL_CHUNKS = message(
  'HTTP/1.1 200 OK',
  'transfer-encoding: Chunked',
  '',
  '5;name=value',
  'Hello',
  'A',
  ', Mars and',
  '6',
  ' Venus',
  '0',
  'Expires: never',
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

// Every framing the reader takes, each by the name its rows print.
const RESPONSES = [
  ['a Content-Length response', SIZED],
  ['a chunked response as Node frames it', NODE_CHUNKED],
  ['a 204 as Node frames it', NODE_NO_CONTENT],
  ['a chunked response of several chunks', SEVERAL_CHUNKS],
] as const

describe('parseHTTPResponse', () => {
  it('reads a response its Content-Length frames', () => {
    assert.deepEqual(parseHTTPResponse(SIZED), {
      length: SIZED.length,
      response: {
        statusCode: 400,
        headers: { 'Content-Type': 'application/hap+json', 'Content-Length': '17' },
        body: Buffer.from('{"status":-70409}'),
      },
    })
  })

  it('reads a chunked response as Node frames it', () => {
    assert.deepEqual(parseHTTPResponse(NODE_CHUNKED), {
      length: NODE_CHUNKED.length,
      response: {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/hap+json',
          'Date': 'Sun, 06 Dec 2026 12:00:00 GMT',
          'Connection': 'keep-alive',
          'Transfer-Encoding': 'chunked',
        },
        body: Buffer.from('{"characteristics":[]}'),
      },
    })
  })

  it('reads a 204 as Node frames it, with no body', () => {
    assert.deepEqual(parseHTTPResponse(NODE_NO_CONTENT), {
      length: NODE_NO_CONTENT.length,
      response: {
        statusCode: 204,
        headers: { Date: 'Sun, 06 Dec 2026 12:00:00 GMT', Connection: 'keep-alive' },
        body: Buffer.alloc(0),
      },
    })
  })

  for (const [statusCode, reason] of [
    [100, 'Continue'],
    [304, 'Not Modified'],
  ]) {
    it(`reads no body for a ${statusCode}, a Content-Length notwithstanding`, () => {
      const head = message(`HTTP/1.1 ${statusCode} ${reason}`, 'Content-Length: 5', '', '')
      const after = Buffer.from('Hello')
      const parsed = parseHTTPResponse(Buffer.concat([head, after]))

      assert.equal(parsed?.length, head.length)
      assert.deepEqual(parsed?.response.body, Buffer.alloc(0))
    })
  }

  it('reads a chunked body chunk by chunk, its framing field in any case, each extension ignored and the trailer section dropped', () => {
    assert.deepEqual(parseHTTPResponse(SEVERAL_CHUNKS), {
      length: SEVERAL_CHUNKS.length,
      response: {
        statusCode: 200,
        headers: { 'transfer-encoding': 'Chunked' },
        body: Buffer.from('Hello, Mars and Venus'),
      },
    })
  })

  it('reads a chunked body over a Content-Length', () => {
    const parsed = parseHTTPResponse(message('HTTP/1.1 200 OK', 'Content-Length: 3', 'Transfer-Encoding: chunked', '', '5', 'Hello', '0', '', ''))

    assert.deepEqual(parsed?.response.body, Buffer.from('Hello'))
  })

  it('keeps each header by its name as sent, the whitespace around its value dropped and a repeated name\'s last value winning', () => {
    const parsed = parseHTTPResponse(message('HTTP/1.1 200', 'X-Test:  first ', 'x-test:lower', 'X-Test: \tlast\t', 'Content-Length: 0', '', ''))

    assert.equal(parsed?.response.statusCode, 200)
    assert.deepEqual(parsed?.response.headers, { 'X-Test': 'last', 'x-test': 'lower', 'Content-Length': '0' })
  })

  for (const [name, response] of RESPONSES) {
    it(`reads undefined for every prefix of ${name} until its last byte`, () => {
      const prefixes = Array.from({ length: response.length }, (_, end) => parseHTTPResponse(response.subarray(0, end)))

      assert.equal(prefixes.findIndex(parsed => parsed !== undefined), -1)
      assert.equal(parseHTTPResponse(response)?.length, response.length)
    })
  }

  for (const [name, response] of RESPONSES) {
    it(`leaves the bytes after ${name} out of its length`, () => {
      const received = Buffer.concat([response, EVENT])
      const parsed = parseHTTPResponse(received)

      assert.deepEqual(parsed, parseHTTPResponse(response))
      assert.deepEqual(received.subarray(parsed?.length), EVENT)
    })
  }

  // Each row is a message's text, read as latin1, and the reason its error names.
  for (const [name, text, reason] of [
    ['a status line of another protocol', 'EVENT/1.0 200 OK\r\n\r\n', 'the status line "EVENT/1.0 200 OK" is malformed'],
    ['a status code out of range', 'HTTP/1.1 600 Unknown\r\n\r\n', 'the status line "HTTP/1.1 600 Unknown" is malformed'],
    ['a field line with no colon', 'HTTP/1.1 200 OK\r\nContent-Length 0\r\n\r\n', 'the field line "Content-Length 0" is malformed'],
    ['whitespace before a colon', 'HTTP/1.1 200 OK\r\nContent-Length : 0\r\n\r\n', 'the field line "Content-Length : 0" is malformed'],
    ['a chunk size that is not hexadecimal', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nfive\r\n', 'the chunk size line "five" is malformed'],
    ['a chunk longer than its size', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nHello!\r\n0\r\n\r\n', 'a chunk\'s data does not end in CRLF'],
    ['a Content-Length that is not a number', 'HTTP/1.1 200 OK\r\nContent-Length: five\r\n\r\nHello', 'the Content-Length "five" is malformed'],
    [
      'a body with neither framing',
      'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nHello',
      'the body is framed by neither a chunked Transfer-Encoding nor a Content-Length',
    ],
  ]) {
    it(`throws on ${name}`, () => {
      const data = Buffer.from(text, 'latin1')

      assert.throws(() => parseHTTPResponse(data), TypeError)
      assert.throws(() => parseHTTPResponse(data), (error: Error) => error.message.includes(`Failed to parse HTTP response: ${reason}.`))
    })
  }
})
