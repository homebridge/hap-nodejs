import { Buffer } from 'node:buffer'
import { createDecipheriv } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { contentKeyOf, keyAttributes, seal, sealStart } from './clipSealing.js'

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

  it('seals a segment handed in parts as the parts joined, under a fresh IV each time, and a segment of one part as a segment whole', () => {
    const contentKey = contentKeyOf(CAMERA_KEY)
    // A sealed segment's plaintext, read with no additional data under the IV before its ciphertext.
    const opened = (sealed: Buffer): Buffer => {
      const decipher = createDecipheriv('aes-256-gcm', contentKey.key, sealed.subarray(0, 16), { authTagLength: 16 })

      decipher.setAuthTag(sealed.subarray(-16))

      return Buffer.concat([
        decipher.update(sealed.subarray(16, -16)),
        decipher.final(),
      ])
    }
    const parts = [
      Buffer.from('a box, a moof and an mdat header, '),
      Buffer.from('a view of a run, '),
      Buffer.from('and its last octets'),
    ]
    const whole = Buffer.concat(parts)
    const sealed = seal(contentKey, ...parts)

    expect(sealed).toHaveLength(whole.length + 32)
    expect(opened(sealed)).toEqual(whole)
    expect(seal(contentKey, ...parts).subarray(0, 16)).not.toEqual(sealed.subarray(0, 16))
    expect(seal(contentKey, whole)).toHaveLength(whole.length + 32)
    expect(opened(seal(contentKey, whole))).toEqual(whole)
  })

  it('takes a fresh IV for every seal', () => {
    const contentKey = contentKeyOf(CAMERA_KEY)
    const segment = Buffer.alloc(64, 0x2A)

    expect(seal(contentKey, segment).subarray(0, 16)).not.toEqual(seal(contentKey, segment).subarray(0, 16))
  })

  it('seals a clip\'s start as the base64 of a JSON object of its method, IV, ciphertext, tag and key identifier in that order, its ciphertext opening '
    + 'under the content key to the start\'s ISO text, and its key identifier the one the key\'s address names', () => {
    const contentKey = contentKeyOf(CAMERA_KEY)
    const value = sealStart(contentKey, Date.parse('2026-11-12T00:00:05.321Z'))
    const line = JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as Record<string, string>
    const decipher = createDecipheriv('aes-256-gcm', contentKey.key, Buffer.from(line.iv, 'base64'), { authTagLength: 16 })

    decipher.setAuthTag(Buffer.from(line.tag, 'base64'))

    // Each base64 text is the standard alphabet with its padding, which reads back as itself.
    for (const text of [
      value,
      line.iv,
      line.ciphertext,
      line.tag,
    ]) {
      expect(Buffer.from(text, 'base64').toString('base64')).toBe(text)
    }

    expect(Object.keys(line)).toEqual([
      'method',
      'iv',
      'ciphertext',
      'tag',
      'kid',
    ])
    expect(line.method).toBe('AES-256-GCM')
    expect([line.iv, line.tag].map(text => Buffer.from(text, 'base64').length)).toEqual([16, 16])
    expect(Buffer.concat([
      decipher.update(Buffer.from(line.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8')).toBe('2026-11-12T00:00:05.321Z')
    expect(keyAttributes(contentKey)).toBe(`METHOD=AES-256-GCM,URI="hksv3:${line.kid}.key"`)
    expect(line.kid).toBe('10004000')
    expect(sealStart(contentKey, Date.parse('2026-11-12T00:00:05.321Z'))).not.toBe(value)
  })

  it('names a key whose identifier holds letters in lowercase, in a sealed start\'s key identifier and in the key\'s address alike', () => {
    const contentKey = contentKeyOf({
      ...CAMERA_KEY,
      keyNumber: 0xABCDEFn,
    })
    const line = JSON.parse(Buffer.from(sealStart(contentKey, Date.parse('2026-11-12T00:00:05.321Z')), 'base64').toString('utf8')) as Record<string, string>

    expect(contentKey.identifier).toBe(0xABCDEF4000n)
    expect(line.kid).toBe('abcdef4000')
    expect(keyAttributes(contentKey)).toBe('METHOD=AES-256-GCM,URI="hksv3:abcdef4000.key"')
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
