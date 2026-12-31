import type { KeyObject } from 'node:crypto'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createPublicKey, randomBytes, verify } from 'node:crypto'
import { describe, it } from 'node:test'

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
      await assert.rejects(createSigningRequest(Buffer.alloc(length), SUBJECT), RangeError)
    })
  }

  it('refuses an empty subject', async () => {
    await assert.rejects(createSigningRequest(NONCE, ''), RangeError)
  })

  it('builds the request the hubs accept, signed over its info by the key it certifies', async () => {
    const { csr, privateKey } = await createSigningRequest(NONCE, SUBJECT)
    const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
    const info = csr.subarray(3, 131)

    assert.equal(NONCE_LENGTH, 32)
    assert.equal(csr.subarray(0, 2).toString('hex'), '3081')
    assert.equal(csr[2], csr.length - 3)
    assert.equal(spki.subarray(0, 27).toString('hex'), SPKI_OPENING)
    assert.equal(info.toString('hex'), `${INFO_OPENING}${spki.toString('hex')}a000`)
    assert.equal(csr.subarray(131, 143).toString('hex'), SIGNATURE_ALGORITHM)
    assert.equal(csr[143], 0x03)
    assert.equal(csr[144], csr.length - 145)
    assert.equal(csr[145], 0)
    assert.equal(signedBy(privateKey, info, csr.subarray(146), 'der'), true)
  })

  it('writes the info\'s long-form length for a 40-character subject and still signs it', async () => {
    const { csr, privateKey } = await createSigningRequest(NONCE, 'a'.repeat(40))
    const info = csr.subarray(3, 3 + 3 + 0x95)
    const end = 3 + info.length

    assert.equal(info.subarray(0, 3).toString('hex'), '308195')
    assert.equal(csr.subarray(end, end + 12).toString('hex'), SIGNATURE_ALGORITHM)
    assert.equal(signedBy(privateKey, info, csr.subarray(end + 15), 'der'), true)
  })

  it('signs the nonce in the fixed-width form with a key made for each call', async () => {
    const first = await createSigningRequest(NONCE, SUBJECT)
    const second = await createSigningRequest(randomBytes(NONCE_LENGTH), SUBJECT)

    assert.equal(first.nonceSignature.length, 64)
    assert.equal(signedBy(first.privateKey, NONCE, first.nonceSignature, 'ieee-p1363'), true)
    assert.equal(first.privateKey.equals(second.privateKey), false)
  })

  it('passes openssl\'s verification, which a request with a changed subject fails', async () => {
    const { csr } = await createSigningRequest(NONCE, SUBJECT)
    const changed = Buffer.from(csr)
    const subjectAt = changed.indexOf(SUBJECT)

    // The subject's first byte becomes another digit, which is why the UTF8String stays valid and openssl reaches the signature check.
    changed[subjectAt] = '1'.charCodeAt(0)

    const verified = opensslVerify(csr)
    const refused = opensslVerify(changed)

    assert.equal(changed[subjectAt - 1], SUBJECT.length)
    assert.equal(verified.status, 0)
    assert.ok(verified.output.includes('verify OK'))
    assert.ok(!refused.output.includes('verify OK'))
  })
})
