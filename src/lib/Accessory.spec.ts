import type { Server } from 'node:net'
import type { Mock } from 'node:test'

import type { Deferred } from '../test-utils/settle.js'
import type { HeldWrites } from '../test-utils/storeFixtures.js'
import type {
  AccessoriesResponse,
  CharacteristicJsonObject,
  CharacteristicReadData,
  CharacteristicsReadRequest,
  CharacteristicsReadResponse,
  CharacteristicsWriteRequest,
  CharacteristicsWriteResponse,
  CharacteristicValue,
  CharacteristicWriteData,
  InterfaceName,
  IPAddress,
  ResourceRequest,
} from '../types.js'
import type { PublishInfo } from './Accessory.js'
import type {
  CharacteristicGetCallback,
  CharacteristicSetCallback,
} from './Characteristic.js'
import type { Controller, ControllerAccessoryContext, ControllerIdentifier, ControllerServiceMap, SerializableController } from './controller/index.js'
import type { IdentifyCallback } from './HAPServer.js'
import type { PairingInformation } from './model/AccessoryInfo.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { callArguments } from '../test-utils/callArguments.js'
import {
  bufferCamera,
  capabilitiesCameraOptions,
  createCameraControllerOptions,
  FIRST_VIDEO_SENSOR,
  idleStreaming,
  MOCK_IMAGE,
  snapshotFunction,
} from '../test-utils/cameraFixtures.js'
import { CertificateAuthority } from '../test-utils/certificateAuthority.js'
import { fakeTime } from '../test-utils/clock/fakeTime.js'
import { buildEmitterConnection } from '../test-utils/connectionFixtures.js'
import { setupWrite } from '../test-utils/dataStreamClient.js'
import { captureDebug } from '../test-utils/engineDebug.js'
import { HAPHTTPClient } from '../test-utils/HAPHTTPClient.js'
import { hubWrite, unreadableWriteSentence } from '../test-utils/hubWrite.js'
import { onlyArgument } from '../test-utils/onlyArgument.js'
import { PairVerifyClient } from '../test-utils/PairVerifyClient.js'
import { publishOnLoopback } from '../test-utils/publishOnLoopback.js'
import { afterRow } from '../test-utils/runner/afterRow.js'
import { waitFor } from '../test-utils/runner/waitFor.js'
import { deferred, settle, until } from '../test-utils/settle.js'
import { failedWriteWarning, failWrites, holdWrites, storeDirectory, storedText } from '../test-utils/storeFixtures.js'
import {
  ResourceRequestType,
} from '../types.js'
import { Accessory, AccessoryEventTypes, Categories, CharacteristicWarningType, MDNSAdvertiser } from './Accessory.js'
import { AvahiAdvertiser, BonjourHAPAdvertiser, CiaoAdvertiser } from './Advertiser.js'
import { Bridge } from './Bridge.js'
import {
  Access,
  Characteristic,
  CharacteristicEventTypes,
  Formats,
  Perms,
  Units,
} from './Characteristic.js'
import { CameraController, DoorbellController } from './controller/index.js'
import { HAPHTTPCode, HAPServer, HAPStatus, TLVErrorCode } from './HAPServer.js'
import { AccessoryInfo, PermissionTypes } from './model/AccessoryInfo.js'
import { ControllerStorage } from './model/ControllerStorage.js'
import { HAPStorage } from './model/HAPStorage.js'
import { IdentifierCache } from './model/IdentifierCache.js'
import { RecordingProvisioning } from './model/RecordingProvisioning.js'
import { Service, ServiceEventTypes } from './Service.js'
import { AccessControlManagement } from './tv/AccessControlManagement.js'
import { EventedHTTPServer, HAPConnection, HAPConnectionEvent } from './util/eventedhttp.js'
import { generateEd25519KeyPair } from './util/hapCrypto.js'
import { HapStatusError } from './util/hapStatusError.js'
import { awaitEventOnce, PromiseTimeout } from './util/promise-utils.js'
import * as uuid from './util/uuid.js'
import { toShortForm } from './util/uuid.js'

type AnyMock = Mock<(...args: any[]) => any>

// The private methods the rows mock on an accessory, which the class's own type lets no mock name.
interface PrivateMethods {
  enqueueConfigurationUpdate: Accessory['enqueueConfigurationUpdate']
  handleAccessoryUnpairedForControllers: Accessory['handleAccessoryUnpairedForControllers']
  validateAccessory: Accessory['validateAccessory']
}

