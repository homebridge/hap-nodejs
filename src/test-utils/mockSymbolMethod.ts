// The mock of a method an object names by a symbol, as a class names its disposal, in a module of its own.
import type { Mock } from 'node:test'

import { mock } from 'node:test'

import { afterRow } from './runner/afterRow.js'

/**
 * Mocks a method an object names by a symbol until the row ends, each call passed on to the method unless the row scripts the mock. Node's own `mock.method` takes
 * such a method and cannot give it back: its restore leaves the mock on the object with nothing behind it, and the next call throws.
 * @param object - The object that holds the method itself, as a class's prototype holds each method of the class.
 * @param name - The symbol that names the method.
 * @returns The mock, which stands in the method's place until the row ends.
 */
export function mockSymbolMethod<Name extends symbol, Method extends (...args: any[]) => unknown>(object: Record<Name, Method>, name: Name): Mock<Method> {
  const method = object[name]
  const standIn = mock.fn(method)

  object[name] = standIn
  afterRow(() => {
    object[name] = method
  })

  return standIn
}
