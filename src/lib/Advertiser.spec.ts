import type { MessageBus } from 'dbus-native'
import type { Mock } from 'node:test'

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

import dbus, { DBusError } from 'dbus-native'

import { callArguments } from '../test-utils/callArguments.js'
import { AvahiAdvertiser, BonjourHAPAdvertiser, CiaoAdvertiser, DBusInvokeError, PairingFeatureFlag, ResolvedAdvertiser, StatusFlag } from './Advertiser.js'
import { AccessoryInfo } from './model/AccessoryInfo.js'

/* The ciao rows here hold what the real library does, advertisers sharing one responder and a destroyed service reading destroyed, and none of them
 * advertises, which is why the table in src/test-utils/runner/replacements.ts leaves this file the real library and gives every other spec its fake.
 */

type InvokeHandler = (msg: any) => unknown

const buses: { connection: EventEmitter, invoke: Mock<(...args: any[]) => any> }[] = []
let invokeHandler: InvokeHandler = () => undefined

// Advertiser.ts calls systemBus() through dbus-native's default export, so a spy there catches every bus it opens
function fakeSystemBus(): MessageBus {
  const connection = Object.assign(new EventEmitter(), {
    stream: {
      destroy: mock.fn(),
    },
  })
  process.nextTick(() => connection.emit('connect'))

  const bus = {
    connection,
    invoke: mock.fn(async (msg: any) => invokeHandler(msg)),
  }
  buses.push(bus)
  return bus as unknown as MessageBus
}

function dbusError(dbusName: string, message: string): DBusError {
  const error = new DBusError(message)
  error.dbusName = dbusName
  return error
}

describe('CiaoAdvertiser', () => {
  describe('ff and sf', () => {
    it('should correctly format pairing feature flags', () => {
      assert.deepEqual(CiaoAdvertiser.ff(), 0)
      assert.deepEqual(CiaoAdvertiser.ff(PairingFeatureFlag.SUPPORTS_HARDWARE_AUTHENTICATION), 1)
      assert.deepEqual(CiaoAdvertiser.ff(PairingFeatureFlag.SUPPORTS_SOFTWARE_AUTHENTICATION), 2)
      assert.deepEqual(CiaoAdvertiser.ff(
        PairingFeatureFlag.SUPPORTS_HARDWARE_AUTHENTICATION,
        PairingFeatureFlag.SUPPORTS_SOFTWARE_AUTHENTICATION,
      ), 3)
    })

    it('should correctly format status flags', () => {
      assert.deepEqual(CiaoAdvertiser.sf(), 0)

      assert.deepEqual(CiaoAdvertiser.sf(StatusFlag.NOT_PAIRED), 1)
      assert.deepEqual(CiaoAdvertiser.sf(StatusFlag.NOT_JOINED_WIFI), 2)
      assert.deepEqual(CiaoAdvertiser.sf(StatusFlag.PROBLEM_DETECTED), 4)

      assert.deepEqual(CiaoAdvertiser.sf(StatusFlag.NOT_PAIRED, StatusFlag.NOT_JOINED_WIFI), 3)
      assert.deepEqual(CiaoAdvertiser.sf(StatusFlag.NOT_PAIRED, StatusFlag.PROBLEM_DETECTED), 5)
      assert.deepEqual(CiaoAdvertiser.sf(StatusFlag.NOT_JOINED_WIFI, StatusFlag.PROBLEM_DETECTED), 6)

      assert.deepEqual(CiaoAdvertiser.sf(StatusFlag.NOT_PAIRED, StatusFlag.NOT_JOINED_WIFI, StatusFlag.PROBLEM_DETECTED), 7)
    })
  })
})

