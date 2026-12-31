/* The rows of homebridge-plugin-utils' own suite for its bound on a failing `node:assert`, which hold the copy beside this file to the behavior of its source: the
 * short error a large value gets and what it carries, the assertions that stay exactly Node's, how close to each limit Node is still left to print, long strings in
 * color, and how the bound goes in and what it leaves alone. A row that needs the bound's cost, a process nothing has run in yet, or another color runs in a child
 * process under limits on its memory and its time, because the fault each one guards against is a run that never ends.
 *
 * The setup has put the bound in this process too, and a bound that let a failing check pass would pass every row that checked through it. The spec therefore takes
 * each function it checks with by name, which leaves it Node's own, and a row that compares long texts compares them itself. It loads no helper that has Node copy its
 * modules' names again, because the copy would hand every name the bounded function.
 *
 * Node's releases print a value, read a message and refuse one each in its own way. A row that rests on what Node does reads it from Node alone, on the running release.
 */
import type { AssertStrict } from 'node:assert/strict'
import type { InspectOptions } from 'node:util'

import assert, { Assert, deepEqual, equal, match, ok, throws } from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { inspect } from 'node:util'

import { thrownBy } from '../thrownBy.js'
import { afterRow } from './afterRow.js'
import { PRINTING_OPTIONS } from './assertBound.js'
import { runNodeProcess, runSuiteProcess } from './suiteProcess.js'

// What the short error says of the values.
const PASSED_AGAIN = 'The assertion failed once, then passed when it ran again to print its values. A value answers differently each time it is read.'
const TOO_LARGE = 'The compared values are too large to print.'
const UNPRINTABLE = 'The compared values could not be printed.'

// The mark a bounded member carries.
const BOUNDED = Symbol.for('homebridge-plugin-utils.assertBound')

// The members that print a value when they fail, each of which the bound stands in front of.
const MEMBERS = [
  'deepEqual',
  'deepStrictEqual',
  'equal',
  'notDeepEqual',
  'notDeepStrictEqual',
  'notEqual',
  'notStrictEqual',
  'partialDeepStrictEqual',
  'strictEqual',
] as const

// The members whose failure Node diffs.
const DIFFED = ['strictEqual', 'deepStrictEqual', 'partialDeepStrictEqual']

// The most memory a child may hold before it is ended, in megabytes, which is past what a sound one needs and well short of what a machine has.
const CHILD_MEMORY_MAX_MB = 1500

// The most output a child's run is read to, in bytes. The TAP reporter prints an accessory at length.
const CHILD_OUTPUT_MAX = 16777216

// How far one assertion may raise a child's peak memory, in megabytes. One whose diff is worth printing comes nowhere near it, and one that runs away passes it at once.
const RISEN_MAX_MB = 300

// What every child is started with: a limit on its heap, in megabytes.
const CHILD_HEAP_LIMIT = '--max-old-space-size=768'

// The signal that ends a child run with `--test`, by how the runner isolates its files. Without isolation the runner's one process holds the test, and it takes a SIGTERM
// itself, which it can't act on while a comparison holds the thread. With process isolation it takes one and ends the process that holds the test, where a SIGKILL would
// end the runner alone and leave that process running.
const ENDING_SIGNALS = { none: 'SIGKILL', process: 'SIGTERM' } as const

// A module of the compiled suite, as a child's script names it.
const quoted = (specifier: string): string => JSON.stringify(import.meta.resolve(specifier))

// A module a child imports ahead of its script. Every child imports one, because an import leaves frames of its own at the foot of each stack after it, and two children
// whose stacks are compared have to have the same ones.
const preload = (...lines: string[]): string => `data:text/javascript,${encodeURIComponent(lines.join('\n'))}`

const BOUND = preload(`import { installAssertBound } from ${quoted('./assertBound.js')}`, 'installAssertBound()')
const NODE_ALONE = preload()

// What a child runs first: a second thread that ends the process once it holds more than any row needs. Node's search keeps its copies in typed arrays, which no limit on
// the heap holds, and a comparison that runs away never gives the first thread back.
const WATCHER = [
  'import { Worker } from \'node:worker_threads\'',
  'import { once } from \'node:events\'',
  `const watcher = new Worker('setInterval(() => { if (process.memoryUsage.rss() > ${CHILD_MEMORY_MAX_MB * 1048576}) { process.kill(process.pid, "SIGKILL") } }, 10)', {`,
  '  eval: true,',
  '  execArgv: [],',
  '})',
  'await once(watcher, \'online\')',
  'watcher.unref()',
]

// The opening of a script that makes assertions and answers what came of each.
const TRIAL_OPENING = [
  ...WATCHER,
  'import assert from \'node:assert\'',
  'import { inspect } from \'node:util\'',
  'const { strict } = assert',
  'const OWN_ERROR = new RangeError(\'thrown by the suite\')',
  'const trials = []',
  'let calls = []',
  'let reads = 0',

  // A message function, and a value whose getter answers by how often it has been read, each of which leaves a count of what was asked of it.
  'const told = answer => (...values) => { calls.push(values); return answer() }',
  'const watched = answer => ({ get field() { reads++; return answer(reads) } })',

  // Lists and objects of a size a row picks.
  'const numbers = (length, first = 0) => Array.from({ length }, (_, at) => first + at)',
  'const keyed = (length, letter = \'k\') => Object.fromEntries(numbers(length).map(at => [letter + at, at]))',

  'const peak = () => process.resourceUsage().maxRSS / 1024',
  'const origin = (value, given) => value === undefined ? \'undefined\' : Object.is(value, given) ? \'given\' : \'other\'',
  'const attributes = error => Reflect.ownKeys(error).map((key) => {',
  '  const { configurable, enumerable, get, writable } = Reflect.getOwnPropertyDescriptor(error, key)',
  '  return [String(key), configurable, enumerable, writable, Boolean(get)].join(\' \')',
  '})',

  // Every assertion is made from the one function, whose name the first frame of its error's stack is then held to.
  'function caller(target, member, given) { target[member](...given) }',
  'const attempt = (name, member, given, target = assert) => {',
  '  const before = peak()',
  '  let error',
  '  calls = []',
  '  reads = 0',
  '  try { caller(target, member, given) } catch (thrown) { error = thrown }',
  '  const trial = {',
  '    calls: calls.map(values => (values.length === 2) && values.every((value, at) => Object.is(value, given[at]))),',
  '    name,',
  '    reads,',
  '    risen: peak() - before,',
  '  }',
  '  trials.push(error ? {',
  '    ...trial,',
  '    actual: origin(error.actual, given[0]),',
  '    attributes: attributes(error),',
  '    code: error.code,',
  '    diff: error.diff,',
  '    expected: origin(error.expected, given[1]),',
  '    generatedMessage: error.generatedMessage,',
  '    isOwnError: error === OWN_ERROR,',
  '    kind: error.constructor.name,',
  '    message: error.message,',
  '    operator: error.operator,',
  '    printed: inspect(error),',
  '    stack: error.stack,',
  '  } : trial)',
  '}',
]

