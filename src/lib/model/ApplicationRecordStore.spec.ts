import type { MemoryStore } from '../../test-utils/storeFixtures.js'
import type { HAPStore } from './HAPStorage.js'

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { afterEach, describe, it, mock } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'

import { callArguments } from '../../test-utils/callArguments.js'
import { deferred, settle } from '../../test-utils/settle.js'
import { memoryStore } from '../../test-utils/storeFixtures.js'
import { ApplicationRecordStore } from './ApplicationRecordStore.js'

// The record every row keeps, and the time a damaged record's copy is named by.
const KEY = 'key.json'
const NOW = 1767225600000
const ASIDE = `.${KEY}.corrupt-${NOW}`

// The values the rows keep: one the store holds, one saved over it, and a damaged one and the fresh state saved in its place.
const STORED = { a: 1 }
const CHANGED = { a: 2 }
const DAMAGED = { damaged: true }
const FRESH = { fresh: true }

// What the store says of a value it cannot use, as its warnings name it.
const NO_JSON = 'holds a value with no JSON form'
const NO_RECORD = 'holds no record HAP-NodeJS can use'

// The store's warnings, word for word, as the rows read them.
const FAILED_WRITE = `HAP-NodeJS WARNING: The entry '${KEY}' of the application's store could not be written (The store is full.). It is written again at the `
  + 'record\'s next save, or when its accessory is unpublished.'

const FAILED_ERASE = `HAP-NodeJS WARNING: The entry '${KEY}' of the application's store could not be erased (The store is busy.). What is left of it stays `
  + 'until it is erased again or saved over.'

function ignored(unusable: string): string {
  return `HAP-NodeJS WARNING: The entry '${KEY}' of the application's store ${unusable} and was ignored. What it stored is treated as missing. It is kept `
    + 'under a new name before anything is saved in its place.'
}

function keptAside(unusable: string): string {
  return `HAP-NodeJS WARNING: The entry '${KEY}' of the application's store, which ${unusable}, was kept as '${ASIDE}'.`
}

// An application's store holding the given value under the rows' key.
function holding(value: unknown): MemoryStore {
  return memoryStore(new Map([
    [KEY, value],
  ]))
}

