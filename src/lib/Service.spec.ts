import type { MockInstance } from 'vitest'

import type { CharacteristicWarning } from './Accessory.js'
import type { SerializedService } from './Service.js'
import type { HAPConnection } from './util/eventedhttp.js'

import { describe, it } from 'node:test'

import { expect, vi } from 'vitest'

import { fakeTime } from '../test-utils/clock/fakeTime.js'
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
      expect(service.getCharacteristic(Characteristic.Name)!.value).toEqual('Test')
    })

    it('should fail to load with no UUID', () => {
      expect(() => new Service('Test', '', 'subtype')).toThrow('valid UUID')
    })
  })

  describe('#removeCharacteristic()', () => {
    it('leaves no listener of the service on the characteristic it removes, whose later change reaches no listener of the service', () => {
      const service = createService()
      const characteristic = service.addCharacteristic(Characteristic.Brightness)
      const changed = vi.fn()
      service.on(ServiceEventTypes.CHARACTERISTIC_CHANGE, changed)

      service.removeCharacteristic(characteristic)
      characteristic.updateValue(40)

      expect(characteristic.eventNames()).toEqual([])
      expect(changed).not.toHaveBeenCalled()
    })

    it('keeps a listener a plugin added on the characteristic it removes', () => {
      const service = createService()
      const characteristic = service.addCharacteristic(Characteristic.Brightness)
      const heard = vi.fn()
      characteristic.on(CharacteristicEventTypes.CHANGE, heard)

      service.removeCharacteristic(characteristic)
      characteristic.updateValue(40)

      expect(heard).toHaveBeenCalledOnce()
    })

    it('tells of one change, not two, on a characteristic removed and added back', () => {
      const service = createService()
      const characteristic = service.addCharacteristic(Characteristic.Brightness)
      const changed = vi.fn()
      service.on(ServiceEventTypes.CHARACTERISTIC_CHANGE, changed)

      service.removeCharacteristic(characteristic)
      service.addCharacteristic(characteristic)
      characteristic.updateValue(40)

      expect(changed).toHaveBeenCalledOnce()
    })
  })

  describe('#setPrimaryService() and #setHiddenService()', () => {
    for (const [setter, flag] of [
      ['setPrimaryService', 'isPrimaryService'],
      ['setHiddenService', 'isHiddenService'],
    ] as const) {
      it(`reports a configuration change once where ${setter} sets the flag and once where it clears it, and none where the flag already holds the value given`, () => {
        const service = createService()
        const reported = vi.fn()
        service.on(ServiceEventTypes.SERVICE_CONFIGURATION_CHANGE, reported)

        service[setter](false)
        expect(reported).not.toHaveBeenCalled()

        service[setter]()
        expect(reported).toHaveBeenCalledTimes(1)
        expect(service[flag]).toBe(true)

        service[setter]()
        expect(reported).toHaveBeenCalledTimes(1)
        expect(service[flag]).toBe(true)

        service[setter](false)
        expect(reported).toHaveBeenCalledTimes(2)
        expect(service[flag]).toBe(false)

        service[setter](false)
        expect(reported).toHaveBeenCalledTimes(2)
      })
    }
  })

  describe('#addLinkedService() and #removeLinkedService()', () => {
    it('reports a configuration change once for a first link and once for a held link\'s removal, and none for a repeated link or an unlinked removal', () => {
      const service = createService()
      const linked = new Service('Linked', uuid.generate('Bar'), 'linked')
      const reported = vi.fn()
      service.on(ServiceEventTypes.SERVICE_CONFIGURATION_CHANGE, reported)

      service.removeLinkedService(linked)
      expect(reported).not.toHaveBeenCalled()

      service.addLinkedService(linked)
      expect(reported).toHaveBeenCalledTimes(1)
      expect(service.linkedServices).toEqual([linked])

      service.addLinkedService(linked)
      expect(reported).toHaveBeenCalledTimes(1)
      expect(service.linkedServices).toEqual([linked])

      service.removeLinkedService(linked)
      expect(reported).toHaveBeenCalledTimes(2)
      expect(service.linkedServices).toEqual([])

      service.removeLinkedService(linked)
      expect(reported).toHaveBeenCalledTimes(2)
    })
  })

  describe('a characteristic\'s warning', () => {
    // The console's warning and error lines, each spied on and quiet until the row finishes.
    function spiedConsole(): { error: MockInstance<typeof console.error>, warn: MockInstance<typeof console.warn> } {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      afterRow(() => {
        error.mockRestore()
        warn.mockRestore()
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

      expect(told).toHaveLength(1)
      expect(told[0].message).toMatch(/^characteristic contains invalid permissions/)
      expect(told[0].stack).toMatch(/\n\s+at /)
      expect(warn).toHaveBeenCalledExactlyOnceWith(`HAP-NodeJS WARNING: [${characteristic.displayName} (${characteristic.UUID})] ${told[0].message}\nThrown at: `
        + `${told[0].stack}`)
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

      expect(told).toHaveLength(1)
      expect(told[0]).toContain('a synthetic secret')
      expect(warn).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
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

      expect(warn).not.toHaveBeenCalled()
      expect(heard).toHaveLength(1)
      expect(heard[0].characteristic).toBe(characteristic)
      expect(heard[0]).toMatchObject({
        message: expect.stringMatching(/^characteristic contains invalid permissions/),
        originatorChain: ['Test', 'Brightness'],
        stack: expect.stringMatching(/\n\s+at /),
        type: CharacteristicWarningType.ERROR_MESSAGE,
      })
    })

    it('prints the warning of a characteristic the service does not list as one console line with its stack, once, on a service on no accessory', () => {
      const { warn } = spiedConsole()
      const service = createService()
      const characteristic = service.getCharacteristic(Characteristic.Brightness)

      expect(service.getCharacteristic(Characteristic.Brightness)).toBe(characteristic)
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(new RegExp(`^HAP-NodeJS WARNING: \\[Brightness \\(${characteristic.UUID}\\)\\] `
        + 'Characteristic not in required or optional characteristic section for service Service\\. Adding anyway\\.\\nThrown at: Error.*\\n\\s+at ')))
    })

    it('hands the warning of a characteristic the service does not list to its listener with the stack, and prints nothing', () => {
      const { warn } = spiedConsole()
      const service = createService()
      const heard: CharacteristicWarning[] = []
      service.on(ServiceEventTypes.CHARACTERISTIC_WARNING, (warning) => {
        heard.push(warning)
      })
      const characteristic = service.getCharacteristic(Characteristic.Brightness)

      expect(warn).not.toHaveBeenCalled()
      expect(heard).toEqual([
        {
          characteristic,
          message: 'Characteristic not in required or optional characteristic section for service Service. Adding anyway.',
          originatorChain: ['Test', 'Brightness'],
          stack: expect.stringMatching(/\n\s+at /),
          type: CharacteristicWarningType.WARN_MESSAGE,
        },
      ])
    })
  })

  describe('#serialize', () => {
    it('should serialize service', () => {
      const service = new Service.Lightbulb('TestLight', 'subTypeLight')
      service.isHiddenService = true
      service.isPrimaryService = true

      const json = Service.serialize(service)
      expect(json.displayName).toEqual(service.displayName)
      expect(json.UUID).toEqual(service.UUID)
      expect(json.subtype).toEqual(service.subtype)
      expect(json.hiddenService).toEqual(service.isHiddenService)
      expect(json.primaryService).toEqual(service.isPrimaryService)

      // just count the elements. If those characteristics are serialized correctly is tested in the Characteristic.spec
      expect(service.characteristics).toBeDefined()
      expect(json.characteristics.length).toEqual(service.characteristics.length)
      expect(service.optionalCharacteristics).toBeDefined()
      expect(json.optionalCharacteristics!.length).toEqual(service.optionalCharacteristics.length)
    })

    it('should serialize service with proper constructor name', () => {
      const service = new Service.Speaker('Speaker Name')

      const json = Service.serialize(service)
      expect(json.constructorName).toBe('Speaker')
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
      expect(json.constructorName).toEqual('Switch')

      const restored = Service.deserialize(json)

      expect(restored.UUID).toEqual(customUUID)
      expect(restored).not.toBeInstanceOf(Service.Switch)
      expect(Service.deserialize(JSON.parse(JSON.stringify(Service.serialize(new Service.Switch('Real Switch'))))))
        .toBeInstanceOf(Service.Switch)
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

      expect(service.displayName).toEqual(json.displayName)
      expect(service.UUID).toEqual(json.UUID)
      expect(service.subtype).toBeUndefined()
      expect(service.isHiddenService).toEqual(false)
      expect(service.isPrimaryService).toEqual(false)

      // just count the elements. If those characteristics are serialized correctly is tested in the Characteristic.spec
      expect(service.characteristics).toBeDefined()
      expect(service.characteristics.length).toEqual(2)
      expect(service.optionalCharacteristics).toBeDefined()
      expect(service.optionalCharacteristics!.length).toEqual(0) // homebridge didn't save those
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

      expect(service.displayName).toEqual(json.displayName)
      expect(service.UUID).toEqual(json.UUID)
      expect(service.subtype).toEqual(json.subtype)
      expect(service.isHiddenService).toEqual(true)
      expect(service.isPrimaryService).toEqual(true)

      // just count the elements. If those characteristics are serialized correctly is tested in the Characteristic.spec
      expect(service.characteristics).toBeDefined()
      expect(service.characteristics.length).toEqual(2) // On, Name
      expect(service.optionalCharacteristics).toBeDefined()
      expect(service.optionalCharacteristics!.length).toEqual(5) // as defined in the Lightbulb service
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

      expect(service instanceof Service.Speaker).toBeTruthy()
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

      await expect(service.toHAP({} as HAPConnection, false)).rejects.toThrow('not a valid UUID')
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
        vi.spyOn(on, 'internalHAPRepresentation').mockImplementation(() => {
          throw new Error('cannot be represented')
        })

        await fakeTime.advanceAsync(9000)
        await expect(settled).resolves.toBe('cannot be represented')
      } finally {
        fakeTime.uninstall()
      }
    })

    it('should not keep the process alive while it waits for a slow read handler', async () => {
      fakeTime.install()
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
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
        expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
        expect(setTimeoutSpy.mock.results[0].value.hasRef()).toBe(false) // the slow warning

        await fakeTime.advanceAsync(3000)
        expect(setTimeoutSpy).toHaveBeenCalledTimes(2)
        expect(setTimeoutSpy.mock.results[1].value.hasRef()).toBe(false) // the timeout

        await fakeTime.advanceAsync(6000)
        await expect(response).resolves.toMatchObject({ iid: 8 })
      } finally {
        setTimeoutSpy.mockRestore()
        fakeTime.uninstall()
      }
    })
  })
})
