import type { RTPStreamingControlRequest, RTPStreamingControlResponse } from './rtpStreaming.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import {
  decodeRTPStreamingControlRequest,
  decodeRTPStreamingControlResponse,
  encodeRTPStreamingControlRequest,
  encodeRTPStreamingControlResponse,
  RTPStreamingCommand,
  RTPStreamingStatus,
} from './rtpStreaming.js'

// The golden vectors are computed from the spec's tables by an independent TLV8 writer, every integer little-endian at its table width.
const SESSION = 'e7f1c3a2-5b4d-4e6f-9a8b-0c1d2e3f4a5b'

const RTP_STREAMING_CONTROL_START: RTPStreamingControlRequest = {
  sessionIdentifier: SESSION,
  command: RTPStreamingCommand.START,
  videoTier: 2,
  videoSSRC: 0x9A3F1C27,
  audioTier: 1,
  audioSSRC: 4294967295,
}
const RTP_STREAMING_CONTROL_START_HEX = '0110e7f1c3a25b4d4e6f9a8b0c1d2e3f4a5b0201020304020000000404271c3f9a0504010000000604ffffffff'

const RTP_STREAMING_CONTROL_END: RTPStreamingControlRequest = { sessionIdentifier: SESSION, command: RTPStreamingCommand.END }
const RTP_STREAMING_CONTROL_END_HEX = '0110e7f1c3a25b4d4e6f9a8b0c1d2e3f4a5b020101'

const RTP_STREAMING_CONTROL_RESPONSE: RTPStreamingControlResponse = { sessionIdentifier: SESSION, status: RTPStreamingStatus.NO_SUCH_STREAM }
const RTP_STREAMING_CONTROL_RESPONSE_HEX = '0110e7f1c3a25b4d4e6f9a8b0c1d2e3f4a5b020102'

// The start with its Video Tier three bytes long.
const THREE_BYTE_VIDEO_TIER_START_HEX = '0110e7f1c3a25b4d4e6f9a8b0c1d2e3f4a5b02010203030200000404271c3f9a0504010000000604ffffffff'

// A start of the shape a hub writes, its Video Tier and Audio Tier each one byte long.
const HUB_START: RTPStreamingControlRequest = {
  sessionIdentifier: 'a1b2c3d4-0000-4000-8000-0000000000c1',
  command: RTPStreamingCommand.START,
  videoTier: 3,
  videoSSRC: 0xC1C2C3C4,
  audioTier: 1,
  audioSSRC: 0xD1D2D3D4,
}
const HUB_START_HEX = '0110a1b2c3d40000400080000000000000c10201020301030404c4c3c2c10501010604d4d3d2d1'

describe('rtp streaming', () => {
  it('encodes and decodes a start', () => {
    const value = Buffer.from(RTP_STREAMING_CONTROL_START_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeRTPStreamingControlRequest(RTP_STREAMING_CONTROL_START), 'base64').toString('hex'), RTP_STREAMING_CONTROL_START_HEX)
    assert.deepEqual(decodeRTPStreamingControlRequest(value), RTP_STREAMING_CONTROL_START)
  })

  it('encodes and decodes an end', () => {
    const value = Buffer.from(RTP_STREAMING_CONTROL_END_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeRTPStreamingControlRequest(RTP_STREAMING_CONTROL_END), 'base64').toString('hex'), RTP_STREAMING_CONTROL_END_HEX)
    assert.deepEqual(decodeRTPStreamingControlRequest(value), RTP_STREAMING_CONTROL_END)
  })

  it('encodes and decodes a status', () => {
    const value = Buffer.from(RTP_STREAMING_CONTROL_RESPONSE_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeRTPStreamingControlResponse(RTP_STREAMING_CONTROL_RESPONSE), 'base64').toString('hex'), RTP_STREAMING_CONTROL_RESPONSE_HEX)
    assert.deepEqual(decodeRTPStreamingControlResponse(value), RTP_STREAMING_CONTROL_RESPONSE)
  })

  it('ignores an unknown tag', () => {
    const value = Buffer.from(`${RTP_STREAMING_CONTROL_START_HEX}ff0100`, 'hex').toString('base64')

    assert.deepEqual(decodeRTPStreamingControlRequest(value), RTP_STREAMING_CONTROL_START)
  })

  it('refuses a write without its session identifier, naming the field', () => {
    const value = Buffer.from(RTP_STREAMING_CONTROL_START_HEX.replace(/^0110[0-9a-f]{32}/, ''), 'hex').toString('base64')

    assert.throws(() => decodeRTPStreamingControlRequest(value), (error: Error) => error.message.includes('The Session Identifier field is missing.'))
  })

  it('decodes a start whose video tier is three bytes long', () => {
    const value = Buffer.from(THREE_BYTE_VIDEO_TIER_START_HEX, 'hex').toString('base64')

    assert.deepEqual(decodeRTPStreamingControlRequest(value), RTP_STREAMING_CONTROL_START)
  })

  it('decodes a start from a hub, both tiers one byte long', () => {
    const value = Buffer.from(HUB_START_HEX, 'hex').toString('base64')

    assert.deepEqual(decodeRTPStreamingControlRequest(value), HUB_START)
  })

  it('refuses a video tier five bytes long, naming the field', () => {
    const value = Buffer.from(RTP_STREAMING_CONTROL_START_HEX.replace('030402000000', '03050200000000'), 'hex').toString('base64')

    assert.throws(() => decodeRTPStreamingControlRequest(value), RangeError)
    assert.throws(() => decodeRTPStreamingControlRequest(value), { message: 'The Video Tier field is 5 bytes long, but its format takes at most 4 bytes.' })
  })
})
