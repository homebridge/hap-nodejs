/* A bound on what a failing `node:assert` costs, a copy of homebridge-plugin-utils' module kept one behavior with it. The suite's setup puts it in place in the process
 * of every test file.
 *
 * A failing comparison prints its values whole, then searches for the shortest way from one printout to the other. Over an accessory, a controller, or anything that
 * holds one, that can take gigabytes and outlast every test timeout...the run hangs and nobody learns what failed. With the bound in place, the same failure arrives in
 * milliseconds as an `AssertionError` with the assertion's own message and, for values that aren't strings, a note that they are too large to print. A value that throws
 * while it is printed gets a note that it could not be printed, and that error carries no value. Otherwise the values are on the error, as `actual` and `expected`.
 * Every other assertion is the one Node makes.
 *
 * It stays for the life of the process. A later install puts it back on a function that a spec had mocked as the first one ran and has restored since, and changes
 * nothing else.
 *
 * What counts as too large is what the failure would cost, rather than how big the values are. Long lists a few entries apart still get Node's own diff.
 *
 * Long strings that differ are bounded as well. At a color terminal, Node compares one-line strings character by character, and that search costs as much as the one
 * over lines. The error shows the strings one above the other, as Node does without color. Strings of many lines get the note.
 *
 * A failing comparison of smaller values runs twice, once to learn that it failed and once for Node to print it, and the values are printed in between to see what they
 * cost. A getter on a value answers each time, and one that throws as the comparison runs again ends the assertion with its own error. A comparison that passes runs
 * once.
 *
 * What it doesn't reach. Each of these fails as Node has it, however large the values are:
 *
 *   - A function imported by name, as `import { strictEqual } from 'node:assert'`, or read off `import * as assert`. Import `assert` as the default.
 *   - A function taken out of `node:assert` ahead of the install, such as `const { strictEqual } = assert`.
 *   - `t.assert`, in a process where a test read it ahead of the install. Node copies the functions the first time it is read.
 *   - An instance of Node's `Assert` class.
 *   - An `AssertionError` a spec builds itself.
 *   - `t.assert.lastCalledWith` and `t.assert.nthCalledWith`, over a mock that was handed a large value.
 *   - `assert.throws` and `assert.rejects` with an object to match that names the property holding the large value. Match on the message instead.
 */
import type { InspectOptions } from 'node:util'

import assert from 'node:assert'
import { format, inspect } from 'node:util'

// A member of `node:assert` as the bound calls it: the values it compares, and after them whatever the author gave for a message.
type AssertMember = (this: unknown, ...given: unknown[]) => void

// Why the values of a failed comparison are not left to Node to print, as the short error thrown in its place says it.
interface Refusal {
  // Whether the error carries the values. A reporter prints what an error carries, so a value that throws as it is printed would throw again inside the reporter.
  readonly carriesValues: boolean
  // The error's text, for the author's message or for none.
  readonly say: (message: string | undefined) => string
}

/* The most a diff may cost: the lines the printouts differ by, times all of their lines together. Node's search keeps a few bytes for each, so a diff within this stays
 * under a hundred megabytes. It is a limit on the diff and not on the values, because a long list one entry away from another costs next to nothing to diff.
 */
const DIFF_PRODUCT_MAX = 9000000

// The most a comparison's printouts may come to together, in characters. It stops what a limit on lines can't: a value nested very deeply, whose every line is indented
// further than the last, and a list of long strings.
const PRINTED_CHARACTERS_MAX = 1000000

// The most a comparison's printouts may come to together, in lines. A byte array prints a line for each byte, and this is room for two of twenty thousand bytes.
const PRINTED_LINES_MAX = 50000

// The most pieces of a printing that may go through `stylize`. An ordinary line hands over its name and its value, so a printing within the lines above is within this.
const STYLED_PIECES_MAX = 2 * PRINTED_LINES_MAX

/**
 * The options the bound prints a value with to size it: those `node:assert` prints with, but for `colors` and `maxArrayLength`, which are the bound's own.
 *
 * `colors` is off because Node sets aside the `stylize` it is handed wherever color is on, which a suite can make the default for every inspection, and the count that
 * stops a printing is kept in there. `maxArrayLength` is a third of the most characters a printing may come to, because an `ArrayBuffer` prints its bytes on one line,
 * each as a pair of digits and a space. It is a whole number because Node throws over any other.
 *
 * It is exported for the bound's spec, which asks Node for the one thing the bound needs of it: that a `stylize` handed over beside these is called, and that its throw
 * ends the printing.
 */
export const PRINTING_OPTIONS: Readonly<InspectOptions> = Object.freeze({
  colors: false,
  compact: false,
  customInspect: false,
  depth: 1000,
  getters: true,
  maxArrayLength: Math.ceil(PRINTED_CHARACTERS_MAX / 3),
  showHidden: false,
  showProxy: false,
  sorted: true,
})

