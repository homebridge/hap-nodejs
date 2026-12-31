import type { CharacteristicChange, CharacteristicContext } from '../Characteristic.js'

import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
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
  mock.reset()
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
      const later = mock.fn()
      const warnings: unknown[][] = []

      characteristic.on(CharacteristicEventTypes.CHANGE, later)
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (...warning) => warnings.push(warning))

      update(characteristic)

      assert.deepEqual(warnings, [
        [
          CharacteristicWarningType.ERROR_MESSAGE,
          `${SENTENCE}: The listener failed.`,
          thrown.stack,
          false,
        ],
      ])
      assert.equal(characteristic.value, 40)
      assert.equal(later.mock.callCount(), 0)
      assert.equal(changes.length, 1)
      assert.equal(changes[0]?.context, expected)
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

    assert.equal(warnings.length, 1)
    assert.equal(warnings[0]?.[0], CharacteristicWarningType.ERROR_MESSAGE)
    assert.equal(warnings[0]?.[1], `${SENTENCE}: 42`)
    assert.equal(typeof warnings[0]?.[2], 'string')
  })

  it('returns and prints nothing for a characteristic in no service that no one hears', () => {
    const warn = mock.method(console, 'warn', () => undefined)
    const error = mock.method(console, 'error', () => undefined)
    const characteristic = new Characteristic.Brightness()

    characteristic.on(CharacteristicEventTypes.CHANGE, () => {
      throw new Error('The listener failed.')
    })

    guardedUpdate(characteristic, 40)

    assert.equal(characteristic.value, 40)
    assert.equal(warn.mock.callCount(), 0)
    assert.equal(error.mock.callCount(), 0)
  })

  it('prints the warning once under the accessory, service and characteristic for an accessory no one hears', () => {
    const error = mock.method(console, 'error', () => undefined)
    const accessory = new Accessory('Example Accessory', uuid.generate('example-accessory'))
    const characteristic = accessory.addService(Service.Lightbulb, 'Example Light').getCharacteristic(Characteristic.Brightness)

    characteristic.on(CharacteristicEventTypes.CHANGE, () => {
      throw new Error('The listener failed.')
    })

    guardedUpdate(characteristic, 40)

    assert.deepEqual(callArguments(error), [
      [`[Example Accessory@Example Light@Brightness] ${SENTENCE}: The listener failed.`],
    ])
  })

  it('returns and prints nothing for a service on no accessory that no one hears', () => {
    const warn = mock.method(console, 'warn', () => undefined)
    const error = mock.method(console, 'error', () => undefined)
    const { characteristic } = throwingBrightness(new Error('The listener failed.'))

    guardedUpdate(characteristic, 40)

    assert.equal(characteristic.value, 40)
    assert.equal(warn.mock.callCount(), 0)
    assert.equal(error.mock.callCount(), 0)
  })

  it('logs the change listener\'s throw once and returns when the warning\'s listener throws too', () => {
    const error = mock.method(console, 'error', () => undefined)
    const thrown = new Error('The listener failed.')
    const { characteristic } = throwingBrightness(thrown)

    characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, () => {
      throw new Error('The warning listener failed.')
    })

    assert.doesNotThrow(() => guardedUpdate(characteristic, 40))
    assert.equal(characteristic.value, 40)
    assert.deepEqual(callArguments(error), [
      [`A change listener failed and its failure could not be reported: ${thrown.stack}`],
    ])
  })
})
