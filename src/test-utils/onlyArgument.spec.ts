import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'

import { onlyArgument } from './onlyArgument.js'
import { thrownBy } from './thrownBy.js'

describe('onlyArgument()', () => {
  it('answers the one argument of the one call, the very value the call was handed', () => {
    const record = mock.fn()
    const handed = { name: 'first' }

    record(handed)

    assert.equal(onlyArgument(record), handed)
  })

  it('answers undefined for a call handed undefined', () => {
    const record = mock.fn()

    record(undefined)

    assert.equal(onlyArgument(record), undefined)
  })

  for (const { calls, how } of [
    { calls: [], how: 'never called' },
    {
      calls: [
        ['first'],
        ['first'],
      ],
      how: 'called twice',
    },
    {
      calls: [
        ['first', 'second'],
      ],
      how: 'handed two arguments',
    },
    {
      calls: [
        [],
      ],
      how: 'handed no argument',
    },
  ]) {
    it(`refuses a mock ${how}, with its calls in the error`, () => {
      const record = mock.fn()

      for (const given of calls) {
        record(...given)
      }

      const thrown = thrownBy(() => onlyArgument(record))

      assert.ok(thrown instanceof assert.AssertionError)
      assert.deepEqual(thrown.actual, calls)
    })
  }
})
