import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { openSealedSegment, openSealedStart } from '../../../test-utils/sealedValues.js'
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

    assert.equal(contentKey.key.toString('hex'), CONTENT_KEY)
    assert.equal(contentKey.identifier, 0x10004000n)
    assert.equal(keyAttributes(contentKey), 'METHOD=AES-256-GCM,URI="hksv3:10004000.key"')
  })

  it('seals a segment whole as a 16-byte IV, its ciphertext and a 16-byte tag, which decrypts with no additional data', () => {
    const contentKey = contentKeyOf(CAMERA_KEY)
    const segment = Buffer.from('a media segment, prft, moof and mdat')
    const sealed = seal(contentKey, segment)

    assert.equal(sealed.length, segment.length + 32)
    assert.deepEqual(openSealedSegment(contentKey.key, sealed), segment)
  })

  it('seals a segment handed in parts as the parts joined, under a fresh IV each time, and a segment of one part as a segment whole', () => {
    const contentKey = contentKeyOf(CAMERA_KEY)
    const parts = [
      Buffer.from('a box, a moof and an mdat header, '),
      Buffer.from('a view of a run, '),
      Buffer.from('and its last octets'),
    ]
    const whole = Buffer.concat(parts)
    const sealed = seal(contentKey, ...parts)

    assert.equal(sealed.length, whole.length + 32)
    assert.deepEqual(openSealedSegment(contentKey.key, sealed), whole)
    assert.notDeepEqual(seal(contentKey, ...parts).subarray(0, 16), sealed.subarray(0, 16))
    assert.equal(seal(contentKey, whole).length, whole.length + 32)
    assert.deepEqual(openSealedSegment(contentKey.key, seal(contentKey, whole)), whole)
  })

  it('takes a fresh IV for every seal', () => {
    const contentKey = contentKeyOf(CAMERA_KEY)
    const segment = Buffer.alloc(64, 0x2A)

    assert.notDeepEqual(seal(contentKey, segment).subarray(0, 16), seal(contentKey, segment).subarray(0, 16))
  })

  it('seals a clip\'s start as the base64 of a JSON object of its method, IV, ciphertext, tag and key identifier in that order, its ciphertext opening '
    + 'under the content key to the start\'s ISO text, and its key identifier the one the key\'s address names', () => {
    const contentKey = contentKeyOf(CAMERA_KEY)
    const value = sealStart(contentKey, Date.parse('2026-11-12T00:00:05.321Z'))
    const line = JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as Record<'ciphertext' | 'iv' | 'kid' | 'method' | 'tag', string>

    // Each base64 text is the standard alphabet with its padding, which reads back as itself.
    for (const text of [
      value,
      line.iv,
      line.ciphertext,
      line.tag,
    ]) {
      assert.equal(Buffer.from(text, 'base64').toString('base64'), text)
    }

    assert.deepEqual(Object.keys(line), [
      'method',
      'iv',
      'ciphertext',
      'tag',
      'kid',
    ])
    assert.equal(line.method, 'AES-256-GCM')
    assert.deepEqual([line.iv, line.tag].map(text => Buffer.from(text, 'base64').length), [16, 16])
    assert.equal(openSealedStart(contentKey.key, line).toString('utf8'), '2026-11-12T00:00:05.321Z')
    assert.equal(keyAttributes(contentKey), `METHOD=AES-256-GCM,URI="hksv3:${line.kid}.key"`)
    assert.equal(line.kid, '10004000')
    assert.notEqual(sealStart(contentKey, Date.parse('2026-11-12T00:00:05.321Z')), value)
  })

  it('names a key whose identifier holds letters in lowercase, in a sealed start\'s key identifier and in the key\'s address alike', () => {
    const contentKey = contentKeyOf({
      ...CAMERA_KEY,
      keyNumber: 0xABCDEFn,
    })
    const line = JSON.parse(Buffer.from(sealStart(contentKey, Date.parse('2026-11-12T00:00:05.321Z')), 'base64').toString('utf8')) as Record<string, string>

    assert.equal(contentKey.identifier, 0xABCDEF4000n)
    assert.equal(line.kid, 'abcdef4000')
    assert.equal(keyAttributes(contentKey), 'METHOD=AES-256-GCM,URI="hksv3:abcdef4000.key"')
  })

  for (const [what, cameraKey, message] of [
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
  ] as const) {
    it(`refuses ${what}`, () => {
      assert.throws(() => contentKeyOf(cameraKey), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(message)))
    })
  }
})
