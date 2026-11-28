/* A test certificate authority: a P-256 key with a self-signed certificate made at run time, which issues a leaf certificate for a signing request's public
 * key between the dates a row names. The management makes its own key for each signing request, and no committed fixture can certify it. Each certificate
 * is built with the library's DER writer and signed through node:crypto; the few primitives the writer does not carry, a time, a boolean and an octet
 * string, are written here.
 */
import type { KeyObject } from 'node:crypto'

import { Buffer } from 'node:buffer'
import { createPublicKey, generateKeyPairSync, sign, X509Certificate } from 'node:crypto'

import * as der from '../lib/util/der.js'

// ECDSA with SHA-256, a subject's common name, and the basic constraints extension.
const ECDSA_WITH_SHA256 = '1.2.840.10045.4.3.2'
const COMMON_NAME = '2.5.4.3'
const BASIC_CONSTRAINTS = '2.5.29.19'

// A primitive element whose contents are shorter than 128 bytes, the only kind this helper writes itself.
function primitive(tag: number, contents: Uint8Array): Buffer {
  return Buffer.concat([
    Buffer.from([tag, contents.length]),
    contents,
  ])
}

// A time as X.509 writes it: UTCTime through 2049, GeneralizedTime from 2050.
function time(date: Date): Buffer {
  const text = date.toISOString().replace(/[-:T]/g, '').replace(/\.\d{3}Z$/, 'Z')

  return date.getUTCFullYear() < 2050
    ? primitive(0x17, Buffer.from(text.slice(2), 'latin1'))
    : primitive(0x18, Buffer.from(text, 'latin1'))
}

function name(commonName: string): Buffer {
  return der.sequence(der.set(der.sequence(der.objectIdentifier(COMMON_NAME), der.utf8String(commonName))))
}

// One element of a DER buffer: its contents' offset and its end, for the few reads a signing request needs.
function element(data: Buffer, offset: number): { contents: number, end: number } {
  const first = data[offset + 1]

  if (first < 0x80) {
    return { contents: offset + 2, end: offset + 2 + first }
  }

  const octets = first & 0x7F
  const length = data.readUIntBE(offset + 2, octets)

  return { contents: offset + 2 + octets, end: offset + 2 + octets + length }
}

/**
 * The public key a signing request asks to be certified: the third element of its request information.
 * @param csr - The request, in DER format.
 * @returns The key.
 */
export function signingRequestKey(csr: Buffer): KeyObject {
  const info = element(csr, element(csr, 0).contents)
  const version = element(csr, info.contents)
  const subject = element(csr, version.end)
  const key = element(csr, subject.end)

  return createPublicKey({
    format: 'der',
    key: csr.subarray(subject.end, key.end),
    type: 'spki',
  })
}

/**
 * A certificate authority made for one suite.
 */
export class CertificateAuthority {
  /**
   * The authority's self-signed certificate, in DER format.
   */
  readonly certificate: Buffer

  private readonly privateKey: KeyObject

  // The authority's name, its certificate's subject and each leaf's issuer.
  private readonly name: Buffer

  private serial = 1n

  constructor(commonName = 'HAP-NodeJS Test Authority') {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const notBefore = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const notAfter = new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000)

    this.privateKey = privateKey
    this.name = name(commonName)
    this.certificate = this.signed(this.name, notBefore, notAfter, this.name, publicKey, [
      der.sequence(der.objectIdentifier(BASIC_CONSTRAINTS), primitive(0x01, Buffer.from([0xFF])), primitive(0x04, der.sequence(primitive(0x01, Buffer.from([0xFF]))))),
    ])
  }

  /**
   * The authority's certificate in PEM format, as TLS takes a CA.
   */
  get pem(): string {
    return new X509Certificate(this.certificate).toString()
  }

  /**
   * Issues a leaf certificate for a key between the dates given.
   * @param subjectKey - The key the certificate certifies, or the signing request asking for it.
   * @param notBefore - The start of the certificate's validity.
   * @param notAfter - The end of the certificate's validity.
   * @param commonName - The subject's common name.
   * @returns The certificate, in DER format.
   */
  issue(subjectKey: KeyObject | Buffer, notBefore: Date, notAfter: Date, commonName = 'Camera'): Buffer {
    const key = Buffer.isBuffer(subjectKey)
      ? signingRequestKey(subjectKey)
      : subjectKey

    return this.signed(this.name, notBefore, notAfter, name(commonName), key, [])
  }

  private signed(issuer: Buffer, notBefore: Date, notAfter: Date, subject: Buffer, key: KeyObject, extensions: Buffer[]): Buffer {
    const tbs = der.sequence(
      der.context(0, der.integer(2n)),
      der.integer(this.serial++),
      der.sequence(der.objectIdentifier(ECDSA_WITH_SHA256)),
      issuer,
      der.sequence(time(notBefore), time(notAfter)),
      subject,
      key.export({ format: 'der', type: 'spki' }),
      ...(extensions.length === 0
        ? []
        : [
            der.context(3, der.sequence(...extensions)),
          ]),
    )

    return der.sequence(tbs, der.sequence(der.objectIdentifier(ECDSA_WITH_SHA256)), der.bitString(sign('sha256', tbs, { dsaEncoding: 'der', key: this.privateKey })))
  }
}
