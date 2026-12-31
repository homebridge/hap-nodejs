import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
import { fakeTime } from '../../test-utils/clock/fakeTime.js'
import { hubWrite, unreadableWriteSentence } from '../../test-utils/hubWrite.js'
import { withEmptyEntry } from '../../test-utils/tlvFixtures.js'
import { Accessory } from '../Accessory.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { HAPStatus } from '../HAPServer.js'
import { Service } from '../Service.js'
import * as tlv from '../util/tlv.js'
import * as uuid from '../util/uuid.js'
import { AccessControlEvent, AccessControlManagement, AccessLevel } from './AccessControlManagement.js'

function passwordSetting(password: string | undefined, required: boolean): string {
  const requiredTLV = tlv.encode(0x02, required ? 1 : 0)
  return (password === undefined
    ? requiredTLV
    : Buffer.concat([
        tlv.encode(0x01, password),
        requiredTLV,
      ])).toString('base64')
}

async function writeAccessLevel(management: AccessControlManagement, level: AccessLevel): Promise<void> {
  await management.getService().getCharacteristic(Characteristic.AccessControlLevel).handleSetRequest(level)
}

async function writePasswordSetting(management: AccessControlManagement, password: string | undefined, required: boolean): Promise<void> {
  await management.getService().getCharacteristic(Characteristic.PasswordSetting).handleSetRequest(passwordSetting(password, required))
}

