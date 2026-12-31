import type { DebugEvent, DebugLineWriter, DebugName } from './debug.js'

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import process from 'node:process'
import { beforeEach, describe, it, mock } from 'node:test'
import { fileURLToPath } from 'node:url'
import { inspect, promisify } from 'node:util'

import { afterRow } from '../../test-utils/runner/afterRow.js'
import { titleValue } from '../../test-utils/runner/titleValue.js'
import { DEBUG_NAMES, inspectInline, readDebugSetting } from './debug.js'

// The repository's root, where the child process resolves the compiled suite.
const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

// A name the library writes nothing under, taken as one of its names: a DEBUG setting in the shell that runs the suite attaches no printer to it.
const SPEC_NAME = 'HAP-NodeJS:DebugSpec' as DebugName

// A camera event's sentence, carrying a percent sign alone and the marks a format string would read.
const SENTENCE = 'The synthetic tier ran at 100% of its peak, past the marks %s, %o and %%.'

// The time the child's clock starts at, and how far it moves on before each of the child's plain lines.
const START = Date.UTC(2001, 0, 1)
const STEPS = [
  0,
  999,
  1000,
  1499,
  90000,
  5400000,
  129600000,
]

// How far the clock moves on before the child's Tier event. The event is its name's first line, and its elapsed time stays zero only where each name keeps
// the time of its own last line.
const TIER_STEP = 1000

// The arguments that have the child read its standard error, a pipe, as a terminal. They run before the script's first import, because a printer settles on
// its colors as the load attaches it.
const TERMINAL = ['--import', 'data:text/javascript,process.stderr.isTTY=true']

/* The child's script. It holds the clock, imports the debug module, which attaches its printers as it loads, and loads a second copy of the module. It then
 * writes one plain line after each step of the clock. It attaches the printers itself only below those lines, which print through the printers the load
 * attached and no others. After that call it moves the clock on, publishes one event on the Tier channel and one on the MultiTier channel, and writes to
 * its standard output whether each channel has a subscriber and which names the process's registry holds.
 */
const SCRIPT = [
  'import { attachDebugPrinters, debugChannel, debugLines } from \'./dist-spec/lib/util/debug.js\'',
  `let now = ${START}`,
  'Date.now = () => now',
  'const second = await import(\'./dist-spec/lib/util/debug.js?second\')',
  'const debug = debugLines(\'HAP-NodeJS:Accessory\')',
  'const tier = debugChannel(\'HAP-NodeJS:Camera:Tier\')',
  'const multiTier = debugChannel(\'HAP-NodeJS:Camera:MultiTier\')',
  `for (const step of ${JSON.stringify(STEPS)}) {`,
  '  now += step',
  '  debug(\'[%s] A line at %o.\', \'100%\', { step })',
  '}',
  'attachDebugPrinters()',
  `now += ${TIER_STEP}`,
  `tier.publish({ kind: 'peak-passed', sentence: ${JSON.stringify(SENTENCE)} })`,
  'multiTier.publish({ kind: \'packet-sent\', sentence: \'The synthetic multi-tier session sent a packet.\' })',
  'process.stdout.write(JSON.stringify({',
  '  multiTier: multiTier.hasSubscribers,',
  '  plain: debug.enabled,',
  '  registry: [...globalThis[Symbol.for(\'HAP-NodeJS:Camera:DebugPrinters\')] ?? []],',
  '  secondCopy: second.debugLines !== debugLines,',
  '  tier: tier.hasSubscribers,',
  '}))',
].join('\n')

/* Runs the script in a child process of the Node line the suite runs on, under the arguments given beside its own, its environment built from nothing but
 * the path and the variables given. Neither the shell's own DEBUG nor its color settings reach it.
 */
async function run(variables: Record<string, string> = {}, nodeArguments: string[] = []): Promise<{ stderr: string, stdout: string }> {
  return await promisify(execFile)(process.execPath, [
    ...nodeArguments,
    '--input-type=module',
    '-e',
    SCRIPT,
  ], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, ...variables },
  })
}

// Every event published on the spec's name while the row runs, each as published.
function heard(): DebugEvent[] {
  const events: DebugEvent[] = []
  const hear = (message: unknown): void => {
    events.push(message as DebugEvent)
  }

  subscribe(SPEC_NAME, hear)
  afterRow(() => {
    unsubscribe(SPEC_NAME, hear)
  })

  return events
}

// How many copies of the module the rows have loaded, each under a query of its own, which has Node load the module again.
let copies = 0

