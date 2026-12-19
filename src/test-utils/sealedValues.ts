// The openers of the values a clip's sealing writes, a sealed segment and a sealed start, which every clip suite reads a sealed value through.
import { Buffer } from 'node:buffer'
import { createDecipheriv } from 'node:crypto'

// The length of a sealed value's IV and of its tag, in octets.
const IV_LENGTH = 16
const TAG_LENGTH = 16

/**
 * A sealed start's parts, each in standard base64, as the JSON object of a clip's date line carries them.
 */
export interface SealedStart {
  readonly ciphertext: string
  readonly iv: string
  readonly tag: string
}

// Opens AES-256-GCM ciphertext under a content key with no additional data, answering its plaintext, and throws where the tag does not verify.
function open(key: Buffer, iv: Uint8Array, ciphertext: Uint8Array, tag: Uint8Array): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LENGTH })

  decipher.setAuthTag(tag)

  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ])
}

/**
 * Opens a sealed segment, a 16-octet IV, the ciphertext and a 16-octet tag, under a clip's content key.
 * @param key - The content key's bytes.
 * @param sealed - The sealed segment.
 * @returns The segment's plaintext.
 */
export function openSealedSegment(key: Buffer, sealed: Uint8Array): Buffer {
  return open(key, sealed.subarray(0, IV_LENGTH), sealed.subarray(IV_LENGTH, -TAG_LENGTH), sealed.subarray(-TAG_LENGTH))
}

/**
 * Opens a sealed start, its IV, ciphertext and tag each in base64, under a clip's content key.
 * @param key - The content key's bytes.
 * @param sealed - The sealed start's parts.
 * @returns The start's plaintext, its ISO 8601 text as UTF-8.
 */
export function openSealedStart(key: Buffer, sealed: SealedStart): Buffer {
  return open(key, Buffer.from(sealed.iv, 'base64'), Buffer.from(sealed.ciphertext, 'base64'), Buffer.from(sealed.tag, 'base64'))
}
