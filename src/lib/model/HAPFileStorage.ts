import type { HAPStore } from './HAPStorage.js'

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { errorMessage } from '../util/errors.js'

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

// What the store says of a file it could not use, in the warning that it was ignored and in the one that names the copy it was kept as.
const NOT_JSON = 'does not hold valid JSON'
const NO_RECORD = 'holds no record HAP-NodeJS can use'

// The count of this process's writes, which names each temporary file apart from every other one the process makes.
let temporaryCount = 0

// One save's wait for the write that covers it.
interface Waiter {
  readonly reject: (error: unknown) => void
  readonly resolve: () => void
}

// The write the background writer has in flight: its record, the text it writes or undefined for a removal, its temporary file once named, the
// signal a released method aborts it by, and the waiters it settles.
interface Flight {
  readonly abort: AbortController
  readonly key: string
  temporary?: string
  readonly text: string | undefined
  readonly waiters: Waiter[]
}

/* Each store while one of its records is not on disk as wanted, a record whose write failed among them, as the function that writes them synchronously.
 * The process's exit runs each one: a write in flight would otherwise be cut short, and a record waiting for the writer would never be written. The
 * listener writes nothing where nothing waits and never throws, since a throw there would stop every exit listener after it. The library installs no
 * signal handler, which would change how a consumer's process ends.
 */
const unsettled = new Set<() => void>()

process.on('exit', () => {
  for (const flush of unsettled) {
    flush()
  }
})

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
 * Writes are atomic, which node-persist's were not: see {@link setItemSync}.
 *
 * @group Model
 */
export class HAPFileStorage implements HAPStore {
  // node-persist 0.0.12 default: the relative directory "persist", resolved against the current working directory
  private dir = 'persist'

  // each record's wanted state as its text, which a read parses afresh: the store hands out nothing it keeps and keeps nothing a caller holds
  private readonly data = new Map<string, string>()

  // the text each record's file holds as far as this store knows, from the start's reads and its own writes: a wanted state equal to it writes nothing.
  // No entry is no file. Null, which no wanted state equals, is a file whose state the store does not know, because a step of an abandoned background
  // write may have changed it
  private readonly disk = new Map<string, string | null>()

  // keys whose file was not valid JSON at initSync, or held no record of its kind when a record loaded it, each with what the store says of the file.
  // The folder is shared with plugins (one keeps a binary certificate there), so such a file is only warned about when HAP-NodeJS reads its key, and
  // only set aside when it saves or removes that key: a file HAP-NodeJS never uses stays where it is, untouched and unmentioned
  private readonly unreadable = new Map<string, string>()
  private readonly warned = new Set<string>()

  // the records waiting for the writer, each with the waiters its next write settles, in the order their wanted states first arose
  private readonly queued = new Map<string, Waiter[]>()

  // the records whose last write failed, kept in memory as wanted and written again at their next save or at the exit
  private readonly failed = new Set<string>()
  private readonly failureWarned = new Set<string>()

  // the records this store has written in this process: the first write of each removes the temporary files earlier processes left for it
  private readonly written = new Set<string>()

  private flight?: Flight
  private draining = false

  private readonly flushAtExit = (): void => {
    this.flushNow()
  }

