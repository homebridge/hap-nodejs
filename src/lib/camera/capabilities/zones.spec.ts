import type { CameraZonePolygon, CameraZonesPayload } from './zones.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import { CameraZoneApplicationMethod, decodeCameraZones, encodeCameraZones } from './zones.js'

// The golden vectors are computed from the spec's tables by an independent TLV8 writer, every integer little-endian at its table width.
const ZONE_1_POLYGON: CameraZonePolygon = {
  identifier: 'a0000001-0000-4000-8000-000000000001',
  vertices: [
    [0, 0],
    [1920, 0],
    [1920, 1080],
    [0, 1080],
  ],
}

const ZONE_2_POLYGON: CameraZonePolygon = {
  identifier: 'a0000002-0000-4000-8000-000000000002',
  vertices: [
    [100, 200],
    [300, 200],
    [200, 400],
  ],
}

const CAMERA_ZONES: CameraZonesPayload = {
  zoneDataVersion: 2,
  zoneData: [
    {
      method: CameraZoneApplicationMethod.NORMAL,
      polygons: [ZONE_1_POLYGON, ZONE_2_POLYGON],
    },
  ],
}
const CAMERA_ZONES_HEX = '010102024d01010103240110a0000001000040008000000000000001031000000000800700008007380400003804000003200110a0000002'
  + '000040008000000000000002030c6400c8002c01c800c8009001'

// A second Zone Data entry: the field is read as a list rather than one value.
const CAMERA_ZONES_TWO_ENTRIES: CameraZonesPayload = {
  zoneDataVersion: 2,
  zoneData: [
    {
      method: CameraZoneApplicationMethod.NORMAL,
      polygons: [ZONE_1_POLYGON, ZONE_2_POLYGON],
    },
    {
      method: CameraZoneApplicationMethod.INVERTED,
      polygons: [ZONE_2_POLYGON],
    },
  ],
}
const CAMERA_ZONES_TWO_ENTRIES_HEX = '010102024d01010103240110a0000001000040008000000000000001031000000000800700008007380400003804000003200110a0000002'
  + '000040008000000000000002030c6400c8002c01c800c80090010000022501010203200110a0000002000040008000000000000002030c64'
  + '00c8002c01c800c8009001'

// The zones value with the first polygon's Vertices fifteen bytes long, every enclosing length recomputed.
const WRONG_WIDTH_ZONES_HEX = '010102024c01010103230110a0000001000040008000000000000001030f000000008007000080073804000038000003200110a000000200'
  + '0040008000000000000002030c6400c8002c01c800c8009001'

describe('zones', () => {
  it('encodes and decodes camera zones', () => {
    const value = Buffer.from(CAMERA_ZONES_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeCameraZones(CAMERA_ZONES), 'base64').toString('hex'), CAMERA_ZONES_HEX)
    assert.deepEqual(decodeCameraZones(value), CAMERA_ZONES)
  })

  it('encodes and decodes camera zones with two zone data entries', () => {
    const value = Buffer.from(CAMERA_ZONES_TWO_ENTRIES_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeCameraZones(CAMERA_ZONES_TWO_ENTRIES), 'base64').toString('hex'), CAMERA_ZONES_TWO_ENTRIES_HEX)
    assert.deepEqual(decodeCameraZones(value), CAMERA_ZONES_TWO_ENTRIES)
  })

  it('ignores an unknown tag', () => {
    const value = Buffer.from(`${CAMERA_ZONES_HEX}ff0100`, 'hex').toString('base64')

    assert.deepEqual(decodeCameraZones(value), CAMERA_ZONES)
  })

  it('refuses a value without its zone data version, naming the field', () => {
    const value = Buffer.from(CAMERA_ZONES_HEX.replace(/^010102/, ''), 'hex').toString('base64')

    assert.throws(() => decodeCameraZones(value), (error: Error) => error.message.includes('The Zone Data Version field is missing.'))
  })

  it('refuses a zone data version other than 2, naming the field', () => {
    const value = Buffer.from(CAMERA_ZONES_HEX.replace(/^010102/, '010101'), 'hex').toString('base64')

    assert.throws(() => decodeCameraZones(value), RangeError)
    assert.throws(() => decodeCameraZones(value), (error: Error) => error.message.includes('The Zone Data Version field holds 1, but only version 2 is read.'))
  })

  it('refuses vertices fifteen bytes long, naming the field', () => {
    const value = Buffer.from(WRONG_WIDTH_ZONES_HEX, 'hex').toString('base64')

    assert.throws(() => decodeCameraZones(value), RangeError)
    assert.throws(() => decodeCameraZones(value), { message: 'The length of the Vertices field, 15, is not a whole number of four-byte vertices.' })
  })
})
