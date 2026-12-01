import type { ControllerIdentifier, ControllerServiceMap, SerializableController, StateChangeDelegate } from '../controller/index.js'

import { describe, expect, it, vi } from 'vitest'

import { storedText } from '../../test-utils/storeFixtures.js'
import { Accessory } from '../Accessory.js'
import { Bridge } from '../Bridge.js'
import { Characteristic } from '../Characteristic.js'
import { AdaptiveLightingController } from '../controller/AdaptiveLightingController.js'
import { Service } from '../Service.js'
import * as uuid from '../util/uuid.js'
import { AccessoryInfo } from './AccessoryInfo.js'
import { ControllerStorage } from './ControllerStorage.js'
import { HAPStorage } from './HAPStorage.js'

interface State {
  first?: string
  second?: string
}

// restores its state in two steps and reports a state change in between, like a controller whose
// characteristic updates during deserialize trigger its own change listeners
class SteppedController implements SerializableController<ControllerServiceMap, State> {
  state: State = {}
  protected stateChangeDelegate?: StateChangeDelegate

  controllerId(): ControllerIdentifier {
    return 'stepped'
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

  serialize(): State | undefined {
    return { ...this.state }
  }

  deserialize(serialized: State): void {
    this.state.first = serialized.first
    this.stateChangeDelegate?.()
    this.state.second = serialized.second
  }

  setupStateChangeDelegate(delegate?: StateChangeDelegate): void {
    this.stateChangeDelegate = delegate
  }

  handleFactoryReset(): void {
    this.state = {}
  }

  // Takes a new state and reports it to the storage it was tracked by, as a controller does when a characteristic changes.
  change(state: State): void {
    this.state = state
    this.stateChangeDelegate?.()
  }
}

// can't read its stored data and reports the reset, like the adaptive lighting controller
class UnreadableController extends SteppedController {
  override controllerId(): ControllerIdentifier {
    return 'unreadable'
  }

  override deserialize(): void {
    throw new Error('unreadable')
  }

