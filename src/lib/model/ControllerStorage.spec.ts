import type { ControllerIdentifier, ControllerServiceMap, SerializableController, StateChangeDelegate } from '../controller/index.js'

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
import { fakeTime } from '../../test-utils/clock/fakeTime.js'
import { afterRow } from '../../test-utils/runner/afterRow.js'
import { titleValue } from '../../test-utils/runner/titleValue.js'
import { storedText } from '../../test-utils/storeFixtures.js'
import { Accessory, Categories, MDNSAdvertiser } from '../Accessory.js'
import { Bridge } from '../Bridge.js'
import { ChangeReason, Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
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

// One controller's entry in a stored file.
interface StoredEntry {
  controllerData: { data: State, purgeOnNextLoad?: boolean }
  type: string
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

// A controller that cannot read its stored data and whose reset throws, as a plugin's listener inside a reset can.
class ThrowingResetController extends UnreadableController {
  override controllerId(): ControllerIdentifier {
    return 'throwing-reset'
  }

  override handleFactoryReset(): void {
    throw new Error('The plugin failed to take the reset.')
  }
}

// A controller under an id of its own whose restore, once it has taken its state, runs what a row hands it, as a plugin's listener inside a restore does.
class HookedController extends SteppedController {
  private readonly id: string

  private readonly restored: () => void

  constructor(id: string, restored: () => void = () => undefined) {
    super()
    this.id = id
    this.restored = restored
  }

  override controllerId(): ControllerIdentifier {
    return this.id
  }

  override deserialize(serialized: State): void {
    super.deserialize(serialized)
    this.restored()
  }
}

// The end of the turn, where a changed storage saves, then the store's write of that save.
async function turnSaved(): Promise<void> {
  await Promise.resolve()
  await HAPStorage.storage().idle()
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

    assert.deepEqual(controller.state, { first: 'a', second: 'b' })
    // @ts-expect-error: private access
    assert.deepEqual(storage.controllerData.stepped.data, { first: 'a', second: 'b' })

    controller.state.second = 'c'
    // @ts-expect-error: private access
    storage.handleStateChange(controller)
    // @ts-expect-error: private access
    assert.deepEqual(storage.controllerData.stepped.data, { first: 'a', second: 'c' })
  })

  it('stored data which the restored controller has no use for is removed', async () => {
    fakeTime.install()
    try {
      const username = 'AA:BB:CC:00:00:0B'
      const lightbulb = new Service.Lightbulb('Light')
      lightbulb.addCharacteristic(Characteristic.ColorTemperature)
      lightbulb.getCharacteristic(Characteristic.Brightness).value = 50
      const controller = new AdaptiveLightingController(lightbulb)
      controller.configureServices()

      const accessory = new Accessory('Test', uuid.generate('controller-storage-expired'))
      const storage = new ControllerStorage(accessory)
      storage.trackController(controller)

      // a schedule of one hour which ran out two days ago, while the accessory was switched off, stored under the username the storage loads
      const start = Date.now() - 48 * 3600000
      HAPStorage.storage().setItemSync(ControllerStorage.persistKey(username), {
        accessories: {
          [accessory.UUID]: [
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
          ],
        },
      })
      storage.load(username)
      await turnSaved()

      assert.equal(controller.isAdaptiveLightingActive(), false)
      // @ts-expect-error: private access
      assert.equal(storage.controllerData[controller.controllerId()], undefined)
      // the file held the expired schedule alone, which leaves nothing to keep
      assert.equal(storedText(ControllerStorage.persistKey(username)), undefined)
    } finally {
      fakeTime.uninstall()
    }
  })

  it('restores a running schedule whose Color Temperature listener throws at the restore\'s notification, reporting the throw as its warning', async () => {
    fakeTime.install()

    const warn = mock.method(console, 'warn', () => undefined)
    const lightbulb = new Service.Lightbulb('Light')

    lightbulb.addCharacteristic(Characteristic.ColorTemperature)
    lightbulb.getCharacteristic(Characteristic.Brightness).value = 50

    const controller = new AdaptiveLightingController(lightbulb)
    const colorTemperature = lightbulb.getCharacteristic(Characteristic.ColorTemperature)
    const warnings: string[] = []

    try {
      const username = 'AA:BB:CC:00:00:12'

      controller.configureServices()
      colorTemperature.on(CharacteristicEventTypes.CHANGE, ({ reason }) => {
        if (reason === ChangeReason.EVENT) {
          throw new Error('The listener failed.')
        }
      })
      colorTemperature.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (_type, message) => warnings.push(message))

      const accessory = new Accessory('Test', uuid.generate('controller-storage-running'))
      const storage = new ControllerStorage(accessory)
      storage.trackController(controller)

      // A schedule of one hour which started half an hour ago, stored under the username the storage loads.
      const start = Date.now() - 1800000
      HAPStorage.storage().setItemSync(ControllerStorage.persistKey(username), {
        accessories: {
          [accessory.UUID]: [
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
          ],
        },
      })
      storage.load(username)
      await turnSaved()

      assert.deepEqual(callArguments(warn).filter(([text]) => String(text).startsWith('Could not initialize controller')), [])
      assert.deepEqual(warnings, ['Unhandled error thrown inside change listener for characteristic: The listener failed.'])
      assert.equal(controller.isAdaptiveLightingActive(), true)
    } finally {
      controller.disableAdaptiveLighting()
      warn.mock.restore()
      fakeTime.uninstall()
    }
  })

  it('a save which is still queued does not bring back the data of a destroyed accessory', async () => {
    fakeTime.install()
    try {
      const username = 'AA:BB:CC:00:00:08'
      const accessory = new Accessory('Test', uuid.generate('controller-storage-destroyed'))
      const controller = new SteppedController()
      accessory.controllerStorage.trackController(controller)
      accessory.controllerStorage.load(username)
      accessory._accessoryInfo = AccessoryInfo.create(username)

      controller.state = { first: 'a', second: 'b' }
      // @ts-expect-error: private access
      accessory.controllerStorage.handleStateChange(controller) // marks a save at the end of the turn

      await accessory.destroy()
      await turnSaved()

      assert.equal(HAPStorage.storage().getItem(ControllerStorage.persistKey(username)), undefined)
      assert.equal(storedText(ControllerStorage.persistKey(username)), undefined)
    } finally {
      fakeTime.uninstall()
    }
  })

  it('a state change after a destroy writes nothing back, a bridged accessory\'s after its bridge\'s destroy among them', async () => {
    fakeTime.install()
    const setItem = mock.method(HAPStorage.storage(), 'setItem')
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
      await turnSaved()

      const keys = [username, bridgeName].map(name => ControllerStorage.persistKey(name))
      assert.deepEqual(callArguments(setItem).filter(([key]) => keys.includes(key)), [])
      assert.deepEqual(keys.map(key => storedText(key)), [undefined, undefined])
    } finally {
      setItem.mock.restore()
      fakeTime.uninstall()
    }
  })

  it('a save asked of a storage a destroy retired settles at once and writes nothing', async () => {
    const username = 'AA:BB:CC:00:00:11'
    const key = ControllerStorage.persistKey(username)
    const accessory = new Accessory('Test', uuid.generate('controller-storage-retired-save'))
    const storage = accessory.controllerStorage
    const controller = new SteppedController()

    storage.trackController(controller)
    storage.load(username)
    accessory._accessoryInfo = AccessoryInfo.create(username)
    await accessory.destroy()

    const setItem = mock.method(HAPStorage.storage(), 'setItem')

    try {
      controller.state = { first: 'a' }

      assert.equal(await storage.save(), undefined)
      assert.deepEqual(callArguments(setItem).filter(([written]) => written === key), [])
      assert.equal(storedText(key), undefined)
    } finally {
      setItem.mock.restore()
    }
  })

  it('reads loaded once its load has run to its end, throws at a second load, and reads not loaded after a load that threw partway', () => {
    const storage = new ControllerStorage(new Accessory('Test', uuid.generate('controller-storage-loaded')))

    assert.equal(storage.loaded, false)

    storage.load('AB:CD:EF:00:22:01')

    assert.equal(storage.loaded, true)
    assert.throws(() => storage.load('AB:CD:EF:00:22:01'), (error: Error) => error.message.includes('ControllerStorage was already loaded!'))

    // A bridged accessory's stored entry that is no list makes the load throw after it has taken its username and initialized the bridge's own storage.
    const bridge = new Bridge('Test', uuid.generate('controller-storage-load-throws'))
    const bridged = new Accessory('Test', uuid.generate('controller-storage-load-throws-bridged'))

    bridge.addBridgedAccessory(bridged)

    const broken = bridge.controllerStorage
    const stored = {
      accessories: {
        [bridged.UUID]: 'no list',
      },
    }
    const read = mock.method(HAPStorage.storage(), 'getItem', () => stored)

    try {
      assert.throws(() => broken.load('AB:CD:EF:00:22:02'))
      assert.equal(broken.loaded, false)
      assert.throws(() => broken.load('AB:CD:EF:00:22:02'), (error: Error) => error.message.includes('ControllerStorage was already loaded!'))
      assert.equal(broken.loaded, false)
    } finally {
      read.mock.restore()
    }
  })

  it('the reset after unreadable stored data is saved', () => {
    const accessory = new Accessory('Test', uuid.generate('controller-storage-reset'))
    const storage = new ControllerStorage(accessory)
    const controller = new UnreadableController()
    storage.trackController(controller)
    const warn = mock.method(console, 'warn', () => undefined)

    // @ts-expect-error: private access
    storage.init([
      {
        type: 'unreadable',
        controllerData: {
          data: { first: 'a', second: 'b' },
        },
      },
    ])

    assert.equal(warn.mock.callCount(), 1)
    // @ts-expect-error: private access
    assert.deepEqual(storage.controllerData.unreadable.data, {})
    warn.mock.restore()
  })

  it('restores and resets the next controller whose stored data cannot be read after a reset that throws, logging that failure once', () => {
    const accessory = new Accessory('Test', uuid.generate('controller-storage-reset-throws'))
    const storage = new ControllerStorage(accessory)
    const throwing = new ThrowingResetController()
    const second = new UnreadableController()
    const restore = mock.method(second, 'deserialize')
    const reset = mock.method(second, 'handleFactoryReset')
    const warn = mock.method(console, 'warn', () => undefined)
    const error = mock.method(console, 'error', () => undefined)

    storage.trackController(throwing)
    storage.trackController(second)

    try {
      // @ts-expect-error: private access
      assert.doesNotThrow(() => storage.init([
        {
          type: 'throwing-reset',
          controllerData: {
            data: { first: 'a' },
          },
        },
        {
          type: 'unreadable',
          controllerData: {
            data: { first: 'b' },
          },
        },
      ]))

      assert.equal(restore.mock.callCount(), 1)
      assert.equal(reset.mock.callCount(), 1)
      assert.equal(warn.mock.callCount(), 2)
      assert.equal(error.mock.callCount(), 1)
      assert.ok(error.mock.calls[0].arguments[0].includes('[Test] A controller failed its factory reset'))
      // @ts-expect-error: private access
      assert.deepEqual(storage.controllerData.unreadable.data, {})
    } finally {
      warn.mock.restore()
      error.mock.restore()
    }
  })

  describe('a controller removed or configured inside a restore at the publish\'s load', () => {
    // The data a row stores under each id it names, and the publish that loads it, its accessory destroyed and its data removed as the row ends.
    async function published(accessory: Accessory, username: string, ids: readonly string[]): Promise<void> {
      HAPStorage.storage().setItemSync(ControllerStorage.persistKey(username), {
        accessories: {
          [accessory.UUID]: ids.map(id => ({
            type: id,
            controllerData: {
              data: { first: id },
            },
          })),
        },
      })
      afterRow(async () => {
        await accessory.destroy()
      })

      await accessory.publish({
        advertiser: MDNSAdvertiser.BONJOUR,
        category: Categories.OTHER,
        pincode: '031-45-154',
        username,
      })
    }

    for (const { what, removed, remover, username } of [
      {
        removed: 'b',
        remover: 'b',
        username: 'AA:BB:CC:00:01:01',
        what: 'the restoring controller itself',
      },
      {
        removed: 'a',
        remover: 'c',
        username: 'AA:BB:CC:00:01:02',
        what: 'a controller restored before the restoring one',
      },
    ]) {
      it(`restores every controller after ${titleValue(what)} removed inside a restore, and marks nothing for purge`, async () => {
        const accessory = new Accessory('Test', uuid.generate(`controller-storage-removed-inside-${remover}`))
        const controllers = new Map<string, HookedController>()

        for (const id of ['a', 'b', 'c', 'd']) {
          controllers.set(id, new HookedController(id, () => {
            if (id === remover) {
              accessory.removeController(controllers.get(removed)!)
            }
          }))
          accessory.configureController(controllers.get(id)!)
        }

        await published(accessory, username, ['a', 'b', 'c', 'd'])

        // The removed controller reads the state its removal's reset left, and every other the state its restore took.
        assert.deepEqual(['a', 'b', 'c', 'd'].map(id => controllers.get(id)!.state.first), ['a', 'b', 'c', 'd'].map(id => (id === removed)
          ? undefined
          : id))
        // @ts-expect-error: private access
        assert.deepEqual(accessory.controllerStorage.trackedControllers, [])
        // @ts-expect-error: private access
        assert.deepEqual(accessory.controllerStorage.controllerData, Object.fromEntries(['a', 'b', 'c', 'd'].filter(id => id !== removed).map(id => [
          id,
          {
            data: { first: id },
          },
        ])))
      })
    }

    it('restores at once a controller configured inside another\'s restore and counts it among the restored, its data unmarked', async () => {
      const accessory = new Accessory('Test', uuid.generate('controller-storage-configured-inside'))
      const added = new HookedController('b')
      const addedState: State[] = []

      accessory.configureController(new HookedController('a', () => {
        accessory.configureController(added)
        addedState.push({ ...added.state })
      }))

      await published(accessory, 'AA:BB:CC:00:01:03', ['a', 'b'])

      assert.deepEqual(addedState, [
        { first: 'b', second: undefined },
      ])
      // @ts-expect-error: private access
      assert.deepEqual(accessory.controllerStorage.controllerData, {
        a: {
          data: { first: 'a' },
        },
        b: {
          data: { first: 'b' },
        },
      })
    })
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
      assert.deepEqual(bridge.controllerStorage.linkedAccessories, [])
      // @ts-expect-error: private access
      assert.equal(accessory.controllerStorage.parent, undefined)
    })

    it('a state change on the removed accessory does not schedule a save it cannot do', async () => {
      const bridge = new Bridge('Bridge', uuid.generate('controller-storage-orphan-bridge'))
      bridge.controllerStorage.load('AA:BB:CC:00:00:04')
      const accessory = new Accessory('Child', uuid.generate('controller-storage-orphan-child'))
      const controller = new SteppedController()
      accessory.controllerStorage.trackController(controller)
      bridge.addBridgedAccessory(accessory)
      bridge.removeBridgedAccessory(accessory)
      // the bridge saves its removal at the end of the turn
      await turnSaved()

      // @ts-expect-error: private access
      accessory.controllerStorage.handleStateChange(controller)
      // @ts-expect-error: private access
      assert.equal(accessory.controllerStorage.changed, false)
    })

    it('the same accessory can be bridged again after the bridge was published', () => {
      const bridge = new Bridge('Bridge', uuid.generate('controller-storage-readd-bridge'))
      bridge.controllerStorage.load('AA:BB:CC:00:00:01')
      const accessory = new Accessory('Child', uuid.generate('controller-storage-readd-child'))
      bridge.addBridgedAccessory(accessory)
      bridge.removeBridgedAccessory(accessory)

      assert.doesNotThrow(() => bridge.addBridgedAccessory(accessory))
      // @ts-expect-error: private access
      assert.deepEqual(bridge.controllerStorage.linkedAccessories, [accessory.controllerStorage])
    })

    it('the same accessory bridged again before the bridge was published does not break loading', () => {
      const bridge = new Bridge('Bridge', uuid.generate('controller-storage-readd-early-bridge'))
      const accessory = new Accessory('Child', uuid.generate('controller-storage-readd-early-child'))
      bridge.addBridgedAccessory(accessory)
      bridge.removeBridgedAccessory(accessory)
      bridge.addBridgedAccessory(accessory)

      assert.doesNotThrow(() => bridge.controllerStorage.load('AA:BB:CC:00:00:02'))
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

      assert.deepEqual(controller.state, { first: 'a', second: 'b' })
    })
  })

  it('controller data cleared on an accessory bridged after publish is not saved again', async () => {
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
    assert.deepEqual(controller.state, { first: 'a', second: 'b' })

    accessory.controllerStorage.purgeControllerData(controller) // e.g. the last pairing was removed
    await turnSaved()

    assert.equal(HAPStorage.storage().getItem(ControllerStorage.persistKey(username)), undefined)
    assert.equal(storedText(ControllerStorage.persistKey(username)), undefined)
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

      assert.deepEqual(controller.state, { first: 'a', second: 'b' })
    }

    assert.notEqual(HAPStorage.storage().getItem(ControllerStorage.persistKey(username)).accessories[accessoryUUID], undefined)
  })

  it('controller data cleared after it was saved once is not saved again', async () => {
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

    await bridge.controllerStorage.save() // a save while the controller still has data
    assert.notEqual(HAPStorage.storage().getItem(ControllerStorage.persistKey(username)).accessories[accessoryUUID], undefined)

    accessory.controllerStorage.purgeControllerData(controller)
    await turnSaved()

    assert.equal(HAPStorage.storage().getItem(ControllerStorage.persistKey(username)), undefined)
    assert.equal(storedText(ControllerStorage.persistKey(username)), undefined)
  })

  describe('the save at the end of the turn', () => {
    // One stored entry of a controller's data, as the file holds it.
    const entry = (type: string, data: State): StoredEntry[] => [
      {
        type,
        controllerData: { data },
      },
    ]

    it('serializes a burst of state changes in one turn once, at the end of the turn', async () => {
      const username = 'AA:BB:CC:00:00:0C'
      const key = ControllerStorage.persistKey(username)
      const accessory = new Accessory('Test', uuid.generate('controller-storage-burst'))
      const controller = new SteppedController()

      accessory.controllerStorage.trackController(controller)
      accessory.controllerStorage.load(username)
      await turnSaved()

      const setItem = mock.method(HAPStorage.storage(), 'setItem')

      try {
        for (let change = 0; change < 5; change++) {
          controller.change({
            first: String(change),
          })
        }

        assert.equal(setItem.mock.callCount(), 0)

        await turnSaved()

        assert.equal(callArguments(setItem).filter(([written]) => written === key).length, 1)
        assert.deepEqual(JSON.parse(storedText(key)!).accessories[accessory.UUID], entry('stepped', { first: '4' }))
      } finally {
        setItem.mock.restore()
      }
    })

    it('saves a bridge\'s load whose restore fails and resets once the load is done, its bridged accessory\'s entry and an unlinked one kept', async () => {
      const username = 'AA:BB:CC:00:00:0D'
      const key = ControllerStorage.persistKey(username)
      const bridge = new Bridge('Bridge', uuid.generate('controller-storage-load-bridge'))
      const bridged = new Accessory('Child', uuid.generate('controller-storage-load-child'))
      const unlinked = uuid.generate('controller-storage-load-unlinked')
      const warn = mock.method(console, 'warn', () => undefined)

      HAPStorage.storage().setItemSync(key, {
        accessories: {
          [bridge.UUID]: entry('unreadable', { first: 'a' }),
          [bridged.UUID]: entry('stepped', { first: 'b' }),
          [unlinked]: entry('stepped', { first: 'c' }),
        },
      })

      try {
        // The bridge's own controller resets inside the load, before its bridged accessory's storage takes its entry and the unlinked one is carried.
        bridge.controllerStorage.trackController(new UnreadableController())
        bridged.controllerStorage.trackController(new SteppedController())
        bridge.addBridgedAccessory(bridged)
        bridge.controllerStorage.purgeUnidentifiedAccessoryData = false
        bridge.controllerStorage.load(username)
        await turnSaved()

        assert.equal(warn.mock.callCount(), 1)
        assert.deepEqual(JSON.parse(storedText(key)!).accessories, {
          [bridge.UUID]: entry('unreadable', {}),
          [bridged.UUID]: entry('stepped', { first: 'b' }),
          [unlinked]: entry('stepped', { first: 'c' }),
        })
      } finally {
        warn.mock.restore()
      }
    })

    it('saves a restore that clears a purge mark, which the next start would otherwise purge the data by', async () => {
      const username = 'AA:BB:CC:00:00:0E'
      const key = ControllerStorage.persistKey(username)
      const accessory = new Accessory('Test', uuid.generate('controller-storage-purge-mark'))
      const later = new SteppedController()

      // An entry no controller claims at the load, which the load marks, beside one an earlier run marked, which the load purges and saves.
      HAPStorage.storage().setItemSync(key, {
        accessories: {
          [accessory.UUID]: [
            ...entry('stepped', { first: 'a' }),
            {
              type: 'gone',
              controllerData: { data: {}, purgeOnNextLoad: true },
            },
          ],
        },
      })
      accessory.controllerStorage.load(username)
      await turnSaved()

      assert.deepEqual(JSON.parse(storedText(key)!).accessories[accessory.UUID], [
        {
          type: 'stepped',
          controllerData: {
            data: { first: 'a' },
            purgeOnNextLoad: true,
          },
        },
      ])

      // A controller configured after the load restores the marked entry, and the cleared mark is saved.
      accessory.controllerStorage.trackController(later)
      await turnSaved()

      assert.equal(later.state.first, 'a')
      assert.deepEqual(JSON.parse(storedText(key)!).accessories[accessory.UUID], entry('stepped', { first: 'a' }))
    })

    it('writes nothing back for a state change and a destroy in one turn', async () => {
      const username = 'AA:BB:CC:00:00:0F'
      const key = ControllerStorage.persistKey(username)
      const accessory = new Accessory('Test', uuid.generate('controller-storage-change-destroy'))
      const storage = accessory.controllerStorage
      const controller = new SteppedController()

      storage.trackController(controller)
      storage.load(username)
      accessory._accessoryInfo = AccessoryInfo.create(username)
      await turnSaved()

      const setItem = mock.method(HAPStorage.storage(), 'setItem')
      const writeFile = mock.method(storage as unknown as { writeFile: () => Promise<void> }, 'writeFile')

      try {
        controller.change({ first: 'a' })

        const destroyed = accessory.destroy()

        await turnSaved()
        await destroyed

        assert.equal(writeFile.mock.callCount(), 0)
        assert.deepEqual(callArguments(setItem).filter(([written]) => written === key), [])
        assert.equal(storedText(key), undefined)
      } finally {
        setItem.mock.restore()
        writeFile.mock.restore()
      }
    })

    it('settles the destroy of a bridged accessory that removes no record of its own only once its entry is off its bridge\'s controller file', async () => {
      const bridgeName = 'AA:BB:CC:00:00:10'
      const key = ControllerStorage.persistKey(bridgeName)
      const bridge = new Bridge('Bridge', uuid.generate('controller-storage-bridged-destroy'))
      const bridged = new Accessory('Child', uuid.generate('controller-storage-bridged-destroy-child'))
      const controller = new SteppedController()

      bridged.controllerStorage.trackController(controller)
      bridge.addBridgedAccessory(bridged)
      bridge.controllerStorage.load(bridgeName)
      bridge._accessoryInfo = AccessoryInfo.create(bridgeName)
      controller.change({ first: 'a', second: 'b' })
      await turnSaved()

      assert.deepEqual(JSON.parse(storedText(key)!).accessories[bridged.UUID], entry('stepped', { first: 'a', second: 'b' }))

      // The bridged accessory holds no record under a username of its own, and its bridge's file held its entry alone, which leaves no file once the entry
      // is off it.
      await bridged.destroy()

      assert.equal(storedText(key), undefined)
    })

    it('takes a state change of a storage that holds no username, throwing nothing and building and saving nothing', async () => {
      // A storage restored as homebridge-unifi-protect's availability suite restores one: its fields set by hand, and no username loaded.
      const accessory = new Accessory('Test', uuid.generate('controller-storage-no-username'))
      const storage = accessory.controllerStorage
      const controller = new SteppedController()

      storage.trackController(controller)
      Object.assign(storage, {
        controllerData: {
          stepped: { data: {} },
        },
        initialized: true,
      })

      const setItem = mock.method(HAPStorage.storage(), 'setItem')
      const writeFile = mock.method(storage as unknown as { writeFile: () => Promise<void> }, 'writeFile')

      try {
        assert.doesNotThrow(() => controller.change({ first: 'a' }))

        await turnSaved()

        assert.equal(writeFile.mock.callCount(), 0)
        assert.equal(setItem.mock.callCount(), 0)
      } finally {
        setItem.mock.restore()
        writeFile.mock.restore()
      }
    })
  })
})
