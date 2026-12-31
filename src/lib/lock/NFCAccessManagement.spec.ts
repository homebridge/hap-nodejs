import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
import { fakeTime } from '../../test-utils/clock/fakeTime.js'
import { buildEmitterConnection } from '../../test-utils/connectionFixtures.js'
import { Characteristic } from '../Characteristic.js'
import { Service } from '../Service.js'
import { HAPConnectionEvent } from '../util/eventedhttp.js'
import * as tlv from '../util/tlv.js'
import { encodeHardwareFinish, HomeKeyFinish, NFCAccessManagement, NFCAccessManagementEvent } from './NFCAccessManagement.js'

// The expected bytes for reader keys and device credential keys are the ones asserted by the tests of the plugin
// homebridge-fake-homekey, which gets a home key into Wallet with a real Home app.
const LIST = 1
const ADD = 2
const REMOVE = 3
const ISSUER_KEY_REQUEST = 2
const DEVICE_CREDENTIAL_KEY_REQUEST = 4
const READER_KEY_REQUEST = 6

function request(operation: Buffer | number, type: number, ...fields: [number, Buffer | number][]): string {
  return Buffer.concat([
    tlv.encode(0x01, operation),
    tlv.encode(type, fields.length > 0
      ? Buffer.concat(fields.map(([fieldType, value]) => tlv.encode(fieldType, value)))
      : Buffer.alloc(0)),
  ]).toString('base64')
}

async function write(management: NFCAccessManagement, value: string): Promise<string> {
  const response = await management.getService().getCharacteristic(Characteristic.NFCAccessControlPoint).handleSetRequest(value)
  return Buffer.from(response as string, 'base64').toString('hex')
}

const privateKey = randomBytes(32)
const publicKey = randomBytes(64)
const issuer = Buffer.from('12ab34cd56ef0815', 'hex')
const readerIdentifier = Buffer.from('a1b2c3d4e5f6a7b8', 'hex')
const keyIdentifier = NFCAccessManagement.keyIdentifier(privateKey).toString('hex')
const credentialIdentifier = createHash('sha1').update(Buffer.concat([
  Buffer.from([0x04]),
  publicKey,
])).digest().subarray(0, 6)

const addReaderKey = () => request(ADD, READER_KEY_REQUEST, [1, 2], [2, privateKey], [3, readerIdentifier])
function addDeviceCredentialKey(key = publicKey, state = 1) {
  return request(ADD, DEVICE_CREDENTIAL_KEY_REQUEST, [1, 2], [2, key], [3, issuer], [4, state])
}

