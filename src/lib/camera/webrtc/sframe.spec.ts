import type { SFrameVector } from '../../../test-utils/sframeVectors.js'
import type { SFrameStreamKeys, SFrameSuite } from './sframe.js'

import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { describe, it } from 'node:test'

import { expect } from 'vitest'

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

      expect(keys.secret.toString('hex')).toBe(vector.streamSecret)
      expect(keys.encryptionKey.toString('hex')).toBe(vector.encryptionKey)
      expect(keys.authenticationKey.toString('hex')).toBe(vector.authenticationKey)
      expect(keys.salt.toString('hex')).toBe(vector.salt)
      expect(sframeNonce(keys.salt, vector.counter).toString('hex')).toBe(vector.nonce)
      expect(sframeHeader(vector.keyId, vector.counter).toString('hex')).toBe(vector.header)

      const ciphertext = sealSFrame(keys, vector.counter, plaintext)

      expect(ciphertext.toString('hex')).toBe(vector.ciphertext)
      expect(ciphertext.subarray(ciphertext.length - vector.tagLength).toString('hex')).toBe(vector.tag)
    }

    const counted = SFRAME_VECTORS.vectors.filter(vector => vector.counter < COUNTED_LIMIT)

    for (const vector of counted) {
      const plaintext = plaintextOf(vector)
      const sealer = new SFrameSealer(keysOf(vector))

      for (let count = 0n; count < vector.counter; count++) {
        sealer.seal(plaintext)
      }

      expect(sealer.seal(plaintext).toString('hex')).toBe(vector.ciphertext)
    }

    expect(counted.length).toBeGreaterThan(0)
    expect(counted.length).toBeLessThan(SFRAME_VECTORS.vectors.length)
    expect(sealSFrame(keysOf(SFRAME_VECTORS.vectors[0]), 0xFFFFFFFFFFFFFFFFn, Buffer.from('frame')).subarray(0, 17).toString('hex'))
      .toBe(`ff${SFRAME_VECTORS.vectors[0].keyId.toString(16)}ffffffffffffffff`)
    expect(() => sealSFrame(keysOf(SFRAME_VECTORS.vectors[0]), 0x10000000000000000n, Buffer.from('frame'))).toThrow(RangeError)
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

        expect(open(ciphertext)?.equals(frame)).toBe(true)

        for (const offset of [
          0,
          1,
          ciphertext.length - suite.tagLength - 1,
          ciphertext.length - 1,
        ]) {
          const changed = Buffer.from(ciphertext)

          changed[offset] ^= 0x01
          expect(open(changed)).toBeUndefined()
        }
      }
    }

    for (const vector of SFRAME_VECTORS.vectors) {
      const ciphertext = Buffer.from(vector.ciphertext, 'hex')
      const headerLength = vector.header.length / 2

      expect(openVector(vector, ciphertext)?.equals(plaintextOf(vector))).toBe(true)

      for (const offset of [headerLength - 1, headerLength, ciphertext.length - 1]) {
        const changed = Buffer.from(ciphertext)

        changed[offset] ^= 0x80
        expect(openVector(vector, changed)).toBeUndefined()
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

      expect(payloads.map(payload => payload.toString('hex'))).toEqual(vector.rtpPayloads)
      expect(Buffer.concat(payloads.map(payload => payload.subarray(1))).equals(ciphertext)).toBe(true)
      expect(payloads.every(payload => payload.length <= SFRAME_VECTORS.rtpPayloadSize)).toBe(true)
      expect(payloads.map(payload => payload[0])).toEqual(octets)
    }

    expect(SFRAME_VECTORS.vectors.some(vector => vector.rtpPayloads.length > 2)).toBe(true)

    const ciphertext = randomBytes(5000)
    const payloads = sframePayloads(ciphertext, 1088)

    expect(payloads.map(payload => payload.length)).toEqual([1088, 1088, 1088, 1088, 653])
    expect(new Set(payloads.map(payload => payload.buffer)).size).toBe(payloads.length)
    expect(Buffer.concat(payloads.map(payload => payload.subarray(1))).equals(ciphertext)).toBe(true)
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
        expect(value.some(octet => octet !== 0)).toBe(true)
      }

      sealer[Symbol.dispose]()

      for (const value of [
        keys.secret,
        keys.encryptionKey,
        keys.authenticationKey,
        keys.salt,
      ]) {
        expect(value.every(octet => octet === 0)).toBe(true)
      }

      expect([
        keys.secret.length,
        keys.encryptionKey.length,
        keys.authenticationKey.length,
        keys.salt.length,
      ]).toEqual([64, 32, 64, 12])
    }
  })

  it('opens every vector under the module\'s own opener to its plaintext, its header read back to the vector\'s key ID, counter and length', () => {
    for (const vector of SFRAME_VECTORS.vectors) {
      const ciphertext = Buffer.from(vector.ciphertext, 'hex')

      expect(readSFrameHeader(ciphertext)).toEqual({
        counter: vector.counter,
        keyId: vector.keyId,
        length: vector.header.length / 2,
      })
      expect(opened(keysOf(vector), ciphertext)?.equals(plaintextOf(vector))).toBe(true)
    }
  })

  it('refuses under the module\'s own opener a changed header octet, ciphertext octet or tag octet, of every vector and of what the sealer seals', () => {
    for (const vector of SFRAME_VECTORS.vectors) {
      const ciphertext = Buffer.from(vector.ciphertext, 'hex')
      const headerLength = vector.header.length / 2

      for (const offset of [headerLength - 1, headerLength, ciphertext.length - 1]) {
        const changed = Buffer.from(ciphertext)

        changed[offset] ^= 0x80
        expect(opened(keysOf(vector), changed)).toBeUndefined()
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
          expect(opened(keys, changed)).toBeUndefined()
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

      expect(readSFrameHeader(shorterThanTag)).toEqual({ counter: 0n, keyId: 0n, length: 1 })
      expect(shorterThanHeaderAndTag.length).toBeGreaterThanOrEqual(suite.tagLength)
      expect(readSFrameHeader(shorterThanHeader)).toBeUndefined()
      expect(readSFrameHeader(Buffer.alloc(0))).toBeUndefined()

      for (const ciphertext of [
        shorterThanTag,
        shorterThanHeaderAndTag,
        shorterThanHeader,
        Buffer.alloc(0),
      ]) {
        expect(() => opened(keys, ciphertext)).not.toThrow()
        expect(opened(keys, ciphertext)).toBeUndefined()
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

          expect(readSFrameHeader(Buffer.concat([
            header,
            Buffer.from([0xFF, 0xFF]),
          ]))).toEqual({ counter, keyId, length: header.length })
        }
      }

      expect(sframeHeader(7n, 7n)).toHaveLength(1)
      expect(sframeHeader(2n ** 64n - 1n, 2n ** 64n - 1n)).toHaveLength(17)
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

        expect(readSFrameHeader(ciphertext)?.counter).toBe(BigInt(count))
        expect(frameOpened?.equals(frame)).toBe(true)
        expect(frameOpened?.buffer).not.toBe(ciphertext.buffer)
        expect(openSFrameReference({
          ciphertext,
          sessionKey,
          ssrc: 0x05060708,
          suite: suite.identifier,
          tagLength: suite.tagLength,
        })?.equals(frame)).toBe(true)
      }
    }
  })
})
