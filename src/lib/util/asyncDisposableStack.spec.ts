import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { titleValue } from '../../test-utils/runner/titleValue.js'
import { AsyncDisposableStack } from './asyncDisposableStack.js'

// A factory of fresh stacks. The differential oracle drives one scenario through two factories, one over the local stack and one over the platform global,
// and compares what each observes; the instance type is the platform interface, which the local stack implements.
type StackFactory = () => InstanceType<typeof globalThis.AsyncDisposableStack>

// A disposer that logs its start, waits, then logs its end. A disposal that awaits each disposer before the next never interleaves two of them: every
// start is followed at once by its own end, where a sweep that starts them all together interleaves the log.
function loggingDisposer(log: string[], label: string, ms: number): () => Promise<void> {
  return async (): Promise<void> => {
    log.push(`${label}-start`)
    await delay(ms)
    log.push(`${label}-end`)
  }
}

// A disposal that runs last in, first out, with the disposed flag before and after it. The first disposer registered is the slow one, which means a sweep that
// started every disposer at once would log its start before the fast ones end.
async function scenarioHappyLifo(makeStack: StackFactory): Promise<{ disposedAfter: boolean, disposedBefore: boolean, order: string[] }> {
  const order: string[] = []
  const stack = makeStack()
  const disposedBefore = stack.disposed

  stack.defer(loggingDisposer(order, 'a', 20))
  stack.defer(loggingDisposer(order, 'b', 1))
  stack.defer(loggingDisposer(order, 'c', 0))

  await stack.disposeAsync()

  return { disposedAfter: stack.disposed, disposedBefore, order }
}

// The pending disposers moved to a new stack and both stacks disposed: the source reads disposed and runs nothing, and the target runs the moved set last in,
// first out.
async function scenarioMoveThenDisposeBoth(makeStack: StackFactory): Promise<{ movedRan: string[], sourceDisposed: boolean, targetDisposedInitially: boolean }> {
  const movedRan: string[] = []
  const stack = makeStack()

  stack.defer(() => void movedRan.push('x'))
  stack.defer(() => void movedRan.push('y'))

  const moved = stack.move()
  const sourceDisposed = stack.disposed
  const targetDisposedInitially = moved.disposed

  await stack.disposeAsync()
  await moved.disposeAsync()

  return { movedRan, sourceDisposed, targetDisposedInitially }
}

// One rejecting disposer among others: every disposer runs and the one error is rethrown, unchanged, once the sweep ends.
async function scenarioSingleThrow(makeStack: StackFactory): Promise<{ order: string[], thrownMessage: string | null }> {
  const order: string[] = []
  const stack = makeStack()

  stack.defer(() => void order.push('a'))
  stack.defer(async () => {
    order.push('b')
    await delay(1)
    throw new Error('boom')
  })
  stack.defer(() => void order.push('c'))

  let thrownMessage: string | null = null
  try {
    await stack.disposeAsync()
  } catch (error) {
    thrownMessage = (error as Error).message
  }

  return { order, thrownMessage }
}

