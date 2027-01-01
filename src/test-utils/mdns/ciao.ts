import { mock } from 'node:test'

// This mock stands in for the ciao library's responder and the services CiaoAdvertiser creates on it. It opens no socket, which keeps an accessory a suite
// publishes over ciao off the network. ServiceEvent and ServiceType are the real library's own, exported from the module that declares them.

class CiaoService {
  on = mock.fn()
  updatePort = mock.fn()
  updateTxt = mock.fn()
  advertise = mock.fn(async () => undefined)
  destroy = mock.fn(async () => undefined)
}

class Responder {
  createService = mock.fn(() => {
    return new CiaoService()
  })

  shutdown = mock.fn(async () => undefined)
}

export { ServiceEvent, ServiceType } from '@homebridge/ciao/lib/CiaoService.js'

export default {
  getResponder: (): Responder => {
    return new Responder()
  },
}
