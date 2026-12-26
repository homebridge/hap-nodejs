import type { TLVField } from './tlvFields.js'

import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'
import { format } from 'node:util'

import { expect } from 'vitest'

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
      expect(listField(decodeFields(Buffer.from(hex, 'hex')), 1).map(entry => entry.toString('hex'))).toEqual(entries)
    })
  }

  it('the uint8 reader refuses an empty field, naming it', () => {
    expect(() => readUInt8(field('Codec', ''))).toThrow(RangeError)
    expect(() => readUInt8(field('Codec', ''))).toThrow('The Codec field is empty, but its format takes at least 1 byte.')
  })

  it('the uint8 reader refuses a field two bytes long, naming it', () => {
    expect(() => readUInt8(field('Codec', 'aabb'))).toThrow(RangeError)
    expect(() => readUInt8(field('Codec', 'aabb'))).toThrow('The Codec field is 2 bytes long, but its format takes at most 1 byte.')
  })

  for (const [hex, expected] of [
    ['03', 3],
    ['0300', 3],
  ] as const) {
    it(`the uint16 reader reads ${hex} as ${expected}`, () => {
      expect(readUInt16(field('Width', hex))).toBe(expected)
    })
  }

  it('the uint16 reader refuses an empty field, naming it', () => {
    expect(() => readUInt16(field('Width', ''))).toThrow(RangeError)
    expect(() => readUInt16(field('Width', ''))).toThrow('The Width field is empty, but its format takes at least 1 byte.')
  })

  it('the uint16 reader refuses a field three bytes long, naming it', () => {
    expect(() => readUInt16(field('Width', '030000'))).toThrow(RangeError)
    expect(() => readUInt16(field('Width', '030000'))).toThrow('The Width field is 3 bytes long, but its format takes at most 2 bytes.')
  })

  // The 000001 row sets only its field's top byte: a reader that stops short of the field's last byte reads it wrong.
  for (const [hex, expected] of [
    ['03', 3],
    ['030000', 3],
    ['03000000', 3],
    ['000001', 65536],
  ] as const) {
    it(`the uint32 reader reads ${hex} as ${expected}`, () => {
      expect(readUInt32(field('Video Tier', hex))).toBe(expected)
    })
  }

  it('the uint32 reader refuses an empty field, naming it', () => {
    expect(() => readUInt32(field('Video Tier', ''))).toThrow(RangeError)
    expect(() => readUInt32(field('Video Tier', ''))).toThrow('The Video Tier field is empty, but its format takes at least 1 byte.')
  })

  it('the uint32 reader refuses a field five bytes long, naming it', () => {
    expect(() => readUInt32(field('Video Tier', '0300000000'))).toThrow(RangeError)
    expect(() => readUInt32(field('Video Tier', '0300000000'))).toThrow('The Video Tier field is 5 bytes long, but its format takes at most 4 bytes.')
  })

  // The 0000000001 row sets only its field's top byte: a reader that stops short of the field's last byte reads it wrong.
  for (const [hex, expected] of [
    ['03', 3n],
    ['0300000000', 3n],
    ['0300000000000000', 3n],
    ['0000000001', 4294967296n],
  ] as const) {
    it(`the uint64 reader reads ${hex} as ${format(expected)}`, () => {
      expect(readUInt64(field('Key Number', hex))).toBe(expected)
    })
  }

  it('the uint64 reader refuses an empty field, naming it', () => {
    expect(() => readUInt64(field('Key Number', ''))).toThrow(RangeError)
    expect(() => readUInt64(field('Key Number', ''))).toThrow('The Key Number field is empty, but its format takes at least 1 byte.')
  })

  it('the uint64 reader refuses a field nine bytes long, naming it', () => {
    expect(() => readUInt64(field('Key Number', '030000000000000000'))).toThrow(RangeError)
    expect(() => readUInt64(field('Key Number', '030000000000000000'))).toThrow('The Key Number field is 9 bytes long, but its format takes at most 8 bytes.')
  })

  it('the uuid reader refuses a field fifteen bytes long, naming it', () => {
    const fifteenBytes = '000102030405060708090a0b0c0d0e'

    expect(() => readUUID(field('Sensor UUID', fifteenBytes))).toThrow(RangeError)
    expect(() => readUUID(field('Sensor UUID', fifteenBytes))).toThrow('The Sensor UUID field is 15 bytes long, but its format takes 16 bytes.')
  })

  for (const [hex, expected] of [
    ['00', false],
    ['01', true],
  ] as const) {
    it(`the boolean reader reads ${hex} as ${expected}`, () => {
      expect(readBoolean(field('Active', hex))).toBe(expected)
    })
  }

  it('the boolean reader refuses a byte other than 0 or 1', () => {
    expect(() => readBoolean(field('Active', '02'))).toThrow('The Active field holds 2, but a boolean holds 0 or 1.')
  })

  it('the enum reader refuses a value outside its set', () => {
    expect(() => readEnum(field('Codec', '03'), new Set([1, 2]))).toThrow('The Codec field holds 3, which is not one of its values.')
  })

  it('requiredField refuses an absent field', () => {
    expect(() => requiredField(decodeFields(Buffer.from('0201aa', 'hex')), 1, 'Codec')).toThrow('The Codec field is missing.')
  })

  it('requiredField refuses a repeated field', () => {
    expect(() => requiredField(decodeFields(Buffer.from('0101aa00000101bb', 'hex')), 1, 'Codec')).toThrow('The Codec field appears more than once.')
  })

  it('the uuid writer refuses a string that is not a uuid', () => {
    expect(() => writeUUID('not-a-uuid', 'Session Identifier')).toThrow('The Session Identifier field takes a UUID, but "not-a-uuid" is not one.')
  })

  for (const { name, value, hex } of [
    { name: 'the empty value', value: '', hex: '' },
    { name: 'one empty item', value: 'AQA=', hex: '0100' },
    { name: 'one item of one byte', value: 'AQEA', hex: '010100' },
  ]) {
    it(`the base64 reader decodes ${name}, which is canonical base64`, () => {
      expect(decodeBase64Fields(value)).toEqual(decodeFields(Buffer.from(hex, 'hex')))
    })
  }

  for (const { name, value } of NOT_CANONICAL) {
    it(`the base64 reader refuses ${name} with a type error that quotes none of the value`, () => {
      expect(() => decodeBase64Fields(value)).toThrow(TypeError)
      expect(() => decodeBase64Fields(value)).toThrow(NOT_CANONICAL_SENTENCE)
    })
  }
})
