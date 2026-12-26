import { describe, it } from 'node:test'

import { expect } from 'vitest'

import { counted, nounFor } from './counted.js'

describe('nounFor', () => {
  it('answers the plural at zero', () => {
    expect(nounFor(0, 'segment')).toBe('segments')
  })

  it('answers the singular at one', () => {
    expect(nounFor(1, 'segment')).toBe('segment')
  })

  it('answers the plural at two', () => {
    expect(nounFor(2, 'segment')).toBe('segments')
  })

  it('answers a stated plural that is no added "s" at every count but one, and the singular at one', () => {
    expect([0, 1, 2].map(count => nounFor(count, 'vertex', 'vertices'))).toEqual(['vertices', 'vertex', 'vertices'])
  })

  it('defaults the plural to the singular with "s" when the plural is passed as undefined, as counted passes an unstated one', () => {
    expect([0, 1, 2].map(count => nounFor(count, 'receive key', undefined))).toEqual(['receive keys', 'receive key', 'receive keys'])
  })
})

describe('counted', () => {
  it('answers the count and the plural at zero', () => {
    expect(counted(0, 'segment')).toBe('0 segments')
  })

  it('answers the count and the singular at one', () => {
    expect(counted(1, 'segment')).toBe('1 segment')
  })

  it('answers the count and the plural at two', () => {
    expect(counted(2, 'segment')).toBe('2 segments')
  })

  it('answers the count and a stated plural that is no added "s" at every count but one', () => {
    expect([0, 1, 2].map(count => counted(count, 'vertex', 'vertices'))).toEqual(['0 vertices', '1 vertex', '2 vertices'])
  })
})
