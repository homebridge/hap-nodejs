import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'

import { once } from './once.js'

describe('#once()', () => {
  it('should call a function once', () => {
    const spy = mock.fn()
    const callback = once(spy)
    callback()

    assert.equal(spy.mock.callCount(), 1)
  })

  it('should throw an error if a function is called more than once', () => {
    const spy = mock.fn()
    const callback = once(spy)
    callback()

    assert.throws(() => {
      callback()
    }, (error: Error) => error.message.includes(' already been called'))
    assert.equal(spy.mock.callCount(), 1)
  })
})
