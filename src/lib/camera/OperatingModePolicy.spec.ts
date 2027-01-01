import type { Mock } from 'node:test'

import type { WithUUID } from '../../types.js'
import type { SerializedCharacteristic } from '../Characteristic.js'
import type { CameraGlobalOperatingMode, CameraOperatingMode, CameraRecordingManagement } from '../definitions/index.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { OperatingModeChange, OperatingModeField, OperatingModeState } from './OperatingModePolicy.js'

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
import { Access, Characteristic, CharacteristicEventTypes, Formats, Perms } from '../Characteristic.js'
import { Service, ServiceEventTypes } from '../Service.js'
import { OperatingModePolicy } from './OperatingModePolicy.js'

import '../definitions/index.js'

// The policy's rows run over real services and no controller. Each one reads the policy's own bindings, refresh and derivations.
interface Camera {
  policy: OperatingModePolicy
  recordingManagement: CameraRecordingManagement
  operatingMode: CameraOperatingMode
  global: CameraGlobalOperatingMode
  changes: OperatingModeChange[]
  saves: Mock<(...args: any[]) => any>
}

const HUB = {} as HAPConnection

const PERSISTED_SLICE: OperatingModeState = {
  recordingActive: false,
  recordingAudioActive: false,
  eventSnapshotsActive: true,
  homeKitCameraActive: true,
  periodicSnapshotsActive: true,
}

// The services a recording camera and the global service start with, each characteristic at its field's default.
function services(): Pick<Camera, 'recordingManagement' | 'operatingMode' | 'global'> {
  const recordingManagement = new Service.CameraRecordingManagement('', '')
  recordingManagement.setCharacteristic(Characteristic.Active, false)
  recordingManagement.setCharacteristic(Characteristic.RecordingAudioActive, false)

  const operatingMode = new Service.CameraOperatingMode('', '')
  operatingMode.setCharacteristic(Characteristic.EventSnapshotsActive, true)
  operatingMode.setCharacteristic(Characteristic.HomeKitCameraActive, true)
  operatingMode.setCharacteristic(Characteristic.PeriodicSnapshotsActive, true)

  const global = new Service.CameraGlobalOperatingMode('', '')
  global.setCharacteristic(Characteristic.HomeKitCameraActive, true)
  global.setCharacteristic(Characteristic.StreamingEnabled, true)
  global.setCharacteristic(Characteristic.CameraOperatingModeIndicator, true)

  return { recordingManagement, operatingMode, global }
}

// A policy bound to the recording services and, unless a row leaves it out, the global service, its hook and its delegate recorded, the hook handing each
// change it records to the row's reaction with the camera: a row reads the policy or writes a characteristic as each change arrives.
function camera(
  withGlobal = true,
  prepare: (camera: Omit<Camera, 'policy' | 'changes' | 'saves'>) => void = () => undefined,
  react: (change: OperatingModeChange, camera: Camera) => void = () => undefined,
): Camera {
  const changes: OperatingModeChange[] = []
  const saves = mock.fn()
  const bound = services()
  const made: Camera = {
    policy: new OperatingModePolicy({
      fieldChanged: (change) => {
        changes.push(change)
        react(change, made)
      },
    }),
    changes,
    saves,
    ...bound,
  }

  prepare(bound)
  made.policy.setupStateChangeDelegate(saves)
  made.policy.bindRecording(bound.recordingManagement, bound.operatingMode)
  if (withGlobal) {
    made.policy.bindGlobalOperatingMode(bound.global)
  }

  return made
}

// Gives the legacy and the global operating-mode services every field characteristic each can carry before the policy binds them, getCharacteristic adding
// each one absent.
function addEveryOptional({ operatingMode, global }: Pick<Camera, 'operatingMode' | 'global'>): void {
  for (const optional of [
    Characteristic.CameraOperatingModeIndicator,
    Characteristic.ManuallyDisabled,
    Characteristic.NightVision,
    Characteristic.ThirdPartyCameraActive,
  ]) {
    operatingMode.getCharacteristic(optional)
    global.getCharacteristic(optional)
  }
}

// The listeners on each service and on each of its characteristics, the ones the services add for themselves among them, in a fixed order.
function listenerCounts(...services: Service[]): number[] {
  return services.flatMap(service => [
    service.listenerCount(ServiceEventTypes.SERVICE_CONFIGURATION_CHANGE),
    ...service.characteristics.map(characteristic => characteristic.listenerCount(CharacteristicEventTypes.CHANGE)),
  ])
}

