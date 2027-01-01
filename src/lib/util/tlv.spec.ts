import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { titleValue } from '../../test-utils/runner/titleValue.js'
import {
  decode,
  decodeCanonicalBase64,
  decodeList,
  decodeWithLists,
  encode,
  padUIntLE,
  readBigUInt64LE,
  readUInt64LE,
  readVariableUIntLE,
  writeBigUInt64LE,
  writeVariableUIntLE,
} from './tlv.js'

const HELLO_WORLD_BUFFER = Buffer.from('Hello World!')

// Node's decoder reads each value below as whole TLV items or none. Only the canonical check refuses it, and each refusal's message is matched whole
// against one fixed sentence, which means it quotes none of the value.
const NOT_CANONICAL = [
  { name: 'characters outside the alphabet', value: '!!!!' },
  { name: 'a value behind a space', value: ' AQEA' },
  { name: 'a value without its padding', value: 'AQA' },
  { name: 'a last character with spare bits set', value: 'AQB=' },
  { name: 'a value followed by a line feed', value: 'AQA=\n' },
  { name: 'the URL-safe alphabet', value: 'AQH_' },
  { name: 'two values joined', value: 'AQA=AQA=' },
]
const NOT_CANONICAL_SENTENCE = /^The value is not canonical base64, which means its TLV8 fields cannot be read\.$/

