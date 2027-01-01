import type { CharacteristicValue, Nullable } from '../../types.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it, mock } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import {
  capabilitiesCameraOptions,
  createCameraControllerOptions,
  FIRST_VIDEO_SENSOR,
  idleStreaming,
  MockDelegate,
  restartHarness,
} from '../../test-utils/cameraFixtures.js'
import { Accessory, AccessoryEventTypes } from '../Accessory.js'
import { EventTriggerOption } from '../camera/index.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { Service } from '../Service.js'
import * as uuid from '../util/uuid.js'
import { DoorbellController, DoorbellOperatingState, DoorbellOperatingStateAbnormalReason, encodeOperatingStateResponse } from './DoorbellController.js'

import '../definitions/index.js'

// A doorbell configured on its accessory, removed from it and configured on it again, and the Doorbell services the accessory then holds.
function reconfigured(accessory: Accessory, doorbell: DoorbellController): Service[] {
  accessory.configureController(doorbell)
  accessory.removeController(doorbell)
  accessory.configureController(doorbell)

  return accessory.services.filter(service => service.UUID === Service.Doorbell.UUID)
}

describe('DoorbellController', () => {
  it('event trigger options', () => {
    const controller = new DoorbellController(createCameraControllerOptions())

    // @ts-expect-error: protected access
    const options = controller.retrieveEventTriggerOptions()
    assert.deepEqual([...options].sort(), [EventTriggerOption.MOTION, EventTriggerOption.DOORBELL])

    controller.constructServices()
    controller.configureServices()

    assert.ok(controller.recordingManagement)
    // @ts-expect-error: private access
    assert.deepEqual(controller.recordingManagement.eventTriggerOptions, 3)
  })

  it('throws a TypeError naming the rule for a doorbell without the camera capabilities block whose recording option gives no recording options', () => {
    const delegate = new MockDelegate()

    assert.throws(() => new DoorbellController({
      ...createCameraControllerOptions(),
      // @ts-expect-error The types refuse a recording option without its options, which an untyped caller can still give.
      recording: { delegate },
    }), (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
      'A camera without the camera capabilities block needs the recording option\'s options, because it records through them alone.',
    )))
  })

  it('keeps its name through a removal, and a doorbell configured again holds one Doorbell service under that name', () => {
    const doorbell = new DoorbellController({
      ...createCameraControllerOptions(),
      name: 'Front Door',
    })

    assert.deepEqual(reconfigured(new Accessory('Doorbell', uuid.generate('doorbell-reconfigured-named')), doorbell).map(service => service.displayName), [
      'Front Door',
    ])
  })

  it('keeps its external Doorbell service through a removal, and a doorbell configured again holds that service alone, which a ring after the second '
    + 'configure reaches once', () => {
    const external = new Service.Doorbell('Porch', '')
    const accessory = new Accessory('Doorbell', uuid.generate('doorbell-reconfigured-external'))
    const doorbell = new DoorbellController({
      ...createCameraControllerOptions(),
      externalDoorbellService: external,
    })
    const rings: Nullable<CharacteristicValue>[] = []
    accessory.addService(external)

    assert.deepEqual(reconfigured(accessory, doorbell), [external])

    external.getCharacteristic(Characteristic.ProgrammableSwitchEvent).on(CharacteristicEventTypes.CHANGE, change => rings.push(change.newValue))
    doorbell.ringDoorbell()

    assert.deepEqual(rings, [Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS])
  })

  for (const configure of ['before', 'after'] as const) {
    it('keeps the Camera Capabilities service of a doorbell restored without the block, listing no video sensors beside '
      + `its Doorbell, and adopts it at its number for the doorbell restored with the block again, the doorbell configured ${configure} its publish`, async () => {
      const harness = restartHarness()
      const modern = (): DoorbellController => new DoorbellController(capabilitiesCameraOptions({
        streaming: idleStreaming(),
        videoSensors: [FIRST_VIDEO_SENSOR],
      }))
      // The keys under the capability prefix of the doorbell's saved service map.
      const capabilityKeysOf = (accessory: Accessory): string[] => Object.keys(Accessory.serialize(accessory).controllers![0].services)
        .filter(key => key.startsWith('cameraCapabilities:'))

      const first = await harness.run(modern(), configure)
      const advertised = first.accessory.getService(Service.CameraCapabilities)!
      const returned = await harness.run(new DoorbellController(createCameraControllerOptions()), configure)
      const kept = returned.accessory.getService(Service.CameraCapabilities)
      const back = await harness.run(modern(), configure)
      const again = back.accessory.getService(Service.CameraCapabilities)

      assert.ok(capabilityKeysOf(first.accessory).length > 1)
      assert.deepEqual(capabilityKeysOf(returned.accessory), ['cameraCapabilities:cameraCapabilities'])
      assert.equal(kept?.iid, advertised.iid)
      assert.equal(Buffer.from(kept?.getCharacteristic(Characteristic.CameraCapabilitiesData).value as string, 'base64').toString('hex'), '0101010200')
      assert.notEqual(returned.accessory.getService(Service.Doorbell), undefined)
      assert.equal(again?.iid, advertised.iid)
      assert.equal(again?.getCharacteristic(Characteristic.CameraCapabilitiesData).value, advertised.getCharacteristic(Characteristic.CameraCapabilitiesData).value)
    })
  }

  it('reports a Programmable Switch Event listener\'s throw at a ring as its warning, and returns', () => {
    const accessory = new Accessory('Doorbell', uuid.generate('doorbell-throwing-listener'))
    const doorbell = new DoorbellController(createCameraControllerOptions())
    const warnings: string[] = []

    accessory.configureController(doorbell)
    accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, ({ message }) => warnings.push(message))
    accessory.getService(Service.Doorbell)!.getCharacteristic(Characteristic.ProgrammableSwitchEvent).on(CharacteristicEventTypes.CHANGE, () => {
      throw new Error('The listener failed.')
    })

    assert.doesNotThrow(() => doorbell.ringDoorbell())
    assert.deepEqual(warnings, ['Unhandled error thrown inside change listener for characteristic: The listener failed.'])
  })

  describe('ringDoorbell while the controller is not added to an accessory', () => {
    it('should warn instead of throwing before configureController', () => {
      const warn = mock.method(console, 'warn', () => {})
      try {
        const doorbell = new DoorbellController(createCameraControllerOptions())
        assert.doesNotThrow(() => doorbell.ringDoorbell())
        assert.equal(warn.mock.callCount(), 1)
      } finally {
        warn.mock.restore()
      }
    })

    it('should warn instead of throwing after the controller was removed', () => {
      const warn = mock.method(console, 'warn', () => {})
      try {
        const accessory = new Accessory('Bell', uuid.generate('ring-after-removal'))
        const doorbell = new DoorbellController(createCameraControllerOptions())
        accessory.configureController(doorbell)
        accessory.removeController(doorbell)
        assert.doesNotThrow(() => doorbell.ringDoorbell())
        assert.equal(warn.mock.callCount(), 1)
      } finally {
        warn.mock.restore()
      }
    })
  })

  describe('setOperatingState', () => {
    function configured(name: string) {
      const accessory = new Accessory('Bell', uuid.generate(name))
      const doorbell = new DoorbellController(createCameraControllerOptions())
      accessory.configureController(doorbell)
      const state = () => Buffer.from(
        accessory.getService(Service.Doorbell)!.getCharacteristic(Characteristic.OperatingStateResponse).value as string,
        'base64',
      ).toString('hex')
      return { accessory, doorbell, state }
    }

    it('should not add the characteristic until it is called', () => {
      const { accessory } = configured('operating-state-unused')
      assert.equal(accessory.getService(Service.Doorbell)!.testCharacteristic(Characteristic.OperatingStateResponse), false)
    })

    it('should set a normal state without reasons', () => {
      const { doorbell, state } = configured('operating-state-normal')

      doorbell.setOperatingState(DoorbellOperatingState.NORMAL)
      assert.equal(state(), '010100')
    })

    it('should add the reasons together as flags', () => {
      const { doorbell, state } = configured('operating-state-reasons')

      doorbell.setOperatingState(DoorbellOperatingState.LIMITED_FUNCTIONALITY, [DoorbellOperatingStateAbnormalReason.HIGH_TEMPERATURE])
      assert.equal(state(), '010101' + '020104')

      doorbell.setOperatingState(DoorbellOperatingState.SHUTDOWN_IMMINENT, [
        DoorbellOperatingStateAbnormalReason.OTHER,
        DoorbellOperatingStateAbnormalReason.LOW_TEMPERATURE,
      ])
      assert.equal(state(), '010102' + '020103')
    })

    it('should build the same value for a doorbell service which was not made with the controller', () => {
      const hex = (value: string) => Buffer.from(value, 'base64').toString('hex')

      assert.equal(hex(encodeOperatingStateResponse(DoorbellOperatingState.NORMAL)), '010100')
      assert.equal(hex(encodeOperatingStateResponse(DoorbellOperatingState.LIMITED_FUNCTIONALITY, [
        DoorbellOperatingStateAbnormalReason.LOW_TEMPERATURE,
        DoorbellOperatingStateAbnormalReason.HIGH_TEMPERATURE,
      ])), '010101' + '020106')
    })

    it('should warn instead of throwing while the controller is not added to an accessory', () => {
      const warn = mock.method(console, 'warn', () => {})
      try {
        const doorbell = new DoorbellController(createCameraControllerOptions())
        assert.doesNotThrow(() => doorbell.setOperatingState(DoorbellOperatingState.NORMAL))
        assert.equal(warn.mock.callCount(), 1)
      } finally {
        warn.mock.restore()
      }
    })
  })
})
