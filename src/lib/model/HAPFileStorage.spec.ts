import type { MockInstance } from 'vitest'

import type { HeldFileSteps } from '../../test-utils/storeFixtures.js'

import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { expect, vi } from 'vitest'

import { deferred, settle } from '../../test-utils/settle.js'
import { failWrites, holdFileSteps, holdWrites, storedText, watchFileCalls } from '../../test-utils/storeFixtures.js'
import { HAPFileStorage } from './HAPFileStorage.js'

// A value's own type where it is the one expected, and never otherwise, which no value satisfies: neither a type that takes the expected one nor `any` passes.
type Exactly<Actual, Expected> = (<Value>() => Value extends Actual ? 1 : 2) extends (<Value>() => Value extends Expected ? 1 : 2) ? Actual : never

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hap-nodejs-storage-test-'))
}

function symlinksPermitted(): boolean {
  const probe = tempDir()
  try {
    fs.symlinkSync(path.join(probe, 'target'), path.join(probe, 'link'))
    return true
  } catch {
    // creating a symlink on Windows needs Developer Mode or an elevated shell
    return false
  } finally {
    fs.rmSync(probe, { recursive: true, force: true })
  }
}

const itWithSymlinks = symlinksPermitted()
  ? it
  : it.skip

// The methods the store implements, as its refusals name them.
const IMPLEMENTED = 'initSync, getItem, setItem, removeItem, idle, settled, setItemSync and removeItemSync'

// The names of the temporary files standing in a directory.
function temporaryFiles(directory: string): string[] {
  return fs.readdirSync(directory).filter(name => name.endsWith('.tmp'))
}

// The points in the call order at which a spy was called with the given descriptor, read by order rather than by the descriptor alone because the
// system hands a closed descriptor's number out again to the next open.
function callsWith(spy: { mock: { calls: unknown[][], invocationCallOrder: number[] } }, descriptor: unknown): number[] {
  return spy.mock.invocationCallOrder.filter((_, index) => spy.mock.calls[index][0] === descriptor)
}

// Runs the callback with fs.openSync refusing the given path alone and passing every other open through.
function withOpenRefused(refused: string, callback: () => void): void {
  const { openSync } = fs
  const spy = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    if (file === refused) {
      throw Object.assign(new Error(`EPERM: operation not permitted, open '${refused}'`), { code: 'EPERM' })
    }

    return openSync(file, flags, mode)
  })

  try {
    callback()
  } finally {
    spy.mockRestore()
  }
}

// Spies on fs.fsyncSync, passing every sync through until the given spy is first called and refusing each one after it with the EPERM Windows gives a
// directory's sync.
function refuseSyncsAfter(trigger: { mock: { calls: unknown[][] } }): MockInstance<typeof fs.fsyncSync> {
  const { fsyncSync } = fs

  return vi.spyOn(fs, 'fsyncSync').mockImplementation((descriptor) => {
    if (trigger.mock.calls.length > 0) {
      throw Object.assign(new Error('EPERM: operation not permitted, fsync'), { code: 'EPERM' })
    }

    fsyncSync(descriptor)
  })
}

// Whether a path names one of the key's temporary files.
function isTemporaryOf(file: unknown, key: string): boolean {
  const name = path.basename(String(file))

  return name.startsWith(`.${key}.`) && name.endsWith('.tmp')
}

