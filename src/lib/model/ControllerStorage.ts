import type { MacAddress } from '../../types.js'
import type { Accessory } from '../Accessory.js'
import type { ControllerIdentifier, SerializableController } from '../controller/index.js'

/* global NodeJS */
import util from 'node:util'

import createDebug from 'debug'

import { errorMessage, errorStack } from '../util/errors.js'
import { HAPStorage } from './HAPStorage.js'

const debug = createDebug('HAP-NodeJS:ControllerStorage')
const hksvDebug = createDebug('HAP-NodeJS:HKSV')

interface StorageLayout {
  accessories: Record<string, StoredControllerData[]> // indexed by accessory UUID
}

interface StoredControllerData {
  type: ControllerIdentifier // this field is called type for historical reasons
  controllerData: ControllerData
}

interface ControllerData {
  data: unknown
  /*
  This property and the exact sequence this property is accessed solves the following problems:
    - Orphaned ControllerData won't be there forever and gets cleared at some point
    - When storage is loaded, there is no fixed time frame after which Controllers need to be configured
   */
  purgeOnNextLoad?: boolean
}

/**
 * @group Model
 */
export class ControllerStorage {
  private readonly accessoryUUID: string
  private initialized = false

  // ----- properties only set in parent storage object ------
  private username?: MacAddress
  private fileCreated = false
  purgeUnidentifiedAccessoryData = true
  // ---------------------------------------------------------

  private trackedControllers: SerializableController[] = [] // used to track controllers before data was loaded from disk
  private controllerData: Record<ControllerIdentifier, ControllerData> = {}
  private restoredAccessories?: Record<string, StoredControllerData[]> // indexed by accessory UUID

  // deserializing a controller updates its characteristics, which can report state changes (its own, or
  // those of another controller listening on a shared service) before the restore is complete.
  // Those must not overwrite the stored data with a partially restored state.
  private restoring = false

  private parent?: ControllerStorage
  private linkedAccessories?: ControllerStorage[]

  private queuedSaveTimeout?: NodeJS.Timeout
  private queuedSaveTime?: number

  public constructor(accessory: Accessory) {
    this.accessoryUUID = accessory.UUID
  }

  private enqueueSaveRequest(timeout = 0): void {
    if (this.parent) {
      this.parent.enqueueSaveRequest(timeout)
      return
    }

    if (!this.username) {
      // a bridged accessory removed from its bridge and a retired storage have nowhere to save to; a timer here would throw in save()
      return
    }

    const plannedTime = Date.now() + timeout

    if (this.queuedSaveTimeout) {
      if (plannedTime <= (this.queuedSaveTime ?? 0)) {
        return
      }

      clearTimeout(this.queuedSaveTimeout)
    }

    this.queuedSaveTimeout = setTimeout(() => {
      this.queuedSaveTimeout = this.queuedSaveTime = undefined
      this.save()
    }, timeout).unref()
    this.queuedSaveTime = Date.now() + timeout
  }

  /**
   * Links a bridged accessory to the ControllerStorage of the bridge accessory.
   *
   * @param accessory
   */
  public linkAccessory(accessory: Accessory): void {
    if (!this.linkedAccessories) {
      this.linkedAccessories = []
    }

    const storage = accessory.controllerStorage
    this.linkedAccessories.push(storage)
    storage.parent = this

    if (storage.initialized) {
      // the accessory was bridged before and removed again; its storage still holds the live controller data
      this.enqueueSaveRequest(100)
      return
    }

    const saved = this.restoredAccessories && this.restoredAccessories[accessory.UUID]
    if (this.initialized) {
      storage.init(saved)
    }

    if (this.restoredAccessories) {
      // the linked storage owns this data now; a copy left here would be saved again after the controller cleared it
      delete this.restoredAccessories[accessory.UUID]
    }
  }

  /**
   * Unlinks a bridged accessory from the ControllerStorage of the bridge accessory, the counterpart of {@link linkAccessory}.
   * Its controller data is no longer saved with the bridge.
   *
   * @param accessory
   */
  public unlinkAccessory(accessory: Accessory): void {
    const storage = accessory.controllerStorage
    const linkedAccessories = this.linkedAccessories
    const index = linkedAccessories?.indexOf(storage) ?? -1
    if (!linkedAccessories || index === -1) {
      return
    }

    linkedAccessories.splice(index, 1)
    storage.parent = undefined

    if (this.initialized) {
      this.enqueueSaveRequest(100)
    }
  }

