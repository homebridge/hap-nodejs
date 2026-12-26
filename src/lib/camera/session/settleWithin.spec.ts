import type { BoundedSettlement } from './settleWithin.js'

import { afterEach, beforeEach, describe, it } from 'node:test'

import { expect, vi } from 'vitest'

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
    vi.restoreAllMocks()
  })

  it('answers the value of a call that resolves, not cut at the bound', async () => {
    expect(await settleWithinBound(Promise.resolve(7))).toEqual({
      cutAtBound: false,
      outcome: { value: 7 },
    })
  })

  it('answers no outcome for a call that rejects, not cut at the bound', async () => {
    expect(await settleWithinBound(Promise.reject(new Error('The delegate failed.')))).toEqual({ cutAtBound: false, outcome: undefined })
  })

  it('answers no outcome, not cut at the bound, when the caller\'s signal aborts first, and at once for a signal already aborted', async () => {
    const controller = new AbortController()
    const first = recorded(settleWithinBound(never(), controller.signal))

    await fakeTime.advanceAsync(DELEGATE_CALL_TIMEOUT - 1)
    controller.abort()
    await fakeTime.advanceAsync(0)

    expect(first.settled).toEqual({ cutAtBound: false, outcome: undefined })

    const aborted = recorded(settleWithinBound(never(), AbortSignal.abort()))
    await fakeTime.advanceAsync(0)

    expect(aborted.settled).toEqual({ cutAtBound: false, outcome: undefined })
  })

  it('answers no outcome, cut at the bound, for a call that never settles, with a signal and with none', async () => {
    for (const signal of [undefined, new AbortController().signal]) {
      const settlement = recorded(settleWithinBound(never(), signal))

      await fakeTime.advanceAsync(DELEGATE_CALL_TIMEOUT - 1)

      expect(settlement.settled).toBeUndefined()

      await fakeTime.advanceAsync(1)

      expect(settlement.settled).toEqual({ cutAtBound: true, outcome: undefined })
    }
  })

  it('counts the bound from the call, and each of two calls made apart is cut its own bound after its own start', async () => {
    const apart = 10 * 1000
    const first = recorded(settleWithinBound(never()))

    await fakeTime.advanceAsync(apart)
    const second = recorded(settleWithinBound(never()))
    await fakeTime.advanceAsync(DELEGATE_CALL_TIMEOUT - apart - 1)

    expect(first.settled).toBeUndefined()

    await fakeTime.advanceAsync(1)

    expect(first.settled).toEqual({ cutAtBound: true, outcome: undefined })
    expect(second.settled).toBeUndefined()

    await fakeTime.advanceAsync(apart - 1)

    expect(second.settled).toBeUndefined()

    await fakeTime.advanceAsync(1)

    expect(second.settled).toEqual({ cutAtBound: true, outcome: undefined })
  })
})
