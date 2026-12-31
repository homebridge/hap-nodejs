import type {
  CharacteristicChange,
  CharacteristicGetCallback,
  CharacteristicProps,
  CharacteristicSetCallback,
  SerializedCharacteristic,
} from './Characteristic.js'
import type { HAPConnection } from './util/eventedhttp.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { beforeEach, describe, it, mock } from 'node:test'
import util, { isDeepStrictEqual } from 'node:util'

import { callArguments } from '../test-utils/callArguments.js'
import { buildEmitterConnection } from '../test-utils/connectionFixtures.js'
import { waitFor } from '../test-utils/runner/waitFor.js'
import { CharacteristicWarningType } from './Accessory.js'
import {
  Access,
  Characteristic,
  CharacteristicEventTypes,
  describePerms,
  Formats,
  isValidPerms,
  Perms,
  Units,
} from './Characteristic.js'
import { SelectedRTPStreamConfiguration } from './definitions/index.js'
import { HAPStatus } from './HAPServer.js'
import { HAPConnectionEvent } from './util/eventedhttp.js'
import { HapStatusError } from './util/hapStatusError.js'
import * as uuid from './util/uuid.js'

// The private methods the rows mock on a characteristic, which the class's own type lets no mock name.
interface PrivateMethods {
  characteristicWarning: Characteristic['characteristicWarning']
  validateClientSuppliedValue: Characteristic['validateClientSuppliedValue']
}

function createCharacteristic(type: Formats, customUUID?: string): Characteristic {
  return new Characteristic('Test', customUUID || uuid.generate('Foo'), {
    format: type,
    perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
  })
}

function createCharacteristicWithProps(props: CharacteristicProps, customUUID?: string): Characteristic {
  return new Characteristic('Test', customUUID || uuid.generate('Foo'), props)
}

describe('isValidPerms', () => {
  it('accepts an array in which every entry is a permission', () => {
    assert.equal(isValidPerms([Perms.PAIRED_READ]), true)
    assert.equal(isValidPerms([
      Perms.PAIRED_READ,
      Perms.PAIRED_WRITE,
      Perms.NOTIFY,
      Perms.ADDITIONAL_AUTHORIZATION,
      Perms.TIMED_WRITE,
      Perms.HIDDEN,
      Perms.WRITE_RESPONSE,
    ]), true)
    // the EVENTS alias shares NOTIFY's wire value and is accepted through it
    assert.equal(isValidPerms([Perms.EVENTS]), true)
  })

  for (const { label, value } of [
    { label: 'an empty array', value: [] },
    { label: 'a bare string', value: 'pr' },
    { label: 'null', value: null },
    { label: 'undefined', value: undefined },
    {
      label: 'an array containing null',
      value: [null, Perms.NOTIFY],
    },
    {
      label: 'an array containing an unknown string',
      value: ['READ', Perms.NOTIFY],
    },
    {
      label: 'a nested array',
      value: [
        [Perms.PAIRED_READ],
      ],
    },
  ]) {
    it(`rejects ${label}`, () => {
      assert.equal(isValidPerms(value), false)
    })
  }

  it('rejects a sparse array, whose holes would serialize to null', () => {
    const sparse: (Perms | undefined)[] = [Perms.PAIRED_READ, Perms.NOTIFY]

    delete sparse[0]

    assert.equal(isValidPerms(sparse), false)
  })
})

describe('describePerms', () => {
  it('renders any value without throwing', () => {
    assert.equal(describePerms([Perms.PAIRED_READ, null]), '["pr",null]')
    assert.equal(describePerms(undefined), 'undefined')

    const cyclic: unknown[] = [Perms.NOTIFY]
    cyclic.push(cyclic)

    assert.equal(typeof describePerms(cyclic), 'string')
    assert.equal(typeof describePerms([1n]), 'string')
  })
})

