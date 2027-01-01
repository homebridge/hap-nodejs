import type { Flight, Waiter } from './RecordStore.js'

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { errorMessage } from '../util/errors.js'
import { RecordStore } from './RecordStore.js'

/**
 * Init options supported by {@link HAPFileStorage.initSync}.
 *
 * This is the subset of node-persist's init options which was ever functional for HAP-NodeJS's storage.
 * Passing any other node-persist option throws instead of being silently ignored.
 *
 * @group Model
 */
export interface HAPFileStorageInitOptions {
  /**
   * Path of the storage directory. If provided, it must be an absolute path.
   * If omitted, storage defaults to the directory `persist` inside the current working directory.
   */
  dir?: string
}

const SUPPORTED_METHODS = 'initSync, getItem, setItem, removeItem, idle, settled, setItemSync and removeItemSync'

// The mode every file is created with: readable and writable by its owner alone, as a record holds an accessory's setup code, its secret key and the
// public keys of the controllers paired with it.
const FILE_MODE = 0o600

// What the store says of a file that does not parse, in the warning that it was ignored and in the one that names the copy it was kept as.
const NOT_JSON = 'does not hold valid JSON'

// The count of this process's writes, which names each temporary file apart from every other one the process makes.
let temporaryCount = 0

// What the name of a file the store keeps beside a record's own holds after the dot, the record's key and another dot. A temporary file's is the id of the
// process that made it, a write count where the name carries one and the closing `.tmp`. That of a copy kept of a file that did not parse is `corrupt-` and
// the time in milliseconds.
const TEMPORARY_FILE = /^\d+(?:\.\d+)?\.tmp$/
const KEPT_COPY = /^corrupt-\d+$/

// Every form of file the store keeps beside a record's own, all of which an erase of the record removes.
const BESIDE_A_RECORD = [TEMPORARY_FILE, KEPT_COPY]

// What a step over a file or a directory answers where none stands there, in place of the step's failure. Any other failure is thrown on.
function orWhereMissing<T>(answer: T): (error: unknown) => T {
  return (error) => {
    if ((error as { code?: unknown }).code === 'ENOENT') {
      return answer
    }

    throw error
  }
}

/**
 * Every method of node-persist 0.0.12's `LocalStorage` prototype which {@link HAPFileStorage} does not implement.
 * They are assigned as throwing stubs in the constructor, so code depending on the removed node-persist API
 * fails with a clear error instead of exhibiting undefined behavior.
 */
const UNSUPPORTED_METHODS = [
  'setOptions',
  'init',
  'key',
  'keys',
  'length',
  'forEach',
  'values',
  'valuesWithKeyMatch',
  'getItemSync',
  'clear',
  'clearSync',
  'persist',
  'persistSync',
  'persistKey',
  'persistKeySync',
  'removePersistedKey',
  'removePersistedKeySync',
  'parseString',
  'parseTTLDir',
  'parseTTLDirSync',
  'parseDataDir',
  'parseDataDirSync',
  'parseDir',
  'parseDirSync',
  'parseDataFile',
  'parseDataFileSync',
  'parseTTLFile',
  'parseTTLFileSync',
  'parseFile',
  'parseFileSync',
  'isExpired',
  'resolveDir',
  'stopInterval',
  'log',
] as const

