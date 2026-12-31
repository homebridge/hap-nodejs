import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { thrownBy } from '../../test-utils/thrownBy.js'
import { DisposableStack, SuppressedError } from './disposableStack.js'

// A factory of fresh stacks. The differential oracle drives one scenario through two factories, one over the local stack and one over the platform global,
// and compares what each observes; the instance type is the platform interface, which the local stack implements.
type StackFactory = () => InstanceType<typeof globalThis.DisposableStack>

// A disposal that runs last in, first out, with the disposed flag before and after it.
function scenarioHappyLifo(makeStack: StackFactory): { disposedAfter: boolean, disposedBefore: boolean, order: string[] } {
  const order: string[] = []
  const stack = makeStack()
  const disposedBefore = stack.disposed

  stack.defer(() => order.push('a'))
  stack.defer(() => order.push('b'))
  stack.defer(() => order.push('c'))
  stack.dispose()

  return { disposedAfter: stack.disposed, disposedBefore, order }
}

// The pending disposers moved to a new stack and both stacks disposed: the source reads disposed and runs nothing, and the target runs the moved set last in,
// first out.
function scenarioMoveThenDisposeBoth(makeStack: StackFactory): { movedRan: string[], sourceDisposed: boolean, targetDisposedInitially: boolean } {
  const movedRan: string[] = []
  const stack = makeStack()

  stack.defer(() => movedRan.push('x'))
  stack.defer(() => movedRan.push('y'))

  const moved = stack.move()
  const sourceDisposed = stack.disposed
  const targetDisposedInitially = moved.disposed

  stack.dispose()
  moved.dispose()

  return { movedRan, sourceDisposed, targetDisposedInitially }
}

// One throwing disposer among others: every disposer runs and the one error is rethrown once the sweep ends.
function scenarioSingleThrow(makeStack: StackFactory): { order: string[], thrownMessage: string | null } {
  const order: string[] = []
  const stack = makeStack()

  stack.defer(() => order.push('a'))
  stack.defer(() => {
    order.push('b')
    throw new Error('boom')
  })
  stack.defer(() => order.push('c'))

  let thrownMessage: string | null = null
  try {
    stack.dispose()
  } catch (error) {
    thrownMessage = (error as Error).message
  }

  return { order, thrownMessage }
}

// Two throwing disposers around one that does not: a SuppressedError links the newest failure, its `error`, to the earlier one, its `suppressed`, and every
// disposer runs.
function scenarioMultiThrow(makeStack: StackFactory): { errorMessage: string | null, order: string[], suppressedMessage: string | null, thrownName: string | null } {
  const order: string[] = []
  const stack = makeStack()

  stack.defer(() => {
    order.push('a')
    throw new Error('first')
  })
  stack.defer(() => order.push('b'))
  stack.defer(() => {
    order.push('c')
    throw new Error('second')
  })

  let errorMessage: string | null = null
  let suppressedMessage: string | null = null
  let thrownName: string | null = null
  try {
    stack.dispose()
  } catch (error) {
    const suppressed = error as { error?: { message?: string }, name?: string, suppressed?: { message?: string } }
    errorMessage = suppressed.error?.message ?? null
    suppressedMessage = suppressed.suppressed?.message ?? null
    thrownName = suppressed.name ?? null
  }

  return {
    errorMessage,
    order,
    suppressedMessage,
    thrownName,
  }
}

// A resource whose dispose method changes after registration: the method captured at registration runs.
function scenarioCaptureThenMutate(makeStack: StackFactory): { order: string[] } {
  const order: string[] = []
  const stack = makeStack()
  const resource = {
    [Symbol.dispose]: (): void => {
      order.push('original')
    },
  }

  stack.use(resource)
  resource[Symbol.dispose] = (): void => {
    order.push('mutated')
  }
  stack.dispose()

  return { order }
}

