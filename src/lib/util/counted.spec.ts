import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { counted, nounFor } from './counted.js'

describe('nounFor', () => {
  it('answers the plural at zero', () => {
    assert.equal(nounFor(0, 'segment'), 'segments')
  })

  it('answers the singular at one', () => {
    assert.equal(nounFor(1, 'segment'), 'segment')
  })

  it('answers the plural at two', () => {
    assert.equal(nounFor(2, 'segment'), 'segments')
  })

  it('answers a stated plural that is no added "s" at every count but one, and the singular at one', () => {
    assert.deepEqual([0, 1, 2].map(count => nounFor(count, 'vertex', 'vertices')), ['vertices', 'vertex', 'vertices'])
  })

  it('defaults the plural to the singular with "s" when the plural is passed as undefined, as counted passes an unstated one', () => {
    assert.deepEqual([0, 1, 2].map(count => nounFor(count, 'receive key', undefined)), ['receive keys', 'receive key', 'receive keys'])
  })
})

describe('counted', () => {
  it('answers the count and the plural at zero', () => {
    assert.equal(counted(0, 'segment'), '0 segments')
  })

  it('answers the count and the singular at one', () => {
    assert.equal(counted(1, 'segment'), '1 segment')
  })

  it('answers the count and the plural at two', () => {
    assert.equal(counted(2, 'segment'), '2 segments')
  })

  it('answers the count and a stated plural that is no added "s" at every count but one', () => {
    assert.deepEqual([0, 1, 2].map(count => counted(count, 'vertex', 'vertices')), ['0 vertices', '1 vertex', '2 vertices'])
  })
})
