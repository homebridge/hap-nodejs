import type { Mock } from 'node:test'

import type { HeldFileSteps } from '../../test-utils/storeFixtures.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { callArguments } from '../../test-utils/callArguments.js'
import { afterRow } from '../../test-utils/runner/afterRow.js'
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

// Read once as the spec loads: the rows that make a symlink are skipped where the machine permits none.
const SYMLINKS_REFUSED = !symlinksPermitted()

// The methods the store implements, as its refusals name them.
const IMPLEMENTED = 'initSync, getItem, setItem, removeItem, idle, settled, setItemSync and removeItemSync'

// The names of the temporary files standing in a directory.
function temporaryFiles(directory: string): string[] {
  return fs.readdirSync(directory).filter(name => name.endsWith('.tmp'))
}

// What a row's refusal is asked about one file call: its entry in the list, the entries before it, and the path it was made on.
interface FileCall {
  readonly call: string
  readonly earlier: readonly string[]
  readonly file: string
}

// The file calls a row refuses, and the code of the error each of them throws. Windows gives a directory's sync EPERM.
interface Refusal {
  readonly code: string
  readonly refuses: (made: FileCall) => boolean
}

/* Mocks the synchronous calls that open, sync, close, rename and remove a file until the row ends, and answers the list each of them joins as it begins, by
 * what it does and to what: `directory` for the storage directory, `temporary` for a name that opens with a dot, as no record's does, and its own name for
 * any other file. A descriptor goes by the file it was last opened on, because the system hands a closed descriptor's number out again to the next open.
 * A call the row refuses is listed as refused and throws, and every other call goes through.
 */
