import type { CameraBufferEvent } from '../capabilities/cameraBuffer.js'

import { describe, it } from 'node:test'

import { expect } from 'vitest'

import { detachedReporter } from '../../../test-utils/reporterFixtures.js'
import { CameraBufferEventType, CMAFError } from '../capabilities/cameraBuffer.js'
import { CameraEventQueue, SKIP_AHEAD } from './CameraEventQueue.js'

const MOTION = { active: true, type: CameraBufferEventType.MOTION } as const

// The reporter of no camera every queue of the spec writes its debug events through.
const reporter = detachedReporter()

function numbers(events: CameraBufferEvent[]): bigint[] {
  return events.map(event => event.sequenceNumber)
}

function errors(events: CameraBufferEvent[]): CameraBufferEvent[] {
  return events.filter(event => event.type === CameraBufferEventType.CMAF_ERROR)
}

describe('cameraEventQueue', () => {
  it('starts empty at sequence number 0', () => {
    const queue = new CameraEventQueue({ reporter })

    expect(queue.sequenceNumber).toBe(0n)
    expect(queue.characteristicValue).toBe(0)
    expect(queue.query(0n)).toEqual([])
  })

  it('numbers events and answers queries inclusively, limited and repeated, removing nothing', () => {
    const queue = new CameraEventQueue({ reporter })

    expect(queue.enqueue(MOTION)).toBe(1n)
    expect(queue.enqueue({ active: false, type: CameraBufferEventType.MOTION })).toBe(2n)
    expect(queue.characteristicValue).toBe(2)
    expect(numbers(queue.query(1n))).toEqual([1n, 2n])
    expect(numbers(queue.query(2n))).toEqual([2n])
    expect(numbers(queue.query(1n, 1n))).toEqual([1n])
    expect(numbers(queue.query(1n, 0n))).toEqual([1n, 2n])
    expect(numbers(queue.query(1n))).toEqual([1n, 2n])
    expect(queue.query(1n)[1]).toEqual({ active: false, sequenceNumber: 2n, type: CameraBufferEventType.MOTION })
    expect(queue.query(1n).every(event => Object.isFrozen(event))).toBe(true)
  })

  it('removes the events an acknowledgement covers and keeps counting', () => {
    const queue = new CameraEventQueue({ reporter })

    queue.enqueue(MOTION)
    queue.enqueue(MOTION)
    queue.acknowledge(1n)

    expect(numbers(queue.query(0n))).toEqual([2n])

    queue.acknowledge(9n)

    expect(queue.query(0n)).toEqual([])
    expect(queue.enqueue(MOTION)).toBe(3n)
  })

  it('starts past a restored mark by the skip-ahead margin', () => {
    const queue = new CameraEventQueue({ reporter, restoredMark: 10n })

    expect(queue.sequenceNumber).toBe(10n + SKIP_AHEAD)
    expect(queue.enqueue(MOTION)).toBe(11n + SKIP_AHEAD)
  })

  it('keeps the order of events across the characteristic\'s wrap', () => {
    const queue = new CameraEventQueue({ reporter, restoredMark: 2n ** 32n - 2n - SKIP_AHEAD })
    const shown: number[] = []
    const numbered: bigint[] = []

    for (let index = 0; index < 4; index++) {
      numbered.push(queue.enqueue(MOTION))
      shown.push(queue.characteristicValue)
    }

    expect(numbered).toEqual([
      2n ** 32n - 1n,
      2n ** 32n,
      2n ** 32n + 1n,
      2n ** 32n + 2n,
    ])
    expect(shown).toEqual([4294967295, 0, 1, 2])
    expect(numbers(queue.query(1n))).toEqual([2n ** 32n + 1n, 2n ** 32n + 2n])
    expect(numbers(queue.query(4294967295n))).toEqual(numbered)
    expect(queue.query(5n)).toEqual([])

    queue.acknowledge(0n)

    expect(numbers(queue.query(0n))).toEqual([2n ** 32n + 1n, 2n ** 32n + 2n])
    expect(numbers(queue.query(2n ** 32n + 2n))).toEqual([2n ** 32n + 2n])
  })

  it('drops the oldest events on overflow and surfaces each episode as one Out of Resources error', () => {
    const queue = new CameraEventQueue({ capacity: 3, reporter })

    queue.enqueue(MOTION)
    queue.enqueue(MOTION)
    queue.enqueue(MOTION)

    expect(queue.enqueue(MOTION)).toBe(5n)
    expect(numbers(queue.query(0n))).toEqual([3n, 4n, 5n])
    expect(queue.query(0n)[1]).toEqual({
      cmafError: CMAFError.OUT_OF_RESOURCES,
      cmafSessionID: 0n,
      sequenceNumber: 4n,
      type: CameraBufferEventType.CMAF_ERROR,
    })
    expect(queue.enqueue(MOTION)).toBe(6n)
    expect(numbers(queue.query(0n))).toEqual([4n, 5n, 6n])
    expect(errors(queue.query(0n))).toHaveLength(1)

    queue.acknowledge(4n)

    expect(queue.enqueue(MOTION)).toBe(7n)
    expect(numbers(queue.query(0n))).toEqual([5n, 6n, 7n])
    expect(errors(queue.query(0n))).toEqual([])
    expect(queue.enqueue(MOTION)).toBe(9n)
    expect(numbers(queue.query(0n))).toEqual([7n, 8n, 9n])
    expect(numbers(errors(queue.query(0n)))).toEqual([8n])
  })

  it('keeps an episode\'s error through every later drop while its episode is open', () => {
    const queue = new CameraEventQueue({ capacity: 3, reporter })

    for (let index = 0; index < 5; index++) {
      queue.enqueue(MOTION)
    }

    expect(queue.enqueue(MOTION)).toBe(7n)
    expect(numbers(queue.query(0n))).toEqual([4n, 6n, 7n])
    expect(numbers(errors(queue.query(0n)))).toEqual([4n])
  })

  it('closes an episode at an acknowledgement short of its error, and the next overflow opens another', () => {
    const queue = new CameraEventQueue({ capacity: 3, reporter })

    for (let index = 0; index < 4; index++) {
      queue.enqueue(MOTION)
    }

    expect(numbers(queue.query(0n))).toEqual([3n, 4n, 5n])
    expect(numbers(errors(queue.query(0n)))).toEqual([4n])

    queue.acknowledge(3n)
    queue.enqueue(MOTION)
    queue.enqueue(MOTION)

    expect(numbers(queue.query(0n))).toEqual([6n, 7n, 8n])
    expect(numbers(errors(queue.query(0n)))).toEqual([7n])
  })

  it('refuses a capacity of 1, a fractional capacity and a negative restored mark', () => {
    expect(() => new CameraEventQueue({ capacity: 1, reporter })).toThrow(RangeError)
    expect(() => new CameraEventQueue({ capacity: 2.5, reporter })).toThrow(RangeError)
    expect(() => new CameraEventQueue({ reporter, restoredMark: -1n })).toThrow(RangeError)
  })
})
