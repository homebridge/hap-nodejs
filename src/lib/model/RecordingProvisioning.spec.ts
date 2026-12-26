import type { RecordingProvisioningEntry } from './RecordingProvisioning.js'

import { Buffer } from 'node:buffer'
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { expect, vi } from 'vitest'

import { failWrites, storedText } from '../../test-utils/storeFixtures.js'
import { Accessory } from '../Accessory.js'
import { HAPStorage } from './HAPStorage.js'
import { RecordingProvisioning } from './RecordingProvisioning.js'

const USERNAME = '0E:AE:FC:45:7B:91'
const KEY = RecordingProvisioning.persistKey(USERNAME)
const FIRST_CAMERA = 'a1b2c3d4-0000-4000-8000-000000000001'
const SECOND_CAMERA = 'a1b2c3d4-0000-4000-8000-000000000002'
const MAX64 = 2n ** 64n - 1n

function fullEntry(): RecordingProvisioningEntry {
  return {
    cameraKey: {
      key: Buffer.alloc(32, 0x5A),
      keyNumber: MAX64,
    },
    clipMark: MAX64,
    credential: {
      ca: Buffer.from('3082ca', 'hex'),
      certificate: Buffer.from('3082ce', 'hex'),
      privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey,
    },
    publishingPoint: {
      serverCACertificates: ['3082a1', '3082a2'].map(hex => ({
        certificate: Buffer.from(hex, 'hex'),
      })),
      url: 'https://ingest.example/v1/token/',
    },
    sequenceMark: MAX64,
  }
}

// Every value a stored record holds, nested or not, which lets a row see that only strings reach the store.
function leaves(value: unknown): unknown[] {
  return typeof value === 'object' && value !== null
    ? Object.values(value).flatMap(leaves)
    : [value]
}

