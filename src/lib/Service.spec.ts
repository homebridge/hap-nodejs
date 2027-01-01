import type { Mock } from 'node:test'

import type { CharacteristicWarning } from './Accessory.js'
import type { SerializedService } from './Service.js'
import type { HAPConnection } from './util/eventedhttp.js'

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'

import { callArguments } from '../test-utils/callArguments.js'
import { fakeTime } from '../test-utils/clock/fakeTime.js'
import { onlyArgument } from '../test-utils/onlyArgument.js'
import { afterRow } from '../test-utils/runner/afterRow.js'
import { CharacteristicWarningType } from './Accessory.js'
import { Characteristic, CharacteristicEventTypes, Formats, Perms } from './Characteristic.js'
import { Service, ServiceEventTypes } from './Service.js'
import * as uuid from './util/uuid.js'

function createService() {
  return new Service('Test', uuid.generate('Foo'), 'subtype')
}

describe('Service', () => {
  describe('#constructor()', () => {
    it('should set the name characteristic to the display name', () => {
      const service = createService()
      assert.deepEqual(service.getCharacteristic(Characteristic.Name)!.value, 'Test')
    })

    it('should fail to load with no UUID', () => {
      assert.throws(() => new Service('Test', '', 'subtype'), (error: Error) => error.message.includes('valid UUID'))
    })
  })

  describe('#removeCharacteristic()', () => {
    it('leaves no listener of the service on the characteristic it removes, whose later change reaches no listener of the service', () => {
      const service = createService()
      const characteristic = service.addCharacteristic(Characteristic.Brightness)
      const changed = mock.fn()
      service.on(ServiceEventTypes.CHARACTERISTIC_CHANGE, changed)

      service.removeCharacteristic(characteristic)
      characteristic.updateValue(40)

      assert.deepEqual(characteristic.eventNames(), [])
      assert.equal(changed.mock.callCount(), 0)
    })

    it('keeps a listener a plugin added on the characteristic it removes', () => {
      const service = createService()
      const characteristic = service.addCharacteristic(Characteristic.Brightness)
      const heard = mock.fn()
      characteristic.on(CharacteristicEventTypes.CHANGE, heard)

      service.removeCharacteristic(characteristic)
      characteristic.updateValue(40)

      assert.equal(heard.mock.callCount(), 1)
    })

    it('tells of one change, not two, on a characteristic removed and added back', () => {
      const service = createService()
      const characteristic = service.addCharacteristic(Characteristic.Brightness)
      const changed = mock.fn()
      service.on(ServiceEventTypes.CHARACTERISTIC_CHANGE, changed)

      service.removeCharacteristic(characteristic)
      service.addCharacteristic(characteristic)
      characteristic.updateValue(40)

      assert.equal(changed.mock.callCount(), 1)
    })
  })

  describe('#setPrimaryService() and #setHiddenService()', () => {
    for (const [setter, flag] of [
      ['setPrimaryService', 'isPrimaryService'],
      ['setHiddenService', 'isHiddenService'],
    ] as const) {
      it(`reports a configuration change once where ${setter} sets the flag and once where it clears it, and none where the flag already holds the value given`, () => {
        const service = createService()
        const reported = mock.fn()
        service.on(ServiceEventTypes.SERVICE_CONFIGURATION_CHANGE, reported)

        service[setter](false)
        assert.equal(reported.mock.callCount(), 0)

        service[setter]()
        assert.equal(reported.mock.callCount(), 1)
        assert.equal(service[flag], true)

        service[setter]()
        assert.equal(reported.mock.callCount(), 1)
        assert.equal(service[flag], true)

        service[setter](false)
        assert.equal(reported.mock.callCount(), 2)
        assert.equal(service[flag], false)

        service[setter](false)
        assert.equal(reported.mock.callCount(), 2)
      })
    }
  })

  describe('#addLinkedService() and #removeLinkedService()', () => {
    it('reports a configuration change once for a first link and once for a held link\'s removal, and none for a repeated link or an unlinked removal', () => {
      const service = createService()
      const linked = new Service('Linked', uuid.generate('Bar'), 'linked')
      const reported = mock.fn()
      service.on(ServiceEventTypes.SERVICE_CONFIGURATION_CHANGE, reported)

      service.removeLinkedService(linked)
      assert.equal(reported.mock.callCount(), 0)

      service.addLinkedService(linked)
      assert.equal(reported.mock.callCount(), 1)
      assert.deepEqual(service.linkedServices, [linked])

      service.addLinkedService(linked)
      assert.equal(reported.mock.callCount(), 1)
      assert.deepEqual(service.linkedServices, [linked])

      service.removeLinkedService(linked)
      assert.equal(reported.mock.callCount(), 2)
      assert.deepEqual(service.linkedServices, [])

      service.removeLinkedService(linked)
      assert.equal(reported.mock.callCount(), 2)
    })
  })

  describe('a characteristic\'s warning', () => {
    // The console's warning and error lines, each spied on and quiet until the row finishes.
    function spiedConsole(): { error: Mock<typeof console.error>, warn: Mock<typeof console.warn> } {
      const error = mock.method(console, 'error', () => {})
      const warn = mock.method(console, 'warn', () => {})

      afterRow(() => {
        error.mock.restore()
        warn.mock.restore()
      })

      return { error, warn }
    }

    it('prints a declaration warning of a characteristic on a service on no accessory as one console line, the characteristic\'s own with its stack', () => {
      const { warn } = spiedConsole()
      const service = createService()
      const characteristic = service.addCharacteristic(Characteristic.Brightness)
      const told: { message: string, stack?: string }[] = []
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (_type, message, stack) => {
        told.push({ message, stack })
      })

      characteristic.setProps({
        perms: [null, Perms.NOTIFY] as unknown as Perms[],
      })

      assert.equal(told.length, 1)
      assert.match(told[0].message, /^characteristic contains invalid permissions/)
      assert.match(told[0].stack!, /\n\s+at /)
      assert.deepEqual(callArguments(warn), [
        [`HAP-NodeJS WARNING: [${characteristic.displayName} (${characteristic.UUID})] ${told[0].message}\nThrown at: `
          + `${told[0].stack}`],
      ])
    })

    it('prints no warning quoting a value of a characteristic on a service on no accessory', () => {
      const { error, warn } = spiedConsole()
      const service = createService()
      const characteristic = service.addCharacteristic(new Characteristic('Secret', uuid.generate('a secret'), {
        format: Formats.STRING,
        maxLen: 4,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
      }))
      const told: string[] = []
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (_type, message) => {
        told.push(message)
      })

      characteristic.updateValue('a synthetic secret')

      assert.equal(told.length, 1)
      assert.ok(told[0].includes('a synthetic secret'))
      assert.equal(warn.mock.callCount(), 0)
      assert.equal(error.mock.callCount(), 0)
    })

    it('prints no declaration warning of a characteristic on a service someone listens to, and hands the listener the warning', () => {
      const { warn } = spiedConsole()
      const service = createService()
      const heard: CharacteristicWarning[] = []
      service.on(ServiceEventTypes.CHARACTERISTIC_WARNING, (warning) => {
        heard.push(warning)
      })
      const characteristic = service.addCharacteristic(Characteristic.Brightness)

      characteristic.setProps({
        perms: [null, Perms.NOTIFY] as unknown as Perms[],
      })

      assert.equal(warn.mock.callCount(), 0)
      assert.equal(heard.length, 1)
      assert.equal(heard[0].characteristic, characteristic)
      assert.match(heard[0].message, /^characteristic contains invalid permissions/)
      assert.deepEqual(heard[0].originatorChain, ['Test', 'Brightness'])
      assert.match(heard[0].stack!, /\n\s+at /)
      assert.equal(heard[0].type, CharacteristicWarningType.ERROR_MESSAGE)
    })

    it('prints the warning of a characteristic the service does not list as one console line with its stack, once, on a service on no accessory', () => {
      const { warn } = spiedConsole()
      const service = createService()
      const characteristic = service.getCharacteristic(Characteristic.Brightness)

      assert.equal(service.getCharacteristic(Characteristic.Brightness), characteristic)

      const line = onlyArgument(warn)
      assert.match(line, new RegExp(`^HAP-NodeJS WARNING: \\[Brightness \\(${characteristic.UUID}\\)\\] `
        + 'Characteristic not in required or optional characteristic section for service Service\\. Adding anyway\\.\\nThrown at: Error.*\\n\\s+at '))
    })

    it('hands the warning of a characteristic the service does not list to its listener with the stack, and prints nothing', () => {
      const { warn } = spiedConsole()
      const service = createService()
      const heard: CharacteristicWarning[] = []
      service.on(ServiceEventTypes.CHARACTERISTIC_WARNING, (warning) => {
        heard.push(warning)
      })
      const characteristic = service.getCharacteristic(Characteristic.Brightness)

      assert.equal(warn.mock.callCount(), 0)

      const { stack } = heard[0]

      assert.deepEqual(heard, [
        {
          characteristic,
          message: 'Characteristic not in required or optional characteristic section for service Service. Adding anyway.',
          originatorChain: ['Test', 'Brightness'],
          stack,
          type: CharacteristicWarningType.WARN_MESSAGE,
        },
      ])
      assert.match(stack!, /\n\s+at /)
    })
  })

  describe('#serialize', () => {
    it('should serialize service', () => {
      const service = new Service.Lightbulb('TestLight', 'subTypeLight')
      service.isHiddenService = true
      service.isPrimaryService = true

      const json = Service.serialize(service)
      assert.deepEqual(json.displayName, service.displayName)
      assert.deepEqual(json.UUID, service.UUID)
      assert.deepEqual(json.subtype, service.subtype)
      assert.deepEqual(json.hiddenService, service.isHiddenService)
      assert.deepEqual(json.primaryService, service.isPrimaryService)

      // just count the elements. If those characteristics are serialized correctly is tested in the Characteristic.spec
      assert.notEqual(service.characteristics, undefined)
      assert.deepEqual(json.characteristics.length, service.characteristics.length)
      assert.notEqual(service.optionalCharacteristics, undefined)
      assert.deepEqual(json.optionalCharacteristics!.length, service.optionalCharacteristics.length)
    })

    it('should serialize service with proper constructor name', () => {
      const service = new Service.Speaker('Speaker Name')

      const json = Service.serialize(service)
      assert.equal(json.constructorName, 'Speaker')
    })
  })

  describe('#deserialize', () => {
    it('should restore a custom class named like a definition with its own UUID', () => {
      const customUUID = 'E863F007-079E-48FF-8F27-9C2605A29F52'
      class Switch extends Service {
        constructor(displayName?: string, subtype?: string) {
          super(displayName, customUUID, subtype)
        }
      }
      const json = JSON.parse(JSON.stringify(Service.serialize(new Switch('Custom Switch'))))
      assert.deepEqual(json.constructorName, 'Switch')

      const restored = Service.deserialize(json)

      assert.deepEqual(restored.UUID, customUUID)
      assert.ok(!(restored instanceof Service.Switch))
      assert.ok(Service.deserialize(JSON.parse(JSON.stringify(Service.serialize(new Service.Switch('Real Switch'))))) instanceof Service.Switch)
    })

    it('should deserialize legacy json from homebridge', () => {
      const json = JSON.parse('{"displayName":"Test Light","UUID":"00000043-0000-1000-8000-0026BB765291",'
        + '"characteristics":[{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"Test Light","eventOnlyCharacteristic":false},'
        + '{"displayName":"On","UUID":"00000025-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"bool","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr","pw","ev"]},'
        + '"value":false,"eventOnlyCharacteristic":false}]}')
      const service = Service.deserialize(json)

      assert.deepEqual(service.displayName, json.displayName)
      assert.deepEqual(service.UUID, json.UUID)
      assert.equal(service.subtype, undefined)
      assert.deepEqual(service.isHiddenService, false)
      assert.deepEqual(service.isPrimaryService, false)

      // just count the elements. If those characteristics are serialized correctly is tested in the Characteristic.spec
      assert.notEqual(service.characteristics, undefined)
      assert.deepEqual(service.characteristics.length, 2)
      assert.notEqual(service.optionalCharacteristics, undefined)
      assert.deepEqual(service.optionalCharacteristics!.length, 0) // homebridge didn't save those
    })

    it('should deserialize complete json', () => {
      // json for a light accessory
      const json = JSON.parse('{"displayName":"TestLight","UUID":"00000043-0000-1000-8000-0026BB765291",'
        + '"subtype":"subTypeLight","hiddenService":true,"primaryService":true,'
        + '"characteristics":[{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"TestLight","accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"On","UUID":"00000025-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"bool","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr","pw","ev"]},'
        + '"value":false,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false}],'
        + '"optionalCharacteristics":[{"displayName":"Brightness","UUID":"00000008-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"int","unit":"percentage","minValue":0,"maxValue":100,"minStep":1,"perms":["pr","pw","ev"]},'
        + '"value":0,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Hue","UUID":"00000013-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"float","unit":"arcdegrees","minValue":0,"maxValue":360,"minStep":1,"perms":["pr","pw","ev"]},'
        + '"value":0,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Saturation","UUID":"0000002F-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"float","unit":"percentage","minValue":0,"maxValue":100,"minStep":1,"perms":["pr","pw","ev"]},'
        + '"value":0,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"","accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Color Temperature","UUID":"000000CE-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"uint32","unit":null,"minValue":140,"maxValue":500,"minStep":1,"perms":["pr","pw","ev"]},'
        + '"value":140,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false}]}')

      const service = Service.deserialize(json)

      assert.deepEqual(service.displayName, json.displayName)
      assert.deepEqual(service.UUID, json.UUID)
      assert.deepEqual(service.subtype, json.subtype)
      assert.deepEqual(service.isHiddenService, true)
      assert.deepEqual(service.isPrimaryService, true)

      // just count the elements. If those characteristics are serialized correctly is tested in the Characteristic.spec
      assert.notEqual(service.characteristics, undefined)
      assert.deepEqual(service.characteristics.length, 2) // On, Name
      assert.notEqual(service.optionalCharacteristics, undefined)
      assert.deepEqual(service.optionalCharacteristics!.length, 5) // as defined in the Lightbulb service
    })

    it('should deserialize from json with constructor name', () => {
      const json: SerializedService = JSON.parse('{"displayName":"Speaker Name","UUID":"00000113-0000-1000-8000-0026BB765291",'
        + '"constructorName":"Speaker","hiddenService":false,"primaryService":false,"characteristics":'
        + '[{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291","eventOnlyCharacteristic":false,"constructorName":"Name",'
        + '"value":"Speaker Name","props":{"format":"string","perms":["pr"],"maxLen":64}},{"displayName":"Mute",'
        + '"UUID":"0000011A-0000-1000-8000-0026BB765291","eventOnlyCharacteristic":false,'
        + '"constructorName":"Mute","value":false,"props":{"format":"bool","perms":["ev","pr","pw"]}}],'
        + '"optionalCharacteristics":[{"displayName":"Active","UUID":"000000B0-0000-1000-8000-0026BB765291",'
        + '"eventOnlyCharacteristic":false,"constructorName":"Active","value":0,"props":{"format":"uint8","perms":["ev","pr","pw"],'
        + '"minValue":0,"maxValue":1,"minStep":1}},{"displayName":"Volume","UUID":"00000119-0000-1000-8000-0026BB765291",'
        + '"eventOnlyCharacteristic":false,"constructorName":"Volume","value":0,"props":{"format":"uint8","perms":["ev","pr","pw"],'
        + '"unit":"percentage","minValue":0,"maxValue":100,"minStep":1}}]}')

      const service = Service.deserialize(json)

      assert.ok(service instanceof Service.Speaker)
    })
  })

  describe('#toHAP', () => {
    it('should reject, not leave an unhandled rejection, for a characteristic which cannot be represented', async () => {
      const service = new Service.Switch('Bad')
      service.addCharacteristic(new Characteristic('Bad', 'not-a-uuid', {
        format: Formats.BOOL,
        perms: [Perms.PAIRED_READ],
      }))
      service.iid = 8
      let iid = 9
      for (const characteristic of service.characteristics) {
        characteristic.iid = iid++
      }

      await assert.rejects(service.toHAP({} as HAPConnection, false), (error: Error) => error.message.includes('not a valid UUID'))
    })

    it('should reject, not throw from its timer, when a characteristic which timed out cannot be represented', async () => {
      fakeTime.install()
      try {
        const service = new Service.Switch('Slow')
        service.iid = 8
        let iid = 9
        for (const characteristic of service.characteristics) {
          characteristic.iid = iid++
        }
        service.on('characteristic-warning', () => undefined)
        const on = service.getCharacteristic(Characteristic.On)
        on.on(CharacteristicEventTypes.GET, () => undefined) // never answers

        const response = service.toHAP({} as HAPConnection)
        const settled = response.then(() => 'resolved', (error: Error) => error.message)
        mock.method(on, 'internalHAPRepresentation', () => {
          throw new Error('cannot be represented')
        })

        await fakeTime.advanceAsync(9000)
        assert.equal(await settled, 'cannot be represented')
      } finally {
        fakeTime.uninstall()
      }
    })

    it('should not keep the process alive while it waits for a slow read handler', async () => {
      fakeTime.install()
      const setTimeoutSpy = mock.method(globalThis, 'setTimeout')
      try {
        const service = new Service.Switch('Slow')
        service.iid = 8
        let iid = 9
        for (const characteristic of service.characteristics) {
          characteristic.iid = iid++
        }
        service.on('characteristic-warning', () => undefined)
        service.getCharacteristic(Characteristic.On).on(CharacteristicEventTypes.GET, () => undefined) // never answers

        const response = service.toHAP({} as HAPConnection)
        assert.equal(setTimeoutSpy.mock.callCount(), 1)
        assert.equal(setTimeoutSpy.mock.calls[0].result!.hasRef(), false) // the slow warning

        await fakeTime.advanceAsync(3000)
        assert.equal(setTimeoutSpy.mock.callCount(), 2)
        assert.equal(setTimeoutSpy.mock.calls[1].result!.hasRef(), false) // the timeout

        await fakeTime.advanceAsync(6000)
        assert.partialDeepStrictEqual(await response, { iid: 8 })
      } finally {
        setTimeoutSpy.mock.restore()
        fakeTime.uninstall()
      }
    })
  })
})