// What a child answers for one assertion. One that passed answers no more than its name and what it cost.
interface Trial {
  // Where each of the error's values came from: "given" for the very value the assertion was handed, "undefined" for none, and "other" for any other.
  readonly actual?: string
  readonly expected?: string
  // Each of the error's own properties, by its name and what its descriptor allows.
  readonly attributes?: readonly string[]
  // Each call of the message function, by whether it was handed the very values compared.
  readonly calls: readonly boolean[]
  readonly code?: string
  readonly diff?: string
  readonly generatedMessage?: boolean
  // Whether the error is the very one the script gave, as a message or out of a getter.
  readonly isOwnError?: boolean
  readonly kind?: string
  readonly message?: string
  readonly name: string
  readonly operator?: string
  // The error as an inspection prints it.
  readonly printed?: string
  // How often a watched value's getter was read.
  readonly reads: number
  // How far the assertion raised the child's peak memory, in megabytes.
  readonly risen: number
  readonly stack?: string
}

// How a child is run: whether its color is on, which is off unless a row asks, what Node is started with beside the limit on its heap, whether it is a process of the
// suite, which loads the files the `test` script imports first, the lines of its script, and the module it imports ahead of them.
interface ChildInit {
  readonly color?: '0' | '1'
  readonly flags?: readonly string[]
  readonly isSuite?: boolean
  readonly lines: readonly string[]
  readonly preloaded?: string
}

// A folder of the row's own, which goes once the row has ended.
function scratchFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'hap-nodejs-bound-'))

  afterRow(() => rmSync(folder, { force: true, recursive: true }))

  return folder
}

// What runs a child: Node by itself, or a process of the suite.
function runnerFor(isSuite: boolean): typeof runNodeProcess {
  return isSuite
    ? runSuiteProcess
    : runNodeProcess
}

// Run a script in a process of its own and answer what it recorded, which it writes to a file, because a report of the runner's can be on its standard output already.
// The color is set outright, because Node reads it off the terminal where nothing sets it.
async function runChild({ color = '0', flags = [], isSuite = false, lines, preloaded = NODE_ALONE }: ChildInit): Promise<unknown> {
  const path = join(scratchFolder(), 'record.json')
  const script = [
    'import { writeFileSync } from \'node:fs\'',
    ...TRIAL_OPENING,
    `const record = read => writeFileSync(${JSON.stringify(path)}, JSON.stringify(read))`,
    ...lines,
  ].join('\n')
  const { code, stderr } = await runnerFor(isSuite)([
    CHILD_HEAP_LIMIT,
    ...flags,
    '--import',
    preloaded,
    '--input-type=module',
    '--eval',
    script,
  ], {
    env: { FORCE_COLOR: color },
    maxBuffer: CHILD_OUTPUT_MAX,
  })

  equal(code, 0, `the child must end by itself: ${stderr}`)

  return JSON.parse(readFileSync(path, 'utf8')) as unknown
}

// Run a script of assertions and answer what came of each, holding every one to the memory it may take. A process of the suite is left to end by itself, because the
// setup's own `after` removes the store's folder there and an outright exit would cut it off.
async function runTrials({ lines, ...init }: ChildInit): Promise<readonly Trial[]> {
  const ending = init.isSuite
    ? []
    : ['process.exit(0)']
  const trials = await runChild({
    ...init,
    lines: [
      ...lines,
      'record(trials)',
      ...ending,
    ],
  }) as readonly Trial[]

  for (const { name, risen } of trials) {
    ok(risen < RISEN_MAX_MB, `${name} must stay within its memory, and took ${risen.toFixed(0)} MB`)
  }

  return trials
}

// Run a script whose every assertion is meant to fail as one. A fault in the script itself fails each in a like way in every child, so two children that agree show
// nothing until the errors are known to be assertion errors.
async function runFailures(init: ChildInit): Promise<readonly Trial[]> {
  const trials = await runTrials(init)

  ok(trials.length > 0, 'the child must have made its assertions')

  for (const { code, message, name } of trials) {
    equal(code, 'ERR_ASSERTION', `${name} must fail as an assertion: ${message ?? 'it passed'}`)
  }

  return trials
}

// The kinds of message an author can give and what the bound settles each to: its text, or nothing where it counts as none, whether it is called to learn that, and
// whether it is a text formatted with what follows it. A member Node never diffs is handed any text as it came, and formats this one only where the running Node does.
const MESSAGES: readonly {
  readonly given: string
  readonly isCalled?: boolean
  readonly isFormatted?: boolean
  readonly kind: string
  readonly settled?: string
}[] = [
  { given: '', kind: 'no message' },
  { given: '\'the light must be gone\'', kind: 'text', settled: 'the light must be gone' },
  { given: '\'\'', kind: 'an empty text' },
  {
    given: '\'light %s of %s\', 1, 5',
    isFormatted: true,
    kind: 'text with more after it',
    settled: 'light 1 of 5',
  },
  {
    given: 'told(() => \'said by a function\')',
    isCalled: true,
    kind: 'a function that answers text',
    settled: 'said by a function',
  },
  { given: 'told(() => \'\')', isCalled: true, kind: 'a function that answers an empty text' },
  { given: 'told(() => { throw OWN_ERROR })', isCalled: true, kind: 'a function that throws' },
  { given: 'told(() => 5)', isCalled: true, kind: 'a function that answers a number' },
]

// The lines that make one assertion for each member and each kind of message, over values the script names.
function withEveryMessage(members: readonly string[], values: string): string[] {
  return members.flatMap(member => MESSAGES.map(({ given, kind }) => `attempt(${JSON.stringify(`${member}, ${kind}`)}, '${member}', [${values}, ${given}])`))
}

// A note as the short error carries it, after the author's message where there is one.
function noted(note: string, message?: string): string {
  return message === undefined
    ? note
    : `${message} (${note})`
}

// An accessory that Node cannot print, as `subject`: one of the accessories under one bridge, which joins them to each other.
const ACCESSORY = [
  `const { Accessory, Bridge, Service, uuid } = await import(${quoted('../../index.js')})`,
  'const bridge = new Bridge(\'Bridge\', uuid.generate(\'bridge\'))',
  'const lights = [1, 2, 3, 4, 5].map(at => new Accessory(\'Light \' + at, uuid.generate(\'light \' + at)))',
  'for (const light of lights) { light.addService(Service.Lightbulb, light.displayName); bridge.addBridgedAccessory(light) }',
  'const [subject] = lights',
]

// The lines that compare `subject` with nothing at all: through each member Node diffs, through the strict form's own name for one, and held by something small.
const COMPARED_WITH_NOTHING = [
  ...DIFFED.flatMap(member => [
    `attempt('${member}', '${member}', [subject, undefined])`,
    `attempt('${member} with a message', '${member}', [subject, undefined, 'the light must be gone'])`,
  ]),
  'attempt(\'strict.equal\', \'equal\', [subject, undefined], strict)',
  'attempt(\'a list that holds it\', \'equal\', [[subject], undefined])',
  'attempt(\'a getter that answers it\', \'strictEqual\', [watched(() => subject), undefined])',
  'attempt(\'an error it caused\', \'strictEqual\', [new Error(\'held\', { cause: subject }), undefined])',
]

// Hold what came of those lines to the short error, whole: its message, its operator, the values themselves, and a stack that starts at the assertion's caller.
function assertEachIsShort(trials: readonly Trial[]): void {
  const short = (name: string, operator: string, message?: string): object => ({
    actual: 'given',
    expected: 'undefined',
    generatedMessage: message === undefined,
    message: noted(TOO_LARGE, message),
    name,
    operator,
  })

  deepEqual(trials.map(({ actual, expected, generatedMessage, message, name, operator }) => ({
    actual,
    expected,
    generatedMessage,
    message,
    name,
    operator,
  })), [
    ...DIFFED.flatMap(member => [
      short(member, member),
      short(`${member} with a message`, member, 'the light must be gone'),
    ]),
    short('strict.equal', 'strictEqual'),
    short('a list that holds it', '=='),
    short('a getter that answers it', 'strictEqual'),
    short('an error it caused', 'strictEqual'),
  ])

  for (const trial of trials) {
    assertStartsAtCaller(trial)
  }
}

