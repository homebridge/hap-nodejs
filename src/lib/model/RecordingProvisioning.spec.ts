import type { RecordingProvisioningEntry } from './RecordingProvisioning.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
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
    mock.reset()
  })

  it('keys a username\'s record as AccessoryInfo keys its own', () => {
    assert.equal(KEY, 'RecordingProvisioning.0EAEFC457B91.json')
  })

  it('round trips a full entry exactly, storing strings only', () => {
    const entry = fullEntry()

    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, entry)

    const stored = HAPStorage.storage().getItem(KEY)
    const loaded = RecordingProvisioning.load(USERNAME, FIRST_CAMERA)

    assert.equal(leaves(stored).every(leaf => typeof leaf === 'string'), true)
    assert.partialDeepStrictEqual(stored.accessories[FIRST_CAMERA], {
      clipMark: '18446744073709551615',
      keyNumber: '18446744073709551615',
      sequenceMark: '18446744073709551615',
    })
    assert.deepEqual(loaded?.credential?.ca, entry.credential?.ca)
    assert.deepEqual(loaded?.credential?.certificate, entry.credential?.certificate)
    assert.equal(loaded?.credential?.privateKey.equals(entry.credential!.privateKey), true)
    assert.deepEqual(loaded?.cameraKey, entry.cameraKey)
    assert.deepEqual(loaded?.publishingPoint, entry.publishingPoint)
    assert.equal(loaded?.sequenceMark, MAX64)
    assert.equal(loaded?.clipMark, MAX64)
  })

  it('round trips partial entries as given', () => {
    const { credential } = fullEntry()

    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { clipMark: 7n, sequenceMark: 0n })
    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, { credential })

    assert.deepEqual(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), { clipMark: 7n, sequenceMark: 0n })
    assert.deepEqual(Object.keys(RecordingProvisioning.load(USERNAME, SECOND_CAMERA)!), ['credential'])
  })

  it('writes nothing for a save or removal that would leave the record as it is', async () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, fullEntry())

    const entry = fullEntry()

    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, entry)

    const setItem = mock.method(HAPStorage.storage(), 'setItem')
    const removeItem = mock.method(HAPStorage.storage(), 'removeItem')

    await RecordingProvisioning.save(USERNAME, SECOND_CAMERA, entry)
    await RecordingProvisioning.save(USERNAME, 'a1b2c3d4-0000-4000-8000-000000000009', {})
    await RecordingProvisioning.removeEntry(USERNAME, 'a1b2c3d4-0000-4000-8000-000000000009')

    assert.equal(setItem.mock.callCount(), 0)
    assert.equal(removeItem.mock.callCount(), 0)
  })

  it('removes the file when an empty entry is saved for the only stored camera', async () => {
    await RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })

    const setItem = mock.method(HAPStorage.storage(), 'setItem')
    const removeItem = mock.method(HAPStorage.storage(), 'removeItem')

    await RecordingProvisioning.save(USERNAME, FIRST_CAMERA, {})

    assert.equal(setItem.mock.callCount(), 0)
    assert.deepEqual(callArguments(removeItem), [
      [KEY],
    ])
    assert.equal(HAPStorage.storage().getItem(KEY), undefined)
    assert.equal(storedText(KEY), undefined)
  })

  it('writes again after a failed write, the store\'s own copy left as it was', async () => {
    await RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })
    const before = storedText(KEY)
    let failing: ReturnType<typeof failWrites> | undefined

    // The store's own copy is the file, which keeps the record as stored, while memory holds the state the failed write left wanted.
    try {
      failing = failWrites(KEY, 'ENOSPC')
      await assert.rejects(RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 2n }), { code: 'ENOSPC' })
      assert.equal(storedText(KEY), before)
      assert.deepEqual(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), { sequenceMark: 2n })
    } finally {
      failing?.restore()
    }

    // The same save made again writes the state the failed write left wanted.
    await RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 2n })

    assert.equal(failing!.attempts(), 1)
    assert.deepEqual(JSON.parse(storedText(KEY)!).accessories[FIRST_CAMERA], { sequenceMark: '2' })
  })

  it('removes an entry again after a failed removal, the store\'s own copy left as it was', async () => {
    await RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })
    await RecordingProvisioning.save(USERNAME, SECOND_CAMERA, { sequenceMark: 2n })
    const before = storedText(KEY)
    let failing: ReturnType<typeof failWrites> | undefined

    // The store's own copy is the file, which keeps the record as stored, while memory holds the state the failed removal left wanted.
    try {
      failing = failWrites(KEY, 'ENOSPC')
      await assert.rejects(RecordingProvisioning.removeEntry(USERNAME, FIRST_CAMERA), { code: 'ENOSPC' })
      assert.equal(storedText(KEY), before)
      assert.equal(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), undefined)
    } finally {
      failing?.restore()
    }

    await RecordingProvisioning.removeEntry(USERNAME, FIRST_CAMERA)

    assert.equal(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), undefined)
    assert.deepEqual(RecordingProvisioning.load(USERNAME, SECOND_CAMERA), { sequenceMark: 2n })
    assert.deepEqual(Object.keys(JSON.parse(storedText(KEY)!).accessories), [SECOND_CAMERA])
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

    assert.deepEqual(HAPStorage.storage().getItem(KEY).accessories, {
      [FIRST_CAMERA]: { ...unreadable, clipMark: '4', sequenceMark: '5' },
      [SECOND_CAMERA]: { clipMark: '3' },
    })
  })

  it('writes a marks-only entry for a camera with none, keeps a stored mark it is not given, and writes nothing when the marks are as stored', async () => {
    RecordingProvisioning.saveMarks(USERNAME, FIRST_CAMERA, { clipMark: 2n, sequenceMark: 1n })

    assert.deepEqual(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), { clipMark: 2n, sequenceMark: 1n })

    RecordingProvisioning.saveMarks(USERNAME, FIRST_CAMERA, { sequenceMark: 6n })

    assert.deepEqual(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), { clipMark: 2n, sequenceMark: 6n })

    const setItem = mock.method(HAPStorage.storage(), 'setItem')

    await RecordingProvisioning.saveMarks(USERNAME, FIRST_CAMERA, { clipMark: 2n, sequenceMark: 6n })
    await RecordingProvisioning.saveMarks(USERNAME, SECOND_CAMERA, {})

    assert.equal(setItem.mock.callCount(), 0)
    assert.equal(RecordingProvisioning.load(USERNAME, SECOND_CAMERA), undefined)
  })

  it('throws at a mark write that fails, the store\'s own copy left as it was', async () => {
    await RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })
    const before = storedText(KEY)
    let failing: ReturnType<typeof failWrites> | undefined

    // The store's own copy is the file, which keeps the record as stored, while memory holds the state the failed write left wanted.
    try {
      failing = failWrites(KEY, 'ENOSPC')
      await assert.rejects(RecordingProvisioning.saveMarks(USERNAME, FIRST_CAMERA, { sequenceMark: 2n }), { code: 'ENOSPC' })
      assert.equal(storedText(KEY), before)
      assert.deepEqual(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), { sequenceMark: 2n })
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
        assert.equal(storedText(KEY), before)
      } finally {
        failing?.restore()
      }

      // Memory already holds the clear, which leaves the same clear made again unchanged: it answers the record's retried write.
      await RecordingProvisioning.clearProvisioning(USERNAME)

      assert.equal(failing!.attempts(), 1)
      assert.deepEqual(JSON.parse(storedText(KEY)!).accessories[FIRST_CAMERA], {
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

    assert.deepEqual(Object.keys(HAPStorage.storage().getItem(KEY).accessories), [FIRST_CAMERA, SECOND_CAMERA])

    RecordingProvisioning.removeEntry(USERNAME, FIRST_CAMERA)

    assert.equal(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), undefined)
    assert.deepEqual(RecordingProvisioning.load(USERNAME, SECOND_CAMERA), { sequenceMark: 2n })

    RecordingProvisioning.removeEntry(USERNAME, SECOND_CAMERA)

    assert.equal(HAPStorage.storage().getItem(KEY), undefined)
  })

  it('clears every camera\'s entry under a username to its marks', () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, fullEntry())
    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, {
      ...fullEntry(),
      clipMark: 7n,
      sequenceMark: undefined,
    })

    RecordingProvisioning.clearProvisioning(USERNAME)

    assert.deepEqual(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), { clipMark: MAX64, sequenceMark: MAX64 })
    assert.deepEqual(RecordingProvisioning.load(USERNAME, SECOND_CAMERA), { clipMark: 7n })
  })

  it('clears one camera\'s entry to its marks and leaves another camera\'s whole', async () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, fullEntry())
    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, fullEntry())
    const neighbor = structuredClone(HAPStorage.storage().getItem(KEY).accessories[SECOND_CAMERA])

    RecordingProvisioning.clearProvisioning(USERNAME, FIRST_CAMERA)

    assert.deepEqual(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), { clipMark: MAX64, sequenceMark: MAX64 })
    assert.deepEqual(HAPStorage.storage().getItem(KEY).accessories[SECOND_CAMERA], neighbor)

    const setItem = mock.method(HAPStorage.storage(), 'setItem')

    await RecordingProvisioning.clearProvisioning(USERNAME, FIRST_CAMERA)
    await RecordingProvisioning.clearProvisioning(USERNAME, 'a1b2c3d4-0000-4000-8000-000000000003')

    assert.equal(setItem.mock.callCount(), 0)
  })

  it('writes nothing for a clear that leaves the record as it is', async () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { clipMark: 1n, sequenceMark: 2n })

    const setItem = mock.method(HAPStorage.storage(), 'setItem')
    const removeItem = mock.method(HAPStorage.storage(), 'removeItem')

    await RecordingProvisioning.clearProvisioning(USERNAME)
    await RecordingProvisioning.clearProvisioning('0E:AE:FC:45:7B:99')

    assert.equal(setItem.mock.callCount(), 0)
    assert.equal(removeItem.mock.callCount(), 0)
    assert.deepEqual(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), { clipMark: 1n, sequenceMark: 2n })
  })

  it('removes an entry a clear leaves with no mark, and the file once no entry is left', async () => {
    const { cameraKey, credential, publishingPoint } = fullEntry()
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { cameraKey, credential, publishingPoint })
    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, { publishingPoint, sequenceMark: 3n })

    RecordingProvisioning.clearProvisioning(USERNAME)

    assert.equal(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), undefined)
    assert.deepEqual(Object.keys(HAPStorage.storage().getItem(KEY).accessories), [SECOND_CAMERA])

    RecordingProvisioning.save(USERNAME, SECOND_CAMERA, { publishingPoint })
    const removeItem = mock.method(HAPStorage.storage(), 'removeItem')

    await RecordingProvisioning.clearProvisioning(USERNAME)

    assert.deepEqual(callArguments(removeItem), [
      [KEY],
    ])
    assert.equal(HAPStorage.storage().getItem(KEY), undefined)
    assert.equal(storedText(KEY), undefined)
  })

  it('is removed by username, through its own removal and with the accessory\'s data', () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })
    RecordingProvisioning.remove(USERNAME)

    assert.equal(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), undefined)

    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })
    void Accessory.cleanupAccessoryData(USERNAME)

    assert.equal(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), undefined)
  })

  it('loads a missing username or camera as undefined', () => {
    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })

    assert.equal(RecordingProvisioning.load('0E:AE:FC:45:7B:92', FIRST_CAMERA), undefined)
    assert.equal(RecordingProvisioning.load(USERNAME, SECOND_CAMERA), undefined)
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

    assert.deepEqual(Object.keys(unreadableKey!).sort(), [
      'cameraKey',
      'clipMark',
      'publishingPoint',
      'sequenceMark',
    ])
    assert.equal(RecordingProvisioning.load(USERNAME, 'a1b2c3d4-0000-4000-8000-000000000004'), undefined)
    assert.equal(negativeMark?.sequenceMark, undefined)
    assert.equal(negativeMark?.clipMark, MAX64)
    assert.equal(malformedCA?.credential, undefined)
    assert.equal(malformedCA?.sequenceMark, MAX64)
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

    assert.deepEqual(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), { clipMark: MAX64 })
  })

  it('reads a stored value without an accessories object as an empty record in every method', () => {
    HAPStorage.storage().setItemSync(KEY, { accessories: 'unreadable' })

    assert.equal(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), undefined)
    assert.doesNotThrow(() => RecordingProvisioning.removeEntry(USERNAME, FIRST_CAMERA))

    RecordingProvisioning.save(USERNAME, FIRST_CAMERA, { sequenceMark: 1n })

    assert.deepEqual(RecordingProvisioning.load(USERNAME, FIRST_CAMERA), { sequenceMark: 1n })
    assert.deepEqual(Object.keys(HAPStorage.storage().getItem(KEY).accessories), [FIRST_CAMERA])
  })
})