describe('Accessory', () => {
  const TEST_DISPLAY_NAME = 'Test Accessory'
  const TEST_UUID = uuid.generate('HAP-NODEJS-TEST-ACCESSORY!')

  let accessory: Accessory
  let connection: HAPConnection

  const serverUsername = 'AB:CD:EF:00:11:22'
  const clientUsername0 = 'AB:CD:EF:00:11:23'
  let clientPublicKey0: Buffer
  const clientUsername1 = 'AB:CD:EF:00:11:24'
  let clientPublicKey1: Buffer

  let accessoryInfoUnpaired: AccessoryInfo
  let accessoryInfoPaired: AccessoryInfo
  let saveMock: AnyMock

  let callback: AnyMock
  // a void promise to wait for the above callback to be called!
  let callbackPromise: Promise<void>
  let settleCallbackPromise: () => void

  // Takes the callback's calls off and makes a new promise of its next one.
  function resetCallback(): void {
    callback.mock.resetCalls()
    callbackPromise = new Promise((resolve) => {
      settleCallbackPromise = resolve
    })
  }

  beforeEach(() => {
    saveMock = mock.fn()

    clientPublicKey0 = crypto.randomBytes(32)
    clientPublicKey1 = crypto.randomBytes(32)

    accessoryInfoUnpaired = AccessoryInfo.create(serverUsername)
    // @ts-expect-error: private access
    accessoryInfoUnpaired.setupID = Accessory._generateSetupID()
    accessoryInfoUnpaired.displayName = 'Outlet'
    accessoryInfoUnpaired.category = 7
    accessoryInfoUnpaired.pincode = ' 031-45-154'
    accessoryInfoUnpaired.save = saveMock

    accessoryInfoPaired = AccessoryInfo.create(serverUsername)
    // @ts-expect-error: private access
    accessoryInfoPaired.setupID = Accessory._generateSetupID()
    accessoryInfoPaired.displayName = 'Outlet'
    accessoryInfoPaired.category = 7
    accessoryInfoPaired.pincode = ' 031-45-154'
    accessoryInfoPaired.addPairedClient(clientUsername0, clientPublicKey0, PermissionTypes.ADMIN)
    accessoryInfoPaired.save = saveMock

    // ensure we start with a clean Accessory for every test
    void Accessory.cleanupAccessoryData(serverUsername)
    accessory = new Accessory(TEST_DISPLAY_NAME, TEST_UUID)

    connection = {
      username: clientUsername0,

    } as any

    // Each call settles the promise that stands as it is made, and a call after the first settles nothing more.
    callback = mock.fn(() => settleCallbackPromise())
    resetCallback()
  })

  afterEach(async () => {
    await accessory?.unpublish()
    await accessory?.destroy()
  })

  describe('constructor', () => {
    it('fail to load with no display name', () => {
      assert.throws(() => new Accessory('', ''), (error: Error) => error.message.includes('non-empty displayName'))
    })

    it('fail to load with no UUID', () => {
      assert.throws(() => new Accessory('Test', ''), (error: Error) => error.message.includes('valid UUID'))
    })

    it('fail to load with an invalid UUID', () => {
      assert.throws(() => new Accessory('Test', 'test'), (error: Error) => error.message.includes('not a valid UUID'))
    })

    it('controllerStorage is constructed with the accessory UUID (homebridge#3928)', () => {
      // The constructor body builds `controllerStorage` once the UUID is
      // validated. A class-field initializer would run before `this.UUID`
      // is assigned (under target: ES2022 / native class fields), and the
      // storage object would hold `undefined` as its accessory UUID.
      // @ts-expect-error: private access
      assert.equal(accessory.controllerStorage.accessoryUUID, TEST_UUID)
    })
  })

  describe('handling services', () => {
    it('addService', () => {
      const existingCount = 1 // accessoryInformation service; protocolInformation is only added on publish

      const instance = new Service.Switch('Switch')
      assert.deepEqual(accessory.services.length, existingCount)

      const switchService = accessory.addService(instance)
      assert.deepEqual(accessory.services.length, existingCount + 1)
      assert.ok(accessory.services.includes(instance))
      assert.equal(switchService, instance)

      const outletService = accessory.addService(Service.Outlet, 'Outlet')
      assert.deepEqual(outletService.displayName, 'Outlet')
      assert.deepEqual(accessory.services.length, existingCount + 2)
      assert.ok(accessory.services.includes(outletService))

      // CHECKING DUPLICATES
      const instance0 = new Service.Switch('Switch1')
      assert.throws(() => accessory.addService(instance0))

      const instance1 = accessory.addService(Service.Switch, 'Switch2', 'subtype')
      assert.deepEqual(instance1.displayName, 'Switch2')
      assert.throws(() => accessory.addService(Service.Switch, 'Switch3', 'subtype'))

      assert.equal(accessory.getService(Service.Switch), instance)
      assert.equal(accessory.getService('Switch'), instance)

      assert.equal(accessory.getServiceById(Service.Switch, 'subtype'), instance1)
      assert.equal(accessory.getServiceById('Switch2', 'subtype'), instance1)
      assert.equal(accessory.getServiceById('Switch3', 'subtype'), undefined)
    })

    it('removeService', () => {
      const existingCount = 1 // accessoryInformation service; protocolInformation is only added on publish

      const instance = new Service.Switch('Switch')
      instance.setPrimaryService()
      assert.deepEqual(accessory.services.length, existingCount)

      accessory.addService(instance)
      assert.deepEqual(accessory.services.length, existingCount + 1)

      const outlet = accessory.addService(Service.Outlet)
      outlet.addLinkedService(instance)
      assert.deepEqual(accessory.services.length, existingCount + 2)

      accessory.removeService(instance)
      assert.deepEqual(accessory.services.length, existingCount + 1)
      assert.ok(!accessory.services.includes(instance))

      // HANDLING PRIMARY AND LINKED SERVICES
      // @ts-expect-error: private access
      assert.equal(accessory.primaryService, undefined)
      assert.ok(instance.isPrimaryService)
      assert.deepEqual(outlet.linkedServices.length, 0)
    })

    it('primary service handling', () => {
      const instance = new Service.Switch('Switch')
      instance.setPrimaryService()
      accessory.addService(instance)

      // @ts-expect-error: private access
      assert.equal(accessory.primaryService, instance)

      const outlet = new Service.Outlet('Outlet')
      outlet.setPrimaryService()
      accessory.addService(outlet)

      // @ts-expect-error: private access
      assert.equal(accessory.primaryService, outlet)
      assert.ok(!instance.isPrimaryService)
      assert.ok(outlet.isPrimaryService)

      instance.setPrimaryService()
      // @ts-expect-error: private access
      assert.equal(accessory.primaryService, instance)
      assert.ok(instance.isPrimaryService)
      assert.ok(!outlet.isPrimaryService)

      instance.setPrimaryService(false)
      // @ts-expect-error: private access
      assert.equal(accessory.primaryService, undefined)
      assert.ok(!instance.isPrimaryService)
      assert.ok(!outlet.isPrimaryService)
    })
  })

  describe('bridged accessories', () => {
    it('should keep the listeners of the plugin when a bridged accessory is removed', () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge listener test'))
      const bridged = new Accessory('Bridged', uuid.generate('bridged with listeners'))
      const identify = mock.fn()
      bridged.on(AccessoryEventTypes.IDENTIFY, identify)

      bridge.addBridgedAccessory(bridged)
      const whileBridged = bridged.listenerCount(AccessoryEventTypes.SERVICE_CONFIGURATION_CHANGE)
      bridge.removeBridgedAccessory(bridged)

      assert.equal(bridged.listenerCount(AccessoryEventTypes.IDENTIFY), 1)
      // what the bridge added itself is gone again, also after it was bridged a second time
      assert.equal(bridged.listenerCount(AccessoryEventTypes.SERVICE_CONFIGURATION_CHANGE), whileBridged - 1)
      bridge.addBridgedAccessory(bridged)
      assert.equal(bridged.listenerCount(AccessoryEventTypes.SERVICE_CONFIGURATION_CHANGE), whileBridged)
      assert.equal(bridged.listenerCount(AccessoryEventTypes.CHARACTERISTIC_WARNING), 1)
    })

    it('should refuse a second bridged accessory with the same UUID', () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge duplicate uuid test'))
      const sharedUUID = uuid.generate('bridged twice')
      bridge.addBridgedAccessory(new Accessory('One', sharedUUID))

      assert.throws(
        () => bridge.addBridgedAccessory(new Accessory('Two', sharedUUID)),
        { message: /Cannot bridge Two: an accessory with the same UUID .* is already bridged/ },
      )
      assert.equal(bridge.bridgedAccessories.length, 1)
    })

    it('addBridgedAccessory', () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge test'))

      bridge.addBridgedAccessories([accessory])
      assert.ok(!bridge.bridged)
      assert.equal(bridge.bridge, undefined)
      assert.ok(accessory.bridged)
      assert.equal(accessory.bridge, bridge)

      assert.equal(bridge.getPrimaryAccessory(), bridge)
      assert.equal(accessory.getPrimaryAccessory(), bridge)

      assert.ok(bridge.bridgedAccessories.includes(accessory))

      assert.throws(() => bridge.addBridgedAccessory(accessory))
      assert.throws(() => bridge.addBridgedAccessory(new Bridge('asdf', uuid.generate('asdf'))))
    })

    it('removeBridgedAccessory', () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge test'))

      const validate = () => {
        assert.ok(!bridge.bridged)
        assert.equal(bridge.bridge, undefined)
        assert.ok(!accessory.bridged)
        assert.equal(accessory.bridge, undefined)

        assert.equal(bridge.getPrimaryAccessory(), bridge)
        assert.equal(accessory.getPrimaryAccessory(), accessory)

        assert.ok(!bridge.bridgedAccessories.includes(accessory))
      }

      bridge.addBridgedAccessories([accessory])
      bridge.removeBridgedAccessory(accessory)
      validate()

      bridge.addBridgedAccessories([accessory])
      bridge.removeBridgedAccessories([accessory])
      validate()

      bridge.addBridgedAccessories([accessory])
      bridge.removeAllBridgedAccessories()
      validate()

      assert.throws(() => bridge.removeBridgedAccessory(accessory))
    })

    it('getAccessoryByAID', () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge test'))
      bridge.addBridgedAccessory(accessory)

      bridge._identifierCache = new IdentifierCache(serverUsername)
      bridge._assignIDs(bridge._identifierCache)

      // @ts-expect-error: private access
      assert.equal(bridge.getAccessoryByAID(1), bridge)
      // @ts-expect-error: private access
      assert.equal(bridge.getAccessoryByAID(2), accessory)
      // @ts-expect-error: private access
      assert.equal(accessory.getAccessoryByAID(2), accessory)
    })

    it('removing a bridged accessory drops the event registrations of connected clients', async () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge test'))
      bridge._identifierCache = new IdentifierCache(serverUsername)
      const registeredEvents = new Set<string>()
      const client = {
        username: clientUsername0,
        registeredEvents,
        enableEventNotifications: (aid: number, iid: number) => registeredEvents.add(`${aid}.${iid}`),
        disableEventNotifications: (aid: number, iid: number) => registeredEvents.delete(`${aid}.${iid}`),
        hasEventNotifications: (aid: number, iid: number) => registeredEvents.has(`${aid}.${iid}`),
      } as unknown as HAPConnection
      bridge._server = {
        disableEventNotificationsForAccessory: (aid: number) => HAPConnection.prototype.disableEventNotificationsForAccessory.call(client, aid),
      } as unknown as HAPServer

      const subscribe = async (target: Accessory, characteristic: Characteristic) => {
        const done = mock.fn()
        // @ts-expect-error: private access
        bridge.handleSetCharacteristics(client, {
          characteristics: [
            { aid: target.aid!, iid: characteristic.iid!, ev: true },
          ],
        }, done)
        await waitFor(() => assert.ok(done.mock.callCount() > 0))
      }

      const on = accessory.addService(Service.Switch, 'Switch').getCharacteristic(Characteristic.On)
      bridge.addBridgedAccessory(accessory)
      bridge._assignIDs(bridge._identifierCache)
      const unsubscribed = mock.fn()
      on.on(CharacteristicEventTypes.UNSUBSCRIBE, unsubscribed)
      await subscribe(accessory, on)

      bridge.removeBridgedAccessory(accessory)
      assert.equal(registeredEvents.size, 0)
      assert.equal(unsubscribed.mock.callCount(), 1)

      // a replacement under the same UUID gets the same ids, and must see the client subscribe again
      const replacement = new Accessory(TEST_DISPLAY_NAME, TEST_UUID)
      const replacementOn = replacement.addService(Service.Switch, 'Switch').getCharacteristic(Characteristic.On)
      bridge.addBridgedAccessory(replacement)
      bridge._assignIDs(bridge._identifierCache)
      assert.equal(replacementOn.iid, on.iid)
      const subscribed = mock.fn()
      replacementOn.on(CharacteristicEventTypes.SUBSCRIBE, subscribed)
      await subscribe(replacement, replacementOn)
      assert.equal(subscribed.mock.callCount(), 1)
    })

    it('slow and timed out handlers are reported through the bridged accessory', async () => {
      fakeTime.install()

      try {
        const bridge = new Bridge('TestBridge', uuid.generate('bridge test'))
        const on = accessory.addService(Service.Switch, 'Switch').getCharacteristic(Characteristic.On)
        on.onGet(() => new Promise(() => {}))
        on.onSet(() => new Promise(() => {}))
        bridge.addBridgedAccessory(accessory)
        bridge._identifierCache = new IdentifierCache(serverUsername)
        bridge._assignIDs(bridge._identifierCache)

        // homebridge listens on every bridged accessory (to know the plugin) and silences the bridge itself
        const accessoryWarnings: [CharacteristicWarningType, string[]][] = []
        accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, warning => accessoryWarnings.push([
          warning.type,
          [...warning.originatorChain],
        ]))
        bridge.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, () => {})

        // @ts-expect-error: private access
        bridge.handleGetCharacteristics(connection, {
          ids: [
            { aid: accessory.aid!, iid: on.iid! },
          ],
          includeMeta: false,
          includeEvent: false,
          includeType: false,
          includePerms: false,
        }, mock.fn())
        // @ts-expect-error: private access
        bridge.handleSetCharacteristics(connection, {
          characteristics: [
            { aid: accessory.aid!, iid: on.iid!, value: true },
          ],
        }, mock.fn())
        fakeTime.advance(9000)

        assert.deepEqual(accessoryWarnings.map(([type]) => type), [
          CharacteristicWarningType.SLOW_READ,
          CharacteristicWarningType.SLOW_WRITE,
          CharacteristicWarningType.TIMEOUT_READ,
          CharacteristicWarningType.TIMEOUT_WRITE,
        ])
        assert.ok(accessoryWarnings[0][1].includes(accessory.displayName))
      } finally {
        fakeTime.uninstall()
      }
    })
  })

  describe('configuration number', () => {
    const setUp = (target: Accessory) => {
      target._identifierCache = new IdentifierCache(serverUsername)
      target._accessoryInfo = AccessoryInfo.create(serverUsername)
      const updateAdvertisement = mock.fn()
      target._advertiser = {
        updateAdvertisement,
        destroy: mock.fn(),
      } as unknown as BonjourHAPAdvertiser
      // @ts-expect-error: private access
      target._accessoryInfo.checkForCurrentConfigurationNumberIncrement(target.internalHAPRepresentation(), true) // what publish() does
      return updateAdvertisement
    }

    it('setProps after publish increments the configuration number, unless nothing changed', () => {
      fakeTime.install()

      try {
        // created under the fake timers, so its queued configuration updates can be run
        const light = new Accessory('Light', uuid.generate('configuration number'))
        const brightness = light.addService(Service.Lightbulb, 'Light').getCharacteristic(Characteristic.Brightness)
        const updateAdvertisement = setUp(light)
        const configVersion = light._accessoryInfo!.getConfigVersion()
        fakeTime.advance(1000) // the update queued by adding the service changes nothing
        assert.equal(light._accessoryInfo!.getConfigVersion(), configVersion)

        brightness.setProps({ minValue: 0, maxValue: 100 }) // the defaults: nothing changes
        fakeTime.advance(1000)
        assert.equal(light._accessoryInfo!.getConfigVersion(), configVersion)
        assert.equal(updateAdvertisement.mock.callCount(), 0)

        brightness.setProps({ maxValue: 50 })
        fakeTime.advance(1000)
        assert.equal(light._accessoryInfo!.getConfigVersion(), configVersion + 1)
        assert.equal(updateAdvertisement.mock.callCount(), 1)
      } finally {
        fakeTime.uninstall()
      }
    })

    it('setProps on a bridged accessory increments the configuration number of the bridge', () => {
      fakeTime.install()

      try {
        const bridge = new Bridge('TestBridge', uuid.generate('bridge test'))
        const light = new Accessory('Light', uuid.generate('configuration number'))
        const brightness = light.addService(Service.Lightbulb, 'Light').getCharacteristic(Characteristic.Brightness)
        bridge.addBridgedAccessory(light)
        const updateAdvertisement = setUp(bridge)
        const configVersion = bridge._accessoryInfo!.getConfigVersion()
        fakeTime.advance(1000) // the update queued by adding the accessory changes nothing
        assert.equal(bridge._accessoryInfo!.getConfigVersion(), configVersion)

        brightness.setProps({ minStep: 5 })
        fakeTime.advance(1000)
        assert.equal(bridge._accessoryInfo!.getConfigVersion(), configVersion + 1)
        assert.equal(updateAdvertisement.mock.callCount(), 1)
      } finally {
        fakeTime.uninstall()
      }
    })

    for (const [topology, bridged] of [
      ['alone', false],
      ['bridged', true],
    ] as [string, boolean][]) {
      it('a changed value that states a camera\'s configuration increments the configuration number once, one made before the server runs and one made with '
        + `omitEventUpdate included, and an unchanged value and another type's changed value ask for no pass, the accessory ${topology}`, () => {
        fakeTime.install()

        try {
          const camera = new Accessory('Camera', uuid.generate('configuration value'))
          const host = bridged
            ? new Bridge('TestBridge', uuid.generate('bridge of a configuration value'))
            : camera
          const passes = mock.method(host as unknown as PrivateMethods, 'enqueueConfigurationUpdate')
          const data = camera.addService(Service.CameraCapabilities, 'Capabilities').getCharacteristic(Characteristic.CameraCapabilitiesData)
          const brightness = camera.addService(Service.Lightbulb, 'Light').getCharacteristic(Characteristic.Brightness)
          // What a change asks for and what it leads to: the passes it asks for, and by how much the pass raises the number.
          const outcomeOf = (change: () => void) => {
            const configVersion = host._accessoryInfo!.getConfigVersion()
            passes.mock.resetCalls()
            change()
            const asked = passes.mock.callCount()
            fakeTime.advance(1000)

            return { asked, raised: host._accessoryInfo!.getConfigVersion() - configVersion }
          }

          data.updateValue('AQEB')

          if (bridged) {
            host.addBridgedAccessory(camera)
          }

          setUp(host)
          fakeTime.advance(1000) // the update queued by adding the services changes nothing

          // As while a publish waits for its server.
          assert.deepEqual(outcomeOf(() => data.updateValue('AQEC')), { asked: 1, raised: 1 })

          host._server = new HAPServer(host._accessoryInfo!)

          assert.deepEqual(outcomeOf(() => data.updateValue('AQED')), { asked: 1, raised: 1 })
          assert.deepEqual(outcomeOf(() => data.updateValue('AQEE', { omitEventUpdate: true })), { asked: 1, raised: 1 })
          assert.deepEqual(outcomeOf(() => data.updateValue('AQEE')), { asked: 0, raised: 0 })
          assert.deepEqual(outcomeOf(() => brightness.updateValue(40)), { asked: 0, raised: 0 })
        } finally {
          fakeTime.uninstall()
        }
      })
    }

    it('a removed service draws a configuration change from the service that linked it alone and increments the configuration number once', () => {
      fakeTime.install()

      try {
        const light = new Accessory('Light', uuid.generate('configuration of a removed service'))
        const removed = light.addService(Service.Switch, 'Switch')
        const linking = light.addService(Service.Lightbulb, 'Light')
        light.addService(Service.Outlet, 'Outlet')
        linking.addLinkedService(removed)

        const updateAdvertisement = setUp(light)
        const configVersion = light._accessoryInfo!.getConfigVersion()
        const reporting: Service[] = []

        for (const service of light.services) {
          service.on(ServiceEventTypes.SERVICE_CONFIGURATION_CHANGE, () => reporting.push(service))
        }

        fakeTime.advance(1000) // the update queued by adding the services changes nothing
        light.removeService(removed)
        assert.deepEqual(reporting, [linking])

        fakeTime.advance(1000)
        assert.equal(light._accessoryInfo!.getConfigVersion(), configVersion + 1)
        assert.equal(updateAdvertisement.mock.callCount(), 1)
      } finally {
        fakeTime.uninstall()
      }
    })

    it('a changed value throws nothing where its characteristic comes from another copy of HAP-NodeJS, which has that copy\'s members alone', () => {
      const camera = new Accessory('Camera', uuid.generate('configuration value of another copy'))
      const data = camera.addService(Service.CameraCapabilities, 'Capabilities').getCharacteristic(Characteristic.CameraCapabilitiesData)

      // The stand-in for such a characteristic: whether its type states a camera's configuration is a question it has no member to answer.
      Object.defineProperty(data, 'statesConfiguration', { value: undefined })

      assert.doesNotThrow(() => data.updateValue('AQEB'))
      assert.equal(data.value, 'AQEB')
    })

    it('a changed value increments the configuration number once where its characteristic is of the base class and its UUID alone names a type that '
      + 'states a camera\'s configuration', () => {
      fakeTime.install()

      try {
        const camera = new Accessory('Camera', uuid.generate('configuration value of the base class'))
        const data = camera.addService(new Service('Capabilities', uuid.generate('service of the base class')))
          .addCharacteristic(new Characteristic('Capabilities Data', Characteristic.CameraCapabilitiesData.UUID, {
            format: Formats.TLV8,
            perms: [Perms.PAIRED_READ, Perms.NOTIFY],
          }))
        const updateAdvertisement = setUp(camera)
        const configVersion = camera._accessoryInfo!.getConfigVersion()
        fakeTime.advance(1000) // the update queued by adding the service changes nothing
        assert.equal(camera._accessoryInfo!.getConfigVersion(), configVersion)

        data.updateValue('AQEB')
        fakeTime.advance(1000)
        assert.equal(camera._accessoryInfo!.getConfigVersion(), configVersion + 1)
        assert.equal(updateAdvertisement.mock.callCount(), 1)
      } finally {
        fakeTime.uninstall()
      }
    })
  })

  describe('accessory controllers', () => {
    it('configureController deserialize controllers and remove/add/replace services correctly', () => {
      accessory.configureController(new TestController())

      const serialized = Accessory.serialize(accessory)

      const restoredAccessory = Accessory.deserialize(serialized)
      restoredAccessory.configureController(new TestController()) // restore Controller;

      assert.notEqual(restoredAccessory.services, undefined)
      assert.deepEqual(restoredAccessory.services.length, 3) // accessory information, light sensor, outlet

      assert.equal(restoredAccessory.getService(Service.Lightbulb), undefined)
      assert.notEqual(restoredAccessory.getService(Service.LightSensor), undefined)
      assert.notEqual(restoredAccessory.getService(Service.Outlet), undefined)
      assert.equal(restoredAccessory.getService(Service.Switch), undefined)
    })

    it('should remove a service a restored controller drops from the accessory and from every link to it, though another of its services linked it', () => {
      accessory.configureController(new LinkedDropController())

      const restoredAccessory = Accessory.deserialize(Accessory.serialize(accessory))
      restoredAccessory.configureController(new LinkedDropController())

      assert.equal(restoredAccessory.getService(Service.LightSensor), undefined)
      assert.deepEqual(restoredAccessory.getService(Service.Lightbulb)!.linkedServices, [])
      assert.equal(restoredAccessory.getService(Service.Switch), undefined)
    })

    it('should keep a cached camera sensor which the plugin supplies as its own, linked to the recording management', () => {
      accessory.configureController(new CameraController(createCameraControllerOptions()))

      const restoredAccessory = Accessory.deserialize(Accessory.serialize(accessory))
      const cached = restoredAccessory.getService(Service.MotionSensor)!
      const options = createCameraControllerOptions()
      options.sensors = { motion: cached }
      const controller = new CameraController(options)
      restoredAccessory.configureController(controller)

      assert.ok(restoredAccessory.services.includes(cached))
      assert.ok(controller.recordingManagement!.recordingManagementService.linkedServices.includes(cached))
    })

    it('should remove a cached camera sensor which the plugin replaces with a new one, linking the new one to the recording management', () => {
      accessory.configureController(new CameraController(createCameraControllerOptions()))

      const restoredAccessory = Accessory.deserialize(Accessory.serialize(accessory))
      const cached = restoredAccessory.getService(Service.MotionSensor)!
      const replacement = restoredAccessory.addService(Service.MotionSensor, 'Replacement', 'replacement')
      const options = createCameraControllerOptions()
      options.sensors = { motion: replacement, occupancy: true }
      const controller = new CameraController(options)
      restoredAccessory.configureController(controller)

      const linked = controller.recordingManagement!.recordingManagementService.linkedServices
      assert.ok(!restoredAccessory.services.includes(cached))
      assert.ok(restoredAccessory.services.includes(replacement))
      assert.ok(linked.includes(replacement))
      assert.ok(!linked.includes(cached))
    })

    it('should keep a cached camera occupancy sensor the plugin supplies as its own, alone or beside the motion sensor, each linked to the recording management', () => {
      accessory.configureController(new CameraController(createCameraControllerOptions()))

      const serialized = Accessory.serialize(accessory)
      const handBacks = [
        (_motion: Service, occupancy: Service) => ({ motion: true, occupancy }),
        (motion: Service, occupancy: Service) => ({ motion, occupancy }),
      ]

      for (const handBack of handBacks) {
        const restoredAccessory = Accessory.deserialize(serialized)
        const motion = restoredAccessory.getService(Service.MotionSensor)!
        const occupancy = restoredAccessory.getService(Service.OccupancySensor)!
        const options = createCameraControllerOptions()
        options.sensors = handBack(motion, occupancy)
        const controller = new CameraController(options)
        restoredAccessory.configureController(controller)

        const linked = controller.recordingManagement!.recordingManagementService.linkedServices
        assert.ok([motion, occupancy].every(sensor => restoredAccessory.services.includes(sensor)))
        assert.ok([motion, occupancy].every(sensor => linked.includes(sensor)))
      }
    })

    it('should keep a cached doorbell service which the plugin supplies as its own as the accessory\'s primary service', () => {
      accessory.configureController(new DoorbellController(createCameraControllerOptions()))

      const restoredAccessory = Accessory.deserialize(Accessory.serialize(accessory))
      const cached = restoredAccessory.getService(Service.Doorbell)!
      restoredAccessory.configureController(new DoorbellController({
        ...createCameraControllerOptions(),
        externalDoorbellService: cached,
      }))

      assert.ok(restoredAccessory.services.includes(cached))
      assert.equal(cached.isPrimaryService, true)
      // @ts-expect-error: private access
      assert.equal(restoredAccessory.primaryService, cached)
    })

    it('resets each controller and then purges its data, controller by controller, at an unpairing whose first reset throws, logging that once', () => {
      const error = mock.method(console, 'error', () => undefined)
      const log: string[] = []
      const target = new Accessory('Lights', uuid.generate('unpaired controller resets'))

      target.configureController(new LoggedController('first', log, true))
      target.configureController(new LoggedController('second', log))
      mock.method(target.controllerStorage, 'purgeControllerData').mock.mockImplementation((controller) => {
        log.push(`purge ${controller.controllerId()}`)
      })

      try {
        // @ts-expect-error: private access
        target.handleAccessoryUnpairedForControllers()

        assert.deepEqual(log, [
          'reset first',
          'purge first',
          'reset second',
          'purge second',
        ])
        assert.equal(error.mock.callCount(), 1)
        assert.ok(error.mock.calls[0].arguments[0].includes('[Lights] A controller failed its factory reset'))
      } finally {
        error.mock.restore()
      }
    })
  })

  // The rows that follow publish under usernames of their own, every one cleaned after its row with whatever the row published.
  const usernames: string[] = []
  const published: Accessory[] = []

  afterEach(async () => {
    for (const target of published.splice(0)) {
      await target.unpublish()
      await target.destroy()
    }

    for (const username of usernames.splice(0)) {
      void Accessory.cleanupAccessoryData(username)
    }
  })

  function username(last: number): string {
    const name = `AB:CD:EF:00:33:${last.toString(16).padStart(2, '0').toUpperCase()}`

    usernames.push(name)
    return name
  }

  // The persist key of each record the library stores under a username.
  function recordKeys(name: string): string[] {
    return [
      AccessoryInfo,
      IdentifierCache,
      ControllerStorage,
      RecordingProvisioning,
    ].map(record => record.persistKey(name))
  }

  // Publishes an accessory through an advertiser the suite mocks, and nothing is announced.
  async function publish(target: Accessory, name: string, advertiser = MDNSAdvertiser.BONJOUR): Promise<void> {
    if (!published.includes(target)) {
      published.push(target)
    }

    await target.publish({
      advertiser,
      category: Categories.CAMERA,
      pincode: '031-45-154',
      username: name,
    })
  }

  describe('a controller\'s accessory context', () => {
    afterEach(() => {
      mock.reset()
    })

    // A camera whose every handed context is recorded as its UUID, whether it reads published and its username, the method itself still running.
    function recordedCamera(): { camera: CameraController, contexts: { accessoryUUID: string, published: boolean, username?: string }[] } {
      const camera = new CameraController(createCameraControllerOptions())
      const contexts: { accessoryUUID: string, published: boolean, username?: string }[] = []
      const handle = camera.handleAccessoryContext.bind(camera)

      mock.method(camera, 'handleAccessoryContext').mock.mockImplementation((context) => {
        contexts.push({ accessoryUUID: context.accessoryUUID, published: context.published, username: context.username })
        handle(context)
      })

      return { camera, contexts }
    }

    function heldContext(camera: CameraController): unknown {
      // @ts-expect-error: private access
      return camera.accessoryContext
    }

    it('hands a published accessory\'s camera a context with its username and UUID once the restore has run', async () => {
      const name = username(1)
      const target = new Accessory('Camera', uuid.generate('context published'))
      const source = new CameraController(createCameraControllerOptions())
      source.constructServices()
      source.configureServices()
      HAPStorage.storage().setItemSync(ControllerStorage.persistKey(name), {
        accessories: {
          [target.UUID]: [
            {
              type: 'camera',
              controllerData: {
                data: source.serialize(),
              },
            },
          ],
        },
      })
      source.handleControllerRemoved()
      const { camera, contexts } = recordedCamera()
      const restore = camera.deserialize.bind(camera)
      const handedBeforeRestore: number[] = []
      mock.method(camera, 'deserialize').mock.mockImplementation((state) => {
        handedBeforeRestore.push(contexts.length)
        restore(state)
      })
      target.configureController(camera)

      await publish(target, name)

      assert.deepEqual(contexts, [
        { accessoryUUID: target.UUID, published: false, username: undefined },
        { accessoryUUID: target.UUID, published: false, username: name },
        { accessoryUUID: target.UUID, published: true, username: name },
      ])
      assert.deepEqual(handedBeforeRestore, [1])
      assert.deepEqual(heldContext(camera), {
        accessoryInformation: target.getService(Service.AccessoryInformation),
        accessoryUUID: target.UUID,
        published: true,
        username: name,
      })
    })

    it('hands an unpublished accessory\'s camera a context without a username', () => {
      const target = new Accessory('Camera', uuid.generate('context unpublished'))
      const { camera, contexts } = recordedCamera()

      target.configureController(camera)

      assert.deepEqual(contexts, [
        { accessoryUUID: target.UUID, published: false, username: undefined },
      ])
    })

    it('hands a bridged camera its bridge\'s username, and none once it leaves the bridge', async () => {
      const name = username(2)
      const bridge = new Bridge('Bridge', uuid.generate('context bridge'))
      await publish(bridge, name)
      const target = new Accessory('Camera', uuid.generate('context bridged'))
      const { camera, contexts } = recordedCamera()
      target.configureController(camera)

      bridge.addBridgedAccessory(target)
      bridge.removeBridgedAccessory(target)

      assert.deepEqual(contexts, [
        { accessoryUUID: target.UUID, published: false, username: undefined },
        { accessoryUUID: target.UUID, published: true, username: name },
        { accessoryUUID: target.UUID, published: false, username: undefined },
      ])
    })

    it('hands a camera the new username when its accessory is published again under another', async () => {
      const first = username(3)
      const second = username(4)
      const target = new Accessory('Camera', uuid.generate('context renamed'))
      const { camera, contexts } = recordedCamera()
      target.configureController(camera)
      await publish(target, first)
      await target.unpublish()

      await publish(target, second)

      assert.deepEqual(contexts.map(context => context.username), [
        undefined,
        first,
        first,
        first,
        second,
        second,
      ])
      assert.equal((heldContext(camera) as { username: string }).username, second)
    })

    it('hands a controller that is not serializable no context', async () => {
      const target = new Accessory('Switch', uuid.generate('context plain'))
      const controller = Object.assign(new TestController(), {
        handleAccessoryContext: mock.fn(),
      })
      target.configureController(controller)

      await publish(target, username(5))

      assert.equal(controller.handleAccessoryContext.mock.callCount(), 0)
    })

    it('hands a camera the same context again at a second publish, alone and behind a bridge, holding one equal to the first and loading or writing no '
      + 'record', async () => {
      const setItem = mock.method(HAPStorage.storage(), 'setItem')
      const load = mock.method(RecordingProvisioning, 'load')
      const name = username(6)
      const target = new Accessory('Camera', uuid.generate('context repeated'))
      const { camera, contexts } = recordedCamera()
      target.configureController(camera)
      await publish(target, name)
      const held = heldContext(camera)

      await target.unpublish()
      await publish(target, name)

      const bridgeName = username(7)
      const bridge = new Bridge('Bridge', uuid.generate('context repeated bridge'))
      const bridged = new Accessory('Camera', uuid.generate('context repeated bridged'))
      const behind = recordedCamera()
      bridged.configureController(behind.camera)
      bridge.addBridgedAccessory(bridged)
      await publish(bridge, bridgeName)
      const heldBehind = heldContext(behind.camera)

      await bridge.unpublish()
      await publish(bridge, bridgeName)

      assert.deepEqual(contexts.map(context => context.username), [
        undefined,
        name,
        name,
        name,
        name,
        name,
      ])
      assert.deepEqual(heldContext(camera), held)
      assert.notEqual(heldContext(camera), held)
      assert.deepEqual(behind.contexts.map(context => context.username), [
        undefined,
        undefined,
        bridgeName,
        bridgeName,
        bridgeName,
        bridgeName,
        bridgeName,
      ])
      assert.deepEqual(heldContext(behind.camera), heldBehind)
      assert.notEqual(heldContext(behind.camera), heldBehind)
      assert.deepEqual(callArguments(setItem).filter(([key]) => key.startsWith('RecordingProvisioning.')), [])
      assert.equal(load.mock.callCount(), 0)
    })

    it('hands a standalone accessory\'s camera a context reading not published at its configure and after its first publish\'s restore, published at '
      + 'the publish\'s end and not published at its unpublish', async () => {
      const name = username(8)
      const target = new Accessory('Camera', uuid.generate('context published standalone'))
      const { camera, contexts } = recordedCamera()

      target.configureController(camera)
      await publish(target, name)
      await target.unpublish()

      assert.deepEqual(contexts, [
        { accessoryUUID: target.UUID, published: false, username: undefined },
        { accessoryUUID: target.UUID, published: false, username: name },
        { accessoryUUID: target.UUID, published: true, username: name },
        { accessoryUUID: target.UUID, published: false, username: name },
      ])
    })

    it('hands a bridged camera a context reading published at its link to a published bridge, not published at its unlink and at the bridge\'s '
      + 'unpublish, and published at the end of the bridge\'s publish', async () => {
      const name = username(9)
      const bridge = new Bridge('Bridge', uuid.generate('context published bridge'))
      const target = new Accessory('Camera', uuid.generate('context published bridged'))
      const { camera, contexts } = recordedCamera()

      await publish(bridge, name)
      target.configureController(camera)
      bridge.addBridgedAccessory(target)
      bridge.removeBridgedAccessory(target)
      bridge.addBridgedAccessory(target)
      await bridge.unpublish()
      await publish(bridge, name)

      // The configure, the link, the unlink, the link again, the bridge's unpublish, and the bridge's publish after its restore and at its end.
      assert.deepEqual(contexts, [
        { accessoryUUID: target.UUID, published: false, username: undefined },
        { accessoryUUID: target.UUID, published: true, username: name },
        { accessoryUUID: target.UUID, published: false, username: undefined },
        { accessoryUUID: target.UUID, published: true, username: name },
        { accessoryUUID: target.UUID, published: false, username: name },
        { accessoryUUID: target.UUID, published: false, username: name },
        { accessoryUUID: target.UUID, published: true, username: name },
      ])
    })

    it('hands a context reading not published at a destroy to its own camera and to each bridged camera, a bridged accessory\'s own destroy among '
      + 'them', async () => {
      const name = username(10)
      const bridgeName = username(11)
      const target = new Accessory('Camera', uuid.generate('context destroyed'))
      const bridge = new Bridge('Bridge', uuid.generate('context destroyed bridge'))
      const bridged = new Accessory('Camera', uuid.generate('context destroyed bridged'))
      const leaving = new Accessory('Camera', uuid.generate('context destroyed leaving'))
      const own = recordedCamera()
      const behind = recordedCamera()
      const left = recordedCamera()
      target.configureController(own.camera)
      bridged.configureController(behind.camera)
      leaving.configureController(left.camera)
      bridge.addBridgedAccessory(bridged)
      bridge.addBridgedAccessory(leaving)
      await publish(target, name)
      await publish(bridge, bridgeName)
      const ownHanded = own.contexts.length
      const behindHanded = behind.contexts.length
      const leftHanded = left.contexts.length

      await leaving.destroy()
      const leftAtOwnDestroy = left.contexts.slice(leftHanded)
      await target.destroy()
      await bridge.destroy()

      // A destroy unpublishes first, and then hands its own context once its data is removed. A bridged accessory's own destroy takes it off its bridge
      // before that, and its controllers are handed the context the removal hands, reading no username, once at the removal and again at the destroy.
      assert.deepEqual(leftAtOwnDestroy, [
        { accessoryUUID: leaving.UUID, published: false, username: undefined },
        { accessoryUUID: leaving.UUID, published: false, username: undefined },
      ])
      assert.deepEqual(own.contexts.slice(ownHanded), [
        { accessoryUUID: target.UUID, published: false, username: name },
        { accessoryUUID: target.UUID, published: false, username: undefined },
      ])
      assert.deepEqual(behind.contexts.slice(behindHanded), [
        { accessoryUUID: bridged.UUID, published: false, username: bridgeName },
        { accessoryUUID: bridged.UUID, published: false, username: undefined },
      ])
    })

    it('hands a bridged camera no context at its bridge\'s publish after its own destroy', async () => {
      const bridge = new Bridge('Bridge', uuid.generate('context destroyed off bridge'))
      const target = new Accessory('Camera', uuid.generate('context destroyed off bridge camera'))
      const { camera, contexts } = recordedCamera()
      target.configureController(camera)
      bridge.addBridgedAccessory(target)
      await target.destroy()
      const handed = contexts.length

      await publish(bridge, username(24))

      assert.deepEqual(bridge.bridgedAccessories, [])
      assert.deepEqual(contexts.slice(handed), [])
    })

    it('hands a camera being removed a context reading not published, after its untrack and before its factory reset', async () => {
      const name = username(12)
      const target = new Accessory('Camera', uuid.generate('context removed'))
      const { camera, contexts } = recordedCamera()
      target.configureController(camera)
      await publish(target, name)
      // The untrack and the reset stand in the list of the contexts, each where it begins.
      const order: unknown[] = contexts
      const { untrackController } = ControllerStorage.prototype
      const reset = camera.handleFactoryReset.bind(camera)
      mock.method(ControllerStorage.prototype, 'untrackController').mock.mockImplementation(function (this: ControllerStorage, ...args) {
        order.push('untrack')
        untrackController.apply(this, args)
      })
      mock.method(camera, 'handleFactoryReset', () => {
        order.push('reset')
        reset()
      })
      const handed = contexts.length

      target.removeController(camera)

      assert.deepEqual(order.slice(handed), [
        'untrack',
        { accessoryUUID: target.UUID, published: false, username: name },
        'reset',
      ])
    })

    it('replaces the context a camera holds with one differing in whether it reads published alone, its clip path loading and writing no provisioning '
      + 'record', async () => {
      const name = username(13)
      const target = new Accessory('Camera', uuid.generate('context published alone'))
      const camera = new CameraController(capabilitiesCameraOptions({
        streaming: idleStreaming(),
        videoSensors: [FIRST_VIDEO_SENSOR],
      }))
      target.configureController(camera)
      await publish(target, name)
      const held = heldContext(camera) as ControllerAccessoryContext
      const load = mock.method(RecordingProvisioning, 'load')
      const setItem = mock.method(HAPStorage.storage(), 'setItem')
      const removeItem = mock.method(HAPStorage.storage(), 'removeItem')
      const erase = mock.method(HAPStorage.storage(), 'erase')
      const moved = { ...held, published: !held.published }

      camera.handleAccessoryContext(moved)

      assert.equal(heldContext(camera), moved)
      // @ts-expect-error: private access
      assert.deepEqual(camera.cmafRecordingManagement.identity, { accessoryUUID: target.UUID, username: name })
      assert.equal(load.mock.callCount(), 0)
      assert.deepEqual(callArguments(setItem).filter(([key]) => key.startsWith('RecordingProvisioning.')), [])
      assert.deepEqual(callArguments(removeItem).filter(([key]) => key.startsWith('RecordingProvisioning.')), [])
      assert.deepEqual(callArguments(erase).filter(([key]) => key.startsWith('RecordingProvisioning.')), [])
    })

    it('logs a controller\'s failure to take its accessory\'s context and goes on with the hand and its caller, a bridge\'s unpublish destroying its '
      + 'advertiser and telling every later controller, and a publish, an unlink and the controller\'s own removal each running to its end', async () => {
      const name = username(14)
      const bridge = new Bridge('Bridge', uuid.generate('context guarded bridge'))
      const failing = new Accessory('Failing Camera', uuid.generate('context guarded failing'))
      const later = new Accessory('Camera', uuid.generate('context guarded later'))
      const own = recordedCamera()
      const after = recordedCamera()
      const thrower = new CameraController(createCameraControllerOptions())
      const handle = thrower.handleAccessoryContext.bind(thrower)
      const error = mock.method(console, 'error', () => undefined)
      // The first line of each logged failure: the accessory's name, the sentence and the thrown error's own first line.
      const failures = (): string[] => callArguments(error).map(([line]) => String(line).split('\n')[0])
      const FAILED = '[Failing Camera] A controller failed to take its accessory\'s context: Error: A listener of the plugin\'s failed.'
      let throwing = false

      // Once armed, the controller throws out of its handler, as a listener a plugin attached to a characteristic the handler writes would.
      mock.method(thrower, 'handleAccessoryContext').mock.mockImplementation((context) => {
        if (throwing) {
          throw new Error('A listener of the plugin\'s failed.')
        }

        handle(context)
      })

      bridge.configureController(own.camera)
      failing.configureController(thrower)
      later.configureController(after.camera)
      bridge.addBridgedAccessory(failing)
      bridge.addBridgedAccessory(later)
      await publish(bridge, name)

      const destroy = mock.method(bridge._advertiser!, 'destroy')
      const ownHanded = own.contexts.length
      const laterHanded = after.contexts.length

      throwing = true

      assert.equal(await bridge.unpublish(), undefined)
      assert.equal(destroy.mock.callCount(), 1)
      assert.deepEqual(own.contexts.slice(ownHanded), [
        { accessoryUUID: bridge.UUID, published: false, username: name },
      ])
      assert.deepEqual(after.contexts.slice(laterHanded), [
        { accessoryUUID: later.UUID, published: false, username: name },
      ])
      assert.deepEqual(failures(), [FAILED])

      error.mock.resetCalls()
      await publish(bridge, name)

      // A publish hands its context once its controller storage has restored what it holds and again at its end, and the controller fails at each.
      assert.deepEqual(after.contexts.at(-1), { accessoryUUID: later.UUID, published: true, username: name })
      assert.deepEqual(failures(), [FAILED, FAILED])

      error.mock.resetCalls()
      bridge.removeBridgedAccessory(failing)

      assert.deepEqual(bridge.bridgedAccessories, [later])
      assert.deepEqual(failures(), [FAILED])

      const removal: string[] = []
      const reset = thrower.handleFactoryReset.bind(thrower)
      const remove = thrower.handleControllerRemoved.bind(thrower)
      mock.method(thrower, 'handleFactoryReset', () => {
        removal.push('handleFactoryReset')
        reset()
      })
      mock.method(thrower, 'handleControllerRemoved', () => {
        removal.push('handleControllerRemoved')
        remove()
      })

      error.mock.resetCalls()
      failing.removeController(thrower)

      // The removal's own factory reset, its one reset of the camera, runs before handleControllerRemoved.
      assert.deepEqual(removal, ['handleFactoryReset', 'handleControllerRemoved'])
      assert.deepEqual(failures(), [FAILED])
    })
  })

  describe('the recording provisioning record', () => {
    afterEach(() => {
      mock.reset()
    })

    const CAMERA_KEY = {
      key: Buffer.alloc(32, 0x5A),
      keyNumber: 1n,
    }
    const PUBLISHING_POINT = {
      serverCACertificates: [
        {
          certificate: Buffer.from('3082a1', 'hex'),
        },
      ],
      url: 'https://ingest.example/v1/token/',
    }

    // A camera's entry with a hub's Camera Key and publishing point beside its marks.
    function provisioned(name: string, accessoryUUID: string): void {
      RecordingProvisioning.save(name, accessoryUUID, {
        cameraKey: CAMERA_KEY,
        clipMark: 9n,
        publishingPoint: PUBLISHING_POINT,
        sequenceMark: 5n,
      })
    }

    it('clears the camera\'s entry to its marks at the last pairing\'s removal before the camera resets', async () => {
      mock.method(EventedHTTPServer, 'destroyExistingConnectionsAfterUnpair', () => undefined)
      const name = username(16)
      const target = new Accessory('Camera', uuid.generate('record unpaired'))
      const camera = new CameraController(createCameraControllerOptions())
      target.configureController(camera)
      const pairings = AccessoryInfo.create(name)
      pairings.addPairedClient(clientUsername0, clientPublicKey0, PermissionTypes.ADMIN)
      pairings.save = mock.fn()
      target._accessoryInfo = pairings
      provisioned(name, target.UUID)
      const readAtReset: unknown[] = []
      const reset = camera.handleFactoryReset.bind(camera)
      mock.method(camera, 'handleFactoryReset', () => {
        readAtReset.push(RecordingProvisioning.load(name, target.UUID))
        reset()
      })

      // @ts-expect-error: private access
      target.handleRemovePairing(connection, clientUsername0, callback)
      await settle()

      assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [0])))
      assert.deepEqual(readAtReset, [
        { clipMark: 9n, sequenceMark: 5n },
      ])
      assert.deepEqual(RecordingProvisioning.load(name, target.UUID), { clipMark: 9n, sequenceMark: 5n })
    })

    it('clears every bridged camera\'s entry to its marks at the bridge\'s last pairing\'s removal before the camera resets', async () => {
      mock.method(EventedHTTPServer, 'destroyExistingConnectionsAfterUnpair', () => undefined)
      const name = username(19)
      const bridge = new Bridge('Bridge', uuid.generate('record unpaired bridge'))
      const target = new Accessory('Camera', uuid.generate('record unpaired bridged'))
      const camera = new CameraController(createCameraControllerOptions())
      target.configureController(camera)
      bridge.addBridgedAccessory(target)
      await publish(bridge, name)
      bridge._accessoryInfo!.addPairedClient(clientUsername0, clientPublicKey0, PermissionTypes.ADMIN)
      provisioned(name, target.UUID)
      const readAtReset: unknown[] = []
      const reset = camera.handleFactoryReset.bind(camera)
      mock.method(camera, 'handleFactoryReset', () => {
        readAtReset.push(RecordingProvisioning.load(name, target.UUID))
        reset()
      })

      // @ts-expect-error: private access
      bridge.handleRemovePairing(connection, clientUsername0, callback)
      // the removal is answered once the bridge's pairing record is on disk
      await HAPStorage.storage().idle()

      assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [0])))
      assert.deepEqual(readAtReset, [
        { clipMark: 9n, sequenceMark: 5n },
      ])
      assert.deepEqual(RecordingProvisioning.load(name, target.UUID), { clipMark: 9n, sequenceMark: 5n })
    })

    it('keeps the record as stored and warns once per failed write at a bridged camera\'s removal, a first publish and the last pairing\'s removal', async () => {
      mock.method(EventedHTTPServer, 'destroyExistingConnectionsAfterUnpair', () => undefined)
      const warn = mock.method(console, 'warn', () => undefined)
      const removedName = username(20)
      const removedBridge = new Bridge('Front Bridge', uuid.generate('record failed removal bridge'))
      const removed = new Accessory('Front Camera', uuid.generate('record failed removal'))
      const earlyName = username(21)
      const earlyBridge = new Bridge('Back Bridge', uuid.generate('record failed early bridge'))
      const early = new Accessory('Back Camera', uuid.generate('record failed early'))
      const unpairedName = username(22)
      const unpaired = new Accessory('Side Camera', uuid.generate('record failed unpaired'))
      const pairings = AccessoryInfo.create(unpairedName)
      const keyOnly = { cameraKey: CAMERA_KEY, publishingPoint: PUBLISHING_POINT }
      await publish(removedBridge, removedName)
      removedBridge.addBridgedAccessory(removed)
      provisioned(removedName, removed.UUID)
      provisioned(earlyName, early.UUID)
      earlyBridge.addBridgedAccessory(early)
      earlyBridge.removeBridgedAccessory(early)
      pairings.addPairedClient(clientUsername0, clientPublicKey0, PermissionTypes.ADMIN)
      pairings.save = mock.fn()
      unpaired._accessoryInfo = pairings
      RecordingProvisioning.save(unpairedName, unpaired.UUID, keyOnly)
      await HAPStorage.storage().idle()

      // Only the records' own writes fail. The publish still stores the accessory's pairing data.
      const keys = [removedName, earlyName, unpairedName].map(name => RecordingProvisioning.persistKey(name))
      const stored = keys.map(key => storedText(key))
      // The unpaired camera's clear leaves its entry with no mark, which removes the record.
      const acts = ['written', 'written', 'removed'] as const
      let failing: ReturnType<typeof failWrites> | undefined

      try {
        failing = failWrites(keys, 'ENOSPC')
        assert.doesNotThrow(() => removedBridge.removeBridgedAccessory(removed))
        assert.equal(await publish(earlyBridge, earlyName), undefined)
        // @ts-expect-error: private access
        assert.doesNotThrow(() => unpaired.handleRemovePairing(connection, clientUsername0, callback))
        await settle()
        await HAPStorage.storage().idle()

        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [0])))
        // Each failed write is the store's to warn of, once for its record, naming its file.
        const lines = callArguments(warn).map(([line]) => line)

        assert.deepEqual(callArguments(warn), lines.map(line => [line]))
        assert.equal(lines.length, keys.length)
        for (const [index, key] of keys.entries()) {
          assert.ok(lines[index].includes(`${failedWriteWarning(key, acts[index])}ENOSPC: `))
        }
        // Each file keeps the record as stored, the hubs' Camera Key and publishing point beside the marks.
        assert.deepEqual(keys.map(key => storedText(key)), stored)
        assert.deepEqual([removed, early, unpaired].map((camera, index) => Object.keys(JSON.parse(stored[index]!).accessories[camera.UUID]).sort()), [
          [
            'cameraKey',
            'clipMark',
            'keyNumber',
            'sequenceMark',
            'serverCAs',
            'url',
          ],
          [
            'cameraKey',
            'clipMark',
            'keyNumber',
            'sequenceMark',
            'serverCAs',
            'url',
          ],
          [
            'cameraKey',
            'keyNumber',
            'serverCAs',
            'url',
          ],
        ])
        // Memory holds each failed clear's wanted state: the removed and the early camera's entries cleared to their marks, the unpaired camera's gone.
        assert.deepEqual(RecordingProvisioning.load(removedName, removed.UUID), { clipMark: 9n, sequenceMark: 5n })
        assert.deepEqual(RecordingProvisioning.load(earlyName, early.UUID), { clipMark: 9n, sequenceMark: 5n })
        assert.equal(RecordingProvisioning.load(unpairedName, unpaired.UUID), undefined)
      } finally {
        failing?.restore()
        await Promise.all(keys.map(key => HAPStorage.storage().settled(key)))
      }
    })

    it('clears a camera\'s entry to its marks when it leaves a published bridge and keeps its neighbor\'s whole', async () => {
      const name = username(17)
      const bridge = new Bridge('Bridge', uuid.generate('record bridge'))
      const target = new Accessory('Camera', uuid.generate('record bridged'))
      const neighbor = uuid.generate('record neighbor')
      await publish(bridge, name)
      provisioned(name, target.UUID)
      provisioned(name, neighbor)
      bridge.addBridgedAccessory(target)

      bridge.removeBridgedAccessory(target)

      assert.deepEqual(RecordingProvisioning.load(name, target.UUID), { clipMark: 9n, sequenceMark: 5n })
      assert.deepEqual(RecordingProvisioning.load(name, neighbor), {
        cameraKey: CAMERA_KEY,
        clipMark: 9n,
        publishingPoint: PUBLISHING_POINT,
        sequenceMark: 5n,
      })
    })

    it('takes a camera off its published bridge at its own destroy as a removal does, its link, its bridge\'s listeners and its entry\'s credentials gone '
      + 'and its neighbor\'s entry whole', async () => {
      const name = username(23)
      const bridge = new Bridge('Bridge', uuid.generate('record destroyed bridge'))
      const target = new Accessory('Camera', uuid.generate('record destroyed bridged'))
      const neighbor = uuid.generate('record destroyed neighbor')
      await publish(bridge, name)
      provisioned(name, target.UUID)
      provisioned(name, neighbor)
      bridge.addBridgedAccessory(target)

      await target.destroy()

      assert.deepEqual(bridge.bridgedAccessories, [])
      assert.equal(target.bridged, false)
      assert.equal(target.bridge, undefined)
      // @ts-expect-error: private access
      assert.equal(bridge.bridgedAccessoryListeners.has(target), false)
      // @ts-expect-error: private access
      assert.deepEqual(bridge.controllerStorage.linkedAccessories, [])
      // @ts-expect-error: private access
      assert.equal(target.controllerStorage.parent, undefined)
      assert.deepEqual(RecordingProvisioning.load(name, target.UUID), { clipMark: 9n, sequenceMark: 5n })
      assert.deepEqual(RecordingProvisioning.load(name, neighbor), {
        cameraKey: CAMERA_KEY,
        clipMark: 9n,
        publishingPoint: PUBLISHING_POINT,
        sequenceMark: 5n,
      })
    })

    it('clears the entry of a camera that left a bridge before its first publish to its marks once that publish loads storage, before the camera hears it', async () => {
      const name = username(18)
      const bridge = new Bridge('Bridge', uuid.generate('record unpublished bridge'))
      const target = new Accessory('Camera', uuid.generate('record removed early'))
      const neighbor = uuid.generate('record early neighbor')
      const camera = new CameraController(createCameraControllerOptions())
      target.configureController(camera)
      provisioned(name, target.UUID)
      provisioned(name, neighbor)
      bridge.addBridgedAccessory(target)
      bridge.removeBridgedAccessory(target)

      assert.deepEqual(RecordingProvisioning.load(name, target.UUID), {
        cameraKey: CAMERA_KEY,
        clipMark: 9n,
        publishingPoint: PUBLISHING_POINT,
        sequenceMark: 5n,
      })

      // The camera is added back before the publish: the publish hands it the username, which it must hear only after its entry is cleared.
      bridge.addBridgedAccessory(target)
      const order: unknown[] = []
      const load = bridge.controllerStorage.load.bind(bridge.controllerStorage)
      const clear = RecordingProvisioning.clearProvisioning.bind(RecordingProvisioning)
      const hear = camera.handleAccessoryContext.bind(camera)
      mock.method(bridge.controllerStorage, 'load').mock.mockImplementation((username) => {
        order.push('load')
        load(username)
      })
      mock.method(RecordingProvisioning, 'clearProvisioning').mock.mockImplementation((...cleared) => {
        order.push(['clear', ...cleared])

        return clear(...cleared)
      })
      // The first context alone is listed, as the row holds where it stands and not how many follow it.
      mock.method(camera, 'handleAccessoryContext').mock.mockImplementationOnce((context) => {
        order.push(['hear', context.username])
        hear(context)
      })

      await publish(bridge, name)

      assert.deepEqual(RecordingProvisioning.load(name, target.UUID), { clipMark: 9n, sequenceMark: 5n })
      assert.deepEqual(RecordingProvisioning.load(name, neighbor), {
        cameraKey: CAMERA_KEY,
        clipMark: 9n,
        publishingPoint: PUBLISHING_POINT,
        sequenceMark: 5n,
      })

      // The accessory's clear comes first, and the camera, which starts without the capabilities block, then clears its own entry inside the context it
      // hears, finding it cleared already and writing nothing.
      assert.deepEqual(order, [
        'load',
        ['clear', name, target.UUID],
        ['hear', name],
        ['clear', name, target.UUID],
      ])
    })
  })

  describe('cleanupAccessoryData', () => {
    afterEach(() => {
      mock.reset()
    })

    // Writes each record of the username to the store's folder as another process would, which the store, having read its folder before, learns nothing of.
    function leaveRecords(name: string): void {
      const directory = storeDirectory()

      for (const key of recordKeys(name)) {
        fs.writeFileSync(path.join(directory, key), '{"a":1}')
      }
    }

    for (const [described, earlier] of [
      ['after this process read its folder', false],
      ['after an earlier cleanup of the username', true],
    ] as [string, boolean][]) {
      it(`should settle once every record of the username another process saved ${described} is removed`, async () => {
        const name = username(earlier ? 61 : 60)

        if (earlier) {
          leaveRecords(name)
          await Accessory.cleanupAccessoryData(name)
        }

        leaveRecords(name)

        assert.equal(await Accessory.cleanupAccessoryData(name), undefined)
        assert.deepEqual(recordKeys(name).filter(key => storedText(key) !== undefined), [])
      })
    }

    it('should reject with the identifier cache\'s failure, the first in the records\' order, once every removal has ended, where the pairing record\'s failed '
      + 'before it', async () => {
      const name = username(62)
      const store = HAPStorage.storage()
      const pairing = AccessoryInfo.persistKey(name)
      const identifiers = IdentifierCache.persistKey(name)
      const warn = mock.method(console, 'warn', () => undefined)
      leaveRecords(name)
      const failing = failWrites([identifiers, pairing], 'EIO')
      let left: string[] | undefined

      try {
        // the save takes the pairing record's place in the writer's queue ahead of every other record of the cleanup, which makes its erase the first to run
        void store.setItem(pairing, { a: 2 })

        const cleaned = Accessory.cleanupAccessoryData(name).finally(() => {
          left = recordKeys(name).filter(key => storedText(key) !== undefined)
        })

        await assert.rejects(cleaned, (error: Error) => error.message.endsWith(`${identifiers}'`))
      } finally {
        failing.restore()
      }

      const warned = callArguments(warn).map(([line]) => [identifiers, pairing].find(key => String(line).startsWith(failedWriteWarning(key, 'erased'))))

      assert.deepEqual(warned, [pairing, identifiers])
      assert.deepEqual(left, [pairing, identifiers])
    })

    it('should reject with the pairing record\'s failure where that record\'s removal alone fails, the others gone', async () => {
      const name = username(66)
      const key = AccessoryInfo.persistKey(name)
      mock.method(console, 'warn', () => undefined)
      leaveRecords(name)
      const failing = failWrites(key, 'EIO')

      try {
        await assert.rejects(Accessory.cleanupAccessoryData(name), (error: Error) => error.message.endsWith(`${key}'`))
      } finally {
        failing.restore()
      }

      assert.deepEqual(recordKeys(name).filter(left => storedText(left) !== undefined), [key])
    })

    it('should raise no unhandled rejection where a cleanup nobody waits on fails', async () => {
      const name = username(63)
      const key = AccessoryInfo.persistKey(name)
      const unhandled = mock.fn()
      const warn = mock.method(console, 'warn', () => undefined)
      leaveRecords(name)
      const failing = failWrites(key, 'EIO')
      process.on('unhandledRejection', unhandled)

      try {
        void Accessory.cleanupAccessoryData(name)
        await HAPStorage.storage().idle()
        await settle()
        await settle()
      } finally {
        process.off('unhandledRejection', unhandled)
        failing.restore()
      }

      assert.equal(failing.attempts(), 1)
      assert.equal(warn.mock.callCount(), 1)
      assert.equal(unhandled.mock.callCount(), 0)
    })

    it('should reject, and throw nothing at the call, where the store fails at its first use or refuses the username\'s keys', async () => {
      const failure = new Error('The folder could not be read.')
      const records = mock.method(HAPStorage, 'records', () => {
        throw failure
      })
      const unread = Accessory.cleanupAccessoryData(username(64))
      records.mock.restore()

      await assert.rejects(unread, (reason: unknown) => reason === failure)

      const refused = Accessory.cleanupAccessoryData('../AB')

      await assert.rejects(refused, { message: /plain filename/ })
    })

    it('should let a destroy settle where a removal of its data fails, the store warning of it', async () => {
      const name = username(65)
      const key = AccessoryInfo.persistKey(name)
      const target = new Accessory('Destroyed', uuid.generate('destroy removal fails'))
      await publish(target, name)
      await HAPStorage.storage().idle()
      const warn = mock.method(console, 'warn', () => undefined)
      const failing = failWrites(key, 'EIO')

      try {
        assert.equal(await target.destroy(), undefined)
      } finally {
        failing.restore()
      }

      assert.equal(failing.attempts(), 1)
      assert.equal(warn.mock.callCount(), 1)
      assert.ok(String(warn.mock.calls[0].arguments[0]).startsWith(`${failedWriteWarning(key, 'erased')}EIO: `))
      assert.deepEqual(recordKeys(name).filter(left => storedText(left) !== undefined), [key])
    })
  })

  describe('publish', () => {
    // A service HomeKit is never served: without a name it does not even get a Name characteristic.
    const emptyService = (): Service => new Service('', uuid.generate('a service without characteristics'))

    it('blocks a standalone accessory containing invalid characteristic permissions', async () => {
      const service = accessory.addService(Service.Switch)
      const characteristic = service.getCharacteristic(Characteristic.On)
      ;(characteristic.props as { perms: unknown }).perms = [null, Perms.NOTIFY]
      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
      }

      await assert.rejects(accessory.publish(publishInfo), { message: /Test Accessory.*Switch.*On.*invalid permissions/ })
      // @ts-expect-error: verify publication stopped before internal initialization
      assert.equal(accessory.initialized, false)
    })

    it('should report a service without characteristics added after publish instead of throwing from the timer', () => {
      fakeTime.install()
      const error = mock.method(console, 'error', () => undefined)
      try {
        accessory = new Accessory(TEST_DISPLAY_NAME, TEST_UUID)
        fakeTime.advance(1500) // the configuration update queued by the constructor
        const advertiser = {
          updateAdvertisement: mock.fn(),
          destroy: mock.fn(),
        }
        const internals = accessory as any
        internals._accessoryInfo = accessoryInfoUnpaired
        internals._identifierCache = new IdentifierCache(serverUsername)
        internals._advertiser = advertiser

        accessory.addService(emptyService())

        assert.doesNotThrow(() => fakeTime.advance(1500))
        assert.ok(callArguments(error).some(([line, ...rest]) => (typeof line === 'string')
          && /\[Test Accessory\].*does not have any characteristics/.test(line) && (rest.length === 0)))
        assert.equal(advertiser.updateAdvertisement.mock.callCount(), 0)
      } finally {
        error.mock.restore()
        fakeTime.uninstall()
      }
    })

    it('should build the setup URI again when it is published again with another pincode', async () => {
      const publishInfo: PublishInfo = {
        username: 'AB:CD:EF:00:11:99',
        pincode: '123-45-678',
        category: Categories.SWITCH,
        advertiser: MDNSAdvertiser.BONJOUR,
        setupID: 'ABCD',
      }

      await accessory.publish(publishInfo)
      const first = accessory.setupURI()
      await accessory.unpublish()

      await accessory.publish({ ...publishInfo, pincode: '876-54-321', setupID: 'WXYZ' })
      const second = accessory.setupURI()

      assert.match(first, /^X-HM:\/\/.*ABCD$/)
      assert.match(second, /^X-HM:\/\/.*WXYZ$/)
      assert.notDeepEqual(second, first)
    })

    it('should add the identifying tag to the name once when a publish that failed after adding it is called again', async () => {
      // This row holds the tag on the name alone. It does not say that a publish called again after a failed one is supported: what else a failed
      // first publish leaves behind is not read here.
      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '123-45-678',
        category: Categories.SWITCH,
        advertiser: MDNSAdvertiser.BONJOUR,
      }
      const load = mock.method(AccessoryInfo, 'load')
      load.mock.mockImplementationOnce(() => {
        throw new Error('the stored record could not be read')
      })

      try {
        await assert.rejects(accessory.publish(publishInfo), (error: Error) => error.message.includes('the stored record could not be read'))
        const tagged = accessory.displayName
        assert.match(tagged, new RegExp(`^${TEST_DISPLAY_NAME} [0-9A-F]{4}$`))

        await accessory.publish(publishInfo)

        assert.deepEqual(accessory.displayName, tagged)
        assert.deepEqual(accessory.getService(Service.AccessoryInformation)!.getCharacteristic(Characteristic.Name).value, tagged)
      } finally {
        load.mock.restore()
      }
    })

    for (const [under, username] of [
      ['the same username', serverUsername],
      ['another username', 'AB:CD:EF:00:11:9D'],
    ]) {
      it(`should publish again under ${under} after a publish that an unpublish stopped, its controller storage loaded once`, async () => {
        // This row holds a publish that follows one an unpublish stopped. A publish that follows one that failed for another reason may meet more, which
        // is not read here.
        const publishInfo: PublishInfo = {
          username: serverUsername,
          pincode: '123-45-678',
          category: Categories.SWITCH,
          advertiser: MDNSAdvertiser.BONJOUR,
        }
        const read = mock.method(HAPStorage.storage(), 'getItem')

        try {
          const stopped = accessory.publish(publishInfo)

          await accessory.unpublish()
          assert.equal(await stopped, undefined)
          assert.equal(accessory._server, undefined)

          await accessory.publish({ ...publishInfo, username })
          await awaitEventOnce(accessory, AccessoryEventTypes.ADVERTISED)

          // The controller storage was read under the first publish's username, once, and under no other.
          const loads = callArguments(read).map(([key]) => key).filter(key => key.startsWith('ControllerStorage.'))

          assert.notEqual(accessory._server, undefined)
          assert.deepEqual(loads, [
            ControllerStorage.persistKey(serverUsername),
          ])
        } finally {
          read.mock.restore()
        }
      })
    }

    for (const [fault, username, value] of [
      ['holds no cache', 'AB:CD:EF:00:11:9A', {}],
      [
        'holds a cache which is an array',
        'AB:CD:EF:00:11:9B',
        { cache: [] },
      ],
    ] as [string, string, unknown][]) {
      it(`should warn once naming the file of a stored identifier record that ${fault}, read it as absent and publish with fresh ids, setting it aside `
        + 'before the new cache is saved', async () => {
        const key = IdentifierCache.persistKey(username)
        const store = HAPStorage.storage()
        await store.setItem(key, value)
        const warn = mock.method(console, 'warn', () => undefined)
        let warnings: string[]

        try {
          assert.equal(IdentifierCache.load(username), null)
          assert.equal(IdentifierCache.load(username), null)
          assert.equal(warn.mock.callCount(), 1)

          await accessory.publish({
            username,
            pincode: '123-45-678',
            category: Categories.SWITCH,
            advertiser: MDNSAdvertiser.BONJOUR,
          })
          await store.idle()
        } finally {
          warnings = callArguments(warn).map(([message]) => String(message)).filter(message => message.includes(key))
          warn.mock.restore()
        }

        const asideNames = fs.readdirSync(storeDirectory()).filter(name => name.startsWith(`.${key}.corrupt-`))
        assert.equal(asideNames.length, 1)
        assert.equal(storedText(asideNames[0]), JSON.stringify(value))
        assert.equal(warnings.length, 2)
        assert.ok(warnings[0].includes(`'${path.join(storeDirectory(), key)}' holds no record HAP-NodeJS can use and was ignored.`))
        assert.ok(warnings[1].includes(`was kept as '${path.join(storeDirectory(), asideNames[0])}'.`))

        // the publish handed out fresh ids, one after another from the first, and the file holds the cache it saved
        const iids = accessory.services.flatMap(service => [
          service.iid!,
          ...service.characteristics.map(characteristic => characteristic.iid!),
        ])
        assert.deepEqual(iids.toSorted((a, b) => a - b), iids.map((_, index) => index + 1))
        assert.deepEqual(JSON.parse(storedText(key)!), { cache: accessory._identifierCache!._cache })
      })
    }

    describe('the records it waits for', () => {
      it('should start no server while the identity record\'s write is held, and reject when that write fails', async () => {
        const name = username(40)
        const target = new Accessory('Identity', uuid.generate('identity held'))
        const key = AccessoryInfo.persistKey(name)
        const held = holdWrites(key)

        try {
          const publishing = publish(target, name)
          await held.reached
          await settle()

          assert.equal(target._server, undefined)

          held.release()
          await publishing

          assert.notEqual(target._server, undefined)
        } finally {
          held.restore()
        }

        const failedName = username(41)
        const failing = failWrites(AccessoryInfo.persistKey(failedName), 'EIO')
        const warn = mock.method(console, 'warn', () => undefined)

        try {
          await assert.rejects(publish(new Accessory('Identity', uuid.generate('identity failed')), failedName), { code: 'EIO' })
        } finally {
          failing.restore()
          warn.mock.restore()
          await HAPStorage.storage().settled(AccessoryInfo.persistKey(failedName))
        }
      })

      it('should write no identifier cache back after a destroy made while the identity record\'s write is held', async () => {
        const name = username(42)
        const target = new Accessory('Identity', uuid.generate('identity destroyed'))
        const held = holdWrites(AccessoryInfo.persistKey(name))
        let destroyed: Promise<void>

        try {
          const publishing = publish(target, name)
          await held.reached
          destroyed = target.destroy()
          held.release()

          await assert.rejects(publishing, (error: Error) => error.message.includes('The accessory was destroyed while it was being published'))
          await destroyed
        } finally {
          held.restore()
        }

        await HAPStorage.storage().idle()

        assert.equal(target._server, undefined)
        assert.deepEqual(recordKeys(name).map(key => storedText(key)), [
          undefined,
          undefined,
          undefined,
          undefined,
        ])
      })

      it('should leave none of the records of the username it was last published under once the store is idle after a publish under another', async () => {
        const previous = username(43)
        const store = HAPStorage.storage()
        const keys = recordKeys(previous)

        await AccessoryInfo.create(previous).save()
        await new IdentifierCache(previous).save()
        await store.setItem(ControllerStorage.persistKey(previous), { accessories: {} })
        await store.setItem(RecordingProvisioning.persistKey(previous), { accessories: {} })
        assert.deepEqual(keys.map(key => storedText(key) === undefined), [false, false, false, false])

        const target = new Accessory('Renamed', uuid.generate('username changed'))
        target.lastKnownUsername = previous
        await publish(target, username(44))
        await store.idle()

        assert.deepEqual(keys.map(key => storedText(key)), [
          undefined,
          undefined,
          undefined,
          undefined,
        ])
      })

      it('should settle an unpublish only once its username\'s records are on disk, and never reject it for a store failure', async () => {
        const name = username(45)
        const target = new Accessory('Unpublished', uuid.generate('unpublish waits'))
        const key = AccessoryInfo.persistKey(name)
        await publish(target, name)
        const held = holdWrites(key)

        try {
          target._accessoryInfo!.displayName = 'Renamed'
          void target._accessoryInfo!.save()
          await held.reached
          let unpublished = false
          const unpublishing = target.unpublish().then(() => {
            unpublished = true
          })
          await settle()

          assert.equal(unpublished, false)

          held.release()
          await unpublishing
        } finally {
          held.restore()
        }

        assert.partialDeepStrictEqual(JSON.parse(storedText(key)!), { displayName: 'Renamed' })

        const failing = failWrites(key, 'EIO')
        const warn = mock.method(console, 'warn', () => undefined)

        try {
          target._accessoryInfo!.displayName = 'Renamed again'
          void target._accessoryInfo!.save()

          assert.equal(await target.unpublish(), undefined)
          assert.equal(failing.attempts(), 1)
        } finally {
          failing.restore()
          warn.mock.restore()
          await HAPStorage.storage().settled(key)
        }
      })

      it('should reject an unpublish over an advertiser whose goodbye fails with that failure only once its username\'s records are on disk', async () => {
        const name = username(46)
        const target = new Accessory('Unpublished', uuid.generate('unpublish goodbye fails'))
        const key = AccessoryInfo.persistKey(name)
        const failure = new Error('The goodbye could not be sent.')
        await publish(target, name)
        const goodbye = mock.method(target._advertiser!, 'destroy', async () => {
          throw failure
        })
        const held = holdWrites(key)
        const outcome = mock.fn()

        try {
          target._accessoryInfo!.displayName = 'Renamed'
          void target._accessoryInfo!.save()
          await held.reached
          const unpublishing = target.unpublish().catch(outcome)
          await settle()

          assert.equal(outcome.mock.callCount(), 0)

          held.release()
          await unpublishing
        } finally {
          held.restore()
          goodbye.mock.restore()
        }

        assert.deepEqual(callArguments(outcome), [
          [failure],
        ])
        assert.partialDeepStrictEqual(JSON.parse(storedText(key)!), { displayName: 'Renamed' })
      })

      it('should reject a destroy over an advertiser whose goodbye fails with that failure only once the store is idle', async () => {
        const store = HAPStorage.storage()
        const failure = new Error('The goodbye could not be sent.')
        const target = new Accessory('Destroyed', uuid.generate('destroy goodbye fails'))
        const internals = target as any
        // a record never saved: the destroy's removals find nothing on disk, which leaves the store's idle as what the destroy waits for
        internals._accessoryInfo = AccessoryInfo.create(username(47))
        internals._advertiser = {
          destroy: mock.fn(async () => {
            throw failure
          }),
        }
        const held = holdWrites('unrelated.json')
        const outcome = mock.fn()

        try {
          const unrelated = store.setItem('unrelated.json', 1)
          await held.reached
          const destroying = target.destroy().catch(outcome)
          await settle()

          assert.equal(outcome.mock.callCount(), 0)

          held.release()
          await Promise.all([destroying, unrelated])
        } finally {
          held.restore()
          await store.removeItem('unrelated.json')
        }

        assert.deepEqual(callArguments(outcome), [
          [failure],
        ])
      })

      it('should settle a destroy with every record it removed off the disk', async () => {
        const name = username(48)
        const target = new Accessory('Destroyed', uuid.generate('destroy removes'))
        const store = HAPStorage.storage()
        const keys = recordKeys(name)
        await publish(target, name)
        await store.setItem(ControllerStorage.persistKey(name), { accessories: {} })
        await store.setItem(RecordingProvisioning.persistKey(name), { accessories: {} })
        await store.idle()
        assert.deepEqual(keys.map(key => storedText(key) === undefined), [false, false, false, false])

        await target.unpublish()
        await target.destroy()

        assert.deepEqual(keys.map(key => storedText(key)), [
          undefined,
          undefined,
          undefined,
          undefined,
        ])
      })
    })

    describe('a configuration change made while it waits', () => {
      let name: string
      let camera: Accessory
      let held: HeldWrites

      beforeEach(() => {
        name = username(49)
        camera = new Accessory('Camera', uuid.generate('changed while it waits'))
        camera.addService(Service.CameraCapabilities, 'Capabilities').updateCharacteristic(Characteristic.CameraCapabilitiesData, 'AQEB')
      })

      afterEach(() => {
        held.restore()
        fakeTime.uninstall()
        mock.reset()
      })

      /* An accessory's second publish, held at its wait for the identity record's write, which it makes only where the record changed: a new display name
       * changes it. A second publish starts from the hash the first one stored, where a first publish raises the number whatever a row does. The clock the
       * passes run on is faked and nothing else is, which leaves the store its own turns of the event loop. Answers the publish, and a function that reads
       * by how much the configuration number has risen since the last run.
       */
      async function secondPublish(
        target: Accessory,
        { advertiser, sinceLastRun }: { advertiser?: MDNSAdvertiser, sinceLastRun?: () => void } = {},
      ): Promise<{ publishing: Promise<void>, raised: () => number }> {
        await publish(target, name)
        await target.unpublish()

        const lastRun = target._accessoryInfo!.getConfigVersion()

        fakeTime.install({
          fake: ['setTimeout'],
        })
        sinceLastRun?.()
        target.displayName = 'Renamed'
        held = holdWrites(AccessoryInfo.persistKey(name))
        const publishing = publish(target, name, advertiser)
        await held.reached

        return {
          publishing,
          raised: () => target._accessoryInfo!.getConfigVersion() - lastRun,
        }
      }

      for (const [what, change] of [
        [
          'an added service',
          () => camera.addService(Service.MotionSensor, 'Motion'),
        ],
        [
          'a changed value that states a camera\'s configuration',
          () => camera.getService(Service.CameraCapabilities)!.updateCharacteristic(Characteristic.CameraCapabilitiesData, 'AQEC'),
        ],
      ] as [string, () => void][]) {
        it(`should have raised the number once as the publish settles, the pass the change asked for announcing nothing: ${what}`, async () => {
          const { publishing, raised } = await secondPublish(camera)

          change()
          held.release()
          await publishing

          assert.equal(raised(), 1)

          const updateAdvertisement = mock.method(camera._advertiser!, 'updateAdvertisement')
          fakeTime.advance(1000)

          assert.equal(raised(), 1)
          assert.equal(updateAdvertisement.mock.callCount(), 0)
        })
      }

      for (const [what, change] of [
        [
          'a service added to a bridged accessory',
          (_, light) => light.addService(Service.MotionSensor, 'Motion'),
        ],
        [
          'an added bridged accessory',
          (bridge) => {
            const other = new Accessory('Other', uuid.generate('bridged while it waits'))
            other.addService(Service.Switch, 'Other')
            bridge.addBridgedAccessory(other)
          },
        ],
        [
          'a removed bridged accessory',
          (bridge, light) => bridge.removeBridgedAccessory(light),
        ],
      ] as [string, (bridge: Bridge, light: Accessory) => void][]) {
        it(`should have raised a bridge's number once as its publish settles, where the pass the change asked for came due in the wait: ${what}`, async () => {
          const bridge = new Bridge('Bridge', uuid.generate('a bridge changed while it waits'))
          const light = new Accessory('Light', uuid.generate('bridged before it waits'))

          light.addService(Service.Lightbulb, 'Light')
          bridge.addBridgedAccessory(light)

          const { publishing, raised } = await secondPublish(bridge)

          change(bridge, light)
          fakeTime.advance(1000)

          assert.equal(raised(), 0)

          held.release()
          await publishing

          assert.equal(raised(), 1)

          fakeTime.advance(1000)

          assert.equal(raised(), 1)
        })
      }

      it('should raise the number once in all with a change made since the last run', async () => {
        const { publishing, raised } = await secondPublish(camera, {
          sinceLastRun: () => camera.addService(Service.Switch, 'Since the last run'),
        })

        camera.addService(Service.MotionSensor, 'Motion')
        held.release()
        await publishing
        fakeTime.advance(1000)

        assert.equal(raised(), 1)
      })

      it('should be in the number the first advertisement carries', async () => {
        const { publishing, raised } = await secondPublish(camera, { advertiser: MDNSAdvertiser.CIAO })
        const createTxt = mock.method(CiaoAdvertiser, 'createTxt')

        try {
          camera.addService(Service.MotionSensor, 'Motion')
          held.release()
          await publishing

          assert.equal(raised(), 1)
          assert.equal(createTxt.mock.calls[0].result!['c#'], camera._accessoryInfo!.getConfigVersion())
        } finally {
          createTxt.mock.restore()
        }
      })

      it('should leave the number as it stands where nothing changed', async () => {
        const { publishing, raised } = await secondPublish(camera)

        held.release()
        await publishing
        const updateAdvertisement = mock.method(camera._advertiser!, 'updateAdvertisement')
        fakeTime.advance(1000)

        assert.equal(raised(), 0)
        assert.equal(updateAdvertisement.mock.callCount(), 0)
      })

      it('should raise and save nothing, and leave no pass armed, where an unpublish came in the wait as well', async () => {
        const { publishing, raised } = await secondPublish(camera)
        const save = mock.method(camera._accessoryInfo!, 'save')

        camera.addService(Service.MotionSensor, 'Motion')
        const unpublishing = camera.unpublish()
        held.release()
        await Promise.all([publishing, unpublishing])

        assert.equal(raised(), 0)
        assert.equal(save.mock.callCount(), 0)
        assert.equal(camera._advertiser, undefined)
        assert.equal(fakeTime.pending, 0)
      })

      it('should reject the publish, with no advertiser and no server, where it adds a service with no characteristics, and publish once that is gone', async () => {
        const { publishing } = await secondPublish(camera)
        const empty = camera.addService(emptyService())

        held.release()

        await assert.rejects(publishing, { message: /does not have any characteristics/ })
        assert.deepEqual([camera._advertiser, camera._server], [undefined, undefined])

        camera.removeService(empty)
        await publish(camera, name)

        assert.notEqual(camera._advertiser, undefined)
        assert.notEqual(camera._server, undefined)
      })
    })

    it('should reject over a service with no characteristics that stands at the call, with no advertiser and no server', async () => {
      const target = new Accessory('Empty', uuid.generate('empty at the call'))
      target.addService(emptyService())

      await assert.rejects(publish(target, username(50)), { message: /does not have any characteristics/ })
      assert.deepEqual([target._advertiser, target._server], [undefined, undefined])
    })

    it('should raise nothing and ask for no pass of its own at a second publish of an unchanged accessory', async () => {
      const name = username(51)
      const target = new Accessory('Unchanged', uuid.generate('unchanged since its last run'))
      await publish(target, name)
      await target.unpublish()

      const lastRun = target._accessoryInfo!.getConfigVersion()
      await publish(target, name)

      assert.equal(target._accessoryInfo!.getConfigVersion(), lastRun)
      // @ts-expect-error: private access
      assert.equal(target.configurationChangeDebounceTimeout, undefined)
    })

    it('should raise the number where another version of HAP-NodeJS stored the record', async () => {
      const name = username(52)
      const key = AccessoryInfo.persistKey(name)
      const target = new Accessory('Updated', uuid.generate('published by another version'))
      await publish(target, name)
      await target.unpublish()

      const stored = JSON.parse(storedText(key)!) as { configVersion: number }
      await HAPStorage.storage().setItem(key, { ...stored, lastFirmwareVersion: '0.0.1' })
      await publish(target, name)

      assert.equal(target._accessoryInfo!.getConfigVersion(), stored.configVersion + 1)
    })

    describe('a configuration change that is still pending at destroy', () => {
      // an advertiser whose goodbye takes longer than the one second the configuration update waits
      function publishedWithSlowAdvertiser(): { updateAdvertisement: AnyMock } {
        // made after the timers were faked: the constructor already queues the first configuration update
        accessory = new Accessory(TEST_DISPLAY_NAME, TEST_UUID)
        fakeTime.advance(1500)

        const advertiser = {
          updateAdvertisement: mock.fn(),
          destroy: mock.fn(() => new Promise<void>(resolve => setTimeout(resolve, 5000))),
        }
        const internals = accessory as any
        internals._accessoryInfo = accessoryInfoUnpaired
        internals._identifierCache = new IdentifierCache(serverUsername)
        internals._advertiser = advertiser
        internals._server = {
          destroy: mock.fn(),
        }
        return advertiser
      }

      afterEach(() => {
        fakeTime.uninstall()
      })

      it('should not run when the change was made before destroy', async () => {
        fakeTime.install()
        const advertiser = publishedWithSlowAdvertiser()

        accessory.addService(Service.Switch)
        const destroyed = accessory.destroy()

        assert.doesNotThrow(() => fakeTime.advance(1500))
        assert.equal(advertiser.updateAdvertisement.mock.callCount(), 0)

        await fakeTime.advanceAsync(5000)
        await destroyed
      })

      it('should not run when the change was made while the goodbye is on its way', async () => {
        fakeTime.install()
        const advertiser = publishedWithSlowAdvertiser()

        const destroyed = accessory.destroy()
        accessory.addService(Service.Switch)

        assert.doesNotThrow(() => fakeTime.advance(1500))
        assert.equal(advertiser.updateAdvertisement.mock.callCount(), 0)

        await fakeTime.advanceAsync(5000)
        await destroyed
      })
    })

    describe('while an unpublish ends its advertisement', () => {
      let name: string
      let target: Accessory
      let ending: Deferred
      let end: AnyMock
      let updateAdvertisement: AnyMock

      // A published accessory whose advertisement ends only once the row settles its end, its advertiser refusing an update as one that is ending does.
      beforeEach(async () => {
        name = username(53)
        target = new Accessory('Unpublished', uuid.generate('an advertisement that takes its time to end'))
        await publish(target, name)
        ending = deferred()
        const { promise } = ending
        end = mock.method(target._advertiser!, 'destroy', () => promise)
        updateAdvertisement = mock.method(target._advertiser!, 'updateAdvertisement', () => {
          throw new Error('Cannot update destroyed service!')
        })
      })

      afterEach(() => {
        ending.resolve()
        fakeTime.uninstall()
        mock.reset()
      })

      // Settles once the records are saved and every call that waits for nothing else has settled.
      async function recordsSaved(): Promise<void> {
        await HAPStorage.storage().idle()
        await settle()
      }

      it('should end it once and settle with that end, the accessory left with no advertiser', async () => {
        const settled = mock.fn()
        const unpublishing = target.unpublish().then(settled)
        await recordsSaved()

        assert.equal(end.mock.callCount(), 1)
        assert.equal(settled.mock.callCount(), 0)

        ending.resolve()
        await unpublishing

        assert.equal(end.mock.callCount(), 1)
        assert.equal(target._advertiser, undefined)
      })

      it('should leave a publish begun meanwhile the advertiser it made, and announce a later change on it', async () => {
        fakeTime.install({
          fake: ['setTimeout'],
        })

        const ended = target._advertiser
        const unpublishing = target.unpublish()
        await publish(target, name)
        const own = target._advertiser
        const ownEnd = mock.method(own!, 'destroy')

        ending.resolve()
        await unpublishing

        assert.ok(own instanceof BonjourHAPAdvertiser)
        assert.notEqual(own, ended)
        assert.equal(target._advertiser, own)
        assert.equal(ownEnd.mock.callCount(), 0)

        const announced = mock.method(own!, 'updateAdvertisement')
        target.addService(Service.MotionSensor, 'Motion')
        fakeTime.advance(1000)

        assert.equal(announced.mock.callCount(), 1)
        assert.equal(updateAdvertisement.mock.callCount(), 0)
      })

      for (const call of ['destroy', 'unpublish'] as const) {
        it(`should run a configuration pass that comes due in the wait of ${call} over nothing, printing nothing`, async () => {
          fakeTime.install({
            fake: ['setTimeout'],
          })

          const error = mock.method(console, 'error', () => undefined)
          const record = target._accessoryInfo!
          const configVersion = record.getConfigVersion()
          const made = target[call]()
          const added = target.addService(Service.MotionSensor, 'Motion')

          fakeTime.advance(1000)

          assert.equal(updateAdvertisement.mock.callCount(), 0)
          assert.equal(error.mock.callCount(), 0)
          assert.equal(record.getConfigVersion(), configVersion)
          // a pass that reads the configuration assigns an ID to what was added since the last one
          assert.equal(added.iid, null)

          ending.resolve()
          await made
        })
      }

      for (const call of ['destroy', 'unpublish'] as const) {
        it(`should settle a call of ${call} made meanwhile before that end`, async () => {
          const first = mock.fn()
          const second = mock.fn()
          const unpublishing = target.unpublish().then(first)
          const made = target[call]().then(second)
          await recordsSaved()

          assert.equal(second.mock.callCount(), 1)
          assert.equal(first.mock.callCount(), 0)

          ending.resolve()
          await Promise.all([made, unpublishing])

          assert.equal(end.mock.callCount(), 1)
        })
      }

      it('should resolve an unpublish made after one whose advertisement failed to end', async () => {
        const failure = new Error('The goodbye could not be sent.')
        ending.reject(failure)

        await assert.rejects(target.unpublish(), (reason: unknown) => reason === failure)
        assert.equal(await target.unpublish(), undefined)
        assert.equal(end.mock.callCount(), 1)
      })
    })

    for (const call of ['destroy', 'unpublish'] as const) {
      it(`should announce nothing and print no failure where a pass's own warning has a listener call ${call}`, async () => {
        // The clock is faked before the accessories are made, as each arms a pass of its own.
        fakeTime.install({
          fake: ['setTimeout'],
        })
        const bridge = new Bridge('Bridge', uuid.generate('taken off the network inside a pass'))
        const light = new Accessory('Light', uuid.generate('warned of inside a pass'))
        const on = light.addService(Service.Lightbulb, 'Light').getCharacteristic(Characteristic.On)
        bridge.addBridgedAccessory(light)
        await publish(bridge, username(54))
        fakeTime.advance(1000)
        const error = mock.method(console, 'error', () => undefined)
        const updateAdvertisement = mock.method(bridge._advertiser!, 'updateAdvertisement')
        const record = bridge._accessoryInfo!
        const configVersion = record.getConfigVersion()
        let made: Promise<void> | undefined

        try {
          light.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, () => {
            made = bridge[call]()
          })
          ;(on.props as { perms: unknown }).perms = [null, Perms.NOTIFY]
          bridge.addService(Service.MotionSensor, 'Motion')
          fakeTime.advance(1000)

          assert.notEqual(made, undefined)
          assert.equal(updateAdvertisement.mock.callCount(), 0)
          assert.equal(record.getConfigVersion(), configVersion)
          assert.deepEqual(callArguments(error).filter(([line]) => String(line).includes('was not announced')), [])

          await made
        } finally {
          error.mock.restore()
          fakeTime.uninstall()
        }
      })
    }

    describe('event registrations of removed services and characteristics', () => {
      let bridge: Bridge
      let server: HAPServer
      let client: HAPConnection
      let registeredEvents: Set<string>
      let on: Characteristic
      let lightOn: Characteristic
      let switchService: Service

      const subscribe = async (target: Accessory, characteristic: Characteristic) => {
        const done = mock.fn()
        // @ts-expect-error: private access
        bridge.handleSetCharacteristics(client, {
          characteristics: [
            { aid: target.aid!, iid: characteristic.iid!, ev: true },
          ],
        }, done)
        await fakeTime.advanceAsync(0)
        assert.ok(done.mock.callCount() > 0)
      }

      beforeEach(() => {
        fakeTime.install()

        // made after the timers were faked: the constructors already queue the first configuration update
        bridge = new Bridge('TestBridge', uuid.generate('bridge with removed services'))
        accessory = new Accessory(TEST_DISPLAY_NAME, TEST_UUID)
        switchService = accessory.addService(Service.Switch, 'Switch')
        on = switchService.getCharacteristic(Characteristic.On)
        lightOn = accessory.addService(Service.Lightbulb, 'Light').getCharacteristic(Characteristic.On)
        bridge.addBridgedAccessory(accessory)
        fakeTime.advance(1500)

        // a published bridge with one connected client, without the network
        server = new HAPServer(accessoryInfoUnpaired)
        registeredEvents = new Set()
        client = Object.assign(Object.create(HAPConnection.prototype), { username: clientUsername0, registeredEvents })
        // @ts-expect-error: private access
        server.httpServer.connections.add(client)

        const internals = bridge as any
        internals._accessoryInfo = accessoryInfoUnpaired
        internals._identifierCache = new IdentifierCache(serverUsername)
        internals._advertiser = {
          updateAdvertisement: mock.fn(),
          destroy: mock.fn(),
        }
        internals._server = server
        bridge._assignIDs(bridge._identifierCache!)
      })

      afterEach(async () => {
        // @ts-expect-error: private access
        server.httpServer.connections.delete(client)
        await bridge.unpublish()
        fakeTime.uninstall()
      })

      it('drops the registration for a removed service and tells its characteristic nobody listens anymore', async () => {
        const unsubscribed = mock.fn()
        on.on(CharacteristicEventTypes.UNSUBSCRIBE, unsubscribed)
        await subscribe(accessory, on)
        await subscribe(accessory, lightOn)
        assert.deepEqual([...registeredEvents], [`${accessory.aid}.${on.iid}`, `${accessory.aid}.${lightOn.iid}`])

        accessory.removeService(switchService)
        fakeTime.advance(1500) // the configuration update

        assert.deepEqual([...registeredEvents], [`${accessory.aid}.${lightOn.iid}`]) // the others are untouched
        assert.equal(unsubscribed.mock.callCount(), 1)
      })

      it('drops the registration for a removed characteristic', async () => {
        await subscribe(accessory, on)

        switchService.removeCharacteristic(on)
        fakeTime.advance(1500) // the configuration update

        assert.equal(registeredEvents.size, 0)
      })

      it('keeps the registration for a service which is removed and added back with the same ids', async () => {
        const unsubscribed = mock.fn()
        on.on(CharacteristicEventTypes.UNSUBSCRIBE, unsubscribed)
        await subscribe(accessory, on)

        accessory.removeService(switchService)
        accessory.addService(switchService)
        fakeTime.advance(1500) // the configuration update

        assert.deepEqual([...registeredEvents], [`${accessory.aid}.${on.iid}`])
        assert.equal(unsubscribed.mock.callCount(), 0)
      })

      it('keeps the registration while unused ids are not purged, as the service can come back under the same ids', async () => {
        bridge.disableUnusedIDPurge()
        await subscribe(accessory, on)
        const iid = on.iid

        accessory.removeService(switchService)
        fakeTime.advance(1500) // the configuration update
        assert.deepEqual([...registeredEvents], [`${accessory.aid}.${iid}`])

        const back = accessory.addService(Service.Switch, 'Switch').getCharacteristic(Characteristic.On)
        fakeTime.advance(1500)
        assert.equal(back.iid, iid)
        assert.deepEqual([...registeredEvents], [`${accessory.aid}.${iid}`])
      })
    })

    it('validates bridged accessories when the bridge is validated', () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge validation delegation'))
      const bridgedAccessory = new Accessory('Bridged Accessory', uuid.generate('validated bridged accessory'))
      bridgedAccessory.addService(Service.Switch)
      bridge.addBridgedAccessory(bridgedAccessory)

      const validateSpy = mock.method(bridgedAccessory as unknown as PrivateMethods, 'validateAccessory')
      // @ts-expect-error: private access
      bridge.validateAccessory(true)

      assert.equal(validateSpy.mock.callCount(), 1)
      validateSpy.mock.restore()
    })

    describe('quarantine of bridged accessories with invalid characteristic permissions', () => {
      let bridge: Bridge
      let validAccessory: Accessory
      let offendingAccessory: Accessory
      let offendingService: Service
      let offendingCharacteristic: Characteristic
      let warningHandler: AnyMock
      let consoleErrorSpy: AnyMock
      let enqueueSpy: AnyMock

      // Serves the /accessories route the way a controller would and reports the aids that came back, which is everything HomeKit gets to see.
      const servedAids = async (): Promise<number[]> => {
        resetCallback()

        // @ts-expect-error: private access
        bridge.handleAccessories(connection, callback)
        await callbackPromise

        const response = callback.mock.calls[0].arguments[1] as AccessoriesResponse
        return response.accessories.map(served => served.aid)
      }

      // The rows assign permissions directly, as a plugin written in JavaScript can, which reaches neither setProps nor any event.
      const corruptPermissions = (): void => {
        (offendingCharacteristic.props as { perms: unknown }).perms = [null, Perms.NOTIFY]
      }

      beforeEach(() => {
        bridge = new Bridge('TestBridge', uuid.generate('bridge with quarantined accessory'))

        validAccessory = new Accessory('Valid Accessory', uuid.generate('valid accessory'))
        validAccessory.addService(Service.Switch)

        offendingAccessory = new Accessory('Invalid Accessory', uuid.generate('quarantined accessory'))
        offendingService = offendingAccessory.addService(Service.Switch)
        offendingCharacteristic = offendingService.getCharacteristic(Characteristic.On)

        bridge.addBridgedAccessories([validAccessory, offendingAccessory])
        bridge._identifierCache = new IdentifierCache(serverUsername)

        warningHandler = mock.fn()
        offendingAccessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, warningHandler)

        consoleErrorSpy = mock.method(console, 'error', () => {})
        enqueueSpy = mock.method(bridge as unknown as PrivateMethods, 'enqueueConfigurationUpdate')
      })

      afterEach(() => {
        consoleErrorSpy.mock.restore()
        enqueueSpy.mock.restore()
      })

      it('serves the bridge and its valid accessories only, attributing the fault once', async () => {
        corruptPermissions()

        const aids = await servedAids()

        assert.deepEqual(aids, [bridge.aid, validAccessory.aid])
        assert.ok(!aids.includes(offendingAccessory.aid!))

        // the exclusion is presentation-level: the accessory is still bridged, and only what we serve changed
        assert.ok(bridge.bridgedAccessories.includes(offendingAccessory))
        assert.equal(offendingAccessory.bridged, true)
        assert.equal(offendingAccessory.bridge, bridge)

        assert.equal(warningHandler.mock.callCount(), 1)

        const warning = onlyArgument(warningHandler)
        assert.equal(warning.characteristic, offendingCharacteristic)
        assert.equal(warning.type, CharacteristicWarningType.ERROR_MESSAGE)
        assert.match(warning.message, /Invalid Accessory.*excluded from the accessory database.*Switch.*On.*contains invalid permissions/)
      })

      it('excludes an accessory whose permissions are corrupted after it was already served', async () => {
        assert.deepEqual(await servedAids(), [bridge.aid, validAccessory.aid, offendingAccessory.aid])

        corruptPermissions()

        assert.deepEqual(await servedAids(), [bridge.aid, validAccessory.aid])
      })

      it('serves the accessory again once its permissions are corrected, under the same aid', async () => {
        corruptPermissions()
        assert.ok(!(await servedAids()).includes(offendingAccessory.aid!))

        const quarantinedAid = offendingAccessory.aid
        warningHandler.mock.resetCalls()
        ;(offendingCharacteristic.props as { perms: unknown }).perms = [Perms.PAIRED_READ, Perms.NOTIFY]

        assert.deepEqual(await servedAids(), [bridge.aid, validAccessory.aid, offendingAccessory.aid])
        assert.deepEqual(offendingAccessory.aid, quarantinedAid)
        assert.equal(warningHandler.mock.callCount(), 0)
      })

      it('enqueues a configuration update on entering and on leaving quarantine', async () => {
        await servedAids()
        enqueueSpy.mock.resetCalls()

        corruptPermissions()
        await servedAids()
        assert.equal(enqueueSpy.mock.callCount(), 1)

        ;(offendingCharacteristic.props as { perms: unknown }).perms = [Perms.PAIRED_READ, Perms.NOTIFY]
        await servedAids()
        assert.equal(enqueueSpy.mock.callCount(), 2)
      })

      it('settles while the accessory stays quarantined, without repeating itself', async () => {
        corruptPermissions()

        await servedAids()
        await servedAids()
        await servedAids()

        assert.equal(warningHandler.mock.callCount(), 1)
        assert.equal(enqueueSpy.mock.callCount(), 1)
      })

      it('quarantines an accessory whose permissions cannot be JSON-serialized, without failing the request', async () => {
        (offendingCharacteristic.props as { perms: unknown }).perms = [1n]

        assert.deepEqual(await servedAids(), [bridge.aid, validAccessory.aid])
        assert.equal(warningHandler.mock.callCount(), 1)
      })

      it('quarantines an accessory carrying a characteristic that was constructed with invalid permissions', async () => {
        const consoleWarnSpy = mock.method(console, 'warn', () => {})

        const malformedCharacteristic = new Characteristic('Malformed', uuid.generate('characteristic constructed with invalid permissions'), {
          format: Formats.BOOL,
          perms: [null as unknown as Perms, Perms.NOTIFY],
        })

        // Construction is where a plugin hands us its own props, and a bare characteristic has nobody subscribed to it, so the console carries the warning.
        assert.equal(consoleWarnSpy.mock.callCount(), 1)
        assert.match(consoleWarnSpy.mock.calls[0].arguments[0], /Malformed.*contains invalid permissions/)

        offendingService.addCharacteristic(malformedCharacteristic)

        assert.deepEqual(await servedAids(), [bridge.aid, validAccessory.aid])
        assert.equal(warningHandler.mock.callCount(), 1)

        const warning = onlyArgument(warningHandler)
        assert.equal(warning.characteristic, malformedCharacteristic)
        assert.equal(warning.type, CharacteristicWarningType.ERROR_MESSAGE)

        consoleWarnSpy.mock.restore()
      })

      it('answers a read of an excluded accessory like a read of an id which does not exist', async () => {
        const name = offendingService.getCharacteristic(Characteristic.Name)
        const getHandler = mock.fn(() => 'Secret Name')
        name.onGet(getHandler)

        const read = async (): Promise<CharacteristicsReadResponse> => {
          resetCallback()
          // @ts-expect-error: private access
          bridge.handleGetCharacteristics(connection, {
            ids: [
              { aid: offendingAccessory.aid!, iid: name.iid! },
              { aid: validAccessory.aid!, iid: 1 },
            ],
            includeMeta: false,
            includeEvent: false,
            includeType: false,
            includePerms: false,
          }, callback)
          await callbackPromise
          return callback.mock.calls[0].arguments[1]
        }

        await servedAids() // assigns the ids
        assert.ok((await read()).characteristics.some(item => isDeepStrictEqual(item, { aid: offendingAccessory.aid, iid: name.iid, value: 'Secret Name' })))
        getHandler.mock.resetCalls()

        corruptPermissions()
        assert.ok(!(await servedAids()).includes(offendingAccessory.aid!))

        const response = await read()
        assert.ok(response.characteristics.some(item => isDeepStrictEqual(item, {
          aid: offendingAccessory.aid,
          iid: name.iid,
          status: HAPStatus.INVALID_VALUE_IN_REQUEST,
        })))
        assert.equal(getHandler.mock.callCount(), 0)

        // back in the accessory database, back in reach
        ;(offendingCharacteristic.props as { perms: unknown }).perms = [Perms.PAIRED_READ, Perms.NOTIFY]
        assert.ok((await read()).characteristics.some(item => isDeepStrictEqual(item, { aid: offendingAccessory.aid, iid: name.iid, value: 'Secret Name' })))
      })

      it('answers a write or a subscription to an excluded accessory like one for an id which does not exist', async () => {
        const setHandler = mock.fn()
        offendingCharacteristic.onSet(setHandler)
        const subscribeHandler = mock.fn()
        offendingCharacteristic.on(CharacteristicEventTypes.SUBSCRIBE, subscribeHandler)
        const enableEventNotifications = mock.fn()
        const writer = {
          username: clientUsername0,
          hasEventNotifications: () => false,
          enableEventNotifications,
        } as unknown as HAPConnection

        const write = async (data: { value?: CharacteristicValue, ev?: boolean }): Promise<CharacteristicsWriteResponse> => {
          resetCallback()
          // @ts-expect-error: private access
          bridge.handleSetCharacteristics(writer, {
            characteristics: [
              { aid: offendingAccessory.aid!, iid: offendingCharacteristic.iid!, ...data },
            ],
          }, callback)
          await callbackPromise
          return callback.mock.calls[0].arguments[1]
        }

        await servedAids() // assigns the ids

        // the fault is on another characteristic, so this one is still well-formed and would take the write
        ;(offendingService.getCharacteristic(Characteristic.Name).props as { perms: unknown }).perms = [null]
        assert.ok(!(await servedAids()).includes(offendingAccessory.aid!))

        const failed = { aid: offendingAccessory.aid, iid: offendingCharacteristic.iid, status: HAPStatus.INVALID_VALUE_IN_REQUEST }
        assert.deepEqual((await write({ value: true })).characteristics, [failed])
        assert.equal(setHandler.mock.callCount(), 0)

        assert.deepEqual((await write({ ev: true })).characteristics, [failed])
        assert.equal(enableEventNotifications.mock.callCount(), 0)
        assert.equal(subscribeHandler.mock.callCount(), 0)
      })

      it('still ends the subscriptions to an excluded accessory when the connection closes', async () => {
        const unsubscribeHandler = mock.fn()
        offendingCharacteristic.on(CharacteristicEventTypes.UNSUBSCRIBE, unsubscribeHandler)

        await servedAids() // assigns the ids
        offendingCharacteristic.subscribe()
        corruptPermissions()
        assert.ok(!(await servedAids()).includes(offendingAccessory.aid!))

        // @ts-expect-error: private access
        bridge.handleHAPConnectionClosed({
          getRegisteredEvents: () => new Set([`${offendingAccessory.aid}.${offendingCharacteristic.iid}`]),
          clearRegisteredEvents: mock.fn(),
        } as unknown as HAPConnection)

        assert.equal(unsubscribeHandler.mock.callCount(), 1)
      })

      it('excludes the same accessory from the configuration that determines the configuration number', async () => {
        corruptPermissions()

        const aids = await servedAids()
        // @ts-expect-error: private access
        const configuration = bridge.internalHAPRepresentation()

        assert.deepEqual(configuration.map(entry => entry.aid), aids)
      })
    })

    for (const { advertiser, republish } of [
      { advertiser: MDNSAdvertiser.BONJOUR, republish: false },
      { advertiser: MDNSAdvertiser.CIAO, republish: false },
      { advertiser: MDNSAdvertiser.BONJOUR, republish: true },
      { advertiser: MDNSAdvertiser.CIAO, republish: true },
    ]) {
      it(`clean Accessory publish and unpublish (advertiser: ${advertiser}; republish: ${republish})`, async () => {
        const switchService = new Service.Switch('My Example Switch')
        accessory.addService(switchService)

        const publishInfo: PublishInfo = {
          username: serverUsername,
          pincode: '000-00-000',
          category: Categories.SWITCH,
          advertiser,
        }

        await accessory.publish(publishInfo)

        assert.equal(accessory.displayName.startsWith(TEST_DISPLAY_NAME), true)
        assert.deepEqual(accessory.displayName.length, TEST_DISPLAY_NAME.length + 1 + 4) // added hash!

        await awaitEventOnce(accessory, AccessoryEventTypes.ADVERTISED)

        const displayNameWithIdentifyingMaterial = accessory.displayName

        await accessory.unpublish()

        if (!republish) {
          return
        }
        // This second round tests, that the Accessory is reusable after unpublished was called

        await PromiseTimeout(200)

        await accessory.publish(publishInfo)

        // ensure unification isn't done twice!
        assert.deepEqual(accessory.displayName, displayNameWithIdentifyingMaterial)

        await awaitEventOnce(accessory, AccessoryEventTypes.ADVERTISED)
      })
    }

    it('leaves the advertiser of the publish info of the caller as it was given', async () => {
      const warn = mock.method(console, 'error', () => {})
      const available = mock.method(AvahiAdvertiser, 'isAvailable', async () => false)
      try {
        accessory.addService(new Service.Switch('My Example Switch'))

        const defaulted: PublishInfo = { username: serverUsername, pincode: '000-00-000', category: Categories.SWITCH }
        await accessory.publish(defaulted)
        assert.ok(accessory._advertiser instanceof CiaoAdvertiser)
        assert.deepEqual(defaulted, { username: serverUsername, pincode: '000-00-000', category: Categories.SWITCH })
        await accessory.unpublish()

        // avahi is not available, so ciao is used instead: the caller still asked for avahi
        const fallback: PublishInfo = { ...defaulted, advertiser: MDNSAdvertiser.AVAHI }
        await accessory.publish(fallback)
        assert.ok(accessory._advertiser instanceof CiaoAdvertiser)
        assert.equal(fallback.advertiser, MDNSAdvertiser.AVAHI)
      } finally {
        available.mock.restore()
        warn.mock.restore()
      }
    })

    describe('an unpublish or destroy while publish checks the advertiser', () => {
      let release: (available: boolean) => void
      let available: AnyMock

      beforeEach(() => {
        available = mock.method(AvahiAdvertiser, 'isAvailable', () => new Promise((resolve) => {
          release = resolve
        }))
        accessory.addService(new Service.Switch('My Example Switch'))
      })

      afterEach(() => {
        available.mock.restore()
      })

      const publishInfo = (): PublishInfo => ({
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: MDNSAdvertiser.AVAHI,
      })

      it('stops the publish quietly after an unpublish', async () => {
        const publishing = accessory.publish(publishInfo())
        await accessory.unpublish()
        release(false) // unavailable: without the check, publish would go on with ciao

        assert.equal(await publishing, undefined)
        assert.equal(accessory._server, undefined)
        assert.equal(accessory._advertiser, undefined)
      })

      it('rejects the publish with a clear message after a destroy', async () => {
        const publishing = accessory.publish(publishInfo())
        await accessory.destroy()
        release(false) // unavailable: without the check, publish would go on with ciao

        await assert.rejects(publishing, (error: Error) => error.message.includes('The accessory was destroyed while it was being published'))
        assert.equal(accessory._server, undefined)
        assert.equal(accessory._advertiser, undefined)
      })
    })

    it('clean Accessory publish and unpublish with default advertiser selection', async () => {
      const switchService = new Service.Switch('My Example Switch')
      accessory.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessory.publish(publishInfo)

      assert.equal(accessory.displayName.startsWith(TEST_DISPLAY_NAME), true)
      assert.deepEqual(accessory.displayName.length, TEST_DISPLAY_NAME.length + 1 + 4) // added hash!

      await awaitEventOnce(accessory, AccessoryEventTypes.ADVERTISED)
    })
  })

  describe('accessory and Service naming checks', () => {
    let consoleWarnSpy: AnyMock

    beforeEach(() => {
      consoleWarnSpy = mock.method(console, 'warn', () => {})
    })

    afterEach(() => {
      consoleWarnSpy.mock.restore()
    })

    it('accessory Name ending with !', async () => {
      const accessoryBadName = new Accessory('Bad Name!', uuid.generate('Bad Name'))

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      assert.equal(consoleWarnSpy.mock.callCount(), 1)

      assert.ok(callArguments(consoleWarnSpy).some(given => isDeepStrictEqual(given, ['HAP-NodeJS WARNING: The accessory \'Bad Name!\' has an invalid \'Name\' characteristic (\'Bad Name!\'). Please ensure the name starts and ends with a letter or number. Only letters, numbers, spaces, apostrophes, and common punctuation are supported. Avoid emojis or unsupported symbols. This may prevent the accessory from being added in the Home App or cause unresponsiveness.'])))

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('accessory Name containing !', async () => {
      const accessoryBadName = new Accessory('Bad ! Name', uuid.generate('Bad Name'))

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      assert.equal(consoleWarnSpy.mock.callCount(), 0)

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('accessory Name containing \'', async () => {
      const accessoryBadName = new Accessory('Bad \' Name', uuid.generate('Bad \' Name'))

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      assert.equal(consoleWarnSpy.mock.callCount(), 0)

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('accessory Name starting with \'', async () => {
      const accessoryBadName = new Accessory('\'Bad Name', uuid.generate('Bad Name'))

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      assert.equal(consoleWarnSpy.mock.callCount(), 2)

      assert.ok(callArguments(consoleWarnSpy).some(given => isDeepStrictEqual(given, ['HAP-NodeJS WARNING: The accessory \'\'Bad Name\' has an invalid \'Name\' characteristic (\'\'Bad Name\'). Please ensure the name starts and ends with a letter or number. Only letters, numbers, spaces, apostrophes, and common punctuation are supported. Avoid emojis or unsupported symbols. This may prevent the accessory from being added in the Home App or cause unresponsiveness.'])))

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('service Name containing !', async () => {
      const switchService = new Service.Switch('My Bad ! Switch')
      const accessoryBadName = new Accessory('Bad Name', uuid.generate('Bad Name'))
      accessoryBadName.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      assert.equal(consoleWarnSpy.mock.callCount(), 0)

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('service Name ending with !', async () => {
      const switchService = new Service.Switch('My Bad Switch!')
      const accessoryBadName = new Accessory('Bad Name', uuid.generate('Bad Name'))
      accessoryBadName.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      assert.equal(consoleWarnSpy.mock.callCount(), 1)

      assert.ok(callArguments(consoleWarnSpy).some(given => isDeepStrictEqual(given, ['HAP-NodeJS WARNING: The accessory \'My Bad Switch!\' has an invalid \'Name\' characteristic (\'My Bad Switch!\'). Please ensure the name starts and ends with a letter or number. Only letters, numbers, spaces, apostrophes, and common punctuation are supported. Avoid emojis or unsupported symbols. This may prevent the accessory from being added in the Home App or cause unresponsiveness.'])))

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('service Name containing \'', async () => {
      const switchService = new Service.Switch('My Bad \' Switch')
      const accessoryBadName = new Accessory('Bad Name', uuid.generate('Bad Name'))
      accessoryBadName.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      assert.equal(consoleWarnSpy.mock.callCount(), 0)

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('service Name ending with \'', async () => {
      const switchService = new Service.Switch('My Bad Switch\'')
      const accessoryBadName = new Accessory('Bad Name', uuid.generate('Bad Name'))
      accessoryBadName.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      assert.equal(consoleWarnSpy.mock.callCount(), 1)

      assert.ok(callArguments(consoleWarnSpy).some(given => isDeepStrictEqual(given, ['HAP-NodeJS WARNING: The accessory \'My Bad Switch\'\' has an invalid \'Name\' characteristic (\'My Bad Switch\'\'). Please ensure the name starts and ends with a letter or number. Only letters, numbers, spaces, apostrophes, and common punctuation are supported. Avoid emojis or unsupported symbols. This may prevent the accessory from being added in the Home App or cause unresponsiveness.'])))

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('service Name beginning with \'', async () => {
      const switchService = new Service.Switch('\'My Bad Switch')
      const accessoryBadName = new Accessory('Bad Name', uuid.generate('Bad Name'))
      accessoryBadName.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      assert.equal(consoleWarnSpy.mock.callCount(), 1)

      assert.ok(callArguments(consoleWarnSpy).some(given => isDeepStrictEqual(given, ['HAP-NodeJS WARNING: The accessory \'\'My Bad Switch\' has an invalid \'Name\' characteristic (\'\'My Bad Switch\'). Please ensure the name starts and ends with a letter or number. Only letters, numbers, spaces, apostrophes, and common punctuation are supported. Avoid emojis or unsupported symbols. This may prevent the accessory from being added in the Home App or cause unresponsiveness.'])))

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('service ConfiguredName is not subject to Name character checks', async () => {
      // ConfiguredName is the user-editable label on services like InputSource,
      // Television and SmartSpeaker. Home accepts a wider character set there
      // than the HIG suggests for Name, so HAP-NodeJS must not warn on it.
      const switchService = new Service.Switch('Switch')
      const accessoryConfiguredName = new Accessory('Configured Name', uuid.generate('Configured Name'))
      switchService.addCharacteristic(Characteristic.ConfiguredName)
      accessoryConfiguredName.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryConfiguredName.publish(publishInfo)

      switchService.getCharacteristic(Characteristic.ConfiguredName).updateValue('Leave Home + 1')
      switchService.getCharacteristic(Characteristic.ConfiguredName).updateValue('\'Bad Name')

      assert.equal(consoleWarnSpy.mock.callCount(), 0)

      await awaitEventOnce(accessoryConfiguredName, AccessoryEventTypes.ADVERTISED)
      await accessoryConfiguredName?.unpublish()
      await accessoryConfiguredName?.destroy()
    })
  })

  describe('pairing', () => {
    let defaultPairingInfo: PairingInformation

    beforeEach(() => {
      defaultPairingInfo = { username: clientUsername0, publicKey: clientPublicKey0, permission: PermissionTypes.ADMIN }
    })

    it('handleInitialPairSetupFinished', async () => {
      const advertiser = new BonjourHAPAdvertiser(accessoryInfoUnpaired)
      const updateAdvertisement = mock.fn()
      advertiser.updateAdvertisement = updateAdvertisement
      accessory._advertiser = advertiser

      const addPairedClient = mock.fn()
      accessoryInfoUnpaired.addPairedClient = addPairedClient
      accessory._accessoryInfo = accessoryInfoUnpaired

      const publicKey = crypto.randomBytes(32)
      const callback = mock.fn()
      // @ts-expect-error: private access
      accessory.handleInitialPairSetupFinished(clientUsername0, publicKey, callback)
      await settle()

      assert.equal(addPairedClient.mock.callCount(), 1)
      assert.ok(callArguments(addPairedClient).some(given => isDeepStrictEqual(given, [clientUsername0, publicKey, PermissionTypes.ADMIN])))

      assert.equal(saveMock.mock.callCount(), 1)

      assert.equal(updateAdvertisement.mock.callCount(), 1)

      await advertiser.destroy()
    })

    describe('handleAddPairing', () => {
      it('unavailable', async () => {
        // @ts-expect-error: private access
        accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, PermissionTypes.USER, callback)
        await settle()
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [TLVErrorCode.UNAVAILABLE])))
      })

      it('missing admin permissions', async () => {
        accessory._accessoryInfo = accessoryInfoUnpaired
        // @ts-expect-error: private access
        accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, PermissionTypes.USER, callback)
        await settle()
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [TLVErrorCode.AUTHENTICATION])))
      })

      for (const type of [PermissionTypes.USER, PermissionTypes.ADMIN]) {
        it('adding pairing: %p', async () => {
          accessory._accessoryInfo = accessoryInfoPaired

          // @ts-expect-error: private access
          accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, type, callback)
          await settle()
          assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [0])))

          const expectedPairings: PairingInformation[] = [
            defaultPairingInfo,
            { username: clientUsername1, publicKey: clientPublicKey1, permission: type },
          ]
          assert.deepEqual(accessoryInfoPaired.listPairings(), expectedPairings)

          assert.deepEqual(accessoryInfoPaired.pairedAdminClients, type === PermissionTypes.ADMIN
            ? 2
            : 1)

          assert.equal(saveMock.mock.callCount(), 1)
        })
      }

      for (const type of [
        { previous: PermissionTypes.USER, update: PermissionTypes.ADMIN },
        { previous: PermissionTypes.ADMIN, update: PermissionTypes.USER },
        { previous: PermissionTypes.USER, update: PermissionTypes.USER },
        { previous: PermissionTypes.ADMIN, update: PermissionTypes.ADMIN },
      ]) {
        it('update pairing: %p', async () => {
          accessory._accessoryInfo = accessoryInfoPaired
          accessoryInfoPaired.addPairedClient(clientUsername1, clientPublicKey1, type.previous)
          assert.deepEqual(accessoryInfoPaired.pairedAdminClients, type.previous === PermissionTypes.ADMIN
            ? 2
            : 1)

          // @ts-expect-error: private access
          accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, type.update, callback)
          await settle()
          assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [0])))

          const expectedPairings: PairingInformation[] = [
            defaultPairingInfo,
            { username: clientUsername1, publicKey: clientPublicKey1, permission: type.update },
          ]
          assert.deepEqual(accessoryInfoPaired.listPairings(), expectedPairings)

          assert.deepEqual(accessoryInfoPaired.pairedAdminClients, type.update === PermissionTypes.ADMIN
            ? 2
            : 1)

          assert.equal(saveMock.mock.callCount(), 1)
        })
      }

      it('update permission with non-matching public key', async () => {
        accessory._accessoryInfo = accessoryInfoPaired
        accessoryInfoPaired.addPairedClient(clientUsername1, clientPublicKey1, PermissionTypes.USER)

        // @ts-expect-error: private access
        accessory.handleAddPairing(connection, clientUsername1, crypto.randomBytes(32), PermissionTypes.ADMIN, callback)
        await settle()
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [TLVErrorCode.UNKNOWN])))
      })

      it('update permission with a public key which only differs in bytes that are not valid UTF-8', async () => {
        // 0x80 and 0x81 are both a lone UTF-8 continuation byte, so toString() turns both into the same U+FFFD
        const existingKey = Buffer.alloc(32, 0x80)
        accessory._accessoryInfo = accessoryInfoPaired
        accessoryInfoPaired.addPairedClient(clientUsername1, existingKey, PermissionTypes.USER)

        // @ts-expect-error: private access
        accessory.handleAddPairing(connection, clientUsername1, Buffer.alloc(32, 0x81), PermissionTypes.ADMIN, callback)
        await settle()
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [TLVErrorCode.UNKNOWN])))
        assert.equal(accessoryInfoPaired.pairedClients[clientUsername1].permission, PermissionTypes.USER)
      })
    })

    describe('handleRemovePairing', () => {
      let storage: typeof EventedHTTPServer.destroyExistingConnectionsAfterUnpair
      let closed: AnyMock

      beforeEach(() => {
        storage = EventedHTTPServer.destroyExistingConnectionsAfterUnpair
        closed = mock.fn()
        EventedHTTPServer.destroyExistingConnectionsAfterUnpair = closed
      })

      afterEach(() => {
        EventedHTTPServer.destroyExistingConnectionsAfterUnpair = storage
      })

      it('unavailable', async () => {
        // @ts-expect-error: private access
        accessory.handleRemovePairing(connection, clientUsername1, callback)
        await settle()
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [TLVErrorCode.UNAVAILABLE])))
      })

      it('missing admin permissions', async () => {
        accessory._accessoryInfo = accessoryInfoUnpaired
        // @ts-expect-error: private access
        accessory.handleRemovePairing(connection, clientUsername1, callback)
        await settle()
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [TLVErrorCode.AUTHENTICATION])))
      })

      for (const type of [PermissionTypes.ADMIN, PermissionTypes.USER]) {
        it(`remove pairing: ${type}`, async () => {
          const count = type === PermissionTypes.ADMIN
            ? 2
            : 1
          accessory._accessoryInfo = accessoryInfoPaired
          accessoryInfoPaired.addPairedClient(clientUsername1, clientPublicKey1, type)
          assert.deepEqual(accessoryInfoPaired.pairedAdminClients, count)

          // @ts-expect-error: private access
          accessory.handleRemovePairing(connection, clientUsername1, callback)
          await settle()
          assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [0])))

          assert.deepEqual(accessoryInfoPaired.listPairings(), [defaultPairingInfo])
          assert.deepEqual(accessoryInfoPaired.pairedAdminClients, 1)

          assert.equal(closed.mock.callCount(), 1)
          assert.ok(callArguments(closed).some(given => isDeepStrictEqual(given, [connection, clientUsername1])))
        })
      }

      it('remove last ADMIN pairing', async () => {
        accessory._accessoryInfo = accessoryInfoPaired
        accessoryInfoPaired.addPairedClient(clientUsername1, clientPublicKey1, PermissionTypes.USER)

        // a mock which just forwards to the normal function call, so that data integrity is ensured
        const _removePairedClient0Mock = mock.fn()
        // @ts-expect-error: private access
        _removePairedClient0Mock.mock.mockImplementation(accessoryInfoPaired._removePairedClient0)
        // @ts-expect-error: private access
        accessoryInfoPaired._removePairedClient0 = _removePairedClient0Mock

        assert.deepEqual(accessoryInfoPaired.pairedAdminClients, 1)

        // after we removed pairing we also expect that the accessory is advertised as unpaired
        const advertiser = new BonjourHAPAdvertiser(accessoryInfoUnpaired)
        const updateAdvertisement = mock.fn()
        advertiser.updateAdvertisement = updateAdvertisement
        accessory._advertiser = advertiser
        const eventMock = mock.fn()
        accessory.on(AccessoryEventTypes.UNPAIRED, eventMock)

        // @ts-expect-error: private access
        accessory.handleRemovePairing(connection, clientUsername0, callback)
        await settle()
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [0])))

        assert.deepEqual(accessoryInfoPaired.listPairings(), [])
        assert.deepEqual(accessoryInfoPaired.pairedAdminClients, 0)

        // verify calls to _removePairedClient0
        assert.equal(_removePairedClient0Mock.mock.callCount(), 2)
        assert.deepEqual(_removePairedClient0Mock.mock.calls[0]?.arguments, [connection, clientUsername0])
        assert.deepEqual(_removePairedClient0Mock.mock.calls[1]?.arguments, [connection, clientUsername1]) // it shall also remove the user pairing

        assert.equal(closed.mock.callCount(), 2)

        // verify that accessory is marked as unpaired again
        assert.equal(updateAdvertisement.mock.callCount(), 1)
        assert.equal(eventMock.mock.callCount(), 1)
      })
    })

    describe('handleListPairings', () => {
      it('unavailable', () => {
        // @ts-expect-error: private access
        accessory.handleListPairings(connection, callback)
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [TLVErrorCode.UNAVAILABLE])))
      })

      it('missing admin permissions', () => {
        accessory._accessoryInfo = accessoryInfoUnpaired
        // @ts-expect-error: private access
        accessory.handleListPairings(connection, callback)
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [TLVErrorCode.AUTHENTICATION])))

        accessory._accessoryInfo = accessoryInfoPaired
        accessoryInfoPaired.addPairedClient(clientUsername1, clientPublicKey1, PermissionTypes.USER)
        connection.username = clientUsername1
        // @ts-expect-error: private access
        accessory.handleListPairings(connection, callback)
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [TLVErrorCode.AUTHENTICATION])))
      })

      it('list pairings', () => {
        accessory._accessoryInfo = accessoryInfoPaired
        // @ts-expect-error: private access
        accessory.handleListPairings(connection, callback)
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [
          0,
          [defaultPairingInfo],
        ])))
      })
    })

    describe('answered once the pairing record is on disk', () => {
      const key = AccessoryInfo.persistKey(serverUsername)
      const thirdUsername = 'AB:CD:EF:00:11:25'
      let info: AccessoryInfo
      let advertiser: { destroy: AnyMock, updateAdvertisement: AnyMock }
      let paired: AnyMock
      let closed: AnyMock
      let warn: AnyMock

      // An accessory serving a pairing record of its own, which holds the admin pairing of the controller the connection speaks for.
      beforeEach(async () => {
        // The making of the accessory asked for a configuration pass a second later, which the unpublish takes off. Where a busy disk makes a row's saves take that
        // long, the pass would come inside the row, find the advertiser below and no identifier cache, and print an error.
        await accessory.unpublish()

        info = AccessoryInfo.create(serverUsername)
        info.addPairedClient(clientUsername0, clientPublicKey0, PermissionTypes.ADMIN)
        await info.save()
        advertiser = {
          destroy: mock.fn(async () => undefined),
          updateAdvertisement: mock.fn(),
        }
        const internals = accessory as any
        internals._accessoryInfo = info
        internals._advertiser = advertiser
        paired = mock.fn()
        accessory.on(AccessoryEventTypes.PAIRED, paired)
        closed = mock.method(EventedHTTPServer, 'destroyExistingConnectionsAfterUnpair', () => undefined)
        warn = mock.method(console, 'warn', () => undefined)
      })

      afterEach(() => {
        mock.reset()
      })

      // Stores the record a change starts from, with the second controller's pairing beside the admin's where its permission is given, and answers the
      // record's text as the disk then holds it.
      async function stored(permission?: PermissionTypes): Promise<string> {
        if (permission !== undefined) {
          info.addPairedClient(clientUsername1, clientPublicKey1, permission)
        }

        await info.save()

        return storedText(key)!
      }

      // The record's pairings as each controller's username, public key and permission, which a later change to a pairing object leaves as read.
      function pairingsOf(record: AccessoryInfo): [string, string, PermissionTypes][] {
        return record.listPairings().map(({ permission, publicKey, username }) => [
          username,
          publicKey.toString('hex'),
          permission,
        ])
      }

      /* Has the advertiser behave as ciao's service does once an unpublish begins its destroy: the destroy marks the service destroyed at its start and
       * waits for its goodbye, and an update of a destroyed service throws. Answers the function that lets the goodbye go.
       */
      function goodbyeHeld(): () => void {
        const goodbye = deferred()
        let destroyed = false

        advertiser.destroy.mock.mockImplementation(async () => {
          destroyed = true
          await goodbye.promise
        })
        advertiser.updateAdvertisement.mock.mockImplementation(() => {
          if (destroyed) {
            throw new Error('Cannot update destroyed service!')
          }
        })

        return () => goodbye.resolve()
      }

      for (const [message, call, answered, pairedEvents] of [
        [
          'pair-setup\'s M6',
          // @ts-expect-error: private access
          (answer: AnyMock) => accessory.handleInitialPairSetupFinished(thirdUsername, clientPublicKey1, answer),
          [],
          1,
        ],
        [
          'an add\'s M2',
          // @ts-expect-error: private access
          (answer: AnyMock) => accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, PermissionTypes.USER, answer),
          [0],
          0,
        ],
        [
          'a removal\'s M2',
          // @ts-expect-error: private access
          (answer: AnyMock) => accessory.handleRemovePairing(connection, clientUsername0, answer),
          [0],
          0,
        ],
      ] as [string, (answer: AnyMock) => void, unknown[], number][]) {
        it(`should write ${message} only once the pairing record's held write is released, pair-setup emitting PAIRED once after it`, async () => {
          const held = holdWrites(key)
          const answer = mock.fn()

          try {
            call(answer)
            await held.reached
            await settle()

            assert.equal(answer.mock.callCount(), 0)
            assert.equal(paired.mock.callCount(), 0)

            held.release()
            await HAPStorage.storage().settled(key)
            await settle()
          } finally {
            held.restore()
          }

          assert.deepEqual(callArguments(answer), [answered])
          assert.equal(paired.mock.callCount(), pairedEvents)
        })
      }

      for (const { change, call, pairing, refused } of [
        {
          change: 'pair-setup',
          pairing: undefined,
          // @ts-expect-error: private access
          call: (answer: AnyMock) => accessory.handleInitialPairSetupFinished(thirdUsername, clientPublicKey1, answer),
          refused: [
            new Error('The pairing record could not be saved.'),
          ],
        },
        {
          change: 'an add',
          pairing: undefined,
          // @ts-expect-error: private access
          call: (answer: AnyMock) => accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, PermissionTypes.ADMIN, answer),
          refused: [TLVErrorCode.UNKNOWN],
        },
        {
          change: 'a permission update',
          pairing: PermissionTypes.USER,
          // @ts-expect-error: private access
          call: (answer: AnyMock) => accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, PermissionTypes.ADMIN, answer),
          refused: [TLVErrorCode.UNKNOWN],
        },
        {
          change: 'the last admin\'s removal',
          pairing: PermissionTypes.USER,
          // @ts-expect-error: private access
          call: (answer: AnyMock) => accessory.handleRemovePairing(connection, clientUsername0, answer),
          refused: [TLVErrorCode.UNKNOWN],
        },
      ] as { call: (answer: AnyMock) => void, change: string, pairing?: PermissionTypes, refused: unknown[] }[]) {
        it(`should refuse ${change} whose save fails, memory, the store and the file reading as before it, with no event, advertisement, clear or reset`, async () => {
          const before = await stored(pairing)
          const pairingsBefore = pairingsOf(info)
          const store = HAPStorage.storage()
          const emit = mock.method(accessory, 'emit')
          const clear = mock.method(RecordingProvisioning, 'clearProvisioning')
          const reset = mock.method(accessory as unknown as PrivateMethods, 'handleAccessoryUnpairedForControllers')
          const failing = failWrites(key, 'ENOSPC')
          const answer = mock.fn()

          try {
            call(answer)
            // The first idle ends once the save has failed, and the turn after it lets the change be undone and the hub answered. The second waits out a save
            // the undo asked for.
            await store.idle()
            await settle()
            await store.idle()

            assert.deepEqual(callArguments(answer), [refused])
            assert.deepEqual(pairingsOf(info), pairingsBefore)
            assert.deepEqual(store.getItem(key), JSON.parse(before))
            assert.equal(storedText(key), before)
          } finally {
            failing.restore()
            await store.settled(key)
          }

          assert.equal(storedText(key), before)
          assert.equal(emit.mock.callCount(), 0)
          assert.equal(advertiser.updateAdvertisement.mock.callCount(), 0)
          assert.equal(clear.mock.callCount(), 0)
          assert.equal(reset.mock.callCount(), 0)
        })
      }

      it('should leave the connections a failed removal closed closed', async () => {
        await stored(PermissionTypes.USER)
        const failing = failWrites(key, 'ENOSPC')
        const answer = mock.fn()

        try {
          // @ts-expect-error: private access
          accessory.handleRemovePairing(connection, clientUsername0, answer)
          await HAPStorage.storage().idle()
          await settle()
        } finally {
          failing.restore()
          await HAPStorage.storage().settled(key)
        }

        assert.deepEqual(callArguments(answer), [
          [TLVErrorCode.UNKNOWN],
        ])
        // the removal of the last admin closed every controller's connections, and putting the pairings back opens none of them again
        assert.deepEqual(callArguments(closed), [
          [connection, clientUsername0],
          [connection, clientUsername1],
        ])
        assert.equal(info.isPaired(clientUsername0), true)
        assert.equal(info.isPaired(clientUsername1), true)
      })

      for (const [outcome, settleWrite, refused] of [
        [
          'lands',
          (held: HeldWrites) => held.release(),
          0,
        ],
        [
          'fails',
          (held: HeldWrites) => held.fail('EIO'),
          TLVErrorCode.UNKNOWN,
        ],
      ] as [string, (held: HeldWrites) => void, TLVErrorCode | 0][]) {
        it(`should only answer the hub of a removal whose accessory a destroy took while its save was held and then ${outcome}`, async () => {
          await stored(PermissionTypes.USER)
          const held = holdWrites(key)
          const save = mock.method(info, 'save')
          const emit = mock.method(accessory, 'emit')
          const clear = mock.method(RecordingProvisioning, 'clearProvisioning')
          const reset = mock.method(accessory as unknown as PrivateMethods, 'handleAccessoryUnpairedForControllers')
          const unhandled = mock.fn()
          const answer = mock.fn()
          process.on('unhandledRejection', unhandled)

          try {
            // @ts-expect-error: private access
            accessory.handleRemovePairing(connection, clientUsername0, answer)
            await held.reached
            const destroyed = accessory.destroy()
            settleWrite(held)
            await HAPStorage.storage().idle()
            await destroyed
            await settle()
          } finally {
            process.off('unhandledRejection', unhandled)
            held.restore()
          }

          assert.deepEqual(callArguments(answer), [
            [refused],
          ])
          assert.equal(save.mock.callCount(), 1)
          assert.deepEqual(info.listPairings(), [])
          assert.deepEqual(callArguments(emit).filter(([event]) => String(event) === AccessoryEventTypes.UNPAIRED), [])
          assert.equal(advertiser.updateAdvertisement.mock.callCount(), 0)
          assert.equal(clear.mock.callCount(), 0)
          assert.equal(reset.mock.callCount(), 0)
          assert.equal(unhandled.mock.callCount(), 0)
        })
      }

      it('should refuse two adds from two admins whose shared write is held and then fails, the pairings as they stood before both', async () => {
        const before = await stored(PermissionTypes.ADMIN)
        const pairingsBefore = pairingsOf(info)
        const store = HAPStorage.storage()
        const held = holdWrites(key)
        const first = mock.fn()
        const second = mock.fn()

        try {
          // @ts-expect-error: private access
          accessory.handleAddPairing({ username: clientUsername0 } as HAPConnection, thirdUsername, crypto.randomBytes(32), PermissionTypes.USER, first)
          // @ts-expect-error: private access
          accessory.handleAddPairing({ username: clientUsername1 } as HAPConnection, 'AB:CD:EF:00:11:26', crypto.randomBytes(32), PermissionTypes.ADMIN, second)
          await held.reached
          held.fail('EIO')
          // The first idle ends once the shared write has failed, and the turn after it lets each add be undone and answered. The second waits out the saves the
          // undos asked for.
          await store.idle()
          await settle()
          await store.idle()
        } finally {
          held.restore()
        }

        assert.deepEqual(callArguments(first), [
          [TLVErrorCode.UNKNOWN],
        ])
        assert.deepEqual(callArguments(second), [
          [TLVErrorCode.UNKNOWN],
        ])
        assert.deepEqual(pairingsOf(info), pairingsBefore)
        assert.deepEqual(store.getItem(key), JSON.parse(before))
        assert.equal(storedText(key), before)
      })

      it('should keep a pairing made again while a removal of it waited for its save, which then fails, its undo putting back nothing over it', async () => {
        await stored(PermissionTypes.ADMIN)
        const held = holdWrites(key)
        const publicKey = crypto.randomBytes(32)
        const removal = mock.fn()
        const add = mock.fn()

        // The removal's write is held, the pairing is added again with another key while it waits, and the held write then fails, the stand-in taken off
        // before the add's write reaches its rename.
        try {
          // @ts-expect-error: private access
          accessory.handleRemovePairing(connection, clientUsername1, removal)
          await held.reached
          // @ts-expect-error: private access
          accessory.handleAddPairing(connection, clientUsername1, publicKey, PermissionTypes.USER, add)
          held.fail('EIO')
          held.restore()
          await HAPStorage.storage().idle()
          await settle()
        } finally {
          held.restore()
        }

        assert.deepEqual({
          add: callArguments(add),
          removal: callArguments(removal),
        }, {
          add: [
            [0],
          ],
          removal: [
            [TLVErrorCode.UNKNOWN],
          ],
        })
        assert.deepEqual(pairingsOf(info), [
          [
            clientUsername0,
            clientPublicKey0.toString('hex'),
            PermissionTypes.ADMIN,
          ],
          [
            clientUsername1,
            publicKey.toString('hex'),
            PermissionTypes.USER,
          ],
        ])
      })

      it('should answer a last removal whose save lands while an unpublish sends its goodbye, then tell UNPAIRED, clear the provisioning and reset the '
        + 'controllers once each', async () => {
        await stored(PermissionTypes.USER)
        const sendGoodbye = goodbyeHeld()
        const held = holdWrites(key)
        const emit = mock.method(accessory, 'emit')
        const clear = mock.method(RecordingProvisioning, 'clearProvisioning')
        const reset = mock.method(accessory as unknown as PrivateMethods, 'handleAccessoryUnpairedForControllers')
        const answer = mock.fn()
        let unpublished: Promise<void> | undefined

        try {
          // @ts-expect-error: private access
          accessory.handleRemovePairing(connection, clientUsername0, answer)
          await held.reached
          unpublished = accessory.unpublish()
          held.release()
          await HAPStorage.storage().settled(key)
          await settle()
        } finally {
          sendGoodbye()
          held.restore()
          await unpublished
        }

        assert.deepEqual(callArguments(answer), [
          [0],
        ])
        assert.deepEqual(info.listPairings(), [])
        assert.deepEqual({
          clears: clear.mock.callCount(),
          resets: reset.mock.callCount(),
          unpaired: callArguments(emit).filter(([event]) => String(event) === AccessoryEventTypes.UNPAIRED).length,
        }, { clears: 1, resets: 1, unpaired: 1 })
      })

      it('should answer pair-setup whose save lands while an unpublish sends its goodbye, then tell PAIRED once', async () => {
        const sendGoodbye = goodbyeHeld()
        const held = holdWrites(key)
        const answer = mock.fn()
        let unpublished: Promise<void> | undefined

        try {
          // @ts-expect-error: private access
          accessory.handleInitialPairSetupFinished(thirdUsername, clientPublicKey1, answer)
          await held.reached
          unpublished = accessory.unpublish()
          held.release()
          await HAPStorage.storage().settled(key)
          await settle()
        } finally {
          sendGoodbye()
          held.restore()
          await unpublished
        }

        assert.equal(info.isPaired(thirdUsername), true)
        assert.deepEqual(callArguments(answer), [[]])
        assert.equal(paired.mock.callCount(), 1)
      })

      for (const [what, change] of [
        [
          'the last pairing\'s removal',
          // @ts-expect-error: private access
          answer => accessory.handleRemovePairing(connection, clientUsername0, answer),
        ],
        [
          'pair-setup',
          // @ts-expect-error: private access
          answer => accessory.handleInitialPairSetupFinished(thirdUsername, clientPublicKey1, answer),
        ],
      ] as [string, (answer: AnyMock) => void][]) {
        it(`should update no advertiser and print nothing for ${what} whose save lands while an unpublish sends its goodbye`, async () => {
          const sendGoodbye = goodbyeHeld()
          const held = holdWrites(key)
          const error = mock.method(console, 'error', () => undefined)
          const answer = mock.fn()
          let unpublished: Promise<void> | undefined

          try {
            change(answer)
            await held.reached
            unpublished = accessory.unpublish()
            held.release()
            await HAPStorage.storage().settled(key)
            await settle()

            assert.equal(answer.mock.callCount(), 1)
            assert.equal(advertiser.updateAdvertisement.mock.callCount(), 0)
            assert.equal(error.mock.callCount(), 0)
            assert.equal(warn.mock.callCount(), 0)
          } finally {
            sendGoodbye()
            held.restore()
            await unpublished
          }
        })
      }

      it('should answer two admins each removing its own pairing at once over one held write, telling UNPAIRED, clearing the provisioning and resetting '
        + 'the controllers once', async () => {
        await stored(PermissionTypes.ADMIN)
        const held = holdWrites(key)
        const emit = mock.method(accessory, 'emit')
        const clear = mock.method(RecordingProvisioning, 'clearProvisioning')
        const reset = mock.method(accessory as unknown as PrivateMethods, 'handleAccessoryUnpairedForControllers')
        const first = mock.fn()
        const second = mock.fn()

        try {
          // @ts-expect-error: private access
          accessory.handleRemovePairing({ username: clientUsername0 } as HAPConnection, clientUsername0, first)
          // @ts-expect-error: private access
          accessory.handleRemovePairing({ username: clientUsername1 } as HAPConnection, clientUsername1, second)
          await held.reached
          held.release()
          await HAPStorage.storage().settled(key)
          await settle()
        } finally {
          held.restore()
        }

        assert.deepEqual({
          first: callArguments(first),
          second: callArguments(second),
        }, {
          first: [
            [0],
          ],
          second: [
            [0],
          ],
        })
        assert.deepEqual(info.listPairings(), [])
        assert.deepEqual({
          clears: clear.mock.callCount(),
          resets: reset.mock.callCount(),
          unpaired: callArguments(emit).filter(([event]) => String(event) === AccessoryEventTypes.UNPAIRED).length,
        }, { clears: 1, resets: 1, unpaired: 1 })
      })

      it('should answer pair-setup before it updates the advertisement', async () => {
        const order: string[] = []
        const answer = mock.fn(() => {
          order.push('answer')
        })
        // The first update alone is listed, as the row holds where it stands and not how many follow it.
        advertiser.updateAdvertisement.mock.mockImplementationOnce(() => {
          order.push('update')
        })

        // @ts-expect-error: private access
        accessory.handleInitialPairSetupFinished(thirdUsername, clientPublicKey1, answer)
        await HAPStorage.storage().settled(key)
        await settle()

        assert.deepEqual(order, ['answer', 'update'])
      })

      for (const [event, listen, pairing, call, answered, change] of [
        [
          AccessoryEventTypes.PAIRED,
          (listener: () => void) => accessory.on(AccessoryEventTypes.PAIRED, listener),
          undefined,
          // @ts-expect-error: private access
          (answer: AnyMock) => accessory.handleInitialPairSetupFinished(thirdUsername, clientPublicKey1, answer),
          [],
          `the pairing of ${thirdUsername}`,
        ],
        [
          AccessoryEventTypes.UNPAIRED,
          (listener: () => void) => accessory.on(AccessoryEventTypes.UNPAIRED, listener),
          PermissionTypes.USER,
          // @ts-expect-error: private access
          (answer: AnyMock) => accessory.handleRemovePairing(connection, clientUsername0, answer),
          [0],
          `the removal of the pairing of ${clientUsername0}`,
        ],
      ] as [AccessoryEventTypes, (listener: () => void) => void, PermissionTypes | undefined, (answer: AnyMock) => void, unknown[], string][]) {
        it(`should warn once of a listener of the ${event} event that throws, naming the accessory, the change and the failure, the hub answered first`, async () => {
          await stored(pairing)
          const order: string[] = []
          const answer = mock.fn(() => {
            order.push('answer')
          })
          warn.mock.mockImplementation(() => {
            order.push('warn')
          })

          listen(() => {
            throw new Error('The listener failed.')
          })
          call(answer)
          await HAPStorage.storage().settled(key)
          await settle()

          assert.deepEqual(callArguments(answer), [answered])
          assert.equal(warn.mock.callCount(), 1)
          assert.match(
            String(warn.mock.calls[0].arguments[0]),
            new RegExp(`^\\[${TEST_DISPLAY_NAME}\\] Answering ${change} threw an error: Error: The listener failed\\.`),
          )
          assert.deepEqual(order, ['answer', 'warn'])
        })
      }
    })
  })

  describe('published switch service', () => {
    let switchService: Service
    let onCharacteristic: Characteristic

    const aid = 1
    const iids = {
      accessoryInformation: 1,
      identify: 2,
      manufacturer: 3,
      model: 4,
      accessoryName: 5,
      serialNumber: 6,
      firmwareRevision: 7,

      switch: 8,
      switchName: 9,
      on: 10,

      protocolInformation: 11,
      version: 12,
    }

    beforeEach(() => {
      const loadBackup = AccessoryInfo.load
      AccessoryInfo.load = mock.fn(() => {
        // inject our mocked accessoryInfo object
        return accessoryInfoPaired
      })

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '123-45-678',
        category: Categories.SWITCH,
        advertiser: MDNSAdvertiser.BONJOUR,
      }

      switchService = new Service.Switch('Switch')
      accessory.addService(switchService)

      onCharacteristic = switchService.getCharacteristic(Characteristic.On)

      accessory.publish(publishInfo)

      AccessoryInfo.load = loadBackup

      // saveMock may be called in `publish`
      saveMock.mock.resetCalls()

      assert.deepEqual(aid, accessory.aid)
    })

    it('purgeUnusedIDs', () => {
      assert.ok(accessory.shouldPurgeUnusedIDs)
      accessory.purgeUnusedIDs()
      assert.ok(accessory.shouldPurgeUnusedIDs)

      accessory.disableUnusedIDPurge()

      assert.ok(!accessory.shouldPurgeUnusedIDs)
      accessory.purgeUnusedIDs()
      assert.ok(!accessory.shouldPurgeUnusedIDs)

      accessory.enableUnusedIDPurge()
      assert.ok(accessory.shouldPurgeUnusedIDs)
    })

    it('setupURI', () => {
      let setupURI = accessory.setupURI()

      const originalSetupURI = setupURI

      assert.ok(setupURI.startsWith('X-HM://'))
      setupURI = setupURI.substring(7)

      const encodedPayload = setupURI.substring(0, 9)
      const setupId = setupURI.substring(9)

      assert.deepEqual(setupId, accessory._setupID)

      const payload = Number.parseInt(encodedPayload, 36)
      const low = payload & 0xFFFFFFFF
      const high = (payload - low) / 0x100000000

      const setupCode = low & 0x7FFFFFF
      const pairedWithController = (low >> 27) & 0x01
      const supportsIP = (low >> 28) & 0x01
      const supportsBLE = (low >> 29) & 0x01
      const supportsWAC = (low >> 30) & 0x01
      const category = ((low >> 31) & 0x01) + ((high & 0x7F) << 1)
      const reserved = (high >> 8) & 0xF
      const version = (high >> 12) & 0x7

      assert.deepEqual(setupCode, parseInt(accessory._accessoryInfo!.pincode.replace(/-/g, ''), 10))
      assert.deepEqual(pairedWithController, 0)
      assert.deepEqual(supportsIP, 1)
      assert.deepEqual(supportsBLE, 0)
      assert.deepEqual(supportsWAC, 0)
      assert.deepEqual(category, Categories.SWITCH)
      assert.deepEqual(reserved, 0)
      assert.deepEqual(version, 0)

      assert.deepEqual(accessory.setupURI(), originalSetupURI)
    })

    describe('handleAccessories', () => {
      const characteristicHAPInfo = async (
        characteristicConstructor: new () => Characteristic,
        iid: number,
        value?: CharacteristicValue,
      ): Promise<CharacteristicJsonObject> => {
        const characteristic = new characteristicConstructor()
        if (value !== undefined) {
          characteristic.value = value
        }
        characteristic.iid = iid
        return characteristic.toHAP(connection)
      }

      it('accessories database retrieval', async () => {
        // @ts-expect-error: private access
        accessory.handleAccessories(connection, callback)

        await callbackPromise

        // TODO test Service.toHAP and Characteristic.toHAP separately!
        const expected: AccessoriesResponse = {
          accessories: [
            {
              aid,
              services: [
                {
                  iid: iids.accessoryInformation,
                  type: toShortForm(Service.AccessoryInformation.UUID),
                  hidden: undefined,
                  primary: undefined,
                  characteristics: [
                    await characteristicHAPInfo(Characteristic.Identify, iids.identify),
                    await characteristicHAPInfo(Characteristic.Manufacturer, iids.manufacturer),
                    await characteristicHAPInfo(Characteristic.Model, iids.model),
                    await characteristicHAPInfo(Characteristic.Name, iids.accessoryName, accessory.displayName),
                    await characteristicHAPInfo(Characteristic.SerialNumber, iids.serialNumber),
                    await characteristicHAPInfo(Characteristic.FirmwareRevision, iids.firmwareRevision),
                  ],
                },
                {
                  iid: iids.switch,
                  type: toShortForm(Service.Switch.UUID),
                  hidden: undefined,
                  primary: undefined,
                  characteristics: [
                    await characteristicHAPInfo(Characteristic.Name, iids.switchName, 'Switch'),
                    await characteristicHAPInfo(Characteristic.On, iids.on, false),
                  ],
                },
                {
                  iid: iids.protocolInformation,
                  type: toShortForm(Service.ProtocolInformation.UUID),
                  hidden: undefined,
                  primary: undefined,
                  characteristics: [
                    await characteristicHAPInfo(Characteristic.Version, iids.version, '1.1.0'),
                  ],
                },
              ],
            },
          ],
        }
        assert.equal(callback.mock.callCount(), 1)
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [undefined, expected])))
      })
    })

    describe('handleGetCharacteristic', () => {
      const testRequestResponse = async (
        request: Partial<CharacteristicsReadRequest>,
        ...expectedReadData: CharacteristicReadData[]
      ): Promise<void> => {
        // @ts-expect-error: private access
        accessory.handleGetCharacteristics(connection, {
          ids: [],
          includeMeta: false,
          includeEvent: false,
          includeType: false,
          includePerms: false,
          ...request,
        }, callback)

        await callbackPromise

        const expectedResponse: CharacteristicsReadResponse = {
          characteristics: expectedReadData,
        }

        assert.equal(callback.mock.callCount(), 1)
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [undefined, expectedResponse])))

        resetCallback()
      }

      it('read Switch.On characteristic', async () => {
        await testRequestResponse({
          ids: [
            { aid, iid: iids.on },
          ],
        }, {
          aid,
          iid: iids.on,
          value: 0,
        })

        // testing that errors are forwarded properly!
        onCharacteristic.onGet(() => {
          throw new HapStatusError(HAPStatus.OUT_OF_RESOURCE)
        })

        await testRequestResponse({
          ids: [
            { aid, iid: iids.on },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.OUT_OF_RESOURCE,
        })
      })

      it('read non-existent characteristic', async () => {
        await testRequestResponse({
          ids: [
            { aid: 2, iid: iids.on },
          ],
        }, {
          aid: 2,
          iid: iids.on,
          status: HAPStatus.INVALID_VALUE_IN_REQUEST,
        })

        await testRequestResponse({
          ids: [
            { aid, iid: 15 },
          ],
        }, {
          aid,
          iid: 15,
          status: HAPStatus.INVALID_VALUE_IN_REQUEST,
        })
      })

      it('reading write-only characteristic', async () => {
        await testRequestResponse({
          ids: [
            { aid, iid: iids.identify },
          ],
        }, {
          aid,
          iid: iids.identify,
          status: HAPStatus.WRITE_ONLY_CHARACTERISTIC,
        })
      })

      it('read includeMeta, includePerms, includeType, includeEvent', async () => {
        const ids = [
          { aid, iid: iids.on },
        ]
        const partialExpectedResponse = {
          aid,
          iid: iids.on,
          value: 0,
        }

        const customCharacteristic = new Characteristic('Custom', uuid.generate('custom'), {
          format: Formats.UINT64,
          perms: [Perms.PAIRED_READ],
          unit: Units.SECONDS,
          minValue: 10,
          maxValue: 100,
          minStep: 2,
        })
        customCharacteristic.value = 20
        switchService.addCharacteristic(customCharacteristic)
        accessory._assignIDs(accessory._identifierCache!)

        await testRequestResponse({
          ids,
          includeMeta: true,
        }, {
          ...partialExpectedResponse,
          format: Formats.BOOL,
          unit: undefined,
          minValue: undefined,
          maxValue: undefined,
          minStep: undefined,
          maxLen: undefined,
        })

        await testRequestResponse({
          ids: [
            { aid, iid: customCharacteristic.iid! },
          ],
          includeMeta: true,
        }, {
          aid,
          iid: customCharacteristic.iid!,
          value: 20,
          format: Formats.UINT64,
          unit: Units.SECONDS,
          minValue: 10,
          maxValue: 100,
          minStep: 2,
          maxLen: undefined,
        })

        await testRequestResponse({
          ids: [
            { aid, iid: iids.serialNumber },
          ],
          includeMeta: true,
        }, {
          aid,
          iid: 6,
          value: 'Default-SerialNumber',
          format: Formats.STRING,
          unit: undefined,
          minValue: undefined,
          maxValue: undefined,
          minStep: undefined,
          maxLen: 64,
        })

        await testRequestResponse({
          ids,
          includePerms: true,
        }, {
          ...partialExpectedResponse,
          perms: [Perms.NOTIFY, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        })

        await testRequestResponse({
          ids,
          includeType: true,
        }, {
          ...partialExpectedResponse,
          type: toShortForm(Characteristic.On.UUID),
        })

        const hasEventNotificationsMock = mock.fn<(aid: number, iid: number) => boolean>()
        connection.hasEventNotifications = hasEventNotificationsMock

        hasEventNotificationsMock.mock.mockImplementationOnce(() => true)
        await testRequestResponse({
          ids,
          includeEvent: true,
        }, {
          ...partialExpectedResponse,
          ev: true,
        })
        assert.ok(callArguments(hasEventNotificationsMock).some(given => isDeepStrictEqual(given, [aid, iids.on])))
        hasEventNotificationsMock.mock.resetCalls()

        hasEventNotificationsMock.mock.mockImplementationOnce(() => false)
        await testRequestResponse({
          ids,
          includeEvent: true,
        }, {
          ...partialExpectedResponse,
          ev: false,
        })
        assert.ok(callArguments(hasEventNotificationsMock).some(given => isDeepStrictEqual(given, [aid, iids.on])))
      })

      it('reading adminOnly', async () => {
        onCharacteristic.setProps({
          adminOnlyAccess: [Access.READ],
        })

        await testRequestResponse({
          ids: [
            { aid, iid: iids.on },
          ],
        }, {
          aid,
          iid: iids.on,
          value: 0,
        })

        connection.username = clientUsername1
        await testRequestResponse({
          ids: [
            { aid, iid: iids.on },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })

        connection.username = undefined
        accessory._accessoryInfo = undefined

        await testRequestResponse({
          ids: [
            { aid, iid: iids.on },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })
      })
    })

    describe('aid.iid format validation in handleHAPConnectionClosed', () => {
      it('should skip registered events without a dot separator', () => {
        const clearMock = mock.fn()
        const registeredEvents = new Set([
          'malformed', // no dot, so there is no iid to read
          `${aid}.${iids.on}`, // valid
        ])
        const mockConnection = {
          getRegisteredEvents: mock.fn(() => registeredEvents),
          clearRegisteredEvents: clearMock,
        } as unknown as HAPConnection

        // @ts-expect-error: private access
        assert.doesNotThrow(() => accessory.handleHAPConnectionClosed(mockConnection))
        assert.ok(clearMock.mock.callCount() > 0)
      })

      it('should skip empty registered event strings', () => {
        const registeredEvents = new Set(['', `${aid}.${iids.on}`])
        const mockConnection = {
          getRegisteredEvents: mock.fn(() => registeredEvents),
          clearRegisteredEvents: mock.fn(),
        } as unknown as HAPConnection

        // @ts-expect-error: private access
        assert.doesNotThrow(() => accessory.handleHAPConnectionClosed(mockConnection))
      })
    })

    describe('non-null assertions in accessory lookups', () => {
      it('slow read / timeout warning should not crash for unknown aid.iid in request', async () => {
        fakeTime.install()

        try {
          // @ts-expect-error: private access
          accessory.handleGetCharacteristics(connection, {
            ids: [
              { aid: 999, iid: 999 }, // unknown accessory — exercises `!accessory`
              { aid, iid: 9999 }, // known accessory, unknown iid — exercises `!characteristic`
            ],
            includeMeta: false,
            includeEvent: false,
            includeType: false,
            includePerms: false,
          }, callback)

          // At 3 seconds the slow read warning runs, and it warns of no id here, because none has a characteristic to name.
          fakeTime.advance(3000)
          // 6s later the timeout warning fires and the response is emitted.
          fakeTime.advance(6000)

          await callbackPromise
          assert.equal(callback.mock.callCount(), 1)
          // unknown ids are skipped, so the response has no characteristics
          assert.deepEqual(callback.mock.calls[0].arguments[1].characteristics, [])
        } finally {
          fakeTime.uninstall()
        }
      })

      it('slow write / timeout warning should not crash for unknown aid.iid in request', async () => {
        fakeTime.install()

        try {
          // @ts-expect-error: private access
          accessory.handleSetCharacteristics(connection, {
            characteristics: [
              { aid: 999, iid: 999, value: true },
              { aid, iid: 9999, value: true },
            ],
          }, callback)

          fakeTime.advance(3000)
          fakeTime.advance(6000)

          await callbackPromise
          assert.equal(callback.mock.callCount(), 1)
        } finally {
          fakeTime.uninstall()
        }
      })
    })

    describe('handleSetCharacteristic', () => {
      let consoleWarnSpy: AnyMock

      beforeEach(() => {
        // Mock console.warn before each test that needs it
        consoleWarnSpy = mock.method(console, 'warn', () => {})
      })

      afterEach(() => {
        // Restore console.warn after each test
        consoleWarnSpy.mock.restore()
      })

      const testRequestResponse = async (
        request: Partial<CharacteristicsWriteRequest>,
        ...expectedReadData: CharacteristicWriteData[]
      ): Promise<void> => {
        // @ts-expect-error: private access
        accessory.handleSetCharacteristics(connection, {
          characteristics: [],
          ...request,
        }, callback)

        await callbackPromise

        const expectedResponse: CharacteristicsWriteResponse = {
          characteristics: expectedReadData,
        }

        assert.equal(callback.mock.callCount(), 1)
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [undefined, expectedResponse])))

        resetCallback()
      }

      it('write Switch.On characteristic', async () => {
        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
          value: undefined,
        })

        assert.deepEqual(onCharacteristic.value, true)

        // testing that errors are forwarder properly
        onCharacteristic.onSet(() => {
          throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
        })

        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.RESOURCE_BUSY,
        })
      })

      for (const rValue of [true, false]) {
        it(`write-response characteristic with requesting r: ${rValue}`, async () => {
          onCharacteristic.setProps({
            perms: [
              ...onCharacteristic.props.perms,
              Perms.WRITE_RESPONSE,
            ],
          })

          onCharacteristic.on(CharacteristicEventTypes.SET, (value, callback) => {
            assert.deepEqual(value, false)
            callback(undefined, true)
          })

          await testRequestResponse({
            characteristics: [
              {
                aid,
                iid: iids.on,
                value: false,
                r: rValue,
              },
            ],
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.SUCCESS,
            value: rValue ? 1 : undefined,
          })
        })
      }

      it('should return a write response of false', async () => {
        onCharacteristic.setProps({
          perms: [
            ...onCharacteristic.props.perms,
            Perms.WRITE_RESPONSE,
          ],
        })
        onCharacteristic.onSet(() => false)

        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
              r: true,
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
          value: 0,
        })
      })

      it('requesting write-response on non-write-response characteristic', async () => {
        onCharacteristic.onSet(() => {
          return true // write response
        })

        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: false,
              r: true,
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
          value: undefined,
        })
      })

      it('answers a transient write response to its write and to a read on the writing connection, and the default value to another connection', async () => {
        onCharacteristic.setProps({
          format: Formats.TLV8,
          perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
          transient: true,
        })
        onCharacteristic.onSet(() => 'AQEB')

        // The write and the reads run on emitter connections, because the hold reads the writer's connection and the shared one carries none of its methods.
        connection = buildEmitterConnection()
        const other = buildEmitterConnection()

        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: 'AQEC',
              r: true,
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
          value: 'AQEB',
        })

        const readRequest = {
          ids: [
            { aid, iid: iids.on },
          ],
          includeMeta: false,
          includeEvent: false,
          includeType: false,
          includePerms: false,
        }

        // @ts-expect-error: private access
        accessory.handleGetCharacteristics(connection, readRequest, callback)

        await callbackPromise

        const writerResponse: CharacteristicsReadResponse = {
          characteristics: [
            { aid, iid: iids.on, value: 'AQEB' },
          ],
        }

        assert.equal(callback.mock.callCount(), 1)
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [undefined, writerResponse])))

        resetCallback()

        // @ts-expect-error: private access
        accessory.handleGetCharacteristics(other, readRequest, callback)

        await callbackPromise

        const otherResponse: CharacteristicsReadResponse = {
          characteristics: [
            { aid, iid: iids.on, value: '' },
          ],
        }

        assert.equal(callback.mock.callCount(), 1)
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [undefined, otherResponse])))
      })

      // Captures each debug line the accessory prints during a row of the describe that calls it, as it reaches the log, which lets a row read the value each
      // line carries.
      function captureAccessoryDebugLines(): (needle: string) => string[] {
        let captured: string[]

        beforeEach(() => {
          captured = captureDebug('HAP-NodeJS:Accessory')
        })

        return needle => captured.filter(line => line.includes(needle))
      }

      describe('write debug lines', () => {
        const SECRET = 'U0VDUkVU'

        // Each debug line the accessory prints during a row, which lets a row read the value each line carries.
        const linesWith = captureAccessoryDebugLines()

        // One successful write and one the handler refuses: the processing, setting and error lines each print the written value once or twice.
        const writeSuccessThenRefusal = async (): Promise<void> => {
          onCharacteristic.onSet(() => {})

          await testRequestResponse({
            characteristics: [
              { aid, iid: iids.on, value: SECRET },
            ],
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.SUCCESS,
            value: undefined,
          })

          onCharacteristic.onSet(() => {
            throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
          })

          await testRequestResponse({
            characteristics: [
              { aid, iid: iids.on, value: SECRET },
            ],
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.RESOURCE_BUSY,
          })
        }

        it('print a marker in place of a value written to a sensitive characteristic', async () => {
          onCharacteristic.setProps({
            format: Formats.TLV8,
            perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
            transient: true,
            sensitive: true,
          })

          await writeSuccessThenRefusal()

          const processed = linesWith('Processing characteristic set')
          const set = linesWith('Setting Characteristic')
          const failed = linesWith('Error setting Characteristic')

          assert.equal(processed.length, 2)
          assert.ok(processed.every(line => line.includes('"value":"<value>"')))
          assert.equal(set.length, 1)
          assert.ok(set[0].includes('to value <redacted>'))
          assert.equal(failed.length, 1)
          assert.ok(failed[0].includes('to value <redacted>'))
          assert.deepEqual(linesWith(SECRET), [])
        })

        it('print a TLV8 value written to a characteristic without the flag as its size, and the request with each value hidden', async () => {
          onCharacteristic.setProps({
            format: Formats.TLV8,
            perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
            transient: true,
          })

          await writeSuccessThenRefusal()

          const processed = linesWith('Processing characteristic set')
          const set = linesWith('Setting Characteristic')
          const failed = linesWith('Error setting Characteristic')

          assert.equal(processed.length, 2)
          assert.ok(processed.every(line => line.includes('"value":"<value>"')))
          assert.equal(set.length, 1)
          assert.ok(set[0].includes('to value <TLV8 value of 6 bytes>'))
          assert.equal(failed.length, 1)
          assert.ok(failed[0].includes('to value <TLV8 value of 6 bytes>'))
          assert.deepEqual(linesWith('<redacted>'), [])
          assert.deepEqual(linesWith(SECRET), [])
        })
      })

      describe('read debug lines', () => {
        const SECRET = 'U0VDUkVU'

        // Each debug line the accessory prints during a row, which lets a row read the value each line carries.
        const linesWith = captureAccessoryDebugLines()

        // One read the read handler answers with the secret.
        const readSecret = async (): Promise<void> => {
          onCharacteristic.onGet(() => SECRET)

          // @ts-expect-error: private access
          accessory.handleGetCharacteristics(connection, {
            ids: [
              { aid, iid: iids.on },
            ],
            includeMeta: false,
            includeEvent: false,
            includeType: false,
            includePerms: false,
          }, callback)

          await callbackPromise
        }

        it('print a marker in place of a value read from a sensitive characteristic', async () => {
          onCharacteristic.setProps({
            format: Formats.TLV8,
            perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
            transient: true,
            sensitive: true,
          })

          await readSecret()

          const read = linesWith('Got Characteristic')

          assert.equal(read.length, 1)
          assert.ok(read[0].includes('value: "<redacted>"'))
          assert.deepEqual(linesWith(SECRET), [])
        })

        it('print a TLV8 value read from a characteristic without the flag as its size', async () => {
          onCharacteristic.setProps({
            format: Formats.TLV8,
            perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
            transient: true,
          })

          await readSecret()

          const read = linesWith('Got Characteristic')

          assert.equal(read.length, 1)
          assert.ok(read[0].includes('value: "<TLV8 value of 6 bytes>"'))
          assert.deepEqual(linesWith('<redacted>'), [])
          assert.deepEqual(linesWith(SECRET), [])
        })
      })

      it('write non-existent characteristic', async () => {
        await testRequestResponse({
          characteristics: [
            { aid: 2, iid: iids.on, value: true },
          ],
        }, {
          aid: 2,
          iid: iids.on,
          status: HAPStatus.INVALID_VALUE_IN_REQUEST,
        })

        await testRequestResponse({
          characteristics: [
            { aid, iid: 15, value: true },
          ],
        }, {
          aid,
          iid: 15,
          status: HAPStatus.INVALID_VALUE_IN_REQUEST,
        })
      })

      it('writing read-only characteristic', async () => {
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.model, value: 'New Model' },
          ],
        }, {
          aid,
          iid: iids.model,
          status: HAPStatus.READ_ONLY_CHARACTERISTIC,
        })
      })

      it('writing adminOnly', async () => {
        onCharacteristic.setProps({
          adminOnlyAccess: [Access.WRITE],
        })

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, value: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
          value: undefined,
        })

        connection.username = clientUsername1 // changing to non-adming username
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, value: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })

        connection.username = undefined
        accessory._accessoryInfo = undefined

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, value: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })
      })

      it('enabling and disabling event notifications', async () => {
        const hasEventNotificationsMock = mock.fn<(aid: number, iid: number) => boolean>()
        connection.hasEventNotifications = hasEventNotificationsMock
        const enableEventNotifications = mock.fn()
        connection.enableEventNotifications = enableEventNotifications
        const disableEventNotifications = mock.fn()
        connection.disableEventNotifications = disableEventNotifications

        hasEventNotificationsMock.mock.mockImplementationOnce(() => false)
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: false },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
        assert.equal(enableEventNotifications.mock.callCount(), 0)
        assert.equal(disableEventNotifications.mock.callCount(), 0)
        // @ts-expect-error: private access
        assert.deepEqual(onCharacteristic.subscriptions, 0)

        hasEventNotificationsMock.mock.mockImplementationOnce(() => false)
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
        assert.ok(callArguments(enableEventNotifications).some(given => isDeepStrictEqual(given, [aid, iids.on])))
        // @ts-expect-error: private access
        assert.deepEqual(onCharacteristic.subscriptions, 1)

        hasEventNotificationsMock.mock.mockImplementationOnce(() => true)
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
        assert.equal(enableEventNotifications.mock.callCount(), 1) // >stays< at 1 invocation
        assert.equal(disableEventNotifications.mock.callCount(), 0)
        // @ts-expect-error: private access
        assert.deepEqual(onCharacteristic.subscriptions, 1)

        hasEventNotificationsMock.mock.mockImplementationOnce(() => true)
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: false },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
        assert.ok(callArguments(disableEventNotifications).some(given => isDeepStrictEqual(given, [aid, iids.on])))
        // @ts-expect-error: private access
        assert.deepEqual(onCharacteristic.subscriptions, 0)
      })

      it('unsupported event notifications', async () => {
        connection.hasEventNotifications = mock.fn(() => false)

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.model, ev: true },
          ],
        }, {
          aid,
          iid: iids.model,
          status: HAPStatus.NOTIFICATION_NOT_SUPPORTED,
        })

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.model, ev: false },
          ],
        }, {
          aid,
          iid: iids.model,
          status: HAPStatus.NOTIFICATION_NOT_SUPPORTED,
        })
      })

      it('clearing event notifications on disconnect', async () => {
        const hasEventNotificationsMock = mock.fn<(aid: number, iid: number) => boolean>()
        connection.hasEventNotifications = hasEventNotificationsMock
        const enableEventNotifications = mock.fn()
        connection.enableEventNotifications = enableEventNotifications

        hasEventNotificationsMock.mock.mockImplementationOnce(() => false)
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
        assert.equal(enableEventNotifications.mock.callCount(), 1)
        // @ts-expect-error: private access
        assert.deepEqual(onCharacteristic.subscriptions, 1)

        connection.getRegisteredEvents = mock.fn(() => {
          return new Set([`${aid}.${iids.on}`])
        })
        const clearRegisteredEvents = mock.fn()
        connection.clearRegisteredEvents = clearRegisteredEvents

        // @ts-expect-error: private access
        const originalImplementation = accessory.findCharacteristic.bind(accessory)
        const findCharacteristic = mock.fn((aid: number, iid: number) => {
          return originalImplementation(aid, iid)
        })
        // @ts-expect-error: private access
        accessory.findCharacteristic = findCharacteristic

        // @ts-expect-error: private access
        accessory.handleHAPConnectionClosed(connection)

        assert.equal(clearRegisteredEvents.mock.callCount(), 1)
        assert.ok(callArguments(findCharacteristic).some(given => isDeepStrictEqual(given, [aid, iids.on])))
        // @ts-expect-error: private access
        assert.deepEqual(onCharacteristic.subscriptions, 0)
      })

      it('adminOnly notifications', async () => {
        connection.hasEventNotifications = mock.fn(() => false)
        const enableEventNotifications = mock.fn()
        connection.enableEventNotifications = enableEventNotifications
        connection.disableEventNotifications = mock.fn()

        onCharacteristic.setProps({
          adminOnlyAccess: [Access.NOTIFY],
        })

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
        assert.equal(enableEventNotifications.mock.callCount(), 1)

        connection.username = clientUsername1 // changing to non-admin username
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: false },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })

        connection.username = undefined
        accessory._accessoryInfo = undefined

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })
      })

      it('write with additional authorization', async () => {
        const handler = mock.fn<(...args: (string | undefined)[]) => boolean>()

        // write with no handler
        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
              authData: 'xyz',
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
          value: undefined,
        })

        onCharacteristic.setupAdditionalAuthorization(handler)

        // allowed to write
        handler.mock.mockImplementationOnce(() => true)
        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
              authData: 'xyz',
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
          value: undefined,
        })
        assert.ok(callArguments(handler).some(given => isDeepStrictEqual(given, ['xyz'])))

        // rejected write
        handler.mock.mockImplementationOnce(() => false)
        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
              authData: 'xyz',
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_AUTHORIZATION,
        })
        assert.ok(callArguments(handler).some(given => isDeepStrictEqual(given, ['xyz'])))

        // exception
        handler.mock.mockImplementationOnce(() => {
          throw new Error('EXPECTED TEST ERROR')
        })
        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
              authData: 'xyz',
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_AUTHORIZATION,
        })
        assert.ok(callArguments(handler).some(given => isDeepStrictEqual(given, ['xyz'])))
      })

      for (const timedWriteRequired of [false, true]) {
        it(`timed write with timed write being required: ${timedWriteRequired}`, async () => {
          if (timedWriteRequired) {
            onCharacteristic.setProps({
              perms: [
                ...onCharacteristic.props.perms,
                Perms.TIMED_WRITE,
              ],
            })

            await testRequestResponse({
              characteristics: [
                { aid, iid: iids.on, value: true },
              ],
            }, {
              aid,
              iid: iids.on,
              status: HAPStatus.INVALID_VALUE_IN_REQUEST,
            })
          }

          await testRequestResponse({
            characteristics: [
              { aid, iid: iids.on, value: true },
            ],
            pid: 1337, // pid already expired
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.INVALID_VALUE_IN_REQUEST,
          })

          connection.timedWritePid = 1337
          connection.timedWriteTimeout = setTimeout(() => {
            assert.fail('timed-write timeout was never cleared')
          }, 1000)

          await testRequestResponse({
            characteristics: [
              { aid, iid: iids.on, value: true },
            ],
            pid: 1336, // invalid pid
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.INVALID_VALUE_IN_REQUEST,
          })

          await testRequestResponse({
            characteristics: [
              { aid, iid: iids.on, value: true },
            ],
            pid: 1337, // correct pid
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.SUCCESS,
            value: undefined,
          })

          await testRequestResponse({
            characteristics: [
              { aid, iid: iids.on, value: true },
            ],
            pid: 1337, // can't reuse pid
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.INVALID_VALUE_IN_REQUEST,
          })
        })
      }

      it('empty write', async () => {
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INVALID_VALUE_IN_REQUEST,
        })
      })

      it('identify Write', async () => {
        // PAIRED IDENTIFY
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.identify, value: true },
          ],
        }, {
          aid,
          iid: iids.identify,
          status: HAPStatus.SUCCESS,
          value: undefined,
        })

        const eventPromise: Promise<[boolean, IdentifyCallback]> = awaitEventOnce(accessory, AccessoryEventTypes.IDENTIFY)
        const response = testRequestResponse({
          characteristics: [
            { aid, iid: iids.identify, value: true },
          ],
        }, {
          aid,
          iid: iids.identify,
          status: HAPStatus.SUCCESS,
          value: undefined,
        })

        const eventResult = await eventPromise
        assert.deepEqual(eventResult[0], true)
        eventResult[1]()

        await response
      })

      it('an empty write is answered straight away', async () => {
        // @ts-expect-error: private access
        accessory.handleSetCharacteristics(connection, { characteristics: [] }, callback)

        // there is nothing to wait for, so this must not take the 9s timeout
        await Promise.race([
          callbackPromise,
          PromiseTimeout(500),
        ])
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [
          undefined,
          { characteristics: [] },
        ])))
      })

      it('identify Write with a plugin onSet handler calls it, identifies, and warns about nothing', async () => {
        const warnings: string[] = []
        accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, warning => warnings.push(warning.message))
        const onSet = mock.fn()
        accessory.getService(Service.AccessoryInformation)!.getCharacteristic(Characteristic.Identify).onSet(onSet)
        accessory.on(AccessoryEventTypes.IDENTIFY, (_paired: boolean, identified: IdentifyCallback) => identified())

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.identify, value: true },
          ],
        }, {
          aid,
          iid: iids.identify,
          status: HAPStatus.SUCCESS,
          value: undefined,
        })

        assert.equal(onSet.mock.callCount(), 1)
        assert.deepEqual(warnings, [])
      })

      it('identify Write answers with the status the identify listener reports', async () => {
        accessory.on(AccessoryEventTypes.IDENTIFY, (_paired: boolean, identified: IdentifyCallback) => {
          identified(new HapStatusError(HAPStatus.RESOURCE_BUSY))
        })

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.identify, value: true },
          ],
        }, {
          aid,
          iid: iids.identify,
          status: HAPStatus.RESOURCE_BUSY,
        })
      })

      it('identify is not handled through a public set listener', () => {
        const restored = Accessory.deserialize(Accessory.serialize(accessory))

        for (const target of [accessory, restored]) {
          const identify = target.getService(Service.AccessoryInformation)!.getCharacteristic(Characteristic.Identify)
          assert.equal(identify.listenerCount(CharacteristicEventTypes.SET), 0)
        }
      })

      it('identify Write of false is answered without identifying', async () => {
        const identify = mock.fn()
        accessory.on(AccessoryEventTypes.IDENTIFY, identify)

        // @ts-expect-error: private access
        accessory.handleSetCharacteristics(connection, {
          characteristics: [
            { aid, iid: iids.identify, value: false },
          ],
        }, callback)

        // without an answer the request would only complete after the 9s timeout
        await Promise.race([
          callbackPromise,
          PromiseTimeout(500),
        ])
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [
          undefined,
          {
            characteristics: [
              {
                aid,
                iid: iids.identify,
                status: HAPStatus.SUCCESS,
                value: undefined,
              },
            ],
          },
        ])))
        assert.equal(identify.mock.callCount(), 0)
      })
    })

    describe('handleResource', () => {
      let cameraController: CameraController

      beforeEach(() => {
        cameraController = new CameraController(createCameraControllerOptions())
        accessory.configureController(cameraController)
      })

      const testRequestResponse = async (partial: Partial<ResourceRequest> = {}, requestConnection = buildEmitterConnection()) => {
        // @ts-expect-error: private access
        accessory.handleResource({
          'resource-type': ResourceRequestType.IMAGE,
          'image-width': 200,
          'image-height': 200,
          ...partial,
        }, callback, requestConnection)

        await callbackPromise
      }

      it('unknown resource type', () => {
        // @ts-expect-error: private access
        accessory.handleResource({ 'resource-type': 'unknown' }, callback, buildEmitterConnection())

        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [
          {
            httpCode: HAPHTTPCode.NOT_FOUND,
            status: HAPStatus.RESOURCE_DOES_NOT_EXIST,
          },
        ])))
      })

      it('missing camera controller', () => {
        accessory.removeController(cameraController)

        // @ts-expect-error: private access
        accessory.handleResource({
          'resource-type': ResourceRequestType.IMAGE,
          'image-width': 200,
          'image-height': 200,
        }, callback, buildEmitterConnection())

        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [
          {
            httpCode: HAPHTTPCode.NOT_FOUND,
            status: HAPStatus.RESOURCE_DOES_NOT_EXIST,
          },
        ])))
      })

      it('retrieve image resource', async () => {
        await testRequestResponse()
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [undefined, MOCK_IMAGE])))

        await testRequestResponse({ aid: 1 })
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [undefined, MOCK_IMAGE])))
      })

      it('retrieve image resource on bridge', async () => {
        accessory.addBridgedAccessory(new Accessory('Bridged accessory', uuid.generate('bridged')))
        accessory._assignIDs(accessory._identifierCache!)

        await testRequestResponse()
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [undefined, MOCK_IMAGE])))

        await testRequestResponse({ aid: 1 })
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [undefined, MOCK_IMAGE])))
      })

      it('retrieve image resource on bridged accessory', async () => {
        accessory.removeController(cameraController)

        const bridged = new Accessory('Bridged accessory', uuid.generate('bridged'))
        bridged.configureController(cameraController)

        accessory.addBridgedAccessory(bridged)
        accessory._assignIDs(accessory._identifierCache!)
        assert.notEqual(bridged.aid, undefined)

        await testRequestResponse()
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [
          {
            httpCode: HAPHTTPCode.NOT_FOUND,
            status: HAPStatus.RESOURCE_DOES_NOT_EXIST,
          },
        ])))

        await testRequestResponse({ aid: 1 })
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [
          {
            httpCode: HAPHTTPCode.NOT_FOUND,
            status: HAPStatus.RESOURCE_DOES_NOT_EXIST,
          },
        ])))

        await testRequestResponse({ aid: bridged.aid! })
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [undefined, MOCK_IMAGE])))
      })

      it('properly forward erroneous conditions', async () => {
        cameraController.recordingManagement!.operatingModeService
          .getCharacteristic(Characteristic.HomeKitCameraActive)
          .value = false

        await testRequestResponse()
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [
          { httpCode: HAPHTTPCode.MULTI_STATUS, status: HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE },
        ])))
      })

      it('takes back the close listener and the max-listener slot a snapshot adds to a connection that stays open once it settles, answered and refused',
        async () => {
          const open = buildEmitterConnection()
          const held = (): number[] => [
            open.listenerCount(HAPConnectionEvent.CLOSED),
            open.getMaxListeners(),
          ]
          const before = held()
          const pending = testRequestResponse({}, open)

          assert.deepEqual(held(), [before[0] + 1, before[1] + 1])

          await pending

          assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [undefined, MOCK_IMAGE])))
          assert.deepEqual(held(), before)

          resetCallback()
          cameraController.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)

          const refused = testRequestResponse({}, open)

          assert.deepEqual(held(), [before[0] + 1, before[1] + 1])

          await refused

          assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [
            { httpCode: HAPHTTPCode.MULTI_STATUS, status: HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE },
          ])))
          assert.deepEqual(held(), before)
        })
    })

    describe('characteristic read/write characteristicWarning', () => {
      // @ts-expect-error: private access
      const originalWarning = Accessory.TIMEOUT_WARNING
      // @ts-expect-error: private access
      const originalTimeoutAfterWarning = Accessory.TIMEOUT_AFTER_WARNING

      let characteristicWarningHandler: Mock<(characteristic: Characteristic, type: CharacteristicWarningType, message: string) => void>

      const adjustTimeouts = (warning: number, timeout: number) => {
        // @ts-expect-error: private access
        Accessory.TIMEOUT_WARNING = warning
        // @ts-expect-error: private access
        Accessory.TIMEOUT_AFTER_WARNING = timeout
      }

      // The library's timers and each row's waits stand on one clock, which runs every timer that is due ahead of a row's checks however busy the machine is. The
      // limit of a wait for the handler's event stands on that clock too and never comes, which is why each row states one of its own.
      beforeEach(() => {
        fakeTime.install({
          fake: ['setTimeout'],
        })
        characteristicWarningHandler = mock.fn()
        // @ts-expect-error: private access
        accessory.sendCharacteristicWarning = characteristicWarningHandler
      })

      afterEach(() => {
        fakeTime.uninstall()
        adjustTimeouts(originalWarning, originalTimeoutAfterWarning)
      })

      // Whether the handler was told of a warning of the type given about the characteristic, whatever its message says.
      const warnedOf = (type: CharacteristicWarningType): boolean => callArguments(characteristicWarningHandler)
        .some(given => isDeepStrictEqual(given, [onCharacteristic, type, given[2]]) && given[2] !== undefined && given[2] !== null)

      it('slow read notification', { timeout: 5000 }, async () => {
        adjustTimeouts(60, 10000)

        const getEvent: Promise<[CharacteristicGetCallback]> = awaitEventOnce(onCharacteristic, CharacteristicEventTypes.GET)

        // @ts-expect-error: private access
        accessory.handleGetCharacteristics(connection, {
          ids: [
            { aid, iid: iids.on },
          ],
          includeMeta: false,
          includeEvent: false,
          includeType: false,
          includePerms: false,
        }, callback)

        await fakeTime.advanceAsync(2)
        assert.equal(callback.mock.callCount(), 0)

        await fakeTime.advanceAsync(70)
        assert.ok(warnedOf(CharacteristicWarningType.SLOW_READ))

        const eventResult = await getEvent
        eventResult[0](undefined, true)

        await callbackPromise
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [
          undefined,
          {
            characteristics: [
              {
                aid,
                iid: iids.on,
                value: 1,
              },
            ],
          },
        ])))
      })

      it('timeout read notification', { timeout: 5000 }, async () => {
        adjustTimeouts(10, 50)

        const getEvent: Promise<[CharacteristicGetCallback]> = awaitEventOnce(onCharacteristic, CharacteristicEventTypes.GET)

        // @ts-expect-error: private access
        accessory.handleGetCharacteristics(connection, {
          ids: [
            { aid, iid: iids.on },
          ],
          includeMeta: false,
          includeEvent: false,
          includeType: false,
          includePerms: false,
        }, callback)

        await fakeTime.advanceAsync(2)
        assert.equal(callback.mock.callCount(), 0)

        await fakeTime.advanceAsync(70)
        assert.ok(warnedOf(CharacteristicWarningType.SLOW_READ))
        assert.ok(warnedOf(CharacteristicWarningType.TIMEOUT_READ))

        const eventResult = await getEvent
        eventResult[0](undefined, true)

        await callbackPromise
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [
          undefined,
          {
            characteristics: [
              {
                aid,
                iid: iids.on,
                status: HAPStatus.OPERATION_TIMED_OUT,
              },
            ],
          },
        ])))
      })

      it('should send no second response where a handler answers after its read timed out', { timeout: 5000 }, async () => {
        adjustTimeouts(10, 50)

        const getEvent: Promise<[CharacteristicGetCallback]> = awaitEventOnce(onCharacteristic, CharacteristicEventTypes.GET)
        const respond = mock.fn()

        // @ts-expect-error: private access
        accessory.handleGetCharacteristics(connection, {
          ids: [
            { aid, iid: iids.on },
          ],
          includeMeta: false,
          includeEvent: false,
          includeType: false,
          includePerms: false,
        }, respond)

        // The clock runs past the warning to the moment the read is answered as timed out.
        await fakeTime.advanceAsync(60)

        const timedOut = [
          [
            undefined,
            {
              characteristics: [
                {
                  aid,
                  iid: iids.on,
                  status: HAPStatus.OPERATION_TIMED_OUT,
                },
              ],
            },
          ],
        ]

        assert.deepEqual(callArguments(respond), timedOut)

        const [answer] = await getEvent

        answer(undefined, true)
        await settle()

        // The late answer is neither sent nor added to the response the read was already given.
        assert.deepEqual(callArguments(respond), timedOut)
      })

      it('slow write notification', { timeout: 5000 }, async () => {
        adjustTimeouts(60, 10000)

        const setEvent: Promise<[CharacteristicValue, CharacteristicSetCallback]> = awaitEventOnce(onCharacteristic, CharacteristicEventTypes.SET)

        // @ts-expect-error: private access
        accessory.handleSetCharacteristics(connection, {
          characteristics: [
            { aid, iid: iids.on, value: true },
          ],
        }, callback)

        await fakeTime.advanceAsync(2)
        assert.equal(callback.mock.callCount(), 0)

        await fakeTime.advanceAsync(70)
        assert.ok(warnedOf(CharacteristicWarningType.SLOW_WRITE))

        const eventResult = await setEvent
        assert.equal(eventResult[0], true)
        eventResult[1]()

        await callbackPromise
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [
          undefined,
          {
            characteristics: [
              {
                aid,
                iid: iids.on,
                status: HAPStatus.SUCCESS,
                value: undefined,
              },
            ],
          },
        ])))
      })

      it('timeout write notification', { timeout: 5000 }, async () => {
        adjustTimeouts(10, 50)

        const setEvent: Promise<[CharacteristicValue, CharacteristicSetCallback]> = awaitEventOnce(onCharacteristic, CharacteristicEventTypes.SET)

        // @ts-expect-error: private access
        accessory.handleSetCharacteristics(connection, {
          characteristics: [
            { aid, iid: iids.on, value: true },
          ],
        }, callback)

        await fakeTime.advanceAsync(2)
        assert.equal(callback.mock.callCount(), 0)

        await fakeTime.advanceAsync(70)
        assert.ok(warnedOf(CharacteristicWarningType.SLOW_WRITE))
        assert.ok(warnedOf(CharacteristicWarningType.TIMEOUT_WRITE))

        const eventResult = await setEvent
        assert.equal(eventResult[0], true)
        eventResult[1]()

        await callbackPromise
        assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [
          undefined,
          {
            characteristics: [
              {
                aid,
                iid: iids.on,
                status: HAPStatus.OPERATION_TIMED_OUT,
              },
            ],
          },
        ])))
      })
    })
  })

  /* Publishes the accessory with a camera over a record that pairs each client given with its permission, the record the accessory loads in place of a
   * stored one, and connects each client and pair-verifies it, as a hub's connection to a paired camera stands. A bridge given holds the accessory bridged
   * and publishes in its place, over the same record.
   */
  async function pairedCameraClients(
    camera: CameraController,
    pairings: readonly { permission: PermissionTypes, username: string }[],
    bridge?: Bridge,
  ): Promise<HAPHTTPClient[]> {
    const clients = pairings.map(({ permission, username }) => {
      const keyPair = generateEd25519KeyPair()

      return {
        info: {
          privateKey: Buffer.from(keyPair.secretKey),
          publicKey: Buffer.from(keyPair.publicKey),
          username,
        },
        permission,
      }
    })
    const paired = AccessoryInfo.create(serverUsername)

    // @ts-expect-error: private access
    paired.setupID = Accessory._generateSetupID()
    paired.displayName = 'Camera'
    paired.category = Categories.IP_CAMERA
    paired.pincode = '031-45-154'
    paired.save = saveMock
    for (const { info, permission } of clients) {
      paired.addPairedClient(info.username, info.publicKey, permission)
    }
    const load = mock.method(AccessoryInfo, 'load', () => paired)
    afterRow(() => {
      load.mock.restore()
    })
    accessory.configureController(camera)
    bridge?.addBridgedAccessory(accessory)

    const port = await publishOnLoopback(bridge ?? accessory, {
      advertiser: MDNSAdvertiser.BONJOUR,
      category: bridge ? Categories.BRIDGE : Categories.IP_CAMERA,
      pincode: paired.pincode,
      port: 0,
      username: serverUsername,
    })

    return Promise.all(clients.map(async ({ info }) => {
      const client = new HAPHTTPClient('127.0.0.1', port)

      await client.connect()
      client.enableEncryption(await new PairVerifyClient(client).sendPairVerify({
        publicKey: Buffer.from(paired.signPk),
        username: serverUsername,
      }, info))

      return client
    }))
  }

  // Publishes the accessory with a camera over a record that pairs one client as an admin, and connects that client and pair-verifies it.
  async function pairedCameraClient(camera: CameraController, clientUsername: string): Promise<HAPHTTPClient> {
    const [client] = await pairedCameraClients(camera, [
      { permission: PermissionTypes.ADMIN, username: clientUsername },
    ])

    return client
  }

  describe('the attribute database over paired connections', () => {
    const adminUsername = 'CA:FE:00:00:00:07'
    const userUsername = 'CA:FE:00:00:00:08'

    for (const topology of ['alone', 'bridged'] as const) {
      it('answers the publishing point, the client certificate and Target Control List in /accessories to an admin pairing '
        + 'alone, a user pairing\'s fetch answered empty without their read handlers inside five seconds of another fetch and past them, and refuses a user '
        + `pairing's read of them, the camera ${topology}`, async () => {
        // A bridged camera is served by its bridge, whose pairing record decides who reads and whose clock times the stored values.
        const bridge = (topology === 'bridged')
          ? new Bridge('Test Bridge', uuid.generate('HAP-NODEJS-TEST-PAIRED-BRIDGE'))
          : undefined
        const published = bridge ?? accessory

        if (bridge) {
          afterRow(async () => {
            await bridge.unpublish()
            await bridge.destroy()
          })
        }

        const day = 24 * 60 * 60 * 1000
        const authority = new CertificateAuthority()
        const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })

        // The record a hub's provisioning left the camera, which its read handlers answer the publishing point and the certificate from.
        await RecordingProvisioning.save(serverUsername, accessory.UUID, {
          cameraKey: {
            key: Buffer.alloc(32, 0x5A),
            keyNumber: 7n,
          },
          clipMark: 9n,
          credential: {
            ca: authority.certificate,
            certificate: authority.issue(publicKey, new Date(Date.now() - day), new Date(Date.now() + 60 * day)),
            privateKey,
          },
          publishingPoint: {
            serverCACertificates: [
              {
                certificate: Buffer.from('3082a1', 'hex'),
              },
            ],
            url: 'https://ingest.example/v1/token/',
          },
          sequenceMark: 5n,
        })

        // Target Control List is read by an admin alone and holds its value, which is why the stored values a fetch inside five seconds is served carry it.
        const targetList = accessory.addService(Service.TargetControlManagement).getCharacteristic(Characteristic.TargetControlList)

        targetList.updateValue('AQEB')

        const [admin, user] = await pairedCameraClients(new CameraController(bufferCamera().options), [
          { permission: PermissionTypes.ADMIN, username: adminUsername },
          { permission: PermissionTypes.USER, username: userUsername },
        ], bridge)
        const point = accessory.getService(Service.CameraBufferManagement)!.getCharacteristic(Characteristic.CameraRecordingPublishingPoint)
        const certificate = accessory.getService(Service.CameraClientCertificateManagement)!.getCharacteristic(Characteristic.CameraClientCertificate)
        const handlerReads = [point, certificate, targetList].map(characteristic => mock.method(characteristic, 'handleGetRequest'))
        const ids = [point, certificate, targetList].map(({ iid }) => ({ aid: accessory.aid!, iid: iid! }))
        const fetched = async (client: HAPHTTPClient): Promise<unknown[]> => {
          const { accessories } = await client.sendAccessoriesRequest()
          const characteristics = accessories.find(({ aid }) => aid === accessory.aid)!.services.flatMap(({ characteristics }) => characteristics)

          return ids.map(({ iid }) => characteristics.find(characteristic => characteristic.iid === iid)!.value)
        }

        // The admin's fetch contacts the read handlers, and the user's fetch inside five seconds of it is served the stored values.
        const adminFirst = await fetched(admin)
        const userInside = await fetched(user)

        // Five seconds on, as the accessory reads them, the user's fetch would contact the read handlers, and the admin's fetch inside five seconds of it is
        // served the stored values, a transient characteristic's being its default and Target Control List's its value.
        // @ts-expect-error: private access
        published.lastAccessoriesRequest -= 5001

        const userPast = await fetched(user)
        const adminInside = await fetched(admin)

        assert.equal(adminFirst.every(value => (typeof value === 'string') && (value.length > 0)), true)
        assert.equal(adminFirst[2], 'AQEB')
        for (const values of [userInside, userPast]) {
          assert.deepEqual(values, ['', '', ''])
        }
        assert.deepEqual(adminInside, ['', '', 'AQEB'])
        assert.deepEqual(handlerReads.map(read => read.mock.callCount()), [1, 1, 1])

        const userRead = await user.sendCharacteristicRead(ids)
        const adminRead = await admin.sendCharacteristicRead(ids)

        assert.deepEqual(userRead.body.characteristics.map(({ status }) => status), ids.map(() => HAPStatus.INSUFFICIENT_PRIVILEGES))
        // A read answers its characteristics in the order their reads settle, which is why each is looked for whatever its place.
        assert.equal(adminRead.body.characteristics.length, ids.length)
        assert.ok(ids.every(({ aid, iid }, index) => adminRead.body.characteristics
          .some(read => isDeepStrictEqual(read, { aid, iid, value: adminFirst[index] }))))

        admin.destroy()
        user.destroy()
      })
    }
  })

  describe('a snapshot over a paired connection', () => {
    const clientUsername = 'CA:FE:00:00:00:05'

    it('aborts the signal of a pending snapshot of a camera with the block as the connection its resource request arrived on is destroyed', async () => {
      const snapshot = snapshotFunction()

      snapshot.mock.mockImplementation(async () => await deferred<Buffer>().promise)

      const client = await pairedCameraClient(new CameraController(capabilitiesCameraOptions({
        snapshot,
        streaming: idleStreaming(),
        videoSensors: [FIRST_VIDEO_SENSOR],
      })), clientUsername)

      // The request is never answered, since its asker is gone. The row waits on the function's signal and not on the request.
      void client.sendResourceRequest({
        'image-height': 360,
        'image-width': 640,
        'resource-type': ResourceRequestType.IMAGE,
      }).catch(() => undefined)

      await until(() => snapshot.mock.callCount() === 1)

      const [[, signal]] = callArguments(snapshot)

      assert.equal(signal.aborted, false)

      client.destroy()
      await until(() => signal.aborted)

      assert.equal(signal.aborted, true)
    })
  })

  describe('a data stream session over a paired connection', () => {
    const clientUsername = 'CA:FE:00:00:00:06'

    // The data stream server's own handles, which the server keeps to itself.
    interface DataStreamServerHandles {
      readonly connections: readonly unknown[]
      readonly preparedSessions: readonly unknown[]
      readonly tcpServer?: Server
    }

    it('closes the data stream server a prepared session started once an unpublish closes the session\'s HAP connection', async () => {
      // The servers, sockets and referenced timers the process holds before the row pairs: once the row's handles are gone, nothing it opened holds the
      // process. The worker holds handles of its own and of earlier rows, which is why each count is read against its reading here.
      const kinds = ['TCPServerWrap', 'TCPSocketWrap', 'Timeout']
      const handles = (): number[] => kinds.map(kind => process.getActiveResourcesInfo().filter(resource => resource === kind).length)
      const before = handles()
      const camera = new CameraController(createCameraControllerOptions())
      const client = await pairedCameraClient(camera, clientUsername)
      const management = camera.recordingManagement!.dataStreamManagement
      const server = (management as unknown as { dataStreamServer: DataStreamServerHandles }).dataStreamServer
      const setup = management.getService().getCharacteristic(Characteristic.SetupDataStreamTransport)

      // The hub's Setup Data Stream Transport write prepares a session, which starts the server's TCP server and is answered once it listens.
      const salt = crypto.randomBytes(32)
      const written = await client.sendCharacteristicWrite({
        characteristics: [
          {
            aid: accessory.aid!,
            iid: setup.iid!,
            r: true,
            value: setupWrite({ salt }),
          },
        ],
      })
      const tcpServer = server.tcpServer!

      assert.equal(written.body!.characteristics[0].status, HAPStatus.SUCCESS)
      assert.equal(server.preparedSessions.length, 1)
      assert.equal(tcpServer.listening, true)

      await accessory.unpublish()
      await client.waitForClose()
      await until(() => !tcpServer.listening)

      assert.deepEqual(server.preparedSessions, [])
      assert.deepEqual(server.connections, [])
      assert.equal(server.tcpServer, undefined)
      await until(() => handles().every((count, index) => count <= before[index]))
    })
  })

  describe('characteristicWarning', () => {
    let consoleWarnSpy: AnyMock

    beforeEach(() => {
      // Mock console.warn before each test that needs it
      consoleWarnSpy = mock.method(console, 'warn', () => {})
    })

    afterEach(() => {
      // Restore console.warn after each test
      consoleWarnSpy.mock.restore()
    })

    it('emit characteristic warning', () => {
      accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, callback)

      const service = accessory.addService(Service.Lightbulb, 'Light')
      const on = service.getCharacteristic(Characteristic.On)

      on.updateValue({})
      assert.equal(callback.mock.callCount(), 1)
    })

    it('forward characteristic on bridged accessory', () => {
      const bridge = new Bridge('Test bridge', uuid.generate('bridge test'))

      bridge.addBridgedAccessory(accessory)

      bridge.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, callback)
      accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, callback)

      const service = accessory.addService(Service.Lightbulb, 'Light')
      const on = service.getCharacteristic(Characteristic.On)

      on.updateValue({})
      assert.equal(callback.mock.callCount(), 2)
    })

    it('should run without characteristic warning handler', () => {
      const service = accessory.addService(Service.Lightbulb, 'Light')
      const on = service.getCharacteristic(Characteristic.On)

      assert.doesNotThrow(() => on.updateValue({}))
    })
  })

  describe('a hub\'s write the library cannot read', () => {
    const HOUR = 60 * 60 * 1000
    // A password setting cut short: its required flag's type and declared length, and no value after them.
    const CUT_SHORT = Buffer.from([0x02, 0x01]).toString('base64')
    let warn: AnyMock

    beforeEach(() => {
      warn = mock.method(console, 'warn', () => {})
    })

    afterEach(() => {
      warn.mock.restore()
      fakeTime.uninstall()
    })

    // A television of the name given, its access control's password setting on.
    function television(name: string): { accessory: Accessory, password: Characteristic } {
      const television = new Accessory(name, uuid.generate(`unreadable write ${name}`))
      const management = new AccessControlManagement(true)

      television.addService(management.getService())

      return {
        accessory: television,
        password: management.getService().getCharacteristic(Characteristic.PasswordSetting),
      }
    }

    it('prints nothing for a write the plugin\'s own handler refuses as an invalid value, answering that status', async () => {
      const on = accessory.addService(Service.Switch, 'Switch').getCharacteristic(Characteristic.On)

      on.onSet(() => {
        throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST)
      })

      assert.equal(await hubWrite(accessory, on, true), HAPStatus.INVALID_VALUE_IN_REQUEST)
      assert.equal(warn.mock.callCount(), 0)
    })

    it('warns of a characteristic\'s unreadable writes at the first, and after it only once an hour has passed, counting every such write since', async () => {
      fakeTime.install({
        fake: ['Date'],
      })

      const { accessory: watched, password } = television('Television')
      const start = Date.now()
      const sentence = unreadableWriteSentence('Television', password.displayName)

      // At the first refusal, a millisecond on, a millisecond before the hour, at the hour, and with the clock set back to an hour before the first.
      for (const at of [0, 1, HOUR - 1, HOUR, -HOUR]) {
        fakeTime.setWall(start + at)

        assert.equal(await hubWrite(watched, password, CUT_SHORT), HAPStatus.INVALID_VALUE_IN_REQUEST)
      }

      assert.deepEqual(callArguments(warn), [
        [sentence],
        [`${sentence} HAP-NodeJS has refused 3 such writes since the last warning.`],
        [`${sentence} HAP-NodeJS has refused 1 such write since the last warning.`],
      ])
    })

    it('warns at once of each characteristic\'s first unreadable write, counting each characteristic apart', async () => {
      const bridge = new Bridge('Bridge', uuid.generate('unreadable write two televisions'))
      const first = television('Television')
      const second = television('Second Television')

      bridge.addBridgedAccessories([first.accessory, second.accessory])

      for (const { password } of [first, second, first]) {
        assert.equal(await hubWrite(bridge, password, CUT_SHORT), HAPStatus.INVALID_VALUE_IN_REQUEST)
      }

      assert.deepEqual(callArguments(warn), [
        [
          unreadableWriteSentence('Television', first.password.displayName),
        ],
        [
          unreadableWriteSentence('Second Television', second.password.displayName),
        ],
      ])
    })

    it('names the bridged accessory an unreadable write of its password setting names, written through its bridge, and not the bridge', async () => {
      const bridge = new Bridge('Bridge', uuid.generate('unreadable write bridge'))
      const { accessory: bridged, password } = television('Television')

      bridge.addBridgedAccessory(bridged)

      assert.equal(await hubWrite(bridge, password, CUT_SHORT), HAPStatus.INVALID_VALUE_IN_REQUEST)
      assert.deepEqual(callArguments(warn), [
        [
          unreadableWriteSentence('Television', password.displayName),
        ],
      ])
    })
  })

  describe('serialize', () => {
    it('serialize accessory', () => {
      accessory.category = Categories.LIGHTBULB

      const lightService = new Service.Lightbulb('TestLight', 'subtype')
      const switchService = new Service.Switch('TestSwitch', 'subtype')
      lightService.addLinkedService(switchService)

      accessory.addService(lightService)
      accessory.addService(switchService)

      const json = Accessory.serialize(accessory)
      assert.deepEqual(json.displayName, accessory.displayName)
      assert.deepEqual(json.UUID, accessory.UUID)
      assert.deepEqual(json.category, Categories.LIGHTBULB)

      assert.notEqual(json.services, undefined)
      assert.deepEqual(json.services.length, 3) // 2 above + accessory information service
      assert.notEqual(json.linkedServices, undefined)
      assert.deepEqual(Object.keys(json.linkedServices!), [`${lightService.UUID}subtype`])
      assert.deepEqual(Object.values(json.linkedServices!), [
        [`${switchService.UUID}subtype`],
      ])
    })
  })

  describe('deserialize', () => {
    let consoleWarnSpy: AnyMock

    beforeEach(() => {
      // Mock console.warn before each test that needs it
      consoleWarnSpy = mock.method(console, 'warn', () => {})
    })

    afterEach(() => {
      // Restore console.warn after each test
      consoleWarnSpy.mock.restore()
    })

    it('deserialize legacy json from homebridge', () => {
      const json = JSON.parse('{"plugin":"homebridge-samplePlatform","platform":"SamplePlatform",'
        + '"displayName":"2020-01-17T18:45:41.049Z","UUID":"dc3951d8-662e-46f7-b6fe-d1b5b5e1a995","category":1,'
        + '"context":{},"linkedServices":{"0000003E-0000-1000-8000-0026BB765291":[],"00000043-0000-1000-8000-0026BB765291":[]},'
        + '"services":[{"UUID":"0000003E-0000-1000-8000-0026BB765291","characteristics":['
        + '{"displayName":"Identify","UUID":"00000014-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"bool","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pw"]},'
        + '"value":false,"eventOnlyCharacteristic":false},{"displayName":"Manufacturer","UUID":"00000020-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"Default-Manufacturer","eventOnlyCharacteristic":false},{"displayName":"Model",'
        + '"UUID":"00000021-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr"]},"value":"Default-Model","eventOnlyCharacteristic":false},'
        + '{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,'
        + '"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},"value":"2020-01-17T18:45:41.049Z",'
        + '"eventOnlyCharacteristic":false},{"displayName":"Serial Number","UUID":"00000030-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"Default-SerialNumber","eventOnlyCharacteristic":false},{"displayName":"Firmware Revision",'
        + '"UUID":"00000052-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr"]},"value":"","eventOnlyCharacteristic":false},'
        + '{"displayName":"Product Data","UUID":"00000220-0000-1000-8000-0026BB765291","props":{"format":"data",'
        + '"unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},"value":null,'
        + '"eventOnlyCharacteristic":false}]},{"displayName":"Test Light","UUID":"00000043-0000-1000-8000-0026BB765291",'
        + '"characteristics":[{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"Test Light","eventOnlyCharacteristic":false},{"displayName":"On",'
        + '"UUID":"00000025-0000-1000-8000-0026BB765291","props":{"format":"bool","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr","pw","ev"]},"value":false,"eventOnlyCharacteristic":false}]}]}')

      const accessory = Accessory.deserialize(json)

      assert.deepEqual(accessory.displayName, json.displayName)
      assert.deepEqual(accessory.UUID, json.UUID)
      assert.deepEqual(accessory.category, json.category)

      assert.notEqual(accessory.services, undefined)
      assert.deepEqual(accessory.services.length, 2)
    })

    it('a restored accessory keeps a single primary service', () => {
      const accessory = new Accessory('Primary', uuid.generate('deserialize-primary'))
      accessory.addService(Service.Switch, 'Alpha', 'a').setPrimaryService()
      accessory.addService(Service.Switch, 'Beta', 'b')

      const restored = Accessory.deserialize(Accessory.serialize(accessory))
      const alpha = restored.getServiceById(Service.Switch, 'a')!
      const beta = restored.getServiceById(Service.Switch, 'b')!
      // @ts-expect-error: private access
      assert.equal(restored.primaryService, alpha)

      beta.setPrimaryService()
      assert.ok(!alpha.isPrimaryService)
      assert.ok(beta.isPrimaryService)
    })

    it('a restored accessory with two primary services keeps only the first', () => {
      const accessory = new Accessory('Primary', uuid.generate('deserialize-two-primaries'))
      accessory.addService(Service.Switch, 'Alpha', 'a')
      accessory.addService(Service.Switch, 'Beta', 'b')
      const json = Accessory.serialize(accessory)
      for (const service of json.services.filter(service => service.subtype)) {
        service.primaryService = true
      }

      const restored = Accessory.deserialize(json)
      assert.deepEqual(restored.services.filter(service => service.isPrimaryService), [
        restored.getServiceById(Service.Switch, 'a'),
      ])
    })

    it('deserialize complete json', () => {
      // json for a light accessory
      const json = JSON.parse('{"displayName":"TestAccessory","UUID":"0beec7b5-ea3f-40fd-bc95-d0dd47f3c5bc",'
        + '"category":5,"services":[{"UUID":"0000003E-0000-1000-8000-0026BB765291","hiddenService":false,'
        + '"primaryService":false,"characteristics":[{"displayName":"Identify","UUID":"00000014-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"bool","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pw"]},'
        + '"value":false,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Manufacturer","UUID":"00000020-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"Default-Manufacturer","accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Model","UUID":"00000021-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"Default-Model","accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"TestAccessory","accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Serial Number","UUID":"00000030-0000-1000-8000-0026BB765291","props":{"format":"string",'
        + '"unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},"value":"Default-SerialNumber",'
        + '"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},{"displayName":"Firmware Revision",'
        + '"UUID":"00000052-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr"]},"value":"1.0","accessRestrictedToAdmins":[],'
        + '"eventOnlyCharacteristic":false},{"displayName":"Product Data",'
        + '"UUID":"00000220-0000-1000-8000-0026BB765291","props":{"format":"data","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr"]},"value":null,"accessRestrictedToAdmins":[],'
        + '"eventOnlyCharacteristic":false}],"optionalCharacteristics":[{"displayName":"Hardware Revision",'
        + '"UUID":"00000053-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr"]},"value":"","accessRestrictedToAdmins":[],'
        + '"eventOnlyCharacteristic":false},{"displayName":"Accessory Flags","UUID":"000000A6-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"uint32","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr","ev"]},'
        + '"value":0,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false}]},'
        + '{"displayName":"TestLight","UUID":"00000043-0000-1000-8000-0026BB765291",'
        + '"subtype":"subtype","hiddenService":false,"primaryService":false,'
        + '"characteristics":[{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"TestLight","accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"On","UUID":"00000025-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"bool","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr","pw","ev"]},'
        + '"value":false,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false}],'
        + '"optionalCharacteristics":[{"displayName":"Brightness","UUID":"00000008-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"int","unit":"percentage","minValue":0,"maxValue":100,"minStep":1,'
        + '"perms":["pr","pw","ev"]},"value":0,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Hue","UUID":"00000013-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"float","unit":"arcdegrees","minValue":0,"maxValue":360,"minStep":1,"perms":["pr","pw","ev"]},'
        + '"value":0,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Saturation","UUID":"0000002F-0000-1000-8000-0026BB765291","props":{"format":"float",'
        + '"unit":"percentage","minValue":0,"maxValue":100,"minStep":1,"perms":["pr","pw","ev"]},"value":0,'
        + '"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},{"displayName":"Name",'
        + '"UUID":"00000023-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,'
        + '"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},"value":"",'
        + '"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Color Temperature","UUID":"000000CE-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"uint32","unit":null,"minValue":140,"maxValue":500,"minStep":1,"perms":["pr","pw","ev"]},'
        + '"value":140,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false}]},'
        + '{"displayName":"TestSwitch","UUID":"00000049-0000-1000-8000-0026BB765291","subtype":"subtype",'
        + '"hiddenService":false,"primaryService":false,"characteristics":[{"displayName":"Name",'
        + '"UUID":"00000023-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr"]},"value":"TestSwitch","accessRestrictedToAdmins":[],'
        + '"eventOnlyCharacteristic":false},{"displayName":"On","UUID":"00000025-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"bool","unit":null,"minValue":null,"maxValue":null,"minStep":null,'
        + '"perms":["pr","pw","ev"]},"value":false,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false}],'
        + '"optionalCharacteristics":[{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"","accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false}]}],'
        + '"linkedServices":{"00000043-0000-1000-8000-0026BB765291subtype":["00000049-0000-1000-8000-0026BB765291subtype"]}}')

      const accessory = Accessory.deserialize(json)

      assert.deepEqual(accessory.displayName, json.displayName)
      assert.deepEqual(accessory.UUID, json.UUID)
      assert.deepEqual(accessory.category, json.category)

      assert.notEqual(accessory.services, undefined)
      assert.deepEqual(accessory.services.length, 3)
      assert.notEqual(accessory.getService(Service.Lightbulb), undefined)
      assert.deepEqual(accessory.getService(Service.Lightbulb)!.linkedServices.length, 1)
      assert.deepEqual(accessory.getService(Service.Lightbulb)!.linkedServices[0].UUID, Service.Switch.UUID)
    })
  })

  describe('parseBindOption', () => {
    const basePublishInfo: PublishInfo = {
      username: serverUsername,
      pincode: '000-00-000',
      category: Categories.SWITCH,
    }

    const callParseBindOption = (bind: (InterfaceName | IPAddress) | (InterfaceName | IPAddress)[]): {
      advertiserAddress?: string[]
      serviceRestrictedAddress?: string[]
      serviceDisableIpv6?: boolean
      serverAddress?: string
    } => {
      const info: PublishInfo = {
        ...basePublishInfo,
        bind,
      }

      // @ts-expect-error: private access
      return Accessory.parseBindOption(info)
    }

    it('parse unspecified ipv6 address', () => {
      assert.deepEqual(callParseBindOption('::'), {
        serverAddress: '::',
        advertiserAddress: undefined,
        serviceRestrictedAddress: undefined,
        serviceDisableIpv6: undefined,
      })
    })

    it('parse unspecified ipv4 address', () => {
      assert.deepEqual(callParseBindOption('0.0.0.0'), {
        serverAddress: '0.0.0.0',
        advertiserAddress: undefined,
        serviceRestrictedAddress: undefined,
        serviceDisableIpv6: true,
      })
    })

    it('parse interface names', () => {
      assert.deepEqual(callParseBindOption(['en0', 'lo0']), {
        serverAddress: '::',
        advertiserAddress: ['en0', 'lo0'],
        serviceRestrictedAddress: ['en0', 'lo0'],
        serviceDisableIpv6: undefined,
      })
    })

    it('parse interface names with explicit ipv6 support', () => {
      assert.deepEqual(callParseBindOption(['en0', 'lo0', '::']), {
        serverAddress: '::',
        advertiserAddress: ['en0', 'lo0'],
        serviceRestrictedAddress: ['en0', 'lo0'],
        serviceDisableIpv6: undefined,
      })
    })

    it('parse interface names ipv4 only', () => {
      assert.deepEqual(callParseBindOption(['en0', 'lo0', '0.0.0.0']), {
        serverAddress: '0.0.0.0',
        advertiserAddress: ['en0', 'lo0'],
        serviceRestrictedAddress: ['en0', 'lo0'],
        serviceDisableIpv6: true,
      })
    })

    it('parse ipv4 address', () => {
      assert.deepEqual(callParseBindOption('169.254.104.90'), {
        serverAddress: '0.0.0.0',
        advertiserAddress: ['169.254.104.90'],
        serviceRestrictedAddress: ['169.254.104.90'],
        serviceDisableIpv6: undefined,
      })

      assert.deepEqual(callParseBindOption(['169.254.104.90', '192.168.1.4']), {
        serverAddress: '0.0.0.0',
        advertiserAddress: ['169.254.104.90', '192.168.1.4'],
        serviceRestrictedAddress: ['169.254.104.90', '192.168.1.4'],
        serviceDisableIpv6: undefined,
      })
    })

    it('parse ipv6 address', () => {
      assert.deepEqual(callParseBindOption('2001:db8::'), {
        serverAddress: '::',
        advertiserAddress: ['2001:db8::'],
        serviceRestrictedAddress: ['2001:db8::'],
        serviceDisableIpv6: undefined,
      })

      assert.deepEqual(callParseBindOption(['2001:db8::', '2001:db8::1']), {
        serverAddress: '::',
        advertiserAddress: ['2001:db8::', '2001:db8::1'],
        serviceRestrictedAddress: ['2001:db8::', '2001:db8::1'],
        serviceDisableIpv6: undefined,
      })
    })
  })
})

