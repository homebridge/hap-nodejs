import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { titleValue } from './titleValue.js'

describe('titleValue()', () => {
  it('answers a value of up to forty characters whole, and one that is no string as its text', () => {
    assert.equal(titleValue('a'.repeat(40)), 'a'.repeat(40))
    assert.equal(titleValue(''), '')
    assert.equal(titleValue(undefined), 'undefined')
    assert.equal(titleValue(false), 'false')
  })

  it('answers the first thirty-nine characters of a longer one, closed with an ellipsis', () => {
    assert.equal(titleValue(`${'a'.repeat(39)}bc`), `${'a'.repeat(39)}…`)
  })
})