describe('ApplicationRecordStore', () => {
  afterEach(() => {
    mock.reset()
  })

  describe('reads', () => {
    it('should ask the store once for a key read twice, and answer each read with a copy of its own', () => {
      const store = holding(STORED)
      const records = new ApplicationRecordStore(store)

      const first = records.getItem(KEY)
      const second = records.getItem(KEY)

      assert.deepEqual(callArguments(store.getItem), [
        [KEY],
      ])
      assert.deepEqual(first, STORED)
      assert.deepEqual(second, STORED)
      assert.notEqual(first, STORED)
      assert.notEqual(second, STORED)
      assert.notEqual(first, second)
    })

    it('should ask the store once for a key it holds nothing for, read twice', () => {
      const store = memoryStore()
      const records = new ApplicationRecordStore(store)

      assert.equal(records.getItem(KEY), undefined)
      assert.equal(records.getItem(KEY), undefined)
      assert.deepEqual(callArguments(store.getItem), [
        [KEY],
      ])
    })

    it('should refuse each read a store answers with a promise, leaving the key unread', async () => {
      // a store of plain functions, whose rejected promise nothing but the library can handle
      let reads = 0
      const store: HAPStore = {
        getItem: (): unknown => {
          reads++

          return Promise.reject(new Error('The store reads in the background.'))
        },
        removeItem: async (): Promise<void> => undefined,
        setItem: async (): Promise<void> => undefined,
      }
      const records = new ApplicationRecordStore(store)

      assert.throws(
        () => records.getItem(KEY),
        (thrown: unknown) => isDeepStrictEqual(thrown, new TypeError(
          `HAPStorage.setStore() was given a store whose getItem answered a promise for "${KEY}", where a store answers at once.`,
        )),
      )
      assert.throws(() => records.getItem(KEY), TypeError)
      await settle()

      assert.equal(reads, 2)
    })

    it('should pass on a throw of the store\'s read and ask the store again at the key\'s next read', () => {
      const store = holding(STORED)
      const records = new ApplicationRecordStore(store)
      store.getItem.mock.mockImplementationOnce(() => {
        throw new Error('The store cannot read.')
      })

      assert.throws(() => records.getItem(KEY), (error: Error) => error.message.includes('The store cannot read.'))
      assert.deepEqual(records.getItem(KEY), STORED)
      assert.equal(store.getItem.mock.callCount(), 2)
    })
  })

  describe('a key never read', () => {
    for (const [act, change, expected] of [
      [
        'a save',
        (records: ApplicationRecordStore): Promise<void> => records.setItem(KEY, CHANGED),
        CHANGED,
      ],
      [
        'a removal',
        (records: ApplicationRecordStore): Promise<void> => records.removeItem(KEY),
        undefined,
      ],
    ] as [string, (records: ApplicationRecordStore) => Promise<void>, unknown][]) {
      it(`should ask the store nothing at ${act}, read what memory holds and leave the store holding it`, async () => {
        const store = holding(STORED)
        const records = new ApplicationRecordStore(store)

        void change(records)
        const read = records.getItem(KEY)
        await records.idle()

        assert.deepEqual(read, expected)
        assert.equal(store.getItem.mock.callCount(), 0)
        assert.deepEqual(store.values.get(KEY), expected)
        assert.equal(store.values.has(KEY), expected !== undefined)
      })
    }

    it('should ask the store nothing at a mark', () => {
      mock.method(console, 'warn', () => undefined)
      const store = holding(STORED)
      const records = new ApplicationRecordStore(store)

      records.markUnreadable(KEY)

      assert.equal(store.getItem.mock.callCount(), 0)
    })

    it('should ask the store nothing at a settlement or an idle', async () => {
      const store = holding(STORED)
      const records = new ApplicationRecordStore(store)

      await records.settled(KEY)
      await records.idle()

      assert.equal(store.getItem.mock.callCount(), 0)
    })

    it('should reach the store with a removal, whatever it held', async () => {
      const store = holding(STORED)
      const records = new ApplicationRecordStore(store)

      await records.removeItem(KEY)

      assert.deepEqual(callArguments(store.removeItem), [
        [KEY],
      ])
      assert.equal(store.getItem.mock.callCount(), 0)
      assert.equal(store.values.has(KEY), false)
    })

    it('should reach the store with the removal alone when a save and a removal of the key come in one turn', async () => {
      const store = holding(STORED)
      const records = new ApplicationRecordStore(store)

      void records.setItem(KEY, CHANGED)
      await records.removeItem(KEY)

      assert.equal(store.setItem.mock.callCount(), 0)
      assert.deepEqual(callArguments(store.removeItem), [
        [KEY],
      ])
      assert.equal(store.values.has(KEY), false)
    })

    it('should leave a key unread by a save refused at the call', () => {
      const store = holding(STORED)
      const records = new ApplicationRecordStore(store)

      assert.throws(() => records.setItem(KEY, () => undefined), TypeError)
      assert.deepEqual(records.getItem(KEY), STORED)
      assert.deepEqual(callArguments(store.getItem), [
        [KEY],
      ])
    })

    it('should save a value the store already holds, as it does not know what the store holds', async () => {
      const store = holding(STORED)
      const records = new ApplicationRecordStore(store)

      await records.setItem(KEY, STORED)

      assert.deepEqual(callArguments(store.setItem), [
        [KEY, STORED],
      ])
      assert.equal(store.getItem.mock.callCount(), 0)
    })
  })

  describe('saves', () => {
    it('should answer a read from memory while the store holds the save, and settle the save once the store has', async () => {
      const store = memoryStore()
      const records = new ApplicationRecordStore(store)
      const held = deferred()
      store.setItem.mock.mockImplementationOnce(async (key, value) => {
        await held.promise
        store.values.set(key, value)
      })
      let saved = false

      const saving = records.setItem(KEY, CHANGED).then(() => {
        saved = true
      })

      assert.deepEqual(records.getItem(KEY), CHANGED)
      await settle()
      assert.equal(store.setItem.mock.callCount(), 1)
      assert.equal(saved, false)

      held.resolve()
      await saving
      assert.equal(saved, true)
    })

    it('should hand the store the value as it stood at the save, which neither the caller nor the store can change in memory', async () => {
      const store = memoryStore()
      const records = new ApplicationRecordStore(store)
      const value = { a: 1 }

      const saving = records.setItem(KEY, value)
      value.a = 2
      await saving
      const kept = store.values.get(KEY) as { a: number }

      assert.deepEqual(kept, { a: 1 })
      assert.notEqual(kept, value)
      kept.a = 3
      assert.deepEqual(records.getItem(KEY), { a: 1 })
    })

    it('should make one store call at a time, a burst behind it reaching the store as its newest state', async () => {
      const store = memoryStore()
      const records = new ApplicationRecordStore(store)
      const held = deferred()
      let calls = 0
      let inFlight = 0
      let most = 0
      store.setItem.mock.mockImplementation(async (key, value) => {
        calls++
        inFlight++
        most = Math.max(most, inFlight)

        if (calls === 1) {
          await held.promise
        }

        store.values.set(key, value)
        inFlight--
      })

      const first = records.setItem(KEY, 1)
      await settle()
      const second = records.setItem(KEY, 2)
      const last = records.setItem(KEY, 3)
      held.resolve()

      assert.equal(await first, undefined)
      assert.equal(await second, undefined)
      assert.equal(await last, undefined)
      assert.deepEqual(callArguments(store.setItem), [
        [KEY, 1],
        [KEY, 3],
      ])
      assert.equal(most, 1)
      assert.equal(store.values.get(KEY), 3)
    })

    it('should make no store call for an unchanged save of a key read', async () => {
      const store = holding(STORED)
      const records = new ApplicationRecordStore(store)

      records.getItem(KEY)
      await records.setItem(KEY, STORED)

      assert.equal(store.setItem.mock.callCount(), 0)
    })
  })

  describe('failures', () => {
    it('should reject each save the store rejects, keep memory as wanted and warn once', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const store = memoryStore()
      const records = new ApplicationRecordStore(store)
      const full = new Error('The store is full.')
      store.setItem.mock.mockImplementation(async () => {
        throw full
      })

      void records.setItem(KEY, 1)
      await settle()

      await assert.rejects(records.setItem(KEY, 2), (reason: unknown) => reason === full)
      await assert.rejects(records.setItem(KEY, 3), (reason: unknown) => reason === full)
      assert.equal(records.getItem(KEY), 3)
      assert.deepEqual(callArguments(warn), [
        [FAILED_WRITE],
      ])
    })

    it('should try a rejected save again at the record\'s settlement and answer that call', async () => {
      mock.method(console, 'warn', () => undefined)
      const store = memoryStore()
      const records = new ApplicationRecordStore(store)
      store.setItem.mock.mockImplementationOnce(async () => {
        throw new Error('The store is full.')
      })

      await assert.rejects(records.setItem(KEY, STORED), (error: Error) => error.message.includes('The store is full.'))
      assert.equal(await records.settled(KEY), undefined)

      assert.deepEqual(callArguments(store.setItem), [
        [KEY, STORED],
        [KEY, STORED],
      ])
    })

    it('should reject a save with what the store\'s method threw at its call, and warn once', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const store = memoryStore()
      const records = new ApplicationRecordStore(store)
      const thrown = new Error('The store refused the call.')
      store.setItem.mock.mockImplementationOnce(() => {
        throw thrown
      })

      await assert.rejects(records.setItem(KEY, 1), (reason: unknown) => reason === thrown)
      assert.equal(warn.mock.callCount(), 1)
    })
  })

  describe('a damaged record', () => {
    it('should read a value with no JSON form as no record, warn once, and save it under a key of its own before the record is saved over', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      mock.method(Date, 'now', () => NOW)
      const damaged = (): void => undefined
      const store = holding(damaged)
      const records = new ApplicationRecordStore(store)

      assert.equal(records.getItem(KEY), undefined)
      assert.equal(records.getItem(KEY), undefined)
      assert.deepEqual(callArguments(warn), [
        [
          ignored(NO_JSON),
        ],
      ])

      await records.setItem(KEY, FRESH)

      assert.deepEqual(callArguments(store.setItem).map(([key]) => key), [ASIDE, KEY])
      assert.equal(store.setItem.mock.calls[0].arguments[1], damaged)
      assert.deepEqual(store.setItem.mock.calls[1].arguments[1], FRESH)
      assert.deepEqual(warn.mock.calls.at(-1)?.arguments, [
        keptAside(NO_JSON),
      ])
    })

    for (const [act, change, saves, removals] of [
      [
        'saved over',
        (records: ApplicationRecordStore): Promise<void> => records.setItem(KEY, FRESH),
        [
          [ASIDE, DAMAGED],
          [KEY, FRESH],
        ],
        [],
      ],
      [
        'removed',
        (records: ApplicationRecordStore): Promise<void> => records.removeItem(KEY),
        [
          [ASIDE, DAMAGED],
        ],
        [
          [KEY],
        ],
      ],
    ] as [string, (records: ApplicationRecordStore) => Promise<void>, unknown[][], unknown[][]][]) {
      it(`should keep a marked record as a copy under a key of its own before it is ${act}`, async () => {
        const warn = mock.method(console, 'warn', () => undefined)
        mock.method(Date, 'now', () => NOW)
        const store = holding(DAMAGED)
        const records = new ApplicationRecordStore(store)

        assert.deepEqual(records.getItem(KEY), DAMAGED)
        records.markUnreadable(KEY)
        assert.equal(records.getItem(KEY), undefined)
        await change(records)

        assert.deepEqual(callArguments(store.setItem), saves)
        assert.deepEqual(callArguments(store.removeItem), removals)
        assert.deepEqual(callArguments(warn), [
          [
            ignored(NO_RECORD),
          ],
          [
            keptAside(NO_RECORD),
          ],
        ])
        assert.deepEqual(callArguments(store.getItem), [
          [KEY],
        ])
      })
    }

    it('should keep the mark where the copy\'s save fails, and save the copy again before the record at the next write', async () => {
      mock.method(console, 'warn', () => undefined)
      mock.method(Date, 'now', () => NOW)
      const store = holding(DAMAGED)
      const records = new ApplicationRecordStore(store)
      records.getItem(KEY)
      records.markUnreadable(KEY)
      store.setItem.mock.mockImplementationOnce(async () => {
        throw new Error('The store is full.')
      })

      await assert.rejects(records.setItem(KEY, FRESH), (error: Error) => error.message.includes('The store is full.'))
      assert.deepEqual(store.values.get(KEY), DAMAGED)

      await records.settled(KEY)

      assert.deepEqual(callArguments(store.setItem), [
        [ASIDE, DAMAGED],
        [ASIDE, DAMAGED],
        [KEY, FRESH],
      ])
      assert.deepEqual(store.values.get(KEY), FRESH)
    })
  })

  describe('an erase', () => {
    for (const [described, read] of [
      ['never read', false],
      ['read as nothing', true],
    ] as [string, boolean][]) {
      it(`should reach the store once for a key ${described}, asking the store for nothing at the erase or at a later read`, async () => {
        const store = memoryStore()
        const records = new ApplicationRecordStore(store)

        if (read) {
          assert.equal(records.getItem(KEY), undefined)
          store.getItem.mock.resetCalls()
        }

        // another process saves the record once this one has asked for it
        store.values.set(KEY, STORED)

        assert.equal(await records.erase(KEY), undefined)
        assert.equal(records.getItem(KEY), undefined)
        assert.deepEqual(callArguments(store.removeItem), [
          [KEY],
        ])
        assert.equal(store.getItem.mock.callCount(), 0)
        assert.equal(store.values.has(KEY), false)
      })
    }

    it('should save no copy of a damaged value, at the erase or at a later save', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const store = holding(DAMAGED)
      const records = new ApplicationRecordStore(store)
      records.getItem(KEY)
      records.markUnreadable(KEY)
      warn.mock.resetCalls()

      await records.erase(KEY)

      assert.equal(store.setItem.mock.callCount(), 0)
      assert.equal(store.values.size, 0)

      await records.setItem(KEY, FRESH)

      assert.deepEqual(callArguments(store.setItem), [
        [KEY, FRESH],
      ])
      assert.equal(warn.mock.callCount(), 0)
    })

    it('should reject with the store\'s failure, warn of it once and try nothing again at a settlement', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const store = holding(STORED)
      const records = new ApplicationRecordStore(store)
      const refused = new Error('The store is busy.')
      store.removeItem.mock.mockImplementation(async () => {
        throw refused
      })

      await assert.rejects(records.erase(KEY), (reason: unknown) => reason === refused)
      await records.settled(KEY)
      await records.idle()

      assert.deepEqual(callArguments(warn), [
        [FAILED_ERASE],
      ])
      assert.equal(store.removeItem.mock.callCount(), 1)
      assert.equal(records.getItem(KEY), undefined)
      assert.equal(store.getItem.mock.callCount(), 0)
    })
  })

  describe('the exit', () => {
    // The repository's root, where the child process resolves the compiled suite.
    const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

    /* The child's script: a store over an application's store held in a map, and the case the row names run in it before the child ends. A save the
     * application's store holds is one whose promise never settles.
     */
    const SCRIPT = [
      'import { ApplicationRecordStore } from \'./dist-spec/lib/model/ApplicationRecordStore.js\'',
      'const values = new Map()',
      'const store = {',
      '  getItem: key => values.get(key),',
      '  removeItem: async key => { values.delete(key) },',
      '  setItem: async (key, value) => { values.set(key, value) },',
      '}',
      'const held = () => new Promise(() => undefined)',
      'switch (process.env.STORE_CASE) {',
      '  case \'waiting\': {',
      '    store.setItem = held',
      '    const records = new ApplicationRecordStore(store)',
      '    records.setItem(\'first.json\', 1)',
      '    records.setItem(\'second.json\', 2)',
      '    setImmediate(() => process.exit(0))',
      '    break',
      '  }',
      '  case \'returned\': {',
      '    values.set(\'key.json\', 1)',
      '    store.setItem = held',
      '    const records = new ApplicationRecordStore(store)',
      '    records.getItem(\'key.json\')',
      '    records.setItem(\'key.json\', 2)',
      '    setImmediate(() => {',
      '      records.setItem(\'key.json\', 1)',
      '      process.exit(0)',
      '    })',
      '    break',
      '  }',
      '  case \'failed\': {',
      '    store.setItem = async () => { throw new Error(\'The store is full.\') }',
      '    const records = new ApplicationRecordStore(store)',
      '    await records.setItem(\'key.json\', 1).catch(() => undefined)',
      '    process.exit(0)',
      '  }',
      '  case \'saved\': {',
      '    const records = new ApplicationRecordStore(store)',
      '    await records.setItem(\'key.json\', 1)',
      '    process.exit(0)',
      '  }',
      '  case \'reverted\': {',
      '    values.set(\'key.json\', 1)',
      '    const records = new ApplicationRecordStore(store)',
      '    records.getItem(\'key.json\')',
      '    records.setItem(\'key.json\', 2)',
      '    records.setItem(\'key.json\', 1)',
      '    process.exit(0)',
      '  }',
      '  case \'erased\': {',
      '    const records = new ApplicationRecordStore(store)',
      '    records.getItem(\'key.json\')',
      '    records.erase(\'key.json\')',
      '    process.exit(0)',
      '  }',
      '  case \'erase-failed\': {',
      '    store.removeItem = async () => { throw new Error(\'The store is busy.\') }',
      '    const records = new ApplicationRecordStore(store)',
      '    await records.erase(\'key.json\').catch(() => undefined)',
      '    process.exit(0)',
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
        },
      })
    }

    // The exit's warning naming the records given, its line's newline closing it.
    function exitWarning(records: string): string {
      return `HAP-NodeJS WARNING: The process exited before the ${records} saved in the store given to HAPStorage.setStore(). An application that keeps `
        + 'HAP-NodeJS\'s records in a store of its own awaits unpublish() before it exits.\n'
    }

    it('should warn at the exit of every record waiting, the one in the store\'s hands among them', { timeout: 30000 }, async () => {
      const { stderr } = await run('waiting')

      assert.equal(stderr, exitWarning('records \'first.json\' and \'second.json\' were'))
    })

    it('should name the record in the store\'s hands at the exit, though a later save returned memory to the state the store holds', { timeout: 30000 }, async () => {
      const { stderr } = await run('returned')

      assert.equal(stderr, exitWarning('record \'key.json\' was'))
    })

    it('should warn at the exit of a record whose save failed', { timeout: 30000 }, async () => {
      const { stderr } = await run('failed')

      assert.ok(stderr.includes('The process exited before the record \'key.json\' was saved in the store given to HAPStorage.setStore().'))
    })

    it('should warn at an exit in the turn of an erase of its key, which the store had answered as holding nothing', { timeout: 30000 }, async () => {
      const { stderr } = await run('erased')

      assert.equal(stderr, exitWarning('record \'key.json\' was'))
    })

    it('should owe an erase that failed nothing at the exit, its own warning the one line printed', { timeout: 30000 }, async () => {
      const { stderr } = await run('erase-failed')

      assert.equal(stderr, `${FAILED_ERASE}\n`)
    })

    it('should print nothing at an exit with every record saved', { timeout: 30000 }, async () => {
      const { stderr } = await run('saved')

      assert.equal(stderr, '')
    })

    it('should print nothing at an exit in the turn whose saves returned a record to the state it was read in', { timeout: 30000 }, async () => {
      const { stderr } = await run('reverted')

      assert.equal(stderr, '')
    })
  })
})
