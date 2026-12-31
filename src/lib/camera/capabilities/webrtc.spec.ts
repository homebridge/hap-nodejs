import type {
  WebRTCICECandidate,
  WebRTCProvideAnswerRequest,
  WebRTCReofferRequest,
  WebRTCReofferResponse,
  WebRTCSessionStatusResponse,
  WebRTCSolicitOfferRequest,
  WebRTCSolicitOfferResponse,
  WebRTCStreamingControlRequest,
  WebRTCUpdateSessionRequest,
} from './webrtc.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import {
  decodeWebRTCProvideAnswerRequest,
  decodeWebRTCReofferRequest,
  decodeWebRTCReofferResponse,
  decodeWebRTCSessionStatusResponse,
  decodeWebRTCSolicitOfferRequest,
  decodeWebRTCSolicitOfferResponse,
  decodeWebRTCStreamingControlRequest,
  decodeWebRTCUpdateSessionRequest,
  encodeWebRTCProvideAnswerRequest,
  encodeWebRTCReofferRequest,
  encodeWebRTCReofferResponse,
  encodeWebRTCSessionStatusResponse,
  encodeWebRTCSolicitOfferRequest,
  encodeWebRTCSolicitOfferResponse,
  encodeWebRTCStreamingControlRequest,
  encodeWebRTCUpdateSessionRequest,
  WebRTCSolicitOfferStatus,
  WebRTCStreamingCommand,
  WebRTCStreamingStatus,
} from './webrtc.js'

// The golden vectors are computed from the spec's tables by an independent TLV8 writer, every integer little-endian at its table width.
const SESSION = 'e7f1c3a2-5b4d-4e6f-9a8b-0c1d2e3f4a5b'
const P53 = 2n ** 53n + 1n
const MAX64 = 2n ** 64n - 1n
const KEY_16 = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex')
const KEY_16_REVERSED = Buffer.from('0f0e0d0c0b0a09080706050403020100', 'hex')
// An offer long enough that its SDP Offer item fragments.
const SDP_OFFER = `v=0\r\n${'a=x\r\n'.repeat(60)}`
const SDP_ANSWER = 'v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n'

const ICE_1: WebRTCICECandidate = {
  candidate: 'candidate:1 1 udp 2130706431 192.168.1.10 50000 typ host',
  sdpMid: '0',
  sdpMLineIndex: 0,
}
const ICE_2: WebRTCICECandidate = { candidate: 'candidate:2 1 udp 1694498815 203.0.113.7 50001 typ srflx' }

const SOLICIT_OFFER_REQUEST: WebRTCSolicitOfferRequest = {
  options: { sframeEnabled: true },
}
const SOLICIT_OFFER_REQUEST_HEX = '0103010101'

const SOLICIT_OFFER_RESPONSE: WebRTCSolicitOfferResponse = {
  status: WebRTCSolicitOfferStatus.SUCCESS,
  sessionIdentifier: SESSION,
  sdpOffer: SDP_OFFER,
  additionalCandidates: [ICE_1, ICE_2],
  sframeConfiguration: { key: KEY_16, kid: MAX64 },
}
const SOLICIT_OFFER_RESPONSE_HEX = '0110e7f1c3a25b4d4e6f9a8b0c1d2e3f4a5b02ff763d300d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a61'
  + '3d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d'
  + '780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d78'
  + '0d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d'
  + '0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a0232613d78'
  + '0d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a613d780d0a0341013863616e6469'
  + '646174653a312031207564702032313330373036343331203139322e3136382e312e31302035303030302074797020686f73740201300302'
  + '00000000033a013863616e6469646174653a322031207564702031363934343938383135203230332e302e3131332e372035303030312074'
  + '7970207372666c78040100051c0110000102030405060708090a0b0c0d0e0f0208ffffffffffffffff'

const SOLICIT_OFFER_RESPONSE_PRIVACY: WebRTCSolicitOfferResponse = { status: WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE }
const SOLICIT_OFFER_RESPONSE_PRIVACY_HEX = '040101'