// Hold an error's stack to its own message, whole, and then to the assertion's caller for its first frame.
function assertStartsAtCaller({ message, name, stack }: Trial): void {
  ok(stack?.startsWith(`AssertionError [ERR_ASSERTION]: ${message}\n    at caller (`), `${name} must start its stack at its caller: ${String(stack).slice(0, 500)}`)
}

// Run something with the bound and without it, at once and in a process each, and answer what each came to.
async function runBoth<T>(run: (preloaded: string) => Promise<T>): Promise<{ readonly alone: T, readonly bounded: T }> {
  const [alone, bounded] = await Promise.all([
    run(NODE_ALONE),
    run(BOUND),
  ])

  return { alone, bounded }
}

// A trial but for its long texts, which are compared by themselves, and for what it cost, which is no part of its outcome.
function outcomeOf(trial: Trial): Trial {
  return {
    ...trial,
    message: '',
    printed: '',
    risen: 0,
    stack: '',
  }
}

// Hold two children's trials to one outcome, whatever each took to reach it. The texts are compared here rather than by an assertion on them, because nothing bounds what
// one of this spec's own would cost.
function assertAlike({ alone, bounded }: { readonly alone: readonly Trial[], readonly bounded: readonly Trial[] }): void {
  equal(bounded.length, alone.length)

  for (const [at, trial] of alone.entries()) {
    const other = bounded[at]

    for (const text of ['message', 'printed', 'stack'] as const) {
      ok(other[text] === trial[text], `${trial.name} must have the ${text} Node alone gives it, and has: ${String(other[text]).slice(0, 500)}`)
    }

    deepEqual(outcomeOf(other), outcomeOf(trial), `${trial.name} must be as Node alone has it`)
  }
}

// The lines that make a value of each kind whose own getter Node reads as it prints it, and which throws there, as `values`.
const THROWING = [
  'const throwing = (key, value) => Object.defineProperty(value, key, { get() { throw new RangeError(\'thrown as it was printed\') } })',
  'const values = {',
  '  \'a function\': throwing(\'name\', () => undefined),',
  '  \'a map\': throwing(\'size\', new Map([[1, 2]])),',
  '  \'a url\': throwing(\'href\', new URL(\'http://localhost/\')),',
  '}',
]

// Write a test file for the runner, whose first act is to start the watcher over its memory. It goes with the row's folder.
function writeTestFile(lines: readonly string[]): string {
  const path = join(scratchFolder(), 'example.test.mjs')

  writeFileSync(path, [
    ...WATCHER,
    'import assert from \'node:assert\'',
    'import { test } from \'node:test\'',
    ...lines,
  ].join('\n'))

  return path
}

// How a test file is run: how the runner isolates it, whether its process is one of the suite's, the module its process imports first, and which reporter tells of it.
interface ReportInit {
  readonly isolation: keyof typeof ENDING_SIGNALS
  readonly isSuite?: boolean
  readonly path: string
  readonly preloaded?: string
  readonly reporter: 'spec' | 'tap'
}

// Run a test file through the runner and answer its report, with every duration taken off. The run ends by itself, on the failures the file holds. The isolation goes by
// the longer of its flag's names, which every release takes.
async function runReport({ isolation, isSuite = false, path, preloaded = NODE_ALONE, reporter }: ReportInit): Promise<string> {
  const { code, stderr, stdout } = await runnerFor(isSuite)([
    CHILD_HEAP_LIMIT,
    '--import',
    preloaded,
    '--test',
    `--experimental-test-isolation=${isolation}`,
    `--test-reporter=${reporter}`,
    path,
  ], {
    env: { FORCE_COLOR: '0' },
    killSignal: ENDING_SIGNALS[isolation],
    maxBuffer: CHILD_OUTPUT_MAX,
  })

  equal(code, 1, `the run must end by itself, on the failures it holds: ${stderr}`)

  return stdout.replaceAll(/(?<=duration_ms:? )[\d.]+|(?<=\()[\d.]+(?=ms\))/g, 'some')
}

// Hold a report to naming each test as one that failed. A run that never reached its tests names none, so this comes ahead of anything else read off a report.
function assertNamed(report: string, reporter: ReportInit['reporter'], names: readonly string[]): void {
  for (const name of names) {
    const line = reporter === 'tap'
      ? new RegExp(`^ *not ok \\d+ - ${name}$`, 'm')
      : new RegExp(`^ *✖ ${name} \\(somems\\)$`, 'm')

    match(report, line, `the report must name the test: ${report.slice(0, 1000)}`)
  }
}

// The checks the running Node's test context has. Only a running test has a context to ask, and a row's `skip` is settled ahead of every row, so a child's test is asked.
// It writes to its standard error, where the runner writes nothing of its own.
const { stderr: contextChecks } = await runNodeProcess([
  '--input-type=module',
  '--eval',
  'import { test } from \'node:test\'; test(\'asked\', t => process.stderr.write(JSON.stringify(Object.keys(t.assert))))',
])
const CONTEXT_CHECKS = JSON.parse(contextChecks) as readonly string[]

// The one row its source has no like of. It throws an error of its own, through no check, because every row after it rests on what it reads.
describe('this spec\'s own checks', () => {
  it('are Node\'s, in a process whose setup has put the bound in front of the module\'s', () => {
    const boundedChecks = [deepEqual, equal, match, ok, throws].filter(check => BOUNDED in check)
    const unboundedMembers = MEMBERS.filter(member => !(BOUNDED in assert[member]))
    const failure = thrownBy(() => assert.equal(1, 2))

    if (boundedChecks.length > 0) {
      throw new Error(`This spec checks through the bound: ${boundedChecks.map(({ name }) => name).join(', ')}.`)
    }

    if (unboundedMembers.length > 0) {
      throw new Error(`The setup has left members of node:assert without the bound: ${unboundedMembers.join(', ')}.`)
    }

    if (failure === undefined) {
      throw new Error('The bound let a failing check pass.')
    }
  })
})

