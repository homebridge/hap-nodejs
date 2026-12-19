import type { MessageBus } from 'dbus-native'
import type { Mock } from 'vitest'

import { EventEmitter } from 'node:events'

import dbus, { DBusError } from 'dbus-native'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AvahiAdvertiser, BonjourHAPAdvertiser, CiaoAdvertiser, DBusInvokeError, PairingFeatureFlag, ResolvedAdvertiser, StatusFlag } from './Advertiser.js'
import { AccessoryInfo } from './model/AccessoryInfo.js'

/* The ciao rows here hold what the real library does, advertisers sharing one responder and a destroyed service reading destroyed, and none of them
 * advertises, which is why this file takes the real library over the mock every other suite gets. The suite's setup file imports the definitions, whose
 * graph evaluates the advertisers over the mock before this file's unmock is in place. The module registry is reset first, which is why this file's import
 * evaluates them over the real library. The reset also gives this file a store of its own with no temporary directory, which is why no row here saves a
 * record.
 */
vi.hoisted(() => vi.resetModules())
vi.unmock('@homebridge/ciao')

type InvokeHandler = (msg: any) => unknown

const buses: { connection: EventEmitter, invoke: Mock }[] = []
let invokeHandler: InvokeHandler = () => undefined

// Advertiser.ts calls systemBus() through dbus-native's default export, so a spy there catches every bus it opens
function fakeSystemBus(): MessageBus {
  const connection = Object.assign(new EventEmitter(), {
    stream: {
      destroy: vi.fn(),
    },
  })
  process.nextTick(() => connection.emit('connect'))

  const bus = {
    connection,
    invoke: vi.fn(async (msg: any) => invokeHandler(msg)),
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
      expect(CiaoAdvertiser.ff()).toEqual(0)
      expect(CiaoAdvertiser.ff(PairingFeatureFlag.SUPPORTS_HARDWARE_AUTHENTICATION)).toEqual(1)
      expect(CiaoAdvertiser.ff(PairingFeatureFlag.SUPPORTS_SOFTWARE_AUTHENTICATION)).toEqual(2)
      expect(CiaoAdvertiser.ff(
        PairingFeatureFlag.SUPPORTS_HARDWARE_AUTHENTICATION,
        PairingFeatureFlag.SUPPORTS_SOFTWARE_AUTHENTICATION,
      )).toEqual(3)
    })

    it('should correctly format status flags', () => {
      expect(CiaoAdvertiser.sf()).toEqual(0)

      expect(CiaoAdvertiser.sf(StatusFlag.NOT_PAIRED)).toEqual(1)
      expect(CiaoAdvertiser.sf(StatusFlag.NOT_JOINED_WIFI)).toEqual(2)
      expect(CiaoAdvertiser.sf(StatusFlag.PROBLEM_DETECTED)).toEqual(4)

      expect(CiaoAdvertiser.sf(StatusFlag.NOT_PAIRED, StatusFlag.NOT_JOINED_WIFI)).toEqual(3)
      expect(CiaoAdvertiser.sf(StatusFlag.NOT_PAIRED, StatusFlag.PROBLEM_DETECTED)).toEqual(5)
      expect(CiaoAdvertiser.sf(StatusFlag.NOT_JOINED_WIFI, StatusFlag.PROBLEM_DETECTED)).toEqual(6)

      expect(CiaoAdvertiser.sf(StatusFlag.NOT_PAIRED, StatusFlag.NOT_JOINED_WIFI, StatusFlag.PROBLEM_DETECTED)).toEqual(7)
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
    const destroyService = vi.spyOn(service, 'destroy')

    try {
      expect((second as any).responder).toBe(responder) // the reason shutdown() alone is not enough

      await first.destroy()

      expect(destroyService).toHaveBeenCalledTimes(1)
      expect(service.destroyed).toBe(true)
    } finally {
      await first.destroy()
      await second.destroy()
    }
  })

  it('should only destroy the service once when destroy is called again', async () => {
    const advertiser = new CiaoAdvertiser(accessoryInfo('AA:BB:CC:DD:EE:03', 'Destroy Test Three'))
    const destroyService = vi.spyOn((advertiser as any).advertisedService, 'destroy')
    const shutdown = vi.spyOn((advertiser as any).responder, 'shutdown')

    await Promise.all([
      advertiser.destroy(),
      advertiser.destroy(),
    ])
    await advertiser.destroy()

    expect(destroyService).toHaveBeenCalledTimes(1)
    expect(shutdown).toHaveBeenCalledTimes(1)
  })

  it('should release the shared responder when the destroy of its service rejects, and reject its own destroy with that failure', async () => {
    const advertiser = new CiaoAdvertiser(accessoryInfo('AA:BB:CC:DD:EE:04', 'Destroy Test Four'))
    const service = (advertiser as any).advertisedService
    const failure = new Error('The service could not send its goodbye.')
    const destroyService = vi.spyOn(service, 'destroy').mockRejectedValue(failure)
    const shutdown = vi.spyOn((advertiser as any).responder, 'shutdown')

    try {
      await expect(advertiser.destroy()).rejects.toBe(failure)

      expect(shutdown).toHaveBeenCalledTimes(1)

      await expect(advertiser.destroy()).rejects.toBe(failure)

      expect(destroyService).toHaveBeenCalledTimes(1)
      expect(shutdown).toHaveBeenCalledTimes(1)
    } finally {
      destroyService.mockRestore()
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
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const plain = advertiser()
      await plain.startAdvertising()
      expect(warn).not.toHaveBeenCalled()

      const info = AccessoryInfo.create('AA:BB:CC:DD:EE:05')
      info.displayName = 'Bridge 1.2'
      const dotted = new BonjourHAPAdvertiser(info)
      dotted.initPort(51826)
      await dotted.startAdvertising()

      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[Bridge 1.2] The name contains a dot'))

      // the ciao advertiser handles a dot itself, so it stays quiet
      const ciaoAdvertiser = new CiaoAdvertiser(info)
      await ciaoAdvertiser.destroy()
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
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

    expect(second).not.toBe(first)
    expect(first.stop).toHaveBeenCalledTimes(1)
    expect(first.destroy).toHaveBeenCalledTimes(1)
    expect(second.stop).not.toHaveBeenCalled()
    expect(second.destroy).not.toHaveBeenCalled()
    expect(bonjour.destroy).not.toHaveBeenCalled()
    expect((instance as any).advertisement).toBe(second)
    // the old advertisement was stopped before the new one was published
    expect(first.stop.mock.invocationCallOrder[0]).toBeLessThan(bonjour.publish.mock.invocationCallOrder[1])
  })

  it('should resolve destroy only after the goodbye was sent', async () => {
    const instance = advertiser()
    const bonjour = (instance as any).bonjour
    await instance.startAdvertising()
    const advertisement = (instance as any).advertisement

    const destroyed = instance.destroy()
    expect(destroyed).toBeInstanceOf(Promise)
    expect(bonjour.destroy).not.toHaveBeenCalled() // the goodbye is still on its way

    await destroyed
    expect(advertisement.stop).toHaveBeenCalledTimes(1)
    expect(advertisement.destroy).toHaveBeenCalledTimes(1)
    expect(bonjour.destroy).toHaveBeenCalledTimes(1)

    await instance.destroy()
    expect(bonjour.destroy).toHaveBeenCalledTimes(1)
  })

  it('should refuse to advertise once it was destroyed', async () => {
    const instance = advertiser()
    await instance.destroy()

    expect(() => instance.startAdvertising()).toThrow('destroyed bonjour instance')
  })
})

