import { describe, it } from 'node:test'

import { expect } from 'vitest'

import { SRTPCryptoSuites } from './setupEndpoints.js'
import { decodeSupportedRTPConfiguration, encodeSupportedRTPConfiguration } from './supportedRtpConfiguration.js'

// The legacy class's own bytes at the base, the parity vectors: one suite, both suites delimited, and the Disabled suite alone.
const AES_ONLY = 'AgEA'
const AES_THEN_NONE = 'AgEAAAACAQI='
const NONE_ONLY = 'AgEC'

describe('supportedRtpConfiguration', () => {
  it('encodes AES_CM_128_HMAC_SHA1_80 alone', () => {
    expect(encodeSupportedRTPConfiguration([SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80])).toBe(AES_ONLY)
  })

  it('encodes AES_CM_128_HMAC_SHA1_80 then NONE as two delimited items', () => {
    expect(encodeSupportedRTPConfiguration([SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80, SRTPCryptoSuites.NONE])).toBe(AES_THEN_NONE)
  })

  it('encodes NONE alone', () => {
    expect(encodeSupportedRTPConfiguration([SRTPCryptoSuites.NONE])).toBe(NONE_ONLY)
  })

  it('decodes each vector back to its suites', () => {
    expect(decodeSupportedRTPConfiguration(AES_ONLY)).toEqual([SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80])
    expect(decodeSupportedRTPConfiguration(AES_THEN_NONE)).toEqual([SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80, SRTPCryptoSuites.NONE])
    expect(decodeSupportedRTPConfiguration(NONE_ONLY)).toEqual([SRTPCryptoSuites.NONE])
  })

  it('refuses to encode an empty suite list', () => {
    expect(() => encodeSupportedRTPConfiguration([])).toThrow(new RangeError('The Supported RTP Configuration needs at least one SRTP Crypto Suite.'))
  })

  it('refuses a suite outside its values and an empty value, naming the field', () => {
    expect(() => decodeSupportedRTPConfiguration('AgED')).toThrow('The SRTP Crypto Suite field holds 3, which is not one of its values.')
    expect(() => decodeSupportedRTPConfiguration('')).toThrow('The SRTP Crypto Suite field is missing.')
  })
})
