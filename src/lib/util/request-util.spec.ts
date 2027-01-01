import type { CharacteristicProps } from '../Characteristic.js'

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Formats, Perms } from '../Characteristic.js'
import { formatOutgoingCharacteristicValue } from './request-util.js'

function createProps(format: Formats, props?: Partial<CharacteristicProps>): CharacteristicProps {
  return {
    format,
    perms: [Perms.PAIRED_READ],
    ...props,
  }
}

describe('request-util', () => {
  it('should reduce bandwidth of boolean true', () => {
    assert.deepEqual(formatOutgoingCharacteristicValue(true, createProps(Formats.BOOL)), 1)
  })

  it('should reduce bandwidth of boolean false', () => {
    assert.deepEqual(formatOutgoingCharacteristicValue(false, createProps(Formats.BOOL)), 0)
  })

  it('should not round valid value', () => {
    const props = createProps(Formats.INT, {
      minStep: 1,
    })
    assert.equal(formatOutgoingCharacteristicValue(4, props), 4)
  })

  it('should round invalid value', () => {
    const props = createProps(Formats.INT, {
      minStep: 0.15,
      minValue: 6,
    })
    assert.equal(formatOutgoingCharacteristicValue(6.1500001, props), 6.15)
  })

  it('should round up invalid value', () => {
    const props = createProps(Formats.INT, {
      minStep: 0.1,
      minValue: 2,
    })
    assert.equal(formatOutgoingCharacteristicValue(2.1542, props), 2.2)
  })

  it('should round invalid huge value', () => {
    const props = createProps(Formats.INT, {
      minStep: 0.1,
      minValue: 10,
      maxValue: 38,
    })
    assert.equal(formatOutgoingCharacteristicValue(36.135795, props), 36.1)
  })

  it('should handle negative minimum values', () => {
    const props = createProps(Formats.INT, {
      minStep: 0.1,
      minValue: -100,
      maxValue: 100,
    })
    assert.equal(formatOutgoingCharacteristicValue(25.1, props), 25.1)
  })

  it('should handle small minimum values', () => {
    const props = createProps(Formats.INT, {
      minStep: 0.1,
      minValue: 0.1,
      maxValue: 10000,
    })
    assert.equal(formatOutgoingCharacteristicValue(2.3, props), 2.3)
  })

  it('should leave string as is', () => {
    const props = createProps(Formats.STRING, {})
    assert.equal(formatOutgoingCharacteristicValue('Hello World!', props), 'Hello World!')
  })
})
