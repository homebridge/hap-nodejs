import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { SRTPCryptoSuites } from './setupEndpoints.js'
import { decodeSupportedRTPConfiguration, encodeSupportedRTPConfiguration } from './supportedRtpConfiguration.js'

// The legacy class's own bytes at the base, the parity vectors: one suite, both suites delimited, and the Disabled suite alone.
const AES_ONLY = 'AgEA'
const AES_THEN_NONE = 'AgEAAAACAQI='
const NONE_ONLY = 'AgEC'

describe('supportedRtpConfiguration', () => {
  it('encodes AES_CM_128_HMAC_SHA1_80 alone', () => {
    assert.equal(encodeSupportedRTPConfiguration([SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80]), AES_ONLY)
  })

  it('encodes AES_CM_128_HMAC_SHA1_80 then NONE as two delimited items', () => {
    assert.equal(encodeSupportedRTPConfiguration([SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80, SRTPCryptoSuites.NONE]), AES_THEN_NONE)
  })

  it('encodes NONE alone', () => {
    assert.equal(encodeSupportedRTPConfiguration([SRTPCryptoSuites.NONE]), NONE_ONLY)
  })

  it('decodes each vector back to its suites', () => {
    assert.deepEqual(decodeSupportedRTPConfiguration(AES_ONLY), [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80])
    assert.deepEqual(decodeSupportedRTPConfiguration(AES_THEN_NONE), [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80, SRTPCryptoSuites.NONE])
    assert.deepEqual(decodeSupportedRTPConfiguration(NONE_ONLY), [SRTPCryptoSuites.NONE])
  })

  it('refuses to encode an empty suite list', () => {
    assert.throws(() => encodeSupportedRTPConfiguration([]), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(
      'The Supported RTP Configuration needs at least one SRTP Crypto Suite.',
    )))
  })

  it('refuses a suite outside its values and an empty value, naming the field', () => {
    assert.throws(() => decodeSupportedRTPConfiguration('AgED'), { message: 'The SRTP Crypto Suite field holds 3, which is not one of its values.' })
    assert.throws(() => decodeSupportedRTPConfiguration(''), (error: Error) => error.message.includes('The SRTP Crypto Suite field is missing.'))
  })
})
