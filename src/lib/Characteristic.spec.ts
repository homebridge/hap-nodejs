import type {
  CharacteristicChange,
  CharacteristicGetCallback,
  CharacteristicProps,
  CharacteristicSetCallback,
  SerializedCharacteristic,
} from './Characteristic.js'
import type { HAPConnection } from './util/eventedhttp.js'

import { Buffer } from 'node:buffer'
import { beforeEach, describe, it } from 'node:test'
import util from 'node:util'

import { expect, vi } from 'vitest'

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
    expect(isValidPerms([Perms.PAIRED_READ])).toBe(true)
    expect(isValidPerms([
      Perms.PAIRED_READ,
      Perms.PAIRED_WRITE,
      Perms.NOTIFY,
      Perms.ADDITIONAL_AUTHORIZATION,
      Perms.TIMED_WRITE,
      Perms.HIDDEN,
      Perms.WRITE_RESPONSE,
    ])).toBe(true)
    // the EVENTS alias shares NOTIFY's wire value and is accepted through it
    expect(isValidPerms([Perms.EVENTS])).toBe(true)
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
      expect(isValidPerms(value)).toBe(false)
    })
  }

  it('rejects a sparse array, whose holes would serialize to null', () => {
    const sparse: (Perms | undefined)[] = [Perms.PAIRED_READ, Perms.NOTIFY]

    delete sparse[0]

    expect(isValidPerms(sparse)).toBe(false)
  })
})

describe('describePerms', () => {
  it('renders any value without throwing', () => {
    expect(describePerms([Perms.PAIRED_READ, null])).toBe('["pr",null]')
    expect(describePerms(undefined)).toBe('undefined')

    const cyclic: unknown[] = [Perms.NOTIFY]
    cyclic.push(cyclic)

    expect(typeof describePerms(cyclic)).toBe('string')
    expect(typeof describePerms([1n])).toBe('string')
  })
})

