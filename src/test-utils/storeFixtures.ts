// The store's helpers every spec shares, in a module of their own: a row reads a record's file on disk through them, never the store's memory alone,
// holds or fails a record's background writes through the stand-ins here, each restored by the row in a finally, and keeps the records of a store given
// through HAPStorage.setStore in an application's store held in memory, whose every call it reads.
import type { Mock } from 'node:test'

import type { HAPStore } from '../lib/model/HAPStorage.js'

import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { mock } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { HAPStorage } from '../lib/model/HAPStorage.js'
import { deferred } from './settle.js'

// The directory the test file's store reads and writes, the one the setup made for it.
export function storeDirectory(): string {
  return (HAPStorage.storage() as unknown as { dir: string }).dir
}

/**
 * An application's store held in memory, for the rows of a store given through `HAPStorage.setStore`: each value kept as the library hands it, and
 * each method a spy a row reads, or replaces to hold or fail a call, its saves settling at once.
 */
export interface MemoryStore extends HAPStore {
  readonly values: Map<string, unknown>
  readonly getItem: Mock<(key: string) => unknown>
  readonly setItem: Mock<(key: string, value: unknown) => Promise<void>>
  readonly removeItem: Mock<(key: string) => Promise<void>>
}

export function memoryStore(values = new Map<string, unknown>()): MemoryStore {
  return {
    getItem: mock.fn((key: string): unknown => values.get(key)),
    removeItem: mock.fn(async (key: string): Promise<void> => {
      values.delete(key)
    }),
    setItem: mock.fn(async (key: string, value: unknown): Promise<void> => {
      values.set(key, value)
    }),
    values,
  }
}

// The text of a record's file on disk, or undefined where the file does not stand.
export function storedText(key: string, directory: string = storeDirectory()): string | undefined {
  try {
    return fs.readFileSync(path.join(directory, key), 'utf8')
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') {
      return undefined
    }

    throw error
  }
}

// The opening of the store's own warning that a record's write, removal or erase failed, naming the record's file and the act that failed, which the
// failure it names follows.
export function failedWriteWarning(key: string, act: 'erased' | 'removed' | 'written' = 'written'): string {
  return `HAP-NodeJS WARNING: The storage file '${path.join(storeDirectory(), key)}' could not be ${act} (`
}

// Whether a path names one of the record's temporary files: the dot, the key, and a closing `.tmp`.
function temporaryOf(file: unknown, key: string): boolean {
  const name = path.basename(String(file))

  return name.startsWith(`.${key}.`) && name.endsWith('.tmp')
}

// The one hold `holdWrites` and `holdFileSteps` put their steps through: it tells the row when a step reaches it, when a released step's call is made
// and when that step has ended.
interface Hold {
  readonly reached: Promise<void>
  readonly issued: Promise<void>
  readonly ended: Promise<void>
  // Lets every held step and every later one go on.
  release: () => void
  // Fails every held step and every later one with an error of the given code, before the step's call is made.
  fail: (code: string) => void
  // Holds one step until the row releases or fails it, the step named by the call it makes for a failure's message.
  step: (named: string, call: () => Promise<void>) => Promise<void>
}

function hold(): Hold {
  const reached = deferred()
  const issued = deferred()
  const ended = deferred()
  const gate = deferred<string | undefined>()

  return {
    ended: ended.promise,
    fail: code => gate.resolve(code),
    issued: issued.promise,
    reached: reached.promise,
    release: () => gate.resolve(undefined),
    step: async (named, call) => {
      reached.resolve()
      const code = await gate.promise

      if (code !== undefined) {
        throw Object.assign(new Error(`${code}: a synthetic failure, ${named}`), { code })
      }

      const running = call()
      issued.resolve()
      void running.then(() => ended.resolve(), () => ended.resolve())

      return running
    },
  }
}

/**
 * A stand-in that holds each background write of one record at its rename, the bytes written and synced and the file closed, until the row releases it.
 */
