import type { Mock } from 'node:test'

import type { ErrorHandler, FrameHandler, SiriAudioStreamProducer } from './RemoteController.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { afterEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
import { fakeTime } from '../../test-utils/clock/fakeTime.js'
import { buildEmitterConnection } from '../../test-utils/connectionFixtures.js'
import { hubWrite, unreadableWriteSentence } from '../../test-utils/hubWrite.js'
import { withEmptyEntry } from '../../test-utils/tlvFixtures.js'
import { Accessory } from '../Accessory.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { Protocols, Topics } from '../datastream/index.js'
import { HAPStatus } from '../HAPServer.js'
import { HAPConnectionEvent } from '../util/eventedhttp.js'
import * as tlv from '../util/tlv.js'
import * as uuid from '../util/uuid.js'
import { ButtonType, RemoteController, RemoteControllerEvents, SiriAudioSession, TargetUpdates } from './RemoteController.js'

const Operation = {
  LIST: 0x01,
  ADD: 0x02,
  REMOVE: 0x03,
  UPDATE: 0x05,
}

function buttonTLV(buttonId: number, buttonType: number, buttonName?: string): Buffer {
  const buffer = tlv.encode(0x01, buttonId, 0x02, tlv.writeUInt16(buttonType))
  return buttonName
    ? Buffer.concat([
        buffer,
        tlv.encode(0x03, buttonName),
      ])
    : buffer
}

function targetTLV(identifier: number, name?: string, buttons?: Buffer[]): Buffer {
  const buffers = [
    tlv.encode(0x01, tlv.writeUInt32(identifier)),
  ]
  if (name) {
    buffers.push(tlv.encode(0x02, name), tlv.encode(0x03, tlv.writeUInt16(0x18)))
  }
  if (buttons) {
    buffers.push(tlv.encode(0x04, Buffer.concat(buttons)))
  }
  return Buffer.concat(buffers)
}

function createController(): RemoteController {
  const controller = new RemoteController()
  controller.constructServices()
  controller.configureServices()
  return controller
}

async function writeTargetControl(controller: RemoteController, operation: number, target?: Buffer): Promise<string> {
  const data = target
    ? tlv.encode(0x01, operation, 0x02, target)
    : tlv.encode(0x01, operation)
  // @ts-expect-error: private access
  const characteristic = controller.targetControlManagementService!.getCharacteristic(Characteristic.TargetControlList)
  return await characteristic.handleSetRequest(data.toString('base64')) as string
}