describe('HAPFileStorage', () => {
  let dir: string
  let storage: HAPFileStorage

  beforeEach(() => {
    dir = tempDir()
    storage = new HAPFileStorage()
  })

  // Every write the store has waiting lands before the directory goes, which keeps a background write from making it again.
  afterEach(async () => {
    await storage.idle()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  describe('initSync', () => {
    it('should create the storage directory recursively if it does not exist', () => {
      const nested = path.join(dir, 'does', 'not', 'exist')
      storage.initSync({ dir: nested })
      expect(fs.statSync(nested).isDirectory()).toBe(true)
    })

    it('should load existing files as raw-key filenames containing bare JSON values', () => {
      // layout written by node-persist 0.0.12: filename is the raw key, content is JSON.stringify(value)
      fs.writeFileSync(path.join(dir, 'AccessoryInfo.CC223DE3CEF3.json'), '{"displayName":"Outlet","configVersion":2}')
      storage.initSync({ dir })
      expect(storage.getItem('AccessoryInfo.CC223DE3CEF3.json')).toEqual({ displayName: 'Outlet', configVersion: 2 })
    })

    it('should ignore dotfiles when loading the storage directory', () => {
      fs.writeFileSync(path.join(dir, '.DS_Store'), '"junk"')
      storage.initSync({ dir })
      expect(storage.getItem('.DS_Store')).toBeUndefined()
    })

    it('should ignore directories when loading the storage directory', () => {
      // reading a directory as a file would abort startup with EISDIR
      fs.mkdirSync(path.join(dir, 'backup'))
      fs.writeFileSync(path.join(dir, 'key.json'), '1')

      expect(() => storage.initSync({ dir })).not.toThrow()
      expect(storage.getItem('backup')).toBeUndefined()
      expect(storage.getItem('key.json')).toEqual(1)
    })

    itWithSymlinks('should ignore a symlink pointing at a directory, which does not report as one', () => {
      // a symlink is not a directory to readdir, so it would otherwise reach readFileSync and throw EISDIR
      fs.mkdirSync(path.join(dir, 'backup'))
      fs.symlinkSync(path.join(dir, 'backup'), path.join(dir, 'backup-link'))
      fs.writeFileSync(path.join(dir, 'key.json'), '1')

      expect(() => storage.initSync({ dir })).not.toThrow()
      expect(storage.getItem('backup-link')).toBeUndefined()
      expect(storage.getItem('key.json')).toEqual(1)
    })

    itWithSymlinks('should still load a symlink pointing at a file', () => {
      fs.writeFileSync(path.join(dir, 'target.json'), '1')
      fs.symlinkSync(path.join(dir, 'target.json'), path.join(dir, 'link.json'))

      storage.initSync({ dir })
      expect(storage.getItem('link.json')).toEqual(1)
    })

    itWithSymlinks('should ignore a symlink pointing at nothing rather than failing on it', () => {
      fs.symlinkSync(path.join(dir, 'missing.json'), path.join(dir, 'dangling.json'))
      fs.writeFileSync(path.join(dir, 'key.json'), '1')

      expect(() => storage.initSync({ dir })).not.toThrow()
      expect(storage.getItem('dangling.json')).toBeUndefined()
      expect(storage.getItem('key.json')).toEqual(1)
    })

    it('should type the value as any without a type argument and as T or undefined with one', () => {
      fs.writeFileSync(path.join(dir, 'key.json'), '{"a":1}')
      storage.initSync({ dir })

      // node-persist typed it as any, so a plugin which names the type of the variable must keep building
      const untyped: { a: number } = storage.getItem('key.json')
      expect(untyped.a).toBe(1)

      const typed = storage.getItem<{ a: number }>('key.json')
      typed satisfies Exactly<typeof typed, { a: number } | undefined>
      // @ts-expect-error: the value is of that type and of no other.
      typed satisfies Exactly<typeof typed, { a: number }>
    })

    it('should say how to fix a file which this user can not read', { skip: process.getuid?.() === 0 }, () => {
      const file = path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json')
      fs.writeFileSync(file, '{}', { mode: 0o000 }) // like a file saved by root with sudo, readable by its owner only
      try {
        expect(() => storage.initSync({ dir })).toThrow(`'${file}' cannot be read by this user (EACCES)`)
        expect(() => storage.initSync({ dir })).toThrow('chown')
      } finally {
        fs.chmodSync(file, 0o600)
      }
    })

    it('should skip a file which another process removed between the listing and its read', () => {
      fs.writeFileSync(path.join(dir, 'gone.json'), '1')
      fs.writeFileSync(path.join(dir, 'key.json'), '2')
      const gone = path.join(dir, 'gone.json')
      const readFileSync = fs.readFileSync
      // the store reads each file as text
      const read = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options: 'utf8') => {
        if (String(file) === gone) {
          throw Object.assign(new Error(`ENOENT: no such file or directory, open '${gone}'`), { code: 'ENOENT' })
        }

        return readFileSync(file, options)
      }) as typeof fs.readFileSync)

      try {
        expect(() => storage.initSync({ dir })).not.toThrow()
      } finally {
        read.mockRestore()
      }

      expect(storage.getItem('gone.json')).toBeUndefined()
      expect(storage.getItem('key.json')).toBe(2)
    })

    it('should treat files with invalid JSON as undefined instead of throwing', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        fs.writeFileSync(path.join(dir, 'corrupt.json'), '{ not json !')
        expect(() => storage.initSync({ dir })).not.toThrow()
        expect(storage.getItem('corrupt.json')).toBeUndefined()
      } finally {
        warn.mockRestore()
      }
    })

    it('should set a file with invalid JSON aside, so the next save does not overwrite what is left of it', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        fs.writeFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), '{"signSk":"53CR3T-K3Y"')
        storage.initSync({ dir })
        // what HAP-NodeJS does next for an accessory whose file reads as nothing
        storage.setItemSync('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' })

        const asideName = fs.readdirSync(dir).find(name => name.startsWith('.AccessoryInfo.AABBCCDDEEFF.json.corrupt-'))
        expect(asideName).toBeDefined()
        expect(fs.readFileSync(path.join(dir, asideName!), 'utf8')).toBe('{"signSk":"53CR3T-K3Y"')
        expect(warn.mock.calls[0].join(' ')).toContain(path.join(dir, asideName!))

        // the dot keeps the copy from being loaded, and set aside again, at the next start
        warn.mockClear()
        new HAPFileStorage().initSync({ dir })
        expect(warn).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
      }
    })

    it('should leave a file which is not JSON alone while its key is not used, like the certificate of a plugin', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        // homebridge-govee keeps a binary certificate in the same persist folder
        const certificate = Buffer.from([0x30, 0x82, 0x0A, 0xFF, 0x00, 0x01])
        fs.writeFileSync(path.join(dir, 'govee.pfx'), certificate)
        storage.initSync({ dir })
        storage.setItemSync('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' })
        storage.removeItemSync('IdentifierCache.AABBCCDDEEFF.json')

        expect(fs.readFileSync(path.join(dir, 'govee.pfx'))).toEqual(certificate)
        expect(fs.readdirSync(dir).filter(name => name.includes('corrupt'))).toEqual([])
        expect(warn).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
      }
    })

    it('should set a file with invalid JSON aside before its key is removed', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        fs.writeFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), '{"signSk":"53CR3T-K3Y"')
        storage.initSync({ dir })
        storage.removeItemSync('AccessoryInfo.AABBCCDDEEFF.json')

        const asideName = fs.readdirSync(dir).find(name => name.startsWith('.AccessoryInfo.AABBCCDDEEFF.json.corrupt-'))
        expect(asideName).toBeDefined()
        expect(fs.readFileSync(path.join(dir, asideName!), 'utf8')).toBe('{"signSk":"53CR3T-K3Y"')
      } finally {
        warn.mockRestore()
      }
    })

    it('should name a file with invalid JSON in a warning, without printing what it holds', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        fs.writeFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), '{"signSk":"53CR3T-K3Y"')
        fs.writeFileSync(path.join(dir, 'valid.json'), '{"a":1}')
        storage.initSync({ dir })
        storage.getItem('valid.json')
        storage.getItem('AccessoryInfo.AABBCCDDEEFF.json')
        storage.getItem('AccessoryInfo.AABBCCDDEEFF.json')

        expect(warn).toHaveBeenCalledTimes(1) // not for the valid file, and once only
        const message: string = warn.mock.calls[0].join(' ')
        expect(message).toContain(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'))
        expect(message).not.toContain('53CR3T')
        expect(message).not.toContain('signSk')
      } finally {
        warn.mockRestore()
      }
    })

    it('should default to the relative directory \'persist\' like node-persist 0.0.12', () => {
      const previousCwd = process.cwd()
      try {
        process.chdir(dir)
        storage.initSync()
        storage.setItemSync('key.json', { foo: 1 })
        expect(fs.readFileSync(path.join(dir, 'persist', 'key.json'), 'utf8')).toEqual('{"foo":1}')
      } finally {
        process.chdir(previousCwd)
      }
    })

    it('should reject relative custom directories', () => {
      expect(() => storage.initSync({ dir: 'relative/persist/path' }))
        .toThrow(/absolute/)
    })

    it('should accept an absolute custom directory with a trailing separator', () => {
      storage.initSync({ dir: dir + path.sep })
      storage.setItemSync('key.json', 1)
      expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toEqual('1')
    })

    it('should reject a dir option which is not a string instead of silently using the default directory', () => {
      expect(() => storage.initSync({ dir: undefined })).toThrow(/absolute/)
    })

    it('should reject unsupported node-persist init options instead of silently ignoring them', () => {
      // @ts-expect-error: deliberately test an illegal option
      expect(() => storage.initSync({ dir, ttl: true })).toThrow(/ttl/)
    })

    it('should merge keys of a second directory on re-init and redirect writes to it, like node-persist 0.0.12', () => {
      const secondDir = tempDir()
      try {
        fs.writeFileSync(path.join(dir, 'first.json'), '1')
        fs.writeFileSync(path.join(secondDir, 'second.json'), '2')

        storage.initSync({ dir })
        storage.initSync({ dir: secondDir })

        expect(storage.getItem('first.json')).toEqual(1)
        expect(storage.getItem('second.json')).toEqual(2)

        storage.setItemSync('third.json', 3)
        expect(fs.existsSync(path.join(secondDir, 'third.json'))).toBe(true)
        expect(fs.existsSync(path.join(dir, 'third.json'))).toBe(false)
      } finally {
        fs.rmSync(secondDir, { recursive: true, force: true })
      }
    })
  })

  describe('setItemSync', () => {
    beforeEach(() => {
      storage.initSync({ dir })
    })

    it('should write the value as compact JSON without a trailing newline, byte-for-byte like node-persist 0.0.12', () => {
      const value = { displayName: 'Outlet', pairedClients: {}, configVersion: 2 }
      storage.setItemSync('AccessoryInfo.CC223DE3CEF3.json', value)

      const raw = fs.readFileSync(path.join(dir, 'AccessoryInfo.CC223DE3CEF3.json'))
      expect(raw.equals(Buffer.from(JSON.stringify(value), 'utf8'))).toBe(true)
    })

    it('should use the raw key as the filename without hashing or escaping', () => {
      storage.setItemSync('IdentifierCache.CC223DE3CEF3.json', {})
      expect(fs.readdirSync(dir)).toEqual(['IdentifierCache.CC223DE3CEF3.json'])
    })

    it('should overwrite an existing value', () => {
      storage.setItemSync('key.json', { a: 1 })
      storage.setItemSync('key.json', { b: 2 })
      expect(storage.getItem('key.json')).toEqual({ b: 2 })
      expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toEqual('{"b":2}')
    })

    it('should leave no temporary file behind after writing atomically', () => {
      storage.setItemSync('key.json', { a: 1 })
      expect(fs.readdirSync(dir)).toEqual(['key.json'])
    })

    // Windows has no owner, group and other permission bits for a file
    it('should keep a file private to its owner, as AccessoryInfo holds the pairing keys', { skip: process.platform === 'win32' }, () => {
      // the usual umask, which leaves a new file readable by everyone (0644)
      const previous = process.umask(0o022)
      try {
        storage.setItemSync('AccessoryInfo.CC223DE3CEF3.json', { signSk: 'secret' })
        const first = fs.statSync(path.join(dir, 'AccessoryInfo.CC223DE3CEF3.json')).mode & 0o777

        // a file saved by an older version is readable by everyone: the next save makes it private
        fs.chmodSync(path.join(dir, 'AccessoryInfo.CC223DE3CEF3.json'), 0o644)
        storage.setItemSync('AccessoryInfo.CC223DE3CEF3.json', { signSk: 'secret' })

        expect(first).toBe(0o600)
        expect(fs.statSync(path.join(dir, 'AccessoryInfo.CC223DE3CEF3.json')).mode & 0o777).toBe(0o600)
      } finally {
        process.umask(previous)
      }
    })

    it('should keep the previous contents intact when serializing the new value fails', () => {
      storage.setItemSync('key.json', { a: 1 })
      const circular: Record<string, unknown> = {}
      circular.self = circular

      expect(() => storage.setItemSync('key.json', circular)).toThrow()
      expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toEqual('{"a":1}')
      expect(fs.readdirSync(dir)).toEqual(['key.json'])
    })

    it('should keep the previous in-memory value when the write fails, so memory matches the disk', () => {
      storage.setItemSync('key.json', { a: 1 })
      const circular: Record<string, unknown> = {}
      circular.self = circular

      expect(() => storage.setItemSync('key.json', circular)).toThrow()
      // everything is served from memory, so a cached value which never reached the disk reads as saved until a restart
      expect(storage.getItem('key.json')).toEqual({ a: 1 })
    })

    it('should not remember a key whose only write failed', () => {
      // renaming onto an existing directory fails, after the temporary file has been written
      fs.mkdirSync(path.join(dir, 'occupied'))

      expect(() => storage.setItemSync('occupied', { a: 1 })).toThrow()
      expect(storage.getItem('occupied')).toBeUndefined()
    })

    it('should write the temporary file beside its target, as renaming across directories is not atomic', () => {
      const renameSync = vi.spyOn(fs, 'renameSync')
      try {
        storage.setItemSync('key.json', { a: 1 })

        expect(renameSync).toHaveBeenCalledTimes(1)
        const [temporaryFile, file] = renameSync.mock.calls[0] as [string, string]
        expect(path.dirname(temporaryFile)).toEqual(path.dirname(file))
      } finally {
        renameSync.mockRestore()
      }
    })

    it('should recreate a storage directory which was removed at runtime, like node-persist 0.0.12', () => {
      // 0.0.12 did mkdirp.sync(path.dirname(file)) before every write
      fs.rmSync(dir, { recursive: true, force: true })

      storage.setItemSync('key.json', { a: 1 })
      expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toEqual('{"a":1}')
    })

    for (const [described, key] of [
      ['a key naming a subdirectory', 'nested/key.json'],
      ['a key containing a backslash', 'nested\\key.json'],
      ['a key starting with a dot', '.hidden'],
      ['the parent directory', '..'],
      ['the storage directory itself', '.'],
      ['an empty key', ''],
    ]) {
      it(`should reject ${described} instead of writing where it could never be read back`, () => {
        // initSync skips both subdirectories and dotfiles, so such a value would silently come back undefined after a restart
        expect(() => storage.setItemSync(key, { a: 1 })).toThrow(/plain filename/)
        expect(fs.readdirSync(dir)).toEqual([])
      })
    }

    it('should reject a key escaping the storage directory rather than writing outside it', () => {
      const inner = new HAPFileStorage()
      inner.initSync({
        dir: path.join(dir, 'inner'),
      })

      expect(() => inner.setItemSync(`..${path.sep}escaped.json`, { a: 1 })).toThrow(/plain filename/)
      expect(fs.readdirSync(dir)).toEqual(['inner'])
    })

    it('should clean up the temporary file when replacing the target fails', () => {
      // renaming onto an existing directory fails, after the temporary file has been written
      fs.mkdirSync(path.join(dir, 'occupied'))

      expect(() => storage.setItemSync('occupied', { a: 1 })).toThrow()
      // the temporary file is cleaned up rather than left behind in the user's storage directory
      expect(fs.readdirSync(dir)).toEqual(['occupied'])
    })

    it('should keep a temporary file an earlier process left out of the target, which takes the owner-only mode', { skip: process.platform === 'win32' }, () => {
      // as a crashed process would leave one, readable by all, under the name each form of the store has given a temporary file
      const leftovers = [`.key.json.${process.pid}.tmp`, `.key.json.${process.pid + 1}.1.tmp`].map(name => path.join(dir, name))
      const previous = process.umask(0o022)

      try {
        for (const leftover of leftovers) {
          fs.writeFileSync(leftover, 'stale')
          fs.chmodSync(leftover, 0o644)
        }

        storage.setItemSync('key.json', { a: 1 })
      } finally {
        process.umask(previous)
      }

      expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toEqual('{"a":1}')
      expect(fs.statSync(path.join(dir, 'key.json')).mode & 0o777).toBe(0o600)
      expect(leftovers.map(leftover => fs.readFileSync(leftover, 'utf8'))).toEqual(['stale', 'stale'])
    })

    it('should refuse a file which appears at the temporary name before the create, keeping the previous file and value', () => {
      storage.setItemSync('key.json', { a: 1 })

      // as another writer would plant it, which an exclusive create never writes through
      const { openSync } = fs
      const spy = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        if (isTemporaryOf(file, 'key.json')) {
          fs.writeFileSync(file, 'planted')
        }

        return openSync(file, flags, mode)
      })

      try {
        expect(() => storage.setItemSync('key.json', { b: 2 })).toThrow(/EEXIST/)
      } finally {
        spy.mockRestore()
      }

      expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toEqual('{"a":1}')
      expect(storage.getItem('key.json')).toEqual({ a: 1 })
      expect(fs.readdirSync(dir)).toEqual(['key.json'])
    })

    it('should sync the temporary file\'s bytes to the disk before renaming it over its target', () => {
      const openSync = vi.spyOn(fs, 'openSync')
      const fsyncSync = vi.spyOn(fs, 'fsyncSync')
      const closeSync = vi.spyOn(fs, 'closeSync')
      const renameSync = vi.spyOn(fs, 'renameSync')

      try {
        storage.setItemSync('key.json', { a: 1 })

        const [temporaryFile] = renameSync.mock.calls[0] as [string, string]
        const open = openSync.mock.calls.findIndex(([file]) => file === temporaryFile)

        expect(open).not.toEqual(-1)

        const opened = openSync.mock.invocationCallOrder[open]
        const renamed = renameSync.mock.invocationCallOrder[0]
        const syncs = callsWith(fsyncSync, openSync.mock.results[open].value)

        expect(syncs.some(order => order > opened && order < renamed)).toBe(true)

        // and closed between that sync and the rename, which must not act on a file this process still holds open
        const synced = syncs.findLast(order => order > opened && order < renamed)!

        expect(callsWith(closeSync, openSync.mock.results[open].value).some(order => order > synced && order < renamed)).toBe(true)
      } finally {
        renameSync.mockRestore()
        closeSync.mockRestore()
        fsyncSync.mockRestore()
        openSync.mockRestore()
      }
    })

    it('should sync the storage directory after the rename, which keeps the renamed entry through a power loss', () => {
      const openSync = vi.spyOn(fs, 'openSync')
      const fsyncSync = vi.spyOn(fs, 'fsyncSync')
      const closeSync = vi.spyOn(fs, 'closeSync')
      const renameSync = vi.spyOn(fs, 'renameSync')

      try {
        storage.setItemSync('key.json', { a: 1 })

        const open = openSync.mock.calls.findIndex(([file]) => file === dir)

        expect(open).not.toEqual(-1)

        const opened = openSync.mock.invocationCallOrder[open]
        const descriptor = openSync.mock.results[open].value

        expect(opened).toBeGreaterThan(renameSync.mock.invocationCallOrder[0])
        expect(callsWith(fsyncSync, descriptor).some(order => order > opened)).toBe(true)
        expect(callsWith(closeSync, descriptor).some(order => order > opened)).toBe(true)
      } finally {
        renameSync.mockRestore()
        closeSync.mockRestore()
        fsyncSync.mockRestore()
        openSync.mockRestore()
      }
    })

    it('should still save when the storage directory cannot be opened to sync it', () => {
      withOpenRefused(dir, () => {
        expect(() => storage.setItemSync('key.json', { a: 1 })).not.toThrow()
      })

      expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toEqual('{"a":1}')
      expect(storage.getItem('key.json')).toEqual({ a: 1 })
      expect(fs.readdirSync(dir)).toEqual(['key.json'])
    })

    it('should still save when the storage directory opens but cannot be synced, closing its descriptor after the failed sync', () => {
      storage.setItemSync('key.json', { a: 1 })

      const openSync = vi.spyOn(fs, 'openSync')
      const closeSync = vi.spyOn(fs, 'closeSync')
      const renameSync = vi.spyOn(fs, 'renameSync')
      const fsyncSync = refuseSyncsAfter(renameSync)

      try {
        expect(() => storage.setItemSync('key.json', { b: 2 })).not.toThrow()

        const open = openSync.mock.calls.findIndex(([file]) => file === dir)

        expect(open).not.toEqual(-1)

        const opened = openSync.mock.invocationCallOrder[open]
        const descriptor = openSync.mock.results[open].value
        const failed = fsyncSync.mock.calls.findIndex(([synced], index) => synced === descriptor && fsyncSync.mock.invocationCallOrder[index] > opened)

        expect(failed).not.toEqual(-1)
        expect(fsyncSync.mock.results[failed].type).toEqual('throw')
        expect(callsWith(closeSync, descriptor).some(order => order > fsyncSync.mock.invocationCallOrder[failed])).toBe(true)
      } finally {
        fsyncSync.mockRestore()
        renameSync.mockRestore()
        closeSync.mockRestore()
        openSync.mockRestore()
      }

      expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toEqual('{"b":2}')
      expect(storage.getItem('key.json')).toEqual({ b: 2 })
      expect(fs.readdirSync(dir)).toEqual(['key.json'])
    })

    it('should throw and keep the previous file and value, closing the descriptor and leaving no temporary file, when the sync fails', () => {
      storage.setItemSync('key.json', { a: 1 })

      const openSync = vi.spyOn(fs, 'openSync')
      const closeSync = vi.spyOn(fs, 'closeSync')
      const rmSync = vi.spyOn(fs, 'rmSync')
      const fsyncSync = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
      })

      try {
        expect(() => storage.setItemSync('key.json', { b: 2 })).toThrow(/EIO/)

        // closed before the cleanup's removal, which would otherwise act on a file this process still holds open
        const open = openSync.mock.calls.findIndex(([file]) => isTemporaryOf(file, 'key.json'))

        expect(open).not.toEqual(-1)

        const closes = callsWith(closeSync, openSync.mock.results[open].value)
        const removal = rmSync.mock.calls.findIndex(([file]) => file === openSync.mock.calls[open][0])

        expect(closes).toHaveLength(1)
        expect(removal).not.toEqual(-1)
        expect(closes[0]).toBeLessThan(rmSync.mock.invocationCallOrder[removal])
        expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toEqual('{"a":1}')
        expect(storage.getItem('key.json')).toEqual({ a: 1 })
        expect(fs.readdirSync(dir)).toEqual(['key.json'])
      } finally {
        fsyncSync.mockRestore()
        rmSync.mockRestore()
        closeSync.mockRestore()
        openSync.mockRestore()
      }
    })
  })

  describe('getItem', () => {
    beforeEach(() => {
      storage.initSync({ dir })
    })

    it('should return undefined for a missing key', () => {
      expect(storage.getItem('missing.json')).toBeUndefined()
    })

    it('should return the in-memory value without re-reading from disk, like node-persist 0.0.12', () => {
      const value = {
        accessories: { uuid: [] },
      }
      storage.setItemSync('ControllerStorage.CC223DE3CEF3.json', value)
      expect(storage.getItem('ControllerStorage.CC223DE3CEF3.json')).toEqual(value)
      expect(storage.getItem('ControllerStorage.CC223DE3CEF3.json')).not.toBe(value)
    })

    it('should fail loudly on node-persist\'s legacy callback form instead of never invoking the callback', () => {
      storage.setItemSync('key.json', 1)
      // @ts-expect-error: deliberately test the removed node-persist API
      expect(() => storage.getItem('key.json', () => undefined))
        .toThrow(new RegExp(`callback.*${IMPLEMENTED}`))
    })

    it('should answer a fresh copy at each read, which a change to it leaves the store untouched by', async () => {
      await storage.setItem('key.json', {
        a: { b: 1 },
      })

      const first = storage.getItem<{ a: { b: number } }>('key.json')!
      first.a.b = 2

      expect(storage.getItem('key.json')).toEqual({
        a: { b: 1 },
      })
      expect(storage.getItem('key.json')).not.toBe(storage.getItem('key.json'))
    })
  })

  describe('removeItemSync', () => {
    beforeEach(() => {
      storage.initSync({ dir })
    })

    it('should remove the file and the in-memory value', () => {
      storage.setItemSync('key.json', { a: 1 })
      storage.removeItemSync('key.json')
      expect(storage.getItem('key.json')).toBeUndefined()
      expect(fs.existsSync(path.join(dir, 'key.json'))).toBe(false)
    })

    it('should silently do nothing for a key which was never persisted', () => {
      expect(() => storage.removeItemSync('missing.json')).not.toThrow()
    })

    // Regression: removeItemSync used to check existsSync and then unlinkSync.
    // Child bridges share one persist directory, so another process could delete
    // the file in the gap between those two calls, and the unlink then threw
    // ENOENT out of a synchronous teardown path. Simulated here by making the
    // existence check report a file that is not actually there - which is exactly
    // the state the race leaves behind.
    it('should not throw when the file disappears between the check and the removal', () => {
      storage.setItemSync('key.json', { a: 1 })
      fs.rmSync(path.join(dir, 'key.json')) // the racing process got there first

      const existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(true)
      try {
        expect(() => storage.removeItemSync('key.json')).not.toThrow()
      } finally {
        existsSpy.mockRestore()
      }

      // and the in-memory entry still goes, so the two stores cannot drift apart
      expect(storage.getItem('key.json')).toBeUndefined()
    })

    it('should reject a key which is not a plain filename rather than unlinking outside the storage directory', () => {
      const inner = new HAPFileStorage()
      inner.initSync({
        dir: path.join(dir, 'inner'),
      })
      fs.writeFileSync(path.join(dir, 'victim.json'), '1')

      expect(() => inner.removeItemSync(`..${path.sep}victim.json`)).toThrow(/plain filename/)
      expect(fs.existsSync(path.join(dir, 'victim.json'))).toBe(true)
    })

    it('should sync the storage directory after removing the file, and still remove it when the directory cannot be opened', () => {
      storage.setItemSync('first.json', 1)
      storage.setItemSync('second.json', 2)

      const rmSync = vi.spyOn(fs, 'rmSync')
      const openSync = vi.spyOn(fs, 'openSync')
      const fsyncSync = vi.spyOn(fs, 'fsyncSync')

      try {
        storage.removeItemSync('first.json')

        const removal = rmSync.mock.calls.findIndex(([file]) => file === path.join(dir, 'first.json'))
        const open = openSync.mock.calls.findIndex(([file]) => file === dir)

        expect(removal).not.toEqual(-1)
        expect(open).not.toEqual(-1)

        const opened = openSync.mock.invocationCallOrder[open]

        expect(opened).toBeGreaterThan(rmSync.mock.invocationCallOrder[removal])
        expect(callsWith(fsyncSync, openSync.mock.results[open].value).some(order => order > opened)).toBe(true)
      } finally {
        fsyncSync.mockRestore()
        openSync.mockRestore()
        rmSync.mockRestore()
      }

      withOpenRefused(dir, () => {
        expect(() => storage.removeItemSync('second.json')).not.toThrow()
      })

      expect(fs.existsSync(path.join(dir, 'second.json'))).toBe(false)
      expect(storage.getItem('second.json')).toBeUndefined()
    })

    it('should still remove when the storage directory opens but cannot be synced, closing its descriptor after the failed sync', () => {
      storage.setItemSync('key.json', { a: 1 })

      const openSync = vi.spyOn(fs, 'openSync')
      const closeSync = vi.spyOn(fs, 'closeSync')
      const rmSync = vi.spyOn(fs, 'rmSync')
      const fsyncSync = refuseSyncsAfter(rmSync)

      try {
        expect(() => storage.removeItemSync('key.json')).not.toThrow()

        const open = openSync.mock.calls.findIndex(([file]) => file === dir)

        expect(open).not.toEqual(-1)

        const opened = openSync.mock.invocationCallOrder[open]
        const descriptor = openSync.mock.results[open].value
        const failed = fsyncSync.mock.calls.findIndex(([synced], index) => synced === descriptor && fsyncSync.mock.invocationCallOrder[index] > opened)

        expect(failed).not.toEqual(-1)
        expect(fsyncSync.mock.results[failed].type).toEqual('throw')
        expect(callsWith(closeSync, descriptor).some(order => order > fsyncSync.mock.invocationCallOrder[failed])).toBe(true)
      } finally {
        fsyncSync.mockRestore()
        rmSync.mockRestore()
        closeSync.mockRestore()
        openSync.mockRestore()
      }

      expect(fs.existsSync(path.join(dir, 'key.json'))).toBe(false)
      expect(storage.getItem('key.json')).toBeUndefined()
    })
  })

  describe('setItem and removeItem', () => {
    beforeEach(() => {
      storage.initSync({ dir })
    })

    it('should answer the value from memory at once and settle once the file holds it as compact JSON', async () => {
      const value = { displayName: 'Outlet', pairedClients: {}, configVersion: 2 }
      const saved = storage.setItem('AccessoryInfo.CC223DE3CEF3.json', value)

      expect(storage.getItem('AccessoryInfo.CC223DE3CEF3.json')).toEqual(value)
      expect(fs.existsSync(path.join(dir, 'AccessoryInfo.CC223DE3CEF3.json'))).toBe(false)

      await saved

      expect(fs.readFileSync(path.join(dir, 'AccessoryInfo.CC223DE3CEF3.json'), 'utf8')).toBe(JSON.stringify(value))
    })

    it('should start no file call within its own call, the writer making its calls after it', async () => {
      const watcher = watchFileCalls()
      let during: string[]
      let after: string[]

      try {
        const saved = storage.setItem('key.json', { a: 1 })
        const removed = storage.removeItem('other.json')
        during = watcher.calls()
        await Promise.all([saved, removed])
        after = watcher.calls()
      } finally {
        watcher.restore()
      }

      expect(during).toEqual([])
      expect(after).toContain('promises.open')
    })

    it('should write a burst of saves to one record in one turn once, settling each, and leave no file after a removal that follows a save', async () => {
      const open = vi.spyOn(fs.promises, 'open')

      try {
        const saves = [1, 2, 3].map(a => storage.setItem('key.json', { a }))

        await expect(Promise.all(saves)).resolves.toEqual([undefined, undefined, undefined])
        expect(open.mock.calls.filter(([file]) => path.basename(String(file)).startsWith('.key.json.'))).toHaveLength(1)
        expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toBe('{"a":3}')

        await Promise.all([
          storage.setItem('key.json', { a: 4 }),
          storage.removeItem('key.json'),
        ])

        expect(fs.existsSync(path.join(dir, 'key.json'))).toBe(false)
        expect(storage.getItem('key.json')).toBeUndefined()
      } finally {
        open.mockRestore()
      }
    })

    it('should write nothing for a state the disk holds, and make the directory again for a changed state after it was removed from outside', async () => {
      await storage.setItem('key.json', { a: 1 })
      const open = vi.spyOn(fs.promises, 'open')

      try {
        await storage.setItem('key.json', { a: 1 })

        expect(open).not.toHaveBeenCalled()
      } finally {
        open.mockRestore()
      }

      fs.rmSync(dir, { recursive: true, force: true })
      await storage.setItem('key.json', { a: 2 })

      expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toBe('{"a":2}')
    })

    it('should create the temporary file exclusively at the owner-only mode under a counted name, sync its bytes before the close and close it before '
      + 'the rename, then sync the directory, a refused directory sync failing nothing', async () => {
      const events: string[] = []
      const open = fs.promises.open.bind(fs.promises)
      const rename = fs.promises.rename.bind(fs.promises)

      // Each handle the store opens records its own steps, its methods shadowed on the handle itself, where the handle's close lives.
      const record = (handle: Record<string, unknown>, kind: string): void => {
        for (const name of ['writeFile', 'sync', 'close']) {
          const original = (handle[name] as (...args: unknown[]) => Promise<void>).bind(handle)
          handle[name] = async (...args: unknown[]): Promise<void> => {
            events.push(`${name} ${kind}`)

            // the platform refuses the directory's sync, as Windows does
            if (name === 'sync' && kind === 'directory') {
              throw Object.assign(new Error('EPERM: operation not permitted, fsync'), { code: 'EPERM' })
            }

            return original(...args)
          }
        }
      }
      const spies: MockInstance[] = [
        vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
          const handle = await open(file, flags, mode)
          const kind = String(file) === dir
            ? 'directory'
            : 'file'

          events.push(`open ${kind} ${path.basename(String(file))} ${String(flags)} ${mode?.toString(8)}`)
          record(handle as unknown as Record<string, unknown>, kind)

          return handle
        }),
        vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
          events.push(`rename ${path.basename(String(to))}`)

          return rename(from, to)
        }),
      ]

      try {
        await expect(storage.setItem('key.json', { a: 1 })).resolves.toBeUndefined()
      } finally {
        for (const spy of spies) {
          spy.mockRestore()
        }
      }

      expect(events).toEqual([
        expect.stringMatching(new RegExp(`^open file \\.key\\.json\\.${process.pid}\\.\\d+\\.tmp wx 600$`)),
        'writeFile file',
        'sync file',
        'close file',
        'rename key.json',
        `open directory ${path.basename(dir)} r undefined`,
        'sync directory',
        'close directory',
      ])
      expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toBe('{"a":1}')
    })

    it('should store nothing of a change the caller makes to its object after the save', async () => {
      const value = {
        a: { b: 1 },
      }
      const saved = storage.setItem('key.json', value)
      value.a.b = 2
      await saved

      expect(storage.getItem('key.json')).toEqual({
        a: { b: 1 },
      })
      expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toBe('{"a":{"b":1}}')
    })

    it('should refuse node-persist\'s legacy callback form of each at the call, saving nothing', () => {
      // @ts-expect-error: deliberately test the removed node-persist API
      expect(() => storage.setItem('key.json', 1, () => undefined)).toThrow(new RegExp(`setItem\\(\\) with a callback.*${IMPLEMENTED}`))
      // @ts-expect-error: deliberately test the removed node-persist API
      expect(() => storage.removeItem('key.json', () => undefined)).toThrow(new RegExp(`removeItem\\(\\) with a callback.*${IMPLEMENTED}`))
      expect(storage.getItem('key.json')).toBeUndefined()
    })

    it('should implement each rather than refuse it as one of the removed node-persist methods', async () => {
      expect(Object.hasOwn(storage, 'setItem')).toBe(false)
      expect(Object.hasOwn(storage, 'removeItem')).toBe(false)

      await expect(storage.setItem('key.json', 1)).resolves.toBeUndefined()
      await expect(storage.removeItem('key.json')).resolves.toBeUndefined()
    })

    for (const [described, key] of [
      ['a key naming a subdirectory', 'nested/key.json'],
      ['a key containing a backslash', 'nested\\key.json'],
      ['a key starting with a dot', '.hidden'],
      ['the parent directory', '..'],
      ['the storage directory itself', '.'],
      ['an empty key', ''],
    ]) {
      it(`should refuse ${described} at the call of each, before any write`, async () => {
        expect(() => storage.setItem(key, { a: 1 })).toThrow(/plain filename/)
        expect(() => storage.removeItem(key)).toThrow(/plain filename/)

        await storage.idle()
        expect(fs.readdirSync(dir)).toEqual([])
      })
    }

    // Each value with no JSON form, with the type its refusal names.
    const formless: [string, string, unknown][] = [
      [
        'a function',
        'function',
        () => 'the-text-of-the-function',
      ],
      ['undefined', 'undefined', undefined],
      [
        'an object with no toString whose toJSON answers undefined',
        'object',
        Object.assign(Object.create(null), {
          toJSON: () => undefined,
        }),
      ],
    ]

    for (const [described, type, value] of formless) {
      it(`should refuse ${described} at the call of setItem and setItemSync with a TypeError that names the key and the type and holds no text of the `
        + 'value, keeping memory and the disk as they were', async () => {
        storage.setItemSync('key.json', { a: 1 })

        const saves = [
          () => storage.setItem('key.json', value),
          () => storage.setItemSync('key.json', value),
        ]

        for (const save of saves) {
          expect(save).toThrow(TypeError)
          expect(save).toThrow(`cannot save a value of type ${type} under "key.json"`)
          expect(save).not.toThrow('the-text-of-the-function')
        }

        await storage.idle()

        expect(storage.getItem('key.json')).toEqual({ a: 1 })
        expect(storedText('key.json', dir)).toBe('{"a":1}')
      })
    }
  })

  describe('the background writer', () => {
    let warn: MockInstance

    beforeEach(() => {
      storage.initSync({ dir })
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    })

    afterEach(() => {
      warn.mockRestore()
    })

    it('should write one record at a time, the next waiting while one is held', async () => {
      const held = holdWrites('first.json')
      const open = vi.spyOn(fs.promises, 'open')

      try {
        const first = storage.setItem('first.json', 1)
        await held.reached
        const second = storage.setItem('second.json', 2)
        await new Promise(resolve => setTimeout(resolve, 20))

        expect(open.mock.calls.some(([file]) => path.basename(String(file)).startsWith('.second.json.'))).toBe(false)

        held.release()
        await Promise.all([first, second])

        expect(fs.readFileSync(path.join(dir, 'first.json'), 'utf8')).toBe('1')
        expect(fs.readFileSync(path.join(dir, 'second.json'), 'utf8')).toBe('2')
      } finally {
        held.restore()
        open.mockRestore()
      }
    })

    it('should write the records in the order their wanted states first arose', async () => {
      const rename = vi.spyOn(fs.promises, 'rename')

      try {
        void storage.setItem('a.json', 1)
        void storage.setItem('b.json', 1)
        void storage.setItem('a.json', 2)
        await storage.idle()

        expect(rename.mock.calls.map(([, to]) => path.basename(String(to)))).toEqual(['a.json', 'b.json'])
      } finally {
        rename.mockRestore()
      }
    })

    it('should reject the waiters of a failed write, warn once for the record until a write of it succeeds, keep the wanted state and write it again '
      + 'at the next save', async () => {
      const failing = failWrites('key.json', 'ENOSPC')

      try {
        await expect(storage.setItem('key.json', { a: 1 })).rejects.toMatchObject({ code: 'ENOSPC' })
        await expect(storage.setItem('key.json', { a: 2 })).rejects.toMatchObject({ code: 'ENOSPC' })

        expect(warn).toHaveBeenCalledOnce()
        expect(String(warn.mock.calls[0][0])).toContain(path.join(dir, 'key.json'))
        expect(String(warn.mock.calls[0][0])).toContain('ENOSPC')
        expect(String(warn.mock.calls[0][0])).not.toContain('"a"')
        expect(storage.getItem('key.json')).toEqual({ a: 2 })
        expect(fs.existsSync(path.join(dir, 'key.json'))).toBe(false)

        failing.restore()
        await expect(storage.setItem('key.json', { a: 2 })).resolves.toBeUndefined()

        expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toBe('{"a":2}')

        // a write that succeeded clears the warning: the next failure is warned of again
        const again = failWrites('key.json', 'EIO')
        try {
          await expect(storage.setItem('key.json', { a: 3 })).rejects.toMatchObject({ code: 'EIO' })
        } finally {
          again.restore()
        }

        expect(warn).toHaveBeenCalledTimes(2)
      } finally {
        failing.restore()
        await storage.settled('key.json')
      }
    })

    it('should leave no unhandled rejection for a failed write or removal nobody waits on', async () => {
      const unhandled = vi.fn()
      storage.setItemSync('key.json', { a: 1 })
      const failing = failWrites('key.json', 'EIO')
      process.on('unhandledRejection', unhandled)

      try {
        void storage.setItem('key.json', { a: 2 })
        await storage.idle()
        void storage.removeItem('key.json')
        await storage.idle()
        await settle()
        await settle()

        expect(unhandled).not.toHaveBeenCalled()
        expect(failing.attempts()).toBe(2)
      } finally {
        process.off('unhandledRejection', unhandled)
        failing.restore()
        await storage.settled('key.json')
      }
    })

    it('should settle idle once each waiting state is on disk or failed, never rejecting and trying a failed record again at no later call', async () => {
      const failing = failWrites('failed.json', 'EIO')

      try {
        const failed = storage.setItem('failed.json', 1)
        const fine = storage.setItem('fine.json', 2)

        await expect(storage.idle()).resolves.toBeUndefined()
        await expect(failed).rejects.toMatchObject({ code: 'EIO' })
        await expect(fine).resolves.toBeUndefined()
        expect(fs.readFileSync(path.join(dir, 'fine.json'), 'utf8')).toBe('2')
        expect(failing.attempts()).toBe(1)

        await expect(storage.idle()).resolves.toBeUndefined()
        await settle()

        expect(failing.attempts()).toBe(1)
      } finally {
        failing.restore()
        await storage.settled('failed.json')
      }
    })

    it('should settle a record\'s pending settlement at once with nothing pending, with the write that covers its state, and with a write it wakes '
      + 'again for a record whose last write failed', async () => {
      await expect(storage.settled('key.json')).resolves.toBeUndefined()

      void storage.setItem('key.json', { a: 1 })
      await storage.settled('key.json')

      expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toBe('{"a":1}')

      const failing = failWrites('key.json', 'EIO')
      try {
        await expect(storage.setItem('key.json', { a: 2 })).rejects.toMatchObject({ code: 'EIO' })
        await expect(storage.settled('key.json')).rejects.toMatchObject({ code: 'EIO' })

        expect(failing.attempts()).toBe(2)

        failing.restore()
        await expect(storage.settled('key.json')).resolves.toBeUndefined()

        expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toBe('{"a":2}')
      } finally {
        failing.restore()
        await storage.settled('key.json')
      }
    })

    it('should settle a save of the state in flight and a pending settlement asked while the write is held once it is released', async () => {
      const held = holdWrites('key.json')

      try {
        const first = storage.setItem('key.json', { a: 1 })
        await held.reached
        const settledAt: string[] = []
        const again = storage.setItem('key.json', { a: 1 }).then(() => settledAt.push('again'))
        const asked = storage.settled('key.json').then(() => settledAt.push('asked'))
        await settle()

        expect(settledAt).toEqual([])

        held.release()
        await Promise.all([first, again, asked])

        expect(settledAt.sort()).toEqual(['again', 'asked'])
        expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toBe('{"a":1}')
      } finally {
        held.restore()
      }
    })

    it('should settle a changed save made while a held write then fails on the write that follows it', async () => {
      const held = holdWrites('key.json')

      try {
        const first = storage.setItem('key.json', { a: 1 })
        await held.reached
        const changed = storage.setItem('key.json', { a: 2 })

        // the held write then fails at its rename, its temporary file gone
        for (const name of temporaryFiles(dir)) {
          fs.rmSync(path.join(dir, name))
        }
        held.release()

        await expect(first).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(changed).resolves.toBeUndefined()
        expect(fs.readFileSync(path.join(dir, 'key.json'), 'utf8')).toBe('{"a":2}')
      } finally {
        held.restore()
      }
    })

    it('should write a save back to the state the disk holds made while another state of the record is in flight', async () => {
      await storage.setItem('key.json', { a: 1 })
      const held = holdWrites('key.json')

      try {
        const changed = storage.setItem('key.json', { a: 2 })
        await held.reached
        const back = storage.setItem('key.json', { a: 1 })
        held.release()

        await Promise.all([changed, back])
        await storage.idle()

        expect(storedText('key.json', dir)).toBe('{"a":1}')
      } finally {
        held.restore()
      }
    })

    it('should write nothing for a record whose state returns to the one on disk while it waits for the writer', async () => {
      await storage.setItem('key.json', { a: 1 })
      const open = vi.spyOn(fs.promises, 'open')

      try {
        await Promise.all([
          storage.setItem('key.json', { a: 2 }),
          storage.setItem('key.json', { a: 1 }),
        ])

        expect(open).not.toHaveBeenCalled()
      } finally {
        open.mockRestore()
      }

      expect(storedText('key.json', dir)).toBe('{"a":1}')
    })

    it('should remove at a record\'s first write the temporary files earlier processes left for it, keeping its set-aside copy and another record\'s '
      + 'files', async () => {
      fs.writeFileSync(path.join(dir, '.key.json.4242.tmp'), '')
      fs.writeFileSync(path.join(dir, '.key.json.4243.7.tmp'), '{"a"')
      fs.writeFileSync(path.join(dir, '.key.json.corrupt-1700000000000'), '{"kept"')
      fs.writeFileSync(path.join(dir, '.other.json.4242.tmp'), '')

      await storage.setItem('key.json', { a: 1 })

      expect(fs.readdirSync(dir).sort()).toEqual(['.key.json.corrupt-1700000000000', '.other.json.4242.tmp', 'key.json'])
    })
  })

  describe('a file which does not parse, at a background write', () => {
    let warn: MockInstance

    beforeEach(() => {
      fs.writeFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), '{"signSk":"53CR3T-K3Y"')
      storage.initSync({ dir })
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    })

    afterEach(() => {
      warn.mockRestore()
    })

    const asideCopies = (): string[] => fs.readdirSync(dir).filter(name => name.startsWith('.AccessoryInfo.AABBCCDDEEFF.json.corrupt-'))

    it('should be set aside before the new bytes land', async () => {
      const rename = vi.spyOn(fs.promises, 'rename')

      try {
        await storage.setItem('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' })

        expect(rename.mock.calls.map(([, to]) => path.basename(String(to)))).toEqual([
          expect.stringMatching(/^\.AccessoryInfo\.AABBCCDDEEFF\.json\.corrupt-/),
          'AccessoryInfo.AABBCCDDEEFF.json',
        ])
      } finally {
        rename.mockRestore()
      }

      expect(asideCopies()).toHaveLength(1)
      expect(fs.readFileSync(path.join(dir, asideCopies()[0]), 'utf8')).toBe('{"signSk":"53CR3T-K3Y"')
      expect(fs.readFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), 'utf8')).toBe('{"signSk":"new"}')
    })

    it('should keep its mark where the set-aside is refused, warning and failing that write, and be set aside by the next write first', async () => {
      const rename = fs.promises.rename.bind(fs.promises)
      let refused = 0
      const refusing = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (path.basename(String(to)).includes('.corrupt-') && refused === 0) {
          refused++
          throw Object.assign(new Error(`EACCES: permission denied, rename '${String(from)}'`), { code: 'EACCES' })
        }

        return rename(from, to)
      })

      try {
        await expect(storage.setItem('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' })).rejects.toMatchObject({ code: 'EACCES' })

        expect(fs.readFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), 'utf8')).toBe('{"signSk":"53CR3T-K3Y"')
        expect(warn).toHaveBeenCalledOnce()
        expect(String(warn.mock.calls[0][0])).toContain('EACCES')

        await storage.setItem('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' })
      } finally {
        refusing.mockRestore()
      }

      expect(asideCopies()).toHaveLength(1)
      expect(fs.readFileSync(path.join(dir, asideCopies()[0]), 'utf8')).toBe('{"signSk":"53CR3T-K3Y"')
      expect(fs.readFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), 'utf8')).toBe('{"signSk":"new"}')
    })

    it('should be set aside at a removal of its key', async () => {
      await storage.removeItem('AccessoryInfo.AABBCCDDEEFF.json')

      expect(asideCopies()).toHaveLength(1)
      expect(fs.readFileSync(path.join(dir, asideCopies()[0]), 'utf8')).toBe('{"signSk":"53CR3T-K3Y"')
      expect(fs.existsSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'))).toBe(false)
    })

    it('should keep its mark where the set-aside of setItemSync is refused, throwing from the call, and be set aside by the next write first', () => {
      const refusing = vi.spyOn(fs, 'renameSync').mockImplementationOnce((from) => {
        throw Object.assign(new Error(`EACCES: permission denied, rename '${String(from)}'`), { code: 'EACCES' })
      })

      try {
        expect(() => storage.setItemSync('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' })).toThrow(/EACCES/)
      } finally {
        refusing.mockRestore()
      }

      expect(fs.readFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), 'utf8')).toBe('{"signSk":"53CR3T-K3Y"')

      storage.setItemSync('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' })

      expect(asideCopies()).toHaveLength(1)
      expect(fs.readFileSync(path.join(dir, asideCopies()[0]), 'utf8')).toBe('{"signSk":"53CR3T-K3Y"')
      expect(fs.readFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), 'utf8')).toBe('{"signSk":"new"}')
    })
  })

  describe('setItemSync and removeItemSync over a background write of their record', () => {
    let warn: MockInstance

    beforeEach(() => {
      storage.initSync({ dir })
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    })

    afterEach(() => {
      warn.mockRestore()
    })

    // Each released method with the record's state it leaves on disk.
    const released: [string, (store: HAPFileStorage) => void, string | undefined][] = [
      [
        'setItemSync',
        store => store.setItemSync('key.json', { a: 2 }),
        '{"a":2}',
      ],
      [
        'removeItemSync',
        store => store.removeItemSync('key.json'),
        undefined,
      ],
    ]

    // The record's file and the temporary files left, read once every write has landed, and the warnings printed.
    const outcome = async (): Promise<[string | undefined, string[], number]> => {
      await storage.idle()

      return [
        storedText('key.json', dir),
        temporaryFiles(dir),
        warn.mock.calls.length,
      ]
    }

    // Keeps Node's file threads busy with key derivations, which leaves a step handed to them waiting behind those jobs, and settles once the jobs end.
    const keepFileThreadsBusy = async (): Promise<void> => {
      await Promise.all(Array.from({ length: 8 }, () => promisify(crypto.pbkdf2)('busy', 'salt', 200000, 64, 'sha512')))
    }

    for (const [method, call, state] of released) {
      it(`should leave the file on the state ${method} writes when it is called while the write is held between its steps`, async () => {
        const held = holdWrites('key.json')

        try {
          const earlier = storage.setItem('key.json', { a: 1 })
          await held.reached
          call(storage)
          held.release()

          await expect(earlier).resolves.toBeUndefined()
          expect(await outcome()).toEqual([state, [], 0])
        } finally {
          held.restore()
        }
      })
    }

    for (const [method, call, state] of released) {
      it(`should leave the file on the state ${method} writes when it is called with the write's rename issued behind busy file threads`, async () => {
        const held = holdWrites('key.json')

        try {
          const earlier = storage.setItem('key.json', { a: 1 })
          await held.reached

          // the file threads are kept busy, which leaves the issued rename waiting behind them
          const busy = keepFileThreadsBusy()
          held.release()
          await held.issued
          call(storage)
          await busy

          await expect(earlier).resolves.toBeUndefined()
          expect(await outcome()).toEqual([state, [], 0])
        } finally {
          held.restore()
        }
      })
    }

    for (const [method, call, state] of released) {
      it(`should leave the file on the state ${method} writes when it is called in the turn of a save of the same record`, async () => {
        const earlier = storage.setItem('key.json', { a: 1 })
        call(storage)

        // the released method took the record's waiting state as its own, which leaves nothing of the record to the writer
        // @ts-expect-error: private access
        expect(storage.queued.has('key.json')).toBe(false)
        await expect(earlier).resolves.toBeUndefined()
        expect(await outcome()).toEqual([state, [], 0])
      })
    }

    it('should hand a save it took in that save\'s turn back to the writer where setItemSync fails, which settles it with memory\'s state on disk', async () => {
      let settled = false
      void storage.setItem('key.json', { a: 1 }).then(() => {
        settled = true
      })

      // the released write fails at the sync of its bytes
      const fsyncSync = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
      })

      try {
        expect(() => storage.setItemSync('key.json', { a: 2 })).toThrow(/EIO/)
      } finally {
        fsyncSync.mockRestore()
      }

      await storage.idle()

      expect(settled).toBe(true)
      expect(storedText('key.json', dir)).toBe('{"a":1}')
    })

    for (const [method, call, state] of released) {
      it(`should leave the file on the state ${method} writes when it is called while another record's write holds the writer`, async () => {
        const held = holdWrites('other.json')

        try {
          const other = storage.setItem('other.json', 1)
          await held.reached
          const earlier = storage.setItem('key.json', { a: 1 })
          call(storage)

          // the earlier save settles once the released method's own write returns, with the other record's write still held
          await expect(earlier).resolves.toBeUndefined()
          held.release()

          await expect(other).resolves.toBeUndefined()
          expect(await outcome()).toEqual([state, [], 0])
          expect(storedText('other.json', dir)).toBe('1')
        } finally {
          held.restore()
        }
      })
    }

    // The rounds of a race on the real file threads, a fresh store in each: with the threads idle, and kept busy by key derivations that a step handed to
    // them waits behind.
    const rounds = ['idle', 'kept busy'].flatMap(threads => [1, 2, 3, 4, 5].map((round): [string, number] => [threads, round]))

    // Calls setItemSync once the record's held background step is issued, the file threads idle or kept busy, and waits for that step to end and for
    // the writer's turn after it.
    const callOnceIssued = async (held: HeldFileSteps, threads: string): Promise<void> => {
      await held.reached

      const busy = threads === 'idle'
        ? Promise.resolve()
        : keepFileThreadsBusy()

      held.release()
      await held.issued
      storage.setItemSync('key.json', { a: 2 })
      await Promise.all([held.ended, busy])
      await settle()
    }

    for (const [threads, round] of rounds) {
      it('should leave the file the next start reads on the value setItemSync writes when it is called once a background removal of its record '
        + `is issued, with the file threads ${threads}, in round ${round}`, async () => {
        const held = holdFileSteps('key.json')

        try {
          storage.setItemSync('key.json', { a: 1 })
          void storage.removeItem('key.json')
          await callOnceIssued(held, threads)
          await storage.idle()

          const next = new HAPFileStorage()
          next.initSync({ dir })

          expect(storedText('key.json', dir)).toBe('{"a":2}')
          expect(next.getItem('key.json')).toEqual({ a: 2 })
        } finally {
          held.restore()
        }
      })
    }

    for (const [threads, round] of rounds) {
      it('should leave the file on the value setItemSync writes when it is called once a background set-aside of its record is issued, with '
        + `the file threads ${threads}, in round ${round}`, async () => {
        // the record's file does not parse, which a start reads as a file to set aside at the record's next write
        fs.writeFileSync(path.join(dir, 'key.json'), '{"a"')
        storage.initSync({ dir })
        const held = holdFileSteps('key.json')

        try {
          void storage.setItem('key.json', { a: 1 })
          await callOnceIssued(held, threads)
          await storage.idle()

          expect(storedText('key.json', dir)).toBe('{"a":2}')
        } finally {
          held.restore()
        }
      })
    }

    it('should settle idle and a pending settlement asked over setItemSync while a background removal of its record is held only once the file holds '
      + 'memory\'s state', async () => {
      const held = holdFileSteps('key.json')

      try {
        storage.setItemSync('key.json', { a: 1 })
        void storage.removeItem('key.json')
        await held.reached
        storage.setItemSync('key.json', { a: 2 })

        // each reads the record's file as it settles
        const settledOn: string[] = []
        void storage.idle().then(() => settledOn.push(`idle ${storedText('key.json', dir)}`))
        void storage.settled('key.json').then(() => settledOn.push(`settled ${storedText('key.json', dir)}`))
        await settle()

        expect(settledOn).toEqual([])

        held.release()
        await held.ended
        await settle()
        await storage.idle()

        expect(settledOn.sort()).toEqual(['idle {"a":2}', 'settled {"a":2}'])
      } finally {
        held.restore()
      }
    })

    it('should write the record from memory once a held background removal of it ends, under a setItemSync that lands and a later one that fails '
      + 'having taken no save', async () => {
      const held = holdFileSteps('key.json')

      try {
        storage.setItemSync('key.json', { a: 1 })
        void storage.removeItem('key.json')
        await held.reached
        storage.setItemSync('key.json', { a: 2 })

        // the later call fails at the sync of its bytes, with no save of the record waiting for it to take
        const fsyncSync = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
          throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
        })

        try {
          expect(() => storage.setItemSync('key.json', { a: 3 })).toThrow(/EIO/)
        } finally {
          fsyncSync.mockRestore()
        }

        held.release()
        await held.ended
        await settle()
        await storage.idle()

        expect(storedText('key.json', dir)).toBe('{"a":2}')
        expect(storage.getItem('key.json')).toEqual({ a: 2 })
      } finally {
        held.restore()
      }
    })

    it('should leave the file the next start reads on the value a second setItemSync writes when both land while one background removal of their record '
      + 'is held', async () => {
      const held = holdFileSteps('key.json')

      try {
        storage.setItemSync('key.json', { a: 1 })
        void storage.removeItem('key.json')
        await held.reached
        storage.setItemSync('key.json', { a: 2 })

        // the second call takes the record the first call's end queued behind the abandoned removal, and lands while that removal's step is still held
        storage.setItemSync('key.json', { a: 3 })
        held.release()
        await held.ended
        await settle()
        await storage.idle()

        const next = new HAPFileStorage()
        next.initSync({ dir })

        expect(storedText('key.json', dir)).toBe('{"a":3}')
        expect(next.getItem('key.json')).toEqual({ a: 3 })
      } finally {
        held.restore()
      }
    })

    it('should settle a save that waited during a held background removal of its record, taken by a setItemSync that fails, only once the file holds '
      + 'memory\'s state', async () => {
      const held = holdFileSteps('key.json')
      const settledOn: string[] = []

      try {
        storage.setItemSync('key.json', { a: 1 })
        void storage.removeItem('key.json')
        await held.reached
        storage.setItemSync('key.json', { a: 2 })

        // the save waits for the writer behind the abandoned removal, and reads the record's file as it settles
        void storage.setItem('key.json', { a: 3 }).then(
          () => settledOn.push(`settled ${storedText('key.json', dir)}`),
          () => settledOn.push('rejected'),
        )

        // the later call takes the waiting save and fails at the sync of its bytes, which hands the save back to the writer
        const fsyncSync = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
          throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
        })

        try {
          expect(() => storage.setItemSync('key.json', { a: 4 })).toThrow(/EIO/)
        } finally {
          fsyncSync.mockRestore()
        }

        held.release()
        await held.ended
        await settle()
        await storage.idle()

        expect(settledOn).toEqual(['settled {"a":3}'])
        expect(storedText('key.json', dir)).toBe('{"a":3}')
      } finally {
        held.restore()
      }
    })

    it('should leave no file, with memory and the next start reading nothing, where setItemSync fails over a background removal of its record abandoned '
      + 'before its removal step', async () => {
      storage.setItemSync('key.json', { a: 1 })
      void storage.removeItem('key.json')

      // the writer's pass starts in a microtask and takes the removal, which then waits on the directory's creation, ahead of any step on the file
      await Promise.resolve()
      // @ts-expect-error: private access
      expect(storage.flight?.key).toBe('key.json')

      // the call fails at the sync of its bytes, which leaves the file on the earlier value and abandons the removal before its step
      const fsyncSync = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
      })

      try {
        expect(() => storage.setItemSync('key.json', { a: 2 })).toThrow(/EIO/)
      } finally {
        fsyncSync.mockRestore()
      }

      await storage.idle()

      const next = new HAPFileStorage()
      next.initSync({ dir })

      expect(storedText('key.json', dir)).toBeUndefined()
      expect(storage.getItem('key.json')).toBeUndefined()
      expect(next.getItem('key.json')).toBeUndefined()
    })

    it('should write the record from memory where a setItemSync that fails takes the record\'s place behind an ended background removal, with another '
      + 'record\'s write holding the writer', async () => {
      const held = holdFileSteps('key.json')
      const reached = deferred()
      const gate = deferred()
      const open = fs.promises.open.bind(fs.promises)

      // the other record's write is held at the creation of its temporary file, which keeps the writer on that record
      const opened = vi.spyOn(fs.promises, 'open').mockImplementation(async (file, ...args) => {
        if (path.basename(String(file)).startsWith('.other.json.')) {
          reached.resolve()
          await gate.promise
        }

        return open(file, ...args)
      })

      try {
        storage.setItemSync('key.json', { a: 1 })
        void storage.removeItem('key.json')
        await held.reached

        const other = storage.setItem('other.json', 1)

        storage.setItemSync('key.json', { a: 2 })
        held.release()
        await held.ended
        await reached.promise

        // the abandoned removal has ended and taken the file, and the record waits behind the other record's write with no save of its own
        expect(storedText('key.json', dir)).toBeUndefined()

        // the later call takes the record's place in the queue and fails at the sync of its bytes
        const fsyncSync = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
          throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
        })

        try {
          expect(() => storage.setItemSync('key.json', { a: 3 })).toThrow(/EIO/)
        } finally {
          fsyncSync.mockRestore()
        }

        gate.resolve()
        await other
        await storage.idle()

        expect(storedText('key.json', dir)).toBe('{"a":2}')
        expect(storage.getItem('key.json')).toEqual({ a: 2 })
      } finally {
        gate.resolve()
        opened.mockRestore()
        held.restore()
      }
    })
  })

  describe('the exit', () => {
    // The repository's root, where the child process resolves the compiled suite.
    const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

    /* The child's script: a store over the directory the row names, and the case the row names run in it before the child ends. A synthetic failure is
     * made by replacing the store's file call for one record's temporary files.
     */
    const SCRIPT = [
      'import fs from \'node:fs\'',
      'import { HAPFileStorage } from \'./dist-spec/lib/model/HAPFileStorage.js\'',
      'const failure = () => Object.assign(new Error(\'EIO: a synthetic failure\'), { code: \'EIO\' })',
      'const store = new HAPFileStorage()',
      'store.initSync({ dir: process.env.STORE_DIR })',
      'switch (process.env.STORE_CASE) {',
      '  case \'now\':',
      '    store.setItem(\'key.json\', { a: 1 })',
      '    process.exit(0)',
      '  case \'later\':',
      '    store.setItem(\'key.json\', { a: 1 })',
      '    setImmediate(() => process.exit(0))',
      '    break',
      '  case \'end\':',
      '    store.setItem(\'key.json\', { a: 1 })',
      '    break',
      '  case \'failed\': {',
      '    const open = fs.promises.open',
      '    fs.promises.open = async (file, ...rest) => String(file).includes(\'.key.json.\') ? Promise.reject(failure()) : open(file, ...rest)',
      '    await store.setItem(\'key.json\', { a: 1 }).catch(() => undefined)',
      '    process.exit(0)',
      '  }',
      '  case \'remove\':',
      '    store.removeItem(\'key.json\')',
      '    process.exit(0)',
      '  case \'exit-fails\': {',
      '    const openSync = fs.openSync',
      '    fs.openSync = (file, ...rest) => { if (String(file).includes(\'.first.json.\')) { throw failure() } return openSync(file, ...rest) }',
      '    store.setItem(\'first.json\', 1)',
      '    store.setItem(\'second.json\', 2)',
      '    process.exit(0)',
      '  }',
      '  case \'unchanged\':',
      '    store.setItem(\'key.json\', { a: 1 })',
      '    process.exit(0)',
      '}',
    ].join('\n')

    // Runs the case in a child process of the Node line the suite runs on, its environment built from nothing but the path and the case.
    async function run(name: string): Promise<{ stderr: string, stdout: string }> {
      return await promisify(execFile)(process.execPath, [
        '--input-type=module',
        '-e',
        SCRIPT,
      ], {
        cwd: ROOT,
        env: {
          PATH: process.env.PATH,
          STORE_CASE: name,
          STORE_DIR: dir,
        },
      })
    }

    // The record as the next start reads it.
    function nextStart(key: string): unknown {
      const next = new HAPFileStorage()
      next.initSync({ dir })

      return next.getItem(key)
    }

    for (const [moment, name] of [
      ['in the save\'s own turn', 'now'],
      ['a turn after the save', 'later'],
      ['as the child ends with nothing left to run', 'end'],
    ]) {
      it(`should leave the record pending at an exit ${moment} on disk`, { timeout: 30000 }, async () => {
        await run(name)

        expect(nextStart('key.json')).toEqual({ a: 1 })
      })
    }

    it('should write at the exit a record whose background write failed before it, which the next start reads', { timeout: 30000 }, async () => {
      const { stderr } = await run('failed')

      expect(stderr).toContain('EIO')
      expect(nextStart('key.json')).toEqual({ a: 1 })
    })

    it('should leave no file for a removal pending at an exit in its own turn', { timeout: 30000 }, async () => {
      fs.writeFileSync(path.join(dir, 'key.json'), '{"a":0}')

      await run('remove')

      expect(fs.existsSync(path.join(dir, 'key.json'))).toBe(false)
    })

    it('should remove at the next process\'s first write of the record the temporary file an earlier one left', { timeout: 30000 }, async () => {
      fs.writeFileSync(path.join(dir, '.key.json.99999.3.tmp'), '')

      await run('end')

      expect(temporaryFiles(dir)).toEqual([])
      expect(nextStart('key.json')).toEqual({ a: 1 })
    })

    it('should warn of a record whose exit write fails and still write the next', { timeout: 30000 }, async () => {
      const { stderr } = await run('exit-fails')

      expect(stderr).toContain(path.join(dir, 'first.json'))
      expect(stderr).toContain('EIO')
      expect(nextStart('first.json')).toBeUndefined()
      expect(nextStart('second.json')).toBe(2)
      expect(temporaryFiles(dir)).toEqual([])
    })

    it('should write nothing at an exit where nothing waits', { timeout: 30000 }, async () => {
      fs.writeFileSync(path.join(dir, 'key.json'), '{"a":1}')
      const before = fs.statSync(path.join(dir, 'key.json')).mtimeMs

      const { stderr } = await run('unchanged')

      expect(stderr).toBe('')
      expect(fs.readdirSync(dir)).toEqual(['key.json'])
      expect(fs.statSync(path.join(dir, 'key.json')).mtimeMs).toBe(before)
    })
  })

  describe('unsupported node-persist methods', () => {
    for (const name of [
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
      'stopInterval',
    ]) {
      it(`should fail loudly when calling ${name}()`, () => {
        storage.initSync({ dir })
        const method = (storage as unknown as Record<string, (...args: unknown[]) => unknown>)[name]
        expect(typeof method).toEqual('function')
        expect(() => method()).toThrow(new RegExp(`${name}.*${IMPLEMENTED}`))
      })
    }
  })
})
