import type { BoundedSettlement } from './settleWithin.js'

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { fakeTime } from '../../../test-utils/clock/fakeTime.js'
import { fakeTimeoutSignals } from '../../../test-utils/settle.js'
import { DELEGATE_CALL_TIMEOUT, settleWithinBound } from './settleWithin.js'

// A delegate call that never settles.
function never(): Promise<void> {
  return new Promise(() => undefined)
}

// Records a settlement once it arrives rather than awaiting it: a wait the bound does not end fails an assertion instead of the row's timeout.
function recorded<T>(settlement: Promise<BoundedSettlement<T>>): { settled?: BoundedSettlement<T> } {
  const record: { settled?: BoundedSettlement<T> } = {}

  void settlement.then((settled) => {
    record.settled = settled
  })

  return record
}

describe('settleWithinBound', () => {
  beforeEach(() => {
    fakeTime.install({
      fake: ['setTimeout'],
    })
    fakeTimeoutSignals()
  })

  afterEach(() => {
    fakeTime.uninstall()
  })

  it('answers the value of a call that resolves, not cut at the bound', async () => {
    assert.deepEqual(await settleWithinBound(Promise.resolve(7)), {
      cutAtBound: false,
      outcome: { value: 7 },
    })
  })

  it('answers no outcome for a call that rejects, not cut at the bound', async () => {
    assert.deepEqual(await settleWithinBound(Promise.reject(new Error('The delegate failed.'))), { cutAtBound: false, outcome: undefined })
  })

  it('answers no outcome, not cut at the bound, when the caller\'s signal aborts first, and at once for a signal already aborted', async () => {
    const controller = new AbortController()
    const first = recorded(settleWithinBound(never(), controller.signal))

    await fakeTime.advanceAsync(DELEGATE_CALL_TIMEOUT - 1)
    controller.abort()
    await fakeTime.advanceAsync(0)

    assert.deepEqual(first.settled, { cutAtBound: false, outcome: undefined })

    const aborted = recorded(settleWithinBound(never(), AbortSignal.abort()))
    await fakeTime.advanceAsync(0)

    assert.deepEqual(aborted.settled, { cutAtBound: false, outcome: undefined })
  })

  it('answers no outcome, cut at the bound, for a call that never settles, with a signal and with none', async () => {
    for (const signal of [undefined, new AbortController().signal]) {
      const settlement = recorded(settleWithinBound(never(), signal))

      await fakeTime.advanceAsync(DELEGATE_CALL_TIMEOUT - 1)

      assert.equal(settlement.settled, undefined)

      await fakeTime.advanceAsync(1)

      assert.deepEqual(settlement.settled, { cutAtBound: true, outcome: undefined })
    }
  })

  it('counts the bound from the call, and each of two calls made apart is cut its own bound after its own start', async () => {
    const apart = 10 * 1000
    const first = recorded(settleWithinBound(never()))

    await fakeTime.advanceAsync(apart)
    const second = recorded(settleWithinBound(never()))
    await fakeTime.advanceAsync(DELEGATE_CALL_TIMEOUT - apart - 1)

    assert.equal(first.settled, undefined)

    await fakeTime.advanceAsync(1)

    assert.deepEqual(first.settled, { cutAtBound: true, outcome: undefined })
    assert.equal(second.settled, undefined)

    await fakeTime.advanceAsync(apart - 1)

    assert.equal(second.settled, undefined)

    await fakeTime.advanceAsync(1)

    assert.deepEqual(second.settled, { cutAtBound: true, outcome: undefined })
  })
})
