import type { SuiteEnding } from './suiteProcess.js'

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import process from 'node:process'
import { describe, it } from 'node:test'

import { expect } from 'vitest'

import { Service } from '../../lib/Service.js'
import { storeDirectory } from '../storeFixtures.js'
import { runSuiteProcess } from './suiteProcess.js'

// What every planted suite below starts with: a log its process writes to its standard error as it ends, where the runner writes nothing of its own.
const LOG = [
  'import { existsSync } from \'node:fs\'',
  'import { afterEach, before, describe, it } from \'node:test\'',
  'import { setTimeout as sleep } from \'node:timers/promises\'',
  'import { HAPStorage } from \'./dist-spec/lib/model/HAPStorage.js\'',
  'import { storeDirectory } from \'./dist-spec/test-utils/storeFixtures.js\'',
  'import { afterRow } from \'./dist-spec/test-utils/runner/afterRow.js\'',
  'const log = []',
  'process.on(\'exit\', () => process.stderr.write(JSON.stringify(log)))',
]

// Runs a planted suite, which Node takes from its command line, and answers how its process ended. A row planted to fail ends the process with a failure, which
// carries the same output. The runner's report is asked for as TAP, because the form it takes by itself differs from one line of Node to another.
async function endingOf(suite: readonly string[]): Promise<SuiteEnding> {
  return runSuiteProcess([
    '--test-reporter=tap',
    '--input-type=module',
    '-e',
    suite.join('\n'),
  ])
}

// The log of a planted suite.
async function logOf(suite: readonly string[]): Promise<unknown[]> {
  const { stderr } = await endingOf(LOG.concat(suite))

  return JSON.parse(stderr) as unknown[]
}

describe('the setup', () => {
  it('has loaded the definitions before a spec that imports none of them', () => {
    assert.equal(new Service.Lightbulb('Lamp').displayName, 'Lamp')
  })

  it('keeps the store\'s records in a folder of the process\'s own, in the system\'s temporary one', () => {
    assert.equal(dirname(storeDirectory()), tmpdir())
    assert.ok(existsSync(storeDirectory()))
  })

  it('tells expect the file it runs, which expect.toSatisfy reads', () => {
    assert.equal(expect.getState().testPath, process.argv[1])
    expect({ length: 2 }).toEqual({
      length: expect.toSatisfy((length: number) => length > 1),
    })
  })
})

describe('the setup - the start of a row', () => {
  it('has cleared every mock of the calls the row before made', async () => {
    assert.deepEqual(await logOf([
      'import { vi } from \'vitest\'',
      'const mock = vi.fn()',
      'it(\'calls the mock\', () => { mock(); log.push({ calls: mock.mock.calls.length }) })',
      'it(\'calls nothing\', () => { log.push({ calls: mock.mock.calls.length }) })',
    ]), [
      { calls: 1 },
      { calls: 0 },
    ])
  })
})

describe('the setup - the end of a row', () => {
  it('runs a row\'s finishers after every afterEach and ahead of the next suite, whether the row passed or failed', async () => {
    assert.deepEqual(await logOf([
      'afterEach(() => log.push(\'the file\\\'s afterEach\'))',
      'describe(\'outer\', () => {',
      '  afterEach(() => log.push(\'outer afterEach\'))',
      '  describe(\'inner\', () => {',
      '    afterEach(() => log.push(\'inner afterEach\'))',
      '    it(\'passes\', () => { afterRow(() => log.push(\'finisher of the passed row\')) })',
      '    it(\'fails\', () => { afterRow(() => log.push(\'finisher of the failed row\')); throw new Error(\'planted\') })',
      '  })',
      '})',
      'describe(\'next\', () => {',
      '  before(() => log.push(\'next suite\'))',
      '  it(\'passes\', () => undefined)',
      '})',
    ]), [
      'inner afterEach',
      'outer afterEach',
      'the file\'s afterEach',
      'finisher of the passed row',
      'inner afterEach',
      'outer afterEach',
      'the file\'s afterEach',
      'finisher of the failed row',
      'next suite',
      'the file\'s afterEach',
    ])
  })

  it('fails the row whose finisher threw, and leaves the next one to run', async () => {
    // The finisher outlasts the next row, which the log holds first wherever the end of a row does not wait for its finishers.
    const { code, stderr, stdout } = await endingOf(LOG.concat([
      'it(\'finishes badly\', () => {',
      '  afterRow(async () => { await sleep(100); log.push(\'finisher\'); throw new Error(\'planted\') })',
      '})',
      'it(\'passes\', () => { log.push(\'next row\') })',
    ]))

    assert.deepEqual(JSON.parse(stderr), [
      'finisher',
      'next row',
    ])
    assert.match(stdout, /^not ok 1 - finishes badly$/m)
    assert.match(stdout, /^ok 2 - passes$/m)
    assert.equal(code, 1)
  })

  it('runs them with their own row, the last of a suite among them, where the suite\'s own afterEach threw', async () => {
    assert.deepEqual(await logOf([
      'describe(\'planted\', () => {',
      '  afterEach(() => { throw new Error(\'planted\') })',
      '  for (const row of [\'first\', \'last\']) {',
      '    it(row, () => { log.push(row); afterRow(() => log.push(\'finisher of the \' + row)) })',
      '  }',
      '})',
      'describe(\'next\', () => {',
      '  before(() => log.push(\'next suite\'))',
      '  it(\'passes\', () => undefined)',
      '})',
    ]), [
      'first',
      'finisher of the first',
      'last',
      'finisher of the last',
      'next suite',
    ])
  })
})

