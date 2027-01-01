import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { deferred, settle } from '../../test-utils/settle.js'
import { CommandQueue } from './commandQueue.js'

// A command that records its start and settles only when its test releases it.
function heldCommand<T>(log: string[], name: string): { command: () => Promise<T>, resolve: (value: T) => void, reject: (reason: Error) => void } {
  const { promise, resolve, reject } = deferred<T>()

  return {
    command: async () => {
      log.push(`${name} started`)
      return promise
    },
    resolve,
    reject,
  }
}

describe('commandQueue', () => {
  it('runs commands in arrival order, one at a time', async () => {
    const queue = new CommandQueue()
    const log: string[] = []
    const first = heldCommand<string>(log, 'first')
    const second = heldCommand<string>(log, 'second')
    const third = heldCommand<string>(log, 'third')

    const results = [
      queue.run(first.command),
      queue.run(second.command),
      queue.run(third.command),
    ]
    await settle()

    assert.deepEqual(log, ['first started'])

    first.resolve('one')
    await settle()

    assert.deepEqual(log, ['first started', 'second started'])

    second.resolve('two')
    third.resolve('three')

    assert.deepEqual(await Promise.all(results), ['one', 'two', 'three'])
    assert.deepEqual(log, ['first started', 'second started', 'third started'])
  })

  it('rejects only the caller whose command rejects and runs the next command', async () => {
    const queue = new CommandQueue()
    const log: string[] = []
    const failing = heldCommand<string>(log, 'failing')
    const next = heldCommand<string>(log, 'next')
    const failure = new Error('The command failed.')

    const failed = queue.run(failing.command)
    const following = queue.run(next.command)

    failing.reject(failure)

    await assert.rejects(failed, (reason: unknown) => reason === failure)
    await settle()

    assert.deepEqual(log, ['failing started', 'next started'])

    next.resolve('ran')

    assert.equal(await following, 'ran')
  })

  it('answers each caller with its own command\'s value', async () => {
    const queue = new CommandQueue()

    const [number, text, object] = await Promise.all([
      queue.run(async () => 1),
      queue.run(async () => 'two'),
      queue.run(async () => ({ three: 3 })),
    ])

    assert.equal(number, 1)
    assert.equal(text, 'two')
    assert.deepEqual(object, { three: 3 })
  })
})