describe('Characteristic', () => {
  describe('#setProps()', () => {
    it('should overwrite existing properties', () => {
      const characteristic = createCharacteristic(Formats.BOOL)

      const NEW_PROPS = {
        format: Formats.STRING,
        perms: [Perms.NOTIFY],
      }
      characteristic.setProps(NEW_PROPS)

      assert.deepEqual(characteristic.props, NEW_PROPS)
    })

    for (const { perms } of [
      {
        perms: [undefined, Perms.NOTIFY],
      },
      {
        perms: [null, Perms.NOTIFY],
      },
      {
        perms: [
          [Perms.PAIRED_READ],
          Perms.NOTIFY,
        ],
      },
      {
        perms: ['invalid', Perms.NOTIFY],
      },
      { perms: [] },
      { perms: 'pr' },
    ]) {
      // The title states a text as it is and an array with its brackets and quotes, which a template alone would drop.
      it(`should warn about invalid permissions ${util.format(perms)} and keep them`, () => {
        const characteristic = createCharacteristic(Formats.BOOL)
        const warnings: { type: CharacteristicWarningType, message: string }[] = []
        characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (type, message) => {
          warnings.push({ type, message })
        })

        characteristic.setProps({
          perms: perms as unknown as Perms[],
        })

        assert.equal(warnings.length, 1)
        assert.deepEqual(warnings[0].type, CharacteristicWarningType.ERROR_MESSAGE)
        assert.match(warnings[0].message, /contains invalid permissions/)
        // An array the plugin declared is what the model carries, which is what the serving boundary quarantines the accessory over. A non-array
        // becomes an empty array instead, because everything downstream indexes and iterates this - see the test below.
        assert.deepEqual(characteristic.props.perms, Array.isArray(perms)
          ? perms
          : [])
      })
    }

    it('substitutes an empty array for a non-array permissions value, so the array consumers stay safe', () => {
      const consoleWarnSpy = mock.method(console, 'warn', () => {})
      const characteristic = createCharacteristic(Formats.BOOL)

      // A bare string is the dangerous shape: String.prototype.includes substring-matches, so `props.perms.includes(Perms.PAIRED_READ)`
      // would answer true and silently grant read access.
      characteristic.setProps({ perms: Perms.PAIRED_READ as unknown as Perms[] })

      assert.equal(Array.isArray(characteristic.props.perms), true)
      assert.equal(characteristic.props.perms.includes(Perms.PAIRED_READ), false)
      // An empty array is still invalid, so the serving boundary quarantines the accessory rather than serving it with no permissions.
      assert.equal(isValidPerms(characteristic.props.perms), false)
      assert.doesNotThrow(() => characteristic.setupAdditionalAuthorization(() => true))

      consoleWarnSpy.mock.restore()
    })

    // Characterisation, not a regression test: the set lookup already rejected these, and the explicit `typeof` check in isValidPerms exists so
    // VALID_PERMS can be typed ReadonlySet<string> without casting the unknown entry back to a string.
    it('rejects a permissions entry that is not a string at all', () => {
      assert.equal(isValidPerms([Perms.NOTIFY, 1]), false)
      assert.equal(isValidPerms([
        Perms.NOTIFY,
        {
          toString: () => Perms.NOTIFY,
        },
      ]), false)
    })

    it('warns through the console when nothing is subscribed to the characteristic', () => {
      const consoleWarnSpy = mock.method(console, 'warn', () => {})
      const characteristic = createCharacteristic(Formats.BOOL)

      characteristic.setProps({
        perms: [null, Perms.NOTIFY] as unknown as Perms[],
      })

      assert.equal(consoleWarnSpy.mock.callCount(), 1)
      assert.match(consoleWarnSpy.mock.calls[0].arguments[0], /^HAP-NodeJS WARNING: \[Test \(.*\)\] characteristic contains invalid permissions/)
      // Nothing else will report this warning, and a characteristic with no service carries no accessory or service name, so the stack that the
      // event subscribers would have received has to reach the console too - it is the only thing that points at the line responsible.
      assert.match(consoleWarnSpy.mock.calls[0].arguments[0], /\nThrown at: (?:[^\n]*\n\S)*[^\n]*\n\s+(?:\S(?:[^\n]*\n\S)*[^\n]*\n\s+)*at /)
      assert.deepEqual(characteristic.props.perms, [null, Perms.NOTIFY])

      consoleWarnSpy.mock.restore()
    })

    it('keeps a characteristic\'s own value out of the console when nothing is subscribed', () => {
      const consoleWarnSpy = mock.method(console, 'warn', () => {})
      const consoleErrorSpy = mock.method(console, 'error', () => {})
      // A value warning quotes the value that was rejected, and on something like PasswordSetting that value is the secret itself. The console
      // fallback exists for a malformed *declaration*, which never carries one, so a value warning on an unheard characteristic still goes nowhere.
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        maxLen: 4,
      })

      characteristic.updateValue('hunter2-the-actual-password')

      for (const spy of [consoleWarnSpy, consoleErrorSpy]) {
        for (const call of callArguments(spy)) {
          assert.ok(!String(call[0]).includes('hunter2-the-actual-password'))
        }
      }
      assert.equal(consoleWarnSpy.mock.callCount(), 0)
      assert.equal(consoleErrorSpy.mock.callCount(), 0)

      consoleWarnSpy.mock.restore()
      consoleErrorSpy.mock.restore()
    })

    it('warns about permissions whose diagnostic cannot be JSON-serialized', () => {
      const consoleWarnSpy = mock.method(console, 'warn', () => {})
      const characteristic = createCharacteristic(Formats.BOOL)
      const cyclic: unknown[] = [Perms.NOTIFY]
      cyclic.push(cyclic)

      characteristic.setProps({ perms: cyclic as Perms[] })
      characteristic.setProps({
        perms: [1n] as unknown as Perms[],
      })

      assert.equal(consoleWarnSpy.mock.callCount(), 2)
      for (const call of callArguments(consoleWarnSpy)) {
        assert.equal(typeof call[0], 'string')
        assert.match(call[0], /contains invalid permissions/)
      }
      assert.deepEqual(characteristic.props.perms, [1n])

      consoleWarnSpy.mock.restore()
    })

    it('should fail when setting invalid value range', () => {
      const characteristic = createCharacteristic(Formats.INT)

      const setProps = (min: number, max: number) => characteristic.setProps({
        minValue: min,
        maxValue: max,
      })

      assert.throws(() => setProps(-256, -512), Error)
      assert.throws(() => setProps(0, -3), Error)
      assert.throws(() => setProps(6, 0), Error)
      assert.throws(() => setProps(678, 234), Error)

      // should allow setting equal values
      setProps(0, 0)
      setProps(3, 3)
    })

    it('should reject update to minValue and maxValue when they are out of range for format type', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.UINT8,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ],
        minValue: 0,
        maxValue: 255,
      })

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      warningMock.mock.resetCalls()
      characteristic.setProps({
        minValue: 700,
        maxValue: 1000,
      })

      assert.deepEqual(characteristic.props.minValue, 0) // min for UINT8
      assert.deepEqual(characteristic.props.maxValue, 255) // max for UINT8
      assert.equal(warningMock.mock.callCount(), 2)

      warningMock.mock.resetCalls()
      characteristic.setProps({
        minValue: -1000,
        maxValue: -500,
      })

      assert.deepEqual(characteristic.props.minValue, 0) // min for UINT8
      assert.deepEqual(characteristic.props.maxValue, 255) // max for UINT8
      assert.equal(warningMock.mock.callCount(), 2)

      warningMock.mock.resetCalls()
      characteristic.setProps({
        minValue: 10,
        maxValue: 1000,
      })

      assert.deepEqual(characteristic.props.minValue, 10)
      assert.deepEqual(characteristic.props.maxValue, 255) // max for UINT8
      assert.equal(warningMock.mock.callCount(), 1)
    })

    it('should reject update to minValue and maxValue when minValue is greater than maxValue', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ],
      })

      assert.throws(() => {
        characteristic.setProps({
          minValue: 1000,
          maxValue: 500,
        })
      })

      assert.equal(characteristic.props.minValue, undefined)
      assert.equal(characteristic.props.maxValue, undefined)
    })

    it('should accept update to minValue and maxValue when they are in range for format type', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ],
        minValue: 0,
        maxValue: 255,
      })

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      warningMock.mock.resetCalls()
      characteristic.setProps({
        minValue: 10,
        maxValue: 240,
      })

      assert.deepEqual(characteristic.props.minValue, 10)
      assert.deepEqual(characteristic.props.maxValue, 240)
      assert.equal(warningMock.mock.callCount(), 0)

      warningMock.mock.resetCalls()
      characteristic.setProps({
        minValue: -2147483648,
        maxValue: 2147483647,
      })

      assert.deepEqual(characteristic.props.minValue, -2147483648)
      assert.deepEqual(characteristic.props.maxValue, 2147483647)
      assert.equal(warningMock.mock.callCount(), 0)
    })

    it('should reject non-finite numbers for minValue and maxValue for numeric characteristics', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ],
      })

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      warningMock.mock.resetCalls()
      characteristic.setProps({
        minValue: Number.NEGATIVE_INFINITY,
      })

      assert.deepEqual(characteristic.props.minValue, undefined)
      assert.equal(warningMock.mock.callCount(), 1)
      assert.ok(callArguments(warningMock).some(([message, type, ...rest]) => message.includes('Property \'minValue\' must be a finite number')
        && type !== undefined && type !== null && rest.length === 0))

      warningMock.mock.resetCalls()
      characteristic.setProps({
        maxValue: Number.POSITIVE_INFINITY,
      })

      assert.deepEqual(characteristic.props.maxValue, undefined)
      assert.equal(warningMock.mock.callCount(), 1)
      assert.ok(callArguments(warningMock).some(([message, type, ...rest]) => message.includes('Property \'maxValue\' must be a finite number')
        && type !== undefined && type !== null && rest.length === 0))
    })

    it('should reject NaN numbers for minValue and maxValue for numeric characteristics', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ],
      })

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      warningMock.mock.resetCalls()
      characteristic.setProps({
        minValue: NaN,
      })

      assert.deepEqual(characteristic.props.minValue, undefined)
      assert.equal(warningMock.mock.callCount(), 1)
      assert.ok(callArguments(warningMock).some(([message, type, ...rest]) => message.includes('Property \'minValue\' must be a finite number')
        && type !== undefined && type !== null && rest.length === 0))

      warningMock.mock.resetCalls()
      characteristic.setProps({
        maxValue: NaN,
      })

      assert.deepEqual(characteristic.props.maxValue, undefined)
      assert.equal(warningMock.mock.callCount(), 1)
      assert.ok(callArguments(warningMock).some(([message, type, ...rest]) => message.includes('Property \'maxValue\' must be a finite number')
        && type !== undefined && type !== null && rest.length === 0))
    })

    for (const format of [
      Formats.INT,
      Formats.FLOAT,
      Formats.UINT8,
      Formats.UINT16,
      Formats.UINT32,
      Formats.UINT64,
    ]) {
      it('numeric values of format %p should be corrected on setProps call with min/max restrictions', () => {
        const characteristic = createCharacteristicWithProps({
          format,
          perms: [Perms.NOTIFY, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        })

        const changedMock = mock.fn()
        characteristic.on(CharacteristicEventTypes.CHANGE, changedMock)
        const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

        const assertNoChange = () => {
          assert.equal(changedMock.mock.callCount(), 0)
          assert.equal(warningMock.mock.callCount(), 0)
        }

        const assertChange = () => {
          assert.equal(changedMock.mock.callCount(), 1)
          assert.equal(warningMock.mock.callCount(), 1)
          assert.ok(callArguments(warningMock).some(([message, type, ...rest]) => message !== undefined && message !== null
            && type === CharacteristicWarningType.DEBUG_MESSAGE && rest.length === 0))
        }

        const reset = () => {
          changedMock.mock.resetCalls()
          warningMock.mock.resetCalls()
        }

        reset()

        characteristic.setProps({
          minValue: 0,
          maxValue: 100,
        })

        // a value of null must not be corrected!
        assertNoChange()

        characteristic.setValue(0)

        reset()
        characteristic.setProps({
          minValue: 10,
          maxValue: 100,
        })

        // value should be corrected to 10. If changing the min/max value bounds, users should change the value first!
        assertChange()
        assert.deepEqual(characteristic.value, 10)

        reset()
        characteristic.setProps({
          minValue: null,
          maxValue: null,
        })

        // unsetting min/max value restriction must not make a difference
        assertNoChange()

        reset()
        characteristic.setProps({
          validValueRanges: [20, 100],
        })

        // value should be corrected to 20
        assertChange()
        assert.deepEqual(characteristic.value, 20)

        reset()
        characteristic.setProps({
          validValueRanges: null,
        })

        // unsetting min/max value restriction must not make a difference
        assertNoChange()

        reset()
        characteristic.setProps({
          validValues: [1, 2, 3],
        })

        // value should be corrected to the first valid value
        assertChange()
        assert.equal(characteristic.value, 1)
      })
    }

    it('string values should be corrected on setProps call with length restrictions', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const changedMock = mock.fn()
      characteristic.on(CharacteristicEventTypes.CHANGE, changedMock)
      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      const assertNoChange = () => {
        assert.equal(changedMock.mock.callCount(), 0)
        assert.equal(warningMock.mock.callCount(), 0)
      }

      const assertChange = () => {
        assert.equal(changedMock.mock.callCount(), 1)
        assert.equal(warningMock.mock.callCount(), 1)
        assert.ok(callArguments(warningMock).some(([message, type, ...rest]) => message !== undefined && message !== null
          && type === CharacteristicWarningType.DEBUG_MESSAGE && rest.length === 0))
      }

      const reset = () => {
        changedMock.mock.resetCalls()
        warningMock.mock.resetCalls()
      }

      reset()
      characteristic.setProps({
        maxLen: 256,
      })

      assertNoChange()
      assert.equal(characteristic.value, null)

      characteristic.setValue('Hello World')

      reset()
      characteristic.setProps({
        maxLen: 5,
      })

      assertChange()
      assert.equal(characteristic.value, 'Hello') // TODO string length cutting should happen on read only?

      reset()
      characteristic.setProps({
        maxLen: null,
      })

      assertNoChange()
    })

    it('should not cut an over-long string in the middle of an emoji', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ],
        maxLen: 5,
      })
      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning', () => {})

      // the emoji takes two UTF-16 code units, the 5th and the 6th: half of it would be an invalid character
      characteristic.updateValue('Hall🔥 light')
      assert.equal(characteristic.value, 'Hall')
      assert.equal(warningMock.mock.callCount(), 1)

      // a cut between two characters stays where it is
      characteristic.updateValue('Hello🔥')
      assert.equal(characteristic.value, 'Hello')
    })

    it('setProps call should not remove error state', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const changedMock = mock.fn()
      characteristic.on(CharacteristicEventTypes.CHANGE, changedMock)
      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      characteristic.setValue('Hello World')
      characteristic.updateValue(new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE))

      changedMock.mock.resetCalls()
      warningMock.mock.resetCalls()

      characteristic.setProps({
        maxLen: 5,
      })

      assert.equal(changedMock.mock.callCount(), 0)
      assert.equal(warningMock.mock.callCount(), 0)
      assert.deepEqual(characteristic.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    })

    it('setProps should not try to correct value if impossible', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const changedMock = mock.fn()
      characteristic.on(CharacteristicEventTypes.CHANGE, changedMock)
      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      characteristic.setValue('Hello World')

      changedMock.mock.resetCalls()
      warningMock.mock.resetCalls()

      characteristic.setProps({
        format: Formats.INT,
      })

      assert.equal(changedMock.mock.callCount(), 0)
      assert.equal(warningMock.mock.callCount(), 0)
      assert.deepEqual(characteristic.value, 'Hello World')
      // when changing the format, users must change the value after changing setProps!
    })

    it('setProps must not emit a change event for event-type characteristics: ProgrammableSwitchEvent', () => {
      const switchEvent = new Characteristic.ProgrammableSwitchEvent()

      const changedMock = mock.fn()
      switchEvent.on(CharacteristicEventTypes.CHANGE, changedMock)
      const warningMock = mock.method(switchEvent as unknown as PrivateMethods, 'characteristicWarning')

      switchEvent.updateValue(Characteristic.ProgrammableSwitchEvent.DOUBLE_PRESS)
      changedMock.mock.resetCalls()
      warningMock.mock.resetCalls()

      switchEvent.setProps({
        validValues: [0, 2],
      })

      assert.equal(changedMock.mock.callCount(), 0)
      assert.equal(warningMock.mock.callCount(), 0)
      assert.deepEqual(switchEvent.value, 1)
    })

    it('setProps must not emit a change event for event-type characteristics: ButtonEvent', () => {
      const buttonEvent = new Characteristic.ButtonEvent()

      const changedMock = mock.fn()
      buttonEvent.on(CharacteristicEventTypes.CHANGE, changedMock)
      const warningMock = mock.method(buttonEvent as unknown as PrivateMethods, 'characteristicWarning')

      buttonEvent.updateValue('0000') // some empty tlv
      changedMock.mock.resetCalls()
      warningMock.mock.resetCalls()

      // we actually don't modify anything
      buttonEvent.setProps({
      })

      assert.equal(changedMock.mock.callCount(), 0)
      assert.equal(warningMock.mock.callCount(), 0)
      assert.deepEqual(buttonEvent.value, '0000')
    })
  })

  // Nothing refuses such a write at runtime, where a plugin written in JavaScript, or built against an earlier version of HAP-NodeJS, makes it.
  describe('a direct write to the properties, which the types refuse', () => {
    it('lands where it assigns a property', () => {
      const characteristic = createCharacteristic(Formats.INT)

      // @ts-expect-error: the property is read-only
      characteristic.props.minStep = 5

      assert.equal(characteristic.props.minStep, 5)
    })

    it('lands where it changes a list', () => {
      const characteristic = createCharacteristic(Formats.INT)

      // @ts-expect-error: the list is read-only
      characteristic.props.perms.push(Perms.NOTIFY)

      assert.deepEqual(characteristic.props.perms, [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY])
    })

    it('lands where it assigns a list', () => {
      const characteristic = createCharacteristic(Formats.INT)

      // @ts-expect-error: the property is read-only
      characteristic.props.perms = [Perms.NOTIFY]

      assert.deepEqual(characteristic.props.perms, [Perms.NOTIFY])
    })
  })

  describe('#setupAdditionalAuthorization()', () => {
    // Each warning a characteristic gives: its type, its message and whether it is a declaration's.
    function warningsOf(characteristic: Characteristic): unknown[][] {
      const warnings: unknown[][] = []
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (type, message, _stack, declaration) => {
        warnings.push([type, message, declaration])
      })

      return warnings
    }

    for (const { perms, described } of [
      { perms: 'pr', described: '"pr"' },
      { perms: 'aa', described: '"aa"' },
      { perms: undefined, described: 'undefined' },
    ]) {
      it(`reports ${described} assigned to the permissions once as a declaration, sets up the handler and leaves an empty array`, () => {
        const characteristic = createCharacteristic(Formats.BOOL)
        const warnings = warningsOf(characteristic)
        const handler = mock.fn(() => true)
        ;(characteristic.props as { perms: unknown }).perms = perms

        characteristic.setupAdditionalAuthorization(handler)

        assert.deepEqual(warnings, [
          [CharacteristicWarningType.ERROR_MESSAGE, `characteristic contains invalid permissions: ${described}`, true],
        ])
        assert.equal(characteristic.additionalAuthorizationHandler, handler)
        assert.deepEqual(characteristic.props.perms, [])
      })
    }

    for (const { label, declare, left } of [
      {
        label: 'the empty array setProps leaves',
        declare: (characteristic: Characteristic) => characteristic.setProps({ perms: 'pr' as unknown as Perms[] }),
        left: [],
      },
      {
        label: 'the empty array an earlier call leaves',
        declare: (characteristic: Characteristic) => {
          (characteristic.props as { perms: unknown }).perms = 'pr'
          characteristic.setupAdditionalAuthorization(() => true)
        },
        left: [],
      },
      {
        label: 'a declared empty array',
        declare: (characteristic: Characteristic) => characteristic.setProps({ perms: [] }),
        left: [],
      },
      {
        label: 'an array HomeKit rejects',
        declare: (characteristic: Characteristic) => characteristic.setProps({
          perms: [null, Perms.NOTIFY] as unknown as Perms[],
        }),
        left: [null, Perms.NOTIFY],
      },
    ]) {
      it(`adds nothing to ${label}, reports it and sets up the handler`, () => {
        const characteristic = createCharacteristic(Formats.BOOL)
        const warnings = warningsOf(characteristic)
        const handler = mock.fn(() => true)
        declare(characteristic)
        warnings.length = 0

        characteristic.setupAdditionalAuthorization(handler)

        assert.equal(characteristic.additionalAuthorizationHandler, handler)
        assert.deepEqual(characteristic.props.perms, left)
        assert.deepEqual(warnings, [
          [CharacteristicWarningType.ERROR_MESSAGE, `characteristic contains invalid permissions: ${JSON.stringify(left)}`, true],
        ])
      })
    }

    it('adds the permission once to valid permissions and reports nothing', () => {
      const characteristic = createCharacteristic(Formats.BOOL)
      const warnings = warningsOf(characteristic)

      characteristic.setupAdditionalAuthorization(() => true)
      characteristic.setupAdditionalAuthorization(() => true)

      assert.deepEqual(characteristic.props.perms, [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.ADDITIONAL_AUTHORIZATION])
      assert.deepEqual(warnings, [])
    })

    it('adds nothing to declared permissions which hold the permission', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.BOOL,
        perms: [Perms.PAIRED_WRITE, Perms.ADDITIONAL_AUTHORIZATION],
      })

      characteristic.setupAdditionalAuthorization(() => true)

      assert.deepEqual(characteristic.props.perms, [Perms.PAIRED_WRITE, Perms.ADDITIONAL_AUTHORIZATION])
    })

    it('leaves the list a characteristic was given, and another characteristic given the same one, without the permission', () => {
      const perms = [Perms.PAIRED_READ, Perms.PAIRED_WRITE]
      const characteristic = createCharacteristicWithProps({ format: Formats.BOOL, perms })
      const other = createCharacteristicWithProps({ format: Formats.BOOL, perms })

      characteristic.setupAdditionalAuthorization(() => true)

      assert.deepEqual(characteristic.props.perms, [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.ADDITIONAL_AUTHORIZATION])
      assert.deepEqual(other.props.perms, [Perms.PAIRED_READ, Perms.PAIRED_WRITE])
      assert.deepEqual(perms, [Perms.PAIRED_READ, Perms.PAIRED_WRITE])
    })

    it('adds the permission where the list the characteristic was given is frozen, and sets up the handler', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.BOOL,
        perms: Object.freeze([Perms.PAIRED_READ, Perms.PAIRED_WRITE]),
      })
      const handler = mock.fn(() => true)

      characteristic.setupAdditionalAuthorization(handler)

      assert.deepEqual(characteristic.props.perms, [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.ADDITIONAL_AUTHORIZATION])
      assert.equal(characteristic.additionalAuthorizationHandler, handler)
    })
  })

  describe('validValuesIterator', () => {
    it ('should iterate over min/max value definition', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.PAIRED_READ],
        minValue: 2,
        maxValue: 5,
      })

      const result = Array.from(characteristic.validValuesIterator())
      assert.deepEqual(result, [2, 3, 4, 5])
    })

    it ('should iterate over min/max value definition with minStep defined', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.PAIRED_READ],
        minValue: 2,
        maxValue: 10,
        minStep: 2, // can't really test with .x precision as of floating point precision
      })

      const result = Array.from(characteristic.validValuesIterator())
      assert.deepEqual(result, [2, 4, 6, 8, 10])
    })

    it('should iterate over a decimal minStep and end exactly on the maximum', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.PAIRED_READ],
        minValue: 0,
        maxValue: 1,
        minStep: 0.1,
      })

      const result = Array.from(characteristic.validValuesIterator())
      assert.deepEqual(result, [
        0,
        0.1,
        0.2,
        0.3,
        0.4,
        0.5,
        0.6,
        0.7,
        0.8,
        0.9,
        1,
      ])
    })

    for (const minStep of [0, -1, Number.NaN]) {
      it(`should come to an end when the props carry a minStep of ${minStep}`, () => {
        const characteristic = createCharacteristicWithProps({
          format: Formats.FLOAT,
          perms: [Perms.PAIRED_READ],
          minValue: 0,
          maxValue: 3,
          minStep,
        })

        const result: number[] = []
        for (const value of characteristic.validValuesIterator()) {
          result.push(value)
          if (result.length > 10) {
            break // it never ended before
          }
        }
        assert.deepEqual(result, [0, 1, 2, 3])
      })
    }

    for (const minStep of [0, -1, Number.NaN, '2']) {
      it(`should warn about and ignore a minStep of ${JSON.stringify(minStep)} in setProps`, () => {
        const characteristic = createCharacteristicWithProps({
          format: Formats.FLOAT,
          perms: [Perms.PAIRED_READ],
          minValue: 0,
          maxValue: 3,
          minStep: 0.5,
        })
        const warning = mock.fn()
        characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

        characteristic.setProps({ minStep: minStep as number })

        assert.equal(characteristic.props.minStep, 0.5)
        assert.equal(warning.mock.callCount(), 1)
        assert.ok(warning.mock.calls[0].arguments[1].includes('`minStep` must be a number above 0'))
      })
    }

    for (const minStep of [0.5, 1.5]) {
      it(`should warn about and not publish a minStep of ${minStep} for an integer format`, () => {
        const characteristic = createCharacteristicWithProps({
          format: Formats.UINT8,
          perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
          minValue: 0,
          maxValue: 100,
        })
        const warning = mock.fn()
        characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

        characteristic.setProps({ minStep })

        // a published step of 0.5 lets the Home app write 21.5, which the integer format refuses
        assert.equal(characteristic.props.minStep, undefined)
        assert.equal(warning.mock.callCount(), 1)
        assert.ok(warning.mock.calls[0].arguments[1].includes('must be a whole number'))
      })
    }

    it ('should iterate over validValues array definition', () => {
      const validValues = [1, 3, 4, 5, 8]
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.PAIRED_READ],
        validValues,
      })

      const result = Array.from(characteristic.validValuesIterator())
      assert.deepEqual(result, validValues)
    })

    it ('should iterate over validValueRanges definition', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.PAIRED_READ],
        validValueRanges: [2, 5],
      })

      const result = Array.from(characteristic.validValuesIterator())
      assert.deepEqual(result, [2, 3, 4, 5])
    })

    it('should iterate over UINT8 definition', () => {
      const characteristic = createCharacteristic(Formats.UINT8)

      const result = Array.from(characteristic.validValuesIterator())
      assert.deepEqual(result, Array.from(new Uint8Array(256).map((_value, i) => i)))
    })

    // we could do the same for UINT16, UINT32 and UINT64 but i think thats kind of pointless and takes to long
  })

  describe('#subscribe()', () => {
    it('correctly adds a single subscription', () => {
      const characteristic = createCharacteristic(Formats.BOOL)
      const subscribeSpy = mock.fn()
      characteristic.on(CharacteristicEventTypes.SUBSCRIBE, subscribeSpy)
      characteristic.subscribe()

      assert.equal(subscribeSpy.mock.callCount(), 1)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.subscriptions, 1)
    })

    it('correctly adds multiple subscriptions', () => {
      const characteristic = createCharacteristic(Formats.BOOL)
      const subscribeSpy = mock.fn()
      characteristic.on(CharacteristicEventTypes.SUBSCRIBE, subscribeSpy)
      characteristic.subscribe()
      characteristic.subscribe()
      characteristic.subscribe()

      assert.equal(subscribeSpy.mock.callCount(), 1)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.subscriptions, 3)
    })
  })

  describe('#unsubscribe()', () => {
    it('correctly removes a single subscription', () => {
      const characteristic = createCharacteristic(Formats.BOOL)
      const subscribeSpy = mock.fn()
      const unsubscribeSpy = mock.fn()
      characteristic.on(CharacteristicEventTypes.SUBSCRIBE, subscribeSpy)
      characteristic.on(CharacteristicEventTypes.UNSUBSCRIBE, unsubscribeSpy)
      characteristic.subscribe()
      characteristic.unsubscribe()

      assert.equal(subscribeSpy.mock.callCount(), 1)
      assert.equal(unsubscribeSpy.mock.callCount(), 1)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.subscriptions, 0)
    })

    it('correctly removes multiple subscriptions', () => {
      const characteristic = createCharacteristic(Formats.BOOL)
      const subscribeSpy = mock.fn()
      const unsubscribeSpy = mock.fn()
      characteristic.on(CharacteristicEventTypes.SUBSCRIBE, subscribeSpy)
      characteristic.on(CharacteristicEventTypes.UNSUBSCRIBE, unsubscribeSpy)
      characteristic.subscribe()
      characteristic.subscribe()
      characteristic.subscribe()
      characteristic.unsubscribe()
      characteristic.unsubscribe()
      characteristic.unsubscribe()

      assert.equal(subscribeSpy.mock.callCount(), 1)
      assert.equal(unsubscribeSpy.mock.callCount(), 1)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.subscriptions, 0)
    })
  })

  describe('#handleGetRequest()', () => {
    it('should handle special event only characteristics', () => new Promise<void>((callback) => {
      const characteristic = createCharacteristic(Formats.BOOL, Characteristic.ProgrammableSwitchEvent.UUID)

      characteristic.handleGetRequest().then(() => {
        assert.deepEqual(characteristic.statusCode, HAPStatus.SUCCESS)
        assert.deepEqual(characteristic.value, null)
        callback()
      })
    }))

    it('should return cached values if no listeners are registered', () => new Promise<void>((callback) => {
      const characteristic = createCharacteristic(Formats.BOOL)

      characteristic.handleGetRequest().then(() => {
        assert.deepEqual(characteristic.statusCode, HAPStatus.SUCCESS)
        assert.deepEqual(characteristic.value, null)
        callback()
      })
    }))
  })

  describe('#validateClientSuppliedValue()', () => {
    it('rejects undefined values from client', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.UINT8,
        maxValue: 1,
        minValue: 0,
        minStep: 1,
        perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

      // set initial known good value
      characteristic.setValue(1)

      // this should throw an error
      await assert.rejects(
        characteristic.handleSetRequest(undefined as unknown as boolean, null as unknown as undefined),
        (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
      )

      // the existing valid value should remain
      assert.deepEqual(characteristic.value, 1)

      // ensure validator was actually called
      assert.equal(validateClientSuppliedValueMock.mock.callCount(), 1)
    })

    it('rejects invalid values for the boolean format type', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.BOOL,
        maxValue: 1,
        minValue: 0,
        minStep: 1,
        perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

      // set initial known good value
      characteristic.setValue(true)

      // numbers other than 1 or 0 should throw an error
      await assert.rejects(
        characteristic.handleSetRequest(20, null as unknown as undefined),
        (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
      )

      // strings should throw an error
      await assert.rejects(
        characteristic.handleSetRequest('true', null as unknown as undefined),
        (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
      )

      // the existing valid value should remain
      assert.deepEqual(characteristic.value, true)

      // 0 should set the value to false
      assert.deepEqual(await characteristic.handleSetRequest(0, null as unknown as undefined), undefined)
      assert.deepEqual(characteristic.value, false)

      // 1 should set the value to true
      assert.deepEqual(await characteristic.handleSetRequest(1, null as unknown as undefined), undefined)
      assert.deepEqual(characteristic.value, true)

      // ensure validator was actually called
      assert.equal(validateClientSuppliedValueMock.mock.callCount(), 4)
    })

    for (const intType of [
      Formats.INT,
      Formats.FLOAT,
      Formats.UINT8,
      Formats.UINT16,
      Formats.UINT32,
      Formats.UINT64,
    ]) {
      it('boolean types sent for %p types should be transformed from false to 0', async () => {
        const characteristic = createCharacteristicWithProps({
          format: intType,
          maxValue: 1,
          minValue: 0,
          minStep: 1,
          perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        })

        const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

        await characteristic.handleSetRequest(false, null as unknown as undefined)
        assert.deepEqual(characteristic.value, 0)

        // ensure validator was actually called
        assert.equal(validateClientSuppliedValueMock.mock.callCount(), 1)
      })
    }

    for (const intType of [
      Formats.INT,
      Formats.FLOAT,
      Formats.UINT8,
      Formats.UINT16,
      Formats.UINT32,
      Formats.UINT64,
    ]) {
      it('boolean types sent for %p types should be transformed from true to 1', async () => {
        const characteristic = createCharacteristicWithProps({
          format: intType,
          maxValue: 1,
          minValue: 0,
          minStep: 1,
          perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        })

        const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

        await characteristic.handleSetRequest(true, null as unknown as undefined)
        assert.deepEqual(characteristic.value, 1)

        // ensure validator was actually called
        assert.equal(validateClientSuppliedValueMock.mock.callCount(), 1)
      })
    }

    for (const intType of [
      Formats.INT,
      Formats.FLOAT,
      Formats.UINT8,
      Formats.UINT16,
      Formats.UINT32,
      Formats.UINT64,
    ]) {
      it('rejects string values sent for %p types sent from client', async () => {
        const characteristic = createCharacteristicWithProps({
          format: intType,
          maxValue: 1,
          minValue: 0,
          minStep: 1,
          perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        })

        const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue(1)

        // this should throw an error
        await assert.rejects(
          characteristic.handleSetRequest('what is this!', null as unknown as undefined),
          (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
        )

        // the existing valid value should remain
        assert.deepEqual(characteristic.value, 1)

        // ensure validator was actually called
        assert.equal(validateClientSuppliedValueMock.mock.callCount(), 1)
      })
    }

    for (const intType of [
      Formats.INT,
      Formats.FLOAT,
      Formats.UINT8,
      Formats.UINT16,
      Formats.UINT32,
      Formats.UINT64,
    ]) {
      it('ensure maxValue is not exceeded for %p types sent from client', async () => {
        const characteristic = createCharacteristicWithProps({
          format: intType,
          maxValue: 1,
          minValue: 0,
          minStep: 1,
          perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        })

        const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue(1)

        // this should throw an error
        await assert.rejects(
          characteristic.handleSetRequest(100, null as unknown as undefined),
          (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
        )

        // this should throw an error
        await assert.rejects(
          characteristic.handleSetRequest(-100, null as unknown as undefined),
          (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
        )

        // value should revert to
        assert.deepEqual(characteristic.value, 1)

        // this should pass
        assert.deepEqual(await characteristic.handleSetRequest(0, null as unknown as undefined), undefined)

        // value should now be 3
        assert.deepEqual(characteristic.value, 0)

        // ensure validator was actually called
        assert.equal(validateClientSuppliedValueMock.mock.callCount(), 3)
      })
    }

    for (const intType of [
      Formats.INT,
      Formats.FLOAT,
      Formats.UINT8,
      Formats.UINT16,
      Formats.UINT32,
      Formats.UINT64,
    ]) {
      it('ensure NaN is rejected for %p types sent from client', async () => {
        const characteristic = createCharacteristicWithProps({
          format: intType,
          maxValue: 1,
          minValue: 0,
          minStep: 1,
          perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        })

        const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue(1)

        // this should throw an error
        await assert.rejects(
          characteristic.handleSetRequest(NaN, null as unknown as undefined),
          (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
        )

        // value should revert to
        assert.deepEqual(characteristic.value, 1)

        // ensure validator was actually called
        assert.equal(validateClientSuppliedValueMock.mock.callCount(), 1)
      })
    }

    for (const intType of [
      Formats.INT,
      Formats.FLOAT,
      Formats.UINT8,
      Formats.UINT16,
      Formats.UINT32,
      Formats.UINT64,
    ]) {
      it('ensure non-finite values are rejected for %p types sent from client', async () => {
        const characteristic = createCharacteristicWithProps({
          format: intType,
          perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        })

        const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue(1)

        // this should throw an error
        await assert.rejects(
          characteristic.handleSetRequest(Infinity, null as unknown as undefined),
          (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
        )

        // value should revert to
        assert.deepEqual(characteristic.value, 1)

        // ensure validator was actually called
        assert.equal(validateClientSuppliedValueMock.mock.callCount(), 1)
      })
    }

    for (const intType of [
      Formats.INT,
      Formats.FLOAT,
      Formats.UINT8,
      Formats.UINT16,
      Formats.UINT32,
      Formats.UINT64,
    ]) {
      it('ensure value is rejected if outside valid values for %p types sent from client', async () => {
        const characteristic = createCharacteristicWithProps({
          format: intType,
          maxValue: 10,
          minValue: 0,
          minStep: 1,
          validValues: [1, 3, 5, 10],
          perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        })

        const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue(1)

        // this should throw an error
        await assert.rejects(
          characteristic.handleSetRequest(6, null as unknown as undefined),
          (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
        )

        // value should revert to
        assert.deepEqual(characteristic.value, 1)

        // this should pass
        assert.deepEqual(await characteristic.handleSetRequest(3, null as unknown as undefined), undefined)

        // value should now be 3
        assert.deepEqual(characteristic.value, 3)

        // ensure validator was actually called
        assert.equal(validateClientSuppliedValueMock.mock.callCount(), 2)
      })
    }

    for (const intType of [
      Formats.INT,
      Formats.FLOAT,
      Formats.UINT8,
      Formats.UINT16,
      Formats.UINT32,
      Formats.UINT64,
    ]) {
      it('ensure value is rejected if outside valid value ranges for %p types sent from client', async () => {
        const characteristic = createCharacteristicWithProps({
          format: intType,
          maxValue: 1000,
          minValue: 0,
          minStep: 1,
          validValueRanges: [50, 55],
          perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        })

        const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue(50)

        // this should throw an error
        await assert.rejects(
          characteristic.handleSetRequest(100, null as unknown as undefined),
          (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
        )

        // this should throw an error
        await assert.rejects(
          characteristic.handleSetRequest(20, null as unknown as undefined),
          (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
        )

        // value should still be 50
        assert.deepEqual(characteristic.value, 50)

        // this should pass
        assert.deepEqual(await characteristic.handleSetRequest(52, null as unknown as undefined), undefined)

        // value should now be 52
        assert.deepEqual(characteristic.value, 52)

        // ensure validator was actually called
        assert.equal(validateClientSuppliedValueMock.mock.callCount(), 3)
      })
    }

    for (const stringType of [Formats.STRING, Formats.TLV8, Formats.DATA]) {
      it('rejects non-string values for the %p format type from the client', async () => {
        const characteristic = createCharacteristicWithProps({
          format: stringType,
          perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        })

        const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue('some string')

        // numbers should throw an error
        await assert.rejects(
          characteristic.handleSetRequest(1234, null as unknown as undefined),
          (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
        )

        // booleans should throw an error
        await assert.rejects(
          characteristic.handleSetRequest(false, null as unknown as undefined),
          (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
        )

        // the existing valid value should remain
        assert.deepEqual(characteristic.value, 'some string')

        // strings should pass
        assert.deepEqual(await characteristic.handleSetRequest('some other test string', null as unknown as undefined), undefined)

        // value should now be updated
        assert.deepEqual(characteristic.value, 'some other test string')

        // ensure validator was actually called
        assert.equal(validateClientSuppliedValueMock.mock.callCount(), 3)
      })
    }

    it('should accept Formats.FLOAT with precision provided by client', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

      // set initial known good value
      characteristic.setValue(0.0005)

      // the existing valid value should remain
      assert.deepEqual(characteristic.value, 0.0005)

      // should allow float
      assert.deepEqual(await characteristic.handleSetRequest(0.0001005, null as unknown as undefined), undefined)

      // value should now be updated
      assert.deepEqual(characteristic.value, 0.0001005)

      // ensure validator was actually called
      assert.equal(validateClientSuppliedValueMock.mock.callCount(), 1)
    })

    it('should accept negative floats in range for Formats.FLOAT provided by the client', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        minValue: -1000,
        maxValue: 1000,
      })

      const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

      // should allow negative float
      assert.deepEqual(await characteristic.handleSetRequest(-0.013, null as unknown as undefined), undefined)

      // value should now be updated
      assert.deepEqual(characteristic.value, -0.013)

      // ensure validator was actually called
      assert.equal(validateClientSuppliedValueMock.mock.callCount(), 1)
    })

    it('rejects string values exceeding the max length from the client', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        maxLen: 5,
        perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

      // set initial known good value
      characteristic.setValue('abcde')

      // should reject strings that are to long
      await assert.rejects(
        characteristic.handleSetRequest('this is to long', null as unknown as undefined),
        (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
      )

      // the existing valid value should remain
      assert.deepEqual(characteristic.value, 'abcde')

      // strings should pass
      assert.deepEqual(await characteristic.handleSetRequest('abc', null as unknown as undefined), undefined)

      // value should now be updated
      assert.deepEqual(characteristic.value, 'abc')

      // ensure validator was actually called
      assert.equal(validateClientSuppliedValueMock.mock.callCount(), 2)
    })

    it('rejects data values exceeding the max length from the client', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.DATA,
        maxDataLen: 5,
        perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const validateClientSuppliedValueMock = mock.method(characteristic as unknown as PrivateMethods, 'validateClientSuppliedValue')

      // set initial known good value
      characteristic.setValue('abcde')

      // should reject strings that are to long
      await assert.rejects(
        characteristic.handleSetRequest('this is to long', null as unknown as undefined),
        (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.INVALID_VALUE_IN_REQUEST),
      )

      // the existing valid value should remain
      assert.deepEqual(characteristic.value, 'abcde')

      // strings should pass
      assert.deepEqual(await characteristic.handleSetRequest('abc', null as unknown as undefined), undefined)

      // value should now be updated
      assert.deepEqual(characteristic.value, 'abc')

      // ensure validator was actually called
      assert.equal(validateClientSuppliedValueMock.mock.callCount(), 2)
    })
  })

  it('should word the warning about a too short Model without the warning type, and pass the type on', () => {
    const characteristic = new Characteristic.Model()
    characteristic.updateValue('Model 1')
    const warning = mock.fn()
    characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

    // @ts-expect-error: private access
    characteristic.validateUserInput('X', CharacteristicWarningType.ERROR_MESSAGE)

    assert.equal(warning.mock.callCount(), 1)
    const [type, message] = warning.mock.calls[0].arguments
    assert.deepEqual(type, CharacteristicWarningType.ERROR_MESSAGE)
    assert.match(message, /ignoring new value$/)
    assert.ok(!message.includes('[Model]'))
  })

  it('should not share its props with the characteristic it was replaced by', () => {
    const original = createCharacteristicWithProps({
      format: Formats.UINT8,
      perms: [Perms.PAIRED_READ, Perms.NOTIFY],
      maxValue: 100,
      validValues: [1, 2, 3],
    })
    const replacement = createCharacteristic(Formats.UINT8)

    replacement.replaceBy(original)
    replacement.setProps({ maxValue: 5 })
    ;(replacement.props.perms as Perms[]).push(Perms.PAIRED_WRITE)
    ;(replacement.props.validValues as number[]).push(4)

    assert.equal(replacement.props.maxValue, 5)
    assert.equal(original.props.maxValue, 100)
    assert.deepEqual(original.props.perms, [Perms.PAIRED_READ, Perms.NOTIFY])
    assert.deepEqual(original.props.validValues, [1, 2, 3])
  })

  it('should leave the object passed to setProps unchanged', () => {
    const characteristic = createCharacteristic(Formats.STRING)
    const props = { maxLen: 999, minValue: -5 }

    characteristic.setProps(props)

    assert.deepEqual(props, { maxLen: 999, minValue: -5 })
    assert.equal(characteristic.props.maxLen, 256)
    assert.equal(characteristic.props.minValue, undefined)
  })

  describe('a string characteristic which is given no string', () => {
    for (const value of [undefined, {}, true]) {
      it(`should stay empty, and not hold the text of ${JSON.stringify(value)}, when it had no value`, () => {
        const characteristic = new Characteristic('Text', uuid.generate('text without a value'), {
          format: Formats.STRING,
          perms: [Perms.PAIRED_READ, Perms.NOTIFY],
        })
        characteristic.value = null
        const warning = mock.fn()
        characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

        characteristic.updateValue(value as unknown as string)

        assert.equal(characteristic.value, '')
        assert.equal(warning.mock.callCount(), 1)
      })
    }

    it('should keep its value when it had one', () => {
      const characteristic = createCharacteristic(Formats.STRING)
      characteristic.updateValue('Living Room')

      characteristic.updateValue(undefined as unknown as string)

      assert.equal(characteristic.value, 'Living Room')
    })
  })

  describe('client writes of a number which is not whole', () => {
    for (const format of [
      Formats.UINT8,
      Formats.UINT16,
      Formats.UINT32,
      Formats.UINT64,
      Formats.INT,
    ]) {
      it(`should be refused for the format ${format}`, async () => {
        const characteristic = createCharacteristic(format)
        const handler = mock.fn()
        characteristic.onSet(handler)

        await assert.rejects(characteristic.handleSetRequest(1.5, {} as HAPConnection), (reason: unknown) => reason === HAPStatus.INVALID_VALUE_IN_REQUEST)
        assert.equal(handler.mock.callCount(), 0)

        await characteristic.handleSetRequest(2, {} as HAPConnection)
        assert.equal(handler.mock.callCount(), 1)
      })
    }

    it('should be accepted for the format float', async () => {
      const characteristic = createCharacteristic(Formats.FLOAT)

      await characteristic.handleSetRequest(1.5, {} as HAPConnection)

      assert.equal(characteristic.value, 1.5)
    })
  })

  describe('#validateUserInput()', () => {
    for (const [minValue, maxValue, minStep] of [
      [0, 0.3, 0.1],
      [0, 0.6, 0.1],
      [0, 0.7, 0.1],
      [0, 1.2, 0.1],
      [0, 4.3, 0.1],
      [10, 38, 0.1],
      [0.5, 2.3, 0.3],
      [0, 100, 1],
    ]) {
      it(`should accept the maximum of a float characteristic with min ${minValue}, max ${maxValue} and step ${minStep}`, () => {
        const characteristic = createCharacteristicWithProps({
          format: Formats.FLOAT,
          perms: [Perms.PAIRED_READ, Perms.NOTIFY],
          minValue,
          maxValue,
          minStep,
        })
        const warning = mock.fn()
        characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

        characteristic.updateValue(maxValue)

        assert.equal(characteristic.value, maxValue)
        assert.equal(warning.mock.callCount(), 0)
      })
    }

    it('should still cut a float maximum down to the last whole step below it', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.PAIRED_READ, Perms.NOTIFY],
        minValue: 0,
        maxValue: 25,
        minStep: 2,
      })

      characteristic.updateValue(25)

      assert.equal(characteristic.value, 24)
    })

    it('should validate an integer property', () => {
      const VALUE = 1024
      const characteristic = createCharacteristic(Formats.INT)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.validateUserInput(VALUE), VALUE)
    })

    it('should validate a float property', () => {
      const VALUE = 1.024
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        minStep: 0.001,
        minValue: 0,
        perms: [Perms.NOTIFY],
      })
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.validateUserInput(VALUE), VALUE)
    })

    it('should validate a UINT8 property', () => {
      const VALUE = 10
      const characteristic = createCharacteristic(Formats.UINT8)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.validateUserInput(VALUE), VALUE)
    })

    it('should validate a UINT16 property', () => {
      const VALUE = 10
      const characteristic = createCharacteristic(Formats.UINT16)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.validateUserInput(VALUE), VALUE)
    })

    it('should validate a UINT32 property', () => {
      const VALUE = 10
      const characteristic = createCharacteristic(Formats.UINT32)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.validateUserInput(VALUE), VALUE)
    })

    it('should validate a UINT64 property', () => {
      const VALUE = 10
      const characteristic = createCharacteristic(Formats.UINT64)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.validateUserInput(VALUE), VALUE)
    })

    it('should validate a boolean property', () => {
      const VALUE = true
      const characteristic = createCharacteristic(Formats.BOOL)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.validateUserInput(VALUE), VALUE)
    })

    it('should validate a string property', () => {
      const VALUE = 'Test'
      const characteristic = createCharacteristic(Formats.STRING)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.validateUserInput(VALUE), VALUE)
    })

    it('should validate a data property', () => {
      const VALUE = Buffer.from('Hello my good friend. Have a nice day!', 'ascii').toString('base64')
      const characteristic = createCharacteristic(Formats.DATA)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.validateUserInput(VALUE), VALUE)
    })

    it('should validate a TLV8 property', () => {
      const VALUE = ''
      const characteristic = createCharacteristic(Formats.TLV8)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.validateUserInput(VALUE), VALUE)
    })

    it('should validate boolean inputs', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.BOOL,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      characteristic.setValue(true)
      assert.deepEqual(characteristic.value, true)

      characteristic.setValue(false)
      assert.deepEqual(characteristic.value, false)

      characteristic.setValue(1)
      assert.deepEqual(characteristic.value, true)

      characteristic.setValue(0)
      assert.deepEqual(characteristic.value, false)

      characteristic.setValue('1')
      assert.deepEqual(characteristic.value, true)

      characteristic.setValue('true')
      assert.deepEqual(characteristic.value, true)

      characteristic.setValue('0')
      assert.deepEqual(characteristic.value, false)

      characteristic.setValue('false')
      assert.deepEqual(characteristic.value, false)

      characteristic.setValue({ some: 'object' })
      assert.deepEqual(characteristic.value, false)
      assert.equal(warningMock.mock.callCount(), 1)
    })

    it('should validate boolean inputs when value is undefined', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.BOOL,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      characteristic.setValue(undefined as unknown as boolean)
      assert.deepEqual(characteristic.value, false)
      assert.equal(warningMock.mock.callCount(), 1)
    })

    for (const intType of [
      Formats.INT,
      Formats.FLOAT,
      Formats.UINT8,
      Formats.UINT16,
      Formats.UINT32,
      Formats.UINT64,
    ]) {
      it('should validate %p inputs', () => {
        const characteristic = createCharacteristicWithProps({
          format: intType,
          perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
          minValue: 0,
          maxValue: 100,
        })

        const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

        characteristic.setValue(1)
        assert.deepEqual(characteristic.value, 1)

        // round to nearest valid value, trigger warning
        warningMock.mock.resetCalls()
        characteristic.setValue(-100)
        assert.deepEqual(characteristic.value, 0)
        assert.equal(warningMock.mock.callCount(), 1)

        // round to nearest valid value, trigger warning
        warningMock.mock.resetCalls()
        characteristic.setValue(200)
        assert.deepEqual(characteristic.value, 100)
        assert.equal(warningMock.mock.callCount(), 1)

        // parse string
        warningMock.mock.resetCalls()
        characteristic.setValue('50')
        assert.deepEqual(characteristic.value, 50)
        assert.equal(warningMock.mock.callCount(), 0)

        // handle NaN from non-numeric string, restore last known value, trigger warning
        warningMock.mock.resetCalls()
        characteristic.setValue(50)
        characteristic.setValue('SOME STRING')
        assert.deepEqual(characteristic.value, 50)
        assert.equal(warningMock.mock.callCount(), 1)
        assert.ok(callArguments(warningMock).some(given => isDeepStrictEqual(given, [
          'characteristic value expected valid finite number and received "NaN" (number)',
          'warn-message',
        ])))

        // handle NaN: number from number value
        warningMock.mock.resetCalls()
        characteristic.setValue(50)
        characteristic.setValue(NaN)
        assert.deepEqual(characteristic.value, 50)
        assert.equal(warningMock.mock.callCount(), 1)
        assert.ok(callArguments(warningMock).some(given => isDeepStrictEqual(given, [
          'characteristic value expected valid finite number and received "NaN" (number)',
          'warn-message',
        ])))

        // handle object, restore last known value, trigger warning
        warningMock.mock.resetCalls()
        characteristic.setValue(50)
        characteristic.setValue({ some: 'object' })
        assert.deepEqual(characteristic.value, 50)
        assert.equal(warningMock.mock.callCount(), 1)

        // handle boolean - true -> 1
        warningMock.mock.resetCalls()
        characteristic.setValue(true)
        assert.deepEqual(characteristic.value, 1)
        assert.equal(warningMock.mock.callCount(), 0)

        // handle boolean - false -> 0
        warningMock.mock.resetCalls()
        characteristic.setValue(false)
        assert.deepEqual(characteristic.value, 0)
        assert.equal(warningMock.mock.callCount(), 0)
      })
    }

    for (const intType of [
      Formats.INT,
      Formats.FLOAT,
      Formats.UINT8,
      Formats.UINT16,
      Formats.UINT32,
      Formats.UINT64,
    ]) {
      it('should validate %p inputs when value is undefined', () => {
        const characteristic = createCharacteristicWithProps({
          format: intType,
          perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
          minValue: 0,
          maxValue: 100,
        })

        const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

        // undefined values should be set to the minValue if not yet set
        warningMock.mock.resetCalls()
        characteristic.setValue(undefined as unknown as boolean)
        assert.deepEqual(characteristic.value, 0)
        assert.equal(warningMock.mock.callCount(), 1)

        // undefined values should be set to the existing value if set
        warningMock.mock.resetCalls()
        characteristic.setValue(50)
        characteristic.setValue(undefined as unknown as boolean)
        assert.deepEqual(characteristic.value, 50)
        assert.equal(warningMock.mock.callCount(), 1)
      })
    }

    for (const intType of [
      Formats.INT,
      Formats.UINT8,
      Formats.UINT16,
      Formats.UINT32,
      Formats.UINT64,
    ]) {
      it('should round when a float is provided for %p inputs', () => {
        const characteristic = createCharacteristicWithProps({
          format: intType,
          perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
          minValue: 0,
          maxValue: 100,
        })

        characteristic.setValue(99.5)
        assert.deepEqual(characteristic.value, 100)

        characteristic.setValue(0.1)
        assert.deepEqual(characteristic.value, 0)
      })
    }

    it('should adjust maxValue based on minStep', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        minValue: 0,
        maxValue: 25,
        minStep: 2,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      // @ts-expect-error: private access
      const adjustedMaxValue = characteristic.validateUserInput(25)
      assert.deepEqual(adjustedMaxValue, 24) // maxValue should be adjusted to 24
    })

    it('should quantize values based on minStep', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        minValue: 0,
        maxValue: 25,
        minStep: 2,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      // @ts-expect-error: private access
      const quantizedValue = characteristic.validateUserInput(23)
      assert.deepEqual(quantizedValue, 24) // value should be quantized to 24
    })

    it('should truncate values to minValue', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        minValue: 10,
        maxValue: 25,
        minStep: 2,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      // @ts-expect-error: private access
      const truncatedValue = characteristic.validateUserInput(5)
      assert.deepEqual(truncatedValue, 10) // value should be truncated to minValue 10
    })

    it('should truncate values to maxValue', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        minValue: 0,
        maxValue: 25,
        minStep: 2,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      // @ts-expect-error: private access
      const truncatedValue = characteristic.validateUserInput(30)
      assert.deepEqual(truncatedValue, 24) // value should be truncated to adjusted maxValue 24
    })

    it('should not round floats for Formats.FLOAT', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        minValue: 0,
        maxValue: 100,
      })

      characteristic.setValue(99.5)
      assert.deepEqual(characteristic.value, 99.5)

      characteristic.setValue(0.1)
      assert.deepEqual(characteristic.value, 0.1)
    })

    it('should accept Formats.FLOAT with non-defined min/max value', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        minStep: 0.01,
        perms: [Perms.PAIRED_READ, Perms.NOTIFY],
      }, uuid.generate('051'))

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      warningMock.mock.resetCalls()
      characteristic.updateValue(0.09)
      assert.deepEqual(characteristic.value, 0.09)
      assert.equal(warningMock.mock.callCount(), 0)
    })

    it('should validate Formats.FLOAT with precision', () => {
      const characteristic = new Characteristic.CurrentAmbientLightLevel()

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      warningMock.mock.resetCalls()
      characteristic.setValue(0)
      assert.deepEqual(characteristic.value, 0.0001)
      assert.equal(warningMock.mock.callCount(), 1)

      warningMock.mock.resetCalls()
      characteristic.setValue(0.0001)
      assert.deepEqual(characteristic.value, 0.0001)
      assert.equal(warningMock.mock.callCount(), 0)

      warningMock.mock.resetCalls()
      characteristic.setValue('0.0001')
      assert.deepEqual(characteristic.value, 0.0001)
      assert.equal(warningMock.mock.callCount(), 0)

      warningMock.mock.resetCalls()
      characteristic.setValue(100000.00000001)
      assert.deepEqual(characteristic.value, 100000)
      assert.equal(warningMock.mock.callCount(), 1)

      warningMock.mock.resetCalls()
      characteristic.setValue(100000)
      assert.deepEqual(characteristic.value, 100000)
      assert.equal(warningMock.mock.callCount(), 0)
    })

    it('should validate Formats.FLOAT with precision with minimum steps', () => {
      const characteristic = createCharacteristic(Formats.FLOAT)
      let minStep

      minStep = 100 / 6
      characteristic.setProps({
        minValue: 0,
        maxValue: 100,
        minStep,
      })
      for (let i = 1; i <= 7; i++) {
        const desiredValue = Math.min(Math.max(i * minStep, 0), 100)
        characteristic.setValue(i * minStep)
        assert.deepEqual(characteristic.value, desiredValue)
      }

      minStep = 1
      characteristic.setProps({
        minValue: 0.5,
        maxValue: 2.5,
        minStep,
      })
      for (let i = 1; i <= 4; i++) {
        const desiredValue = Math.min(Math.max(i * minStep + 0.5, 0.5), 2.5)
        characteristic.setValue(i * minStep + 0.5)
        assert.deepEqual(characteristic.value, desiredValue)
      }

      minStep = 100 / 3
      characteristic.setProps({
        minValue: 0,
        maxValue: 100,
        minStep,
      })
      for (let i = 1; i <= 4; i++) {
        const desiredValue = Math.min(Math.max(i * minStep, 0), 100)
        characteristic.setValue(i * minStep)
        assert.deepEqual(characteristic.value, desiredValue)
      }
    })

    it('should allow negative floats in range for Formats.FLOAT', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        minValue: -1000,
        maxValue: 1000,
      })

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      warningMock.mock.resetCalls()
      characteristic.setValue(-0.013)
      assert.deepEqual(characteristic.value, -0.013)
      assert.equal(warningMock.mock.callCount(), 0)
    })

    it('should not allow non-finite floats in range for Formats.FLOAT', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      warningMock.mock.resetCalls()
      characteristic.setValue(Infinity)
      assert.deepEqual(characteristic.value, 0)
      assert.equal(warningMock.mock.callCount(), 1)

      warningMock.mock.resetCalls()
      characteristic.setValue(Number.POSITIVE_INFINITY)
      assert.deepEqual(characteristic.value, 0)
      assert.equal(warningMock.mock.callCount(), 1)

      warningMock.mock.resetCalls()
      characteristic.setValue(Number.NEGATIVE_INFINITY)
      assert.deepEqual(characteristic.value, 0)
      assert.equal(warningMock.mock.callCount(), 1)
    })

    it('should validate string inputs', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        maxLen: 15,
      })

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      // valid string
      warningMock.mock.resetCalls()
      characteristic.setValue('ok string')
      assert.deepEqual(characteristic.value, 'ok string')
      assert.equal(warningMock.mock.callCount(), 0)

      // number - convert to string - trigger warning
      warningMock.mock.resetCalls()
      characteristic.setValue(12345)
      assert.deepEqual(characteristic.value, '12345')
      assert.equal(warningMock.mock.callCount(), 1)

      // not a string or number, use last known good value and trigger warning
      warningMock.mock.resetCalls()
      characteristic.setValue('ok string')
      characteristic.setValue({ ok: 'an object' })
      assert.deepEqual(characteristic.value, 'ok string')
      assert.equal(warningMock.mock.callCount(), 1)

      // max length exceeded
      warningMock.mock.resetCalls()
      characteristic.setValue('this string exceeds the max length allowed')
      assert.deepEqual(characteristic.value, 'this string exc')
      assert.equal(warningMock.mock.callCount(), 1)
    })

    it('should validate string inputs when undefined', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        maxLen: 15,
      })

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      // undefined values leave the string empty if no valid value is set yet (and not the text "undefined")
      warningMock.mock.resetCalls()
      characteristic.setValue(undefined as unknown as boolean)
      assert.deepEqual(characteristic.value, '')
      assert.equal(warningMock.mock.callCount(), 1)

      // undefined values should revert back to last known good value if set
      warningMock.mock.resetCalls()
      characteristic.setValue('ok string')
      characteristic.setValue(undefined as unknown as boolean)
      assert.deepEqual(characteristic.value, 'ok string')
      assert.equal(warningMock.mock.callCount(), 1)
    })

    it('should validate data type inputs', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.DATA,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        maxDataLen: 15,
      })

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      // valid data
      warningMock.mock.resetCalls()
      characteristic.setValue('some data')
      assert.deepEqual(characteristic.value, 'some data')
      assert.equal(warningMock.mock.callCount(), 0)

      // not valid data
      warningMock.mock.resetCalls()
      characteristic.setValue({ some: 'data' })
      assert.equal(warningMock.mock.callCount(), 1)

      // max length exceeded
      warningMock.mock.resetCalls()
      characteristic.setValue('this string exceeds the max length allowed')
      assert.equal(warningMock.mock.callCount(), 1)
    })

    it('should handle null inputs correctly for scalar Apple characteristics', () => {
      const characteristic = new Characteristic('CurrentTemperature', Characteristic.CurrentTemperature.UUID, {
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        format: Formats.FLOAT,
        minValue: 0,
        maxValue: 100,
      })

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      // if the initial value is null, validation should set a valid default
      warningMock.mock.resetCalls()
      characteristic.setValue(null as unknown as boolean)
      assert.deepEqual(characteristic.value, 0)
      assert.equal(warningMock.mock.callCount(), 2)

      // if the value has been previously set, and null is received, the previous value should be returned,
      warningMock.mock.resetCalls()
      characteristic.setValue(50)
      characteristic.setValue(null as unknown as boolean)
      assert.deepEqual(characteristic.value, 50)
      assert.equal(warningMock.mock.callCount(), 1)
    })

    it('should handle null inputs for an Apple characteristic built with its UUID in lowercase as it does in capitals', () => {
      const characteristic = new Characteristic('CurrentTemperature', Characteristic.CurrentTemperature.UUID.toLowerCase(), {
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        format: Formats.FLOAT,
        minValue: 0,
        maxValue: 100,
      })

      characteristic.setValue(50)

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      characteristic.setValue(null as unknown as boolean)
      assert.deepEqual(characteristic.value, 50)
      assert.equal(warningMock.mock.callCount(), 1)
    })

    it('should take null for Programmable Switch Event built with its UUID in lowercase as it does in capitals', () => {
      const characteristic = new Characteristic('ProgrammableSwitchEvent', Characteristic.ProgrammableSwitchEvent.UUID.toLowerCase(), {
        perms: [Perms.PAIRED_READ, Perms.NOTIFY],
        format: Formats.UINT8,
        minValue: 0,
        maxValue: 2,
      })

      characteristic.setValue(1)

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      characteristic.setValue(null as unknown as boolean)
      assert.equal(characteristic.value, null)
      assert.equal(warningMock.mock.callCount(), 0)
    })

    it('should handle null inputs correctly for scalar non-scalar Apple characteristics', () => {
      const characteristicTLV = new SelectedRTPStreamConfiguration()
      const characteristicData = new Characteristic('Data characteristic', Characteristic.SupportedRTPConfiguration.UUID, {
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        format: Formats.DATA,
      })

      const exampleString = 'Example String' // data and tlv8 are both string based

      const warningMock = mock.method(characteristicTLV as unknown as PrivateMethods, 'characteristicWarning')

      // null is a valid value for tlv8 format
      warningMock.mock.resetCalls()
      characteristicTLV.setValue(exampleString)
      assert.deepEqual(characteristicTLV.value, exampleString)
      characteristicTLV.setValue(null as unknown as string)
      assert.deepEqual(characteristicTLV.value, null)
      assert.equal(warningMock.mock.callCount(), 0)

      // null is a valid value for data format
      warningMock.mock.resetCalls()
      characteristicData.setValue(exampleString)
      assert.deepEqual(characteristicData.value, exampleString)
      characteristicData.setValue(null as unknown as string)
      assert.deepEqual(characteristicData.value, null)
      assert.equal(warningMock.mock.callCount(), 0)
    })

    it('should handle null inputs correctly for non-Apple characteristics', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      // if the initial value is null, still allow null for non-Apple characteristics
      warningMock.mock.resetCalls()
      characteristic.setValue(null as unknown as boolean)
      assert.deepEqual(characteristic.value, null)
      assert.equal(warningMock.mock.callCount(), 0)

      // if the value has been previously set, and null is received, still allow null for non-Apple characteristics
      warningMock.mock.resetCalls()
      characteristic.setValue(50)
      characteristic.setValue(null as unknown as boolean)
      assert.deepEqual(characteristic.value, null)
      assert.equal(warningMock.mock.callCount(), 0)
    })
  })

  describe('#getDefaultValue()', () => {
    it('should get the correct default value for a boolean property', () => {
      const characteristic = createCharacteristic(Formats.BOOL)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.getDefaultValue(), false)
    })

    it('should get the correct default value for a string property', () => {
      const characteristic = createCharacteristic(Formats.STRING)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.getDefaultValue(), '')
    })

    it('should get the correct default value for a data property', () => {
      const characteristic = createCharacteristic(Formats.DATA)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.getDefaultValue(), '')
    })

    it('should get the correct default value for a TLV8 property', () => {
      const characteristic = createCharacteristic(Formats.TLV8)
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.getDefaultValue(), '')
    })

    it('should get the correct default value a UINT8 property without minValue', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.UINT8,
        perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
      })
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.getDefaultValue(), 0)
      assert.deepEqual(characteristic.value, null) // null if never set
    })

    it('should get the correct default value a UINT8 property with minValue', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.UINT8,
        perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
        minValue: 50,
      })
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.getDefaultValue(), 50)
      assert.deepEqual(characteristic.value, null) // null if never set
    })

    it('should get the correct default value a INT property without minValue', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
      })
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.getDefaultValue(), 0)
      assert.deepEqual(characteristic.value, null) // null if never set
    })

    it('should get the correct default value a INT property with minValue', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
        minValue: 50,
      })
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.getDefaultValue(), 50)
      assert.deepEqual(characteristic.value, null) // null if never set
    })

    it('should get the correct default value for the current temperature characteristic', () => {
      const characteristic = new Characteristic.CurrentTemperature()
      // @ts-expect-error: private access
      assert.deepEqual(characteristic.getDefaultValue(), 0)
      assert.deepEqual(characteristic.value, 0)
    })

    it('should get the default value from the first item in the validValues prop', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
        validValues: [5, 4, 3, 2],
      })

      // @ts-expect-error: private access
      assert.deepEqual(characteristic.getDefaultValue(), 5)
      assert.deepEqual(characteristic.value, null) // null if never set
    })

    it('should get the default value from minValue prop if set', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
        minValue: 100,
        maxValue: 255,
      })

      // @ts-expect-error: private access
      assert.deepEqual(characteristic.getDefaultValue(), 100)
      assert.deepEqual(characteristic.value, null) // null if never set
    })
  })

  describe(`@${CharacteristicEventTypes.GET}`, () => {
    it('should call any listeners for the event', () => new Promise<void>((callback) => {
      const characteristic = createCharacteristic(Formats.STRING)

      const listenerCallback = mock.fn()

      characteristic.handleGetRequest().then(() => {
        characteristic.on(CharacteristicEventTypes.GET, listenerCallback)
        characteristic.handleGetRequest()
        assert.equal(listenerCallback.mock.callCount(), 1)
        callback()
      })
    }))

    it('should handle GET event errors gracefully when using on(\'get\')', async () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      // throw HapStatusError - should not trigger characteristic warning
      warningMock.mock.resetCalls()
      characteristic.removeAllListeners('get')
      characteristic.on('get', (callback) => {
        callback(new HapStatusError(HAPStatus.RESOURCE_BUSY))
      })
      await assert.rejects(characteristic.handleGetRequest(), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.RESOURCE_BUSY))
      assert.deepEqual(characteristic.statusCode, HAPStatus.RESOURCE_BUSY)
      assert.equal(warningMock.mock.callCount(), 0)

      // throw number - should not trigger characteristic warning
      warningMock.mock.resetCalls()
      characteristic.removeAllListeners('get')
      characteristic.on('get', (callback) => {
        callback(HAPStatus.RESOURCE_BUSY)
      })
      await assert.rejects(characteristic.handleGetRequest(), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.RESOURCE_BUSY))
      assert.deepEqual(characteristic.statusCode, HAPStatus.RESOURCE_BUSY)
      assert.equal(warningMock.mock.callCount(), 0)

      // throw out of range number - should convert status code to SERVICE_COMMUNICATION_FAILURE
      warningMock.mock.resetCalls()
      characteristic.removeAllListeners('get')
      characteristic.on('get', (callback) => {
        callback(234234234234 as HAPStatus)
      })
      await assert.rejects(characteristic.handleGetRequest(), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      assert.deepEqual(characteristic.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(warningMock.mock.callCount(), 0)

      // throw other error - callback style getters should still not trigger warning when error is passed in
      warningMock.mock.resetCalls()
      characteristic.removeAllListeners('get')
      characteristic.on('get', (callback) => {
        callback(new Error('Something else'))
      })
      await assert.rejects(characteristic.handleGetRequest(), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      assert.deepEqual(characteristic.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(warningMock.mock.callCount(), 0)
    })

    it('should reject, not throw into the plugin, when a later on(\'get\') callback supplies an illegal value', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.DATA,
        perms: [Perms.PAIRED_READ],
      })
      const warning = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')
      let answer: CharacteristicGetCallback | undefined
      characteristic.on('get', (callback) => {
        answer = callback // the plugin answers later, from its own code
      })

      const result = characteristic.handleGetRequest()
      assert.doesNotThrow(() => answer!(null, undefined))
      await assert.rejects(result, (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      assert.deepEqual(characteristic.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.ok(callArguments(warning).some(([message, type, stack, ...rest]) => message.includes('An illegal value was supplied by the read handler')
        && type === CharacteristicWarningType.WARN_MESSAGE && stack !== undefined && stack !== null && rest.length === 0))
    })
  })

  describe('onGet handler', () => {
    it('should ignore GET event handler when onGet was specified', async () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const listenerCallback = mock.fn((callback) => {
        callback(undefined, 'OddValue')
      })
      const handlerMock = mock.fn()

      characteristic.onGet(() => {
        handlerMock()
        return 'CurrentValue'
      })
      characteristic.on(CharacteristicEventTypes.GET, listenerCallback)
      const value = await characteristic.handleGetRequest()

      assert.deepEqual(value, 'CurrentValue')
      assert.equal(handlerMock.mock.callCount(), 1)
      assert.equal(listenerCallback.mock.callCount(), 0)
    })

    it('should handle GET event errors gracefully when using the onGet handler', async () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      // throw HapStatusError - should not trigger characteristic warning
      warningMock.mock.resetCalls()
      characteristic.onGet(() => {
        throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      })
      await assert.rejects(characteristic.handleGetRequest(), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      assert.deepEqual(characteristic.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(warningMock.mock.callCount(), 0)

      // throw number - should not trigger characteristic warning
      warningMock.mock.resetCalls()
      characteristic.onGet(() => {
        throw HAPStatus.SERVICE_COMMUNICATION_FAILURE
      })
      await assert.rejects(characteristic.handleGetRequest(), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      assert.deepEqual(characteristic.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(warningMock.mock.callCount(), 0)

      // throw out of range number - should convert status code to SERVICE_COMMUNICATION_FAILURE
      warningMock.mock.resetCalls()
      characteristic.onGet(() => {
        // eslint-disable-next-line no-throw-literal -- a plugin throwing something that is not an Error
        throw 234234234234
      })
      await assert.rejects(characteristic.handleGetRequest(), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      assert.deepEqual(characteristic.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(warningMock.mock.callCount(), 0)

      // throw other error - should trigger characteristic warning
      warningMock.mock.resetCalls()
      characteristic.onGet(() => {
        throw new Error('A Random Error')
      })
      await assert.rejects(characteristic.handleGetRequest(), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      assert.deepEqual(characteristic.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(warningMock.mock.callCount(), 1)
    })
  })

  describe(`@${CharacteristicEventTypes.SET}`, () => {
    it('should call any listeners for the event', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const VALUE = 'NewValue'
      const listenerCallback = mock.fn()

      characteristic.handleSetRequest(VALUE)
      characteristic.on(CharacteristicEventTypes.SET, listenerCallback)
      characteristic.handleSetRequest(VALUE)

      assert.equal(listenerCallback.mock.callCount(), 1)
    })

    it('should handle SET event errors gracefully when using on(\'set\')', async () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      // throw HapStatusError - should not trigger characteristic warning
      warningMock.mock.resetCalls()
      characteristic.removeAllListeners('set')
      characteristic.on('set', (_value, callback) => {
        callback(new HapStatusError(HAPStatus.RESOURCE_BUSY))
      })
      await assert.rejects(characteristic.handleSetRequest('hello'), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.RESOURCE_BUSY))
      assert.deepEqual(characteristic.statusCode, HAPStatus.RESOURCE_BUSY)
      assert.equal(warningMock.mock.callCount(), 0)

      // throw number - should not trigger characteristic warning
      warningMock.mock.resetCalls()
      characteristic.removeAllListeners('set')
      characteristic.on('set', (_value, callback) => {
        callback(HAPStatus.RESOURCE_BUSY)
      })
      await assert.rejects(characteristic.handleSetRequest('hello'), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.RESOURCE_BUSY))
      assert.deepEqual(characteristic.statusCode, HAPStatus.RESOURCE_BUSY)
      assert.equal(warningMock.mock.callCount(), 0)

      // throw out of range number - should convert status code to SERVICE_COMMUNICATION_FAILURE
      warningMock.mock.resetCalls()
      characteristic.removeAllListeners('set')
      characteristic.on('set', (_value, callback) => {
        callback(234234234234 as HAPStatus)
      })
      await assert.rejects(characteristic.handleSetRequest('hello'), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      assert.deepEqual(characteristic.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(warningMock.mock.callCount(), 0)

      // throw other error - callback style setters should still not trigger warning when error is passed in
      warningMock.mock.resetCalls()
      characteristic.removeAllListeners('set')
      characteristic.on('set', (_value, callback) => {
        callback(new Error('Something else'))
      })
      await assert.rejects(characteristic.handleSetRequest('hello'), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      assert.deepEqual(characteristic.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(warningMock.mock.callCount(), 0)
    })

    it('should reject, not throw into the plugin, when a later on(\'set\') callback supplies an illegal write response', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.DATA,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
        maxDataLen: 4,
      })
      const warning = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')
      let answer: CharacteristicSetCallback | undefined
      characteristic.on('set', (_value, callback) => {
        answer = callback // the plugin answers later, from its own code
      })

      const result = characteristic.handleSetRequest('AA==')
      await new Promise(resolve => setImmediate(resolve))
      assert.doesNotThrow(() => answer!(null, 'AAAAAAAA'))
      await assert.rejects(result, (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      assert.deepEqual(characteristic.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.ok(callArguments(warning).some(([message, type, stack, ...rest]) => message.includes('An illegal write response value was supplied by the write handler')
        && type === CharacteristicWarningType.WARN_MESSAGE && stack !== undefined && stack !== null && rest.length === 0))
    })
  })

  describe('onSet handler', () => {
    it('should ignore SET event handler when onSet was specified', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const listenerCallback = mock.fn()
      const handlerMock = mock.fn()

      characteristic.onSet((value) => {
        handlerMock(value)
        assert.deepEqual(value, 'NewValue')
      })
      characteristic.on(CharacteristicEventTypes.SET, listenerCallback)
      characteristic.handleSetRequest('NewValue')

      assert.equal(handlerMock.mock.callCount(), 1)
      assert.equal(listenerCallback.mock.callCount(), 0)
    })

    it('should keep the error state when a client write is refused', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.UINT8,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        maxValue: 10,
      })
      characteristic.updateValue(3)
      characteristic.updateValue(new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE))
      assert.equal(characteristic.statusCode, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

      await assert.rejects(characteristic.handleSetRequest(999, {} as HAPConnection), (reason: unknown) => reason === HAPStatus.INVALID_VALUE_IN_REQUEST)
      assert.equal(characteristic.statusCode, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

      // a write which is accepted clears it
      await characteristic.handleSetRequest(5, {} as HAPConnection)
      assert.equal(characteristic.statusCode, HAPStatus.SUCCESS)
    })

    it('should keep the error state when an event notification has an invalid value', () => {
      const characteristic = createCharacteristic(Formats.DATA)
      characteristic.updateValue(new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE))

      assert.throws(() => characteristic.sendEventNotification(undefined as unknown as string))
      assert.equal(characteristic.statusCode, HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    })

    for (const response of [0, 4]) {
      it(`should pass a write response of ${response} to the setValue callback`, async () => {
        const characteristic = createCharacteristicWithProps({
          format: Formats.UINT8,
          perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
        })
        characteristic.onSet(() => response)

        const callback = mock.fn()
        characteristic.setValue(5, callback)
        await waitFor(() => assert.ok(callback.mock.callCount() > 0))

        assert.deepEqual(callArguments(callback), [
          [null, response],
        ])
      })
    }

    it('should handle SET event errors gracefully when using onSet handler', async () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const warningMock = mock.method(characteristic as unknown as PrivateMethods, 'characteristicWarning')

      // throw HapStatusError - should not trigger characteristic warning
      warningMock.mock.resetCalls()
      characteristic.onSet(() => {
        throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
      })
      await assert.rejects(characteristic.handleSetRequest('hello'), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.RESOURCE_BUSY))
      assert.deepEqual(characteristic.statusCode, HAPStatus.RESOURCE_BUSY)
      assert.equal(warningMock.mock.callCount(), 0)

      // throw number - should not trigger characteristic warning
      warningMock.mock.resetCalls()
      characteristic.onSet(() => {
        throw HAPStatus.RESOURCE_BUSY
      })
      await assert.rejects(characteristic.handleSetRequest('hello'), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.RESOURCE_BUSY))
      assert.deepEqual(characteristic.statusCode, HAPStatus.RESOURCE_BUSY)
      assert.equal(warningMock.mock.callCount(), 0)

      // throw out of range number - should convert status code to SERVICE_COMMUNICATION_FAILURE
      warningMock.mock.resetCalls()
      characteristic.onSet(() => {
        // eslint-disable-next-line no-throw-literal -- a plugin throwing something that is not an Error
        throw 234234234234
      })
      await assert.rejects(characteristic.handleSetRequest('hello'), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      assert.deepEqual(characteristic.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(warningMock.mock.callCount(), 0)

      // throw other error - should trigger characteristic warning
      warningMock.mock.resetCalls()
      characteristic.onSet(() => {
        throw new Error('A Random Error')
      })
      await assert.rejects(characteristic.handleSetRequest('hello'), (reason: unknown) => isDeepStrictEqual(reason, HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      assert.deepEqual(characteristic.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(warningMock.mock.callCount(), 1)
    })
  })

  describe(`@${CharacteristicEventTypes.CHANGE}`, () => {
    it('should call listeners for the event when the characteristic is event-only, and the value is set', () => new Promise<void>((callback) => {
      const characteristic = createCharacteristic(Formats.STRING, Characteristic.ProgrammableSwitchEvent.UUID)

      const VALUE = 'NewValue'
      const listenerCallback = mock.fn()
      const setValueCallback = mock.fn()

      characteristic.setValue(VALUE, () => {
        setValueCallback()

        characteristic.on(CharacteristicEventTypes.CHANGE, listenerCallback)
        characteristic.setValue(VALUE, () => {
          setValueCallback()

          assert.equal(listenerCallback.mock.callCount(), 1)
          assert.equal(setValueCallback.mock.callCount(), 2)
          callback()
        })
      })
    }))

    it('should call any listeners for the event when the characteristic is event-only, and the value is updated', () => {
      const characteristic = createCharacteristic(Formats.STRING)
      // characteristic.eventOnlyCharacteristic = true;

      const VALUE = 'NewValue'
      const listenerCallback = mock.fn()
      const updateValueCallback = mock.fn()

      characteristic.on(CharacteristicEventTypes.CHANGE, listenerCallback)
      // noinspection JSDeprecatedSymbols
      characteristic.updateValue(VALUE, updateValueCallback)

      assert.equal(listenerCallback.mock.callCount(), 1)
      assert.equal(updateValueCallback.mock.callCount(), 1)
    })

    it('should call the change listener with proper context when supplied as second argument to updateValue', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const VALUE = 'NewValue'
      const CONTEXT = 'Context'

      const listener = mock.fn((change: CharacteristicChange) => {
        assert.deepEqual(change.newValue, VALUE)
        assert.deepEqual(change.context, CONTEXT)
      })

      characteristic.on(CharacteristicEventTypes.CHANGE, listener)
      characteristic.updateValue(VALUE, CONTEXT)

      assert.equal(listener.mock.callCount(), 1)
    })

    it('should call the change listener with proper context when supplied as second argument to setValue', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const VALUE = 'NewValue'
      const CONTEXT = 'Context'

      const listener = mock.fn((change: CharacteristicChange) => {
        assert.deepEqual(change.newValue, VALUE)
        assert.deepEqual(change.context, CONTEXT)
      })

      characteristic.on(CharacteristicEventTypes.CHANGE, listener)
      characteristic.setValue(VALUE, CONTEXT)

      assert.equal(listener.mock.callCount(), 1)
    })
  })

  describe(`@${CharacteristicEventTypes.SUBSCRIBE}`, () => {
    it('should call any listeners for the event', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const cb = mock.fn()

      characteristic.on(CharacteristicEventTypes.SUBSCRIBE, cb)
      characteristic.subscribe()

      assert.equal(cb.mock.callCount(), 1)
    })
  })

  describe(`@${CharacteristicEventTypes.UNSUBSCRIBE}`, () => {
    it('should call any listeners for the event', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const cb = mock.fn()

      characteristic.subscribe()
      characteristic.on(CharacteristicEventTypes.UNSUBSCRIBE, cb)
      characteristic.unsubscribe()

      assert.equal(cb.mock.callCount(), 1)
    })

    it('should not call any listeners for the event if none are registered', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const cb = mock.fn()

      characteristic.on(CharacteristicEventTypes.UNSUBSCRIBE, cb)
      characteristic.unsubscribe()

      assert.equal(cb.mock.callCount(), 0)
    })
  })

  describe('#serialize', () => {
    it('should serialize characteristic', () => {
      const props: CharacteristicProps = {
        format: Formats.INT,
        perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
        unit: Units.LUX,
        maxValue: 1234,
        minValue: 123,
        validValueRanges: [123, 1234],
        adminOnlyAccess: [Access.WRITE],
      }

      const characteristic = createCharacteristicWithProps(props, Characteristic.ProgrammableSwitchEvent.UUID)
      characteristic.value = 'TestValue'

      const json = Characteristic.serialize(characteristic)
      assert.deepEqual(json, {
        displayName: characteristic.displayName,
        UUID: characteristic.UUID,
        props,
        value: 'TestValue',
        eventOnlyCharacteristic: true,
        constructorName: undefined,
      })
    })

    it('should serialize characteristic with proper constructor name', () => {
      const characteristic = new Characteristic.Name()
      characteristic.updateValue('New Name!')

      const json = Characteristic.serialize(characteristic)
      assert.deepEqual(json, {
        displayName: 'Name',
        UUID: '00000023-0000-1000-8000-0026BB765291',
        eventOnlyCharacteristic: false,
        constructorName: 'Name',
        value: 'New Name!',
        props: {
          format: 'string',
          perms: ['pr'],
          maxLen: 64,
        },
      })
    })
  })

  describe('#deserialize', () => {
    it('should restore a custom class named like a definition with its own UUID', () => {
      const customUUID = 'E863F10A-079E-48FF-8F27-9C2605A29F52'
      class Version extends Characteristic {
        constructor() {
          super('Version', customUUID, {
            format: Formats.STRING,
            perms: [Perms.PAIRED_READ],
          })
        }
      }
      const json = JSON.parse(JSON.stringify(Characteristic.serialize(new Version())))
      assert.deepEqual(json.constructorName, 'Version')

      const restored = Characteristic.deserialize(json)

      assert.deepEqual(restored.UUID, customUUID)
      assert.ok(!(restored instanceof Characteristic.Version))
    })

    it('should restore a definition as its own class, and ignore names which are no definition', () => {
      const json = JSON.parse(JSON.stringify(Characteristic.serialize(new Characteristic.Version())))

      assert.ok(Characteristic.deserialize(json) instanceof Characteristic.Version)

      // inherited from EventEmitter and from Function: neither is a characteristic class
      for (const constructorName of ['EventEmitter', 'Formats', 'Bind']) {
        const restored = Characteristic.deserialize({ ...json, constructorName })
        assert.deepEqual(restored.UUID, Characteristic.Version.UUID)
      }
    })

    it('should deserialize legacy json from homebridge', () => {
      const json = JSON.parse('{"displayName": "On", "UUID": "00000025-0000-1000-8000-0026BB765291", '
        + '"props": {"format": "int", "unit": "seconds", "minValue": 4, "maxValue": 6, "minStep": 0.1, "perms": ["pr", "pw", "ev"]}, '
        + '"value": false, "eventOnlyCharacteristic": false}')
      const characteristic = Characteristic.deserialize(json)

      assert.deepEqual(characteristic.displayName, json.displayName)
      assert.deepEqual(characteristic.UUID, json.UUID)
      // a minStep which is not a whole number is not restored for an integer format: published, it let the Home app write
      // values the format refuses
      const { minStep, ...props } = json.props
      assert.equal(minStep, 0.1)
      assert.deepEqual(characteristic.props, props)
      assert.deepEqual(characteristic.value, json.value)
    })

    it('should deserialize complete json', () => {
      const json: SerializedCharacteristic = {
        displayName: 'MyName',
        UUID: '00000001-0000-1000-8000-0026BB765291',
        props: {
          format: Formats.INT,
          perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
          unit: Units.LUX,
          maxValue: 1234,
          minValue: 123,
          validValueRanges: [123, 1234],
          adminOnlyAccess: [Access.NOTIFY, Access.READ],
        },
        value: 'testValue',
        eventOnlyCharacteristic: false,
      }

      const characteristic = Characteristic.deserialize(json)

      assert.deepEqual(characteristic.displayName, json.displayName)
      assert.deepEqual(characteristic.UUID, json.UUID)
      assert.deepEqual(characteristic.props, json.props)
      assert.deepEqual(characteristic.value, json.value)
    })

    it('should deserialize from json with constructor name', () => {
      const json: SerializedCharacteristic = {
        displayName: 'Name',
        UUID: '00000023-0000-1000-8000-0026BB765291',
        eventOnlyCharacteristic: false,
        constructorName: 'Name',
        value: 'New Name!',
        props: {
          format: 'string',
          perms: [Perms.PAIRED_READ],
          maxLen: 64,
        },
      }

      const characteristic = Characteristic.deserialize(json)

      assert.ok(characteristic instanceof Characteristic.Name)
    })

    it('should deserialize json carrying malformed permissions, on either branch', () => {
      const consoleWarnSpy = mock.method(console, 'warn', () => {})
      const perms = [null, Perms.NOTIFY] as unknown as Perms[]
      const json: SerializedCharacteristic = {
        displayName: 'Name',
        UUID: '00000023-0000-1000-8000-0026BB765291',
        eventOnlyCharacteristic: false,
        value: 'New Name!',
        props: { format: Formats.STRING, perms, maxLen: 64 },
      }

      // A restore reaches setProps whether or not the cached json names a constructor, so both routes out of a poisoned cache have to survive it.
      assert.deepEqual(Characteristic.deserialize(json).props.perms, perms)
      assert.deepEqual(Characteristic.deserialize({ ...json, constructorName: 'Name' }).props.perms, perms)

      consoleWarnSpy.mock.restore()
    })
  })

  describe('undefined string in characteristic error warnings', () => {
    it('setValue should emit "Unknown error" when validateUserInput throws an object without a message', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      // The validation throws a value that is no `Error`, and for such a value the warning says "Unknown error".
      mock.method(characteristic as any, 'validateUserInput', () => {
        // eslint-disable-next-line no-throw-literal -- a plugin throwing something that is not an Error
        throw {}
      })

      const warnings: { type: CharacteristicWarningType, message: string }[] = []
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (type, message) => {
        warnings.push({ type, message })
      })

      characteristic.setValue('anything')

      const errorWarnings = warnings.filter(w => w.type === CharacteristicWarningType.ERROR_MESSAGE)
      assert.equal(errorWarnings.length, 1)
      assert.equal(errorWarnings[0].message, 'Unknown error')
      assert.notEqual(errorWarnings[0].message, 'undefined')
    })

    it('setValue should preserve a real Error message when validateUserInput throws an Error', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      mock.method(characteristic as any, 'validateUserInput', () => {
        throw new Error('validation failed: bad value')
      })

      const warnings: { type: CharacteristicWarningType, message: string }[] = []
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (type, message) => {
        warnings.push({ type, message })
      })

      characteristic.setValue('anything')

      const errorWarnings = warnings.filter(w => w.type === CharacteristicWarningType.ERROR_MESSAGE)
      assert.equal(errorWarnings.length, 1)
      assert.equal(errorWarnings[0].message, 'validation failed: bad value')
    })

    it('updateValue should emit "Unknown error" when validateUserInput throws an object without a message', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      mock.method(characteristic as any, 'validateUserInput', () => {
        // eslint-disable-next-line no-throw-literal -- a plugin throwing something that is not an Error
        throw {}
      })

      const warnings: { type: CharacteristicWarningType, message: string }[] = []
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (type, message) => {
        warnings.push({ type, message })
      })

      characteristic.updateValue('anything')

      const errorWarnings = warnings.filter(w => w.type === CharacteristicWarningType.ERROR_MESSAGE)
      assert.equal(errorWarnings.length, 1)
      assert.equal(errorWarnings[0].message, 'Unknown error')
      assert.notEqual(errorWarnings[0].message, 'undefined')
    })
  })
})

