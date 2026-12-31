import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import { SRTP_MASTER_KEY, SRTP_MASTER_SALT } from '../../../test-utils/cameraFixtures.js'
import { applyKeystream, createKeystreamCipher, deriveSessionKey } from './keystream.js'

// RFC 3711 appendix B.2: the AES-CM keystream of a session key over the counter blocks that count up from an offset, the salt already shifted into it.
const B2_SESSION_KEY = Buffer.from('2b7e151628aed2a6abf7158809cf4f3c', 'hex')
const B2_OFFSET = Buffer.from('f0f1f2f3f4f5f6f7f8f9fafbfcfd0000', 'hex')
const B2_SEGMENT_BLOCKS = 0xFF02
const B2_BLOCKS: [block: number, keystream: string][] = [
  [0x0000, 'e03ead0935c95e80e166b16dd92b4eb4'],
  [0x0001, 'd23513162b02d0f72a43a2fe4a5f97ab'],
  [0x0002, '41e95b3bb0a2e8dd477901e4fca894c0'],
  [0xFEFF, 'ec8cdf7398607cb0f2d21675ea9ea1e4'],
  [0xFF00, '362b7c3c6773516318a077d7fc5073ae'],
  [0xFF01, '6a2cc3787889374fbeb4c81b17ba6c44'],
]

// RFC 3711 appendix B.3: the session values SRTP_MASTER_KEY and SRTP_MASTER_SALT derive at index 0, the authentication label run out to the octets the
// RFC prints rather than to its HMAC key's length.
const B3_CIPHER_KEY = 'c61e7a93744f39ee10734afe3ff7a087'
const B3_CIPHER_SALT = '30cbbc08863d8c85d49db34a9ae1'
const B3_AUTH_KEY = 'cebe321f6ff7716b6fd4ab49af256a156d38baa48f0a0acf3c34e2359e6cdbcee049646c43d9327ad175578ef72270986371c10c9a369ac2f94a8c5fbcdddc25'
  + '6d6e919a48b610ef17c2041e474035766b68642c59bbfc2f34db60dbdfb2'

describe('srtp keystream', () => {
  it('reproduces appendix B.2\'s keystream at each block it prints, through a counter buffer smaller than the segment', () => {
    const segment = Buffer.alloc(B2_SEGMENT_BLOCKS * 16)
    const counters = Buffer.alloc(96 * 16)

    applyKeystream(createKeystreamCipher(B2_SESSION_KEY), B2_OFFSET, segment, counters)

    for (const [block, keystream] of B2_BLOCKS) {
      assert.equal(segment.subarray(block * 16, block * 16 + 16).toString('hex'), keystream)
    }
  })

  it('derives appendix B.3\'s cipher key under label 0', () => {
    assert.equal(deriveSessionKey(SRTP_MASTER_KEY, SRTP_MASTER_SALT, 0, 16).toString('hex'), B3_CIPHER_KEY)
  })

  it('derives appendix B.3\'s cipher salt under label 2', () => {
    assert.equal(deriveSessionKey(SRTP_MASTER_KEY, SRTP_MASTER_SALT, 2, 14).toString('hex'), B3_CIPHER_SALT)
  })

  it('derives appendix B.3\'s authentication octets under label 1', () => {
    assert.equal(deriveSessionKey(SRTP_MASTER_KEY, SRTP_MASTER_SALT, 1, B3_AUTH_KEY.length / 2).toString('hex'), B3_AUTH_KEY)
  })
})
