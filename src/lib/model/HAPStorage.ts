/* global NodeJS */
import type { RecordStore } from './RecordStore.js'

import { accessSync, constants } from 'node:fs'

import { nounFor } from '../util/counted.js'
import { ApplicationRecordStore } from './ApplicationRecordStore.js'
import { HAPFileStorage } from './HAPFileStorage.js'

// The methods a store given to HAPStorage.setStore holds, each as a function.
const STORE_METHODS = ['getItem', 'setItem', 'removeItem'] as const

// Joins the methods a refused store lacks into one phrase.
const METHOD_LIST = new Intl.ListFormat('en', { type: 'conjunction' })

/**
 * A store an application keeps the library's records in, in place of the library's own files, given to the library through
 * {@link HAPStorage.setStore} before the library first uses its store.
 *
 * The library keeps its own copy of each record in memory, in front of the store. It asks {@link getItem} for a record the first time it reads it,
 * which for every record stored under an accessory's username is when the accessory is published, and answers every later read from that copy, which
 * is why the store is loaded before it is given and why a change made to the store directly afterwards is not seen. A record the library saves or
 * removes before it has read it is not asked for: the save or the removal reaches the store, and the library's copy holds the record from then on.
 *
 * A save changes the library's copy at once and reaches the store in the background through {@link setItem} or {@link removeItem}, one call at a time.
 * Each promise the store answers must settle: the library makes its next call only once the last has settled, and a promise that never settles holds
 * back every later save. Saves of one record reach the store in the order they were made, and a burst of them reaches it as its newest state alone. A
 * save that rejects is warned of once, and tried again at the record's next save and when its accessory is unpublished.
 *
 * The removal of an accessory's data, at its `destroy()` or through `Accessory.cleanupAccessoryData()`, asks {@link removeItem} for each record the library
 * keeps under the accessory's username, whether the store holds it or not. One of these that rejects is warned of each time, and is not tried again.
 *
 * Keys are opaque strings the library chooses. A value is a JSON value, which the store may keep as given, since the library keeps nothing of it.
 * Where the value the store holds for an accessory's pairing record or its identifier cache is no record of its kind, or a value the library reads has
 * no JSON form, the library starts the record anew and, before it saves over it, saves a copy under one more key, a dot, the record's key, `.corrupt-`
 * and the time in milliseconds, which it never reads. The copy is the value's JSON form, or the value itself where it has none. The copies are the
 * application's to remove: the library removes none, the removal of the accessory's data leaves them, and a copy can hold the accessory's keys.
 *
 * Nothing can be saved at the process's exit, which is why an application that gives the library a store awaits the `unpublish()` of each accessory it
 * published before it exits. The library warns at the exit of every record still waiting to be saved.
 *
 * @group Model
 */
export interface HAPStore {
  /**
   * Answers at once the value last saved under the key, or `undefined` where none is. A promise is refused, because the library reads a record within
   * the call that reads it first. A store that cannot read a value throws rather than answering `undefined`, which would read as no record and be saved
   * over: the throw fails that call, an accessory's publish rejecting with it, and the key is asked for again at its next read.
   *
   * @param key - The record's key.
   */
  getItem(key: string): unknown

  /**
   * Saves a value under the key.
   *
   * @param key - The record's key.
   * @param value - A JSON value, which the store may keep as given. Under the key of a damaged record's copy it is that record's JSON form, or the
   * value the store itself answered where it has none.
   * @returns A promise which settles once the value is saved and rejects where it could not be saved.
   */
  setItem(key: string, value: unknown): Promise<void>

  /**
   * Removes the value saved under the key, where one is. The library also asks it for a key with no value, which is already as asked and settles.
   *
   * @param key - The record's key.
   * @returns A promise which settles once no value is saved under the key, one that held none among them, and rejects where a value could not be removed.
   */
  removeItem(key: string): Promise<void>
}

/**
 * @group Model
 */
export class HAPStorage {
  private static readonly INSTANCE = new HAPStorage()

  private localStore?: HAPFileStorage
  private customStoragePath?: string
  private applicationStore?: ApplicationRecordStore

  /**
   * The library's file store, which keeps its records in the folder {@link setCustomStoragePath} set, or in `persist` in the working directory. It is
   * built at the first call and kept once it has read its files. A process that gave the library a store of its own through {@link setStore} has no file
   * store, and the call throws.
   */
  public static storage(): HAPFileStorage {
    return this.INSTANCE.storage()
  }

  /**
   * Sets the folder the library keeps its records in, an absolute path, in place of `persist` in the working directory. The process chooses once,
   * before the library first uses its store: a path is refused once the library's store is in use and in a process that gave the library a store of its
   * own through {@link setStore}, and a path set again before then replaces the one before it.
   *
   * @param path - The folder's absolute path.
   */
  public static setCustomStoragePath(path: string): void {
    this.INSTANCE.setCustomStoragePath(path)
  }

