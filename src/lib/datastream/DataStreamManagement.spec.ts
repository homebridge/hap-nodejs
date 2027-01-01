import type { SetupWrite } from '../../test-utils/dataStreamClient.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import net from 'node:net'
import { afterEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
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
    mock.reset()
  })

  it('answers a write with its status, port and salt, and that answer to its writer\'s read alone, never to another reader, the value or the cache', async () => {
    const management = new DataStreamManagement()
    const client = await DataStreamClient.connect(management)
    const characteristic = setupCharacteristic(management)

    assert.equal(client.setup.status, 0)
    assert.equal(client.setup.port, FAKE_SERVER_PORT)
    assert.equal(client.setup.salt?.length, 32)
    assert.deepEqual(setupAnswer(await characteristic.handleGetRequest(client.hapConnection) as string), client.setup)
    assert.equal(await characteristic.handleGetRequest(verifiedConnection()), '')
    assert.equal(await characteristic.handleGetRequest(), '')
    assert.equal(characteristic.value, '')
    assert.equal(Characteristic.serialize(characteristic).value, null)
    assert.equal(characteristic.props.transient, true)
    assert.equal(characteristic.props.sensitive, undefined)
  })

  it('reads its Supported Data Stream Transport Configuration as its one transport, HomeKit Data Stream over TCP', () => {
    const management = new DataStreamManagement()

    // One Transfer Transport Configuration holding one Transport Type, 0, which is HomeKit Data Stream over TCP.
    assert.equal(management.getService().getCharacteristic(Characteristic.SupportedDataStreamTransportConfiguration).value, 'AQMBAQA=')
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

      await assert.rejects(
        setupCharacteristic(management).handleSetRequest(value, verifiedConnection()),
        (reason: unknown) => reason === HAPStatus.INVALID_VALUE_IN_REQUEST,
      )
    })
  }

  it('refuses a write whose TLV is cut short as an invalid value, with no characteristic warning and no session prepared', async () => {
    const { accessory, management } = servedManagement()
    const characteristic = setupCharacteristic(management)
    const warning = mock.fn()
    const warn = mock.method(console, 'warn', () => undefined)

    characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warning)

    // A type and a declared length, and no value after them.
    assert.equal(await hubWrite(accessory, characteristic, Buffer.from([0x01, 0x05, 0x00]).toString('base64')), HAPStatus.INVALID_VALUE_IN_REQUEST)
    assert.equal(warning.mock.callCount(), 0)
    assert.deepEqual(callArguments(warn), [
      [
        unreadableWriteSentence(accessory.displayName, characteristic.displayName),
      ],
    ])
    // @ts-expect-error: private access
    assert.equal(management.dataStreamServer.preparedSessions.length, 0)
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
      const warn = mock.method(console, 'warn', () => undefined)
      const value = setupWrite({
        salt: crypto.randomBytes(32),
      })

      assert.equal(await hubWrite(accessory, characteristic, rewritten(value)), HAPStatus.INVALID_VALUE_IN_REQUEST)
      assert.deepEqual(callArguments(warn), [
        [
          unreadableWriteSentence(accessory.displayName, characteristic.displayName),
        ],
      ])
      // @ts-expect-error: private access
      assert.equal(management.dataStreamServer.preparedSessions.length, 0)

      management.destroy()
    })
  }

  it('refuses a write that comes from no HAP connection as an invalid value', async () => {
    const management = new DataStreamManagement()

    await assert.rejects(setupCharacteristic(management).handleSetRequest(setupWrite({
      salt: crypto.randomBytes(32),
    })), (reason: unknown) => reason === HAPStatus.INVALID_VALUE_IN_REQUEST)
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
    assert.equal(characteristic.getHandler, undefined)
    assert.equal(characteristic.listenerCount(CharacteristicEventTypes.SET), 0)
    assert.equal(await characteristic.handleGetRequest(connection), '')
    assert.equal(connection.listenerCount(HAPConnectionEvent.CLOSED), listeners)
    assert.equal(connection.getMaxListeners(), maxListeners)
    assert.doesNotThrow(() => management.destroy())
  })

  it('answers a write a destroyed data stream server refuses as a communication failure', async () => {
    const management = new DataStreamManagement()

    // @ts-expect-error: private access
    management.dataStreamServer.destroy()

    await assert.rejects(setupCharacteristic(management).handleSetRequest(setupWrite({
      salt: crypto.randomBytes(32),
    }), verifiedConnection()), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  })

  it('refuses a write still waiting for the TCP server at destroy as a communication failure, leaving its writer nothing to read', async () => {
    mock.method(net, 'createServer', () => new FakeServer() as unknown as net.Server)

    const management = new DataStreamManagement()
    const connection = verifiedConnection()
    const characteristic = setupCharacteristic(management)
    const writing = characteristic.handleSetRequest(setupWrite({
      salt: crypto.randomBytes(32),
    }), connection)

    // The fake server never reports listening, which leaves the write waiting for its port.
    // @ts-expect-error: private access
    assert.equal(management.dataStreamServer.pendingBinds.length, 1)

    management.destroy()

    await assert.rejects(writing, (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    assert.equal(await characteristic.handleGetRequest(connection), '')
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

    assert.equal(restored.props.transient, true)
    assert.equal(restored.value, '')
  })

  it('should reject a setup write which is not a string as an invalid value', () => {
    const management = new DataStreamManagement()
    const callback = mock.fn()

    // @ts-expect-error: private access
    management.handleSetupDataStreamTransportWrite(5, callback, {})

    assert.deepEqual(callArguments(callback), [
      [HAPStatus.INVALID_VALUE_IN_REQUEST],
    ])
    // @ts-expect-error: private access
    assert.equal(management.dataStreamServer.preparedSessions.length, 0)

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
      const warn = mock.method(console, 'warn', () => undefined)

      assert.equal(await hubWrite(accessory, setupCharacteristic(management), write.toString('base64')), HAPStatus.INVALID_VALUE_IN_REQUEST)
      assert.equal(warn.mock.callCount(), warnings)
      // @ts-expect-error: private access
      assert.equal(management.dataStreamServer.preparedSessions.length, 0)

      management.destroy()
    })
  }
})
