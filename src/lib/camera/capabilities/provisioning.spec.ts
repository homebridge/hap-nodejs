import type {
  CameraClientCertificateRequest,
  CameraClientCertificateStatusPayload,
  CameraClientCSRRequest,
  CameraClientCSRResponse,
  CameraKeyIDPayload,
  CameraKeyPayload,
} from './provisioning.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import {
  decodeCameraClientCertificateRequest,
  decodeCameraClientCertificateStatus,
  decodeCameraClientCSRRequest,
  decodeCameraClientCSRResponse,
  decodeCameraKey,
  decodeCameraKeyID,
  encodeCameraClientCertificateRequest,
  encodeCameraClientCertificateStatus,
  encodeCameraClientCSRRequest,
  encodeCameraClientCSRResponse,
  encodeCameraKey,
  encodeCameraKeyID,
} from './provisioning.js'

// The golden vectors are computed from the spec's tables by an independent TLV8 writer, every integer little-endian at its table width.
const P53 = 2n ** 53n + 1n
const MAX64 = 2n ** 64n - 1n
const KEY_32 = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex')
const NONCE = Buffer.from('202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f', 'hex')

const CAMERA_KEY: CameraKeyPayload = { key: KEY_32, keyNumber: P53 }
const CAMERA_KEY_HEX = '0120000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f02080100000000002000'

const CAMERA_KEY_ID: CameraKeyIDPayload = { keyID: MAX64 }
const CAMERA_KEY_ID_HEX = '0108ffffffffffffffff'

const CAMERA_CLIENT_CSR_REQUEST: CameraClientCSRRequest = { nonce: NONCE }
const CAMERA_CLIENT_CSR_REQUEST_HEX = '0120202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f'

const CAMERA_CLIENT_CSR_RESPONSE: CameraClientCSRResponse = {
  csr: Buffer.from('3081020101', 'hex'),
  nonceSignature: Buffer.from('304402200102', 'hex'),
}
const CAMERA_CLIENT_CSR_RESPONSE_HEX = '010530810201010206304402200102'

const CAMERA_CLIENT_CERTIFICATE_REQUEST: CameraClientCertificateRequest = {
  clientCertificate: Buffer.from('3082010a01', 'hex'),
  ca: Buffer.from('3082010a02', 'hex'),
}
const CAMERA_CLIENT_CERTIFICATE_REQUEST_HEX = '01053082010a0102053082010a02'

const CAMERA_CLIENT_CERTIFICATE_STATUS: CameraClientCertificateStatusPayload = { needsUpdate: true }
const CAMERA_CLIENT_CERTIFICATE_STATUS_HEX = '010101'

// The camera key with its Key Number seven bytes long.
const SEVEN_BYTE_KEY_NUMBER_CAMERA_KEY_HEX = '0120000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f020701000000000020'

describe('provisioning', () => {
  it('encodes and decodes a camera key', () => {
    const value = Buffer.from(CAMERA_KEY_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeCameraKey(CAMERA_KEY), 'base64').toString('hex'), CAMERA_KEY_HEX)
    assert.deepEqual(decodeCameraKey(value), CAMERA_KEY)
  })

  it('encodes and decodes a camera key id', () => {
    const value = Buffer.from(CAMERA_KEY_ID_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeCameraKeyID(CAMERA_KEY_ID), 'base64').toString('hex'), CAMERA_KEY_ID_HEX)
    assert.deepEqual(decodeCameraKeyID(value), CAMERA_KEY_ID)
  })

  it('encodes and decodes a camera client csr request', () => {
    const value = Buffer.from(CAMERA_CLIENT_CSR_REQUEST_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeCameraClientCSRRequest(CAMERA_CLIENT_CSR_REQUEST), 'base64').toString('hex'), CAMERA_CLIENT_CSR_REQUEST_HEX)
    assert.deepEqual(decodeCameraClientCSRRequest(value), CAMERA_CLIENT_CSR_REQUEST)
  })

  it('encodes and decodes a camera client csr response', () => {
    const value = Buffer.from(CAMERA_CLIENT_CSR_RESPONSE_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeCameraClientCSRResponse(CAMERA_CLIENT_CSR_RESPONSE), 'base64').toString('hex'), CAMERA_CLIENT_CSR_RESPONSE_HEX)
    assert.deepEqual(decodeCameraClientCSRResponse(value), CAMERA_CLIENT_CSR_RESPONSE)
  })

  it('encodes and decodes a camera client certificate request', () => {
    const value = Buffer.from(CAMERA_CLIENT_CERTIFICATE_REQUEST_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeCameraClientCertificateRequest(CAMERA_CLIENT_CERTIFICATE_REQUEST), 'base64').toString('hex'), CAMERA_CLIENT_CERTIFICATE_REQUEST_HEX)
    assert.deepEqual(decodeCameraClientCertificateRequest(value), CAMERA_CLIENT_CERTIFICATE_REQUEST)
  })

  it('encodes and decodes a camera client certificate status', () => {
    const value = Buffer.from(CAMERA_CLIENT_CERTIFICATE_STATUS_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeCameraClientCertificateStatus(CAMERA_CLIENT_CERTIFICATE_STATUS), 'base64').toString('hex'), CAMERA_CLIENT_CERTIFICATE_STATUS_HEX)
    assert.deepEqual(decodeCameraClientCertificateStatus(value), CAMERA_CLIENT_CERTIFICATE_STATUS)
  })

  it('ignores an unknown tag', () => {
    const value = Buffer.from(`${CAMERA_KEY_HEX}ff0100`, 'hex').toString('base64')

    assert.deepEqual(decodeCameraKey(value), CAMERA_KEY)
  })

  it('refuses a camera key without its key, naming the field', () => {
    const value = Buffer.from(CAMERA_KEY_HEX.replace(/^0120[0-9a-f]{64}/, ''), 'hex').toString('base64')

    assert.throws(() => decodeCameraKey(value), (error: Error) => error.message.includes('The Key field is missing.'))
  })

  it('decodes a camera key whose key number is seven bytes long', () => {
    const value = Buffer.from(SEVEN_BYTE_KEY_NUMBER_CAMERA_KEY_HEX, 'hex').toString('base64')

    assert.deepEqual(decodeCameraKey(value), CAMERA_KEY)
  })

  it('refuses a key number nine bytes long, naming the field', () => {
    const value = Buffer.from(CAMERA_KEY_HEX.replace(/02080100000000002000$/, '0209010000000000200000'), 'hex').toString('base64')

    assert.throws(() => decodeCameraKey(value), RangeError)
    assert.throws(() => decodeCameraKey(value), (error: Error) => error.message.includes('The Key Number field is 9 bytes long, but its format takes at most 8 bytes.'))
  })
})
