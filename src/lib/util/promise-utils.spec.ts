import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { afterEach, describe, it, mock } from 'node:test'
import { inspect } from 'node:util'

import { callArguments } from '../../test-utils/callArguments.js'
import { onlyArgument } from '../../test-utils/onlyArgument.js'
import { deferred, settle } from '../../test-utils/settle.js'
import { callDelegate, callListeners, logDelegateRejection, renderThrown } from './promise-utils.js'

// The sentence a call site names for its delegate's failure, which every line the logger writes for that call opens with.
const FAILURE = 'ExampleDelegate failed to apply a change'

afterEach(() => {
  mock.reset()
})

describe('callDelegate', () => {
  it('logs an error the call throws in the calling turn, as the failure sentence and the error\'s stack', () => {
    const error = mock.method(console, 'error', () => undefined)
    const thrown = new Error('The change could not be applied.')

    callDelegate(() => {
      throw thrown
    }, FAILURE)

    assert.deepEqual(callArguments(error), [
      [`${FAILURE}: ${thrown.stack}`],
    ])
  })

  it('logs an error\'s own properties after its stack', () => {
    const error = mock.method(console, 'error', () => undefined)
    const thrown = Object.assign(new Error('The change could not be applied.'), { code: 'E_APPLY' })

    callDelegate(() => {
      throw thrown
    }, FAILURE)

    assert.deepEqual(callArguments(error), [
      [`${FAILURE}: ${thrown.stack} {\n  code: 'E_APPLY'\n}`],
    ])
  })

  it('logs a returned promise\'s rejection with a string once it rejects, as the failure sentence and the string', async () => {
    const error = mock.method(console, 'error', () => undefined)
    const reason = 'The change could not be applied.'
    const held = deferred()

    callDelegate(async () => {
      await held.promise
      throw reason
    }, FAILURE)
    await settle()

    assert.equal(error.mock.callCount(), 0)

    held.resolve()
    await settle()

    assert.deepEqual(callArguments(error), [
      [`${FAILURE}: ${reason}`],
    ])
  })

  for (const { kind, value } of [
    {
      kind: 'object with no prototype',
      value: Object.create(null) as object,
    },
    {
      kind: 'object whose toString throws',
      value: {
        toString: (): string => {
          throw new Error('The value cannot be converted.')
        },
      },
    },
    {
      kind: 'object whose custom inspect hook throws',
      value: {
        [inspect.custom]: (): string => {
          throw new Error('The value cannot be inspected.')
        },
      },
    },
    {
      kind: 'object whose stack getter throws',
      value: {
        get stack(): string {
          throw new Error('The value has no stack.')
        },
      },
    },
  ]) {
    it(`logs a thrown ${kind} under the failure sentence without throwing itself`, () => {
      const error = mock.method(console, 'error', () => undefined)

      assert.doesNotThrow(() => callDelegate(() => {
        throw value
      }, FAILURE))

      const line = onlyArgument(error)
      assert.match(line, new RegExp(`^${FAILURE}:`))
    })
  }

  it('logs a constant text for a thrown value inspect cannot render, without throwing itself', () => {
    const error = mock.method(console, 'error', () => undefined)

    // Inspect reads a set's size through the value itself once the set holds an entry, and this getter's throw escapes inspect with its custom hook off.
    class UnrenderableSet extends Set<number> {
      override get size(): number {
        throw new Error('The set has no size.')
      }
    }

    assert.doesNotThrow(() => callDelegate(() => {
      throw new UnrenderableSet([1])
    }, FAILURE))
    assert.deepEqual(callArguments(error), [
      [`${FAILURE}: a value that could not be rendered`],
    ])
  })

  it('reports a thrown value and a returned promise\'s rejection through the report it is handed, in place of the console line', async () => {
    const error = mock.method(console, 'error', () => undefined)
    const report = mock.fn<(failure: string, error: unknown) => void>()
    const thrown = new Error('The change could not be applied.')
    const reason = 'The change was refused.'

    callDelegate(() => {
      throw thrown
    }, FAILURE, report)
    callDelegate(async () => {
      throw reason
    }, FAILURE, report)
    await settle()

    assert.deepEqual(callArguments(report), [
      [FAILURE, thrown],
      [FAILURE, reason],
    ])
    assert.equal(error.mock.callCount(), 0)
  })
})

