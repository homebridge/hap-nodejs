import type { CharacteristicValue, Nullable } from '../../types.js'
import type { Characteristic } from '../Characteristic.js'

/* The library's guards on single characteristics, which only the library sets. A guard answers the value its one characteristic stores for each value
 * the characteristic has cleaned up, which means a write it changes is an ordinary write of the value it answers. `Characteristic` lends the one install as it
 * loads, which gives a characteristic a clean-up step of its own, and every path that stores or answers a value a plugin supplies runs that step first:
 * `updateValue`, `setValue`, `sendEventNotification`, a read handler's answer, a plain read of the held value, a write response and `setProps`'
 * correction. Outside a guard stand `Characteristic.deserialize` and a direct assignment of `value`, which store a value as written: a plain read still
 * answers it through the step, and an accessory listing that asks no read handler answers it as stored. Outside it too stands a hub's own write, which
 * `validateClientSuppliedValue` cleans and no guard sees. A guard stands only on a value no hub writes.
 */

/**
 * A characteristic's guard: it takes a value the characteristic has cleaned up and answers the value stored in its place.
 */
export type ValueGuard = (value: Nullable<CharacteristicValue>) => Nullable<CharacteristicValue>

/**
 * The install `Characteristic` lends: it gives the one characteristic a clean-up step that runs the class's and answers the guard's value for its result,
 * and answers a disposable that takes that step away.
 */
export type GuardInstall = (characteristic: Characteristic, guard: ValueGuard) => Disposable

// The install the class lent as it loaded, and each guarded characteristic's guard, held weakly so a characteristic that is collected takes its entry
// with it.
let install: GuardInstall | undefined
const guards = new WeakMap<Characteristic, ValueGuard>()

/**
 * Takes the install `Characteristic` lends from its static block as the class loads.
 * @param lent - The install.
 */
export function lendGuardInstall(lent: GuardInstall): void {
  install = lent
}

/**
 * Sets a guard on one characteristic that holds none. The install is lent as the class loads, and a caller imports the class first, which is why it is always
 * lent here.
 * @param characteristic - The characteristic.
 * @param guard - The guard.
 * @returns A disposable that takes the guard away, the characteristic storing every value as written again.
 */
export function guardValues(characteristic: Characteristic, guard: ValueGuard): Disposable {
  const installed = install!(characteristic, guard)

  guards.set(characteristic, guard)

  return {
    [Symbol.dispose]: () => {
      guards.delete(characteristic)
      installed[Symbol.dispose]()
    },
  }
}

/**
 * Whether a characteristic stores a value as written: true for one with no guard, and for one with a guard, whether the guard answers the value as it is.
 * @param characteristic - The characteristic.
 * @param value - The value, as the characteristic would clean it up.
 * @returns Whether the value is stored as written.
 */
export function admitsValue(characteristic: Characteristic, value: Nullable<CharacteristicValue>): boolean {
  const guard = guards.get(characteristic)

  return (guard === undefined) || (guard(value) === value)
}