  override handleFactoryReset(): void {
    super.handleFactoryReset()
    this.stateChangeDelegate?.()
  }
}

describe('ControllerStorage', () => {
  it('state changes reported while restoring do not overwrite the stored data', () => {
    const accessory = new Accessory('Test', uuid.generate('controller-storage'))
    const storage = new ControllerStorage(accessory)
    const controller = new SteppedController()
    storage.trackController(controller)

    // @ts-expect-error: private access
    storage.init([
      {
        type: 'stepped',
        controllerData: {
          data: { first: 'a', second: 'b' },
        },
      },
    ])

    expect(controller.state).toEqual({ first: 'a', second: 'b' })
    // @ts-expect-error: private access
    expect(storage.controllerData.stepped.data).toEqual({ first: 'a', second: 'b' })

    controller.state.second = 'c'
    // @ts-expect-error: private access
    storage.handleStateChange(controller)
    // @ts-expect-error: private access
    expect(storage.controllerData.stepped.data).toEqual({ first: 'a', second: 'c' })
    // @ts-expect-error: private access
    clearTimeout(storage.queuedSaveTimeout)
  })

  it('stored data which the restored controller has no use for is removed', () => {
    vi.useFakeTimers()
    try {
      const lightbulb = new Service.Lightbulb('Light')
      lightbulb.addCharacteristic(Characteristic.ColorTemperature)
      lightbulb.getCharacteristic(Characteristic.Brightness).value = 50
      const controller = new AdaptiveLightingController(lightbulb)
      controller.configureServices()

      const accessory = new Accessory('Test', uuid.generate('controller-storage-expired'))
      const storage = new ControllerStorage(accessory)
      storage.trackController(controller)

      // a schedule of one hour which ran out two days ago, while the accessory was switched off
      const start = Date.now() - 48 * 3600000
      // @ts-expect-error: private access
      storage.init([
        {
          type: controller.controllerId(),
          controllerData: {
            data: {
              activeTransition: {
                iid: 1,
                transitionStartMillis: start,
                timeMillisOffset: 0,
                transitionId: '00000000-0000-0000-0000-000000000000',
                controllerContext: '',
                transitionCurve: [
                  { temperature: 200, brightnessAdjustmentFactor: 0, transitionTime: 0 },
                  { temperature: 300, brightnessAdjustmentFactor: 0, transitionTime: 3600000 },
                ],
                brightnessCharacteristicIID: 2,
                brightnessAdjustmentRange: { minBrightnessValue: 10, maxBrightnessValue: 100 },
                updateInterval: 60000,
                notifyIntervalThreshold: 600000,
              },
            },
          },
        },
      ])

      expect(controller.isAdaptiveLightingActive()).toBe(false)
      // @ts-expect-error: private access
      expect(storage.controllerData[controller.controllerId()]).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a save which is still queued does not bring back the data of a destroyed accessory', async () => {
    vi.useFakeTimers()
    try {
      const username = 'AA:BB:CC:00:00:08'
      const accessory = new Accessory('Test', uuid.generate('controller-storage-destroyed'))
      const controller = new SteppedController()
      accessory.controllerStorage.trackController(controller)
      accessory.controllerStorage.load(username)
      accessory._accessoryInfo = AccessoryInfo.create(username)

      controller.state = { first: 'a', second: 'b' }
      // @ts-expect-error: private access
      accessory.controllerStorage.handleStateChange(controller) // queues a save

      await accessory.destroy()
      vi.advanceTimersByTime(1000)

      expect(HAPStorage.storage().getItem(ControllerStorage.persistKey(username))).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a state change after a destroy writes nothing back, a bridged accessory\'s after its bridge\'s destroy among them', async () => {
    vi.useFakeTimers()
    const setItemSync = vi.spyOn(HAPStorage.storage(), 'setItemSync')
    try {
      const username = 'AA:BB:CC:00:00:09'
      const accessory = new Accessory('Test', uuid.generate('controller-storage-retired'))
      const controller = new SteppedController()
      accessory.controllerStorage.trackController(controller)
      accessory.controllerStorage.load(username)
      accessory._accessoryInfo = AccessoryInfo.create(username)

      const bridgeName = 'AA:BB:CC:00:00:0A'
      const bridge = new Bridge('Bridge', uuid.generate('controller-storage-retired-bridge'))
      const bridged = new Accessory('Child', uuid.generate('controller-storage-retired-child'))
      const bridgedController = new SteppedController()
      bridged.controllerStorage.trackController(bridgedController)
      bridge.addBridgedAccessory(bridged)
      bridge.controllerStorage.load(bridgeName)
      bridge._accessoryInfo = AccessoryInfo.create(bridgeName)

      await accessory.destroy()
      await bridge.destroy()

      // Each controller still reports to the storage it was tracked by, the one its accessory held before the destroy, the bridged one's through its bridge's.
      controller.change({ first: 'a', second: 'b' })
      bridgedController.change({ first: 'c', second: 'd' })
      vi.advanceTimersByTime(1000)

      const keys = [username, bridgeName].map(name => ControllerStorage.persistKey(name))
      expect(setItemSync.mock.calls.filter(([key]) => keys.includes(key))).toEqual([])
      expect(keys.map(key => storedText(key))).toEqual([undefined, undefined])
    } finally {
      setItemSync.mockRestore()
      vi.useRealTimers()
    }
  })

  it('the reset after unreadable stored data is saved', () => {
    const accessory = new Accessory('Test', uuid.generate('controller-storage-reset'))
    const storage = new ControllerStorage(accessory)
    const controller = new UnreadableController()
    storage.trackController(controller)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    // @ts-expect-error: private access
    storage.init([
      {
        type: 'unreadable',
        controllerData: {
          data: { first: 'a', second: 'b' },
        },
      },
    ])

    expect(warn).toHaveBeenCalledTimes(1)
    // @ts-expect-error: private access
    expect(storage.controllerData.unreadable.data).toEqual({})
    warn.mockRestore()
    // @ts-expect-error: private access
    clearTimeout(storage.queuedSaveTimeout)
  })

  describe('removing a bridged accessory', () => {
    const storedData = (username: string, accessoryUUID: string) => HAPStorage.storage().setItemSync(ControllerStorage.persistKey(username), {
      accessories: {
        [accessoryUUID]: [
          {
            type: 'stepped',
            controllerData: {
              data: { first: 'a', second: 'b' },
            },
          },
        ],
      },
    })

    it('unlinks its storage from the bridge', () => {
      const bridge = new Bridge('Bridge', uuid.generate('controller-storage-unlink-bridge'))
      const accessory = new Accessory('Child', uuid.generate('controller-storage-unlink-child'))
      bridge.addBridgedAccessory(accessory)
      bridge.removeBridgedAccessory(accessory)

      // @ts-expect-error: private access
      expect(bridge.controllerStorage.linkedAccessories).toEqual([])
      // @ts-expect-error: private access
      expect(accessory.controllerStorage.parent).toBeUndefined()
    })

    it('a state change on the removed accessory does not schedule a save it cannot do', () => {
      const bridge = new Bridge('Bridge', uuid.generate('controller-storage-orphan-bridge'))
      bridge.controllerStorage.load('AA:BB:CC:00:00:04')
      const accessory = new Accessory('Child', uuid.generate('controller-storage-orphan-child'))
      const controller = new SteppedController()
      accessory.controllerStorage.trackController(controller)
      bridge.addBridgedAccessory(accessory)
      bridge.removeBridgedAccessory(accessory)
      // @ts-expect-error: private access
      clearTimeout(bridge.controllerStorage.queuedSaveTimeout)

      // @ts-expect-error: private access
      accessory.controllerStorage.handleStateChange(controller)
      // @ts-expect-error: private access
      expect(accessory.controllerStorage.queuedSaveTimeout).toBeUndefined()
    })

    it('the same accessory can be bridged again after the bridge was published', () => {
      const bridge = new Bridge('Bridge', uuid.generate('controller-storage-readd-bridge'))
      bridge.controllerStorage.load('AA:BB:CC:00:00:01')
      const accessory = new Accessory('Child', uuid.generate('controller-storage-readd-child'))
      bridge.addBridgedAccessory(accessory)
      bridge.removeBridgedAccessory(accessory)

      expect(() => bridge.addBridgedAccessory(accessory)).not.toThrow()
      // @ts-expect-error: private access
      expect(bridge.controllerStorage.linkedAccessories).toEqual([accessory.controllerStorage])
      // @ts-expect-error: private access
      clearTimeout(bridge.controllerStorage.queuedSaveTimeout)
    })

    it('the same accessory bridged again before the bridge was published does not break loading', () => {
      const bridge = new Bridge('Bridge', uuid.generate('controller-storage-readd-early-bridge'))
      const accessory = new Accessory('Child', uuid.generate('controller-storage-readd-early-child'))
      bridge.addBridgedAccessory(accessory)
      bridge.removeBridgedAccessory(accessory)
      bridge.addBridgedAccessory(accessory)

      expect(() => bridge.controllerStorage.load('AA:BB:CC:00:00:02')).not.toThrow()
    })

    it('a replacement with the same UUID restores the stored controller data', () => {
      const username = 'AA:BB:CC:00:00:03'
      const accessoryUUID = uuid.generate('controller-storage-replace-child')
      storedData(username, accessoryUUID)

      const bridge = new Bridge('Bridge', uuid.generate('controller-storage-replace-bridge'))
      const old = new Accessory('Child', accessoryUUID)
      bridge.addBridgedAccessory(old)
      bridge.removeBridgedAccessory(old)

      const replacement = new Accessory('Child', accessoryUUID)
      const controller = new SteppedController()
      replacement.controllerStorage.trackController(controller)
      bridge.addBridgedAccessory(replacement)
      bridge.controllerStorage.load(username)

      expect(controller.state).toEqual({ first: 'a', second: 'b' })
    })
  })

  it('controller data cleared on an accessory bridged after publish is not saved again', () => {
    const username = 'AA:BB:CC:00:00:05'
    const accessoryUUID = uuid.generate('controller-storage-restored-child')
    HAPStorage.storage().setItemSync(ControllerStorage.persistKey(username), {
      accessories: {
        [accessoryUUID]: [
          {
            type: 'stepped',
            controllerData: {
              data: { first: 'a', second: 'b' },
            },
          },
        ],
      },
    })

    const bridge = new Bridge('Bridge', uuid.generate('controller-storage-restored-bridge'))
    bridge.controllerStorage.purgeUnidentifiedAccessoryData = false // what publish() does for a bridge without accessories
    bridge.controllerStorage.load(username)

    const accessory = new Accessory('Child', accessoryUUID)
    const controller = new SteppedController()
    accessory.controllerStorage.trackController(controller)
    bridge.addBridgedAccessory(accessory)
    expect(controller.state).toEqual({ first: 'a', second: 'b' })

    accessory.controllerStorage.purgeControllerData(controller) // e.g. the last pairing was removed
    // @ts-expect-error: private access
    clearTimeout(bridge.controllerStorage.queuedSaveTimeout)
    bridge.controllerStorage.save()

    expect(HAPStorage.storage().getItem(ControllerStorage.persistKey(username))).toBeUndefined()
  })

  it('restores the stored data again on a second load in the same process', () => {
    const username = 'AA:BB:CC:00:00:07'
    const accessoryUUID = uuid.generate('controller-storage-loaded-twice')
    const stored = {
      accessories: {
        [accessoryUUID]: [
          {
            type: 'stepped',
            controllerData: {
              data: { first: 'a', second: 'b' },
            },
          },
        ],
      },
    }
    HAPStorage.storage().setItemSync(ControllerStorage.persistKey(username), stored)

    // the same accessory, created and published again without a restart
    for (let run = 0; run < 2; run++) {
      const accessory = new Accessory('Accessory', accessoryUUID)
      const controller = new SteppedController()
      accessory.controllerStorage.trackController(controller)
      accessory.controllerStorage.load(username)

      expect(controller.state).toEqual({ first: 'a', second: 'b' })
    }

    expect(HAPStorage.storage().getItem(ControllerStorage.persistKey(username)).accessories[accessoryUUID]).toBeDefined()
  })

  it('controller data cleared after it was saved once is not saved again', () => {
    const username = 'AA:BB:CC:00:00:06'
    const accessoryUUID = uuid.generate('controller-storage-saved-then-cleared-child')
    HAPStorage.storage().setItemSync(ControllerStorage.persistKey(username), {
      accessories: {
        [accessoryUUID]: [
          {
            type: 'stepped',
            controllerData: {
              data: { first: 'a', second: 'b' },
            },
          },
        ],
      },
    })

    const bridge = new Bridge('Bridge', uuid.generate('controller-storage-saved-then-cleared-bridge'))
    bridge.controllerStorage.purgeUnidentifiedAccessoryData = false
    bridge.controllerStorage.load(username)

    const accessory = new Accessory('Child', accessoryUUID)
    const controller = new SteppedController()
    accessory.controllerStorage.trackController(controller)
    bridge.addBridgedAccessory(accessory)

    bridge.controllerStorage.save() // a save while the controller still has data
    expect(HAPStorage.storage().getItem(ControllerStorage.persistKey(username)).accessories[accessoryUUID]).toBeDefined()

    accessory.controllerStorage.purgeControllerData(controller)
    // @ts-expect-error: private access
    clearTimeout(bridge.controllerStorage.queuedSaveTimeout)
    bridge.controllerStorage.save()

    expect(HAPStorage.storage().getItem(ControllerStorage.persistKey(username))).toBeUndefined()
  })
})