describe('callListeners', () => {
  it('calls every listener in turn and answers true for a synchronous throw and false for a rejection or none, as callDelegate answers', async () => {
    const error = mock.method(console, 'error', () => undefined)
    const heard: string[] = []
    const throwing = new EventEmitter()
    const rejecting = new EventEmitter()

    throwing.on('change', (value: number) => heard.push(`first ${value}`))
    throwing.on('change', () => {
      heard.push('throwing')
      throw new Error('The listener failed.')
    })
    throwing.once('change', (value: number) => heard.push(`once ${value}`))
    rejecting.on('change', async () => {
      throw new Error('The listener rejected.')
    })

    assert.deepEqual([
      callListeners(throwing, 'change', [1], FAILURE),
      callListeners(throwing, 'change', [2], FAILURE),
      callListeners(rejecting, 'change', [], FAILURE),
      callListeners(new EventEmitter(), 'change', [], FAILURE),
    ], [true, true, false, false])
    assert.deepEqual(heard, [
      'first 1',
      'throwing',
      'once 1',
      'first 2',
      'throwing',
    ])

    assert.deepEqual([
      callDelegate(() => {
        throw new Error('The change could not be applied.')
      }, FAILURE),
      callDelegate(async () => {
        throw new Error('The change was refused.')
      }, FAILURE),
      callDelegate(() => undefined, FAILURE),
    ], [true, false, false])
    await settle()

    assert.deepEqual(callArguments(error).map(([line]) => String(line).split('\n')[0]), [
      `${FAILURE}: Error: The listener failed.`,
      `${FAILURE}: Error: The listener failed.`,
      `${FAILURE}: Error: The change could not be applied.`,
      `${FAILURE}: Error: The listener rejected.`,
      `${FAILURE}: Error: The change was refused.`,
    ])
  })
})

describe('logDelegateRejection', () => {
  it('reports a rejection through the report it is handed, in place of the console line, and none that settles while its signal reads aborted', async () => {
    const error = mock.method(console, 'error', () => undefined)
    const report = mock.fn<(failure: string, error: unknown) => void>()
    const controller = new AbortController()
    const reason = new Error('The change was refused.')
    const held = deferred()

    logDelegateRejection(Promise.reject(reason), FAILURE, undefined, report)
    logDelegateRejection(held.promise, FAILURE, controller.signal, report)
    controller.abort()
    held.reject(new Error('The change was cut.'))
    await settle()

    assert.deepEqual(callArguments(report), [
      [FAILURE, reason],
    ])
    assert.equal(error.mock.callCount(), 0)
  })
})

describe('renderThrown', () => {
  it('renders a string as itself, an error as its stack and its own properties, an object whose toString throws by its contents, and a value inspect '
    + 'cannot render as a constant text, throwing for none', () => {
    const thrown = Object.assign(new Error('The change could not be applied.'), { code: 'E_APPLY' })
    const unconvertible = {
      toString: (): string => {
        throw new Error('The value cannot be converted.')
      },
    }

    // Inspect reads a set's size through the value itself once the set holds an entry, and this getter's throw escapes inspect with its custom hook off.
    class UnrenderableSet extends Set<number> {
      override get size(): number {
        throw new Error('The set has no size.')
      }
    }

    assert.deepEqual([
      renderThrown('The change could not be applied.'),
      renderThrown(thrown),
      renderThrown(unconvertible),
      renderThrown(new UnrenderableSet([1])),
    ], [
      'The change could not be applied.',
      `${thrown.stack} {\n  code: 'E_APPLY'\n}`,
      '{ toString: [Function: toString] }',
      'a value that could not be rendered',
    ])
  })
})
