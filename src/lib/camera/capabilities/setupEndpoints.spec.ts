import type { SetupEndpointsRequest, SetupEndpointsResponse } from './setupEndpoints.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import {
  buildSetupEndpointsTlv,
  SETUP_ENDPOINTS_DISABLED_SUITE,
  SETUP_ENDPOINTS_HUB_ANSWER,
  SETUP_ENDPOINTS_HUB_REQUEST,
  SETUP_ENDPOINTS_NARROW_PORTS,
  SETUP_ENDPOINTS_WITHOUT_PORTS,
} from '../../../test-utils/cameraFixtures.js'
import {
  decodeSetupEndpointsRequest,
  decodeSetupEndpointsResponse,
  encodeSetupEndpointsRequest,
  encodeSetupEndpointsResponse,
  SetupEndpointsStatus,
  SRTPCryptoSuites,
} from './setupEndpoints.js'

// The golden vectors are computed from the R15 tables by an independent TLV8 writer, every integer little-endian at its table width unless a vector says
// otherwise. The hub answer is the one the legacy stream management gives the hub request, which that management's spec asserts byte for byte.
const SESSION = 'a1b2c3d4-0000-4000-8000-0000000000b1'
const FIXTURE_SESSION = '11111111-1111-1111-1111-111111111111'

// The fixture request, buildSetupEndpointsTlv's bytes: session 1111..., 127.0.0.1, ports 5000 and 5001, and a zero key and salt for each stream.
const FIXTURE_REQUEST = 'ARARERERERERERERERERERERAxYBAQACCTEyNy4wLjAuMQMCiBMEAokTBCUBAQACEAAAAAAAAAAAAAAAAAAAAAADDgAAAAAAAAAAAAAAAAAABSUBAQACEAAAAAAAAAAAAAAAAAAAAAADDgAA'
  + 'AAAAAAAAAAAAAAAA'

// The fixture request with its Video RTP port three bytes long.
const WIDE_PORT_REQUEST = 'ARARERERERERERERERERERERAxcBAQACCTEyNy4wLjAuMQMDiBMABAKJEwQlAQEAAhAAAAAAAAAAAAAAAAAAAAAAAw4AAAAAAAAAAAAAAAAAAAUlAQEAAhAAAAAAAAAAAAAAAAAAAAAAAw'
  + '4AAAAAAAAAAAAAAAAAAA=='

// The fixture request with its Session ID fifteen bytes long.
const SHORT_SESSION_REQUEST = 'AQ8REREREREREREREREREREDFgEBAAIJMTI3LjAuMC4xAwKIEwQCiRMEJQEBAAIQAAAAAAAAAAAAAAAAAAAAAAMOAAAAAAAAAAAAAAAAAAAFJQEBAAIQAAAAAAAAAAAAAAAAAAAAAA'
  + 'MOAAAAAAAAAAAAAAAAAAA='

// The fixture request with no SRTP Master Key in its video parameters.
const MISSING_KEY_REQUEST = 'ARARERERERERERERERERERERAxYBAQACCTEyNy4wLjAuMQMCiBMEAokTBBMBAQADDgAAAAAAAAAAAAAAAAAABSUBAQACEAAAAAAAAAAAAAAAAAAAAAADDgAAAAAAAAAAAAAAAAAA'

const ERROR_ANSWER = 'AgEC'
const BUSY_ANSWER = 'ARARERERERERERERERERERERAgEB'
const ERROR_ANSWER_WITH_SESSION = 'ARARERERERERERERERERERERAgEC'

// The bytes from one value to another, inclusive.
function byteRange(first: number, last: number): Buffer {
  return Buffer.from(Array.from({ length: last - first + 1 }, (_, index) => first + index))
}

const HUB_REQUEST: SetupEndpointsRequest = {
  sessionIdentifier: SESSION,
  controllerAddress: {
    addressVersion: 'ipv4',
    address: '192.0.2.19',
    videoRTPPort: 50010,
    audioRTPPort: 50012,
  },
  videoSRTPParameters: {
    cryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
    masterKey: byteRange(0x01, 0x10),
    masterSalt: byteRange(0x11, 0x1E),
  },
  audioSRTPParameters: {
    cryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
    masterKey: byteRange(0x21, 0x30),
    masterSalt: byteRange(0x31, 0x3E),
  },
}

const HUB_ANSWER: SetupEndpointsResponse = {
  status: SetupEndpointsStatus.SUCCESS,
  sessionIdentifier: SESSION,
  accessoryAddress: {
    addressVersion: 'ipv4',
    address: '192.0.2.130',
    videoRTPPort: 51010,
    audioRTPPort: 51012,
  },
  videoSRTPParameters: {
    cryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
    masterKey: byteRange(0xA1, 0xB0),
    masterSalt: byteRange(0xB1, 0xBE),
  },
  audioSRTPParameters: {
    cryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
    masterKey: byteRange(0xC1, 0xD0),
    masterSalt: byteRange(0xD1, 0xDE),
  },
  videoSSRC: 0x0A0B0C0D,
  audioSSRC: 0x0E0F1011,
}