describe('DBusInvokeError', () => {
  it('should take the D-Bus error name from a dbus-native DBusError', () => {
    const error = new DBusInvokeError(dbusError('org.freedesktop.DBus.Error.AccessDenied', 'Access denied'))

    expect(error.errorName).toEqual('org.freedesktop.DBus.Error.AccessDenied')
    expect(error.message).toEqual('Access denied')
  })
})

describe('D-Bus advertisers', () => {
  beforeEach(() => {
    buses.length = 0
    invokeHandler = () => undefined
    vi.spyOn(dbus, 'systemBus').mockImplementation(fakeSystemBus)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('should listen for handlerError on every system bus it opens', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(new AvahiAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF'))).toBeInstanceOf(AvahiAdvertiser)
      expect(new ResolvedAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF'))).toBeInstanceOf(ResolvedAdvertiser)

      expect(buses).toHaveLength(2)
      for (const bus of buses) {
        expect(bus.connection.listenerCount('handlerError')).toEqual(1)
        bus.connection.emit('handlerError', new Error('Rejected send message'))
      }
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Rejected send message'))
    } finally {
      warn.mockRestore()
    }
  })

  it('should warn about a connection error on every system bus it opens instead of crashing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(new AvahiAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF'))).toBeInstanceOf(AvahiAdvertiser)
      expect(new ResolvedAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF'))).toBeInstanceOf(ResolvedAdvertiser)
      await new Promise(resolve => process.nextTick(resolve)) // the fake buses connect on the next tick

      expect(buses).toHaveLength(2)
      for (const bus of buses) {
        expect(() => bus.connection.emit('error', new Error('read ECONNRESET'))).not.toThrow()
      }
      expect(warn).toHaveBeenCalledTimes(2)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('read ECONNRESET'))
    } finally {
      warn.mockRestore()
    }
  })

  it('should not warn when the system bus cannot be reached while checking availability', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const available = AvahiAdvertiser.isAvailable()
      // fails before the fake bus connects on the next tick
      buses[0].connection.emit('error', new Error('connect ENOENT /var/run/dbus/system_bus_socket'))
      await expect(available).resolves.toBe(false)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('should read MulticastDNS from systemd-resolved as a plain value', async () => {
    invokeHandler = msg => msg.member === 'Get'
      ? 'yes'
      : undefined
    await expect(ResolvedAdvertiser.isAvailable()).resolves.toBe(true)

    invokeHandler = msg => msg.member === 'Get'
      ? 'no'
      : undefined
    await expect(ResolvedAdvertiser.isAvailable()).resolves.toBe(false)
  })

  it('should log a failed systemd-resolved update instead of rejecting', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      invokeHandler = () => '/org/freedesktop/resolve1/dnssd/1'
      const advertiser = new ResolvedAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF'))
      advertiser.initPort(51826)
      await advertiser.startAdvertising()

      // systemd-resolved went away, as it does while it restarts
      invokeHandler = () => {
        throw dbusError('org.freedesktop.DBus.Error.ServiceUnknown', 'The name is not activatable')
      }

      await expect(advertiser.updateAdvertisement()).resolves.toBeUndefined()
      expect(error).toHaveBeenCalledWith(expect.stringContaining('Failed to update systemd-resolved advertisement'))
      expect(error).toHaveBeenCalledWith(expect.stringContaining('The name is not activatable'))
    } finally {
      error.mockRestore()
    }
  })

  describe('avahi entry groups', () => {
    let calls: string[]
    let groups: number

    beforeEach(() => {
      calls = []
      groups = 0
      vi.spyOn(console, 'warn').mockImplementation(() => undefined) // the fake bus has no StateChanged signal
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

      expect(calls).toEqual([
        'new /group1',
        'AddService /group1',
        'Commit /group1',
        'Free /group1',
        'new /group2',
        'AddService /group2',
        'Commit /group2',
      ])
      expect((advertiser as any).path).toEqual('/group2')
    })

    it('should not keep an entry group the service could not be added to', async () => {
      const advertiser = avahi(true)

      await expect(advertiser.startAdvertising()).rejects.toThrow('Local name collision')

      expect(calls).toEqual(['new /group1', 'AddService /group1', 'Free /group1'])
      expect((advertiser as any).path).toBeUndefined()

      // a later txt update has no group to go to, so it does not touch the bus
      await advertiser.updateAdvertisement()
      expect(calls).toHaveLength(3)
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
    expect(calls).toEqual([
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

    const body = buses[0].invoke.mock.calls[0][0].body
    expect(body[0]).toEqual('AA_BB_CC_DD_EE_FF') // the id has to be a valid file name
    expect(body[1]).toEqual('TV/AVR 50%% Light') // "%" starts a specifier in the name template
  })

  it('should point at the mDNS wiki when systemd-resolved refuses permission', async () => {
    invokeHandler = () => {
      throw dbusError('org.freedesktop.DBus.Error.AccessDenied', 'Access denied')
    }
    const advertiser = new ResolvedAdvertiser(AccessoryInfo.create('AA:BB:CC:DD:EE:FF'))
    advertiser.initPort(51826)

    await expect(advertiser.startAdvertising()).rejects.toThrow('Permissions issue')
  })
})
