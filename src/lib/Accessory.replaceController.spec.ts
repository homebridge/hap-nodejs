import type { BufferCamera } from '../test-utils/cameraFixtures.js'
import type { CameraVideoTier, OperatingModeChange } from './camera/index.js'
import type { CharacteristicChange } from './Characteristic.js'
import type {
  CameraBufferRecordingOptions,
  CameraCapabilitiesOptions,
  CameraControllerLegacyOptions,
  Controller,
  ControllerIdentifier,
  ControllerServiceMap,
  PrepareStreamCallback,
} from './controller/index.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import { afterEach, describe, it, mock } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { callArguments } from '../test-utils/callArguments.js'
import {
  bufferCamera,
  buildEmitterConnection,
  createCameraControllerOptions,
  keptRunning,
  MockDelegate,
  mockRecordingOptions,
  motionZonesFunction,
  numbersOf,
  recordingUses,
  savedMapOf,
  SETUP_ENDPOINTS_HUB_REQUEST,
  streamsOf,
} from '../test-utils/cameraFixtures.js'
import { CertificateAuthority } from '../test-utils/certificateAuthority.js'
import { fakeTime } from '../test-utils/clock/fakeTime.js'
import { afterRow } from '../test-utils/runner/afterRow.js'
import { deferred, settle } from '../test-utils/settle.js'
import { Accessory, AccessoryEventTypes, Categories, MDNSAdvertiser } from './Accessory.js'
import { Bridge } from './Bridge.js'
import { decodeCameraClientCertificateStatus } from './camera/capabilities/provisioning.js'
import { CameraZoneApplicationMethod, encodeCameraZones } from './camera/capabilities/zones.js'
import { Characteristic, CharacteristicEventTypes } from './Characteristic.js'
import { CameraController, DoorbellController } from './controller/index.js'
import { HAPStatus } from './HAPServer.js'
import { PermissionTypes } from './model/AccessoryInfo.js'
import { ControllerStorage } from './model/ControllerStorage.js'
import { HAPStorage } from './model/HAPStorage.js'
import { RecordingProvisioning } from './model/RecordingProvisioning.js'
import { Service } from './Service.js'
import { EventedHTTPServer } from './util/eventedhttp.js'
import * as uuid from './util/uuid.js'

// A Camera Zones value holding one triangle, which a row draws as a hub would.
const DRAWN = encodeCameraZones({
  zoneData: [
    {
      method: CameraZoneApplicationMethod.NORMAL,
      polygons: [
        {
          identifier: 'a0000001-0000-4000-8000-00000000000a',
          vertices: [
            [0, 0],
            [100, 0],
            [0, 100],
          ],
        },
      ],
    },
  ],
  zoneDataVersion: 2,
})

// A recording configuration a hub selects from the legacy fixture's recording options.
const SELECTED_CONFIGURATION = 'AR0BBKAPAAACCAEAAAAAAAAAAwsBAQACBgEEoA8AAAIkAQEAAhIBAQECAQIDBNAHAAAEBKAPAAADCwECsAQCAkAGAwEYAxQBAQACDwEBAQIBAAMBAwQEQAAAAA=='

// The accessory's debounce of a configuration pass, one second, and a margin past it.
const CONFIGURATION_PASS_WAIT = 1100

// The cameras every row builds, each torn down as the row ends, after its accessory's destroy.
const cameras: CameraController[] = []

afterEach(() => {
  for (const camera of cameras.splice(0)) {
    camera.handleControllerRemoved()
  }

  mock.reset()
})

// A username of the row's own, whose records the destroy of each accessory published under it removes.
function username(): string {
  return Array.from(crypto.randomBytes(6), octet => octet.toString(16).padStart(2, '0').toUpperCase()).join(':')
}

// Publishes an accessory through the advertiser the suite mocks, and destroys it as the row ends.
async function publish(target: Accessory, name: string): Promise<void> {
  afterRow(async () => {
    await target.destroy()
  })

  await target.publish({
    advertiser: MDNSAdvertiser.BONJOUR,
    category: Categories.CAMERA,
    pincode: '031-45-154',
    username: name,
  })
}

// An accessory, alone or bridged on a bridge of its own, and the accessory a publish takes: itself, or its bridge.
function hosted(topology: 'alone' | 'bridged'): { accessory: Accessory, host: Accessory } {
  const accessory = new Accessory('Camera', uuid.generate(crypto.randomUUID()))

  if (topology === 'alone') {
    return { accessory, host: accessory }
  }

  const bridge = new Bridge('Bridge', uuid.generate(crypto.randomUUID()))

  bridge.addBridgedAccessory(accessory)

  return { accessory, host: bridge }
}

// The record a hub's whole provisioning left a camera under the username given: a credential valid for sixty days, a Camera Key, a publishing point and the
// marks. A camera that records with the block and loads it reads no update needed.
async function provisioned(name: string, accessory: Accessory): Promise<void> {
  const day = 24 * 60 * 60 * 1000
  const authority = new CertificateAuthority()
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })

  await RecordingProvisioning.save(name, accessory.UUID, {
    cameraKey: {
      key: Buffer.alloc(32, 0x5A),
      keyNumber: 7n,
    },
    clipMark: 9n,
    credential: {
      ca: authority.certificate,
      certificate: authority.issue(publicKey, new Date(Date.now() - day), new Date(Date.now() + 60 * day)),
      privateKey,
    },
    publishingPoint: {
      serverCACertificates: [
        {
          certificate: Buffer.from('3082a1', 'hex'),
        },
      ],
      url: 'https://ingest.example/v1/token/',
    },
    sequenceMark: 5n,
  })
}