const PROVIDE_ANSWER_REQUEST: WebRTCProvideAnswerRequest = {
  sessionIdentifier: SESSION,
  sdpAnswer: SDP_ANSWER,
  additionalCandidates: [ICE_1],
}
const PROVIDE_ANSWER_REQUEST_HEX = '0110e7f1c3a25b4d4e6f9a8b0c1d2e3f4a5b0229763d300d0a6f3d2d2031203120494e2049503420302e302e302e300d0a733d2d0d0a743d'
  + '3020300d0a0341013863616e6469646174653a312031207564702032313330373036343331203139322e3136382e312e3130203530303030'
  + '2074797020686f737402013003020000'

const SESSION_STATUS_RESPONSE: WebRTCSessionStatusResponse = { sessionIdentifier: SESSION, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER }
const SESSION_STATUS_RESPONSE_HEX = '0110e7f1c3a25b4d4e6f9a8b0c1d2e3f4a5b020101'

const STREAMING_CONTROL_REQUEST: WebRTCStreamingControlRequest = { sessionIdentifier: SESSION, command: WebRTCStreamingCommand.END }
const STREAMING_CONTROL_REQUEST_HEX = '0110e7f1c3a25b4d4e6f9a8b0c1d2e3f4a5b020101'

const REOFFER_REQUEST: WebRTCReofferRequest = {
  sessionIdentifier: SESSION,
  sdpOffer: SDP_ANSWER,
  options: { sframeEnabled: false },
}
const REOFFER_REQUEST_HEX = '0110e7f1c3a25b4d4e6f9a8b0c1d2e3f4a5b0229763d300d0a6f3d2d2031203120494e2049503420302e302e302e300d0a733d2d0d0a743d'
  + '3020300d0a0303010100'

const REOFFER_RESPONSE: WebRTCReofferResponse = {
  sessionIdentifier: SESSION,
  status: WebRTCStreamingStatus.SUCCESS,
  sdpAnswer: SDP_ANSWER,
  sframeConfiguration: { key: KEY_16, kid: P53 },
}
const REOFFER_RESPONSE_HEX = '0110e7f1c3a25b4d4e6f9a8b0c1d2e3f4a5b0229763d300d0a6f3d2d2031203120494e2049503420302e302e302e300d0a733d2d0d0a743d'
  + '3020300d0a030100041c0110000102030405060708090a0b0c0d0e0f02080100000000002000'

const REOFFER_RESPONSE_BUSY: WebRTCReofferResponse = { sessionIdentifier: SESSION, status: WebRTCStreamingStatus.BUSY }
const REOFFER_RESPONSE_BUSY_HEX = '0110e7f1c3a25b4d4e6f9a8b0c1d2e3f4a5b030102'

const UPDATE_SESSION_REQUEST: WebRTCUpdateSessionRequest = {
  sessionIdentifier: SESSION,
  receiveKeysToAdd: [
    { key: KEY_16, kid: 1n },
    { key: KEY_16_REVERSED, kid: P53 },
  ],
  receiveKIDsToRemove: [
    { kid: 0n },
    { kid: MAX64 },
  ],
}
const UPDATE_SESSION_REQUEST_HEX = '0110e7f1c3a25b4d4e6f9a8b0c1d2e3f4a5b021c0110000102030405060708090a0b0c0d0e0f020801000000000000000000021c01100f0e'
  + '0d0c0b0a0908070605040302010002080100000000002000030a010800000000000000000000030a0108ffffffffffffffff'

// The provide answer write with its candidate's SDP MLine Index one byte long, every enclosing length recomputed.
const ONE_BYTE_SDP_MLINE_INDEX_PROVIDE_ANSWER_HEX = '0110e7f1c3a25b4d4e6f9a8b0c1d2e3f4a5b0229763d300d0a6f3d2d2031203120494e2049503420302e302e302e300d0a733d2d0d0a743d'
  + '3020300d0a0340013863616e6469646174653a312031207564702032313330373036343331203139322e3136382e312e3130203530303030'
  + '2074797020686f7374020130030100'