  public trackController(controller: SerializableController): void {
    controller.setupStateChangeDelegate(this.handleStateChange.bind(this, controller)) // setup delegate

    hksvDebug('trackController acc=%s ctrl=%s initialized=%s',
      this.accessoryUUID, controller.controllerId(), this.initialized)

    if (!this.initialized) { // track controller if data isn't loaded yet
      this.trackedControllers.push(controller)
    } else {
      this.restoreController(controller)
    }
  }

  public untrackController(controller: SerializableController): void {
    const index = this.trackedControllers.indexOf(controller)
    if (index !== -1) { // remove from trackedControllers if storage wasn't initialized yet
      this.trackedControllers.splice(index, 1)
    }

    controller.setupStateChangeDelegate(undefined) // remove association with this storage object

    this.purgeControllerData(controller)
  }

  public purgeControllerData(controller: SerializableController): void {
    delete this.controllerData[controller.controllerId()]

    if (this.initialized) {
      this.enqueueSaveRequest(100)
    }
  }

  private handleStateChange(controller: SerializableController) {
    if (this.restoring) {
      return
    }
    const id = controller.controllerId()
    const serialized = controller.serialize()

    hksvDebug('handleStateChange acc=%s ctrl=%s hasSerialized=%s initialized=%s hasParent=%s',
      this.accessoryUUID, id, !!serialized, this.initialized, !!this.parent)

    if (!serialized) { // can be undefined when controller wishes to delete data
      delete this.controllerData[id]
    } else {
      const controllerData = this.controllerData[id]

      if (!controllerData) {
        this.controllerData[id] = {
          data: serialized,
        }
      } else {
        controllerData.data = serialized
      }
    }

    if (this.initialized) { // only save if data was loaded
      // run save data "async", as handleStateChange call will probably always be caused by a http request
      // this should improve our response time
      this.enqueueSaveRequest(100)
    } else {
      hksvDebug('handleStateChange acc=%s: not enqueuing save — storage not yet initialized', this.accessoryUUID)
    }
  }

  private restoreController(controller: SerializableController) {
    if (!this.initialized) {
      throw new Error('Illegal state. Controller data wasn\'t loaded yet!')
    }

    const controllerData = this.controllerData[controller.controllerId()]

    hksvDebug('restoreController acc=%s ctrl=%s hasStoredData=%s',
      this.accessoryUUID, controller.controllerId(), !!controllerData)

    if (controllerData) {
      const wasRestoring = this.restoring
      this.restoring = true
      try {
        controller.deserialize(controllerData.data)
      } catch (error) {
        console.warn(`Could not initialize controller of type '${controller.controllerId()}' from data stored on disk. Resetting to default: ${errorStack(error) ?? errorMessage(error)}`)
        // the reset must be saved, otherwise the unreadable data stays on disk
        this.restoring = false
        controller.handleFactoryReset()
      } finally {
        this.restoring = wasRestoring
      }
      controllerData.purgeOnNextLoad = undefined

      // State changes are ignored while restoring, so a controller which found its stored data to be of no use any
      // more (like an adaptive lighting schedule which ran out while the accessory was off) could not have it removed.
      if (controller.serialize() === undefined && this.controllerData[controller.controllerId()] === controllerData) {
        delete this.controllerData[controller.controllerId()]
        this.enqueueSaveRequest(100)
      }
    }
  }

  /**
   * Called when this particular Storage object is fed with data loaded from disk.
   * This method is only called once.
   *
   * @param data - array of {@link StoredControllerData}. undefined if nothing was stored on disk for this particular storage object
   */
  private init(data?: StoredControllerData[]) {
    if (this.initialized) {
      throw new Error(`ControllerStorage for accessory ${this.accessoryUUID} was already initialized!`)
    }
    this.initialized = true

    // storing data into our local controllerData Record
    if (data) {
      data.forEach(saved => this.controllerData[saved.type] = saved.controllerData)
    }

    const restoredControllers: ControllerIdentifier[] = []
    this.restoring = true
    try {
      this.trackedControllers.forEach((controller) => {
        this.restoreController(controller)
        restoredControllers.push(controller.controllerId())
      })
    } finally {
      this.restoring = false
    }
    this.trackedControllers.splice(0, this.trackedControllers.length) // clear tracking list

    let purgedData = false
    Object.entries(this.controllerData).forEach(([id, data]) => {
      if (data.purgeOnNextLoad) {
        delete this.controllerData[id]
        purgedData = true
        return
      }

      if (!restoredControllers.includes(id)) {
        data.purgeOnNextLoad = true
      }
    })

    if (purgedData) {
      this.enqueueSaveRequest(500)
    }
  }