// A camera of the row's, torn down as the row ends.
function made<C extends CameraController>(camera: C): C {
  cameras.push(camera)

  return camera
}

// What a row changes of the camera with the block it builds.
interface ModernChange {
  keepRunning?: boolean
  motion?: boolean
  occupancy?: boolean
  recording?: CameraBufferRecordingOptions | false
  snapshot?: CameraCapabilitiesOptions['snapshot']
  tiers?: CameraVideoTier[]
  zones?: boolean
}

/* A camera with the camera capabilities block that records from its camera buffer, its first sensor recording tier 1, keeping tier 2 running where the row
 * says, drawing its zones through a function unless the row says not, and its streaming delegate a script, its options changed as the row gives.
 */
function modern(change: ModernChange = {}): BufferCamera & { camera: CameraController } {
  const camera = bufferCamera(change.recording === false
    ? undefined
    : change.recording)
  const [sensor] = camera.options.cameraCapabilities.videoSensors

  sensor.tiers = (change.tiers ?? recordingUses([1])).map(tier => keptRunning(tier, (change.keepRunning === true) && (tier.id === 2)))
  sensor.motionZones = change.zones === false
    ? undefined
    : motionZonesFunction()

  if (change.recording === false) {
    camera.options.cameraCapabilities.recording = false
  }

  if (change.snapshot) {
    camera.options.cameraCapabilities.snapshot = change.snapshot
  }

  camera.options.sensors = { motion: change.motion ?? true, occupancy: change.occupancy ?? true }

  return {
    ...camera,
    camera: made(new CameraController(camera.options)),
  }
}

function legacy(options: Partial<CameraControllerLegacyOptions> = {}): CameraController {
  return made(new CameraController({
    ...createCameraControllerOptions(),
    ...options,
  }))
}

// The controller standing on an accessory under the camera's id.
function standingOf(accessory: Accessory): Controller | undefined {
  // @ts-expect-error: private access
  const controllers: Record<ControllerIdentifier, { controller: Controller }> = accessory.controllers

  return controllers.camera?.controller
}

// The keys under the capability prefix of the service map of the controller standing on an accessory under the camera's id.
function capabilityKeysOf(accessory: Accessory): string[] {
  // @ts-expect-error: private access
  const controllers: Record<ControllerIdentifier, { serviceMap: ControllerServiceMap }> = accessory.controllers

  return Object.keys(controllers.camera.serviceMap).filter(key => key.startsWith('cameraCapabilities:'))
}

// The message a call throws, or none.
function attempt(call: () => void): string | undefined {
  try {
    call()
  } catch (error) {
    return (error as Error).message
  }

  return undefined
}

// Every move of every characteristic of the accessory's services from here on, by the characteristic's name, a write that leaves a value as it stands
// recording nothing, as a subscribed hub hears it.
function movesOf(accessory: Accessory): string[] {
  const moves: string[] = []

  for (const service of accessory.services) {
    for (const characteristic of service.characteristics) {
      characteristic.on(CharacteristicEventTypes.CHANGE, ({ newValue, oldValue }: CharacteristicChange) => {
        if (newValue !== oldValue) {
          moves.push(characteristic.displayName)
        }
      })
    }
  }

  return moves
}

// The HomeKit Camera Active a hub writes on the accessory's camera, its recording service's where it records and its global service's otherwise.
function homeKitCameraActiveOf(accessory: Accessory): Characteristic {
  const service = accessory.getService(Service.CameraOperatingMode) ?? accessory.getService(Service.CameraGlobalOperatingMode)

  return service!.getCharacteristic(Characteristic.HomeKitCameraActive)
}

// The refusal of a call made inside the accessory's own controller work, whatever the accessory's name reads once a publish has tagged it.
const REFUSAL = /^\[Camera.*\] replaceController was called while HAP-NodeJS was calling a controller of the accessory\. Call it on a later turn\./

