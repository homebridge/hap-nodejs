/* Finishers for the rows of Node's test runner: what a row, a helper it calls or a hook that runs for it leaves to be undone once the row has ended, whether the
 * row passed or failed.
 *
 * What takes a finisher stands on `globalThis` under a key of the process, because a spec can load a second copy of this module, whose finishers belong to the
 * same row. It stands only while a row runs, from the setup's call of `beginRow` to its call of `endRow`.
 */
const REGISTRAR = Symbol.for('HAP-NodeJS:Suite:RowFinishers')

export type Finisher = () => unknown

type Registrar = (finisher: Finisher) => unknown

const shared = globalThis as typeof globalThis & { [REGISTRAR]?: Registrar }

// The finishers of the running row, in the order they were registered. A test file's process runs one row at a time.
const finishers: Finisher[] = []

/**
 * Leaves a finisher to run once the running row has ended, after every `afterEach` and ahead of the finishers registered before it.
 * @param finisher - The finisher, awaited where it answers a promise.
 * @throws Error where no row is running, as in a suite's body or a `before`.
 */
export function afterRow(finisher: Finisher): void {
  const register = shared[REGISTRAR]

  if (register === undefined) {
    throw new Error('afterRow() takes a finisher for the running row, and no row is running.')
  }

  register(finisher)
}

/**
 * Opens a row. A row that is still open is ended first, as the one around a subtest is, which keeps its finishers apart from those of the row that opens.
 */
export async function beginRow(): Promise<void> {
  await endRow()
  shared[REGISTRAR] = finisher => finishers.push(finisher)
}

/**
 * Ends a row: runs its finishers, the last registered first, each of them though another throws, and then throws what they threw.
 */
export async function endRow(): Promise<void> {
  const thrown: unknown[] = []

  shared[REGISTRAR] = undefined

  for (const finisher of finishers.splice(0).reverse()) {
    try {
      await finisher()
    } catch (error) {
      thrown.push(error)
    }
  }

  if (thrown.length > 1) {
    throw new AggregateError(thrown, 'More than one finisher of the row threw.')
  }

  if (thrown.length > 0) {
    throw thrown[0]
  }
}
