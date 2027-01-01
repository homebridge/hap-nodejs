import type {
  BufferActivityCommandRequest,
  BufferEventCommandRequest,
  BufferEventCommandResponse,
  BufferUploadCommandRequest,
  BufferUploadCommandResponse,
  CameraRecordingPublishingPointPayload,
} from './cameraBuffer.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import {
  BufferActivity,
  BufferEventCommandType,
  BufferUploadCommandType,
  BufferUploadStopAction,
  CameraBufferEventType,
  CMAFError,
  decodeBufferActivityCommandRequest,
  decodeBufferEventCommandRequest,
  decodeBufferEventCommandResponse,
  decodeBufferUploadCommandRequest,
  decodeBufferUploadCommandResponse,
  decodeCameraRecordingPublishingPoint,
  encodeBufferActivityCommandRequest,
  encodeBufferEventCommandRequest,
  encodeBufferEventCommandResponse,
  encodeBufferUploadCommandRequest,
  encodeBufferUploadCommandResponse,
  encodeCameraRecordingPublishingPoint,
} from './cameraBuffer.js'

// The golden vectors are computed from the spec's tables by an independent TLV8 writer, every integer little-endian at its table width.
const P53 = 2n ** 53n + 1n
const MAX64 = 2n ** 64n - 1n
// An NTP timestamp, 2025-11-05 and about 0.123456789 seconds as NTP seconds and fraction, which, like the stop thirty seconds after it, no number holds exactly.
const NTP = (3971289600n << 32n) | 0x1F9ADD37n

const BUFFER_UPLOAD_START_AND_STOP: BufferUploadCommandRequest = {
  sessionID: MAX64,
  command: BufferUploadCommandType.START_AND_STOP,
  start: NTP,
  stop: NTP + (30n << 32n),
  stopAction: BufferUploadStopAction.FINALIZE,
}
const BUFFER_UPLOAD_START_AND_STOP_HEX = '0108ffffffffffffffff020102030837dd9a1f0012b5ec040837dd9a1f1e12b5ec050102'

const BUFFER_UPLOAD_START: BufferUploadCommandRequest = { sessionID: P53, command: BufferUploadCommandType.START, start: NTP }
const BUFFER_UPLOAD_START_HEX = '01080100000000002000020101030837dd9a1f0012b5ec'

const BUFFER_UPLOAD_RESPONSE: BufferUploadCommandResponse = { clipID: P53 }
const BUFFER_UPLOAD_RESPONSE_HEX = '01080100000000002000'

const BUFFER_ACTIVITY: BufferActivityCommandRequest = { start: NTP, duration: 15000n, activity: BufferActivity.SHOULD_RECORD }
const BUFFER_ACTIVITY_HEX = '010837dd9a1f0012b5ec0208983a000000000000030101'

const BUFFER_EVENT_QUERY: BufferEventCommandRequest = { command: BufferEventCommandType.QUERY, sequenceNumber: P53, limit: 50n }
const BUFFER_EVENT_QUERY_HEX = '0101010208010000000000200003083200000000000000'

const BUFFER_EVENT_ACKNOWLEDGE: BufferEventCommandRequest = { command: BufferEventCommandType.ACKNOWLEDGE, sequenceNumber: P53 + 3n }
const BUFFER_EVENT_ACKNOWLEDGE_HEX = '01010202080400000000002000'

const BUFFER_EVENT_RESPONSE: BufferEventCommandResponse = {
  events: [
    { sequenceNumber: P53, type: CameraBufferEventType.CMAF_SESSION_START, cmafSessionID: 42n },
    { sequenceNumber: P53 + 1n, type: CameraBufferEventType.MOTION, active: true },
    {
      sequenceNumber: P53 + 2n,
      type: CameraBufferEventType.CMAF_ERROR,
      cmafSessionID: 42n,
      cmafError: CMAFError.HTTP_INVALID_TOKEN,
    },
    { sequenceNumber: MAX64, type: CameraBufferEventType.CMAF_SESSION_STOP, cmafSessionID: 42n },
  ],
}
const BUFFER_EVENT_RESPONSE_HEX = '011901080100000000002000020101030a01082a00000000000000000001120108020000000000200002010305030101010000011c010803'
  + '00000000002000020104060d01082a00000000000000020110000001190108ffffffffffffffff020102040a01082a00000000000000'

const PUBLISHING_POINT: CameraRecordingPublishingPointPayload = {
  url: 'https://ingest.example.com/cmaf/',
  serverCACertificates: [
    {
      certificate: Buffer.from('3003020101', 'hex'),
    },
    {
      certificate: Buffer.from('3003020102', 'hex'),
    },
  ],
}
const PUBLISHING_POINT_HEX = '012068747470733a2f2f696e676573742e6578616d706c652e636f6d2f636d61662f0207010530030201010000020701053003020102'

// The start and stop with its Session ID seven bytes long.
const SEVEN_BYTE_SESSION_ID_START_AND_STOP_HEX = '0107ffffffffffffff020102030837dd9a1f0012b5ec040837dd9a1f1e12b5ec050102'

