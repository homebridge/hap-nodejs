import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { describe, it, mock } from 'node:test'

import { onAbort } from './onAbort.js'

describe('onAbort', () => {
  it('runs the handler at once on a signal that has aborted already, adding no listener, and answers a registration whose disposal does nothing', () => {
    const controller = new AbortController()
    const handler = mock.fn()

    controller.abort()

    const registration = onAbort(controller.signal, handler)

    assert.equal(handler.mock.callCount(), 1)
    assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
    assert.equal(Object.isFrozen(registration), true)

    registration[Symbol.dispose]()
    registration[Symbol.dispose]()

    assert.equal(handler.mock.callCount(), 1)
  })

  it('adds one listener on a live signal, which runs the handler once at the abort and holds none after', () => {
    const controller = new AbortController()
    const handler = mock.fn()

    onAbort(controller.signal, handler)

    assert.equal(handler.mock.callCount(), 0)
    assert.deepEqual(getEventListeners(controller.signal, 'abort'), [handler])

    controller.abort()

    assert.equal(handler.mock.callCount(), 1)
    assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
  })

  it('removes the listener at a disposal before the abort, the handler never running, and does nothing at a second disposal', () => {
    const controller = new AbortController()
    const handler = mock.fn()
    const registration = onAbort(controller.signal, handler)

    registration[Symbol.dispose]()

    assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])

    registration[Symbol.dispose]()
    controller.abort()

    assert.equal(handler.mock.callCount(), 0)
    assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
  })
})
