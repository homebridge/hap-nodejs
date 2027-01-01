import type { Mock } from 'node:test'

import type { Deferred } from '../../test-utils/settle.js'
import type { CameraControllerCapabilitiesOptions, CameraControllerOptions, CameraControllerServiceMap } from '../controller/index.js'
import type { CameraMotionZones } from '../definitions/index.js'
import type { SerializedService } from '../Service.js'
import type { CameraZonePolygon, CameraZoneVertex } from './capabilities/index.js'
import type { MotionZonesManagementState } from './MotionZonesManagement.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { getEventListeners } from 'node:events'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
import {
  buildEmitterConnection,
  capabilitiesCameraOptions,
  createCameraControllerOptions,
  FIRST_VIDEO_SENSOR,
  idleStreaming,
  motionZonesFunction,
  savedMapOf,
  SECOND_VIDEO_SENSOR,
  twoSensorCameraOptions,
  webRTCStreamingOptions,
} from '../../test-utils/cameraFixtures.js'
import { fakeTime } from '../../test-utils/clock/fakeTime.js'
import { onlyArgument } from '../../test-utils/onlyArgument.js'
import { detachedReporter } from '../../test-utils/reporterFixtures.js'
import { titleValue } from '../../test-utils/runner/titleValue.js'
import { deferred, fakeTimeoutSignals, settle } from '../../test-utils/settle.js'
import { thrownBy } from '../../test-utils/thrownBy.js'
import { Characteristic, Formats, Perms } from '../Characteristic.js'
import { CameraController } from '../controller/index.js'
import { HAPStatus } from '../HAPServer.js'
import { Service, ServiceEventTypes } from '../Service.js'
import { HAPConnectionEvent } from '../util/eventedhttp.js'
import * as uuid from '../util/uuid.js'
import { CAMERA_SPECIFICATION_VERSION } from './capabilities/cameraSensors.js'
import { CameraZoneApplicationMethod } from './capabilities/index.js'
import { decodeCameraZones, encodeCameraZones } from './capabilities/zones.js'
import { MotionZonesManagement } from './MotionZonesManagement.js'
import { DELEGATE_CALL_TIMEOUT } from './session/settleWithin.js'

// The first and the second video sensor's UUIDs in lowercase, as the registry keys them.
const FIRST = FIRST_VIDEO_SENSOR.uuid.toLowerCase()
const SECOND = SECOND_VIDEO_SENSOR.uuid.toLowerCase()

// The zone identifier the rows draw with.
const ZONE = 'a0000001-0000-4000-8000-00000000000a'

// The Camera Zones value a service starts with, Zone Data Version 2 with no entry, built through the codec as every value here is.
const DEFAULT_ZONES = encodeCameraZones({ zoneDataVersion: 2, zoneData: [] })
const DEFAULT_STATE: MotionZonesManagementState = { active: true, zones: DEFAULT_ZONES }

function polygon(identifier: string, vertices: CameraZoneVertex[]): CameraZonePolygon {
  return { identifier, vertices }
}

// A Camera Zones value holding one Zone Data entry of the given polygons.
function zonesValue(...polygons: CameraZonePolygon[]): string {
  return encodeCameraZones({
    zoneDataVersion: 2,
    zoneData: [
      { method: CameraZoneApplicationMethod.NORMAL, polygons },
    ],
  })
}

// A triangle inside each fixture sensor's dimensions, and the Zone Data the sensor's function is handed for it.
const TRIANGLE = zonesValue(polygon(ZONE, [
  [0, 0],
  [100, 0],
  [0, 100],
]))
const TRIANGLE_DATA = decodeCameraZones(TRIANGLE).zoneData

// A write's answer once it arrives, recorded rather than awaited. A row reads whether a write is still waiting: the status it was refused or failed
// with, or resolved.
function answerOf(write: Promise<unknown>): { answer?: 'resolved' | HAPStatus } {
  const record: { answer?: 'resolved' | HAPStatus } = {}

  write.then(() => {
    record.answer = 'resolved'
  }, (status: HAPStatus) => {
    record.answer = status
  })

  return record
}

// The managements a row builds, destroyed after it.
const managements: MotionZonesManagement[] = []

afterEach(() => {
  for (const management of managements.splice(0)) {
    management.destroy()
  }

  fakeTime.uninstall()
  mock.reset()
})

// A management over the first sensor's dimensions, its motionZones function the fixture's and its saves recorded, over the given saved service or a new one.
function harness(service?: CameraMotionZones): {
  management: MotionZonesManagement
  motionZones: ReturnType<typeof motionZonesFunction>
  saves: Mock<(...args: any[]) => any>
  service: CameraMotionZones
  active: Characteristic
  zones: Characteristic
} {
  const motionZones = motionZonesFunction()
  const saves = mock.fn()
  const management = new MotionZonesManagement({
    motionZones,
    reporter: detachedReporter(),
    sensorUUID: FIRST_VIDEO_SENSOR.uuid,
    sensorDimensions: { ...FIRST_VIDEO_SENSOR.dimensions },
  }, service)
  management.setupStateChangeDelegate(saves)
  managements.push(management)

  const built = management.getService()

  return {
    management,
    motionZones,
    saves,
    service: built,
    active: built.getCharacteristic(Characteristic.Active),
    zones: built.getCharacteristic(Characteristic.CameraZones),
  }
}

/* A Camera Zones write of the triangle over a fresh harness, whose function call returns a held promise that a factory reset follows the given number of
 * no-op continuations deep, as a plugin's own continuation on the call it was handed can run one. The write waits on the call before the row releases it,
 * and its answer is the status it failed with, or resolved.
 */
async function writeWithResetAfterSettling(depth: number): Promise<ReturnType<typeof harness> & { answer: 'resolved' | HAPStatus }> {
  const built = harness()
  const held = deferred()

  built.motionZones.mock.mockImplementationOnce(() => {
    let continuation: Promise<unknown> = held.promise

    for (let turn = 0; turn < depth; turn++) {
      continuation = continuation.then(() => undefined)
    }

    void continuation.then(() => built.management.handleFactoryReset())

    return held.promise
  })

  const write = built.zones.handleSetRequest(TRIANGLE, buildEmitterConnection()).then(() => 'resolved' as const, (status: HAPStatus) => status)
  await settle()
  held.resolve()
  const answer = await write
  await settle()

  return { ...built, answer }
}

