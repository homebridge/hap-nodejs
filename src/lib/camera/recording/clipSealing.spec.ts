import { Buffer } from 'node:buffer'
import { createDecipheriv } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { contentKeyOf, keyAttributes, seal } from './clipSealing.js'

// A Camera Key of the bytes 0 to 31 and key number 0x1000. The content key was recomputed through WebCrypto's HKDF, independently of the module's.
const CAMERA_KEY = {
  key: Buffer.from(Array.from({ length: 32 }, (_, index) => index)),
  keyNumber: 0x1000n,
}
const CONTENT_KEY = 'bc6ca5e67f07754fd51de3d56c9e9af2f8343636248ae1f1cd74fe09df84a317'

describe('clipSealing', () => {
  it('derives the content key and its identifier from the Camera Key and its number', () => {
    const contentKey = contentKeyOf(CAMERA_KEY)

    expect(contentKey.key.toString('hex')).toBe(CONTENT_KEY)
    expect(contentKey.identifier).toBe(0x10004000n)
    expect(keyAttributes(contentKey)).toBe('METHOD=AES-256-GCM,URI="hksv3:10004000.key"')
  })

  it('seals a segment whole as a 16-byte IV, its ciphertext and a 16-byte tag, which decrypts with no additional data', () => {
    const contentKey = contentKeyOf(CAMERA_KEY)
    const segment = Buffer.from('a media segment, prft, moof and mdat')
    const sealed = seal(contentKey, segment)
    const decipher = createDecipheriv('aes-256-gcm', contentKey.key, sealed.subarray(0, 16), { authTagLength: 16 })

    decipher.setAuthTag(sealed.subarray(-16))

    expect(sealed).toHaveLength(segment.length + 32)
    expect(Buffer.concat([
      decipher.update(sealed.subarray(16, -16)),
      decipher.final(),
    ])).toEqual(segment)
  })

  it('takes a fresh IV for every seal', () => {
    const contentKey = contentKeyOf(CAMERA_KEY)
    const segment = Buffer.alloc(64, 0x2A)

    expect(seal(contentKey, segment).subarray(0, 16)).not.toEqual(seal(contentKey, segment).subarray(0, 16))
  })

  it.each([
    [
      'a key of 31 bytes',
      {
        key: Buffer.alloc(31),
        keyNumber: 1n,
      },
      'A Camera Key must be thirty-two bytes long.',
    ],
    [
      'a key number that does not fit in 48 bits',
      {
        key: Buffer.alloc(32),
        keyNumber: 2n ** 48n,
      },
      'A Camera Key\'s number must fit in 48 bits.',
    ],
  ])('refuses %s', (_name, cameraKey, message) => {
    expect(() => contentKeyOf(cameraKey)).toThrow(new RangeError(message))
  })
})
