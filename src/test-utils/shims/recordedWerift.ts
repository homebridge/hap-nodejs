/* Stands in for werift in the one copy of the engine's loader the table of replacements names, and has the loader's import settle with what a row hands over in
 * werift's place. The row records each member the loader reads, which takes a proxy, and a module's own namespace cannot be one. `import()` settles with the
 * namespace as any promise settles with a value, though: a value with a function named `then` is asked for another through it, and this one answers the row's.
 */
import type * as werift from 'werift'

let handed: typeof werift | undefined

/**
 * Sets what the loader's import of werift settles with.
 * @param module - What stands in werift's place.
 */
export function handOver(module: typeof werift): void {
  handed = module
}

// The name is the language's: removing it hands the loader this module's own namespace, which records nothing.
export function then(settle: (module: typeof werift | undefined) => void): void {
  settle(handed)
}
