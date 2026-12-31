/* The controller's side of pair setup's Secure Remote Password exchange, which the pairing client runs on: SRP-6a at the settings section 5.5.1 of the HAP
 * specification fixes, SHA-512 as the hash H, the 3072-bit group of RFC 5054 with g of 5, and the session key K the hash of the premaster secret S. It takes
 * nothing from the library's own server, and its N is the one the specification prints, because a mistake the client and the server shared would pass where
 * they pair with each other.
 */
import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'

import { R15 } from './srpVectors.js'

const N = toNumber(R15.N)
const g = 5n

// A byte string read as an unsigned big-endian number.
function toNumber(bytes: Buffer): bigint {
  return BigInt(`0x${bytes.toString('hex')}`)
}

// PAD: a number written big-endian in the bytes of N.
function pad(value: bigint): Buffer {
  return Buffer.from(value.toString(16).padStart(R15.N.length * 2, '0'), 'hex')
}

// SHA-512 over the parts in order.
function H(...parts: Buffer[]): Buffer {
  return crypto.createHash('sha512').update(Buffer.concat(parts)).digest()
}

// base^exponent mod N, its time following the exponent's bits, which no one times here.
function modPow(base: bigint, exponent: bigint): bigint {
  let result = 1n

  for (let square = base % N, rest = exponent; rest > 0n; rest >>= 1n) {
    if (rest & 1n) {
      result = result * square % N
    }

    square = square * square % N
  }

  return result
}

// The multiplier k = H(N | PAD(g)), and H(N) xor H(g), which M1 opens with.
const k = toNumber(H(R15.N, pad(g)))
const hashG = H(Buffer.of(Number(g)))
const groupHash = Buffer.from(H(R15.N).map((byte, index) => byte ^ hashG[index]))

/**
 * One pair setup's exchange from the controller's side. Built once M2 gave the salt, it gives A, and it takes the server's B before anything else is read.
 */
export class SRPClient {
  private readonly identity: Buffer
  private readonly salt: Buffer
  private readonly secret: bigint
  private readonly x: bigint
  private readonly A: Buffer
  private session!: { readonly K: Buffer, readonly M1: Buffer, readonly M2: Buffer }

  /**
   * Computes x and A.
   * @param salt - The salt s, which M2 carries.
   * @param identity - The username I, `Pair-Setup` in pair setup.
   * @param password - The setup code.
   * @param secret - The client's exponent a.
   */
  constructor(salt: Buffer, identity: Buffer, password: Buffer, secret: Buffer) {
    this.identity = identity
    this.salt = salt
    this.secret = toNumber(secret)
    this.x = toNumber(H(salt, H(identity, Buffer.from(':'), password)))
    this.A = pad(modPow(g, this.secret))
  }

  /**
   * @returns PAD(A), the client's public key.
   */
  computeA(): Buffer {
    return this.A
  }

  /**
   * Takes the server's public key and computes u = H(PAD(A) | PAD(B)), S = (B - k*g^x)^(a + u*x) mod N, K, M1 and M2.
   * @param B - PAD(B), as the server sent it.
   */
  setB(B: Buffer): void {
    const u = toNumber(H(this.A, B))
    const base = (toNumber(B) - k * modPow(g, this.x) % N + N) % N
    const K = H(pad(modPow(base, this.secret + u * this.x)))
    const M1 = H(groupHash, H(this.identity), this.salt, this.A, B, K)

    this.session = {
      K,
      M1,
      M2: H(this.A, M1, K),
    }
  }

  /**
   * @returns M1, the client's proof.
   */
  computeM1(): Buffer {
    return this.session.M1
  }

  /**
   * Compares the server's proof with M2, and throws for a proof that differs.
   * @param M2 - The server's proof.
   */
  checkM2(M2: Buffer): void {
    if (!this.session.M2.equals(M2)) {
      throw new Error('The server proof does not match.')
    }
  }

  /**
   * @returns K, the session key.
   */
  computeK(): Buffer {
    return this.session.K
  }
}
