import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

// The sources the package's modules are listed from. The suite runs from its compiled folder, where each module stands under the same path.
const SRC = path.resolve(import.meta.dirname, '../src')

// A child's script: it loads the module its argument names, before anything else of the package, and writes the names that module exports as undefined.
const SCRIPT = [
  'const loaded = await import(process.argv[1])',
  'process.stdout.write(JSON.stringify(Object.keys(loaded).filter(name => loaded[name] === undefined)))',
].join('\n')

// Not part of the published package: the example accessories, the test helpers and the definitions generator (a command line tool)
const IGNORED = [
  'accessories/',
  'test-utils/',
  'lib/definitions/generate-definitions.ts',
  'lib/definitions/generator-configuration.ts',
  'lib/definitions/generator-spans.ts',
]

function listModules(): string[] {
  return fs.readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .map(file => file.split(path.sep).join('/'))
    .filter(file => file.endsWith('.ts') && !file.endsWith('.spec.ts') && !file.endsWith('.d.ts'))
    .filter(file => !IGNORED.some(ignored => file.startsWith(ignored)))
    .sort()
}

// How long one module's process may take, in milliseconds, far longer than a load takes on a busy machine.
const LOAD_LIMIT = 60000

// The names a module exports as undefined where a process loads it first, its environment built from nothing but the path. A process that outlasts its limit is
// stopped, which fails the load.
async function undefinedExports(file: string): Promise<string[]> {
  const compiled = pathToFileURL(path.join(import.meta.dirname, file.replace(/\.ts$/, '.js')))
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--input-type=module',
    '-e',
    SCRIPT,
    compiled.href,
  ], {
    env: { PATH: process.env.PATH },
    timeout: LOAD_LIMIT,
  })

  return JSON.parse(stdout) as string[]
}

// Runs the loads of a queue one after another. Where several calls share one queue, each load goes to the first of them that is free.
async function runQueued(queue: Iterable<() => Promise<void>>): Promise<void> {
  for (const start of queue) {
    await start()
  }
}

/**
 * The enums here are normal enums, not `const` enums, so plugins built with `isolatedModules` can use them. A normal enum is an
 * object which exists only once its file has run. A `const` enum was copied into the code as a number, so it worked even when two
 * files import each other and the file with the enum had not run yet. A normal enum is `undefined` in that case.
 *
 * So this loads every file of the package first, in a process of its own, the way a deep import does, and checks that it loads without
 * an error and that nothing it exports is undefined. `npx eslint .` is what refuses a new `const enum`.
 */
describe('enums', () => {
  const modules = listModules()

  it('finds the modules of the package', () => {
    assert.ok(modules.includes('index.ts'))
    assert.ok(modules.includes('lib/HAPServer.ts'))
    assert.ok(modules.length > 40)
  })

  // Every module's load is queued here, ahead of the rows. A load that fails is marked handled, which leaves its error to the row that awaits it.
  const starts: (() => Promise<void>)[] = []
  const loads = modules.map((file) => {
    const load = new Promise<string[]>((resolve, reject) => {
      starts.push(() => undefinedExports(file).then(resolve, reject))
    })
    load.catch(() => undefined)

    return { file, load }
  })

  // At most as many processes run at once as the machine runs in parallel, which bounds the memory they hold together. They come from one shared queue, where a
  // process that never ends holds one place until its limit stops it, and fails the row of its own module and no other.
  const queue = starts.values()
  for (let running = 0; running < os.availableParallelism(); running++) {
    void runQueued(queue)
  }

  for (const { file, load } of loads) {
    it(`${file} loads on its own with every export defined`, async () => {
      const missing = await load
      assert.deepEqual(missing, [])
    })
  }
})