describe('motionZonesManagement', () => {
  // The listener collects each rejection no handler takes during a row, any of which would end a Homebridge process.
  const unhandled: unknown[] = []
  const collect = (reason: unknown): void => {
    unhandled.push(reason)
  }

  beforeEach(() => {
    unhandled.length = 0
    process.on('unhandledRejection', collect)
  })

  afterEach(() => {
    process.off('unhandledRejection', collect)
  })

  describe('the service', () => {
    it('builds the service under the lowercase sensor UUID with the spec version, active on and no zone, and leaves an adopted one\'s values but its version', () => {
      const { management, service, active, zones } = harness()

      assert.equal(service.UUID, Service.CameraMotionZones.UUID)
      assert.equal(service.subtype, FIRST)
      assert.equal(service.getCharacteristic(Characteristic.Version).value, CAMERA_SPECIFICATION_VERSION)
      assert.equal(active.value, Characteristic.Active.ACTIVE)
      assert.deepEqual(decodeCameraZones(zones.value as string), { zoneDataVersion: 2, zoneData: [] })
      assert.equal(management.serviceKey, `cameraCapabilities:motionZones:${FIRST}`)
      assert.equal(MotionZonesManagement.serviceKey(FIRST_VIDEO_SENSOR.uuid), `cameraCapabilities:motionZones:${FIRST}`)

      const saved = new Service.CameraMotionZones('', FIRST)
      saved.updateCharacteristic(Characteristic.Active, Characteristic.Active.INACTIVE)
      saved.updateCharacteristic(Characteristic.CameraZones, TRIANGLE)
      const adopted = harness(saved)

      // An adopted service keeps what it holds until the restore or the camera's first context writes the zones in force, which are the defaults here.
      assert.equal(adopted.service, saved)
      assert.equal(adopted.active.value, Characteristic.Active.INACTIVE)
      assert.equal(adopted.zones.value, TRIANGLE)
      assert.equal(saved.getCharacteristic(Characteristic.Version).value, CAMERA_SPECIFICATION_VERSION)
      assert.deepEqual(adopted.management.serialize(), DEFAULT_STATE)
    })

    it('gives a service saved without Sensor UUID the sensor\'s UUID and its saved Camera Zones Notify, raising no characteristic warning', () => {
      // A zones service as an accessory cache holds one saved without Sensor UUID, its Camera Zones saved without Notify, read back through the cache's JSON.
      const json: SerializedService = {
        displayName: '',
        UUID: Service.CameraMotionZones.UUID,
        subtype: FIRST,
        constructorName: 'CameraMotionZones',
        hiddenService: false,
        primaryService: false,
        characteristics: [
          {
            displayName: 'Version',
            UUID: Characteristic.Version.UUID,
            eventOnlyCharacteristic: false,
            constructorName: 'Version',
            value: CAMERA_SPECIFICATION_VERSION,
            props: {
              format: Formats.STRING,
              perms: [Perms.PAIRED_READ],
              maxLen: 64,
            },
          },
          {
            displayName: 'Active',
            UUID: Characteristic.Active.UUID,
            eventOnlyCharacteristic: false,
            constructorName: 'Active',
            value: Characteristic.Active.INACTIVE,
            props: {
              format: Formats.UINT8,
              perms: [Perms.NOTIFY, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
              minValue: 0,
              maxValue: 1,
              minStep: 1,
              validValues: [0, 1],
            },
          },
          {
            displayName: 'Camera Zones',
            UUID: Characteristic.CameraZones.UUID,
            eventOnlyCharacteristic: false,
            constructorName: 'CameraZones',
            value: TRIANGLE,
            props: {
              format: Formats.TLV8,
              perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
            },
          },
        ],
        optionalCharacteristics: [],
      }
      const saved = Service.deserialize(JSON.parse(JSON.stringify(json))) as CameraMotionZones
      const warnings = mock.fn()

      saved.on(ServiceEventTypes.CHARACTERISTIC_WARNING, warnings)

      const { zones } = harness(saved)

      assert.equal(saved.testCharacteristic(Characteristic.SensorUUID), true)
      assert.equal(saved.getCharacteristic(Characteristic.SensorUUID).value, uuid.write(FIRST).toString('base64'))
      assert.deepEqual(new Set(zones.props.perms), new Set([Perms.NOTIFY, Perms.PAIRED_READ, Perms.PAIRED_WRITE]))
      assert.equal(zones.value, TRIANGLE)
      assert.equal(warnings.mock.callCount(), 0)
    })
  })

  describe('writes', () => {
    // Each value a write is refused for, and the error class the decoder throws for the ones it cannot decode.
    const refusals: { name: string, value: string, decoderError?: ErrorConstructor }[] = [
      {
        name: 'a value without its zone data version',
        value: Buffer.from([0x02, 0x00]).toString('base64'),
        decoderError: TypeError,
      },
      {
        name: 'a zone data version other than 2',
        value: encodeCameraZones({ zoneDataVersion: 1, zoneData: [] }),
        decoderError: RangeError,
      },
      {
        name: 'a value whose framing is cut short',
        value: Buffer.from([0x01, 0x05, 0x02]).toString('base64'),
        decoderError: Error,
      },
      {
        name: 'a polygon of two vertices',
        value: zonesValue(polygon(ZONE, [
          [0, 0],
          [10, 10],
        ])),
      },
      {
        name: 'a vertex beyond the sensor\'s width',
        value: zonesValue(polygon(ZONE, [
          [0, 0],
          [1921, 0],
          [0, 10],
        ])),
      },
      {
        name: 'a vertex beyond the sensor\'s height',
        value: zonesValue(polygon(ZONE, [
          [0, 0],
          [10, 0],
          [0, 1081],
        ])),
      },
      {
        name: 'an identifier repeated within the value',
        value: zonesValue(polygon(ZONE, [
          [0, 0],
          [100, 0],
          [0, 100],
        ]), polygon(ZONE, [
          [5, 5],
          [50, 5],
          [5, 50],
        ])),
      },
    ]

    for (const { name, value, decoderError } of refusals) {
      it(`refuses ${name} with one warning, no delegate call and no save, a read answering the zones in force`, async () => {
        // The decoder throws the row's class for a value it cannot decode and nothing for one a rule refuses.
        const thrown = thrownBy(() => decodeCameraZones(value))

        assert.equal((thrown as Error | undefined)?.constructor, decoderError)

        const { management, motionZones, saves, zones } = harness()
        const warn = mock.method(console, 'warn', () => undefined)

        await assert.rejects(zones.handleSetRequest(value, buildEmitterConnection()), (reason: unknown) => reason === HAPStatus.INVALID_VALUE_IN_REQUEST)

        assert.equal(warn.mock.callCount(), 1)
        assert.ok(warn.mock.calls[0].arguments[0].includes(FIRST))
        assert.equal(motionZones.mock.callCount(), 0)
        assert.equal(zones.value, DEFAULT_ZONES)
        assert.deepEqual(management.serialize(), DEFAULT_STATE)
        assert.equal(saves.mock.callCount(), 0)
        assert.equal(await zones.handleGetRequest(), DEFAULT_ZONES)
      })
    }

    const accepted: { name: string, value: string }[] = [
      {
        name: 'an empty zone list',
        value: encodeCameraZones({ zoneDataVersion: 2, zoneData: [] }),
      },
      {
        name: 'a zone data entry with no polygons',
        value: zonesValue(),
      },
      {
        name: 'a vertex at exactly the sensor\'s width and height',
        value: zonesValue(polygon(ZONE, [
          [0, 0],
          [1920, 0],
          [1920, 1080],
        ])),
      },
    ]

    for (const { name, value } of accepted) {
      it(`accepts ${titleValue(name)}, telling the delegate once, then setting the value and saving once`, async () => {
        const { management, motionZones, saves, zones } = harness()

        await zones.handleSetRequest(value, buildEmitterConnection())

        const [[, , signal]] = callArguments(motionZones)

        assert.deepEqual(callArguments(motionZones), [
          [
            { active: true, zoneData: decodeCameraZones(value).zoneData },
            'write',
            signal,
          ],
        ])
        assert.ok(signal instanceof AbortSignal)
        assert.equal(zones.value, value)
        assert.deepEqual(management.serialize(), { active: true, zones: value })
        assert.equal(saves.mock.callCount(), 1)
      })
    }

    it('tells the delegate the zones in force and active off at a write of active 0, then sets it and saves once', async () => {
      const { management, motionZones, saves, active, zones } = harness()
      await zones.handleSetRequest(TRIANGLE, buildEmitterConnection())
      motionZones.mock.resetCalls()
      saves.mock.resetCalls()

      await active.handleSetRequest(Characteristic.Active.INACTIVE, buildEmitterConnection())

      const [[, , signal]] = callArguments(motionZones)

      assert.deepEqual(callArguments(motionZones), [
        [
          { active: false, zoneData: TRIANGLE_DATA },
          'write',
          signal,
        ],
      ])
      assert.ok(signal instanceof AbortSignal)
      assert.equal(active.value, Characteristic.Active.INACTIVE)
      assert.deepEqual(management.serialize(), { active: false, zones: TRIANGLE })
      assert.equal(saves.mock.callCount(), 1)
    })

    it('fails a write the delegate rejects, logging it once and keeping the zones in force, which a read answers', async () => {
      const { management, motionZones, saves, zones } = harness()
      const error = mock.method(console, 'error', () => undefined)
      motionZones.mock.mockImplementationOnce(async () => {
        throw new Error('The detector failed.')
      })

      await assert.rejects(zones.handleSetRequest(TRIANGLE, buildEmitterConnection()), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await settle()

      const line = onlyArgument(error)
      assert.ok(line.includes(`The motionZones function failed to apply a write of the motion zones of video sensor ${FIRST}: Error: The detector failed.`))
      assert.equal(zones.value, DEFAULT_ZONES)
      assert.deepEqual(management.serialize(), DEFAULT_STATE)
      assert.equal(saves.mock.callCount(), 0)
      assert.equal(await zones.handleGetRequest(), DEFAULT_ZONES)
      assert.deepEqual(unhandled, [])
    })

    it('fails a write the delegate never settles at the delegate call bound with one warning, and runs the next write', async () => {
      fakeTime.install({
        fake: ['setTimeout'],
      })
      fakeTimeoutSignals()
      const { management, motionZones, saves, active, zones } = harness()
      const warn = mock.method(console, 'warn', () => undefined)
      motionZones.mock.mockImplementationOnce(() => deferred().promise)

      const write = answerOf(zones.handleSetRequest(TRIANGLE, buildEmitterConnection()))
      await fakeTime.advanceAsync(DELEGATE_CALL_TIMEOUT - 1)

      assert.equal(write.answer, undefined)

      await fakeTime.advanceAsync(1)

      assert.equal(write.answer, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(warn.mock.callCount(), 1)
      assert.ok(warn.mock.calls[0].arguments[0].includes(FIRST))
      assert.ok(warn.mock.calls[0].arguments[0].includes(`within ${DELEGATE_CALL_TIMEOUT / 1000} seconds`))
      assert.equal(zones.value, DEFAULT_ZONES)
      assert.deepEqual(management.serialize(), DEFAULT_STATE)
      assert.equal(saves.mock.callCount(), 0)
      assert.equal(await zones.handleGetRequest(), DEFAULT_ZONES)

      await active.handleSetRequest(Characteristic.Active.INACTIVE, buildEmitterConnection())

      assert.equal(motionZones.mock.callCount(), 2)
      assert.deepEqual(management.serialize(), { active: false, zones: DEFAULT_ZONES })
      assert.equal(saves.mock.callCount(), 1)
    })

    it('hands the delegate a zones write and an active write behind it in arrival order, the second seeing the first\'s zones', async () => {
      const { motionZones, active, zones } = harness()
      const held = deferred()
      motionZones.mock.mockImplementationOnce(() => held.promise)

      const first = zones.handleSetRequest(TRIANGLE, buildEmitterConnection())
      const second = active.handleSetRequest(Characteristic.Active.INACTIVE, buildEmitterConnection())
      await settle()

      assert.equal(motionZones.mock.callCount(), 1)

      held.resolve()
      await first
      await second

      const signals = callArguments(motionZones).map(([, , signal]) => signal)

      assert.deepEqual(callArguments(motionZones), [
        [
          { active: true, zoneData: TRIANGLE_DATA },
          'write',
          signals[0],
        ],
        [
          { active: false, zoneData: TRIANGLE_DATA },
          'write',
          signals[1],
        ],
      ])
      assert.ok(signals.every(signal => signal instanceof AbortSignal))
    })

    it('saves nothing for an accepted write once the state-change delegate is cleared', async () => {
      const { management, saves, zones } = harness()
      management.setupStateChangeDelegate(undefined)

      await zones.handleSetRequest(TRIANGLE, buildEmitterConnection())

      assert.deepEqual(management.serialize(), { active: true, zones: TRIANGLE })
      assert.equal(saves.mock.callCount(), 0)
    })

    it('applies a write whose delegate settles after the accessory would have answered it as timed out and inside the bound', async () => {
      fakeTime.install({
        fake: ['setTimeout'],
      })
      fakeTimeoutSignals()
      const { motionZones, saves, zones } = harness()
      const held = deferred()
      motionZones.mock.mockImplementationOnce(() => held.promise)

      // The accessory answers a write it is still waiting on as timed out once its warning and its timeout after the warning have passed.
      const write = answerOf(zones.handleSetRequest(TRIANGLE, buildEmitterConnection()))
      await fakeTime.advanceAsync(10 * 1000)

      assert.equal(write.answer, undefined)

      held.resolve()
      await fakeTime.advanceAsync(0)

      assert.equal(write.answer, 'resolved')
      assert.equal(zones.value, TRIANGLE)
      assert.equal(saves.mock.callCount(), 1)
    })

    it('applies a write whose connection closes while the delegate holds it and saves once', async () => {
      const { motionZones, saves, zones } = harness()
      const connection = buildEmitterConnection()
      const held = deferred()
      motionZones.mock.mockImplementationOnce(() => held.promise)

      const write = answerOf(zones.handleSetRequest(TRIANGLE, connection))
      await settle()
      connection.emit(HAPConnectionEvent.CLOSED)
      held.resolve()
      await settle()

      assert.equal(write.answer, 'resolved')
      assert.equal(zones.value, TRIANGLE)
      assert.equal(saves.mock.callCount(), 1)
    })

    it('refuses a write behind a held one at once, before the held write settles, with no delegate call', async () => {
      const { motionZones, zones } = harness()
      mock.method(console, 'warn', () => undefined)
      const held = deferred()
      motionZones.mock.mockImplementationOnce(() => held.promise)

      const first = answerOf(zones.handleSetRequest(TRIANGLE, buildEmitterConnection()))
      await settle()
      const refused = answerOf(zones.handleSetRequest(zonesValue(polygon(ZONE, [
        [0, 0],
        [10, 10],
      ])), buildEmitterConnection()))
      await settle()

      assert.equal(refused.answer, HAPStatus.INVALID_VALUE_IN_REQUEST)
      assert.equal(first.answer, undefined)
      assert.equal(motionZones.mock.callCount(), 1)

      held.resolve()
      await settle()

      assert.equal(first.answer, 'resolved')
    })

    it('gives a write queued behind one the delegate holds for most of the bound its own whole bound, counted from its delegate call', async () => {
      fakeTime.install({
        fake: ['setTimeout'],
      })
      fakeTimeoutSignals()
      const { management, motionZones, saves, active, zones } = harness()
      const firstHeld = deferred()
      const secondHeld = deferred()
      motionZones.mock.mockImplementationOnce(() => firstHeld.promise, motionZones.mock.callCount())
      motionZones.mock.mockImplementationOnce(() => secondHeld.promise, motionZones.mock.callCount() + 1)

      const first = answerOf(zones.handleSetRequest(TRIANGLE, buildEmitterConnection()))
      const second = answerOf(active.handleSetRequest(Characteristic.Active.INACTIVE, buildEmitterConnection()))
      await fakeTime.advanceAsync(25 * 1000)
      firstHeld.resolve()
      await fakeTime.advanceAsync(0)

      assert.equal(first.answer, 'resolved')
      assert.equal(motionZones.mock.callCount(), 2)

      // The second write arrived with the first, and a bound counted from its arrival would have cut it here.
      await fakeTime.advanceAsync(10 * 1000)

      assert.equal(second.answer, undefined)

      secondHeld.resolve()
      await fakeTime.advanceAsync(0)

      assert.equal(second.answer, 'resolved')
      assert.deepEqual(management.serialize(), { active: false, zones: TRIANGLE })
      assert.equal(saves.mock.callCount(), 2)
    })
  })

  describe('owner surface', () => {
    it('restores a valid slice without a save, telling the delegate unawaited, and keeps the defaults with one warning for a slice it refuses', async () => {
      const { management, motionZones, saves, active, zones } = harness()
      motionZones.mock.mockImplementationOnce(() => deferred().promise)
      const slice: MotionZonesManagementState = { active: false, zones: TRIANGLE }

      management.deserialize(slice)

      assert.equal(active.value, Characteristic.Active.INACTIVE)
      assert.equal(zones.value, TRIANGLE)
      assert.deepEqual(management.serialize(), slice)
      assert.equal(saves.mock.callCount(), 0)

      const [[, , signal]] = callArguments(motionZones)

      assert.deepEqual(callArguments(motionZones), [
        [
          { active: false, zoneData: TRIANGLE_DATA },
          'restore',
          signal,
        ],
      ])
      assert.ok(signal instanceof AbortSignal)

      const warn = mock.method(console, 'warn', () => undefined)

      for (const refused of [
        { active: 'false', zones: TRIANGLE },
        {
          active: true,
          zones: Buffer.from([0x01, 0x05, 0x02]).toString('base64'),
        },
        {
          active: true,
          zones: zonesValue(polygon(ZONE, [
            [0, 0],
            [2000, 0],
            [0, 10],
          ])),
        },
      ]) {
        const restored = harness()
        warn.mock.resetCalls()

        restored.management.deserialize(refused as unknown as MotionZonesManagementState)

        assert.equal(warn.mock.callCount(), 1)
        assert.ok(warn.mock.calls[0].arguments[0].includes(FIRST))
        assert.deepEqual(restored.management.serialize(), DEFAULT_STATE)
        assert.equal(restored.active.value, Characteristic.Active.ACTIVE)
        assert.equal(restored.zones.value, DEFAULT_ZONES)
        assert.equal(restored.saves.mock.callCount(), 0)

        const [[, , defaultsSignal]] = callArguments(restored.motionZones)

        assert.deepEqual(callArguments(restored.motionZones), [
          [
            { active: true, zoneData: [] },
            'restore',
            defaultsSignal,
          ],
        ])
        assert.ok(defaultsSignal instanceof AbortSignal)
      }

      const failing = harness()
      const error = mock.method(console, 'error', () => undefined)
      failing.motionZones.mock.mockImplementationOnce(async () => {
        throw new Error('The detector failed to restore.')
      })

      failing.management.deserialize(slice)
      await settle()

      const line = onlyArgument(error)
      assert.ok(line.includes(`The motionZones function failed to apply the restored motion zones of video sensor ${FIRST}: Error: The detector failed to restore.`))
      assert.deepEqual(unhandled, [])
    })

    it('keeps the defaults with one warning for saved zones that are not canonical base64, though the bytes they decode to hold zones it accepts', () => {
      const { management, motionZones, saves, active, zones } = harness()
      const warn = mock.method(console, 'warn', () => undefined)

      // A line feed after the triangle's value, which Node's decoder skips: only the canonical check refuses it.
      management.deserialize({ active: false, zones: `${TRIANGLE}\n` })

      assert.equal(warn.mock.callCount(), 1)
      assert.ok(warn.mock.calls[0].arguments[0].includes(FIRST))
      assert.ok(warn.mock.calls[0].arguments[0].includes('not canonical base64'))
      assert.deepEqual(management.serialize(), DEFAULT_STATE)
      assert.equal(active.value, Characteristic.Active.ACTIVE)
      assert.equal(zones.value, DEFAULT_ZONES)
      assert.equal(saves.mock.callCount(), 0)

      const [[, , signal]] = callArguments(motionZones)

      assert.deepEqual(callArguments(motionZones), [
        [
          { active: true, zoneData: [] },
          'restore',
          signal,
        ],
      ])
      assert.ok(signal instanceof AbortSignal)
    })

    it('puts the defaults in force at a factory reset, saving once and telling the delegate, whose rejection is logged once', async () => {
      const { management, motionZones, saves, active, zones } = harness()
      await zones.handleSetRequest(TRIANGLE, buildEmitterConnection())
      await active.handleSetRequest(Characteristic.Active.INACTIVE, buildEmitterConnection())
      motionZones.mock.resetCalls()
      saves.mock.resetCalls()
      const error = mock.method(console, 'error', () => undefined)
      motionZones.mock.mockImplementationOnce(async () => {
        throw new Error('The detector failed to reset.')
      })

      management.handleFactoryReset()
      await settle()

      assert.equal(active.value, Characteristic.Active.ACTIVE)
      assert.equal(zones.value, DEFAULT_ZONES)
      assert.deepEqual(management.serialize(), DEFAULT_STATE)
      assert.equal(saves.mock.callCount(), 1)

      const [[, , signal]] = callArguments(motionZones)

      assert.deepEqual(callArguments(motionZones), [
        [
          { active: true, zoneData: [] },
          'reset',
          signal,
        ],
      ])
      assert.ok(signal instanceof AbortSignal)

      const line = onlyArgument(error)
      assert.ok(line.includes(`The motionZones function failed to apply the reset motion zones of video sensor ${FIRST}: Error: The detector failed to reset.`))
      assert.deepEqual(unhandled, [])
    })

    it('fails a held write, a write queued behind it and a later write at a destroy, each without a further delegate call, destroyed twice', async () => {
      const { management, motionZones, saves, active, zones } = harness()
      const held = deferred()
      motionZones.mock.mockImplementationOnce(() => held.promise)

      const first = answerOf(zones.handleSetRequest(TRIANGLE, buildEmitterConnection()))
      const queued = answerOf(active.handleSetRequest(Characteristic.Active.INACTIVE, buildEmitterConnection()))
      await settle()
      management.destroy()
      await settle()
      const later = answerOf(active.handleSetRequest(Characteristic.Active.INACTIVE, buildEmitterConnection()))
      await settle()

      assert.equal(first.answer, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(queued.answer, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(later.answer, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(motionZones.mock.callCount(), 1)
      assert.deepEqual(management.serialize(), DEFAULT_STATE)
      assert.equal(saves.mock.callCount(), 0)
      assert.doesNotThrow(() => management.destroy())
    })

    it('fails a held write and a write queued behind it at a factory reset, the defaults standing, and applies a write that arrives after it', async () => {
      const { management, motionZones, active, zones } = harness()
      const held = deferred()
      motionZones.mock.mockImplementationOnce(() => held.promise)

      const first = answerOf(zones.handleSetRequest(TRIANGLE, buildEmitterConnection()))
      const queued = answerOf(active.handleSetRequest(Characteristic.Active.INACTIVE, buildEmitterConnection()))
      await settle()
      management.handleFactoryReset()
      await settle()

      assert.equal(first.answer, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(queued.answer, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.deepEqual(callArguments(motionZones).map(([, reason]) => reason), [
        'write',
        'reset',
      ])
      assert.equal(zones.value, DEFAULT_ZONES)
      assert.equal(await zones.handleGetRequest(), DEFAULT_ZONES)
      assert.equal(await active.handleGetRequest(), Characteristic.Active.ACTIVE)

      held.resolve()
      await settle()

      assert.deepEqual(management.serialize(), DEFAULT_STATE)

      await active.handleSetRequest(Characteristic.Active.INACTIVE, buildEmitterConnection())

      assert.equal(motionZones.mock.callCount(), 3)
      assert.deepEqual(management.serialize(), { active: false, zones: DEFAULT_ZONES })
    })

    // The depths run from a reset that lands while the write still waits on the call, through the turns its wait takes to resume, to one that lands after it.
    const resetDepths = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]

    for (const depth of resetDepths) {
      it(`keeps the defaults at a factory reset hung at depth ${depth} on a zones write's delegate call, which hears the reset last`, async () => {
        const { management, motionZones, zones } = await writeWithResetAfterSettling(depth)

        assert.deepEqual(management.serialize(), DEFAULT_STATE)
        assert.equal(await zones.handleGetRequest(), DEFAULT_ZONES)
        assert.deepEqual(callArguments(motionZones).map(([, reason]) => reason), [
          'write',
          'reset',
        ])
      })
    }

    it('fails a zones write whose delegate call settled when a factory reset ran before the write\'s turn resumed, saving the reset alone', async () => {
      const { answer, management, saves } = await writeWithResetAfterSettling(3)

      assert.equal(answer, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.deepEqual(management.serialize(), DEFAULT_STATE)
      assert.equal(saves.mock.callCount(), 1)
    })

    it('fails a held active write and a camera zones write queued behind it at a factory reset, the default zones standing', async () => {
      const { management, motionZones, active, zones } = harness()
      const held = deferred()
      motionZones.mock.mockImplementationOnce(() => held.promise)

      const first = answerOf(active.handleSetRequest(Characteristic.Active.INACTIVE, buildEmitterConnection()))
      const queued = answerOf(zones.handleSetRequest(TRIANGLE, buildEmitterConnection()))
      await settle()
      management.handleFactoryReset()
      held.resolve()
      await settle()

      assert.equal(first.answer, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(queued.answer, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.deepEqual(management.serialize(), DEFAULT_STATE)
      assert.equal(await zones.handleGetRequest(), DEFAULT_ZONES)
      assert.deepEqual(callArguments(motionZones).map(([, reason]) => reason), [
        'write',
        'reset',
      ])
    })
  })

  describe('a call\'s signal', () => {
    // The listeners the management's current generation holds on its abort signal.
    function generationListeners(management: MotionZonesManagement): number {
      // @ts-expect-error: private access
      return getEventListeners(management.generation.signal, 'abort').length
    }

    // Each way a row ends a management: a factory reset and a destroy.
    const ENDS: ((management: MotionZonesManagement) => void)[] = [
      management => management.handleFactoryReset(),
      management => management.destroy(),
    ]

    it('hands a write\'s call a signal of its own, aborted while the call is unsettled at its bound, a factory reset and a destroy, each failing the write, '
      + 'and never once the call settled, a rejection after the abort writing no line', async () => {
      fakeTime.install({
        fake: ['setTimeout'],
      })
      fakeTimeoutSignals()
      const warn = mock.method(console, 'warn', () => undefined)
      const error = mock.method(console, 'error', () => undefined)

      // A call still unsettled at its bound.
      const bounded = harness()
      const boundedCall = deferred()
      bounded.motionZones.mock.mockImplementationOnce(() => boundedCall.promise)
      const boundedWrite = answerOf(bounded.zones.handleSetRequest(TRIANGLE, buildEmitterConnection()))
      await settle()
      const boundedSignal = bounded.motionZones.mock.calls[0].arguments[2]

      await fakeTime.advanceAsync(DELEGATE_CALL_TIMEOUT - 1)

      assert.equal(boundedSignal.aborted, false)

      await fakeTime.advanceAsync(1)
      boundedCall.reject(new Error('The detector stopped.'))
      await settle()

      assert.equal(boundedSignal.aborted, true)
      assert.equal(boundedWrite.answer, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.equal(warn.mock.callCount(), 1)

      // A call still unsettled at a factory reset and at a destroy, the reset's own call of the function finding the write's signal aborted already and
      // handed a signal of its own, which is not aborted.
      const abortedAtResetCall: boolean[] = []
      const resetCallSignals: [aborted: boolean, isTheWrites: boolean][] = []

      for (const end of ENDS) {
        const built = harness()
        built.motionZones.mock.mockImplementationOnce(() => deferred().promise)
        const write = answerOf(built.zones.handleSetRequest(TRIANGLE, buildEmitterConnection()))
        await settle()
        const signal = built.motionZones.mock.calls[0].arguments[2]

        built.motionZones.mock.mockImplementation(async (_zones, _reason, own) => {
          abortedAtResetCall.push(signal.aborted)
          resetCallSignals.push([own.aborted, own === signal])
        })

        assert.equal(signal.aborted, false)

        end(built.management)
        await settle()

        assert.equal(signal.aborted, true)
        assert.equal(write.answer, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      }

      assert.deepEqual(abortedAtResetCall, [true])
      assert.deepEqual(resetCallSignals, [
        [false, false],
      ])

      // A call that settles, by its value and by its rejection, before its bound, a factory reset or a destroy.
      const settlings: ((call: Deferred) => void)[] = [
        call => call.resolve(),
        call => call.reject(new Error('The detector failed.')),
      ]

      for (const settles of settlings) {
        const built = harness()
        const call = deferred()
        built.motionZones.mock.mockImplementationOnce(() => call.promise)
        const write = built.zones.handleSetRequest(TRIANGLE, buildEmitterConnection()).catch(() => undefined)
        await settle()
        const signal = built.motionZones.mock.calls[0].arguments[2]

        settles(call)
        await write
        await settle()

        assert.equal(generationListeners(built.management), 0)

        await fakeTime.advanceAsync(DELEGATE_CALL_TIMEOUT)
        built.management.handleFactoryReset()
        built.management.destroy()

        assert.equal(signal.aborted, false)
      }

      const line = onlyArgument(error)
      assert.ok(line.includes(`The motionZones function failed to apply a write of the motion zones of video sensor ${FIRST}: Error: The detector failed.`))
      assert.deepEqual(unhandled, [])
    })

    it('hands a restore\'s and a reset\'s call a signal of its own, which neither a later factory reset nor a destroy aborts, pending or settled, logging '
      + 'each rejection', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const built = harness()
      const restoreCall = deferred()
      const resetCall = deferred()
      built.motionZones.mock.mockImplementationOnce(() => restoreCall.promise, built.motionZones.mock.callCount())
      built.motionZones.mock.mockImplementationOnce(() => resetCall.promise, built.motionZones.mock.callCount() + 1)

      built.management.deserialize(DEFAULT_STATE)
      built.management.handleFactoryReset()
      built.management.handleFactoryReset()
      built.management.destroy()
      const [restoreSignal, resetSignal] = callArguments(built.motionZones).map(([, , signal]) => signal)

      assert.deepEqual([restoreSignal.aborted, resetSignal.aborted], [false, false])

      restoreCall.reject(new Error('The detector stopped restoring.'))
      resetCall.reject(new Error('The detector stopped resetting.'))
      await settle()

      assert.deepEqual([restoreSignal.aborted, resetSignal.aborted], [false, false])

      const [[restoring], [resetting]] = callArguments(error)

      assert.deepEqual(callArguments(error), [
        [restoring],
        [resetting],
      ])
      assert.ok(restoring.includes(`The motionZones function failed to apply the restored motion zones of video sensor ${FIRST}: Error: The detector stopped restoring.`))
      assert.ok(resetting.includes(`The motionZones function failed to apply the reset motion zones of video sensor ${FIRST}: Error: The detector stopped resetting.`))

      const settled = harness()
      settled.management.deserialize(DEFAULT_STATE)
      await settle()
      settled.management.handleFactoryReset()
      await settle()
      settled.management.handleFactoryReset()
      await settle()
      settled.management.destroy()

      assert.deepEqual(callArguments(settled.motionZones).map(([, , signal]) => signal.aborted), [false, false, false])
      assert.deepEqual(unhandled, [])
    })

    it('puts no listener on the generation\'s signal while a write\'s, a restore\'s and a reset\'s call are pending', async () => {
      const built = harness()
      built.motionZones.mock.mockImplementationOnce(() => deferred().promise, built.motionZones.mock.callCount())
      built.motionZones.mock.mockImplementationOnce(() => deferred().promise, built.motionZones.mock.callCount() + 1)
      built.motionZones.mock.mockImplementationOnce(() => deferred().promise, built.motionZones.mock.callCount() + 2)

      built.management.deserialize(DEFAULT_STATE)
      built.management.handleFactoryReset()
      const write = answerOf(built.zones.handleSetRequest(TRIANGLE, buildEmitterConnection()))
      await settle()

      assert.deepEqual(callArguments(built.motionZones).map(([, reason]) => reason), [
        'restore',
        'reset',
        'write',
      ])
      assert.equal(write.answer, undefined)
      assert.equal(generationListeners(built.management), 0)
    })

    for (const { end } of [
      { end: 'a factory reset' },
      { end: 'a destroy' },
    ]) {
      it(`aborts a write's signal at ${end} the sensor's function sets off inside its own call, before it returns, the write failing and its rejection `
        + 'writing no line', async () => {
        const error = mock.method(console, 'error', () => undefined)
        const built = harness()
        const call = deferred()
        // What the write's signal reads as the reset's own call of the function is made, and as the reset or the destroy returns inside the write's call.
        const read: { atResetCall?: boolean, atReturn?: boolean } = {}

        built.motionZones.mock.mockImplementationOnce(async (_zones, _reason, signal) => {
          if (end === 'a factory reset') {
            built.motionZones.mock.mockImplementationOnce(async () => {
              read.atResetCall = signal.aborted
            })
            built.management.handleFactoryReset()
          } else {
            built.management.destroy()
          }

          read.atReturn = signal.aborted

          return call.promise
        })

        const write = answerOf(built.zones.handleSetRequest(TRIANGLE, buildEmitterConnection()))
        await settle()
        call.reject(new Error('The detector was stopped.'))
        await settle()

        assert.deepEqual({
          answer: write.answer,
          errors: callArguments(error),
          read,
        }, {
          answer: HAPStatus.SERVICE_COMMUNICATION_FAILURE,
          errors: [],
          read: (end === 'a factory reset')
            ? { atResetCall: true, atReturn: true }
            : { atReturn: true },
        })
        assert.deepEqual(unhandled, [])
      })
    }
  })

  describe('camera controller', () => {
    const CAPABILITIES_KEY = 'cameraCapabilities:cameraCapabilities'
    const GLOBAL_KEY = 'cameraCapabilities:globalOperatingMode'
    const REMOVED_SENSOR = {
      ...SECOND_VIDEO_SENSOR,
      uuid: 'D3000003-0000-4000-8000-000000000003',
    }
    const REMOVED = REMOVED_SENSOR.uuid.toLowerCase()
    const key = (family: string, sensorUUID: string): string => `cameraCapabilities:${family}:${sensorUUID}`

    // The cameras a row builds, removed after it. No policy listener or management outlives its row.
    const cameras: CameraController[] = []

    afterEach(() => {
      for (const camera of cameras.splice(0)) {
        camera.handleControllerRemoved()
      }
    })

    function cameraOf(options: CameraControllerOptions): CameraController {
      const camera = new CameraController(options)

      cameras.push(camera)
      return camera
    }

    // The two-sensor camera's options with zones on the given sensors, by default every one, each through the function given for it.
    function zonedOptions(sensorUUIDs = [FIRST, SECOND], first = motionZonesFunction(), second = motionZonesFunction()): CameraControllerCapabilitiesOptions {
      return twoSensorCameraOptions({
        first: sensorUUIDs.includes(FIRST)
          ? first
          : undefined,
        second: sensorUUIDs.includes(SECOND)
          ? second
          : undefined,
      })
    }

    // The given options with the block's webrtc member added.
    function withWebRTC(options: CameraControllerCapabilitiesOptions): CameraControllerCapabilitiesOptions {
      return {
        ...options,
        cameraCapabilities: {
          ...options.cameraCapabilities!,
          webrtc: webRTCStreamingOptions(),
        },
      }
    }

    // A camera's services, constructed and configured as a first run of the accessory configures them.
    function configured(camera: CameraController): CameraControllerServiceMap {
      const map = camera.constructServices()
      camera.configureServices()

      return map
    }

    function zonesKeys(map: CameraControllerServiceMap): string[] {
      return Object.keys(map).filter(candidate => candidate.startsWith('cameraCapabilities:motionZones:') && map[candidate] !== undefined)
    }

    function zonesOf(map: CameraControllerServiceMap, sensorUUID: string): CameraMotionZones {
      return map[key('motionZones', sensorUUID)] as CameraMotionZones
    }

    // Each multi-tier and WebRTC stream service's linked services, read as the map keys they stand under.
    function streamLinks(map: CameraControllerServiceMap): Record<string, string[]> {
      const keyOf = (service: unknown): string | undefined => Object.keys(map).find(candidate => map[candidate] === service)

      return Object.fromEntries(Object.keys(map)
        .filter(candidate => candidate.startsWith('cameraCapabilities:multiTierStream:') || candidate.startsWith('cameraCapabilities:webRTCStream:'))
        .map(candidate => [
          candidate,
          map[candidate]!.linkedServices.map(linked => keyOf(linked)!),
        ]))
    }

    it('builds every configuration from the sensor list it validated, whatever the plugin changes in its list afterward', () => {
      const options = zonedOptions([FIRST])
      const camera = cameraOf(options)
      const [first, second] = options.cameraCapabilities!.videoSensors

      second.motionZones = motionZonesFunction()
      delete first.motionZones

      assert.deepEqual(zonesKeys(configured(camera)), [
        key('motionZones', FIRST),
      ])

      camera.handleControllerRemoved()

      assert.deepEqual(zonesKeys(configured(camera)), [
        key('motionZones', FIRST),
      ])
    })

    it('constructs one zones service per listed sensor in registry order whatever the list\'s order, none for an unlisted sensor and none without the member', () => {
      const map = configured(cameraOf(zonedOptions([SECOND, FIRST])))

      assert.deepEqual(zonesKeys(map), [
        key('motionZones', FIRST),
        key('motionZones', SECOND),
      ])

      for (const sensorUUID of [FIRST, SECOND]) {
        assert.equal(zonesOf(map, sensorUUID).UUID, Service.CameraMotionZones.UUID)
        assert.equal(zonesOf(map, sensorUUID).subtype, sensorUUID)
      }

      assert.deepEqual(zonesKeys(configured(cameraOf(zonedOptions([SECOND])))), [
        key('motionZones', SECOND),
      ])
      assert.deepEqual(zonesKeys(configured(cameraOf(twoSensorCameraOptions()))), [])
    })

    it('gives a sensor with a motionZones function a zones service and one without none, and calls the function with the zones, the reason and a signal '
      + 'and no receiver at a write, a restore and a reset', async () => {
      const motionZones = motionZonesFunction()
      const camera = cameraOf(zonedOptions([FIRST], motionZones))
      const map = configured(camera)

      assert.deepEqual(zonesKeys(map), [
        key('motionZones', FIRST),
      ])

      await zonesOf(map, FIRST).getCharacteristic(Characteristic.CameraZones).handleSetRequest(TRIANGLE, buildEmitterConnection())
      camera.deserialize({
        streamManagements: [],
        motionZonesManagements: {
          [FIRST]: { active: false, zones: TRIANGLE },
        },
      })
      camera.handleFactoryReset()

      const signals = callArguments(motionZones).map(([, , signal]) => signal)

      assert.deepEqual(callArguments(motionZones), [
        [
          { active: true, zoneData: TRIANGLE_DATA },
          'write',
          signals[0],
        ],
        [
          { active: false, zoneData: TRIANGLE_DATA },
          'restore',
          signals[1],
        ],
        [
          { active: true, zoneData: [] },
          'reset',
          signals[2],
        ],
      ])
      assert.ok(signals.every(signal => signal instanceof AbortSignal))
      assert.deepEqual(motionZones.mock.calls.map(call => call.this), [undefined, undefined, undefined])
    })

    it('leads a constructed map with the block, the zones keys after the webrtc keys, then every key outside the block', () => {
      const map = cameraOf(withWebRTC(zonedOptions())).constructServices()

      assert.deepEqual(Object.keys(map), [
        CAPABILITIES_KEY,
        GLOBAL_KEY,
        key('multiTierStream', FIRST),
        key('multiTierStream', SECOND),
        key('webRTCStream', FIRST),
        key('webRTCStream', SECOND),
        key('motionZones', FIRST),
        key('motionZones', SECOND),
        'cameraCapabilities:cameraBufferManagement',
        'cameraCapabilities:cameraKeyManagement',
        'cameraCapabilities:cameraClientCertificateManagement',
        'microphone',
        'speaker',
        'motionService',
        'occupancyService',
        'cameraEventRecordingManagement',
        'cameraOperatingMode',
        'dataStreamTransportManagement',
      ])
      assert.equal(map.speaker, undefined)
    })

    it('links each zones service to its sensor\'s multi-tier stream service alone, leaving the stream services\' links as a camera without zones has them', () => {
      const zoned = configured(cameraOf(withWebRTC(zonedOptions())))
      const plain = configured(cameraOf(withWebRTC(twoSensorCameraOptions())))

      for (const sensorUUID of [FIRST, SECOND]) {
        assert.deepEqual(zonesOf(zoned, sensorUUID).linkedServices, [zoned[key('multiTierStream', sensorUUID)]])
      }

      assert.deepEqual(streamLinks(zoned), streamLinks(plain))
      assert.equal(Object.keys(streamLinks(zoned)).length, 4)
    })

    it('adopts each saved zones service, creates a missing one and sweeps a removed sensor\'s key at a restore', () => {
      const motionZones = motionZonesFunction()
      const saved = savedMapOf(cameraOf(capabilitiesCameraOptions({
        videoSensors: [
          { ...FIRST_VIDEO_SENSOR, motionZones },
          { ...REMOVED_SENSOR, motionZones },
        ],
        streaming: idleStreaming(),
      })))
      const adopted = saved[key('motionZones', FIRST)]

      const restored = cameraOf(zonedOptions([FIRST, SECOND], motionZones, motionZones)).initWithServices(saved)!

      assert.equal(restored, saved)
      assert.equal(restored[key('motionZones', FIRST)], adopted)
      assert.equal(restored[key('motionZones', SECOND)]!.UUID, Service.CameraMotionZones.UUID)
      assert.equal(restored[key('motionZones', REMOVED)], undefined)
      assert.deepEqual(zonesKeys(restored), [
        key('motionZones', FIRST),
        key('motionZones', SECOND),
      ])
    })

    it('serializes and restores each sensor\'s zones slice, carries a removed sensor\'s and a record without the block, and drops it at a reset', async () => {
      assert.equal(cameraOf(zonedOptions()).serialize()!.motionZonesManagements, undefined)

      const camera = cameraOf(zonedOptions())
      const map = configured(camera)
      await zonesOf(map, FIRST).getCharacteristic(Characteristic.CameraZones).handleSetRequest(TRIANGLE, buildEmitterConnection())

      assert.deepEqual(camera.serialize()!.motionZonesManagements, {
        [FIRST]: { active: true, zones: TRIANGLE },
        [SECOND]: DEFAULT_STATE,
      })

      const restored = cameraOf(zonedOptions([FIRST]))
      const restoredMap = configured(restored)
      restored.deserialize({
        streamManagements: [],
        motionZonesManagements: {
          [FIRST]: { active: false, zones: TRIANGLE },
          [SECOND]: { active: false, zones: DEFAULT_ZONES },
        },
      })

      assert.equal(zonesOf(restoredMap, FIRST).getCharacteristic(Characteristic.CameraZones).value, TRIANGLE)
      assert.deepEqual(restored.serialize()!.motionZonesManagements, {
        [FIRST]: { active: false, zones: TRIANGLE },
        [SECOND]: { active: false, zones: DEFAULT_ZONES },
      })

      restored.handleFactoryReset()

      assert.deepEqual(restored.serialize()!.motionZonesManagements, {
        [FIRST]: DEFAULT_STATE,
      })

      const plain = cameraOf(createCameraControllerOptions())
      const record = {
        [SECOND]: { active: false, zones: TRIANGLE },
      }
      plain.deserialize({
        streamManagements: [],
        motionZonesManagements: record,
      })

      assert.deepEqual(plain.serialize()!.motionZonesManagements, record)

      plain.handleFactoryReset()

      assert.equal(plain.serialize()!.motionZonesManagements, undefined)

      // A record or a slice that is no plain object restores nothing and throws nothing.
      for (const motionZonesManagements of [
        [],
        { [FIRST]: null },
      ]) {
        assert.doesNotThrow(() => restored.deserialize({
          streamManagements: [],
          motionZonesManagements: motionZonesManagements as unknown as Record<string, MotionZonesManagementState>,
        }))
      }

      assert.deepEqual(restored.serialize()!.motionZonesManagements, {
        [FIRST]: DEFAULT_STATE,
      })
    })

    it('hands the state-change delegate to every zones management, which is how each one\'s accepted write saves the camera', async () => {
      const camera = cameraOf(zonedOptions())
      const map = configured(camera)
      const saves = mock.fn()
      camera.setupStateChangeDelegate(saves)

      await zonesOf(map, FIRST).getCharacteristic(Characteristic.CameraZones).handleSetRequest(TRIANGLE, buildEmitterConnection())
      await zonesOf(map, SECOND).getCharacteristic(Characteristic.Active).handleSetRequest(Characteristic.Active.INACTIVE, buildEmitterConnection())

      assert.equal(saves.mock.callCount(), 2)

      camera.setupStateChangeDelegate(undefined)
      await zonesOf(map, SECOND).getCharacteristic(Characteristic.Active).handleSetRequest(Characteristic.Active.ACTIVE, buildEmitterConnection())

      assert.equal(saves.mock.callCount(), 2)
    })

    it('resets every zones management at a factory reset, telling each, and fails a held write at a removal that clears the managements', async () => {
      const first = motionZonesFunction()
      const second = motionZonesFunction()
      const camera = cameraOf(zonedOptions([FIRST, SECOND], first, second))
      const map = configured(camera)
      const firstZones = zonesOf(map, FIRST).getCharacteristic(Characteristic.CameraZones)
      await firstZones.handleSetRequest(TRIANGLE, buildEmitterConnection())
      first.mock.resetCalls()

      camera.handleFactoryReset()

      assert.equal(firstZones.value, DEFAULT_ZONES)

      for (const motionZones of [first, second]) {
        const [[, , signal]] = callArguments(motionZones)

        assert.deepEqual(callArguments(motionZones), [
          [
            { active: true, zoneData: [] },
            'reset',
            signal,
          ],
        ])
        assert.ok(signal instanceof AbortSignal)
      }

      const held = deferred()
      first.mock.mockImplementationOnce(() => held.promise)
      const write = answerOf(firstZones.handleSetRequest(TRIANGLE, buildEmitterConnection()))
      await settle()

      camera.handleControllerRemoved()
      await settle()

      assert.equal(write.answer, HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      // @ts-expect-error: private access
      assert.equal(camera.motionZonesManagements.size, 0)
    })

    it('fails a write to a removed camera\'s zones service without a delegate call', async () => {
      const motionZones = motionZonesFunction()
      const camera = cameraOf(zonedOptions([FIRST, SECOND], motionZones))
      const active = zonesOf(configured(camera), FIRST).getCharacteristic(Characteristic.Active)

      camera.handleControllerRemoved()
      motionZones.mock.resetCalls()

      await assert.rejects(
        active.handleSetRequest(Characteristic.Active.INACTIVE, buildEmitterConnection()),
        (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      )
      assert.equal(motionZones.mock.callCount(), 0)
    })

    it('reports no update and keeps every zones key at a restore of an unchanged zoned map', () => {
      const motionZones = motionZonesFunction()
      const saved = savedMapOf(cameraOf(withWebRTC(zonedOptions([FIRST, SECOND], motionZones, motionZones))))
      const order = Object.keys(saved)

      assert.equal(cameraOf(withWebRTC(zonedOptions([FIRST, SECOND], motionZones, motionZones))).initWithServices(saved), undefined)
      assert.deepEqual(Object.keys(saved), order)
      assert.deepEqual(zonesKeys(saved), [
        key('motionZones', FIRST),
        key('motionZones', SECOND),
      ])
    })
  })
})