describe('NFCAccessManagement', () => {
  beforeEach(() => {
    fakeTime.install()
  })

  afterEach(() => {
    fakeTime.uninstall()
  })

  describe('the service', () => {
    it('should create its own service and publish the supported configuration', () => {
      const service = new NFCAccessManagement().getService()

      assert.equal(service.UUID, Service.NFCAccess.UUID)
      const configuration = service.getCharacteristic(Characteristic.NFCAccessSupportedConfiguration).value as string
      assert.equal(Buffer.from(configuration, 'base64').toString('hex'), '010110020110')
      assert.equal(service.getCharacteristic(Characteristic.ConfigurationState).value, 0)
    })

    it('should use the given service', () => {
      const service = new Service.NFCAccess('Home Key')
      assert.equal(new NFCAccessManagement({ service }).getService(), service)
    })

    it('should encode the four card colours the Home app accepts, low byte first', () => {
      const hex = (finish: HomeKeyFinish) => Buffer.from(encodeHardwareFinish(finish), 'base64').toString('hex')

      assert.equal(hex(HomeKeyFinish.TAN), '0104ced5da00')
      assert.equal(hex(HomeKeyFinish.GOLD), '0104aad6ec00')
      assert.equal(hex(HomeKeyFinish.SILVER), '0104e3e3e300')
      assert.equal(hex(HomeKeyFinish.BLACK), '010400000000')
    })

    it('should stop answering after destroy', async () => {
      const management = new NFCAccessManagement()
      management.destroy()

      await management.getService().getCharacteristic(Characteristic.NFCAccessControlPoint).handleSetRequest(addReaderKey())
      assert.equal(management.getState().readerKey, undefined)
    })

    it('should keep the reader key from the value and the cache, after destroy too', async () => {
      const management = new NFCAccessManagement()
      const controlPoint = management.getService().getCharacteristic(Characteristic.NFCAccessControlPoint)
      const writer = buildEmitterConnection()
      const other = buildEmitterConnection()
      const holdsKey = (value: unknown) => typeof value === 'string' && Buffer.from(value, 'base64').includes(privateKey)

      const answer = await controlPoint.handleSetRequest(addReaderKey(), writer)
      assert.equal(await controlPoint.handleGetRequest(writer), answer)
      assert.equal(await controlPoint.handleGetRequest(other), '')

      // without a handler nothing answers the write, which carries the private key
      management.destroy()
      await controlPoint.handleSetRequest(addReaderKey(), writer)
      assert.equal(holdsKey(controlPoint.value), false)
      assert.equal(holdsKey(Characteristic.serialize(controlPoint).value), false)
      assert.partialDeepStrictEqual(controlPoint.props, { transient: true, sensitive: true })
    })

    it('should release the answer it holds for the controller which wrote when destroyed', async () => {
      const management = new NFCAccessManagement()
      const controlPoint = management.getService().getCharacteristic(Characteristic.NFCAccessControlPoint)
      const writer = buildEmitterConnection()

      const answer = await controlPoint.handleSetRequest(addReaderKey(), writer)
      assert.notEqual(answer, '')
      assert.equal(await controlPoint.handleGetRequest(writer), answer)
      assert.equal(writer.listenerCount(HAPConnectionEvent.CLOSED), 1)

      management.destroy()
      assert.equal(await controlPoint.handleGetRequest(writer), '')
      assert.equal(writer.listenerCount(HAPConnectionEvent.CLOSED), 0)
    })
  })

  describe('reader key', () => {
    it('should answer a list on a lock without a key with nothing', async () => {
      assert.equal(await write(new NFCAccessManagement(), request(LIST, READER_KEY_REQUEST)), '')
    })

    it('should store a key, refuse it a second time, list it and remove it', async () => {
      const management = new NFCAccessManagement()

      assert.equal(await write(management, addReaderKey()), '0703020100')
      assert.deepEqual(management.getState().readerKey, {
        identifier: keyIdentifier,
        privateKey: privateKey.toString('hex'),
        readerIdentifier: 'a1b2c3d4e5f6a7b8',
      })
      assert.equal(await write(management, addReaderKey()), '0703020102') // duplicate
      assert.equal(await write(management, request(LIST, READER_KEY_REQUEST)), `070a0108${keyIdentifier}`)

      const remove = request(REMOVE, READER_KEY_REQUEST, [
        4,
        Buffer.from(keyIdentifier, 'hex'),
      ])
      assert.equal(await write(management, remove), '0703020100')
      assert.equal(management.getState().readerKey, undefined)
      assert.equal(await write(management, remove), '0703020103') // does not exist
    })

    it('should refuse a key of the wrong type or length', async () => {
      const management = new NFCAccessManagement()

      assert.equal(await write(management, request(ADD, READER_KEY_REQUEST, [1, 1], [2, privateKey])), '0703020104')
      assert.equal(await write(management, request(ADD, READER_KEY_REQUEST, [1, 2], [
        2,
        privateKey.subarray(0, 16),
      ])), '0703020104')
      assert.equal(management.getState().readerKey, undefined)
    })

    it('should drop the device credential keys with the reader key', async () => {
      const management = new NFCAccessManagement()
      await write(management, addReaderKey())
      await write(management, addDeviceCredentialKey())

      await write(management, request(REMOVE, READER_KEY_REQUEST, [
        4,
        Buffer.from(keyIdentifier, 'hex'),
      ]))
      assert.deepEqual(management.getState().deviceCredentialKeys, [])
    })
  })

  describe('device credential key', () => {
    it('should store a key and answer with the issuer key identifier', async () => {
      const management = new NFCAccessManagement()

      assert.equal(await write(management, addDeviceCredentialKey()), `050d0208${issuer.toString('hex')}030100`)
      assert.deepEqual(management.getState().deviceCredentialKeys, [
        {
          identifier: credentialIdentifier.toString('hex'),
          publicKey: publicKey.toString('hex'),
          issuerKeyIdentifier: issuer.toString('hex'),
          active: true,
        },
      ])
      assert.equal(await write(management, addDeviceCredentialKey()), `050d0208${issuer.toString('hex')}030102`) // duplicate
    })

    it('should refuse a key when the lock is full, and a suspended key when the suspended ones are full', async () => {
      const full = new NFCAccessManagement({ maximumDeviceCredentialKeys: 1 })
      assert.equal((await write(full, addDeviceCredentialKey())).endsWith('030100'), true)
      assert.equal((await write(full, addDeviceCredentialKey(randomBytes(64)))).endsWith('030101'), true)

      const suspended = new NFCAccessManagement({ maximumSuspendedDeviceCredentialKeys: 1 })
      assert.equal((await write(suspended, addDeviceCredentialKey(randomBytes(64), 0))).endsWith('030100'), true)
      assert.equal((await write(suspended, addDeviceCredentialKey(randomBytes(64), 0))).endsWith('030101'), true)
      assert.equal((await write(suspended, addDeviceCredentialKey(randomBytes(64), 1))).endsWith('030100'), true)
      assert.deepEqual(suspended.getState().deviceCredentialKeys.map(key => key.active), [false, true])
    })

    it('should answer each of several keys in one write, in the same order', async () => {
      const management = new NFCAccessManagement()
      const second = randomBytes(64)
      const fields = (key: Buffer) => Buffer.concat([
        tlv.encode(1, 2),
        tlv.encode(2, key),
        tlv.encode(3, issuer),
        tlv.encode(4, 1),
      ])
      const value = Buffer.concat([
        tlv.encode(0x01, ADD),
        tlv.encode(DEVICE_CREDENTIAL_KEY_REQUEST, [
          fields(publicKey),
          fields(second),
          fields(publicKey), // the first one again: a duplicate
        ]),
      ]).toString('base64')

      const answer = `050d0208${issuer.toString('hex')}0301`
      assert.equal(await write(management, value), `${answer}00` + '0000' + `${answer}00` + '0000' + `${answer}02`)
      assert.deepEqual(management.getState().deviceCredentialKeys.map(key => key.publicKey), [
        publicKey.toString('hex'),
        second.toString('hex'),
      ])
    })

    it('should remove a key by its identifier or by its public key', async () => {
      const management = new NFCAccessManagement()
      const other = randomBytes(64)
      await write(management, addDeviceCredentialKey())
      await write(management, addDeviceCredentialKey(other))

      const remove = request(REMOVE, DEVICE_CREDENTIAL_KEY_REQUEST, [5, credentialIdentifier])
      assert.equal(await write(management, remove), '0503030100')
      assert.equal(await write(management, remove), '0503030103') // does not exist
      assert.equal(await write(management, request(REMOVE, DEVICE_CREDENTIAL_KEY_REQUEST, [5, other])), '0503030100')
      assert.deepEqual(management.getState().deviceCredentialKeys, [])
    })

    it('should list the stored keys, split by empty entries', async () => {
      const management = new NFCAccessManagement()
      assert.equal(await write(management, request(LIST, DEVICE_CREDENTIAL_KEY_REQUEST)), '')

      await write(management, addDeviceCredentialKey())
      const entry = `0515 0106${credentialIdentifier.toString('hex')} 0208${issuer.toString('hex')} 030100`.replace(/\s/g, '')
      assert.equal(await write(management, request(LIST, DEVICE_CREDENTIAL_KEY_REQUEST)), entry)
    })
  })

  describe('issuer key', () => {
    it('should store a key, refuse it a second time, list it and remove it', async () => {
      const management = new NFCAccessManagement()
      const key = randomBytes(32)
      const identifier = NFCAccessManagement.keyIdentifier(key).toString('hex')
      const add = request(ADD, ISSUER_KEY_REQUEST, [1, 1], [2, key])

      assert.equal(await write(management, add), `030d0108${identifier}020100`)
      assert.equal(await write(management, add), `030d0108${identifier}020102`)
      assert.equal(await write(management, request(LIST, ISSUER_KEY_REQUEST)), `030d0108${identifier}020100`)
      assert.equal(await write(management, request(REMOVE, ISSUER_KEY_REQUEST, [
        3,
        Buffer.from(identifier, 'hex'),
      ])), `030d0108${identifier}020100`)
      assert.deepEqual(management.getState().issuerKeys, [])
    })

    it('should refuse a key of the wrong type', async () => {
      assert.equal(await write(new NFCAccessManagement(), request(ADD, ISSUER_KEY_REQUEST, [1, 2], [
        2,
        randomBytes(32),
      ])), '0303020104')
    })
  })

  it('should store a reader key, a device credential key and an issuer key whose integers are each written in three bytes', async () => {
    const management = new NFCAccessManagement()
    const issuerKey = randomBytes(32)
    const add = Buffer.from([ADD, 0, 0])
    const nist256 = Buffer.from([2, 0, 0])
    const ed25519 = Buffer.from([1, 0, 0])
    const active = Buffer.from([1, 0, 0])

    await write(management, request(add, READER_KEY_REQUEST, [1, nist256], [2, privateKey], [3, readerIdentifier]))
    await write(management, request(add, DEVICE_CREDENTIAL_KEY_REQUEST, [1, nist256], [2, publicKey], [3, issuer], [4, active]))
    await write(management, request(add, ISSUER_KEY_REQUEST, [1, ed25519], [2, issuerKey]))

    const state = management.getState()
    assert.partialDeepStrictEqual(state, {
      readerKey: {
        privateKey: privateKey.toString('hex'),
      },
      deviceCredentialKeys: [
        {
          publicKey: publicKey.toString('hex'),
          active: true,
        },
      ],
      issuerKeys: [
        {
          publicKey: issuerKey.toString('hex'),
        },
      ],
    })
    // a part of a list satisfies the check above, which leaves each length to a check of its own
    assert.equal(state.deviceCredentialKeys.length, 1)
    assert.equal(state.issuerKeys.length, 1)
  })

  describe('state', () => {
    it('should emit the new state after a change, and not for a list or a refused write', async () => {
      const management = new NFCAccessManagement()
      const listener = mock.fn()
      management.on(NFCAccessManagementEvent.STATE_UPDATED, listener)

      await write(management, request(LIST, READER_KEY_REQUEST))
      await write(management, request(ADD, READER_KEY_REQUEST, [1, 1], [2, privateKey])) // refused
      fakeTime.runAll()
      assert.equal(listener.mock.callCount(), 0)

      await write(management, addReaderKey())
      assert.equal(listener.mock.callCount(), 0) // not in sync with the HAP request
      fakeTime.runAll()
      assert.deepEqual(callArguments(listener), [
        [
          management.getState(),
        ],
      ])
    })

    it('should start from a saved state, and never hand out its own copy', async () => {
      const saved = new NFCAccessManagement()
      await write(saved, addReaderKey())
      await write(saved, addDeviceCredentialKey())
      const state = JSON.parse(JSON.stringify(saved.getState()))

      const restored = new NFCAccessManagement({ state })
      assert.equal(await write(restored, request(LIST, READER_KEY_REQUEST)), `070a0108${keyIdentifier}`)
      assert.deepEqual(restored.getState(), state)

      restored.getState().deviceCredentialKeys.length = 0
      state.deviceCredentialKeys.length = 0
      assert.equal(restored.getState().deviceCredentialKeys.length, 1)
    })

    it('should answer a value it cannot read, or a request it does not know, with nothing', async () => {
      const management = new NFCAccessManagement()

      assert.equal(await write(management, Buffer.from('0105ff', 'hex').toString('base64')), '')
      assert.equal(await write(management, Buffer.from('010101', 'hex').toString('base64')), '')
      assert.equal(await write(management, request(9, READER_KEY_REQUEST)), '')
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
      it(`should answer a reader key add in base64 ${how} with nothing, storing nothing, telling nothing and logging nothing`, async () => {
        const management = new NFCAccessManagement()
        const listener = mock.fn()
        const warn = mock.method(console, 'warn', () => undefined)
        management.on(NFCAccessManagementEvent.STATE_UPDATED, listener)

        try {
          assert.equal(await write(management, rewritten(addReaderKey())), '')
          fakeTime.runAll()
          assert.deepEqual([
            management.getState().readerKey,
            callArguments(listener),
            callArguments(warn),
          ], [undefined, [], []])
        } finally {
          warn.mock.restore()
        }
      })
    }
  })
})