class TestController implements Controller {
  controllerId(): ControllerIdentifier {
    return 'test-id'
  }

  constructServices(): ControllerServiceMap {
    const lightService = new Service.Lightbulb('', '')
    const switchService = new Service.Switch('', '')

    return {
      light: lightService,
      switch: switchService,
    }
  }

  initWithServices(serviceMap: ControllerServiceMap): void | ControllerServiceMap {
    // serviceMap will be altered here to test update procedure
    delete serviceMap.switch
    serviceMap.light = new Service.LightSensor('', '')
    serviceMap.outlet = new Service.Outlet('', '')

    return serviceMap
  }

  configureServices(): void {
    // do nothing
  }

  handleControllerRemoved(): void {
    // do nothing
  }
}

/**
 * Drops on restore the light sensor its light links to, and its switch, as a controller of a plugin's own may drop a service it built.
 */
class LinkedDropController implements Controller {
  controllerId(): ControllerIdentifier {
    return 'linked-drop-id'
  }

  constructServices(): ControllerServiceMap {
    const lightService = new Service.Lightbulb('', '')
    const sensorService = new Service.LightSensor('', '')
    lightService.addLinkedService(sensorService)

    return {
      light: lightService,
      sensor: sensorService,
      switch: new Service.Switch('', ''),
    }
  }