// The spec's name's writer from a copy of the module loaded for the row, which read the `DEBUG_*` variables the row sets and none of the shell's.
async function freshLines(): Promise<DebugLineWriter> {
  copies++

  const { debugLines } = await import(`./debug.js?copy=${copies}`) as typeof import('./debug.js')

  return debugLines(SPEC_NAME)
}

// The sentence of one plain line written with the arguments given.
async function sentenceOf(...line: [unknown, ...unknown[]]): Promise<string> {
  const debug = await freshLines()
  const events = heard()

  debug(...line)

  return events[0].sentence
}

// Sets a variable of the environment, or takes it out where no value is given: a variable assigned undefined would hold that word.
function assignVariable(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name]
  } else {
    process.env[name] = value
  }
}

// Sets a variable of the environment, or takes it out, until the row has ended.
function setVariable(name: string, value: string | undefined): void {
  const before = process.env[name]

  assignVariable(name, value)
  afterRow(() => assignVariable(name, before))
}

beforeEach(() => {
  // The shell's own debug setting and options reach no row.
  for (const variable of Object.keys(process.env).filter(name => /^debug/i.test(name))) {
    setVariable(variable, undefined)
  }
})

describe('the names', () => {
  it('lists each debug name once, sorted', () => {
    assert.deepEqual(DEBUG_NAMES, [
      ...new Set(DEBUG_NAMES),
    ].sort())
  })
})

describe('readDebugSetting', () => {
  const NAME = 'HAP-NodeJS:Accessory'

  for (const { enabled, listed, setting } of [
    { enabled: false, listed: false, setting: undefined },
    { enabled: false, listed: false, setting: '' },
    { enabled: false, listed: false, setting: ' , ' },
    { enabled: true, listed: true, setting: NAME },
    { enabled: true, listed: false, setting: '*' },
    { enabled: true, listed: false, setting: 'HAP-NodeJS:*' },
    { enabled: true, listed: false, setting: 'HAP-NodeJS:Acc*ry' },
    { enabled: true, listed: false, setting: 'HAP-NodeJS:Accessory*' },
    { enabled: true, listed: false, setting: '*:*c*' },
    { enabled: false, listed: false, setting: 'HAP-NodeJS' },
    { enabled: false, listed: false, setting: 'HAP-NodeJS:Accessor' },
    { enabled: false, listed: false, setting: 'HAP-NodeJS:AccessoryInfo' },
    { enabled: false, listed: false, setting: 'Accessory' },
    { enabled: false, listed: false, setting: 'hap-nodejs:*' },
    { enabled: false, listed: false, setting: 'HAP.NodeJS:Accessory' },
    { enabled: false, listed: false, setting: 'HAP-NodeJS:.*' },
    { enabled: true, listed: true, setting: `other,${NAME}` },
    { enabled: true, listed: true, setting: `other ${NAME}` },
    { enabled: true, listed: true, setting: ` other ,\t${NAME}\n` },
    { enabled: false, listed: false, setting: `-${NAME}` },
    { enabled: false, listed: false, setting: `*,-${NAME}` },
    { enabled: false, listed: false, setting: `-${NAME},*` },
    { enabled: false, listed: false, setting: 'HAP-NodeJS:*,-HAP-NodeJS:Acc*' },
    { enabled: false, listed: true, setting: `${NAME},-${NAME}` },
    { enabled: true, listed: false, setting: 'HAP-NodeJS:*,-HAP-NodeJS:Advertiser' },
  ]) {
    it(`reads a name as on: ${titleValue(enabled)}, and as listed: ${titleValue(listed)}, under the setting ${titleValue(setting)}`, () => {
      const read = readDebugSetting({ DEBUG: setting })

      assert.deepEqual({
        enabled: read.enabled(NAME),
        listed: read.listed(NAME),
      }, { enabled, listed })
    })
  }

  it('reads each DEBUG_ variable as an option named in camel case, a word for on or off as a boolean, null as itself and any other value as a number', () => {
    assert.deepEqual(readDebugSetting({
      DEBUG: '*',
      DEBUG_BREAK_LENGTH: 'Infinity',
      DEBUG_COLORS: 'no',
      debug_compact: 'FALSE',
      DEBUG_DEPTH: 'null',
      DEBUG_HIDE_DATE: '1',
      DEBUG_MAX_ARRAY_LENGTH: 'many',
      DEBUG_MAX_STRING_LENGTH: '12',
      DEBUG_SHOW_HIDDEN: 'enabled',
      DEBUG_SHOW_PROXY: 'Yes',
      DEBUG_SORTED: 'off',
      DEBUGGER_DEPTH: '3',
      NODE_DEBUG_DEPTH: '4',
    }).options, {
      breakLength: Infinity,
      colors: false,
      compact: false,
      depth: null,
      hideDate: 1,
      maxArrayLength: Number.NaN,
      maxStringLength: 12,
      showHidden: true,
      showProxy: true,
      sorted: false,
    })
    assert.deepEqual(readDebugSetting({ DEBUG: '*' }).options, {})
  })
})

