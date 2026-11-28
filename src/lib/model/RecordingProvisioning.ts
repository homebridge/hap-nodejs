import type { KeyObject } from 'node:crypto'

import type { MacAddress } from '../../types.js'
import type { CameraRecordingPublishingPointPayload } from '../camera/capabilities/cameraBuffer.js'
import type { CameraKeyPayload } from '../camera/capabilities/provisioning.js'

import { Buffer } from 'node:buffer'
import { createPrivateKey } from 'node:crypto'
import { format, isDeepStrictEqual } from 'node:util'

import { HAPStorage } from './HAPStorage.js'

// A stored number is a decimal with no sign or leading zero, read only within uint64, because BigInt reads '', '-5' and '0x10' without complaint.
const DECIMAL = /^(?:0|[1-9]\d*)$/
const UINT64_MAX = 2n ** 64n - 1n

// Stored bytes are lowercase hex of whole octets, because Buffer.from reads malformed hex without complaint, as a shorter buffer.
const HEX = /^(?:[0-9a-f]{2})+$/

/**
 * One camera's recording provisioning package. Every part is optional, because a hub provisions in steps and clears at any moment.
 */
export interface RecordingProvisioningEntry {
  /**
   * The client certificate a hub issued, the CA it was issued under and the private key it certifies, all three or none, each certificate in DER format.
   */
  credential?: { ca: Buffer, certificate: Buffer, privateKey: KeyObject }
  /**
   * The Camera Key a hub wrote and its key number.
   */
  cameraKey?: CameraKeyPayload
  /**
   * The publishing point clips are uploaded to, as a hub wrote it.
   */
  publishingPoint?: CameraRecordingPublishingPointPayload
  /**
   * The camera event queue's high-water mark.
   */
  sequenceMark?: bigint
  /**
   * The last clip number used.
   */
  clipMark?: bigint
}