describe('transient characteristics', () => {
  const WRITE_RESPONSE_PERMS = [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE]
  let connection: HAPConnection

  beforeEach(() => {
    connection = buildEmitterConnection()
  })

  function createTransientCharacteristic(): Characteristic {
    return createCharacteristicWithProps({
      format: Formats.TLV8,
      perms: WRITE_RESPONSE_PERMS,
      transient: true,
    })
  }

  it('keeps the flag through construction and clears it with null', () => {
    const characteristic = createTransientCharacteristic()

    assert.equal(characteristic.props.transient, true)
    assert.equal(characteristic.value, null)

    characteristic.setProps({ transient: null })

    assert.equal(characteristic.props.transient, undefined)
  })

  it('resolves an onSet write response without storing it or emitting a change', async () => {
    const characteristic = createTransientCharacteristic()
    const change = mock.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.onSet(() => 'AQEB')

    assert.equal(await characteristic.handleSetRequest('AQEC', connection), 'AQEB')
    assert.equal(characteristic.value, null)
    assert.equal(change.mock.callCount(), 0)
  })

  it('resolves an on(\'set\') write response without storing it or emitting a change', async () => {
    const characteristic = createTransientCharacteristic()
    const change = mock.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.on('set', (_value, callback) => {
      callback(undefined, 'AQEB')
    })

    assert.equal(await characteristic.handleSetRequest('AQEC', connection), 'AQEB')
    assert.equal(characteristic.value, null)
    assert.equal(change.mock.callCount(), 0)
  })

  it('stores no value and emits no change for an onSet write without a response', async () => {
    const characteristic = createTransientCharacteristic()
    const change = mock.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.onSet(mock.fn())

    assert.equal(await characteristic.handleSetRequest('AQEC', connection), undefined)
    assert.equal(characteristic.value, null)
    assert.equal(change.mock.callCount(), 0)
  })

  it('stores no value and emits no change for a write without a handler', async () => {
    const characteristic = createTransientCharacteristic()
    const change = mock.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)

    assert.equal(await characteristic.handleSetRequest('AQEC', connection), undefined)
    assert.equal(characteristic.value, null)
    assert.equal(change.mock.callCount(), 0)
  })

  it('stores no value and emits no change for an on(\'set\') write without a response', async () => {
    const characteristic = createTransientCharacteristic()
    const change = mock.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.on('set', (_value, callback) => {
      callback()
    })

    assert.equal(await characteristic.handleSetRequest('AQEC', connection), undefined)
    assert.equal(characteristic.value, null)
    assert.equal(change.mock.callCount(), 0)
  })

  it('reads the format\'s default value rather than a stored value when it has no read handler', async () => {
    const characteristic = createTransientCharacteristic()
    characteristic.value = 'AQEB'

    assert.equal(await characteristic.handleGetRequest(), '')
  })

  it('resolves an onGet value without storing it or emitting a change', async () => {
    const characteristic = createTransientCharacteristic()
    const change = mock.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.onGet(() => 'AgEA')

    assert.equal(await characteristic.handleGetRequest(connection), 'AgEA')
    assert.equal(characteristic.value, null)
    assert.equal(change.mock.callCount(), 0)
  })

  it('resolves an on(\'get\') value without storing it or emitting a change', async () => {
    const characteristic = createTransientCharacteristic()
    const change = mock.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.on(CharacteristicEventTypes.GET, (callback) => {
      callback(undefined, 'AgEA')
    })

    assert.equal(await characteristic.handleGetRequest(connection), 'AgEA')
    assert.equal(characteristic.value, null)
    assert.equal(change.mock.callCount(), 0)
  })

  it('serves the format\'s default value from the cached representation', async () => {
    const characteristic = createTransientCharacteristic()
    characteristic.iid = 1
    characteristic.value = 'AQEB'

    const json = await characteristic.toHAP(connection, false)

    assert.equal(json.value, '')
  })

  it('serves the format\'s default value when the read handler throws', async () => {
    const characteristic = createTransientCharacteristic()
    characteristic.iid = 1
    characteristic.onGet(() => {
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    })

    const json = await characteristic.toHAP(connection)

    assert.equal(json.value, '')
  })

  it('serializes no value and keeps the flag', () => {
    const characteristic = createTransientCharacteristic()
    characteristic.value = 'AQEB'

    const json = Characteristic.serialize(characteristic)

    assert.equal(json.value, null)
    assert.equal(json.props.transient, true)
  })

  it('keeps the flag through deserialize with and without a known constructor', () => {
    const json = Characteristic.serialize(createTransientCharacteristic())

    assert.equal(Characteristic.deserialize(json).props.transient, true)
    assert.equal(Characteristic.deserialize({ ...json, constructorName: 'DisplayOrder', UUID: Characteristic.DisplayOrder.UUID }).props.transient, true)
  })

  it('stores and serves an onSet write response without the flag', async () => {
    const characteristic = createCharacteristicWithProps({ format: Formats.TLV8, perms: WRITE_RESPONSE_PERMS })
    characteristic.onSet(() => 'AQEB')

    assert.equal(await characteristic.handleSetRequest('AQEC', connection), 'AQEB')
    assert.equal(characteristic.value, 'AQEB')
    assert.equal(await characteristic.handleGetRequest(), 'AQEB')
  })

  it('stores and serves an on(\'set\') write response without the flag', async () => {
    const characteristic = createCharacteristicWithProps({ format: Formats.TLV8, perms: WRITE_RESPONSE_PERMS })
    characteristic.on('set', (_value, callback) => {
      callback(undefined, 'AQEB')
    })

    assert.equal(await characteristic.handleSetRequest('AQEC', connection), 'AQEB')
    assert.equal(characteristic.value, 'AQEB')
    assert.equal(await characteristic.handleGetRequest(), 'AQEB')
  })

  it('restores no value from a cache that carries one, with and without a known constructor', () => {
    const json: SerializedCharacteristic = {
      displayName: 'Test',
      UUID: uuid.generate('Foo'),
      eventOnlyCharacteristic: false,
      value: 'AQEB',
      props: {
        format: Formats.TLV8,
        perms: WRITE_RESPONSE_PERMS,
        transient: true,
      },
    }

    assert.equal(Characteristic.deserialize(json).value, null)
    assert.equal(Characteristic.deserialize({ ...json, constructorName: 'DisplayOrder', UUID: Characteristic.DisplayOrder.UUID }).value, '')
  })

  it('holds an onSet answer for its writer, whose read answers it, while another connection and a read without one answer the default', async () => {
    const characteristic = createTransientCharacteristic()
    const other = buildEmitterConnection()
    const change = mock.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.onSet(() => 'AQEB')

    assert.equal(await characteristic.handleSetRequest('AQEC', connection), 'AQEB')
    assert.equal(await characteristic.handleGetRequest(connection), 'AQEB')
    assert.equal(await characteristic.handleGetRequest(other), '')
    assert.equal(await characteristic.handleGetRequest(), '')
    assert.equal(characteristic.value, null)
    assert.equal(change.mock.callCount(), 0)
  })

  it('holds an on(\'set\') answer for its writer, whose read answers it, while another connection and a read without one answer the default', async () => {
    const characteristic = createTransientCharacteristic()
    const other = buildEmitterConnection()
    const change = mock.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.on('set', (_value, callback) => {
      callback(undefined, 'AQEB')
    })

    assert.equal(await characteristic.handleSetRequest('AQEC', connection), 'AQEB')
    assert.equal(await characteristic.handleGetRequest(connection), 'AQEB')
    assert.equal(await characteristic.handleGetRequest(other), '')
    assert.equal(await characteristic.handleGetRequest(), '')
    assert.equal(characteristic.value, null)
    assert.equal(change.mock.callCount(), 0)
  })

  it('holds the answer of a transient characteristic without write response, resolving the write empty and warning of nothing', async () => {
    const characteristic = createCharacteristicWithProps({
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      transient: true,
    })
    const warning = mock.fn()
    characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)
    characteristic.onSet(() => 'AQEB')

    assert.equal(await characteristic.handleSetRequest('AQEC', connection), undefined)
    assert.equal(await characteristic.handleGetRequest(connection), 'AQEB')
    assert.equal(warning.mock.callCount(), 0)
  })

  it('replaces a held answer at the next answered write and releases it at an answerless, a refused, an invalid and a handlerless write', async () => {
    const characteristic = createTransientCharacteristic()
    const handler = { answer: 'AQEB' as string | undefined, refuses: false }
    characteristic.onSet(() => {
      if (handler.refuses) {
        throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
      }

      return handler.answer
    })

    await characteristic.handleSetRequest('AQEC', connection)
    handler.answer = 'AQED'
    await characteristic.handleSetRequest('AQEC', connection)

    assert.equal(await characteristic.handleGetRequest(connection), 'AQED')
    assert.equal(connection.listenerCount(HAPConnectionEvent.CLOSED), 1)

    handler.answer = undefined
    assert.equal(await characteristic.handleSetRequest('AQEC', connection), undefined)

    assert.equal(await characteristic.handleGetRequest(connection), '')

    handler.answer = 'AQEB'
    await characteristic.handleSetRequest('AQEC', connection)
    handler.refuses = true
    await assert.rejects(characteristic.handleSetRequest('AQEC', connection), (reason: unknown) => reason === HAPStatus.RESOURCE_BUSY)

    assert.equal(await characteristic.handleGetRequest(connection), '')

    handler.refuses = false
    await characteristic.handleSetRequest('AQEC', connection)
    await assert.rejects(characteristic.handleSetRequest(1, connection), (reason: unknown) => reason === HAPStatus.INVALID_VALUE_IN_REQUEST)

    assert.equal(await characteristic.handleGetRequest(connection), '')

    await characteristic.handleSetRequest('AQEC', connection)
    characteristic.removeOnSet()
    assert.equal(await characteristic.handleSetRequest('AQEC', connection), undefined)

    assert.equal(await characteristic.handleGetRequest(connection), '')
    assert.equal(connection.listenerCount(HAPConnectionEvent.CLOSED), 0)
  })

  it('releases a held answer, its close listener and its extra max-listener slot at its writer\'s close', async () => {
    const characteristic = createTransientCharacteristic()
    const limit = connection.getMaxListeners()
    characteristic.onSet(() => 'AQEB')

    await characteristic.handleSetRequest('AQEC', connection)

    assert.equal(connection.listenerCount(HAPConnectionEvent.CLOSED), 1)
    assert.equal(connection.getMaxListeners(), limit + 1)

    connection.emit(HAPConnectionEvent.CLOSED)

    assert.equal(connection.listenerCount(HAPConnectionEvent.CLOSED), 0)
    assert.equal(connection.getMaxListeners(), limit)
    assert.equal(await characteristic.handleGetRequest(connection), '')
  })

  it('holds nothing and adds no listener for a write answered after its connection closed', async () => {
    const characteristic = createTransientCharacteristic()
    characteristic.onSet(() => 'AQEB')

    connection.emit(HAPConnectionEvent.CLOSED)

    assert.equal(await characteristic.handleSetRequest('AQEC', connection), 'AQEB')
    assert.equal(connection.listenerCount(HAPConnectionEvent.CLOSED), 0)
    assert.equal(await characteristic.handleGetRequest(connection), '')
  })

  // An unpaired writer is one a server in insecure mode lets through: alive until its close, and never authenticated.
  for (const { writer, before, held } of [
    {
      before: (): void => undefined,
      held: ['AQEB', '', 1],
      writer: 'that is alive',
    },
    {
      before: (writer: HAPConnection): void => {
        writer.emit(HAPConnectionEvent.CLOSED)
      },
      held: ['', '', 0],
      writer: 'that closed before its write',
    },
  ]) {
    it(`holds a write's answer for an unpaired writer ${writer} as for a paired one, for its read alone and until its close`, async () => {
      const characteristic = createTransientCharacteristic()
      const unpaired = buildEmitterConnection('IPv6', { paired: false })
      const other = buildEmitterConnection()
      characteristic.onSet(() => 'AQEB')

      before(unpaired)
      assert.equal(await characteristic.handleSetRequest('AQEC', unpaired), 'AQEB')

      const kept = [
        await characteristic.handleGetRequest(unpaired),
        await characteristic.handleGetRequest(other),
        unpaired.listenerCount(HAPConnectionEvent.CLOSED),
      ]

      unpaired.emit(HAPConnectionEvent.CLOSED)

      assert.deepEqual([
        kept,
        await characteristic.handleGetRequest(unpaired),
        unpaired.listenerCount(HAPConnectionEvent.CLOSED),
      ], [held, '', 0])
    })
  }

  it('serves a held answer ahead of an onGet handler, which the writer\'s read does not call and another connection\'s read does', async () => {
    const characteristic = createTransientCharacteristic()
    const other = buildEmitterConnection()
    const getHandler = mock.fn(() => 'AgEA')
    characteristic.onGet(getHandler)
    characteristic.onSet(() => 'AQEB')

    await characteristic.handleSetRequest('AQEC', connection)

    assert.equal(await characteristic.handleGetRequest(connection), 'AQEB')
    assert.equal(getHandler.mock.callCount(), 0)
    assert.equal(await characteristic.handleGetRequest(other), 'AgEA')
    assert.equal(getHandler.mock.callCount(), 1)
  })

  it('answers the default to a read after a refused write when it has no read handler, never the status the write left', async () => {
    const characteristic = createTransientCharacteristic()
    characteristic.onSet(() => {
      throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
    })

    await assert.rejects(characteristic.handleSetRequest('AQEC', connection), (reason: unknown) => reason === HAPStatus.RESOURCE_BUSY)

    assert.equal(characteristic.statusCode, HAPStatus.RESOURCE_BUSY)
    assert.equal(await characteristic.handleGetRequest(connection), '')
    assert.equal(await characteristic.handleGetRequest(), '')
  })

  it('releases one connection\'s answer or every connection\'s at its release entry point, and leaves a connection holding none as it was', async () => {
    const characteristic = createTransientCharacteristic()
    const second = buildEmitterConnection()
    const idle = buildEmitterConnection()
    const limit = connection.getMaxListeners()
    const unrelated = mock.fn()
    idle.on(HAPConnectionEvent.CLOSED, unrelated)
    characteristic.onSet(() => 'AQEB')

    createTransientCharacteristic().releaseTransientAnswers(idle)

    await characteristic.handleSetRequest('AQEC', connection)
    await characteristic.handleSetRequest('AQEC', second)
    characteristic.releaseTransientAnswers(connection)

    assert.equal(connection.listenerCount(HAPConnectionEvent.CLOSED), 0)
    assert.equal(connection.getMaxListeners(), limit)
    assert.equal(await characteristic.handleGetRequest(connection), '')
    assert.equal(second.listenerCount(HAPConnectionEvent.CLOSED), 1)
    assert.equal(second.getMaxListeners(), limit + 1)
    assert.equal(await characteristic.handleGetRequest(second), 'AQEB')

    characteristic.releaseTransientAnswers(idle)

    assert.equal(idle.listenerCount(HAPConnectionEvent.CLOSED), 1)
    assert.equal(idle.getMaxListeners(), limit)

    characteristic.releaseTransientAnswers()

    assert.equal(second.listenerCount(HAPConnectionEvent.CLOSED), 0)
    assert.equal(second.getMaxListeners(), limit)
    assert.equal(await characteristic.handleGetRequest(second), '')
  })

  for (const [change, boundary] of [
    [
      'taken off',
      (characteristic: Characteristic): void => {
        characteristic.removeOnSet().releaseTransientAnswers()
      },
    ],
    [
      'replaced',
      (characteristic: Characteristic): void => {
        characteristic.onSet(() => 'AQED').releaseTransientAnswers()
      },
    ],
  ] as const) {
    it(`holds no answer for a write whose handler was ${change} while it ran, and still answers the write`, async () => {
      const characteristic = createTransientCharacteristic()
      const limit = connection.getMaxListeners()
      characteristic.onSet(() => {
        boundary(characteristic)

        return 'AQEB'
      })

      assert.equal(await characteristic.handleSetRequest('AQEC', connection), 'AQEB')
      assert.equal(await characteristic.handleGetRequest(connection), '')
      assert.equal(connection.listenerCount(HAPConnectionEvent.CLOSED), 0)
      assert.equal(connection.getMaxListeners(), limit)
    })
  }

  it('holds no answer without the Write Response permission for a write whose handler was taken off while it ran', async () => {
    const characteristic = createCharacteristicWithProps({
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      transient: true,
    })
    characteristic.onSet(() => {
      characteristic.removeOnSet().releaseTransientAnswers()

      return 'AQEB'
    })

    await characteristic.handleSetRequest('AQEC', connection)

    assert.equal(await characteristic.handleGetRequest(connection), '')
    assert.equal(connection.listenerCount(HAPConnectionEvent.CLOSED), 0)
  })
})

describe('sensitive characteristics', () => {
  function createSensitiveCharacteristic(): Characteristic {
    return createCharacteristicWithProps({
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
      sensitive: true,
    })
  }

  it('keeps the flag through construction and clears it with null', () => {
    const characteristic = createSensitiveCharacteristic()

    assert.equal(characteristic.props.sensitive, true)

    characteristic.setProps({ sensitive: null })

    assert.equal(characteristic.props.sensitive, undefined)
  })

  it('keeps the flag through serialize and deserialize with and without a known constructor', () => {
    const json = Characteristic.serialize(createSensitiveCharacteristic())

    assert.equal(json.props.sensitive, true)
    assert.equal(Characteristic.deserialize(json).props.sensitive, true)
    assert.equal(Characteristic.deserialize({ ...json, constructorName: 'DisplayOrder', UUID: Characteristic.DisplayOrder.UUID }).props.sensitive, true)
  })
})