describe('inspectInline', () => {
  it('shows a value on one line without colors, under Node\'s own defaults where no options are given and under those given otherwise', () => {
    const value = {
      items: Array.from({ length: 30 }, (_entry, index) => index),
      one: {
        two: {
          three: { four: 4 },
        },
      },
    }

    assert.ok(inspect(value).includes('\n'))
    assert.equal(inspectInline(value), inspect(value).split('\n').map(line => line.trim()).join(' '))
    assert.ok(inspectInline(value).includes('three: [Object]'))
    assert.equal(inspectInline(value, { colors: true, depth: 0 }), '{ items: [Array], one: [Object] }')
  })
})

describe('debugLines', () => {
  it('publishes each line as one frozen event of the kind line, its sentence alone beside it, and is enabled exactly while its channel has a subscriber', async () => {
    const debug = await freshLines()
    const shown = mock.fn(() => 'the value')
    const value = { [inspect.custom]: shown }

    debug('A line with %o.', value)

    assert.equal(debug.enabled, false)
    assert.equal(shown.mock.callCount(), 0)

    const events: unknown[] = []
    const hear = (event: unknown): void => {
      events.push(event)
    }

    subscribe(SPEC_NAME, hear)
    debug('A line with %o.', value)

    const enabled = debug.enabled

    unsubscribe(SPEC_NAME, hear)
    debug('A line with %o.', value)

    assert.equal(enabled, true)
    assert.equal(debug.enabled, false)
    assert.equal(shown.mock.callCount(), 1)
    assert.deepEqual(events, [
      { kind: 'line', sentence: 'A line with the value.' },
    ])
    assert.equal(Object.isFrozen(events[0]), true)
  })

  it('writes a value as it stands at the call, whatever its caller changes after', async () => {
    const debug = await freshLines()
    const events = heard()
    const values = [1, 2, 3]

    debug('The values are %o.', values)
    values.reverse()

    assert.deepEqual(events.map(({ sentence }) => sentence), ['The values are [ 1, 2, 3 ].'])
  })

  // The values the letters below are given that are more than a word or a number.
  const failure = new Error('The synthetic call failed.')
  const stackless = Object.assign(new Error('No stack stands.'), { stack: '' })
  const entries = [
    { aid: 1 },
  ]
  const keyed = {
    key: ['b'],
  }
  const long = {
    list: Array.from({ length: 7 }).fill(1000000),
  }

  // Each row is its title, the sentence, and the line's arguments.
  const lines: [string, string, unknown, ...unknown[]][] = [
    ['a line with no letter', 'A line.', 'A line.'],
    [
      '%s',
      '[Name] true and undefined',
      '[%s] %s and %s',
      'Name',
      true,
      undefined,
    ],
    [
      '%s given an error',
      `It failed: ${failure.stack}`,
      'It failed: %s',
      failure,
    ],
    [
      '%d',
      '1 of 2.5, or NaN',
      '%d of %d, or %d',
      1,
      2.5,
      undefined,
    ],
    [
      '%j',
      'It holds {"key":["b"]}.',
      'It holds %j.',
      keyed,
    ],
    [
      '%o',
      'It holds [ { aid: 1 } ].',
      'It holds %o.',
      entries,
    ],
    [
      '%o beside other letters',
      'a [ { aid: 1 } ] 3 \'d\'',
      '%s %o %d %o',
      'a',
      entries,
      3,
      'd',
    ],
    ['%o with no value left', 'It holds undefined.', 'It holds %o.'],
    [
      '%O',
      `It holds ${inspect(long)}`,
      'It holds %O',
      long,
    ],
    [
      '%%',
      '40% of it',
      '%d%% of %s',
      40,
      'it',
    ],
    ['%% with no value', '40% of it', '40%% of it'],
    [
      'a percent sign no letter follows',
      '100% of it, 5% more',
      '100% of it, 5% %s',
      'more',
    ],
    [
      'one value more than its letters',
      '[Name] It failed:  a reason',
      '[%s] It failed: ',
      'Name',
      'a reason',
    ],
    [
      'several values more than its letters',
      'Session:  id \nPort:  80 { key: [ \'b\' ] }',
      'Session: ',
      'id',
      '\nPort: ',
      80,
      keyed,
    ],
    [
      'an error given first',
      `${failure.stack} and more`,
      failure,
      'and more',
    ],
    ['an error with no stack given first', 'No stack stands.', stackless],
    [
      'an object given first',
      '{ key: [ \'b\' ] } and more',
      keyed,
      'and more',
    ],
    ['a number given first', '42', 42],
  ]

  for (const [title, sentence, ...line] of lines) {
    it(`writes ${title}`, async () => {
      assert.equal(await sentenceOf(...line), sentence)
    })
  }

  it('shows its values under the options of the setting, without colors', async () => {
    setVariable('DEBUG_COLORS', '1')
    setVariable('DEBUG_DEPTH', '0')

    assert.equal(await sentenceOf('It holds %o, %O and', {
      a: { b: 1 },
    }, {
      c: { d: 2 },
    }, {
      e: { f: 3 },
    }), 'It holds { a: [Object] }, { c: [Object] } and { e: [Object] }')
  })
})

