import type { CameraKeyPayload } from '../capabilities/provisioning.js'

import { Buffer } from 'node:buffer'
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto'

// The content key's derivation from the Camera Key, and the length of each part of a sealed segment.
const CONTENT_KEY_INFO = 'HomeKit 1.0 CMAF Content'
const KEY_LENGTH = 32
const IV_LENGTH = 16
const TAG_LENGTH = 16

// A key number takes the identifier's bits above its low 16, which carry the content key's tag, and must fit in 48 bits.
const KEY_NUMBER_LIMIT = 2n ** 48n
const CONTENT_KEY_TAG = 0x4000n

/**
 * The bytes sealing adds to a media segment: its IV before the ciphertext and its tag after.
 */
export const SEALING_OVERHEAD = IV_LENGTH + TAG_LENGTH

/**
 * The key a clip's media segments are sealed under, and the identifier its playlists name it by.
 */
export interface ContentKey {
  /**
   * The AES-256-GCM key, thirty-two bytes.
   */
  readonly key: Buffer
  /**
   * The key's identifier: the Camera Key's number shifted above 16 bits with the content key's tag set.
   */
  readonly identifier: bigint
}

/**
 * Derives a clip's content key from the Camera Key a hub wrote: HKDF-SHA256 over the key with an empty salt and the content info, thirty-two bytes.
 * @param cameraKey - The Camera Key and its number.
 * @returns The content key and its identifier.
 * @throws RangeError for a key that is not thirty-two bytes long or a key number of 48 bits or more.
 */
export function contentKeyOf(cameraKey: CameraKeyPayload): ContentKey {
  const { key, keyNumber } = cameraKey

  if (key.length !== KEY_LENGTH) {
    throw new RangeError('A Camera Key must be thirty-two bytes long.')
  }

  if (keyNumber < 0n || keyNumber >= KEY_NUMBER_LIMIT) {
    throw new RangeError('A Camera Key\'s number must fit in 48 bits.')
  }

  return {
    identifier: (keyNumber << 16n) | CONTENT_KEY_TAG,
    key: Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), CONTENT_KEY_INFO, KEY_LENGTH)),
  }
}

/**
 * The attributes of the key lines a clip's playlists carry, naming the key its media segments are sealed under.
 * @param contentKey - The clip's content key.
 * @returns The method and the key's address, its identifier in lowercase hexadecimal.
 */
export function keyAttributes(contentKey: ContentKey): string {
  return `METHOD=AES-256-GCM,URI="hksv3:${contentKey.identifier.toString(16)}.key"`
}

/**
 * Seals one media segment whole under a clip's content key.
 * @param contentKey - The clip's content key.
 * @param segment - The segment.
 * @returns A fresh random 16-byte IV, the AES-256-GCM ciphertext of the segment with no additional data, and the 16-byte tag.
 */
export function seal(contentKey: ContentKey, segment: Uint8Array): Buffer {
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', contentKey.key, iv, { authTagLength: TAG_LENGTH })

  return Buffer.concat([
    iv,
    cipher.update(segment),
    cipher.final(),
    cipher.getAuthTag(),
  ])
}
