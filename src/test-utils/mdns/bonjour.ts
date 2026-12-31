import { mock } from 'node:test'

// like the real library, stop() and destroy() report back through their callback

class Advertisement {
  updateTxt = mock.fn()
  stop = mock.fn((callback?: () => void) => {
    this.calls.push('stop')
    setImmediate(() => {
      this.calls.push('stopped')
      callback?.()
    })
  })

  destroy = mock.fn()

  constructor(private readonly calls: string[]) {}
}

class BonjourService {
  // The name of each publish and of each stop of what it published, in the order the calls began, with 'stopped' where a stop reported back that its goodbye is
  // out, which lets a row read that order.
  readonly calls: string[] = []

  publish = mock.fn(() => {
    this.calls.push('publish')
    return new Advertisement(this.calls)
  })

  destroy = mock.fn((callback?: () => void) => {
    setImmediate(() => callback?.())
  })
}

export default (): BonjourService => {
  return new BonjourService()
}
