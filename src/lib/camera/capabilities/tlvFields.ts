import { Buffer } from 'node:buffer'

import { counted } from '../../util/counted.js'
import { decodeWithLists, encode, readBigUInt64LE, writeBigUInt64LE } from '../../util/tlv.js'
import * as uuid from '../../util/uuid.js'

/* The field layer every codec of the camera stack reads and writes through. The width checks, the list rule and the error sentences are written once
 * rather than in each codec. An integer is read at any width from one byte up to its spec-table width, the missing high bytes zero, because a TLV8
 * integer takes the minimum number of bytes that holds it and the hubs write the camera tables that way, while the encoders write the table width, which
 * every controller reads. A base64 value is read only in its canonical form, the one that encodes back to itself, because Node's decoder skips what it
 * cannot read and stops at padding: a value no controller writes would decode as whatever its readable part holds. Each error names the field by its
 * spec name, and a refusal reads against the table it came from. The module is internal to the codecs: nothing here reaches the public API.
 */

export { writeUInt16, writeUInt32 } from '../../util/tlv.js'

/**
 * The fields of one decoded TLV8 value by tag, a field that a delimiter repeats holding every entry.
 */
export type TLVFields = Record<number, Buffer | Buffer[]>

/**
 * One field of a decoded TLV8 value, carried with its spec name so every error a reader throws names it.
 */
export interface TLVField {
  /**
   * The field's name in its spec table.
   */
  readonly name: string
  /**
   * The field's value bytes.
   */
  readonly value: Buffer
}

function checkWidth(field: TLVField, width: number): Buffer {
  if (field.value.length !== width) {
    throw new RangeError(`The ${field.name} field is ${counted(field.value.length, 'byte')} long, but its format takes ${counted(width, 'byte')}.`)
  }

  return field.value
}

function checkIntegerWidth(field: TLVField, width: number): Buffer {
  if (field.value.length === 0) {
    throw new RangeError(`The ${field.name} field is empty, but its format takes at least 1 byte.`)
  }

  if (field.value.length > width) {
    throw new RangeError(`The ${field.name} field is ${counted(field.value.length, 'byte')} long, but its format takes at most ${counted(width, 'byte')}.`)
  }

  if (field.value.length === width) {
    return field.value
  }

  // A narrower integer is copied into a zeroed buffer of the format's width. Each reader keeps its one full-width read and only a narrow field allocates.
  const padded = Buffer.alloc(width)
  field.value.copy(padded)
  return padded
}

/**
 * Decodes a TLV8 buffer into its fields, a repeated field's entries kept apart rather than joined.
 * @param buffer - The TLV8 bytes.
 * @returns The fields by tag.
 */
export function decodeFields(buffer: Buffer): TLVFields {
  return decodeWithLists(buffer)
}

/**
 * Decodes a base64 characteristic value into its TLV8 fields. A value that is not canonical base64, one that does not encode back to itself, is refused
 * with a `TypeError` whose message quotes none of the value, because a control point's value can carry a key and a refusal's message reaches a debug line.
 * @param value - The characteristic value.
 * @returns The fields by tag.
 */
export function decodeBase64Fields(value: string): TLVFields {
  const buffer = Buffer.from(value, 'base64')

  if (buffer.toString('base64') !== value) {
    throw new TypeError('The value is not canonical base64, which means its TLV8 fields cannot be read.')
  }

  return decodeFields(buffer)
}

/**
 * Reads a field that may be absent.
 * @param fields - The decoded fields.
 * @param tag - The field's tag.
 * @param name - The field's spec name.
 * @returns The field, or undefined when it is absent.
 */
export function optionalField(fields: TLVFields, tag: number, name: string): TLVField | undefined {
  const value = fields[tag]

  if (value === undefined) {
    return undefined
  }

  if (Array.isArray(value)) {
    throw new TypeError(`The ${name} field appears more than once.`)
  }

  return { name, value }
}

/**
 * Reads a field the spec requires.
 * @param fields - The decoded fields.
 * @param tag - The field's tag.
 * @param name - The field's spec name.
 * @returns The field.
 */
export function requiredField(fields: TLVFields, tag: number, name: string): TLVField {
  const field = optionalField(fields, tag, name)

  if (field === undefined) {
    throw new TypeError(`The ${name} field is missing.`)
  }

  return field
}

/**
 * Reads a repeated field's entries.
 * @param fields - The decoded fields.
 * @param tag - The field's tag.
 * @returns Each entry's bytes, none when the field is absent.
 */