describe('CiaoAdvertiser destroy', () => {
  function accessoryInfo(username: string, displayName: string): AccessoryInfo {
    const info = AccessoryInfo.create(username)
    info.displayName = displayName
    info.model = 'Test'
    info.setupID = 'ABCD'
    info.category = 1
    return info
  }

  it('should stop advertising its own service while another advertiser shares the responder', async () => {
    const first = new CiaoAdvertiser(accessoryInfo('AA:BB:CC:DD:EE:01', 'Destroy Test One'))
    const second = new CiaoAdvertiser(accessoryInfo('AA:BB:CC:DD:EE:02', 'Destroy Test Two'))
    const responder = (first as any).responder
    const service = (first as any).advertisedService
    const destroyService = mock.method(service, 'destroy')

    try {
      assert.equal((second as any).responder, responder) // the reason shutdown() alone is not enough

      await first.destroy()

      assert.equal(destroyService.mock.callCount(), 1)
      assert.equal(service.destroyed, true)
    } finally {
      await first.destroy()
      await second.destroy()
    }
  })

  it('should only destroy the service once when destroy is called again', async () => {
    const advertiser = new CiaoAdvertiser(accessoryInfo('AA:BB:CC:DD:EE:03', 'Destroy Test Three'))
    const destroyService = mock.method((advertiser as any).advertisedService, 'destroy')
    const shutdown = mock.method((advertiser as any).responder, 'shutdown')

    await Promise.all([
      advertiser.destroy(),
      advertiser.destroy(),
    ])
    await advertiser.destroy()

    assert.equal(destroyService.mock.callCount(), 1)
    assert.equal(shutdown.mock.callCount(), 1)
  })

  it('should release the shared responder when the destroy of its service rejects, and reject its own destroy with that failure', async () => {
    const advertiser = new CiaoAdvertiser(accessoryInfo('AA:BB:CC:DD:EE:04', 'Destroy Test Four'))
    const service = (advertiser as any).advertisedService
    const failure = new Error('The service could not send its goodbye.')
    const destroyService = mock.method(service, 'destroy', async () => {
      throw failure
    })
    const shutdown = mock.method((advertiser as any).responder, 'shutdown')

    try {
      await assert.rejects(advertiser.destroy(), (reason: unknown) => reason === failure)

      assert.equal(shutdown.mock.callCount(), 1)

      await assert.rejects(advertiser.destroy(), (reason: unknown) => reason === failure)

      assert.equal(destroyService.mock.callCount(), 1)
      assert.equal(shutdown.mock.callCount(), 1)
    } finally {
      destroyService.mock.restore()
      await service.destroy()
    }
  })
})

describe('BonjourHAPAdvertiser', () => {
  function advertiser(): BonjourHAPAdvertiser {
    const info = AccessoryInfo.create('AA:BB:CC:DD:EE:04')
    info.displayName = 'Bonjour Test'
    const result = new BonjourHAPAdvertiser(info)
    result.initPort(51826)
    return result
  }

  it('should warn about a name with a dot, and only then', async () => {
    const warn = mock.method(console, 'warn', () => undefined)
    try {
      const plain = advertiser()
      await plain.startAdvertising()
      assert.equal(warn.mock.callCount(), 0)

      const info = AccessoryInfo.create('AA:BB:CC:DD:EE:05')
      info.displayName = 'Bridge 1.2'
      const dotted = new BonjourHAPAdvertiser(info)
      dotted.initPort(51826)
      await dotted.startAdvertising()

      assert.equal(warn.mock.callCount(), 1)
      assert.ok(callArguments(warn).some(([line, ...rest]) => (typeof line === 'string') && line.includes('[Bridge 1.2] The name contains a dot') && (rest.length === 0)))

      // the ciao advertiser handles a dot itself, so it stays quiet
      const ciaoAdvertiser = new CiaoAdvertiser(info)
      await ciaoAdvertiser.destroy()
      assert.equal(warn.mock.callCount(), 1)
    } finally {
      warn.mock.restore()
    }
  })

  it('should keep the new advertisement when advertising is started a second time', async () => {
    const instance = advertiser()
    const bonjour = (instance as any).bonjour

    await instance.startAdvertising()
    const first = (instance as any).advertisement
    await instance.startAdvertising()
    const second = (instance as any).advertisement
    await new Promise(resolve => setTimeout(resolve, 10)) // long enough for a late stop callback

    assert.notEqual(second, first)
    assert.equal(first.stop.mock.callCount(), 1)
    assert.equal(first.destroy.mock.callCount(), 1)
    assert.equal(second.stop.mock.callCount(), 0)
    assert.equal(second.destroy.mock.callCount(), 0)
    assert.equal(bonjour.destroy.mock.callCount(), 0)
    assert.equal((instance as any).advertisement, second)
    // the first advertisement's goodbye was out before the second was published
    assert.deepEqual(bonjour.calls, [
      'publish',
      'stop',
      'stopped',
      'publish',
    ])
  })

  it('should resolve destroy only after the goodbye was sent', async () => {
    const instance = advertiser()
    const bonjour = (instance as any).bonjour
    await instance.startAdvertising()
    const advertisement = (instance as any).advertisement

    const destroyed = instance.destroy()
    assert.ok(destroyed instanceof Promise)
    // the goodbye is still on its way
    assert.equal(bonjour.destroy.mock.callCount(), 0)

    await destroyed
    assert.equal(advertisement.stop.mock.callCount(), 1)
    assert.equal(advertisement.destroy.mock.callCount(), 1)
    assert.equal(bonjour.destroy.mock.callCount(), 1)

    await instance.destroy()
    assert.equal(bonjour.destroy.mock.callCount(), 1)
  })

  it('should refuse to advertise once it was destroyed', async () => {
    const instance = advertiser()
    await instance.destroy()

    assert.throws(() => instance.startAdvertising(), (error: Error) => error.message.includes('destroyed bonjour instance'))
  })
})

