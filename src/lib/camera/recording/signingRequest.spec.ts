import type { KeyObject } from 'node:crypto'

import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createPublicKey, randomBytes, verify } from 'node:crypto'
import { describe, it } from 'node:test'

import { expect } from 'vitest'

import { createSigningRequest, NONCE_LENGTH } from './signingRequest.js'

const SUBJECT = '0E:AE:FC:45:7B:91'
const NONCE = Buffer.from('202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f', 'hex')

// The request info's fixed opening for SUBJECT, through its subject, and the opening every P-256 SubjectPublicKeyInfo shares.
const INFO_OPENING = '307e020100301c311a301806035504030c1130453a41453a46433a34353a37423a3931'
const SPKI_OPENING = '3059301306072a8648ce3d020106082a8648ce3d03010703420004'
const SIGNATURE_ALGORITHM = '300a06082a8648ce3d040302'

// Whether a signature over the data verifies under the public half of the key, ECDSA over SHA-256 in the given form.
function signedBy(privateKey: KeyObject, data: Uint8Array, signature: Uint8Array, dsaEncoding: 'der' | 'ieee-p1363'): boolean {
  const key = createPublicKey(privateKey)

  return verify(
    'sha256',
    data,
    { dsaEncoding, key },
    signature,
  )
}

/* Runs openssl's own verification of a request. The row is required in every run, and a missing binary fails it with that requirement named rather than
 * skipping it. LibreSSL prints a failed verification yet exits 0, which is why the answer is read from openssl's words as well as its exit status.
 */
function opensslVerify(csr: Buffer): { output: string, status: number | null } {
  const result = spawnSync('openssl', [
    'req',
    '-inform',
    'DER',
    '-verify',
    '-noout',
  ], { encoding: 'utf8', input: csr })

  if (result.error) {
    throw new Error(`The openssl command is required to verify the signing request, and it could not run: ${result.error.message}`)
  }

  return { output: result.stdout + result.stderr, status: result.status }
}

describe('createSigningRequest', () => {
  for (const length of [0, 31, 33]) {
    it(`refuses a nonce of ${length} bytes`, async () => {
      await expect(createSigningRequest(Buffer.alloc(length), SUBJECT)).rejects.toThrow(RangeError)
    })
  }

  it('refuses an empty subject', async () => {
    await expect(createSigningRequest(NONCE, '')).rejects.toThrow(RangeError)
  })

  it('builds the request the hubs accept, signed over its info by the key it certifies', async () => {
    const { csr, privateKey } = await createSigningRequest(NONCE, SUBJECT)
    const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
    const info = csr.subarray(3, 131)

    expect(NONCE_LENGTH).toBe(32)
    expect(csr.subarray(0, 2).toString('hex')).toBe('3081')
    expect(csr[2]).toBe(csr.length - 3)
    expect(spki.subarray(0, 27).toString('hex')).toBe(SPKI_OPENING)
    expect(info.toString('hex')).toBe(`${INFO_OPENING}${spki.toString('hex')}a000`)
    expect(csr.subarray(131, 143).toString('hex')).toBe(SIGNATURE_ALGORITHM)
    expect(csr[143]).toBe(0x03)
    expect(csr[144]).toBe(csr.length - 145)
    expect(csr[145]).toBe(0)
    expect(signedBy(privateKey, info, csr.subarray(146), 'der')).toBe(true)
  })

  it('writes the info\'s long-form length for a 40-character subject and still signs it', async () => {
    const { csr, privateKey } = await createSigningRequest(NONCE, 'a'.repeat(40))
    const info = csr.subarray(3, 3 + 3 + 0x95)
    const end = 3 + info.length

    expect(info.subarray(0, 3).toString('hex')).toBe('308195')
    expect(csr.subarray(end, end + 12).toString('hex')).toBe(SIGNATURE_ALGORITHM)
    expect(signedBy(privateKey, info, csr.subarray(end + 15), 'der')).toBe(true)
  })

  it('signs the nonce in the fixed-width form with a key made for each call', async () => {
    const first = await createSigningRequest(NONCE, SUBJECT)
    const second = await createSigningRequest(randomBytes(NONCE_LENGTH), SUBJECT)

    expect(first.nonceSignature).toHaveLength(64)
    expect(signedBy(first.privateKey, NONCE, first.nonceSignature, 'ieee-p1363')).toBe(true)
    expect(first.privateKey.equals(second.privateKey)).toBe(false)
  })

  it('passes openssl\'s verification, which a request with a changed subject fails', async () => {
    const { csr } = await createSigningRequest(NONCE, SUBJECT)
    const changed = Buffer.from(csr)
    const subjectAt = changed.indexOf(SUBJECT)

    // The subject's first byte becomes another digit, which is why the UTF8String stays valid and openssl reaches the signature check.
    changed[subjectAt] = '1'.charCodeAt(0)

    const verified = opensslVerify(csr)
    const refused = opensslVerify(changed)

    expect(changed[subjectAt - 1]).toBe(SUBJECT.length)
    expect(verified.status).toBe(0)
    expect(verified.output).toContain('verify OK')
    expect(refused.output).not.toContain('verify OK')
  })
})