describe('tlv', () => {
  describe('encode', () => {
    it('encode simple integer', () => {
      const encoded = encode(1, 42)
      assert.deepEqual(encoded.toString('hex'), '01012a')
    })

    it('should reject a further type which is not a number', () => {
      // the types can not tell a type from a value in the list of further arguments, so this compiles
      assert.throws(() => encode(1, 42, 'two', 43), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError('A TLV type must be a number, got string')))
    })

    it('encode simple string', () => {
      const encoded = encode(2, 'Hello World!')
      assert.deepEqual(encoded.toString('hex'), `020c${HELLO_WORLD_BUFFER.toString('hex')}`)
    })

    it('encode simple string as Buffer', () => {
      const buffer = Buffer.from('Hello World!')
      const encoded = encode(3, buffer)
      assert.deepEqual(encoded.toString('hex'), `030c${HELLO_WORLD_BUFFER.toString('hex')}`)
    })

    it('encode tlv list', () => {
      const encoded = encode(4, [1, 2, 3, 4, 5])
      assert.deepEqual(encoded.toString('hex'), '040101'
      + '0000'
      + '040102'
      + '0000'
      + '040103'
      + '0000'
      + '040104'
      + '0000'
      + '040105')
    })

    it('encode single value tlv list', () => {
      const encoded = encode(5, [1])
      assert.deepEqual(encoded.toString('hex'), '050101')
    })

    it('encode empty tlv list', () => {
      const encoded = encode(6, [])
      assert.deepEqual(encoded.toString('hex'), '0600')
    })

    it('ensure too long buffers are split!', () => {
      const fill = Buffer.from([1, 2, 3])

      const buffer = Buffer.alloc(615, fill)
      const encoded = encode(0x01, buffer)

      assert.deepEqual(encoded.toString('hex'), `01ff${Buffer.alloc(255, fill).toString('hex')
      }01ff${Buffer.alloc(255, fill).toString('hex')
      }0169${Buffer.alloc(105, fill).toString('hex')}`)
    })

    it('encode via varargs', () => {
      const encoded = encode(0x01, 1, 0x02, 2, 0x03, 3)
      assert.deepEqual(encoded.toString('hex'), '010101020102030103')
    })
  })

  describe('decode', () => {
    it('decode single element', () => {
      const decoded = decode(Buffer.from('010101', 'hex'))
      assert.deepEqual(decoded, {
        1: Buffer.from('01', 'hex'),
      })
    })

    it('decode multiple elements', () => {
      const decoded = decode(Buffer.from('010101020102030103', 'hex'))
      assert.deepEqual(decoded, {
        1: Buffer.from('01', 'hex'),
        2: Buffer.from('02', 'hex'),
        3: Buffer.from('03', 'hex'),
      })
    })

    it('decode concatenation of multiple elements', () => {
      const decoded = decode(Buffer.from('010101010102010103', 'hex'))
      assert.deepEqual(decoded, {
        1: Buffer.from('010203', 'hex'),
      })
    })

    it('should throw on truncated buffer (incomplete header)', () => {
      // Only 1 byte — not enough for type + length
      assert.throws(() => decode(Buffer.from('01', 'hex')), (error: Error) => error.message.includes('incomplete type/length header'))
    })

    it('should throw when declared length exceeds remaining buffer', () => {
      // Type 0x01, length 0x05, but only 2 bytes of data follow
      assert.throws(() => decode(Buffer.from('01050102', 'hex')), (error: Error) => error.message.includes('declared length'))
    })

    it('should not throw on valid zero-length entry', () => {
      // Type 0x01, length 0x00
      assert.doesNotThrow(() => decode(Buffer.from('0100', 'hex')))
    })
  })

  describe('decodeWithLists', () => {
    it('decode single element', () => {
      const decoded = decodeWithLists(Buffer.from('010101', 'hex'))
      assert.deepEqual(decoded, {
        1: Buffer.from('01', 'hex'),
      })
    })

    it('decode multiple elements', () => {
      const decoded = decodeWithLists(Buffer.from('010101020102030103', 'hex'))
      assert.deepEqual(decoded, {
        1: Buffer.from('01', 'hex'),
        2: Buffer.from('02', 'hex'),
        3: Buffer.from('03', 'hex'),
      })
    })

    it('decode concatenation of multiple elements', () => {
      // tlv entries longer than 255 are split over multiple entries
      // decodeWithList should reassemble them to a single entry!
      const content = Buffer.concat([
        Buffer.from('01ff', 'hex'),
        Buffer.alloc(255, 'A', 'ascii'),
        Buffer.from('0102', 'hex'),
        Buffer.alloc(2, 'A', 'ascii'),
      ])

      const decoded = decodeWithLists(content)
      assert.deepEqual(decoded, {
        1: Buffer.alloc(257, 'A', 'ascii'),
      })
    })

    it('decode list of entries', () => {
      const content = Buffer.from(
        '010101'
        + '0000'
        + '010102'
        + '0000'
        + '010103'
        + '0000'
        + '010104',
        'hex',
      )

      const decoded = decodeWithLists(content)
      assert.deepEqual(decoded, {
        1: [
          Buffer.from('01', 'hex'),
          Buffer.from('02', 'hex'),
          Buffer.from('03', 'hex'),
          Buffer.from('04', 'hex'),
        ],
      })
    })

    it('decode list of entries where some are split due to size limits', () => {
      const content = Buffer.concat([
        Buffer.from('01010b', 'hex'),
        Buffer.from('0000', 'hex'),
        Buffer.from('01010c', 'hex'),
        Buffer.from('0000', 'hex'),
        Buffer.from('01ff', 'hex'),
        Buffer.alloc(255, 'A', 'ascii'),
        Buffer.from('0102', 'hex'),
        Buffer.alloc(2, 'A', 'ascii'),
      ])

      const decoded = decodeWithLists(content)
      assert.deepEqual(decoded, {
        1: [
          Buffer.from('0b', 'hex'),
          Buffer.from('0c', 'hex'),
          Buffer.alloc(257, 'A', 'ascii'),
        ],
      })
    })

    it('reject lists which are not properly separated with zero tlv type', () => {
      assert.throws(() => decodeWithLists(Buffer.from('01010a01010b', 'hex')))
    })

    it('reject an entry whose declared length exceeds the buffer instead of truncating it', () => {
      assert.throws(() => decodeWithLists(Buffer.from('010aaa', 'hex')), { message: 'TLV decode failure: declared length 10 exceeds remaining buffer 1' })
    })

    it('reject a trailing byte which is not a complete type/length header', () => {
      assert.throws(() => decodeWithLists(Buffer.from('0101aa02', 'hex')), (error: Error) => error.message.includes('TLV decode failure: incomplete type/length header'))
    })
  })

  describe('decodeList', () => {
    it('should throw on a value which is shorter than its declared length', () => {
      assert.throws(() => decodeList(Buffer.from('0105aa', 'hex'), 0x01), (error: Error) => error.message.includes('declared length 5 exceeds remaining buffer 1'))
    })

    it('should throw on a type byte without a length byte', () => {
      assert.throws(() => decodeList(Buffer.from('0101aa02', 'hex'), 0x01), (error: Error) => error.message.includes('incomplete type/length header'))
    })

    it('simple concatenated list buffer', () => {
      const decoded = decodeList(Buffer.from('010101010102010103010104', 'hex'), 0x01)

      assert.deepEqual(decoded, [
        {
          1: Buffer.from('01', 'hex'),
        },
        {
          1: Buffer.from('02', 'hex'),
        },
        {
          1: Buffer.from('03', 'hex'),
        },
        {
          1: Buffer.from('04', 'hex'),
        },
      ])
    })

    it('list buffer with multiple tlv entries', () => {
      const decoded = decodeList(Buffer.from(
        '01010102010a'
        + '01010202010b',
        'hex',
      ), 0x01)

      assert.deepEqual(decoded, [
        {
          1: Buffer.from('01', 'hex'),
          2: Buffer.from('0a', 'hex'),
        },
        {
          1: Buffer.from('02', 'hex'),
          2: Buffer.from('0b', 'hex'),
        },
      ])
    })

    it('concatenate multiple entries of same value', () => {
      const decoded = decodeList(Buffer.from('01010102010a02010b', 'hex'), 0x01)

      assert.deepEqual(decoded, [
        {
          1: Buffer.from('01', 'hex'),
          2: Buffer.from('0a0b', 'hex'),
        },
      ])
    })

    it('reject ill-formatted tlv list', () => {
      assert.throws(() => decodeList(Buffer.from('020101', 'hex'), 0x01))
    })
  })

  describe('decodeCanonicalBase64', () => {
    for (const { name, value, hex } of [
      { name: 'the empty value', value: '', hex: '' },
      { name: 'a value that ends on a whole group', value: 'AQEA', hex: '010100' },
      { name: 'a value that ends on padding and holds no whole TLV8 item', value: '/w==', hex: 'ff' },
    ]) {
      it(`the base64 decoder answers the bytes of ${titleValue(name)}`, () => {
        assert.equal(decodeCanonicalBase64(value).toString('hex'), hex)
      })
    }

    for (const { name, value } of NOT_CANONICAL) {
      it(`the base64 decoder refuses ${name} with a type error that quotes none of the value`, () => {
        assert.throws(() => decodeCanonicalBase64(value), TypeError)
        assert.throws(() => decodeCanonicalBase64(value), { message: NOT_CANONICAL_SENTENCE })
      })
    }
  })

  describe('padUIntLE', () => {
    it('refuses an empty value with a range error', () => {
      assert.throws(() => padUIntLE(Buffer.alloc(0), 4), RangeError)
      assert.throws(() => padUIntLE(Buffer.alloc(0), 4), (error: Error) => error.message.includes('An integer takes at least 1 byte, but its value is empty.'))
    })

    for (const { length, value, padded } of [
      { length: 1, value: '7f', padded: '7f000000' },
      { length: 2, value: '017f', padded: '017f0000' },
      { length: 3, value: '01027f', padded: '01027f00' },
    ]) {
      it(`answers a value of ${length} of its 4 bytes with the missing high bytes zero, the value as it was`, () => {
        const buffer = Buffer.from(value, 'hex')

        assert.equal(padUIntLE(buffer, 4).toString('hex'), padded)
        assert.equal(buffer.toString('hex'), value)
      })
    }

    for (const { name, value } of [
      { name: 'the width', value: '0102037f' },
      { name: 'more than the width', value: '01020304057f' },
    ]) {
      it(`answers a value of ${name} as the same buffer`, () => {
        const buffer = Buffer.from(value, 'hex')

        assert.equal(padUIntLE(buffer, 4), buffer)
        assert.equal(buffer.toString('hex'), value)
      })
    }
  })

  describe('buffer', () => {
    it('writeVariableUIntLE', () => {
      // negative numbers are not allowed
      assert.throws(() => writeVariableUIntLE(-1))

      const input8 = 128
      const buffer8 = writeVariableUIntLE(input8)
      assert.equal(buffer8.length, 1)
      assert.equal(buffer8.readUInt8(0), input8)
      assert.equal(readVariableUIntLE(buffer8), input8)

      const input16 = 512
      const buffer16 = writeVariableUIntLE(input16)
      assert.equal(buffer16.length, 2)
      assert.equal(buffer16.readUInt16LE(0), input16)
      assert.equal(readVariableUIntLE(buffer16), input16)

      const input32 = 70_000
      const buffer32 = writeVariableUIntLE(input32)
      assert.equal(buffer32.length, 4)
      assert.equal(buffer32.readUInt32LE(0), input32)
      assert.equal(readVariableUIntLE(buffer32), input32)

      const input64 = 2 * 0xFFFFFFFF
      const buffer64 = writeVariableUIntLE(input64) // shifted by one
      assert.equal(buffer64.length, 8)
      // hex is just 32 bit 0xFF shifter by one
      assert.equal(buffer64.toString('hex'), 'feffffff01000000')
      assert.equal(readVariableUIntLE(buffer64), input64)
    })

    for (const { width, value, expected } of [
      { width: 3, value: '010203', expected: 0x030201 },
      { width: 5, value: '0102030405', expected: 0x0504030201 },
      { width: 6, value: '010203040506', expected: 0x060504030201 },
      { width: 7, value: '01020304050607', expected: 0x07060504030201 },
    ]) {
      it(`readVariableUIntLE reads an integer of ${width} bytes, a width writeVariableUIntLE never writes`, () => {
        assert.equal(readVariableUIntLE(Buffer.from(value, 'hex')), expected)
      })
    }

    for (const length of [0, 9]) {
      it(`readVariableUIntLE refuses a value of ${length} bytes`, () => {
        assert.throws(() => readVariableUIntLE(Buffer.alloc(length)), (error: Error) => error.message.includes(`Can't read uint LE with length ${length}`))
      })
    }

    // A list's length is its number of entries, which reads as a width unless the entries themselves are refused.
    for (const length of [2, 3, 8, 9]) {
      it(`readVariableUIntLE refuses an entry repeated ${length} times, which decodes as a list of values`, () => {
        const entries = decodeWithLists(encode(1, Array.from<number>({ length }).fill(1)))[1]

        assert.equal(entries.length, length)
        assert.throws(() => readVariableUIntLE(entries as Buffer))
      })
    }
  })

  describe('bigint', () => {
    for (const [name, value, hex] of [
      ['0', 0n, '0000000000000000'],
      ['1', 1n, '0100000000000000'],
      ['255', 255n, 'ff00000000000000'],
      ['2^32', 2n ** 32n, '0000000001000000'],
      ['2^53 - 1', 2n ** 53n - 1n, 'ffffffffffff1f00'],
      ['2^53', 2n ** 53n, '0000000000002000'],
      ['2^53 + 1', 2n ** 53n + 1n, '0100000000002000'],
      ['2^63', 2n ** 63n, '0000000000000080'],
      ['2^64 - 1', 2n ** 64n - 1n, 'ffffffffffffffff'],
    ] as [string, bigint, string][]) {
      it(`writeBigUInt64LE and readBigUInt64LE round-trip ${name} exactly`, () => {
        assert.equal(writeBigUInt64LE(value).toString('hex'), hex)
        assert.equal(readBigUInt64LE(Buffer.from(hex, 'hex')), value)
      })
    }

    it('readBigUInt64LE reads 2^53 + 1 exactly, where readUInt64LE rounds it to 2^53', () => {
      const buffer = Buffer.from('0100000000002000', 'hex')
      assert.equal(readBigUInt64LE(buffer), 9007199254740993n)
      assert.equal(readUInt64LE(buffer), 9007199254740992)
    })

    it('readBigUInt64LE reads at an offset', () => {
      assert.equal(readBigUInt64LE(Buffer.from('aa0100000000002000', 'hex'), 1), 9007199254740993n)
    })

    it('writeBigUInt64LE throws a RangeError outside the uint64 range', () => {
      assert.throws(() => writeBigUInt64LE(2n ** 64n), RangeError)
      assert.throws(() => writeBigUInt64LE(-1n), RangeError)
    })
  })
})