// Null and undefined passed to use() register nothing, and only the deferred disposer runs.
function scenarioUseNullPassthrough(makeStack: StackFactory): { order: string[] } {
  const order: string[] = []
  const stack = makeStack()

  stack.use(null)
  stack.use(undefined)
  stack.defer(() => order.push('d'))
  stack.dispose()

  return { order }
}

// A defer() on a disposed stack throws a ReferenceError.
function scenarioPostDisposeDefer(makeStack: StackFactory): { threwReferenceError: boolean } {
  const stack = makeStack()
  stack.dispose()

  let threwReferenceError = false
  try {
    stack.defer(() => undefined)
  } catch (error) {
    threwReferenceError = error instanceof ReferenceError
  }

  return { threwReferenceError }
}

// An instance's own properties but its stack, each as its name and attribute flags, which lets the oracle tell a payload attached by plain assignment, enumerable,
// from the spec's non-enumerable one with the same value.
function ownPropertyShape(instance: object): string[] {
  return Object.entries(Object.getOwnPropertyDescriptors(instance))
    .filter(([key]) => key !== 'stack')
    .map(([key, descriptor]) => `${key}: configurable=${descriptor.configurable} enumerable=${descriptor.enumerable} writable=${descriptor.writable}`)
    .sort()
}

// What a constructed instance shows, which lets two call forms, or the local constructor and the platform global, compare on equal terms.
function shapeOf(thrown: unknown): { error: unknown, isError: boolean, message: string, name: string, ownProperties: string[], suppressed: unknown } {
  const instance = thrown as Error & { error: unknown, suppressed: unknown }

  return {
    error: instance.error,
    isError: instance instanceof Error,
    message: instance.message,
    name: instance.name,
    ownProperties: ownPropertyShape(instance),
    suppressed: instance.suppressed,
  }
}

