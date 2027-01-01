import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { describe, it } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { fakeTime } from '../clock/fakeTime.js'
import { afterRow } from './afterRow.js'
import { waitFor } from './waitFor.js'

// A check that throws until its given read and answers from then on how often it was read.
function holdingFrom(read: number): () => number {
  let reads = 0

  return () => {
    reads++

    if (reads < read) {
      throw new Error(`Read ${reads} came too early.`)
    }

    return reads
  }
}

describe('waitFor()', () => {
  it('answers what the check answers at its first read, where that throws nothing', async () => {
    assert.equal(await waitFor(holdingFrom(1)), 1)
  })

  it('reads the check again until it throws nothing, a check that rejects among them', async () => {
    const check = holdingFrom(3)

    assert.equal(await waitFor(holdingFrom(3), { interval: 1 }), 3)
    assert.equal(await waitFor(async () => check(), { interval: 1 }), 3)
  })

  it('throws the last error the check threw once the timeout has passed', async () => {
    let last: unknown

    await assert.rejects(waitFor(() => {
      last = new Error('The condition does not hold.')

      throw last
    }, { interval: 1, timeout: 50 }), error => error === last)
  })

  it('fails at the timeout where the check never settles', async () => {
    await assert.rejects(waitFor(() => new Promise(() => undefined), { timeout: 20 }), (reason: unknown) => isDeepStrictEqual(reason, new Error(
      'The check had not settled after 20 milliseconds.',
    )))
  })

  it('waits a second by default, with 50 milliseconds from one read to the next', async () => {
    const started = performance.now()
    const reads: number[] = []

    await assert.rejects(waitFor(() => {
      reads.push(performance.now())

      throw new Error('The condition does not hold.')
    }))

    // A platform timer can fire a millisecond early, and on a busy machine any time late. The wait therefore has a least length alone, and the pause is read from
    // the shortest of its gaps between a read and the next.
    const shortest = Math.min(...reads.slice(1).map((read, index) => read - reads[index]))

    assert.ok(performance.now() - started >= 999)
    assert.ok((shortest >= 49) && (shortest < 100), `The shortest gap was ${shortest} milliseconds.`)
  })

  it('waits on real time while a clock the row installed stands still', async () => {
    fakeTime.install()
    afterRow(() => fakeTime.uninstall())

    assert.equal(await waitFor(holdingFrom(3), { interval: 1 }), 3)
    await assert.rejects(waitFor(holdingFrom(Infinity), { interval: 1, timeout: 20 }), { message: /came too early/ })
  })
})