  /**
   * Gives the library a store of its own to keep its records in, in place of the library's files. The process chooses once, before the library first
   * uses its store: a store is refused in a process that set a path through {@link setCustomStoragePath}, a second store is refused, and a store is
   * refused once the library's store is in use. An application that gives a store awaits each published accessory's `unpublish()` before it exits.
   *
   * @param store - The application's store.
   * @throws TypeError for a store whose `getItem`, `setItem` or `removeItem` is not a function.
   */
  public static setStore(store: HAPStore): void {
    this.INSTANCE.setStore(store)
  }

  /**
   * The store every record of the library reads and saves through: the application's where one was given, and the library's file store otherwise.
   *
   * @private
   */
  public static records(): RecordStore {
    return this.INSTANCE.records()
  }

  public storage(): HAPFileStorage {
    if (this.applicationStore) {
      throw new Error('HAPStorage.storage() answers HAP-NodeJS\'s file store, which a process that gave HAP-NodeJS a store of its own '
        + 'through HAPStorage.setStore() does not have.')
    }

    if (!this.localStore) {
      const localStore = new HAPFileStorage()

      if (this.customStoragePath) {
        localStore.initSync({
          dir: this.customStoragePath,
        })
      } else {
        localStore.initSync()
      }

      // Only kept once it has read its files. A store whose init failed has nothing loaded, and returning it
      // on the next call would make a paired accessory look new, and its saved identity be overwritten.
      this.localStore = localStore

      this.checkStorageIsWritable()
    }

    return this.localStore
  }

  /**
   * The store every record of the library reads and saves through: the application's where one was given, and the library's file store otherwise.
   *
   * @private
   */
  public records(): RecordStore {
    return this.applicationStore ?? this.storage()
  }

  /**
   * Warn early if the persist directory cannot be written to.
   *
   * Without this the first sign of trouble is a publish failing with an
   * unrelated-looking error, which is what happens when a container that
   * previously ran as root is switched to a non-root user and the existing
   * AccessoryInfo/IdentifierCache files stay owned by root.
   *
   * Only warns — an unwritable directory is not necessarily fatal at this
   * point, and throwing here would break consumers that never write.
   */
  private checkStorageIsWritable(): void {
    // HAPFileStorage resolves its directory during init and keeps it private;
    // read that rather than recomputing it, falling back to whatever we asked
    // for if the shape ever changes.
    const dir: string | undefined = (this.localStore as unknown as { dir?: string })?.dir
      ?? this.customStoragePath

    if (!dir) {
      return
    }

    try {
      accessSync(dir, constants.W_OK)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code

      // Only a permission problem is worth warning about. A missing directory
      // is not: HAPFileStorage creates it during init, so ENOENT here means we
      // are looking at a path it never used rather than a broken install.
      if (code !== 'EACCES' && code !== 'EPERM') {
        return
      }

      console.warn(`HAP-NodeJS WARNING: The persist directory '${dir}' is not writable (${code}). `
        + 'Accessories will fail to publish or will lose their pairing state. This usually means the files are '
        + 'owned by a different user than the one running HAP-NodeJS — check the ownership and permissions of '
        + 'that directory and its contents.')
    }
  }

  public setCustomStoragePath(path: string): void {
    if (this.localStore) {
      throw new Error('Cannot change storage path after it has already been initialized!')
    }

    if (this.applicationStore) {
      throw new Error('HAPStorage.setCustomStoragePath() takes no path in a process that gave HAP-NodeJS a store of its own '
        + 'through HAPStorage.setStore().')
    }

    this.customStoragePath = path
  }

  /**
   * Gives this HAPStorage a store, as the static `setStore` gives the process's one. The library reads the process's one alone.
   *
   * @private
   */
  public setStore(store: HAPStore): void {
    // a JavaScript caller can hand anything, null among it
    const given: Partial<HAPStore> | null | undefined = store
    const missing = STORE_METHODS.filter(method => typeof given?.[method] !== 'function')

    if (missing.length > 0) {
      throw new TypeError(`HAPStorage.setStore() takes a store that implements HAPStore, and the store given has no ${METHOD_LIST.format(missing)} `
        + `${nounFor(missing.length, 'function')}.`)
    }

    if (this.applicationStore) {
      throw new Error('HAPStorage.setStore() takes one store in a process, and this process gave it one already.')
    }

    if (this.customStoragePath !== undefined) {
      throw new Error('HAPStorage.setStore() takes no store in a process that set a storage path through HAPStorage.setCustomStoragePath().')
    }

    if (this.localStore) {
      throw new Error('HAPStorage.setStore() takes no store once HAP-NodeJS\'s store is in use, and this process keeps its records in HAP-NodeJS\'s files.')
    }

    this.applicationStore = new ApplicationRecordStore(store)
  }
}
