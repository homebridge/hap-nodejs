import type { HAPStore } from './HAPStorage.js'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { AccessoryInfo } from './AccessoryInfo.js'
import { HAPStorage } from './HAPStorage.js'
import { IdentifierCache } from './IdentifierCache.js'
import { RecordingProvisioning } from './RecordingProvisioning.js'

const USERNAME = 'AA:BB:CC:DD:EE:01'

// A store that keeps every record in memory and saves at its return, as an application's own key-value store can.
function memoryStore(): HAPStore & { readonly values: Map<string, unknown> } {
  const values = new Map<string, unknown>()
  return {
    values,
    getItem: key => values.get(key),
    setItem: async (key, value) => {
      values.set(key, JSON.parse(JSON.stringify(value)))
    },
    removeItem: async (key) => {
      values.delete(key)
    },
    settled: async () => {},
    idle: async () => {},
    markUnreadable: (key) => {
      values.set(`.${key}.unreadable`, values.get(key))
      values.delete(key)
    },
  }
}

describe('hAPStorage.setStorage', () => {
  describe('its checks', () => {
    it('refuses a store that lacks a method, naming each one it lacks', () => {
      const storage = new HAPStorage()
      const full = memoryStore()
      const older = { getItem: full.getItem, setItem: full.setItem, removeItem: full.removeItem }

      expect(() => storage.setStorage(older as unknown as HAPStore))
        .toThrow(new TypeError('The store handed to HAPStorage.setStorage() has no settled, idle, markUnreadable. See HAPStore for what each one does.'))
    })

    it('refuses what is not a store at all', () => {
      const storage = new HAPStorage()

      expect(() => storage.setStorage(undefined as unknown as HAPStore)).toThrow(TypeError)
    })

    it('hands out the store it was given, and takes no second one', () => {
      const storage = new HAPStorage()
      const store = memoryStore()

      storage.setStorage(store)
      expect(storage.storage()).toBe(store)
      expect(() => storage.setStorage(memoryStore())).toThrow('Cannot change storage after it has already been initialized!')
      expect(() => storage.setCustomStoragePath('/tmp')).toThrow('HAPStorage.setStorage() handed over a store of its own')
    })

    it('takes no store once a storage path is set', () => {
      const storage = new HAPStorage()
      storage.setCustomStoragePath('/tmp')

      expect(() => storage.setStorage(memoryStore())).toThrow('HAPStorage.setCustomStoragePath() set a storage path')
    })
  })

  describe('the library on a store of its own', () => {
    let store: ReturnType<typeof memoryStore>
    let saved: { customStoragePath?: string, customStore?: HAPStore }

    beforeEach(() => {
      // the suite's setup gave the shared instance a storage path; hand the shared instance a store in its place for this row alone
      // @ts-expect-error: private access
      const instance = HAPStorage.INSTANCE as { customStoragePath?: string, customStore?: HAPStore }
      saved = { customStoragePath: instance.customStoragePath, customStore: instance.customStore }
      instance.customStoragePath = undefined
      store = memoryStore()
      HAPStorage.setStorage(store)
    })

    afterEach(() => {
      // @ts-expect-error: private access
      Object.assign(HAPStorage.INSTANCE, saved)
    })

    it('keeps every record the library saves in that store', async () => {
      const cache = new IdentifierCache(USERNAME)
      cache.getAID('accessory-1')
      await cache.save()
      await cache.save() // unchanged: the library asks for settled()
      expect(store.values.has('IdentifierCache.AABBCCDDEE01.json')).toBe(true)
      expect(IdentifierCache.load(USERNAME)).toBeDefined()

      const info = AccessoryInfo.create(USERNAME)
      info.displayName = 'Camera'
      await info.save()
      expect(AccessoryInfo.load(USERNAME)?.displayName).toBe('Camera')

      await RecordingProvisioning.saveMarks(USERNAME, 'camera-1', { clipMark: 1n, sequenceMark: 1n })
      await RecordingProvisioning.saveMarks(USERNAME, 'camera-1', { clipMark: 1n, sequenceMark: 1n })
      expect(store.values.has('RecordingProvisioning.AABBCCDDEE01.json')).toBe(true)

      await HAPStorage.storage().idle()
      await AccessoryInfo.remove(USERNAME)
      expect(store.values.has('AccessoryInfo.AABBCCDDEE01.json')).toBe(false)
    })

    it('asks the store to set aside a record of the wrong kind', () => {
      store.values.set('IdentifierCache.AABBCCDDEE01.json', { nope: 1 })

      expect(IdentifierCache.load(USERNAME)).toBeNull()
      expect(store.values.has('IdentifierCache.AABBCCDDEE01.json')).toBe(false)
      expect(store.values.get('.IdentifierCache.AABBCCDDEE01.json.unreadable')).toEqual({ nope: 1 })
    })
  })
})
