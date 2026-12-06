import type { AccessCodeManagementDelegate, StoredAccessCode } from './AccessCodeManagement.js'

import { Buffer } from 'node:buffer'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildEmitterConnection } from '../../test-utils/connectionFixtures.js'
import { Characteristic } from '../Characteristic.js'
import { HAPStatus } from '../HAPServer.js'
import { Service } from '../Service.js'
import { HapStatusError } from '../util/hapStatusError.js'
import * as tlv from '../util/tlv.js'
import { AccessCodeManagement, AccessCodeManagementEvent, AccessCodeOperation, AccessCodeResponseStatus } from './AccessCodeManagement.js'

// The expected bytes are the worked examples of https://github.com/rednblkx/homekit-lock-access-code, which was
// reverse engineered against a real Home app.
function hex(text: string): string {
  return text.replace(/\s+/g, '')
}

async function write(management: AccessCodeManagement, request: string): Promise<string> {
  const response = await management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint).handleSetRequest(Buffer.from(hex(request), 'hex').toString('base64'))
  return Buffer.from(response as string, 'base64').toString('hex')
}

function seeded(): AccessCodeManagement {
  return new AccessCodeManagement({
    accessCodes: [
      { identifier: 0, accessCode: '1234' },
      { identifier: 1, accessCode: '56789' },
      { identifier: 2, accessCode: '2468' },
    ],
  })
}

/** The identifier and the status of every result in a response. */
function answers(response: string): { identifier?: number, status: number }[] {
  const entries = tlv.decodeWithLists(Buffer.from(response, 'hex'))[0x03]
  return (entries === undefined
    ? []
    : Array.isArray(entries)
      ? entries
      : [entries]).map((entry) => {
    const fields = tlv.decode(entry)
    return {
      identifier: fields[0x01]
        ? tlv.readVariableUIntLE(fields[0x01])
        : undefined,
      status: fields[0x04][0],
    }
  })
}

/** A lock which holds its codes itself, and records what its delegate is asked. Each added code gets the next identifier from 20 on. */
function cloudLock(delegate: Partial<AccessCodeManagementDelegate> = {}, accessCodes: StoredAccessCode[] = [
  { identifier: 7, accessCode: '1234' },
]) {
  const calls: string[] = []
  let next = 20
  const full: AccessCodeManagementDelegate = {
    prepareRequest: (operation) => {
      calls.push(`prepare ${AccessCodeOperation[operation]}`)
    },
    handleAddRequest: async (accessCode) => {
      calls.push(`add ${accessCode}`)
      return { identifier: next++ }
    },
    handleUpdateRequest: async (identifier, accessCode) => {
      calls.push(`update ${identifier} ${accessCode}`)
    },
    handleRemoveRequest: async (identifier) => {
      calls.push(`remove ${identifier}`)
    },
    ...delegate,
  }
  const management = new AccessCodeManagement({ accessCodes, delegate: full })
  const configurationState = () => management.getService().getCharacteristic(Characteristic.ConfigurationState).value
  return { management, calls, configurationState }
}