describe('DBusInvokeError', () => {
  it('should take the D-Bus error name from a dbus-native DBusError', () => {
    const error = new DBusInvokeError(dbusError('org.freedesktop.DBus.Error.AccessDenied', 'Access denied'))

    assert.deepEqual(error.errorName, 'org.freedesktop.DBus.Error.AccessDenied')
    assert.deepEqual(error.message, 'Access denied')
  })
})

describe('D-Bus advertisers', () => {
  beforeEach(() => {
    buses.length = 0
    invokeHandler = () => undefined
    mock.method(dbus, 'systemBus', fakeSystemBus)
  })

  afterEach(() => {
    mock.reset()
  })

  it('should listen for handlerError on every system bus it opens', () => {
    const warn = mock.method(console, 'warn', () => undefined)
    try {
      assert.ok(new AvahiAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF')) instanceof AvahiAdvertiser)
      assert.ok(new ResolvedAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF')) instanceof ResolvedAdvertiser)

      assert.equal(buses.length, 2)
      for (const bus of buses) {
        assert.deepEqual(bus.connection.listenerCount('handlerError'), 1)
        bus.connection.emit('handlerError', new Error('Rejected send message'))
      }
      assert.ok(callArguments(warn).some(([line, ...rest]) => (typeof line === 'string') && line.includes('Rejected send message') && (rest.length === 0)))
    } finally {
      warn.mock.restore()
    }
  })

  it('should warn about a connection error on every system bus it opens instead of crashing', async () => {
    const warn = mock.method(console, 'warn', () => undefined)
    try {
      assert.ok(new AvahiAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF')) instanceof AvahiAdvertiser)
      assert.ok(new ResolvedAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF')) instanceof ResolvedAdvertiser)
      await new Promise(resolve => process.nextTick(resolve)) // the fake buses connect on the next tick

      assert.equal(buses.length, 2)
      for (const bus of buses) {
        assert.doesNotThrow(() => bus.connection.emit('error', new Error('read ECONNRESET')))
      }
      assert.equal(warn.mock.callCount(), 2)
      assert.ok(callArguments(warn).some(([line, ...rest]) => (typeof line === 'string') && line.includes('read ECONNRESET') && (rest.length === 0)))
    } finally {
      warn.mock.restore()
    }
  })

  it('should not warn when the system bus cannot be reached while checking availability', async () => {
    const warn = mock.method(console, 'warn', () => undefined)
    try {
      const available = AvahiAdvertiser.isAvailable()
      // fails before the fake bus connects on the next tick
      buses[0].connection.emit('error', new Error('connect ENOENT /var/run/dbus/system_bus_socket'))
      assert.equal(await available, false)
      assert.equal(warn.mock.callCount(), 0)
    } finally {
      warn.mock.restore()
    }
  })

  it('should read MulticastDNS from systemd-resolved as a plain value', async () => {
    invokeHandler = msg => msg.member === 'Get'
      ? 'yes'
      : undefined
    assert.equal(await ResolvedAdvertiser.isAvailable(), true)

    invokeHandler = msg => msg.member === 'Get'
      ? 'no'
      : undefined
    assert.equal(await ResolvedAdvertiser.isAvailable(), false)
  })

  it('should log a failed systemd-resolved update instead of rejecting', async () => {
    const error = mock.method(console, 'error', () => undefined)
    try {
      invokeHandler = () => '/org/freedesktop/resolve1/dnssd/1'
      const advertiser = new ResolvedAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF'))
      advertiser.initPort(51826)
      await advertiser.startAdvertising()

      // systemd-resolved went away, as it does while it restarts
      invokeHandler = () => {
        throw dbusError('org.freedesktop.DBus.Error.ServiceUnknown', 'The name is not activatable')
      }

      assert.equal(await advertiser.updateAdvertisement(), undefined)
      assert.ok(callArguments(error).some(([line, ...rest]) => (typeof line === 'string')
        && line.includes('Failed to update systemd-resolved advertisement') && (rest.length === 0)))
      assert.ok(callArguments(error).some(([line, ...rest]) => (typeof line === 'string') && line.includes('The name is not activatable') && (rest.length === 0)))
    } finally {
      error.mock.restore()
    }
  })

  describe('avahi entry groups', () => {
    let calls: string[]
    let groups: number

    beforeEach(() => {
      calls = []
      groups = 0
      mock.method(console, 'warn', () => undefined) // the fake bus has no StateChanged signal
    })

    function avahi(failAddService = false): AvahiAdvertiser {
      invokeHandler = (msg) => {
        if (msg.member === 'EntryGroupNew') {
          groups++
          calls.push(`new /group${groups}`)
          return `/group${groups}`
        }
        calls.push(`${msg.member} ${msg.path}`)
        if (msg.member === 'AddService' && failAddService) {
          throw dbusError('org.freedesktop.Avahi.CollisionError', 'Local name collision')
        }
        return undefined
      }
      const advertiser = new AvahiAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF'))
      advertiser.initPort(51826)
      return advertiser
    }

    it('should free the old entry group before it registers again', async () => {
      const advertiser = avahi()
      await advertiser.startAdvertising()
      ;(advertiser as any).handleStateChangedEvent(2) // AvahiServerState.RUNNING
      await new Promise(resolve => setTimeout(resolve, 5))

      assert.deepEqual(calls, [
        'new /group1',
        'AddService /group1',
        'Commit /group1',
        'Free /group1',
        'new /group2',
        'AddService /group2',
        'Commit /group2',
      ])
      assert.deepEqual((advertiser as any).path, '/group2')
    })

    it('should not keep an entry group the service could not be added to', async () => {
      const advertiser = avahi(true)

      await assert.rejects(advertiser.startAdvertising(), (error: Error) => error.message.includes('Local name collision'))

      assert.deepEqual(calls, ['new /group1', 'AddService /group1', 'Free /group1'])
      assert.equal((advertiser as any).path, undefined)

      // a later txt update has no group to go to, so it does not touch the bus
      await advertiser.updateAdvertisement()
      assert.equal(calls.length, 3)
    })
  })

  it('should run systemd-resolved updates one at a time', async () => {
    const calls: string[] = []
    let registered = 0
    invokeHandler = async (msg) => {
      await new Promise(resolve => setTimeout(resolve, 2))
      if (msg.member === 'RegisterService') {
        registered++
        calls.push(`register p${registered}`)
        return `p${registered}`
      }
      calls.push(`unregister ${msg.body[0]}`)
      return undefined
    }
    const advertiser = new ResolvedAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF'))
    advertiser.initPort(51826)

    // as the accessory does: nobody waits for one call before making the next
    const started = advertiser.startAdvertising()
    const updates = [
      advertiser.updateAdvertisement(),
      advertiser.updateAdvertisement(),
    ]
    const destroyed = advertiser.destroy()
    await Promise.all([started, ...updates, destroyed])

    // every service that was registered is unregistered again before the next one, and at the end
    assert.deepEqual(calls, [
      'register p1',
      'unregister p1',
      'register p2',
      'unregister p2',
      'register p3',
      'unregister p3',
    ])
  })

  it('should register a name with a slash or a percent sign with systemd-resolved', async () => {
    const info = AccessoryInfo.create('AA:BB:CC:DD:EE:FF')
    info.displayName = 'TV/AVR 50% Light'
    const advertiser = new ResolvedAdvertiser(info)
    advertiser.initPort(51826)
    await advertiser.startAdvertising()

    const body = buses[0].invoke.mock.calls[0].arguments[0].body
    assert.deepEqual(body[0], 'AA_BB_CC_DD_EE_FF') // the id has to be a valid file name
    assert.deepEqual(body[1], 'TV/AVR 50%% Light') // "%" starts a specifier in the name template
  })

  it('should point at the mDNS wiki when systemd-resolved refuses permission', async () => {
    invokeHandler = () => {
      throw dbusError('org.freedesktop.DBus.Error.AccessDenied', 'Access denied')
    }
    const advertiser = new ResolvedAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF'))
    advertiser.initPort(51826)

    await assert.rejects(advertiser.startAdvertising(), (error: Error) => error.message.includes('Permissions issue'))
  })
})