describe('setup endpoints', () => {
  it('decodes a hub request into its model', () => {
    assert.deepEqual(decodeSetupEndpointsRequest(SETUP_ENDPOINTS_HUB_REQUEST), HUB_REQUEST)
  })

  it('encodes a hub request back to its bytes', () => {
    assert.equal(encodeSetupEndpointsRequest(HUB_REQUEST), SETUP_ENDPOINTS_HUB_REQUEST)
  })

  it('decodes and re-encodes the fixture request byte for byte', () => {
    assert.equal(buildSetupEndpointsTlv(), FIXTURE_REQUEST)
    assert.equal(encodeSetupEndpointsRequest(decodeSetupEndpointsRequest(FIXTURE_REQUEST)), FIXTURE_REQUEST)
  })

  it('reads one-byte ports and an ipv6 address', () => {
    assert.deepEqual(decodeSetupEndpointsRequest(SETUP_ENDPOINTS_NARROW_PORTS).controllerAddress, {
      addressVersion: 'ipv6',
      address: 'fe80::1',
      videoRTPPort: 80,
      audioRTPPort: 81,
    })
  })

  it('reads the disabled suite\'s absent and empty keys and salts as zero-length', () => {
    const request = decodeSetupEndpointsRequest(SETUP_ENDPOINTS_DISABLED_SUITE)
    const disabled = {
      cryptoSuite: SRTPCryptoSuites.NONE,
      masterKey: Buffer.alloc(0),
      masterSalt: Buffer.alloc(0),
    }

    assert.deepEqual(request, {
      sessionIdentifier: '44444444-4444-4444-4444-444444444444',
      controllerAddress: {
        addressVersion: 'ipv4',
        address: '10.0.0.2',
        videoRTPPort: 6000,
        audioRTPPort: 6002,
      },
      videoSRTPParameters: disabled,
      audioSRTPParameters: disabled,
    })
  })

  it('refuses a port wider than its format, naming the field', () => {
    assert.throws(() => decodeSetupEndpointsRequest(WIDE_PORT_REQUEST), RangeError)
    assert.throws(() => decodeSetupEndpointsRequest(WIDE_PORT_REQUEST), { message: 'The Video RTP port field is 3 bytes long, but its format takes at most 2 bytes.' })
  })

  it('refuses a session identifier shorter than sixteen bytes, naming the field', () => {
    assert.throws(() => decodeSetupEndpointsRequest(SHORT_SESSION_REQUEST), RangeError)
    assert.throws(() => decodeSetupEndpointsRequest(SHORT_SESSION_REQUEST), { message: 'The Session ID field is 15 bytes long, but its format takes 16 bytes.' })
  })

  it('refuses a request without its ports, naming the field', () => {
    assert.throws(() => decodeSetupEndpointsRequest(SETUP_ENDPOINTS_WITHOUT_PORTS), TypeError)
    assert.throws(() => decodeSetupEndpointsRequest(SETUP_ENDPOINTS_WITHOUT_PORTS), (error: Error) => error.message.includes('The Video RTP port field is missing.'))
  })

  it('refuses a request without a master key under a suite that needs one, naming the field', () => {
    assert.throws(() => decodeSetupEndpointsRequest(MISSING_KEY_REQUEST), TypeError)
    assert.throws(() => decodeSetupEndpointsRequest(MISSING_KEY_REQUEST), (error: Error) => error.message.includes('The SRTP Master Key field is missing.'))
  })

  it('encodes and decodes a hub answer', () => {
    assert.equal(encodeSetupEndpointsResponse(HUB_ANSWER), SETUP_ENDPOINTS_HUB_ANSWER)
    assert.deepEqual(decodeSetupEndpointsResponse(SETUP_ENDPOINTS_HUB_ANSWER), HUB_ANSWER)
  })

  it('encodes an error without a session, and a busy and an error with one', () => {
    assert.equal(encodeSetupEndpointsResponse({ status: SetupEndpointsStatus.ERROR }), ERROR_ANSWER)
    assert.equal(encodeSetupEndpointsResponse({ status: SetupEndpointsStatus.BUSY, sessionIdentifier: FIXTURE_SESSION }), BUSY_ANSWER)
    assert.equal(encodeSetupEndpointsResponse({ status: SetupEndpointsStatus.ERROR, sessionIdentifier: FIXTURE_SESSION }), ERROR_ANSWER_WITH_SESSION)
  })

  it('refuses a status outside its values, naming the field', () => {
    assert.throws(() => decodeSetupEndpointsResponse('AgED'), RangeError)
    assert.throws(() => decodeSetupEndpointsResponse('AgED'), (error: Error) => error.message.includes('The Status field holds 3, which is not one of its values.'))
  })
})
