import type { CharacteristicChange, CharacteristicContext } from '../Characteristic.js'

import { afterEach, describe, it } from 'node:test'

import { expect, vi } from 'vitest'

import { Accessory, CharacteristicWarningType } from '../Accessory.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { Service } from '../Service.js'
import { guardedEventNotification, guardedUpdate } from './guardedUpdate.js'
import * as uuid from './uuid.js'

// The sentence a change listener's throw under a guarded update is reported under.
const SENTENCE = 'Unhandled error thrown inside change listener for characteristic'

// A characteristic of a service on no accessory, with a change listener that throws the value given.
function throwingBrightness(thrown: unknown): { characteristic: Characteristic, changes: CharacteristicChange[] } {
  const characteristic = new Service.Lightbulb('Example Light').getCharacteristic(Characteristic.Brightness)
  const changes: CharacteristicChange[] = []

  characteristic.on(CharacteristicEventTypes.CHANGE, (change) => {
    changes.push(change)
    throw thrown
  })

  return { characteristic, changes }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('guardedUpdate and guardedEventNotification', () => {
  const context: CharacteristicContext = { origin: 'example' }

  for (const { name, update, expected } of [
    {
      name: 'guardedUpdate',
      update: (characteristic: Characteristic) => guardedUpdate(characteristic, 40),
      expected: undefined,
    },
    {
      name: 'guardedEventNotification',
      update: (characteristic: Characteristic) => guardedEventNotification(characteristic, 40, context),
      expected: context,
    },
  ]) {
    it(`${name} reports a change listener's throw as the characteristic's warning, stores the value and calls no later listener`, () => {
      const thrown = new Error('The listener failed.')
      const { characteristic, changes } = throwingBrightness(thrown)
      const later = vi.fn()
      const warnings: unknown[][] = []

      characteristic.on(CharacteristicEventTypes.CHANGE, later)
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (...warning) => warnings.push(warning))

      update(characteristic)

      expect(warnings).toEqual([
        [
          CharacteristicWarningType.ERROR_MESSAGE,
          `${SENTENCE}: The listener failed.`,
          thrown.stack,
          false,
        ],
      ])
      expect(characteristic.value).toBe(40)
      expect(later).not.toHaveBeenCalled()
      expect(changes).toHaveLength(1)
      expect(changes[0]?.context).toBe(expected)
    })
  }

  it('reports a thrown value that is no Error by its text, with the stack of the report', () => {
    const characteristic = new Service.Lightbulb('Example Light').getCharacteristic(Characteristic.Brightness)
    const warnings: unknown[][] = []

    characteristic.on(CharacteristicEventTypes.CHANGE, () => {
      // eslint-disable-next-line no-throw-literal -- a plugin throwing something that is not an Error
      throw 42
    })
    characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (...warning) => warnings.push(warning))

    guardedUpdate(characteristic, 40)

    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.[0]).toBe(CharacteristicWarningType.ERROR_MESSAGE)
    expect(warnings[0]?.[1]).toBe(`${SENTENCE}: 42`)
    expect(warnings[0]?.[2]).toBeTypeOf('string')
  })

  it('returns and prints nothing for a characteristic in no service that no one hears', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const characteristic = new Characteristic.Brightness()

    characteristic.on(CharacteristicEventTypes.CHANGE, () => {
      throw new Error('The listener failed.')
    })

    guardedUpdate(characteristic, 40)

    expect(characteristic.value).toBe(40)
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it('prints the warning once under the accessory, service and characteristic for an accessory no one hears', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const accessory = new Accessory('Example Accessory', uuid.generate('example-accessory'))
    const characteristic = accessory.addService(Service.Lightbulb, 'Example Light').getCharacteristic(Characteristic.Brightness)

    characteristic.on(CharacteristicEventTypes.CHANGE, () => {
      throw new Error('The listener failed.')
    })

    guardedUpdate(characteristic, 40)

    expect(error).toHaveBeenCalledExactlyOnceWith(`[Example Accessory@Example Light@Brightness] ${SENTENCE}: The listener failed.`)
  })

  it('returns and prints nothing for a service on no accessory that no one hears', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { characteristic } = throwingBrightness(new Error('The listener failed.'))

    guardedUpdate(characteristic, 40)

    expect(characteristic.value).toBe(40)
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it('logs the change listener\'s throw once and returns when the warning\'s listener throws too', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const thrown = new Error('The listener failed.')
    const { characteristic } = throwingBrightness(thrown)

    characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, () => {
      throw new Error('The warning listener failed.')
    })

    expect(() => guardedUpdate(characteristic, 40)).not.toThrow()
    expect(characteristic.value).toBe(40)
    expect(error).toHaveBeenCalledExactlyOnceWith(`A change listener failed and its failure could not be reported: ${thrown.stack}`)
  })
})