export interface HeldWrites {
  // Settles once a write of the record reaches its rename.
  readonly reached: Promise<void>
  // Settles once a released write's call of its rename is made.
  readonly issued: Promise<void>
  // Lets every held write and every later one go on to its rename.
  release: () => void
  // Fails every held write and every later one at its rename with an error of the given code, as a drive that refuses the rename would.
  fail: (code: string) => void
  // Releases the writes and takes the stand-in off.
  restore: () => void
}

export function holdWrites(key: string): HeldWrites {
  const held = hold()
  const rename = fs.promises.rename.bind(fs.promises)
  const spy = mock.method(fs.promises, 'rename', async (...[from, to]: Parameters<typeof rename>) => temporaryOf(from, key)
    ? held.step(`rename '${String(from)}'`, () => rename(from, to))
    : rename(from, to))

  return {
    fail: held.fail,
    issued: held.issued,
    reached: held.reached,
    release: held.release,
    restore: () => {
      held.release()
      spy.mock.restore()
    },
  }
}

/**
 * A stand-in that holds each background step that changes one record's own file, its removal, an erase's among them, and its rename to a set-aside name,
 * until the row releases it. Such a step is one a released method's abort cannot stop once it is on Node's file threads. Given the name of a file beside
 * the record in the key's place, it holds the removal of that file.
 */
export interface HeldFileSteps {
  // Settles once a step reaches the record's file.
  readonly reached: Promise<void>
  // Settles once a released step's call is made, which for a removal is turns ahead of the unlink itself, as `fs.promises.rm` first reads the file's
  // state on the file threads.
  readonly issued: Promise<void>
  // Settles once a released step has ended on the file threads, whatever its outcome.
  readonly ended: Promise<void>
  // Lets every held step and every later one go on.
  release: () => void
  // Releases the steps and takes the stand-in off.
  restore: () => void
}

export function holdFileSteps(key: string): HeldFileSteps {
  const held = hold()
  const rm = fs.promises.rm.bind(fs.promises)
  const rename = fs.promises.rename.bind(fs.promises)
  const spies = [
    mock.method(fs.promises, 'rm', async (...[file, options]: Parameters<typeof rm>) => path.basename(String(file)) === key
      ? held.step(`rm '${String(file)}'`, () => rm(file, options))
      : rm(file, options)),
    mock.method(fs.promises, 'rename', async (...[from, to]: Parameters<typeof rename>) => path.basename(String(to)).startsWith(`.${key}.corrupt-`)
      ? held.step(`rename '${String(from)}'`, () => rename(from, to))
      : rename(from, to)),
  ]

  return {
    ended: held.ended,
    issued: held.issued,
    reached: held.reached,
    release: held.release,
    restore: () => {
      held.release()

      for (const spy of spies) {
        spy.mock.restore()
      }
    },
  }
}

/**
 * A stand-in that fails each background write of the given records with an error of the given code: a value's write at the creation of its temporary
 * file, and a removal or an erase at the removal of the record's file. It counts the writes it failed. One stand-in takes every record a row fails, as a second on the
 * same file call would wrap the first, and the two would come off clean only with the second restored first.
 */
export interface FailedWrites {
  // The writes of the records the stand-in has failed.
  readonly attempts: () => number
  // Takes the stand-in off.
  restore: () => void
}

export function failWrites(keys: string | readonly string[], code: string): FailedWrites {
  const records: readonly string[] = typeof keys === 'string'
    ? [keys]
    : keys
  let attempts = 0
  const failure = (file: unknown): Error => {
    attempts++

    return Object.assign(new Error(`${code}: a synthetic failure, '${String(file)}'`), { code })
  }

  const open = fs.promises.open.bind(fs.promises)
  const rm = fs.promises.rm.bind(fs.promises)
  const spies = [
    mock.method(fs.promises, 'open', async (...[file, ...args]: Parameters<typeof open>) => {
      if (records.some(key => temporaryOf(file, key))) {
        throw failure(file)
      }

      return open(file, ...args)
    }),
    mock.method(fs.promises, 'rm', async (...[file, options]: Parameters<typeof rm>) => {
      if (records.includes(path.basename(String(file)))) {
        throw failure(file)
      }

      return rm(file, options)
    }),
  ]

  return {
    attempts: () => attempts,
    restore: () => {
      for (const spy of spies) {
        spy.mock.restore()
      }
    },
  }
}

