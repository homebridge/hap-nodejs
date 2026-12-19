import type { BoundedSettlement } from './settleWithin.js'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
    })
    fakeTimeoutSignals()
  })

  afterEach(() => {
    vi.useRealTimers()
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

    await vi.advanceTimersByTimeAsync(DELEGATE_CALL_TIMEOUT - 1)
    controller.abort()
    await vi.advanceTimersByTimeAsync(0)

    expect(first.settled).toEqual({ cutAtBound: false, outcome: undefined })

    const aborted = recorded(settleWithinBound(never(), AbortSignal.abort()))
    await vi.advanceTimersByTimeAsync(0)

    expect(aborted.settled).toEqual({ cutAtBound: false, outcome: undefined })
  })

  it('answers no outcome, cut at the bound, for a call that never settles, with a signal and with none', async () => {
    for (const signal of [undefined, new AbortController().signal]) {
      const settlement = recorded(settleWithinBound(never(), signal))

      await vi.advanceTimersByTimeAsync(DELEGATE_CALL_TIMEOUT - 1)

      expect(settlement.settled).toBeUndefined()

      await vi.advanceTimersByTimeAsync(1)

      expect(settlement.settled).toEqual({ cutAtBound: true, outcome: undefined })
    }
  })

  it('counts the bound from the call, and each of two calls made apart is cut its own bound after its own start', async () => {
    const apart = 10 * 1000
    const first = recorded(settleWithinBound(never()))

    await vi.advanceTimersByTimeAsync(apart)
    const second = recorded(settleWithinBound(never()))
    await vi.advanceTimersByTimeAsync(DELEGATE_CALL_TIMEOUT - apart - 1)

    expect(first.settled).toBeUndefined()

    await vi.advanceTimersByTimeAsync(1)

    expect(first.settled).toEqual({ cutAtBound: true, outcome: undefined })
    expect(second.settled).toBeUndefined()

    await vi.advanceTimersByTimeAsync(apart - 1)

    expect(second.settled).toBeUndefined()

    await vi.advanceTimersByTimeAsync(1)

    expect(second.settled).toEqual({ cutAtBound: true, outcome: undefined })
  })
})
