// The TLV8 fixtures every spec shares, in a module of their own: a hub's value rebuilt with one entry left empty, which decodes whole and which only a read
// past the decode can refuse, and the same value with that entry left out.
import { Buffer } from 'node:buffer'

import * as tlv from '../lib/util/tlv.js'

/* A value rebuilt with the entry the path of types names given the leaf, or left out for none, each type read inside the entry the type before it names.
 * Each level the path passes through is decoded and encoded again in ascending order of its types, the order the decoded record answers them in, every
 * other entry keeping its bytes. A level whose type repeats, a list, decodes as one entry and is no fit, and a type the level lacks throws.
 */
function rebuilt(value: Buffer, [type, ...inner]: readonly number[], leaf: Buffer | undefined): Buffer {
  const entries = tlv.decode(value)

  if (entries[type] === undefined) {
    throw new Error(`The value holds no entry of type ${type}.`)
  }

  const kept: Buffer[] = []

  for (const [key, entry] of Object.entries(entries)) {
    if (Number(key) !== type) {
      kept.push(tlv.encode(Number(key), entry))
    } else if (inner.length > 0) {
      kept.push(tlv.encode(type, rebuilt(entry, inner, leaf)))
    } else if (leaf !== undefined) {
      kept.push(tlv.encode(type, leaf))
    }
  }

  return Buffer.concat(kept)
}

/**
 * A TLV8 value rebuilt with one entry left empty, so it decodes whole and carries exactly one empty entry.
 * @param value - The value, whole.
 * @param path - The types that lead to the entry, outermost first.
 * @returns The value with that entry empty.
 */
export function withEmptyEntry(value: Buffer, path: readonly number[]): Buffer {
  return rebuilt(value, path, Buffer.alloc(0))
}

/**
 * A TLV8 value rebuilt with one entry left out.
 * @param value - The value, whole.
 * @param path - The types that lead to the entry, outermost first.
 * @returns The value without that entry.
 */
export function withoutEntry(value: Buffer, path: readonly number[]): Buffer {
  return rebuilt(value, path, undefined)
}