/**
 * A drive slowed by the given delay at each of the store's file calls, synchronous and background: a synchronous call blocks the calling thread for
 * the delay, as a slow drive blocks the thread that waits on it, and a background call waits on a real timer before it runs, which leaves the thread
 * free. The calls are spied and made visible to a named import through `syncBuiltinESMExports`.
 */
export interface SlowDrive {
  // Takes the stand-in off.
  restore: () => void
}

// The store's file calls, by the names `node:fs` gives their synchronous form and `fs.promises` their background form.
const STORE_SYNC_CALLS = [
  'closeSync',
  'fsyncSync',
  'mkdirSync',
  'openSync',
  'readdirSync',
  'renameSync',
  'rmSync',
  'unlinkSync',
  'writeFileSync',
] as const
const STORE_BACKGROUND_CALLS = [
  'mkdir',
  'open',
  'readdir',
  'rename',
  'rm',
] as const

export function slowDrive(delay: number): SlowDrive {
  const blocked = new Int32Array(new SharedArrayBuffer(4))
  const spies: Mock<(...args: unknown[]) => unknown>[] = []
  const calls = fs as unknown as Record<string, (...args: unknown[]) => unknown>
  const backgroundCalls = fs.promises as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>

  for (const name of STORE_SYNC_CALLS) {
    const original = calls[name]

    spies.push(mock.method(calls, name, function (this: unknown, ...args: unknown[]) {
      Atomics.wait(blocked, 0, 0, delay)

      return original.apply(this, args)
    }))
  }

  for (const name of STORE_BACKGROUND_CALLS) {
    const original = backgroundCalls[name]

    spies.push(mock.method(backgroundCalls, name, async function (this: unknown, ...args: unknown[]) {
      await sleep(delay)

      return await original.apply(this, args)
    }))
  }

  syncBuiltinESMExports()

  return {
    restore: () => {
      for (const spy of spies) {
        spy.mock.restore()
      }

      syncBuiltinESMExports()
    },
  }
}

/**
 * The file calls watcher: every function of `node:fs` whose name ends in `Sync` and every function of `fs.promises`, spied and made visible to a named
 * import through `syncBuiltinESMExports`. The calls can be read after the restore too, which takes the spies off and clears nothing.
 */
export interface FileCalls {
  // The name of each call made since the watch began, in order.
  readonly calls: () => string[]
  // Takes every spy off.
  restore: () => void
}

export function watchFileCalls(): FileCalls {
  const calls: string[] = []
  const spies: Mock<(...args: unknown[]) => unknown>[] = []
  const watch = (target: Record<string, unknown>, name: string, label: string): void => {
    const original = target[name] as (...args: unknown[]) => unknown
    spies.push(mock.method(target as Record<string, (...args: unknown[]) => unknown>, name, function (this: unknown, ...args: unknown[]) {
      calls.push(label)

      return original.apply(this, args)
    }))
  }

  for (const name of Object.keys(fs).filter(name => name.endsWith('Sync') && typeof (fs as unknown as Record<string, unknown>)[name] === 'function')) {
    watch(fs as unknown as Record<string, unknown>, name, name)
  }

  for (const name of Object.keys(fs.promises).filter(name => typeof (fs.promises as unknown as Record<string, unknown>)[name] === 'function')) {
    watch(fs.promises as unknown as Record<string, unknown>, name, `promises.${name}`)
  }

  syncBuiltinESMExports()

  return {
    calls: () => [...calls],
    restore: () => {
      for (const spy of spies) {
        spy.mock.restore()
      }

      syncBuiltinESMExports()
    },
  }
}
