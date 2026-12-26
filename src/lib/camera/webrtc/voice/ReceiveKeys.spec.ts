import type { WebRTCReceiveKeysUpdate } from '../../WebRTCStreamManagement.js'

import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import { expect } from 'vitest'

import { RECEIVE_KEY_LIMIT, ReceiveKeys } from './ReceiveKeys.js'

// A made-up 32-octet key, its octets patterned from a seed.
function key(seed: number): Buffer {
  return Buffer.alloc(32, seed)
}

// An update of the keys to add, by key ID, and the key IDs to remove.
function update(add: [bigint, Buffer][], remove: bigint[] = []): WebRTCReceiveKeysUpdate {
  return {
    receiveKeysToAdd: add.map(([kid, added]) => ({ key: added, kid })),
    receiveKIDsToRemove: remove.map(kid => ({ kid })),
  }
}

function zeroed(buffer: Buffer): boolean {
  return buffer.every(octet => octet === 0)
}

describe('receiveKeys', () => {
  it('holds each key an update adds by its key ID as the very buffer handed, copying none and answering no key ID zeroed', () => {
    const store = new ReceiveKeys()
    const first = key(1)
    const second = key(2)

    expect(store.update(update([
      [0x8001n, first],
      [0x8002n, second],
    ]))).toEqual([])
    expect(store.get(0x8001n)).toBe(first)
    expect(store.get(0x8002n)).toBe(second)
    expect(store.get(0x8003n)).toBeUndefined()
    expect(store.size).toBe(2)
    expect(first.equals(key(1))).toBe(true)
  })

  it('zeroes and drops the key a removal names, answering its key ID, and answers nothing for a removal of a key ID it does not hold', () => {
    const store = new ReceiveKeys()
    const removed = key(1)
    const kept = key(2)

    store.update(update([
      [0x8001n, removed],
      [0x8002n, kept],
    ]))

    expect(store.update(update([], [0x8001n, 0x8009n]))).toEqual([0x8001n])
    expect(zeroed(removed)).toBe(true)
    expect(store.get(0x8001n)).toBeUndefined()
    expect(store.get(0x8002n)).toBe(kept)
    expect(kept.equals(key(2))).toBe(true)
    expect(store.size).toBe(1)
  })

  it('zeroes the key an addition replaces under its key ID, answering that ID and holding the key added', () => {
    const store = new ReceiveKeys()
    const replaced = key(1)
    const added = key(2)

    store.update(update([
      [0x8001n, replaced],
    ]))

    expect(store.update(update([
      [0x8001n, added],
    ]))).toEqual([0x8001n])
    expect(zeroed(replaced)).toBe(true)
    expect(store.get(0x8001n)).toBe(added)
    expect(added.equals(key(2))).toBe(true)
  })

  it('applies an update\'s removals before its additions, which is why one that removes and adds one key ID holds the key added, intact', () => {
    const store = new ReceiveKeys()
    const held = key(1)
    const added = key(2)

    store.update(update([
      [0x8001n, held],
    ]))

    expect(store.update(update([
      [0x8001n, added],
    ], [0x8001n]))).toEqual([0x8001n])
    expect(zeroed(held)).toBe(true)
    expect(store.get(0x8001n)).toBe(added)
    expect(added.equals(key(2))).toBe(true)
    expect(store.size).toBe(1)
  })

  it('zeroes and drops every key it holds at its disposal', () => {
    const store = new ReceiveKeys()
    const keys = [
      key(1),
      key(2),
      key(3),
    ]

    store.update(update(keys.map((each, index) => [
      BigInt(0x8000 + index),
      each,
    ])))
    store[Symbol.dispose]()

    expect(keys.map(zeroed)).toEqual([true, true, true])
    expect(store.size).toBe(0)
  })

  it('answers nothing and changes nothing for an update with no key and no key ID', () => {
    const store = new ReceiveKeys()
    const held = key(1)

    store.update(update([
      [0x8001n, held],
    ]))

    expect(store.update(update([]))).toEqual([])
    expect(store.get(0x8001n)).toBe(held)
    expect(held.equals(key(1))).toBe(true)
  })

  it('zeroes and drops the key written longest ago for an addition past its bound, answering its key ID, a replaced key counting as written anew', () => {
    const store = new ReceiveKeys()
    const keys = Array.from({ length: RECEIVE_KEY_LIMIT }, (_, index) => key(index + 1))
    const rewritten = key(0xA0)
    const added = key(0xA1)

    expect(RECEIVE_KEY_LIMIT).toBe(64)

    store.update(update(keys.map((each, index) => [
      BigInt(index + 1),
      each,
    ])))
    store.update(update([
      [1n, rewritten],
    ]))

    expect(store.size).toBe(RECEIVE_KEY_LIMIT)
    expect(store.update(update([
      [1000n, added],
    ]))).toEqual([2n])
    expect(zeroed(keys[1])).toBe(true)
    expect(store.get(2n)).toBeUndefined()
    expect(store.get(1n)).toBe(rewritten)
    expect(store.get(1000n)).toBe(added)
    expect(store.size).toBe(RECEIVE_KEY_LIMIT)
    expect(keys.slice(2).some(zeroed)).toBe(false)
  })
})