/**
 * Minimal file storage, a drop-in replacement for the subset of `node-persist@0.0.12` which HAP-NodeJS used: `initSync`, `getItem`, `setItemSync` and
 * `removeItemSync`, beside the background methods `setItem`, `removeItem`, `idle` and `settled`.
 *
 * The on-disk layout is kept byte-for-byte compatible with node-persist 0.0.12:
 * one file per key inside the storage directory, named after the raw key (no hashing or escaping),
 * containing the bare `JSON.stringify` representation of the value. Values are read once
 * at {@link initSync} and served from memory afterwards, each read a fresh copy of what the store holds.
 *
 * Keys must therefore be plain filenames: one which names a subdirectory, escapes the storage directory
 * or starts with a dot is rejected rather than written somewhere it could never be read back from.
 *
 * A save through {@link setItem} or {@link removeItem} changes memory at once and returns without touching the disk on the calling thread. One
 * background writer puts each record on disk, one write at a time for the whole store and the records in the order their wanted states first arose,
 * through a new temporary file readable by its owner alone, its bytes synced before it is renamed over the record's file and the directory synced after.
 * A burst of saves to one record is written once, and a state the disk already holds is not written at all. The promise a save answers settles once the
 * disk holds that state or a later one of the same record, and rejects where the write that would have covered it failed. Every promise the store hands
 * out is marked handled, which means a save nobody waits on never ends the process. A failed write is warned of once for its record until a write of it
 * succeeds, and is tried again at the record's next save. The process's exit writes, synchronously, every record whose state is not yet on disk.
 *
 * {@link removeItem} goes by what this store has read and written, which another process sharing the directory can have changed since. The removal of an
 * accessory's data, {@link Accessory.cleanupAccessoryData}, goes by the directory as it stands when it runs: it removes each record's file, its temporary
 * files and the copies kept of a file that did not parse, whichever process made them.
 *
 * Writes are atomic, which node-persist's were not: see {@link setItemSync}.
 *
 * The library keeps its records in one of these, which {@link HAPStorage.storage} answers, unless the application gave it a store of its own through
 * {@link HAPStorage.setStore}.
 *
 * @group Model
 */
export class HAPFileStorage extends RecordStore {
  // node-persist 0.0.12 default: the relative directory "persist", resolved against the current working directory
  private dir = 'persist'

  // the records this store has written in this process since any erase of them: the first write of each removes the temporary files earlier processes left
  // for it. An erase takes its record off, as a failed one can leave such a file and another process can leave one after it
  private readonly written = new Set<string>()

  protected readonly retried: string = 'the record\'s next save, or at the process\'s exit'

  constructor() {
    super()

    for (const method of UNSUPPORTED_METHODS) {
      // runtime-only stubs, deliberately absent from the class type: TypeScript consumers get a compile error,
      // JavaScript consumers get this error instead of "storage.keys is not a function"

      (this as Record<string, unknown>)[method] = () => {
        throw new Error(`${method}() is not supported anymore: HAP-NodeJS replaced node-persist with a minimal file storage `
          + `which only implements ${SUPPORTED_METHODS} (see https://github.com/homebridge/HAP-NodeJS/issues/1107).`)
      }
    }
  }

