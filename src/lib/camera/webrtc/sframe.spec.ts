import type { SFrameVector } from '../../../test-utils/sframeVectors.js'
import type { SFrameStreamKeys, SFrameSuite } from './sframe.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { describe, it } from 'node:test'

import { openSFrameReference, SFRAME_VECTORS } from '../../../test-utils/sframeVectors.js'
import {
  deriveStreamKeys,
  openSFrame,
  readSFrameHeader,
  sealSFrame,
  SFRAME_AUDIO_SUITE,
  SFRAME_VIDEO_SUITE,
  sframeHeader,
  sframeNonce,
  sframePayloads,
  SFrameSealer,
} from './sframe.js'

const SESSION_KEY = Buffer.from(SFRAME_VECTORS.sessionKey, 'hex')

// The counters a stream's sealer reaches by counting from zero in a row's time; the vectors' wider counters are sealed at their named counter.
const COUNTED_LIMIT = 1024n

// The suite a vector names.
function suiteOf(vector: SFrameVector): SFrameSuite {
  return vector.suite === SFRAME_VIDEO_SUITE.identifier
    ? SFRAME_VIDEO_SUITE
    : SFRAME_AUDIO_SUITE
}

// The keys of a vector's stream, under the vectors' session key.
function keysOf(vector: SFrameVector): ReturnType<typeof deriveStreamKeys> {
  return deriveStreamKeys({
    keyId: vector.keyId,
    sessionKey: SESSION_KEY,
    ssrc: vector.ssrc,
    suite: suiteOf(vector),
  })
}

// A vector's plaintext.
function plaintextOf(vector: SFrameVector): Buffer {
  return Buffer.from(SFRAME_VECTORS.plaintexts[vector.plaintext], 'hex')
}

// A vector's ciphertext opened under the suite's own opener.
function openVector(vector: SFrameVector, ciphertext: Buffer): Buffer | undefined {
  return openSFrameReference({
    ciphertext,
    sessionKey: SESSION_KEY,
    ssrc: vector.ssrc,
    suite: vector.suite,
    tagLength: vector.tagLength,
  })
}

// A ciphertext opened under the module's own opener, its header read first, as a reader of a viewer's packets opens one.
function opened(keys: SFrameStreamKeys, ciphertext: Buffer): Buffer | undefined {
  const header = readSFrameHeader(ciphertext)

  return header && openSFrame(keys, header, ciphertext)
}