function listFileCalls(directory: string, refusal?: Refusal): string[] {
  const { closeSync, fsyncSync, openSync, renameSync, rmSync } = fs
  const calls: string[] = []
  const opened = new Map<number, string>()

  const nameOf = (file: string): string => {
    if (file === directory) {
      return 'directory'
    }

    const name = path.basename(file)

    return name.startsWith('.')
      ? 'temporary'
      : name
  }

  const begin = (act: string, file: string): void => {
    const call = `${act} ${nameOf(file)}`

    if (refusal?.refuses({ call, earlier: calls, file })) {
      calls.push(`${call} refused`)

      throw Object.assign(new Error(`${refusal.code}: a synthetic failure, ${call}`), { code: refusal.code })
    }

    calls.push(call)
  }

  const standIns = [
    mock.method(fs, 'openSync', (...args: Parameters<typeof openSync>) => {
      const file = String(args[0])
      begin('open', file)
      const descriptor = openSync(...args)
      opened.set(descriptor, file)

      return descriptor
    }),
    mock.method(fs, 'fsyncSync', (descriptor: number) => {
      begin('sync', opened.get(descriptor)!)
      fsyncSync(descriptor)
    }),
    mock.method(fs, 'closeSync', (descriptor: number) => {
      begin('close', opened.get(descriptor)!)
      closeSync(descriptor)
    }),
    mock.method(fs, 'renameSync', (...args: Parameters<typeof renameSync>) => {
      begin('rename', String(args[0]))
      renameSync(...args)
    }),
    mock.method(fs, 'rmSync', (...args: Parameters<typeof rmSync>) => {
      begin('remove', String(args[0]))
      rmSync(...args)
    }),
  ]

  afterRow(() => {
    for (const standIn of standIns) {
      standIn.mock.restore()
    }
  })

  return calls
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
      assert.equal(fs.statSync(nested).isDirectory(), true)
    })

    it('should load existing files as raw-key filenames containing bare JSON values', () => {
      // layout written by node-persist 0.0.12: filename is the raw key, content is JSON.stringify(value)
      fs.writeFileSync(path.join(dir, 'AccessoryInfo.CC223DE3CEF3.json'), '{"displayName":"Outlet","configVersion":2}')
      storage.initSync({ dir })
      assert.deepEqual(storage.getItem('AccessoryInfo.CC223DE3CEF3.json'), { displayName: 'Outlet', configVersion: 2 })
    })

    it('should ignore dotfiles when loading the storage directory', () => {
      fs.writeFileSync(path.join(dir, '.DS_Store'), '"junk"')
      storage.initSync({ dir })
      assert.equal(storage.getItem('.DS_Store'), undefined)
    })

    it('should ignore directories when loading the storage directory', () => {
      // reading a directory as a file would abort startup with EISDIR
      fs.mkdirSync(path.join(dir, 'backup'))
      fs.writeFileSync(path.join(dir, 'key.json'), '1')

      assert.doesNotThrow(() => storage.initSync({ dir }))
      assert.equal(storage.getItem('backup'), undefined)
      assert.deepEqual(storage.getItem('key.json'), 1)
    })

    it('should ignore a symlink pointing at a directory, which does not report as one', { skip: SYMLINKS_REFUSED }, () => {
      // a symlink is not a directory to readdir, so it would otherwise reach readFileSync and throw EISDIR
      fs.mkdirSync(path.join(dir, 'backup'))
      fs.symlinkSync(path.join(dir, 'backup'), path.join(dir, 'backup-link'))
      fs.writeFileSync(path.join(dir, 'key.json'), '1')

      assert.doesNotThrow(() => storage.initSync({ dir }))
      assert.equal(storage.getItem('backup-link'), undefined)
      assert.deepEqual(storage.getItem('key.json'), 1)
    })

    it('should still load a symlink pointing at a file', { skip: SYMLINKS_REFUSED }, () => {
      fs.writeFileSync(path.join(dir, 'target.json'), '1')
      fs.symlinkSync(path.join(dir, 'target.json'), path.join(dir, 'link.json'))

      storage.initSync({ dir })
      assert.deepEqual(storage.getItem('link.json'), 1)
    })

    it('should ignore a symlink pointing at nothing rather than failing on it', { skip: SYMLINKS_REFUSED }, () => {
      fs.symlinkSync(path.join(dir, 'missing.json'), path.join(dir, 'dangling.json'))
      fs.writeFileSync(path.join(dir, 'key.json'), '1')

      assert.doesNotThrow(() => storage.initSync({ dir }))
      assert.equal(storage.getItem('dangling.json'), undefined)
      assert.deepEqual(storage.getItem('key.json'), 1)
    })

    it('should type the value as any without a type argument and as T or undefined with one', () => {
      fs.writeFileSync(path.join(dir, 'key.json'), '{"a":1}')
      storage.initSync({ dir })

      // node-persist typed it as any, so a plugin which names the type of the variable must keep building
      const untyped: { a: number } = storage.getItem('key.json')
      assert.equal(untyped.a, 1)

      const typed = storage.getItem<{ a: number }>('key.json')
      typed satisfies Exactly<typeof typed, { a: number } | undefined>
      // @ts-expect-error: the value is of that type and of no other.
      typed satisfies Exactly<typeof typed, { a: number }>
    })

    it('should say how to fix a file which this user can not read', { skip: process.getuid?.() === 0 }, () => {
      const file = path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json')
      fs.writeFileSync(file, '{}', { mode: 0o000 }) // like a file saved by root with sudo, readable by its owner only
      try {
        assert.throws(() => storage.initSync({ dir }), (error: Error) => error.message.includes(`'${file}' cannot be read by this user (EACCES)`))
        assert.throws(() => storage.initSync({ dir }), (error: Error) => error.message.includes('chown'))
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
      const read = mock.method(fs, 'readFileSync', ((file: fs.PathOrFileDescriptor, options: 'utf8') => {
        if (String(file) === gone) {
          throw Object.assign(new Error(`ENOENT: no such file or directory, open '${gone}'`), { code: 'ENOENT' })
        }

        return readFileSync(file, options)
      }) as typeof fs.readFileSync)

      try {
        assert.doesNotThrow(() => storage.initSync({ dir }))
      } finally {
        read.mock.restore()
      }

      assert.equal(storage.getItem('gone.json'), undefined)
      assert.equal(storage.getItem('key.json'), 2)
    })

    it('should treat files with invalid JSON as undefined instead of throwing', () => {
      const warn = mock.method(console, 'warn', () => {})
      try {
        fs.writeFileSync(path.join(dir, 'corrupt.json'), '{ not json !')
        assert.doesNotThrow(() => storage.initSync({ dir }))
        assert.equal(storage.getItem('corrupt.json'), undefined)
      } finally {
        warn.mock.restore()
      }
    })

    it('should set a file with invalid JSON aside, so the next save does not overwrite what is left of it', () => {
      const warn = mock.method(console, 'warn', () => {})
      try {
        fs.writeFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), '{"signSk":"53CR3T-K3Y"')
        storage.initSync({ dir })
        // what HAP-NodeJS does next for an accessory whose file reads as nothing
        storage.setItemSync('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' })

        const asideName = fs.readdirSync(dir).find(name => name.startsWith('.AccessoryInfo.AABBCCDDEEFF.json.corrupt-'))
        assert.notEqual(asideName, undefined)
        assert.equal(fs.readFileSync(path.join(dir, asideName!), 'utf8'), '{"signSk":"53CR3T-K3Y"')
        assert.ok(warn.mock.calls[0].arguments.join(' ').includes(path.join(dir, asideName!)))

        // the dot keeps the copy from being loaded, and set aside again, at the next start
        warn.mock.resetCalls()
        new HAPFileStorage().initSync({ dir })
        assert.equal(warn.mock.callCount(), 0)
      } finally {
        warn.mock.restore()
      }
    })

    it('should leave a file which is not JSON alone while its key is not used, like the certificate of a plugin', () => {
      const warn = mock.method(console, 'warn', () => {})
      try {
        // homebridge-govee keeps a binary certificate in the same persist folder
        const certificate = Buffer.from([0x30, 0x82, 0x0A, 0xFF, 0x00, 0x01])
        fs.writeFileSync(path.join(dir, 'govee.pfx'), certificate)
        storage.initSync({ dir })
        storage.setItemSync('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' })
        storage.removeItemSync('IdentifierCache.AABBCCDDEEFF.json')

        assert.deepEqual(fs.readFileSync(path.join(dir, 'govee.pfx')), certificate)
        assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes('corrupt')), [])
        assert.equal(warn.mock.callCount(), 0)
      } finally {
        warn.mock.restore()
      }
    })

    it('should set a file with invalid JSON aside before its key is removed', () => {
      const warn = mock.method(console, 'warn', () => {})
      try {
        fs.writeFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), '{"signSk":"53CR3T-K3Y"')
        storage.initSync({ dir })
        storage.removeItemSync('AccessoryInfo.AABBCCDDEEFF.json')

        const asideName = fs.readdirSync(dir).find(name => name.startsWith('.AccessoryInfo.AABBCCDDEEFF.json.corrupt-'))
        assert.notEqual(asideName, undefined)
        assert.equal(fs.readFileSync(path.join(dir, asideName!), 'utf8'), '{"signSk":"53CR3T-K3Y"')
      } finally {
        warn.mock.restore()
      }
    })

    it('should name a file with invalid JSON in a warning, without printing what it holds', () => {
      const warn = mock.method(console, 'warn', () => {})
      try {
        fs.writeFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), '{"signSk":"53CR3T-K3Y"')
        fs.writeFileSync(path.join(dir, 'valid.json'), '{"a":1}')
        storage.initSync({ dir })
        storage.getItem('valid.json')
        storage.getItem('AccessoryInfo.AABBCCDDEEFF.json')
        storage.getItem('AccessoryInfo.AABBCCDDEEFF.json')

        assert.equal(warn.mock.callCount(), 1) // not for the valid file, and once only
        const message: string = warn.mock.calls[0].arguments.join(' ')
        assert.ok(message.includes(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json')))
        assert.ok(!message.includes('53CR3T'))
        assert.ok(!message.includes('signSk'))
      } finally {
        warn.mock.restore()
      }
    })

    it('should default to the relative directory \'persist\' like node-persist 0.0.12', () => {
      const previousCwd = process.cwd()
      try {
        process.chdir(dir)
        storage.initSync()
        storage.setItemSync('key.json', { foo: 1 })
        assert.deepEqual(fs.readFileSync(path.join(dir, 'persist', 'key.json'), 'utf8'), '{"foo":1}')
      } finally {
        process.chdir(previousCwd)
      }
    })

    it('should reject relative custom directories', () => {
      assert.throws(() => storage.initSync({ dir: 'relative/persist/path' }), { message: /absolute/ })
    })

    it('should accept an absolute custom directory with a trailing separator', () => {
      storage.initSync({ dir: dir + path.sep })
      storage.setItemSync('key.json', 1)
      assert.deepEqual(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '1')
    })

    it('should reject a dir option which is not a string instead of silently using the default directory', () => {
      assert.throws(() => storage.initSync({ dir: undefined }), { message: /absolute/ })
    })

    it('should reject unsupported node-persist init options instead of silently ignoring them', () => {
      // @ts-expect-error: deliberately test an illegal option
      assert.throws(() => storage.initSync({ dir, ttl: true }), { message: /ttl/ })
    })

    it('should merge keys of a second directory on re-init and redirect writes to it, like node-persist 0.0.12', () => {
      const secondDir = tempDir()
      try {
        fs.writeFileSync(path.join(dir, 'first.json'), '1')
        fs.writeFileSync(path.join(secondDir, 'second.json'), '2')

        storage.initSync({ dir })
        storage.initSync({ dir: secondDir })

        assert.deepEqual(storage.getItem('first.json'), 1)
        assert.deepEqual(storage.getItem('second.json'), 2)

        storage.setItemSync('third.json', 3)
        assert.equal(fs.existsSync(path.join(secondDir, 'third.json')), true)
        assert.equal(fs.existsSync(path.join(dir, 'third.json')), false)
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
      assert.equal(raw.equals(Buffer.from(JSON.stringify(value), 'utf8')), true)
    })

    it('should use the raw key as the filename without hashing or escaping', () => {
      storage.setItemSync('IdentifierCache.CC223DE3CEF3.json', {})
      assert.deepEqual(fs.readdirSync(dir), ['IdentifierCache.CC223DE3CEF3.json'])
    })

    it('should overwrite an existing value', () => {
      storage.setItemSync('key.json', { a: 1 })
      storage.setItemSync('key.json', { b: 2 })
      assert.deepEqual(storage.getItem('key.json'), { b: 2 })
      assert.deepEqual(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"b":2}')
    })

    it('should leave no temporary file behind after writing atomically', () => {
      storage.setItemSync('key.json', { a: 1 })
      assert.deepEqual(fs.readdirSync(dir), ['key.json'])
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

        assert.equal(first, 0o600)
        assert.equal(fs.statSync(path.join(dir, 'AccessoryInfo.CC223DE3CEF3.json')).mode & 0o777, 0o600)
      } finally {
        process.umask(previous)
      }
    })

    it('should keep the previous contents intact when serializing the new value fails', () => {
      storage.setItemSync('key.json', { a: 1 })
      const circular: Record<string, unknown> = {}
      circular.self = circular

      assert.throws(() => storage.setItemSync('key.json', circular))
      assert.deepEqual(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":1}')
      assert.deepEqual(fs.readdirSync(dir), ['key.json'])
    })

    it('should keep the previous in-memory value when the write fails, so memory matches the disk', () => {
      storage.setItemSync('key.json', { a: 1 })
      const circular: Record<string, unknown> = {}
      circular.self = circular

      assert.throws(() => storage.setItemSync('key.json', circular))
      // everything is served from memory, so a cached value which never reached the disk reads as saved until a restart
      assert.deepEqual(storage.getItem('key.json'), { a: 1 })
    })

    it('should not remember a key whose only write failed', () => {
      // renaming onto an existing directory fails, after the temporary file has been written
      fs.mkdirSync(path.join(dir, 'occupied'))

      assert.throws(() => storage.setItemSync('occupied', { a: 1 }))
      assert.equal(storage.getItem('occupied'), undefined)
    })

    it('should write the temporary file beside its target, as renaming across directories is not atomic', () => {
      const renameSync = mock.method(fs, 'renameSync')
      try {
        storage.setItemSync('key.json', { a: 1 })

        assert.equal(renameSync.mock.callCount(), 1)
        const [temporaryFile, file] = renameSync.mock.calls[0]?.arguments as [string, string]
        assert.deepEqual(path.dirname(temporaryFile), path.dirname(file))
      } finally {
        renameSync.mock.restore()
      }
    })

    it('should recreate a storage directory which was removed at runtime, like node-persist 0.0.12', () => {
      // 0.0.12 did mkdirp.sync(path.dirname(file)) before every write
      fs.rmSync(dir, { recursive: true, force: true })

      storage.setItemSync('key.json', { a: 1 })
      assert.deepEqual(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":1}')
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
        assert.throws(() => storage.setItemSync(key, { a: 1 }), { message: /plain filename/ })
        assert.deepEqual(fs.readdirSync(dir), [])
      })
    }

    it('should reject a key escaping the storage directory rather than writing outside it', () => {
      const inner = new HAPFileStorage()
      inner.initSync({
        dir: path.join(dir, 'inner'),
      })

      assert.throws(() => inner.setItemSync(`..${path.sep}escaped.json`, { a: 1 }), { message: /plain filename/ })
      assert.deepEqual(fs.readdirSync(dir), ['inner'])
    })

    it('should clean up the temporary file when replacing the target fails', () => {
      // renaming onto an existing directory fails, after the temporary file has been written
      fs.mkdirSync(path.join(dir, 'occupied'))

      assert.throws(() => storage.setItemSync('occupied', { a: 1 }))
      // the temporary file is cleaned up rather than left behind in the user's storage directory
      assert.deepEqual(fs.readdirSync(dir), ['occupied'])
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

      assert.deepEqual(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":1}')
      assert.equal(fs.statSync(path.join(dir, 'key.json')).mode & 0o777, 0o600)
      assert.deepEqual(leftovers.map(leftover => fs.readFileSync(leftover, 'utf8')), ['stale', 'stale'])
    })

    it('should refuse a file which appears at the temporary name before the create, keeping the previous file and value', () => {
      storage.setItemSync('key.json', { a: 1 })

      // as another writer would plant it, which an exclusive create never writes through
      const { openSync } = fs
      const spy = mock.method(fs, 'openSync')
      spy.mock.mockImplementation((file, flags, mode) => {
        if (isTemporaryOf(file, 'key.json')) {
          fs.writeFileSync(file, 'planted')
        }

        return openSync(file, flags, mode)
      })

      try {
        assert.throws(() => storage.setItemSync('key.json', { b: 2 }), { message: /EEXIST/ })
      } finally {
        spy.mock.restore()
      }

      assert.deepEqual(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":1}')
      assert.deepEqual(storage.getItem('key.json'), { a: 1 })
      assert.deepEqual(fs.readdirSync(dir), ['key.json'])
    })

    it('should sync the temporary file\'s bytes to the disk before renaming it over its target', () => {
      const calls = listFileCalls(dir)

      storage.setItemSync('key.json', { a: 1 })

      // synced, then closed ahead of the rename, which must not act on a file this process still holds open
      assert.deepEqual(calls.filter(call => call.endsWith(' temporary') || call.startsWith('rename')), [
        'open temporary',
        'sync temporary',
        'close temporary',
        'rename temporary',
      ])
    })

    it('should sync the storage directory after the rename, which keeps the renamed entry through a power loss', () => {
      const calls = listFileCalls(dir)

      storage.setItemSync('key.json', { a: 1 })

      assert.deepEqual(calls.filter(call => call === 'rename temporary' || call.includes(' directory')), [
        'rename temporary',
        'open directory',
        'sync directory',
        'close directory',
      ])
    })

    it('should still save when the storage directory cannot be opened to sync it', () => {
      listFileCalls(dir, {
        code: 'EPERM',
        refuses: ({ call }) => call === 'open directory',
      })

      assert.doesNotThrow(() => storage.setItemSync('key.json', { a: 1 }))

      assert.deepEqual(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":1}')
      assert.deepEqual(storage.getItem('key.json'), { a: 1 })
      assert.deepEqual(fs.readdirSync(dir), ['key.json'])
    })

    it('should still save when the storage directory opens but cannot be synced, closing its descriptor after the failed sync', () => {
      storage.setItemSync('key.json', { a: 1 })

      const calls = listFileCalls(dir, {
        code: 'EPERM',
        refuses: ({ call, earlier }) => call.startsWith('sync') && earlier.includes('rename temporary'),
      })

      assert.doesNotThrow(() => storage.setItemSync('key.json', { b: 2 }))

      assert.deepEqual(calls.filter(call => call.includes(' directory')), [
        'open directory',
        'sync directory refused',
        'close directory',
      ])
      assert.deepEqual(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"b":2}')
      assert.deepEqual(storage.getItem('key.json'), { b: 2 })
      assert.deepEqual(fs.readdirSync(dir), ['key.json'])
    })

    it('should throw and keep the previous file and value, closing the descriptor and leaving no temporary file, when the sync fails', () => {
      storage.setItemSync('key.json', { a: 1 })

      const calls = listFileCalls(dir, {
        code: 'EIO',
        refuses: ({ call, file }) => call.startsWith('sync') && isTemporaryOf(file, 'key.json'),
      })

      assert.throws(() => storage.setItemSync('key.json', { b: 2 }), { message: /EIO/ })

      // closed once, before the cleanup's removal, which would otherwise act on a file this process still holds open
      assert.deepEqual(calls, [
        'open temporary',
        'sync temporary refused',
        'close temporary',
        'remove temporary',
      ])
      assert.deepEqual(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":1}')
      assert.deepEqual(storage.getItem('key.json'), { a: 1 })
      assert.deepEqual(fs.readdirSync(dir), ['key.json'])
    })
  })

  describe('getItem', () => {
    beforeEach(() => {
      storage.initSync({ dir })
    })

    it('should return undefined for a missing key', () => {
      assert.equal(storage.getItem('missing.json'), undefined)
    })

    it('should return the in-memory value without re-reading from disk, like node-persist 0.0.12', () => {
      const value = {
        accessories: { uuid: [] },
      }
      storage.setItemSync('ControllerStorage.CC223DE3CEF3.json', value)
      assert.deepEqual(storage.getItem('ControllerStorage.CC223DE3CEF3.json'), value)
      assert.notEqual(storage.getItem('ControllerStorage.CC223DE3CEF3.json'), value)
    })

    it('should fail loudly on node-persist\'s legacy callback form instead of never invoking the callback', () => {
      storage.setItemSync('key.json', 1)
      // @ts-expect-error: deliberately test the removed node-persist API
      assert.throws(() => storage.getItem('key.json', () => undefined), {
        message: new RegExp(`callback.*${IMPLEMENTED}`),
      })
    })

    it('should answer a fresh copy at each read, which a change to it leaves the store untouched by', async () => {
      await storage.setItem('key.json', {
        a: { b: 1 },
      })

      const first = storage.getItem<{ a: { b: number } }>('key.json')!
      first.a.b = 2

      assert.deepEqual(storage.getItem('key.json'), {
        a: { b: 1 },
      })
      assert.notEqual(storage.getItem('key.json'), storage.getItem('key.json'))
    })
  })

  describe('removeItemSync', () => {
    beforeEach(() => {
      storage.initSync({ dir })
    })

    it('should remove the file and the in-memory value', () => {
      storage.setItemSync('key.json', { a: 1 })
      storage.removeItemSync('key.json')
      assert.equal(storage.getItem('key.json'), undefined)
      assert.equal(fs.existsSync(path.join(dir, 'key.json')), false)
    })

    it('should silently do nothing for a key which was never persisted', () => {
      assert.doesNotThrow(() => storage.removeItemSync('missing.json'))
    })

    // Child bridges share one persist directory, so another process can delete a
    // key's file just ahead of this one's removal, which must not throw ENOENT
    // into a caller's synchronous teardown. The row deletes the file first and
    // has the existence check report it still there, the state such a race
    // leaves behind, which a removal that checked and then unlinked would fail.
    it('should not throw when the file disappears between the check and the removal', () => {
      storage.setItemSync('key.json', { a: 1 })
      fs.rmSync(path.join(dir, 'key.json')) // the racing process got there first

      const existsSpy = mock.method(fs, 'existsSync', () => true)
      try {
        assert.doesNotThrow(() => storage.removeItemSync('key.json'))
      } finally {
        existsSpy.mock.restore()
      }

      // and the in-memory entry still goes, so the two stores cannot drift apart
      assert.equal(storage.getItem('key.json'), undefined)
    })

    it('should reject a key which is not a plain filename rather than unlinking outside the storage directory', () => {
      const inner = new HAPFileStorage()
      inner.initSync({
        dir: path.join(dir, 'inner'),
      })
      fs.writeFileSync(path.join(dir, 'victim.json'), '1')

      assert.throws(() => inner.removeItemSync(`..${path.sep}victim.json`), { message: /plain filename/ })
      assert.equal(fs.existsSync(path.join(dir, 'victim.json')), true)
    })

    it('should sync the storage directory after removing the file, and still remove it when the directory cannot be opened', () => {
      storage.setItemSync('first.json', 1)
      storage.setItemSync('second.json', 2)

      const calls = listFileCalls(dir, {
        code: 'EPERM',
        refuses: ({ call, earlier }) => call === 'open directory' && earlier.includes('remove second.json'),
      })

      storage.removeItemSync('first.json')

      assert.deepEqual(calls.slice(calls.indexOf('remove first.json'), calls.indexOf('sync directory') + 1), [
        'remove first.json',
        'open directory',
        'sync directory',
      ])

      assert.doesNotThrow(() => storage.removeItemSync('second.json'))

      assert.equal(fs.existsSync(path.join(dir, 'second.json')), false)
      assert.equal(storage.getItem('second.json'), undefined)
    })

    it('should still remove when the storage directory opens but cannot be synced, closing its descriptor after the failed sync', () => {
      storage.setItemSync('key.json', { a: 1 })

      const calls = listFileCalls(dir, {
        code: 'EPERM',
        refuses: ({ call, earlier }) => call.startsWith('sync') && earlier.includes('remove key.json'),
      })

      assert.doesNotThrow(() => storage.removeItemSync('key.json'))

      assert.deepEqual(calls.filter(call => call.includes(' directory')), [
        'open directory',
        'sync directory refused',
        'close directory',
      ])
      assert.equal(fs.existsSync(path.join(dir, 'key.json')), false)
      assert.equal(storage.getItem('key.json'), undefined)
    })
  })

  describe('setItem and removeItem', () => {
    beforeEach(() => {
      storage.initSync({ dir })
    })

    it('should answer the value from memory at once and settle once the file holds it as compact JSON', async () => {
      const value = { displayName: 'Outlet', pairedClients: {}, configVersion: 2 }
      const saved = storage.setItem('AccessoryInfo.CC223DE3CEF3.json', value)

      assert.deepEqual(storage.getItem('AccessoryInfo.CC223DE3CEF3.json'), value)
      assert.equal(fs.existsSync(path.join(dir, 'AccessoryInfo.CC223DE3CEF3.json')), false)

      await saved

      assert.equal(fs.readFileSync(path.join(dir, 'AccessoryInfo.CC223DE3CEF3.json'), 'utf8'), JSON.stringify(value))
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

      assert.deepEqual(during, [])
      assert.ok(after.includes('promises.open'))
    })

    it('should write a burst of saves to one record in one turn once, settling each, and leave no file after a removal that follows a save', async () => {
      const open = mock.method(fs.promises, 'open')

      try {
        const saves = [1, 2, 3].map(a => storage.setItem('key.json', { a }))

        assert.deepEqual(await Promise.all(saves), [undefined, undefined, undefined])
        assert.equal(callArguments(open).filter(([file]) => path.basename(String(file)).startsWith('.key.json.')).length, 1)
        assert.equal(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":3}')

        await Promise.all([
          storage.setItem('key.json', { a: 4 }),
          storage.removeItem('key.json'),
        ])

        assert.equal(fs.existsSync(path.join(dir, 'key.json')), false)
        assert.equal(storage.getItem('key.json'), undefined)
      } finally {
        open.mock.restore()
      }
    })

    it('should write nothing for a state the disk holds, and make the directory again for a changed state after it was removed from outside', async () => {
      await storage.setItem('key.json', { a: 1 })
      const open = mock.method(fs.promises, 'open')

      try {
        await storage.setItem('key.json', { a: 1 })

        assert.equal(open.mock.callCount(), 0)
      } finally {
        open.mock.restore()
      }

      fs.rmSync(dir, { recursive: true, force: true })
      await storage.setItem('key.json', { a: 2 })

      assert.equal(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":2}')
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
      const spies: Mock<(...args: any[]) => any>[] = [
        mock.method(fs.promises, 'open', async (file, flags, mode) => {
          const handle = await open(file, flags, mode)
          const kind = String(file) === dir
            ? 'directory'
            : 'file'

          events.push(`open ${kind} ${path.basename(String(file))} ${String(flags)} ${mode?.toString(8)}`)
          record(handle as unknown as Record<string, unknown>, kind)

          return handle
        }),
        mock.method(fs.promises, 'rename', async (from, to) => {
          events.push(`rename ${path.basename(String(to))}`)

          return rename(from, to)
        }),
      ]

      try {
        assert.equal(await storage.setItem('key.json', { a: 1 }), undefined)
      } finally {
        for (const spy of spies) {
          spy.mock.restore()
        }
      }

      assert.deepEqual(events, [
        events[0],
        'writeFile file',
        'sync file',
        'close file',
        'rename key.json',
        `open directory ${path.basename(dir)} r undefined`,
        'sync directory',
        'close directory',
      ])
      assert.match(events[0], new RegExp(`^open file \\.key\\.json\\.${process.pid}\\.\\d+\\.tmp wx 600$`))
      assert.equal(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":1}')
    })

    it('should store nothing of a change the caller makes to its object after the save', async () => {
      const value = {
        a: { b: 1 },
      }
      const saved = storage.setItem('key.json', value)
      value.a.b = 2
      await saved

      assert.deepEqual(storage.getItem('key.json'), {
        a: { b: 1 },
      })
      assert.equal(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":{"b":1}}')
    })

    it('should refuse node-persist\'s legacy callback form of each at the call, saving nothing', () => {
      // @ts-expect-error: deliberately test the removed node-persist API
      assert.throws(() => storage.setItem('key.json', 1, () => undefined), {
        message: new RegExp(`setItem\\(\\) with a callback.*${IMPLEMENTED}`),
      })
      // @ts-expect-error: deliberately test the removed node-persist API
      assert.throws(() => storage.removeItem('key.json', () => undefined), {
        message: new RegExp(`removeItem\\(\\) with a callback.*${IMPLEMENTED}`),
      })
      assert.equal(storage.getItem('key.json'), undefined)
    })

    it('should implement each rather than refuse it as one of the removed node-persist methods', async () => {
      assert.equal(Object.hasOwn(storage, 'setItem'), false)
      assert.equal(Object.hasOwn(storage, 'removeItem'), false)

      assert.equal(await storage.setItem('key.json', 1), undefined)
      assert.equal(await storage.removeItem('key.json'), undefined)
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
        assert.throws(() => storage.setItem(key, { a: 1 }), { message: /plain filename/ })
        assert.throws(() => storage.removeItem(key), { message: /plain filename/ })

        await storage.idle()
        assert.deepEqual(fs.readdirSync(dir), [])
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
          assert.throws(save, TypeError)
          assert.throws(save, (error: Error) => error.message.includes(`cannot save a value of type ${type} under "key.json"`))
          assert.throws(save, (error: Error) => !error.message.includes('the-text-of-the-function'))
        }

        await storage.idle()

        assert.deepEqual(storage.getItem('key.json'), { a: 1 })
        assert.equal(storedText('key.json', dir), '{"a":1}')
      })
    }
  })

  describe('the background writer', () => {
    let warn: Mock<(...args: any[]) => any>

    beforeEach(() => {
      storage.initSync({ dir })
      warn = mock.method(console, 'warn', () => undefined)
    })

    afterEach(() => {
      warn.mock.restore()
    })

    it('should write one record at a time, the next waiting while one is held', async () => {
      const held = holdWrites('first.json')
      const open = mock.method(fs.promises, 'open')

      try {
        const first = storage.setItem('first.json', 1)
        await held.reached
        const second = storage.setItem('second.json', 2)
        await new Promise(resolve => setTimeout(resolve, 20))

        assert.equal(callArguments(open).some(([file]) => path.basename(String(file)).startsWith('.second.json.')), false)

        held.release()
        await Promise.all([first, second])

        assert.equal(fs.readFileSync(path.join(dir, 'first.json'), 'utf8'), '1')
        assert.equal(fs.readFileSync(path.join(dir, 'second.json'), 'utf8'), '2')
      } finally {
        held.restore()
        open.mock.restore()
      }
    })

    it('should write the records in the order their wanted states first arose', async () => {
      const rename = mock.method(fs.promises, 'rename')

      try {
        void storage.setItem('a.json', 1)
        void storage.setItem('b.json', 1)
        void storage.setItem('a.json', 2)
        await storage.idle()

        assert.deepEqual(callArguments(rename).map(([, to]) => path.basename(String(to))), ['a.json', 'b.json'])
      } finally {
        rename.mock.restore()
      }
    })

    it('should reject the waiters of a failed write, warn once for the record until a write of it succeeds, keep the wanted state and write it again '
      + 'at the next save', async () => {
      const failing = failWrites('key.json', 'ENOSPC')

      try {
        await assert.rejects(storage.setItem('key.json', { a: 1 }), { code: 'ENOSPC' })
        await assert.rejects(storage.setItem('key.json', { a: 2 }), { code: 'ENOSPC' })

        assert.equal(warn.mock.callCount(), 1)
        assert.ok(warn.mock.calls[0].arguments[0].includes(path.join(dir, 'key.json')))
        assert.ok(warn.mock.calls[0].arguments[0].includes('ENOSPC'))
        assert.ok(!warn.mock.calls[0].arguments[0].includes('"a"'))
        assert.deepEqual(storage.getItem('key.json'), { a: 2 })
        assert.equal(fs.existsSync(path.join(dir, 'key.json')), false)

        failing.restore()
        assert.equal(await storage.setItem('key.json', { a: 2 }), undefined)

        assert.equal(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":2}')

        // a write that succeeded clears the warning: the next failure is warned of again
        const again = failWrites('key.json', 'EIO')
        try {
          await assert.rejects(storage.setItem('key.json', { a: 3 }), { code: 'EIO' })
        } finally {
          again.restore()
        }

        assert.equal(warn.mock.callCount(), 2)
      } finally {
        failing.restore()
        await storage.settled('key.json')
      }
    })

    it('should leave no unhandled rejection for a failed write or removal nobody waits on', async () => {
      const unhandled = mock.fn()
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

        assert.equal(unhandled.mock.callCount(), 0)
        assert.equal(failing.attempts(), 2)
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

        assert.equal(await storage.idle(), undefined)
        await assert.rejects(failed, { code: 'EIO' })
        assert.equal(await fine, undefined)
        assert.equal(fs.readFileSync(path.join(dir, 'fine.json'), 'utf8'), '2')
        assert.equal(failing.attempts(), 1)

        assert.equal(await storage.idle(), undefined)
        await settle()

        assert.equal(failing.attempts(), 1)
      } finally {
        failing.restore()
        await storage.settled('failed.json')
      }
    })

    it('should settle a record\'s pending settlement at once with nothing pending, with the write that covers its state, and with a write it wakes '
      + 'again for a record whose last write failed', async () => {
      assert.equal(await storage.settled('key.json'), undefined)

      void storage.setItem('key.json', { a: 1 })
      await storage.settled('key.json')

      assert.equal(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":1}')

      const failing = failWrites('key.json', 'EIO')
      try {
        await assert.rejects(storage.setItem('key.json', { a: 2 }), { code: 'EIO' })
        await assert.rejects(storage.settled('key.json'), { code: 'EIO' })

        assert.equal(failing.attempts(), 2)

        failing.restore()
        assert.equal(await storage.settled('key.json'), undefined)

        assert.equal(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":2}')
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

        assert.deepEqual(settledAt, [])

        held.release()
        await Promise.all([first, again, asked])

        assert.deepEqual(settledAt.sort(), ['again', 'asked'])
        assert.equal(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":1}')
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

        await assert.rejects(first, { code: 'ENOENT' })
        assert.equal(await changed, undefined)
        assert.equal(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'), '{"a":2}')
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

        assert.equal(storedText('key.json', dir), '{"a":1}')
      } finally {
        held.restore()
      }
    })

    it('should write nothing for a record whose state returns to the one on disk while it waits for the writer', async () => {
      await storage.setItem('key.json', { a: 1 })
      const open = mock.method(fs.promises, 'open')

      try {
        await Promise.all([
          storage.setItem('key.json', { a: 2 }),
          storage.setItem('key.json', { a: 1 }),
        ])

        assert.equal(open.mock.callCount(), 0)
      } finally {
        open.mock.restore()
      }

      assert.equal(storedText('key.json', dir), '{"a":1}')
    })

    it('should remove at a record\'s first write the temporary files earlier processes left for it, keeping its set-aside copy and another record\'s '
      + 'files', async () => {
      fs.writeFileSync(path.join(dir, '.key.json.4242.tmp'), '')
      fs.writeFileSync(path.join(dir, '.key.json.4243.7.tmp'), '{"a"')
      fs.writeFileSync(path.join(dir, '.key.json.corrupt-1700000000000'), '{"kept"')
      fs.writeFileSync(path.join(dir, '.other.json.4242.tmp'), '')

      await storage.setItem('key.json', { a: 1 })

      assert.deepEqual(fs.readdirSync(dir).sort(), ['.key.json.corrupt-1700000000000', '.other.json.4242.tmp', 'key.json'])
    })
  })

  describe('a file which does not parse, at a background write', () => {
    let warn: Mock<(...args: any[]) => any>

    beforeEach(() => {
      fs.writeFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), '{"signSk":"53CR3T-K3Y"')
      storage.initSync({ dir })
      warn = mock.method(console, 'warn', () => undefined)
    })

    afterEach(() => {
      warn.mock.restore()
    })

    const asideCopies = (): string[] => fs.readdirSync(dir).filter(name => name.startsWith('.AccessoryInfo.AABBCCDDEEFF.json.corrupt-'))

    it('should be set aside before the new bytes land', async () => {
      const rename = mock.method(fs.promises, 'rename')

      try {
        await storage.setItem('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' })

        const names = callArguments(rename).map(([, to]) => path.basename(String(to)))

        assert.deepEqual(names, [names[0], 'AccessoryInfo.AABBCCDDEEFF.json'])
        assert.match(names[0], /^\.AccessoryInfo\.AABBCCDDEEFF\.json\.corrupt-/)
      } finally {
        rename.mock.restore()
      }

      assert.equal(asideCopies().length, 1)
      assert.equal(fs.readFileSync(path.join(dir, asideCopies()[0]), 'utf8'), '{"signSk":"53CR3T-K3Y"')
      assert.equal(fs.readFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), 'utf8'), '{"signSk":"new"}')
    })

    it('should keep its mark where the set-aside is refused, warning and failing that write, and be set aside by the next write first', async () => {
      const rename = fs.promises.rename.bind(fs.promises)
      let refused = 0
      const refusing = mock.method(fs.promises, 'rename')
      refusing.mock.mockImplementation(async (from, to) => {
        if (path.basename(String(to)).includes('.corrupt-') && refused === 0) {
          refused++
          throw Object.assign(new Error(`EACCES: permission denied, rename '${String(from)}'`), { code: 'EACCES' })
        }

        return rename(from, to)
      })

      try {
        await assert.rejects(storage.setItem('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' }), { code: 'EACCES' })

        assert.equal(fs.readFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), 'utf8'), '{"signSk":"53CR3T-K3Y"')
        assert.equal(warn.mock.callCount(), 1)
        assert.ok(warn.mock.calls[0].arguments[0].includes('EACCES'))

        await storage.setItem('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' })
      } finally {
        refusing.mock.restore()
      }

      assert.equal(asideCopies().length, 1)
      assert.equal(fs.readFileSync(path.join(dir, asideCopies()[0]), 'utf8'), '{"signSk":"53CR3T-K3Y"')
      assert.equal(fs.readFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), 'utf8'), '{"signSk":"new"}')
    })

    it('should be set aside at a removal of its key', async () => {
      await storage.removeItem('AccessoryInfo.AABBCCDDEEFF.json')

      assert.equal(asideCopies().length, 1)
      assert.equal(fs.readFileSync(path.join(dir, asideCopies()[0]), 'utf8'), '{"signSk":"53CR3T-K3Y"')
      assert.equal(fs.existsSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json')), false)
    })

    it('should keep its mark where the set-aside of setItemSync is refused, throwing from the call, and be set aside by the next write first', () => {
      const refusing = mock.method(fs, 'renameSync')
      refusing.mock.mockImplementationOnce((from) => {
        throw Object.assign(new Error(`EACCES: permission denied, rename '${String(from)}'`), { code: 'EACCES' })
      })

      try {
        assert.throws(() => storage.setItemSync('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' }), { message: /EACCES/ })
      } finally {
        refusing.mock.restore()
      }

      assert.equal(fs.readFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), 'utf8'), '{"signSk":"53CR3T-K3Y"')

      storage.setItemSync('AccessoryInfo.AABBCCDDEEFF.json', { signSk: 'new' })

      assert.equal(asideCopies().length, 1)
      assert.equal(fs.readFileSync(path.join(dir, asideCopies()[0]), 'utf8'), '{"signSk":"53CR3T-K3Y"')
      assert.equal(fs.readFileSync(path.join(dir, 'AccessoryInfo.AABBCCDDEEFF.json'), 'utf8'), '{"signSk":"new"}')
    })
  })

  describe('erase', () => {
    let warn: Mock<(...args: any[]) => any>

    beforeEach(() => {
      storage.initSync({ dir })
      warn = mock.method(console, 'warn', () => undefined)
    })

    afterEach(() => {
      mock.reset()
    })

    // Writes files to the store's folder as another process would, which the store learns nothing of.
    function leave(...names: string[]): void {
      for (const name of names) {
        fs.writeFileSync(path.join(dir, name), '{"a":1}')
      }
    }

    it('should remove the record\'s file, its temporary files and the copies kept of it, whichever process made them, and leave every other file', async () => {
      const others = [
        '.key.json',
        '.key.json.4242.json',
        '.key.json.corrupt-',
        '.key.json.corrupt-1700000000000.bak',
        '.other.json.4242.tmp',
        '.other.json.corrupt-1700000000000',
        'other.json',
      ]
      leave(...others, '.key.json.4242.tmp', '.key.json.4243.7.tmp', '.key.json.corrupt-1700000000000', 'key.json')

      assert.equal(await storage.erase('key.json'), undefined)

      assert.deepEqual(fs.readdirSync(dir).sort(), others)
    })

    it('should refuse at the call a key which is no plain filename, before any removal', async () => {
      leave('key.json')

      for (const key of ['../key.json', '..', '.key.json', '']) {
        assert.throws(() => storage.erase(key), { message: /plain filename/ })
      }

      await storage.idle()

      assert.deepEqual(fs.readdirSync(dir), ['key.json'])
    })

    for (const [described, writtenOver] of [
      ['a record that did not parse at the store\'s read', false],
      ['a record that did not parse at the store\'s read, whose file another process has written over since', true],
    ] as [string, boolean][]) {
      it(`should remove ${described} without a copy, and warn of nothing at the erase or at a later read`, async () => {
        fs.writeFileSync(path.join(dir, 'key.json'), '{"a"')
        storage.initSync({ dir })

        if (writtenOver) {
          leave('key.json')
        }

        const rename = mock.method(fs.promises, 'rename')

        await storage.erase('key.json')

        assert.equal(storage.getItem('key.json'), undefined)
        assert.deepEqual(fs.readdirSync(dir), [])
        assert.equal(rename.mock.callCount(), 0)
        assert.equal(warn.mock.callCount(), 0)
      })
    }

    it('should open nothing for a record that was never there, and make no folder where the storage directory is gone', async () => {
      const callsOfErase = async (): Promise<string[]> => {
        const watch = watchFileCalls()

        try {
          await storage.erase('key.json')
        } finally {
          watch.restore()
        }

        return watch.calls()
      }

      leave('other.json')
      const standing = await callsOfErase()
      fs.rmSync(dir, { force: true, recursive: true })
      const gone = await callsOfErase()

      for (const calls of [standing, gone]) {
        assert.ok(calls.includes('promises.readdir'))
        assert.deepEqual(calls.filter(name => name === 'promises.open' || name === 'promises.mkdir'), [])
      }

      assert.equal(fs.existsSync(dir), false)
    })

    it('should sync the folder once, after its last removal and before it settles', async () => {
      const { open, rm } = fs.promises
      const steps: string[] = []
      leave('.key.json.corrupt-1700000000000', 'key.json')
      mock.method(fs.promises, 'rm', async (...[file, options]: Parameters<typeof rm>) => {
        await rm(file, options)
        steps.push(`removed ${path.basename(String(file))}`)
      })
      mock.method(fs.promises, 'open', async (...[file, flags, mode]: Parameters<typeof open>) => {
        const handle = await open(file, flags, mode)
        const sync = handle.sync.bind(handle)

        // the step is listed as the sync ends, whether the platform syncs a directory or refuses to, as Windows does
        handle.sync = () => sync().finally(() => {
          steps.push(`synced ${path.basename(String(file))}`)
        })

        return handle
      })

      await storage.erase('key.json').then(() => steps.push('settled'))

      assert.deepEqual(steps, [
        'removed key.json',
        'removed .key.json.corrupt-1700000000000',
        `synced ${path.basename(dir)}`,
        'settled',
      ])
    })

    it('should sync the folder after its last removal where a released method makes it, ahead of that method\'s own removal', async () => {
      leave('.key.json.4242.tmp', 'key.json')
      const calls = listFileCalls(dir)

      const erased = storage.erase('key.json')
      storage.removeItemSync('key.json')

      assert.deepEqual(calls, [
        'remove key.json',
        'remove temporary',
        'open directory',
        'sync directory',
        'close directory',
        'remove key.json',
        'open directory',
        'sync directory',
        'close directory',
      ])
      assert.equal(await erased, undefined)
    })

    it('should be made before the write of a save that follows it in one turn, which leaves the value the store had read on disk', { timeout: 30000 }, async () => {
      leave('key.json')
      storage.initSync({ dir })
      const { rename, rm } = fs.promises
      const steps: string[] = []
      mock.method(fs.promises, 'rm', async (...[file, options]: Parameters<typeof rm>) => {
        steps.push(`rm ${path.basename(String(file))}`)

        return rm(file, options)
      })
      mock.method(fs.promises, 'rename', async (...[from, to]: Parameters<typeof rename>) => {
        steps.push(`rename ${path.basename(String(to))}`)

        return rename(from, to)
      })

      const erased = storage.erase('key.json')
      const saved = storage.setItem('key.json', { a: 1 })

      assert.deepEqual(storage.getItem('key.json'), { a: 1 })
      assert.deepEqual(await Promise.all([erased, saved]), [undefined, undefined])
      assert.deepEqual(steps, ['rm key.json', 'rename key.json'])
      assert.equal(storedText('key.json', dir), '{"a":1}')
    })

    it('should leave no file and no value where it follows a save in one turn, settling each', async () => {
      const saved = storage.setItem('key.json', { a: 1 })
      const erased = storage.erase('key.json')

      assert.deepEqual(await Promise.all([saved, erased]), [undefined, undefined])
      assert.equal(storage.getItem('key.json'), undefined)
      assert.deepEqual(fs.readdirSync(dir), [])
    })

    it('should reject with its failure and warn of it each time, leave memory with no record, and be tried again by no settlement', async () => {
      const file = path.join(dir, 'key.json')
      const warning = [`HAP-NodeJS WARNING: The storage file '${file}' could not be erased (EIO: a synthetic failure, '${file}'). What is left of it stays `
        + 'until it is erased again or saved over.']
      leave('key.json')
      storage.initSync({ dir })
      const failing = failWrites('key.json', 'EIO')

      try {
        await assert.rejects(storage.erase('key.json'), { code: 'EIO' })

        assert.equal(storage.getItem('key.json'), undefined)
        assert.equal(await storage.settled('key.json'), undefined)
        assert.equal(await storage.idle(), undefined)
        assert.deepEqual(callArguments(warn), [warning])
        assert.equal(failing.attempts(), 1)

        await assert.rejects(storage.erase('key.json'), { code: 'EIO' })

        assert.deepEqual(callArguments(warn), [warning, warning])
        assert.equal(failing.attempts(), 2)
      } finally {
        failing.restore()
      }

      assert.equal(storedText('key.json', dir), '{"a":1}')
    })

    it('should owe nothing of a write that failed before it where it fails too, and leave a later failed write of the record to be warned of', async () => {
      const failing = failWrites('key.json', 'EIO')

      try {
        await assert.rejects(storage.setItem('key.json', { a: 1 }), { code: 'EIO' })
        await assert.rejects(storage.erase('key.json'), { code: 'EIO' })

        assert.equal(await storage.settled('key.json'), undefined)
        assert.equal(failing.attempts(), 2)

        await assert.rejects(storage.setItem('key.json', { a: 1 }), { code: 'EIO' })

        assert.deepEqual(callArguments(warn).map(([line]) => /could not be (\w+)/.exec(line)?.[1]), ['written', 'erased', 'written'])
      } finally {
        failing.restore()
        await storage.settled('key.json')
      }
    })

    it('should reject where it removed the record and failed at a copy kept of it, a save of the value the store had read then leaving that value on '
      + 'disk', async () => {
      const kept = '.key.json.corrupt-1700000000000'
      leave(kept, 'key.json')
      storage.initSync({ dir })
      const failing = failWrites(kept, 'EIO')

      try {
        await assert.rejects(storage.erase('key.json'), { code: 'EIO' })
      } finally {
        failing.restore()
      }

      assert.deepEqual(fs.readdirSync(dir), [kept])

      await storage.setItem('key.json', { a: 1 })

      assert.equal(storedText('key.json', dir), '{"a":1}')
    })

    it('should reject where the folder could not be listed', async () => {
      leave('key.json')
      mock.method(fs.promises, 'readdir', async () => {
        throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' })
      })

      await assert.rejects(storage.erase('key.json'), { code: 'EACCES' })
    })

    it('should keep an idle asked while it is in flight waiting for a save asked in its own turn', { timeout: 30000 }, async () => {
      const held = holdFileSteps('key.json')
      const settledOn: (string | undefined)[] = []
      leave('key.json')

      try {
        const erased = storage.erase('key.json')
        const saved = storage.setItem('key.json', { a: 2 })
        await held.reached
        const idle = storage.idle().then(() => settledOn.push(storedText('key.json', dir)))
        await settle()

        assert.deepEqual(settledOn, [])

        held.release()
        await idle

        assert.deepEqual(settledOn, ['{"a":2}'])
        assert.deepEqual(await Promise.all([erased, saved]), [undefined, undefined])
      } finally {
        held.restore()
      }
    })

    it('should settle each of two asked in one turn', { timeout: 30000 }, async () => {
      leave('key.json')
      const first = storage.erase('key.json')
      const second = storage.erase('key.json')

      assert.deepEqual(await Promise.all([first, second]), [undefined, undefined])
      assert.deepEqual(fs.readdirSync(dir), [])
    })

    for (const [moment, step] of [
      ['is held at the record\'s removal', 'key.json'],
      ['has listed the folder and is held at the removal of a temporary file', '.key.json.4242.tmp'],
    ]) {
      it(`should leave nothing another process wrote while an earlier erase ${moment}, asked again in that time, each settling`, { timeout: 30000 }, async () => {
        const held = holdFileSteps(step)
        leave('.key.json.4242.tmp', 'key.json')

        try {
          const first = storage.erase('key.json')
          await held.reached
          leave('.key.json.4243.tmp')
          const second = storage.erase('key.json')
          held.release()

          assert.deepEqual(await Promise.all([first, second]), [undefined, undefined])
          assert.deepEqual(fs.readdirSync(dir), [])
        } finally {
          held.restore()
        }
      })
    }
  })

  describe('setItemSync and removeItemSync over a background write of their record', () => {
    let warn: Mock<(...args: any[]) => any>

    beforeEach(() => {
      storage.initSync({ dir })
      warn = mock.method(console, 'warn', () => undefined)
    })

    afterEach(() => {
      warn.mock.restore()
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
        warn.mock.callCount(),
      ]
    }

    // The record's file and the copies kept of it, as the disk holds them at the call.
    const standing = (): [string | undefined, string[]] => [
      storedText('key.json', dir),
      fs.readdirSync(dir).filter(name => name.startsWith('.key.json.corrupt-')),
    ]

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

          assert.equal(await earlier, undefined)
          assert.deepEqual(await outcome(), [state, [], 0])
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

          assert.equal(await earlier, undefined)
          assert.deepEqual(await outcome(), [state, [], 0])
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
        assert.equal(storage.queued.has('key.json'), false)
        assert.equal(await earlier, undefined)
        assert.deepEqual(await outcome(), [state, [], 0])
      })
    }

    for (const [method, call, state] of released) {
      it(`should have made an erase that waits for the writer, and left its own state, at the return of ${method}`, { timeout: 30000 }, async () => {
        for (const name of ['.key.json.corrupt-1700000000000', 'key.json']) {
          fs.writeFileSync(path.join(dir, name), '{"a":1}')
        }

        const erased = storage.erase('key.json')
        call(storage)

        assert.deepEqual(standing(), [state, []])
        assert.equal(await erased, undefined)
        assert.deepEqual(await outcome(), [state, [], 0])
      })
    }

    for (const [method, call, state] of released) {
      it(`should have made an erase held at the record's removal, and left its own state, at the return of ${method}`, { timeout: 30000 }, async () => {
        const held = holdFileSteps('key.json')

        for (const name of ['.key.json.corrupt-1700000000000', 'key.json']) {
          fs.writeFileSync(path.join(dir, name), '{"a":1}')
        }

        try {
          const erased = storage.erase('key.json')
          await held.reached
          call(storage)

          // the erase settles with its background step still held
          assert.deepEqual(standing(), [state, []])
          assert.equal(await erased, undefined)

          held.release()
          await held.ended
          await settle()

          assert.deepEqual(await outcome(), [state, [], 0])
        } finally {
          held.restore()
        }
      })
    }

    it('should settle an erase held at the record\'s removal and a second that waits behind it, at a setItemSync called over them', { timeout: 30000 }, async () => {
      const held = holdFileSteps('key.json')
      const settled: string[] = []
      fs.writeFileSync(path.join(dir, 'key.json'), '{"a":1}')

      try {
        void storage.erase('key.json').then(() => settled.push('first'))
        await held.reached
        void storage.erase('key.json').then(() => settled.push('second'))
        storage.setItemSync('key.json', { a: 2 })
        await settle()

        // each has settled with the first's background step still held
        assert.deepEqual(settled, ['first', 'second'])

        held.release()
        await held.ended
        await settle()

        assert.deepEqual(await outcome(), ['{"a":2}', [], 0])
      } finally {
        held.restore()
      }
    })

    it('should hand a save it took in that save\'s turn back to the writer where setItemSync fails, which settles it with memory\'s state on disk', async () => {
      let settled = false
      void storage.setItem('key.json', { a: 1 }).then(() => {
        settled = true
      })

      // the released write fails at the sync of its bytes
      const fsyncSync = mock.method(fs, 'fsyncSync')
      fsyncSync.mock.mockImplementationOnce(() => {
        throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
      })

      try {
        assert.throws(() => storage.setItemSync('key.json', { a: 2 }), { message: /EIO/ })
      } finally {
        fsyncSync.mock.restore()
      }

      await storage.idle()

      assert.equal(settled, true)
      assert.equal(storedText('key.json', dir), '{"a":1}')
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
          assert.equal(await earlier, undefined)
          held.release()

          assert.equal(await other, undefined)
          assert.deepEqual(await outcome(), [state, [], 0])
          assert.equal(storedText('other.json', dir), '1')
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

          assert.equal(storedText('key.json', dir), '{"a":2}')
          assert.deepEqual(next.getItem('key.json'), { a: 2 })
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

          assert.equal(storedText('key.json', dir), '{"a":2}')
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

        assert.deepEqual(settledOn, [])

        held.release()
        await held.ended
        await settle()
        await storage.idle()

        assert.deepEqual(settledOn.sort(), ['idle {"a":2}', 'settled {"a":2}'])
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
        const fsyncSync = mock.method(fs, 'fsyncSync')
        fsyncSync.mock.mockImplementationOnce(() => {
          throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
        })

        try {
          assert.throws(() => storage.setItemSync('key.json', { a: 3 }), { message: /EIO/ })
        } finally {
          fsyncSync.mock.restore()
        }

        held.release()
        await held.ended
        await settle()
        await storage.idle()

        assert.equal(storedText('key.json', dir), '{"a":2}')
        assert.deepEqual(storage.getItem('key.json'), { a: 2 })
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

        assert.equal(storedText('key.json', dir), '{"a":3}')
        assert.deepEqual(next.getItem('key.json'), { a: 3 })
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
        const fsyncSync = mock.method(fs, 'fsyncSync')
        fsyncSync.mock.mockImplementationOnce(() => {
          throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
        })

        try {
          assert.throws(() => storage.setItemSync('key.json', { a: 4 }), { message: /EIO/ })
        } finally {
          fsyncSync.mock.restore()
        }

        held.release()
        await held.ended
        await settle()
        await storage.idle()

        assert.deepEqual(settledOn, ['settled {"a":3}'])
        assert.equal(storedText('key.json', dir), '{"a":3}')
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
      assert.equal(storage.flight?.key, 'key.json')

      // the call fails at the sync of its bytes, which leaves the file on the earlier value and abandons the removal before its step
      const fsyncSync = mock.method(fs, 'fsyncSync')
      fsyncSync.mock.mockImplementationOnce(() => {
        throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
      })

      try {
        assert.throws(() => storage.setItemSync('key.json', { a: 2 }), { message: /EIO/ })
      } finally {
        fsyncSync.mock.restore()
      }

      await storage.idle()

      const next = new HAPFileStorage()
      next.initSync({ dir })

      assert.equal(storedText('key.json', dir), undefined)
      assert.equal(storage.getItem('key.json'), undefined)
      assert.equal(next.getItem('key.json'), undefined)
    })

    it('should write the record from memory where a setItemSync that fails takes the record\'s place behind an ended background removal, with another '
      + 'record\'s write holding the writer', async () => {
      const held = holdFileSteps('key.json')
      const reached = deferred()
      const gate = deferred()
      const open = fs.promises.open.bind(fs.promises)

      // the other record's write is held at the creation of its temporary file, which keeps the writer on that record
      const opened = mock.method(fs.promises, 'open')
      opened.mock.mockImplementation(async (file, ...args) => {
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
        assert.equal(storedText('key.json', dir), undefined)

        // the later call takes the record's place in the queue and fails at the sync of its bytes
        const fsyncSync = mock.method(fs, 'fsyncSync')
        fsyncSync.mock.mockImplementationOnce(() => {
          throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
        })

        try {
          assert.throws(() => storage.setItemSync('key.json', { a: 3 }), { message: /EIO/ })
        } finally {
          fsyncSync.mock.restore()
        }

        gate.resolve()
        await other
        await storage.idle()

        assert.equal(storedText('key.json', dir), '{"a":2}')
        assert.deepEqual(storage.getItem('key.json'), { a: 2 })
      } finally {
        gate.resolve()
        opened.mock.restore()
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
      'import path from \'node:path\'',
      'import { HAPFileStorage } from \'./dist-spec/lib/model/HAPFileStorage.js\'',
      'const failure = () => Object.assign(new Error(\'EIO: a synthetic failure\'), { code: \'EIO\' })',
      'const store = new HAPFileStorage()',
      'store.initSync({ dir: process.env.STORE_DIR })',
      'const file = path.join(process.env.STORE_DIR, \'key.json\')',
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
      '  case \'put-back\': {',
      '    const rename = fs.promises.rename',
      '    fs.promises.rename = async (...paths) => { await rename(...paths); store.setItem(\'key.json\', { a: 0 }); process.exit(0) }',
      '    store.setItem(\'key.json\', { a: 1 })',
      '    break',
      '  }',
      '  case \'erase\':',
      '    fs.writeFileSync(file, \'{"a":0}\')',
      '    store.erase(\'key.json\')',
      '    process.exit(0)',
      '  case \'erase-held\':',
      '    fs.promises.rm = () => new Promise(() => undefined)',
      '    store.erase(\'key.json\')',
      '    setImmediate(() => process.exit(0))',
      '    break',
      '  case \'erase-failed\': {',
      '    const rm = fs.promises.rm',
      '    fs.promises.rm = async (path, ...rest) => path === file ? Promise.reject(failure()) : rm(path, ...rest)',
      '    await store.erase(\'key.json\').catch(() => undefined)',
      '    process.exit(0)',
      '  }',
      '  case \'erase-exit-fails\':',
      '  case \'erase-held-exit-fails\': {',
      '    const rmSync = fs.rmSync',
      '    let tries = 0',
      '    fs.rmSync = (path, ...rest) => { if (path === file) { tries++; throw failure() } return rmSync(path, ...rest) }',
      '    process.on(\'exit\', () => console.log(tries))',
      '    store.erase(\'key.json\')',
      '    if (process.env.STORE_CASE === \'erase-exit-fails\') { process.exit(0) }',
      '    fs.promises.rm = () => new Promise(() => undefined)',
      '    setImmediate(() => process.exit(0))',
      '    break',
      '  }',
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

        assert.deepEqual(nextStart('key.json'), { a: 1 })
      })
    }

    it('should write at the exit a record whose background write failed before it, which the next start reads', { timeout: 30000 }, async () => {
      const { stderr } = await run('failed')

      assert.ok(stderr.includes('EIO'))
      assert.deepEqual(nextStart('key.json'), { a: 1 })
    })

    it('should leave no file for a removal pending at an exit in its own turn', { timeout: 30000 }, async () => {
      fs.writeFileSync(path.join(dir, 'key.json'), '{"a":0}')

      await run('remove')

      assert.equal(fs.existsSync(path.join(dir, 'key.json')), false)
    })

    it('should write at the exit a record put back to the state the store had read, over a newer write of it that had renamed its file and not '
      + 'ended', { timeout: 30000 }, async () => {
      fs.writeFileSync(path.join(dir, 'key.json'), '{"a":0}')

      await run('put-back')

      assert.deepEqual(nextStart('key.json'), { a: 0 })
      assert.deepEqual(temporaryFiles(dir), [])
    })

    it('should remove at the next process\'s first write of the record the temporary file an earlier one left', { timeout: 30000 }, async () => {
      fs.writeFileSync(path.join(dir, '.key.json.99999.3.tmp'), '')

      await run('end')

      assert.deepEqual(temporaryFiles(dir), [])
      assert.deepEqual(nextStart('key.json'), { a: 1 })
    })

    it('should warn of a record whose exit write fails and still write the next', { timeout: 30000 }, async () => {
      const { stderr } = await run('exit-fails')

      assert.ok(stderr.includes(path.join(dir, 'first.json')))
      assert.ok(stderr.includes('EIO'))
      assert.equal(nextStart('first.json'), undefined)
      assert.equal(nextStart('second.json'), 2)
      assert.deepEqual(temporaryFiles(dir), [])
    })

    // The one warning a failed erase of the record prints in the child, its line's newline closing it.
    const eraseWarning = (): string => `HAP-NodeJS WARNING: The storage file '${path.join(dir, 'key.json')}' could not be erased (EIO: a synthetic failure). `
      + 'What is left of it stays until it is erased again or saved over.\n'

    it('should make at an exit in its own turn an erase of a file written after the store\'s read', { timeout: 30000 }, async () => {
      const { stderr } = await run('erase')

      assert.equal(stderr, '')
      assert.deepEqual(fs.readdirSync(dir), [])
    })

    it('should leave neither the record nor the copy kept of it at an exit with its erase held at the record\'s removal', { timeout: 30000 }, async () => {
      for (const name of ['.key.json.corrupt-1700000000000', 'key.json']) {
        fs.writeFileSync(path.join(dir, name), '{"a":0}')
      }

      const { stderr } = await run('erase-held')

      assert.equal(stderr, '')
      assert.deepEqual(fs.readdirSync(dir), [])
    })

    it('should not try an erase that failed before the exit again, the file standing', { timeout: 30000 }, async () => {
      fs.writeFileSync(path.join(dir, 'key.json'), '{"a":0}')

      const { stderr } = await run('erase-failed')

      assert.equal(stderr, eraseWarning())
      assert.equal(storedText('key.json', dir), '{"a":0}')
    })

    for (const [moment, name] of [
      ['that waits', 'erase-exit-fails'],
      ['in flight', 'erase-held-exit-fails'],
    ]) {
      it(`should try an erase ${moment} at the exit once and warn of its failure once`, { timeout: 30000 }, async () => {
        fs.writeFileSync(path.join(dir, 'key.json'), '{"a":0}')

        const { stderr, stdout } = await run(name)

        assert.equal(stdout, '1\n')
        assert.equal(stderr, eraseWarning())
        assert.equal(storedText('key.json', dir), '{"a":0}')
      })
    }

    it('should write nothing at an exit where nothing waits', { timeout: 30000 }, async () => {
      fs.writeFileSync(path.join(dir, 'key.json'), '{"a":1}')
      const before = fs.statSync(path.join(dir, 'key.json')).mtimeMs

      const { stderr } = await run('unchanged')

      assert.equal(stderr, '')
      assert.deepEqual(fs.readdirSync(dir), ['key.json'])
      assert.equal(fs.statSync(path.join(dir, 'key.json')).mtimeMs, before)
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
        assert.deepEqual(typeof method, 'function')
        assert.throws(() => method(), {
          message: new RegExp(`${name}.*${IMPLEMENTED}`),
        })
      })
    }
  })
})