  initWithServices(serviceMap: ControllerServiceMap): void | ControllerServiceMap {
    delete serviceMap.sensor
    delete serviceMap.switch

    return serviceMap
  }

  configureServices(): void {
    // do nothing
  }

  handleControllerRemoved(): void {
    // do nothing
  }
}

// A serializable controller with no services, whose factory reset writes its id into the log it is given, and throws once written where it is made to.
class LoggedController implements SerializableController {
  private readonly id: string
  private readonly log: string[]
  private readonly throws: boolean

  constructor(id: string, log: string[], throws = false) {
    this.id = id
    this.log = log
    this.throws = throws
  }

  controllerId(): ControllerIdentifier {
    return this.id
  }

  constructServices(): ControllerServiceMap {
    return {}
  }

  initWithServices(): void | ControllerServiceMap {
    return undefined
  }

  configureServices(): void {
    // nothing to configure
  }

  handleControllerRemoved(): void {
    // nothing to clean up
  }

  handleFactoryReset(): void {
    this.log.push(`reset ${this.id}`)

    if (this.throws) {
      throw new Error('The plugin failed to take the reset.')
    }
  }

  serialize(): undefined {
    return undefined
  }

  deserialize(): void {
    // nothing to restore
  }

  setupStateChangeDelegate(): void {
    // nothing to report
  }
}
