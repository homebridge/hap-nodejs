// The platform's own timer, which a clock a row installs behind the global ones never holds still.
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * How {@link waitFor} waits, in milliseconds.
 */
export interface WaitOptions {
  // The pause between one check that threw and the next, 50 by default.
  readonly interval?: number
  // How long the wait lasts before it fails, 1000 by default.
  readonly timeout?: number
}

/**
 * Waits on real time for a condition that comes to hold by itself, making its check again until it throws nothing.
 * @param check - The check, which throws or rejects while the condition does not hold.
 * @param options - How long to wait and how often to check.
 * @returns A promise of what the check answered. At the timeout it rejects with the last error the check threw, or with an error that says so where the check
 * never settled.
 */
export async function waitFor<Answer>(check: () => Answer | Promise<Answer>, options: WaitOptions = {}): Promise<Answer> {
  const { interval = 50, timeout = 1000 } = options
  const ended = new AbortController()
  const { signal } = ended
  let failure: unknown = new Error(`The check had not settled after ${timeout} milliseconds.`)

  const checked = async (): Promise<Answer> => {
    for (;;) {
      try {
        return await check()
      } catch (error) {
        failure = error
      }

      await sleep(interval, undefined, { signal })
    }
  }
  const expired = async (): Promise<never> => {
    await sleep(timeout, undefined, { signal })

    throw failure
  }

  // Whichever settles first ends the other's timer.
  try {
    return await Promise.race([
      checked(),
      expired(),
    ])
  } finally {
    ended.abort()
  }
}
