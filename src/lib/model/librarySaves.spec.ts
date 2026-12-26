import type { SerializableController } from '../controller/index.js'

import { Buffer } from 'node:buffer'
import { performance } from 'node:perf_hooks'
import { describe, it } from 'node:test'

import { expect } from 'vitest'

import { slowDrive, storedText, watchFileCalls } from '../../test-utils/storeFixtures.js'
import { Accessory } from '../Accessory.js'
import * as uuid from '../util/uuid.js'
import { AccessoryInfo } from './AccessoryInfo.js'
import { ControllerStorage } from './ControllerStorage.js'
import { HAPStorage } from './HAPStorage.js'
import { IdentifierCache } from './IdentifierCache.js'
import { RecordingProvisioning } from './RecordingProvisioning.js'

const CAMERA = 'd1b2c3d4-0000-4000-8000-000000000001'
const CAMERA_KEY = {
  key: Buffer.alloc(32, 0x5A),
  keyNumber: 1n,
}

// The interval of the stand-in for a camera's frame pacer, and how late a tick of it may come while the library saves.
const PACER_INTERVAL = 10
const LATENESS_LIMIT = 50

// How often a row that reads the pacer tries before it fails.
const TRIES = 3

// Every record the library saves under one username, and a controller's state change, which its storage saves at the end of the turn.
interface Records {
  readonly cache: IdentifierCache
  readonly change: () => void
  readonly info: AccessoryInfo
  readonly username: string
}

/* Creates every record the library saves under the username and puts each on disk, before a row watches or slows the saves after them: the pairing
 * record, the identifier cache, the controller file and the provisioning record. The library version is read here too, once, as the configuration
 * check reads it, and never again while the process runs.
 */
async function created(username: string): Promise<Records> {
  const info = AccessoryInfo.create(username)
  const cache = new IdentifierCache(username)
  const accessory = new Accessory('Saves', uuid.generate(`library saves ${username}`))
  let delegate: (() => void) | undefined
  let state = 0

  // A controller whose every change reports to its storage, as a controller does when a characteristic changes.
  const controller = {
    controllerId: () => 'saves',
    deserialize: () => undefined,
    serialize: () => ({ state }),
    setupStateChangeDelegate: (next?: () => void) => {
      delegate = next
    },
  } as unknown as SerializableController
  const change = (): void => {
    state++
    delegate?.()
  }

  accessory.controllerStorage.trackController(controller)
  accessory.controllerStorage.load(username)
  info.checkForCurrentConfigurationNumberIncrement([], true)
  cache.getAID('accessory')
  change()
  await Promise.all([
    info.save(),
    cache.save(),
    RecordingProvisioning.save(username, CAMERA, { clipMark: 1n, sequenceMark: 1n }),
  ])
  // the controller's change saves at the end of this turn
  await Promise.resolve()
  await HAPStorage.storage().idle()

  return { cache, change, info, username }
}

/* Makes a row's saves on a slowed drive under a stand-in for a camera's frame pacer, and answers how late each tick came. The store's idle, which waits
 * for every slowed write, is awaited inside the pacer's window.
 */
async function pacerLateness(saves: () => Promise<void> | void): Promise<number[]> {
  const lateness: number[] = []
  let drive: ReturnType<typeof slowDrive> | undefined
  let pacer: ReturnType<typeof setInterval> | undefined

  try {
    drive = slowDrive(100)

    let last = performance.now()

    pacer = setInterval(() => {
      const now = performance.now()

      lateness.push(now - last - PACER_INTERVAL)
      last = now
    }, PACER_INTERVAL)

    await saves()
    await HAPStorage.storage().idle()
  } finally {
    clearInterval(pacer)
    drive?.restore()
  }

  return lateness
}

/* Runs a row's whole body again after a failed try, and fails with what the last of its tries threw. A row that reads the pacer fails only where every try
 * fails: a save that blocks the calling thread makes every try late, and a busy machine does not.
 */
function tried(body: () => Promise<void>): () => Promise<void> {
  return async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await body()
      } catch (error) {
        if (attempt === TRIES) {
          throw error
        }
      }
    }
  }
}

