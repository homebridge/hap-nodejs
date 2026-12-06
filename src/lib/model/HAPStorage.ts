/* global NodeJS */
import { accessSync, constants } from 'node:fs'

import { HAPFileStorage } from './HAPFileStorage.js'

/**
 * What HAP-NodeJS needs from the store that keeps its records: the pairing record, the identifier cache, controller data and recording provisioning.
 * {@link HAPFileStorage} is the library's own. An application that keeps these records in a store of its own hands it over with
 * {@link HAPStorage.setStorage}.
 *
 * Values are plain JSON-serializable objects. Keys are plain file names, such as `AccessoryInfo.AABBCCDDEEFF.json`.
 *
 * @group Model
 */
export interface HAPStore {
  /** The value stored under the key, or `undefined` where there is none. Read at once, from memory. */
  getItem: (key: string) => any
  /** Stores the value. The promise settles once the value is saved, and rejects where the save failed. */
  setItem: (key: string, value: any) => Promise<void>
  /** Removes the value. The promise settles once the removal is saved, and rejects where it failed. */
  removeItem: (key: string) => Promise<void>
  /**
   * Settles once the key's present state is saved, at once where nothing is pending. A store that saves at its return answers with a settled promise.
   * The library asks it for a record that did not change, and answers a hub only once it settles.
   */
  settled: (key: string) => Promise<void>
  /** Settles once every save pending at this call is done or has failed. It never rejects. The library awaits it in an unpublish and a destroy. */
  idle: () => Promise<void>
  /**
   * Marks a key whose value is not a record of its kind: the key reads as missing from then on. Keep the old value somewhere apart (the library's
   * own store renames its file) rather than delete it, as it can hold a pairing.
   */
  markUnreadable: (key: string) => void
}

// The methods setStorage() checks, in the order a refusal names them.
const STORE_METHODS = [
  'getItem',
  'setItem',
  'removeItem',
  'settled',
  'idle',
  'markUnreadable',
] as const

/**
 * @group Model
 */
export class HAPStorage {
  private static readonly INSTANCE = new HAPStorage()

  private localStore?: HAPFileStorage
  private customStore?: HAPStore
  private customStoragePath?: string

  public static storage(): HAPStore {
    return this.INSTANCE.storage()
  }

  public static setCustomStoragePath(path: string): void {
    this.INSTANCE.setCustomStoragePath(path)
  }

  /**
   * Hands HAP-NodeJS a store of the application's own, which keeps every record the library saves in place of the files in `persist/`. Call it once,
   * before anything is published or loaded.
   *
   * @throws TypeError where the store lacks a method of {@link HAPStore}, naming each one it lacks.
   * @throws Error where the library's store is already in use, or a store or a custom storage path was set before.
   */
  public static setStorage(store: HAPStore): void {
    this.INSTANCE.setStorage(store)
  }

  public storage(): HAPStore {
    if (this.customStore) {
      return this.customStore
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
    if (this.customStore) {
      throw new Error('Cannot set a storage path: HAPStorage.setStorage() handed over a store of its own.')
    }

    this.customStoragePath = path
  }

  public setStorage(store: HAPStore): void {
    const missing = STORE_METHODS.filter(name => typeof (store as unknown as Record<string, unknown> | undefined)?.[name] !== 'function')
    if (missing.length > 0) {
      throw new TypeError(`The store handed to HAPStorage.setStorage() has no ${missing.join(', ')}. `
        + 'See HAPStore for what each one does.')
    }
    if (this.localStore || this.customStore) {
      throw new Error('Cannot change storage after it has already been initialized!')
    }
    if (this.customStoragePath) {
      throw new Error('Cannot hand over a store after HAPStorage.setCustomStoragePath() set a storage path.')
    }

    this.customStore = store
  }
}
