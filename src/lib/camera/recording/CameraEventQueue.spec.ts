import type { CameraBufferEvent } from '../capabilities/cameraBuffer.js'

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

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

    assert.equal(queue.sequenceNumber, 0n)
    assert.equal(queue.characteristicValue, 0)
    assert.deepEqual(queue.query(0n), [])
  })

  it('numbers events and answers queries inclusively, limited and repeated, removing nothing', () => {
    const queue = new CameraEventQueue({ reporter })

    assert.equal(queue.enqueue(MOTION), 1n)
    assert.equal(queue.enqueue({ active: false, type: CameraBufferEventType.MOTION }), 2n)
    assert.equal(queue.characteristicValue, 2)
    assert.deepEqual(numbers(queue.query(1n)), [1n, 2n])
    assert.deepEqual(numbers(queue.query(2n)), [2n])
    assert.deepEqual(numbers(queue.query(1n, 1n)), [1n])
    assert.deepEqual(numbers(queue.query(1n, 0n)), [1n, 2n])
    assert.deepEqual(numbers(queue.query(1n)), [1n, 2n])
    assert.deepEqual(queue.query(1n)[1], { active: false, sequenceNumber: 2n, type: CameraBufferEventType.MOTION })
    assert.equal(queue.query(1n).every(event => Object.isFrozen(event)), true)
  })

  it('removes the events an acknowledgement covers and keeps counting', () => {
    const queue = new CameraEventQueue({ reporter })

    queue.enqueue(MOTION)
    queue.enqueue(MOTION)
    queue.acknowledge(1n)

    assert.deepEqual(numbers(queue.query(0n)), [2n])

    queue.acknowledge(9n)

    assert.deepEqual(queue.query(0n), [])
    assert.equal(queue.enqueue(MOTION), 3n)
  })

  it('starts past a restored mark by the skip-ahead margin', () => {
    const queue = new CameraEventQueue({ reporter, restoredMark: 10n })

    assert.equal(queue.sequenceNumber, 10n + SKIP_AHEAD)
    assert.equal(queue.enqueue(MOTION), 11n + SKIP_AHEAD)
  })

  it('keeps the order of events across the characteristic\'s wrap', () => {
    const queue = new CameraEventQueue({ reporter, restoredMark: 2n ** 32n - 2n - SKIP_AHEAD })
    const shown: number[] = []
    const numbered: bigint[] = []

    for (let index = 0; index < 4; index++) {
      numbered.push(queue.enqueue(MOTION))
      shown.push(queue.characteristicValue)
    }

    assert.deepEqual(numbered, [
      2n ** 32n - 1n,
      2n ** 32n,
      2n ** 32n + 1n,
      2n ** 32n + 2n,
    ])
    assert.deepEqual(shown, [4294967295, 0, 1, 2])
    assert.deepEqual(numbers(queue.query(1n)), [2n ** 32n + 1n, 2n ** 32n + 2n])
    assert.deepEqual(numbers(queue.query(4294967295n)), numbered)
    assert.deepEqual(queue.query(5n), [])

    queue.acknowledge(0n)

    assert.deepEqual(numbers(queue.query(0n)), [2n ** 32n + 1n, 2n ** 32n + 2n])
    assert.deepEqual(numbers(queue.query(2n ** 32n + 2n)), [2n ** 32n + 2n])
  })

  it('drops the oldest events on overflow and surfaces each episode as one Out of Resources error', () => {
    const queue = new CameraEventQueue({ capacity: 3, reporter })

    queue.enqueue(MOTION)
    queue.enqueue(MOTION)
    queue.enqueue(MOTION)

    assert.equal(queue.enqueue(MOTION), 5n)
    assert.deepEqual(numbers(queue.query(0n)), [3n, 4n, 5n])
    assert.deepEqual(queue.query(0n)[1], {
      cmafError: CMAFError.OUT_OF_RESOURCES,
      cmafSessionID: 0n,
      sequenceNumber: 4n,
      type: CameraBufferEventType.CMAF_ERROR,
    })
    assert.equal(queue.enqueue(MOTION), 6n)
    assert.deepEqual(numbers(queue.query(0n)), [4n, 5n, 6n])
    assert.equal(errors(queue.query(0n)).length, 1)

    queue.acknowledge(4n)

    assert.equal(queue.enqueue(MOTION), 7n)
    assert.deepEqual(numbers(queue.query(0n)), [5n, 6n, 7n])
    assert.deepEqual(errors(queue.query(0n)), [])
    assert.equal(queue.enqueue(MOTION), 9n)
    assert.deepEqual(numbers(queue.query(0n)), [7n, 8n, 9n])
    assert.deepEqual(numbers(errors(queue.query(0n))), [8n])
  })

  it('keeps an episode\'s error through every later drop while its episode is open', () => {
    const queue = new CameraEventQueue({ capacity: 3, reporter })

    for (let index = 0; index < 5; index++) {
      queue.enqueue(MOTION)
    }

    assert.equal(queue.enqueue(MOTION), 7n)
    assert.deepEqual(numbers(queue.query(0n)), [4n, 6n, 7n])
    assert.deepEqual(numbers(errors(queue.query(0n))), [4n])
  })

  it('closes an episode at an acknowledgement short of its error, and the next overflow opens another', () => {
    const queue = new CameraEventQueue({ capacity: 3, reporter })

    for (let index = 0; index < 4; index++) {
      queue.enqueue(MOTION)
    }

    assert.deepEqual(numbers(queue.query(0n)), [3n, 4n, 5n])
    assert.deepEqual(numbers(errors(queue.query(0n))), [4n])

    queue.acknowledge(3n)
    queue.enqueue(MOTION)
    queue.enqueue(MOTION)

    assert.deepEqual(numbers(queue.query(0n)), [6n, 7n, 8n])
    assert.deepEqual(numbers(errors(queue.query(0n))), [7n])
  })

  it('refuses a capacity of 1, a fractional capacity and a negative restored mark', () => {
    assert.throws(() => new CameraEventQueue({ capacity: 1, reporter }), RangeError)
    assert.throws(() => new CameraEventQueue({ capacity: 2.5, reporter }), RangeError)
    assert.throws(() => new CameraEventQueue({ reporter, restoredMark: -1n }), RangeError)
  })
})