describe('the library\'s saves', () => {
  it('make no synchronous file call on the calling thread, each through its real path to the disk', async () => {
    const { cache, change, info, username } = await created('0E:AE:FC:45:7B:A1')
    let watch: ReturnType<typeof watchFileCalls> | undefined
    let calls: string[] = []

    try {
      watch = watchFileCalls()
      info.displayName = 'Watched'
      await info.save()
      cache.getAID('watched accessory')
      await cache.save()
      await RecordingProvisioning.save(username, CAMERA, { cameraKey: CAMERA_KEY, clipMark: 2n, sequenceMark: 2n })
      await RecordingProvisioning.saveMarks(username, CAMERA, { clipMark: 3n, sequenceMark: 3n })
      await RecordingProvisioning.clearProvisioning(username)
      change()
      // the change's save is made at the end of the turn, and it is on disk once its record settles
      await Promise.resolve()
      await HAPStorage.storage().settled(ControllerStorage.persistKey(username))
      await HAPStorage.storage().idle()
      calls = watch.calls()
    } finally {
      watch?.restore()
    }

    // Every call went to Node's file threads, and the watch reached the store's own calls.
    expect(calls.filter(name => !name.startsWith('promises.'))).toEqual([])
    expect(calls).toEqual(expect.arrayContaining(['promises.open', 'promises.rename']))
  })

  it('keep a 10 ms pacer within 50 ms of each tick through a burst of every library save on a drive slowed to 100 ms a call', { timeout: 60000 }, tried(async () => {
    const { cache, change, info, username } = await created('0E:AE:FC:45:7B:A2')

    // The burst is made in one turn, the controller's change saving at the end of it.
    const lateness = await pacerLateness(async () => {
      info.displayName = 'Slowed'
      void info.save()
      cache.getAID('slowed accessory')
      void cache.save()
      void RecordingProvisioning.save(username, CAMERA, { cameraKey: CAMERA_KEY, clipMark: 2n, sequenceMark: 2n })
      void RecordingProvisioning.saveMarks(username, CAMERA, { clipMark: 3n, sequenceMark: 3n })
      change()
      await Promise.resolve()
    })

    expect(lateness.length).toBeGreaterThan(LATENESS_LIMIT / PACER_INTERVAL)
    expect(Math.max(...lateness)).toBeLessThan(LATENESS_LIMIT)
  }))

  it('make no synchronous file call on the calling thread at the removal of the pairing record, the identifier cache and the provisioning record, each '
    + 'through its real path to the disk', async () => {
    const { username } = await created('0E:AE:FC:45:7B:A3')
    const keys = [
      AccessoryInfo.persistKey(username),
      IdentifierCache.persistKey(username),
      RecordingProvisioning.persistKey(username),
    ]
    let watch: ReturnType<typeof watchFileCalls> | undefined
    let calls: string[] = []

    try {
      watch = watchFileCalls()
      await Promise.all([
        AccessoryInfo.remove(username),
        IdentifierCache.remove(username),
        RecordingProvisioning.remove(username),
      ])
      calls = watch.calls()
    } finally {
      watch?.restore()
    }

    // Every call went to Node's file threads, and each record's file is gone.
    expect(calls.filter(name => !name.startsWith('promises.'))).toEqual([])
    expect(calls).toContain('promises.rm')
    expect(keys.map(key => storedText(key))).toEqual([undefined, undefined, undefined])
  })

  it('keep a 10 ms pacer within 50 ms of each tick through the removal of the pairing record, the identifier cache and the provisioning record on a drive '
    + 'slowed to 100 ms a call', { timeout: 60000 }, tried(async () => {
    const { username } = await created('0E:AE:FC:45:7B:A4')

    // The removals are made in one turn.
    const lateness = await pacerLateness(() => {
      void AccessoryInfo.remove(username)
      void IdentifierCache.remove(username)
      void RecordingProvisioning.remove(username)
    })

    expect(lateness.length).toBeGreaterThan(LATENESS_LIMIT / PACER_INTERVAL)
    expect(Math.max(...lateness)).toBeLessThan(LATENESS_LIMIT)
  }))
})