describe('attachDebugPrinters', () => {
  // The child's plain line after each step of its clock, by the step it names.
  const lineAt = (step: number): string => `[100%] A line at { step: ${step} }.`

  it('prints each event of a name the DEBUG setting turned on at the load once, its time, its name and its sentence with every percent sign as itself, '
    + 'holds that name in the process\'s registry, under the key a released copy reads, and subscribes to no other name, nor to any with no DEBUG '
    + 'setting', { timeout: 60000 }, async () => {
    const [on, hidden, off] = await Promise.all([
      run({ DEBUG: 'HAP-NodeJS:Accessory,HAP-NodeJS:Camera:Tier' }),
      run({ DEBUG: 'HAP-NodeJS:Acc*ry', DEBUG_HIDE_DATE: '1' }),
      run(),
    ])
    const times = [...STEPS, TIER_STEP].map((_step, index, steps) =>
      new Date(START + steps.slice(0, index + 1).reduce((sum, step) => sum + step, 0)).toISOString())

    assert.equal(on.stderr, [
      ...STEPS.map((step, index) => `${times[index]} HAP-NodeJS:Accessory ${lineAt(step)}\n`),
      `${times.at(-1)} HAP-NodeJS:Camera:Tier ${SENTENCE}\n`,
    ].join(''))
    assert.deepEqual(JSON.parse(on.stdout), {
      multiTier: false,
      plain: true,
      registry: ['HAP-NodeJS:Accessory', 'HAP-NodeJS:Camera:Tier'],
      secondCopy: true,
      tier: true,
    })
    assert.equal(hidden.stderr, STEPS.map(step => `HAP-NodeJS:Accessory ${lineAt(step)}\n`).join(''))
    assert.deepEqual(off, {
      stderr: '',
      stdout: JSON.stringify({
        multiTier: false,
        plain: false,
        registry: [],
        secondCopy: true,
        tier: false,
      }),
    })
  })

  // Each row is where a line takes colors, the child's variables beside DEBUG, and its arguments.
  for (const [where, variables, nodeArguments] of [
    [
      'where the setting asks for colors',
      { DEBUG_COLORS: 'yes' },
      [],
    ],
    [
      'on a terminal, where the setting says nothing of colors',
      {},
      TERMINAL,
    ],
  ] satisfies [string, Record<string, string>, string[]][]) {
    it('prints a name in its color with the time since that name\'s last line, in milliseconds below one second and in the longest unit it reaches above, '
      + `${where}`, { timeout: 60000 }, async () => {
      const { stderr } = await run({ DEBUG: 'HAP-NodeJS:Accessory,HAP-NodeJS:Camera:Tier', ...variables }, nodeArguments)

      assert.equal(stderr, [
        ...[
          '0ms',
          '999ms',
          '1s',
          '1s',
          '2m',
          '2h',
          '2d',
        ].map((elapsed, index) =>
          `  \u001B[31;1mHAP-NodeJS:Accessory \u001B[0m${lineAt(STEPS[index])} \u001B[31m+${elapsed}\u001B[0m\n`),
        `  \u001B[33;1mHAP-NodeJS:Camera:Tier \u001B[0m${SENTENCE} \u001B[33m+0ms\u001B[0m\n`,
      ].join(''))
    })
  }
})
