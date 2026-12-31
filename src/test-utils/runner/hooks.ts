/* The first module the process of each test file loads, named by the `test` script's first `--import`. It registers the hook every later import is resolved
 * through, which is why it imports nothing that reaches the library: a module that loads before the hook stands takes the real libraries it names.
 */
import { realpathSync } from 'node:fs'
import { registerHooks } from 'node:module'
import process from 'node:process'

import { replacementFor, standInsFor } from './replacements.js'

// The test file this process runs, by its real path, because Node resolves every module to its real path and a test file can be named through a symbolic link.
// A process that runs no file, a child started with `-e` for one, has no spec.
const spec = process.argv[1] === undefined
  ? undefined
  : realpathSync(process.argv[1])

const standIns = standInsFor(spec)

registerHooks({
  resolve: (specifier, context, nextResolve) => {
    const importer = context.parentURL
    const replacement = replacementFor({ importer, spec, specifier })

    if (replacement !== undefined) {
      return { shortCircuit: true, url: replacement }
    }

    // A module is known by the address Node answers, whatever path the importer wrote. The stand-in's own import of the module it stands in for takes the
    // module itself.
    const resolved = nextResolve(specifier, context)
    const standIn = standIns.get(resolved.url)

    return (standIn === undefined) || (standIn === importer)
      ? resolved
      : { shortCircuit: true, url: standIn }
  },
})