// Two rejecting disposers around one that does not: a SuppressedError links the newest failure, its `error`, to the earlier one, its `suppressed`, and
// every disposer runs.
async function scenarioMultiThrow(
  makeStack: StackFactory,
): Promise<{ errorMessage: string | null, order: string[], suppressedMessage: string | null, thrownName: string | null }> {
  const order: string[] = []
  const stack = makeStack()

  stack.defer(async () => {
    order.push('a')
    await delay(1)
    throw new Error('first')
  })
  stack.defer(() => void order.push('b'))
  stack.defer(async () => {
    order.push('c')
    throw new Error('second')
  })

  let errorMessage: string | null = null
  let suppressedMessage: string | null = null
  let thrownName: string | null = null
  try {
    await stack.disposeAsync()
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

// A resource carrying both disposal members, each changed after registration: the async method captured at registration runs, which shows both the capture
// and the preference for the async member.
async function scenarioCaptureThenMutate(makeStack: StackFactory): Promise<{ order: string[] }> {
  const order: string[] = []
  const stack = makeStack()
  const resource = {
    [Symbol.asyncDispose]: async (): Promise<void> => {
      order.push('original-async')
    },
    [Symbol.dispose]: (): void => {
      order.push('original-sync')
    },
  }

  stack.use(resource)
  resource[Symbol.asyncDispose] = async (): Promise<void> => {
    order.push('mutated-async')
  }
  resource[Symbol.dispose] = (): void => {
    order.push('mutated-sync')
  }

  await stack.disposeAsync()

  return { order }
}

// A resource carrying only the sync disposal member, which an async stack accepts and runs.
async function scenarioSyncDisposableAccepted(makeStack: StackFactory): Promise<{ order: string[] }> {
  const order: string[] = []
  const stack = makeStack()

  stack.use({
    [Symbol.dispose]: (): void => {
      order.push('sync-only')
    },
  })

  await stack.disposeAsync()

  return { order }
}

// Null and undefined passed to use() register nothing, and only the deferred disposer runs.
async function scenarioUseNullPassthrough(makeStack: StackFactory): Promise<{ order: string[] }> {
  const order: string[] = []
  const stack = makeStack()

  stack.use(null)
  stack.use(undefined)
  stack.defer(() => void order.push('d'))

  await stack.disposeAsync()

  return { order }
}

// A defer() on a disposed stack throws a ReferenceError.
async function scenarioPostDisposeDefer(makeStack: StackFactory): Promise<{ threwReferenceError: boolean }> {
  const stack = makeStack()
  await stack.disposeAsync()

  let threwReferenceError = false
  try {
    stack.defer(() => undefined)
  } catch (error) {
    threwReferenceError = error instanceof ReferenceError
  }

  return { threwReferenceError }
}

// Every registration and the move attempted from inside a slow disposer that is still running. The disposed flag turns before any disposer runs, which is why all four
// are refused rather than queued behind work that would never run them.
async function scenarioRegisterDuringDisposal(makeStack: StackFactory): Promise<{ disposedMidFlight: boolean, rejections: string[] }> {
  const rejections: string[] = []
  const stack = makeStack()
  let disposedMidFlight = false

  stack.defer(async () => {
    await delay(10)
    disposedMidFlight = stack.disposed

    const attempts: { name: string, run: () => void }[] = [
      {
        name: 'use',
        run: () => void stack.use(null),
      },
      {
        name: 'adopt',
        run: () => void stack.adopt({}, () => undefined),
      },
      {
        name: 'defer',
        run: () => stack.defer(() => undefined),
      },
      {
        name: 'move',
        run: () => void stack.move(),
      },
    ]

    for (const attempt of attempts) {
      try {
        attempt.run()
        rejections.push(`${attempt.name}:no-throw`)
      } catch (error) {
        const kind = error instanceof ReferenceError
          ? 'ReferenceError'
          : 'other'
        rejections.push(`${attempt.name}:${kind}`)
      }
    }
  })

  await stack.disposeAsync()

  return { disposedMidFlight, rejections }
}

// A second disposeAsync() while the first sweep still awaits a slow disposer: it resolves without running anything again, and without waiting out the first.
async function scenarioConcurrentDisposal(makeStack: StackFactory): Promise<{ ran: string[], secondSettledFirst: boolean }> {
  const ran: string[] = []
  const stack = makeStack()

  stack.defer(loggingDisposer(ran, 'slow', 20))

  const first = stack.disposeAsync()
  const second = stack.disposeAsync()
  const winner = await Promise.race([
    second.then(() => 'second'),
    first.then(() => 'first'),
  ])

  await Promise.all([first, second])

  return { ran, secondSettledFirst: winner === 'second' }
}

// Which disposal member use() takes and how it runs it: a callable async member is taken with the sync member left unread, an async member that is neither
// callable nor absent is refused, a null one falls back to the sync member, and what a sync member returns is not awaited.
async function scenarioDisposalMemberChoice(makeStack: StackFactory): Promise<{ nonCallableAsync: string, nullAsync: string, order: string[], unreadSync: string }> {
  // What registering a value does: it is accepted, or the name of what the registration throws.
  const outcome = (value: unknown): string => {
    try {
      makeStack().use(value as AsyncDisposable)

      return 'accepted'
    } catch (error) {
      return (error as Error).constructor.name
    }
  }
  const order: string[] = []
  const returned: Promise<void>[] = []
  const stack = makeStack()

  // A sync member whose return settles after the disposal has, where the disposal does not wait for it.
  stack.use({
    [Symbol.dispose]: (): Promise<void> => {
      const settles = delay(10).then(() => void order.push('sync-return-settled'))

      returned.push(settles)

      return settles
    },
  })

  await stack.disposeAsync()
  order.push('disposed')
  await Promise.all(returned)

  return {
    nonCallableAsync: outcome({
      [Symbol.asyncDispose]: 42,
      [Symbol.dispose]: (): void => {},
    }),
    nullAsync: outcome({
      [Symbol.asyncDispose]: null,
      [Symbol.dispose]: (): void => {},
    }),
    order,
    unreadSync: outcome({
      [Symbol.asyncDispose]: async (): Promise<void> => {},
      get [Symbol.dispose](): never {
        throw new Error('The sync member was read.')
      },
    }),
  }
}

describe('asyncDisposableStack', () => {
  describe('contract', () => {
    // The slow disposer, registered first, runs last, and its start follows the start and end of each faster one, which a concurrent sweep would interleave.
    it('disposes registered callbacks in last-in-first-out order, awaiting each before the next', async () => {
      const result = await scenarioHappyLifo(() => new AsyncDisposableStack())

      assert.deepEqual(result.order, [
        'c-start',
        'c-end',
        'b-start',
        'b-end',
        'a-start',
        'a-end',
      ])
      assert.equal(result.disposedBefore, false)
      assert.equal(result.disposedAfter, true)
    })

    it('use() binds the disposal method to the value as its receiver', async () => {
      const seen: string[] = []
      const resource = {
        marker: 'R',
        async [Symbol.asyncDispose](): Promise<void> {
          seen.push(this.marker)
        },
      }
      const stack = new AsyncDisposableStack()

      assert.equal(stack.use(resource), resource)

      await stack.disposeAsync()

      assert.deepEqual(seen, ['R'])
    })

    it('use() prefers the async disposal member and captures it at registration time', async () => {
      assert.deepEqual((await scenarioCaptureThenMutate(() => new AsyncDisposableStack())).order, ['original-async'])
    })

    it('use() accepts a synchronous Disposable', async () => {
      assert.deepEqual((await scenarioSyncDisposableAccepted(() => new AsyncDisposableStack())).order, ['sync-only'])
    })

    it('use() reads the sync disposal member only where the async one is absent, refuses an async one that is not callable, and awaits no sync return', async () => {
      assert.deepEqual(await scenarioDisposalMemberChoice(() => new AsyncDisposableStack()), {
        nonCallableAsync: 'TypeError',
        nullAsync: 'accepted',
        order: [
          'disposed',
          'sync-return-settled',
        ],
        unreadSync: 'accepted',
      })
    })

    it('use() passes null and undefined through without registering them', async () => {
      const order: string[] = []
      const stack = new AsyncDisposableStack()
      const nullResult: unknown = stack.use(null)

      assert.equal(nullResult, null)

      stack.use(undefined)
      stack.defer(() => void order.push('only'))

      await stack.disposeAsync()

      assert.deepEqual(order, ['only'])
    })

    it('adopt() invokes the callback with the value and returns the value unchanged', async () => {
      const seen: string[] = []
      const value = { id: 'V' }
      const stack = new AsyncDisposableStack()

      assert.equal(stack.adopt(value, adopted => void seen.push(adopted.id)), value)

      await stack.disposeAsync()

      assert.deepEqual(seen, ['V'])
    })

    it('adopt() and defer() await a callback that returns a promise', async () => {
      const order: string[] = []
      const stack = new AsyncDisposableStack()

      stack.adopt('V', async (value: string): Promise<void> => {
        order.push(`adopt-start:${value}`)
        await delay(15)
        order.push('adopt-end')
      })
      stack.defer(loggingDisposer(order, 'defer', 1))

      await stack.disposeAsync()

      assert.deepEqual(order, [
        'defer-start',
        'defer-end',
        'adopt-start:V',
        'adopt-end',
      ])
    })

    it('use() throws a TypeError when neither disposal member is callable', async () => {
      const stack = new AsyncDisposableStack()

      assert.throws(() => stack.use({ [Symbol.asyncDispose]: 42 } as unknown as AsyncDisposable), TypeError)
      assert.throws(() => stack.use({} as unknown as AsyncDisposable), TypeError)

      await stack.disposeAsync()
    })

    it('adopt() throws a TypeError when onDisposeAsync is not a function', async () => {
      const stack = new AsyncDisposableStack()

      assert.throws(() => stack.adopt({}, 42 as unknown as (value: object) => void), TypeError)

      await stack.disposeAsync()
    })

    it('defer() throws a TypeError when the callback is not a function', async () => {
      const stack = new AsyncDisposableStack()

      assert.throws(() => stack.defer(42 as unknown as () => void), TypeError)

      await stack.disposeAsync()
    })

    it('use(), adopt(), defer(), and move() throw a ReferenceError once disposed', async () => {
      const stack = new AsyncDisposableStack()
      await stack.disposeAsync()

      assert.throws(() => stack.use(null), ReferenceError)
      assert.throws(() => stack.adopt({}, () => undefined), ReferenceError)
      assert.throws(() => stack.defer(() => undefined), ReferenceError)
      assert.throws(() => stack.move(), ReferenceError)
    })

    it('use(), adopt(), defer(), and move() throw a ReferenceError while a disposal is still in flight', async () => {
      const result = await scenarioRegisterDuringDisposal(() => new AsyncDisposableStack())

      assert.equal(result.disposedMidFlight, true)
      assert.deepEqual(result.rejections, [
        'use:ReferenceError',
        'adopt:ReferenceError',
        'defer:ReferenceError',
        'move:ReferenceError',
      ])
    })

    it('move() transfers the pending disposers without running them and disposes the source', async () => {
      const order: string[] = []
      const stack = new AsyncDisposableStack()

      stack.defer(() => void order.push('a'))
      stack.defer(() => void order.push('b'))

      const moved = stack.move()

      assert.equal(stack.disposed, true)
      assert.equal(moved.disposed, false)
      assert.deepEqual(order, [])

      await moved.disposeAsync()

      assert.deepEqual(order, ['b', 'a'])
    })

    it('disposeAsync() is safe to call more than once', async () => {
      let count = 0
      const stack = new AsyncDisposableStack()

      stack.defer(() => {
        count++
      })

      await stack.disposeAsync()
      await stack.disposeAsync()

      assert.equal(count, 1)
    })

    it('a second disposeAsync() during a slow first sweep resolves at once and re-runs nothing', async () => {
      const result = await scenarioConcurrentDisposal(() => new AsyncDisposableStack())

      assert.deepEqual(result.ran, ['slow-start', 'slow-end'])
      assert.equal(result.secondSettledFirst, true)
    })

    it('disposeAsync() runs every disposer and rethrows a single failure', async () => {
      const result = await scenarioSingleThrow(() => new AsyncDisposableStack())

      assert.deepEqual(result.order, ['c', 'b', 'a'])
      assert.equal(result.thrownMessage, 'boom')
    })

    it('disposeAsync() rethrows a single failure with its identity preserved', async () => {
      const boom = new Error('boom')
      const stack = new AsyncDisposableStack()

      stack.defer(async () => {
        await delay(1)
        throw boom
      })

      await assert.rejects(stack.disposeAsync(), (reason: unknown) => reason === boom)
    })

    it('disposeAsync() chains multiple failures through a SuppressedError', async () => {
      const result = await scenarioMultiThrow(() => new AsyncDisposableStack())

      assert.deepEqual(result.order, ['c', 'b', 'a'])
      assert.equal(result.thrownName, 'SuppressedError')
      assert.equal(result.errorMessage, 'first')
      assert.equal(result.suppressedMessage, 'second')
    })

    it('[Symbol.asyncDispose]() delegates to disposeAsync()', async () => {
      let disposed = false
      const stack = new AsyncDisposableStack()

      stack.defer(() => {
        disposed = true
      })

      await stack[Symbol.asyncDispose]()

      assert.equal(disposed, true)
      assert.equal(stack.disposed, true)
    })

    it('reports the platform toStringTag', () => {
      assert.equal(Object.prototype.toString.call(new AsyncDisposableStack()), '[object AsyncDisposableStack]')
    })

    it('disposed transitions from false to true', async () => {
      const stack = new AsyncDisposableStack()

      assert.equal(stack.disposed, false)

      await stack.disposeAsync()

      assert.equal(stack.disposed, true)
    })
  })

  // The oracle needs the platform class to differ against, which this machine's Node ships; the runtime floor this module serves lacks it.
  describe('differential oracle against the platform global', { skip: typeof globalThis.AsyncDisposableStack !== 'function' }, () => {
    for (const { name, run } of [
      { name: 'happy last-in-first-out disposal', run: scenarioHappyLifo },
      { name: 'move then dispose both stacks', run: scenarioMoveThenDisposeBoth },
      { name: 'single failure rethrow', run: scenarioSingleThrow },
      { name: 'multiple failures suppression chain', run: scenarioMultiThrow },
      { name: 'use()-time capture then mutate', run: scenarioCaptureThenMutate },
      { name: 'use() accepts a synchronous Disposable', run: scenarioSyncDisposableAccepted },
      { name: 'use() chooses and runs its disposal member', run: scenarioDisposalMemberChoice },
      { name: 'use() null and undefined passthrough', run: scenarioUseNullPassthrough },
      { name: 'defer after dispose', run: scenarioPostDisposeDefer },
      { name: 'registration during an in-flight disposal', run: scenarioRegisterDuringDisposal },
      { name: 'a concurrent second disposal', run: scenarioConcurrentDisposal },
    ] as { name: string, run: (makeStack: StackFactory) => Promise<unknown> }[]) {
      it(`${titleValue(name)}`, async () => {
        assert.deepEqual(await run(() => new AsyncDisposableStack()), await run(() => new globalThis.AsyncDisposableStack()))
      })
    }
  })
})