describe('Characteristic', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  describe('#setProps()', () => {
    it('should overwrite existing properties', () => {
      const characteristic = createCharacteristic(Formats.BOOL)

      const NEW_PROPS = {
        format: Formats.STRING,
        perms: [Perms.NOTIFY],
      }
      characteristic.setProps(NEW_PROPS)

      expect(characteristic.props).toEqual(NEW_PROPS)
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

        expect(warnings).toHaveLength(1)
        expect(warnings[0].type).toEqual(CharacteristicWarningType.ERROR_MESSAGE)
        expect(warnings[0].message).toMatch(/contains invalid permissions/)
        // An array the plugin declared is what the model carries, which is what the serving boundary quarantines the accessory over. A non-array
        // becomes an empty array instead, because everything downstream indexes and iterates this - see the test below.
        expect(characteristic.props.perms).toEqual(Array.isArray(perms)
          ? perms
          : [])
      })
    }

    it('substitutes an empty array for a non-array permissions value, so the array consumers stay safe', () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const characteristic = createCharacteristic(Formats.BOOL)

      // A bare string is the dangerous shape: String.prototype.includes substring-matches, so `props.perms.includes(Perms.PAIRED_READ)`
      // would answer true and silently grant read access.
      characteristic.setProps({ perms: Perms.PAIRED_READ as unknown as Perms[] })

      expect(Array.isArray(characteristic.props.perms)).toBe(true)
      expect(characteristic.props.perms.includes(Perms.PAIRED_READ)).toBe(false)
      // An empty array is still invalid, so the serving boundary quarantines the accessory rather than serving it with no permissions.
      expect(isValidPerms(characteristic.props.perms)).toBe(false)
      expect(() => characteristic.setupAdditionalAuthorization(() => true)).not.toThrow()

      consoleWarnSpy.mockRestore()
    })

    // Characterisation, not a regression test: the set lookup already rejected these, and the explicit `typeof` check in isValidPerms exists so
    // VALID_PERMS can be typed ReadonlySet<string> without casting the unknown entry back to a string.
    it('rejects a permissions entry that is not a string at all', () => {
      expect(isValidPerms([Perms.NOTIFY, 1])).toBe(false)
      expect(isValidPerms([
        Perms.NOTIFY,
        {
          toString: () => Perms.NOTIFY,
        },
      ])).toBe(false)
    })

    it('warns through the console when nothing is subscribed to the characteristic', () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const characteristic = createCharacteristic(Formats.BOOL)

      characteristic.setProps({
        perms: [null, Perms.NOTIFY] as unknown as Perms[],
      })

      expect(consoleWarnSpy).toHaveBeenCalledTimes(1)
      expect(consoleWarnSpy.mock.calls[0][0]).toMatch(/^HAP-NodeJS WARNING: \[Test \(.*\)\] characteristic contains invalid permissions/)
      // Nothing else will report this warning, and a characteristic with no service carries no accessory or service name, so the stack that the
      // event subscribers would have received has to reach the console too - it is the only thing that points at the line responsible.
      expect(consoleWarnSpy.mock.calls[0][0]).toMatch(/\nThrown at: (?:[^\n]*\n\S)*[^\n]*\n\s+(?:\S(?:[^\n]*\n\S)*[^\n]*\n\s+)*at /)
      expect(characteristic.props.perms).toEqual([null, Perms.NOTIFY])

      consoleWarnSpy.mockRestore()
    })

    it('keeps a characteristic\'s own value out of the console when nothing is subscribed', () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      // A value warning quotes the value that was rejected, and on something like PasswordSetting that value is the secret itself. The console
      // fallback exists for a malformed *declaration*, which never carries one, so a value warning on an unheard characteristic still goes nowhere.
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        maxLen: 4,
      })

      characteristic.updateValue('hunter2-the-actual-password')

      for (const spy of [consoleWarnSpy, consoleErrorSpy]) {
        for (const call of spy.mock.calls) {
          expect(String(call[0])).not.toContain('hunter2-the-actual-password')
        }
      }
      expect(consoleWarnSpy).not.toHaveBeenCalled()
      expect(consoleErrorSpy).not.toHaveBeenCalled()

      consoleWarnSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    })

    it('warns about permissions whose diagnostic cannot be JSON-serialized', () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const characteristic = createCharacteristic(Formats.BOOL)
      const cyclic: unknown[] = [Perms.NOTIFY]
      cyclic.push(cyclic)

      characteristic.setProps({ perms: cyclic as Perms[] })
      characteristic.setProps({
        perms: [1n] as unknown as Perms[],
      })

      expect(consoleWarnSpy).toHaveBeenCalledTimes(2)
      for (const call of consoleWarnSpy.mock.calls) {
        expect(typeof call[0]).toBe('string')
        expect(call[0]).toMatch(/contains invalid permissions/)
      }
      expect(characteristic.props.perms).toEqual([1n])

      consoleWarnSpy.mockRestore()
    })

    it('should fail when setting invalid value range', () => {
      const characteristic = createCharacteristic(Formats.INT)

      const setProps = (min: number, max: number) => characteristic.setProps({
        minValue: min,
        maxValue: max,
      })

      expect(() => setProps(-256, -512)).toThrow(Error)
      expect(() => setProps(0, -3)).toThrow(Error)
      expect(() => setProps(6, 0)).toThrow(Error)
      expect(() => setProps(678, 234)).toThrow(Error)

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

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      mock.mockReset()
      characteristic.setProps({
        minValue: 700,
        maxValue: 1000,
      })

      expect(characteristic.props.minValue).toEqual(0) // min for UINT8
      expect(characteristic.props.maxValue).toEqual(255) // max for UINT8
      expect(mock).toHaveBeenCalledTimes(2)

      mock.mockReset()
      characteristic.setProps({
        minValue: -1000,
        maxValue: -500,
      })

      expect(characteristic.props.minValue).toEqual(0) // min for UINT8
      expect(characteristic.props.maxValue).toEqual(255) // max for UINT8
      expect(mock).toHaveBeenCalledTimes(2)

      mock.mockReset()
      characteristic.setProps({
        minValue: 10,
        maxValue: 1000,
      })

      expect(characteristic.props.minValue).toEqual(10)
      expect(characteristic.props.maxValue).toEqual(255) // max for UINT8
      expect(mock).toHaveBeenCalledTimes(1)
    })

    it('should reject update to minValue and maxValue when minValue is greater than maxValue', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ],
      })

      expect(() => {
        characteristic.setProps({
          minValue: 1000,
          maxValue: 500,
        })
      }).toThrow()

      expect(characteristic.props.minValue).toBeUndefined()
      expect(characteristic.props.maxValue).toBeUndefined()
    })

    it('should accept update to minValue and maxValue when they are in range for format type', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ],
        minValue: 0,
        maxValue: 255,
      })

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      mock.mockReset()
      characteristic.setProps({
        minValue: 10,
        maxValue: 240,
      })

      expect(characteristic.props.minValue).toEqual(10)
      expect(characteristic.props.maxValue).toEqual(240)
      expect(mock).toHaveBeenCalledTimes(0)

      mock.mockReset()
      characteristic.setProps({
        minValue: -2147483648,
        maxValue: 2147483647,
      })

      expect(characteristic.props.minValue).toEqual(-2147483648)
      expect(characteristic.props.maxValue).toEqual(2147483647)
      expect(mock).toHaveBeenCalledTimes(0)
    })

    it('should reject non-finite numbers for minValue and maxValue for numeric characteristics', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ],
      })

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      mock.mockReset()
      characteristic.setProps({
        minValue: Number.NEGATIVE_INFINITY,
      })

      expect(characteristic.props.minValue).toEqual(undefined)
      expect(mock).toHaveBeenCalledTimes(1)
      expect(mock).toHaveBeenCalledWith(expect.stringContaining('Property \'minValue\' must be a finite number'), expect.anything())

      mock.mockReset()
      characteristic.setProps({
        maxValue: Number.POSITIVE_INFINITY,
      })

      expect(characteristic.props.maxValue).toEqual(undefined)
      expect(mock).toHaveBeenCalledTimes(1)
      expect(mock).toHaveBeenCalledWith(expect.stringContaining('Property \'maxValue\' must be a finite number'), expect.anything())
    })

    it('should reject NaN numbers for minValue and maxValue for numeric characteristics', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ],
      })

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      mock.mockReset()
      characteristic.setProps({
        minValue: NaN,
      })

      expect(characteristic.props.minValue).toEqual(undefined)
      expect(mock).toHaveBeenCalledTimes(1)
      expect(mock).toHaveBeenCalledWith(expect.stringContaining('Property \'minValue\' must be a finite number'), expect.anything())

      mock.mockReset()
      characteristic.setProps({
        maxValue: NaN,
      })

      expect(characteristic.props.maxValue).toEqual(undefined)
      expect(mock).toHaveBeenCalledTimes(1)
      expect(mock).toHaveBeenCalledWith(expect.stringContaining('Property \'maxValue\' must be a finite number'), expect.anything())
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

        const changedMock = vi.fn()
        characteristic.on(CharacteristicEventTypes.CHANGE, changedMock)
        const warningMock = vi.spyOn(characteristic, 'characteristicWarning')

        const expectNoChange = () => {
          expect(changedMock).toHaveBeenCalledTimes(0)
          expect(warningMock).toHaveBeenCalledTimes(0)
        }

        const expectChange = () => {
          expect(changedMock).toHaveBeenCalledTimes(1)
          expect(warningMock).toHaveBeenCalledTimes(1)
          expect(warningMock).toHaveBeenCalledWith(expect.anything(), CharacteristicWarningType.DEBUG_MESSAGE)
        }

        const reset = () => {
          changedMock.mockReset()
          warningMock.mockReset()
        }

        reset()

        characteristic.setProps({
          minValue: 0,
          maxValue: 100,
        })

        // a value of null must not be corrected!
        expectNoChange()

        characteristic.setValue(0)

        reset()
        characteristic.setProps({
          minValue: 10,
          maxValue: 100,
        })

        // value should be corrected to 10. If changing the min/max value bounds, users should change the value first!
        expectChange()
        expect(characteristic.value).toEqual(10)

        reset()
        characteristic.setProps({
          minValue: null,
          maxValue: null,
        })

        // unsetting min/max value restriction must not make a difference
        expectNoChange()

        reset()
        characteristic.setProps({
          validValueRanges: [20, 100],
        })

        // value should be corrected to 20
        expectChange()
        expect(characteristic.value).toEqual(20)

        reset()
        characteristic.setProps({
          validValueRanges: null,
        })

        // unsetting min/max value restriction must not make a difference
        expectNoChange()

        reset()
        characteristic.setProps({
          validValues: [1, 2, 3],
        })

        // value should be corrected to the first valid value
        expectChange()
        expect(characteristic.value).toBe(1)
      })
    }

    it('string values should be corrected on setProps call with length restrictions', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const changedMock = vi.fn()
      characteristic.on(CharacteristicEventTypes.CHANGE, changedMock)
      const warningMock = vi.spyOn(characteristic, 'characteristicWarning')

      const expectNoChange = () => {
        expect(changedMock).toHaveBeenCalledTimes(0)
        expect(warningMock).toHaveBeenCalledTimes(0)
      }

      const expectChange = () => {
        expect(changedMock).toHaveBeenCalledTimes(1)
        expect(warningMock).toHaveBeenCalledTimes(1)
        expect(warningMock).toHaveBeenCalledWith(expect.anything(), CharacteristicWarningType.DEBUG_MESSAGE)
      }

      const reset = () => {
        changedMock.mockReset()
        warningMock.mockReset()
      }

      reset()
      characteristic.setProps({
        maxLen: 256,
      })

      expectNoChange()
      expect(characteristic.value).toBeNull()

      characteristic.setValue('Hello World')

      reset()
      characteristic.setProps({
        maxLen: 5,
      })

      expectChange()
      expect(characteristic.value).toBe('Hello') // TODO string length cutting should happen on read only?

      reset()
      characteristic.setProps({
        maxLen: null,
      })

      expectNoChange()
    })

    it('should not cut an over-long string in the middle of an emoji', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ],
        maxLen: 5,
      })
      const warningMock = vi.spyOn(characteristic, 'characteristicWarning').mockImplementation(() => {})

      // the emoji takes two UTF-16 code units, the 5th and the 6th: half of it would be an invalid character
      characteristic.updateValue('Hall🔥 light')
      expect(characteristic.value).toBe('Hall')
      expect(warningMock).toHaveBeenCalledTimes(1)

      // a cut between two characters stays where it is
      characteristic.updateValue('Hello🔥')
      expect(characteristic.value).toBe('Hello')
    })

    it('setProps call should not remove error state', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const changedMock = vi.fn()
      characteristic.on(CharacteristicEventTypes.CHANGE, changedMock)
      const warningMock = vi.spyOn(characteristic, 'characteristicWarning')

      characteristic.setValue('Hello World')
      characteristic.updateValue(new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE))

      changedMock.mockReset()
      warningMock.mockReset()

      characteristic.setProps({
        maxLen: 5,
      })

      expect(changedMock).toHaveBeenCalledTimes(0)
      expect(warningMock).toHaveBeenCalledTimes(0)
      expect(characteristic.statusCode).toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    })

    it('setProps should not try to correct value if impossible', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.NOTIFY, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const changedMock = vi.fn()
      characteristic.on(CharacteristicEventTypes.CHANGE, changedMock)
      const warningMock = vi.spyOn(characteristic, 'characteristicWarning')

      characteristic.setValue('Hello World')

      changedMock.mockReset()
      warningMock.mockReset()

      characteristic.setProps({
        format: Formats.INT,
      })

      expect(changedMock).toHaveBeenCalledTimes(0)
      expect(warningMock).toHaveBeenCalledTimes(0)
      expect(characteristic.value).toEqual('Hello World')
      // when changing the format, users must change the value after changing setProps!
    })

    it('setProps must not emit a change event for event-type characteristics: ProgrammableSwitchEvent', () => {
      const switchEvent = new Characteristic.ProgrammableSwitchEvent()

      const changedMock = vi.fn()
      switchEvent.on(CharacteristicEventTypes.CHANGE, changedMock)
      const warningMock = vi.spyOn(switchEvent, 'characteristicWarning')

      switchEvent.updateValue(Characteristic.ProgrammableSwitchEvent.DOUBLE_PRESS)
      changedMock.mockReset()
      warningMock.mockReset()

      switchEvent.setProps({
        validValues: [0, 2],
      })

      expect(changedMock).toHaveBeenCalledTimes(0)
      expect(warningMock).toHaveBeenCalledTimes(0)
      expect(switchEvent.value).toEqual(1)
    })

    it('setProps must not emit a change event for event-type characteristics: ButtonEvent', () => {
      const buttonEvent = new Characteristic.ButtonEvent()

      const changedMock = vi.fn()
      buttonEvent.on(CharacteristicEventTypes.CHANGE, changedMock)
      const warningMock = vi.spyOn(buttonEvent, 'characteristicWarning')

      buttonEvent.updateValue('0000') // some empty tlv
      changedMock.mockReset()
      warningMock.mockReset()

      // we actually don't modify anything
      buttonEvent.setProps({
      })

      expect(changedMock).toHaveBeenCalledTimes(0)
      expect(warningMock).toHaveBeenCalledTimes(0)
      expect(buttonEvent.value).toEqual('0000')
    })
  })

  // Nothing refuses such a write at runtime, where a plugin written in JavaScript, or built against an earlier version of HAP-NodeJS, makes it.
  describe('a direct write to the properties, which the types refuse', () => {
    it('lands where it assigns a property', () => {
      const characteristic = createCharacteristic(Formats.INT)

      // @ts-expect-error: the property is read-only
      characteristic.props.minStep = 5

      expect(characteristic.props.minStep).toBe(5)
    })

    it('lands where it changes a list', () => {
      const characteristic = createCharacteristic(Formats.INT)

      // @ts-expect-error: the list is read-only
      characteristic.props.perms.push(Perms.NOTIFY)

      expect(characteristic.props.perms).toEqual([Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY])
    })

    it('lands where it assigns a list', () => {
      const characteristic = createCharacteristic(Formats.INT)

      // @ts-expect-error: the property is read-only
      characteristic.props.perms = [Perms.NOTIFY]

      expect(characteristic.props.perms).toEqual([Perms.NOTIFY])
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
        const handler = vi.fn(() => true)
        ;(characteristic.props as { perms: unknown }).perms = perms

        characteristic.setupAdditionalAuthorization(handler)

        expect(warnings).toEqual([
          [CharacteristicWarningType.ERROR_MESSAGE, `characteristic contains invalid permissions: ${described}`, true],
        ])
        expect(characteristic.additionalAuthorizationHandler).toBe(handler)
        expect(characteristic.props.perms).toEqual([])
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
        const handler = vi.fn(() => true)
        declare(characteristic)
        warnings.length = 0

        characteristic.setupAdditionalAuthorization(handler)

        expect(characteristic.additionalAuthorizationHandler).toBe(handler)
        expect(characteristic.props.perms).toEqual(left)
        expect(warnings).toEqual([
          [CharacteristicWarningType.ERROR_MESSAGE, `characteristic contains invalid permissions: ${JSON.stringify(left)}`, true],
        ])
      })
    }

    it('adds the permission once to valid permissions and reports nothing', () => {
      const characteristic = createCharacteristic(Formats.BOOL)
      const warnings = warningsOf(characteristic)

      characteristic.setupAdditionalAuthorization(() => true)
      characteristic.setupAdditionalAuthorization(() => true)

      expect(characteristic.props.perms).toEqual([Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.ADDITIONAL_AUTHORIZATION])
      expect(warnings).toEqual([])
    })

    it('adds nothing to declared permissions which hold the permission', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.BOOL,
        perms: [Perms.PAIRED_WRITE, Perms.ADDITIONAL_AUTHORIZATION],
      })

      characteristic.setupAdditionalAuthorization(() => true)

      expect(characteristic.props.perms).toEqual([Perms.PAIRED_WRITE, Perms.ADDITIONAL_AUTHORIZATION])
    })

    it('leaves the list a characteristic was given, and another characteristic given the same one, without the permission', () => {
      const perms = [Perms.PAIRED_READ, Perms.PAIRED_WRITE]
      const characteristic = createCharacteristicWithProps({ format: Formats.BOOL, perms })
      const other = createCharacteristicWithProps({ format: Formats.BOOL, perms })

      characteristic.setupAdditionalAuthorization(() => true)

      expect(characteristic.props.perms).toEqual([Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.ADDITIONAL_AUTHORIZATION])
      expect(other.props.perms).toEqual([Perms.PAIRED_READ, Perms.PAIRED_WRITE])
      expect(perms).toEqual([Perms.PAIRED_READ, Perms.PAIRED_WRITE])
    })

    it('adds the permission where the list the characteristic was given is frozen, and sets up the handler', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.BOOL,
        perms: Object.freeze([Perms.PAIRED_READ, Perms.PAIRED_WRITE]),
      })
      const handler = vi.fn(() => true)

      characteristic.setupAdditionalAuthorization(handler)

      expect(characteristic.props.perms).toEqual([Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.ADDITIONAL_AUTHORIZATION])
      expect(characteristic.additionalAuthorizationHandler).toBe(handler)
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
      expect(result).toEqual([2, 3, 4, 5])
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
      expect(result).toEqual([2, 4, 6, 8, 10])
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
      expect(result).toEqual([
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
        expect(result).toEqual([0, 1, 2, 3])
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
        const warning = vi.fn()
        characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

        characteristic.setProps({ minStep: minStep as number })

        expect(characteristic.props.minStep).toBe(0.5)
        expect(warning).toHaveBeenCalledTimes(1)
        expect(warning.mock.calls[0][1]).toContain('`minStep` must be a number above 0')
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
        const warning = vi.fn()
        characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

        characteristic.setProps({ minStep })

        // a published step of 0.5 lets the Home app write 21.5, which the integer format refuses
        expect(characteristic.props.minStep).toBeUndefined()
        expect(warning).toHaveBeenCalledTimes(1)
        expect(warning.mock.calls[0][1]).toContain('must be a whole number')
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
      expect(result).toEqual(validValues)
    })

    it ('should iterate over validValueRanges definition', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.PAIRED_READ],
        validValueRanges: [2, 5],
      })

      const result = Array.from(characteristic.validValuesIterator())
      expect(result).toEqual([2, 3, 4, 5])
    })

    it('should iterate over UINT8 definition', () => {
      const characteristic = createCharacteristic(Formats.UINT8)

      const result = Array.from(characteristic.validValuesIterator())
      expect(result).toEqual(Array.from(new Uint8Array(256).map((_value, i) => i)))
    })

    // we could do the same for UINT16, UINT32 and UINT64 but i think thats kind of pointless and takes to long
  })

  describe('#subscribe()', () => {
    it('correctly adds a single subscription', () => {
      const characteristic = createCharacteristic(Formats.BOOL)
      const subscribeSpy = vi.fn()
      characteristic.on(CharacteristicEventTypes.SUBSCRIBE, subscribeSpy)
      characteristic.subscribe()

      expect(subscribeSpy).toHaveBeenCalledTimes(1)
      // @ts-expect-error: private access
      expect(characteristic.subscriptions).toEqual(1)
    })

    it('correctly adds multiple subscriptions', () => {
      const characteristic = createCharacteristic(Formats.BOOL)
      const subscribeSpy = vi.fn()
      characteristic.on(CharacteristicEventTypes.SUBSCRIBE, subscribeSpy)
      characteristic.subscribe()
      characteristic.subscribe()
      characteristic.subscribe()

      expect(subscribeSpy).toHaveBeenCalledTimes(1)
      // @ts-expect-error: private access
      expect(characteristic.subscriptions).toEqual(3)
    })
  })

  describe('#unsubscribe()', () => {
    it('correctly removes a single subscription', () => {
      const characteristic = createCharacteristic(Formats.BOOL)
      const subscribeSpy = vi.fn()
      const unsubscribeSpy = vi.fn()
      characteristic.on(CharacteristicEventTypes.SUBSCRIBE, subscribeSpy)
      characteristic.on(CharacteristicEventTypes.UNSUBSCRIBE, unsubscribeSpy)
      characteristic.subscribe()
      characteristic.unsubscribe()

      expect(subscribeSpy).toHaveBeenCalledTimes(1)
      expect(unsubscribeSpy).toHaveBeenCalledTimes(1)
      // @ts-expect-error: private access
      expect(characteristic.subscriptions).toEqual(0)
    })

    it('correctly removes multiple subscriptions', () => {
      const characteristic = createCharacteristic(Formats.BOOL)
      const subscribeSpy = vi.fn()
      const unsubscribeSpy = vi.fn()
      characteristic.on(CharacteristicEventTypes.SUBSCRIBE, subscribeSpy)
      characteristic.on(CharacteristicEventTypes.UNSUBSCRIBE, unsubscribeSpy)
      characteristic.subscribe()
      characteristic.subscribe()
      characteristic.subscribe()
      characteristic.unsubscribe()
      characteristic.unsubscribe()
      characteristic.unsubscribe()

      expect(subscribeSpy).toHaveBeenCalledTimes(1)
      expect(unsubscribeSpy).toHaveBeenCalledTimes(1)
      // @ts-expect-error: private access
      expect(characteristic.subscriptions).toEqual(0)
    })
  })

  describe('#handleGetRequest()', () => {
    it('should handle special event only characteristics', () => new Promise<void>((callback) => {
      const characteristic = createCharacteristic(Formats.BOOL, Characteristic.ProgrammableSwitchEvent.UUID)

      characteristic.handleGetRequest().then(() => {
        expect(characteristic.statusCode).toEqual(HAPStatus.SUCCESS)
        expect(characteristic.value).toEqual(null)
        callback()
      })
    }))

    it('should return cached values if no listeners are registered', () => new Promise<void>((callback) => {
      const characteristic = createCharacteristic(Formats.BOOL)

      characteristic.handleGetRequest().then(() => {
        expect(characteristic.statusCode).toEqual(HAPStatus.SUCCESS)
        expect(characteristic.value).toEqual(null)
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

      const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

      // set initial known good value
      characteristic.setValue(1)

      // this should throw an error
      await expect(characteristic.handleSetRequest(undefined as unknown as boolean, null as unknown as undefined))
        .rejects
        .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

      // the existing valid value should remain
      expect(characteristic.value).toEqual(1)

      // ensure validator was actually called
      expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(1)
    })

    it('rejects invalid values for the boolean format type', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.BOOL,
        maxValue: 1,
        minValue: 0,
        minStep: 1,
        perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

      // set initial known good value
      characteristic.setValue(true)

      // numbers other than 1 or 0 should throw an error
      await expect(characteristic.handleSetRequest(20, null as unknown as undefined))
        .rejects
        .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

      // strings should throw an error
      await expect(characteristic.handleSetRequest('true', null as unknown as undefined))
        .rejects
        .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

      // the existing valid value should remain
      expect(characteristic.value).toEqual(true)

      // 0 should set the value to false
      await expect(characteristic.handleSetRequest(0, null as unknown as undefined))
        .resolves
        .toEqual(undefined)
      expect(characteristic.value).toEqual(false)

      // 1 should set the value to true
      await expect(characteristic.handleSetRequest(1, null as unknown as undefined))
        .resolves
        .toEqual(undefined)
      expect(characteristic.value).toEqual(true)

      // ensure validator was actually called
      expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(4)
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

        const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

        await characteristic.handleSetRequest(false, null as unknown as undefined)
        expect(characteristic.value).toEqual(0)

        // ensure validator was actually called
        expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(1)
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

        const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

        await characteristic.handleSetRequest(true, null as unknown as undefined)
        expect(characteristic.value).toEqual(1)

        // ensure validator was actually called
        expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(1)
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

        const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue(1)

        // this should throw an error
        await expect(characteristic.handleSetRequest('what is this!', null as unknown as undefined))
          .rejects
          .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

        // the existing valid value should remain
        expect(characteristic.value).toEqual(1)

        // ensure validator was actually called
        expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(1)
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

        const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue(1)

        // this should throw an error
        await expect(characteristic.handleSetRequest(100, null as unknown as undefined))
          .rejects
          .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

        // this should throw an error
        await expect(characteristic.handleSetRequest(-100, null as unknown as undefined))
          .rejects
          .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

        // value should revert to
        expect(characteristic.value).toEqual(1)

        // this should pass
        await expect(characteristic.handleSetRequest(0, null as unknown as undefined))
          .resolves
          .toEqual(undefined)

        // value should now be 3
        expect(characteristic.value).toEqual(0)

        // ensure validator was actually called
        expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(3)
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

        const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue(1)

        // this should throw an error
        await expect(characteristic.handleSetRequest(NaN, null as unknown as undefined))
          .rejects
          .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

        // value should revert to
        expect(characteristic.value).toEqual(1)

        // ensure validator was actually called
        expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(1)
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

        const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue(1)

        // this should throw an error
        await expect(characteristic.handleSetRequest(Infinity, null as unknown as undefined))
          .rejects
          .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

        // value should revert to
        expect(characteristic.value).toEqual(1)

        // ensure validator was actually called
        expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(1)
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

        const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue(1)

        // this should throw an error
        await expect(characteristic.handleSetRequest(6, null as unknown as undefined))
          .rejects
          .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

        // value should revert to
        expect(characteristic.value).toEqual(1)

        // this should pass
        await expect(characteristic.handleSetRequest(3, null as unknown as undefined))
          .resolves
          .toEqual(undefined)

        // value should now be 3
        expect(characteristic.value).toEqual(3)

        // ensure validator was actually called
        expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(2)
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

        const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue(50)

        // this should throw an error
        await expect(characteristic.handleSetRequest(100, null as unknown as undefined))
          .rejects
          .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

        // this should throw an error
        await expect(characteristic.handleSetRequest(20, null as unknown as undefined))
          .rejects
          .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

        // value should still be 50
        expect(characteristic.value).toEqual(50)

        // this should pass
        await expect(characteristic.handleSetRequest(52, null as unknown as undefined))
          .resolves
          .toEqual(undefined)

        // value should now be 52
        expect(characteristic.value).toEqual(52)

        // ensure validator was actually called
        expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(3)
      })
    }

    for (const stringType of [Formats.STRING, Formats.TLV8, Formats.DATA]) {
      it('rejects non-string values for the %p format type from the client', async () => {
        const characteristic = createCharacteristicWithProps({
          format: stringType,
          perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        })

        const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

        // set initial known good value
        characteristic.setValue('some string')

        // numbers should throw an error
        await expect(characteristic.handleSetRequest(1234, null as unknown as undefined))
          .rejects
          .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

        // booleans should throw an error
        await expect(characteristic.handleSetRequest(false, null as unknown as undefined))
          .rejects
          .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

        // the existing valid value should remain
        expect(characteristic.value).toEqual('some string')

        // strings should pass
        await expect(characteristic.handleSetRequest('some other test string', null as unknown as undefined))
          .resolves
          .toEqual(undefined)

        // value should now be updated
        expect(characteristic.value).toEqual('some other test string')

        // ensure validator was actually called
        expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(3)
      })
    }

    it('should accept Formats.FLOAT with precision provided by client', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

      // set initial known good value
      characteristic.setValue(0.0005)

      // the existing valid value should remain
      expect(characteristic.value).toEqual(0.0005)

      // should allow float
      await expect(characteristic.handleSetRequest(0.0001005, null as unknown as undefined))
        .resolves
        .toEqual(undefined)

      // value should now be updated
      expect(characteristic.value).toEqual(0.0001005)

      // ensure validator was actually called
      expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(1)
    })

    it('should accept negative floats in range for Formats.FLOAT provided by the client', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        minValue: -1000,
        maxValue: 1000,
      })

      const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

      // should allow negative float
      await expect(characteristic.handleSetRequest(-0.013, null as unknown as undefined))
        .resolves
        .toEqual(undefined)

      // value should now be updated
      expect(characteristic.value).toEqual(-0.013)

      // ensure validator was actually called
      expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(1)
    })

    it('rejects string values exceeding the max length from the client', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        maxLen: 5,
        perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

      // set initial known good value
      characteristic.setValue('abcde')

      // should reject strings that are to long
      await expect(characteristic.handleSetRequest('this is to long', null as unknown as undefined))
        .rejects
        .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

      // the existing valid value should remain
      expect(characteristic.value).toEqual('abcde')

      // strings should pass
      await expect(characteristic.handleSetRequest('abc', null as unknown as undefined))
        .resolves
        .toEqual(undefined)

      // value should now be updated
      expect(characteristic.value).toEqual('abc')

      // ensure validator was actually called
      expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(2)
    })

    it('rejects data values exceeding the max length from the client', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.DATA,
        maxDataLen: 5,
        perms: [Perms.EVENTS, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const validateClientSuppliedValueMock = vi.spyOn(characteristic, 'validateClientSuppliedValue')

      // set initial known good value
      characteristic.setValue('abcde')

      // should reject strings that are to long
      await expect(characteristic.handleSetRequest('this is to long', null as unknown as undefined))
        .rejects
        .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)

      // the existing valid value should remain
      expect(characteristic.value).toEqual('abcde')

      // strings should pass
      await expect(characteristic.handleSetRequest('abc', null as unknown as undefined))
        .resolves
        .toEqual(undefined)

      // value should now be updated
      expect(characteristic.value).toEqual('abc')

      // ensure validator was actually called
      expect(validateClientSuppliedValueMock).toHaveBeenCalledTimes(2)
    })
  })

  it('should word the warning about a too short Model without the warning type, and pass the type on', () => {
    const characteristic = new Characteristic.Model()
    characteristic.updateValue('Model 1')
    const warning = vi.fn()
    characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

    // @ts-expect-error: private access
    characteristic.validateUserInput('X', CharacteristicWarningType.ERROR_MESSAGE)

    expect(warning).toHaveBeenCalledTimes(1)
    const [type, message] = warning.mock.calls[0]
    expect(type).toEqual(CharacteristicWarningType.ERROR_MESSAGE)
    expect(message).toMatch(/ignoring new value$/)
    expect(message).not.toContain('[Model]')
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

    expect(replacement.props.maxValue).toBe(5)
    expect(original.props.maxValue).toBe(100)
    expect(original.props.perms).toEqual([Perms.PAIRED_READ, Perms.NOTIFY])
    expect(original.props.validValues).toEqual([1, 2, 3])
  })

  it('should leave the object passed to setProps unchanged', () => {
    const characteristic = createCharacteristic(Formats.STRING)
    const props = { maxLen: 999, minValue: -5 }

    characteristic.setProps(props)

    expect(props).toEqual({ maxLen: 999, minValue: -5 })
    expect(characteristic.props.maxLen).toBe(256)
    expect(characteristic.props.minValue).toBeUndefined()
  })

  describe('a string characteristic which is given no string', () => {
    for (const value of [undefined, {}, true]) {
      it(`should stay empty, and not hold the text of ${JSON.stringify(value)}, when it had no value`, () => {
        const characteristic = new Characteristic('Text', uuid.generate('text without a value'), {
          format: Formats.STRING,
          perms: [Perms.PAIRED_READ, Perms.NOTIFY],
        })
        characteristic.value = null
        const warning = vi.fn()
        characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

        characteristic.updateValue(value as unknown as string)

        expect(characteristic.value).toBe('')
        expect(warning).toHaveBeenCalledTimes(1)
      })
    }

    it('should keep its value when it had one', () => {
      const characteristic = createCharacteristic(Formats.STRING)
      characteristic.updateValue('Living Room')

      characteristic.updateValue(undefined as unknown as string)

      expect(characteristic.value).toBe('Living Room')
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
        const handler = vi.fn()
        characteristic.onSet(handler)

        await expect(characteristic.handleSetRequest(1.5, {} as HAPConnection)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
        expect(handler).not.toHaveBeenCalled()

        await characteristic.handleSetRequest(2, {} as HAPConnection)
        expect(handler).toHaveBeenCalledTimes(1)
      })
    }

    it('should be accepted for the format float', async () => {
      const characteristic = createCharacteristic(Formats.FLOAT)

      await characteristic.handleSetRequest(1.5, {} as HAPConnection)

      expect(characteristic.value).toBe(1.5)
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
        const warning = vi.fn()
        characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

        characteristic.updateValue(maxValue)

        expect(characteristic.value).toBe(maxValue)
        expect(warning).not.toHaveBeenCalled()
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

      expect(characteristic.value).toBe(24)
    })

    it('should validate an integer property', () => {
      const VALUE = 1024
      const characteristic = createCharacteristic(Formats.INT)
      // @ts-expect-error: private access
      expect(characteristic.validateUserInput(VALUE)).toEqual(VALUE)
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
      expect(characteristic.validateUserInput(VALUE)).toEqual(VALUE)
    })

    it('should validate a UINT8 property', () => {
      const VALUE = 10
      const characteristic = createCharacteristic(Formats.UINT8)
      // @ts-expect-error: private access
      expect(characteristic.validateUserInput(VALUE)).toEqual(VALUE)
    })

    it('should validate a UINT16 property', () => {
      const VALUE = 10
      const characteristic = createCharacteristic(Formats.UINT16)
      // @ts-expect-error: private access
      expect(characteristic.validateUserInput(VALUE)).toEqual(VALUE)
    })

    it('should validate a UINT32 property', () => {
      const VALUE = 10
      const characteristic = createCharacteristic(Formats.UINT32)
      // @ts-expect-error: private access
      expect(characteristic.validateUserInput(VALUE)).toEqual(VALUE)
    })

    it('should validate a UINT64 property', () => {
      const VALUE = 10
      const characteristic = createCharacteristic(Formats.UINT64)
      // @ts-expect-error: private access
      expect(characteristic.validateUserInput(VALUE)).toEqual(VALUE)
    })

    it('should validate a boolean property', () => {
      const VALUE = true
      const characteristic = createCharacteristic(Formats.BOOL)
      // @ts-expect-error: private access
      expect(characteristic.validateUserInput(VALUE)).toEqual(VALUE)
    })

    it('should validate a string property', () => {
      const VALUE = 'Test'
      const characteristic = createCharacteristic(Formats.STRING)
      // @ts-expect-error: private access
      expect(characteristic.validateUserInput(VALUE)).toEqual(VALUE)
    })

    it('should validate a data property', () => {
      const VALUE = Buffer.from('Hello my good friend. Have a nice day!', 'ascii').toString('base64')
      const characteristic = createCharacteristic(Formats.DATA)
      // @ts-expect-error: private access
      expect(characteristic.validateUserInput(VALUE)).toEqual(VALUE)
    })

    it('should validate a TLV8 property', () => {
      const VALUE = ''
      const characteristic = createCharacteristic(Formats.TLV8)
      // @ts-expect-error: private access
      expect(characteristic.validateUserInput(VALUE)).toEqual(VALUE)
    })

    it('should validate boolean inputs', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.BOOL,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      characteristic.setValue(true)
      expect(characteristic.value).toEqual(true)

      characteristic.setValue(false)
      expect(characteristic.value).toEqual(false)

      characteristic.setValue(1)
      expect(characteristic.value).toEqual(true)

      characteristic.setValue(0)
      expect(characteristic.value).toEqual(false)

      characteristic.setValue('1')
      expect(characteristic.value).toEqual(true)

      characteristic.setValue('true')
      expect(characteristic.value).toEqual(true)

      characteristic.setValue('0')
      expect(characteristic.value).toEqual(false)

      characteristic.setValue('false')
      expect(characteristic.value).toEqual(false)

      characteristic.setValue({ some: 'object' })
      expect(characteristic.value).toEqual(false)
      expect(mock).toHaveBeenCalledTimes(1)
    })

    it('should validate boolean inputs when value is undefined', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.BOOL,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      characteristic.setValue(undefined as unknown as boolean)
      expect(characteristic.value).toEqual(false)
      expect(mock).toHaveBeenCalledTimes(1)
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

        const mock = vi.spyOn(characteristic, 'characteristicWarning')

        characteristic.setValue(1)
        expect(characteristic.value).toEqual(1)

        // round to nearest valid value, trigger warning
        mock.mockReset()
        characteristic.setValue(-100)
        expect(characteristic.value).toEqual(0)
        expect(mock).toHaveBeenCalledTimes(1)

        // round to nearest valid value, trigger warning
        mock.mockReset()
        characteristic.setValue(200)
        expect(characteristic.value).toEqual(100)
        expect(mock).toHaveBeenCalledTimes(1)

        // parse string
        mock.mockReset()
        characteristic.setValue('50')
        expect(characteristic.value).toEqual(50)
        expect(mock).toHaveBeenCalledTimes(0)

        // handle NaN from non-numeric string, restore last known value, trigger warning
        mock.mockReset()
        characteristic.setValue(50)
        characteristic.setValue('SOME STRING')
        expect(characteristic.value).toEqual(50)
        expect(mock).toHaveBeenCalledTimes(1)
        expect(mock).toHaveBeenCalledWith('characteristic value expected valid finite number and received "NaN" (number)', 'warn-message')

        // handle NaN: number from number value
        mock.mockReset()
        characteristic.setValue(50)
        characteristic.setValue(NaN)
        expect(characteristic.value).toEqual(50)
        expect(mock).toHaveBeenCalledTimes(1)
        expect(mock).toHaveBeenCalledWith('characteristic value expected valid finite number and received "NaN" (number)', 'warn-message')

        // handle object, restore last known value, trigger warning
        mock.mockReset()
        characteristic.setValue(50)
        characteristic.setValue({ some: 'object' })
        expect(characteristic.value).toEqual(50)
        expect(mock).toHaveBeenCalledTimes(1)

        // handle boolean - true -> 1
        mock.mockReset()
        characteristic.setValue(true)
        expect(characteristic.value).toEqual(1)
        expect(mock).toHaveBeenCalledTimes(0)

        // handle boolean - false -> 0
        mock.mockReset()
        characteristic.setValue(false)
        expect(characteristic.value).toEqual(0)
        expect(mock).toHaveBeenCalledTimes(0)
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

        const mock = vi.spyOn(characteristic, 'characteristicWarning')

        // undefined values should be set to the minValue if not yet set
        mock.mockReset()
        characteristic.setValue(undefined as unknown as boolean)
        expect(characteristic.value).toEqual(0)
        expect(mock).toHaveBeenCalledTimes(1)

        // undefined values should be set to the existing value if set
        mock.mockReset()
        characteristic.setValue(50)
        characteristic.setValue(undefined as unknown as boolean)
        expect(characteristic.value).toEqual(50)
        expect(mock).toHaveBeenCalledTimes(1)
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
        expect(characteristic.value).toEqual(100)

        characteristic.setValue(0.1)
        expect(characteristic.value).toEqual(0)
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
      expect(adjustedMaxValue).toEqual(24) // maxValue should be adjusted to 24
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
      expect(quantizedValue).toEqual(24) // value should be quantized to 24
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
      expect(truncatedValue).toEqual(10) // value should be truncated to minValue 10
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
      expect(truncatedValue).toEqual(24) // value should be truncated to adjusted maxValue 24
    })

    it('should not round floats for Formats.FLOAT', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        minValue: 0,
        maxValue: 100,
      })

      characteristic.setValue(99.5)
      expect(characteristic.value).toEqual(99.5)

      characteristic.setValue(0.1)
      expect(characteristic.value).toEqual(0.1)
    })

    it('should accept Formats.FLOAT with non-defined min/max value', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        minStep: 0.01,
        perms: [Perms.PAIRED_READ, Perms.NOTIFY],
      }, uuid.generate('051'))

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      mock.mockReset()
      characteristic.updateValue(0.09)
      expect(characteristic.value).toEqual(0.09)
      expect(mock).toHaveBeenCalledTimes(0)
    })

    it('should validate Formats.FLOAT with precision', () => {
      const characteristic = new Characteristic.CurrentAmbientLightLevel()

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      mock.mockReset()
      characteristic.setValue(0)
      expect(characteristic.value).toEqual(0.0001)
      expect(mock).toHaveBeenCalledTimes(1)

      mock.mockReset()
      characteristic.setValue(0.0001)
      expect(characteristic.value).toEqual(0.0001)
      expect(mock).toHaveBeenCalledTimes(0)

      mock.mockReset()
      characteristic.setValue('0.0001')
      expect(characteristic.value).toEqual(0.0001)
      expect(mock).toHaveBeenCalledTimes(0)

      mock.mockReset()
      characteristic.setValue(100000.00000001)
      expect(characteristic.value).toEqual(100000)
      expect(mock).toHaveBeenCalledTimes(1)

      mock.mockReset()
      characteristic.setValue(100000)
      expect(characteristic.value).toEqual(100000)
      expect(mock).toHaveBeenCalledTimes(0)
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
        expect(characteristic.value).toEqual(desiredValue)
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
        expect(characteristic.value).toEqual(desiredValue)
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
        expect(characteristic.value).toEqual(desiredValue)
      }
    })

    it('should allow negative floats in range for Formats.FLOAT', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        minValue: -1000,
        maxValue: 1000,
      })

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      mock.mockReset()
      characteristic.setValue(-0.013)
      expect(characteristic.value).toEqual(-0.013)
      expect(mock).toHaveBeenCalledTimes(0)
    })

    it('should not allow non-finite floats in range for Formats.FLOAT', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.FLOAT,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      mock.mockReset()
      characteristic.setValue(Infinity)
      expect(characteristic.value).toEqual(0)
      expect(mock).toHaveBeenCalledTimes(1)

      mock.mockReset()
      characteristic.setValue(Number.POSITIVE_INFINITY)
      expect(characteristic.value).toEqual(0)
      expect(mock).toHaveBeenCalledTimes(1)

      mock.mockReset()
      characteristic.setValue(Number.NEGATIVE_INFINITY)
      expect(characteristic.value).toEqual(0)
      expect(mock).toHaveBeenCalledTimes(1)
    })

    it('should validate string inputs', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        maxLen: 15,
      })

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      // valid string
      mock.mockReset()
      characteristic.setValue('ok string')
      expect(characteristic.value).toEqual('ok string')
      expect(mock).toHaveBeenCalledTimes(0)

      // number - convert to string - trigger warning
      mock.mockReset()
      characteristic.setValue(12345)
      expect(characteristic.value).toEqual('12345')
      expect(mock).toHaveBeenCalledTimes(1)

      // not a string or number, use last known good value and trigger warning
      mock.mockReset()
      characteristic.setValue('ok string')
      characteristic.setValue({ ok: 'an object' })
      expect(characteristic.value).toEqual('ok string')
      expect(mock).toHaveBeenCalledTimes(1)

      // max length exceeded
      mock.mockReset()
      characteristic.setValue('this string exceeds the max length allowed')
      expect(characteristic.value).toEqual('this string exc')
      expect(mock).toHaveBeenCalledTimes(1)
    })

    it('should validate string inputs when undefined', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.STRING,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        maxLen: 15,
      })

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      // undefined values leave the string empty if no valid value is set yet (and not the text "undefined")
      mock.mockReset()
      characteristic.setValue(undefined as unknown as boolean)
      expect(characteristic.value).toEqual('')
      expect(mock).toHaveBeenCalledTimes(1)

      // undefined values should revert back to last known good value if set
      mock.mockReset()
      characteristic.setValue('ok string')
      characteristic.setValue(undefined as unknown as boolean)
      expect(characteristic.value).toEqual('ok string')
      expect(mock).toHaveBeenCalledTimes(1)
    })

    it('should validate data type inputs', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.DATA,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        maxDataLen: 15,
      })

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      // valid data
      mock.mockReset()
      characteristic.setValue('some data')
      expect(characteristic.value).toEqual('some data')
      expect(mock).toHaveBeenCalledTimes(0)

      // not valid data
      mock.mockReset()
      characteristic.setValue({ some: 'data' })
      expect(mock).toHaveBeenCalledTimes(1)

      // max length exceeded
      mock.mockReset()
      characteristic.setValue('this string exceeds the max length allowed')
      expect(mock).toHaveBeenCalledTimes(1)
    })

    it('should handle null inputs correctly for scalar Apple characteristics', () => {
      const characteristic = new Characteristic('CurrentTemperature', Characteristic.CurrentTemperature.UUID, {
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        format: Formats.FLOAT,
        minValue: 0,
        maxValue: 100,
      })

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      // if the initial value is null, validation should set a valid default
      mock.mockReset()
      characteristic.setValue(null as unknown as boolean)
      expect(characteristic.value).toEqual(0)
      expect(mock).toHaveBeenCalledTimes(2)

      // if the value has been previously set, and null is received, the previous value should be returned,
      mock.mockReset()
      characteristic.setValue(50)
      characteristic.setValue(null as unknown as boolean)
      expect(characteristic.value).toEqual(50)
      expect(mock).toHaveBeenCalledTimes(1)
    })

    it('should handle null inputs for an Apple characteristic built with its UUID in lowercase as it does in capitals', () => {
      const characteristic = new Characteristic('CurrentTemperature', Characteristic.CurrentTemperature.UUID.toLowerCase(), {
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        format: Formats.FLOAT,
        minValue: 0,
        maxValue: 100,
      })

      characteristic.setValue(50)

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      characteristic.setValue(null as unknown as boolean)
      expect(characteristic.value).toEqual(50)
      expect(mock).toHaveBeenCalledTimes(1)
    })

    it('should take null for Programmable Switch Event built with its UUID in lowercase as it does in capitals', () => {
      const characteristic = new Characteristic('ProgrammableSwitchEvent', Characteristic.ProgrammableSwitchEvent.UUID.toLowerCase(), {
        perms: [Perms.PAIRED_READ, Perms.NOTIFY],
        format: Formats.UINT8,
        minValue: 0,
        maxValue: 2,
      })

      characteristic.setValue(1)

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      characteristic.setValue(null as unknown as boolean)
      expect(characteristic.value).toBeNull()
      expect(mock).toHaveBeenCalledTimes(0)
    })

    it('should handle null inputs correctly for scalar non-scalar Apple characteristics', () => {
      const characteristicTLV = new SelectedRTPStreamConfiguration()
      const characteristicData = new Characteristic('Data characteristic', Characteristic.SupportedRTPConfiguration.UUID, {
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        format: Formats.DATA,
      })

      const exampleString = 'Example String' // data and tlv8 are both string based

      const mock = vi.spyOn(characteristicTLV, 'characteristicWarning')

      // null is a valid value for tlv8 format
      mock.mockReset()
      characteristicTLV.setValue(exampleString)
      expect(characteristicTLV.value).toEqual(exampleString)
      characteristicTLV.setValue(null as unknown as string)
      expect(characteristicTLV.value).toEqual(null)
      expect(mock).toHaveBeenCalledTimes(0)

      // null is a valid value for data format
      mock.mockReset()
      characteristicData.setValue(exampleString)
      expect(characteristicData.value).toEqual(exampleString)
      characteristicData.setValue(null as unknown as string)
      expect(characteristicData.value).toEqual(null)
      expect(mock).toHaveBeenCalledTimes(0)
    })

    it('should handle null inputs correctly for non-Apple characteristics', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      })

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      // if the initial value is null, still allow null for non-Apple characteristics
      mock.mockReset()
      characteristic.setValue(null as unknown as boolean)
      expect(characteristic.value).toEqual(null)
      expect(mock).toHaveBeenCalledTimes(0)

      // if the value has been previously set, and null is received, still allow null for non-Apple characteristics
      mock.mockReset()
      characteristic.setValue(50)
      characteristic.setValue(null as unknown as boolean)
      expect(characteristic.value).toEqual(null)
      expect(mock).toHaveBeenCalledTimes(0)
    })
  })

  describe('#getDefaultValue()', () => {
    it('should get the correct default value for a boolean property', () => {
      const characteristic = createCharacteristic(Formats.BOOL)
      // @ts-expect-error: private access
      expect(characteristic.getDefaultValue()).toEqual(false)
    })

    it('should get the correct default value for a string property', () => {
      const characteristic = createCharacteristic(Formats.STRING)
      // @ts-expect-error: private access
      expect(characteristic.getDefaultValue()).toEqual('')
    })

    it('should get the correct default value for a data property', () => {
      const characteristic = createCharacteristic(Formats.DATA)
      // @ts-expect-error: private access
      expect(characteristic.getDefaultValue()).toEqual('')
    })

    it('should get the correct default value for a TLV8 property', () => {
      const characteristic = createCharacteristic(Formats.TLV8)
      // @ts-expect-error: private access
      expect(characteristic.getDefaultValue()).toEqual('')
    })

    it('should get the correct default value a UINT8 property without minValue', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.UINT8,
        perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
      })
      // @ts-expect-error: private access
      expect(characteristic.getDefaultValue()).toEqual(0)
      expect(characteristic.value).toEqual(null) // null if never set
    })

    it('should get the correct default value a UINT8 property with minValue', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.UINT8,
        perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
        minValue: 50,
      })
      // @ts-expect-error: private access
      expect(characteristic.getDefaultValue()).toEqual(50)
      expect(characteristic.value).toEqual(null) // null if never set
    })

    it('should get the correct default value a INT property without minValue', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
      })
      // @ts-expect-error: private access
      expect(characteristic.getDefaultValue()).toEqual(0)
      expect(characteristic.value).toEqual(null) // null if never set
    })

    it('should get the correct default value a INT property with minValue', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
        minValue: 50,
      })
      // @ts-expect-error: private access
      expect(characteristic.getDefaultValue()).toEqual(50)
      expect(characteristic.value).toEqual(null) // null if never set
    })

    it('should get the correct default value for the current temperature characteristic', () => {
      const characteristic = new Characteristic.CurrentTemperature()
      // @ts-expect-error: private access
      expect(characteristic.getDefaultValue()).toEqual(0)
      expect(characteristic.value).toEqual(0)
    })

    it('should get the default value from the first item in the validValues prop', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
        validValues: [5, 4, 3, 2],
      })

      // @ts-expect-error: private access
      expect(characteristic.getDefaultValue()).toEqual(5)
      expect(characteristic.value).toEqual(null) // null if never set
    })

    it('should get the default value from minValue prop if set', () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.INT,
        perms: [Perms.TIMED_WRITE, Perms.PAIRED_READ],
        minValue: 100,
        maxValue: 255,
      })

      // @ts-expect-error: private access
      expect(characteristic.getDefaultValue()).toEqual(100)
      expect(characteristic.value).toEqual(null) // null if never set
    })
  })

  describe(`@${CharacteristicEventTypes.GET}`, () => {
    it('should call any listeners for the event', () => new Promise<void>((callback) => {
      const characteristic = createCharacteristic(Formats.STRING)

      const listenerCallback = vi.fn()

      characteristic.handleGetRequest().then(() => {
        characteristic.on(CharacteristicEventTypes.GET, listenerCallback)
        characteristic.handleGetRequest()
        expect(listenerCallback).toHaveBeenCalledTimes(1)
        callback()
      })
    }))

    it('should handle GET event errors gracefully when using on(\'get\')', async () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      // throw HapStatusError - should not trigger characteristic warning
      mock.mockReset()
      characteristic.removeAllListeners('get')
      characteristic.on('get', (callback) => {
        callback(new HapStatusError(HAPStatus.RESOURCE_BUSY))
      })
      await expect(characteristic.handleGetRequest()).rejects.toEqual(HAPStatus.RESOURCE_BUSY)
      expect(characteristic.statusCode).toEqual(HAPStatus.RESOURCE_BUSY)
      expect(mock).toHaveBeenCalledTimes(0)

      // throw number - should not trigger characteristic warning
      mock.mockReset()
      characteristic.removeAllListeners('get')
      characteristic.on('get', (callback) => {
        callback(HAPStatus.RESOURCE_BUSY)
      })
      await expect(characteristic.handleGetRequest()).rejects.toEqual(HAPStatus.RESOURCE_BUSY)
      expect(characteristic.statusCode).toEqual(HAPStatus.RESOURCE_BUSY)
      expect(mock).toHaveBeenCalledTimes(0)

      // throw out of range number - should convert status code to SERVICE_COMMUNICATION_FAILURE
      mock.mockReset()
      characteristic.removeAllListeners('get')
      characteristic.on('get', (callback) => {
        callback(234234234234 as HAPStatus)
      })
      await expect(characteristic.handleGetRequest()).rejects.toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.statusCode).toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(mock).toHaveBeenCalledTimes(0)

      // throw other error - callback style getters should still not trigger warning when error is passed in
      mock.mockReset()
      characteristic.removeAllListeners('get')
      characteristic.on('get', (callback) => {
        callback(new Error('Something else'))
      })
      await expect(characteristic.handleGetRequest()).rejects.toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.statusCode).toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(mock).toHaveBeenCalledTimes(0)
    })

    it('should reject, not throw into the plugin, when a later on(\'get\') callback supplies an illegal value', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.DATA,
        perms: [Perms.PAIRED_READ],
      })
      const warning = vi.spyOn(characteristic, 'characteristicWarning')
      let answer: CharacteristicGetCallback | undefined
      characteristic.on('get', (callback) => {
        answer = callback // the plugin answers later, from its own code
      })

      const result = characteristic.handleGetRequest()
      expect(() => answer!(null, undefined)).not.toThrow()
      await expect(result).rejects.toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.statusCode).toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('An illegal value was supplied by the read handler'),
        CharacteristicWarningType.WARN_MESSAGE, expect.anything())
    })
  })

  describe('onGet handler', () => {
    it('should ignore GET event handler when onGet was specified', async () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const listenerCallback = vi.fn().mockImplementation((callback) => {
        callback(undefined, 'OddValue')
      })
      const handlerMock = vi.fn()

      characteristic.onGet(() => {
        handlerMock()
        return 'CurrentValue'
      })
      characteristic.on(CharacteristicEventTypes.GET, listenerCallback)
      const value = await characteristic.handleGetRequest()

      expect(value).toEqual('CurrentValue')
      expect(handlerMock).toHaveBeenCalledTimes(1)
      expect(listenerCallback).toHaveBeenCalledTimes(0)
    })

    it('should handle GET event errors gracefully when using the onGet handler', async () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      // throw HapStatusError - should not trigger characteristic warning
      mock.mockReset()
      characteristic.onGet(() => {
        throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      })
      await expect(characteristic.handleGetRequest()).rejects.toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.statusCode).toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(mock).toHaveBeenCalledTimes(0)

      // throw number - should not trigger characteristic warning
      mock.mockReset()
      characteristic.onGet(() => {
        throw HAPStatus.SERVICE_COMMUNICATION_FAILURE
      })
      await expect(characteristic.handleGetRequest()).rejects.toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.statusCode).toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(mock).toHaveBeenCalledTimes(0)

      // throw out of range number - should convert status code to SERVICE_COMMUNICATION_FAILURE
      mock.mockReset()
      characteristic.onGet(() => {
        // eslint-disable-next-line no-throw-literal -- a plugin throwing something that is not an Error
        throw 234234234234
      })
      await expect(characteristic.handleGetRequest()).rejects.toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.statusCode).toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(mock).toHaveBeenCalledTimes(0)

      // throw other error - should trigger characteristic warning
      mock.mockReset()
      characteristic.onGet(() => {
        throw new Error('A Random Error')
      })
      await expect(characteristic.handleGetRequest()).rejects.toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.statusCode).toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(mock).toHaveBeenCalledTimes(1)
    })
  })

  describe(`@${CharacteristicEventTypes.SET}`, () => {
    it('should call any listeners for the event', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const VALUE = 'NewValue'
      const listenerCallback = vi.fn()

      characteristic.handleSetRequest(VALUE)
      characteristic.on(CharacteristicEventTypes.SET, listenerCallback)
      characteristic.handleSetRequest(VALUE)

      expect(listenerCallback).toHaveBeenCalledTimes(1)
    })

    it('should handle SET event errors gracefully when using on(\'set\')', async () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      // throw HapStatusError - should not trigger characteristic warning
      mock.mockReset()
      characteristic.removeAllListeners('set')
      characteristic.on('set', (_value, callback) => {
        callback(new HapStatusError(HAPStatus.RESOURCE_BUSY))
      })
      await expect(characteristic.handleSetRequest('hello')).rejects.toEqual(HAPStatus.RESOURCE_BUSY)
      expect(characteristic.statusCode).toEqual(HAPStatus.RESOURCE_BUSY)
      expect(mock).toHaveBeenCalledTimes(0)

      // throw number - should not trigger characteristic warning
      mock.mockReset()
      characteristic.removeAllListeners('set')
      characteristic.on('set', (_value, callback) => {
        callback(HAPStatus.RESOURCE_BUSY)
      })
      await expect(characteristic.handleSetRequest('hello')).rejects.toEqual(HAPStatus.RESOURCE_BUSY)
      expect(characteristic.statusCode).toEqual(HAPStatus.RESOURCE_BUSY)
      expect(mock).toHaveBeenCalledTimes(0)

      // throw out of range number - should convert status code to SERVICE_COMMUNICATION_FAILURE
      mock.mockReset()
      characteristic.removeAllListeners('set')
      characteristic.on('set', (_value, callback) => {
        callback(234234234234 as HAPStatus)
      })
      await expect(characteristic.handleSetRequest('hello')).rejects.toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.statusCode).toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(mock).toHaveBeenCalledTimes(0)

      // throw other error - callback style setters should still not trigger warning when error is passed in
      mock.mockReset()
      characteristic.removeAllListeners('set')
      characteristic.on('set', (_value, callback) => {
        callback(new Error('Something else'))
      })
      await expect(characteristic.handleSetRequest('hello')).rejects.toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.statusCode).toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(mock).toHaveBeenCalledTimes(0)
    })

    it('should reject, not throw into the plugin, when a later on(\'set\') callback supplies an illegal write response', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.DATA,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
        maxDataLen: 4,
      })
      const warning = vi.spyOn(characteristic, 'characteristicWarning')
      let answer: CharacteristicSetCallback | undefined
      characteristic.on('set', (_value, callback) => {
        answer = callback // the plugin answers later, from its own code
      })

      const result = characteristic.handleSetRequest('AA==')
      await new Promise(resolve => setImmediate(resolve))
      expect(() => answer!(null, 'AAAAAAAA')).not.toThrow()
      await expect(result).rejects.toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.statusCode).toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('An illegal write response value was supplied by the write handler'),
        CharacteristicWarningType.WARN_MESSAGE, expect.anything())
    })
  })

  describe('onSet handler', () => {
    it('should ignore SET event handler when onSet was specified', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const listenerCallback = vi.fn()
      const handlerMock = vi.fn()

      characteristic.onSet((value) => {
        handlerMock(value)
        expect(value).toEqual('NewValue')
      })
      characteristic.on(CharacteristicEventTypes.SET, listenerCallback)
      characteristic.handleSetRequest('NewValue')

      expect(handlerMock).toHaveBeenCalledTimes(1)
      expect(listenerCallback).toHaveBeenCalledTimes(0)
    })

    it('should keep the error state when a client write is refused', async () => {
      const characteristic = createCharacteristicWithProps({
        format: Formats.UINT8,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        maxValue: 10,
      })
      characteristic.updateValue(3)
      characteristic.updateValue(new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE))
      expect(characteristic.statusCode).toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

      await expect(characteristic.handleSetRequest(999, {} as HAPConnection)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect(characteristic.statusCode).toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

      // a write which is accepted clears it
      await characteristic.handleSetRequest(5, {} as HAPConnection)
      expect(characteristic.statusCode).toBe(HAPStatus.SUCCESS)
    })

    it('should keep the error state when an event notification has an invalid value', () => {
      const characteristic = createCharacteristic(Formats.DATA)
      characteristic.updateValue(new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE))

      expect(() => characteristic.sendEventNotification(undefined as unknown as string)).toThrow()
      expect(characteristic.statusCode).toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    })

    for (const response of [0, 4]) {
      it(`should pass a write response of ${response} to the setValue callback`, async () => {
        const characteristic = createCharacteristicWithProps({
          format: Formats.UINT8,
          perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
        })
        characteristic.onSet(() => response)

        const callback = vi.fn()
        characteristic.setValue(5, callback)
        await waitFor(() => expect(callback).toHaveBeenCalled())

        expect(callback).toHaveBeenCalledExactlyOnceWith(null, response)
      })
    }

    it('should handle SET event errors gracefully when using onSet handler', async () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const mock = vi.spyOn(characteristic, 'characteristicWarning')

      // throw HapStatusError - should not trigger characteristic warning
      mock.mockReset()
      characteristic.onSet(() => {
        throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
      })
      await expect(characteristic.handleSetRequest('hello')).rejects.toEqual(HAPStatus.RESOURCE_BUSY)
      expect(characteristic.statusCode).toEqual(HAPStatus.RESOURCE_BUSY)
      expect(mock).toHaveBeenCalledTimes(0)

      // throw number - should not trigger characteristic warning
      mock.mockReset()
      characteristic.onSet(() => {
        throw HAPStatus.RESOURCE_BUSY
      })
      await expect(characteristic.handleSetRequest('hello')).rejects.toEqual(HAPStatus.RESOURCE_BUSY)
      expect(characteristic.statusCode).toEqual(HAPStatus.RESOURCE_BUSY)
      expect(mock).toHaveBeenCalledTimes(0)

      // throw out of range number - should convert status code to SERVICE_COMMUNICATION_FAILURE
      mock.mockReset()
      characteristic.onSet(() => {
        // eslint-disable-next-line no-throw-literal -- a plugin throwing something that is not an Error
        throw 234234234234
      })
      await expect(characteristic.handleSetRequest('hello')).rejects.toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.statusCode).toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(mock).toHaveBeenCalledTimes(0)

      // throw other error - should trigger characteristic warning
      mock.mockReset()
      characteristic.onSet(() => {
        throw new Error('A Random Error')
      })
      await expect(characteristic.handleSetRequest('hello')).rejects.toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.statusCode).toEqual(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(mock).toHaveBeenCalledTimes(1)
    })
  })

  describe(`@${CharacteristicEventTypes.CHANGE}`, () => {
    it('should call listeners for the event when the characteristic is event-only, and the value is set', () => new Promise<void>((callback) => {
      const characteristic = createCharacteristic(Formats.STRING, Characteristic.ProgrammableSwitchEvent.UUID)

      const VALUE = 'NewValue'
      const listenerCallback = vi.fn()
      const setValueCallback = vi.fn()

      characteristic.setValue(VALUE, () => {
        setValueCallback()

        characteristic.on(CharacteristicEventTypes.CHANGE, listenerCallback)
        characteristic.setValue(VALUE, () => {
          setValueCallback()

          expect(listenerCallback).toHaveBeenCalledTimes(1)
          expect(setValueCallback).toHaveBeenCalledTimes(2)
          callback()
        })
      })
    }))

    it('should call any listeners for the event when the characteristic is event-only, and the value is updated', () => {
      const characteristic = createCharacteristic(Formats.STRING)
      // characteristic.eventOnlyCharacteristic = true;

      const VALUE = 'NewValue'
      const listenerCallback = vi.fn()
      const updateValueCallback = vi.fn()

      characteristic.on(CharacteristicEventTypes.CHANGE, listenerCallback)
      // noinspection JSDeprecatedSymbols
      characteristic.updateValue(VALUE, updateValueCallback)

      expect(listenerCallback).toHaveBeenCalledTimes(1)
      expect(updateValueCallback).toHaveBeenCalledTimes(1)
    })

    it('should call the change listener with proper context when supplied as second argument to updateValue', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const VALUE = 'NewValue'
      const CONTEXT = 'Context'

      const listener = vi.fn().mockImplementation((change: CharacteristicChange) => {
        expect(change.newValue).toEqual(VALUE)
        expect(change.context).toEqual(CONTEXT)
      })

      characteristic.on(CharacteristicEventTypes.CHANGE, listener)
      characteristic.updateValue(VALUE, CONTEXT)

      expect(listener).toHaveBeenCalledTimes(1)
    })

    it('should call the change listener with proper context when supplied as second argument to setValue', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const VALUE = 'NewValue'
      const CONTEXT = 'Context'

      const listener = vi.fn().mockImplementation((change: CharacteristicChange) => {
        expect(change.newValue).toEqual(VALUE)
        expect(change.context).toEqual(CONTEXT)
      })

      characteristic.on(CharacteristicEventTypes.CHANGE, listener)
      characteristic.setValue(VALUE, CONTEXT)

      expect(listener).toHaveBeenCalledTimes(1)
    })
  })

  describe(`@${CharacteristicEventTypes.SUBSCRIBE}`, () => {
    it('should call any listeners for the event', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const cb = vi.fn()

      characteristic.on(CharacteristicEventTypes.SUBSCRIBE, cb)
      characteristic.subscribe()

      expect(cb).toHaveBeenCalledTimes(1)
    })
  })

  describe(`@${CharacteristicEventTypes.UNSUBSCRIBE}`, () => {
    it('should call any listeners for the event', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const cb = vi.fn()

      characteristic.subscribe()
      characteristic.on(CharacteristicEventTypes.UNSUBSCRIBE, cb)
      characteristic.unsubscribe()

      expect(cb).toHaveBeenCalledTimes(1)
    })

    it('should not call any listeners for the event if none are registered', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      const cb = vi.fn()

      characteristic.on(CharacteristicEventTypes.UNSUBSCRIBE, cb)
      characteristic.unsubscribe()

      expect(cb).not.toHaveBeenCalled()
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
      expect(json).toEqual({
        displayName: characteristic.displayName,
        UUID: characteristic.UUID,
        props,
        value: 'TestValue',
        eventOnlyCharacteristic: true,
      })
    })

    it('should serialize characteristic with proper constructor name', () => {
      const characteristic = new Characteristic.Name()
      characteristic.updateValue('New Name!')

      const json = Characteristic.serialize(characteristic)
      expect(json).toEqual({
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
      expect(json.constructorName).toEqual('Version')

      const restored = Characteristic.deserialize(json)

      expect(restored.UUID).toEqual(customUUID)
      expect(restored).not.toBeInstanceOf(Characteristic.Version)
    })

    it('should restore a definition as its own class, and ignore names which are no definition', () => {
      const json = JSON.parse(JSON.stringify(Characteristic.serialize(new Characteristic.Version())))

      expect(Characteristic.deserialize(json)).toBeInstanceOf(Characteristic.Version)

      // inherited from EventEmitter and from Function: neither is a characteristic class
      for (const constructorName of ['EventEmitter', 'Formats', 'Bind']) {
        const restored = Characteristic.deserialize({ ...json, constructorName })
        expect(restored.UUID).toEqual(Characteristic.Version.UUID)
      }
    })

    it('should deserialize legacy json from homebridge', () => {
      const json = JSON.parse('{"displayName": "On", "UUID": "00000025-0000-1000-8000-0026BB765291", '
        + '"props": {"format": "int", "unit": "seconds", "minValue": 4, "maxValue": 6, "minStep": 0.1, "perms": ["pr", "pw", "ev"]}, '
        + '"value": false, "eventOnlyCharacteristic": false}')
      const characteristic = Characteristic.deserialize(json)

      expect(characteristic.displayName).toEqual(json.displayName)
      expect(characteristic.UUID).toEqual(json.UUID)
      // a minStep which is not a whole number is not restored for an integer format: published, it let the Home app write
      // values the format refuses
      const { minStep, ...props } = json.props
      expect(minStep).toBe(0.1)
      expect(characteristic.props).toEqual(props)
      expect(characteristic.value).toEqual(json.value)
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

      expect(characteristic.displayName).toEqual(json.displayName)
      expect(characteristic.UUID).toEqual(json.UUID)
      expect(characteristic.props).toEqual(json.props)
      expect(characteristic.value).toEqual(json.value)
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

      expect(characteristic instanceof Characteristic.Name).toBeTruthy()
    })

    it('should deserialize json carrying malformed permissions, on either branch', () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const perms = [null, Perms.NOTIFY] as unknown as Perms[]
      const json: SerializedCharacteristic = {
        displayName: 'Name',
        UUID: '00000023-0000-1000-8000-0026BB765291',
        eventOnlyCharacteristic: false,
        value: 'New Name!',
        props: { format: Formats.STRING, perms, maxLen: 64 },
      }

      // A restore reaches setProps whether or not the cached json names a constructor, so both routes out of a poisoned cache have to survive it.
      expect(Characteristic.deserialize(json).props.perms).toEqual(perms)
      expect(Characteristic.deserialize({ ...json, constructorName: 'Name' }).props.perms).toEqual(perms)

      consoleWarnSpy.mockRestore()
    })
  })

  describe('undefined string in characteristic error warnings', () => {
    it('setValue should emit "Unknown error" when validateUserInput throws an object without a message', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      // throw a non-Error (no `message` property) — without the fix this
      // produced `error?.message + ""` === "undefined" in the warning text

      vi.spyOn(characteristic as any, 'validateUserInput').mockImplementation(() => {
        // eslint-disable-next-line no-throw-literal -- a plugin throwing something that is not an Error
        throw {}
      })

      const warnings: { type: CharacteristicWarningType, message: string }[] = []
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (type, message) => {
        warnings.push({ type, message })
      })

      characteristic.setValue('anything')

      const errorWarnings = warnings.filter(w => w.type === CharacteristicWarningType.ERROR_MESSAGE)
      expect(errorWarnings.length).toBe(1)
      expect(errorWarnings[0].message).toBe('Unknown error')
      expect(errorWarnings[0].message).not.toBe('undefined')
    })

    it('setValue should preserve a real Error message when validateUserInput throws an Error', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      vi.spyOn(characteristic as any, 'validateUserInput').mockImplementation(() => {
        throw new Error('validation failed: bad value')
      })

      const warnings: { type: CharacteristicWarningType, message: string }[] = []
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (type, message) => {
        warnings.push({ type, message })
      })

      characteristic.setValue('anything')

      const errorWarnings = warnings.filter(w => w.type === CharacteristicWarningType.ERROR_MESSAGE)
      expect(errorWarnings.length).toBe(1)
      expect(errorWarnings[0].message).toBe('validation failed: bad value')
    })

    it('updateValue should emit "Unknown error" when validateUserInput throws an object without a message', () => {
      const characteristic = createCharacteristic(Formats.STRING)

      vi.spyOn(characteristic as any, 'validateUserInput').mockImplementation(() => {
        // eslint-disable-next-line no-throw-literal -- a plugin throwing something that is not an Error
        throw {}
      })

      const warnings: { type: CharacteristicWarningType, message: string }[] = []
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (type, message) => {
        warnings.push({ type, message })
      })

      characteristic.updateValue('anything')

      const errorWarnings = warnings.filter(w => w.type === CharacteristicWarningType.ERROR_MESSAGE)
      expect(errorWarnings.length).toBe(1)
      expect(errorWarnings[0].message).toBe('Unknown error')
      expect(errorWarnings[0].message).not.toBe('undefined')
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

    expect(characteristic.props.transient).toBe(true)
    expect(characteristic.value).toBeNull()

    characteristic.setProps({ transient: null })

    expect(characteristic.props.transient).toBeUndefined()
  })

  it('resolves an onSet write response without storing it or emitting a change', async () => {
    const characteristic = createTransientCharacteristic()
    const change = vi.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.onSet(() => 'AQEB')

    await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBe('AQEB')
    expect(characteristic.value).toBeNull()
    expect(change).not.toHaveBeenCalled()
  })

  it('resolves an on(\'set\') write response without storing it or emitting a change', async () => {
    const characteristic = createTransientCharacteristic()
    const change = vi.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.on('set', (_value, callback) => {
      callback(undefined, 'AQEB')
    })

    await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBe('AQEB')
    expect(characteristic.value).toBeNull()
    expect(change).not.toHaveBeenCalled()
  })

  it('stores no value and emits no change for an onSet write without a response', async () => {
    const characteristic = createTransientCharacteristic()
    const change = vi.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.onSet(vi.fn())

    await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBeUndefined()
    expect(characteristic.value).toBeNull()
    expect(change).not.toHaveBeenCalled()
  })

  it('stores no value and emits no change for a write without a handler', async () => {
    const characteristic = createTransientCharacteristic()
    const change = vi.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)

    await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBeUndefined()
    expect(characteristic.value).toBeNull()
    expect(change).not.toHaveBeenCalled()
  })

  it('stores no value and emits no change for an on(\'set\') write without a response', async () => {
    const characteristic = createTransientCharacteristic()
    const change = vi.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.on('set', (_value, callback) => {
      callback()
    })

    await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBeUndefined()
    expect(characteristic.value).toBeNull()
    expect(change).not.toHaveBeenCalled()
  })

  it('reads the format\'s default value rather than a stored value when it has no read handler', async () => {
    const characteristic = createTransientCharacteristic()
    characteristic.value = 'AQEB'

    await expect(characteristic.handleGetRequest()).resolves.toBe('')
  })

  it('resolves an onGet value without storing it or emitting a change', async () => {
    const characteristic = createTransientCharacteristic()
    const change = vi.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.onGet(() => 'AgEA')

    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('AgEA')
    expect(characteristic.value).toBeNull()
    expect(change).not.toHaveBeenCalled()
  })

  it('resolves an on(\'get\') value without storing it or emitting a change', async () => {
    const characteristic = createTransientCharacteristic()
    const change = vi.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.on(CharacteristicEventTypes.GET, (callback) => {
      callback(undefined, 'AgEA')
    })

    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('AgEA')
    expect(characteristic.value).toBeNull()
    expect(change).not.toHaveBeenCalled()
  })

  it('serves the format\'s default value from the cached representation', async () => {
    const characteristic = createTransientCharacteristic()
    characteristic.iid = 1
    characteristic.value = 'AQEB'

    const json = await characteristic.toHAP(connection, false)

    expect(json.value).toBe('')
  })

  it('serves the format\'s default value when the read handler throws', async () => {
    const characteristic = createTransientCharacteristic()
    characteristic.iid = 1
    characteristic.onGet(() => {
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    })

    const json = await characteristic.toHAP(connection)

    expect(json.value).toBe('')
  })

  it('serializes no value and keeps the flag', () => {
    const characteristic = createTransientCharacteristic()
    characteristic.value = 'AQEB'

    const json = Characteristic.serialize(characteristic)

    expect(json.value).toBeNull()
    expect(json.props.transient).toBe(true)
  })

  it('keeps the flag through deserialize with and without a known constructor', () => {
    const json = Characteristic.serialize(createTransientCharacteristic())

    expect(Characteristic.deserialize(json).props.transient).toBe(true)
    expect(Characteristic.deserialize({ ...json, constructorName: 'DisplayOrder', UUID: Characteristic.DisplayOrder.UUID }).props.transient).toBe(true)
  })

  it('stores and serves an onSet write response without the flag', async () => {
    const characteristic = createCharacteristicWithProps({ format: Formats.TLV8, perms: WRITE_RESPONSE_PERMS })
    characteristic.onSet(() => 'AQEB')

    await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBe('AQEB')
    expect(characteristic.value).toBe('AQEB')
    await expect(characteristic.handleGetRequest()).resolves.toBe('AQEB')
  })

  it('stores and serves an on(\'set\') write response without the flag', async () => {
    const characteristic = createCharacteristicWithProps({ format: Formats.TLV8, perms: WRITE_RESPONSE_PERMS })
    characteristic.on('set', (_value, callback) => {
      callback(undefined, 'AQEB')
    })

    await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBe('AQEB')
    expect(characteristic.value).toBe('AQEB')
    await expect(characteristic.handleGetRequest()).resolves.toBe('AQEB')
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

    expect(Characteristic.deserialize(json).value).toBeNull()
    expect(Characteristic.deserialize({ ...json, constructorName: 'DisplayOrder', UUID: Characteristic.DisplayOrder.UUID }).value).toBe('')
  })

  it('holds an onSet answer for its writer, whose read answers it, while another connection and a read without one answer the default', async () => {
    const characteristic = createTransientCharacteristic()
    const other = buildEmitterConnection()
    const change = vi.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.onSet(() => 'AQEB')

    await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBe('AQEB')
    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('AQEB')
    await expect(characteristic.handleGetRequest(other)).resolves.toBe('')
    await expect(characteristic.handleGetRequest()).resolves.toBe('')
    expect(characteristic.value).toBeNull()
    expect(change).not.toHaveBeenCalled()
  })

  it('holds an on(\'set\') answer for its writer, whose read answers it, while another connection and a read without one answer the default', async () => {
    const characteristic = createTransientCharacteristic()
    const other = buildEmitterConnection()
    const change = vi.fn()
    characteristic.on(CharacteristicEventTypes.CHANGE, change)
    characteristic.on('set', (_value, callback) => {
      callback(undefined, 'AQEB')
    })

    await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBe('AQEB')
    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('AQEB')
    await expect(characteristic.handleGetRequest(other)).resolves.toBe('')
    await expect(characteristic.handleGetRequest()).resolves.toBe('')
    expect(characteristic.value).toBeNull()
    expect(change).not.toHaveBeenCalled()
  })

  it('holds the answer of a transient characteristic without write response, resolving the write empty and warning of nothing', async () => {
    const characteristic = createCharacteristicWithProps({
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      transient: true,
    })
    const warning = vi.fn()
    characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)
    characteristic.onSet(() => 'AQEB')

    await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBeUndefined()
    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('AQEB')
    expect(warning).not.toHaveBeenCalled()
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

    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('AQED')
    expect(connection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(1)

    handler.answer = undefined
    await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBeUndefined()

    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('')

    handler.answer = 'AQEB'
    await characteristic.handleSetRequest('AQEC', connection)
    handler.refuses = true
    await expect(characteristic.handleSetRequest('AQEC', connection)).rejects.toBe(HAPStatus.RESOURCE_BUSY)

    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('')

    handler.refuses = false
    await characteristic.handleSetRequest('AQEC', connection)
    await expect(characteristic.handleSetRequest(1, connection)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)

    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('')

    await characteristic.handleSetRequest('AQEC', connection)
    characteristic.removeOnSet()
    await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBeUndefined()

    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('')
    expect(connection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
  })

  it('releases a held answer, its close listener and its extra max-listener slot at its writer\'s close', async () => {
    const characteristic = createTransientCharacteristic()
    const limit = connection.getMaxListeners()
    characteristic.onSet(() => 'AQEB')

    await characteristic.handleSetRequest('AQEC', connection)

    expect(connection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(1)
    expect(connection.getMaxListeners()).toBe(limit + 1)

    connection.emit(HAPConnectionEvent.CLOSED)

    expect(connection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
    expect(connection.getMaxListeners()).toBe(limit)
    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('')
  })

  it('holds nothing and adds no listener for a write answered after its connection closed', async () => {
    const characteristic = createTransientCharacteristic()
    characteristic.onSet(() => 'AQEB')

    connection.emit(HAPConnectionEvent.CLOSED)

    await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBe('AQEB')
    expect(connection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('')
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
      await expect(characteristic.handleSetRequest('AQEC', unpaired)).resolves.toBe('AQEB')

      const kept = [
        await characteristic.handleGetRequest(unpaired),
        await characteristic.handleGetRequest(other),
        unpaired.listenerCount(HAPConnectionEvent.CLOSED),
      ]

      unpaired.emit(HAPConnectionEvent.CLOSED)

      expect([
        kept,
        await characteristic.handleGetRequest(unpaired),
        unpaired.listenerCount(HAPConnectionEvent.CLOSED),
      ]).toEqual([held, '', 0])
    })
  }

  it('serves a held answer ahead of an onGet handler, which the writer\'s read does not call and another connection\'s read does', async () => {
    const characteristic = createTransientCharacteristic()
    const other = buildEmitterConnection()
    const getHandler = vi.fn(() => 'AgEA')
    characteristic.onGet(getHandler)
    characteristic.onSet(() => 'AQEB')

    await characteristic.handleSetRequest('AQEC', connection)

    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('AQEB')
    expect(getHandler).not.toHaveBeenCalled()
    await expect(characteristic.handleGetRequest(other)).resolves.toBe('AgEA')
    expect(getHandler).toHaveBeenCalledTimes(1)
  })

  it('answers the default to a read after a refused write when it has no read handler, never the status the write left', async () => {
    const characteristic = createTransientCharacteristic()
    characteristic.onSet(() => {
      throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
    })

    await expect(characteristic.handleSetRequest('AQEC', connection)).rejects.toBe(HAPStatus.RESOURCE_BUSY)

    expect(characteristic.statusCode).toBe(HAPStatus.RESOURCE_BUSY)
    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('')
    await expect(characteristic.handleGetRequest()).resolves.toBe('')
  })

  it('releases one connection\'s answer or every connection\'s at its release entry point, and leaves a connection holding none as it was', async () => {
    const characteristic = createTransientCharacteristic()
    const second = buildEmitterConnection()
    const idle = buildEmitterConnection()
    const limit = connection.getMaxListeners()
    const unrelated = vi.fn()
    idle.on(HAPConnectionEvent.CLOSED, unrelated)
    characteristic.onSet(() => 'AQEB')

    createTransientCharacteristic().releaseTransientAnswers(idle)

    await characteristic.handleSetRequest('AQEC', connection)
    await characteristic.handleSetRequest('AQEC', second)
    characteristic.releaseTransientAnswers(connection)

    expect(connection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
    expect(connection.getMaxListeners()).toBe(limit)
    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('')
    expect(second.listenerCount(HAPConnectionEvent.CLOSED)).toBe(1)
    expect(second.getMaxListeners()).toBe(limit + 1)
    await expect(characteristic.handleGetRequest(second)).resolves.toBe('AQEB')

    characteristic.releaseTransientAnswers(idle)

    expect(idle.listenerCount(HAPConnectionEvent.CLOSED)).toBe(1)
    expect(idle.getMaxListeners()).toBe(limit)

    characteristic.releaseTransientAnswers()

    expect(second.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
    expect(second.getMaxListeners()).toBe(limit)
    await expect(characteristic.handleGetRequest(second)).resolves.toBe('')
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

      await expect(characteristic.handleSetRequest('AQEC', connection)).resolves.toBe('AQEB')
      await expect(characteristic.handleGetRequest(connection)).resolves.toBe('')
      expect(connection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
      expect(connection.getMaxListeners()).toBe(limit)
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

    await expect(characteristic.handleGetRequest(connection)).resolves.toBe('')
    expect(connection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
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

    expect(characteristic.props.sensitive).toBe(true)

    characteristic.setProps({ sensitive: null })

    expect(characteristic.props.sensitive).toBeUndefined()
  })

  it('keeps the flag through serialize and deserialize with and without a known constructor', () => {
    const json = Characteristic.serialize(createSensitiveCharacteristic())

    expect(json.props.sensitive).toBe(true)
    expect(Characteristic.deserialize(json).props.sensitive).toBe(true)
    expect(Characteristic.deserialize({ ...json, constructorName: 'DisplayOrder', UUID: Characteristic.DisplayOrder.UUID }).props.sensitive).toBe(true)
  })
})