export function listField(fields: TLVFields, tag: number): Buffer[] {
  const value = fields[tag]

  if (value === undefined) {
    return []
  }

  if (Array.isArray(value)) {
    return value
  }

  // An empty list encodes as one zero-length item, and a lone empty entry reads as no entries.
  return value.length === 0
    ? []
    : [value]
}

/**
 * Reads a uint8 field.
 * @param field - The field.
 * @returns The integer.
 */
export function readUInt8(field: TLVField): number {
  return checkIntegerWidth(field, 1).readUInt8(0)
}

/**
 * Reads a little-endian uint16 field.
 * @param field - The field.
 * @returns The integer.
 */
export function readUInt16(field: TLVField): number {
  return checkIntegerWidth(field, 2).readUInt16LE(0)
}

/**
 * Reads a little-endian uint32 field.
 * @param field - The field.
 * @returns The integer.
 */
export function readUInt32(field: TLVField): number {
  return checkIntegerWidth(field, 4).readUInt32LE(0)
}

/**
 * Reads a little-endian uint64 field as a bigint, exact across the whole range.
 * @param field - The field.
 * @returns The integer.
 */
export function readUInt64(field: TLVField): bigint {
  return readBigUInt64LE(checkIntegerWidth(field, 8))
}

/**
 * Reads a boolean field, one byte holding 0 or 1.
 * @param field - The field.
 * @returns The boolean.
 */
export function readBoolean(field: TLVField): boolean {
  const value = readUInt8(field)

  if (value > 1) {
    throw new RangeError(`The ${field.name} field holds ${value}, but a boolean holds 0 or 1.`)
  }

  return value === 1
}

/**
 * Reads a sixteen-byte UUID data field.
 * @param field - The field.
 * @returns The UUID in its lowercase canonical form.
 */
export function readUUID(field: TLVField): string {
  return uuid.unparse(checkWidth(field, 16))
}

/**
 * Reads a UTF-8 string field.
 * @param field - The field.
 * @returns The string.
 */
export function readString(field: TLVField): string {
  return field.value.toString('utf8')
}

/**
 * Reads a one-byte enumerated field, refusing a value outside its set.
 * @param field - The field.
 * @param values - The set's values.
 * @returns The value read.
 */
export function readEnum<T extends number>(field: TLVField, values: ReadonlySet<number>): T {
  const value = readUInt8(field)

  if (!values.has(value)) {
    throw new RangeError(`The ${field.name} field holds ${value}, which is not one of its values.`)
  }

  return value as T
}

/**
 * Writes a uint8, a value outside the range throwing the RangeError of the underlying `Buffer` write.
 * @param value - The integer.
 * @returns A new one-byte buffer.
 */
export function writeUInt8(value: number): Buffer {
  const buffer = Buffer.alloc(1)
  buffer.writeUInt8(value, 0)
  return buffer
}

/**
 * Writes a little-endian uint64 from a bigint, exact across the whole range.
 * @param value - The integer.
 * @returns A new eight-byte buffer.
 */
export function writeUInt64(value: bigint): Buffer {
  return writeBigUInt64LE(value)
}

/**
 * Writes a boolean as one byte holding 0 or 1.
 * @param value - The boolean.
 * @returns A new one-byte buffer.
 */
export function writeBoolean(value: boolean): Buffer {
  return writeUInt8(value ? 1 : 0)
}

/**
 * Writes a UUID as its sixteen bytes.
 * @param value - The UUID.
 * @param name - The field's spec name.
 * @returns A new sixteen-byte buffer.
 */
export function writeUUID(value: string, name: string): Buffer {
  const buffer = uuid.write(value)

  if (buffer.length !== 16) {
    throw new RangeError(`The ${name} field takes a UUID, but "${value}" is not one.`)
  }

  return buffer
}

/**
 * Writes a string as UTF-8.
 * @param value - The string.
 * @returns A new buffer.
 */
export function writeString(value: string): Buffer {
  return Buffer.from(value, 'utf8')
}

/**
 * Encodes a field that may be absent, writing nothing when it is.
 * @param tag - The field's tag.
 * @param value - The field's bytes, or undefined when it is absent.
 * @returns The encoded item, or an empty buffer.
 */
export function encodeOptional(tag: number, value: Buffer | undefined): Buffer {
  return value === undefined
    ? Buffer.alloc(0)
    : encode(tag, value)
}
