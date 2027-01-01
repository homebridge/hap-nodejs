/* The second module the process of each test file loads, named by the `test` script's second `--import`: what every spec starts from. Its imports reach most of
 * the library, which is why it loads after the hook stands.
 */
import type { TestContext } from 'node:test'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { after, beforeEach } from 'node:test'
// The platform's own timer, which a clock a row installs behind the global ones never holds still.
import { setTimeout as platformTimeout } from 'node:timers'

import { expect, vi } from 'vitest'

import { HAPStorage } from '../../lib/model/HAPStorage.js'
import { beginRow, endRow } from './afterRow.js'
import { installAssertBound } from './assertBound.js'

// Characteristic and Service don't load their own definitions, which would make an import cycle, so the static properties like Service.Lightbulb stand once the
// definitions are loaded, as src/hap.ts loads them first.
import '../../lib/definitions/index.js'
// Node copies the names of one of its own modules as the module is first imported. This import comes ahead of the bound below, which leaves a function a spec takes
// from the module by name Node's own.
import 'node:assert/strict'

// How long the process may stay open once its file has ended, in seconds, far longer than a spec's sockets and timers take to close.
const EXIT_LIMIT = 10

// The process's store keeps its records in a folder of its own, which keeps a spec that saves any, through Accessory.publish() for one, out of the repository.
const storageDir = mkdtempSync(join(tmpdir(), 'hap-nodejs-spec-'))

HAPStorage.setCustomStoragePath(storageDir)

// With the bound in place a failing check ends its row and never its machine: without it, one that compares an accessory prints gigabytes and outlasts every timeout.
installAssertBound()

// Vitest's `expect` asks Vitest's own runner for the file it runs, which `expect.toSatisfy` reads, and throws where that runner is not the one running. The file
// is stated to it here instead.
expect.setState({ testPath: process.argv[1] })

// A root `beforeEach` runs ahead of a suite's own. It first clears the calls of every mock of Vitest's, because Node's runner leaves a suite's mock those of the
// rows before. A mock of Node's made outside a row keeps them, as Node has no call that clears every mock, and the spec that reads it resets it. The row's
// finishers run through its own context, whose `after` comes once every `afterEach` has run, one a spec writes outside its suites among them, and comes though
// one of them threw.
beforeEach(async (context) => {
  vi.clearAllMocks()
  await beginRow()

  // The typings give a hook a suite's context as well as a row's, and a `beforeEach` is handed the row's alone.
  const row = context as TestContext
  row.after(endRow)
})

/* The end of the file. The runner's time limit bounds a row and not the process the file's rows run in. A server a row left listening would hold that process open
 * for good, and the whole run with it, so a timer names what the process still holds and fails the file. The timer holds nothing open itself, which lets a
 * process with nothing left to do end by itself. It is armed ahead of the wait for the store, which would hold it back for good where a save never lands, and it
 * bounds that wait too while something else holds the process open.
 *
 * Every save the process's store still has waiting lands before the folder goes, which keeps a background save from making the folder again. The store is asked
 * for as the library asks for it, because a spec can give the process a store of its own.
 */
after(async () => {
  platformTimeout(() => {
    const held = process.getActiveResourcesInfo().join(', ')

    process.stderr.write(`The process of this test file was still open ${EXIT_LIMIT} seconds after its last row. It holds: ${held}.\n`)
    process.exit(1)
  }, EXIT_LIMIT * 1000).unref()

  await HAPStorage.records().idle()
  rmSync(storageDir, { force: true, recursive: true })
})
