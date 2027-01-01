import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { toLongForm, toShortForm, unparse, write } from './uuid.js'

const uuidString = 'cf47a128-769a-4563-8203-11f307b1926d'
const uuidBuffer = Buffer.from(uuidString.replace(/-/g, ''), 'hex')

describe('uuid', () => {
  describe('toShortForm', () => {
    it('should return short form UUIDs without providing a base UUID', () => {
      const VALUE = '0000003E-0000-1000-8000-0026BB765291'
      assert.equal(toShortForm(VALUE), '3E')
    })

    it('should return short form UUIDs when provided with a matching base UUID', () => {
      const VALUE = '0000003E-0000-1000-8000-0026BB765291'
      const BASE = '-0000-1000-8000-0026BB765291'
      assert.equal(toShortForm(VALUE, BASE), '3E')
    })

    it('should return standard UUIDs when provided with a non-matching base UUID', () => {
      const VALUE = '0000003E-0000-1000-8000-0026BB765292'
      const BASE = '-0000-1000-8000-0026BB765291'
      assert.equal(toShortForm(VALUE, BASE), VALUE)
    })

    it('should not be case-sensitive when checking if the UUID matches the base UUID', () => {
      const VALUE = '0000003e-0000-1000-8000-0026bb765291'
      const BASE = '-0000-1000-8000-0026BB765291'
      assert.equal(toShortForm(VALUE, BASE), '3E')
    })

    it('should not be case-sensitive when the base UUID is given in lowercase', () => {
      const BASE = '-0000-1000-8000-0026bb765291'
      assert.equal(toShortForm('0000003E-0000-1000-8000-0026BB765291', BASE), '3E')
      assert.equal(toShortForm('0000003e-0000-1000-8000-0026bb765291', BASE), '3E')
      assert.equal(toShortForm('0000003E-0000-1000-8000-0026BB765292', BASE), '0000003E-0000-1000-8000-0026BB765292')
    })
  })

  describe('toLongForm', () => {
    it('should return standard UUIDs', () => {
      const VALUE = '3E'
      const BASE = '-0000-1000-8000-0026BB765291'
      const EXPECTED = '0000003E-0000-1000-8000-0026BB765291'
      assert.equal(toLongForm(VALUE, BASE), EXPECTED)
    })
  })

  it('should read/write uuids from Buffer', () => {
    const uuid = unparse(uuidBuffer)
    assert.equal(uuid, uuidString)

    const buffer = write(uuid)
    assert.equal(buffer.toString('hex'), uuidBuffer.toString('hex'))
    assert.equal(unparse(buffer), uuid)
  })

  it('should read/write uuids from Buffer with offset', () => {
    const buffer = Buffer.concat([
      Buffer.alloc(5, 'A'),
      uuidBuffer,
    ])
    const uuid = unparse(buffer, 5)

    const resultBuffer = Buffer.alloc(21, 'FF', 'hex')
    assert.equal(write(uuid, resultBuffer, 5), resultBuffer)
    assert.equal(resultBuffer.toString('hex'), `ffffffffff${uuidBuffer.toString('hex')}`)
  })

  it('should refuse to read a uuid from a buffer which is too short', () => {
    assert.throws(() => unparse(uuidBuffer.subarray(0, 15)), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(
      'A UUID takes 16 bytes, but the buffer of 15 bytes has only 15 from offset 0 on',
    )))
    assert.throws(() => unparse(uuidBuffer, 1), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(
      'A UUID takes 16 bytes, but the buffer of 16 bytes has only 15 from offset 1 on',
    )))
    assert.throws(() => unparse(Buffer.alloc(2), 5), (thrown: unknown) => isDeepStrictEqual(thrown, new RangeError(
      'A UUID takes 16 bytes, but the buffer of 2 bytes has only 0 from offset 5 on',
    )))
  })

  it('should refuse to read a uuid from something which is not a buffer', () => {
    // @ts-expect-error: only a Buffer is accepted
    assert.throws(() => unparse('cf47a128769a4563820311f307b1926d'), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
      'A UUID can only be read from a Buffer',
    )))
    // @ts-expect-error: only a Buffer is accepted
    assert.throws(() => unparse(undefined), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError('A UUID can only be read from a Buffer')))
  })
})