describe('a failing comparison of a value too large to print', () => {
  // The child names no bound, which holds that the setup puts it there.
  it('over an accessory, in a process that loaded the suite\'s setup and did nothing else, gives the short error through every way to it', async () => {
    assertEachIsShort(await runFailures({
      isSuite: true,
      lines: [
        ...ACCESSORY,
        ...COMPARED_WITH_NOTHING,
      ],
    }))
  })

  it('is told as too large whatever its shape, one a module exports included', async () => {
    const trials = await runFailures({
      // The stack has room for every level a printing goes down, where the default leaves little of it and a printing cut short by its end can come out small.
      flags: ['--stack-size=2000'],
      lines: [
        // Each reference prints the whole object again.
        'const shared = keyed(1000)',
        'attempt(\'references to one object\', \'strictEqual\', [Array.from({ length: 9000 }, () => shared), undefined])',
        'let nested = null',
        'for (let depth = 0; depth < 1400; depth++) { nested = { nested } }',
        'attempt(\'a deep list\', \'strictEqual\', [nested, undefined])',
        'attempt(\'the bytes of a buffer\', \'strictEqual\', [new ArrayBuffer(1000000), undefined])',
        'attempt(\'unlike objects\', \'deepStrictEqual\', [keyed(20000, \'a\'), keyed(20000, \'b\')])',
        'const exported = await import(\'data:text/javascript,export const large = Object.fromEntries(Array.from({ length: 60000 }, (_, at) => [ at, at ]));\')',
        'attempt(\'a module\', \'strictEqual\', [exported, undefined])',

        // This one is within every limit on a printing, and only the diff would run away.
        'attempt(\'a list against nothing\', \'strictEqual\', [numbers(9000), undefined])',

        // There are fewer texts here than a printing may have pieces, so nothing but the count of their characters ends it from inside.
        'attempt(\'long texts\', \'strictEqual\', [numbers(50000).map(at => at + \'x\'.repeat(9990)), undefined])',

        // A failing assertion prints a value's fields, whatever the value's own inspector would say of it.
        'attempt(\'a value that prints itself small\', \'strictEqual\', [{ [inspect.custom]: () => \'small\', large: keyed(20000) }, undefined])',
      ],
      preloaded: BOUND,
    })

    deepEqual(trials.map(({ message, name }) => [name, message]), [
      'references to one object',
      'a deep list',
      'the bytes of a buffer',
      'unlike objects',
      'a module',
      'a list against nothing',
      'long texts',
      'a value that prints itself small',
    ].map(name => [name, TOO_LARGE]))
  })

  it('prints as one short block, whatever the author gave for a message', async () => {
    const trials = await runFailures({
      lines: [
        ...ACCESSORY,
        'Error.stackTraceLimit = 1',
        ...withEveryMessage(DIFFED, 'subject, undefined'),
      ],
      preloaded: BOUND,
    })
    const expected = DIFFED.flatMap(operator => MESSAGES.map(({ isCalled = false, kind, settled }) => ({
      calls: isCalled
        ? [true]
        : [],
      name: `${operator}, ${kind}`,
      printed: [
        `AssertionError [ERR_ASSERTION]: ${noted(TOO_LARGE, settled)}`,
        '    at caller (its script) {',
        `  generatedMessage: ${settled === undefined},`,
        '  code: \'ERR_ASSERTION\',',
        '  actual: [Accessory],',
        '  expected: undefined,',
        `  operator: '${operator}',`,
        '  diff: \'simple\'',
        '}',
      ].join('\n'),
    })))

    deepEqual(trials.map(({ calls, name, printed }) => ({
      calls,
      name,
      printed: printed?.replace(/at caller \(.+\)/, 'at caller (its script)'),
    })), expected)
  })

  it('goes out as Node\'s own refusal when Node refuses the message', async () => {
    const kinds = {
      'a function with more after it': '() => \'text\', 3',
      'a number': '5',
      'an object': '{}',
      'null': 'null',
      'undefined': 'undefined',
    }
    const withEveryKind = (members: readonly string[], values: string): string[] => members.flatMap(member => Object.entries(kinds)
      .map(([kind, given]) => `attempt(${JSON.stringify(`${member}, ${kind}`)}, '${member}', [${values}, ${given}])`))
    const unlike = withEveryKind([...DIFFED, 'equal', 'deepEqual'], '...values')

    // This member fails on one value given twice and prints it once, so the value has to be past the limits by itself.
    const alike = withEveryKind(['notDeepStrictEqual'], 'value, value')
    const lines = [
      ...unlike,
      ...alike,
    ]
    const [alone, ...children] = await Promise.all([
      runTrials({
        lines: ['const value = 1', 'const values = [1, 2]', ...lines],
      }),

      // The value given twice has a process apart from the unlike ones, because one process sizing all of them can come near its time on a loaded machine. Records of
      // this size are past the limits of a member Node never diffs as well.
      runTrials({
        lines: ['const values = [keyed(30000, \'a\'), keyed(30000, \'b\')]', ...unlike],
        preloaded: BOUND,
      }),
      runTrials({
        lines: ['const value = keyed(60000)', ...alike],
        preloaded: BOUND,
      }),
    ])
    const read = ({ code, kind, message, name }: Trial): object => ({ code, kind, message, name })
    const isRefusal = ({ code = '' }: Trial): boolean => ['ERR_AMBIGUOUS_ARGUMENT', 'ERR_INVALID_ARG_TYPE'].includes(code)

    equal(alone.length, lines.length)

    // Some releases refuse each of these messages and others take it. An error of any other kind is a fault of the script's own.
    for (const trial of alone) {
      ok(isRefusal(trial) || (trial.code === 'ERR_ASSERTION'), `Node alone must refuse the message or take it: ${trial.name}, ${trial.message}`)
    }

    // Where Node takes the message the short error goes out under the note alone, because none of these settles to a text.
    deepEqual(children.flat().map(read), alone.map(trial => isRefusal(trial)
      ? read(trial)
      : {
          code: 'ERR_ASSERTION',
          kind: 'AssertionError',
          message: TOO_LARGE,
          name: trial.name,
        }))
  })

  it('shows an author\'s message by itself through a member that prints no value beside one, and the note through that member without one', async () => {
    // Each of these fails on the values beside it.
    const failing = {
      deepEqual: 'value, undefined',
      equal: 'value, undefined',
      notDeepEqual: 'value, value',
      notDeepStrictEqual: 'value, value',
      notEqual: 'value, value',
      notStrictEqual: 'value, value',
    }
    const lines = Object.entries(failing).flatMap(([member, values]) => withEveryMessage([member], values))
    const [alone, bounded] = await Promise.all([
      runFailures({
        lines: ['const value = 1', ...lines],
      }),
      runFailures({
        lines: ['const value = numbers(60000)', ...lines],
        preloaded: BOUND,
      }),
    ])
    const expected = Object.keys(failing).flatMap(member => MESSAGES.map(({ given, isCalled = false, isFormatted = false, kind, settled }) => {
      const name = `${member}, ${kind}`

      // An empty text is a text all the same to these members, and Node prints it.
      const message = settled ?? (given === '\'\''
        ? ''
        : TOO_LARGE)

      return {
        calls: isCalled
          ? [true]
          : [],
        generatedMessage: settled === undefined,

        // Whether a text is formatted with what follows it goes by the release, which Node alone shows over a small value.
        message: isFormatted
          ? alone.find(trial => trial.name === name)?.message
          : message,
        name,
      }
    }))

    deepEqual(bounded.map(({ calls, generatedMessage, message, name }) => ({
      calls,
      generatedMessage,
      message,
      name,
    })), expected)
  })
})

