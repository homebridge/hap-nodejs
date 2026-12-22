import type { TLVField } from './tlvFields.js'

import { Buffer } from 'node:buffer'

import { encode } from '../../util/tlv.js'
import { decodeBase64Fields, decodeFields, listField, readEnum, readUInt8, readUUID, requiredField, writeUInt8, writeUUID } from './tlvFields.js'

const CameraZonesTypes = {
  ZONE_DATA_VERSION: 0x01,
  ZONE_DATA: 0x02,
} as const

const ZoneDataTypes = {
  METHOD: 0x01,
  POLYGONS: 0x03,
} as const

const PolygonTypes = {
  IDENTIFIER: 0x01,
  VERTICES: 0x03,
} as const

// The Zone Data version the spec has implementations write, and the only one whose Zone Data layout it defines.
export const ZONE_DATA_VERSION = 2

// A vertex is two little-endian uint16 coordinates.
const VERTEX_LENGTH = 4

/**
 * How the zones of a Zone Data entry form its region of interest. A plugin reads it through `api.hap`, as in `hap.CameraZoneApplicationMethod.NORMAL`.
 * @enum
 * @group Camera
 */
export const CameraZoneApplicationMethod = {
  /**
   * The union of the zones' interiors forms the region of interest.
   */
  NORMAL: 1,
  /**
   * The intersection of the zones' exteriors forms the region of interest.
   */
  INVERTED: 2,
} as const

export type CameraZoneApplicationMethod = (typeof CameraZoneApplicationMethod)[keyof typeof CameraZoneApplicationMethod]

const CAMERA_ZONE_APPLICATION_METHOD_VALUES: ReadonlySet<number> = new Set<number>(Object.values(CameraZoneApplicationMethod))

/**
 * One vertex of a zone polygon, in the sensor's coordinate space, whose top-left corner is (0, 0).
 * @group Camera
 */
export type CameraZoneVertex = [x: number, y: number]

/**
 * One zone: a non-self-intersecting polygon, an edge implied between each vertex and the next and between the last vertex and the first.
 * @group Camera
 */
export interface CameraZonePolygon {
  /**
   * The UUID identifying the zone.
   */
  identifier: string
  /**
   * The polygon's vertices.
   */
  vertices: CameraZoneVertex[]
}

/**
 * One Zone Data entry: a set of zones and how they form a region of interest.
 * @group Camera
 */
export interface CameraZoneData {
  /**
   * How the zones form the region of interest.
   */
  method: CameraZoneApplicationMethod
  /**
   * One entry per zone.
   */
  polygons: CameraZonePolygon[]
}

/**
 * The value of Camera Zones: the user's zones over the image.
 */
export interface CameraZonesPayload {
  /**
   * The version of the Zone Data, which the decoder reads only at 2, the version the spec has implementations write.
   */
  zoneDataVersion: number
  /**
   * One entry per Zone Data TLV8.
   */
  zoneData: CameraZoneData[]
}

function writeVertices(vertices: CameraZoneVertex[]): Buffer {
  const buffer = Buffer.alloc(vertices.length * VERTEX_LENGTH)

  for (const [index, [x, y]] of vertices.entries()) {
    buffer.writeUInt16LE(x, index * VERTEX_LENGTH)
    buffer.writeUInt16LE(y, index * VERTEX_LENGTH + 2)
  }

  return buffer
}

function readVertices(field: TLVField): CameraZoneVertex[] {
  if (field.value.length % VERTEX_LENGTH !== 0) {
    throw new RangeError(`The length of the ${field.name} field, ${field.value.length}, is not a whole number of four-byte vertices.`)
  }

  const vertices: CameraZoneVertex[] = []

  for (let offset = 0; offset < field.value.length; offset += VERTEX_LENGTH) {
    vertices.push([
      field.value.readUInt16LE(offset),
      field.value.readUInt16LE(offset + 2),
    ])
  }

  return vertices
}

function encodePolygon(polygon: CameraZonePolygon): Buffer {
  return encode(
    PolygonTypes.IDENTIFIER,
    writeUUID(polygon.identifier, 'Identifier'),
    PolygonTypes.VERTICES,
    writeVertices(polygon.vertices),
  )
}

function decodePolygon(buffer: Buffer): CameraZonePolygon {
  const fields = decodeFields(buffer)

  return {
    identifier: readUUID(requiredField(fields, PolygonTypes.IDENTIFIER, 'Identifier')),
    vertices: readVertices(requiredField(fields, PolygonTypes.VERTICES, 'Vertices')),
  }
}

function encodeZoneData(zoneData: CameraZoneData): Buffer {
  return encode(
    ZoneDataTypes.METHOD,
    writeUInt8(zoneData.method),
    ZoneDataTypes.POLYGONS,
    zoneData.polygons.map(encodePolygon),
  )
}

function decodeZoneData(buffer: Buffer): CameraZoneData {
  const fields = decodeFields(buffer)

  return {
    method: readEnum<CameraZoneApplicationMethod>(requiredField(fields, ZoneDataTypes.METHOD, 'Method'), CAMERA_ZONE_APPLICATION_METHOD_VALUES),
    polygons: listField(fields, ZoneDataTypes.POLYGONS).map(decodePolygon),
  }
}

/**
 * Encodes a Camera Zones value.
 * @param payload - The value's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraZones(payload: CameraZonesPayload): string {
  return encode(
    CameraZonesTypes.ZONE_DATA_VERSION,
    writeUInt8(payload.zoneDataVersion),
    CameraZonesTypes.ZONE_DATA,
    payload.zoneData.map(encodeZoneData),
  ).toString('base64')
}

/**
 * Decodes a Camera Zones value, refusing a Zone Data version other than 2, since the version decides how the Zone Data reads.
 * @param value - The base64 characteristic value.
 * @returns The value's model.
 */
export function decodeCameraZones(value: string): CameraZonesPayload {
  const fields = decodeBase64Fields(value)
  const zoneDataVersion = readUInt8(requiredField(fields, CameraZonesTypes.ZONE_DATA_VERSION, 'Zone Data Version'))

  if (zoneDataVersion !== ZONE_DATA_VERSION) {
    throw new RangeError(`The Zone Data Version field holds ${zoneDataVersion}, but only version ${ZONE_DATA_VERSION} is read.`)
  }

  return {
    zoneDataVersion,
    zoneData: listField(fields, CameraZonesTypes.ZONE_DATA).map(decodeZoneData),
  }
}
