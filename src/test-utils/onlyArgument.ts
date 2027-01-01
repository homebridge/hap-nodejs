import type { Mock } from 'node:test'

import assert from 'node:assert/strict'

import { callArguments } from './callArguments.js'

/**
 * Reads the one argument of a mock's one call, which a row then compares or searches. The mock's whole list of calls is compared first, and a mock never called,
 * called more than once, or handed no argument or more than one fails that comparison, whose error shows the calls.
 * @param m - The mock.
 * @returns The argument the one call was handed, which is undefined where the call was handed undefined.
 */
export function onlyArgument<F extends (...args: any[]) => unknown>(m: Mock<F>): Parameters<F>[0] {
  const calls = callArguments(m)
  const argument = calls[0]?.[0]

  assert.deepEqual(calls, [
    [argument],
  ])

  return argument
}