describe('camera buffer', () => {
  it('encodes and decodes a buffer upload start and stop', () => {
    const value = Buffer.from(BUFFER_UPLOAD_START_AND_STOP_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeBufferUploadCommandRequest(BUFFER_UPLOAD_START_AND_STOP), 'base64').toString('hex'), BUFFER_UPLOAD_START_AND_STOP_HEX)
    assert.deepEqual(decodeBufferUploadCommandRequest(value), BUFFER_UPLOAD_START_AND_STOP)
  })

  it('encodes and decodes a buffer upload start', () => {
    const value = Buffer.from(BUFFER_UPLOAD_START_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeBufferUploadCommandRequest(BUFFER_UPLOAD_START), 'base64').toString('hex'), BUFFER_UPLOAD_START_HEX)
    assert.deepEqual(decodeBufferUploadCommandRequest(value), BUFFER_UPLOAD_START)
  })

  it('encodes and decodes a buffer upload response', () => {
    const value = Buffer.from(BUFFER_UPLOAD_RESPONSE_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeBufferUploadCommandResponse(BUFFER_UPLOAD_RESPONSE), 'base64').toString('hex'), BUFFER_UPLOAD_RESPONSE_HEX)
    assert.deepEqual(decodeBufferUploadCommandResponse(value), BUFFER_UPLOAD_RESPONSE)
  })

  it('encodes and decodes a buffer activity command', () => {
    const value = Buffer.from(BUFFER_ACTIVITY_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeBufferActivityCommandRequest(BUFFER_ACTIVITY), 'base64').toString('hex'), BUFFER_ACTIVITY_HEX)
    assert.deepEqual(decodeBufferActivityCommandRequest(value), BUFFER_ACTIVITY)
  })

  it('encodes and decodes a buffer event query', () => {
    const value = Buffer.from(BUFFER_EVENT_QUERY_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeBufferEventCommandRequest(BUFFER_EVENT_QUERY), 'base64').toString('hex'), BUFFER_EVENT_QUERY_HEX)
    assert.deepEqual(decodeBufferEventCommandRequest(value), BUFFER_EVENT_QUERY)
  })

  it('encodes and decodes a buffer event acknowledgement', () => {
    const value = Buffer.from(BUFFER_EVENT_ACKNOWLEDGE_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeBufferEventCommandRequest(BUFFER_EVENT_ACKNOWLEDGE), 'base64').toString('hex'), BUFFER_EVENT_ACKNOWLEDGE_HEX)
    assert.deepEqual(decodeBufferEventCommandRequest(value), BUFFER_EVENT_ACKNOWLEDGE)
  })

  it('encodes and decodes a buffer event response', () => {
    const value = Buffer.from(BUFFER_EVENT_RESPONSE_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeBufferEventCommandResponse(BUFFER_EVENT_RESPONSE), 'base64').toString('hex'), BUFFER_EVENT_RESPONSE_HEX)
    assert.deepEqual(decodeBufferEventCommandResponse(value), BUFFER_EVENT_RESPONSE)
  })

  it('encodes and decodes a publishing point', () => {
    const value = Buffer.from(PUBLISHING_POINT_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeCameraRecordingPublishingPoint(PUBLISHING_POINT), 'base64').toString('hex'), PUBLISHING_POINT_HEX)
    assert.deepEqual(decodeCameraRecordingPublishingPoint(value), PUBLISHING_POINT)
  })

  it('ignores an unknown tag', () => {
    const value = Buffer.from(`${BUFFER_UPLOAD_START_AND_STOP_HEX}ff0100`, 'hex').toString('base64')

    assert.deepEqual(decodeBufferUploadCommandRequest(value), BUFFER_UPLOAD_START_AND_STOP)
  })

  it('refuses a write without its session id, naming the field', () => {
    const value = Buffer.from(BUFFER_UPLOAD_START_AND_STOP_HEX.replace(/^0108f{16}/, ''), 'hex').toString('base64')

    assert.throws(() => decodeBufferUploadCommandRequest(value), (error: Error) => error.message.includes('The Session ID field is missing.'))
  })

  it('decodes a buffer upload start and stop whose session id is seven bytes long', () => {
    const value = Buffer.from(SEVEN_BYTE_SESSION_ID_START_AND_STOP_HEX, 'hex').toString('base64')

    assert.deepEqual(decodeBufferUploadCommandRequest(value), { ...BUFFER_UPLOAD_START_AND_STOP, sessionID: 2n ** 56n - 1n })
  })

  it('refuses a session id nine bytes long, naming the field', () => {
    const value = Buffer.from(BUFFER_UPLOAD_START_AND_STOP_HEX.replace(/^0108f{16}/, '0109ffffffffffffffff00'), 'hex').toString('base64')

    assert.throws(() => decodeBufferUploadCommandRequest(value), RangeError)
    assert.throws(() => decodeBufferUploadCommandRequest(value), { message: 'The Session ID field is 9 bytes long, but its format takes at most 8 bytes.' })
  })
})