  constructor() {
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
    this.disk.clear()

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
          this.disk.set(entry.name, json)
        } catch {
          // node-persist 0.0.12 swallowed unparseable files, leaving the value undefined. That stays (see `unreadable`)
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
  getItem(key: string, ...legacyCallback: never[]): any
  getItem<T>(key: string, ...legacyCallback: never[]): T | undefined
  getItem(key: string, ...legacyCallback: never[]): unknown {
    HAPFileStorage.refuseCallback('getItem', legacyCallback)

    const unusable = this.unreadable.get(key)
    if (unusable !== undefined && !this.warned.has(key)) {
      this.warned.add(key)
      // an accessory whose file reads as nothing starts as a new, unpaired one. Only the path is printed: the file can hold keys
      HAPFileStorage.warnIgnored(path.join(this.dir, key), unusable)
    }

    const text = this.data.get(key)

    return text === undefined
      ? undefined
      : JSON.parse(text)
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
  setItem(key: string, value: any, ...legacyCallback: never[]): Promise<void> {
    HAPFileStorage.refuseCallback('setItem', legacyCallback)
    HAPFileStorage.assertPlainKey(key)

    const text = HAPFileStorage.serialize(key, value)

    this.data.set(key, text)

    return this.want(key)
  }

  /**
   * Removes the value of the given key in the background. Memory drops it from this call on, and nothing touches the disk on the calling thread.
   * node-persist's legacy `removeItem(key, callback)` form throws, like every other removed API, and so does a key which is not a plain filename.
   *
   * @returns A promise which settles once the disk holds no file for the key, or a later state of the same record, and rejects where the write that
   * would have covered it failed. It is marked handled: a removal nobody waits on never ends the process.
   */
  removeItem(key: string, ...legacyCallback: never[]): Promise<void> {
    HAPFileStorage.refuseCallback('removeItem', legacyCallback)
    HAPFileStorage.assertPlainKey(key)

    this.data.delete(key)

    return this.want(key)
  }

  /**
   * Settles once each record's state that is waiting for the disk at this call is on disk, or its write has failed. It retries nothing and never
   * rejects. It serves the library's unpublish and destroy, and the suites, which await it before they remove a storage directory.
   */
  idle(): Promise<void> {
    const keys = new Set(this.queued.keys())

    if (this.flight) {
      keys.add(this.flight.key)
    }

    return Promise.all([...keys].map(key => this.join(key)?.catch(() => undefined))).then(() => undefined)
  }

  /**
   * The record's pending settlement: settled at once with nothing pending, and otherwise the write that covers the record's present state. Asked of a
   * record whose last write failed, it wakes the writer for that record again and answers that write, which is how a caller's unchanged save tries a
   * failed write again. It is marked handled, as every promise the store hands out is.
   */
  settled(key: string): Promise<void> {
    return this.join(key) ?? (this.failed.has(key)
      ? this.enqueue(key)
      : Promise.resolve())
  }

  /**
   * Treats the file of a key whose value parses but holds no record of its kind as one which does not parse: what it holds is dropped from memory,
   * which reads the key as missing, and the key takes the same mark, which sets the file aside under a new name before anything is saved in its place.
   * Its warning, printed here and naming the file alone, stands for the file at every later read of the key.
   *
   * @private
   */
  markUnreadable(key: string): void {
    this.data.delete(key)
    this.unreadable.set(key, NO_RECORD)
    this.warned.add(key)
    HAPFileStorage.warnIgnored(path.join(this.dir, key), NO_RECORD)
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
   * the background writer is taken as this call's own: every save of the key that waits settles once this write returns. HAP-NodeJS itself calls
   * neither this nor {@link removeItemSync}: its saves go through {@link setItem} and {@link removeItem}, which wait for the drive off the calling thread.
   *
   * A step of that background write already on Node's file threads, the removal of the key's file or the set-aside of a file that did not parse,
   * cannot be stopped: the value is safe on disk at the return, can be lost to that step a moment later, and is written again once that write ends,
   * as is the value memory keeps where this call throws. A file being set aside at that moment may not be kept, as this call's value can be set aside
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
   * the background writer is taken as this call's own: every save of the key that waits settles once this removal returns. HAP-NodeJS itself calls
   * neither this nor {@link setItemSync}.
   *
   * A step of that background write already on Node's file threads, the removal of the key's file or the set-aside of a file that did not parse,
   * cannot be stopped, and changes nothing of the state this removal leaves. Where this call throws, the file of the value memory keeps can be lost to
   * that step a moment later, and is written again once that write ends; at the process's exit the flush writes it, which a step still on the file
   * threads can still take.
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

  // A value's text as the store keeps and writes it: its compact JSON. A value with no JSON form is refused at the call, before anything is stored, the
  // refusal naming the value's type and never its text, which for a function is its whole source.
  private static serialize(key: string, value: unknown): string {
    const text = JSON.stringify(value) as string | undefined
    if (text === undefined) {
      throw new TypeError(`HAP-NodeJS's storage cannot save a value of type ${typeof value} under ${JSON.stringify(key)}, as it has no JSON form.`)
    }

    return text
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

  // Whether the disk holds the record's wanted state, as far as this store knows: a file left unread at the start never does.
  private matchesDisk(key: string): boolean {
    return !this.unreadable.has(key) && this.disk.get(key) === this.data.get(key)
  }

  // The answer to a save whose state is in memory: settled at once where the disk already holds it and no write of the record is waiting or in flight,
  // and otherwise the write that covers it.
  private want(key: string): Promise<void> {
    if (!this.queued.has(key) && this.flight?.key !== key && this.matchesDisk(key)) {
      this.failed.delete(key)
      this.track()

      return Promise.resolve()
    }

    return this.enqueue(key)
  }

  // Puts the record in the writer's queue, keeping its place where it waits already, and answers the write that covers its present state.
  private enqueue(key: string): Promise<void> {
    let waiters = this.queued.get(key)
    if (!waiters) {
      waiters = []
      this.queued.set(key, waiters)
    }

    const promise = HAPFileStorage.wait(waiters)
    this.wake()

    return promise
  }

  // The write a waiter joins: the record's next write where it waits for the writer, the write in flight where that is the record's, or none.
  private join(key: string): Promise<void> | undefined {
    const waiters = this.queued.get(key)
    if (waiters) {
      return HAPFileStorage.wait(waiters)
    }

    if (this.flight?.key === key) {
      return HAPFileStorage.wait(this.flight.waiters)
    }

    return undefined
  }

  // A promise settled by the write the waiter list belongs to, marked handled at once on that same promise.
  private static wait(waiters: Waiter[]): Promise<void> {
    const promise = new Promise<void>((resolve, reject) => {
      waiters.push({ reject, resolve })
    })

    promise.catch(() => undefined)

    return promise
  }

  /* Starts the writer's pass where none runs. The pass starts in a microtask, after the caller's stack and before the turn ends, which takes no file
   * call into the save's own call, and holds a burst of saves made in one turn to one write a record. One pass runs at a time and takes every record
   * that waits, those that arrive while it runs among them.
   */
  private wake(): void {
    this.track()

    if (this.draining) {
      return
    }

    this.draining = true
    queueMicrotask(() => {
      void this.drain()
    })
  }

  private async drain(): Promise<void> {
    for (let next = this.queued.entries().next(); !next.done; next = this.queued.entries().next()) {
      const [key, waiters] = next.value
      this.queued.delete(key)
      await this.writeRecord(key, waiters)
    }

    this.draining = false
    this.track()
  }

  // One record's write in the background, its waiters settled by its outcome. It never throws: a failure is warned of and rejects the waiters.
  private async writeRecord(key: string, waiters: Waiter[]): Promise<void> {
    // the store's comparison with the disk is the one skip: a state the disk holds is not written again
    if (this.matchesDisk(key)) {
      this.failed.delete(key)
      HAPFileStorage.resolve(waiters)

      return
    }

    const flight: Flight = {
      abort: new AbortController(),
      key,
      text: this.data.get(key),
      waiters,
    }
    this.flight = flight

    try {
      await this.write(flight)

      // a released method that took the record over during the write settles its waiters itself, and what the disk holds is its own
      if (!flight.abort.signal.aborted) {
        this.wrote(key, flight.text)
        HAPFileStorage.resolve(flight.waiters)
      }
    } catch (error) {
      if (!flight.abort.signal.aborted) {
        this.failed.add(key)
        this.warnFailure(key, flight.text, error)
        HAPFileStorage.reject(flight.waiters, error)
      }
    } finally {
      this.flight = undefined
      this.track()
    }
  }

  /* The steps of a background write, each on Node's file threads: the directory made where it is missing, a file of the record that did not parse
   * set aside, the temporary files earlier processes left for the record removed at its first write in this process, then the removal of the record's
   * file, or a new temporary file created exclusively at the store's mode, its bytes written and synced and the file closed before the rename over the
   * record's file, and the directory synced last. The write's signal is checked between the steps: an aborted write removes its temporary file and stops.
   */
  private async write(flight: Flight): Promise<void> {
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
    HAPFileStorage.warnKeptAside(file, unusable, aside)
  }

  /* Removes every temporary file an earlier process left for the key: its whole name matched, the dot, the key, a process id, a write count where the
   * name carries one and the closing `.tmp`, never the dot and key alone, which a set-aside copy's name shares.
   */
  private async removeLeftovers(key: string): Promise<void> {
    const prefix = `.${key}.`
    const leftover = /^\d+(?:\.\d+)?\.tmp$/

    for (const name of await fs.promises.readdir(this.dir)) {
      if (name.startsWith(prefix) && leftover.test(name.slice(prefix.length))) {
        await fs.promises.rm(path.join(this.dir, name), { force: true })
      }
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

  // The synchronous form of the directory's sync, for the exit.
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
    HAPFileStorage.warnKeptAside(file, unusable, aside)
  }

  /* Writes, at the process's exit, every record whose state is not on disk: the write in flight first, its temporary file removed, then each record
   * waiting for the writer and each whose write failed. Each record's failure is warned of and the next is still written; nothing here throws.
   */
  private flushNow(): void {
    const flight = this.flight
    const keys = new Set<string>()

    if (flight && !flight.abort.signal.aborted) {
      HAPFileStorage.removeQuietly(flight.temporary)
      flight.abort.abort()
      keys.add(flight.key)
    }

    for (const key of this.queued.keys()) {
      keys.add(key)
    }

    for (const key of this.failed) {
      keys.add(key)
    }

    for (const key of keys) {
      if (this.matchesDisk(key)) {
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

  /* Takes a record over for a released method: the temporary file of the record's write in flight is removed first, because an abort checked between
   * steps cannot stop a rename already handed to the file threads, which would then put the older state over the released one; the write is aborted;
   * and the record's state waiting for the writer is taken as the released method's own. Answers every waiter it took, which the released method settles,
   * or nothing where it took no state: a state taken with no waiter is still a state taken, which a failed call hands back.
   */
  private takeOver(key: string): Waiter[] | undefined {
    const flight = this.flight
    let taken: Waiter[] | undefined

    if (flight?.key === key && !flight.abort.signal.aborted) {
      HAPFileStorage.removeQuietly(flight.temporary)
      flight.abort.abort()
      taken = flight.waiters.splice(0)
    }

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

  /* A released method's call has ended, by its return or its throw. Where a background write of the record that a released call abandoned is still in
   * flight, a step of it already on Node's file threads, the removal of the record's file or its set-aside, can change the file after the call, as the
   * abort is checked between the steps alone. The record then goes back to the writer, waiters or none, and what the store believes its file holds is
   * dropped, which no wanted state matches. The pass awaits each write before it takes the next, so the writer reaches the record once the abandoned
   * write has ended, and then puts memory's state on disk whatever the step left.
   */
  private queueBehindAbandoned(key: string): void {
    if (this.flight?.key !== key) {
      return
    }

    this.disk.set(key, null)

    if (!this.queued.has(key)) {
      this.queued.set(key, [])
    }

    this.wake()
  }

  // The disk holds the record's state: its text, or no file where the text is undefined.
  private wrote(key: string, text: string | undefined): void {
    if (text === undefined) {
      this.disk.delete(key)
    } else {
      this.disk.set(key, text)
    }

    this.failed.delete(key)
    this.failureWarned.delete(key)
  }

  // A failed write is warned of once for its record until a write of it succeeds, naming the file and the failure and never the value.
  private warnFailure(key: string, text: string | undefined, error: unknown): void {
    if (this.failureWarned.has(key)) {
      return
    }

    this.failureWarned.add(key)
    const act = text === undefined
      ? 'removed'
      : 'written'

    console.warn(`HAP-NodeJS WARNING: The storage file '${path.join(this.dir, key)}' could not be ${act} (${errorMessage(error)}). `
      + 'It is written again at the record\'s next save, or at the process\'s exit.')
  }

  // Holds this store in the exit's set while one of its records is not on disk as wanted, and takes it out once none is.
  private track(): void {
    if (this.queued.size > 0 || this.flight !== undefined || this.failed.size > 0) {
      unsettled.add(this.flushAtExit)
    } else {
      unsettled.delete(this.flushAtExit)
    }
  }

  // A file the store cannot use is warned of once, naming the file alone: it can hold keys.
  private static warnIgnored(file: string, unusable: string): void {
    console.warn(`HAP-NodeJS WARNING: The storage file '${file}' ${unusable} and was ignored. `
      + 'What it stored is treated as missing. It is kept under a new name before anything is saved in its place.')
  }

  // Every set-aside, the released methods', the writer's and the exit's, names the file, what the store found in it and its new name in this one sentence.
  private static warnKeptAside(file: string, unusable: string, aside: string): void {
    console.warn(`HAP-NodeJS WARNING: The storage file '${file}', which ${unusable}, was kept as '${aside}'.`)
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

  private static resolve(waiters: Waiter[]): void {
    for (const waiter of waiters.splice(0)) {
      waiter.resolve()
    }
  }

  private static reject(waiters: Waiter[], error: unknown): void {
    for (const waiter of waiters.splice(0)) {
      waiter.reject(error)
    }
  }
}
