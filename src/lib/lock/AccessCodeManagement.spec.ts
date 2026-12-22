import type { AccessCodeAddResult, AccessCodeManagementDelegate, StoredAccessCode } from './AccessCodeManagement.js'

import { Buffer } from 'node:buffer'
import process from 'node:process'
import { inspect } from 'node:util'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildEmitterConnection } from '../../test-utils/connectionFixtures.js'
import { deferred } from '../../test-utils/settle.js'
import { Characteristic } from '../Characteristic.js'
import { HAPStatus } from '../HAPServer.js'
import { Service } from '../Service.js'
import { HAPConnectionEvent } from '../util/eventedhttp.js'
import { HapStatusError } from '../util/hapStatusError.js'
import * as tlv from '../util/tlv.js'
import { AccessCodeManagement, AccessCodeManagementEvent, AccessCodeOperation, AccessCodeResponseStatus } from './AccessCodeManagement.js'

// The expected bytes are the worked examples of https://github.com/rednblkx/homekit-lock-access-code, which was
// reverse engineered against a real Home app.
function hex(text: string): string {
  return text.replace(/\s+/g, '')
}

async function writeText(management: AccessCodeManagement, value: string): Promise<string> {
  const response = await management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint).handleSetRequest(value)
  return Buffer.from(response as string, 'base64').toString('hex')
}

async function write(management: AccessCodeManagement, request: string): Promise<string> {
  return await writeText(management, Buffer.from(hex(request), 'hex').toString('base64'))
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

/** A lock which holds `7:'1234'` and at most the given number of codes, whose delegate adds through the call given and makes every other change. */
function limitedLock(maximumAccessCodes: number, handleAddRequest: AccessCodeManagementDelegate['handleAddRequest']): AccessCodeManagement {
  return new AccessCodeManagement({
    accessCodes: [
      { identifier: 7, accessCode: '1234' },
    ],
    maximumAccessCodes,
    delegate: {
      handleAddRequest,
      handleUpdateRequest: async () => undefined,
      handleRemoveRequest: async () => undefined,
    },
  })
}

/** Follows a write as it settles, which lets a row read at each moment of the fake clock whether it has been answered or rejected. */
function tracked(pending: Promise<string>): { settled?: { response: string } | { status: unknown } } {
  const write: { settled?: { response: string } | { status: unknown } } = {}
  pending.then((response) => {
    write.settled = { response }
  }, (status: unknown) => {
    write.settled = { status }
  })
  return write
}

/** The one warning a delegate call cut from its write prints. */
function cutWarning(call: string): string {
  return `[Access Code] The access code delegate has not answered ${call}, and the Home app was told its write timed out. Every later add, update or `
    + 'remove is answered as busy until the delegate answers or HAP-NodeJS restarts. A list or a read is answered meanwhile from the codes HAP-NodeJS '
    + 'holds, with no prepareRequest.'
}

/** The warning of a late success the codes no longer fit. */
function skippedWarning(change: string, cause: string): string {
  return `[Access Code] The access code delegate answered ${change} after its write timed out, but ${cause}. The change is not recorded.`
}

/** The warning of a timely success the codes refuse. */
function refused(change: string, cause: string): string {
  return `[Access Code] The access code delegate answered ${change}, but ${cause}. The code is answered as failed.`
}

/** The warning a change listener's throw under one of the library's own updates raises, for a listener that throws `The listener failed.` */
const LISTENER_FAILURE = 'Unhandled error thrown inside change listener for characteristic: The listener failed.'

/** The opening of the line a throw while a late answer is recorded logs. */
const LATE_RECORD_FAILURE = /^\[Access Code\] HAP-NodeJS could not record a late answer of the access code delegate: /

/** Runs the clock to the bound of a change write whose delegate call has not answered, which rejects the write as timed out. */
async function cutChange(management: AccessCodeManagement, request: string): Promise<void> {
  const change = tracked(write(management, request))

  await vi.advanceTimersByTimeAsync(8999)
  expect(change.settled).toBeUndefined()
  await vi.advanceTimersByTimeAsync(1)
  expect(change.settled).toEqual({ status: HAPStatus.OPERATION_TIMED_OUT })
  // the turn after the cut, at whose end a call still unanswered is warned of
  await vi.advanceTimersByTimeAsync(1)
}

/** The response a write tracked by {@link tracked} was answered with, which fails the row for a write not answered. */
function responseOf(pending: { settled?: { response: string } | { status: unknown } }): string {
  expect(pending.settled).toEqual({
    response: expect.any(String),
  })
  return (pending.settled as { response: string }).response
}

/**
 * Counts a delegate's calls in flight, each from its start until the promise it returns settles, or until it returns for a call that answers at once,
 * and keeps the most in flight at one time.
 */
function inFlight() {
  const flight = { now: 0, most: 0 }
  const counted = <A extends unknown[], R>(call: (...args: A) => R) => (...args: A): R => {
    flight.now++
    flight.most = Math.max(flight.most, flight.now)
    const done = () => {
      flight.now--
    }
    const result = call(...args)
    if (result instanceof Promise) {
      result.then(done, done)
    } else {
      done()
    }
    return result
  }
  return { flight, counted }
}

/** Waits the given time on the fake clock. */
async function pause(milliseconds: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, milliseconds))
}

