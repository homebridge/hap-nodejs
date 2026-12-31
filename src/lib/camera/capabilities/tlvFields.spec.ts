import type { TLVField } from './tlvFields.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'
import { format } from 'node:util'

import {
  decodeBase64Fields,
  decodeFields,
  listField,
  readBoolean,
  readEnum,
  readUInt8,
  readUInt16,
  readUInt32,
  readUInt64,
  readUUID,
  requiredField,
  writeUUID,
} from './tlvFields.js'

function field(name: string, hex: string): TLVField {
  return {
    name,
    value: Buffer.from(hex, 'hex'),
  }
}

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

describe('tlvFields', () => {
  for (const [what, hex, entries] of [
    ['no field', '', []],
    ['a lone zero-length item', '0100', []],
    [
      'one entry',
      '0101aa',
      ['aa'],
    ],
    [
      'two delimited entries',
      '0101aa00000101bb',
      ['aa', 'bb'],
    ],
  ] as const) {
    it(`listField reads ${what} as its entries`, () => {
      assert.deepEqual(listField(decodeFields(Buffer.from(hex, 'hex')), 1).map(entry => entry.toString('hex')), entries)
    })
  }

  it('the uint8 reader refuses an empty field, naming it', () => {
    assert.throws(() => readUInt8(field('Codec', '')), RangeError)
    assert.throws(() => readUInt8(field('Codec', '')), (error: Error) => error.message.includes('The Codec field is empty, but its format takes at least 1 byte.'))
  })

  it('the uint8 reader refuses a field two bytes long, naming it', () => {
    assert.throws(() => readUInt8(field('Codec', 'aabb')), RangeError)
    assert.throws(() => readUInt8(field('Codec', 'aabb')), { message: 'The Codec field is 2 bytes long, but its format takes at most 1 byte.' })
  })

  for (const [hex, expected] of [
    ['03', 3],
    ['0300', 3],
  ] as const) {
    it(`the uint16 reader reads ${hex} as ${expected}`, () => {
      assert.equal(readUInt16(field('Width', hex)), expected)
    })
  }

  it('the uint16 reader refuses an empty field, naming it', () => {
    assert.throws(() => readUInt16(field('Width', '')), RangeError)
    assert.throws(() => readUInt16(field('Width', '')), (error: Error) => error.message.includes('The Width field is empty, but its format takes at least 1 byte.'))
  })

  it('the uint16 reader refuses a field three bytes long, naming it', () => {
    assert.throws(() => readUInt16(field('Width', '030000')), RangeError)
    assert.throws(() => readUInt16(field('Width', '030000')), { message: 'The Width field is 3 bytes long, but its format takes at most 2 bytes.' })
  })

  // The 000001 row sets only its field's top byte: a reader that stops short of the field's last byte reads it wrong.
  for (const [hex, expected] of [
    ['03', 3],
    ['030000', 3],
    ['03000000', 3],
    ['000001', 65536],
  ] as const) {
    it(`the uint32 reader reads ${hex} as ${expected}`, () => {
      assert.equal(readUInt32(field('Video Tier', hex)), expected)
    })
  }

  it('the uint32 reader refuses an empty field, naming it', () => {
    assert.throws(() => readUInt32(field('Video Tier', '')), RangeError)
    assert.throws(() => readUInt32(field('Video Tier', '')), { message: 'The Video Tier field is empty, but its format takes at least 1 byte.' })
  })

  it('the uint32 reader refuses a field five bytes long, naming it', () => {
    assert.throws(() => readUInt32(field('Video Tier', '0300000000')), RangeError)
    assert.throws(() => readUInt32(field('Video Tier', '0300000000')), { message: 'The Video Tier field is 5 bytes long, but its format takes at most 4 bytes.' })
  })

  // The 0000000001 row sets only its field's top byte: a reader that stops short of the field's last byte reads it wrong.
  for (const [hex, expected] of [
    ['03', 3n],
    ['0300000000', 3n],
    ['0300000000000000', 3n],
    ['0000000001', 4294967296n],
  ] as const) {
    it(`the uint64 reader reads ${hex} as ${format(expected)}`, () => {
      assert.equal(readUInt64(field('Key Number', hex)), expected)
    })
  }

  it('the uint64 reader refuses an empty field, naming it', () => {
    assert.throws(() => readUInt64(field('Key Number', '')), RangeError)
    assert.throws(() => readUInt64(field('Key Number', '')), { message: 'The Key Number field is empty, but its format takes at least 1 byte.' })
  })

  it('the uint64 reader refuses a field nine bytes long, naming it', () => {
    assert.throws(() => readUInt64(field('Key Number', '030000000000000000')), RangeError)
    assert.throws(() => readUInt64(field('Key Number', '030000000000000000')), { message: 'The Key Number field is 9 bytes long, but its format takes at most 8 bytes.' })
  })

  it('the uuid reader refuses a field fifteen bytes long, naming it', () => {
    const fifteenBytes = '000102030405060708090a0b0c0d0e'

    assert.throws(() => readUUID(field('Sensor UUID', fifteenBytes)), RangeError)
    assert.throws(() => readUUID(field('Sensor UUID', fifteenBytes)), { message: 'The Sensor UUID field is 15 bytes long, but its format takes 16 bytes.' })
  })

  for (const [hex, expected] of [
    ['00', false],
    ['01', true],
  ] as const) {
    it(`the boolean reader reads ${hex} as ${expected}`, () => {
      assert.equal(readBoolean(field('Active', hex)), expected)
    })
  }

  it('the boolean reader refuses a byte other than 0 or 1', () => {
    assert.throws(() => readBoolean(field('Active', '02')), (error: Error) => error.message.includes('The Active field holds 2, but a boolean holds 0 or 1.'))
  })

  it('the enum reader refuses a value outside its set', () => {
    assert.throws(() => readEnum(field('Codec', '03'), new Set([1, 2])), { message: 'The Codec field holds 3, which is not one of its values.' })
  })

  it('requiredField refuses an absent field', () => {
    assert.throws(() => requiredField(decodeFields(Buffer.from('0201aa', 'hex')), 1, 'Codec'), (error: Error) => error.message.includes('The Codec field is missing.'))
  })

  it('requiredField refuses a repeated field', () => {
    assert.throws(() => requiredField(decodeFields(Buffer.from('0101aa00000101bb', 'hex')), 1, 'Codec'), { message: 'The Codec field appears more than once.' })
  })

  it('the uuid writer refuses a string that is not a uuid', () => {
    assert.throws(() => writeUUID('not-a-uuid', 'Session Identifier'), { message: 'The Session Identifier field takes a UUID, but "not-a-uuid" is not one.' })
  })

  for (const { name, value, hex } of [
    { name: 'the empty value', value: '', hex: '' },
    { name: 'one empty item', value: 'AQA=', hex: '0100' },
    { name: 'one item of one byte', value: 'AQEA', hex: '010100' },
  ]) {
    it(`the base64 reader decodes ${name}, which is canonical base64`, () => {
      assert.deepEqual(decodeBase64Fields(value), decodeFields(Buffer.from(hex, 'hex')))
    })
  }

  for (const { name, value } of NOT_CANONICAL) {
    it(`the base64 reader refuses ${name} with a type error that quotes none of the value`, () => {
      assert.throws(() => decodeBase64Fields(value), TypeError)
      assert.throws(() => decodeBase64Fields(value), { message: NOT_CANONICAL_SENTENCE })
    })
  }
})
