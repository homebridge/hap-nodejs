import { vi } from 'vitest'

// This mock stands in for the ciao library's responder and the services CiaoAdvertiser creates on it. It opens no socket, which keeps an accessory a suite
// publishes over ciao off the network. ServiceEvent and ServiceType are the real library's own, exported from the module that declares them.

class CiaoService {
  on = vi.fn()
  updatePort = vi.fn()
  updateTxt = vi.fn()
  advertise = vi.fn(async () => undefined)
  destroy = vi.fn(async () => undefined)
}

class Responder {
  createService = vi.fn(() => {
    return new CiaoService()
  })

  shutdown = vi.fn(async () => undefined)
}

export { ServiceEvent, ServiceType } from '@homebridge/ciao/lib/CiaoService.js'

export default {
  getResponder: (): Responder => {
    return new Responder()
  },
}