describe('webrtc', () => {
  it('encodes and decodes a solicit offer request', () => {
    const value = Buffer.from(SOLICIT_OFFER_REQUEST_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeWebRTCSolicitOfferRequest(SOLICIT_OFFER_REQUEST), 'base64').toString('hex'), SOLICIT_OFFER_REQUEST_HEX)
    assert.deepEqual(decodeWebRTCSolicitOfferRequest(value), SOLICIT_OFFER_REQUEST)
  })

  it('encodes and decodes a solicit offer response, its sdp offer item fragmenting', () => {
    const value = Buffer.from(SOLICIT_OFFER_RESPONSE_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeWebRTCSolicitOfferResponse(SOLICIT_OFFER_RESPONSE), 'base64').toString('hex'), SOLICIT_OFFER_RESPONSE_HEX)
    assert.deepEqual(decodeWebRTCSolicitOfferResponse(value), SOLICIT_OFFER_RESPONSE)
  })

  it('encodes and decodes a solicit offer response with privacy mode active', () => {
    const value = Buffer.from(SOLICIT_OFFER_RESPONSE_PRIVACY_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeWebRTCSolicitOfferResponse(SOLICIT_OFFER_RESPONSE_PRIVACY), 'base64').toString('hex'), SOLICIT_OFFER_RESPONSE_PRIVACY_HEX)
    assert.deepEqual(decodeWebRTCSolicitOfferResponse(value), SOLICIT_OFFER_RESPONSE_PRIVACY)
  })

  it('encodes and decodes a provide answer request', () => {
    const value = Buffer.from(PROVIDE_ANSWER_REQUEST_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeWebRTCProvideAnswerRequest(PROVIDE_ANSWER_REQUEST), 'base64').toString('hex'), PROVIDE_ANSWER_REQUEST_HEX)
    assert.deepEqual(decodeWebRTCProvideAnswerRequest(value), PROVIDE_ANSWER_REQUEST)
  })

  it('encodes and decodes a session status response', () => {
    const value = Buffer.from(SESSION_STATUS_RESPONSE_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeWebRTCSessionStatusResponse(SESSION_STATUS_RESPONSE), 'base64').toString('hex'), SESSION_STATUS_RESPONSE_HEX)
    assert.deepEqual(decodeWebRTCSessionStatusResponse(value), SESSION_STATUS_RESPONSE)
  })

  it('encodes and decodes a streaming control request', () => {
    const value = Buffer.from(STREAMING_CONTROL_REQUEST_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeWebRTCStreamingControlRequest(STREAMING_CONTROL_REQUEST), 'base64').toString('hex'), STREAMING_CONTROL_REQUEST_HEX)
    assert.deepEqual(decodeWebRTCStreamingControlRequest(value), STREAMING_CONTROL_REQUEST)
  })

  it('encodes and decodes a reoffer request', () => {
    const value = Buffer.from(REOFFER_REQUEST_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeWebRTCReofferRequest(REOFFER_REQUEST), 'base64').toString('hex'), REOFFER_REQUEST_HEX)
    assert.deepEqual(decodeWebRTCReofferRequest(value), REOFFER_REQUEST)
  })

  it('encodes and decodes a reoffer response', () => {
    const value = Buffer.from(REOFFER_RESPONSE_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeWebRTCReofferResponse(REOFFER_RESPONSE), 'base64').toString('hex'), REOFFER_RESPONSE_HEX)
    assert.deepEqual(decodeWebRTCReofferResponse(value), REOFFER_RESPONSE)
  })

  it('encodes and decodes a busy reoffer response', () => {
    const value = Buffer.from(REOFFER_RESPONSE_BUSY_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeWebRTCReofferResponse(REOFFER_RESPONSE_BUSY), 'base64').toString('hex'), REOFFER_RESPONSE_BUSY_HEX)
    assert.deepEqual(decodeWebRTCReofferResponse(value), REOFFER_RESPONSE_BUSY)
  })

  it('encodes and decodes an update session request', () => {
    const value = Buffer.from(UPDATE_SESSION_REQUEST_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeWebRTCUpdateSessionRequest(UPDATE_SESSION_REQUEST), 'base64').toString('hex'), UPDATE_SESSION_REQUEST_HEX)
    assert.deepEqual(decodeWebRTCUpdateSessionRequest(value), UPDATE_SESSION_REQUEST)
  })

  it('ignores an unknown tag', () => {
    const value = Buffer.from(`${SOLICIT_OFFER_REQUEST_HEX}ff0100`, 'hex').toString('base64')

    assert.deepEqual(decodeWebRTCSolicitOfferRequest(value), SOLICIT_OFFER_REQUEST)
  })

  it('decodes a solicit offer request without its options, the empty value among them, as not requesting sframe', () => {
    const unknownTagAlone = Buffer.from('ff0100', 'hex').toString('base64')

    assert.deepEqual(decodeWebRTCSolicitOfferRequest(''), {
      options: { sframeEnabled: false },
    })
    assert.deepEqual(decodeWebRTCSolicitOfferRequest(unknownTagAlone), {
      options: { sframeEnabled: false },
    })
  })

  it('refuses a solicit offer request whose options are empty, naming the sframe enabled field', () => {
    const value = Buffer.from(SOLICIT_OFFER_REQUEST_HEX.replace(/^0103010101/, '0100'), 'hex').toString('base64')

    assert.throws(() => decodeWebRTCSolicitOfferRequest(value), (error: Error) => error.message.includes('The SFrame Enabled field is missing.'))
  })

  it('decodes a reoffer request without its options as not requesting sframe', () => {
    const value = Buffer.from(REOFFER_REQUEST_HEX.replace(/0303010100$/, ''), 'hex').toString('base64')

    assert.deepEqual(decodeWebRTCReofferRequest(value), {
      ...REOFFER_REQUEST,
      options: { sframeEnabled: false },
    })
  })

  it('refuses a reoffer request without its session identifier or its sdp offer, or with empty options, naming the field', () => {
    const withoutSessionIdentifier = Buffer.from(REOFFER_REQUEST_HEX.replace(`0110${SESSION.replaceAll('-', '')}`, ''), 'hex').toString('base64')
    const withoutSDPOffer = Buffer.from(REOFFER_REQUEST_HEX.replace(`0229${Buffer.from(SDP_ANSWER).toString('hex')}`, ''), 'hex').toString('base64')
    const withEmptyOptions = Buffer.from(REOFFER_REQUEST_HEX.replace(/0303010100$/, '0300'), 'hex').toString('base64')

    assert.throws(() => decodeWebRTCReofferRequest(withoutSessionIdentifier), (error: Error) => error.message.includes('The Session Identifier field is missing.'))
    assert.throws(() => decodeWebRTCReofferRequest(withoutSDPOffer), (error: Error) => error.message.includes('The SDP Offer field is missing.'))
    assert.throws(() => decodeWebRTCReofferRequest(withEmptyOptions), (error: Error) => error.message.includes('The SFrame Enabled field is missing.'))
  })

  it('decodes a provide answer request whose sdp mline index is one byte long', () => {
    const value = Buffer.from(ONE_BYTE_SDP_MLINE_INDEX_PROVIDE_ANSWER_HEX, 'hex').toString('base64')

    assert.deepEqual(decodeWebRTCProvideAnswerRequest(value), PROVIDE_ANSWER_REQUEST)
  })

  it('refuses an sdp mline index three bytes long, naming the field', () => {
    const value = Buffer.from(PROVIDE_ANSWER_REQUEST_HEX.replace('0341', '0342').replace(/03020000$/, '0303000000'), 'hex').toString('base64')

    assert.throws(() => decodeWebRTCProvideAnswerRequest(value), RangeError)
    assert.throws(() => decodeWebRTCProvideAnswerRequest(value), { message: 'The SDP MLine Index field is 3 bytes long, but its format takes at most 2 bytes.' })
  })
})