  initSync(options?: HAPFileStorageInitOptions): void {
    if (options) {
      const unsupportedOptions = Object.keys(options).filter(key => key !== 'dir')
      if (unsupportedOptions.length > 0) {
        throw new Error(`HAP-NodeJS's storage does not support the init options: ${unsupportedOptions.join(', ')}. `
          + 'Only "dir" is supported (see https://github.com/homebridge/HAP-NodeJS/issues/1107).')
      }

      if ('dir' in options) {
        if (typeof options.dir !== 'string' || !path.isAbsolute(options.dir)) {
          // node-persist silently redirected relative paths into its own module directory inside node_modules,
          // where the data was lost on the next npm install. There is no sane location to keep that behavior.
          throw new Error(`HAP-NodeJS's storage requires an absolute storage path, got ${JSON.stringify(options.dir)}!`)
        }
        this.dir = path.normalize(options.dir)
      }
    }

    // what the disk holds is read again from the directory this start reads
    this.saved.clear()

    if (fs.existsSync(this.dir)) {
      for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) {
          continue
        }

        const file = path.join(this.dir, entry.name)
        // only regular files hold values: reading a directory here would abort startup with a cryptic EISDIR.
        // this resolves symlinks, which entry.isDirectory() does not, so a link to a directory is skipped
        // like the directory itself while a link to a file still loads
        if (!HAPFileStorage.isFile(file)) {
          continue
        }

        // a file which cannot be read at all (EIO, EACCES) still fails the start: only invalid JSON is let through, and a file another process sharing
        // the directory removed after the listing is skipped as one that cannot be listed is
        const json = HAPFileStorage.read(file)
        if (json === undefined) {
          continue
        }

        try {
          JSON.parse(json)
          this.data.set(entry.name, json)
          this.saved.set(entry.name, json)
        } catch {
          // node-persist 0.0.12 swallowed unparseable files, leaving the value undefined. That stays (see `unreadable`): the folder is shared with plugins,
          // one of which keeps a binary certificate there, and a file HAP-NodeJS never reads is never warned about
          this.unreadable.set(entry.name, NOT_JSON)
        }
      }
    } else {
      fs.mkdirSync(this.dir, { recursive: true })
    }
  }

  /**
   * Returns a fresh copy of the value the store holds for the given key, read from memory.
   * node-persist's legacy `getItem(key, callback)` form throws, like every other removed API.
   *
   * The value is whatever was stored, or read from the file, under this key. Name the type you expect with `T`
   * and check it before relying on it; without `T` the value is typed as `any`, like node-persist did, so code
   * like `const info: MyInfo = storage.getItem(key)` keeps building.
   */
  override getItem(key: string, ...legacyCallback: never[]): any
  override getItem<T>(key: string, ...legacyCallback: never[]): T | undefined
  override getItem(key: string, ...legacyCallback: never[]): unknown {
    HAPFileStorage.refuseCallback('getItem', legacyCallback)

    return super.getItem(key)
  }

  /**
   * Saves the given value in the background. Memory holds it from this call on, and nothing touches the disk on the calling thread. The value is
   * serialized here, which leaves what is stored untouched by any later change to the caller's object.
   * node-persist's legacy `setItem(key, value, callback)` form throws, like every other removed API, and so does a key which is not a plain filename.
   *
   * @returns A promise which settles once the disk holds this state or a later one of the same record, and rejects where the write that would have
   * covered it failed. It is marked handled: a save nobody waits on never ends the process.
   */
  // eslint-disable-next-line ts/explicit-module-boundary-types
  override setItem(key: string, value: any, ...legacyCallback: never[]): Promise<void> {
    HAPFileStorage.refuseCallback('setItem', legacyCallback)
    HAPFileStorage.assertPlainKey(key)

    return super.setItem(key, value)
  }

  /**
   * Removes the value of the given key in the background. Memory drops it from this call on, and nothing touches the disk on the calling thread.
   * node-persist's legacy `removeItem(key, callback)` form throws, like every other removed API, and so does a key which is not a plain filename.
   *
   * @returns A promise which settles once the disk holds no file for the key, or a later state of the same record, and rejects where the write that
   * would have covered it failed. It is marked handled: a removal nobody waits on never ends the process.
   */
  override removeItem(key: string, ...legacyCallback: never[]): Promise<void> {
    HAPFileStorage.refuseCallback('removeItem', legacyCallback)
    HAPFileStorage.assertPlainKey(key)

    return super.removeItem(key)
  }

  /**
   * Removes everything the storage directory keeps of the key's record in the background, as the base states it, refusing a key which is not a plain
   * filename at the call.
   *
   * @private
   */
  override erase(key: string): Promise<void> {
    HAPFileStorage.assertPlainKey(key)

    return super.erase(key)
  }

  /**
   * Persists the given value synchronously, and the value is safe on disk at the return: it is written to a new temporary file readable by its owner
   * alone, its bytes synced before the file is renamed over the target, and the storage directory synced after. An interrupted write or a power loss
   * leaves the previous contents intact instead of a truncated file, which matters because a truncated `AccessoryInfo` file reads back as an accessory
   * which lost its pairings.
   *
   * It throws where a step fails, and memory takes the new value only once it is on disk, which means a failed write never leaves an accessory that
   * reads as paired while the process runs and unpaired after a restart.
   *
   * A background write of the same key that is in flight is abandoned, its temporary file removed first, and a state of the key that is waiting for
   * the background writer is taken as this call's own: every save of the key that waits settles once this write returns. The removal of an accessory's
   * data that waits or is in flight over the key is first finished within this call, and settles by its own outcome. HAP-NodeJS itself calls neither this
   * nor {@link removeItemSync}: its saves go through {@link setItem} and {@link removeItem}, which wait for the drive off the calling thread.
   *
   * A step of what was in flight already on Node's file threads, the removal of the key's file or the set-aside of a file that did not parse, cannot be
   * stopped: the value is safe on disk at the return, can be lost to that step a moment later, and is written again once that background work ends, as
   * is the value memory keeps where this call throws. A file being set aside at that moment may not be kept, as this call's value can be set aside
   * under the same name. At the process's exit the flush writes such a key, which a step still on the file threads can still take.
   */
  // eslint-disable-next-line ts/explicit-module-boundary-types
  setItemSync(key: string, value: any): void {
    HAPFileStorage.assertPlainKey(key)

    const text = HAPFileStorage.serialize(key, value)
    const taken = this.takeOver(key)

    try {
      this.writeNow(key, text)
    } catch (error) {
      this.giveBack(key, taken)
      throw error
    }

    // only now that the value is on disk: everything is served from memory afterwards, so a value cached
    // for a write which never landed would be indistinguishable from a saved one until the next restart
    this.data.set(key, text)
    this.covered(key, taken)
  }

  /**
   * Removes the file of this key and its in-memory value synchronously, and the removal is safe on disk at the return: the storage directory is synced
   * after the file goes. It throws where a step fails, and the in-memory value is only dropped once the file is gone.
   *
   * A background write of the same key that is in flight is abandoned, its temporary file removed first, and a state of the key that is waiting for
   * the background writer is taken as this call's own: every save of the key that waits settles once this removal returns. The removal of an accessory's
   * data that waits or is in flight over the key is first finished within this call, and settles by its own outcome. HAP-NodeJS itself calls neither
   * this nor {@link setItemSync}.
   *
   * A step of what was in flight already on Node's file threads, the removal of the key's file or the set-aside of a file that did not parse, cannot be
   * stopped, and changes nothing of the state this removal leaves. Where this call throws, the file of the value memory keeps can be lost to that step a
   * moment later, and is written again once that background work ends; at the process's exit the flush writes it, which a step still on the file threads
   * can still take.
   */
  removeItemSync(key: string): void {
    HAPFileStorage.assertPlainKey(key)

    const taken = this.takeOver(key)

    try {
      this.writeNow(key, undefined)
    } catch (error) {
      this.giveBack(key, taken)
      throw error
    }

    this.data.delete(key)
    this.covered(key, taken)
  }

  // A warning names a record by its file.
  protected describe(key: string): string {
    return `storage file '${path.join(this.dir, key)}'`
  }

  // Refuses node-persist's legacy callback argument, which would otherwise never be called.
  private static refuseCallback(method: string, legacyCallback: never[]): void {
    if (legacyCallback.length > 0) {
      throw new Error(`${method}() with a callback is not supported anymore: HAP-NodeJS replaced node-persist with a minimal file storage `
        + `which only implements ${SUPPORTED_METHODS} (see https://github.com/homebridge/HAP-NodeJS/issues/1107).`)
    }
  }

  /**
   * Rejects a key which is not a plain filename, before it reaches the filesystem.
   *
   * `path.join` would otherwise read a key as a path: `nested/key.json` writes into a subdirectory which
   * {@link initSync} skips, so the value comes back `undefined` after a restart, and `../escaped.json` writes
   * outside the storage directory altogether. node-persist 0.0.12 created such subdirectories too, but crashed
   * with `EISDIR` on the next load rather than losing the value quietly.
   *
   * A leading dot is rejected for the same reason: {@link initSync} skips dotfiles, so `.hidden` would be
   * written, served from memory while the process runs, and then be gone after a restart.
   */
  private static assertPlainKey(key: string): void {
    if (!key || key.startsWith('.') || /[/\\]/.test(key)) {
      throw new Error(`HAP-NodeJS's storage requires a key which is a plain filename, got ${JSON.stringify(key)}! `
        + 'One file is kept per key inside the storage directory, so a key can neither name a subdirectory, escape it, '
        + 'nor start with a dot, which would be skipped the next time the directory is loaded.')
    }
  }

  /**
   * Reads a storage file. A file which is not readable for this user gets an error which says how to fix it: the files are
   * readable by their owner only (they hold the pairing keys), so one start as another user, like root with sudo, leaves
   * files which the usual user cannot read anymore. A file which is gone by the time it is read reads as undefined.
   */
  private static read(file: string): string | undefined {
    try {
      return fs.readFileSync(file, 'utf8')
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (code === 'ENOENT') {
        return undefined
      }
      if (code === 'EACCES' || code === 'EPERM') {
        throw Object.assign(new Error(`HAP-NodeJS's storage file '${file}' cannot be read by this user (${code}). It is only `
          + 'readable by its owner, so it was probably saved by a start as another user (like root with sudo). Give it back '
          + 'to the user which runs HAP-NodeJS, for example with chown.', { cause: error }), { code })
      }
      throw error
    }
  }

  /**
   * Whether the given path is a regular file, following symlinks.
   *
   * An entry which cannot be stat'ed at all, like a broken or circular symlink, is one to skip
   * rather than one to abort startup over.
   */
  private static isFile(file: string): boolean {
    try {
      return fs.statSync(file).isFile()
    } catch {
      return false
    }
  }

  /* The steps of a background write, each on Node's file threads: the directory made where it is missing, a file of the record that did not parse
   * set aside, the temporary files earlier processes left for the record removed at its first write in this process and its first after an erase, then
   * the removal of the record's file, or a new temporary file created exclusively at the store's mode, its bytes written and synced and the file closed
   * before the rename over the record's file, and the directory synced last. The write's signal is checked between the steps: an aborted write removes
   * its temporary file and stops.
   */
  protected async write(flight: Flight): Promise<void> {
    const { abort: { signal }, key, text } = flight
    const file = path.join(this.dir, key)

    await fs.promises.mkdir(this.dir, { recursive: true })
    signal.throwIfAborted()
    await this.setAside(key)
    signal.throwIfAborted()

    if (!this.written.has(key)) {
      await this.removeLeftovers(key)
      signal.throwIfAborted()
      this.written.add(key)
    }

    if (text === undefined) {
      await fs.promises.rm(file, { force: true })
    } else {
      const temporary = this.temporaryFile(key)
      flight.temporary = temporary

      try {
        // the handle closes as the block ends, before the rename, the bytes synced first
        {
          await using handle = await fs.promises.open(temporary, 'wx', FILE_MODE)
          signal.throwIfAborted()
          await handle.writeFile(text)
          signal.throwIfAborted()
          await handle.sync()
        }

        signal.throwIfAborted()
        await fs.promises.rename(temporary, file)
      } catch (error) {
        await fs.promises.rm(temporary, { force: true }).catch(() => undefined)
        throw error
      }
    }

    signal.throwIfAborted()
    await this.syncDirectory()
  }

  /* Sets aside the file of a key which could not be read at {@link initSync}, before a write or a removal of that key replaces what is left of it. The
   * mark stays until the rename succeeds or finds no file: any other failure fails the write, and the next write of the key sets the file aside first.
   */
  private async setAside(key: string): Promise<void> {
    const unusable = this.unreadable.get(key)
    if (unusable === undefined) {
      return
    }

    const file = path.join(this.dir, key)
    const aside = path.join(this.dir, `.${key}.corrupt-${Date.now()}`)

    try {
      await fs.promises.rename(file, aside)
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'ENOENT') {
        throw error
      }

      // nothing to keep
      this.unreadable.delete(key)

      return
    }

    this.unreadable.delete(key)
    this.warnKeptAside(key, unusable, aside)
  }

  // Removes every temporary file an earlier process left for the key, never a copy kept of its file, whose name opens as a temporary file's does.
  private async removeLeftovers(key: string): Promise<void> {
    for (const file of this.besideRecord(key, [TEMPORARY_FILE], await fs.promises.readdir(this.dir))) {
      await fs.promises.rm(file, { force: true })
    }
  }

  // The paths of the files the store keeps beside a record's own, among the names given and of the forms given: the whole of a name is matched, as the
  // dot and the key alone also open the name of a file the store never made.
  private besideRecord(key: string, forms: readonly RegExp[], names: readonly string[]): string[] {
    const prefix = `.${key}.`

    return names
      .filter(name => name.startsWith(prefix) && forms.some(form => form.test(name.slice(prefix.length))))
      .map(name => path.join(this.dir, name))
  }

  /* The steps of a background erase, each on Node's file threads: the removal of the record's file by its path, one listing of the directory, the removal
   * of each temporary file of the record and each copy kept of it that the listing names, whichever process made them, and the directory's sync where
   * anything was removed. The record's file goes first, which leaves no record beside removed leftovers where the process is ended in the middle, and is
   * taken by its path because a file system that ignores case can hold it under a name the listing spells otherwise. No mark of a damaged record is read
   * and no copy is made. A directory that does not stand keeps nothing of the record, and is not made. The erase's signal is checked between the steps.
   */
  protected async removeKept({ abort: { signal }, key }: Flight): Promise<void> {
    this.written.delete(key)

    let removed = await fs.promises.rm(path.join(this.dir, key)).then(() => true, orWhereMissing(false))

    signal.throwIfAborted()

    const names = await fs.promises.readdir(this.dir).catch(orWhereMissing<string[]>([]))

    for (const file of this.besideRecord(key, BESIDE_A_RECORD, names)) {
      signal.throwIfAborted()
      await fs.promises.rm(file, { force: true })
      removed = true
    }

    signal.throwIfAborted()

    if (removed) {
      await this.syncDirectory()
    }
  }

  // A temporary file's name of its own: the dot, the key, the process id and the process's write count, beside the record's file.
  private temporaryFile(key: string): string {
    return path.join(this.dir, `.${key}.${process.pid}.${++temporaryCount}.tmp`)
  }

  // Syncs the storage directory, which makes the entry a rename or a removal changed survive a power loss. A platform that refuses to open or sync a
  // directory fails nothing: the entry change is already in place.
  private async syncDirectory(): Promise<void> {
    try {
      await using directory = await fs.promises.open(this.dir, 'r')
      await directory.sync()
    } catch {
      // Windows opens a directory but refuses to sync it
    }
  }

  // The synchronous form of the directory's sync, for the released methods and the exit.
  private syncDirectoryNow(): void {
    try {
      const descriptor = fs.openSync(this.dir, 'r')

      try {
        fs.fsyncSync(descriptor)
      } finally {
        fs.closeSync(descriptor)
      }
    } catch {
      // Windows opens a directory but refuses to sync it
    }
  }

  /* The synchronous run of a write's steps under a temporary name of its own, which the released methods and the exit take. A removal sets aside a file
   * that did not parse and removes the record's file; a value makes the directory, sets aside a file that did not parse, and creates a new temporary
   * file exclusively at the store's mode, its bytes written and synced and the file closed before the rename. The directory is synced last. It throws
   * where a step fails, its temporary file removed, and records what the disk holds once every step is done.
   */
  private writeNow(key: string, text: string | undefined): void {
    const file = path.join(this.dir, key)

    if (text === undefined) {
      this.setAsideNow(key)
      // force ignores a file which is already gone, without the exists-then-unlink gap in which another process (child bridges share a storage
      // directory) could remove the file first and turn this into an ENOENT crash
      fs.rmSync(file, { force: true })
    } else {
      // node-persist 0.0.12 ran mkdirp.sync before every write, which recreated a storage directory removed at runtime
      fs.mkdirSync(this.dir, { recursive: true })
      this.setAsideNow(key)

      const temporary = this.temporaryFile(key)

      try {
        const descriptor = fs.openSync(temporary, 'wx', FILE_MODE)

        try {
          fs.writeFileSync(descriptor, text)
          fs.fsyncSync(descriptor)
        } finally {
          fs.closeSync(descriptor)
        }

        fs.renameSync(temporary, file)
      } catch (error) {
        try {
          fs.rmSync(temporary, { force: true })
        } catch {
          // the failure that matters is the write's own
        }

        throw error
      }
    }

    this.syncDirectoryNow()
    this.wrote(key, text)
  }

  // The synchronous form of the set-aside, its mark kept until the rename succeeds or finds no file.
  private setAsideNow(key: string): void {
    const unusable = this.unreadable.get(key)
    if (unusable === undefined) {
      return
    }

    const file = path.join(this.dir, key)
    const aside = path.join(this.dir, `.${key}.corrupt-${Date.now()}`)

    try {
      fs.renameSync(file, aside)
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'ENOENT') {
        throw error
      }

      this.unreadable.delete(key)

      return
    }

    this.unreadable.delete(key)
    this.warnKeptAside(key, unusable, aside)
  }

  /* The synchronous run of an erase's steps, in the order the background takes them. The directory is synced whatever this run removed, because a
   * background run it takes over can have removed files it had not synced. It throws where a step fails.
   */
  private removeKeptNow(key: string): void {
    this.written.delete(key)

    fs.rmSync(path.join(this.dir, key), { force: true })

    for (const file of this.besideRecord(key, BESIDE_A_RECORD, this.listedNow())) {
      fs.rmSync(file, { force: true })
    }

    this.syncDirectoryNow()
  }

  // The names in the storage directory, none where it does not stand.
  private listedNow(): string[] {
    try {
      return fs.readdirSync(this.dir)
    } catch (error) {
      return orWhereMissing<string[]>([])(error)
    }
  }

  // Makes an erase of the record that waits for the writer on the calling thread, where one does, and ends it as the writer would: its waiters settle, and a
  // failure is warned of and never thrown.
  private finishErase(key: string): void {
    const waiters = this.takeErase(key)
    if (!waiters) {
      return
    }

    try {
      this.removeKeptNow(key)
      this.erased(key, waiters)
    } catch (error) {
      this.eraseFailed(key, waiters, error)
    }
  }

  /* Writes, at the process's exit, every record whose state is not on disk. What is in flight is abandoned first, and each erase that waits, one in flight
   * among them, is made next. Then comes each record that still has a state to write: the one whose write was in flight, each waiting for the writer and
   * each whose write failed. An erase leaves its record a place among them only where memory holds a state wanted since, which means a failed erase is
   * neither made again nor warned of twice. Each record's failure is warned of and the next is still written; nothing here throws.
   */
  protected flushNow(): void {
    const flight = this.flight
    const keys = new Set<string>()

    if (flight && !flight.abort.signal.aborted) {
      this.abandon(flight)
      keys.add(flight.key)

      // what was in flight can have changed the record's file already, a write having renamed its own over it, which leaves what the store believes the
      // file holds out of date: the record is written whatever that was, a state put back to the one last saved among them
      this.saved.set(flight.key, null)
    }

    for (const key of this.erasing.keys()) {
      this.finishErase(key)
      keys.delete(key)
    }

    for (const key of this.queued.keys()) {
      keys.add(key)
    }

    for (const key of this.failed) {
      keys.add(key)
    }

    for (const key of keys) {
      if (this.matchesSaved(key)) {
        continue
      }

      try {
        this.writeNow(key, this.data.get(key))
      } catch (error) {
        console.warn(`HAP-NodeJS WARNING: The storage file '${path.join(this.dir, key)}' could not be written at the process's exit `
          + `(${errorMessage(error)}).`)
      }
    }
  }

  /* Abandons what is in flight, for a call that goes on from it on this thread. The temporary file of a write is removed before the abort, because an
   * abort checked between steps cannot stop a rename already handed to the file threads, which would then put the older state over the call's own. An
   * abandoned erase waits again with its waiters, for `finishErase` to make. Answers the waiters of an abandoned write, and nothing for an erase.
   */
  private abandon(flight: Flight): Waiter[] | undefined {
    HAPFileStorage.removeQuietly(flight.temporary)
    flight.abort.abort()

    const waiters = flight.waiters.splice(0)
    if (!flight.erases) {
      return waiters
    }

    this.erasing.set(flight.key, waiters.concat(this.erasing.get(flight.key) ?? []))

    return undefined
  }

  /* Takes a record over for a released method: the record's write or erase in flight is abandoned, an erase of it, that one or one that waits, is made and
   * ended ahead of the method's own write, and the record's state waiting for the writer is taken as the released method's own. Answers every waiter it
   * took, which the released method settles, or nothing where it took no state: a state taken with no waiter is still a state taken, which a failed call
   * hands back. An erase's waiters are never among them.
   */
  private takeOver(key: string): Waiter[] | undefined {
    const flight = this.flight
    let taken: Waiter[] | undefined

    if (flight?.key === key && !flight.abort.signal.aborted) {
      taken = this.abandon(flight)
    }

    this.finishErase(key)

    const waiting = this.queued.get(key)
    if (waiting) {
      this.queued.delete(key)
      taken = (taken ?? []).concat(waiting)
    }

    return taken
  }

  // A released method's write landed: the waiters it took settle as covered, and nothing failed of the record is owed any more.
  private covered(key: string, taken: Waiter[] | undefined): void {
    this.failed.delete(key)
    this.failureWarned.delete(key)
    HAPFileStorage.resolve(taken ?? [])
    this.queueBehindAbandoned(key)
    this.track()
  }

  // A released method's write failed: the state it took is still wanted, and goes back to the writer with its waiters, or with none where it had none.
  private giveBack(key: string, taken: Waiter[] | undefined): void {
    if (taken) {
      const waiters = this.queued.get(key)
      if (waiters) {
        waiters.push(...taken)
      } else {
        this.queued.set(key, taken)
      }

      this.wake()
    }

    this.queueBehindAbandoned(key)
  }

  /* A released method's call has ended, by its return or its throw. Where a background write or erase of the record that a released call abandoned is
   * still in flight, a step of it already on Node's file threads, the removal of the record's file or its set-aside, can change the file after the call,
   * as the abort is checked between the steps alone. The record then goes back to the writer, waiters or none, and what the store believes its file holds
   * is dropped, which no wanted state matches. The pass awaits each write and each erase before it takes the next, so the writer reaches the record once
   * the abandoned one has ended, and then puts memory's state on disk whatever the step left.
   */
  private queueBehindAbandoned(key: string): void {
    if (this.flight?.key !== key) {
      return
    }

    this.saved.set(key, null)

    if (!this.queued.has(key)) {
      this.queued.set(key, [])
    }

    this.wake()
  }

  private static removeQuietly(file: string | undefined): void {
    if (file === undefined) {
      return
    }

    try {
      fs.rmSync(file, { force: true })
    } catch {
      // a temporary file that cannot be removed is removed by the record's first write in a later process
    }
  }
}