// The mark a bounded member carries. It is a registered symbol, so another copy of the bound in the process reads it as well and leaves the member as it is.
const BOUNDED = Symbol.for('homebridge-plugin-utils.assertBound')

// The members that print a value when they fail.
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
]

// The members whose failure Node diffs, each with the sentence Node opens the message with where the author gave none.
const DIFF_HEADINGS: ReadonlyMap<string, string> = new Map([
  ['deepStrictEqual', 'Expected values to be strictly deep-equal:'],
  ['partialDeepStrictEqual', 'Expected values to be partially and strictly deep-equal:'],
  ['strictEqual', 'Expected values to be strictly equal:'],
])

// The members that print the first of their values and never the second.
const FIRST_VALUE_ONLY: ReadonlySet<string> = new Set(['notDeepStrictEqual', 'notStrictEqual'])

// The members whose errors carry an operator other than the member's own name.
const OPERATORS: ReadonlyMap<string, string> = new Map([
  ['equal', '=='],
  ['notEqual', '!='],
])

// What a failed comparison throws in place of an error that prints its values. Node throws an `Error` given for a message as it is, so this one coming back is how the
// bound learns of a failure before anything is spent on it. The count that stops a printing throws it too.
const FAILED = new Error('The assertion failed.')

// The function that stands in front of each member, by the member. It is kept for the life of the process, so a member that goes by a second name is one function under
// each, and one a suite mocked and then restored gets the function it had.
const wrappers = new Map<AssertMember, AssertMember>()

// A refusal in a sentence, which follows the author's message in parentheses and stands alone where there is none.
function noted(note: string): Refusal {
  return {
    carriesValues: true,
    say: (message): string => (message === undefined)
      ? note
      : `${message} (${note})`,
  }
}

const PASSED_AGAIN = noted('The assertion failed once, then passed when it ran again to print its values. A value answers differently each time it is read.')
const TOO_LARGE = noted('The compared values are too large to print.')
const UNPRINTABLE: Refusal = {
  ...noted('The compared values could not be printed.'),
  carriesValues: false,
}

/* Print values one after another as the assertion would, and answer their printouts, or why there are none.
 *
 * Node hands the names and the primitives it prints to `stylize`, so a count kept there sees a printing go by and ends it from inside, where a finished text comes too
 * late to stop. The counts run on from one value to the next and only rise. A printing that was stopped therefore cannot go on, even where Node catches the throw, as it
 * does around what a getter answers, because the next piece throws again. That is also how the bound knows its own stop: by the counts, and never by what was thrown,
 * because Node throws an error of its own in place of any other out of a module namespace. Every throw besides is the value's, from a getter of its own or from nesting
 * deeper than the stack holds.
 *
 * The counts do not see what Node prints without `stylize`: an empty object or array, an instance whose fields are all private, an `Error` with no fields of its own, and
 * an `ArrayBuffer`'s bytes. A value made of very many of those is printed whole, as Node alone would print it, and only then is it sized, off the finished text.
 */
function printWithin(values: readonly unknown[]): string[] | Refusal {
  let characters = 0
  let pieces = 0

  const isPastCap = (): boolean => (characters > PRINTED_CHARACTERS_MAX) || (pieces > STYLED_PIECES_MAX)

  const stylize = (text: string): string => {
    characters += text.length
    pieces++

    if (isPastCap()) {
      throw FAILED
    }

    return text
  }

  const printed: string[] = []
  let length = 0
  let lines = 0

  for (const value of values) {
    let text: string

    try {
      // Node takes `stylize` among the options and its type leaves it out.
      text = inspect(value, { ...PRINTING_OPTIONS, stylize } as InspectOptions)
    } catch {
      return isPastCap()
        ? TOO_LARGE
        : UNPRINTABLE
    }

    length += text.length
    lines += countLines(text)

    if ((length > PRINTED_CHARACTERS_MAX) || (lines > PRINTED_LINES_MAX)) {
      return TOO_LARGE
    }

    printed.push(text)
  }

  return printed
}

// Count the lines of a text where it stands. Cutting it into lines first would cost a printing that is about to be refused as much again.
function countLines(text: string): number {
  let lines = 1

  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) {
    lines++
  }

  return lines
}

/* Whether Node's diff of a comparison's printouts is within the product. Each is given as its lines, or as itself where it is a string on one line, which Node reads by
 * character.
 *
 * What they share at their start and end costs the search nothing, so what is left is the most they can differ by, and often settles it. Changes that are spread out
 * leave nearly everything between them, though, and there the search itself is run to count what differs.
 */
