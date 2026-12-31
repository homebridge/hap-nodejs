import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { describe, it, mock } from 'node:test'

import { firstSequence, marksPacket, nextSequence, SEQUENCE_RANGE, wireTimestamp } from './packetRules.js'

// node:crypto as it is, its integer draw recorded, which lets a row read what the draw was asked and answered. The sync makes the spy visible to the named
// imports, the rules' own among them.
const draw = mock.method(crypto as { randomInt: (max: number) => number }, 'randomInt')
syncBuiltinESMExports()

describe('packetRules', () => {
  it('draws a stream\'s first sequence number from the 16-bit range, answering the draw itself', () => {
    draw.mock.mockImplementationOnce(() => 0xBEEF)

    assert.equal(firstSequence(), 0xBEEF)
    assert.deepEqual(draw.mock.calls.at(-1)?.arguments, [0x10000])

    const drawn = Array.from({ length: 1000 }, () => firstSequence())

    assert.equal(drawn.every(sequence => Number.isInteger(sequence) && (sequence >= 0) && (sequence < 0x10000)), true)
    assert.ok(new Set(drawn).size > 1)
  })

  it('numbers the packet after one a step on, wrapping from the range\'s last sequence number to zero', () => {
    assert.deepEqual([0, 1, 0x7FFF, 0xFFFE, 0xFFFF].map(nextSequence), [1, 2, 0x8000, 0xFFFF, 0])
    assert.equal(nextSequence(SEQUENCE_RANGE - 1), 0)
  })

  it('marks a picture\'s last packet whether or not its frame opens a run, and a sound\'s one packet only when its frame opens one', () => {
    const table = [
      [true, true, true, true],
      [true, true, false, true],
      [true, false, true, false],
      [true, false, false, false],
      [false, true, true, true],
      [false, true, false, false],
      [false, false, true, false],
      [false, false, false, false],
    ] as const

    assert.deepEqual(table.map(([video, last, opensRun]) => marksPacket(video, last, opensRun)), table.map(([, , , marked]) => marked))
  })

  it('writes a timestamp past 2^32 modulo 2^32 and one under it unchanged', () => {
    const timestamps = [
      0,
      7,
      0xFFFFFFFF,
      2 ** 32,
      2 ** 32 + 7,
      3 * 2 ** 32 + 0x1234,
    ]

    assert.deepEqual(timestamps.map(wireTimestamp), [0, 7, 0xFFFFFFFF, 0, 7, 0x1234])
  })
})
