import type { AccessoryJsonObject, CharacteristicJsonObject } from '../../types.js'
import type { HAPConnection } from '../util/eventedhttp.js'

import assert, { AssertionError } from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { beforeEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
import { captureDebug } from '../../test-utils/engineDebug.js'
import { storeDirectory, storedText } from '../../test-utils/storeFixtures.js'
import { Categories } from '../Accessory.js'
import { Formats, Perms } from '../Characteristic.js'
import { EventedHTTPServer } from '../util/eventedhttp.js'
import { generateEd25519KeyPair } from '../util/hapCrypto.js'
import { AccessoryInfo, PermissionTypes } from './AccessoryInfo.js'
import { HAPStorage } from './HAPStorage.js'

describe('AccessoryInfo', () => {
  it('should not read package.json again for every firmware version check', () => {
    const readFileSync = mock.method(fs, 'readFileSync')
    // The spy is made visible to the named import of the library's one version reader.
    syncBuiltinESMExports()
    try {
      const info = AccessoryInfo.create('AA:BB:CC:DD:EE:11')
      info.checkForCurrentConfigurationNumberIncrement([], true)
      info.checkForCurrentConfigurationNumberIncrement([], true)

      const reads = callArguments(readFileSync).filter(([file]) => String(file).endsWith('package.json'))
      // The version reader read the package file once, as its module loaded, before the spy stood.
      assert.equal(reads.length, 0)
      // @ts-expect-error: private access
      assert.match(info.lastFirmwareVersion, /^\d+\.\d+\.\d+/)
    } finally {
      readFileSync.mock.restore()
      syncBuiltinESMExports()
    }
  })

  it('should count an admin once when it is added twice, so removing it removes everybody', () => {
    const info = AccessoryInfo.create('AA:BB:CC:DD:EE:10')
    const key = Buffer.alloc(32, 1)

    info.addPairedClient('admin', key, PermissionTypes.ADMIN)
    info.addPairedClient('admin', key, PermissionTypes.ADMIN)
    info.addPairedClient('user', key, PermissionTypes.USER)
    assert.equal(info.pairedAdminClients, 1)

    const destroyConnections = mock.method(EventedHTTPServer, 'destroyExistingConnectionsAfterUnpair', () => undefined)
    try {
      info.removePairedClient({} as HAPConnection, 'admin')
    } finally {
      destroyConnections.mock.restore()
    }

    assert.deepEqual(info.listPairings(), []) // the last admin left, which removes all users as well
  })

  describe('#load()', () => {
    it('should default category to Categories.OTHER when missing', () => {
      const username = '0E:AE:FC:45:7B:91'
      HAPStorage.storage().setItemSync(AccessoryInfo.persistKey(username), {
        displayName: 'Test',
        pincode: '123-45-678',
        signSk: 'aa'.repeat(64),
        signPk: 'bb'.repeat(32),
        pairedClients: {},
        // category intentionally omitted
      })

      const info = AccessoryInfo.load(username)
      assert.notEqual(info, null)
      assert.equal(info!.category, Categories.OTHER)
      assert.equal(typeof info!.category, 'number')
    })

    const keys = generateEd25519KeyPair()
    const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')

    // A username of its own for each row, which keeps every row's record apart from the others in the test file's store.
    const freshUsername = (): string => crypto.randomBytes(6).toString('hex').toUpperCase().match(/../g)!.join(':')

    for (const [fault, value] of [
      [
        'lacks its secret key',
        {
          displayName: 'Outlet',
          signPk: hex(keys.publicKey),
        },
      ],
      [
        'holds a public key of the wrong length',
        {
          displayName: 'Outlet',
          signSk: hex(keys.secretKey),
          signPk: hex(keys.publicKey).slice(2),
        },
      ],
      ['is an array', []],
      ['is a string', 'x'],
    ]) {
      it(`should warn once naming the file and read as absent a stored value that parses and ${fault}, setting it aside before the new identity is saved`, async () => {
        const username = freshUsername()
        const key = AccessoryInfo.persistKey(username)
        const store = HAPStorage.storage()
        await store.setItem(key, value)
        const warn = mock.method(console, 'warn', () => undefined)
        let warnings: string[]
        let created: AccessoryInfo

        try {
          assert.equal(AccessoryInfo.load(username), null)
          assert.equal(warn.mock.callCount(), 1)

          // the second read finds the key read as missing, and the warning already printed stands for the file
          assert.equal(AccessoryInfo.load(username), null)
          assert.equal(store.getItem(key), undefined)
          assert.equal(warn.mock.callCount(), 1)

          created = AccessoryInfo.create(username)
          created.save()
          await store.idle()
        } finally {
          warnings = callArguments(warn).map(([message]) => String(message))
          warn.mock.restore()
        }

        const asideNames = fs.readdirSync(storeDirectory()).filter(name => name.startsWith(`.${key}.corrupt-`))
        assert.equal(asideNames.length, 1)
        assert.equal(storedText(asideNames[0]), JSON.stringify(value))
        assert.partialDeepStrictEqual(JSON.parse(storedText(key)!), {
          signPk: hex(created.signPk),
          signSk: hex(created.signSk),
        })

        // the warning at the load names the file and prints nothing it holds, and the set-aside names the copy it kept
        assert.equal(warnings.length, 2)
        assert.ok(warnings[0].includes(`'${path.join(storeDirectory(), key)}' holds no record HAP-NodeJS can use and was ignored.`))
        assert.ok(warnings[1].includes(`which holds no record HAP-NodeJS can use, was kept as '${path.join(storeDirectory(), asideNames[0])}'.`))
        assert.ok(!warnings.join(' ').includes('valid JSON'))
        assert.ok(!warnings.join(' ').includes(hex(keys.publicKey).slice(2)))
      })
    }

    describe('in the shape each release saved it', () => {
      const controllers = [
        generateEd25519KeyPair(),
        generateEd25519KeyPair(),
      ]
      const pairedClients = Object.fromEntries(controllers.map(({ publicKey }, index) => [
        `controller-${index}`,
        hex(publicKey),
      ]))

      // v0.0.7's record, the oldest shape a release saved, its keys and pairings under the names every release kept.
      const v007 = {
        displayName: 'Outlet',
        port: 51826,
        category: Categories.OUTLET,
        pincode: '031-45-154',
        signSk: hex(keys.secretKey),
        signPk: hex(keys.publicKey),
        pairedClients,
        configVersion: 3,
        configHash: 'd565436eb68211c1e8dbaf7556c74052d7babbab',
      }

      for (const [release, record] of [
        ['v0.0.7', v007],
        [
          'v0.5.0',
          { ...v007, setupID: 'ABCD' },
        ],
        [
          'the current release',
          {
            displayName: 'Outlet',
            category: Categories.OUTLET,
            pincode: '031-45-154',
            signSk: hex(keys.secretKey),
            signPk: hex(keys.publicKey),
            pairedClients,
            pairedClientsPermission: Object.fromEntries(Object.keys(pairedClients).map(username => [username, PermissionTypes.ADMIN])),
            configVersion: 3,
            configHash: 'd565436eb68211c1e8dbaf7556c74052d7babbab',
            setupID: 'ABCD',
            lastFirmwareVersion: '2.3.1',
          },
        ],
      ]) {
        it(`should load a record ${release} saved as paired, its pairings admins, with no warning and nothing set aside`, async () => {
          const username = freshUsername()
          const key = AccessoryInfo.persistKey(username)
          await HAPStorage.storage().setItem(key, record)
          const warn = mock.method(console, 'warn', () => undefined)
          let info: AccessoryInfo | null

          try {
            info = AccessoryInfo.load(username)
            assert.equal(warn.mock.callCount(), 0)
          } finally {
            warn.mock.restore()
          }

          assert.notEqual(info, null)
          assert.equal(info!.paired(), true)
          assert.deepEqual(
            info!.listPairings().map(({ permission, username }) => [username, permission]),
            Object.keys(pairedClients).map(username => [username, PermissionTypes.ADMIN]),
          )
          assert.equal(info!.pairedAdminClients, controllers.length)
          assert.equal(hex(info!.signSk), hex(keys.secretKey))
          assert.equal(hex(info!.signPk), hex(keys.publicKey))
          assert.deepEqual(HAPStorage.storage().getItem(key), record)
          assert.deepEqual(fs.readdirSync(storeDirectory()).filter(name => name.startsWith(`.${key}.`)), [])
        })
      }
    })
  })

  describe('#checkForCurrentConfigurationNumberIncrement()', () => {
    const characteristic = (iid: number, perms: Perms[], validValues?: number[]): CharacteristicJsonObject => ({
      'type': '25',
      iid,
      'value': null,
      perms,
      'description': 'Test',
      'format': Formats.UINT8,
      'unit': undefined,
      'minValue': undefined,
      'maxValue': undefined,
      'minStep': undefined,
      'maxLen': undefined,
      'maxDataLen': undefined,
      'valid-values': validValues,
      'valid-values-range': undefined,
    })

    const accessory = (aid: number, characteristics: CharacteristicJsonObject[]): AccessoryJsonObject => ({
      aid,
      services: [
        {
          type: '49',
          iid: 1,
          characteristics,
          hidden: undefined,
          primary: undefined,
        },
      ],
    })

    let info: AccessoryInfo

    beforeEach(() => {
      info = AccessoryInfo.create('0E:AE:FC:45:7B:92')
    })

    it('should increment the configuration number when the configuration changes', () => {
      assert.equal(info.checkForCurrentConfigurationNumberIncrement([
        accessory(1, [
          characteristic(2, [Perms.PAIRED_READ]),
        ]),
      ]), true)
      const version = info.getConfigVersion()

      // same configuration again: no increment
      assert.equal(info.checkForCurrentConfigurationNumberIncrement([
        accessory(1, [
          characteristic(2, [Perms.PAIRED_READ]),
        ]),
      ]), false)
      assert.equal(info.getConfigVersion(), version)

      // a real change: increment
      assert.equal(info.checkForCurrentConfigurationNumberIncrement([
        accessory(1, [
          characteristic(2, [Perms.PAIRED_READ, Perms.NOTIFY]),
        ]),
      ]), true)
      assert.equal(info.getConfigVersion(), version + 1)
    })

    it('should not increment when only the order of order-independent arrays differs', () => {
      // two accessories, two characteristics, shuffled perms and valid-values: the same configuration,
      // presented in a different order - as plugins are free to do on any restart
      assert.equal(info.checkForCurrentConfigurationNumberIncrement([
        accessory(1, [
          characteristic(2, [Perms.PAIRED_READ, Perms.NOTIFY], [0, 1, 2]),
          characteristic(3, [Perms.PAIRED_WRITE]),
        ]),
        accessory(2, [
          characteristic(2, [Perms.PAIRED_READ]),
        ]),
      ]), true)
      const version = info.getConfigVersion()

      assert.equal(info.checkForCurrentConfigurationNumberIncrement([
        accessory(2, [
          characteristic(2, [Perms.PAIRED_READ]),
        ]),
        accessory(1, [
          characteristic(3, [Perms.PAIRED_WRITE]),
          characteristic(2, [Perms.NOTIFY, Perms.PAIRED_READ], [2, 0, 1]),
        ]),
      ]), false)
      assert.equal(info.getConfigVersion(), version)
    })

    describe('with the library version checked, as a publish checks it', () => {
      const configuration = (perms: Perms[]): AccessoryJsonObject[] => [
        accessory(1, [
          characteristic(2, perms),
        ]),
      ]

      // The record as the store holds it once the check saved it.
      const stored = (): { configVersion: number, lastFirmwareVersion: string } => HAPStorage.storage().getItem(AccessoryInfo.persistKey(info.username))

      let running: string

      beforeEach(() => {
        info.checkForCurrentConfigurationNumberIncrement(configuration([Perms.PAIRED_READ]), true)
        // @ts-expect-error: private access
        running = info.lastFirmwareVersion
      })

      it('should raise the configuration number by one and save when only the library version differs', () => {
        const version = info.getConfigVersion()
        // @ts-expect-error: private access
        info.lastFirmwareVersion = '0.0.1'
        const save = mock.method(info, 'save')

        assert.equal(info.checkForCurrentConfigurationNumberIncrement(configuration([Perms.PAIRED_READ]), true), true)

        assert.equal(info.getConfigVersion(), version + 1)
        assert.equal(save.mock.callCount(), 1)
        assert.partialDeepStrictEqual(stored(), { configVersion: version + 1, lastFirmwareVersion: running })
      })

      it('should raise the configuration number once when the library version and the configuration both differ', () => {
        const version = info.getConfigVersion()
        // @ts-expect-error: private access
        info.lastFirmwareVersion = '99.0.0'
        const save = mock.method(info, 'save')

        assert.equal(info.checkForCurrentConfigurationNumberIncrement(configuration([Perms.PAIRED_READ, Perms.NOTIFY]), true), true)

        assert.equal(info.getConfigVersion(), version + 1)
        assert.equal(save.mock.callCount(), 1)
        assert.partialDeepStrictEqual(stored(), { configVersion: version + 1, lastFirmwareVersion: running })
      })

      it('should answer false and save nothing when neither differs', () => {
        const version = info.getConfigVersion()
        const save = mock.method(info, 'save')

        assert.equal(info.checkForCurrentConfigurationNumberIncrement(configuration([Perms.PAIRED_READ]), true), false)

        assert.equal(info.getConfigVersion(), version)
        assert.equal(save.mock.callCount(), 0)
      })
    })

    it('should emit a debug line when the configuration number increments', () => {
      const messages = captureDebug('HAP-NodeJS:AccessoryInfo')

      info.checkForCurrentConfigurationNumberIncrement([
        accessory(1, [
          characteristic(2, [Perms.PAIRED_READ]),
        ]),
      ])

      const version = info.getConfigVersion()
      assert.equal(messages.some(message => message.includes(`Configuration number incremented to ${version}`)), true)
    })
  })

  describe('#assertValidUsername()', () => {
    it('should verify correct device id', () => {
      const VALUE = '0E:AE:FC:45:7B:91'
      assert.doesNotThrow(() => AccessoryInfo.assertValidUsername(VALUE))
    })

    it('should fail to verify too long device id', () => {
      const VALUE = '00:2c:44:f9:30:8f:d1:2e'
      assert.throws(() => AccessoryInfo.assertValidUsername(VALUE), AssertionError)
    })

    it('should fail to verify too short device id', () => {
      const VALUE = '00:2c:d1:2e'
      assert.throws(() => AccessoryInfo.assertValidUsername(VALUE), AssertionError)
    })

    it('should fail to verify device id containing invalid characters', () => {
      const VALUE = '0E:AG:FC:45:7B:91'
      assert.throws(() => AccessoryInfo.assertValidUsername(VALUE), AssertionError)
    })

    it('should fail to verify undefined device id', () => {
      const VALUE = undefined
      // @ts-expect-error: deliberately test illegal value
      assert.throws(() => AccessoryInfo.assertValidUsername(VALUE), AssertionError)
    })
  })
})
