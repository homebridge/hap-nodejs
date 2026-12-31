import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ColorUtils } from './color-utils.js'

describe('ColorUtils', () => {
  describe('#colorTemperatureToHueAndSaturation()', () => {
    it('should return unrounded values after a rounded lookup of the same temperature', () => {
      assert.deepEqual(ColorUtils.colorTemperatureToHueAndSaturation(153), { saturation: 3, hue: 276 })
      assert.deepEqual(ColorUtils.colorTemperatureToHueAndSaturation(153, false), { saturation: 3, hue: 276.4 })
    })

    it('should clamp temperatures outside the lookup table', () => {
      assert.deepEqual(ColorUtils.colorTemperatureToHueAndSaturation(50, false), { saturation: 19, hue: 222.1 })
      assert.deepEqual(ColorUtils.colorTemperatureToHueAndSaturation(600, false), { saturation: 64.1, hue: 28.3 })
    })

    it('should fail with a clear message for a temperature which is not a number', () => {
      assert.throws(() => ColorUtils.colorTemperatureToHueAndSaturation(Number.NaN), { message: 'lookup for temperature NaN did not yield any results' })
    })
  })
})