  public load(username: MacAddress): void { // will be called once accessory gets published
    if (this.username) {
      throw new Error('ControllerStorage was already loaded!')
    }
    this.username = username

    const key = ControllerStorage.persistKey(username)
    const stored: StorageLayout | undefined = HAPStorage.storage().getItem(key)
    // Entries are removed below as they are handed to their accessories, from a map of the load's own: the removals stay off what the storage
    // answered, whatever the storage hands out, and the next load in this process finds every entry.
    const saved: StorageLayout | undefined = stored && {
      accessories: { ...stored.accessories },
    }

    let ownData
    if (saved) {
      this.fileCreated = true

      ownData = saved.accessories[this.accessoryUUID]
      delete saved.accessories[this.accessoryUUID]
    }

    hksvDebug('load username=%s key=%s fileExisted=%s thisAcc=%s ownEntries=%s otherAccsInFile=%j',
      username,
      key,
      !!saved,
      this.accessoryUUID,
      ownData ? ownData.length : 'none',
      saved
        ? Object.keys(saved.accessories)
        : [])

    this.init(ownData)

    if (this.linkedAccessories) {
      this.linkedAccessories.forEach((linkedStorage) => {
        const savedData = saved && saved.accessories[linkedStorage.accessoryUUID]
        linkedStorage.init(savedData)

        if (saved) {
          delete saved.accessories[linkedStorage.accessoryUUID]
        }
      })
    }

    if (saved && Object.keys(saved.accessories).length > 0) {
      if (!this.purgeUnidentifiedAccessoryData) {
        this.restoredAccessories = saved.accessories // save data for controllers which aren't linked yet
      } else {
        debug('Purging unidentified controller data for bridge %s', username)
      }
    }
  }

  public save(): void {
    if (this.parent) {
      this.parent.save()
      return
    }

    if (!this.initialized) {
      throw new Error('ControllerStorage has not yet been loaded!')
    }
    if (!this.username) {
      throw new Error('Cannot save controllerData for a storage without a username!')
    }

    const accessories: Record<string, Record<ControllerIdentifier, ControllerData>> = {
      [this.accessoryUUID]: this.controllerData,
    }
    if (this.linkedAccessories) { // grab data from all linked storage objects
      this.linkedAccessories.forEach(accessory => accessories[accessory.accessoryUUID] = accessory.controllerData)
    }

    // A copy: what is written here must not end up in the restored data, or an entry that is cleared later comes back
    // with every save. The restored data only holds the accessories which were not seen (again) yet.
    const accessoryData: Record<string, StoredControllerData[]> = { ...this.restoredAccessories }
    Object.entries(accessories).forEach(([uuid, controllerData]) => {
      const entries = Object.entries(controllerData)

      if (entries.length > 0) {
        accessoryData[uuid] = entries.map(([id, data]) => ({
          type: id,
          controllerData: data,
        }))
      }
    })

    const key = ControllerStorage.persistKey(this.username)
    if (Object.keys(accessoryData).length > 0) {
      const saved: StorageLayout = {
        accessories: accessoryData,
      }

      if (hksvDebug.enabled) {
        // Only build the per-accessory controller-id map when the namespace is enabled,
        // since save() runs on every debounced state change.
        hksvDebug('save write %s accs=%j ctrlsPerAcc=%j',
          key,
          Object.keys(accessoryData),
          Object.fromEntries(Object.entries(accessoryData).map(([acc, entries]) => [
            acc,
            entries.map(e => e.type),
          ])))
      }

      this.fileCreated = true
      HAPStorage.storage().setItemSync(key, saved)
    } else if (this.fileCreated) {
      hksvDebug('save remove %s (no controller data left)', key)
      this.fileCreated = false
      HAPStorage.storage().removeItemSync(key)
    }
  }

  /**
   * Retires the storage of an accessory whose data was removed from disk. Its controllers still report their state changes to it, and any save it
   * made would write the removed file again: the queued save is dropped and the username cleared, which makes every later save stop at the username
   * guard, a linked storage's through this one among them.
   *
   * @private
   */
  retire(): void {
    if (this.queuedSaveTimeout) {
      clearTimeout(this.queuedSaveTimeout)
      this.queuedSaveTimeout = this.queuedSaveTime = undefined
    }

    this.username = undefined
  }

  static persistKey(username: MacAddress): string {
    return util.format('ControllerStorage.%s.json', username.replace(/:/g, '').toUpperCase())
  }

  static remove(username: MacAddress): void {
    const key = ControllerStorage.persistKey(username)
    HAPStorage.storage().removeItemSync(key)
  }
}