describe('the setup - the end of a file', () => {
  // The landing of a save, longer after the row that made it than the row lasts. The log holds whether the store's folder still stood at the landing, and then
  // whether it stood as the process ended.
  const SLOW_SAVE = [
    'const directory = storeDirectory()',
    'process.prependListener(\'exit\', () => log.push({ standing: existsSync(directory) }))',
    'async function land() { await sleep(100); log.push({ landed: existsSync(directory) }) }',
  ]

  const LANDED = [
    { landed: true },
    { standing: false },
  ]

  it('waits for the saves the library\'s own store has waiting, and then removes the store\'s folder', async () => {
    assert.deepEqual(await logOf([
      ...SLOW_SAVE,
      'const { default: fs } = await import(\'node:fs\')',
      'const rename = fs.promises.rename',
      'fs.promises.rename = async (...paths) => { await land(); await rename(...paths) }',
      'it(\'saves\', () => { void HAPStorage.records().setItem(\'key.json\', { a: 1 }) })',
    ]), LANDED)
  })

  it('waits for the saves of a store the spec gave the process, and then removes the folder', async () => {
    assert.deepEqual(await logOf([
      ...SLOW_SAVE,
      'HAPStorage.INSTANCE = new HAPStorage()',
      'HAPStorage.setStore({ getItem: () => undefined, removeItem: async () => undefined, setItem: land })',
      'it(\'saves\', () => { void HAPStorage.records().setItem(\'key.json\', { a: 1 }) })',
    ]), LANDED)
  })

  /* The setup leaves a process some seconds past its last row before it fails the file. The files here run at once, and the row's own limit has room for those
   * seconds and for the processes' start. The one whose save never lands ends ahead of the setup's removal of the store's folder and removes it itself.
   */
  it('fails a file whose process something holds open, whether or not its saves land, and names what holds it', { timeout: 90000 }, async () => {
    const listens = [
      'import { createServer } from \'node:net\'',
      'import { it } from \'node:test\'',
      'it(\'listens\', () => { createServer().listen(0, \'127.0.0.1\') })',
    ]
    const endings = await Promise.all([
      endingOf(listens),
      endingOf(listens.concat([
        'import { rmSync } from \'node:fs\'',
        'import { HAPStorage } from \'./dist-spec/lib/model/HAPStorage.js\'',
        'import { storeDirectory } from \'./dist-spec/test-utils/storeFixtures.js\'',
        'const directory = storeDirectory()',
        'process.on(\'exit\', () => rmSync(directory, { force: true, recursive: true }))',
        'HAPStorage.INSTANCE = new HAPStorage()',
        'HAPStorage.setStore({ getItem: () => undefined, removeItem: async () => undefined, setItem: () => new Promise(() => undefined) })',
        'it(\'saves\', () => { void HAPStorage.records().setItem(\'key.json\', { a: 1 }) })',
      ])),
    ])

    for (const { code, stderr } of endings) {
      assert.match(stderr, /TCPServerWrap/)
      assert.equal(code, 1)
    }
  })
})