function deferred<T = void>(): { promise: Promise<T>, resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** The status of the first result in a response. */
function status(response: string): number {
  return Number.parseInt(response.slice(-2), 16)
}

describe('AccessCodeManagement', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('the service', () => {
    it('should create its own service and publish the supported configuration', () => {
      const management = new AccessCodeManagement()
      const service = management.getService()

      expect(service.UUID).toBe(Service.AccessCode.UUID)
      const configuration = service.getCharacteristic(Characteristic.AccessCodeSupportedConfiguration).value as string
      // digits only, 4 to 8 long, 16 codes
      expect(Buffer.from(configuration, 'base64').toString('hex')).toBe('010101020104030108040110')
      expect(service.getCharacteristic(Characteristic.ConfigurationState).value).toBe(0)
    })

    it('should use the given service and limits', () => {
      const service = new Service.AccessCode('Keypad')
      const management = new AccessCodeManagement({
        service,
        minimumLength: 6,
        maximumLength: 6,
        maximumAccessCodes: 3,
      })

      expect(management.getService()).toBe(service)
      const configuration = service.getCharacteristic(Characteristic.AccessCodeSupportedConfiguration).value as string
      expect(Buffer.from(configuration, 'base64').toString('hex')).toBe('010101020106030106040103')
    })

    it('should stop answering after destroy', async () => {
      const management = seeded()
      management.destroy()

      // without the handler nothing is answered and no code changes
      await management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint).handleSetRequest('AQEB')
      expect(management.getAccessCodes()).toHaveLength(3)
    })
  })

  describe('the control point', () => {
    it('should add a code and answer with its identifier', async () => {
      const management = new AccessCodeManagement({
        accessCodes: [
          { identifier: 0, accessCode: '0000' },
        ],
      })

      expect(await write(management, '010103 0206 020431323334')).toBe(hex('010103 030f 010101 020431323334 030100 040100'))
      expect(management.getAccessCodes()).toEqual([
        { identifier: 0, accessCode: '0000' },
        { identifier: 1, accessCode: '1234' },
      ])
      expect(management.hasAccessCode('1234')).toBe(true)
      expect(management.hasAccessCode('4321')).toBe(false)
    })

    it('should list every code in one answer, split by empty entries', async () => {
      expect(await write(seeded(), '010101')).toBe(hex(`010101
        030f 010100 020431323334 030100 040100  0000
        0310 010101 02053536373839 030100 040100  0000
        030f 010102 020432343638 030100 040100`))
    })

    it('should answer a list on an empty lock with only the operation', async () => {
      expect(await write(new AccessCodeManagement(), '010101')).toBe('010101')
    })

    it('should read several codes asked for in one request', async () => {
      expect(await write(seeded(), '010102 0203 010100 0000 0203 010101 0000 0203 010102')).toBe(hex(`010102
        030f 010100 020431323334 030100 040100  0000
        0310 010101 02053536373839 030100 040100  0000
        030f 010102 020432343638 030100 040100`))
    })

    it('should answer "does not exist" for an unknown identifier', async () => {
      expect(await write(seeded(), '010102 0203 010107')).toBe(hex('010102 0309 010107 030100 040109'))
    })

    it('should remove a code, answer with it, and reuse its identifier', async () => {
      const management = seeded()

      expect(await write(management, '010105 0203 010102')).toBe(hex('010105 030f 010102 020432343638 030100 040100'))
      expect(management.getAccessCodes()).toHaveLength(2)
      // the Home app changes a code by removing it and adding the new one
      expect(await write(management, '010103 0206 020439393939')).toBe(hex('010103 030f 010102 020439393939 030100 040100'))
    })

    it('should update a code in place', async () => {
      const management = seeded()

      expect(await write(management, '010104 0209 010101 020439393939')).toBe(hex('010104 030f 010101 020439393939 030100 040100'))
      expect(management.getAccessCodes()[1]).toEqual({ identifier: 1, accessCode: '9999' })
    })

    it('should refuse codes which cannot be stored, and store nothing', async () => {
      const management = new AccessCodeManagement({
        maximumAccessCodes: 2,
        accessCodes: [
          { identifier: 0, accessCode: '1234' },
        ],
      })
      const add = (code: string) => write(management, `010103 02${(code.length + 2).toString(16).padStart(2, '0')} 02${code.length.toString(16).padStart(2, '0')}${Buffer.from(code).toString('hex')}`)

      expect(status(await add('1234'))).toBe(AccessCodeResponseStatus.DUPLICATE)
      expect(status(await add('123'))).toBe(AccessCodeResponseStatus.SMALLER_THAN_MINIMUM_LENGTH)
      expect(status(await add('123456789'))).toBe(AccessCodeResponseStatus.LARGER_THAN_MAXIMUM_LENGTH)
      expect(status(await add('12a4'))).toBe(AccessCodeResponseStatus.INVALID_CHARACTER)
      expect(status(await add('5555'))).toBe(AccessCodeResponseStatus.SUCCESS)
      expect(status(await add('6666'))).toBe(AccessCodeResponseStatus.EXCEEDED_MAXIMUM_ALLOWED_ACCESS_CODES)
      expect(management.getAccessCodes().map(code => code.accessCode)).toEqual(['1234', '5555'])
    })

    it('should answer "invalid request" for an unknown operation or a broken value, and still echo the operation', async () => {
      const management = seeded()

      expect(await write(management, '010109')).toBe(hex('010109 0306 030100 040108'))
      expect(status(await write(management, '0105ff'))).toBe(AccessCodeResponseStatus.INVALID_REQUEST)
      expect(management.getAccessCodes()).toHaveLength(3)
    })

    it('should hand an answer to the controller which wrote, and keep it from other controllers and the cache', async () => {
      const controlPoint = seeded().getService().getCharacteristic(Characteristic.AccessCodeControlPoint)
      const writer = buildEmitterConnection()
      const other = buildEmitterConnection()

      const answer = await controlPoint.handleSetRequest(Buffer.from(hex('010101'), 'hex').toString('base64'), writer) as string
      // the list carries the codes themselves
      expect(Buffer.from(answer, 'base64').toString('hex')).toContain(Buffer.from('56789').toString('hex'))

      expect(await controlPoint.handleGetRequest(writer)).toBe(answer)
      expect(await controlPoint.handleGetRequest(other)).toBe('')
      expect(controlPoint.value).toBe('')
      expect(Characteristic.serialize(controlPoint).value).toBeNull()
      expect(controlPoint.props).toMatchObject({ transient: true, sensitive: true })
    })
  })

  describe('changes', () => {
    it('should raise the configuration state and emit the codes after a change', async () => {
      const management = new AccessCodeManagement()
      const listener = vi.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await write(management, '010103 0206 020431323334')
      expect(management.getService().getCharacteristic(Characteristic.ConfigurationState).value).toBe(1)
      expect(listener).not.toHaveBeenCalled() // not in sync with the HAP request

      vi.runAllTimers()
      expect(listener).toHaveBeenCalledExactlyOnceWith([
        { identifier: 0, accessCode: '1234' },
      ])
    })

    it('should not count a list, a read or a refused write as a change', async () => {
      const management = seeded()
      const listener = vi.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await write(management, '010101')
      await write(management, '010102 0203 010100')
      await write(management, '010103 0206 020431323334') // a duplicate
      await write(management, '010105 0203 010109') // does not exist
      vi.runAllTimers()

      expect(management.getService().getCharacteristic(Characteristic.ConfigurationState).value).toBe(0)
      expect(listener).not.toHaveBeenCalled()
    })

    it('should emit the codes of each write, not the state when the timer fires', async () => {
      const management = new AccessCodeManagement()
      const listener = vi.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await write(management, '010103 0206 020431323334')
      await write(management, '010103 0206 020435353535')
      vi.runAllTimers()

      expect(listener).toHaveBeenNthCalledWith(1, [
        { identifier: 0, accessCode: '1234' },
      ])
      expect(listener).toHaveBeenNthCalledWith(2, [
        { identifier: 0, accessCode: '1234' },
        { identifier: 1, accessCode: '5555' },
      ])
    })
  })

  describe('a delegate', () => {
    it('should add a code through the delegate and answer with the identifier the delegate gives', async () => {
      const { management, calls, configurationState } = cloudLock()
      const listener = vi.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      expect(await write(management, '010103 0206 020435363738')).toBe(hex('010103 030f 010114 020435363738 030100 040100'))
      expect(calls).toEqual(['prepare ADD', 'add 5678'])
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      expect(configurationState()).toBe(1)
      vi.runAllTimers()
      expect(listener).toHaveBeenCalledOnce()
    })

    it('should check each code before the delegate, and go on after a status the delegate answers', async () => {
      const { management, calls } = cloudLock({
        handleAddRequest: async accessCode => accessCode === '5678'
          ? { status: AccessCodeResponseStatus.EXCEEDED_MAXIMUM_ALLOWED_ACCESS_CODES }
          : { identifier: 30 },
      })

      const response = await write(management, `010103
        0204 020231320000
        0206 020431323334  0000
        0206 020435363738  0000
        0206 020439393939`)

      expect(answers(response)).toEqual([
        { status: AccessCodeResponseStatus.SMALLER_THAN_MINIMUM_LENGTH },
        { status: AccessCodeResponseStatus.DUPLICATE },
        { status: AccessCodeResponseStatus.EXCEEDED_MAXIMUM_ALLOWED_ACCESS_CODES },
        { identifier: 30, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual(['prepare ADD'])
      expect(management.getAccessCodes().map(code => code.identifier)).toEqual([7, 30])
    })

    it('should change and remove a code through the delegate, and only once the delegate has done it', async () => {
      const { management, calls } = cloudLock()

      expect(answers(await write(management, '010104 0209 010107 020434333231'))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '4321' },
      ])

      expect(answers(await write(management, '010105 0203 010163'))).toEqual([
        { identifier: 99, status: AccessCodeResponseStatus.DOES_NOT_EXIST },
      ])
      expect(answers(await write(management, '010105 0203 010107'))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(management.getAccessCodes()).toEqual([])
      expect(calls).toEqual([
        'prepare UPDATE',
        'update 7 4321',
        'prepare REMOVE',
        'prepare REMOVE',
        'remove 7',
      ])
    })

    it('should keep a code the delegate did not change or remove', async () => {
      const { management } = cloudLock({
        handleUpdateRequest: async () => AccessCodeResponseStatus.UNKNOWN,
        handleRemoveRequest: async () => AccessCodeResponseStatus.UNKNOWN,
      })

      expect(status(await write(management, '010104 0209 010107 020434333231'))).toBe(AccessCodeResponseStatus.UNKNOWN)
      expect(status(await write(management, '010105 0203 010107'))).toBe(AccessCodeResponseStatus.UNKNOWN)
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
      ])
    })

    it('should answer a list and a read from the codes it holds, after prepareRequest', async () => {
      const lock = cloudLock({
        prepareRequest: () => lock.management.setAccessCodes([
          { identifier: 9, accessCode: '2468' },
        ]),
      })

      expect(answers(await write(lock.management, '010101'))).toEqual([
        { identifier: 9, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(answers(await write(lock.management, '010102 0203 010107'))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.DOES_NOT_EXIST },
      ])
      expect(lock.calls).toEqual([])
    })

    it('should answer a write with the status of a HapStatusError which prepareRequest throws, and ask for nothing', async () => {
      const { management, calls } = cloudLock({
        prepareRequest: () => {
          throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        },
      })

      await expect(write(management, '010103 0206 020435363738')).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(calls).toEqual([])
      expect(management.getAccessCodes()).toHaveLength(1)
    })

    it('should fail a write the delegate throws in, and keep the codes it added before, for a retry to claim', async () => {
      const { management, calls, configurationState } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          if (accessCode === '9999') {
            throw new Error('the lock went away')
          }
          return { identifier: 20 }
        },
      })
      const listener = vi.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)
      management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint).on('characteristic-warning', () => {})

      await expect(write(management, '010103 0206 020435363738  0000 0206 020439393939')).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(management.getAccessCodes().map(code => code.accessCode)).toEqual(['1234', '5678'])
      expect(configurationState()).toBe(1)
      vi.runAllTimers()
      expect(listener).toHaveBeenCalledWith([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])

      // the Home app was told the write failed: its retry of the same add claims the code, without asking the lock again
      expect(answers(await write(management, '010103 0206 020435363738'))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual([
        'prepare ADD',
        'add 5678',
        'add 9999',
        'prepare ADD',
      ])

      // a code is claimed once: another add of it is a duplicate
      expect(status(await write(management, '010103 0206 020435363738'))).toBe(AccessCodeResponseStatus.DUPLICATE)
    })

    it('should take the identifier the lock gives an added code, replacing a code the codes held showed under it', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { management } = cloudLock({
        handleAddRequest: async () => ({ identifier: 7 }),
      })

      expect(status(await write(management, '010103 0206 020435363738'))).toBe(AccessCodeResponseStatus.SUCCESS)
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '5678' },
      ])
      expect(warn).toHaveBeenCalledOnce()
      warn.mockRestore()
    })

    it('should answer success for an added code which setAccessCodes already lists under the identifier the lock gives', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const lock = cloudLock({
        handleAddRequest: async () => {
          lock.management.setAccessCodes([
            { identifier: 7, accessCode: '1234' },
            { identifier: 20, accessCode: '5678' },
          ])
          return { identifier: 20 }
        },
      })

      expect(status(await write(lock.management, '010103 0206 020435363738'))).toBe(AccessCodeResponseStatus.SUCCESS)
      expect(lock.management.getAccessCodes().map(code => code.identifier)).toEqual([7, 20])
      expect(warn).not.toHaveBeenCalled()
      // setAccessCodes counted the change, and the add finds nothing left to change
      expect(lock.management.getService().getCharacteristic(Characteristic.ConfigurationState).value).toBe(1)
      warn.mockRestore()
    })

    it('should answer as failed, with a warning, a delegate answer of a form the types do not allow', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { management } = cloudLock({
        handleAddRequest: (async (accessCode: string) => accessCode === '5678'
          ? 20
          : { identifier: undefined, status: AccessCodeResponseStatus.DUPLICATE }) as never,
        handleUpdateRequest: (async () => ({ changed: true })) as never,
        handleRemoveRequest: (async () => HAPStatus.SERVICE_COMMUNICATION_FAILURE) as never,
      })

      // a bare identifier is a mistake, and a status beside an identifier left undefined is the status
      expect(answers(await write(management, '010103 0206 020435363738  0000 0206 020439393939'))).toEqual([
        { status: AccessCodeResponseStatus.UNKNOWN },
        { status: AccessCodeResponseStatus.DUPLICATE },
      ])
      expect(status(await write(management, '010104 0209 010107 020434333231'))).toBe(AccessCodeResponseStatus.UNKNOWN)
      expect(status(await write(management, '010105 0203 010107'))).toBe(AccessCodeResponseStatus.UNKNOWN)
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
      ])
      expect(warn).toHaveBeenCalledTimes(3)
      warn.mockRestore()
    })

    it('should handle one write at a time', async () => {
      const first = deferred<{ identifier: number }>()
      const { management, calls } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          return accessCode === '5678'
            ? first.promise
            : { identifier: 21 }
        },
      })

      const one = write(management, '010103 0206 020435363738')
      const two = write(management, '010103 0206 020439393939')
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toEqual(['prepare ADD', 'add 5678'])

      first.resolve({ identifier: 20 })
      await Promise.all([one, two])
      expect(calls).toEqual([
        'prepare ADD',
        'add 5678',
        'prepare ADD',
        'add 9999',
      ])
    })

    it('should leave a write to Accessory at its signal, ask for no change after that, and keep the changes which finish late', async () => {
      const second = deferred<{ identifier: number }>()
      let signal: AbortSignal | undefined
      const { management, calls, configurationState } = cloudLock({
        handleAddRequest: async (accessCode, given) => {
          calls.push(`add ${accessCode}`)
          signal = given
          return accessCode === '5678'
            ? { identifier: 20 }
            : second.promise
        },
      })
      const listener = vi.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      let settled: unknown = 'pending'
      write(management, '010103 0206 020435363738  0000 0206 020439393939  0000 0206 020434333231')
        .then(() => {
          settled = 'answered'
        }, (status: unknown) => {
          settled = status
        })
      await vi.advanceTimersByTimeAsync(8999)
      expect(signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(signal?.aborted).toBe(true)
      // Accessory's own timer answers the Home app: the write is left pending for it
      expect(settled).toBe('pending')

      // the change in progress finishes late and counts, and the third code is never asked for
      second.resolve({ identifier: 21 })
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(HAPStatus.OPERATION_TIMED_OUT)
      expect(calls).toEqual(['prepare ADD', 'add 5678', 'add 9999'])
      expect(management.getAccessCodes().map(code => code.identifier)).toEqual([7, 20, 21])
      expect(configurationState()).toBe(1)
      expect(listener).toHaveBeenCalledOnce()

      // a retry of a code the write added claims it
      expect(answers(await write(management, '010103 0206 020439393939'))).toEqual([
        { identifier: 21, status: AccessCodeResponseStatus.SUCCESS },
      ])
    })

    it('should let the next write go once a call which never finishes outlasts its signal', async () => {
      const { management } = cloudLock({
        handleAddRequest: () => new Promise(() => {}),
      })

      let settled = false
      write(management, '010103 0206 020435363738').then(() => {
        settled = true
      }, () => {
        settled = true
      })
      const list = write(management, '010101')
      await vi.advanceTimersByTimeAsync(9000)

      expect(answers(await list)).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      // the add is Accessory's to answer as timed out
      expect(settled).toBe(false)
    })

    it('should keep a change which finishes after its write ended', async () => {
      const late = deferred()
      const { management, calls, configurationState } = cloudLock({
        handleUpdateRequest: async (identifier, accessCode) => {
          calls.push(`update ${identifier} ${accessCode}`)
          await late.promise
        },
      })

      const pending = write(management, '010104 0209 010107 020434333231').catch(() => undefined)
      await vi.advanceTimersByTimeAsync(9000)
      late.resolve()
      await pending

      expect(calls).toEqual(['prepare UPDATE', 'update 7 4321'])
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '4321' },
      ])
      expect(configurationState()).toBe(1)
    })

    it('should keep removed a code whose remove finishes after its write ended, and count it', async () => {
      const late = deferred()
      const { management, calls, configurationState } = cloudLock({
        handleRemoveRequest: async (identifier) => {
          calls.push(`remove ${identifier}`)
          await late.promise
        },
      })

      const pending = write(management, '010105 0203 010107').catch(() => undefined)
      await vi.advanceTimersByTimeAsync(9000)
      late.resolve()
      await pending

      expect(calls).toEqual(['prepare REMOVE', 'remove 7'])
      expect(management.getAccessCodes()).toEqual([])
      expect(configurationState()).toBe(1)
    })

    it('should not let an add claim a code which a write the Home app was answered added', async () => {
      const { management } = cloudLock()

      expect(status(await write(management, '010103 0206 020435363738'))).toBe(AccessCodeResponseStatus.SUCCESS)
      expect(status(await write(management, '010103 0206 020435363738'))).toBe(AccessCodeResponseStatus.DUPLICATE)
    })

    it('should let no add claim a code which setAccessCodes shows the lock no longer holds', async () => {
      const late = deferred<{ identifier: number }>()
      const { management, calls } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          return late.promise
        },
      })

      const pending = write(management, '010103 0206 020435363738').catch(() => undefined)
      await vi.advanceTimersByTimeAsync(9000)
      late.resolve({ identifier: 20 })
      await pending

      // removed in the lock's own app before the retry: the retry is a new add, sent to the lock
      management.setAccessCodes([
        { identifier: 7, accessCode: '1234' },
      ])
      expect(status(await write(management, '010103 0206 020435363738'))).toBe(AccessCodeResponseStatus.SUCCESS)
      expect(calls).toEqual([
        'prepare ADD',
        'add 5678',
        'prepare ADD',
        'add 5678',
      ])
    })

    it('should let no claim hand out a code which the Home app was answered with', async () => {
      const first = deferred<{ identifier: number }>()
      let lockHolds = false
      const { management, calls } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          if (lockHolds) {
            // the lock answers the retry with the code it already holds
            return { identifier: 20 }
          }
          lockHolds = true
          return first.promise
        },
      })

      const pending = write(management, '010103 0206 020435363738').catch(() => undefined)
      await vi.advanceTimersByTimeAsync(9000)
      expect(answers(await write(management, '010103 0206 020435363738'))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])

      // the first add lands after its retry was answered: nobody else may claim the code
      first.resolve({ identifier: 20 })
      await pending
      expect(status(await write(management, '010103 0206 020435363738'))).toBe(AccessCodeResponseStatus.DUPLICATE)
    })

    it('should give a claim back when the write which made it fails', async () => {
      const { management, calls } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          if (accessCode === '9999') {
            throw new Error('the lock went away')
          }
          return { identifier: 20 }
        },
      })
      management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint).on('characteristic-warning', () => {})
      const both = '010103 0206 020435363738  0000 0206 020439393939'

      await expect(write(management, both)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      // the retry claims 5678, and fails on 9999 again: the claim goes back
      await expect(write(management, both)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(answers(await write(management, '010103 0206 020435363738'))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls.filter(call => call === 'add 5678')).toHaveLength(1)
    })

    it('should claim nothing in a write which ended before its turn to claim', async () => {
      const prepare = deferred()
      let slow = false
      const lock = cloudLock({
        prepareRequest: async () => {
          if (slow) {
            await prepare.promise
          }
        },
        handleAddRequest: async () => {
          throw new Error('the lock went away')
        },
      })
      lock.management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint).on('characteristic-warning', () => {})

      // an add whose call threw, which the lock holds since
      await expect(write(lock.management, '010103 0206 020435363738')).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      lock.management.setAccessCodes([
        { identifier: 7, accessCode: '1234' },
        { identifier: 30, accessCode: '5678' },
      ])

      // a retry whose prepare outlasts its signal claims nothing
      slow = true
      const late = write(lock.management, '010103 0206 020435363738').catch((status: unknown) => status)
      await vi.advanceTimersByTimeAsync(9000)
      prepare.resolve()
      expect(await late).toBe(HAPStatus.OPERATION_TIMED_OUT)

      slow = false
      expect(answers(await write(lock.management, '010103 0206 020435363738'))).toEqual([
        { identifier: 30, status: AccessCodeResponseStatus.SUCCESS },
      ])
    })

    it('should answer as timed out a write whose call returns after its signal aborted, and keep its code for the retry', async () => {
      const first = deferred<{ identifier: number }>()
      let calls = 0
      const { management } = cloudLock({
        handleAddRequest: async (_accessCode, signal) => {
          calls++
          // a delegate which answers what it has once its signal aborts
          signal.addEventListener('abort', () => first.resolve({ identifier: 20 }))
          return first.promise
        },
      })

      const outcome = write(management, '010103 0206 020435363738').catch((status: unknown) => status)
      await vi.advanceTimersByTimeAsync(9000)
      expect(await outcome).toBe(HAPStatus.OPERATION_TIMED_OUT)

      expect(answers(await write(management, '010103 0206 020435363738'))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(status(await write(management, '010103 0206 020435363738'))).toBe(AccessCodeResponseStatus.DUPLICATE)
      expect(calls).toBe(1)
    })

    it('should answer as failed a list whose prepareRequest is still running when destroyed, and hold no answer for it', async () => {
      const prepare = deferred()
      const { management } = cloudLock({
        prepareRequest: async () => prepare.promise,
      })
      const controlPoint = management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint)
      const writer = buildEmitterConnection()

      const outcome = controlPoint.handleSetRequest(Buffer.from(hex('010101'), 'hex').toString('base64'), writer).catch((status: unknown) => status)
      await vi.advanceTimersByTimeAsync(0)
      management.destroy()
      prepare.resolve()

      expect(await outcome).toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(await controlPoint.handleGetRequest(writer)).toBe('')
    })

    it('should drop the code of an add whose call threw at the next list which does not show it', async () => {
      let calls = 0
      const { management } = cloudLock({
        handleAddRequest: async () => {
          calls++
          throw new Error('the gateway is offline')
        },
      })
      management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint).on('characteristic-warning', () => {})

      await expect(write(management, '010103 0206 020435363738')).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      management.setAccessCodes([
        { identifier: 7, accessCode: '1234' },
      ])

      // days later someone adds the same digits in the lock's own app: the Home app's add of them is a duplicate, not a claim
      management.setAccessCodes([
        { identifier: 7, accessCode: '1234' },
        { identifier: 30, accessCode: '5678' },
      ])
      expect(status(await write(management, '010103 0206 020435363738'))).toBe(AccessCodeResponseStatus.DUPLICATE)
      expect(calls).toBe(1)
    })

    it('should let a retry claim a code the codes held show while the first add is still running', async () => {
      const first = deferred<{ identifier: number }>()
      let calls = 0
      const { management } = cloudLock({
        handleAddRequest: async () => {
          calls++
          return first.promise
        },
      })

      const pending = write(management, '010103 0206 020435363738').catch(() => undefined)
      await vi.advanceTimersByTimeAsync(9000)
      // a poll shows the code the running add stored
      management.setAccessCodes([
        { identifier: 7, accessCode: '1234' },
        { identifier: 30, accessCode: '5678' },
      ])
      expect(answers(await write(management, '010103 0206 020435363738'))).toEqual([
        { identifier: 30, status: AccessCodeResponseStatus.SUCCESS },
      ])

      // the first add lands: the code was given out, so no one else claims it
      first.resolve({ identifier: 30 })
      await pending
      expect(status(await write(management, '010103 0206 020435363738'))).toBe(AccessCodeResponseStatus.DUPLICATE)
      expect(calls).toBe(1)
    })

    it('should read an add answered with both an identifier and a status by its identifier, with a warning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { management } = cloudLock({
        handleAddRequest: async () => ({ identifier: 20, status: AccessCodeResponseStatus.DUPLICATE }) as never,
      })

      expect(answers(await write(management, '010103 0206 020435363738'))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(warn).toHaveBeenCalledOnce()
      warn.mockRestore()
    })

    it('should abort the signal of a write the delegate has not answered when destroyed, and leave the codes and the service alone after', async () => {
      const first = deferred<{ identifier: number }>()
      let signal: AbortSignal | undefined
      const { management, calls } = cloudLock({
        handleAddRequest: async (_accessCode, given) => {
          signal = given
          return first.promise
        },
      })

      const outcome = write(management, '010103 0206 020435363738').catch((status: unknown) => status)
      await vi.advanceTimersByTimeAsync(0)
      management.destroy()
      expect(signal?.aborted).toBe(true)

      // a new management takes the service over: the old one's late change and setAccessCodes do not touch it
      const successor = new AccessCodeManagement({
        service: management.getService(),
      })
      first.resolve({ identifier: 20 })
      expect(await outcome).toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      management.setAccessCodes([
        { identifier: 1, accessCode: '1111' },
      ])

      expect(calls).toEqual(['prepare ADD'])
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
      ])
      expect(successor.getService().getCharacteristic(Characteristic.ConfigurationState).value).toBe(0)
    })

    it('should release the answers held for the controllers which wrote at destroy, and not at setAccessCodes', async () => {
      const { management } = cloudLock()
      const controlPoint = management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint)
      const writer = buildEmitterConnection()
      const list = Buffer.from(hex('010101'), 'hex').toString('base64')

      await controlPoint.handleSetRequest(list, writer)
      management.setAccessCodes([
        { identifier: 9, accessCode: '2468' },
      ])
      expect(await controlPoint.handleGetRequest(writer)).not.toBe('')

      management.destroy()
      expect(await controlPoint.handleGetRequest(writer)).toBe('')
    })

    it('should answer a write it cannot read without asking the delegate', async () => {
      const { management, calls } = cloudLock()

      expect(await write(management, '0105ff')).toBe(hex('010100 0306 030100 040108'))
      expect(status(await write(management, '010109'))).toBe(AccessCodeResponseStatus.INVALID_REQUEST)
      expect(calls).toEqual([])
    })
  })

  describe('setAccessCodes', () => {
    it('should replace the codes, raising the configuration state only when they differ, and emit nothing', async () => {
      const management = seeded()
      const listener = vi.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)
      const configurationState = () => management.getService().getCharacteristic(Characteristic.ConfigurationState).value

      management.setAccessCodes(management.getAccessCodes().reverse())
      expect(configurationState()).toBe(0)

      management.setAccessCodes([
        { identifier: 5, accessCode: '0000' },
      ])
      expect(management.getAccessCodes()).toEqual([
        { identifier: 5, accessCode: '0000' },
      ])
      expect(configurationState()).toBe(1)
      vi.runAllTimers()
      expect(listener).not.toHaveBeenCalled()
    })

    it('should refuse two codes with one identifier, or an identifier which is not a whole number of 0 or more', () => {
      const management = seeded()

      expect(() => management.setAccessCodes([
        { identifier: 1, accessCode: '1111' },
        { identifier: 1, accessCode: '2222' },
      ])).toThrow()
      expect(() => management.setAccessCodes([
        { identifier: -1, accessCode: '1111' },
      ])).toThrow()
      expect(() => management.setAccessCodes([
        { identifier: 1.5, accessCode: '1111' },
      ])).toThrow()
      expect(management.getAccessCodes()).toHaveLength(3)
    })
  })
})
