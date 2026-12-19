// The test client's HTTP response reader, a pure function over the bytes received so far. The client owns its raw connection because event notifications
// arrive on it unasked, and Node exposes no HTTP parser of its own. The reader takes the framing HAP-NodeJS's server writes through Node's HTTP server, in
// the form of RFC 9112: a status line, the header section, then a chunked body, a Content-Length body, or none for a status that carries none.
import { Buffer } from 'node:buffer'

/**
 * One HTTP response as the test client reads it: its status code, each header field by its name as sent, and its body.
 */
export interface HTTPResponse<T = Buffer> {
  statusCode: number
  headers: Record<string, string>
  body: T
}

// A status line (RFC 9112 section 4): the protocol version, a three-digit status code in the range of RFC 9110, then a reason phrase, which a client
// ignores and a server may leave out.
const STATUS_LINE = /^HTTP\/\d\.\d ([1-5]\d{2})(?: .*)?$/

// A field line (RFC 9112 section 5): a token for the name, then a colon with no whitespace before it, then the value.
const FIELD_LINE = /^([\w!#$%&'*+.^`|~-]+):(.*)$/

// The optional whitespace around a field value (RFC 9110 section 5.6.3), which is no part of the value.
const OPTIONAL_WHITESPACE = /^[\t ]+|[\t ]+$/g

// A chunk size line (RFC 9112 section 7.1): the size in hexadecimal, then any chunk extension, which a recipient ignores.
const CHUNK_SIZE_LINE = /^([\da-f]+)(?:[\t ]*;.*)?$/i

const CRLF = '\r\n'

// The error for bytes no HTTP response begins with, its reason appended.
function parseError(reason: string): TypeError {
  return new TypeError(`Failed to parse HTTP response: ${reason}.`)
}

// The line opening at an offset, without its CRLF, and the offset past that CRLF, or undefined while the CRLF has not arrived. The line reads as latin1, one
// character for each octet, because a field value may carry octets above 0x7F.
function readLine(data: Buffer, start: number): { next: number, text: string } | undefined {
  const end = data.indexOf(CRLF, start)

  if (end === -1) {
    return undefined
  }

  return {
    next: end + CRLF.length,
    text: data.toString('latin1', start, end),
  }
}

// A field section, the header section of RFC 9112 section 5 or a chunked body's trailer section of section 7.1.2: its fields in the order sent and the
// offset past the empty line that ends it, or undefined while that empty line has not arrived.
function readFieldSection(data: Buffer, start: number): { fields: [string, string][], next: number } | undefined {
  const fields: [string, string][] = []
  let offset = start

  for (;;) {
    const line = readLine(data, offset)

    if (!line) {
      return undefined
    }

    if (line.text === '') {
      return { fields, next: line.next }
    }

    const field = FIELD_LINE.exec(line.text)

    if (!field) {
      throw parseError(`the field line ${JSON.stringify(line.text)} is malformed`)
    }

    const value = field[2].replace(OPTIONAL_WHITESPACE, '')

    fields.push([field[1], value])
    offset = line.next
  }
}

// A chunked body (RFC 9112 section 7.1): each chunk's data up to the last chunk, then the trailer section, read and dropped, and the offset past that
// section, or undefined while the body has not wholly arrived.
function readChunkedBody(data: Buffer, start: number): { body: Buffer, next: number } | undefined {
  const chunks: Buffer[] = []
  let offset = start

  for (;;) {
    const sizeLine = readLine(data, offset)

    if (!sizeLine) {
      return undefined
    }

    const sizeField = CHUNK_SIZE_LINE.exec(sizeLine.text)

    if (!sizeField) {
      throw parseError(`the chunk size line ${JSON.stringify(sizeLine.text)} is malformed`)
    }

    const size = Number.parseInt(sizeField[1], 16)

    if (size === 0) {
      const trailers = readFieldSection(data, sizeLine.next)

      if (!trailers) {
        return undefined
      }

      return {
        body: Buffer.concat(chunks),
        next: trailers.next,
      }
    }

    const end = sizeLine.next + size

    if (data.length < end + CRLF.length) {
      return undefined
    }

    if (data.toString('latin1', end, end + CRLF.length) !== CRLF) {
      throw parseError('a chunk\'s data does not end in CRLF')
    }

    chunks.push(data.subarray(sizeLine.next, end))
    offset = end + CRLF.length
  }
}

// The body after the header section (RFC 9112 section 6.3) and the offset past it, or undefined while it has not wholly arrived. A framing field is matched
// by its name in any case.
function readBody(data: Buffer, start: number, statusCode: number, fields: [string, string][]): { body: Buffer, next: number } | undefined {
  if (statusCode < 200 || statusCode === 204 || statusCode === 304) {
    return {
      body: Buffer.alloc(0),
      next: start,
    }
  }

  const framing = (name: string): string | undefined => fields.findLast(([field]) => field.toLowerCase() === name)?.[1]

  if (framing('transfer-encoding')?.toLowerCase() === 'chunked') {
    return readChunkedBody(data, start)
  }

  const contentLength = framing('content-length')

  if (contentLength === undefined) {
    throw parseError('the body is framed by neither a chunked Transfer-Encoding nor a Content-Length')
  }

  if (!/^\d+$/.test(contentLength)) {
    throw parseError(`the Content-Length ${JSON.stringify(contentLength)} is malformed`)
  }

  const end = start + Number(contentLength)

  if (data.length < end) {
    return undefined
  }

  return {
    body: data.subarray(start, end),
    next: end,
  }
}

/**
 * Reads the HTTP response at the start of the bytes received so far.
 * @param data - The bytes received so far.
 * @returns Undefined while the bytes hold no whole response, otherwise the response and the count of bytes it took, which leaves out every byte after it.
 * @throws TypeError when the status line, a header field, a chunk's framing or the Content-Length is malformed, or when the body has no framing.
 */
export function parseHTTPResponse(data: Buffer): { length: number, response: HTTPResponse } | undefined {
  const statusLine = readLine(data, 0)

  if (!statusLine) {
    return undefined
  }

  const status = STATUS_LINE.exec(statusLine.text)

  if (!status) {
    throw parseError(`the status line ${JSON.stringify(statusLine.text)} is malformed`)
  }

  const head = readFieldSection(data, statusLine.next)

  if (!head) {
    return undefined
  }

  const statusCode = Number(status[1])
  const body = readBody(data, head.next, statusCode, head.fields)

  if (!body) {
    return undefined
  }

  return {
    length: body.next,
    response: {
      statusCode,
      headers: Object.fromEntries(head.fields),
      body: body.body,
    },
  }
}
