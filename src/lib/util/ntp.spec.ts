import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import { ntpTime } from './ntp.js'

// The eight bytes of a 64-bit NTP field holding a value, reduced modulo 2^64 as a writer reduces it, in hexadecimal.
function field(value: bigint): string {
  const bytes = Buffer.alloc(8)

  bytes.writeBigUInt64BE(BigInt.asUintN(64, value))

  return bytes.toString('hex')
}

// The two 32-bit words Number arithmetic gives for a wall clock: the seconds since the NTP epoch, which are the Unix seconds plus 2208988800, and the fraction,
// each floored modulo 2^32.
function numberWords(now: number): string {
  const bytes = Buffer.alloc(8)

  bytes.writeUInt32BE((Math.floor(now / 1000) + 2208988800) >>> 0, 0)
  bytes.writeUInt32BE((now % 1000) / 1000 * 0x100000000 >>> 0, 4)

  return bytes.toString('hex')
}

describe('ntpTime', () => {
  // Each vector is the NTP field of the first box the producer reference time writer's suite writes at that wall clock, where the fragment's decode time
  // adds back what the anchor took away.
  it.each([
    ['at whole seconds', '2026-11-12T00:00:00.000Z', 'ee9f800000000000'],
    ['with the fraction floored', '2026-11-12T00:00:00.003Z', 'ee9f800000c49ba5'],
    ['at the NTP era\'s wrap', '2036-02-07T06:28:16.000Z', '0000000000000000'],
  ])('converts a wall clock %s to the NTP field the writer\'s vectors hold', (_name, wallClock, expected) => {
    expect(field(ntpTime(Date.parse(wallClock)))).toBe(expected)
  })

  it('equals the two 32-bit words Number arithmetic gives, across the era\'s wrap and the fraction\'s exact eighths', () => {
    const readings = [
      0,
      1,
      125,
      999,
      1000,
      1000000007,
      1700000000500,
      1767225600001,
      Date.parse('2026-11-12T00:00:00.000Z'),
      Date.parse('2026-11-12T00:00:00.003Z'),
      Date.parse('2026-11-12T00:00:00.250Z'),
      Date.parse('2026-11-12T00:00:00.375Z'),
      Date.parse('2026-11-12T00:00:00.999Z'),
      Date.parse('2036-02-07T06:28:15.999Z'),
      Date.parse('2036-02-07T06:28:16.000Z'),
      Date.parse('2036-02-07T06:28:16.001Z'),
      Date.parse('2036-02-07T06:28:16.875Z'),
      Date.parse('2040-01-01T12:34:56.789Z'),
      Date.parse('2100-01-01T00:00:00.000Z'),
      Date.parse('2100-01-01T00:00:00.123Z'),
    ]

    expect(readings).toHaveLength(20)

    for (const now of readings) {
      expect({
        field: field(ntpTime(now)),
        now,
      }).toEqual({
        field: numberWords(now),
        now,
      })
    }
  })
})
