import type { Buffer } from 'node:buffer'

import { encode } from '../../util/tlv.js'
import { decodeBase64Fields, readBoolean, readUInt64, requiredField, writeBoolean, writeUInt64 } from './tlvFields.js'

const CameraKeyTypes = {
  KEY: 0x01,
  KEY_NUMBER: 0x02,
} as const

const CameraKeyIDTypes = {
  KEY_ID: 0x01,
} as const

const CameraClientCSRRequestTypes = {
  NONCE: 0x01,
} as const

const CameraClientCSRResponseTypes = {
  CSR: 0x01,
  NONCE_SIGNATURE: 0x02,
} as const

const CameraClientCertificateRequestTypes = {
  CLIENT_CERTIFICATE: 0x01,
  CA: 0x02,
} as const

const CameraClientCertificateStatusTypes = {
  NEEDS_UPDATE: 0x01,
} as const

/**
 * The value a controller writes to Camera Key, which the accessory never serves back.
 */
export interface CameraKeyPayload {
  /**
   * The key data.
   */
  key: Buffer
  /**
   * The key number.
   */
  keyNumber: bigint
}

/**
 * The value of Camera Key ID: the identifier of the accessory's key.
 */
export interface CameraKeyIDPayload {
  /**
   * The key's identifier.
   */
  keyID: bigint
}

/**
 * A write to Camera Client CSR, which asks for a certificate signing request.
 */
export interface CameraClientCSRRequest {
  /**
   * The nonce, a random 32-byte string.
   */
  nonce: Buffer
}

/**
 * The write response of Camera Client CSR.
 */
export interface CameraClientCSRResponse {
  /**
   * The certificate signing request, in DER format.
   */
  csr: Buffer
  /**
   * The elliptic curve signature of the nonce, made with the CSR's private key.
   */
  nonceSignature: Buffer
}

/**
 * A write to Camera Client Certificate, which provides the client certificate.
 */
export interface CameraClientCertificateRequest {
  /**
   * The issued client certificate, in DER format.
   */
  clientCertificate: Buffer
  /**
   * The certificate authority of the client certificate, in DER format.
   */
  ca: Buffer
}

/**
 * The value of Camera Client Certificate Status.
 */
export interface CameraClientCertificateStatusPayload {
  /**
   * Whether the client certificate is expiring or has expired, which means it needs an update.
   */
  needsUpdate: boolean
}

/**
 * Encodes a Camera Key value.
 * @param payload - The value's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraKey(payload: CameraKeyPayload): string {
  return encode(
    CameraKeyTypes.KEY,
    payload.key,
    CameraKeyTypes.KEY_NUMBER,
    writeUInt64(payload.keyNumber),
  ).toString('base64')
}

/**
 * Decodes a Camera Key value.
 * @param value - The base64 characteristic value.
 * @returns The value's model.
 */
export function decodeCameraKey(value: string): CameraKeyPayload {
  const fields = decodeBase64Fields(value)

  return {
    key: requiredField(fields, CameraKeyTypes.KEY, 'Key').value,
    keyNumber: readUInt64(requiredField(fields, CameraKeyTypes.KEY_NUMBER, 'Key Number')),
  }
}

/**
 * Encodes a Camera Key ID value.
 * @param payload - The value's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraKeyID(payload: CameraKeyIDPayload): string {
  return encode(CameraKeyIDTypes.KEY_ID, writeUInt64(payload.keyID)).toString('base64')
}

/**
 * Decodes a Camera Key ID value.
 * @param value - The base64 characteristic value.
 * @returns The value's model.
 */
export function decodeCameraKeyID(value: string): CameraKeyIDPayload {
  return {
    keyID: readUInt64(requiredField(decodeBase64Fields(value), CameraKeyIDTypes.KEY_ID, 'Key ID')),
  }
}

/**
 * Encodes a Camera Client CSR write.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraClientCSRRequest(request: CameraClientCSRRequest): string {
  return encode(CameraClientCSRRequestTypes.NONCE, request.nonce).toString('base64')
}

/**
 * Decodes a Camera Client CSR write.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeCameraClientCSRRequest(value: string): CameraClientCSRRequest {
  return {
    nonce: requiredField(decodeBase64Fields(value), CameraClientCSRRequestTypes.NONCE, 'Nonce').value,
  }
}

/**
 * Encodes the write response of Camera Client CSR.
 * @param response - The response's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraClientCSRResponse(response: CameraClientCSRResponse): string {
  return encode(
    CameraClientCSRResponseTypes.CSR,
    response.csr,
    CameraClientCSRResponseTypes.NONCE_SIGNATURE,
    response.nonceSignature,
  ).toString('base64')
}

/**
 * Decodes the write response of Camera Client CSR.
 * @param value - The base64 characteristic value.
 * @returns The response's model.
 */
export function decodeCameraClientCSRResponse(value: string): CameraClientCSRResponse {
  const fields = decodeBase64Fields(value)

  return {
    csr: requiredField(fields, CameraClientCSRResponseTypes.CSR, 'CSR').value,
    nonceSignature: requiredField(fields, CameraClientCSRResponseTypes.NONCE_SIGNATURE, 'Nonce Signature').value,
  }
}

/**
 * Encodes a Camera Client Certificate write.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraClientCertificateRequest(request: CameraClientCertificateRequest): string {
  return encode(
    CameraClientCertificateRequestTypes.CLIENT_CERTIFICATE,
    request.clientCertificate,
    CameraClientCertificateRequestTypes.CA,
    request.ca,
  ).toString('base64')
}

/**
 * Decodes a Camera Client Certificate write.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeCameraClientCertificateRequest(value: string): CameraClientCertificateRequest {
  const fields = decodeBase64Fields(value)

  return {
    clientCertificate: requiredField(fields, CameraClientCertificateRequestTypes.CLIENT_CERTIFICATE, 'Client Certificate').value,
    ca: requiredField(fields, CameraClientCertificateRequestTypes.CA, 'CA').value,
  }
}

/**
 * Encodes a Camera Client Certificate Status value.
 * @param payload - The value's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraClientCertificateStatus(payload: CameraClientCertificateStatusPayload): string {
  return encode(CameraClientCertificateStatusTypes.NEEDS_UPDATE, writeBoolean(payload.needsUpdate)).toString('base64')
}

/**
 * Decodes a Camera Client Certificate Status value.
 * @param value - The base64 characteristic value.
 * @returns The value's model.
 */
export function decodeCameraClientCertificateStatus(value: string): CameraClientCertificateStatusPayload {
  return {
    needsUpdate: readBoolean(requiredField(decodeBase64Fields(value), CameraClientCertificateStatusTypes.NEEDS_UPDATE, 'Needs Update')),
  }
}