describe('operating-mode policy', () => {
  it('reads an unprojected field as its default through a restore, and serializes nothing for a slice without a global field', () => {
    const changes: OperatingModeChange[] = []
    const saves = mock.fn()
    const policy = new OperatingModePolicy({
      fieldChanged: change => changes.push(change),
    })
    policy.setupStateChangeDelegate(saves)

    policy.restore({
      ...PERSISTED_SLICE,
      recordingActive: true,
      homeKitCameraActive: false,
    })

    assert.equal(policy.homeKitCameraActive, true)
    assert.equal(policy.recordingActive, false)
    assert.equal(policy.serialize(), undefined)
    assert.deepEqual(changes, [])
    assert.equal(saves.mock.callCount(), 0)
  })

  it('reads a field with one projection through it, a direct assignment included', () => {
    const { policy, operatingMode } = camera(false)

    operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive).value = Characteristic.HomeKitCameraActive.OFF

    assert.equal(policy.homeKitCameraActive, false)
  })

  it('seeds the stored value from the first projection at the second bind and refreshes a disagreeing second to it, telling no one', () => {
    const subscriber = mock.fn()
    const { policy, global, changes, saves } = camera(false, ({ operatingMode, global }) => {
      operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive).value = Characteristic.HomeKitCameraActive.OFF
      global.getCharacteristic(Characteristic.HomeKitCameraActive).value = Characteristic.HomeKitCameraActive.ON
    })
    policy.subscribe('homeKitCameraActive', subscriber)

    policy.bindGlobalOperatingMode(global)

    assert.equal(policy.homeKitCameraActive, false)
    assert.equal(global.getCharacteristic(Characteristic.HomeKitCameraActive).value, Characteristic.HomeKitCameraActive.OFF)
    assert.equal(subscriber.mock.callCount(), 0)
    assert.deepEqual(changes, [])
    assert.equal(saves.mock.callCount(), 0)
  })

  it('refreshes the global projection at a write of the legacy one and tells each listener once', async () => {
    const subscriber = mock.fn()
    const { policy, operatingMode, global, changes, saves } = camera()
    policy.subscribe('homeKitCameraActive', subscriber)

    await operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive).handleSetRequest(Characteristic.HomeKitCameraActive.OFF, HUB)

    assert.equal(global.getCharacteristic(Characteristic.HomeKitCameraActive).value, Characteristic.HomeKitCameraActive.OFF)
    assert.equal(policy.homeKitCameraActive, false)
    assert.deepEqual(callArguments(subscriber), [
      [false],
    ])
    assert.equal(changes.length, 1)
    assert.equal(saves.mock.callCount(), 1)
  })

  it('refreshes the legacy projection at a write of the global one and tells each listener once', async () => {
    const subscriber = mock.fn()
    const { policy, operatingMode, global, changes, saves } = camera()
    policy.subscribe('homeKitCameraActive', subscriber)

    await global.getCharacteristic(Characteristic.HomeKitCameraActive).handleSetRequest(Characteristic.HomeKitCameraActive.OFF, HUB)

    assert.equal(operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive).value, 0)
    assert.equal(policy.homeKitCameraActive, false)
    assert.deepEqual(callArguments(subscriber), [
      [false],
    ])
    assert.equal(changes.length, 1)
    assert.equal(saves.mock.callCount(), 1)
  })

  it('moves no gate at a direct assignment to one of two projections', () => {
    const { policy, global } = camera()

    global.getCharacteristic(Characteristic.HomeKitCameraActive).value = Characteristic.HomeKitCameraActive.OFF

    assert.equal(policy.homeKitCameraActive, true)
    assert.equal(policy.streamingAllowed(), true)
  })

  it('reads through the remaining projection when the second goes and reads the default when the last goes', () => {
    const allowed = mock.fn()
    const { policy, operatingMode, global } = camera(true, ({ operatingMode, global }) => {
      operatingMode.addCharacteristic(Characteristic.ManuallyDisabled)
      global.addCharacteristic(Characteristic.ManuallyDisabled)
    })
    policy.subscribeDerivation('streamingAllowed', allowed)
    const legacy = operatingMode.getCharacteristic(Characteristic.ManuallyDisabled)

    legacy.updateValue(1)
    legacy.value = 0
    global.removeCharacteristic(global.getCharacteristic(Characteristic.ManuallyDisabled))

    assert.equal(legacy.value, 1)
    assert.equal(policy.manuallyDisabled, true)

    operatingMode.removeCharacteristic(legacy)

    assert.equal(policy.manuallyDisabled, false)
    assert.deepEqual(callArguments(allowed), [
      [false],
      [true],
    ])
  })

  for (const { projections, withGlobal } of [
    { projections: 'one projection', withGlobal: false },
    { projections: 'two projections', withGlobal: true },
  ]) {
    it(`runs no subscriber, hook or delegate at a write that leaves the field as it stands, with ${projections}`, async () => {
      const subscriber = mock.fn()
      const { policy, operatingMode, changes, saves } = camera(withGlobal)
      const characteristic = operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive)
      policy.subscribe('homeKitCameraActive', subscriber)

      operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.ON)
      await characteristic.handleSetRequest(Characteristic.HomeKitCameraActive.ON, HUB)
      await characteristic.handleSetRequest(Characteristic.HomeKitCameraActive.OFF, HUB)
      operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)

      assert.deepEqual(callArguments(subscriber), [
        [false],
      ])
      assert.deepEqual(changes, [
        { field: 'homeKitCameraActive', reason: 'write', value: false },
      ])
      assert.equal(saves.mock.callCount(), 1)
    })
  }

  it('moves the field at a hub\'s write of the value a direct assignment gave one of two projections, the stored value standing before it', async () => {
    const subscriber = mock.fn()
    const { policy, operatingMode, global, changes } = camera()
    const assigned = global.getCharacteristic(Characteristic.HomeKitCameraActive)
    policy.subscribe('homeKitCameraActive', subscriber)

    assigned.value = Characteristic.HomeKitCameraActive.OFF
    await assigned.handleSetRequest(Characteristic.HomeKitCameraActive.OFF, HUB)

    assert.equal(policy.homeKitCameraActive, false)
    assert.equal(operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive).value, Characteristic.HomeKitCameraActive.OFF)
    assert.deepEqual(callArguments(subscriber), [
      [false],
    ])
    assert.deepEqual(changes, [
      { field: 'homeKitCameraActive', reason: 'write', value: false },
    ])
  })

  it('refreshes a further projection to the stored value as it binds, telling no one', () => {
    const { policy, operatingMode, changes, saves } = camera()
    const further = services().global
    operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    changes.length = 0
    saves.mock.resetCalls()

    // The policy treats every projection alike, which is why a second global service stands in for a third service that projects the camera state.
    policy.bindGlobalOperatingMode(further)

    assert.equal(further.getCharacteristic(Characteristic.HomeKitCameraActive).value, Characteristic.HomeKitCameraActive.OFF)
    assert.equal(policy.homeKitCameraActive, false)
    assert.deepEqual(changes, [])
    assert.equal(saves.mock.callCount(), 0)
  })

  it('allows streaming only while the camera and streaming are on and the camera is not manually disabled', () => {
    const { policy, global } = camera(true, ({ global }) => {
      global.addCharacteristic(Characteristic.ManuallyDisabled)
    })

    for (const cameraActive of [false, true]) {
      for (const streamingEnabled of [false, true]) {
        for (const manuallyDisabled of [false, true]) {
          global.updateCharacteristic(Characteristic.HomeKitCameraActive, cameraActive ? 1 : 0)
          global.updateCharacteristic(Characteristic.StreamingEnabled, streamingEnabled)
          global.updateCharacteristic(Characteristic.ManuallyDisabled, manuallyDisabled ? 1 : 0)

          assert.equal(policy.streamingAllowed(), cameraActive && streamingEnabled && !manuallyDisabled)
        }
      }
    }
  })

  it('derives a stream service\'s status active from its bound streaming enabled and reads an unbound key\'s as on', () => {
    const { policy } = camera()
    const streamingEnabled = new Characteristic.StreamingEnabled()
    streamingEnabled.updateValue(true)
    policy.bindStreamingEnabled('multiTierStream:a', streamingEnabled)

    assert.equal(policy.statusActive('multiTierStream:a'), true)

    streamingEnabled.updateValue(false)

    assert.equal(policy.statusActive('multiTierStream:a'), false)
    assert.equal(policy.statusActive('multiTierStream:b'), true)
  })

  it('reads a stream service\'s status active on and its stream open off while the camera is out of service with its switches on, both off while it is '
    + 'switched off in service or not and both on in service and switched on, telling its stream open listener first and dropping both at disposal', () => {
    const state = { away: false, published: true }
    const policy = new OperatingModePolicy({
      published: () => state.published,
      sourceAway: () => state.away,
    })
    const { global, operatingMode, recordingManagement } = services()
    const heard: [string, boolean][] = []
    // The key's Status Active and whether it may stream, as the policy answers them.
    const reading = (): boolean[] => [
      policy.statusActive('multiTierStream:a'),
      policy.streamOpen('multiTierStream:a'),
    ]
    const read: boolean[][] = []

    policy.bindRecording(recordingManagement, operatingMode)
    policy.bindGlobalOperatingMode(global)
    policy.subscribeDerivation('statusActive', active => heard.push(['statusActive', active]), 'multiTierStream:a')
    policy.subscribeDerivation('streamOpen', open => heard.push(['streamOpen', open]), 'multiTierStream:a')
    read.push(reading())
    state.away = true
    policy.serviceChanged()
    read.push(reading())
    state.away = false
    policy.serviceChanged()

    const leftAndBack = heard.splice(0)

    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    read.push(reading())
    state.published = false
    policy.serviceChanged()
    read.push(reading())

    const switchedOff = heard.splice(0)

    policy[Symbol.dispose]()
    state.published = true
    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.ON)
    policy.serviceChanged()

    assert.deepEqual(read, [
      [true, true],
      [true, false],
      [false, false],
      [false, false],
    ])
    assert.deepEqual(leftAndBack, [
      ['streamOpen', false],
      ['streamOpen', true],
    ])
    assert.deepEqual(switchedOff, [
      ['streamOpen', false],
      ['statusActive', false],
    ])
    assert.deepEqual(heard, [])
  })

  it('tells every key\'s stream open listener before any key\'s status active listener at a recompute that moves both of two keys', () => {
    const { policy, global } = camera()
    const heard: string[] = []

    // The listeners are subscribed each key's status active first and the second key before the first. The order heard is the recompute's own.
    for (const key of ['multiTierStream:b', 'multiTierStream:a']) {
      policy.subscribeDerivation('statusActive', active => heard.push(`${key} statusActive ${active}`), key)
      policy.subscribeDerivation('streamOpen', open => heard.push(`${key} streamOpen ${open}`), key)
    }

    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)

    assert.deepEqual(heard, [
      'multiTierStream:b streamOpen false',
      'multiTierStream:a streamOpen false',
      'multiTierStream:b statusActive false',
      'multiTierStream:a statusActive false',
    ])
  })

  it('tells a key\'s stream open listener before its status active listener at a change of its own streaming enabled', () => {
    const { policy } = camera()
    const streamingEnabled = new Characteristic.StreamingEnabled()
    const heard: string[] = []

    streamingEnabled.updateValue(true)
    policy.bindStreamingEnabled('multiTierStream:a', streamingEnabled)
    policy.subscribeDerivation('statusActive', active => heard.push(`statusActive ${active}`), 'multiTierStream:a')
    policy.subscribeDerivation('streamOpen', open => heard.push(`streamOpen ${open}`), 'multiTierStream:a')
    streamingEnabled.updateValue(false)

    assert.deepEqual(heard, [
      'streamOpen false',
      'statusActive false',
    ])
  })

  it('moves recording published with the user\'s switches and the accessory\'s publication and never with the source, its listener hearing after '
    + 'recording in service\'s at a recompute', () => {
    const state = { away: false, published: true }
    const policy = new OperatingModePolicy({
      published: () => state.published,
      sourceAway: () => state.away,
    })
    const { global, operatingMode, recordingManagement } = services()
    const heard: string[] = []
    const read: boolean[] = []

    policy.bindRecording(recordingManagement, operatingMode)
    policy.bindGlobalOperatingMode(global)
    recordingManagement.updateCharacteristic(Characteristic.Active, true)

    // Recording published is subscribed first, which means the order heard is the recompute's own.
    policy.subscribeDerivation('recordingPublished', published => heard.push(`recordingPublished ${published}`))
    policy.subscribeDerivation('recordingInService', inService => heard.push(`recordingInService ${inService}`))
    read.push(policy.recordingPublished())

    // The source stated away and back moves recording in service alone.
    state.away = true
    policy.serviceChanged()
    read.push(policy.recordingPublished())
    state.away = false
    policy.serviceChanged()

    const sourced = heard.splice(0)

    // The accessory unpublished and published again, and recording switched off, each move recording in service and then recording published.
    state.published = false
    policy.serviceChanged()
    read.push(policy.recordingPublished())
    state.published = true
    policy.serviceChanged()
    read.push(policy.recordingPublished())
    recordingManagement.updateCharacteristic(Characteristic.Active, false)
    read.push(policy.recordingPublished())

    assert.deepEqual(read, [true, true, false, true, false])
    assert.deepEqual(sourced, [
      'recordingInService false',
      'recordingInService true',
    ])
    assert.deepEqual(heard, [
      'recordingInService false',
      'recordingPublished false',
      'recordingInService true',
      'recordingPublished true',
      'recordingInService false',
      'recordingPublished false',
    ])
  })

  it('tells a derivation\'s listener only when its value moves', () => {
    const allowed = mock.fn()
    const { policy, global } = camera()
    policy.subscribeDerivation('streamingAllowed', allowed)

    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)

    assert.deepEqual(callArguments(allowed), [
      [false],
    ])
  })

  it('allows recording only while recording is active, the camera is on and it is not manually disabled', () => {
    const { policy, recordingManagement, global } = camera(true, ({ global }) => {
      global.addCharacteristic(Characteristic.ManuallyDisabled)
    })

    for (const recordingActive of [false, true]) {
      for (const cameraActive of [false, true]) {
        for (const manuallyDisabled of [false, true]) {
          recordingManagement.updateCharacteristic(Characteristic.Active, recordingActive ? 1 : 0)
          global.updateCharacteristic(Characteristic.HomeKitCameraActive, cameraActive ? 1 : 0)
          global.updateCharacteristic(Characteristic.ManuallyDisabled, manuallyDisabled ? 1 : 0)

          assert.equal(policy.recordingAllowed(), recordingActive && cameraActive && !manuallyDisabled)
        }
      }
    }
  })

  it('tells a recording allowed listener each time a write of either input moves the value, and nothing at a write that leaves it as it stands', () => {
    const allowed = mock.fn()
    const { policy, recordingManagement, operatingMode } = camera()
    policy.subscribeDerivation('recordingAllowed', allowed)

    recordingManagement.updateCharacteristic(Characteristic.Active, true)
    recordingManagement.updateCharacteristic(Characteristic.Active, true)
    operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    recordingManagement.updateCharacteristic(Characteristic.Active, false)
    operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.ON)

    assert.deepEqual(callArguments(allowed), [
      [true],
      [false],
    ])
  })

  it('drops a recording allowed listener at disposal, and a later reset tells it nothing', () => {
    const allowed = mock.fn()
    const { policy, recordingManagement } = camera()
    policy.subscribeDerivation('recordingAllowed', allowed)
    recordingManagement.updateCharacteristic(Characteristic.Active, true)

    policy[Symbol.dispose]()
    policy.reset()

    assert.equal(policy.recordingAllowed(), false)
    assert.deepEqual(callArguments(allowed), [
      [true],
    ])
  })

  it('tells a status active listener of its own key and of the camera-wide inputs, never of another key', () => {
    const statusActive = mock.fn()
    const { policy, global } = camera()
    const first = new Characteristic.StreamingEnabled()
    const second = new Characteristic.StreamingEnabled()
    first.updateValue(true)
    second.updateValue(true)
    policy.bindStreamingEnabled('multiTierStream:a', first)
    policy.bindStreamingEnabled('multiTierStream:b', second)
    policy.subscribeDerivation('statusActive', statusActive, 'multiTierStream:a')

    second.updateValue(false)
    first.updateValue(false)
    first.updateValue(true)
    global.updateCharacteristic(Characteristic.StreamingEnabled, false)

    assert.deepEqual(callArguments(statusActive), [
      [false],
      [true],
      [false],
    ])
  })

  it('disables a legacy stream at each global input', () => {
    const { policy, global } = camera(true, ({ global }) => {
      global.addCharacteristic(Characteristic.ManuallyDisabled)
    })
    const stream = new Service.CameraRTPStreamManagement('', '0')
    stream.setCharacteristic(Characteristic.Active, true)
    policy.bindStream(0, stream)

    assert.equal(policy.legacyStreamingDisabled(0), false)

    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    assert.equal(policy.legacyStreamingDisabled(0), true)

    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.ON)
    global.updateCharacteristic(Characteristic.StreamingEnabled, false)
    assert.equal(policy.legacyStreamingDisabled(0), true)

    global.updateCharacteristic(Characteristic.StreamingEnabled, true)
    global.updateCharacteristic(Characteristic.ManuallyDisabled, 1)
    assert.equal(policy.legacyStreamingDisabled(0), true)

    global.updateCharacteristic(Characteristic.ManuallyDisabled, 0)
    assert.equal(policy.legacyStreamingDisabled(0), false)
  })

  it('serializes the persisted fields without the global service and every field with it', () => {
    assert.deepEqual(Object.keys(camera(false).policy.serialize()!), [
      'recordingActive',
      'recordingAudioActive',
      'eventSnapshotsActive',
      'homeKitCameraActive',
      'periodicSnapshotsActive',
    ])
    assert.deepEqual(camera().policy.serialize(), {
      ...PERSISTED_SLICE,
      globalStreamingEnabled: true,
      operatingModeIndicator: true,
      manuallyDisabled: false,
      nightVision: false,
      thirdPartyCameraActive: false,
      motionEnabled: true,
    })
    assert.deepEqual(Object.keys(camera().policy.serialize()!), [
      'recordingActive',
      'recordingAudioActive',
      'eventSnapshotsActive',
      'homeKitCameraActive',
      'periodicSnapshotsActive',
      'globalStreamingEnabled',
      'operatingModeIndicator',
      'manuallyDisabled',
      'nightVision',
      'thirdPartyCameraActive',
      'motionEnabled',
    ])
  })

  it('leaves a field the restored slice lacks as the policy holds it', () => {
    const { policy, global } = camera()
    global.getCharacteristic(Characteristic.NightVision).updateValue(true)

    policy.restore(PERSISTED_SLICE)

    assert.equal(policy.nightVision, true)
    assert.equal(global.getCharacteristic(Characteristic.NightVision).value, true)
  })

  it('writes every default through every projection at a reset', () => {
    const { policy, recordingManagement, operatingMode, global } = camera(true, addEveryOptional)
    policy.restore({
      recordingActive: true,
      recordingAudioActive: true,
      eventSnapshotsActive: false,
      homeKitCameraActive: false,
      periodicSnapshotsActive: false,
      globalStreamingEnabled: false,
      operatingModeIndicator: false,
      manuallyDisabled: true,
      nightVision: true,
      thirdPartyCameraActive: true,
    })

    policy.reset()

    assert.equal(recordingManagement.getCharacteristic(Characteristic.Active).value, 0)
    assert.equal(recordingManagement.getCharacteristic(Characteristic.RecordingAudioActive).value, 0)
    assert.equal(operatingMode.getCharacteristic(Characteristic.EventSnapshotsActive).value, 1)
    assert.equal(operatingMode.getCharacteristic(Characteristic.PeriodicSnapshotsActive).value, 1)
    assert.equal(global.getCharacteristic(Characteristic.StreamingEnabled).value, true)
    for (const service of [operatingMode, global]) {
      assert.equal(service.getCharacteristic(Characteristic.HomeKitCameraActive).value, 1)
      assert.equal(service.getCharacteristic(Characteristic.CameraOperatingModeIndicator).value, 1)
      assert.equal(service.getCharacteristic(Characteristic.ManuallyDisabled).value, 0)
      assert.equal(service.getCharacteristic(Characteristic.NightVision).value, false)
      assert.equal(service.getCharacteristic(Characteristic.ThirdPartyCameraActive).value, 0)
    }
  })

  it('reports a write from a controller with the write reason', async () => {
    const { global, changes } = camera()

    await global.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, HUB)

    assert.deepEqual(changes, [
      { field: 'globalStreamingEnabled', value: false, reason: 'write' },
    ])
  })

  it('reports a plugin update with the update reason', () => {
    const { global, changes } = camera()

    global.updateCharacteristic(Characteristic.CameraOperatingModeIndicator, 0)

    assert.deepEqual(changes, [
      { field: 'operatingModeIndicator', value: false, reason: 'update' },
    ])
  })

  it('reports a restored field with the restore reason', () => {
    const { policy, changes } = camera(false)

    policy.restore({ homeKitCameraActive: false })

    assert.deepEqual(changes, [
      { field: 'homeKitCameraActive', value: false, reason: 'restore' },
    ])
  })

  it('reports each reset field with the reset reason', () => {
    const { policy, changes } = camera(false)

    policy.reset()

    assert.deepEqual(changes, [
      { field: 'recordingActive', value: false, reason: 'reset' },
      { field: 'recordingAudioActive', value: false, reason: 'reset' },
      { field: 'eventSnapshotsActive', value: true, reason: 'reset' },
      { field: 'periodicSnapshotsActive', value: true, reason: 'reset' },
      { field: 'homeKitCameraActive', value: true, reason: 'reset' },
    ])
  })

  for (const [what, saved, order] of [
    [
      'HomeKit Camera Active off',
      { homeKitCameraActive: false },
      [
        'recordingActive',
        'recordingAudioActive',
        'eventSnapshotsActive',
        'periodicSnapshotsActive',
        'homeKitCameraActive',
      ],
    ],
    [
      'Manually Disabled on',
      { manuallyDisabled: true },
      [
        'recordingActive',
        'recordingAudioActive',
        'eventSnapshotsActive',
        'periodicSnapshotsActive',
        'homeKitCameraActive',
        'manuallyDisabled',
      ],
    ],
  ] as [string, Partial<OperatingModeState>, OperatingModeField[]][]) {
    it(`reads the whole restored state at every change of a restore of recording on with ${what}, the changes in the write order, each one saved, and tells `
      + 'a recording allowed listener nothing', () => {
      const read: boolean[][] = []
      const allowed = mock.fn()
      const state: Partial<OperatingModeState> = {
        ...PERSISTED_SLICE,
        recordingActive: true,
        ...saved,
      }
      // The global service carries Manually Disabled: a restore that defines it writes it rather than holding it, and each reading takes it.
      const { policy, changes, saves } = camera(true, ({ global }) => {
        global.addCharacteristic(Characteristic.ManuallyDisabled)
      }, (_change, made) => {
        read.push([
          made.policy.streamingAllowed(),
          made.policy.recordingAllowed(),
        ])
      })
      policy.subscribeDerivation('recordingAllowed', allowed)

      policy.restore(state)

      assert.deepEqual(changes, order.map(field => ({ field, value: state[field], reason: 'restore' })))
      assert.deepEqual(read, order.map(() => [false, false]))
      assert.equal(saves.mock.callCount(), order.length)
      assert.equal(allowed.mock.callCount(), 0)
    })
  }

  it('stores every field a restore writes before it tells of any, each characteristic\'s own change event arriving in the write order, and tells a '
    + 'derivation the restore moves once, ahead of the first change', () => {
    const heard: string[] = []
    const { policy, recordingManagement, operatingMode, global } = camera(true, undefined, ({ field }) => {
      heard.push(`told ${field}`)
    })

    // Each characteristic that projects a field the restore writes, in the write order, HomeKit Camera Active on the legacy service and on the global one.
    for (const [field, service, projection] of [
      ['recordingActive', recordingManagement, Characteristic.Active],
      ['recordingAudioActive', recordingManagement, Characteristic.RecordingAudioActive],
      ['eventSnapshotsActive', operatingMode, Characteristic.EventSnapshotsActive],
      ['periodicSnapshotsActive', operatingMode, Characteristic.PeriodicSnapshotsActive],
      ['homeKitCameraActive', operatingMode, Characteristic.HomeKitCameraActive],
      ['homeKitCameraActive', global, Characteristic.HomeKitCameraActive],
    ] as const) {
      service.getCharacteristic(projection).on(CharacteristicEventTypes.CHANGE, () => {
        heard.push(`stored ${field}`)
      })
    }

    policy.subscribeDerivation('recordingAllowed', () => {
      heard.push('recording allowed')
    })

    policy.restore({
      ...PERSISTED_SLICE,
      recordingActive: true,
    })

    assert.deepEqual(heard, [
      'stored recordingActive',
      'stored recordingAudioActive',
      'stored eventSnapshotsActive',
      'stored periodicSnapshotsActive',
      'stored homeKitCameraActive',
      'stored homeKitCameraActive',
      'recording allowed',
      'told recordingActive',
      'told recordingAudioActive',
      'told eventSnapshotsActive',
      'told periodicSnapshotsActive',
      'told homeKitCameraActive',
    ])
  })

  it('reads the whole reset state at every change of a reset of a camera with recording on and HomeKit Camera Active off, each one saved', () => {
    const read: boolean[][] = []
    const { policy, recordingManagement, global, changes, saves } = camera(true, undefined, (_change, made) => {
      read.push([
        made.policy.streamingAllowed(),
        made.policy.recordingAllowed(),
      ])
    })
    recordingManagement.updateCharacteristic(Characteristic.Active, true)
    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    changes.length = 0
    read.length = 0
    saves.mock.resetCalls()

    policy.reset()

    assert.deepEqual(changes.map(({ field }) => field), [
      'recordingActive',
      'recordingAudioActive',
      'eventSnapshotsActive',
      'periodicSnapshotsActive',
      'homeKitCameraActive',
      'globalStreamingEnabled',
      'operatingModeIndicator',
    ])
    assert.deepEqual(read, changes.map(() => [true, false]))
    assert.equal(saves.mock.callCount(), changes.length)
  })

  for (const { name, run, write, told } of [
    {
      name: 'restore',
      run: policy => policy.restore({
        recordingActive: true,
        homeKitCameraActive: false,
      }),
      write: Characteristic.HomeKitCameraActive.ON,
      told: [
        { field: 'recordingActive', value: true, reason: 'restore' },
        { field: 'homeKitCameraActive', value: true, reason: 'update' },
      ],
    },
    {
      name: 'reset',
      run: policy => policy.reset(),
      write: Characteristic.HomeKitCameraActive.OFF,
      told: [
        { field: 'recordingActive', value: false, reason: 'reset' },
        { field: 'homeKitCameraActive', value: false, reason: 'update' },
        { field: 'recordingAudioActive', value: false, reason: 'reset' },
        { field: 'eventSnapshotsActive', value: true, reason: 'reset' },
        { field: 'periodicSnapshotsActive', value: true, reason: 'reset' },
        { field: 'globalStreamingEnabled', value: true, reason: 'reset' },
        { field: 'operatingModeIndicator', value: true, reason: 'reset' },
      ],
    },
  ] as {
    name: string
    run: (policy: OperatingModePolicy) => void
    write: number
    told: OperatingModeChange[]
  }[]) {
    it(`lets a field the hook writes through its characteristic at a ${name}'s first change stand, told by that write alone and never again by the `
      + `${name}, each change saved`, () => {
      const { policy, changes, saves } = camera(true, undefined, (_change, made) => {
        if (made.changes.length === 1) {
          made.operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, write)
        }
      })

      run(policy)

      assert.deepEqual(changes, told)
      assert.equal(policy.homeKitCameraActive, write === Characteristic.HomeKitCameraActive.ON)
      assert.equal(saves.mock.callCount(), told.length)
    })
  }

  it('binds a field characteristic a plugin adds and drops one it removes', async () => {
    const { policy, operatingMode, global } = camera()

    const legacy = operatingMode.getCharacteristic(Characteristic.NightVision)
    const current = global.getCharacteristic(Characteristic.NightVision)
    await current.handleSetRequest(true, HUB)

    assert.equal(legacy.value, true)

    operatingMode.removeCharacteristic(legacy)
    current.value = false

    assert.equal(policy.nightVision, false)
  })

  it('binds each projection once however often its service changes configuration', () => {
    const subscriber = mock.fn()
    const { policy, global, saves } = camera()
    policy.subscribe('homeKitCameraActive', subscriber)
    const characteristic = global.getCharacteristic(Characteristic.HomeKitCameraActive)

    characteristic.setProps({})
    characteristic.setProps({})
    characteristic.updateValue(Characteristic.HomeKitCameraActive.OFF)

    assert.equal(subscriber.mock.callCount(), 1)
    assert.equal(saves.mock.callCount(), 1)
  })

  // The policy marks the recording's Active, a generic type, and every other field type carries the mark its definition gives it, or none.
  it('marks the recording\'s Active admin-only, beside every projection its definition marks, and no other', () => {
    const { recordingManagement, operatingMode, global } = camera(true, addEveryOptional)
    const adminOnly = (service: Service, type: WithUUID<{ new (): Characteristic }>): unknown => service.getCharacteristic(type).props.adminOnlyAccess

    assert.deepEqual(adminOnly(recordingManagement, Characteristic.Active), [Access.WRITE])
    assert.deepEqual(adminOnly(recordingManagement, Characteristic.RecordingAudioActive), [Access.WRITE])
    assert.deepEqual(adminOnly(operatingMode, Characteristic.EventSnapshotsActive), [Access.WRITE])
    assert.deepEqual(adminOnly(operatingMode, Characteristic.PeriodicSnapshotsActive), [Access.WRITE])
    for (const service of [operatingMode, global]) {
      assert.deepEqual(adminOnly(service, Characteristic.HomeKitCameraActive), [Access.WRITE])
      assert.deepEqual(adminOnly(service, Characteristic.CameraOperatingModeIndicator), [Access.WRITE])
      assert.deepEqual(adminOnly(service, Characteristic.ManuallyDisabled), [Access.WRITE])
      assert.equal(adminOnly(service, Characteristic.NightVision), undefined)
      assert.equal(adminOnly(service, Characteristic.ThirdPartyCameraActive), undefined)
    }
  })

  it('leaves a HomeKit Camera Active no definition built with the props its builder gave it, the admin-only mark among them', () => {
    // A plugin's own class of the type, which states its own access, and one restored from a save that names no definition's class, which builds a bare
    // characteristic with the props it was saved with, read back through the cache's JSON.
    class PluginCameraActive extends Characteristic {
      constructor() {
        super('HomeKit Camera Active', Characteristic.HomeKitCameraActive.UUID, {
          format: Formats.UINT8,
          perms: [
            Perms.NOTIFY,
            Perms.PAIRED_READ,
            Perms.PAIRED_WRITE,
            Perms.TIMED_WRITE,
          ],
          adminOnlyAccess: [Access.READ, Access.WRITE],
        })
        this.value = Characteristic.HomeKitCameraActive.ON
      }
    }

    const json: SerializedCharacteristic = {
      displayName: 'HomeKit Camera Active',
      UUID: Characteristic.HomeKitCameraActive.UUID,
      eventOnlyCharacteristic: false,
      constructorName: 'PluginCameraActive',
      value: Characteristic.HomeKitCameraActive.ON,
      props: {
        format: Formats.UINT8,
        perms: [
          Perms.NOTIFY,
          Perms.PAIRED_READ,
          Perms.PAIRED_WRITE,
          Perms.TIMED_WRITE,
        ],
      },
    }
    const own = new PluginCameraActive()
    const restored = Characteristic.deserialize(JSON.parse(JSON.stringify(json)))

    camera(true, ({ operatingMode, global }) => {
      operatingMode.removeCharacteristic(operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive))
      operatingMode.addCharacteristic(own)
      global.removeCharacteristic(global.getCharacteristic(Characteristic.HomeKitCameraActive))
      global.addCharacteristic(restored)
    })

    assert.deepEqual(own.props.adminOnlyAccess, [Access.READ, Access.WRITE])
    assert.ok(!(restored instanceof Characteristic.HomeKitCameraActive))
    assert.equal(restored.props.adminOnlyAccess, undefined)
  })

  it('removes every listener it added at disposal and tells no one afterward, disposed twice', () => {
    const subscriber = mock.fn()
    const derivationListener = mock.fn()
    let unbound: number[] = []
    const { policy, recordingManagement, operatingMode, global, changes, saves } = camera(true, (bound) => {
      unbound = listenerCounts(bound.recordingManagement, bound.operatingMode, bound.global)
    })
    const streamingEnabled = new Characteristic.StreamingEnabled()
    streamingEnabled.updateValue(true)
    policy.bindStreamingEnabled('multiTierStream:a', streamingEnabled)
    policy.subscribe('homeKitCameraActive', subscriber)
    policy.subscribeDerivation('streamingAllowed', derivationListener)
    policy.subscribeDerivation('statusActive', derivationListener, 'multiTierStream:a')

    policy[Symbol.dispose]()
    policy[Symbol.dispose]()

    assert.deepEqual(listenerCounts(recordingManagement, operatingMode, global), unbound)
    assert.equal(streamingEnabled.listenerCount(CharacteristicEventTypes.CHANGE), 0)

    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    recordingManagement.updateCharacteristic(Characteristic.Active, true)
    streamingEnabled.updateValue(false)

    assert.equal(subscriber.mock.callCount(), 0)
    assert.equal(derivationListener.mock.callCount(), 0)
    assert.deepEqual(changes, [])
    assert.equal(saves.mock.callCount(), 0)
  })

  it('removes its listener from a streaming enabled its key is bound away from, which means a write to that one tells the key\'s derivation nothing', () => {
    const statusActive = mock.fn()
    const { policy } = camera()
    const first = new Characteristic.StreamingEnabled()
    const second = new Characteristic.StreamingEnabled()
    first.updateValue(true)
    second.updateValue(true)
    policy.bindStreamingEnabled('multiTierStream:a', first)
    policy.subscribeDerivation('statusActive', statusActive, 'multiTierStream:a')

    policy.bindStreamingEnabled('multiTierStream:a', second)
    first.updateValue(false)

    assert.equal(first.listenerCount(CharacteristicEventTypes.CHANGE), 0)
    assert.equal(statusActive.mock.callCount(), 0)
    assert.equal(policy.statusActive('multiTierStream:a'), true)

    second.updateValue(false)

    assert.deepEqual(callArguments(statusActive), [
      [false],
    ])
  })

  it('holds a global field a restore writes before its characteristic exists for serialize and the first bind alone, and drops it at a reset', () => {
    const { policy, global, changes, saves } = camera()
    policy.restore({
      ...PERSISTED_SLICE,
      nightVision: true,
    })
    const heard = changes.length
    const saved = saves.mock.callCount()

    assert.equal(policy.nightVision, false)
    assert.equal(policy.serialize()!.nightVision, true)

    const nightVision = global.getCharacteristic(Characteristic.NightVision)

    assert.equal(nightVision.value, true)
    assert.equal(policy.nightVision, true)
    assert.equal(changes.length, heard)
    assert.equal(saves.mock.callCount(), saved)

    const reset = camera()
    reset.policy.restore({
      ...PERSISTED_SLICE,
      nightVision: true,
    })
    reset.policy.reset()

    assert.equal(reset.policy.serialize()!.nightVision, false)
    assert.equal(reset.global.getCharacteristic(Characteristic.NightVision).value, false)

    const disabled = camera()
    const streamingEnabled = new Characteristic.StreamingEnabled()
    streamingEnabled.updateValue(true)
    disabled.policy.bindStreamingEnabled('multiTierStream:a', streamingEnabled)
    disabled.policy.restore({
      ...PERSISTED_SLICE,
      manuallyDisabled: true,
    })

    assert.equal(disabled.policy.statusActive('multiTierStream:a'), true)

    disabled.global.getCharacteristic(Characteristic.ManuallyDisabled)

    assert.equal(disabled.policy.statusActive('multiTierStream:a'), false)
  })

  describe('motion enabled', () => {
    it('reads motion enabled as on with the global service bound and no motion sensor, and serializes it last', () => {
      const { policy } = camera()

      assert.equal(policy.motionEnabled, true)
      assert.deepEqual(Object.entries(policy.serialize()!).at(-1), ['motionEnabled', true])
    })

    it('adds motion enabled reading on to a motion sensor that lacks it and reports a hub write through it once, saving once', async () => {
      const { policy, changes, saves } = camera()
      const motionSensor = new Service.MotionSensor('', '')

      assert.equal(motionSensor.testCharacteristic(Characteristic.MotionEnabled), false)

      policy.bindMotionSensor(motionSensor)
      const motionEnabled = motionSensor.getCharacteristic(Characteristic.MotionEnabled)

      assert.equal(motionEnabled.value, true)
      assert.deepEqual(changes, [])
      assert.equal(saves.mock.callCount(), 0)

      await motionEnabled.handleSetRequest(false, HUB)

      assert.deepEqual(changes, [
        { field: 'motionEnabled', value: false, reason: 'write' },
      ])
      assert.equal(policy.motionEnabled, false)
      assert.equal(saves.mock.callCount(), 1)
    })

    it('keeps the value of a motion enabled the sensor already carries at the bind', () => {
      const { policy } = camera()
      const motionSensor = new Service.MotionSensor('', '')
      motionSensor.getCharacteristic(Characteristic.MotionEnabled).updateValue(false)

      policy.bindMotionSensor(motionSensor)

      assert.equal(motionSensor.getCharacteristic(Characteristic.MotionEnabled).value, false)
      assert.equal(policy.motionEnabled, false)
    })

    it('restores a motion enabled saved without the admin-only mark with its definition\'s mark, which the bind keeps', () => {
      const { policy } = camera()
      // A Motion Enabled as an accessory cache holds one saved without the admin-only mark, read back through the cache's JSON.
      const json: SerializedCharacteristic = {
        displayName: 'Motion Enabled',
        UUID: Characteristic.MotionEnabled.UUID,
        eventOnlyCharacteristic: false,
        constructorName: 'MotionEnabled',
        value: false,
        props: {
          format: Formats.BOOL,
          perms: [
            Perms.NOTIFY,
            Perms.PAIRED_READ,
            Perms.PAIRED_WRITE,
            Perms.TIMED_WRITE,
          ],
        },
      }
      const motionEnabled = Characteristic.deserialize(JSON.parse(JSON.stringify(json)))
      const motionSensor = new Service.MotionSensor('', '')

      motionSensor.addCharacteristic(motionEnabled)

      assert.deepEqual(motionEnabled.props.adminOnlyAccess, [Access.WRITE])

      policy.bindMotionSensor(motionSensor)

      assert.deepEqual(motionEnabled.props.adminOnlyAccess, [Access.WRITE])
      assert.equal(motionEnabled.value, false)
    })

    it('holds a restored motion enabled for serialize and the motion sensor\'s bind alone, which seeds it, and drops it at a reset', () => {
      const { policy, changes, saves } = camera()
      policy.restore({
        ...PERSISTED_SLICE,
        motionEnabled: false,
      })
      const heard = changes.length
      const saved = saves.mock.callCount()

      assert.equal(policy.motionEnabled, true)
      assert.equal(policy.serialize()!.motionEnabled, false)

      const motionSensor = new Service.MotionSensor('', '')
      policy.bindMotionSensor(motionSensor)

      assert.equal(motionSensor.getCharacteristic(Characteristic.MotionEnabled).value, false)
      assert.equal(policy.motionEnabled, false)
      assert.equal(changes.length, heard)
      assert.equal(saves.mock.callCount(), saved)

      const reset = camera()
      reset.policy.restore({
        ...PERSISTED_SLICE,
        motionEnabled: false,
      })
      reset.policy.reset()
      const later = new Service.MotionSensor('', '')
      reset.policy.bindMotionSensor(later)

      assert.equal(later.getCharacteristic(Characteristic.MotionEnabled).value, true)
      assert.equal(reset.policy.serialize()!.motionEnabled, true)
    })

    it('writes motion enabled after every other field at a restore and at a reset, each under its own reason', () => {
      const { policy, changes } = camera(true, addEveryOptional)
      policy.bindMotionSensor(new Service.MotionSensor('', ''))
      const order = [
        'recordingActive',
        'recordingAudioActive',
        'eventSnapshotsActive',
        'periodicSnapshotsActive',
        'homeKitCameraActive',
        'globalStreamingEnabled',
        'operatingModeIndicator',
        'manuallyDisabled',
        'nightVision',
        'thirdPartyCameraActive',
        'motionEnabled',
      ]

      policy.restore({
        ...PERSISTED_SLICE,
        globalStreamingEnabled: true,
        operatingModeIndicator: true,
        manuallyDisabled: false,
        nightVision: false,
        thirdPartyCameraActive: false,
        motionEnabled: false,
      })

      assert.deepEqual(changes.map(({ field }) => field), order)
      assert.deepEqual(changes.at(-1), { field: 'motionEnabled', value: false, reason: 'restore' })

      changes.length = 0
      policy.reset()

      assert.deepEqual(changes.map(({ field }) => field), order)
      assert.deepEqual(changes.at(-1), { field: 'motionEnabled', value: true, reason: 'reset' })
    })

    it('carries a restored motion enabled untouched without the global service, and serializes a slice without it as before', () => {
      const { policy } = camera(false)
      const slice: OperatingModeState = {
        ...PERSISTED_SLICE,
        motionEnabled: false,
      }

      policy.restore(slice)

      assert.deepEqual(policy.serialize(), slice)

      policy.restore(PERSISTED_SLICE)

      assert.deepEqual(policy.serialize(), PERSISTED_SLICE)
      assert.deepEqual(Object.keys(policy.serialize()!), Object.keys(PERSISTED_SLICE))
    })

    it('drops a motion enabled the plugin removes, reading the default, and binds one it adds again', async () => {
      const { policy, changes } = camera()
      const motionSensor = new Service.MotionSensor('', '')
      policy.bindMotionSensor(motionSensor)
      const removed = motionSensor.getCharacteristic(Characteristic.MotionEnabled)
      removed.updateValue(false)

      assert.equal(policy.motionEnabled, false)

      motionSensor.removeCharacteristic(removed)

      assert.equal(policy.motionEnabled, true)

      changes.length = 0
      const added = motionSensor.getCharacteristic(Characteristic.MotionEnabled)
      await added.handleSetRequest(true, HUB)

      assert.deepEqual(changes, [
        { field: 'motionEnabled', value: true, reason: 'write' },
      ])
      assert.equal(policy.motionEnabled, true)
    })
  })
})
