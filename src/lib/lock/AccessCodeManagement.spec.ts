import type { AccessCodeManagementDelegate, StoredAccessCode } from './AccessCodeManagement.js'

import { Buffer } from 'node:buffer'
import process from 'node:process'
import { inspect } from 'node:util'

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

/** The name an operation has in the set. */
function operationName(operation: AccessCodeOperation): string | undefined {
  return Object.entries(AccessCodeOperation).find(([, value]) => value === operation)?.[0]
}

/** A lock which holds its codes itself, and records what its delegate is asked. Each added code gets the next identifier from 20 on. */
function cloudLock(delegate: Partial<AccessCodeManagementDelegate> = {}, accessCodes: StoredAccessCode[] = [
  { identifier: 7, accessCode: '1234' },
]) {
  const calls: string[] = []
  let next = 20
  const full: AccessCodeManagementDelegate = {
    prepareRequest: (operation) => {
      calls.push(`prepare ${operationName(operation)}`)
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

const HOUR = 60 * 60 * 1000

/** A code list with a repeated identifier and identifiers which are not whole numbers of 0 or more, the codes it leaves held, and the one warning it raises. */
const UNEVEN_LIST: StoredAccessCode[] = [
  { identifier: 1, accessCode: '1111' },
  { identifier: 1, accessCode: '2222' },
  { identifier: -1, accessCode: '3333' },
  { identifier: 1.5, accessCode: '4444' },
  { identifier: 3, accessCode: '5555' },
]
const UNEVEN_LIST_TAKEN: StoredAccessCode[] = [
  { identifier: 1, accessCode: '2222' },
  { identifier: 3, accessCode: '5555' },
]
const UNEVEN_LIST_WARNING = '[Access Code] HAP-NodeJS skips the codes under the identifiers -1 and 1.5 in the access code list, because an identifier must be '
  + 'a whole number of 0 or more. The access code list repeats the identifier 1, and HAP-NodeJS keeps the last code under a repeated identifier.'

/**
 * Reads a code list holding the given identifier beside `3:'5555'` through the constructor and through setAccessCodes, each throwing nothing and holding
 * `3:'5555'` alone, and answers the warnings they print.
 */
function skippedListWarnings(identifier: unknown): unknown[] {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const accessCodes: StoredAccessCode[] = [
    { identifier: identifier as number, accessCode: '3333' },
    { identifier: 3, accessCode: '5555' },
  ]
  const held = [
    { identifier: 3, accessCode: '5555' },
  ]
  const management = seeded()
  let built: AccessCodeManagement | undefined

  expect(() => {
    built = new AccessCodeManagement({ accessCodes })
  }).not.toThrow()
  expect(() => management.setAccessCodes(accessCodes)).not.toThrow()
  expect(built?.getAccessCodes()).toEqual(held)
  expect(management.getAccessCodes()).toEqual(held)

  const warnings = warn.mock.calls.map(([line]) => line)
  warn.mockRestore()
  return warnings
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

    it('should name each operation of a write once, with no name read back from its number', () => {
      expect(AccessCodeOperation).toStrictEqual({
        LIST: 1,
        READ: 2,
        ADD: 3,
        UPDATE: 4,
        REMOVE: 5,
      })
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

    it('should fail a write the delegate throws in, and keep the codes it changed before', async () => {
      const { management, configurationState } = cloudLock({
        handleAddRequest: async (accessCode) => {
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
    })

    it('should answer as failed a code the delegate gives an identifier another code has', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { management } = cloudLock({
        handleAddRequest: async () => ({ identifier: 7 }),
      })

      expect(status(await write(management, '010103 0206 020435363738'))).toBe(AccessCodeResponseStatus.UNKNOWN)
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
      ])
      expect(warn).toHaveBeenCalledExactlyOnceWith('[Access Code] The access code delegate answered an add with the identifier 7, but another code holds that '
        + 'identifier. The code is answered as failed.')
      warn.mockRestore()
    })

    it('should open each warning with the name of its service, or Access Code on the service it builds', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const delegate: AccessCodeManagementDelegate = {
        handleAddRequest: async () => ({ status: AccessCodeResponseStatus.SUCCESS }),
        handleUpdateRequest: async () => undefined,
        handleRemoveRequest: async () => undefined,
      }

      const built = new AccessCodeManagement({ delegate })
      const named = new AccessCodeManagement({
        delegate,
        service: new Service.AccessCode('Keypad'),
      })

      expect(status(await write(built, '010103 0206 020435363738'))).toBe(AccessCodeResponseStatus.UNKNOWN)
      expect(status(await write(named, '010103 0206 020435363738'))).toBe(AccessCodeResponseStatus.UNKNOWN)
      expect(warn.mock.calls).toEqual([
        ['[Access Code] The access code delegate answered an add with success but no identifier. The code is answered as failed.'],
        ['[Keypad] The access code delegate answered an add with success but no identifier. The code is answered as failed.'],
      ])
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

    it('should abort the signal once HAP-NodeJS stops waiting, and ask for no change after that', async () => {
      const first = deferred<{ identifier: number }>()
      let signal: AbortSignal | undefined
      const { management, calls } = cloudLock({
        handleAddRequest: async (accessCode, given) => {
          calls.push(`add ${accessCode}`)
          signal = given
          return first.promise
        },
      })

      const pending = write(management, '010103 0206 020435363738  0000 0206 020439393939')
      await vi.advanceTimersByTimeAsync(8999)
      expect(signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(signal?.aborted).toBe(true)

      // the change already asked for finishes, and the next code is not asked for
      first.resolve({ identifier: 20 })
      await expect(pending).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT)
      expect(calls).toEqual(['prepare ADD', 'add 5678'])
      expect(management.getAccessCodes().map(code => code.accessCode)).toEqual(['1234', '5678'])
    })

    it('should abort the signal of a write the delegate has not answered when destroyed', async () => {
      const first = deferred<{ identifier: number }>()
      let signal: AbortSignal | undefined
      const { management } = cloudLock({
        handleAddRequest: async (_accessCode, given) => {
          signal = given
          return first.promise
        },
      })

      const pending = write(management, '010103 0206 020435363738')
      await vi.advanceTimersByTimeAsync(0)
      management.destroy()
      expect(signal?.aborted).toBe(true)
      first.resolve({ identifier: 20 })
      await pending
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

    it('should skip an identifier which is not a whole number of 0 or more and keep the last code of a repeated one, warning once and throwing nothing', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const management = seeded()
      const configurationState = () => management.getService().getCharacteristic(Characteristic.ConfigurationState).value

      expect(() => management.setAccessCodes(UNEVEN_LIST)).not.toThrow()
      expect(management.getAccessCodes()).toEqual(UNEVEN_LIST_TAKEN)
      expect(warn).toHaveBeenCalledExactlyOnceWith(UNEVEN_LIST_WARNING)
      expect(configurationState()).toBe(1)

      vi.advanceTimersByTime(HOUR)
      management.setAccessCodes([
        { identifier: 4, accessCode: '6666' },
      ])
      expect(warn).toHaveBeenCalledOnce()
      warn.mockRestore()
    })

    it('should read the code list given to the constructor as it reads one given here, a clean list warning nothing', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const management = new AccessCodeManagement({ accessCodes: UNEVEN_LIST })

      expect(management.getAccessCodes()).toEqual(UNEVEN_LIST_TAKEN)
      expect(warn).toHaveBeenCalledExactlyOnceWith(UNEVEN_LIST_WARNING)

      expect(seeded().getAccessCodes()).toHaveLength(3)
      expect(warn).toHaveBeenCalledOnce()
      warn.mockRestore()
    })

    it('should warn of a code list with a skipped identifier only once in the hour, and then with the count of such lists since the last warning', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const management = seeded()
      const skipped = '[Access Code] HAP-NodeJS skips the code under the identifier -1 in the access code list, because an identifier must be a whole number '
        + 'of 0 or more.'

      management.setAccessCodes([
        { identifier: -1, accessCode: '3333' },
      ])
      vi.advanceTimersByTime(HOUR - 1)
      management.setAccessCodes([
        { identifier: -1, accessCode: '3333' },
        { identifier: 2, accessCode: '4444' },
      ])
      expect(warn).toHaveBeenCalledOnce()

      vi.advanceTimersByTime(1)
      management.setAccessCodes([
        { identifier: -1, accessCode: '3333' },
      ])
      expect(warn.mock.calls).toEqual([
        [skipped],
        [`${skipped} HAP-NodeJS has read 2 such lists since the last warning.`],
      ])
      warn.mockRestore()
    })

    it('should skip an identifier which is not a number, its warning showing it with its type', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const management = seeded()

      management.setAccessCodes([
        { identifier: '3' as unknown as number, accessCode: '5555' },
      ])
      expect(management.getAccessCodes()).toEqual([])
      expect(warn).toHaveBeenCalledExactlyOnceWith('[Access Code] HAP-NodeJS skips the code under the identifier \'3\' in the access code list, because an '
        + 'identifier must be a whole number of 0 or more.')
      warn.mockRestore()
    })

    it('should skip an identifier whose inspect hook throws without running the hook, and throw nothing', () => {
      const warnings = skippedListWarnings({
        [inspect.custom]: () => {
          throw new Error('The inspect hook ran.')
        },
      })

      expect(warnings).toEqual(Array.from({ length: 2 }, () => expect.stringMatching(/^\[Access Code\] HAP-NodeJS skips the code under the identifier \{/)))
    })

    it('should name once an identifier several skipped entries share, counting the codes by entry', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      seeded().setAccessCodes([
        { identifier: -1, accessCode: '3333' },
        { identifier: -1, accessCode: '4444' },
      ])
      expect(warn).toHaveBeenCalledExactlyOnceWith('[Access Code] HAP-NodeJS skips the codes under the identifier -1 in the access code list, because an '
        + 'identifier must be a whole number of 0 or more.')
      warn.mockRestore()
    })

    it('should skip an identifier whose tag cannot be read, naming it as inspect renders it or by a constant text, and throw nothing', () => {
      const warnings = skippedListWarnings({
        get [Symbol.toStringTag](): string {
          throw new Error('The tag cannot be read.')
        },
      })

      // inspect cannot render this identifier on Node 22, the one engine on which the constant text prints
      const named = process.versions.node.startsWith('22.')
        ? /^\[Access Code\] HAP-NodeJS skips the code under the identifier a value that could not be rendered in the access code list, /
        : /^\[Access Code\] HAP-NodeJS skips the code under the identifier \S/

      expect(warnings).toEqual(Array.from({ length: 2 }, () => expect.stringMatching(named)))
    })
  })
})