describe('a failing comparison of a value that throws as it is printed', () => {
  it('says that it could not be printed, and carries no value', async () => {
    const trials = await runFailures({
      lines: [
        ...THROWING,
        'for (const [kind, value] of Object.entries(values)) {',
        '  attempt(kind, \'strictEqual\', [value, 5])',
        '  attempt(kind + \', with a message\', \'strictEqual\', [value, 5, \'the light must be gone\'])',
        '  attempt(kind + \', loosely\', \'equal\', [value, 5])',
        '  attempt(kind + \', loosely with a message\', \'equal\', [value, 5, () => \'the light must be gone\'])',
        '}',
      ],
      preloaded: BOUND,
    })
    const bare = { actual: 'undefined', expected: 'undefined' }

    deepEqual(trials.map(({ actual, expected, message, name }) => ({ actual, expected, message, name })), ['a function', 'a map', 'a url'].flatMap(kind => [
      { ...bare, message: UNPRINTABLE, name: kind },
      {
        ...bare,
        message: noted(UNPRINTABLE, 'the light must be gone'),
        name: `${kind}, with a message`,
      },
      { ...bare, message: UNPRINTABLE, name: `${kind}, loosely` },
      { ...bare, message: 'the light must be gone', name: `${kind}, loosely with a message` },
    ]))
  })

  // Where a printing outgrows the stack, some releases of Node throw out of it and others catch that and print on. Node alone shows which, over the same value and on the
  // same stack, which is kept small in each child.
  it('says so of one nested past the stack, in a process that has printed nothing before it', async () => {
    const flags = ['--stack-size=400']
    const nested = ['let nested = null', 'for (let depth = 0; depth < 1400; depth++) { nested = { nested } }']
    const [isThrown, [trial]] = await Promise.all([
      runChild({
        flags,
        lines: [
          ...nested,
          'let isThrown = false',
          `try { inspect(nested, ${JSON.stringify(PRINTING_OPTIONS)}) } catch { isThrown = true }`,
          'record(isThrown)',
          'process.exit(0)',
        ],
      }),
      runFailures({
        flags,
        lines: [...nested, 'attempt(\'a deep list\', \'strictEqual\', [nested, undefined])'],
        preloaded: BOUND,
      }),
    ])

    const [opening] = String(trial.message).split('\n', 1)

    deepEqual([opening, trial.actual, trial.expected], isThrown
      ? [UNPRINTABLE, 'undefined', 'undefined']
      : ['Expected values to be strictly equal:', 'given', 'undefined'])
  })
})

for (const isolation of ['none', 'process'] as const) {
  for (const reporter of ['spec', 'tap'] as const) {
    describe(`the ${reporter} reporter, with isolation ${isolation}`, () => {
      it('reports a failing comparison of an accessory in the short error\'s words, and goes on to the next', async () => {
        const path = writeTestFile([
          ...ACCESSORY,
          'test(\'gone, with a message\', () => { assert.strictEqual(subject, undefined, \'the light must be gone\') })',
          'test(\'gone, without one\', () => { assert.strictEqual(subject, undefined) })',
        ])
        const report = await runReport({
          isolation,
          isSuite: true,
          path,
          reporter,
        })

        assertNamed(report, reporter, ['gone, with a message', 'gone, without one'])
        ok(report.includes(noted(TOO_LARGE, 'the light must be gone')), 'the report must carry the message and the note')
      })

      it('prints a small failure as it prints Node\'s own', async () => {
        const path = writeTestFile([
          'test(\'numbers\', () => { assert.equal(1, 2, \'the author said so\') })',
          'test(\'lists\', () => { assert.deepEqual([1], [2]) })',
          'test(\'texts\', () => { assert.strictEqual(\'a\', \'b\') })',
        ])
        const { alone, bounded } = await runBoth(async preloaded => runReport({ isolation, path, preloaded, reporter }))

        assertNamed(alone, reporter, ['numbers', 'lists', 'texts'])
        equal(bounded, alone)
      })

      it('names each failure over a value that throws as it is printed', async () => {
        const path = writeTestFile([
          ...THROWING,
          'test(\'a function that throws\', () => { assert.strictEqual(values[\'a function\'], 5) })',
          'test(\'a url that throws\', () => { assert.strictEqual(values[\'a url\'], 5) })',
        ])

        assertNamed(await runReport({
          isolation,
          path,
          preloaded: BOUND,
          reporter,
        }), reporter, ['a function that throws', 'a url that throws'])
      })
    })
  }
}

