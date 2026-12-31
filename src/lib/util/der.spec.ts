import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import * as der from './der.js'

// Each vector is the DER encoding X.690 gives its value, the header's tag and length octets included.
describe('der', () => {
  it('writes an INTEGER in the fewest octets, a leading zero octet keeping a set high bit positive', () => {
    assert.equal(der.integer(0n).toString('hex'), '020100')
    assert.equal(der.integer(127n).toString('hex'), '02017f')
    assert.equal(der.integer(128n).toString('hex'), '02020080')
    assert.equal(der.integer(256n).toString('hex'), '02020100')
    assert.equal(der.integer(2n ** 64n - 1n).toString('hex'), '020900ffffffffffffffff')
  })

  it('writes an OBJECT IDENTIFIER, the first two arcs combined and every arc in base 128', () => {
    assert.equal(der.objectIdentifier('2.5.4.3').toString('hex'), '0603550403')
    assert.equal(der.objectIdentifier('2.999.3').toString('hex'), '0603883703')
    assert.equal(der.objectIdentifier('1.2.840.10045.4.3.2').toString('hex'), '06082a8648ce3d040302')
  })

  it('writes a UTF8String and a BIT STRING of whole octets', () => {
    assert.equal(der.utf8String('é').toString('hex'), '0c02c3a9')
    assert.equal(der.bitString(Buffer.from([1, 2])).toString('hex'), '0303000102')
  })

  it('writes a context-specific element and a SEQUENCE, empty or holding elements', () => {
    assert.equal(der.context(0).toString('hex'), 'a000')
    assert.equal(der.context(1, der.sequence()).toString('hex'), 'a1023000')
    assert.equal(der.sequence().toString('hex'), '3000')
  })

  it('writes a SET OF its elements sorted by their encodings', () => {
    assert.equal(der.set(der.integer(5n), der.utf8String('a'), der.integer(1n)).toString('hex'), '31090201010201050c0161')
  })

  for (const [length, header] of [
    [127, '0c7f'],
    [128, '0c8180'],
    [255, '0c81ff'],
    [256, '0c820100'],
    [65535, '0c82ffff'],
    [65536, '0c83010000'],
  ] as [number, string][]) {
    it(`writes the header of a UTF8String of ${length} octets in the shortest length form`, () => {
      const written = der.utf8String('a'.repeat(length))

      assert.equal(written.subarray(0, header.length / 2).toString('hex'), header)
      assert.equal(written.length, header.length / 2 + length)
    })
  }

  it('refuses a negative integer', () => {
    assert.throws(() => der.integer(-1n), RangeError)
  })

  for (const dotted of ['1', '1..2', '1.0x10', '3.1', '1.40']) {
    it(`refuses the object identifier '${dotted}'`, () => {
      assert.throws(() => der.objectIdentifier(dotted), RangeError)
    })
  }

  it('refuses a context tag number past the single-octet form', () => {
    assert.throws(() => der.context(31), RangeError)
  })
})
