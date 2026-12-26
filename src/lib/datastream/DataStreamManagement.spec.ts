import type { SetupWrite } from '../../test-utils/dataStreamClient.js'

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import net from 'node:net'
import { afterEach, describe, it } from 'node:test'

import { expect, vi } from 'vitest'

import { DataStreamClient, FAKE_SERVER_PORT, FakeServer, setupAnswer, setupWrite, verifiedConnection } from '../../test-utils/dataStreamClient.js'
import { hubWrite, unreadableWriteSentence } from '../../test-utils/hubWrite.js'
import { Accessory } from '../Accessory.js'
import { Characteristic, CharacteristicEventTypes, Formats, Perms } from '../Characteristic.js'
import { HAPStatus } from '../HAPServer.js'
import { HAPConnectionEvent } from '../util/eventedhttp.js'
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

  it('answers a write with its status, port and salt, and that answer to its writer\'s read alone, never to another reader, the value or the cache', async () => {
    const management = new DataStreamManagement()
    const client = await DataStreamClient.connect(management)
    const characteristic = setupCharacteristic(management)

    expect(client.setup.status).toBe(0)
    expect(client.setup.port).toBe(FAKE_SERVER_PORT)
    expect(client.setup.salt).toHaveLength(32)
    expect(setupAnswer(await characteristic.handleGetRequest(client.hapConnection) as string)).toEqual(client.setup)
    expect(await characteristic.handleGetRequest(verifiedConnection())).toBe('')
    expect(await characteristic.handleGetRequest()).toBe('')
    expect(characteristic.value).toBe('')
    expect(Characteristic.serialize(characteristic).value).toBeNull()
    expect(characteristic.props.transient).toBe(true)
    expect(characteristic.props.sensitive).toBeUndefined()
  })

  it('reads its Supported Data Stream Transport Configuration as its one transport, HomeKit Data Stream over TCP', () => {
    const management = new DataStreamManagement()

    // One Transfer Transport Configuration holding one Transport Type, 0, which is HomeKit Data Stream over TCP.
    expect(management.getService().getCharacteristic(Characteristic.SupportedDataStreamTransportConfiguration).value).toBe('AQMBAQA=')
  })

  for (const [what, overrides] of [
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
  ] as [string, Partial<SetupWrite>][]) {
    it(`refuses a write of ${what} as an invalid value`, async () => {
      const management = new DataStreamManagement()
      const value = setupWrite({
        salt: crypto.randomBytes(32),
        ...overrides,
      })

      await expect(setupCharacteristic(management).handleSetRequest(value, verifiedConnection())).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
    })
  }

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
    it(`refuses a write in base64 ${how} as an invalid value, with one warning and no session prepared`, async () => {
      const { accessory, management } = servedManagement()
      const characteristic = setupCharacteristic(management)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const value = setupWrite({
        salt: crypto.randomBytes(32),
      })

      expect(await hubWrite(accessory, characteristic, rewritten(value))).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect(warn.mock.calls).toEqual([
        [
          unreadableWriteSentence(accessory.displayName, characteristic.displayName),
        ],
      ])
      // @ts-expect-error: private access
      expect(management.dataStreamServer.preparedSessions).toHaveLength(0)

      management.destroy()
    })
  }

  it('refuses a write that comes from no HAP connection as an invalid value', async () => {
    const management = new DataStreamManagement()

    await expect(setupCharacteristic(management).handleSetRequest(setupWrite({
      salt: crypto.randomBytes(32),
    }))).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
  })

  it('leaves no read handler, no write listener and no answer at destroy, its writer\'s connection as it found it, and a second destroy throws nothing', async () => {
    const management = new DataStreamManagement()
    const connection = verifiedConnection()
    // What the connection holds before its session, and holds again once the session is dropped and its answer released.
    const listeners = connection.listenerCount(HAPConnectionEvent.CLOSED)
    const maxListeners = connection.getMaxListeners()
    const client = await DataStreamClient.connect(management, connection)
    const characteristic = setupCharacteristic(management)

    management.destroy()
    // The controller closes its side of the session the destroy half-closed, which drops the session and the listener it keeps on the connection.
    client.closeSocket()

    // @ts-expect-error: private access
    expect(characteristic.getHandler).toBeUndefined()
    expect(characteristic.listenerCount(CharacteristicEventTypes.SET)).toBe(0)
    expect(await characteristic.handleGetRequest(connection)).toBe('')
    expect(connection.listenerCount(HAPConnectionEvent.CLOSED)).toBe(listeners)
    expect(connection.getMaxListeners()).toBe(maxListeners)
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

  it('refuses a write still waiting for the TCP server at destroy as a communication failure, leaving its writer nothing to read', async () => {
    vi.spyOn(net, 'createServer').mockImplementation(() => new FakeServer() as unknown as net.Server)

    const management = new DataStreamManagement()
    const connection = verifiedConnection()
    const characteristic = setupCharacteristic(management)
    const writing = characteristic.handleSetRequest(setupWrite({
      salt: crypto.randomBytes(32),
    }), connection)

    // The fake server never reports listening, which leaves the write waiting for its port.
    // @ts-expect-error: private access
    expect(management.dataStreamServer.pendingBinds).toHaveLength(1)

    management.destroy()

    await expect(writing).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(await characteristic.handleGetRequest(connection)).toBe('')
  })

  it('comes back transient with an empty value from a cache entry saved before it was transient, its value a write\'s answer with its salt', () => {
    const answer = Buffer.concat([
      tlv.encode(0x01, 0x00),
      tlv.encode(0x02, tlv.encode(0x01, tlv.writeUInt16(FAKE_SERVER_PORT))),
      tlv.encode(0x03, crypto.randomBytes(32)),
    ]).toString('base64')
    const restored = Characteristic.deserialize({
      displayName: 'Setup Data Stream Transport',
      UUID: Characteristic.SetupDataStreamTransport.UUID,
      eventOnlyCharacteristic: false,
      constructorName: 'SetupDataStreamTransport',
      value: answer,
      props: {
        format: Formats.TLV8,
        perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
      },
    })

    expect(restored.props.transient).toBe(true)
    expect(restored.value).toBe('')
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

  for (const [how, warned, write, warnings] of [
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
  ] as [string, string, Buffer, number][]) {
    it(`should answer a hub's setup write ${how} as an invalid value, with ${warned} and no session prepared`, async () => {
      const { accessory, management } = servedManagement()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      expect(await hubWrite(accessory, setupCharacteristic(management), write.toString('base64'))).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect(warn).toHaveBeenCalledTimes(warnings)
      // @ts-expect-error: private access
      expect(management.dataStreamServer.preparedSessions).toHaveLength(0)

      management.destroy()
    })
  }
})
