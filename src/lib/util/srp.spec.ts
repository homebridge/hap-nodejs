import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import { describe, it } from 'node:test'

import { expect } from 'vitest'

import { SRPClient } from '../../test-utils/SRPClient.js'
import { R15, RECORDED_ANSWERS, RECORDED_INPUTS } from '../../test-utils/srpVectors.js'
import * as srp from './srp.js'

const { clientSecret, code, identity, salt, secret } = RECORDED_INPUTS

// A number written big-endian in the 384 bytes of N.
function pad(value: bigint): Buffer {
  return Buffer.from(value.toString(16).padStart(768, '0'), 'hex')
}

describe('srp', () => {
  describe('the arithmetic, against the test vectors of the HAP specification', () => {
    it('gives the verifier v from s, I and p', () => {
      expect(srp.verifier(R15.s, R15.I, R15.p)).toEqual(R15.v)
    })

    it('gives the public key B from v and b', () => {
      expect(srp.serverPublicKey(srp.verifier(R15.s, R15.I, R15.p), R15.b)).toEqual(R15.B)
    })

    it('gives u, S and K from the public key A', () => {
      const v = srp.verifier(R15.s, R15.I, R15.p)
      const B = srp.serverPublicKey(v, R15.b)

      const u = srp.scramblingParameter(R15.A, B)
      expect(u).toEqual(R15.u)

      const S = srp.premasterSecret(R15.A, v, u, R15.b)
      expect(S).toEqual(R15.S)
      expect(srp.sessionKey(S)).toEqual(R15.K)
    })
  })

  describe('SRPServer, against the answers recorded for the same inputs', () => {
    it('gives the recorded B, and after the client\'s A the recorded M1, K and M2, with v, B and S each opening with a zero byte', () => {
      const server = new srp.SRPServer(salt, identity, code, secret)
      const client = new SRPClient(salt, identity, code, clientSecret)

      const B = server.computeB()
      expect(B).toHaveLength(384)
      expect(B).toEqual(RECORDED_ANSWERS.B)

      // The inputs hold the zero bytes they were chosen for.
      const v = srp.verifier(salt, identity, code)
      const A = client.computeA()
      const S = srp.premasterSecret(A, v, srp.scramblingParameter(A, B), srp.serverExponent(secret, v))
      expect([v[0], B[0], S[0]]).toEqual([0, 0, 0])

      server.setA(A)
      expect(() => server.checkM1(RECORDED_ANSWERS.client.M1)).not.toThrow()
      expect(server.computeK()).toEqual(RECORDED_ANSWERS.client.K)
      expect(server.computeM2()).toEqual(RECORDED_ANSWERS.client.M2)
    })

    it('gives the recorded B, and the recorded M1, K and M2 for an A of one byte, padded for u and hashed as it came for M1 and M2', () => {
      const server = new srp.SRPServer(salt, identity, code, secret)

      expect(server.computeB()).toEqual(RECORDED_ANSWERS.B)

      server.setA(Buffer.from([5]))
      expect(() => server.checkM1(RECORDED_ANSWERS.oneByte.M1)).not.toThrow()
      expect(server.computeK()).toEqual(RECORDED_ANSWERS.oneByte.K)
      expect(server.computeM2()).toEqual(RECORDED_ANSWERS.oneByte.M2)
    })
  })

  it('pairs with the suite\'s client, both agreeing on K and each accepting the other\'s proof', () => {
    const pairingSalt = crypto.randomBytes(16)
    const server = new srp.SRPServer(pairingSalt, identity, code, crypto.randomBytes(32))
    const client = new SRPClient(pairingSalt, identity, code, crypto.randomBytes(32))

    client.setB(server.computeB())
    server.setA(client.computeA())

    expect(() => server.checkM1(client.computeM1())).not.toThrow()
    expect(() => client.checkM2(server.computeM2())).not.toThrow()
    expect(server.computeK()).toEqual(client.computeK())
  })

  it('derives the exponent from the secret and v rather than taking the secret as it is', () => {
    const B = new srp.SRPServer(salt, identity, code, secret).computeB()
    const v = srp.verifier(salt, identity, code)

    expect(B).not.toEqual(srp.serverPublicKey(v, secret))
    expect(B).toEqual(srp.serverPublicKey(v, srp.serverExponent(secret, v)))
  })

  for (const [name, A] of [
    [
      'that is empty',
      Buffer.alloc(0),
    ],
    [
      'of 0',
      Buffer.alloc(384),
    ],
    [
      'of 1',
      Buffer.of(1),
    ],
    [
      'of 1 in 384 bytes',
      pad(1n),
    ],
    ['of N', R15.N],
    [
      'of N + 1',
      pad(BigInt(`0x${R15.N.toString('hex')}`) + 1n),
    ],
    [
      'of 385 bytes, its value below N',
      Buffer.concat([
        Buffer.alloc(1),
        R15.B,
      ]),
    ],
  ] as [string, Buffer][]) {
    it(`refuses a client public key ${name}`, () => {
      expect(() => new srp.SRPServer(salt, identity, code, secret).setA(A)).toThrow(RangeError)
    })
  }

  it('refuses a proof that differs, whatever its length', () => {
    const server = new srp.SRPServer(salt, identity, code, secret)
    const client = new SRPClient(salt, identity, code, clientSecret)
    client.setB(server.computeB())
    server.setA(client.computeA())

    const M1 = client.computeM1()
    const flipped = Buffer.from(M1)
    flipped[0] ^= 1

    expect(() => server.checkM1(flipped)).toThrow('The client proof does not match.')
    expect(() => server.checkM1(M1.subarray(0, 63))).toThrow('The client proof does not match.')
    expect(() => server.checkM1(Buffer.alloc(0))).toThrow('The client proof does not match.')
  })

  it('refuses checkM1, computeM2 and computeK before setA', () => {
    const server = new srp.SRPServer(salt, identity, code, secret)

    expect(() => server.checkM1(Buffer.alloc(64))).toThrow('The client public key has not been set.')
    expect(() => server.computeM2()).toThrow('The client public key has not been set.')
    expect(() => server.computeK()).toThrow('The client public key has not been set.')
  })

  it('refuses an exponent wider than a SHA-512 digest rather than ignoring its top bits', () => {
    const v = srp.verifier(salt, identity, code)

    expect(() => srp.serverPublicKey(v, Buffer.alloc(65, 0xFF))).toThrow('The exponent is wider than 512 bits.')
  })
})
