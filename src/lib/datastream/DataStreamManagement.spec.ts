import type { SetupWrite } from '../../test-utils/dataStreamClient.js'

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { DataStreamClient, FAKE_SERVER_PORT, setupAnswer, setupWrite, verifiedConnection } from '../../test-utils/dataStreamClient.js'
import { hubWrite, unreadableWriteSentence } from '../../test-utils/hubWrite.js'
import { Accessory } from '../Accessory.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { HAPStatus } from '../HAPServer.js'
import * as tlv from '../util/tlv.js'
import * as uuid from '../util/uuid.js'
import { DataStreamManagement } from './DataStreamManagement.js'

function setupCharacteristic(management: DataStreamManagement): Characteristic {
  return management.getService().getCharacteristic(Characteristic.SetupDataStreamTransport)
}

// A management whose service an accessory of its own serves, which a row writes through as a hub does.
function servedManagement(): { accessory: Accessory, management: DataStreamManagement } {
  const management = new DataStreamManagement()
  const accessory = new Accessory('Data Stream Accessory', uuid.generate('data stream management spec'))

  accessory.addService(management.getService())

  return { accessory, management }
}

describe('DataStreamManagement', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('answers a Setup Data Stream Transport write with its status, port and salt, and a read with the same without the salt', async () => {
    const management = new DataStreamManagement()
    const client = await DataStreamClient.connect(management)

    expect(client.setup.status).toBe(0)
    expect(client.setup.port).toBe(FAKE_SERVER_PORT)
    expect(client.setup.salt).toHaveLength(32)
    expect(setupAnswer(await setupCharacteristic(management).handleGetRequest() as string)).toEqual({
      port: FAKE_SERVER_PORT,
      salt: undefined,
      status: 0,
    })
  })

  it.each<[string, Partial<SetupWrite>]>([
    [
      'a transport other than the data stream',
      { transport: 1 },
    ],
    [
      'a salt of other than 32 bytes',
      {
        salt: crypto.randomBytes(31),
      },
    ],
    [
      'a command other than start',
      { command: 1 },
    ],
  ])('refuses a write of %s as an invalid value', async (_name, overrides) => {
    const management = new DataStreamManagement()
    const value = setupWrite({
      salt: crypto.randomBytes(32),
      ...overrides,
    })

    await expect(setupCharacteristic(management).handleSetRequest(value, verifiedConnection())).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
  })

  it('refuses a write whose TLV is cut short as an invalid value, with no characteristic warning and no session prepared', async () => {
    const { accessory, management } = servedManagement()
    const characteristic = setupCharacteristic(management)
    const warning = vi.fn()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

    // A type and a declared length, and no value after them.
    expect(await hubWrite(accessory, characteristic, Buffer.from([0x01, 0x05, 0x00]).toString('base64'))).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
    expect(warning).not.toHaveBeenCalled()
    expect(warn.mock.calls).toEqual([
      [
        unreadableWriteSentence(accessory.displayName, characteristic.displayName),
      ],
    ])
    // @ts-expect-error: private access
    expect(management.dataStreamServer.preparedSessions).toHaveLength(0)
  })

  it('refuses a write that comes from no HAP connection as an invalid value', async () => {
    const management = new DataStreamManagement()

    await expect(setupCharacteristic(management).handleSetRequest(setupWrite({
      salt: crypto.randomBytes(32),
    }))).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
  })

  it('removes its read handler and write listeners and forgets its answer at destroy, and a second destroy throws nothing', async () => {
    const management = new DataStreamManagement()

    await DataStreamClient.connect(management)
    management.destroy()

    const characteristic = setupCharacteristic(management)

    // @ts-expect-error: private access
    expect(characteristic.getHandler).toBeUndefined()
    expect(characteristic.listenerCount(CharacteristicEventTypes.SET)).toBe(0)
    // @ts-expect-error: private access
    expect(management.lastSetupDataStreamTransportResponse).toBe('')
    expect(() => management.destroy()).not.toThrow()
  })

  it('answers a write a destroyed data stream server refuses as a communication failure', async () => {
    const management = new DataStreamManagement()

    // @ts-expect-error: private access
    management.dataStreamServer.destroy()

    await expect(setupCharacteristic(management).handleSetRequest(setupWrite({
      salt: crypto.randomBytes(32),
    }), verifiedConnection()))
      .rejects
      .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  })

  it('should reject a setup write which is not a string as an invalid value', () => {
    const management = new DataStreamManagement()
    const callback = vi.fn()

    // @ts-expect-error: private access
    management.handleSetupDataStreamTransportWrite(5, callback, {})

    expect(callback).toHaveBeenCalledExactlyOnceWith(HAPStatus.INVALID_VALUE_IN_REQUEST)
    // @ts-expect-error: private access
    expect(management.dataStreamServer.preparedSessions).toHaveLength(0)

    management.destroy()
  })

  it.each<[string, string, Buffer, number]>([
    [
      'without a session command',
      'one warning',
      tlv.encode(0x02, 0x00, 0x03, Buffer.alloc(32)),
      1,
    ],
    [
      'without a transport type',
      'one warning',
      tlv.encode(0x01, 0x00, 0x03, Buffer.alloc(32)),
      1,
    ],
    [
      'without a controller key salt',
      'one warning',
      tlv.encode(0x01, 0x00, 0x02, 0x00),
      1,
    ],
    [
      'with a salt a byte short',
      'one warning',
      tlv.encode(0x01, 0x00, 0x02, 0x00, 0x03, Buffer.alloc(31)),
      1,
    ],
    [
      'with a salt a byte long',
      'one warning',
      tlv.encode(0x01, 0x00, 0x02, 0x00, 0x03, Buffer.alloc(33)),
      1,
    ],
    [
      'naming a transport other than the data stream',
      'no warning',
      tlv.encode(0x01, 0x00, 0x02, 0x01, 0x03, Buffer.alloc(32)),
      0,
    ],
    [
      'naming a command other than start without a salt',
      'no warning',
      tlv.encode(0x01, 0x01, 0x02, 0x00),
      0,
    ],
  ])('should answer a hub\'s setup write %s as an invalid value, with %s and no session prepared', async (_title, _warned, write, warnings) => {
    const { accessory, management } = servedManagement()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    expect(await hubWrite(accessory, setupCharacteristic(management), write.toString('base64'))).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
    expect(warn).toHaveBeenCalledTimes(warnings)
    // @ts-expect-error: private access
    expect(management.dataStreamServer.preparedSessions).toHaveLength(0)

    management.destroy()
  })
})