const ADD_5678 = '010103 0206 020435363738'
const ADD_9999 = '010103 0206 020439393939'
const UPDATE_7 = '010104 0209 010107 020434333231'
const REMOVE_7 = '010105 0203 010107'
const LIST = '010101'
const READ_7 = '010102 0203 010107'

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

    it('should read an operation and an identifier each written in three bytes', async () => {
      expect(await write(seeded(), '0103020000 0205 0103010000')).toBe(hex('010102 0310 010101 02053536373839 030100 040100'))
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

    // Node's decoder reads each value below as the write it was made from, which leaves the canonical check alone to refuse it.
    it.each<[string, (value: string) => string]>([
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
    ])('should answer "invalid request" for an add in base64 %s, storing nothing, asking a delegate nothing and logging nothing', async (_, rewritten) => {
      const management = seeded()
      const cloud = cloudLock()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const value = rewritten(Buffer.from(hex(ADD_5678), 'hex').toString('base64'))

      try {
        expect(await writeText(management, value)).toBe(hex('010100 0306 030100 040108'))
        expect(await writeText(cloud.management, value)).toBe(hex('010100 0306 030100 040108'))
        expect([
          management.hasAccessCode('5678'),
          cloud.management.hasAccessCode('5678'),
          cloud.calls,
          warn.mock.calls,
        ]).toEqual([false, false, [], []])
      } finally {
        warn.mockRestore()
      }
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

    it('should release the answer it holds for the controller which wrote when destroyed', async () => {
      const management = seeded()
      const controlPoint = management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint)
      const writer = buildEmitterConnection()

      const answer = await controlPoint.handleSetRequest(Buffer.from(hex('010101'), 'hex').toString('base64'), writer) as string
      expect(answer).not.toBe('')
      expect(await controlPoint.handleGetRequest(writer)).toBe(answer)
      expect(writer.listenerCount(HAPConnectionEvent.CLOSED)).toBe(1)

      management.destroy()
      expect(await controlPoint.handleGetRequest(writer)).toBe('')
      expect(writer.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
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

    it('should answer an add whose Configuration State listener throws with the code\'s success, and report the throw as its warning', async () => {
      const { management } = cloudLock()
      const configurationState = management.getService().getCharacteristic(Characteristic.ConfigurationState)
      const warnings: string[] = []

      configurationState.on('change', () => {
        throw new Error('The listener failed.')
      })
      configurationState.on('characteristic-warning', (_type, message) => warnings.push(message))

      expect(answers(await write(management, ADD_5678))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      expect(warnings).toEqual([LISTENER_FAILURE])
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

    it('should answer an add as succeeded when the lock reported its identifier with the same code before the delegate answered', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const lock = cloudLock({
        handleAddRequest: async (accessCode) => {
          lock.management.setAccessCodes([
            ...lock.management.getAccessCodes(),
            { identifier: 20, accessCode },
          ])
          return { identifier: 20 }
        },
      })
      const listener = vi.fn()
      lock.management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      expect(answers(await write(lock.management, '010103 0206 020435363738'))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(lock.management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      expect(warn).not.toHaveBeenCalled()
      expect(lock.configurationState()).toBe(2)
      vi.runAllTimers()
      expect(listener).toHaveBeenCalledOnce()
      warn.mockRestore()
    })

    it('should answer as a duplicate an add whose code the lock reported under another identifier before the delegate answered, and hold none of it', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const lock = cloudLock({
        handleAddRequest: async () => {
          lock.management.setAccessCodes([
            { identifier: 7, accessCode: '1234' },
            { identifier: 30, accessCode: '5678' },
          ])
          return { identifier: 20 }
        },
      })
      const listener = vi.fn()
      lock.management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      expect(status(await write(lock.management, ADD_5678))).toBe(AccessCodeResponseStatus.DUPLICATE)
      expect(lock.management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
        { identifier: 30, accessCode: '5678' },
      ])
      expect(warn).toHaveBeenCalledExactlyOnceWith(refused('an add with the identifier 20', 'another identifier holds the same code'))
      expect(lock.configurationState()).toBe(1)
      vi.runAllTimers()
      expect(listener).not.toHaveBeenCalled()
      warn.mockRestore()
    })

    it('should answer an add as over the maximum when the lock reported the codes at its maximum before the delegate answered', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const reported = [
        { identifier: 7, accessCode: '1234' },
        { identifier: 30, accessCode: '1111' },
      ]
      const management = limitedLock(2, async () => {
        management.setAccessCodes(reported)
        return { identifier: 20 }
      })

      expect(status(await write(management, ADD_5678))).toBe(AccessCodeResponseStatus.EXCEEDED_MAXIMUM_ALLOWED_ACCESS_CODES)
      expect(management.getAccessCodes()).toEqual(reported)
      expect(warn).toHaveBeenCalledExactlyOnceWith(refused('an add with the identifier 20', 'the codes held are at the lock\'s maximum'))
      warn.mockRestore()
    })

    it('should answer by the add\'s own check first an add whose code and identifier the codes both refuse', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const lock = cloudLock({
        handleAddRequest: async () => {
          lock.management.setAccessCodes([
            { identifier: 7, accessCode: '1234' },
            { identifier: 30, accessCode: '5678' },
          ])
          return { identifier: 7 }
        },
      })

      expect(status(await write(lock.management, ADD_5678))).toBe(AccessCodeResponseStatus.DUPLICATE)
      expect(lock.management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
        { identifier: 30, accessCode: '5678' },
      ])
      expect(warn).toHaveBeenCalledExactlyOnceWith(refused('an add with the identifier 7', 'another identifier holds the same code'))
      warn.mockRestore()
    })

    it('should answer an update as not existing when the lock reported its identifier gone before the delegate answered, and hold nothing', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const lock = cloudLock({
        handleUpdateRequest: async () => {
          lock.management.setAccessCodes([])
        },
      })
      const listener = vi.fn()
      lock.management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      expect(answers(await write(lock.management, UPDATE_7))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.DOES_NOT_EXIST },
      ])
      expect(lock.management.getAccessCodes()).toEqual([])
      expect(warn).toHaveBeenCalledExactlyOnceWith(refused('an update of the identifier 7', 'no code is held under that identifier'))
      expect(lock.configurationState()).toBe(1)
      vi.runAllTimers()
      expect(listener).not.toHaveBeenCalled()
      warn.mockRestore()
    })

    it('should answer as a duplicate an update whose new code the lock reported under another identifier before the delegate answered', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const reported = [
        { identifier: 7, accessCode: '1234' },
        { identifier: 8, accessCode: '4321' },
      ]
      const lock = cloudLock({
        handleUpdateRequest: async () => {
          lock.management.setAccessCodes(reported)
        },
      })

      expect(answers(await write(lock.management, UPDATE_7))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.DUPLICATE },
      ])
      expect(lock.management.getAccessCodes()).toEqual(reported)
      expect(warn).toHaveBeenCalledExactlyOnceWith(refused('an update of the identifier 7', 'another identifier holds the same code'))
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

    it('should answer a change as busy while a change is unfinished, and answer a list and a read written meanwhile once it ends', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const first = deferred<{ identifier: number }>()
      const { management, calls } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          return accessCode === '5678'
            ? first.promise
            : { identifier: 21 }
        },
      })

      const one = write(management, ADD_5678)
      await vi.advanceTimersByTimeAsync(0)
      await expect(write(management, ADD_9999)).rejects.toBe(HAPStatus.RESOURCE_BUSY)
      const list = tracked(write(management, LIST))
      const read = tracked(write(management, '010102 0203 010114'))
      await vi.advanceTimersByTimeAsync(0)
      expect([list.settled, read.settled]).toEqual([undefined, undefined])
      expect(calls).toEqual(['prepare ADD', 'add 5678'])

      first.resolve({ identifier: 20 })
      await one
      await vi.advanceTimersByTimeAsync(0)
      expect(answers(responseOf(list))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(answers(responseOf(read))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls.slice(2)).toEqual(['prepare LIST', 'prepare READ'])
      expect(warn).not.toHaveBeenCalled()

      expect(answers(await write(management, ADD_9999))).toEqual([
        { identifier: 21, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls.slice(4)).toEqual(['prepare ADD', 'add 9999'])
      warn.mockRestore()
    })

    it('should answer an add the delegate never answers as timed out at its write\'s bound, warning once, each later change as busy, and a list and a '
      + 'read from the codes held', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { management, calls } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          return new Promise<never>(() => {})
        },
      })
      const timers = vi.getTimerCount()

      await cutChange(management, ADD_5678)
      expect(warn).toHaveBeenCalledExactlyOnceWith(cutWarning('an add'))

      await vi.advanceTimersByTimeAsync(1000)
      const busy = write(management, ADD_9999)
      expect(vi.getTimerCount()).toBe(timers)
      await expect(busy).rejects.toBe(HAPStatus.RESOURCE_BUSY)
      expect(answers(await write(management, LIST))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(answers(await write(management, READ_7))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual(['prepare ADD', 'add 5678'])
      expect(vi.getTimerCount()).toBe(timers)
      expect(warn).toHaveBeenCalledOnce()
      warn.mockRestore()
    })

    it('should warn once of a prepareRequest that never answers its change, answer a list from the codes held and a change as busy, and handle the '
      + 'next change once it answers', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const first = deferred()
      const { management, calls } = cloudLock({
        prepareRequest: (operation) => {
          calls.push(`prepare ${operationName(operation)}`)
          return calls.length === 1
            ? first.promise
            : undefined
        },
      })

      await cutChange(management, ADD_5678)
      expect(warn).toHaveBeenCalledExactlyOnceWith(cutWarning('the prepareRequest of an add'))
      expect(answers(await write(management, LIST))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      await expect(write(management, ADD_9999)).rejects.toBe(HAPStatus.RESOURCE_BUSY)
      expect(calls).toEqual(['prepare ADD'])

      first.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(answers(await write(management, ADD_9999))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual([
        'prepare ADD',
        'prepare ADD',
        'add 9999',
      ])
      expect(warn).toHaveBeenCalledOnce()
      warn.mockRestore()
    })

    it('should answer a change with the status of a HapStatusError the delegate rejects with, raising no characteristic warning', async () => {
      const { management } = cloudLock({
        handleAddRequest: async () => {
          await Promise.resolve()
          throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
        },
      })
      const characteristicWarning = vi.fn()
      management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint).on('characteristic-warning', characteristicWarning)

      await expect(write(management, ADD_5678)).rejects.toBe(HAPStatus.RESOURCE_BUSY)
      expect(characteristicWarning).not.toHaveBeenCalled()
    })

    it('should record an add the delegate answers after its write timed out, as it arrives', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const late = deferred<{ identifier: number }>()
      const { management, calls, configurationState } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          return accessCode === '5678'
            ? late.promise
            : { identifier: 21 }
        },
      })
      const listener = vi.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, ADD_5678)
      expect(configurationState()).toBe(0)

      await vi.advanceTimersByTimeAsync(500)
      late.resolve({ identifier: 20 })
      await vi.advanceTimersByTimeAsync(0)
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      expect(configurationState()).toBe(1)
      vi.runAllTimers()
      expect(listener).toHaveBeenCalledExactlyOnceWith(management.getAccessCodes())

      expect(answers(await write(management, ADD_9999))).toEqual([
        { identifier: 21, status: AccessCodeResponseStatus.SUCCESS },
      ])
      warn.mockRestore()
    })

    it('should record an update the delegate answers after its write timed out, as it arrives', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const late = deferred()
      const { management, configurationState } = cloudLock({
        handleUpdateRequest: async () => late.promise,
      })
      const listener = vi.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, UPDATE_7)
      await vi.advanceTimersByTimeAsync(500)
      late.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '4321' },
      ])
      expect(configurationState()).toBe(1)
      vi.runAllTimers()
      expect(listener).toHaveBeenCalledExactlyOnceWith(management.getAccessCodes())

      expect(answers(await write(management, ADD_9999))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      warn.mockRestore()
    })

    it('should record a remove the delegate answers after its write timed out, as it arrives', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const late = deferred()
      const { management, configurationState } = cloudLock({
        handleRemoveRequest: async () => late.promise,
      })
      const listener = vi.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, REMOVE_7)
      await vi.advanceTimersByTimeAsync(500)
      late.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(management.getAccessCodes()).toEqual([])
      expect(configurationState()).toBe(1)
      vi.runAllTimers()
      expect(listener).toHaveBeenCalledExactlyOnceWith([])

      expect(answers(await write(management, ADD_9999))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      warn.mockRestore()
    })

    it('should record as a change a late add whose code the lock reported under the identifier answered before it arrived', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const late = deferred<{ identifier: number }>()
      const { management, configurationState } = cloudLock({
        handleAddRequest: async () => late.promise,
      })
      const listener = vi.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, ADD_5678)
      management.setAccessCodes([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      expect(configurationState()).toBe(1)

      await vi.advanceTimersByTimeAsync(500)
      late.resolve({ identifier: 20 })
      await vi.advanceTimersByTimeAsync(0)
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      expect(configurationState()).toBe(2)
      vi.runAllTimers()
      expect(listener).toHaveBeenCalledOnce()
      expect(warn).toHaveBeenCalledExactlyOnceWith(cutWarning('an add'))
      warn.mockRestore()
    })

    it('should skip with a warning a late success the codes no longer fit, emitting nothing, and handle the next change', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const addLate = deferred<{ identifier: number }>()
      const updateLate = deferred()
      const added = cloudLock({
        handleAddRequest: async accessCode => accessCode === '5678'
          ? addLate.promise
          : { identifier: 21 },
      })
      const updated = cloudLock({
        handleUpdateRequest: async () => updateLate.promise,
      })
      const locks = [added, updated]
      const listener = vi.fn()

      for (const { management } of locks) {
        management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)
      }

      await cutChange(added.management, ADD_5678)
      added.management.setAccessCodes([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '2468' },
      ])
      await cutChange(updated.management, UPDATE_7)
      updated.management.setAccessCodes([])

      addLate.resolve({ identifier: 20 })
      updateLate.resolve()
      await vi.advanceTimersByTimeAsync(0)
      vi.runAllTimers()

      expect(warn.mock.calls.map(([line]) => line)).toEqual([
        cutWarning('an add'),
        cutWarning('an update of the identifier 7'),
        skippedWarning('an add with the identifier 20', 'another code holds that identifier'),
        skippedWarning('an update of the identifier 7', 'no code is held under that identifier'),
      ])
      expect(added.management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '2468' },
      ])
      expect(updated.management.getAccessCodes()).toEqual([])
      expect(locks.map(({ configurationState }) => configurationState())).toEqual([1, 1])
      expect(listener).not.toHaveBeenCalled()

      for (const { management } of locks) {
        expect(status(await write(management, ADD_9999))).toBe(AccessCodeResponseStatus.SUCCESS)
      }
      warn.mockRestore()
    })

    it.each([
      {
        label: 'whose code another identifier holds',
        maximumAccessCodes: 16,
        code: '5678',
        cause: 'another identifier holds the same code',
      },
      {
        label: 'once the codes held are at the maximum',
        maximumAccessCodes: 2,
        code: '1111',
        cause: 'the codes held are at the lock\'s maximum',
      },
    ])('should skip with a warning a late add $label', async ({ maximumAccessCodes, code, cause }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const late = deferred<{ identifier: number }>()
      const management = limitedLock(maximumAccessCodes, async () => late.promise)
      const reported = [
        { identifier: 7, accessCode: '1234' },
        { identifier: 30, accessCode: code },
      ]

      await cutChange(management, ADD_5678)
      management.setAccessCodes(reported)
      late.resolve({ identifier: 20 })
      await vi.advanceTimersByTimeAsync(0)
      expect(warn.mock.calls.at(-1)?.[0]).toBe(skippedWarning('an add with the identifier 20', cause))
      expect(management.getAccessCodes()).toEqual(reported)
      warn.mockRestore()
    })

    it('should record as a change a late remove whose identifier the lock reported removed before it arrived', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const late = deferred()
      const { management, configurationState } = cloudLock({
        handleRemoveRequest: async () => late.promise,
      })
      const listener = vi.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, REMOVE_7)
      management.setAccessCodes([])
      expect(configurationState()).toBe(1)

      late.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(management.getAccessCodes()).toEqual([])
      expect(configurationState()).toBe(2)
      vi.runAllTimers()
      expect(listener).toHaveBeenCalledExactlyOnceWith([])
      expect(warn).toHaveBeenCalledExactlyOnceWith(cutWarning('a remove of the identifier 7'))
      warn.mockRestore()
    })

    it('should change nothing for a failure status, a throw or a rejection the delegate answers after its write timed out, and handle the next change', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const failed = deferred<{ status: AccessCodeResponseStatus }>()
      const thrown = deferred()
      const rejected = deferred<{ identifier: number }>()
      const lateAdd = (late: () => Promise<{ identifier: number } | { status: AccessCodeResponseStatus }>) => cloudLock({
        handleAddRequest: async accessCode => accessCode === '5678'
          ? late()
          : { identifier: 21 },
      })
      const locks = [
        lateAdd(async () => failed.promise),
        lateAdd(async () => {
          await thrown.promise
          throw new Error('The lock went away.')
        }),
        lateAdd(async () => rejected.promise),
      ]
      const listener = vi.fn()

      for (const { management } of locks) {
        management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)
        await cutChange(management, ADD_5678)
      }

      await vi.advanceTimersByTimeAsync(500)
      failed.resolve({ status: AccessCodeResponseStatus.UNKNOWN })
      thrown.resolve()
      rejected.reject(new Error('The lock went away.'))
      await vi.advanceTimersByTimeAsync(0)
      vi.runAllTimers()

      expect(warn.mock.calls.map(([line]) => line)).toEqual(Array.from({ length: 3 }, () => cutWarning('an add')))
      expect(locks.map(({ management }) => management.getAccessCodes())).toEqual(Array.from({ length: 3 }, () => [
        { identifier: 7, accessCode: '1234' },
      ]))
      expect(locks.map(({ configurationState }) => configurationState())).toEqual([0, 0, 0])
      expect(listener).not.toHaveBeenCalled()

      for (const { management } of locks) {
        expect(answers(await write(management, ADD_9999))).toEqual([
          { identifier: 21, status: AccessCodeResponseStatus.SUCCESS },
        ])
      }
      warn.mockRestore()
    })

    it('should report a Configuration State listener\'s throw while a late success is recorded as its warning, record the success, and handle the next '
      + 'change', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const late = deferred<{ identifier: number }>()
      const { management, calls } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          return accessCode === '5678'
            ? late.promise
            : { identifier: 21 }
        },
      })
      const configurationState = management.getService().getCharacteristic(Characteristic.ConfigurationState)
      const warnings: string[] = []
      const listener = vi.fn()

      configurationState.once('change', () => {
        throw new Error('The listener failed.')
      })
      configurationState.on('characteristic-warning', (_type, message) => warnings.push(message))
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, ADD_5678)
      late.resolve({ identifier: 20 })
      await vi.advanceTimersByTimeAsync(0)
      vi.runAllTimers()
      expect(warnings).toEqual([LISTENER_FAILURE])
      expect(error).not.toHaveBeenCalled()
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      expect(listener).toHaveBeenCalledExactlyOnceWith([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])

      expect(answers(await write(management, ADD_9999))).toEqual([
        { identifier: 21, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual([
        'prepare ADD',
        'add 5678',
        'prepare ADD',
        'add 9999',
      ])
      error.mockRestore()
      warn.mockRestore()
    })

    it('should log a late answer it cannot read, and handle the next change', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const late = deferred<AccessCodeAddResult>()
      const { management, calls } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          return accessCode === '5678'
            ? late.promise
            : { identifier: 21 }
        },
      })

      await cutChange(management, ADD_5678)
      late.resolve(undefined as unknown as AccessCodeAddResult)
      await vi.advanceTimersByTimeAsync(0)
      expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(LATE_RECORD_FAILURE))
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
      ])

      expect(answers(await write(management, ADD_9999))).toEqual([
        { identifier: 21, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual([
        'prepare ADD',
        'add 5678',
        'prepare ADD',
        'add 9999',
      ])
      error.mockRestore()
      warn.mockRestore()
    })

    it('should free the change at each way a timely change ends, the next add asked for', async () => {
      const refused = cloudLock()
      const prepared = cloudLock({
        prepareRequest: vi.fn<NonNullable<AccessCodeManagementDelegate['prepareRequest']>>().mockImplementationOnce(() => {
          throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        }),
      })
      const thrown = cloudLock({
        handleAddRequest: vi.fn<AccessCodeManagementDelegate['handleAddRequest']>()
          .mockRejectedValueOnce(new Error('The lock went away.'))
          .mockResolvedValue({ identifier: 20 }),
      })
      thrown.management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint).on('characteristic-warning', () => {})

      expect(status(await write(refused.management, '010103 0206 020431323334'))).toBe(AccessCodeResponseStatus.DUPLICATE)
      await expect(write(prepared.management, ADD_5678)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await expect(write(thrown.management, ADD_5678)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      for (const { management } of [refused, prepared, thrown]) {
        expect(answers(await write(management, ADD_9999))).toEqual([
          { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
        ])
      }
    })

    it('should keep a first code when the next code\'s call is cut, and record the next code as it arrives late', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const second = deferred<{ identifier: number }>()
      const identifiers = new Map([
        ['5678', 20],
        ['1111', 22],
      ])
      const { management, calls, configurationState } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          return accessCode === '9999'
            ? second.promise
            : {
                identifier: identifiers.get(accessCode)!,
              }
        },
      })
      const listener = vi.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, '010103 0206 020435363738  0000 0206 020439393939')
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      expect(configurationState()).toBe(1)

      await vi.advanceTimersByTimeAsync(200)
      expect(listener).toHaveBeenCalledOnce()
      await expect(write(management, '010103 0206 020431313131')).rejects.toBe(HAPStatus.RESOURCE_BUSY)

      await vi.advanceTimersByTimeAsync(300)
      second.resolve({ identifier: 21 })
      await vi.advanceTimersByTimeAsync(0)
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
        { identifier: 21, accessCode: '9999' },
      ])
      expect(configurationState()).toBe(2)
      vi.runAllTimers()
      expect(listener).toHaveBeenCalledTimes(2)

      expect(answers(await write(management, '010103 0206 020431313131'))).toEqual([
        { identifier: 22, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual([
        'prepare ADD',
        'add 5678',
        'add 9999',
        'prepare ADD',
        'add 1111',
      ])
      warn.mockRestore()
    })

    it('should abort the signal once HAP-NodeJS stops waiting, and ask for no change after that', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const first = deferred<{ identifier: number }>()
      let signal: AbortSignal | undefined
      const { management, calls } = cloudLock({
        handleAddRequest: async (accessCode, given) => {
          calls.push(`add ${accessCode}`)
          signal = given
          return first.promise
        },
      })

      const pending = tracked(write(management, '010103 0206 020435363738  0000 0206 020439393939'))
      await vi.advanceTimersByTimeAsync(8999)
      expect(signal?.aborted).toBe(false)
      expect(pending.settled).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(signal?.aborted).toBe(true)
      expect(pending.settled).toEqual({ status: HAPStatus.OPERATION_TIMED_OUT })

      // The change already asked for finishes late and is held, and the next code is not asked for.
      first.resolve({ identifier: 20 })
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toEqual(['prepare ADD', 'add 5678'])
      expect(management.getAccessCodes().map(code => code.accessCode)).toEqual(['1234', '5678'])
      warn.mockRestore()
    })

    it('should abort the signal of a write the delegate has not answered when destroyed', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const first = deferred<{ identifier: number }>()
      let signal: AbortSignal | undefined
      const { management, configurationState } = cloudLock({
        handleAddRequest: async (_accessCode, given) => {
          signal = given
          return first.promise
        },
      })

      const pending = tracked(write(management, ADD_5678))
      await vi.advanceTimersByTimeAsync(0)
      management.destroy()
      expect(signal?.aborted).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(pending.settled).toEqual({ status: HAPStatus.SERVICE_COMMUNICATION_FAILURE })

      first.resolve({ identifier: 20 })
      await vi.advanceTimersByTimeAsync(0)
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
      ])
      expect(configurationState()).toBe(0)
      expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()
    })

    it('should check each update before the delegate, and ask it to update no code it refuses', async () => {
      const { management, calls } = cloudLock({}, [
        { identifier: 7, accessCode: '1234' },
        { identifier: 8, accessCode: '5678' },
      ])

      expect(status(await write(management, '010104 0209 010163 020434333231'))).toBe(AccessCodeResponseStatus.DOES_NOT_EXIST)
      expect(status(await write(management, '010104 0208 010107 0203313233'))).toBe(AccessCodeResponseStatus.SMALLER_THAN_MINIMUM_LENGTH)
      expect(status(await write(management, '010104 0209 010107 020435363738'))).toBe(AccessCodeResponseStatus.DUPLICATE)
      expect(calls).toEqual(['prepare UPDATE', 'prepare UPDATE', 'prepare UPDATE'])
    })

    it('should answer as failed an add the delegate gives an identifier which is not a whole number of 0 or more, and hold nothing', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      for (const identifier of [-1, 1.5]) {
        const { management } = cloudLock({
          handleAddRequest: async () => ({ identifier }),
        })

        expect(status(await write(management, ADD_5678))).toBe(AccessCodeResponseStatus.UNKNOWN)
        expect(management.getAccessCodes()).toEqual([
          { identifier: 7, accessCode: '1234' },
        ])
      }
      expect(warn.mock.calls.map(([line]) => line)).toEqual([-1, 1.5].map(identifier => '[Access Code] The access code delegate answered an add with the '
        + `identifier ${identifier}, but that identifier is not a whole number of 0 or more. The code is answered as failed.`))
      warn.mockRestore()
    })

    it('should answer as failed an add the delegate answers with success but no identifier, and hold nothing', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { management } = cloudLock({
        handleAddRequest: async () => ({ status: AccessCodeResponseStatus.SUCCESS }),
      })

      expect(status(await write(management, ADD_5678))).toBe(AccessCodeResponseStatus.UNKNOWN)
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
      ])
      warn.mockRestore()
    })

    it('should ask for no change once a prepareRequest has destroyed the management, answering the write as a communication failure', async () => {
      const lock = cloudLock({
        prepareRequest: () => lock.management.destroy(),
      })

      await expect(write(lock.management, ADD_5678)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(lock.calls).toEqual([])
      expect(lock.management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
      ])
    })

    it('should answer a write it cannot read without asking the delegate', async () => {
      const { management, calls } = cloudLock()

      expect(await write(management, '0105ff')).toBe(hex('010100 0306 030100 040108'))
      expect(status(await write(management, '010109'))).toBe(AccessCodeResponseStatus.INVALID_REQUEST)
      expect(calls).toEqual([])
    })

    it('should answer as busy the second of two adds written in one tick, asking for the first alone', async () => {
      const { management, calls } = cloudLock()

      const first = write(management, ADD_5678)
      await expect(write(management, ADD_9999)).rejects.toBe(HAPStatus.RESOURCE_BUSY)
      expect(answers(await first)).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual(['prepare ADD', 'add 5678'])
    })

    it('should answer a list written while an add\'s call runs once the add has ended, one call in flight at a time', async () => {
      const { flight, counted } = inFlight()
      const first = deferred<{ identifier: number }>()
      const { management, calls } = cloudLock({
        prepareRequest: counted((operation: AccessCodeOperation) => {
          calls.push(`prepare ${operationName(operation)}`)
        }),
        handleAddRequest: counted(async (accessCode: string) => {
          calls.push(`add ${accessCode}`)
          return first.promise
        }),
      })

      const add = write(management, ADD_5678)
      await vi.advanceTimersByTimeAsync(0)
      const list = tracked(write(management, LIST))
      await vi.advanceTimersByTimeAsync(0)
      expect(list.settled).toBeUndefined()

      first.resolve({ identifier: 20 })
      expect(answers(await add)).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      await vi.advanceTimersByTimeAsync(0)
      expect(answers(responseOf(list))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual(['prepare ADD', 'add 5678', 'prepare LIST'])
      expect(flight.most).toBe(1)
    })

    it('should hold a list written behind another list until that one is answered', async () => {
      const first = deferred()
      const { management, calls } = cloudLock({
        prepareRequest: (operation) => {
          calls.push(`prepare ${operationName(operation)}`)
          return calls.length === 1
            ? first.promise
            : undefined
        },
      })

      const one = tracked(write(management, LIST))
      const two = tracked(write(management, LIST))
      await vi.advanceTimersByTimeAsync(0)
      expect([one.settled, two.settled]).toEqual([undefined, undefined])
      expect(calls).toEqual(['prepare LIST'])

      first.resolve()
      await vi.advanceTimersByTimeAsync(0)
      for (const list of [one, two]) {
        expect(answers(responseOf(list))).toEqual([
          { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
        ])
      }
      expect(calls).toEqual(['prepare LIST', 'prepare LIST'])
    })

    it('should answer a second add as busy at once while an add waits behind a list, and ask for the first once the list is answered', async () => {
      const first = deferred()
      const { management, calls } = cloudLock({
        prepareRequest: (operation) => {
          calls.push(`prepare ${operationName(operation)}`)
          return calls.length === 1
            ? first.promise
            : undefined
        },
      })

      const list = tracked(write(management, LIST))
      const add = tracked(write(management, ADD_5678))
      await expect(write(management, ADD_9999)).rejects.toBe(HAPStatus.RESOURCE_BUSY)
      expect(calls).toEqual(['prepare LIST'])

      first.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(answers(responseOf(list))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(answers(responseOf(add))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual(['prepare LIST', 'prepare ADD', 'add 5678'])
    })

    it('should answer as busy at its turn an add queued behind a list whose prepareRequest is cut, warning once of that call', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const first = deferred()
      const { management, calls } = cloudLock({
        prepareRequest: (operation) => {
          calls.push(`prepare ${operationName(operation)}`)
          return calls.length === 1
            ? first.promise
            : undefined
        },
      })

      const list = tracked(write(management, LIST))
      const add = tracked(write(management, ADD_5678))
      await vi.advanceTimersByTimeAsync(8999)
      expect([list.settled, add.settled]).toEqual([undefined, undefined])
      await vi.advanceTimersByTimeAsync(1)
      expect(list.settled).toEqual({ status: HAPStatus.OPERATION_TIMED_OUT })
      expect(add.settled).toEqual({ status: HAPStatus.RESOURCE_BUSY })
      expect(calls).toEqual(['prepare LIST'])
      // the turn after the cut, at whose end a call still unanswered is warned of
      await vi.advanceTimersByTimeAsync(1)
      expect(warn).toHaveBeenCalledExactlyOnceWith(cutWarning('the prepareRequest of a list'))

      first.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(answers(await write(management, ADD_9999))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual(['prepare LIST', 'prepare ADD', 'add 9999'])
      warn.mockRestore()
    })

    it('should answer a list from the codes held while a cut add is unanswered, and call prepareRequest again once it settles', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const late = deferred<AccessCodeAddResult>()
      const { management, calls } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          return late.promise
        },
      })

      await cutChange(management, ADD_5678)
      expect(answers(await write(management, LIST))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual(['prepare ADD', 'add 5678'])

      late.resolve({ status: AccessCodeResponseStatus.UNKNOWN })
      await vi.advanceTimersByTimeAsync(0)
      expect(answers(await write(management, LIST))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual(['prepare ADD', 'add 5678', 'prepare LIST'])
      warn.mockRestore()
    })

    it('should take the next write after an add whose call rejects as its signal aborts, one call in flight at a time and no warning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { flight, counted } = inFlight()
      let next = 21
      const { management, calls } = cloudLock({
        prepareRequest: counted((operation: AccessCodeOperation) => {
          calls.push(`prepare ${operationName(operation)}`)
        }),
        handleAddRequest: counted(async (accessCode: string, signal: AbortSignal) => {
          calls.push(`add ${accessCode}`)
          return accessCode === '5678'
            ? new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
            : { identifier: next++ }
        }),
      })

      const add = tracked(write(management, ADD_5678))
      await vi.advanceTimersByTimeAsync(0)
      const list = tracked(write(management, LIST))
      await vi.advanceTimersByTimeAsync(9000)
      expect(add.settled).toEqual({ status: HAPStatus.OPERATION_TIMED_OUT })
      // The list is answered with its prepareRequest or from the codes held, by whichever of the add's settlement and the list's turn comes first.
      expect(answers(responseOf(list))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])

      expect(answers(await write(management, ADD_9999))).toEqual([
        { identifier: 21, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls.filter(call => call !== 'prepare LIST')).toEqual([
        'prepare ADD',
        'add 5678',
        'prepare ADD',
        'add 9999',
      ])
      expect(calls.filter(call => call === 'prepare LIST').length).toBeLessThanOrEqual(1)
      expect(flight.most).toBe(1)
      // the add's call answered as its signal aborted, so the turn after the cut finds no call left unanswered
      await vi.advanceTimersByTimeAsync(1)
      expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()
    })

    it('should end the write running and every write queued behind it as a communication failure at destroy, asking for nothing more', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const first = deferred()
      const { management, calls } = cloudLock({
        prepareRequest: (operation) => {
          calls.push(`prepare ${operationName(operation)}`)
          return calls.length === 1
            ? first.promise
            : undefined
        },
      })

      const writes = [LIST, ADD_5678, LIST, READ_7].map(request => tracked(write(management, request)))
      await vi.advanceTimersByTimeAsync(0)
      management.destroy()
      await vi.advanceTimersByTimeAsync(0)
      expect(writes.map(({ settled }) => settled)).toEqual(Array.from({ length: 4 }, () => ({ status: HAPStatus.SERVICE_COMMUNICATION_FAILURE })))

      first.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
      ])
      expect(calls).toEqual(['prepare LIST'])
      expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()
    })

    it('should answer a burst behind a slow prepareRequest in turn, from the codes held once that call is cut, one call in flight at a time', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { flight, counted } = inFlight()
      let prepares = 0
      let next = 20
      const { management } = cloudLock({
        prepareRequest: counted(async () => pause(++prepares === 1
          ? 10000
          : 100)),
        handleAddRequest: counted(async () => {
          await pause(100)
          return { identifier: next++ }
        }),
      })

      const [list, add, second, read, last] = [LIST, ADD_5678, ADD_9999, READ_7, LIST].map(request => tracked(write(management, request)))
      await vi.advanceTimersByTimeAsync(8999)
      for (const unsettled of [list, add, read, last]) {
        expect(unsettled.settled).toBeUndefined()
      }
      expect(second.settled).toEqual({ status: HAPStatus.RESOURCE_BUSY })
      await vi.advanceTimersByTimeAsync(1)
      expect(list.settled).toEqual({ status: HAPStatus.OPERATION_TIMED_OUT })
      expect(add.settled).toEqual({ status: HAPStatus.RESOURCE_BUSY })
      for (const answered of [read, last]) {
        expect(answers(responseOf(answered))).toEqual([
          { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
        ])
      }
      expect(prepares).toBe(1)

      await vi.advanceTimersByTimeAsync(1500)
      const later = [ADD_5678, LIST].map(request => tracked(write(management, request)))
      await vi.advanceTimersByTimeAsync(1000)
      expect(answers(responseOf(later[0]))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(answers(responseOf(later[1]))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(prepares).toBe(3)
      expect(flight.most).toBe(1)
      expect(warn).toHaveBeenCalledExactlyOnceWith(cutWarning('the prepareRequest of a list'))
      warn.mockRestore()
    })

    it('should make no delegate call on a signal destroy aborts between two calls of one write, at any count of microtask ticks', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const seenAborted: boolean[] = []
      let endedBetween = false

      for (let ticks = 0; ticks <= 24; ticks++) {
        const asked: string[] = []
        const lock = cloudLock({
          handleAddRequest: async (accessCode, signal) => {
            asked.push(accessCode)
            seenAborted.push(signal.aborted)
            if (accessCode === '5678') {
              void (async () => {
                for (let tick = 0; tick < ticks; tick++) {
                  await Promise.resolve()
                }
                lock.management.destroy()
              })()
            }
            return {
              identifier: accessCode === '5678'
                ? 20
                : 21,
            }
          },
        })

        const pending = tracked(write(lock.management, '010103 0206 020435363738  0000 0206 020439393939'))
        await vi.advanceTimersByTimeAsync(0)
        expect(pending.settled).toBeDefined()
        endedBetween ||= asked.join() === '5678' && lock.management.hasAccessCode('5678')
      }

      expect(seenAborted).not.toContain(true)
      expect(endedBetween).toBe(true)
      warn.mockRestore()
    })

    it('should answer a list queued behind a slow list as timed out 9 seconds after its own read', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const never = deferred()
      let prepares = 0
      const { management } = cloudLock({
        prepareRequest: async () => ++prepares === 1
          ? pause(5000)
          : never.promise,
      })

      const one = tracked(write(management, LIST))
      const two = tracked(write(management, LIST))
      await vi.advanceTimersByTimeAsync(5000)
      expect(answers(responseOf(one))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(two.settled).toBeUndefined()
      expect(prepares).toBe(2)
      await vi.advanceTimersByTimeAsync(3999)
      expect(two.settled).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(two.settled).toEqual({ status: HAPStatus.OPERATION_TIMED_OUT })
      warn.mockRestore()
    })

    it('should leave the signal of every write that has ended unaborted at destroy', async () => {
      const signals: AbortSignal[] = []
      const { management } = cloudLock({
        prepareRequest: (_operation, signal) => {
          signals.push(signal)
        },
        handleAddRequest: async (_accessCode, signal) => {
          signals.push(signal)
          return { identifier: 20 }
        },
      })

      expect(status(await write(management, LIST))).toBe(AccessCodeResponseStatus.SUCCESS)
      expect(status(await write(management, ADD_5678))).toBe(AccessCodeResponseStatus.SUCCESS)
      management.destroy()
      expect(signals.map(signal => signal.aborted)).toEqual([false, false, false])
    })

    it('should keep a later add busy while an add that waited behind a list is unfinished, the list having ended', async () => {
      const prepared = deferred()
      const added = deferred<AccessCodeAddResult>()
      const { management, calls } = cloudLock({
        prepareRequest: (operation) => {
          calls.push(`prepare ${operationName(operation)}`)
          return operation === AccessCodeOperation.LIST
            ? prepared.promise
            : undefined
        },
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          return added.promise
        },
      })

      const list = tracked(write(management, LIST))
      const first = tracked(write(management, ADD_5678))
      prepared.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(status(responseOf(list))).toBe(AccessCodeResponseStatus.SUCCESS)
      expect(calls).toEqual(['prepare LIST', 'prepare ADD', 'add 5678'])

      // the list's end leaves the mark of the add that waited behind it
      const second = tracked(write(management, ADD_9999))
      await vi.advanceTimersByTimeAsync(0)
      expect(second.settled).toEqual({ status: HAPStatus.RESOURCE_BUSY })

      added.resolve({ identifier: 20 })
      await vi.advanceTimersByTimeAsync(0)
      expect(answers(responseOf(first))).toEqual([
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      expect(calls).toEqual(['prepare LIST', 'prepare ADD', 'add 5678'])
    })

    it('should answer an update with the failure status the delegate gives, warning nothing, when the lock reported its identifier gone meanwhile', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const lock = cloudLock({
        handleUpdateRequest: async () => {
          lock.management.setAccessCodes([])
          return AccessCodeResponseStatus.UNKNOWN
        },
      })

      expect(answers(await write(lock.management, UPDATE_7))).toEqual([
        { identifier: 7, status: AccessCodeResponseStatus.UNKNOWN },
      ])
      expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()
    })

    it('should change nothing for a late update the delegate answers with a failure status', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const late = deferred<AccessCodeResponseStatus>()
      const { management, configurationState } = cloudLock({
        handleUpdateRequest: async () => late.promise,
      })

      await cutChange(management, UPDATE_7)
      late.resolve(AccessCodeResponseStatus.UNKNOWN)
      await vi.advanceTimersByTimeAsync(0)
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
      ])
      expect(configurationState()).toBe(0)
      expect(warn).toHaveBeenCalledExactlyOnceWith(cutWarning('an update of the identifier 7'))
      warn.mockRestore()
    })

    it('should change nothing for a late remove the delegate answers with a failure status', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const late = deferred<AccessCodeResponseStatus>()
      const { management, configurationState } = cloudLock({
        handleRemoveRequest: async () => late.promise,
      })

      await cutChange(management, REMOVE_7)
      late.resolve(AccessCodeResponseStatus.UNKNOWN)
      await vi.advanceTimersByTimeAsync(0)
      expect(management.getAccessCodes()).toEqual([
        { identifier: 7, accessCode: '1234' },
      ])
      expect(configurationState()).toBe(0)
      expect(warn).toHaveBeenCalledExactlyOnceWith(cutWarning('a remove of the identifier 7'))
      warn.mockRestore()
    })

    it.each([
      { request: READ_7, call: 'the prepareRequest of a read' },
      { request: UPDATE_7, call: 'the prepareRequest of an update' },
      { request: REMOVE_7, call: 'the prepareRequest of a remove' },
    ])('should name its write in the warning of a cut prepareRequest: $call', async ({ request, call }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { management } = cloudLock({
        prepareRequest: async () => deferred().promise,
      })

      await cutChange(management, request)
      expect(warn).toHaveBeenCalledExactlyOnceWith(cutWarning(call))
      warn.mockRestore()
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

    it('should do nothing after destroy, leaving the service to the management which took it over', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const management = seeded()
      const service = management.getService()
      const configurationState = () => service.getCharacteristic(Characteristic.ConfigurationState).value
      management.destroy()
      const next = new AccessCodeManagement({ service })

      management.setAccessCodes([
        { identifier: 5, accessCode: '0000' },
      ])
      management.setAccessCodes(UNEVEN_LIST)
      expect(management.getAccessCodes()).toHaveLength(3)
      expect(next.getAccessCodes()).toEqual([])
      expect(configurationState()).toBe(0)
      expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()
    })
  })
})
