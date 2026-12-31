import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import { ntpSpan, ntpTime, wallClockOf } from './ntp.js'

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
  for (const [name, wallClock, expected] of [
    ['at whole seconds', '2026-11-12T00:00:00.000Z', 'ee9f800000000000'],
    ['with the fraction floored', '2026-11-12T00:00:00.003Z', 'ee9f800000c49ba5'],
    ['at the NTP era\'s wrap', '2036-02-07T06:28:16.000Z', '0000000000000000'],
  ]) {
    it(`converts a wall clock ${name} to the NTP field the writer's vectors hold`, () => {
      assert.equal(field(ntpTime(Date.parse(wallClock))), expected)
    })
  }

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

    assert.equal(readings.length, 20)

    for (const now of readings) {
      assert.deepEqual({
        field: field(ntpTime(now)),
        now,
      }, {
        field: numberWords(now),
        now,
      })
    }
  })
})

describe('wallClockOf', () => {
  // Each NTP field is one the vectors above hold or one beside the era's wrap, read nearest a wall clock hours away from the time it names.
  for (const [name, ntp, near, expected] of [
    [
      'at whole seconds',
      0xEE9F800000000000n,
      '2026-11-12T08:00:00.000Z',
      '2026-11-12T00:00:00.000Z',
    ],
    [
      'with the fraction the writer floored',
      0xEE9F800000C49BA5n,
      '2026-11-11T20:00:00.000Z',
      '2026-11-12T00:00:00.003Z',
    ],
    [
      'past the era\'s wrap, from a wall clock before it',
      0x0000000080000000n,
      '2036-02-07T04:00:00.000Z',
      '2036-02-07T06:28:16.500Z',
    ],
    [
      'before the era\'s wrap, from a wall clock past it',
      0xFFFFFFFFFFBE76C8n,
      '2036-02-07T09:00:00.000Z',
      '2036-02-07T06:28:15.999Z',
    ],
  ] as [string, bigint, string, string][]) {
    it(`reads an NTP time ${name} as the wall clock it names nearest the one given`, () => {
      assert.equal(new Date(wallClockOf(ntp, Date.parse(near))).toISOString(), expected)
    })
  }

  it('reads the NTP time of a whole millisecond back as that millisecond, from a wall clock before it and after it, and across the era\'s wrap', () => {
    const readings = [
      Date.parse('2026-11-12T00:00:00.000Z'),
      Date.parse('2026-11-12T00:00:00.001Z'),
      Date.parse('2026-11-12T00:00:00.003Z'),
      Date.parse('2026-11-12T00:00:05.321Z'),
      Date.parse('2026-11-12T00:00:39.999Z'),
      Date.parse('2036-02-07T06:28:15.999Z'),
      Date.parse('2036-02-07T06:28:16.000Z'),
      Date.parse('2036-02-07T06:28:16.001Z'),
    ]
    // Each reading is read from a wall clock a span before it and the same span after it, the spans running from a millisecond to years.
    const spans = [
      1,
      7,
      5321,
      40000,
      3 * 60 * 60 * 1000,
      20 * 365 * 24 * 60 * 60 * 1000,
    ]

    for (const reading of readings) {
      for (const near of spans.flatMap(span => [reading - span, reading + span])) {
        assert.deepEqual({
          near,
          read: wallClockOf(BigInt.asUintN(64, ntpTime(reading)), near),
        }, { near, read: reading })
      }
    }
  })
})

describe('ntpSpan', () => {
  it('converts a span of a track\'s ticks to NTP units, the fraction divided away', () => {
    assert.deepEqual([
      ntpSpan(90000n, 90000n),
      ntpSpan(360000n, 90000n),
      ntpSpan(3000n, 90000n),
      ntpSpan(0n, 48000n),
      ntpSpan(1n << 33n, 90000n),
    ], [
      0x100000000n,
      0x400000000n,
      0x8888888n,
      0n,
      0x174D3B7BA7582n,
    ])
  })
})
