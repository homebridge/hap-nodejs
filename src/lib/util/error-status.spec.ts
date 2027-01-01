import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import { Characteristic } from '../Characteristic.js'
import { Service } from '../Service.js'
import { decodeErrorStatus, encodeErrorStatus, ErrorStatusCode } from './error-status.js'

const hex = (value: string) => Buffer.from(value, 'base64').toString('hex')

describe('error-status', () => {
  it('should encode no faults as an empty value', () => {
    assert.equal(encodeErrorStatus([]), '')
    assert.deepEqual(decodeErrorStatus(''), [])
  })

  it('should encode one fault', () => {
    assert.equal(hex(encodeErrorStatus([
      { code: ErrorStatusCode.JAMMED },
    ])), '0103010108')
    assert.equal(encodeErrorStatus([
      { code: ErrorStatusCode.JAMMED },
    ]), 'AQMBAQg=')
  })

  it('should split several faults by an empty entry, and put the manufacturer text in the second field', () => {
    const faults = [
      { code: ErrorStatusCode.DEVICE_OVERHEATING, manufacturerErrorInfo: 'E42' },
      { code: ErrorStatusCode.FREEZE_RISK },
    ]

    const value = encodeErrorStatus(faults)
    assert.equal(hex(value), '0108010109' + '0203453432' + '0000' + '010301010c')
    assert.deepEqual(decodeErrorStatus(value), faults)
  })

  it('should number the 15 faults 0 to 14, in the order of Apple\'s own list', () => {
    const codes = Object.values(ErrorStatusCode).filter(value => typeof value === 'number')

    assert.deepEqual(codes, [
      ...Array.from({ length: 15 }).keys(),
    ])
    assert.equal(ErrorStatusCode[8], 'JAMMED')
    assert.equal(ErrorStatusCode[12], 'FREEZE_RISK')
  })

  it('should read an error code written in three bytes', () => {
    assert.deepEqual(decodeErrorStatus(Buffer.from('01050103080000', 'hex').toString('base64')), [
      { code: ErrorStatusCode.JAMMED },
    ])
  })

  // No controller writes this characteristic, and a plugin may hand over a value it kept in a form of its own.
  for (const value of ['AQMBAQg', 'AQMBAQg=\n', ' AQMBAQg=']) {
    it(`should read ${JSON.stringify(value)}, a value that is not canonical base64`, () => {
      assert.deepEqual(decodeErrorStatus(value), [
        { code: ErrorStatusCode.JAMMED },
      ])
    })
  }

  it('should refuse an entry without an error code', () => {
    assert.throws(() => decodeErrorStatus(Buffer.from('010302014f', 'hex').toString('base64')), (error: Error) => error.message.includes('without an error code'))
  })

  it('should be accepted as the value of the characteristic on any service', () => {
    const characteristic = new Service.LockMechanism('Lock').addCharacteristic(Characteristic.ErrorStatus)
    const value = encodeErrorStatus([
      { code: ErrorStatusCode.JAMMED },
    ])

    characteristic.updateValue(value)
    assert.equal(characteristic.value, value)
    assert.deepEqual(decodeErrorStatus(characteristic.value as string), [
      { code: ErrorStatusCode.JAMMED },
    ])
  })
})
