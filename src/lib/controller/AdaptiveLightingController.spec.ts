import type { BrightnessAdjustmentMultiplierRange } from './AdaptiveLightingController.js'

import { Buffer } from 'node:buffer'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { expect, vi } from 'vitest'

import { fakeTime } from '../../test-utils/clock/fakeTime.js'
import { hubWrite, unreadableWriteSentence } from '../../test-utils/hubWrite.js'
import { titleValue } from '../../test-utils/runner/titleValue.js'
import { withEmptyEntry } from '../../test-utils/tlvFixtures.js'
import { Accessory, AccessoryEventTypes } from '../Accessory.js'
import { ChangeReason, Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { HAPStatus } from '../HAPServer.js'
import { IdentifierCache } from '../model/IdentifierCache.js'
import { Service, ServiceEventTypes } from '../Service.js'
import * as tlv from '../util/tlv.js'
import * as uuid from '../util/uuid.js'
import { AdaptiveLightingController, AdaptiveLightingControllerEvents, AdaptiveLightingControllerMode } from './AdaptiveLightingController.js'

const EPOCH_MILLIS_2001_01_01 = Date.UTC(2001, 0, 1)
const HOUR = 3600000

interface CurveEntry {
  temperature: number
  adjustmentFactor: number
  transitionOffset: number
  duration?: number
}

function createController(mode = AdaptiveLightingControllerMode.AUTOMATIC) {
  const lightbulb = new Service.Lightbulb('Light')
  lightbulb.addCharacteristic(Characteristic.ColorTemperature)
  lightbulb.getCharacteristic(Characteristic.Brightness).value = 50

  const controller = new AdaptiveLightingController(lightbulb, { controllerMode: mode })
  controller.configureServices()

  let iid = 1
  for (const characteristic of lightbulb.characteristics) {
    characteristic.iid = iid++
  }

  return { lightbulb, controller }
}

function curve(length: number, temperature = 200): CurveEntry[] {
  return Array.from({ length }, (_, index) => ({
    temperature: temperature + index * 10,
    adjustmentFactor: -0.5,
    transitionOffset: index === 0
      ? 0
      : HOUR,
    duration: 0,
  }))
}

function uintLE(value: number, width: number): Buffer {
  const buffer = Buffer.alloc(width)
  buffer.writeUIntLE(value, 0, width)
  return buffer
}

// What a row writes in place of the bytes an update carries otherwise: each integer of variable width beside the intervals, and the bytes of the
// minimum and the maximum multiplier and of the start time, which takes the place of the start handed over.
interface UpdateTransitionWriters {
  variableUIntLE?: (value: number) => Buffer
  multiplierRange?: [Buffer, Buffer]
  startTime?: Buffer
}

function buildUpdateTransition(
  lightbulb: Service,
  startMillis: number,
  entries: CurveEntry[],
  updateInterval: number | Buffer = 60000,
  notifyIntervalThreshold: Buffer = uintLE(600000, 4),
  {
    variableUIntLE = tlv.writeVariableUIntLE,
    multiplierRange: [minimumMultiplier, maximumMultiplier] = [
      tlv.writeUInt32(10),
      tlv.writeUInt32(100),
    ],
    startTime = tlv.writeBigUInt64LE(BigInt(startMillis - EPOCH_MILLIS_2001_01_01)),
  }: UpdateTransitionWriters = {},
): string {
  const parameters = tlv.encode(0x01, Buffer.alloc(16, 0xAB), 0x02, startTime)

  const transitionEntries = entries.map((entry) => {
    let buffer = tlv.encode(
      0x01, tlv.writeFloat32LE(entry.adjustmentFactor),
      0x02, tlv.writeFloat32LE(entry.temperature),
      0x03, variableUIntLE(entry.transitionOffset),
    )
    if (entry.duration !== undefined) {
      buffer = Buffer.concat([
        buffer,
        tlv.encode(0x04, variableUIntLE(entry.duration)),
      ])
    }
    return buffer
  })
  const transitionCurve = tlv.encode(
    0x01, transitionEntries,
    0x02, variableUIntLE(lightbulb.getCharacteristic(Characteristic.Brightness).iid!),
    0x03, tlv.encode(0x01, minimumMultiplier, 0x02, maximumMultiplier),
  )

  const updateIntervalBuffer = typeof updateInterval === 'number'
    ? uintLE(updateInterval, 2)
    : updateInterval

  const configuration = tlv.encode(
    0x01, variableUIntLE(lightbulb.getCharacteristic(Characteristic.ColorTemperature).iid!),
    0x02, parameters,
    0x03, 1,
    0x05, transitionCurve,
    0x06, updateIntervalBuffer,
    0x08, notifyIntervalThreshold,
  )

  return tlv.encode(0x02, tlv.encode(0x01, configuration)).toString('base64')
}

// A controller in manual mode on a lightbulb of an accessory of its own, numbered, which a row writes through as a hub does.
function servedController() {
  const accessory = new Accessory('Light', uuid.generate('adaptive lighting served'))
  const lightbulb = accessory.addService(Service.Lightbulb, 'Light')

  lightbulb.addCharacteristic(Characteristic.ColorTemperature)
  lightbulb.getCharacteristic(Characteristic.Brightness).value = 50

  const controller = new AdaptiveLightingController(lightbulb, { controllerMode: AdaptiveLightingControllerMode.MANUAL })

  accessory.configureController(controller)
  accessory._identifierCache = new IdentifierCache('AA:BB:CC:DD:EE:F0')
  accessory._assignIDs(accessory._identifierCache)

  return {
    accessory,
    lightbulb,
    controller,
    transitionControl: lightbulb.getCharacteristic(Characteristic.CharacteristicValueTransitionControl),
  }
}

async function writeTransitionControl(lightbulb: Service, value: string): Promise<unknown> {
  return lightbulb.getCharacteristic(Characteristic.CharacteristicValueTransitionControl).handleSetRequest(value)
}

describe('AdaptiveLightingController', () => {
  beforeEach(() => {
    fakeTime.install()
  })

  afterEach(() => {
    fakeTime.uninstall()
  })

  it('should stay active when the curve is renewed with a shorter curve', async () => {
    const { lightbulb, controller } = createController()
    const start = Date.now()

    await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, start, curve(10)))
    fakeTime.setWall(start + 8.5 * HOUR)
    expect(controller.getCurrentAdaptiveLightingTransitionPoint()).toBeDefined()

    // the home hub renews the schedule with a curve which starts now
    await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), curve(5, 300)))

    expect(controller.isAdaptiveLightingActive()).toBeTruthy()
    expect(controller.getCurrentAdaptiveLightingTransitionPoint()?.lowerBound.temperature).toBe(300)
    controller.disableAdaptiveLighting()
  })

  it('should not keep the process alive with the timer for the next update', async () => {
    const { lightbulb, controller } = createController()
    await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), curve(5)))

    // @ts-expect-error: private access
    expect(controller.updateTimeout.hasRef()).toBe(false)
    fakeTime.advance(60000)
    // @ts-expect-error: private access
    expect(controller.updateTimeout.hasRef()).toBe(false)
    controller.disableAdaptiveLighting()
  })

  it('should wait out an update interval longer than a timer can hold instead of updating every millisecond', async () => {
    const { lightbulb, controller } = createController()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // about 49.7 days, past the 2^31 - 1 ms (24.8 days) a node.js timer holds: node fires such a timer after 1 ms
      await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), curve(5), uintLE(0xFFFFFFFF, 4)))
      expect(controller.isAdaptiveLightingActive()).toBeTruthy()
      // the controller is answered with the interval it sent
      expect(controller.getAdaptiveLightingUpdateInterval()).toBe(0xFFFFFFFF)

      const update = vi.spyOn(controller, 'scheduleNextUpdate')
      fakeTime.advance(100)

      expect(update).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
      controller.disableAdaptiveLighting()
    }
  })

  for (const context of ['my-plugin', 42, true]) {
    it(`should turn off after a manual color write with the context ${JSON.stringify(context)}`, async () => {
      const { lightbulb, controller } = createController()
      await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), curve(5)))
      expect(controller.isAdaptiveLightingActive()).toBeTruthy()

      // what characteristic.setValue(300, context) does
      await expect(lightbulb.getCharacteristic(Characteristic.ColorTemperature).handleSetRequest(300, undefined, context))
        .resolves
        .toBeUndefined()

      expect(controller.isAdaptiveLightingActive()).toBeFalsy()
    })
  }

  it('should keep adaptive lighting on in manual mode and tell no disable at a transition write cut short, answering it as an invalid value with no '
    + 'characteristic warning and one warning of the library\'s', async () => {
    const { accessory, lightbulb, controller, transitionControl } = servedController()
    const update = vi.fn()
    const disable = vi.fn()
    const warning = vi.fn()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    controller.on(AdaptiveLightingControllerEvents.UPDATE, update)
    controller.on(AdaptiveLightingControllerEvents.DISABLED, disable)

    const value = buildUpdateTransition(lightbulb, Date.now(), curve(5))

    transitionControl.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

    try {
      expect(await hubWrite(accessory, transitionControl, value)).toBe(HAPStatus.SUCCESS)
      expect(update).toHaveBeenCalledTimes(1)
      expect(await hubWrite(accessory, transitionControl, Buffer.from(value, 'base64').subarray(0, -1).toString('base64')))
        .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect([
        controller.isAdaptiveLightingActive(),
        disable.mock.calls,
        warning.mock.calls,
        warn.mock.calls,
      ]).toEqual([
        true,
        [],
        [],
        [
          [
            unreadableWriteSentence('Light', transitionControl.displayName),
          ],
        ],
      ])
    } finally {
      warn.mockRestore()
      controller.disableAdaptiveLighting()
    }
  })

  it('should keep adaptive lighting on in manual mode and tell no disable at a transition write whose Characteristic IID entry is empty, answering it as '
    + 'an invalid value with no characteristic warning and one warning of the library\'s', async () => {
    const { accessory, lightbulb, controller, transitionControl } = servedController()
    const disable = vi.fn()
    const warning = vi.fn()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    controller.on(AdaptiveLightingControllerEvents.DISABLED, disable)

    const value = buildUpdateTransition(lightbulb, Date.now(), curve(5))

    transitionControl.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

    try {
      expect(await hubWrite(accessory, transitionControl, value)).toBe(HAPStatus.SUCCESS)
      expect(await hubWrite(accessory, transitionControl, withEmptyEntry(Buffer.from(value, 'base64'), [0x02, 0x01, 0x01]).toString('base64')))
        .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect([
        controller.isAdaptiveLightingActive(),
        disable.mock.calls,
        warning.mock.calls,
        warn.mock.calls,
      ]).toEqual([
        true,
        [],
        [],
        [
          [
            unreadableWriteSentence('Light', transitionControl.displayName),
          ],
        ],
      ])
    } finally {
      warn.mockRestore()
      controller.disableAdaptiveLighting()
    }
  })

  // Node's decoder reads each value below as the write it was made from, which leaves the canonical check alone to refuse it.
  // The refused schedule starts an hour after the one that runs, and its update interval takes four bytes, which leaves its base64 padded.
  for (const [how, rewritten] of [
    [
      'without its padding',
      value => value.replace(/=+$/, ''),
    ],
    [
      'followed by a line feed',
      value => `${value}\n`,
    ],
    [
      'behind a space',
      value => ` ${value}`,
    ],
  ] as [string, (value: string) => string][]) {
    it(`should answer a transition write in base64 ${how} as an invalid value, with the running schedule as it stood, no update told and one warning`, async () => {
      const { accessory, lightbulb, controller, transitionControl } = servedController()
      const update = vi.fn()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const start = Date.now()

      try {
        expect(await hubWrite(accessory, transitionControl, buildUpdateTransition(lightbulb, start, curve(5)))).toBe(HAPStatus.SUCCESS)
        controller.on(AdaptiveLightingControllerEvents.UPDATE, update)
        expect(await hubWrite(accessory, transitionControl, rewritten(buildUpdateTransition(lightbulb, start + HOUR, curve(5), uintLE(60000, 4)))))
          .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
        expect([
          controller.getAdaptiveLightingStartTimeOfTransition(),
          update.mock.calls,
          warn.mock.calls,
        ]).toEqual([
          start,
          [],
          [
            [
              unreadableWriteSentence('Light', transitionControl.displayName),
            ],
          ],
        ])
      } finally {
        warn.mockRestore()
        controller.disableAdaptiveLighting()
      }
    })
  }

  it('should keep the listeners of the plugin when the controller is removed', () => {
    const { controller } = createController(AdaptiveLightingControllerMode.MANUAL)
    const update = vi.fn()
    const disable = vi.fn()
    controller.on(AdaptiveLightingControllerEvents.UPDATE, update)
    controller.on(AdaptiveLightingControllerEvents.DISABLED, disable)

    // what Accessory.removeController() does
    controller.handleFactoryReset()
    controller.handleControllerRemoved()

    expect(controller.listenerCount(AdaptiveLightingControllerEvents.UPDATE)).toBe(1)
    expect(controller.listenerCount(AdaptiveLightingControllerEvents.DISABLED)).toBe(1)
  })

  it('should tell a throwing disable listener with the transition associated and still turn adaptive lighting off at its accessory\'s removal', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const accessory = new Accessory('Light', uuid.generate('adaptive lighting removal'))
    const lightbulb = accessory.addService(Service.Lightbulb, 'Light')

    lightbulb.addCharacteristic(Characteristic.ColorTemperature)
    lightbulb.getCharacteristic(Characteristic.Brightness).value = 50

    const controller = new AdaptiveLightingController(lightbulb, { controllerMode: AdaptiveLightingControllerMode.MANUAL })
    const heard: boolean[] = []

    accessory.configureController(controller)

    let iid = 1
    for (const characteristic of lightbulb.characteristics) {
      characteristic.iid = iid++
    }

    await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), curve(5)))
    controller.on(AdaptiveLightingControllerEvents.DISABLED, () => {
      heard.push(controller.isAdaptiveLightingActive())
      throw new Error('The plugin failed to take the disable.')
    })

    expect(controller.isAdaptiveLightingActive()).toBe(true)
    expect(() => accessory.removeController(controller)).not.toThrow()
    expect(heard).toEqual([true])
    expect(controller.isAdaptiveLightingActive()).toBe(false)
    expect(lightbulb.testCharacteristic(Characteristic.CharacteristicValueTransitionControl)).toBe(false)
    expect(error).toHaveBeenCalledOnce()
  })

  it('should take off the change listeners it put on the lightbulb in automatic mode when adaptive lighting is disabled', async () => {
    const { lightbulb, controller } = createController()

    lightbulb.addCharacteristic(Characteristic.Hue)
    lightbulb.addCharacteristic(Characteristic.Saturation)

    // The change listeners of each characteristic of the lightbulb that automatic mode listens to.
    const counts = (): number[] => [
      Characteristic.ColorTemperature,
      Characteristic.Brightness,
      Characteristic.Hue,
      Characteristic.Saturation,
    ].map(type => lightbulb.getCharacteristic(type).listenerCount(CharacteristicEventTypes.CHANGE))
    const start = counts()

    await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), curve(5)))

    const running = counts()

    controller.disableAdaptiveLighting()

    expect([
      running.map((count, index) => count > start[index]),
      counts(),
    ]).toEqual([
      [true, true, true, true],
      start,
    ])
  })

  for (const mode of [AdaptiveLightingControllerMode.AUTOMATIC, AdaptiveLightingControllerMode.MANUAL]) {
    it(`should refuse a curve of a single entry and keep the running transition in mode ${mode}`, async () => {
      const { lightbulb, controller } = createController(mode)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), curve(3)))
        const running = controller.getAdaptiveLightingTransitionCurve()

        await expect(writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), curve(1))))
          .rejects
          .toEqual(HAPStatus.INVALID_VALUE_IN_REQUEST)
        expect(controller.isAdaptiveLightingActive()).toBe(true)
        expect(controller.getAdaptiveLightingTransitionCurve()).toBe(running)
        expect(warn).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
        controller.disableAdaptiveLighting()
      }
    })
  }

  describe('the width of the interval values', () => {
    for (const { name, updateInterval, notify, expected } of [
      {
        name: 'an update interval of four bytes',
        updateInterval: uintLE(120000, 4),
        notify: uintLE(600000, 4),
        expected: [120000, 600000],
      },
      {
        name: 'an update interval of one byte',
        updateInterval: uintLE(200, 1),
        notify: uintLE(600000, 4),
        expected: [200, 600000],
      },
      {
        name: 'a notify interval threshold of two bytes',
        updateInterval: uintLE(60000, 2),
        notify: uintLE(30000, 2),
        expected: [60000, 30000],
      },
      {
        name: 'a notify interval threshold of eight bytes',
        updateInterval: uintLE(60000, 2),
        notify: Buffer.concat([
          uintLE(600000, 4),
          uintLE(0, 4),
        ]),
        expected: [60000, 600000],
      },
    ]) {
      it(`should read ${titleValue(name)} by its real length`, async () => {
        const { lightbulb, controller } = createController()
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        try {
          await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), curve(5), updateInterval, notify))

          expect(warn).not.toHaveBeenCalled()
          expect(controller.isAdaptiveLightingActive()).toBeTruthy()
          expect([
            controller.getAdaptiveLightingUpdateInterval(),
            controller.getAdaptiveLightingNotifyIntervalThreshold(),
          ]).toEqual(expected)
        } finally {
          warn.mockRestore()
          controller.disableAdaptiveLighting()
        }
      })
    }

    it('should read a schedule, and a read of it, whose integers of variable width are each written in three bytes', async () => {
      const { lightbulb, controller } = createController(AdaptiveLightingControllerMode.MANUAL)
      const variableUIntLE = (value: number): Buffer => uintLE(value, 3)
      const entries = curve(2)

      entries[1].duration = 1800000

      await writeTransitionControl(lightbulb,
        buildUpdateTransition(lightbulb, Date.now(), entries, variableUIntLE(120000), variableUIntLE(600000), { variableUIntLE }))

      // A curve holds each point's duration on the point before it.
      expect(controller.getAdaptiveLightingTransitionCurve()).toMatchObject([
        { transitionTime: 0, duration: 1800000 },
        { transitionTime: HOUR },
      ])
      expect([
        controller.getAdaptiveLightingUpdateInterval(),
        controller.getAdaptiveLightingNotifyIntervalThreshold(),
        controller.serialize()?.activeTransition.iid,
        controller.serialize()?.activeTransition.brightnessCharacteristicIID,
      ]).toEqual([
        120000,
        600000,
        lightbulb.getCharacteristic(Characteristic.ColorTemperature).iid,
        lightbulb.getCharacteristic(Characteristic.Brightness).iid,
      ])

      const read = tlv.encode(0x01, tlv.encode(0x01, variableUIntLE(lightbulb.getCharacteristic(Characteristic.ColorTemperature).iid!)))

      await expect(writeTransitionControl(lightbulb, read.toString('base64'))).resolves.toEqual(expect.stringMatching(/./))
      controller.disableAdaptiveLighting()
    })
  })

  // A start time of four bytes holds the first weeks of 2001, which the clock is set to before each write. A multiplier that takes the bytes its reader
  // takes has each of them set, and one that takes more has a byte past them set.
  describe('the width of the multiplier range and the start time', () => {
    for (const [how, writers, multiplierRange] of [
      [
        'in fewer bytes than their readers take',
        {
          multiplierRange: [
            Buffer.from('0102', 'hex'),
            Buffer.from('0103', 'hex'),
          ],
          startTime: Buffer.from('01020304', 'hex'),
        },
        { minBrightnessValue: 0x0201, maxBrightnessValue: 0x0301 },
      ],
      [
        'in the bytes their readers take',
        {
          multiplierRange: [
            Buffer.from('01020304', 'hex'),
            Buffer.from('01030405', 'hex'),
          ],
          startTime: Buffer.from('0102030400000000', 'hex'),
        },
        { minBrightnessValue: 0x04030201, maxBrightnessValue: 0x05040301 },
      ],
      [
        'in more bytes than the multipliers\' reader takes',
        {
          multiplierRange: [
            Buffer.from('0102000000000001', 'hex'),
            Buffer.from('0103000000000001', 'hex'),
          ],
          startTime: Buffer.from('0102030400000000', 'hex'),
        },
        { minBrightnessValue: 0x0201, maxBrightnessValue: 0x0301 },
      ],
    ] as [string, UpdateTransitionWriters, BrightnessAdjustmentMultiplierRange][]) {
      it(`should read a multiplier range and a start time written ${how}, and answer a read of the schedule`, async () => {
        const { lightbulb, controller } = createController(AdaptiveLightingControllerMode.MANUAL)
        const start = EPOCH_MILLIS_2001_01_01 + 0x04030201

        fakeTime.setWall(start)
        await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, start, curve(5), undefined, undefined, writers))

        expect(controller.getAdaptiveLightingBrightnessMultiplierRange()).toEqual(multiplierRange)
        expect(controller.getAdaptiveLightingStartTimeOfTransition()).toBe(start)

        const read = tlv.encode(0x01, tlv.encode(0x01, tlv.writeVariableUIntLE(lightbulb.getCharacteristic(Characteristic.ColorTemperature).iid!)))

        await expect(writeTransitionControl(lightbulb, read.toString('base64'))).resolves.toEqual(expect.stringMatching(/./))
        controller.disableAdaptiveLighting()
      })
    }
  })

  describe('a time before the first point of the curve', () => {
    it('should stay active and readable when the clock is set back', async () => {
      const { lightbulb, controller } = createController()
      const start = Date.now()
      await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, start, curve(5)))

      fakeTime.setWall(start - 10 * 60000)
      await fakeTime.advanceAsync(61000) // the next scheduled update

      expect(controller.isAdaptiveLightingActive()).toBeTruthy()
      expect(controller.getCurrentAdaptiveLightingTransitionPoint()?.lowerBound.temperature).toBe(200)
      await expect(lightbulb.getCharacteristic(Characteristic.CharacteristicValueTransitionControl).handleGetRequest())
        .resolves
        .toEqual(expect.any(String))
      controller.disableAdaptiveLighting()
    })

    it('should stay active when the first point of the curve lies in the future', async () => {
      const { lightbulb, controller } = createController()
      const entries = curve(5)
      entries[0].transitionOffset = 60000

      await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), entries))

      expect(controller.isAdaptiveLightingActive()).toBeTruthy()
      controller.disableAdaptiveLighting()
    })
  })

  describe('control point errors', () => {
    it('should reject a read for another characteristic without disabling adaptive lighting', async () => {
      const { lightbulb, controller } = createController()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), curve(5)))

        const brightnessIID = lightbulb.getCharacteristic(Characteristic.Brightness).iid!
        const read = tlv.encode(0x01, tlv.encode(0x01, tlv.writeVariableUIntLE(brightnessIID))).toString('base64')

        await expect(writeTransitionControl(lightbulb, read)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
        expect(controller.isAdaptiveLightingActive()).toBeTruthy()
      } finally {
        warn.mockRestore()
        controller.disableAdaptiveLighting()
      }
    })

    it('should name the light in the warning and keep the raw value out of it', async () => {
      const { lightbulb, controller } = createController()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        // A throw of the library's own in the write's apply step, past a value it read whole.
        const value = buildUpdateTransition(lightbulb, Date.now(), curve(5))

        vi.spyOn(controller as unknown as { handleActiveTransitionUpdated: () => void }, 'handleActiveTransitionUpdated').mockImplementation(() => {
          throw new Error('The transition could not be applied.')
        })
        await expect(writeTransitionControl(lightbulb, value)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

        const messages = warn.mock.calls.map(call => String(call[0]))
        expect(messages.length).toBeGreaterThan(0)
        for (const message of messages) {
          expect(message.startsWith('[Light]')).toBeTruthy()
          expect(message).not.toContain(value)
        }
      } finally {
        warn.mockRestore()
      }
    })
  })

  describe('number edge cases', () => {
    it('should handle a curve segment with a transition time of zero', async () => {
      const { lightbulb, controller } = createController()
      const entries: CurveEntry[] = [
        {
          temperature: 200,
          adjustmentFactor: -0.5,
          transitionOffset: 0,
          duration: 0,
        },
        {
          temperature: 300,
          adjustmentFactor: -0.5,
          transitionOffset: 0,
          duration: 0,
        },
        { temperature: 400, adjustmentFactor: -0.5, transitionOffset: HOUR },
      ]

      await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), entries))

      expect(controller.isAdaptiveLightingActive()).toBeTruthy()
      // 300 mired at the upper bound, adjusted by -0.5 * 50% brightness
      expect(lightbulb.getCharacteristic(Characteristic.ColorTemperature).value).toBe(275)
      controller.disableAdaptiveLighting()
    })

    it('should skip an update when the temperature is not a number instead of throwing in the timer', async () => {
      const { lightbulb, controller } = createController()
      await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), curve(5)))

      lightbulb.getCharacteristic(Characteristic.Brightness).value = Number.NaN
      expect(() => fakeTime.advance(60000)).not.toThrow()
      expect(controller.isAdaptiveLightingActive()).toBeTruthy()
      // @ts-expect-error: private access
      expect(controller.updateTimeout.hasRef()).toBe(false)

      // the update loop keeps running once the brightness is a number again
      lightbulb.getCharacteristic(Characteristic.Brightness).value = 100
      fakeTime.advance(60000)
      expect(lightbulb.getCharacteristic(Characteristic.ColorTemperature).value).toBe(150)
      controller.disableAdaptiveLighting()
    })

    it('should not schedule updates more often than once per second', async () => {
      const { lightbulb, controller } = createController()
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
      try {
        await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, Date.now(), curve(5), 0))

        const delays = setTimeoutSpy.mock.calls.map(call => call[1])
        expect(delays.length).toBeGreaterThan(0)
        for (const delay of delays) {
          expect(delay).toBeGreaterThanOrEqual(1000)
        }
      } finally {
        setTimeoutSpy.mockRestore()
        controller.disableAdaptiveLighting()
      }
    })
  })

  describe('a change listener that throws under the controller\'s own update', () => {
    const WARNING = 'Unhandled error thrown inside change listener for characteristic: The listener failed.'

    it('reports a Color Temperature listener\'s throw at a timed update as its warning and schedules the next update', async () => {
      const { lightbulb, controller } = createController()
      const colorTemperature = lightbulb.getCharacteristic(Characteristic.ColorTemperature)
      const start = Date.now()
      const warnings: string[] = []

      await writeTransitionControl(lightbulb, buildUpdateTransition(lightbulb, start, curve(5)))
      colorTemperature.on(CharacteristicEventTypes.CHANGE, ({ reason }) => {
        if (reason === ChangeReason.EVENT) {
          throw new Error('The listener failed.')
        }
      })
      colorTemperature.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (_type, message) => warnings.push(message))

      // The curve's next step, past the threshold the controller notifies at, which the next timed update reaches.
      fakeTime.setWall(start + HOUR)

      try {
        expect(() => fakeTime.advance(60000)).not.toThrow()
        expect(warnings).toEqual([WARNING])
        // @ts-expect-error: private access
        expect(controller.updateTimeout).toBeDefined()
      } finally {
        controller.disableAdaptiveLighting()
      }
    })

    it('reports a service listener\'s throw at the configure\'s Transition Control write as its warning, and registers the controller with its handlers', async () => {
      const accessory = new Accessory('Light', uuid.generate('adaptive lighting throwing listener'))
      const lightbulb = accessory.addService(Service.Lightbulb, 'Light')
      const warnings: string[] = []

      lightbulb.addCharacteristic(Characteristic.ColorTemperature)
      lightbulb.getCharacteristic(Characteristic.Brightness).value = 50

      const controller = new AdaptiveLightingController(lightbulb)

      lightbulb.on(ServiceEventTypes.CHARACTERISTIC_CHANGE, ({ characteristic }) => {
        if (characteristic.UUID === Characteristic.CharacteristicValueTransitionControl.UUID) {
          throw new Error('The listener failed.')
        }
      })
      accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, ({ message }) => warnings.push(message))

      expect(() => accessory.configureController(controller)).not.toThrow()

      const transitionControl = lightbulb.getCharacteristic(Characteristic.CharacteristicValueTransitionControl)

      expect(warnings).toEqual([WARNING])
      // @ts-expect-error: private access
      expect(Object.values(accessory.controllers).map(context => context.controller)).toEqual([controller])
      // @ts-expect-error: private access
      expect(transitionControl.getHandler).toBeDefined()
      await expect(transitionControl.handleGetRequest()).resolves.toBe('')
    })
  })
})