describe('an assertion Node can afford to print', () => {
  // One assertion of each small kind, by the object it is called on, the member, and what it is given.
  const SMALL: readonly (readonly [target: string, member: string, given: string])[] = [
    ['strict', 'equal', '1, 1'],
    ['strict', 'equal', 'NaN, NaN'],
    ['strict', 'equal', '0, -0'],
    ['strict', 'equal', '1, 2'],
    ['strict', 'equal', '\'a\', \'b\', \'the author said so\''],
    ['strict', 'equal', '\'x\'.repeat(60) + \'1\', \'x\'.repeat(60) + \'2\''],
    ['strict', 'equal', 'small, undefined'],
    ['strict', 'equal', '{ a: 1 }, { a: 1 }'],
    ['assert', 'equal', '1, \'1\''],
    ['assert', 'equal', '1, 2'],
    ['assert', 'equal', 'small, null, \'the author said so\''],
    ['assert', 'notEqual', '1, \'1\''],
    ['strict', 'notEqual', 'small, small'],
    ['strict', 'notEqual', '1, 1, \'the author said so\''],
    ['assert', 'notStrictEqual', '\'a\', \'a\''],
    ['assert', 'deepEqual', '{ a: 1, b: [1, 2] }, { a: 1, b: [1, 3] }'],
    ['strict', 'deepEqual', '{ a: 1, b: [1, 2] }, { a: 1, b: [1, 3] }'],
    ['strict', 'deepEqual', '{ a: 1, b: [1, 2] }, { a: 1, b: [1, 3] }, \'the author said so\''],
    ['strict', 'deepEqual', 'new Error(\'one\'), new Error(\'two\')'],
    ['assert', 'notDeepEqual', '{ a: 1 }, { a: 1 }'],
    ['strict', 'notDeepEqual', '{ a: 1 }, { a: 1 }'],
    ['strict', 'partialDeepStrictEqual', '{ a: 1 }, { a: 2 }'],
    ['strict', 'equal', '1, 2, OWN_ERROR'],
    ['strict', 'equal', '1, 2, GIVEN'],
    ['strict', 'equal', '1, 2, \'got %d of %s\', 3, \'x\''],
    ['strict', 'equal', '1, 2, told(() => \'said by a function\')'],
    ['strict', 'equal', '1, 2, told(() => { throw OWN_ERROR })'],
    ['strict', 'equal', '1, 1, told(() => \'said by a function\')'],
    ['{ deepStrictEqual }', 'deepStrictEqual', '[1], [2]'],
    ['required', 'deepStrictEqual', '[1], [2]'],
  ]

  // The calls a release of Node can refuse, and one over a value whose getter fails an assertion of its own. The error of each can be one the bound's own run doesn't
  // make.
  const MISUSED: typeof SMALL = [
    ['strict', 'equal', '1, 2, OWN_ERROR, 3'],
    ['strict', 'equal', '1, 2, undefined'],
    ['strict', 'equal', '1, 2, 5'],
    ['strict', 'equal', '1'],
    ['strict', 'equal', ''],
    ['assert', 'deepEqual', '{ get a() { return inner() } }, { a: 2 }, \'the author said so\''],
  ]

  const lineFor = ([target, member, given]: typeof SMALL[number]): string => {
    return `attempt(${JSON.stringify(`${target}.${member}(${given})`)}, '${member}', [${given}], ${target})`
  }

  const LINES = [
    'import { createRequire } from \'node:module\'',
    'import { deepStrictEqual } from \'node:assert\'',
    'const required = createRequire(import.meta.url)(\'node:assert\')',
    'const small = { a: 1, b: { c: [1, 2, 3] } }',
    'const inner = () => { assert.fail(\'inner\') }',

    // An assertion error of the author's own, under the very operator Node gives the errors of the member it is handed to.
    'const GIVEN = new assert.AssertionError({ operator: \'strictEqual\' })',

    // More frames than any of these stacks has, so each is read to its foot.
    'Error.stackTraceLimit = 50',
    ...SMALL.map(lineFor),
    ...MISUSED.map(lineFor),
    'for (const frames of [0, 1]) { Error.stackTraceLimit = frames; attempt(\'at \' + frames + \' frames\', \'equal\', [1, 2], strict) }',

    // The functions themselves: which of them are the same one, and what each is called and takes.
    'const same = [strict.equal === assert.strictEqual, assert.equal === assert.strictEqual, strict.strict === strict, required === assert]',
    'const shapes = [assert, strict].map(target => Object.entries(target).map(([name, member]) => [name, member.name, member.length]))',
    'trials.push({ calls: [], message: JSON.stringify({ same, shapes }), name: \'the functions themselves\', reads: 0, risen: 0 })',
  ]

  // Whether an error was made inside the call and is no assertion error of the member's own, as a refusal of Node's is, and the failure of an assertion a getter makes.
  const isMadeInside = ({ isOwnError, kind, operator }: Trial): boolean => {
    return (kind !== undefined) && !isOwnError && ((kind !== 'AssertionError') || (operator === 'fail'))
  }

  for (const color of ['0', '1'] as const) {
    const state = color === '1'
      ? 'on'
      : 'off'

    it(`reads exactly as Node alone has it with color ${state}, its stack and its printed form included`, async () => {
      const { alone, bounded } = await runBoth(async preloaded => runTrials({ color, lines: LINES, preloaded }))
      const unframed = (text: string): string => text.split('\n').filter(line => !line.includes('/assertBound.js:')).join('\n')

      equal(alone.length, SMALL.length + MISUSED.length + 3)
      equal(bounded.length, alone.length)

      // An error made inside the call holds the bound's frames as it holds the call's others, and Node alone shows which calls end in one. No other holds any, which the
      // comparison with Node alone reads.
      assertAlike({
        alone,
        bounded: bounded.map((trial, at) => {
          if (!isMadeInside(alone[at])) {
            return trial
          }

          const { name, printed = '', stack = '' } = trial
          const added = stack.split('\n').length - unframed(stack).split('\n').length

          ok((added === 1) || (added === 2), `${name} must have a frame of the bound's in its stack, or two, and has ${added}`)

          return {
            ...trial,
            printed: unframed(printed),
            stack: unframed(stack),
          }
        }),
      })
    })
  }

  it('reads a getter as often as Node does when it passes, and when an author\'s text is all there is to show', async () => {
    const lines = [
      'attempt(\'a pass\', \'deepStrictEqual\', [watched(() => 1), { field: 1 }])',
      'attempt(\'a text\', \'deepEqual\', [watched(() => 1), { field: 2 }, \'the author said so\'])',
      'attempt(\'an error\', \'deepStrictEqual\', [watched(() => 1), { field: 2 }, OWN_ERROR])',
    ]
    const { alone, bounded } = await runBoth(async preloaded => runTrials({ lines, preloaded }))

    deepEqual(alone.map(({ code }) => code), [undefined, 'ERR_ASSERTION', undefined])
    assertAlike({ alone, bounded })
  })

  it('lets out what a getter throws inside the comparison, with the getter read as often as Node reads it', async () => {
    const members = [
      'deepStrictEqual',
      'partialDeepStrictEqual',
      'deepEqual',
      'notDeepEqual',
      'notDeepStrictEqual',
    ]
    const lines = members.flatMap(member => [
      `attempt('${member}', '${member}', [watched(() => { throw OWN_ERROR }), { field: 1 }])`,
      `attempt('${member} with a message', '${member}', [watched(() => { throw OWN_ERROR }), { field: 1 }, 'the author said so'])`,
    ])
    const { alone, bounded } = await runBoth(async preloaded => runTrials({ lines, preloaded }))
    const read = (trials: readonly Trial[]): unknown[] => trials.map(({ isOwnError, name, reads }) => ({ isOwnError, name, reads }))

    equal(alone.length, lines.length)
    ok(alone.every(({ isOwnError }) => isOwnError), 'the getter\'s own error must reach the caller through Node alone')
    deepEqual(read(bounded), read(alone))
  })

  it('hands Node the object it was called on', async () => {
    const lines = [
      'const calledOn = (instance, member) => ({ [member]: (...given) => { assert[member].call(instance, ...given) } })',
      'attempt(\'a full diff\', \'strictEqual\', [keyed(60), keyed(60)], calledOn(new assert.Assert({ diff: \'full\' }), \'strictEqual\'))',

      // This one passes on the instance alone, so it is the call that learns whether an assertion failed that has to be made on it.
      'attempt(\'a prototype skipped\', \'deepStrictEqual\', [new (class Kept {})(), {}], calledOn(new assert.Assert({ skipPrototype: true }), \'deepStrictEqual\'))',
    ]
    const { alone, bounded } = await runBoth(async preloaded => runTrials({ lines, preloaded }))

    // Not every release's instance takes the option that skips a prototype, and one without it fails the comparison. An instance is asked straight.
    const lenient: AssertStrict = new Assert({ skipPrototype: true })
    let skipped: string | undefined

    try {
      lenient.deepStrictEqual(new (class Kept {})(), {})
    } catch {
      skipped = 'ERR_ASSERTION'
    }

    deepEqual(alone.map(({ code }) => code), ['ERR_ASSERTION', skipped])
    equal(alone[0].diff, 'full')
    assertAlike({ alone, bounded })
  })

  it('that fails and then passes says so, with a message and without', async () => {
    const trials = await runFailures({
      lines: [
        'attempt(\'none\', \'deepStrictEqual\', [watched(read => read === 1 ? 1 : 2), { field: 2 }])',
        'attempt(\'text\', \'deepStrictEqual\', [watched(read => read === 1 ? 1 : 2), { field: 2 }, \'the light must be gone\'])',
      ],
      preloaded: BOUND,
    })

    deepEqual(trials.map(({ message }) => message), [
      PASSED_AGAIN,
      noted(PASSED_AGAIN, 'the light must be gone'),
    ])
  })

  // Lists the limits are read off: a hundred texts, the first with an ending of its own, and records that each hold their place under every name.
  const LISTS = [
    'const texts = (length, ending = \'\') => numbers(100).map(at => \'x\'.repeat(length) + (at ? \'\' : ending))',
    'const records = (length, ...names) => numbers(length).map(at => Object.fromEntries(names.map(name => [name, at])))',
  ]

  it('is Node\'s own up to each limit, and wherever the diff costs little however long the values are', async () => {
    const lines = [
      ...LISTS,
      'attempt(\'the most lines\', \'deepStrictEqual\', [numbers(24998), numbers(24998).with(12499, -1)])',
      'attempt(\'the most a diff may cost\', \'deepStrictEqual\', [numbers(1499), numbers(1499, 5000)])',
      'attempt(\'nearly the most characters\', \'deepStrictEqual\', [texts(4900), texts(4900, \'y\')])',
      'const bytes = new Uint8Array(1684)',
      'attempt(\'bytes spread out\', \'deepStrictEqual\', [bytes, bytes.map((_, at) => ((at < 1680) && ((at % 168) === 0)) ? 1 : 0)])',
      'attempt(\'an entry moved\', \'deepStrictEqual\', [numbers(20000), [...numbers(19999, 1), 0]])',
      'attempt(\'buffers a byte apart\', \'deepStrictEqual\', [Buffer.alloc(20000), Buffer.alloc(20000).fill(1, 10000, 10001)])',
      'attempt(\'lists alike\', \'strictEqual\', [numbers(20000), numbers(20000)])',

      // A name that sorts last leaves every record's last line without its comma.
      'const names = [...\'abcdefgh\']',
      'attempt(\'records short of a field\', \'deepStrictEqual\', [records(400, ...names), records(400, ...names, \'z\')])',
      'attempt(\'records short of a field, partially\', \'partialDeepStrictEqual\', [records(400, ...names), records(400, ...names, \'z\')])',
      'attempt(\'more records short of a field\', \'deepStrictEqual\', [records(700, \'a\', \'b\', \'c\'), records(700, \'a\', \'b\', \'c\', \'d\')])',
      'attempt(\'a member that never diffs\', \'deepEqual\', [numbers(1500), numbers(1500, 5000)])',
      'const long = numbers(30000)',
      'attempt(\'a member that prints one value\', \'notStrictEqual\', [long, long])',
      'attempt(\'another of them\', \'notDeepStrictEqual\', [long, [...long]])',

      // These hand over more pieces to be styled than a printing may have lines.
      'const many = records(4500, \'a\', \'b\', \'c\')',
      'attempt(\'many records a field apart\', \'deepStrictEqual\', [many, many.with(5, { a: 5, b: 9, c: 5 })])',
      'attempt(\'changes far in\', \'deepStrictEqual\', [numbers(20000), numbers(20000).with(10000, -1).with(10800, -1)])',
      'attempt(\'names in another order\', \'deepStrictEqual\', [keyed(3000), Object.fromEntries(Object.entries({ ...keyed(3000), k7: 8 }).reverse())])',

      // Every other entry differs until there are as many changes as lists of this length may have, so the search finds its way on the last step it is given.
      'attempt(\'the most steps\', \'deepStrictEqual\', [numbers(2197), numbers(2197).map(at => (((at % 2) === 1) && (at < 2046)) ? -at : at)])',

      // A proxy prints as what it stands for, and nothing of its handler shows.
      'attempt(\'a proxy over little\', \'deepStrictEqual\', [new Proxy({ a: 1 }, { large: keyed(60000) }), { a: 2 }])',
    ]

    assertAlike(await runBoth(async preloaded => runFailures({ lines, preloaded })))
  })

  it('ends one step past each limit', async () => {
    const trials = await runFailures({
      lines: [
        ...LISTS,
        'attempt(\'too many lines\', \'deepStrictEqual\', [numbers(24999), numbers(24999).with(12499, -1)])',
        'attempt(\'too much to diff\', \'deepStrictEqual\', [numbers(1500), numbers(1500, 5000)])',
        'attempt(\'too many characters\', \'deepStrictEqual\', [texts(5000), texts(5000, \'y\')])',
        'attempt(\'too many lines for a member that never diffs\', \'equal\', [numbers(49998), undefined])',
      ],
      preloaded: BOUND,
    })

    deepEqual(trials.map(({ message }) => message), [
      TOO_LARGE,
      TOO_LARGE,
      TOO_LARGE,
      TOO_LARGE,
    ])
  })
})

