/* Stands in for the library's debug module in the spec the table of replacements names it for. The module reads the debug setting of the environment once, as it
 * loads, and each row there gives a setting of its own to a loader of werift made for the row. Whether a name is on or listed is answered here by the copy of the
 * module loaded last, which read that row's setting. Every other export is the module's own.
 */
import * as debug from '../../lib/util/debug.js'

export * from '../../lib/util/debug.js'

// The copy whose setting answers, the module itself until a row has the setting read again.
let latest: typeof debug = debug

// How many copies of the module the rows have loaded, each under a query of its own, which has Node load the module again.
let copies = 0

/**
 * Has the debug setting read again, from the environment as it stands at the call.
 */
export async function readSettingAgain(): Promise<void> {
  copies++
  latest = await import(`../../lib/util/debug.js?copy=${copies}`) as typeof debug
}

export function debugNameEnabled(name: string): boolean {
  return latest.debugNameEnabled(name)
}

export function debugNameListed(name: string): boolean {
  return latest.debugNameListed(name)
}
