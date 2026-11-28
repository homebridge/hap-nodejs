// The waiting helpers every spec shares, in a module of their own. No spec carries its own copy.
import { expect, vi } from 'vitest'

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

  expect(check()).toBe(true)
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

// Node's AbortSignal.timeout runs on timers the fake clock does not replace, which is why the rows of a bounded wait route it through the faked setTimeout instead.
export function fakeTimeoutSignals(): void {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((delay) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), delay)

    return controller.signal
  })
}