function diffFits(actual: string | readonly string[], expected: string | readonly string[]): boolean {
  const both = actual.length + expected.length
  const most = Math.floor(DIFF_PRODUCT_MAX / both)
  const shorter = Math.min(actual.length, expected.length)
  let end = 0
  let start = 0

  while ((start < shorter) && (actual[start] === expected[start])) {
    start++
  }

  while ((end < (shorter - start)) && (actual[actual.length - 1 - end] === expected[expected.length - 1 - end])) {
    end++
  }

  return ((both - (2 * (start + end))) <= most)
    || differsWithin(actual.slice(start, actual.length - end), expected.slice(start, expected.length - end), most)
}

/* Whether the shortest way from one printout to the other drops and adds `most` entries or fewer.
 *
 * This is the search Node runs. Each step drops or adds one entry more, and a row holds how far into the first printout every diagonal has reached by then, a diagonal
 * being the ways that have dropped so many more than they added. Node keeps a copy of the row for each step, to walk its way back and print it, which is where the memory
 * goes. Only the count is wanted here, so one row serves the whole search, and the search ends at `most`.
 */
function differsWithin(actual: string | readonly string[], expected: string | readonly string[], most: number): boolean {
  // A diagonal can be as far as `most` from the middle one, on each side of it, and reads the diagonals next to its own.
  const middle = most + 1
  const reached = new Int32Array((2 * most) + 3)

  for (let step = 0; step <= most; step++) {
    for (let diagonal = -step; diagonal <= step; diagonal += 2) {
      const at = middle + diagonal
      const above = reached[at + 1] ?? 0
      const below = reached[at - 1] ?? 0
      let x = ((diagonal === -step) || ((diagonal !== step) && (below < above)))
        ? above
        : (below + 1)

      while ((x < actual.length) && ((x - diagonal) < expected.length) && (actual[x] === expected[x - diagonal])) {
        x++
      }

      reached[at] = x

      if ((x >= actual.length) && ((x - diagonal) >= expected.length)) {
        return true
      }
    }
  }

  return false
}

// Cut a printout into the lines Node compares. Where the first value is an object, Node takes a line as equal to the same line with a comma after it, so that the last
// entry of a list matches one with more behind it, and one comma comes off each line here, ahead of the comparing.
function comparedLines(printed: string, isObject: boolean): string[] {
  const lines = printed.split('\n')

  return isObject
    ? lines.map(line => line.endsWith(',')
        ? line.slice(0, -1)
        : line)
    : lines
}

/* Judge the values of a comparison that failed: why Node is not left to print them, or undefined where it can afford to.
 *
 * Every member is held to what its values come to in print. The members Node diffs are held to what the diff would cost as well.
 */
function judge({ actual, expected, name }: { readonly actual: unknown, readonly expected: unknown, readonly name: string }): Refusal | undefined {
  const printed = printWithin(FIRST_VALUE_ONLY.has(name)
    ? [actual]
    : [actual, expected])

  if (!Array.isArray(printed)) {
    return printed
  }

  const heading = DIFF_HEADINGS.get(name)
  const [printedActual = '', printedExpected = ''] = printed

  // Printouts that are the same are never diffed, whichever the member.
  if ((heading === undefined) || (printedActual === printedExpected)) {
    return undefined
  }

  if (printedActual.includes('\n') || printedExpected.includes('\n')) {
    const isObject = (typeof actual === 'object') && (actual !== null)

    return diffFits(comparedLines(printedActual, isObject), comparedLines(printedExpected, isObject))
      ? undefined
      : TOO_LARGE
  }

  // On one line each, only strings can cost anything: Node diffs them by character, and in color alone. Whether color is on is not asked, because the refusal below is
  // the very text Node writes without it.
  if ((typeof actual !== 'string') || (typeof expected !== 'string') || diffFits(printedActual, printedExpected)) {
    return undefined
  }

  return {
    carriesValues: true,
    say: (message): string => `${message ?? heading}\n+ actual - expected\n\n+ ${printedActual}\n- ${printedExpected}\n`,
  }
}

// Settle the author's message for the short error: text, formatted where more follows it, or what a function answers when it answers text. Anything else is no message, a
// function that throws and an empty text among them. A function is handed the values that were compared, as Node hands them to it.
function settleMessage(message: readonly unknown[], values: readonly unknown[]): string | undefined {
  const [given] = message
  let text = given

  if ((typeof given === 'string') && (message.length > 1)) {
    text = format(...message)
  } else if ((typeof given === 'function') && (message.length === 1)) {
    try {
      text = (given as (...values: unknown[]) => unknown)(...values)
    } catch {
      return undefined
    }
  }

  return ((typeof text === 'string') && (text !== ''))
    ? text
    : undefined
}

