import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'

import { callArguments } from './callArguments.js'

describe('callArguments()', () => {
  it('answers the arguments of each call, in the order the calls were made', () => {
    const record = mock.fn((name: string, count?: number) => `${name}: ${count}`)

    record('first', 1)
    record('second')
    record('third', 3)

    assert.deepEqual(callArguments(record), [
      ['first', 1],
      ['second'],
      ['third', 3],
    ])
  })

  it('answers an empty list for a mock never called', () => {
    assert.deepEqual(callArguments(mock.fn()), [])
  })
})
