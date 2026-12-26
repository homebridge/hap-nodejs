import type { CharacteristicChange, CharacteristicGetCallback, CharacteristicSetCallback } from '../Characteristic.js'

import { describe, it } from 'node:test'

import { expect, vi } from 'vitest'

import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { onCharacteristic } from './onCharacteristic.js'

describe('onCharacteristic', () => {
  it('registers a listener of a get, a set and a change, each hearing its event, and removes each alone at its disposal', async () => {
    const characteristic = new Characteristic.Volume()
    const another = vi.fn<(change: CharacteristicChange) => void>()
    const get = vi.fn((callback: CharacteristicGetCallback) => callback(undefined, 40))
    const set = vi.fn((_value: unknown, callback: CharacteristicSetCallback) => callback())
    const change = vi.fn<(change: CharacteristicChange) => void>()

    characteristic.on(CharacteristicEventTypes.CHANGE, another)

    const registrations = [
      onCharacteristic(characteristic, CharacteristicEventTypes.GET, get),
      onCharacteristic(characteristic, CharacteristicEventTypes.SET, set),
      onCharacteristic(characteristic, CharacteristicEventTypes.CHANGE, change),
    ]

    await expect(characteristic.handleGetRequest()).resolves.toBe(40)
    await characteristic.handleSetRequest(60)

    expect(get).toHaveBeenCalledOnce()
    expect(set).toHaveBeenCalledOnce()
    expect(set.mock.calls[0][0]).toBe(60)
    expect(change.mock.calls.map(([{ newValue }]) => newValue)).toEqual([40, 60])

    for (const registration of registrations) {
      registration[Symbol.dispose]()
    }

    expect([CharacteristicEventTypes.GET, CharacteristicEventTypes.SET].map(event => characteristic.listenerCount(event))).toEqual([0, 0])
    expect(characteristic.listeners(CharacteristicEventTypes.CHANGE)).toEqual([another])
  })
})