/* Make the function that stands in front of a member of `node:assert`.
 *
 * It hands the original the values with one shared `Error` for a message. The original returns, and the assertion has passed at the cost of one more call, or it throws
 * that `Error` having printed nothing, and only then are the values sized. Where Node can afford them the original runs again with the author's own arguments, so the
 * error is Node's in every part. Where it can't, the short error is thrown instead.
 */
function wrap(original: AssertMember): AssertMember {
  const { length, name } = original
  const isDiffed = DIFF_HEADINGS.has(name)
  const operator = OPERATORS.get(name) ?? name

  // Start the stack of an error the original made at the assertion's caller, where the original could only start it at the bound's own frame. Any other error is answered
  // as it is, one the author gave for a message among them. The name carries the code while the stack is captured and first read, because that reading fixes its heading.
  const fromCaller = (error: unknown, given: unknown): unknown => {
    if ((error instanceof assert.AssertionError) && (error !== given) && (error.operator === operator)) {
      const { name: ownName } = error

      error.name = 'AssertionError [ERR_ASSERTION]'
      Error.captureStackTrace(error, bounded)
      Reflect.get(error, 'stack')
      error.name = ownName
    }

    return error
  }

  // Throw what a failed comparison ends in.
  const fail = function (this: unknown, actual: unknown, expected: unknown, message: readonly unknown[]): never {
    const [given] = message
    let refusal = judge({ actual, expected, name })

    if (!refusal) {
      try {
        original.call(this, actual, expected, ...message)
      } catch (error) {
        throw fromCaller(error, given)
      }

      refusal = PASSED_AGAIN
    } else if ((message.length > 0) && (typeof given !== 'string') && ((typeof given !== 'function') || (message.length > 1))) {
      // Some releases of Node refuse a message of this kind with an error of their own, and others take it and print the values under it. Small values that fail the same
      // way have Node show which it does. A refusal goes out as it is, and where Node takes the message, the short error below is thrown as it is without one.
      try {
        original.call(this, 0, name.startsWith('not')
          ? 0
          : 1, ...message)
      } catch (error) {
        if (!(error instanceof assert.AssertionError)) {
          throw error
        }
      }
    }

    // A member Node never diffs shows no value beside a message of the author's, so that message needs no note on them.
    const settled = settleMessage(message, [actual, expected])
    const text = ((settled !== undefined) && !isDiffed)
      ? settled
      : refusal.say(settled)

    // The operator is set once the error is built. Under one that Node diffs, its constructor adds a diff to any message it is given, here of values it was never handed.
    const error = new assert.AssertionError({ message: text, stackStartFn: bounded })

    throw Object.assign(error, {
      ...(refusal.carriesValues
        ? { actual, expected }
        : {}),
      generatedMessage: settled === undefined,
      operator,
    })
  }

  // Nearly every assertion passes, so this keeps to what a passing one needs: the values as parameters, a list for the message alone, and the original called directly.
  function bounded(this: unknown, actual?: unknown, expected?: unknown, ...message: unknown[]): void {
    // Node refuses a call with a value missing, and it reads that off the number of arguments, so the original is called with as many as came.
    if (arguments.length < 2) {
      original.call(this, ...[actual].slice(0, arguments.length))

      return
    }

    // Node throws an `Error` given for a message as it is, and a member it never diffs prints a text and nothing else, so there is no value to bound.
    if ((message[0] instanceof Error) || (!isDiffed && (typeof message[0] === 'string'))) {
      try {
        original.call(this, actual, expected, ...message)
      } catch (error) {
        throw fromCaller(error, message[0])
      }

      return
    }

    try {
      original.call(this, actual, expected, FAILED)

      return
    } catch (error) {
      // An error from inside the comparison, such as one a getter of a value's throws, goes on as it is.
      if (error !== FAILED) {
        throw error
      }
    }

    fail.call(this, actual, expected, message)
  }

  return Object.defineProperties(bounded, {
    [BOUNDED]: { value: true },
    length: { configurable: true, value: length },
    name: { configurable: true, value: name },
  })
}

/**
 * Put the bound in front of every member of `node:assert`, and of its strict form, that prints a value when it fails.
 *
 * Each member is asked for the bound's mark and left alone where it carries it, whichever copy of the bound put it there, so this is safe to call more than once. A
 * member mocked during one call and restored since is bounded by the next.
 *
 * Only the functions on the module's own objects are set, and an import by name keeps Node's. Node refreshes what those imports answer for every built-in module at
 * once, which would leave whatever a suite has mocked at that moment standing in them for the life of the process.
 */
export function installAssertBound(): void {
  for (const target of [assert, assert.strict]) {
    for (const member of MEMBERS) {
      const original = Reflect.get(target, member) as AssertMember

      if (BOUNDED in original) {
        continue
      }

      const wrapper = wrappers.get(original) ?? wrap(original)

      wrappers.set(original, wrapper)
      Reflect.set(target, member, wrapper)
    }
  }
}
