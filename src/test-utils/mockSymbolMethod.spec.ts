import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { callArguments } from './callArguments.js'
import { mockSymbolMethod } from './mockSymbolMethod.js'
import { beginRow, endRow } from './runner/afterRow.js'

const GREET = Symbol('greet')

// An object with a method a symbol names, which answers with the name of the object it is called on and the name it was handed.
function host(): { name: string, [GREET]: (guest: string) => string } {
  return {
    name: 'The host',
    [GREET](guest) {
      return `${this.name} greets ${guest}.`
    },
  }
}

describe('mockSymbolMethod()', () => {
  it('stands in the method\'s place while its row runs, passing each call on with the object it was made on', () => {
    const object = host()
    const greet = mockSymbolMethod(object, GREET)

    assert.equal(object[GREET], greet)
    assert.equal(object[GREET]('Ada'), 'The host greets Ada.')
  })

  it('records each call, one its row scripts among them', () => {
    const object = host()
    const greet = mockSymbolMethod(object, GREET)

    greet.mock.mockImplementationOnce(() => 'No one is home.')

    assert.equal(object[GREET]('Ada'), 'No one is home.')
    assert.equal(object[GREET]('Grace'), 'The host greets Grace.')
    assert.deepEqual(callArguments(greet), [
      ['Ada'],
      ['Grace'],
    ])
  })

  it('gives the object its own method back once its row has ended', async () => {
    const object = host()
    const method = object[GREET]

    await beginRow()
    mockSymbolMethod(object, GREET)
    await endRow()

    assert.equal(object[GREET], method)
    assert.equal(object[GREET]('Ada'), 'The host greets Ada.')
  })
})
