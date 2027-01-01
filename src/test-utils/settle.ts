// The waiting helpers every spec shares, in a module of their own. No spec carries its own copy.
import assert from 'node:assert/strict'
import { mock } from 'node:test'

import { afterRow } from './runner/afterRow.js'

// The most reads a wait makes of its check before it fails its row.
const UNTIL_READS = 10000

// Lets every settled promise run its reactions: each write, exit and log line that can run has run.
export async function settle(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve))
}

/* Reads a check until it holds, pausing between reads: by default one turn of the event loop, which advances no fake timer. A row's own work runs in each pause, a
 * WebRTC engine's certificate and its gather among it, with the clock faked or not. A check that has not held after the most reads fails its row by
 * assertion, and a row's own timeout bounds a wait on real time.
 */
export async function until(check: () => boolean, pause: () => Promise<void> = settle): Promise<void> {
  for (let read = 0; (read < UNTIL_READS) && !check(); read++) {
    await pause()
  }

  assert.equal(check(), true)
}

// A promise a row settles by hand, which a scripted delegate returns to hold its call open until the row resolves or rejects it.
export interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: Error) => void
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })

  return { promise, resolve, reject }
}

// The stand-in for AbortSignal.timeout made last, which tells whether it is still on.
let timeoutStandIn: typeof AbortSignal.timeout | undefined

/* Node's AbortSignal.timeout runs on timers the fake clock does not replace, which is why the rows of a bounded wait route it through the faked setTimeout instead,
 * until the row ends or takes the stand-in off itself. A call made while the stand-in is on makes no second one. A second would wrap the first, and a restore of
 * them in the order they were made would leave the first in place for the rest of the file.
 */
export function fakeTimeoutSignals(): void {
  if (AbortSignal.timeout === timeoutStandIn) {
    return
  }

  const standIn = mock.method(AbortSignal, 'timeout', (delay: number): AbortSignal => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), delay)

    return controller.signal
  })

  timeoutStandIn = standIn
  afterRow(() => standIn.mock.restore())
}
