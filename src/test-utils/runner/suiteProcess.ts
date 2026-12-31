/* The processes a row starts: Node with the arguments the row gives it, or a test file's process, which is Node under the files the `test` script imports. Each runs
 * in the repository's root, where a path into the compiled suite resolves.
 */
import type { ExecFileOptions } from 'node:child_process'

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
  // The code it exited with, which a process that was stopped has none of. One stopped for what it wrote has the name of Node's error in its place.
  readonly code: number | string | null
  readonly stderr: string
  readonly stdout: string
}

/**
 * What a row adds to a process it starts. The signal that stops the process and the most it may write, in bytes, are Node's own where they are left out.
 */
export interface ProcessOptions extends Pick<ExecFileOptions, 'killSignal' | 'maxBuffer'> {
  // What the process's environment holds beside the path.
  readonly env?: Readonly<Record<string, string>>
}

/**
 * Runs Node in a process of its own and waits for its end. The environment is built from the path alone, because the runner's own variables would have the process
 * report its rows to the runner of this suite.
 * @param args - Node's command line.
 * @param options - What the row adds, each stated on {@link ProcessOptions}.
 * @returns How the process ended, one that failed as one that passed.
 */
export async function runNodeProcess(args: readonly string[], options: ProcessOptions = {}): Promise<SuiteEnding> {
  const { env, ...limits } = options

  return promisify(execFile)(process.execPath, args, {
    ...limits,
    cwd: ROOT,
    env: { PATH: process.env.PATH, ...env },
    timeout: LIMIT,
  }).then(({ stderr, stdout }) => ({ code: 0, stderr, stdout }), (failure: SuiteEnding) => failure)
}

/**
 * Runs a test file in a process of its own and waits for its end.
 * @param args - What follows the `--import`s on Node's command line: its options and the file, or `-e` and the file's text.
 * @param options - What the row adds, each stated on {@link ProcessOptions}.
 * @returns How the process ended, one that failed as one that passed.
 */
export async function runSuiteProcess(args: readonly string[], options: ProcessOptions = {}): Promise<SuiteEnding> {
  return runNodeProcess([
    '--import',
    './dist-spec/test-utils/runner/hooks.js',
    '--import',
    './dist-spec/test-utils/runner/setup.js',
    ...args,
  ], options)
}
