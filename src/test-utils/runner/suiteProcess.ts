/* A test file's process as a row starts one: Node under the files the `test` script imports, in the repository's root, where a path into the compiled suite
 * resolves.
 */
import { execFile } from 'node:child_process'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

// How long the process may take, in milliseconds. A process that outlasts it is stopped, which leaves none running behind a row that failed.
const LIMIT = 60000

/**
 * How the process ended.
 */
export interface SuiteEnding {
  // The code it exited with, which a process that was stopped has none of.
  readonly code: number | null
  readonly stderr: string
  readonly stdout: string
}

/**
 * Runs a test file in a process of its own and waits for its end. The environment is built from the path alone, because the runner's own variables would have
 * the process report its rows to the runner of this suite.
 * @param args - What follows the `--import`s on Node's command line: its options and the file, or `-e` and the file's text.
 * @returns How the process ended, one that failed as one that passed.
 */
export async function runSuiteProcess(args: readonly string[]): Promise<SuiteEnding> {
  return promisify(execFile)(process.execPath, [
    '--import',
    './dist-spec/test-utils/runner/hooks.js',
    '--import',
    './dist-spec/test-utils/runner/setup.js',
    ...args,
  ], {
    cwd: ROOT,
    env: { PATH: process.env.PATH },
    timeout: LIMIT,
  }).then(({ stderr, stdout }) => ({ code: 0, stderr, stdout }), (failure: SuiteEnding) => failure)
}