describe('AccessControlManagement', () => {
  beforeEach(() => {
    fakeTime.install()
  })

  afterEach(() => {
    fakeTime.uninstall()
  })

  describe('the service', () => {
    it('should create its own service without the password characteristic', () => {
      const management = new AccessControlManagement()

      const service = management.getService()
      assert.ok(service instanceof Service.AccessControl)
      assert.equal(service.getCharacteristic(Characteristic.AccessControlLevel).value, 0)
      assert.equal(service.testCharacteristic(Characteristic.PasswordSetting), false)
      assert.equal(management.getAccessLevel(), AccessLevel.ANYONE)
      assert.equal(management.getPassword(), undefined)
    })

    it('should add the password characteristic when asked for it', () => {
      const management = new AccessControlManagement(true)

      const service = management.getService()
      assert.equal(service.testCharacteristic(Characteristic.PasswordSetting), true)
      assert.equal(service.getCharacteristic(Characteristic.PasswordSetting).value, '')
    })

    it('should use the service which was handed to it', async () => {
      const service = new Service.AccessControl()
      const management = new AccessControlManagement(false, service)

      assert.equal(management.getService(), service)
      await writeAccessLevel(management, AccessLevel.HOME_MEMBERS_ONLY)
      assert.equal(management.getAccessLevel(), AccessLevel.HOME_MEMBERS_ONLY)
    })
  })

  describe('the access level', () => {
    it('should store a written level at once and report it after the write was answered', async () => {
      const management = new AccessControlManagement()
      const listener = mock.fn()
      management.on(AccessControlEvent.ACCESS_LEVEL_UPDATED, listener)

      await writeAccessLevel(management, AccessLevel.HOME_MEMBERS_ONLY)

      assert.equal(management.getAccessLevel(), AccessLevel.HOME_MEMBERS_ONLY)
      assert.equal(listener.mock.callCount(), 0)

      fakeTime.runAll()
      assert.deepEqual(callArguments(listener), [
        [AccessLevel.HOME_MEMBERS_ONLY],
      ])
    })

    it('should report every level in the order it was written when two writes arrive before the first event', async () => {
      const management = new AccessControlManagement()
      const listener = mock.fn()
      management.on(AccessControlEvent.ACCESS_LEVEL_UPDATED, listener)

      await writeAccessLevel(management, AccessLevel.HOME_MEMBERS_ONLY)
      await writeAccessLevel(management, AccessLevel.ANYONE)
      fakeTime.runAll()

      assert.deepEqual(callArguments(listener), [
        [AccessLevel.HOME_MEMBERS_ONLY],
        [AccessLevel.ANYONE],
      ])
      assert.equal(management.getAccessLevel(), AccessLevel.ANYONE)
    })

    it('should not keep the process alive with the timer of the event', async () => {
      const management = new AccessControlManagement()
      const setTimeoutSpy = mock.method(globalThis, 'setTimeout')
      try {
        await writeAccessLevel(management, AccessLevel.HOME_MEMBERS_ONLY)

        assert.equal(setTimeoutSpy.mock.callCount(), 1)
        assert.equal(setTimeoutSpy.mock.calls[0].result!.hasRef(), false)
      } finally {
        setTimeoutSpy.mock.restore()
      }
    })
  })

  describe('the password setting', () => {
    it('should answer a password setting write cut short as an invalid value, with no characteristic warning, the setting as it stood, nothing told and '
      + 'one warning', async () => {
      const management = new AccessControlManagement(true)
      const accessory = new Accessory('Television', uuid.generate('access control spec'))
      const characteristic = management.getService().getCharacteristic(Characteristic.PasswordSetting)
      const listener = mock.fn()
      const warning = mock.fn()
      const warn = mock.method(console, 'warn', () => undefined)

      accessory.addService(management.getService())
      management.on(AccessControlEvent.PASSWORD_SETTING_UPDATED, listener)
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

      try {
        await writePasswordSetting(management, 'secret', true)
        fakeTime.runAll()
        listener.mock.resetCalls()

        assert.equal(
          await hubWrite(accessory, characteristic, Buffer.from(passwordSetting('changed', false), 'base64').subarray(0, -1).toString('base64')),
          HAPStatus.INVALID_VALUE_IN_REQUEST,
        )
        fakeTime.runAll()
        assert.deepEqual([
          management.getPassword(),
          callArguments(listener),
          callArguments(warning),
          callArguments(warn),
        ], [
          'secret',
          [],
          [],
          [
            [
              unreadableWriteSentence('Television', characteristic.displayName),
            ],
          ],
        ])
      } finally {
        warn.mock.restore()
      }
    })

    it('should answer a password setting write whose Password Required entry is empty as an invalid value, with the password and the flag as they stood, '
      + 'nothing told and one warning', async () => {
      const management = new AccessControlManagement(true)
      const accessory = new Accessory('Television', uuid.generate('access control spec empty entry'))
      const characteristic = management.getService().getCharacteristic(Characteristic.PasswordSetting)
      const listener = mock.fn()
      const warn = mock.method(console, 'warn', () => undefined)

      accessory.addService(management.getService())
      management.on(AccessControlEvent.PASSWORD_SETTING_UPDATED, listener)

      try {
        await writePasswordSetting(management, 'secret', true)
        fakeTime.runAll()
        listener.mock.resetCalls()

        assert.equal(
          await hubWrite(accessory, characteristic, withEmptyEntry(Buffer.from(passwordSetting('changed', true), 'base64'), [0x02]).toString('base64')),
          HAPStatus.INVALID_VALUE_IN_REQUEST,
        )
        fakeTime.runAll()
        assert.deepEqual([
          management.getPassword(),
          callArguments(listener),
          callArguments(warn),
        ], [
          'secret',
          [],
          [
            [
              unreadableWriteSentence('Television', characteristic.displayName),
            ],
          ],
        ])
      } finally {
        warn.mock.restore()
      }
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
    ] satisfies [string, (value: string) => string][]) {
      it(`should answer a password setting write in base64 ${how} as an invalid value, with the setting as it stood, nothing told and one warning`, async () => {
        const management = new AccessControlManagement(true)
        const accessory = new Accessory('Television', uuid.generate('access control spec canonical base64'))
        const characteristic = management.getService().getCharacteristic(Characteristic.PasswordSetting)
        const listener = mock.fn()
        const warn = mock.method(console, 'warn', () => undefined)

        accessory.addService(management.getService())

        try {
          await writePasswordSetting(management, 'secret', true)
          fakeTime.runAll()
          management.on(AccessControlEvent.PASSWORD_SETTING_UPDATED, listener)

          assert.equal(await hubWrite(accessory, characteristic, rewritten(passwordSetting('change', true))), HAPStatus.INVALID_VALUE_IN_REQUEST)
          fakeTime.runAll()
          assert.deepEqual([
            management.getPassword(),
            characteristic.value,
            callArguments(listener),
            callArguments(warn),
          ], [
            'secret',
            passwordSetting('secret', true),
            [],
            [
              [
                unreadableWriteSentence('Television', characteristic.displayName),
              ],
            ],
          ])
        } finally {
          warn.mock.restore()
        }
      })
    }

    it('should store a required password and report it after the write was answered', async () => {
      const management = new AccessControlManagement(true)
      const listener = mock.fn()
      management.on(AccessControlEvent.PASSWORD_SETTING_UPDATED, listener)

      await writePasswordSetting(management, 'secret', true)

      assert.equal(management.getPassword(), 'secret')
      assert.equal(listener.mock.callCount(), 0)

      fakeTime.runAll()
      assert.deepEqual(callArguments(listener), [
        ['secret', true],
      ])
    })

    it('should not return a password which is not required, but still report it', async () => {
      const management = new AccessControlManagement(true)
      const listener = mock.fn()
      management.on(AccessControlEvent.PASSWORD_SETTING_UPDATED, listener)

      await writePasswordSetting(management, 'secret', false)
      fakeTime.runAll()

      assert.equal(management.getPassword(), undefined)
      assert.deepEqual(callArguments(listener), [
        ['secret', false],
      ])
    })

    it('should forget the password when a write holds none', async () => {
      const management = new AccessControlManagement(true)
      const listener = mock.fn()
      await writePasswordSetting(management, 'secret', true)
      fakeTime.runAll()
      management.on(AccessControlEvent.PASSWORD_SETTING_UPDATED, listener)

      await writePasswordSetting(management, undefined, false)
      fakeTime.runAll()

      assert.equal(management.getPassword(), undefined)
      assert.deepEqual(callArguments(listener), [
        [undefined, false],
      ])
    })

    it('should report every setting in the order it was written when two writes arrive before the first event', async () => {
      const management = new AccessControlManagement(true)
      const listener = mock.fn()
      management.on(AccessControlEvent.PASSWORD_SETTING_UPDATED, listener)

      await writePasswordSetting(management, 'first', true)
      await writePasswordSetting(management, undefined, false)
      fakeTime.runAll()

      assert.deepEqual(callArguments(listener), [
        ['first', true],
        [undefined, false],
      ])
      assert.equal(management.getPassword(), undefined)
    })

    it('should read a password with characters of more than one byte', async () => {
      const management = new AccessControlManagement(true)

      await writePasswordSetting(management, 'pässwörd', true)

      assert.equal(management.getPassword(), 'pässwörd')
    })
  })

  describe('destroy', () => {
    it('should remove the listeners and stop following writes', async () => {
      const management = new AccessControlManagement(true)
      const levelListener = mock.fn()
      const passwordListener = mock.fn()
      management.on(AccessControlEvent.ACCESS_LEVEL_UPDATED, levelListener)
      management.on(AccessControlEvent.PASSWORD_SETTING_UPDATED, passwordListener)

      management.destroy()
      await writeAccessLevel(management, AccessLevel.HOME_MEMBERS_ONLY)
      await writePasswordSetting(management, 'secret', true)
      fakeTime.runAll()

      assert.equal(management.getAccessLevel(), AccessLevel.ANYONE)
      assert.equal(management.getPassword(), undefined)
      assert.equal(levelListener.mock.callCount(), 0)
      assert.equal(passwordListener.mock.callCount(), 0)
    })

    it('should not fail for a service without the password characteristic', () => {
      const management = new AccessControlManagement()

      assert.doesNotThrow(() => management.destroy())
      assert.equal(management.getService().testCharacteristic(Characteristic.PasswordSetting), false)
    })
  })
})
