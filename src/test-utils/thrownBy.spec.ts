import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { thrownBy } from './thrownBy.js'

describe('thrownBy()', () => {
  it('answers the error a call throws', () => {
    const refusal = new TypeError('The call was refused.')

    assert.equal(thrownBy(() => {
      throw refusal
    }), refusal)
  })

  it('answers undefined for a call that returns', () => {
    assert.equal(thrownBy(() => 'returned'), undefined)
  })
})