describe('disposableStack', () => {
  describe('contract', () => {
    it('disposes registered callbacks in last-in-first-out order', () => {
      const order: string[] = []
      const stack = new DisposableStack()

      stack.defer(() => order.push('a'))
      stack.defer(() => order.push('b'))
      stack.defer(() => order.push('c'))
      stack.dispose()

      assert.deepEqual(order, ['c', 'b', 'a'])
    })

    it('use() binds the disposal method to the value as its receiver', () => {
      const seen: string[] = []
      const resource = {
        marker: 'R',
        [Symbol.dispose](): void {
          seen.push(this.marker)
        },
      }
      const stack = new DisposableStack()

      assert.equal(stack.use(resource), resource)

      stack.dispose()

      assert.deepEqual(seen, ['R'])
    })

    it('use() passes null and undefined through without registering them', () => {
      const order: string[] = []
      const stack = new DisposableStack()
      const nullResult: unknown = stack.use(null)

      assert.equal(nullResult, null)

      stack.use(undefined)
      stack.defer(() => order.push('only'))
      stack.dispose()

      assert.deepEqual(order, ['only'])
    })

    it('use() captures the dispose method at registration time', () => {
      assert.deepEqual(scenarioCaptureThenMutate(() => new DisposableStack()).order, ['original'])
    })

    it('adopt() invokes the callback with the value and returns the value unchanged', () => {
      const seen: string[] = []
      const value = { id: 'V' }
      const stack = new DisposableStack()

      assert.equal(stack.adopt(value, adopted => seen.push(adopted.id)), value)

      stack.dispose()

      assert.deepEqual(seen, ['V'])
    })

    it('use() throws a TypeError when the dispose member is not callable', () => {
      const stack = new DisposableStack()

      assert.throws(() => stack.use({ [Symbol.dispose]: 42 } as unknown as Disposable), TypeError)
    })

    it('adopt() throws a TypeError when onDispose is not a function', () => {
      const stack = new DisposableStack()

      assert.throws(() => stack.adopt({}, 42 as unknown as (value: object) => void), TypeError)
    })

    it('defer() throws a TypeError when the callback is not a function', () => {
      const stack = new DisposableStack()

      assert.throws(() => stack.defer(42 as unknown as () => void), TypeError)
    })

    it('use(), adopt(), defer(), and move() throw a ReferenceError once disposed', () => {
      const stack = new DisposableStack()
      stack.dispose()

      assert.throws(() => stack.use(null), ReferenceError)
      assert.throws(() => stack.adopt({}, () => undefined), ReferenceError)
      assert.throws(() => stack.defer(() => undefined), ReferenceError)
      assert.throws(() => stack.move(), ReferenceError)
    })

    it('move() transfers the pending disposers without running them and disposes the source', () => {
      const order: string[] = []
      const stack = new DisposableStack()

      stack.defer(() => order.push('a'))
      stack.defer(() => order.push('b'))

      const moved = stack.move()

      assert.equal(stack.disposed, true)
      assert.equal(moved.disposed, false)
      assert.deepEqual(order, [])

      moved.dispose()

      assert.deepEqual(order, ['b', 'a'])
    })

    it('dispose() is safe to call more than once', () => {
      let count = 0
      const stack = new DisposableStack()

      stack.defer(() => {
        count++
      })
      stack.dispose()
      stack.dispose()

      assert.equal(count, 1)
    })

    it('dispose() runs every disposer and rethrows a single failure', () => {
      const result = scenarioSingleThrow(() => new DisposableStack())

      assert.deepEqual(result.order, ['c', 'b', 'a'])
      assert.equal(result.thrownMessage, 'boom')
    })

    it('dispose() chains multiple failures through a SuppressedError', () => {
      const result = scenarioMultiThrow(() => new DisposableStack())

      assert.deepEqual(result.order, ['c', 'b', 'a'])
      assert.equal(result.thrownName, 'SuppressedError')
      assert.equal(result.errorMessage, 'first')
      assert.equal(result.suppressedMessage, 'second')
    })

    it('[Symbol.dispose]() delegates to dispose()', () => {
      let disposed = false
      const stack = new DisposableStack()

      stack.defer(() => {
        disposed = true
      })
      stack[Symbol.dispose]()

      assert.equal(disposed, true)
      assert.equal(stack.disposed, true)
    })

    it('disposed transitions from false to true', () => {
      const stack = new DisposableStack()

      assert.equal(stack.disposed, false)

      stack.dispose()

      assert.equal(stack.disposed, true)
    })

    // The aggregation a runtime without the SuppressedError global takes cannot run where the global ships: the row deletes it, drives a disposal that
    // fails twice and puts the global back in a finally, which means the deletion never reaches another row.
    it('falls back to the in-package SuppressedError when the platform global is absent', () => {
      const savedSuppressedError = globalThis.SuppressedError

      try {
        delete (globalThis as { SuppressedError?: unknown }).SuppressedError

        const order: string[] = []
        const firstError = new Error('first')
        const secondError = new Error('second')
        const stack = new DisposableStack()

        stack.defer(() => {
          order.push('a')
          throw firstError
        })
        stack.defer(() => order.push('b'))
        stack.defer(() => {
          order.push('c')
          throw secondError
        })

        const caught = thrownBy(() => stack.dispose())

        assert.ok(caught instanceof SuppressedError)
        assert.ok(caught instanceof Error)

        const suppressed = caught as Error & { error: unknown, suppressed: unknown }

        assert.equal(suppressed.name, 'SuppressedError')
        assert.equal(suppressed.error, firstError)
        assert.equal(suppressed.suppressed, secondError)
        assert.deepEqual(order, ['c', 'b', 'a'])
      } finally {
        globalThis.SuppressedError = savedSuppressedError
      }
    })
  })

  // The oracle needs the platform class to differ against, which this machine's Node ships; a runtime without it skips the describe.
  describe('differential oracle against the platform global', { skip: typeof globalThis.DisposableStack !== 'function' }, () => {
    for (const { name, run } of [
      { name: 'happy last-in-first-out disposal', run: scenarioHappyLifo },
      { name: 'move then dispose both stacks', run: scenarioMoveThenDisposeBoth },
      { name: 'single failure rethrow', run: scenarioSingleThrow },
      { name: 'multiple failures suppression chain', run: scenarioMultiThrow },
      { name: 'use()-time capture then mutate', run: scenarioCaptureThenMutate },
      { name: 'use() null and undefined passthrough', run: scenarioUseNullPassthrough },
      { name: 'defer after dispose', run: scenarioPostDisposeDefer },
    ] as { name: string, run: (makeStack: StackFactory) => unknown }[]) {
      it(`${name}`, () => {
        assert.deepEqual(run(() => new DisposableStack()), run(() => new globalThis.DisposableStack()))
      })
    }
  })
})