describe('Accessory.replaceController', () => {
  describe('what a replacement keeps', () => {
    /* A camera of the form given configured on an accessory alone or bridged, published, paired with a hub and switched off by it, what the row sets
     * after that set, and the camera replaced by one with the same options: the accessory and its host, the camera's numbers and pairings before the
     * replacement, the username and the replacement.
     */
    async function replaced(form: 'legacy' | 'modern', topology: 'alone' | 'bridged', set: (accessory: Accessory, camera: CameraController) => Promise<void>):
    Promise<{ accessory: Accessory, host: Accessory, name: string, numbers: Record<string, number>, pairings: string[], replacement: CameraController }> {
      const name = username()
      const { accessory, host } = hosted(topology)
      const build = (): CameraController => (form === 'legacy')
        ? legacy()
        : modern().camera
      const first = build()

      // The record a hub's provisioning left the camera, which a camera that records with the block keeps.
      await provisioned(name, accessory)
      accessory.configureController(first)
      await publish(host, name)
      host._accessoryInfo!.addPairedClient('Hub', crypto.randomBytes(32), PermissionTypes.ADMIN)
      await homeKitCameraActiveOf(accessory).handleSetRequest(Characteristic.HomeKitCameraActive.OFF, buildEmitterConnection())
      await set(accessory, first)
      await settle()

      const numbers = numbersOf(accessory)
      const pairings = Object.keys(host._accessoryInfo!.pairedClients)
      const replacement = build()

      accessory.replaceController(first, replacement)
      await settle()

      return {
        accessory,
        host,
        name,
        numbers,
        pairings,
        replacement,
      }
    }

    for (const [form, topology] of [
      ['legacy', 'alone'],
      ['legacy', 'bridged'],
      ['modern', 'alone'],
      ['modern', 'bridged'],
    ] as const) {
      it(`keeps the pairing, every service and its instance ID and the settings of a ${form} camera ${topology}`, async () => {
        const { accessory, host, numbers, pairings, replacement } = await replaced(form, topology, async () => undefined)

        assert.equal(standingOf(accessory), replacement)
        assert.deepEqual(numbersOf(accessory), numbers)
        assert.deepEqual(Object.keys(host._accessoryInfo!.pairedClients), pairings)
        assert.deepEqual([replacement.serialize()!.operatingMode?.homeKitCameraActive, homeKitCameraActiveOf(accessory).value], [
          false,
          Characteristic.HomeKitCameraActive.OFF,
        ])
      })
    }

    for (const topology of ['alone', 'bridged'] as const) {
      it(`keeps the zones, the mutes and the upload credential of a modern camera ${topology}`, async () => {
        const { accessory, name, replacement } = await replaced('modern', topology, async (target, camera) => {
          await target.getService(Service.CameraMotionZones)!.getCharacteristic(Characteristic.CameraZones).handleSetRequest(DRAWN, buildEmitterConnection())
          camera.setMicrophoneMuted(true)
        })
        const state = replacement.serialize()!

        assert.deepEqual([state.microphoneMuted, accessory.getService(Service.Microphone)!.getCharacteristic(Characteristic.Mute).value], [true, true])
        assert.equal(accessory.getService(Service.CameraMotionZones)!.getCharacteristic(Characteristic.CameraZones).value, DRAWN)
        assert.ok(Object.values(state.motionZonesManagements!).map(({ zones }) => zones).includes(DRAWN))
        assert.equal(RecordingProvisioning.load(name, accessory.UUID)?.cameraKey?.keyNumber, 7n)
      })
    }

    it('restores the stored state at the publish of a camera replaced before its accessory\'s first publish', async () => {
      const name = username()
      const saved = new Accessory('Camera', uuid.generate(crypto.randomUUID()))

      saved.configureController(legacy())
      await publish(saved, name)
      await homeKitCameraActiveOf(saved).handleSetRequest(Characteristic.HomeKitCameraActive.OFF, buildEmitterConnection())
      await settle()
      await saved.unpublish()

      // The cached accessory a restart deserializes, its camera configured and then replaced before the publish loads the storage.
      const restored = Accessory.deserialize(Accessory.serialize(saved))
      const first = legacy()
      const replacement = legacy()
      const firstRestores = mock.method(first, 'deserialize')

      const reasons: string[] = []

      replacement.on('operating-mode-change', ({ reason }: OperatingModeChange) => void reasons.push(reason))
      restored.configureController(first)
      restored.replaceController(first, replacement)

      const beforePublish = [...reasons]

      await publish(restored, name)

      assert.ok(!beforePublish.includes('restore'))
      assert.ok(reasons.includes('restore'))
      assert.equal(replacement.serialize()!.operatingMode?.homeKitCameraActive, false)
      assert.equal(firstRestores.mock.callCount(), 0)
    })

    it('takes a camera to a doorbell and back, the Doorbell joining and leaving and every other service keeping its instance ID', async () => {
      const { accessory } = hosted('alone')
      const camera = legacy()

      accessory.configureController(camera)
      await publish(accessory, username())

      const numbers = numbersOf(accessory)
      const doorbell = made(new DoorbellController(createCameraControllerOptions()))

      accessory.replaceController(camera, doorbell)

      assert.notEqual(accessory.getService(Service.Doorbell), undefined)
      assert.partialDeepStrictEqual(numbersOf(accessory), numbers)

      const again = legacy()

      accessory.replaceController(doorbell, again)

      assert.equal(accessory.getService(Service.Doorbell), undefined)
      assert.deepEqual(numbersOf(accessory), numbers)
      assert.equal(standingOf(accessory), again)
    })

    for (const topology of ['alone', 'bridged'] as const) {
      it(`keeps the Camera Capabilities service of a modern camera ${topology} replaced by a legacy camera at its instance ID, `
        + 'listing no video sensors, and drops every other service of the block', async () => {
        const { accessory, host } = hosted(topology)
        const first = modern()

        accessory.configureController(first.camera)
        await publish(host, username())

        const advertised = accessory.getService(Service.CameraCapabilities)!
        const number = advertised.iid
        const replacement = legacy()

        assert.ok(capabilityKeysOf(accessory).length > 1)

        accessory.replaceController(first.camera, replacement)
        await settle()

        const kept = accessory.getService(Service.CameraCapabilities)

        assert.equal(standingOf(accessory), replacement)
        assert.deepEqual(capabilityKeysOf(accessory), ['cameraCapabilities:cameraCapabilities'])
        assert.equal(kept, advertised)
        assert.equal(kept?.iid, number)
        assert.equal(Buffer.from(advertised.getCharacteristic(Characteristic.CameraCapabilitiesData).value as string, 'base64').toString('hex'), '0101010200')
        assert.equal(accessory.getService(Service.CameraGlobalOperatingMode), undefined)
      })
    }

    for (const topology of ['alone', 'bridged'] as const) {
      it(`adopts the kept Camera Capabilities service at its instance ID for a modern camera ${topology} replacing a legacy camera `
        + 'that replaced a modern one, listing its video sensors again', async () => {
        const { accessory, host } = hosted(topology)
        const first = modern()

        accessory.configureController(first.camera)
        await publish(host, username())

        const advertised = accessory.getService(Service.CameraCapabilities)!
        const number = advertised.iid
        const value = advertised.getCharacteristic(Characteristic.CameraCapabilitiesData).value
        const returned = legacy()
        const back = modern()

        accessory.replaceController(first.camera, returned)
        await settle()

        assert.equal(attempt(() => accessory.replaceController(returned, back.camera)), undefined)
        await settle()

        const adopted = accessory.getService(Service.CameraCapabilities)

        assert.equal(standingOf(accessory), back.camera)
        assert.ok(capabilityKeysOf(accessory).length > 1)
        assert.equal(adopted, advertised)
        assert.equal(adopted?.iid, number)
        assert.equal(advertised.getCharacteristic(Characteristic.CameraCapabilitiesData).value, value)
      })
    }
  })

  describe('what a replacement ends', () => {
    it('hands the running camera a context reading not published before its teardown, as at a removal', async () => {
      const { accessory } = hosted('alone')
      const first = legacy()
      const handleAccessoryContext = first.handleAccessoryContext.bind(first)
      const handleControllerRemoved = first.handleControllerRemoved.bind(first)
      const calls: ({ published: boolean } | 'removed')[] = []

      mock.method(first, 'handleAccessoryContext').mock.mockImplementation((context) => {
        calls.push({ published: context.published })
        handleAccessoryContext(context)
      })
      const removed = mock.method(first, 'handleControllerRemoved', () => {
        calls.push('removed')
        handleControllerRemoved()
      })

      accessory.configureController(first)
      await publish(accessory, username())
      const standing = calls.length

      accessory.replaceController(first, legacy())

      assert.deepEqual(calls.slice(standing), [
        { published: false },
        'removed',
      ])
      assert.equal(removed.mock.callCount(), 1)
    })

    it('ends every tier\'s stream inside the call, its cleanup before the replacement\'s start of the tier, and a snapshot in progress, the replacement hearing '
      + 'its restore', async () => {
      const { accessory } = hosted('alone')
      const log: string[] = []
      const fetched = deferred()
      const first = modern({
        keepRunning: true,
        snapshot: async (_request, signal) => {
          signal.addEventListener('abort', () => void log.push('snapshot aborted'))
          await fetched.promise

          return Buffer.alloc(0)
        },
      })

      first.delegate.tierDemandStarted.mock.mockImplementation(async (stream) => {
        log.push(`start ${stream.tier.id}`)
        stream.defer(() => void log.push(`cleanup ${stream.tier.id}`))
      })
      accessory.configureController(first.camera)
      await publish(accessory, username())
      const snapshot = first.camera.handleSnapshotRequest(360, 640)
      await settle()

      const second = modern({ keepRunning: true })

      second.camera.on('operating-mode-change', ({ reason }: OperatingModeChange) => void log.push(`second ${reason}`))
      second.delegate.tierDemandStarted.mock.mockImplementation(async (stream) => {
        log.push(`second start ${stream.tier.id}`)
      })
      log.push('call')
      accessory.replaceController(first.camera, second.camera)
      log.push('returned')
      fetched.resolve()

      const heard = log.slice(log.indexOf('call'))

      assert.ok([
        'snapshot aborted',
        'cleanup 2',
        'second restore',
        'second start 2',
      ].every(entry => heard.includes(entry)))
      assert.ok(log.indexOf('snapshot aborted') < log.indexOf('returned'))
      await assert.rejects(snapshot, (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.ok(log.indexOf('cleanup 2') < log.indexOf('second start 2'))
      assert.ok(log.indexOf('second start 2') < log.indexOf('returned'))
    })
  })

  describe('the configuration number', () => {
    for (const [what, change, raised] of [
      ['the same options', {}, 0],
      [
        'a changed tier',
        {
          tiers: recordingUses([1]).filter(tier => tier.id !== 3),
        },
        1,
      ],
      [
        'a sensor added',
        { occupancy: true },
        1,
      ],
      [
        'a changed prebuffer',
        {
          recording: { prebuffer: 4000 },
        },
        0,
      ],
    ] as const) {
      it(`moves as a restart would at ${what}, once at the next configuration pass, alone and through a bridge`, async () => {
        // A faked clock runs each pass the accessory debounces, which is why every accessory of the row is built under it.
        fakeTime.install({
          fake: ['setTimeout'],
        })

        try {
          for (const topology of ['alone', 'bridged'] as const) {
            const { accessory, host } = hosted(topology)
            const first = modern({ occupancy: false })

            accessory.configureController(first.camera)
            await publish(host, username())
            await fakeTime.advanceAsync(CONFIGURATION_PASS_WAIT)

            const number = host._accessoryInfo!.getConfigVersion()

            accessory.replaceController(first.camera, modern({ occupancy: false, ...change }).camera)
            await fakeTime.advanceAsync(CONFIGURATION_PASS_WAIT)

            assert.equal(host._accessoryInfo!.getConfigVersion() - number, raised)
          }
        } finally {
          fakeTime.uninstall()
        }
      })
    }

    // A camera with neither recording nor zones nor a sensor beside motion raises no configuration change of its own as its replacement configures, which
    // is why its pass comes from the replacement's own request.
    it('moves once at a changed tier of a camera that only streams, at the next configuration pass, alone and through a bridge', async () => {
      fakeTime.install({
        fake: ['setTimeout'],
      })

      try {
        for (const topology of ['alone', 'bridged'] as const) {
          const { accessory, host } = hosted(topology)
          const streaming = { occupancy: false, recording: false, zones: false } as const
          const first = modern(streaming)

          accessory.configureController(first.camera)
          await publish(host, username())
          await fakeTime.advanceAsync(CONFIGURATION_PASS_WAIT)

          const number = host._accessoryInfo!.getConfigVersion()

          const tiers = recordingUses([1]).filter(tier => tier.id !== 3)

          accessory.replaceController(first.camera, modern({ ...streaming, tiers }).camera)
          await fakeTime.advanceAsync(CONFIGURATION_PASS_WAIT)

          assert.equal(host._accessoryInfo!.getConfigVersion() - number, 1)
        }
      } finally {
        fakeTime.uninstall()
      }
    })

    for (const [state, active] of [
      ['on', Characteristic.HomeKitCameraActive.ON],
      ['off', Characteristic.HomeKitCameraActive.OFF],
    ] as const) {
      it(`tells a subscriber to every characteristic of a provisioned camera switched ${state} replaced with the same options of Buffer Event Sequence `
        + 'Number alone', async () => {
        const name = username()
        const { accessory } = hosted('alone')
        const first = modern()

        await provisioned(name, accessory)
        accessory.configureController(first.camera)
        await publish(accessory, name)
        await homeKitCameraActiveOf(accessory).handleSetRequest(active, buildEmitterConnection())
        await settle()

        const status = accessory.getService(Service.CameraClientCertificateManagement)!.getCharacteristic(Characteristic.CameraClientCertificateStatus)

        assert.deepEqual(decodeCameraClientCertificateStatus(status.value as string), { needsUpdate: false })

        const moves = movesOf(accessory)

        accessory.replaceController(first.camera, modern().camera)
        await settle()

        assert.deepEqual(new Set(moves), new Set(['Buffer Event Sequence Number']))
      })
    }
  })

  it('keeps a legacy camera recording through changed recording options, its selected configuration kept where the options match and dropped where not', async () => {
    const { accessory } = hosted('alone')
    const first = legacy()

    accessory.configureController(first)
    await publish(accessory, username())

    const recording = accessory.getService(Service.CameraRecordingManagement)!

    await recording.getCharacteristic(Characteristic.Active).handleSetRequest(Characteristic.Active.ACTIVE, buildEmitterConnection())
    await recording.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).handleSetRequest(SELECTED_CONFIGURATION, buildEmitterConnection())

    const same = legacy()

    accessory.replaceController(first, same)

    const changed = legacy({
      recording: {
        delegate: createCameraControllerOptions().recording!.delegate,
        options: { ...mockRecordingOptions, prebufferLength: mockRecordingOptions.prebufferLength + 1000 },
      },
    })

    const kept = same.serialize()!

    accessory.replaceController(same, changed)

    const dropped = changed.serialize()!

    assert.deepEqual([kept.operatingMode?.recordingActive, kept.recordingManagement?.selectedConfiguration], [true, SELECTED_CONFIGURATION])
    assert.deepEqual([dropped.operatingMode?.recordingActive, dropped.recordingManagement?.selectedConfiguration], [true, undefined])
  })

  it('runs a hub\'s next Setup Endpoints write on a replaced legacy camera\'s stream through one prepareStream, the replacement\'s delegate\'s', async () => {
    const { accessory } = hosted('alone')
    const prepared: string[] = []
    // A legacy camera whose delegate notes each prepareStream under the label given and answers it with a failure, which the write answers as its status.
    const labeled = (label: string): CameraController => {
      const delegate = new MockDelegate()

      mock.method(delegate, 'prepareStream', ((_request: unknown, callback: PrepareStreamCallback) => {
        prepared.push(label)
        callback(new Error('The row prepares no stream.'))
      }) as () => void)

      return legacy({ delegate })
    }
    const first = labeled('running')

    accessory.configureController(first)
    await publish(accessory, username())
    accessory.replaceController(first, labeled('replacement'))

    const setupEndpoints = accessory.getServiceById(Service.CameraRTPStreamManagement, '0')!.getCharacteristic(Characteristic.SetupEndpoints)

    await assert.rejects(
      setupEndpoints.handleSetRequest(SETUP_ENDPOINTS_HUB_REQUEST, buildEmitterConnection('IPv4')),
      (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    )
    assert.deepEqual(prepared, ['replacement'])
  })

  describe('its refusals', () => {
    it('refuses a controller not configured on the accessory, a replacement that is the same object and one that is no camera, changing nothing', async () => {
      const { accessory } = hosted('alone')
      const camera = legacy()

      accessory.configureController(camera)
      await publish(accessory, username())

      assert.deepEqual([
        attempt(() => accessory.replaceController(legacy(), legacy())),
        attempt(() => accessory.replaceController(camera, camera)),
        // @ts-expect-error: a controller that is no camera's
        attempt(() => accessory.replaceController(camera, {
          controllerId: () => 'camera',
        })),
      ], [
        `[${accessory.displayName}] replaceController was handed a camera's controller that is not the one configured on the accessory.`,
        `[${accessory.displayName}] replaceController takes a camera's controller configured on the accessory and another camera's controller to take its place.`,
        `[${accessory.displayName}] replaceController takes a camera's controller configured on the accessory and another camera's controller to take its place.`,
      ])
      assert.equal(standingOf(accessory), camera)
    })

    for (const [what, type, own, standing, change] of [
      [
        'a motion sensor of the plugin\'s own beside a replacement that builds one',
        'MotionSensor',
        (): Service => new Service.MotionSensor('Own', 'own'),
        {
          motion: false,
        },
        {
          motion: true,
          recording: false,
        },
      ],
      [
        'a Camera Operating Mode of the plugin\'s own beside a replacement that records',
        'CameraOperatingMode',
        (): Service => new Service.CameraOperatingMode('Own', 'own'),
        {
        },
        {},
      ],
    ] as const) {
      it(`refuses ${what} before the running camera leaves, which keeps streaming and keeps its listeners`, async () => {
        const { accessory } = hosted('alone')
        // The running camera records nothing, and gives no motion sensor where the row's replacement adds one.
        const first = modern({ ...standing, keepRunning: true, recording: false })
        const heard = mock.fn<(change: OperatingModeChange) => void>()

        first.camera.on('operating-mode-change', heard)
        accessory.configureController(first.camera)
        accessory.addService(own())
        await publish(accessory, username())

        assert.equal(attempt(() => accessory.replaceController(first.camera, modern(change).camera)), `[${accessory.displayName}] replaceController cannot `
        + `replace the camera: the replacement builds its own ${type} service, and the accessory holds another the running camera does not. Remove that service `
        + 'from the accessory first or, where the replacement\'s options take one, hand it to the replacement.')
        assert.equal(standingOf(accessory), first.camera)
        assert.deepEqual(streamsOf(first.delegate, 2).map(stream => first.delegate.disposals.get(stream)?.mock.callCount()), [0])

        const active = accessory.getService(Service.CameraGlobalOperatingMode)!.getCharacteristic(Characteristic.HomeKitCameraActive)

        await active.handleSetRequest(Characteristic.HomeKitCameraActive.OFF, buildEmitterConnection())

        assert.ok(heard.mock.callCount() > 0)
      })
    }

    it('refuses nothing for a motion sensor of the plugin\'s own with a subtype beside the camera\'s, which the replacement adopts', async () => {
      const { accessory } = hosted('alone')
      const camera = legacy()

      accessory.configureController(camera)
      accessory.addService(new Service.MotionSensor('Person', 'person'))
      await publish(accessory, username())

      const replacement = legacy()

      assert.equal(attempt(() => accessory.replaceController(camera, replacement)), undefined)
      assert.deepEqual(accessory.services.filter(service => service.UUID === Service.MotionSensor.UUID).map(({ subtype }) => subtype), ['', 'person'])
    })

    for (const [what, build] of [
      [
        'a legacy camera',
        (): CameraController => legacy(),
      ],
      [
        'a legacy camera in legacy mode',
        (): CameraController => made(new CameraController(createCameraControllerOptions(), true)),
      ],
      [
        'a legacy doorbell',
        (): CameraController => made(new DoorbellController(createCameraControllerOptions())),
      ],
      [
        'a camera that records with the block',
        (): CameraController => modern().camera,
      ],
      [
        'a camera with the block that records nothing',
        (): CameraController => modern({ recording: false }).camera,
      ],
      [
        'a doorbell with the block',
        (): CameraController => made(new DoorbellController(bufferCamera().options)),
      ],
    ] as [string, () => CameraController][]) {
      it(`answers for ${what} exactly the types its construct builds with an empty subtype`, () => {
        const camera = build()
        const types = camera.serviceTypesWithoutSubtype().map(({ UUID }) => UUID)
        const built = Object.values(savedMapOf(build())).filter(service => service?.subtype === '').map(service => service!.UUID)

        assert.deepEqual(types.toSorted(), built.toSorted())
      })
    }
  })

  describe('the moments it is refused in', () => {
    // A controller of the plugin's own under an id of its own, which runs what the row hands it inside its configure, its removal or its reset.
    class InsideController implements Controller {
      readonly inside: () => void

      constructor(inside: () => void) {
        this.inside = inside
      }

      controllerId(): ControllerIdentifier {
        return 'inside'
      }

      constructServices(): ControllerServiceMap {
        return {}
      }

      initWithServices(): void {
        // nothing to restore
      }

      configureServices(): void {
        this.inside()
      }

      handleControllerRemoved(): void {
        this.inside()
      }

      handleFactoryReset(): void {
        this.inside()
      }
    }

    it('refuses it inside a configure, a removal and an unpairing\'s reset, and allows it a turn later', async () => {
      const { accessory } = hosted('alone')
      const camera = legacy()
      const refusals: (string | undefined)[] = []
      const inside = new InsideController(() => void refusals.push(attempt(() => accessory.replaceController(camera, legacy()))))

      accessory.configureController(camera)
      await publish(accessory, username())
      accessory.configureController(inside)
      // @ts-expect-error: private access
      accessory.handleAccessoryUnpairedForControllers()
      accessory.removeController(inside)

      // The configure, the unpairing's reset, and the removal's reset and teardown.
      assert.equal(refusals.length, 4)
      for (const refusal of refusals) {
        assert.match(refusal!, REFUSAL)
      }
      assert.equal(standingOf(accessory), camera)

      await new Promise(resolve => setImmediate(resolve))

      assert.equal(attempt(() => accessory.replaceController(camera, legacy())), undefined)
    })

    it('refuses it inside a restore at a configure, at a publish and at a link, and inside the reset of a restore that failed at a publish', async () => {
      const name = username()
      const refusals = new Map<string, string | undefined>()
      // A camera whose listener of a restored or a reset value tries a replacement, the moment's first try kept under its label.
      const hooked = (accessory: Accessory, moment: string): CameraController => {
        const camera = legacy()

        camera.on('operating-mode-change', ({ reason }: OperatingModeChange) => {
          if (!refusals.has(moment) && ((reason === 'restore') || (reason === 'reset'))) {
            refusals.set(moment, attempt(() => accessory.replaceController(camera, legacy())))
          }
        })

        return camera
      }
      // A camera's stored state switched off, whose restore tells each switch it moves.
      const switchedOff = {
        ...legacy().serialize()!,
        operatingMode: {
          ...legacy().serialize()!.operatingMode!,
          homeKitCameraActive: false,
        },
      }
      const store = (key: string, accessory: Accessory, data: unknown): void => HAPStorage.storage().setItemSync(ControllerStorage.persistKey(key), {
        accessories: {
          [accessory.UUID]: [
            {
              controllerData: { data },
              type: 'camera',
            },
          ],
        },
      })

      // At a publish, and at a configure on a published accessory whose storage holds the camera's state.
      const atPublish = new Accessory('Camera', uuid.generate(crypto.randomUUID()))
      const atConfigure = new Accessory('Camera', uuid.generate(crypto.randomUUID()))
      const configureName = username()

      store(name, atPublish, switchedOff)
      store(configureName, atConfigure, switchedOff)
      atPublish.configureController(hooked(atPublish, 'publish'))
      await publish(atPublish, name)
      await publish(atConfigure, configureName)
      atConfigure.configureController(hooked(atConfigure, 'configure'))

      // At a link to a published bridge, whose storage holds the bridged camera's state.
      const bridgeName = username()
      const bridge = new Bridge('Bridge', uuid.generate(crypto.randomUUID()))
      const bridged = new Accessory('Camera', uuid.generate(crypto.randomUUID()))

      store(bridgeName, bridged, switchedOff)
      bridge.addBridgedAccessory(new Accessory('Other', uuid.generate(crypto.randomUUID())))
      bridge.controllerStorage.purgeUnidentifiedAccessoryData = false
      await publish(bridge, bridgeName)
      bridged.configureController(hooked(bridged, 'link'))
      bridge.addBridgedAccessory(bridged)

      // At the reset of a stored state the restore cannot read, at a publish.
      const unreadable = new Accessory('Camera', uuid.generate(crypto.randomUUID()))
      const unreadableName = username()

      HAPStorage.storage().setItemSync(ControllerStorage.persistKey(unreadableName), {
        accessories: {
          [unreadable.UUID]: [
            {
              controllerData: { data: null },
              type: 'camera',
            },
          ],
        },
      })
      mock.method(console, 'warn', () => undefined)
      unreadable.configureController(hooked(unreadable, 'reset'))
      await publish(unreadable, unreadableName)

      assert.deepEqual(new Set(refusals.keys()), new Set([
        'configure',
        'link',
        'publish',
        'reset',
      ]))
      for (const refusal of refusals.values()) {
        assert.match(refusal!, REFUSAL)
      }
    })

    it('refuses it inside a tier\'s start at a publish and inside the context hand at an unlink and at an unpublish', async () => {
      const refusals: (string | undefined)[] = []
      const { accessory, host } = hosted('bridged')
      const kept = modern({ keepRunning: true })
      const pending = deferred()

      kept.delegate.tierDemandStarted.mock.mockImplementation(async (_stream, signal) => {
        refusals.push(attempt(() => accessory.replaceController(kept.camera, legacy())))
        signal.addEventListener('abort', () => void refusals.push(attempt(() => accessory.replaceController(kept.camera, legacy()))))
        await pending.promise
      })
      accessory.configureController(kept.camera)
      await publish(host, username())
      host.removeBridgedAccessory(accessory)

      const alone = new Accessory('Camera', uuid.generate(crypto.randomUUID()))
      const camera = modern({ keepRunning: true })

      camera.delegate.tierDemandStarted.mock.mockImplementation(async (_stream, signal) => {
        signal.addEventListener('abort', () => void refusals.push(attempt(() => alone.replaceController(camera.camera, legacy()))))
        await pending.promise
      })
      alone.configureController(camera.camera)
      await publish(alone, username())
      await alone.unpublish()
      pending.resolve()

      assert.equal(refusals.length, 3)
      for (const refusal of refusals) {
        assert.match(refusal!, REFUSAL)
      }
    })
  })

  describe('the moments it is allowed in', () => {
    it('allows it inside a listener of a hub\'s write, the replacement holding the written value, and inside a tier\'s start that the source\'s return raised, '
      + 'printing nothing a turn later', async () => {
      const warn = mock.method(console, 'warn')
      const error = mock.method(console, 'error')
      const { accessory } = hosted('alone')
      const first = modern({ keepRunning: true })
      const replacements: CameraController[] = []

      first.camera.on('operating-mode-change', ({ reason }: OperatingModeChange) => {
        if (reason === 'write') {
          replacements.push(modern().camera)
          accessory.replaceController(first.camera, replacements[0])
        }
      })
      accessory.configureController(first.camera)
      await publish(accessory, username())
      await homeKitCameraActiveOf(accessory).handleSetRequest(Characteristic.HomeKitCameraActive.OFF, buildEmitterConnection())

      assert.equal(standingOf(accessory), replacements[0])
      assert.equal(replacements[0].serialize()!.operatingMode?.homeKitCameraActive, false)

      const away = modern({ keepRunning: true })
      const third = modern({ keepRunning: true })

      away.camera.updateSourceState('away')
      away.delegate.tierDemandStarted.mock.mockImplementation(async () => {
        accessory.replaceController(away.camera, third.camera)
      })
      await homeKitCameraActiveOf(accessory).handleSetRequest(Characteristic.HomeKitCameraActive.ON, buildEmitterConnection())
      accessory.replaceController(replacements[0], away.camera)
      away.camera.updateSourceState('available')
      await new Promise(resolve => setImmediate(resolve))
      await settle()

      assert.equal(standingOf(accessory), third.camera)
      assert.deepEqual([
        callArguments(warn),
        callArguments(error),
      ], [[], []])
    })
  })

  it('allows it inside a listener of the accessory\'s unpaired event, printing nothing a turn later', async () => {
    const warn = mock.method(console, 'warn')
    const error = mock.method(console, 'error')
    const { accessory } = hosted('alone')
    const first = legacy()
    const replacement = legacy()
    const callback = mock.fn()

    mock.method(EventedHTTPServer, 'destroyExistingConnectionsAfterUnpair', () => undefined)
    accessory.configureController(first)
    await publish(accessory, username())
    accessory._accessoryInfo!.addPairedClient('Hub', crypto.randomBytes(32), PermissionTypes.ADMIN)
    accessory.on(AccessoryEventTypes.UNPAIRED, () => accessory.replaceController(first, replacement))
    // @ts-expect-error: private access
    accessory.handleRemovePairing(Object.assign(buildEmitterConnection(), { username: 'Hub' }), 'Hub', callback)
    // The hub is answered once the pairing record is on disk, and its save shares the write that the publish asked for.
    await HAPStorage.storage().idle()
    await settle()

    assert.ok(callArguments(callback).some(given => isDeepStrictEqual(given, [0])))
    assert.equal(standingOf(accessory), replacement)
    assert.deepEqual([
      callArguments(warn),
      callArguments(error),
    ], [[], []])
  })

  describe('a throw past its check', () => {
    // Each listener a characteristic of the services given holds, by service, characteristic and event, a count of none left out.
    function listenersOf(services: readonly Service[]): Record<string, number> {
      const counts: Record<string, number> = {}

      for (const service of services) {
        for (const characteristic of service.characteristics) {
          for (const event of [CharacteristicEventTypes.GET, CharacteristicEventTypes.SET, CharacteristicEventTypes.CHANGE]) {
            if (characteristic.listenerCount(event) > 0) {
              counts[`${service.getServiceId()} ${characteristic.displayName} ${event}`] = characteristic.listenerCount(event)
            }
          }
        }
      }

      return counts
    }

    for (const form of ['legacy', 'modern'] as const) {
      it('leaves no camera registered and none active at the limit of 100 services, keeping the stored state, and refuses no '
        + `later configure, each service the two ${form} cameras share holding as many listeners after it as before the replacement`, async () => {
        const { accessory } = hosted('alone')
        const build = (occupancy: boolean): CameraController => (form === 'legacy')
          ? legacy({
              sensors: { motion: true, occupancy },
            })
          : modern({ occupancy }).camera
        const first = build(false)

        accessory.configureController(first)
        await publish(accessory, username())

        // @ts-expect-error: private access
        const { camera: { serviceMap } }: Record<ControllerIdentifier, { serviceMap: ControllerServiceMap }> = accessory.controllers
        const shared = Object.values(serviceMap).filter(service => service !== undefined)
        const before = listenersOf(shared)

        while (accessory.services.length < 100) {
          accessory.addService(new Service.Switch('Switch', `switch ${accessory.services.length}`))
        }

        assert.equal(attempt(() => accessory.replaceController(first, build(true))), 'Cannot add more than 100 services to a single accessory!')
        assert.equal(standingOf(accessory), undefined)
        // @ts-expect-error: private access
        assert.equal(accessory.activeCameraController, undefined)
        // @ts-expect-error: private access
        assert.notEqual(accessory.controllerStorage.controllerData.camera, undefined)

        accessory.removeService(accessory.services.at(-1)!)

        const corrected = build(true)

        assert.equal(attempt(() => accessory.configureController(corrected)), undefined)
        assert.equal(standingOf(accessory), corrected)
        assert.deepEqual(listenersOf(shared), before)
      })
    }
  })

  it('leaves the last of two replacements in one turn standing as the active camera', async () => {
    const { accessory } = hosted('alone')
    const first = legacy()
    const second = legacy()
    const third = legacy()

    accessory.configureController(first)
    await publish(accessory, username())
    accessory.replaceController(first, second)
    accessory.replaceController(second, third)

    assert.equal(standingOf(accessory), third)
    // @ts-expect-error: private access
    assert.equal(accessory.activeCameraController, third)
  })
})