function nextTick(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

function decodeTargetIdentifiers(response: string): number[] {
  const targets = tlv.decodeWithLists(Buffer.from(response, 'base64'))[0x02] ?? []
  return [targets].flat().map(target => tlv.readUInt32(tlv.decode(target)[0x01]))
}

describe('RemoteController', () => {
  describe('target configurations', () => {
    it('should return the configured targets in the write response', async () => {
      const controller = createController()

      await writeTargetControl(controller, Operation.ADD, targetTLV(1, 'Living Room', [
        buttonTLV(101, 1),
      ]))
      const response = await writeTargetControl(controller, Operation.ADD, targetTLV(2, 'Bedroom', [
        buttonTLV(101, 1, 'Menu'),
      ]))

      assert.deepEqual(decodeTargetIdentifiers(response), [1, 2])
      assert.deepEqual(decodeTargetIdentifiers(await writeTargetControl(controller, Operation.LIST)), [1, 2])
    })

    // Each integer that takes more bytes than the list writes it in has a byte past them set.
    for (const { name, identifier, category, buttonType, expected } of [
      {
        name: 'in fewer bytes than the list takes',
        identifier: '010203',
        category: '18',
        buttonType: '01',
        expected: { targetIdentifier: 0x030201, targetCategory: 0x18, buttonType: 0x01 },
      },
      {
        name: 'in the bytes the list takes',
        identifier: '01020304',
        category: '1801',
        buttonType: '0101',
        expected: { targetIdentifier: 0x04030201, targetCategory: 0x0118, buttonType: 0x0101 },
      },
      {
        name: 'in more bytes than the list takes',
        identifier: '0102030400000001',
        category: '18000100',
        buttonType: '01000100',
        expected: { targetIdentifier: 0x04030201, targetCategory: 0x18, buttonType: 0x01 },
      },
    ]) {
      it(`should keep a target whose integers are written ${name}, answer a later add and restore it`, async () => {
        const controller = createController()
        const restored = createController()
        const later = 0x7F000000

        await writeTargetControl(controller, Operation.ADD, tlv.encode(
          0x01, Buffer.from(identifier, 'hex'),
          0x02, 'Living Room',
          0x03, Buffer.from(category, 'hex'),
          0x04, tlv.encode(0x01, 101, 0x02, Buffer.from(buttonType, 'hex')),
        ))

        const response = await writeTargetControl(controller, Operation.ADD, targetTLV(later, 'Bedroom', [
          buttonTLV(101, 1),
        ]))

        restored.deserialize(JSON.parse(JSON.stringify(controller.serialize())))

        assert.deepEqual(decodeTargetIdentifiers(response), [expected.targetIdentifier, later])
        assert.equal(await writeTargetControl(restored, Operation.LIST), response)
        assert.partialDeepStrictEqual(restored.serialize()?.targetConfigurations[expected.targetIdentifier], {
          targetIdentifier: expected.targetIdentifier,
          targetCategory: expected.targetCategory,
          buttonConfiguration: {
            101: { buttonType: expected.buttonType },
          },
        })
      })
    }

    it('should refuse a new target without a name and keep working afterwards', async () => {
      const controller = createController()
      const stateChange = mock.fn()
      controller.setupStateChangeDelegate(stateChange)

      await writeTargetControl(controller, Operation.ADD, targetTLV(1, 'Living Room', [
        buttonTLV(101, 1),
      ]))
      await assert.rejects(writeTargetControl(controller, Operation.ADD, targetTLV(2, undefined, [
        buttonTLV(101, 1),
      ])), (reason: unknown) => reason === HAPStatus.INVALID_VALUE_IN_REQUEST)
      assert.equal(controller.isConfigured(2), false)

      const response = await writeTargetControl(controller, Operation.ADD, targetTLV(3, 'Bedroom', [
        buttonTLV(101, 1),
      ]))

      assert.deepEqual(decodeTargetIdentifiers(response), [1, 3])
      assert.equal(stateChange.mock.callCount(), 2)
    })

    it('should find a target by its name', async () => {
      const controller = createController()

      await writeTargetControl(controller, Operation.ADD, targetTLV(1, 'Living Room', [
        buttonTLV(101, 1),
      ]))
      await writeTargetControl(controller, Operation.ADD, targetTLV(2, 'Bedroom', [
        buttonTLV(101, 1),
      ]))

      assert.equal(controller.getTargetIdentifierByName('Bedroom'), 2)
      assert.equal(controller.getTargetIdentifierByName('Kitchen'), undefined)
    })

    it('should serialize targets even when no target is active', async () => {
      const controller = createController()

      await writeTargetControl(controller, Operation.ADD, targetTLV(1, 'Living Room', [
        buttonTLV(101, 1),
      ]))
      controller.setActiveIdentifier(0)

      assert.equal(controller.serialize()?.targetConfigurations[1]?.targetName, 'Living Room')
    })
  })

  describe('writes which are not a string', () => {
    it('should reject a target control write as an invalid value', () => {
      const controller = createController()
      const callback = mock.fn()

      // @ts-expect-error: private access
      controller.handleTargetControlWrite(5, callback)

      assert.deepEqual(callArguments(callback), [
        [HAPStatus.INVALID_VALUE_IN_REQUEST],
      ])
    })

    it('should reject a selected audio configuration write as an invalid value', () => {
      const controller = createController()
      const callback = mock.fn()
      // @ts-expect-error: private access
      const before = controller.selectedAudioConfigurationString

      // @ts-expect-error: private access
      controller.handleSelectedAudioConfigurationWrite(5, callback)

      assert.deepEqual(callArguments(callback), [
        [HAPStatus.INVALID_VALUE_IN_REQUEST],
      ])
      // @ts-expect-error: private access
      assert.equal(controller.selectedAudioConfigurationString, before)
    })
  })

  describe('a hub\'s write it cannot read', () => {
    afterEach(() => {
      mock.reset()
    })

    class Producer implements SiriAudioStreamProducer {
      startAudioProduction = mock.fn()
      stopAudioProduction = mock.fn()
    }

    // A remote with Siri configured on an accessory of its own, which a row writes through as a hub does.
    function servedRemote(): { accessory: Accessory, controller: RemoteController } {
      const accessory = new Accessory('Remote', uuid.generate('remote controller spec'))
      const controller = new RemoteController(Producer)

      accessory.configureController(controller)

      return { accessory, controller }
    }

    it('answers a target control write cut short as an invalid value, with no characteristic warning, no target kept and one warning', async () => {
      const { accessory, controller } = servedRemote()
      // @ts-expect-error: private access
      const characteristic = controller.targetControlManagementService!.getCharacteristic(Characteristic.TargetControlList)
      const warning = mock.fn()
      const warn = mock.method(console, 'warn', () => undefined)
      const value = tlv.encode(0x01, Operation.ADD, 0x02, targetTLV(1, 'Living Room', [
        buttonTLV(101, 1),
      ]))

      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

      assert.equal(await hubWrite(accessory, characteristic, value.subarray(0, -1).toString('base64')), HAPStatus.INVALID_VALUE_IN_REQUEST)
      assert.deepEqual([
        callArguments(warning),
        controller.isConfigured(1),
        callArguments(warn),
      ], [
        [],
        false,
        [
          [
            unreadableWriteSentence('Remote', characteristic.displayName),
          ],
        ],
      ])
    })

    it('answers a selected audio configuration write cut short as an invalid value, with no characteristic warning, its configuration as it stood and '
      + 'one warning', async () => {
      const { accessory, controller } = servedRemote()
      // @ts-expect-error: private access
      const characteristic = controller.audioStreamManagementService!.getCharacteristic(Characteristic.SelectedAudioStreamConfiguration)
      // @ts-expect-error: private access
      const before: string = controller.selectedAudioConfigurationString
      const warning = mock.fn()
      const warn = mock.method(console, 'warn', () => undefined)

      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

      assert.equal(await hubWrite(accessory, characteristic, Buffer.from(before, 'base64').subarray(0, -1).toString('base64')), HAPStatus.INVALID_VALUE_IN_REQUEST)
      assert.deepEqual([
        callArguments(warning),
        // @ts-expect-error: private access
        controller.selectedAudioConfigurationString,
        callArguments(warn),
      ], [
        [],
        before,
        [
          [
            unreadableWriteSentence('Remote', characteristic.displayName),
          ],
        ],
      ])
    })

    // Node's decoder reads each value below as the write it was made from, which leaves the canonical check alone to refuse it.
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
      describe(`in base64 ${how}`, () => {
        it('answers a target control add as an invalid value, with no target kept and one warning', async () => {
          const { accessory, controller } = servedRemote()
          // @ts-expect-error: private access
          const characteristic = controller.targetControlManagementService!.getCharacteristic(Characteristic.TargetControlList)
          const warn = mock.method(console, 'warn', () => undefined)
          const value = tlv.encode(0x01, Operation.ADD, 0x02, targetTLV(1, 'Living Room', [
            buttonTLV(101, 1),
          ])).toString('base64')

          assert.equal(await hubWrite(accessory, characteristic, rewritten(value)), HAPStatus.INVALID_VALUE_IN_REQUEST)
          assert.deepEqual([
            controller.isConfigured(1),
            controller.serialize(),
            callArguments(warn),
          ], [
            false,
            undefined,
            [
              [
                unreadableWriteSentence('Remote', characteristic.displayName),
              ],
            ],
          ])
        })

        it('answers a selected audio configuration write as an invalid value, with the selection as it stood and one warning', async () => {
          const { accessory, controller } = servedRemote()
          // @ts-expect-error: private access
          const characteristic = controller.audioStreamManagementService!.getCharacteristic(Characteristic.SelectedAudioStreamConfiguration)
          // @ts-expect-error: private access
          const before: string = controller.selectedAudioConfigurationString
          const warn = mock.method(console, 'warn', () => undefined)
          // A selection of two channels, where the remote holds one of one channel.
          const value = tlv.encode(0x01, tlv.encode(0x01, 0x03, 0x02, tlv.encode(0x01, 2, 0x02, 0x00, 0x03, 0x01, 0x04, 20))).toString('base64')

          assert.equal(await hubWrite(accessory, characteristic, rewritten(value)), HAPStatus.INVALID_VALUE_IN_REQUEST)
          assert.deepEqual([
            // @ts-expect-error: private access
            controller.selectedAudioConfigurationString,
            // @ts-expect-error: private access
            controller.selectedAudioConfiguration.parameters.channels,
            characteristic.value,
            callArguments(warn),
          ], [
            before,
            1,
            before,
            [
              [
                unreadableWriteSentence('Remote', characteristic.displayName),
              ],
            ],
          ])
        })
      })
    }

    it('answers a target control add whose button carries an empty Button ID as an invalid value, with the new target not configured, the first kept, a '
      + 'later list answered, no characteristic warning and one warning', async () => {
      const { accessory, controller } = servedRemote()
      // @ts-expect-error: private access
      const characteristic = controller.targetControlManagementService!.getCharacteristic(Characteristic.TargetControlList)
      const warning = mock.fn()
      const warn = mock.method(console, 'warn', () => undefined)
      const add = (identifier: number, name: string): Buffer => tlv.encode(0x01, Operation.ADD, 0x02, targetTLV(identifier, name, [
        buttonTLV(101, 1),
      ]))

      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

      assert.equal(await hubWrite(accessory, characteristic, add(1, 'Living Room').toString('base64')), HAPStatus.SUCCESS)
      assert.equal(
        await hubWrite(accessory, characteristic, withEmptyEntry(add(2, 'Bedroom'), [0x02, 0x04, 0x01]).toString('base64')),
        HAPStatus.INVALID_VALUE_IN_REQUEST,
      )
      assert.equal(await hubWrite(accessory, characteristic, tlv.encode(0x01, Operation.LIST).toString('base64')), HAPStatus.SUCCESS)
      assert.deepEqual([
        controller.isConfigured(2),
        controller.isConfigured(1),
        callArguments(warning),
        callArguments(warn),
      ], [
        false,
        true,
        [],
        [
          [
            unreadableWriteSentence('Remote', characteristic.displayName),
          ],
        ],
      ])
    })

    it('answers a target control write whose Operation entry is empty as an invalid value, with its target kept and one warning', async () => {
      const { accessory, controller } = servedRemote()
      // @ts-expect-error: private access
      const characteristic = controller.targetControlManagementService!.getCharacteristic(Characteristic.TargetControlList)
      const warn = mock.method(console, 'warn', () => undefined)

      assert.equal(await hubWrite(accessory, characteristic, tlv.encode(0x01, Operation.ADD, 0x02, targetTLV(1, 'Living Room', [
        buttonTLV(101, 1),
      ])).toString('base64')), HAPStatus.SUCCESS)
      assert.equal(
        await hubWrite(accessory, characteristic, withEmptyEntry(tlv.encode(0x01, Operation.REMOVE, 0x02, targetTLV(1)), [0x01]).toString('base64')),
        HAPStatus.INVALID_VALUE_IN_REQUEST,
      )
      assert.deepEqual([
        controller.isConfigured(1),
        callArguments(warn),
      ], [
        true,
        [
          [
            unreadableWriteSentence('Remote', characteristic.displayName),
          ],
        ],
      ])
    })

    it('answers a selected audio configuration write whose Codec Type entry is empty as an invalid value, with the selection as it stood and one '
      + 'warning', async () => {
      const { accessory, controller } = servedRemote()
      // @ts-expect-error: private access
      const characteristic = controller.audioStreamManagementService!.getCharacteristic(Characteristic.SelectedAudioStreamConfiguration)
      // @ts-expect-error: private access
      const selection: string = controller.selectedAudioConfigurationString
      const warn = mock.method(console, 'warn', () => undefined)

      assert.equal(await hubWrite(accessory, characteristic, selection), HAPStatus.SUCCESS)

      // @ts-expect-error: private access
      const before: unknown = structuredClone(controller.selectedAudioConfiguration)

      assert.equal(
        await hubWrite(accessory, characteristic, withEmptyEntry(Buffer.from(selection, 'base64'), [0x01, 0x01]).toString('base64')),
        HAPStatus.INVALID_VALUE_IN_REQUEST,
      )
      assert.deepEqual([
        // @ts-expect-error: private access
        controller.selectedAudioConfigurationString,
        // @ts-expect-error: private access
        controller.selectedAudioConfiguration,
        callArguments(warn),
      ], [
        selection,
        before,
        [
          [
            unreadableWriteSentence('Remote', characteristic.displayName),
          ],
        ],
      ])
    })
  })

  describe('whoami message', () => {
    it('should ignore a message without a numeric target identifier', () => {
      const controller = createController()
      const connection = {
        addProtocolHandler: mock.fn(() => true),
        removeProtocolHandler: mock.fn(),
      }

      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleTargetControlWhoAmI(connection, { identifier: 'one' })

      // @ts-expect-error: private access
      assert.equal(controller.dataStreamConnections.size, 0)
      assert.equal(connection.addProtocolHandler.mock.callCount(), 0)

      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleTargetControlWhoAmI(connection, { identifier: 1 })

      // @ts-expect-error: private access
      assert.equal(controller.dataStreamConnections.get(1), connection)
      assert.equal(connection.addProtocolHandler.mock.callCount(), 1)
    })

    // A data stream connection's handler calls as a remote reaches them, its registration answered as the row asks.
    function handlerConnection(registers = true): { addProtocolHandler: Mock<() => boolean>, removeProtocolHandler: Mock<() => void> } {
      return {
        addProtocolHandler: mock.fn(() => registers),
        removeProtocolHandler: mock.fn(),
      }
    }

    it('keeps no target on a connection whose dataSend another handler holds', () => {
      const controller = createController()
      const connection = handlerConnection(false)

      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleTargetControlWhoAmI(connection, { identifier: 1 })

      // @ts-expect-error: private access
      assert.equal(controller.dataStreamConnections.size, 0)
      assert.equal(connection.addProtocolHandler.mock.callCount(), 1)
    })

    it('registers its handler once on a connection that carries a target of its own already', () => {
      const controller = createController()
      const connection = handlerConnection()

      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleTargetControlWhoAmI(connection, { identifier: 1 })
      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleTargetControlWhoAmI(connection, { identifier: 2 })

      // @ts-expect-error: private access
      assert.deepEqual(Array.from(controller.dataStreamConnections.keys()), [1, 2])
      assert.equal(connection.addProtocolHandler.mock.callCount(), 1)
    })

    it('takes its handler off a connection a target left once no target of its own is on it, and keeps it there while one is', () => {
      const controller = createController()
      const first = handlerConnection()
      const second = handlerConnection()

      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleTargetControlWhoAmI(first, { identifier: 1 })
      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleTargetControlWhoAmI(first, { identifier: 2 })
      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleTargetControlWhoAmI(second, { identifier: 1 })

      assert.equal(first.removeProtocolHandler.mock.callCount(), 0)

      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleTargetControlWhoAmI(second, { identifier: 2 })

      assert.deepEqual(callArguments(first.removeProtocolHandler), [
        [Protocols.DATA_SEND, controller],
      ])
      assert.equal(second.addProtocolHandler.mock.callCount(), 1)
    })
  })

  describe('a data stream connection which closes', () => {
    it('should forget every target the connection announced, not only the first', () => {
      const controller = createController()
      const connection = {
        addProtocolHandler: mock.fn(() => true),
        removeProtocolHandler: mock.fn(),
      }
      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleTargetControlWhoAmI(connection, { identifier: 1 })
      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleTargetControlWhoAmI(connection, { identifier: 2 })

      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleDataStreamConnectionClosed(connection)

      // @ts-expect-error: private access
      assert.equal(controller.dataStreamConnections.size, 0)
    })
  })

  describe('target removal and updates', () => {
    async function createControllerWithTargets(): Promise<RemoteController> {
      const controller = createController()
      await writeTargetControl(controller, Operation.ADD, targetTLV(1, 'Living Room', [
        buttonTLV(101, 1),
        buttonTLV(102, 2),
      ]))
      await writeTargetControl(controller, Operation.ADD, targetTLV(2, 'Bedroom', [
        buttonTLV(101, 1),
      ]))
      return controller
    }

    it('should remove a whole target when no buttons are listed', async () => {
      const controller = await createControllerWithTargets()
      const removed: number[] = []
      controller.on(RemoteControllerEvents.TARGET_REMOVED, identifier => removed.push(identifier))

      const response = await writeTargetControl(controller, Operation.REMOVE, targetTLV(2))
      await nextTick()

      assert.ok(!controller.isConfigured(2))
      assert.deepEqual(decodeTargetIdentifiers(response), [1])
      assert.deepEqual(removed, [2])
    })

    it('should keep the active target when another target is removed', async () => {
      const controller = await createControllerWithTargets()
      assert.equal(controller.activeIdentifier, 1)

      await writeTargetControl(controller, Operation.REMOVE, targetTLV(2))

      assert.equal(controller.activeIdentifier, 1)
    })

    it('should switch to the next target when the active target is removed', async () => {
      const controller = await createControllerWithTargets()

      await writeTargetControl(controller, Operation.REMOVE, targetTLV(1))

      assert.equal(controller.activeIdentifier, 2)
    })

    it('should only remove the listed buttons', async () => {
      const controller = await createControllerWithTargets()

      await writeTargetControl(controller, Operation.REMOVE, targetTLV(1, undefined, [
        buttonTLV(102, 2),
      ]))

      assert.ok(controller.isConfigured(1))
      assert.deepEqual(Object.keys(controller.targetConfigurations.get(1)!.buttonConfiguration), ['101'])
    })

    it('should not report button updates when only the name was updated', async () => {
      const controller = await createControllerWithTargets()
      let updates: TargetUpdates[] = []
      controller.on(RemoteControllerEvents.TARGET_UPDATED, (_, targetUpdates) => updates = targetUpdates)

      await writeTargetControl(controller, Operation.UPDATE, targetTLV(1, 'Lounge'))
      await nextTick()

      assert.equal(controller.targetConfigurations.get(1)!.targetName, 'Lounge')
      assert.ok(!updates.includes(TargetUpdates.UPDATED_BUTTONS))
    })

    it('should ignore updates for unknown buttons', async () => {
      const controller = await createControllerWithTargets()

      await writeTargetControl(controller, Operation.UPDATE, targetTLV(2, undefined, [
        buttonTLV(101, 1, 'Back'),
        buttonTLV(105, 5, 'Up'),
      ]))

      const buttons = controller.targetConfigurations.get(2)!.buttonConfiguration
      assert.equal(buttons[101].buttonName, 'Back')
      assert.equal(buttons[105], undefined)
    })
  })

  describe('buttons', () => {
    it('should not throw from the release timer when the remote was set inactive in the meantime', async () => {
      fakeTime.install()
      try {
        const controller = createController()
        await writeTargetControl(controller, Operation.ADD, targetTLV(1, 'Living Room', [
          buttonTLV(101, 1),
        ]))
        const connection = new EventEmitter()
        // @ts-expect-error: private access
        controller.handleActiveWrite(true, () => {}, connection)
        assert.ok(controller.isActive())

        controller.pushAndReleaseButton(ButtonType.MENU, 200)
        connection.emit(HAPConnectionEvent.CLOSED)
        assert.ok(!controller.isActive())

        assert.doesNotThrow(() => fakeTime.advance(200))
      } finally {
        fakeTime.uninstall()
      }
    })
  })

  describe('the release timer of a pushed button', () => {
    async function pushMenuFor(time: number): Promise<{ controller: RemoteController, timer: ReturnType<typeof setTimeout> }> {
      const controller = createController()
      await writeTargetControl(controller, Operation.ADD, targetTLV(1, 'Living Room', [
        buttonTLV(101, 1),
      ]))
      // @ts-expect-error: private access
      controller.handleActiveWrite(true, () => {}, new EventEmitter())

      const setTimeoutSpy = mock.method(globalThis, 'setTimeout')
      try {
        controller.pushAndReleaseButton(ButtonType.MENU, time)
        const index = callArguments(setTimeoutSpy).findIndex(call => call[1] === time)
        return { controller, timer: setTimeoutSpy.mock.calls[index].result! }
      } finally {
        setTimeoutSpy.mock.restore()
      }
    }

    it('should not keep the process alive and still release the button', async () => {
      fakeTime.install()
      try {
        const { controller, timer } = await pushMenuFor(5000)
        const release = mock.method(controller, 'releaseButton')

        assert.equal(timer.hasRef(), false)
        fakeTime.advance(5000)
        assert.deepEqual(callArguments(release), [
          [ButtonType.MENU],
        ])
        // @ts-expect-error: private access
        assert.equal(controller.buttonReleaseTimeouts.size, 0)
      } finally {
        fakeTime.uninstall()
      }
    })

    it('should not release the button after 1 ms when the time is longer than a timer can wait', async () => {
      fakeTime.install()
      try {
        const controller = createController()
        await writeTargetControl(controller, Operation.ADD, targetTLV(1, 'Living Room', [
          buttonTLV(101, 1),
        ]))
        // @ts-expect-error: private access
        controller.handleActiveWrite(true, () => {}, new EventEmitter())
        const release = mock.method(controller, 'releaseButton')

        controller.pushAndReleaseButton(ButtonType.MENU, 2 ** 32)
        fakeTime.advance(1000)

        assert.equal(release.mock.callCount(), 0)
        controller.handleControllerRemoved()
      } finally {
        fakeTime.uninstall()
      }
    })

    for (const { name, remove } of [
      {
        name: 'the controller is removed',
        remove: (controller: RemoteController) => controller.handleControllerRemoved(),
      },
      {
        name: 'a factory reset runs',
        remove: (controller: RemoteController) => controller.handleFactoryReset(),
      },
    ]) {
      it(`should be cancelled when ${name}`, async () => {
        fakeTime.install()
        try {
          const { controller } = await pushMenuFor(5000)
          const release = mock.method(controller, 'releaseButton')

          remove(controller)
          fakeTime.advance(5000)

          assert.equal(release.mock.callCount(), 0)
        } finally {
          fakeTime.uninstall()
        }
      })
    }
  })

  describe('an active target which is not configured', () => {
    it('should not mark the remote as active when the write is refused', () => {
      const controller = createController()
      controller.activeIdentifier = 5 // no target with this identifier exists
      const connection = new EventEmitter()
      const callback = mock.fn()

      // @ts-expect-error: private access
      controller.handleActiveWrite(true, callback, connection)

      assert.deepEqual(callArguments(callback), [
        [HAPStatus.INVALID_VALUE_IN_REQUEST],
      ])
      assert.equal(controller.isActive(), false)
      assert.equal(connection.listenerCount(HAPConnectionEvent.CLOSED), 0)
    })

    it('should not restore an active target which is not among the saved targets', () => {
      const controller = createController()

      controller.deserialize({ activeIdentifier: 5, targetConfigurations: {} })

      assert.equal(controller.activeIdentifier, 0)
    })
  })

  describe('restoring the services', () => {
    class Producer {
      startAudioProduction = mock.fn()
      stopAudioProduction = mock.fn()
    }

    it('should create the siri services when siri was enabled for a saved remote', () => {
      const savedServices = new RemoteController().constructServices()
      assert.equal(savedServices.siri, undefined)

      const controller = new RemoteController(Producer)
      const updated = controller.initWithServices(savedServices)

      assert.notEqual(updated?.siri, undefined)
      assert.notEqual(updated?.audioStreamManagement, undefined)
      assert.notEqual(updated?.dataStreamTransportManagement, undefined)
      assert.deepEqual(updated!.siri!.linkedServices, [updated!.dataStreamTransportManagement, updated!.audioStreamManagement])
      assert.doesNotThrow(() => controller.configureServices())
    })

    it('should remove the siri services when siri is no longer enabled', () => {
      const savedServices = new RemoteController(Producer).constructServices()
      assert.notEqual(savedServices.siri, undefined)

      const controller = new RemoteController()
      const updated = controller.initWithServices(savedServices)

      assert.notEqual(updated, undefined)
      assert.equal(updated?.siri, undefined)
      assert.equal(updated?.audioStreamManagement, undefined)
      assert.equal(updated?.dataStreamTransportManagement, undefined)
      // @ts-expect-error: private access
      assert.equal(controller.dataStreamManagement, undefined)
      assert.doesNotThrow(() => controller.configureServices())
    })

    it('should leave the saved services of a remote without siri alone', () => {
      const controller = new RemoteController()

      assert.equal(controller.initWithServices(new RemoteController().constructServices()), undefined)
      // @ts-expect-error: private access
      assert.equal(controller.dataStreamManagement, undefined) // no data stream server for a remote without siri
    })
  })

  describe('siri audio session', () => {
    const configuration = {
      codecType: 3,
      parameters: {
        channels: 1,
        bitrate: 0,
        samplerate: 1,
      },
    }

    // a session whose dataSend open request is answered by the test, and whose producer is fed by the test
    function createSession() {
      let frameHandler: (frame: { data: Buffer, rms: number }) => void = () => undefined
      const stopAudioProduction = mock.fn()
      class Producer {
        constructor(handler: (frame: { data: Buffer, rms: number }) => void) {
          frameHandler = handler
        }

        startAudioProduction = mock.fn()
        stopAudioProduction = stopAudioProduction
      }

      let answerOpen: (error?: Error, status?: number, message?: Record<string, unknown>) => void = () => undefined
      const connection = Object.assign(new EventEmitter(), {
        sendRequest: mock.fn((_protocol, _topic, _message, callback) => answerOpen = callback),
        sendEvent: mock.fn(),
      })

      // @ts-expect-error: the connection and the producer are minimal fakes
      const session = new SiriAudioSession(connection, configuration, Producer)
      session.start()

      return {
        session,
        connection,
        stopAudioProduction,
        produce: (count: number) => {
          for (let i = 0; i < count; i++) {
            frameHandler({
              data: Buffer.from([i]),
              rms: 0.5,
            })
          }
        },
        open: (message: Record<string, unknown> = { streamId: 1 }) => answerOpen(undefined, 0, message),
        dataEvents: () => callArguments(connection.sendEvent)
          .filter(call => call[1] === 'data')
          .map(call => ({ frames: call[2].packets.length as number, endOfStream: call[2].endOfStream as boolean })),
      }
    }

    it('should hand the options given to the controller to the producer of a session, untouched', () => {
      interface ProducerOptions { device: string }
      const received: (ProducerOptions | undefined)[] = []
      class Producer implements SiriAudioStreamProducer {
        constructor(_frameHandler: FrameHandler, _errorHandler: ErrorHandler, options?: ProducerOptions) {
          received.push(options)
        }

        startAudioProduction = mock.fn()
        stopAudioProduction = mock.fn()
      }

      const options: ProducerOptions = { device: 'microphone' }
      // the type of the options is taken from the producer, and a controller with typed options is still a RemoteController
      const controller: RemoteController = new RemoteController(Producer, options)
      const connection = Object.assign(new EventEmitter(), {
        sendRequest: mock.fn(),
        sendEvent: mock.fn(),
      })

      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.createAudioSession(connection, configuration)

      assert.equal(received.length, 1)
      assert.equal(received[0], options)
    })

    it('should close the session when the stream is opened without a numeric stream id', () => {
      const { session, produce, open, stopAudioProduction, dataEvents } = createSession()
      const closed = mock.fn()
      session.on('close', closed)

      produce(3)
      open({ streamId: 'one' })

      assert.equal(stopAudioProduction.mock.callCount(), 1)
      assert.equal(closed.mock.callCount(), 1)
      assert.equal(session.streamId, undefined)
      assert.deepEqual(dataEvents(), []) // nothing is sent for a stream without an id
    })

    it('should send every queued frame when the stream ends, with endOfStream on the last packet only', () => {
      const { session, produce, open, dataEvents } = createSession()

      produce(12) // while the stream is still being opened
      open()
      assert.deepEqual(dataEvents(), [
        { frames: 5, endOfStream: false },
        { frames: 5, endOfStream: false },
      ])

      produce(9)
      session.stop()

      assert.deepEqual(dataEvents(), [
        { frames: 5, endOfStream: false },
        { frames: 5, endOfStream: false },
        { frames: 5, endOfStream: false },
        { frames: 5, endOfStream: false },
        { frames: 1, endOfStream: true },
      ])
    })

    it('should not take a message without a stream id for a session which is still starting', () => {
      const { session, open } = createSession()
      const closed = mock.fn()
      session.on('close', closed)
      const controller = createController()
      // @ts-expect-error: private access
      controller.activeAudioSession = session

      // @ts-expect-error: private access
      assert.doesNotThrow(() => controller.handleDataSendAckEvent({ endOfStream: true }))
      // @ts-expect-error: private access
      controller.handleDataSendCloseEvent({ reason: 0 })
      assert.equal(closed.mock.callCount(), 0)

      // an acknowledgment which does not report the end of the stream is ignored as well
      open()
      // @ts-expect-error: private access
      assert.doesNotThrow(() => controller.handleDataSendAckEvent({ streamId: 1, endOfStream: false }))
      assert.equal(closed.mock.callCount(), 0)

      // @ts-expect-error: private access
      controller.handleDataSendAckEvent({ streamId: 1, endOfStream: true })
      assert.equal(closed.mock.callCount(), 1)
    })

    it('should stop sending and stay closed after a packet could not be sent', () => {
      const { session, connection, stopAudioProduction, produce, open } = createSession()
      const closed = mock.fn()
      session.on('close', closed)
      connection.sendEvent.mock.mockImplementation(() => {
        throw new Error('could not encode the message')
      })

      produce(24) // while the stream is still being opened
      open()

      assert.equal(connection.sendEvent.mock.callCount(), 1)
      assert.equal(stopAudioProduction.mock.callCount(), 1)
      assert.equal(closed.mock.callCount(), 1)
      assert.equal(session.isClosing(), true)
    })

    it('should stay closed when the last packet could not be sent on stop', () => {
      const { session, connection, stopAudioProduction, produce, open } = createSession()
      open()
      produce(2)
      connection.sendEvent.mock.mockImplementation(() => {
        throw new Error('could not encode the message')
      })

      session.stop()

      assert.equal(stopAudioProduction.mock.callCount(), 1)
      assert.equal(session.state, 3) // SiriAudioSessionState.CLOSED, and not back to CLOSING
    })

    it('should stop the audio producer when the controller refuses the stream', async () => {
      const startAudioProduction = mock.fn()
      const stopAudioProduction = mock.fn()
      class Producer {
        startAudioProduction = startAudioProduction
        stopAudioProduction = stopAudioProduction
      }

      const connection = Object.assign(new EventEmitter(), {
        // the controller answers the dataSend open request with a non-zero status
        sendRequest: mock.fn((_protocol, _topic, _message, callback) => setTimeout(callback, 0, undefined, 1, {})),
        sendEvent: mock.fn(),
      })
      const configuration = {
        codecType: 3,
        parameters: {
          channels: 1,
          bitrate: 0,
          samplerate: 1,
        },
      }

      // @ts-expect-error: the connection is a minimal fake
      const session = new SiriAudioSession(connection, configuration, Producer)
      const closed = new Promise<void>(resolve => session.on('close', resolve))
      session.start()
      await closed

      assert.equal(startAudioProduction.mock.callCount(), 1)
      assert.equal(stopAudioProduction.mock.callCount(), 1)
    })

    it('keeps the handler on a connection its target left while a Siri session runs there, and takes it off at the session\'s close', async () => {
      class Producer implements SiriAudioStreamProducer {
        startAudioProduction = mock.fn()
        stopAudioProduction = mock.fn()
      }

      let answerOpen: (error?: Error, status?: number, message?: Record<string, unknown>) => void = () => undefined
      // A data stream connection a Siri session runs on, its events on an emitter, its open answered by the row.
      const sessionConnection = () => Object.assign(new EventEmitter(), {
        addProtocolHandler: mock.fn(() => true),
        removeProtocolHandler: mock.fn(),
        sendEvent: mock.fn(),
        sendRequest: mock.fn((_protocol, _topic, _message, callback) => answerOpen = callback),
      })
      const controller = new RemoteController(Producer)
      const first = sessionConnection()
      const second = sessionConnection()

      controller.constructServices()
      controller.configureServices()
      await writeTargetControl(controller, Operation.ADD, targetTLV(1, 'Living Room', [
        buttonTLV(101, 1),
      ]))
      // @ts-expect-error: private access
      await controller.targetControlService!.getCharacteristic(Characteristic.Active).handleSetRequest(1, buildEmitterConnection())
      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleTargetControlWhoAmI(first, { identifier: 1 })
      // @ts-expect-error: private access
      controller.handleSiriAudioStart()
      answerOpen(undefined, 0, { streamId: 1 })
      // @ts-expect-error: private access
      controller.handleSiriAudioStop()

      // @ts-expect-error: private access
      const session: SiriAudioSession = controller.activeAudioSession

      // @ts-expect-error: private access, and the connection is a minimal fake
      controller.handleTargetControlWhoAmI(second, { identifier: 1 })

      assert.deepEqual([
        session.isClosing(),
        callArguments(first.removeProtocolHandler),
      ], [true, []])

      controller.eventHandler![Topics.ACK]({ endOfStream: true, streamId: 1 })

      assert.equal(session.state, 3) // SiriAudioSessionState.CLOSED
      assert.deepEqual(callArguments(first.removeProtocolHandler), [
        [Protocols.DATA_SEND, controller],
      ])
    })
  })

  describe('a change listener that throws under the remote\'s own update', () => {
    it('reports an Active listener\'s throw at the active connection\'s close as its warning, and tells that the remote went inactive', async () => {
      const controller = createController()
      const connection = buildEmitterConnection()
      // @ts-expect-error: private access
      const active = controller.targetControlService!.getCharacteristic(Characteristic.Active)
      const changes: boolean[] = []
      const warnings: string[] = []

      await writeTargetControl(controller, Operation.ADD, targetTLV(1, 'Living Room', [
        buttonTLV(101, 1),
      ]))
      await active.handleSetRequest(1, connection)
      active.on(CharacteristicEventTypes.CHANGE, () => {
        throw new Error('The listener failed.')
      })
      active.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (_type, message) => warnings.push(message))
      controller.on(RemoteControllerEvents.ACTIVE_CHANGE, value => changes.push(value))

      assert.doesNotThrow(() => connection.emit(HAPConnectionEvent.CLOSED))
      await nextTick()

      assert.deepEqual(warnings, ['Unhandled error thrown inside change listener for characteristic: The listener failed.'])
      assert.deepEqual(changes, [false])
    })
  })
})