// An entry as it is stored: strings only, bytes as hex, the key as PKCS8 DER and every number as a decimal string. A uint64 keeps every bit in JSON.
interface StoredEntry {
  ca?: string
  certificate?: string
  privateKey?: string
  cameraKey?: string
  keyNumber?: string
  url?: string
  serverCAs?: string[]
  sequenceMark?: string
  clipMark?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/* The stored entries of one username's file, keyed by accessory UUID, as the store holds them. This is the store's own object, served by reference, which is why no
 * method changes it: a write builds a new map, which keeps a failed write from changing what the store holds. A stored value that is not an object
 * holding an accessories object reads as an empty map.
 */
function storedAccessories(key: string): Record<string, unknown> {
  const stored: unknown = HAPStorage.storage().getItem(key)

  return isRecord(stored) && isRecord(stored.accessories)
    ? stored.accessories
    : {}
}

// Writes one camera's stored entry into its username's file beside every other camera's, writing nothing when the file already holds it.
function writeEntry(key: string, accessories: Record<string, unknown>, accessoryUUID: string, stored: object): void {
  if (isDeepStrictEqual(accessories[accessoryUUID], stored)) {
    return
  }

  HAPStorage.storage().setItemSync(key, {
    accessories: {
      ...accessories,
      [accessoryUUID]: stored,
    },
  })
}

function serialize(entry: RecordingProvisioningEntry): StoredEntry {
  const stored: StoredEntry = {}

  if (entry.credential) {
    stored.ca = entry.credential.ca.toString('hex')
    stored.certificate = entry.credential.certificate.toString('hex')
    stored.privateKey = entry.credential.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('hex')
  }

  if (entry.cameraKey) {
    stored.cameraKey = entry.cameraKey.key.toString('hex')
    stored.keyNumber = entry.cameraKey.keyNumber.toString()
  }

  if (entry.publishingPoint) {
    stored.url = entry.publishingPoint.url
    stored.serverCAs = entry.publishingPoint.serverCACertificates.map(({ certificate }) => certificate.toString('hex'))
  }

  if (entry.sequenceMark !== undefined) {
    stored.sequenceMark = entry.sequenceMark.toString()
  }

  if (entry.clipMark !== undefined) {
    stored.clipMark = entry.clipMark.toString()
  }

  return stored
}

// The high-water marks of a stored entry, as stored, which a clear keeps so no number is used twice.
function marksOf(stored: unknown): StoredEntry {
  const marks: StoredEntry = {}

  if (!isRecord(stored)) {
    return marks
  }

  if (typeof stored.sequenceMark === 'string') {
    marks.sequenceMark = stored.sequenceMark
  }

  if (typeof stored.clipMark === 'string') {
    marks.clipMark = stored.clipMark
  }

  return marks
}

function readBytes(value: unknown): Buffer | undefined {
  return typeof value === 'string' && HEX.test(value)
    ? Buffer.from(value, 'hex')
    : undefined
}

function readNumber(value: unknown): bigint | undefined {
  if (typeof value !== 'string' || !DECIMAL.test(value)) {
    return undefined
  }

  const number = BigInt(value)

  return number <= UINT64_MAX
    ? number
    : undefined
}

function readPrivateKey(value: unknown): KeyObject | undefined {
  const key = readBytes(value)

  if (key === undefined) {
    return undefined
  }

  try {
    return createPrivateKey({ format: 'der', key, type: 'pkcs8' })
  } catch {
    return undefined
  }
}

function readCredential(stored: Record<string, unknown>): RecordingProvisioningEntry['credential'] {
  const ca = readBytes(stored.ca)
  const certificate = readBytes(stored.certificate)
  const privateKey = readPrivateKey(stored.privateKey)

  return ca && certificate && privateKey
    ? { ca, certificate, privateKey }
    : undefined
}

function readCameraKey(stored: Record<string, unknown>): CameraKeyPayload | undefined {
  const key = readBytes(stored.cameraKey)
  const keyNumber = readNumber(stored.keyNumber)

  return key && keyNumber !== undefined
    ? { key, keyNumber }
    : undefined
}

function readPublishingPoint(stored: Record<string, unknown>): CameraRecordingPublishingPointPayload | undefined {
  const { serverCAs, url } = stored

  if (typeof url !== 'string' || !Array.isArray(serverCAs)) {
    return undefined
  }

  const certificates = serverCAs.map(readBytes)

  if (!certificates.every(certificate => certificate !== undefined)) {
    return undefined
  }

  return {
    serverCACertificates: certificates.map(certificate => ({ certificate })),
    url,
  }
}

/* Reads one part of a stored entry into the entry being loaded. A part whose fields are all absent is simply not there; a part missing a field or holding
 * one that does not read is left out, the caller's function told the part's name alone, because the stored values are key material and a hub's token.
 */
function readPart<Part extends keyof RecordingProvisioningEntry>(
  entry: RecordingProvisioningEntry,
  stored: Record<string, unknown>,
  part: Part,
  fields: readonly (keyof StoredEntry)[],
  read: (stored: Record<string, unknown>) => RecordingProvisioningEntry[Part] | undefined,
  unreadable?: (part: keyof RecordingProvisioningEntry) => void,
): void {
  if (!fields.some(field => Object.hasOwn(stored, field))) {
    return
  }

  const value = read(stored)

  if (value === undefined) {
    unreadable?.(part)

    return
  }

  entry[part] = value
}

/**
 * The synchronous record of each camera's recording provisioning package: the hub-issued credential, the Camera Key, the publishing point, and the
 * high-water marks of the event sequence counter and the clip number. Losing the hub-issued identity keeps recording dark until the Home app provisions
 * again, which is why it is written as soon as it changes, never postponed, and it outlives any controller. It is removed only with its accessory's data or its own
 * entry, and cleared to its marks at an unpairing, when its camera leaves its bridge and when its camera starts without the camera capabilities block:
 * its credentials and its Camera Key go and its marks stay.
 *
 * One file per publishing username, as `AccessoryInfo` keys its record, holds every camera's entry by accessory UUID, because bridged cameras share their
 * bridge's username. A write that would leave the file as it is writes nothing, because a hub repeats an empty clear about every half minute on a camera
 * whose recording is off. Stored data never makes a read throw: a part that does not read is left out.
 */
export class RecordingProvisioning {
  /**
   * The storage key of a username's record, like "RecordingProvisioning.CC223DE3CEF3.json".
   * @param username - The publishing username.
   * @returns The key.
   */
  static persistKey(username: MacAddress): string {
    return format('RecordingProvisioning.%s.json', username.replace(/:/g, '').toUpperCase())
  }

  /**
   * Reads a camera's stored entry, each part on its own.
   * @param username - The publishing username.
   * @param accessoryUUID - The camera's accessory UUID.
   * @param unreadable - Told the name of each part the entry holds and leaves out, since it does not read, and never its values.
   * @returns The entry's readable parts, or `undefined` when none reads.
   */
  static load(username: MacAddress, accessoryUUID: string, unreadable?: (part: keyof RecordingProvisioningEntry) => void): RecordingProvisioningEntry | undefined {
    const stored = storedAccessories(RecordingProvisioning.persistKey(username))[accessoryUUID]

    if (!isRecord(stored)) {
      return undefined
    }

    const entry: RecordingProvisioningEntry = {}

    readPart(entry, stored, 'credential', ['ca', 'certificate', 'privateKey'], readCredential, unreadable)
    readPart(entry, stored, 'cameraKey', ['cameraKey', 'keyNumber'], readCameraKey, unreadable)
    readPart(entry, stored, 'publishingPoint', ['url', 'serverCAs'], readPublishingPoint, unreadable)
    readPart(entry, stored, 'sequenceMark', ['sequenceMark'], ({ sequenceMark }) => readNumber(sequenceMark), unreadable)
    readPart(entry, stored, 'clipMark', ['clipMark'], ({ clipMark }) => readNumber(clipMark), unreadable)

    return Object.keys(entry).length === 0
      ? undefined
      : entry
  }