describe('long strings on a line each, in color', () => {
  it('that share nothing read as Node writes them without color, through each member and with each kind of message', async () => {
    const lines = withEveryMessage(DIFFED, '\'a\'.repeat(20000), \'b\'.repeat(20000)')
    const [alone, bounded] = await Promise.all([
      runFailures({ lines }),
      runFailures({ color: '1', lines, preloaded: BOUND }),
    ])
    const messages = DIFFED.flatMap(member => MESSAGES.map(({ isCalled = false, settled }) => ({ isCalled, member, settled })))

    /* The module settles a message as Node 26 does on every Node, and some releases read one otherwise: they take a function's source for its text, or leave a text
     * with more after it as it is. Whether the running one called the function, and whether its message opens with the settled text, tells which kinds it reads as the
     * module does.
     */
    const isReadAlike = messages.map(({ isCalled, settled = '' }, at) => {
      return (alone[at].calls.length === Number(isCalled)) && (alone[at].message?.startsWith(settled) ?? false)
    })

    equal(alone.length, lines.length)
    equal(bounded.length, lines.length)
    assertAlike({
      alone: alone.filter((_, at) => isReadAlike[at]),
      bounded: bounded.filter((_, at) => isReadAlike[at]),
    })

    // Every kind is held to the module's own reading, which is all that holds one the running Node reads otherwise: the settled text over the two strings, or where it
    // settles to none the very text Node writes over them with no message.
    for (const [at, { isCalled, member, settled }] of messages.entries()) {
      const trial = bounded[at]
      const { message: withoutOne = '' } = alone.find(({ name }) => name === `${member}, no message`) ?? {}
      const expected = settled === undefined
        ? withoutOne
        : settled + withoutOne.slice(withoutOne.indexOf('\n'))

      ok(trial.message === expected, `${trial.name} must show its message over the two strings, and has: ${trial.message?.slice(0, 500)}`)
      deepEqual({
        actual: trial.actual,
        calls: trial.calls,
        expected: trial.expected,
        generatedMessage: trial.generatedMessage,
        operator: trial.operator,
      }, {
        actual: 'given',
        calls: isCalled
          ? [true]
          : [],
        expected: 'given',
        generatedMessage: settled === undefined,
        operator: member,
      })
      assertStartsAtCaller(trial)
    }
  })

  it('that are nearly alike keep Node\'s own diff of them', async () => {
    const lines = [
      'attempt(\'a character apart\', \'strictEqual\', [\'a\'.repeat(20000), \'a\'.repeat(5000) + \'b\' + \'a\'.repeat(14999)])',
      'attempt(\'a hundred characters apart\', \'strictEqual\', [\'a\'.repeat(5000), (\'b\' + \'a\'.repeat(49)).repeat(100)])',
    ]
    const { alone, bounded } = await runBoth(async preloaded => runFailures({ color: '1', lines, preloaded }))

    ok(alone.every(({ message }) => message?.includes('\u001B[32m')), 'Node alone must tell of each in color')
    assertAlike({ alone, bounded })
  })
})

