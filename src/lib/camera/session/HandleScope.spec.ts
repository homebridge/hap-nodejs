import type { Mock } from 'node:test'

import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../../test-utils/callArguments.js'
import { detachedReporter, problemsOf } from '../../../test-utils/reporterFixtures.js'
import { settle } from '../../../test-utils/settle.js'
import { HandleScope } from './HandleScope.js'

// The sentence the rows' scope logs a failed cleanup under, and the refusals of a registration of the wrong shape.
const FAILURE = 'The synthetic handle failed to end'
const NOT_DISPOSABLE = 'The value registered with use is not disposable: its [Symbol.asyncDispose], or its [Symbol.dispose] where that is absent, is not a function.'
const NOT_A_FUNCTION = 'The cleanup registered with defer is not a function.'

// Each line a console spy took, its first line alone, since a logged error renders with its stack.
function firstLines(log: Mock<typeof console.error>): string[] {
  return callArguments(log).map(([line]) => String(line).split('\n')[0])
}

afterEach(() => {
  mock.reset()
})

describe('handleScope', () => {
  it('answers each value use registers, calls its [Symbol.asyncDispose] where it has both and its [Symbol.dispose] where it has only that, each read as '
    + 'it is registered and called on its value, and passes null and undefined through', () => {
    const scope = new HandleScope(FAILURE, detachedReporter(), {})
    const calls: [string, unknown][] = []
    const both = {
      async [Symbol.asyncDispose](): Promise<void> {
        calls.push(['asyncDispose', this])
      },
      [Symbol.dispose](): void {
        calls.push(['dispose', this])
      },
    }
    const syncOnly = {
      [Symbol.dispose](): void {
        calls.push(['dispose', this])
      },
    }

    assert.equal(scope.use(both), both)
    assert.equal(scope.use(syncOnly), syncOnly)
    assert.deepEqual([
      scope.use(null),
      scope.use(undefined),
    ], [null, undefined])

    // A method assigned to a value after its registration is not the one the release calls.
    both[Symbol.asyncDispose] = async (): Promise<void> => {
      calls.push(['assigned', both])
    }
    syncOnly[Symbol.dispose] = (): void => {
      calls.push(['assigned', syncOnly])
    }
    scope.release()

    assert.deepEqual(calls.map(([name]) => name), ['dispose', 'asyncDispose'])
    assert.equal(calls[0][1], syncOnly)
    assert.equal(calls[1][1], both)
  })

  it('calls each function defer registers at the release, with no argument', () => {
    const scope = new HandleScope(FAILURE, detachedReporter(), {})
    const release = mock.fn<(...values: unknown[]) => void>()

    scope.defer(release)

    assert.equal(release.mock.callCount(), 0)

    scope.release()

    assert.deepEqual(callArguments(release), [[]])
  })

  it('calls every cleanup newest first inside the release\'s own call, awaiting none, which is why a synchronous cleanup has run before the release returns and an '
    + 'asynchronous one carries on after it, and calls nothing at a second release', async () => {
    const scope = new HandleScope(FAILURE, detachedReporter(), {})
    const order: string[] = []

    scope.defer(() => {
      order.push('oldest')
    })
    scope.defer(async () => {
      order.push('asynchronous begun')
      await Promise.resolve()
      order.push('asynchronous finished')
    })
    scope.use({
      [Symbol.dispose]: () => {
        order.push('newest')
      },
    })
    scope.release()
    order.push('released')
    await settle()
    scope.release()
    await settle()

    assert.deepEqual(order, [
      'newest',
      'asynchronous begun',
      'oldest',
      'released',
      'asynchronous finished',
    ])
  })

  it('logs a cleanup that throws and one that rejects once each under the scope\'s sentence, and calls every other cleanup', async () => {
    const error = mock.method(console, 'error', () => undefined)
    const scope = new HandleScope(FAILURE, detachedReporter(), {})
    const called = mock.fn<() => void>()

    scope.defer(called)
    scope.defer(async () => {
      throw new Error('The synthetic feed would not close.')
    })
    scope.defer(() => {
      throw new Error('The synthetic encoder would not stop.')
    })
    scope.defer(called)
    scope.release()
    await settle()

    assert.equal(called.mock.callCount(), 2)
    assert.deepEqual(firstLines(error), [
      `${FAILURE}: Error: The synthetic encoder would not stop.`,
      `${FAILURE}: Error: The synthetic feed would not close.`,
    ])
  })

  for (const { cleanup, defer } of [
    {
      cleanup: 'that throws',
      // The cleanup throws in the release's own call.
      defer: (scope: HandleScope, failure: Error): void => {
        scope.defer(() => {
          throw failure
        })
      },
    },
    {
      cleanup: 'that rejects',
      // The cleanup's promise rejects after the release's call.
      defer: (scope: HandleScope, failure: Error): void => {
        scope.defer(async () => {
          throw failure
        })
      },
    },
  ]) {
    it(`raises one plugin-failure problem at the level error with the scope's fields and the value thrown for a cleanup ${cleanup}`, async () => {
      const { problems, reporter } = problemsOf()
      const failure = new Error('The synthetic encoder would not stop.')
      const scope = new HandleScope(FAILURE, reporter, { sensorUUID: 'synthetic-sensor', sessionIdentifier: 'synthetic-session', tierId: 2 })

      defer(scope, failure)
      scope.release()
      await settle()

      const [problem] = problems

      // Each problem is read whole, its sentence's wording aside, and a field it gains or loses is read too.
      assert.deepEqual(problems, [
        {
          accessoryUUID: problem?.accessoryUUID,
          error: failure,
          kind: 'plugin-failure',
          level: 'error',
          sensorUUID: 'synthetic-sensor',
          sentence: problem?.sentence,
          sessionIdentifier: 'synthetic-session',
          tierId: 2,
        },
      ])
      assert.deepEqual([typeof problem.accessoryUUID, typeof problem.sentence], ['string', 'string'])
    })
  }

  it('releases in a microtask of its own a registration made inside a cleanup and one made after the release, each after the line that follows it, and '
    + 'logs its throw under the scope\'s sentence', async () => {
    const error = mock.method(console, 'error', () => undefined)
    const scope = new HandleScope(FAILURE, detachedReporter(), {})
    const order: string[] = []

    scope.defer(() => {
      scope.defer(() => {
        order.push('inside released')
      })
      order.push('after the registration inside')
    })
    scope.release()
    order.push('released')
    scope.use({
      [Symbol.dispose]: () => {
        order.push('after released')
        throw new Error('The synthetic late feed would not close.')
      },
    })
    order.push('after the registration after')

    assert.deepEqual(order, ['after the registration inside', 'released', 'after the registration after'])

    await settle()

    assert.deepEqual(order, [
      'after the registration inside',
      'released',
      'after the registration after',
      'inside released',
      'after released',
    ])
    assert.deepEqual(firstLines(error), [`${FAILURE}: Error: The synthetic late feed would not close.`])
  })

  it('refuses a value with neither dispose method and a defer of no function with a TypeError, open and released alike, registering nothing, and passes '
    + 'null through a released scope', async () => {
    const error = mock.method(console, 'error', () => undefined)
    const scope = new HandleScope(FAILURE, detachedReporter(), {})
    const seven = 7 as unknown as Disposable
    const notAFunction = 7 as unknown as () => unknown

    for (const released of [false, true]) {
      if (released) {
        scope.release()
      }

      assert.throws(() => scope.use(seven), TypeError)
      assert.throws(() => scope.use(seven), { message: NOT_DISPOSABLE })
      assert.throws(() => scope.defer(notAFunction), TypeError)
      assert.throws(() => scope.defer(notAFunction), { message: NOT_A_FUNCTION })
    }

    assert.equal(scope.use(null), null)

    await settle()

    assert.equal(error.mock.callCount(), 0)
  })

  it('reads a value\'s [Symbol.dispose] only where its [Symbol.asyncDispose] is null or undefined, as the platform\'s stack does: an async member that is '
    + 'not callable is refused with a TypeError though the sync one is callable, and a callable async member leaves the sync one unread', () => {
    const scope = new HandleScope(FAILURE, detachedReporter(), {})
    const calls: string[] = []
    const malformed = {
      [Symbol.asyncDispose]: 7,
      [Symbol.dispose]: (): void => void calls.push('dispose'),
    } as unknown as Disposable
    const nullAsync = {
      [Symbol.asyncDispose]: null,
      [Symbol.dispose]: (): void => void calls.push('fallback'),
    } as unknown as Disposable
    const unreadSync = {
      [Symbol.asyncDispose]: async (): Promise<void> => void calls.push('asyncDispose'),
      get [Symbol.dispose](): never {
        throw new Error('The sync member was read.')
      },
    }

    assert.throws(() => scope.use(malformed), TypeError)
    assert.throws(() => scope.use(malformed), { message: NOT_DISPOSABLE })
    assert.equal(scope.use(nullAsync), nullAsync)
    assert.equal(scope.use(unreadSync), unreadSync)

    scope.release()

    assert.deepEqual(calls, ['asyncDispose', 'fallback'])
  })
})
