import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// The sources, whose text the live row reads. The suite runs from its compiled folder, which holds none.
const SRC = new URL('../../../src/', import.meta.url)

// The Node major that ships DisposableStack, AsyncDisposableStack and SuppressedError as globals, the floor at which the internal stacks retire.
const NODE_STACK_GLOBALS_MAJOR = 24

// The deletion checklist the live row fails with once the engines floor reaches that major, which makes the retirement a list the suite demands.
const SUNSET_CHECKLIST = [
  'The engines floor has reached Node 24, which ships DisposableStack, AsyncDisposableStack and SuppressedError as globals. The internal stacks retire:',
  'delete src/lib/util/disposableStack.ts, src/lib/util/asyncDisposableStack.ts and their specs, construct the globals at every site that imports them,',
  'remove the no-restricted-globals entry for the three names from eslint.config.mjs, and delete this spec.',
].join(' ')

// One alternative of an engines range: an optional ^, ~ or >= and then a version.
const RANGE_ALTERNATIVE = /^(?:\^|~|>=)?(\d+)(?:\.\d+){0,2}$/

/* Each name the internal stack modules supply, with the construction that would read the global Node 22 lacks unless the file imports the name, and the
 * by-name import from its module through a relative specifier. The DisposableStack construction never matches an AsyncDisposableStack one, because the name
 * must follow `new` directly. The lint gate's no-restricted-globals entry refuses every other bare reference to the three names, and this detector is the
 * second net, the one the suite itself holds.
 */
const STACK_NAMES = [
  {
    name: 'DisposableStack',
    construction: /\bnew\s+DisposableStack\s*\(/,
    importer: /\bimport\s*\{[^}]*\bDisposableStack\b[^}]*\}\s*from\s*'\.\.?\/(?:[^']*\/)?disposableStack\.js'/,
  },
  {
    name: 'AsyncDisposableStack',
    construction: /\bnew\s+AsyncDisposableStack\s*\(/,
    importer: /\bimport\s*\{[^}]*\bAsyncDisposableStack\b[^}]*\}\s*from\s*'\.\.?\/(?:[^']*\/)?asyncDisposableStack\.js'/,
  },
  {
    name: 'SuppressedError',
    construction: /\bnew\s+SuppressedError\s*\(/,
    importer: /\bimport\s*\{[^}]*\bSuppressedError\b[^}]*\}\s*from\s*'\.\.?\/(?:[^']*\/)?disposableStack\.js'/,
  },
]

// The lowest Node major across an engines range's alternatives, which lets the floor the range admits decide the regime. Anything else in the range is refused,
// because a floor this helper cannot read could otherwise pass as compatible.
function floorMajor(range: string): number {
  return Math.min(...range.split('||').map((alternative) => {
    const match = RANGE_ALTERNATIVE.exec(alternative.trim())

    if (!match) {
      throw new Error(`Unable to parse the engines range "${range}".`)
    }

    return Number(match[1])
  }))
}

// Below the major that ships the globals the internal stacks stand in for them, and at or above it they retire.
function regimeOf(major: number): 'compat' | 'sunset' {
  return major < NODE_STACK_GLOBALS_MAJOR
    ? 'compat'
    : 'sunset'
}

// The engines check the live row runs: the deletion checklist once the floor reaches the major that ships the globals.
function assertCompatFloor(range: string): void {
  if (regimeOf(floorMajor(range)) === 'sunset') {
    throw new Error(SUNSET_CHECKLIST)
  }
}

// The names a source constructs without importing them by name, each a construction that would throw on the floor's Node.
function unimportedConstructions(source: string): string[] {
  return STACK_NAMES.filter(({ construction, importer }) => construction.test(source) && !importer.test(source)).map(({ name }) => name)
}

describe('runtimeFloor', () => {
  describe('regime helpers', () => {
    it('reads ^22.20.0 || ^24 || ^26 as major 22, the compat regime', () => {
      assert.equal(floorMajor('^22.20.0 || ^24 || ^26'), 22)
      assert.equal(regimeOf(22), 'compat')
    })

    it('reads ^24 || ^26 as major 24, the sunset regime', () => {
      assert.equal(floorMajor('^24 || ^26'), 24)
      assert.equal(regimeOf(24), 'sunset')
    })

    it('reads >=24 as major 24, the sunset regime', () => {
      assert.equal(floorMajor('>=24'), 24)
      assert.equal(regimeOf(floorMajor('>=24')), 'sunset')
    })

    it('refuses a range it cannot read, the empty range included', () => {
      assert.throws(() => floorMajor('not-a-version'), (error: Error) => error.message.includes('Unable to parse the engines range "not-a-version".'))
      assert.throws(() => floorMajor(''), (error: Error) => error.message.includes('Unable to parse the engines range "".'))
    })

    it('fails the sunset regime with the deletion checklist', () => {
      assert.throws(() => assertCompatFloor('^24 || ^26'), { message: SUNSET_CHECKLIST })

      for (const fragment of [
        'src/lib/util/disposableStack.ts',
        'src/lib/util/asyncDisposableStack.ts',
        'their specs',
        'construct the globals',
        'eslint.config.mjs',
        'delete this spec',
      ]) {
        assert.ok(SUNSET_CHECKLIST.includes(fragment))
      }
    })

    it('catches a construction of each name without its import, passes one with it, and keeps the async stack from the sync detector', () => {
      assert.deepEqual(unimportedConstructions('const stack = new DisposableStack()'), ['DisposableStack'])
      assert.deepEqual(unimportedConstructions('import { DisposableStack } from \'../util/disposableStack.js\'\nconst stack = new DisposableStack()'), [])
      assert.deepEqual(unimportedConstructions('const stack = new AsyncDisposableStack()'), ['AsyncDisposableStack'])
      assert.deepEqual(unimportedConstructions('import { AsyncDisposableStack } from \'./asyncDisposableStack.js\'\nconst stack = new AsyncDisposableStack()'), [])
      assert.deepEqual(unimportedConstructions('throw new SuppressedError(error, suppressed)'), ['SuppressedError'])
      assert.deepEqual(unimportedConstructions('import {\n  DisposableStack,\n  SuppressedError,\n} from \'./disposableStack.js\'\nthrow new SuppressedError(a, b)'), [])
    })
  })

  describe('live conformance', () => {
    it('keeps the compat regime and every construction of a stack global in src imported by name', async () => {
      // The regime comes from the engines field alone, and the field stays the one statement of the floor.
      const { engines } = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8')) as { engines: { node: string } }
      assertCompatFloor(engines.node)

      // The stack modules, their specs and this spec construct the names or spell them out, and the walk leaves them out.
      const excluded = new Set([
        'disposableStack.ts',
        'disposableStack.spec.ts',
        'asyncDisposableStack.ts',
        'asyncDisposableStack.spec.ts',
        'runtimeFloor.spec.ts',
      ].map(name => fileURLToPath(new URL(`lib/util/${name}`, SRC))))
      const files = (await readdir(fileURLToPath(SRC), { recursive: true, withFileTypes: true }))
        .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
        .map(entry => join(entry.parentPath, entry.name))
        .filter(path => !excluded.has(path))

      // A walk scoped wrong would read almost nothing and pass for want of files, which is why it must read the tree.
      assert.ok(files.length >= 100)

      const offenders: string[] = []
      for (const path of files) {
        for (const name of unimportedConstructions(await readFile(path, 'utf8'))) {
          offenders.push(`${path} constructs ${name} without importing it by name.`)
        }
      }

      assert.deepEqual(offenders, [])
    })
  })
})
