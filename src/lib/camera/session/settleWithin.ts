/**
 * The bound an awaited delegate call is cut at. A service runs its commands one at a time: a call that never settles would hold every later write behind
 * it.
 */
export const DELEGATE_CALL_TIMEOUT = 30 * 1000

/**
 * Awaits a delegate call until it settles or the signal aborts, answering its value, or undefined for a rejection or a cut. A late result is dropped.
 * @param pending - The delegate call's promise.
 * @param signal - The signal that cuts the wait.
 * @returns An object holding the call's value, or `undefined` when it rejected or the wait was cut.
 */
export async function settleWithin<T>(pending: Promise<T>, signal: AbortSignal): Promise<{ value: T } | undefined> {
  if (signal.aborted) {
    return undefined
  }

  let abort!: () => void
  const aborted = new Promise<undefined>((resolve) => {
    abort = () => resolve(undefined)
    signal.addEventListener('abort', abort, { once: true })
  })

  try {
    return await Promise.race([
      pending.then(value => ({ value }), () => undefined),
      aborted,
    ])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/**
 * A delegate call's outcome within the delegate call bound, and whether the bound ended the wait.
 */
export interface BoundedSettlement<T> {
  /**
   * Whether the bound ended the wait, which holds only when neither the call nor the caller's signal ended it first.
   */
  readonly cutAtBound: boolean
  /**
   * An object holding the call's value, or `undefined` when the call rejected or the wait was cut.
   */
  readonly outcome: { value: T } | undefined
}

/**
 * Awaits a delegate call until it settles, the caller's signal aborts or `DELEGATE_CALL_TIMEOUT` passes, the bound counted from this call. Time a command
 * spent queued before it takes nothing from its delegate's bound. A caller words its own warning on `cutAtBound`, because each sentence names its own service.
 * @param pending - The delegate call's promise.
 * @param signal - A signal that also cuts the wait, such as the session's or the service's own.
 * @returns The call's outcome and whether the bound cut the wait.
 */
export async function settleWithinBound<T>(pending: Promise<T>, signal?: AbortSignal): Promise<BoundedSettlement<T>> {
  const bound = AbortSignal.timeout(DELEGATE_CALL_TIMEOUT)
  const cut = signal
    ? AbortSignal.any([signal, bound])
    : bound
  const outcome = await settleWithin(pending, cut)

  return {
    cutAtBound: outcome === undefined && bound.aborted && !signal?.aborted,
    outcome,
  }
}
