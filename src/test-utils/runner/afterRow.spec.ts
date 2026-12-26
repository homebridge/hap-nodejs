import assert from 'node:assert/strict'
import { before, beforeEach, describe, it } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'

import { afterRow, beginRow, endRow } from './afterRow.js'

// A second copy of the module, which a query has Node load beside the first.
const COPY = './afterRow.js?copy=1'

const REFUSAL = new Error('afterRow() takes a finisher for the running row, and no row is running.')

describe('afterRow() - while a row runs', () => {
  const ran: string[] = []

  // The finisher is registered before the row's own body runs, which is where a helper called from a hook registers its own.
  beforeEach(() => {
    afterRow(() => ran.push('from the beforeEach'))
  })

  it('holds a finisher a beforeEach registers until the row has ended', async () => {
    afterRow(() => ran.push('from the row'))
    await turn()

    assert.deepEqual(ran, [])
  })

  it('has run the finishers of the row before by the time the next one starts, the last registered first', () => {
    assert.deepEqual(ran, ['from the row', 'from the beforeEach'])
  })
})

describe('afterRow() - with no row running', () => {
  // What a finisher left in the suite's body and one left in its `before` threw.
  const refused: unknown[] = []
  const register = (): void => {
    try {
      afterRow(() => undefined)
    } catch (error) {
      refused.push(error)
    }
  }

  register()
  before(register)

  it('refuses a finisher a suite\'s body or a before leaves', () => {
    assert.deepEqual(refused, [REFUSAL, REFUSAL])
  })
})

describe('afterRow() - from a second copy of the module', () => {
  it('leaves the finisher on the same row, in its order among the row\'s others', async () => {
    const { afterRow: afterRowOfCopy } = await import(COPY) as typeof import('./afterRow.js')
    const ran: string[] = []

    await beginRow()
    afterRow(() => ran.push('first'))
    afterRowOfCopy(() => ran.push('from the copy'))
    afterRow(() => ran.push('last'))
    await endRow()

    assert.notEqual(afterRowOfCopy, afterRow)
    assert.deepEqual(ran, ['last', 'from the copy', 'first'])
  })
})

describe('endRow()', () => {
  it('runs a finisher registered on each side of one that throws, awaits each, and then throws what was thrown', async () => {
    const failure = new Error('The finisher failed.')
    const ran: string[] = []

    await beginRow()
    afterRow(() => ran.push('first'))
    afterRow(async () => {
      await turn()

      throw failure
    })
    afterRow(async () => {
      await turn()
      ran.push('last')
    })

    await assert.rejects(endRow(), error => error === failure)
    assert.deepEqual(ran, ['last', 'first'])
  })

  it('throws every error in one where more than one finisher threw', async () => {
    const failures = [
      new Error('The first finisher failed.'),
      new Error('The last finisher failed.'),
    ]

    await beginRow()

    for (const failure of failures) {
      afterRow(() => {
        throw failure
      })
    }

    await assert.rejects(endRow(), (error) => {
      assert.ok(error instanceof AggregateError)
      assert.deepEqual(error.errors, failures.toReversed())

      return true
    })
  })

  it('runs each finisher once, though the row is ended again', async () => {
    let runs = 0

    await beginRow()
    afterRow(() => runs++)
    await endRow()
    await endRow()

    assert.equal(runs, 1)
  })
})

describe('beginRow()', () => {
  it('runs the finishers of a row nothing ended before it opens the next', async () => {
    const ran: string[] = []

    await beginRow()
    afterRow(() => ran.push('left'))
    await beginRow()

    assert.deepEqual(ran, ['left'])
  })
})