describe('putting the bound in place', () => {
  it('reaches every function a suite calls on the module, once, whichever copy of the bound does it and whatever stood mocked', async () => {
    const read = await runChild({
      lines: [
        'import * as whole from \'node:assert\'',
        'import { mock, test } from \'node:test\'',
        'import { strict as named, strictEqual } from \'node:assert\'',
        'import { createRequire } from \'node:module\'',
        'import strictDefault from \'node:assert/strict\'',
        `const { installAssertBound } = await import(${quoted('./assertBound.js')})`,

        // A second copy of the module, which a query has Node load beside the first.
        `const { installAssertBound: installCopy } = await import(${quoted('./assertBound.js?copy=1')})`,
        `const members = ${JSON.stringify(MEMBERS)}`,
        'const functions = () => [assert, strict].flatMap(target => members.map(member => target[member]))',
        'const shapes = () => JSON.stringify(functions().map(({ length, name }) => [length, name]))',
        'const isMarked = member => Symbol.for(\'homebridge-plugin-utils.assertBound\') in member',
        'const unbound = () => members.filter(member => [assert, strict].some(target => !isMarked(target[member])))',
        'const nodeShapes = shapes()',
        'const { deepEqual } = assert',
        'const mended = []',
        'const restored = []',

        // Some members stand mocked as the bound goes in, and the suite's restore puts Node's own functions back.
        'for (const member of [\'strictEqual\', \'deepEqual\']) { mock.method(assert, member) }',
        'installAssertBound()',
        'mock.reset()',
        'restored.push(unbound())',
        'installAssertBound()',
        'mended.push(unbound())',

        // A suite can also put one back by hand, with every other member bounded.
        'assert.deepEqual = deepEqual',
        'restored.push(unbound())',
        'installAssertBound()',
        'mended.push(unbound())',
        'const standing = functions()',
        'installAssertBound()',
        'installCopy()',
        'attempt(\'reads\', \'deepStrictEqual\', [watched(() => 1), { field: 2 }])',
        'const isBounded = (target) => {',
        '  attempt(\'route\', \'strictEqual\', [numbers(1500), numbers(1500, 5000)], target)',
        `  return trials.at(-1).message === ${JSON.stringify(TOO_LARGE)}`,
        '}',
        'test(\'the context\', (t) => {',
        '  record({',
        '    areShapesKept: shapes() === nodeShapes,',
        '    isUnchanged: functions().every((member, at) => member === standing[at]),',
        '    mended,',
        '    reads: trials[0].reads,',
        '    restored,',
        '    routes: {',
        '      context: isBounded(t.assert),',
        '      default: isBounded(assert),',
        '      named: isBounded({ strictEqual }),',
        '      required: isBounded(createRequire(import.meta.url)(\'node:assert\')),',
        '      strict: isBounded(named),',
        '      strictDefault: isBounded(strictDefault),',
        '      whole: isBounded({ strictEqual: whole.strictEqual }),',
        '    },',
        '    sameFunctions: [strict.equal === assert.strictEqual, strict.deepEqual === assert.deepStrictEqual, strict.strict === strict],',
        '  })',
        '})',
      ],
    })

    deepEqual(read, {
      areShapesKept: true,
      isUnchanged: true,
      mended: [[], []],
      // The comparison, the sizing, the comparison again and Node's own printing each read the getter once.
      reads: 4,
      restored: [
        ['deepEqual', 'strictEqual'],
        ['deepEqual'],
      ],
      routes: {
        context: true,
        default: true,
        named: false,
        required: true,
        strict: true,
        strictDefault: true,
        whole: false,
      },
      sameFunctions: [true, true, true],
    })
  })

  it('leaves the timers imported by name the platform\'s while a suite\'s mocks stand, and leaves the mocks standing', async () => {
    const read = await runChild({
      lines: [
        'import * as named from \'node:timers\'',
        'import * as namedPromises from \'node:timers/promises\'',
        'import { mock } from \'node:test\'',
        'import promises from \'node:timers/promises\'',
        'import timers from \'node:timers\'',
        `const { installAssertBound } = await import(${quoted('./assertBound.js')})`,
        'const apis = [\'setImmediate\', \'setInterval\', \'setTimeout\']',
        'const platform = [timers, promises].map(module => ({ ...module }))',
        'const arePlatform = (...modules) => modules.map((module, at) => apis.map(api => module[api] === platform[at][api]))',
        'mock.timers.enable({ apis })',
        'installAssertBound()',
        'const during = { imports: arePlatform(named, namedPromises), modules: arePlatform(timers, promises) }',
        'mock.timers.reset()',
        'record({ after: { imports: arePlatform(named, namedPromises), modules: arePlatform(timers, promises) }, during })',
      ],
    })
    const all = (isPlatform: boolean): boolean[][] => [
      [isPlatform, isPlatform, isPlatform],
      [isPlatform, isPlatform, isPlatform],
    ]

    deepEqual(read, {
      after: {
        imports: all(true),
        modules: all(true),
      },
      during: {
        imports: all(true),
        modules: all(false),
      },
    })
  })

  it('rests on Node calling the stylize it is handed, and ending the printing on what that throws, even where a suite has colors on by default', () => {
    const { colors } = inspect.defaultOptions
    const stop = new Error('stop')
    let calls = 0

    const stylize = (text: string): string => {
      calls++

      if (calls === 2) {
        throw stop
      }

      return text
    }

    inspect.defaultOptions.colors = true

    try {
      throws(() => inspect({ a: 1, b: 2, c: 3 }, { ...PRINTING_OPTIONS, stylize } as InspectOptions), error => error === stop)
    } finally {
      inspect.defaultOptions.colors = colors
    }

    equal(calls, 2)
  })

  // Each way around the bound that its opening comment names, as the line that takes it, over lists whose diff the bound refuses. A way through a check of a mock's calls
  // names that check, because not every release's test context has it.
  const AROUND: readonly { readonly check?: string, readonly line: string, readonly way: string }[] = [
    {
      line: 'attempt(\'taken\', \'deepStrictEqual\', values, { deepStrictEqual })',
      way: 'a function taken out of the module ahead of it',
    },
    {
      line: 'attempt(\'built\', \'build\', values, { build })',
      way: 'an error a suite builds itself',
    },
    {
      line: 'attempt(\'instance\', \'deepStrictEqual\', values, new assert.Assert())',
      way: 'an instance of Node\'s class',
    },
    {
      line: 'attempt(\'matched\', \'throws\', [() => { throw Object.assign(new Error(\'thrown\'), { value: values[0] }) }, { value: values[1] }])',
      way: 'an object to match that names the property holding the value',
    },
    {
      check: 'lastCalledWith',
      line: 'attempt(\'last\', \'lastCalledWith\', [mocked, values[1]], context)',
      way: 'the context\'s check of a mock\'s last call',
    },
    {
      check: 'nthCalledWith',
      line: 'attempt(\'nth\', \'nthCalledWith\', [mocked, 1, values[1]], context)',
      way: 'the context\'s check of one of a mock\'s calls',
    },
    {
      line: 'attempt(\'context\', \'deepStrictEqual\', values, context)',
      way: 'the test\'s context read ahead of it',
    },
  ]

  for (const { check, line, way } of AROUND) {
    it(`leaves alone ${way}`, { skip: (check !== undefined) && !CONTEXT_CHECKS.includes(check) }, async () => {
      const { alone, bounded } = await runBoth(async preloaded => await runChild({
        lines: [
          'import { mock, test } from \'node:test\'',
          'const { deepStrictEqual } = assert',
          'const values = [numbers(2000), numbers(2000, 5000)]',
          'const build = (actual, expected) => { throw new assert.AssertionError({ actual, expected, operator: \'deepStrictEqual\' }) }',
          'test(\'the way around it\', async ({ assert: context }) => {',
          `  await import(${JSON.stringify(preloaded)})`,
          '  const mocked = mock.fn()',
          '  mocked(values[0])',
          `  ${line}`,
          '  record({ isBounded: assert.deepStrictEqual !== deepStrictEqual, trials })',
          '})',
        ],
      }) as { readonly isBounded: boolean, readonly trials: readonly Trial[] })

      deepEqual([alone.isBounded, bounded.isBounded], [false, true], 'the bound must stand in the one process and not in the other')
      deepEqual(alone.trials.map(({ code }) => code), ['ERR_ASSERTION'], 'Node alone must fail it as an assertion')
      assertAlike({ alone: alone.trials, bounded: bounded.trials })
    })
  }
})