describe('recordingProvisioning', () => {
  beforeEach(async () => {
    await RecordingProvisioning.remove(USERNAME)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keys a username\'s record as AccessoryInfo keys its own', () => {
    expect(KEY).toBe('RecordingProvisioning.0EAEFC457B91.json')
  })

  it('round trips a full entry exactly, storing strings only', () => {
    const entry = fullEntry()

    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, entry)

    const stored = HAPStorage.storage().getItem(KEY)
    const loaded = RecordingProvisioning.load(USERNAME, FIRST_CAMERA)

    expect(leaves(stored).every(leaf => typeof leaf === 'string')).toBe(true)
    expect(stored.accessories[FIRST_CAMERA]).toMatchObject({
      clipMark: '18446744073709551615',
      keyNumber: '18446744073709551615',
      sequenceMark: '18446744073709551615',
    })
    expect(loaded?.credential?.ca).toEqual(entry.credential?.ca)
    expect(loaded?.credential?.certificate).toEqual(entry.credential?.certificate)
    expect(loaded?.credential?.privateKey.equals(entry.credential!.privateKey)).toBe(true)
    expect(loaded?.cameraKey).toEqual(entry.cameraKey)
    expect(loaded?.publishingPoint).toEqual(entry.publishingPoint)
    expect(loaded?.sequenceMark).toBe(MAX64)
    expect(loaded?.clipMark).toBe(MAX64)
  })

  it('round trips partial entries as given', () => {
    const { credential } = fullEntry()

    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { clipMark: 7n, sequenceMark: 0n })
    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, { credential })

    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toStrictEqual({ clipMark: 7n, sequenceMark: 0n })
    expect(Object.keys(RecordingProvisioning.load(USERNAME, SECOND_CAMERA)!)).toEqual(['credential'])
  })

  it('writes nothing for a save or removal that would leave the record as it is', async () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, fullEntry())

    const entry = fullEntry()

    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, entry)

    const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')
    const removeItem = vi.spyOn(HAPStorage.storage(), 'removeItem')

    await RecordingProvisioning.save(USERNAME, SECOND_CAMERA, entry)
    await RecordingProvisioning.save(USERNAME, 'a1b2c3d4-0000-4000-8000-000000000009', {})
    await RecordingProvisioning.removeEntry(USERNAME, 'a1b2c3d4-0000-4000-8000-000000000009')

    expect(setItem).not.toHaveBeenCalled()
    expect(removeItem).not.toHaveBeenCalled()
  })

  it('removes the file when an empty entry is saved for the only stored camera', async () => {
    await RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })

    const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')
    const removeItem = vi.spyOn(HAPStorage.storage(), 'removeItem')

    await RecordingProvisioning.save(USERNAME, FIRST_CAMERA, {})

    expect(setItem).not.toHaveBeenCalled()
    expect(removeItem).toHaveBeenCalledExactlyOnceWith(KEY)
    expect(HAPStorage.storage().getItem(KEY)).toBeUndefined()
    expect(storedText(KEY)).toBeUndefined()
  })

  it('writes again after a failed write, the store\'s own copy left as it was', async () => {
    await RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })
    const before = storedText(KEY)
    let failing: ReturnType<typeof failWrites> | undefined

    // The store's own copy is the file, which keeps the record as stored, while memory holds the state the failed write left wanted.
    try {
      failing = failWrites(KEY, 'ENOSPC')
      await expect(RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 2n })).rejects.toMatchObject({ code: 'ENOSPC' })
      expect(storedText(KEY)).toBe(before)
      expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toStrictEqual({ sequenceMark: 2n })
    } finally {
      failing?.restore()
    }

    // The same save made again writes the state the failed write left wanted.
    await RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 2n })

    expect(failing!.attempts()).toBe(1)
    expect(JSON.parse(storedText(KEY)!).accessories[FIRST_CAMERA]).toStrictEqual({ sequenceMark: '2' })
  })

  it('removes an entry again after a failed removal, the store\'s own copy left as it was', async () => {
    await RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })
    await RecordingProvisioning.save(USERNAME, SECOND_CAMERA, { sequenceMark: 2n })
    const before = storedText(KEY)
    let failing: ReturnType<typeof failWrites> | undefined

    // The store's own copy is the file, which keeps the record as stored, while memory holds the state the failed removal left wanted.
    try {
      failing = failWrites(KEY, 'ENOSPC')
      await expect(RecordingProvisioning.removeEntry(USERNAME, FIRST_CAMERA)).rejects.toMatchObject({ code: 'ENOSPC' })
      expect(storedText(KEY)).toBe(before)
      expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toBeUndefined()
    } finally {
      failing?.restore()
    }

    await RecordingProvisioning.removeEntry(USERNAME, FIRST_CAMERA)

    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toBeUndefined()
    expect(RecordingProvisioning.load(USERNAME, SECOND_CAMERA)).toStrictEqual({ sequenceMark: 2n })
    expect(Object.keys(JSON.parse(storedText(KEY)!).accessories)).toEqual([SECOND_CAMERA])
  })

  it('writes a camera\'s marks into its stored entry as it stands, every other part left as stored, an unreadable one among them', () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, fullEntry())
    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, { clipMark: 3n })

    const { accessories } = HAPStorage.storage().getItem(KEY)
    const unreadable = { ...accessories[FIRST_CAMERA], privateKey: 'not a key' }

    HAPStorage.storage().setItemSync(KEY, {
      accessories: {
        ...accessories,
        [FIRST_CAMERA]: unreadable,
      },
    })
    RecordingProvisioning.saveMarks(USERNAME, FIRST_CAMERA, { clipMark: 4n, sequenceMark: 5n })

    expect(HAPStorage.storage().getItem(KEY).accessories).toStrictEqual({
      [FIRST_CAMERA]: { ...unreadable, clipMark: '4', sequenceMark: '5' },
      [SECOND_CAMERA]: { clipMark: '3' },
    })
  })

  it('writes a marks-only entry for a camera with none, keeps a stored mark it is not given, and writes nothing when the marks are as stored', async () => {
    RecordingProvisioning.saveMarks(USERNAME, FIRST_CAMERA, { clipMark: 2n, sequenceMark: 1n })

    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toStrictEqual({ clipMark: 2n, sequenceMark: 1n })

    RecordingProvisioning.saveMarks(USERNAME, FIRST_CAMERA, { sequenceMark: 6n })

    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toStrictEqual({ clipMark: 2n, sequenceMark: 6n })

    const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')

    await RecordingProvisioning.saveMarks(USERNAME, FIRST_CAMERA, { clipMark: 2n, sequenceMark: 6n })
    await RecordingProvisioning.saveMarks(USERNAME, SECOND_CAMERA, {})

    expect(setItem).not.toHaveBeenCalled()
    expect(RecordingProvisioning.load(USERNAME, SECOND_CAMERA)).toBeUndefined()
  })

  it('throws at a mark write that fails, the store\'s own copy left as it was', async () => {
    await RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })
    const before = storedText(KEY)
    let failing: ReturnType<typeof failWrites> | undefined

    // The store's own copy is the file, which keeps the record as stored, while memory holds the state the failed write left wanted.
    try {
      failing = failWrites(KEY, 'ENOSPC')
      await expect(RecordingProvisioning.saveMarks(USERNAME, FIRST_CAMERA, { sequenceMark: 2n })).rejects.toMatchObject({ code: 'ENOSPC' })
      expect(storedText(KEY)).toBe(before)
      expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toStrictEqual({ sequenceMark: 2n })
    } finally {
      failing?.restore()
      await HAPStorage.storage().settled(KEY)
    }
  })

  it('tries a failed clear nobody waits on again at the same unchanged clear, which answers the retried write', async () => {
    await RecordingProvisioning.save(USERNAME, FIRST_CAMERA, fullEntry())
    const before = storedText(KEY)
    let failing: ReturnType<typeof failWrites> | undefined

    try {
      // An unpairing's clear, made with nothing waiting on it.
      try {
        failing = failWrites(KEY, 'ENOSPC')
        void RecordingProvisioning.clearProvisioning(USERNAME)
        await HAPStorage.storage().idle()
        expect(storedText(KEY)).toBe(before)
      } finally {
        failing?.restore()
      }

      // Memory already holds the clear, which leaves the same clear made again unchanged: it answers the record's retried write.
      await RecordingProvisioning.clearProvisioning(USERNAME)

      expect(failing!.attempts()).toBe(1)
      expect(JSON.parse(storedText(KEY)!).accessories[FIRST_CAMERA]).toStrictEqual({
        clipMark: String(MAX64),
        sequenceMark: String(MAX64),
      })
    } finally {
      await HAPStorage.storage().settled(KEY)
    }
  })

  it('keeps two cameras of one username in one file and removes them one at a time', () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })
    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, { sequenceMark: 2n })

    expect(Object.keys(HAPStorage.storage().getItem(KEY).accessories)).toEqual([FIRST_CAMERA, SECOND_CAMERA])

    RecordingProvisioning.removeEntry(USERNAME, FIRST_CAMERA)

    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toBeUndefined()
    expect(RecordingProvisioning.load(USERNAME, SECOND_CAMERA)).toStrictEqual({ sequenceMark: 2n })

    RecordingProvisioning.removeEntry(USERNAME, SECOND_CAMERA)

    expect(HAPStorage.storage().getItem(KEY)).toBeUndefined()
  })

  it('clears every camera\'s entry under a username to its marks', () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, fullEntry())
    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, {
      ...fullEntry(),
      clipMark: 7n,
      sequenceMark: undefined,
    })

    RecordingProvisioning.clearProvisioning(USERNAME)

    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toStrictEqual({ clipMark: MAX64, sequenceMark: MAX64 })
    expect(RecordingProvisioning.load(USERNAME, SECOND_CAMERA)).toStrictEqual({ clipMark: 7n })
  })

  it('clears one camera\'s entry to its marks and leaves another camera\'s whole', async () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, fullEntry())
    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, fullEntry())
    const neighbor = structuredClone(HAPStorage.storage().getItem(KEY).accessories[SECOND_CAMERA])

    RecordingProvisioning.clearProvisioning(USERNAME, FIRST_CAMERA)

    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toStrictEqual({ clipMark: MAX64, sequenceMark: MAX64 })
    expect(HAPStorage.storage().getItem(KEY).accessories[SECOND_CAMERA]).toStrictEqual(neighbor)

    const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')

    await RecordingProvisioning.clearProvisioning(USERNAME, FIRST_CAMERA)
    await RecordingProvisioning.clearProvisioning(USERNAME, 'a1b2c3d4-0000-4000-8000-000000000003')

    expect(setItem).not.toHaveBeenCalled()
  })

  it('writes nothing for a clear that leaves the record as it is', async () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { clipMark: 1n, sequenceMark: 2n })

    const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')
    const removeItem = vi.spyOn(HAPStorage.storage(), 'removeItem')

    await RecordingProvisioning.clearProvisioning(USERNAME)
    await RecordingProvisioning.clearProvisioning('0E:AE:FC:45:7B:99')

    expect(setItem).not.toHaveBeenCalled()
    expect(removeItem).not.toHaveBeenCalled()
    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toStrictEqual({ clipMark: 1n, sequenceMark: 2n })
  })

  it('removes an entry a clear leaves with no mark, and the file once no entry is left', async () => {
    const { cameraKey, credential, publishingPoint } = fullEntry()
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { cameraKey, credential, publishingPoint })
    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, { publishingPoint, sequenceMark: 3n })

    RecordingProvisioning.clearProvisioning(USERNAME)

    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toBeUndefined()
    expect(Object.keys(HAPStorage.storage().getItem(KEY).accessories)).toEqual([SECOND_CAMERA])

    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, { publishingPoint })
    const removeItem = vi.spyOn(HAPStorage.storage(), 'removeItem')

    await RecordingProvisioning.clearProvisioning(USERNAME)

    expect(removeItem).toHaveBeenCalledExactlyOnceWith(KEY)
    expect(HAPStorage.storage().getItem(KEY)).toBeUndefined()
    expect(storedText(KEY)).toBeUndefined()
  })

  it('is removed by username, through its own removal and with the accessory\'s data', () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })
    RecordingProvisioning.remove(USERNAME)

    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toBeUndefined()

    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })
    Accessory.cleanupAccessoryData(USERNAME)

    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toBeUndefined()
  })

  it('loads a missing username or camera as undefined', () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })

    expect(RecordingProvisioning.load('0E:AE:FC:45:7B:92', FIRST_CAMERA)).toBeUndefined()
    expect(RecordingProvisioning.load(USERNAME, SECOND_CAMERA)).toBeUndefined()
  })

  it('leaves out each unreadable part and never throws on stored data', () => {
    const entry = fullEntry()

    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, entry)

    const stored = HAPStorage.storage().getItem(KEY).accessories[FIRST_CAMERA]

    HAPStorage.storage().setItemSync(KEY, {
      accessories: {
        'a1b2c3d4-0000-4000-8000-000000000003': { ...stored, privateKey: '00' },
        'a1b2c3d4-0000-4000-8000-000000000004': { privateKey: '00' },
        'a1b2c3d4-0000-4000-8000-000000000005': { ...stored, sequenceMark: '-5' },
        'a1b2c3d4-0000-4000-8000-000000000006': { ...stored, ca: 'zz' },
      },
    })

    const unreadableKey = RecordingProvisioning.load(USERNAME, 'a1b2c3d4-0000-4000-8000-000000000003')
    const negativeMark = RecordingProvisioning.load(USERNAME, 'a1b2c3d4-0000-4000-8000-000000000005')
    const malformedCA = RecordingProvisioning.load(USERNAME, 'a1b2c3d4-0000-4000-8000-000000000006')

    expect(Object.keys(unreadableKey!).sort()).toEqual([
      'cameraKey',
      'clipMark',
      'publishingPoint',
      'sequenceMark',
    ])
    expect(RecordingProvisioning.load(USERNAME, 'a1b2c3d4-0000-4000-8000-000000000004')).toBeUndefined()
    expect(negativeMark?.sequenceMark).toBeUndefined()
    expect(negativeMark?.clipMark).toBe(MAX64)
    expect(malformedCA?.credential).toBeUndefined()
    expect(malformedCA?.sequenceMark).toBe(MAX64)
  })

  it('leaves out a stored number past the uint64 range', () => {
    HAPStorage.storage().setItemSync(KEY, {
      accessories: {
        [FIRST_CAMERA]: {
          clipMark: '18446744073709551615',
          sequenceMark: '18446744073709551616',
        },
      },
    })

    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toStrictEqual({ clipMark: MAX64 })
  })

  it('reads a stored value without an accessories object as an empty record in every method', () => {
    HAPStorage.storage().setItemSync(KEY, { accessories: 'unreadable' })

    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toBeUndefined()
    expect(() => RecordingProvisioning.removeEntry(USERNAME, FIRST_CAMERA)).not.toThrow()

    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })

    expect(RecordingProvisioning.load(USERNAME, FIRST_CAMERA)).toStrictEqual({ sequenceMark: 1n })
    expect(Object.keys(HAPStorage.storage().getItem(KEY).accessories)).toEqual([FIRST_CAMERA])
  })
})
