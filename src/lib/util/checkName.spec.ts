import type { Mock } from 'node:test'

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { callArguments } from '../../test-utils/callArguments.js'
import { checkName } from './checkName.js'

describe('#checkName()', () => {
  let consoleWarnSpy: Mock<(...args: any[]) => any>

  beforeEach(() => {
    consoleWarnSpy = mock.method(console, 'warn', () => {})
  })

  afterEach(() => {
    consoleWarnSpy.mock.restore()
  })

  it('accessory Name ending with !', async () => {
    checkName('displayName', 'Name', 'bad name!')

    assert.equal(consoleWarnSpy.mock.callCount(), 1)

    assert.ok(callArguments(consoleWarnSpy).some(given => isDeepStrictEqual(given, [
      'HAP-NodeJS WARNING: The accessory \'displayName\' has an invalid \'Name\' characteristic (\'bad name!\'). Please ensure the name starts and ends with '
      + 'a letter or number. Only letters, numbers, spaces, apostrophes, and common punctuation are supported. Avoid emojis or unsupported symbols. This may '
      + 'prevent the accessory from being added in the Home App or cause unresponsiveness.',
    ])))
  })

  it('accessory Name beginning with !', async () => {
    checkName('displayName', 'Name', '!bad name')

    assert.equal(consoleWarnSpy.mock.callCount(), 1)

    assert.ok(callArguments(consoleWarnSpy).some(given => isDeepStrictEqual(given, [
      'HAP-NodeJS WARNING: The accessory \'displayName\' has an invalid \'Name\' characteristic (\'!bad name\'). Please ensure the name starts and ends with '
      + 'a letter or number. Only letters, numbers, spaces, apostrophes, and common punctuation are supported. Avoid emojis or unsupported symbols. This may '
      + 'prevent the accessory from being added in the Home App or cause unresponsiveness.',
    ])))
  })

  it('accessory Name containing !', async () => {
    checkName('displayName', 'Name', 'bad ! name')

    assert.equal(consoleWarnSpy.mock.callCount(), 0)
  })

  it('accessory Name beginning with \'', async () => {
    checkName('displayName', 'Name', ' \'bad name')

    assert.equal(consoleWarnSpy.mock.callCount(), 1)

    assert.ok(callArguments(consoleWarnSpy).some(given => isDeepStrictEqual(given, [
      'HAP-NodeJS WARNING: The accessory \'displayName\' has an invalid \'Name\' characteristic (\' \'bad name\'). Please ensure the name starts and ends with '
      + 'a letter or number. Only letters, numbers, spaces, apostrophes, and common punctuation are supported. Avoid emojis or unsupported symbols. This may '
      + 'prevent the accessory from being added in the Home App or cause unresponsiveness.',
    ])))
  })

  it('accessory Name containing \'', async () => {
    checkName('displayName', 'Name', 'good \' name')

    assert.equal(consoleWarnSpy.mock.callCount(), 0)
  })

  it('accessory Name containing /', async () => {
    checkName('displayName', 'Name', 'good / name')

    assert.equal(consoleWarnSpy.mock.callCount(), 0)
  })

  it('accessory Name containing &', async () => {
    checkName('displayName', 'Name', 'good & name')

    assert.equal(consoleWarnSpy.mock.callCount(), 0)
  })

  it('accessory Name containing :', async () => {
    checkName('displayName', 'Name', 'good : name')

    assert.equal(consoleWarnSpy.mock.callCount(), 0)
  })

  it('accessory Name containing ()', async () => {
    checkName('displayName', 'Name', 'good (name) here')

    assert.equal(consoleWarnSpy.mock.callCount(), 0)
  })

  it('accessory Name of a single letter or number', async () => {
    checkName('displayName', 'Name', 'A')
    checkName('displayName', 'Name', '1')

    assert.equal(consoleWarnSpy.mock.callCount(), 0)
  })

  it('accessory Name of a single symbol', async () => {
    checkName('displayName', 'Name', '!')

    assert.equal(consoleWarnSpy.mock.callCount(), 1)
  })
})
