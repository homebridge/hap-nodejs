import type * as nodeCrypto from 'node:crypto'

import { randomInt } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import { firstSequence, marksPacket, nextSequence, SEQUENCE_RANGE, wireTimestamp } from './packetRules.js'

/* The suite's setup file imports the camera controller, whose graph evaluates these rules over node:crypto before this file's mock is in place. The module
 * registry is reset first, which is why this file's import evaluates them over the mock.
 */
vi.hoisted(() => vi.resetModules())

// node:crypto as it is, its integer draw recorded, which lets a row read what the draw was asked and answered.
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof nodeCrypto>()

  return {
    ...actual,
    randomInt: vi.fn(actual.randomInt),
  }
})

describe('packetRules', () => {
  it('draws a stream\'s first sequence number from the 16-bit range, answering the draw itself', () => {
    const draw = vi.mocked(randomInt as (max: number) => number)

    draw.mockReturnValueOnce(0xBEEF)

    expect(firstSequence()).toBe(0xBEEF)
    expect(draw).toHaveBeenLastCalledWith(0x10000)

    const drawn = Array.from({ length: 1000 }, () => firstSequence())

    expect(drawn.every(sequence => Number.isInteger(sequence) && (sequence >= 0) && (sequence < 0x10000))).toBe(true)
    expect(new Set(drawn).size).toBeGreaterThan(1)
  })

  it('numbers the packet after one a step on, wrapping from the range\'s last sequence number to zero', () => {
    expect([0, 1, 0x7FFF, 0xFFFE, 0xFFFF].map(nextSequence)).toEqual([1, 2, 0x8000, 0xFFFF, 0])
    expect(nextSequence(SEQUENCE_RANGE - 1)).toBe(0)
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

    expect(table.map(([video, last, opensRun]) => marksPacket(video, last, opensRun))).toEqual(table.map(([, , , marked]) => marked))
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

    expect(timestamps.map(wireTimestamp)).toEqual([0, 7, 0xFFFFFFFF, 0, 7, 0x1234])
  })
})