describe('sframe', () => {
  it('makes every vector\'s stream secret, keys, salt, nonce, header, tag and ciphertext, a sealer counting from zero and the sealing at a named counter alike', () => {
    for (const vector of SFRAME_VECTORS.vectors) {
      const keys = keysOf(vector)
      const plaintext = plaintextOf(vector)

      assert.equal(keys.secret.toString('hex'), vector.streamSecret)
      assert.equal(keys.encryptionKey.toString('hex'), vector.encryptionKey)
      assert.equal(keys.authenticationKey.toString('hex'), vector.authenticationKey)
      assert.equal(keys.salt.toString('hex'), vector.salt)
      assert.equal(sframeNonce(keys.salt, vector.counter).toString('hex'), vector.nonce)
      assert.equal(sframeHeader(vector.keyId, vector.counter).toString('hex'), vector.header)

      const ciphertext = sealSFrame(keys, vector.counter, plaintext)

      assert.equal(ciphertext.toString('hex'), vector.ciphertext)
      assert.equal(ciphertext.subarray(ciphertext.length - vector.tagLength).toString('hex'), vector.tag)
    }

    const counted = SFRAME_VECTORS.vectors.filter(vector => vector.counter < COUNTED_LIMIT)

    for (const vector of counted) {
      const plaintext = plaintextOf(vector)
      const sealer = new SFrameSealer(keysOf(vector))

      for (let count = 0n; count < vector.counter; count++) {
        sealer.seal(plaintext)
      }

      assert.equal(sealer.seal(plaintext).toString('hex'), vector.ciphertext)
    }

    assert.ok(counted.length > 0)
    assert.ok(counted.length < SFRAME_VECTORS.vectors.length)
    assert.equal(
      sealSFrame(keysOf(SFRAME_VECTORS.vectors[0]), 0xFFFFFFFFFFFFFFFFn, Buffer.from('frame')).subarray(0, 17).toString('hex'),
      `ff${SFRAME_VECTORS.vectors[0].keyId.toString(16)}ffffffffffffffff`,
    )
    assert.throws(() => sealSFrame(keysOf(SFRAME_VECTORS.vectors[0]), 0x10000000000000000n, Buffer.from('frame')), RangeError)
  })

  it('seals what opens under the suite\'s own opener to its frame, which refuses a changed header octet, ciphertext octet or tag octet', () => {
    const sessionKey = randomBytes(32)

    for (const suite of [SFRAME_VIDEO_SUITE, SFRAME_AUDIO_SUITE]) {
      const sealer = new SFrameSealer(deriveStreamKeys({
        keyId: 0x1234568000n,
        sessionKey,
        ssrc: 0x01020304,
        suite,
      }))

      for (const length of [1, 9, 300, 4000]) {
        const frame = randomBytes(length)
        const ciphertext = sealer.seal(frame)
        const open = (sealed: Buffer): Buffer | undefined => openSFrameReference({
          ciphertext: sealed,
          sessionKey,
          ssrc: 0x01020304,
          suite: suite.identifier,
          tagLength: suite.tagLength,
        })

        assert.equal(open(ciphertext)?.equals(frame), true)

        for (const offset of [
          0,
          1,
          ciphertext.length - suite.tagLength - 1,
          ciphertext.length - 1,
        ]) {
          const changed = Buffer.from(ciphertext)

          changed[offset] ^= 0x01
          assert.equal(open(changed), undefined)
        }
      }
    }

    for (const vector of SFRAME_VECTORS.vectors) {
      const ciphertext = Buffer.from(vector.ciphertext, 'hex')
      const headerLength = vector.header.length / 2

      assert.equal(openVector(vector, ciphertext)?.equals(plaintextOf(vector)), true)

      for (const offset of [headerLength - 1, headerLength, ciphertext.length - 1]) {
        const changed = Buffer.from(ciphertext)

        changed[offset] ^= 0x80
        assert.equal(openVector(vector, changed), undefined)
      }
    }
  })

  it('cuts a ciphertext into the vectors\' payloads at their size, each put back giving the ciphertext, one that fits a payload behind 0xc0', () => {
    for (const vector of SFRAME_VECTORS.vectors) {
      const ciphertext = Buffer.from(vector.ciphertext, 'hex')
      const payloads = sframePayloads(ciphertext, SFRAME_VECTORS.rtpPayloadSize)
      const octets = payloads.length === 1
        ? [0xC0]
        : [
            0x80,
            ...Array.from({ length: payloads.length - 2 }).fill(0x00),
            0x40,
          ]

      assert.deepEqual(payloads.map(payload => payload.toString('hex')), vector.rtpPayloads)
      assert.equal(Buffer.concat(payloads.map(payload => payload.subarray(1))).equals(ciphertext), true)
      assert.equal(payloads.every(payload => payload.length <= SFRAME_VECTORS.rtpPayloadSize), true)
      assert.deepEqual(payloads.map(payload => payload[0]), octets)
    }

    assert.equal(SFRAME_VECTORS.vectors.some(vector => vector.rtpPayloads.length > 2), true)

    const ciphertext = randomBytes(5000)
    const payloads = sframePayloads(ciphertext, 1088)

    assert.deepEqual(payloads.map(payload => payload.length), [1088, 1088, 1088, 1088, 653])
    assert.equal(new Set(payloads.map(payload => payload.buffer)).size, payloads.length)
    assert.equal(Buffer.concat(payloads.map(payload => payload.subarray(1))).equals(ciphertext), true)
  })

  it('zeroes a sealer\'s stream secret, keys and salt at its disposal, read on the bytes', () => {
    for (const suite of [SFRAME_VIDEO_SUITE, SFRAME_AUDIO_SUITE]) {
      const keys = deriveStreamKeys({
        keyId: 0xFEDCBA9876548000n,
        sessionKey: SESSION_KEY,
        ssrc: 0x0BADCAFE,
        suite,
      })
      const sealer = new SFrameSealer(keys)

      sealer.seal(Buffer.from('frame'))

      for (const value of [
        keys.secret,
        keys.encryptionKey,
        keys.authenticationKey,
        keys.salt,
      ]) {
        assert.equal(value.some(octet => octet !== 0), true)
      }

      sealer[Symbol.dispose]()

      for (const value of [
        keys.secret,
        keys.encryptionKey,
        keys.authenticationKey,
        keys.salt,
      ]) {
        assert.equal(value.every(octet => octet === 0), true)
      }

      assert.deepEqual([
        keys.secret.length,
        keys.encryptionKey.length,
        keys.authenticationKey.length,
        keys.salt.length,
      ], [64, 32, 64, 12])
    }
  })

  it('opens every vector under the module\'s own opener to its plaintext, its header read back to the vector\'s key ID, counter and length', () => {
    for (const vector of SFRAME_VECTORS.vectors) {
      const ciphertext = Buffer.from(vector.ciphertext, 'hex')

      assert.deepEqual(readSFrameHeader(ciphertext), {
        counter: vector.counter,
        keyId: vector.keyId,
        length: vector.header.length / 2,
      })
      assert.equal(opened(keysOf(vector), ciphertext)?.equals(plaintextOf(vector)), true)
    }
  })

  it('refuses under the module\'s own opener a changed header octet, ciphertext octet or tag octet, of every vector and of what the sealer seals', () => {
    for (const vector of SFRAME_VECTORS.vectors) {
      const ciphertext = Buffer.from(vector.ciphertext, 'hex')
      const headerLength = vector.header.length / 2

      for (const offset of [headerLength - 1, headerLength, ciphertext.length - 1]) {
        const changed = Buffer.from(ciphertext)

        changed[offset] ^= 0x80
        assert.equal(opened(keysOf(vector), changed), undefined)
      }
    }

    const sessionKey = randomBytes(32)

    for (const suite of [SFRAME_VIDEO_SUITE, SFRAME_AUDIO_SUITE]) {
      const keys = deriveStreamKeys({
        keyId: 0x1234568000n,
        sessionKey,
        ssrc: 0x01020304,
        suite,
      })
      const sealer = new SFrameSealer(keys)

      for (const length of [1, 9, 300, 4000]) {
        const ciphertext = sealer.seal(randomBytes(length))

        for (const offset of [
          0,
          1,
          ciphertext.length - suite.tagLength - 1,
          ciphertext.length - 1,
        ]) {
          const changed = Buffer.from(ciphertext)

          changed[offset] ^= 0x01
          assert.equal(opened(keys, changed), undefined)
        }
      }
    }
  })

  it('refuses a ciphertext shorter than its suite\'s tag, one shorter than its header and tag, and one shorter than its config byte\'s header, throwing '
    + 'nothing', () => {
    const keyId = 0xFEDCBA9876548000n

    for (const suite of [SFRAME_VIDEO_SUITE, SFRAME_AUDIO_SUITE]) {
      const keys = deriveStreamKeys({
        keyId,
        sessionKey: SESSION_KEY,
        ssrc: 0x0BADCAFE,
        suite,
      })
      const sealed = sealSFrame(keys, 0n, Buffer.from('frame'))
      const header = readSFrameHeader(sealed)!
      const shorterThanTag = Buffer.alloc(suite.tagLength - 1)
      const shorterThanHeaderAndTag = sealed.subarray(0, header.length + suite.tagLength - 1)
      const shorterThanHeader = sframeHeader(keyId, 300n).subarray(0, 6)

      assert.deepEqual(readSFrameHeader(shorterThanTag), { counter: 0n, keyId: 0n, length: 1 })
      assert.ok(shorterThanHeaderAndTag.length >= suite.tagLength)
      assert.equal(readSFrameHeader(shorterThanHeader), undefined)
      assert.equal(readSFrameHeader(Buffer.alloc(0)), undefined)

      for (const ciphertext of [
        shorterThanTag,
        shorterThanHeaderAndTag,
        shorterThanHeader,
        Buffer.alloc(0),
      ]) {
        assert.doesNotThrow(() => opened(keys, ciphertext))
        assert.equal(opened(keys, ciphertext), undefined)
      }
    }
  })

  it('reads back every key ID and counter sframeHeader writes, each in its config byte\'s bits and in the octets after it, reading no octet past the header',
    () => {
      const values = [
        0n,
        7n,
        8n,
        255n,
        256n,
        0x8000n,
        0xFEDCBA9876548000n,
        2n ** 64n - 1n,
      ]

      for (const keyId of values) {
        for (const counter of values) {
          const header = sframeHeader(keyId, counter)

          assert.deepEqual(readSFrameHeader(Buffer.concat([
            header,
            Buffer.from([0xFF, 0xFF]),
          ])), { counter, keyId, length: header.length })
        }
      }

      assert.equal(sframeHeader(7n, 7n).length, 1)
      assert.equal(sframeHeader(2n ** 64n - 1n, 2n ** 64n - 1n).length, 17)
    })

  it('opens what the sealer seals under the module\'s own opener and the suite\'s own opener alike, each frame in a buffer of its own', () => {
    const sessionKey = randomBytes(32)

    for (const suite of [SFRAME_VIDEO_SUITE, SFRAME_AUDIO_SUITE]) {
      const keys = deriveStreamKeys({
        keyId: 0x2468ACE08000n,
        sessionKey,
        ssrc: 0x05060708,
        suite,
      })
      const sealer = new SFrameSealer(keys)

      for (const [count, length] of [1, 9, 300, 4000].entries()) {
        const frame = randomBytes(length)
        const ciphertext = sealer.seal(frame)
        const frameOpened = opened(keys, ciphertext)

        assert.equal(readSFrameHeader(ciphertext)?.counter, BigInt(count))
        assert.equal(frameOpened?.equals(frame), true)
        assert.notEqual(frameOpened?.buffer, ciphertext.buffer)
        assert.equal(openSFrameReference({
          ciphertext,
          sessionKey,
          ssrc: 0x05060708,
          suite: suite.identifier,
          tagLength: suite.tagLength,
        })?.equals(frame), true)
      }
    }
  })
})
