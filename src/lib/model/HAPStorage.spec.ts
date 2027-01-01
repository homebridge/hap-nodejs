import type { Mock } from 'node:test'

import type { PublishInfo } from '../Accessory.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { HAPStore } from './HAPStorage.js'

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { callArguments } from '../../test-utils/callArguments.js'
import { createCameraControllerOptions } from '../../test-utils/cameraFixtures.js'
import { afterRow } from '../../test-utils/runner/afterRow.js'
import { deferred, settle, until } from '../../test-utils/settle.js'
import { memoryStore } from '../../test-utils/storeFixtures.js'
import { Accessory, Categories, MDNSAdvertiser } from '../Accessory.js'
import { Bridge } from '../Bridge.js'
import { CameraController } from '../controller/index.js'
import { EventedHTTPServer } from '../util/eventedhttp.js'
import * as uuid from '../util/uuid.js'
import { AccessoryInfo, PermissionTypes } from './AccessoryInfo.js'
import { ControllerStorage } from './ControllerStorage.js'
import { HAPFileStorage } from './HAPFileStorage.js'
import { HAPStorage } from './HAPStorage.js'
import { IdentifierCache } from './IdentifierCache.js'
import { RecordingProvisioning } from './RecordingProvisioning.js'

describe('HAPStorage', () => {
  let storagePath: string

  beforeEach(() => {
    storagePath = fs.mkdtempSync(path.join(os.tmpdir(), 'hap-nodejs-storage-test-'))
  })

  afterEach(() => {
    fs.rmSync(storagePath, { recursive: true, force: true })
  })

  describe('storage', () => {
    it('should init storage correctly and only once', () => {
      const storage = new HAPStorage()
      storage.setCustomStoragePath(storagePath)

      // @ts-expect-error: private access
      assert.equal(storage.localStore, undefined)
      const localStore = storage.storage() // init first time
      assert.ok(localStore instanceof HAPFileStorage)

      // @ts-expect-error: private access
      assert.notEqual(storage.localStore, undefined)
      const localStore2 = storage.storage() // must not init a second time
      assert.equal(localStore2, localStore)
    })

    it('should fail again, and not hand out an empty store, after the first init failed', () => {
      fs.writeFileSync(path.join(storagePath, 'AccessoryInfo.AABBCCDDEEFF.json'), JSON.stringify({ displayName: 'Paired' }))
      const storage = new HAPStorage()
      storage.setCustomStoragePath(storagePath)

      const readFileSync = mock.method(fs, 'readFileSync', () => {
        throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' })
      })
      try {
        assert.throws(() => storage.storage(), (error: Error) => error.message.includes('EIO'))
        assert.throws(() => storage.storage(), (error: Error) => error.message.includes('EIO')) // returned a store with nothing loaded before
      } finally {
        readFileSync.mock.restore()
      }

      // once the files can be read, the saved data is there
      assert.deepEqual(storage.storage().getItem('AccessoryInfo.AABBCCDDEEFF.json'), { displayName: 'Paired' })
    })

    it('should refuse a relative custom path on every call', () => {
      const storage = new HAPStorage()
      storage.setCustomStoragePath('relative/dir')

      assert.throws(() => storage.storage())
      assert.throws(() => storage.storage()) // fell back to "persist" in the working directory before
    })

    it('should init into the default \'persist\' directory when no custom path was set', () => {
      const storage = new HAPStorage()

      const previousCwd = process.cwd()
      try {
        process.chdir(storagePath)
        const localStore = storage.storage()

        assert.ok(localStore instanceof HAPFileStorage)
        assert.equal(fs.statSync(path.join(storagePath, 'persist')).isDirectory(), true)
      } finally {
        process.chdir(previousCwd)
      }
    })
  })

  describe('setCustomStoragePath', () => {
    it('should init storage correctly with custom storage path', () => {
      const storage = new HAPStorage()

      const customPath = path.join(storagePath, 'custom')
      storage.setCustomStoragePath(customPath)
      const localStore = storage.storage()

      assert.equal(fs.statSync(customPath).isDirectory(), true)

      localStore.setItemSync('key.json', { foo: 1 })
      assert.deepEqual(fs.readFileSync(path.join(customPath, 'key.json'), 'utf8'), '{"foo":1}')
    })

    it('should reject setCustomStoragePath after storage has already been initialized', () => {
      const storage = new HAPStorage()
      storage.setCustomStoragePath(storagePath)

      storage.storage()
      assert.throws(() => storage.setCustomStoragePath('customPath'), Error)
    })
  })

  describe('setStore', () => {
    const USERNAME = 'AB:CD:EF:00:33:44'
    const ADMIN = 'AB:CD:EF:00:33:45'

    const PUBLISH_INFO: PublishInfo = {
      advertiser: MDNSAdvertiser.BONJOUR,
      category: Categories.OTHER,
      pincode: '031-45-154',
      username: USERNAME,
    }

    // The key of each record the library keeps under the username.
    const USERNAME_KEYS = [
      AccessoryInfo,
      IdentifierCache,
      ControllerStorage,
      RecordingProvisioning,
    ].map(record => record.persistKey(USERNAME))

    // The class typed to reach its private and read-only instance, which a row swaps for the HAPStorage it gave a store.
    const processStorage = HAPStorage as unknown as { INSTANCE: HAPStorage }

    // Makes a new HAPStorage given the store the process's one for the row, as in a process that gave the library that store: the library's records
    // reach the store, and a call on the static storage() throws as it would there. The process's own is put back once the row has finished.
    function useStore(store: HAPStore): void {
      const storage = new HAPStorage()
      storage.setStore(store)
      const previous = processStorage.INSTANCE
      processStorage.INSTANCE = storage
      afterRow(() => {
        processStorage.INSTANCE = previous
      })
    }

    // The key a damaged record's copy is saved under: a dot, the record's key, `.corrupt-` and the time in milliseconds.
    function copyKey(key: string): RegExp {
      return new RegExp(`^\\.${key.replaceAll('.', '\\.')}\\.corrupt-\\d+$`)
    }

    // Runs the call with the working directory changed to the row's temporary folder, and changes it back.
    function inStoragePath<T>(call: () => T): T {
      const previousCwd = process.cwd()
      try {
        process.chdir(storagePath)

        return call()
      } finally {
        process.chdir(previousCwd)
      }
    }

    afterEach(() => {
      mock.reset()
    })

    for (const [described, given, lacking] of [
      ['no method', {}, 'getItem, setItem, and removeItem functions'],
      ['null', null, 'getItem, setItem, and removeItem functions'],
      [
        'getItem alone',
        {
          getItem: (): unknown => undefined,
        },
        'setItem and removeItem functions',
      ],
      [
        'removeItem as a number',
        {
          ...memoryStore(),
          removeItem: 1,
        },
        'removeItem function',
      ],
    ]) {
      it(`should refuse a store with ${described}, naming what it lacks, and then take a whole store`, () => {
        const storage = new HAPStorage()

        assert.throws(
          () => storage.setStore(given as unknown as HAPStore),
          (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
            `HAPStorage.setStore() takes a store that implements HAPStore, and the store given has no ${lacking}.`,
          )),
        )
        assert.doesNotThrow(() => storage.setStore(memoryStore()))
      })
    }

    it('should refuse a second store', () => {
      const storage = new HAPStorage()
      storage.setStore(memoryStore())

      assert.throws(
        () => storage.setStore(memoryStore()),
        (thrown: unknown) => isDeepStrictEqual(thrown, new Error('HAPStorage.setStore() takes one store in a process, and this process gave it one already.')),
      )
    })

    it('should refuse a store once a storage path is set', () => {
      const storage = new HAPStorage()
      storage.setCustomStoragePath(storagePath)

      assert.throws(
        () => storage.setStore(memoryStore()),
        (thrown: unknown) => isDeepStrictEqual(thrown, new Error(
          'HAPStorage.setStore() takes no store in a process that set a storage path through HAPStorage.setCustomStoragePath().',
        )),
      )
    })

    it('should refuse a store once the library\'s files are in use', () => {
      const storage = new HAPStorage()
      inStoragePath(() => storage.storage())

      assert.throws(
        () => storage.setStore(memoryStore()),
        (thrown: unknown) => isDeepStrictEqual(thrown, new Error(
          'HAPStorage.setStore() takes no store once HAP-NodeJS\'s store is in use, and this process keeps its records in HAP-NodeJS\'s files.',
        )),
      )
    })

    it('should refuse a storage path once a store is given', () => {
      const storage = new HAPStorage()
      storage.setStore(memoryStore())

      assert.throws(
        () => storage.setCustomStoragePath(storagePath),
        (thrown: unknown) => isDeepStrictEqual(thrown, new Error(
          'HAPStorage.setCustomStoragePath() takes no path in a process that gave HAP-NodeJS a store of its own through HAPStorage.setStore().',
        )),
      )
    })

    it('should answer no file store once a store is given, keep a record in the store and make no folder in the working directory', async () => {
      const store = memoryStore()
      const storage = new HAPStorage()
      storage.setStore(store)

      inStoragePath(() => {
        assert.throws(
          () => storage.storage(),
          (thrown: unknown) => isDeepStrictEqual(thrown, new Error(
            'HAPStorage.storage() answers HAP-NodeJS\'s file store, which a process that gave HAP-NodeJS a store of its own through HAPStorage.setStore() does not have.',
          )),
        )
      })
      await storage.records().setItem('key.json', { a: 1 })

      assert.deepEqual(store.values.get('key.json'), { a: 1 })
      assert.equal(fs.existsSync(path.join(storagePath, 'persist')), false)
    })

    it('should refuse a store in the process the suite runs in, whose setup set a storage path', () => {
      assert.throws(
        () => HAPStorage.setStore(memoryStore()),
        (thrown: unknown) => isDeepStrictEqual(thrown, new Error(
          'HAPStorage.setStore() takes no store in a process that set a storage path through HAPStorage.setCustomStoragePath().',
        )),
      )
    })

    it('should refuse the static storage() and save through the static records() into the store in a process that gave a store', async () => {
      const store = memoryStore()
      useStore(store)

      assert.throws(
        () => HAPStorage.storage(),
        (thrown: unknown) => isDeepStrictEqual(thrown, new Error(
          'HAPStorage.storage() answers HAP-NodeJS\'s file store, which a process that gave HAP-NodeJS a store of its own through HAPStorage.setStore() does not have.',
        )),
      )
      await HAPStorage.records().setItem('key.json', { a: 1 })

      assert.deepEqual(store.values.get('key.json'), { a: 1 })
    })

    it('should save the pairing record into a given store, load it in the next process and remove it', async () => {
      const store = memoryStore()
      useStore(store)
      const info = AccessoryInfo.create(USERNAME)
      const key = AccessoryInfo.persistKey(USERNAME)

      await info.save()
      assert.partialDeepStrictEqual(store.values.get(key), {
        signPk: info.signPk.toString('hex'),
        signSk: info.signSk.toString('hex'),
      })

      useStore(memoryStore(store.values))
      const loaded = AccessoryInfo.load(USERNAME)
      assert.deepEqual(loaded?.signPk, info.signPk)
      assert.deepEqual(loaded?.signSk, info.signSk)

      await AccessoryInfo.remove(USERNAME)
      assert.equal(store.values.has(key), false)
    })

    it('should save the identifier record into a given store, load it in the next process and remove it', async () => {
      const store = memoryStore()
      useStore(store)
      const cache = new IdentifierCache(USERNAME)
      const aid = cache.getAID('accessory')
      const key = IdentifierCache.persistKey(USERNAME)

      await cache.save()
      assert.deepEqual(store.values.get(key), { cache: cache._cache })

      useStore(memoryStore(store.values))
      assert.equal(IdentifierCache.load(USERNAME)?.getAID('accessory'), aid)

      await IdentifierCache.remove(USERNAME)
      assert.equal(store.values.has(key), false)
    })

    it('should settle an identifier record saved again unchanged over a given store, which receives the first save alone', async () => {
      const store = memoryStore()
      useStore(store)
      const cache = new IdentifierCache(USERNAME)
      cache.getAID('accessory')

      assert.equal(await cache.save(), undefined)
      assert.equal(await cache.save(), undefined)

      assert.deepEqual(callArguments(store.setItem), [
        [
          IdentifierCache.persistKey(USERNAME),
          { cache: cache._cache },
        ],
      ])
    })

    for (const [record, key, load, save] of [
      [
        'pairing record',
        AccessoryInfo.persistKey(USERNAME),
        (): unknown => AccessoryInfo.load(USERNAME),
        (): Promise<void> => AccessoryInfo.create(USERNAME).save(),
      ],
      [
        'identifier record',
        IdentifierCache.persistKey(USERNAME),
        (): unknown => IdentifierCache.load(USERNAME),
        (): Promise<void> => new IdentifierCache(USERNAME).save(),
      ],
    ] as [string, string, () => unknown, () => Promise<void>][]) {
      it(`should load no ${record} from a given store holding no record of its kind, and save its copy before a created record`, async () => {
        const warn = mock.method(console, 'warn', () => undefined)
        const store = memoryStore(new Map([
          [
            key,
            { oops: true },
          ],
        ]))
        useStore(store)

        assert.equal(load(), null)
        assert.deepEqual(callArguments(warn), [
          [`HAP-NodeJS WARNING: The entry '${key}' of the application's store holds no record HAP-NodeJS can use and `
            + 'was ignored. What it stored is treated as missing. It is kept under a new name before anything is saved in its place.'],
        ])

        await save()

        const [[copy], [, created]] = callArguments(store.setItem)

        assert.deepEqual(callArguments(store.setItem), [
          [
            copy,
            { oops: true },
          ],
          [
            key,
            created,
          ],
        ])
        assert.match(copy, copyKey(key))
        assert.notEqual(created, undefined)
        assert.notEqual(created, null)
      })
    }

    it('should load the controller record from a given store, save it with its purge mark and remove it', async () => {
      const accessory = new Accessory('Controlled', uuid.generate('hap-storage-set-store-controller'))
      const key = ControllerStorage.persistKey(USERNAME)
      // The record as stored: the data of a controller the accessory does not have, with the mark that purges it at the next load where one is given.
      const stored = (purgeOnNextLoad?: true): unknown => ({
        accessories: {
          [accessory.UUID]: [
            {
              controllerData: {
                data: { level: 1 },
                purgeOnNextLoad,
              },
              type: 'unclaimed',
            },
          ],
        },
      })
      const store = memoryStore(new Map([
        [
          key,
          stored(),
        ],
      ]))
      useStore(store)
      const storage = new ControllerStorage(accessory)

      // no controller claims the stored data at the load, which marks it to be purged at the next load
      storage.load(USERNAME)
      await storage.save()
      assert.deepEqual(store.values.get(key), stored(true))

      await ControllerStorage.remove(USERNAME)
      assert.equal(store.values.has(key), false)
    })

    it('should save the recording provisioning record into a given store, load it in the next process and remove it', async () => {
      const store = memoryStore()
      useStore(store)
      const accessoryUUID = uuid.generate('hap-storage-set-store-camera')
      const key = RecordingProvisioning.persistKey(USERNAME)

      await RecordingProvisioning.save(USERNAME, accessoryUUID, { clipMark: 9n, sequenceMark: 4n })
      assert.deepEqual(store.values.get(key), {
        accessories: {
          [accessoryUUID]: { clipMark: '9', sequenceMark: '4' },
        },
      })

      useStore(memoryStore(store.values))
      assert.deepEqual(RecordingProvisioning.load(USERNAME, accessoryUUID), { clipMark: 9n, sequenceMark: 4n })

      await RecordingProvisioning.remove(USERNAME)
      assert.equal(store.values.has(key), false)
    })

    it('should save a clear of a camera\'s credential into a given store holding the recording provisioning record, its marks kept', async () => {
      const accessoryUUID = uuid.generate('hap-storage-set-store-clear')
      const key = RecordingProvisioning.persistKey(USERNAME)
      const store = memoryStore(new Map([
        [
          key,
          {
            accessories: {
              [accessoryUUID]: {
                ca: '01',
                certificate: '02',
                clipMark: '9',
                privateKey: '03',
                sequenceMark: '4',
              },
            },
          },
        ],
      ]))
      useStore(store)

      assert.equal(await RecordingProvisioning.clearProvisioning(USERNAME, accessoryUUID), undefined)

      assert.deepEqual(callArguments(store.setItem), [
        [
          key,
          {
            accessories: {
              [accessoryUUID]: { clipMark: '9', sequenceMark: '4' },
            },
          },
        ],
      ])
    })

    it('should settle a removal of a camera\'s entry the recording provisioning record does not hold, saving and removing nothing in a given store', async () => {
      const store = memoryStore(new Map([
        [
          RecordingProvisioning.persistKey(USERNAME),
          {
            accessories: {
              [uuid.generate('hap-storage-set-store-other-camera')]: { clipMark: '9' },
            },
          },
        ],
      ]))
      useStore(store)

      assert.equal(await RecordingProvisioning.removeEntry(USERNAME, uuid.generate('hap-storage-set-store-camera')), undefined)

      assert.equal(store.setItem.mock.callCount(), 0)
      assert.equal(store.removeItem.mock.callCount(), 0)
    })

    for (const key of USERNAME_KEYS) {
      it(`should have unpublish settle only once a given store has saved the record ${key}, whose last save to it failed`, async () => {
        const warn = mock.method(console, 'warn', () => undefined)
        const store = memoryStore()
        useStore(store)
        const accessory = new Accessory('Unpublished', uuid.generate('hap-storage-set-store-unpublish'))
        accessory._accessoryInfo = AccessoryInfo.create(USERNAME)
        const held = deferred()
        store.setItem.mock.mockImplementationOnce(async () => {
          throw new Error('The store is full.')
        }, store.setItem.mock.callCount())
        store.setItem.mock.mockImplementationOnce(async (_, value) => {
          await held.promise
          store.values.set(key, value)
        }, store.setItem.mock.callCount() + 1)

        await assert.rejects(HAPStorage.records().setItem(key, { a: 1 }), (error: Error) => error.message.includes('The store is full.'))
        let unpublished = false
        const unpublishing = accessory.unpublish().then(() => {
          unpublished = true
        })
        await settle()

        assert.equal(unpublished, false)
        assert.deepEqual(callArguments(store.setItem), [
          [
            key,
            { a: 1 },
          ],
          [
            key,
            { a: 1 },
          ],
        ])

        held.resolve()
        await unpublishing
        assert.deepEqual(store.values.get(key), { a: 1 })
        assert.equal(warn.mock.callCount(), 1)
      })
    }

    it('should have destroy settle only once a given store has removed the records', async () => {
      const store = memoryStore()
      useStore(store)
      const accessory = new Accessory('Destroyed', uuid.generate('hap-storage-set-store-destroy'))
      const info = AccessoryInfo.create(USERNAME)
      accessory._accessoryInfo = info
      await info.save()
      const held = deferred()
      store.removeItem.mock.mockImplementation(async (key) => {
        await held.promise
        store.values.delete(key)
      })

      let destroyed = false
      const destroying = accessory.destroy().then(() => {
        destroyed = true
      })
      await settle()

      assert.equal(destroyed, false)

      held.resolve()
      await destroying
      assert.equal(store.values.has(AccessoryInfo.persistKey(USERNAME)), false)
    })

    for (const [described, unreadable] of [
      [
        'every key',
        (): boolean => true,
      ],
      [
        'the recording provisioning record\'s key alone',
        (key: string): boolean => key === RecordingProvisioning.persistKey(USERNAME),
      ],
    ] as [string, (key: string) => boolean][]) {
      it(`should reject a publish over a given store whose getItem throws for ${described} with that error, and save or remove nothing`, async () => {
        const store = memoryStore()
        useStore(store)
        store.getItem.mock.mockImplementation((key) => {
          if (unreadable(key)) {
            throw new Error('The store cannot read.')
          }

          return store.values.get(key)
        })
        const accessory = new Accessory('Unread', uuid.generate('hap-storage-set-store-publish'))

        await assert.rejects(accessory.publish(PUBLISH_INFO), (error: Error) => error.message.includes('The store cannot read.'))
        await settle()

        assert.equal(store.setItem.mock.callCount(), 0)
        assert.equal(store.removeItem.mock.callCount(), 0)
        assert.equal(accessory._accessoryInfo, undefined)
      })
    }

    it('should ask a given store for nothing after a publish, at a camera\'s context, its removal from the bridge, an unpairing, the unpublish and '
      + 'the destroy', async () => {
      mock.method(EventedHTTPServer, 'destroyExistingConnectionsAfterUnpair', () => undefined)
      const store = memoryStore()
      useStore(store)
      const bridge = new Bridge('Bridge', uuid.generate('hap-storage-set-store-bridge'))
      const camera = new Accessory('Camera', uuid.generate('hap-storage-set-store-bridged-camera'))
      camera.configureController(new CameraController(createCameraControllerOptions()))
      const callback = mock.fn()

      await bridge.publish(PUBLISH_INFO)
      bridge._accessoryInfo!.addPairedClient(ADMIN, crypto.randomBytes(32), PermissionTypes.ADMIN)
      await bridge._accessoryInfo!.save()
      store.getItem.mock.resetCalls()
      store.getItem.mock.mockImplementation(() => {
        throw new Error('The store cannot read.')
      })

      // the camera's first context carries the bridge's username, at which a camera with no recording of its own clears its provisioning entry
      assert.doesNotThrow(() => bridge.addBridgedAccessory(camera))
      assert.doesNotThrow(() => bridge.removeBridgedAccessory(camera))
      // @ts-expect-error: private access
      bridge.handleRemovePairing({ username: ADMIN } as HAPConnection, ADMIN, callback)
      await until(() => callback.mock.callCount() > 0)
      await bridge.unpublish()
      await bridge.destroy()

      assert.deepEqual(callArguments(callback), [
        [0],
      ])
      assert.equal(store.getItem.mock.callCount(), 0)
      assert.equal(bridge._accessoryInfo, undefined)
      assert.equal(store.values.size, 0)
    })

    it('should remove every record of a username from a given store without asking it for any', async () => {
      const store = memoryStore(new Map(USERNAME_KEYS.map(key => [
        key,
        { a: 1 },
      ])))
      useStore(store)

      Accessory.cleanupAccessoryData(USERNAME)
      await HAPStorage.records().idle()

      assert.deepEqual(callArguments(store.removeItem).map(([key]) => key).sort(), [...USERNAME_KEYS].sort())
      assert.equal(store.getItem.mock.callCount(), 0)
      assert.equal(store.values.size, 0)
    })
  })

  describe('persist directory permissions (#1028)', () => {
    let warnSpy: Mock<(...args: any[]) => any>
    let unwritableDir: string

    beforeEach(() => {
      warnSpy = mock.method(console, 'warn', () => undefined)
      unwritableDir = path.join(storagePath, 'perm-check')
    })

    afterEach(() => {
      warnSpy.mock.restore()
      try {
        // the outer afterEach removes storagePath; make it removable again first
        fs.chmodSync(unwritableDir, 0o700)
      } catch {
        // never created
      }
    })

    // root may write to a directory whatever its mode, so for root the directory is writable and no warning is right
    it('warns when the persist directory is not writable', { skip: process.getuid?.() === 0 }, () => {
      fs.mkdirSync(unwritableDir, { recursive: true })
      fs.chmodSync(unwritableDir, 0o500) // read + execute, no write

      const storage = new HAPStorage()
      storage.setCustomStoragePath(unwritableDir)
      storage.storage()

      assert.ok(callArguments(warnSpy).some(([line, ...rest]) => typeof line === 'string' && line.includes('is not writable') && rest.length === 0))
      assert.ok(callArguments(warnSpy).some(([line, ...rest]) => typeof line === 'string' && line.includes(unwritableDir) && rest.length === 0))
    })

    it('does not warn when the persist directory is writable', () => {
      fs.mkdirSync(unwritableDir, { recursive: true })

      const storage = new HAPStorage()
      storage.setCustomStoragePath(unwritableDir)
      storage.storage()

      assert.equal(warnSpy.mock.callCount(), 0)
    })

    it('does not warn when the directory did not exist beforehand', () => {
      // HAPFileStorage creates a missing directory during init, so by the time
      // the check runs it exists and is writable. Warning on a fresh install
      // would be noise, which is why this holds that it stays silent.
      const storage = new HAPStorage()
      storage.setCustomStoragePath(path.join(unwritableDir, 'does', 'not', 'exist'))
      storage.storage()

      assert.equal(warnSpy.mock.callCount(), 0)
    })

    it('reads the directory HAPFileStorage resolved, not just the requested one', () => {
      // The check reads the resolved `dir` off the HAPFileStorage instance
      // rather than recomputing it, so it must match what init actually used.
      fs.mkdirSync(unwritableDir, { recursive: true })

      const storage = new HAPStorage()
      storage.setCustomStoragePath(unwritableDir)
      const localStore = storage.storage()

      assert.equal((localStore as unknown as { dir?: string }).dir, unwritableDir)
    })

    it('does not warn on a default init with no custom path', () => {
      // With no custom path HAPFileStorage uses `persist` relative to the
      // working directory and creates it writable, so the check stays silent.
      const previousCwd = process.cwd()
      try {
        process.chdir(storagePath)
        const storage = new HAPStorage()
        storage.storage()

        assert.equal(warnSpy.mock.callCount(), 0)
      } finally {
        process.chdir(previousCwd)
      }
    })
  })
})
