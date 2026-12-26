import { getEventListeners } from 'node:events'
import { describe, it } from 'node:test'

import { expect, vi } from 'vitest'

import { onAbort } from './onAbort.js'

describe('onAbort', () => {
  it('runs the handler at once on a signal that has aborted already, adding no listener, and answers a registration whose disposal does nothing', () => {
    const controller = new AbortController()
    const handler = vi.fn()

    controller.abort()

    const registration = onAbort(controller.signal, handler)

    expect(handler).toHaveBeenCalledTimes(1)
    expect(getEventListeners(controller.signal, 'abort')).toEqual([])
    expect(Object.isFrozen(registration)).toBe(true)

    registration[Symbol.dispose]()
    registration[Symbol.dispose]()

    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('adds one listener on a live signal, which runs the handler once at the abort and holds none after', () => {
    const controller = new AbortController()
    const handler = vi.fn()

    onAbort(controller.signal, handler)

    expect(handler).not.toHaveBeenCalled()
    expect(getEventListeners(controller.signal, 'abort')).toEqual([handler])

    controller.abort()

    expect(handler).toHaveBeenCalledTimes(1)
    expect(getEventListeners(controller.signal, 'abort')).toEqual([])
  })

  it('removes the listener at a disposal before the abort, the handler never running, and does nothing at a second disposal', () => {
    const controller = new AbortController()
    const handler = vi.fn()
    const registration = onAbort(controller.signal, handler)

    registration[Symbol.dispose]()

    expect(getEventListeners(controller.signal, 'abort')).toEqual([])

    registration[Symbol.dispose]()
    controller.abort()

    expect(handler).not.toHaveBeenCalled()
    expect(getEventListeners(controller.signal, 'abort')).toEqual([])
  })
})
