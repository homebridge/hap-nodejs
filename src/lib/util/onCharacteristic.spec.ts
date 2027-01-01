import type { CharacteristicChange, CharacteristicGetCallback, CharacteristicSetCallback } from '../Characteristic.js'

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { onCharacteristic } from './onCharacteristic.js'

describe('onCharacteristic', () => {
  it('registers a listener of a get, a set and a change, each hearing its event, and removes each alone at its disposal', async () => {
    const characteristic = new Characteristic.Volume()
    const another = mock.fn<(change: CharacteristicChange) => void>()
    const get = mock.fn((callback: CharacteristicGetCallback) => callback(undefined, 40))
    const set = mock.fn((_value: unknown, callback: CharacteristicSetCallback) => callback())
    const change = mock.fn<(change: CharacteristicChange) => void>()

    characteristic.on(CharacteristicEventTypes.CHANGE, another)

    const registrations = [
      onCharacteristic(characteristic, CharacteristicEventTypes.GET, get),
      onCharacteristic(characteristic, CharacteristicEventTypes.SET, set),
      onCharacteristic(characteristic, CharacteristicEventTypes.CHANGE, change),
    ]

    assert.equal(await characteristic.handleGetRequest(), 40)
    await characteristic.handleSetRequest(60)

    assert.equal(get.mock.callCount(), 1)
    assert.equal(set.mock.callCount(), 1)
    assert.equal(set.mock.calls[0].arguments[0], 60)
    assert.deepEqual(callArguments(change).map(([{ newValue }]) => newValue), [40, 60])

    for (const registration of registrations) {
      registration[Symbol.dispose]()
    }

    assert.deepEqual([CharacteristicEventTypes.GET, CharacteristicEventTypes.SET].map(event => characteristic.listenerCount(event)), [0, 0])
    assert.deepEqual(characteristic.listeners(CharacteristicEventTypes.CHANGE).map(listener => listener === another), [true])
  })
})
