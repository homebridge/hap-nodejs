import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { errorMessage, errorStack } from './errors.js'

describe('#errorMessage()', () => {
  it('should return the message of an Error', () => {
    assert.equal(errorMessage(new Error('something failed')), 'something failed')
    assert.equal(errorMessage(new TypeError('wrong type')), 'wrong type')
  })

  it('should keep an empty Error message empty', () => {
    const error = new Error('placeholder')
    error.message = ''

    assert.equal(errorMessage(error), '')
  })

  it('should return the message of an object with a string message', () => {
    assert.equal(errorMessage({ message: 'from an object' }), 'from an object')
  })

  it('should fall back to the string form when the message is not a string', () => {
    assert.equal(errorMessage({ message: 42 }), '[object Object]')
  })

  it('should return a thrown string as it is', () => {
    assert.equal(errorMessage('just a string'), 'just a string')
  })

  it('should return the string form of undefined, null and a number', () => {
    assert.equal(errorMessage(undefined), 'undefined')
    assert.equal(errorMessage(null), 'null')
    assert.equal(errorMessage(-70402), '-70402')
  })
})

describe('#errorStack()', () => {
  it('should return the stack of an Error', () => {
    const error = new Error('something failed')

    assert.equal(errorStack(error), error.stack)
    assert.ok(errorStack(error)?.includes('something failed'))
  })

  it('should return the stack of an object with a string stack', () => {
    assert.equal(errorStack({ stack: 'a stack' }), 'a stack')
  })

  it('should return undefined when there is no string stack', () => {
    const error = new Error('no stack')
    delete error.stack

    assert.equal(errorStack(error), undefined)
    assert.equal(errorStack({ message: 'only a message' }), undefined)
    assert.equal(errorStack({ stack: 42 }), undefined)
    assert.equal(errorStack('just a string'), undefined)
    assert.equal(errorStack(undefined), undefined)
    assert.equal(errorStack(null), undefined)
    assert.equal(errorStack(-70402), undefined)
  })
})
