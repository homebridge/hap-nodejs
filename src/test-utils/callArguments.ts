import type { Mock, MockFunctionCall } from 'node:test'

/**
 * Reads a mock's calls as a list of argument lists, which a row compares whole or takes apart, where the mock itself keeps each call as a record of what it was
 * handed, what it answered and more. The list is a copy as it stands at the read, and a later call is in the next read alone.
 * @param m - The mock.
 * @returns The arguments of each call, in the order the calls returned, which is the order they were made unless one was made inside another, and an empty
 * list for a mock never called.
 */
export function callArguments<F extends (...args: any[]) => unknown>(m: Mock<F>): MockFunctionCall<F>['arguments'][] {
  return m.mock.calls.map(call => call.arguments)
}
