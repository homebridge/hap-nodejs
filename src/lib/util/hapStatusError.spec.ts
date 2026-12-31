import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { HAPStatus } from '../HAPServer.js'
import { HapStatusError } from './hapStatusError.js'

describe('HapStatusError', () => {
  it('sets the hap status code correctly', async () => {
    const error = new HapStatusError(HAPStatus.RESOURCE_BUSY)
    assert.deepEqual(error.hapStatus, HAPStatus.RESOURCE_BUSY)
  })

  it('can be subclassed and is named after its class', () => {
    class DeviceOfflineError extends HapStatusError {
      constructor() {
        super(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      }
    }
    const error = new DeviceOfflineError()

    assert.ok(error instanceof DeviceOfflineError)
    assert.ok(error instanceof HapStatusError)
    assert.ok(error instanceof Error)
    assert.deepEqual(new HapStatusError(HAPStatus.RESOURCE_BUSY).name, 'HapStatusError')
  })

  it('reverts to SERVICE_COMMUNICATION_FAILURE if an invalid code is passed in', async () => {
    const error = new HapStatusError(234523323423423 as HAPStatus)
    assert.deepEqual(error.hapStatus, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  })
})