describe('suppressedError', () => {
  describe('construction duality', () => {
    it('`new` construction carries the failures, the name, and the Error prototype', () => {
      const newest = new Error('newest')
      const accumulated = new Error('accumulated')
      const chained = new SuppressedError(newest, accumulated)

      assert.ok(chained instanceof SuppressedError)
      assert.ok(chained instanceof Error)
      assert.equal(chained.name, 'SuppressedError')
      assert.equal(chained.error, newest)
      assert.equal(chained.suppressed, accumulated)
    })

    // The bare call is the half of the contract a class cannot answer and the definition's type assertion cannot check, which is why this row is its proof.
    it('a bare call constructs exactly as `new` does', () => {
      const newest = new Error('newest')
      const accumulated = new Error('accumulated')
      const chained = SuppressedError(newest, accumulated)

      assert.ok(chained instanceof SuppressedError)
      assert.ok(chained instanceof Error)
      assert.equal(chained.error, newest)
      assert.equal(chained.suppressed, accumulated)
    })

    it('both call forms produce structurally identical instances', () => {
      const newest = new Error('newest')
      const accumulated = new Error('accumulated')

      assert.deepEqual(shapeOf(new SuppressedError(newest, accumulated, 'both failed')), shapeOf(SuppressedError(newest, accumulated, 'both failed')))
    })

    it('an omitted message leaves the inherited empty message rather than the string "undefined"', () => {
      const chained = new SuppressedError(new Error('a'), new Error('b'))

      assert.equal(chained.message, '')
      assert.equal(Object.getOwnPropertyDescriptor(chained, 'message'), undefined)
    })

    it('a supplied message is carried verbatim', () => {
      assert.equal(new SuppressedError(new Error('a'), new Error('b'), 'Two resources failed to dispose.').message, 'Two resources failed to dispose.')
    })

    it('non-Error failures are carried unchanged', () => {
      const chained = new SuppressedError('a string failure', 42)

      assert.equal(chained.error, 'a string failure')
      assert.equal(chained.suppressed, 42)
    })

    it('the constructor and its prototype are linked in both directions', () => {
      const chained = new SuppressedError(new Error('a'), new Error('b'))

      assert.equal(Object.getPrototypeOf(chained), SuppressedError.prototype)
      assert.equal(chained.constructor, SuppressedError)
      assert.equal(Object.getPrototypeOf(SuppressedError.prototype), Error.prototype)
    })
  })

  // The oracle needs the platform constructor to differ against, which this machine's Node ships; the runtime floor this module serves lacks it.
  describe('differential oracle against the platform global', { skip: typeof globalThis.SuppressedError !== 'function' }, () => {
    for (const { name, run } of [
      {
        name: 'new construction',
        run: make => shapeOf(new make('e', 's')),
      },
      {
        name: 'bare call construction',
        run: make => shapeOf(make('e', 's')),
      },
      {
        name: 'construction with a message',
        run: make => shapeOf(make('e', 's', 'both failed')),
      },
      {
        name: 'construction from non-Error failures',
        run: make => shapeOf(new make(42, { reason: 's' })),
      },
    ] as { name: string, run: (make: SuppressedErrorConstructor) => unknown }[]) {
      it(`${name}`, () => {
        assert.deepEqual(run(SuppressedError), run(globalThis.SuppressedError))
      })
    }
  })
})