  /**
   * Replaces a camera's stored entry and writes it at once. An entry with no part removes the camera's entry as {@link removeEntry} does.
   * @param username - The publishing username.
   * @param accessoryUUID - The camera's accessory UUID.
   * @param entry - The whole entry.
   */
  static save(username: MacAddress, accessoryUUID: string, entry: RecordingProvisioningEntry): void {
    const serialized = serialize(entry)

    if (Object.keys(serialized).length === 0) {
      RecordingProvisioning.removeEntry(username, accessoryUUID)

      return
    }

    const key = RecordingProvisioning.persistKey(username)

    writeEntry(key, storedAccessories(key), accessoryUUID, serialized)
  }

  /**
   * Writes a camera's high-water marks into its stored entry as it stands and at once, every other part left as stored and none of them read. A mark
   * that moves outside a hub's write never writes back a part the record does not hold. A mark not given leaves the stored one as it is, and a write
   * that would leave the record as it is writes nothing.
   * @param username - The publishing username.
   * @param accessoryUUID - The camera's accessory UUID.
   * @param marks - The sequence mark and the clip mark.
   */
  static saveMarks(username: MacAddress, accessoryUUID: string, marks: Pick<RecordingProvisioningEntry, 'clipMark' | 'sequenceMark'>): void {
    const key = RecordingProvisioning.persistKey(username)
    const accessories = storedAccessories(key)
    const stored = accessories[accessoryUUID]
    const entry = {
      ...(isRecord(stored)
        ? stored
        : {}),
      ...serialize(marks),
    }

    if (Object.keys(entry).length === 0) {
      return
    }

    writeEntry(key, accessories, accessoryUUID, entry)
  }

  /**
   * Removes a camera's stored entry, and the username's file once it holds no entry.
   * @param username - The publishing username.
   * @param accessoryUUID - The camera's accessory UUID.
   */
  static removeEntry(username: MacAddress, accessoryUUID: string): void {
    const key = RecordingProvisioning.persistKey(username)
    const accessories = storedAccessories(key)

    if (!Object.hasOwn(accessories, accessoryUUID)) {
      return
    }

    const remaining = Object.fromEntries(Object.entries(accessories).filter(([uuid]) => uuid !== accessoryUUID))

    if (Object.keys(remaining).length === 0) {
      HAPStorage.storage().removeItemSync(key)

      return
    }

    HAPStorage.storage().setItemSync(key, { accessories: remaining })
  }

  /**
   * Strips a camera's entry, or every camera's entry under a username when no camera is named, to its high-water marks, as an unpairing, a camera
   * leaving its bridge and a camera starting without the camera capabilities block each clear what the hubs provisioned, its credentials and its Camera
   * Key going. The marks stay so no number is used twice, because the service keeps a camera's session folders and a plugin may add the same camera back.
   * An entry left with no mark is removed, and the file once it holds no entry. A clear that changes nothing writes nothing.
   * @param username - The publishing username.
   * @param accessoryUUID - The camera's accessory UUID, leaving every other camera's entry as it is.
   */
  static clearProvisioning(username: MacAddress, accessoryUUID?: string): void {
    const key = RecordingProvisioning.persistKey(username)
    const accessories = storedAccessories(key)
    const cleared: Record<string, unknown> = {}

    for (const [uuid, stored] of Object.entries(accessories)) {
      if ((accessoryUUID !== undefined) && (uuid !== accessoryUUID)) {
        cleared[uuid] = stored

        continue
      }

      const marks = marksOf(stored)

      if (Object.keys(marks).length > 0) {
        cleared[uuid] = marks
      }
    }

    if (isDeepStrictEqual(cleared, accessories)) {
      return
    }

    if (Object.keys(cleared).length === 0) {
      HAPStorage.storage().removeItemSync(key)

      return
    }

    HAPStorage.storage().setItemSync(key, { accessories: cleared })
  }

  /**
   * Removes a username's whole record, every camera's entry with it.
   * @param username - The publishing username.
   */
  static remove(username: MacAddress): void {
    HAPStorage.storage().removeItemSync(RecordingProvisioning.persistKey(username))
  }
}
