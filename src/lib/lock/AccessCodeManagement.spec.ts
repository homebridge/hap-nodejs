import type { AccessCodeAddResult, AccessCodeManagementDelegate, StoredAccessCode } from './AccessCodeManagement.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { inspect, isDeepStrictEqual } from 'node:util'

import { callArguments } from '../../test-utils/callArguments.js'
import { fakeTime } from '../../test-utils/clock/fakeTime.js'
import { buildEmitterConnection } from '../../test-utils/connectionFixtures.js'
import { onlyArgument } from '../../test-utils/onlyArgument.js'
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

  await fakeTime.advanceAsync(8999)
  assert.equal(change.settled, undefined)
  await fakeTime.advanceAsync(1)
  assert.deepEqual(change.settled, { status: HAPStatus.OPERATION_TIMED_OUT })
  // the turn after the cut, at whose end a call still unanswered is warned of
  await fakeTime.advanceAsync(1)
}

/** The response a write tracked by {@link tracked} was answered with, which fails the row for a write not answered. */
function responseOf(pending: { settled?: { response: string } | { status: unknown } }): string {
  const response = (pending.settled as { response?: string } | undefined)?.response
  assert.deepEqual(pending.settled, { response })
  assert.ok(typeof response === 'string')
  return response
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
function skippedListWarnings(identifier: unknown): string[] {
  const warn = mock.method(console, 'warn', () => undefined)
  const accessCodes: StoredAccessCode[] = [
    { identifier: identifier as number, accessCode: '3333' },
    { identifier: 3, accessCode: '5555' },
  ]
  const held = [
    { identifier: 3, accessCode: '5555' },
  ]
  const management = seeded()
  let built: AccessCodeManagement | undefined

  assert.doesNotThrow(() => {
    built = new AccessCodeManagement({ accessCodes })
  })
  assert.doesNotThrow(() => management.setAccessCodes(accessCodes))
  assert.deepEqual(built?.getAccessCodes(), held)
  assert.deepEqual(management.getAccessCodes(), held)

  const warnings = callArguments(warn).map(([line]) => line)
  warn.mock.restore()
  return warnings
}

describe('AccessCodeManagement', () => {
  beforeEach(() => {
    fakeTime.install()
  })

  afterEach(() => {
    fakeTime.uninstall()
  })

  describe('the service', () => {
    it('should create its own service and publish the supported configuration', () => {
      const management = new AccessCodeManagement()
      const service = management.getService()

      assert.equal(service.UUID, Service.AccessCode.UUID)
      const configuration = service.getCharacteristic(Characteristic.AccessCodeSupportedConfiguration).value as string
      // digits only, 4 to 8 long, 16 codes
      assert.equal(Buffer.from(configuration, 'base64').toString('hex'), '010101020104030108040110')
      assert.equal(service.getCharacteristic(Characteristic.ConfigurationState).value, 0)
    })

    it('should use the given service and limits', () => {
      const service = new Service.AccessCode('Keypad')
      const management = new AccessCodeManagement({
        service,
        minimumLength: 6,
        maximumLength: 6,
        maximumAccessCodes: 3,
      })

      assert.equal(management.getService(), service)
      const configuration = service.getCharacteristic(Characteristic.AccessCodeSupportedConfiguration).value as string
      assert.equal(Buffer.from(configuration, 'base64').toString('hex'), '010101020106030106040103')
    })

    it('should stop answering after destroy', async () => {
      const management = seeded()
      management.destroy()

      // without the handler nothing is answered and no code changes
      await management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint).handleSetRequest('AQEB')
      assert.equal(management.getAccessCodes().length, 3)
    })
  })

  describe('the control point', () => {
    it('should add a code and answer with its identifier', async () => {
      const management = new AccessCodeManagement({
        accessCodes: [
          { identifier: 0, accessCode: '0000' },
        ],
      })

      assert.equal(await write(management, '010103 0206 020431323334'), hex('010103 030f 010101 020431323334 030100 040100'))
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 0, accessCode: '0000' },
        { identifier: 1, accessCode: '1234' },
      ])
      assert.equal(management.hasAccessCode('1234'), true)
      assert.equal(management.hasAccessCode('4321'), false)
    })

    it('should list every code in one answer, split by empty entries', async () => {
      assert.equal(await write(seeded(), '010101'), hex(`010101
        030f 010100 020431323334 030100 040100  0000
        0310 010101 02053536373839 030100 040100  0000
        030f 010102 020432343638 030100 040100`))
    })

    it('should answer a list on an empty lock with only the operation', async () => {
      assert.equal(await write(new AccessCodeManagement(), '010101'), '010101')
    })

    it('should read several codes asked for in one request', async () => {
      assert.equal(await write(seeded(), '010102 0203 010100 0000 0203 010101 0000 0203 010102'), hex(`010102
        030f 010100 020431323334 030100 040100  0000
        0310 010101 02053536373839 030100 040100  0000
        030f 010102 020432343638 030100 040100`))
    })

    it('should read an operation and an identifier each written in three bytes', async () => {
      assert.equal(await write(seeded(), '0103020000 0205 0103010000'), hex('010102 0310 010101 02053536373839 030100 040100'))
    })

    it('should answer "does not exist" for an unknown identifier', async () => {
      assert.equal(await write(seeded(), '010102 0203 010107'), hex('010102 0309 010107 030100 040109'))
    })

    it('should remove a code, answer with it, and reuse its identifier', async () => {
      const management = seeded()

      assert.equal(await write(management, '010105 0203 010102'), hex('010105 030f 010102 020432343638 030100 040100'))
      assert.equal(management.getAccessCodes().length, 2)
      // the Home app changes a code by removing it and adding the new one
      assert.equal(await write(management, '010103 0206 020439393939'), hex('010103 030f 010102 020439393939 030100 040100'))
    })

    it('should update a code in place', async () => {
      const management = seeded()

      assert.equal(await write(management, '010104 0209 010101 020439393939'), hex('010104 030f 010101 020439393939 030100 040100'))
      assert.deepEqual(management.getAccessCodes()[1], { identifier: 1, accessCode: '9999' })
    })

    it('should refuse codes which cannot be stored, and store nothing', async () => {
      const management = new AccessCodeManagement({
        maximumAccessCodes: 2,
        accessCodes: [
          { identifier: 0, accessCode: '1234' },
        ],
      })
      const add = (code: string) => write(management, `010103 02${(code.length + 2).toString(16).padStart(2, '0')} 02${code.length.toString(16).padStart(2, '0')}${Buffer.from(code).toString('hex')}`)

      assert.equal(status(await add('1234')), AccessCodeResponseStatus.DUPLICATE)
      assert.equal(status(await add('123')), AccessCodeResponseStatus.SMALLER_THAN_MINIMUM_LENGTH)
      assert.equal(status(await add('123456789')), AccessCodeResponseStatus.LARGER_THAN_MAXIMUM_LENGTH)
      assert.equal(status(await add('12a4')), AccessCodeResponseStatus.INVALID_CHARACTER)
      assert.equal(status(await add('5555')), AccessCodeResponseStatus.SUCCESS)
      assert.equal(status(await add('6666')), AccessCodeResponseStatus.EXCEEDED_MAXIMUM_ALLOWED_ACCESS_CODES)
      assert.deepEqual(management.getAccessCodes().map(code => code.accessCode), ['1234', '5555'])
    })

    it('should name each operation of a write once, with no name read back from its number', () => {
      assert.deepEqual(AccessCodeOperation, {
        LIST: 1,
        READ: 2,
        ADD: 3,
        UPDATE: 4,
        REMOVE: 5,
      })
    })

    it('should answer "invalid request" for an unknown operation or a broken value, and still echo the operation', async () => {
      const management = seeded()

      assert.equal(await write(management, '010109'), hex('010109 0306 030100 040108'))
      assert.equal(status(await write(management, '0105ff')), AccessCodeResponseStatus.INVALID_REQUEST)
      assert.equal(management.getAccessCodes().length, 3)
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
      it(`should answer "invalid request" for an add in base64 ${how}, storing nothing, asking a delegate nothing and logging nothing`, async () => {
        const management = seeded()
        const cloud = cloudLock()
        const warn = mock.method(console, 'warn', () => undefined)
        const value = rewritten(Buffer.from(hex(ADD_5678), 'hex').toString('base64'))

        try {
          assert.equal(await writeText(management, value), hex('010100 0306 030100 040108'))
          assert.equal(await writeText(cloud.management, value), hex('010100 0306 030100 040108'))
          assert.deepEqual([
            management.hasAccessCode('5678'),
            cloud.management.hasAccessCode('5678'),
            cloud.calls,
            callArguments(warn),
          ], [false, false, [], []])
        } finally {
          warn.mock.restore()
        }
      })
    }

    it('should hand an answer to the controller which wrote, and keep it from other controllers and the cache', async () => {
      const controlPoint = seeded().getService().getCharacteristic(Characteristic.AccessCodeControlPoint)
      const writer = buildEmitterConnection()
      const other = buildEmitterConnection()

      const answer = await controlPoint.handleSetRequest(Buffer.from(hex('010101'), 'hex').toString('base64'), writer) as string
      // the list carries the codes themselves
      assert.ok(Buffer.from(answer, 'base64').toString('hex').includes(Buffer.from('56789').toString('hex')))

      assert.equal(await controlPoint.handleGetRequest(writer), answer)
      assert.equal(await controlPoint.handleGetRequest(other), '')
      assert.equal(controlPoint.value, '')
      assert.equal(Characteristic.serialize(controlPoint).value, null)
      assert.partialDeepStrictEqual(controlPoint.props, { transient: true, sensitive: true })
    })

    it('should release the answer it holds for the controller which wrote when destroyed', async () => {
      const management = seeded()
      const controlPoint = management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint)
      const writer = buildEmitterConnection()

      const answer = await controlPoint.handleSetRequest(Buffer.from(hex('010101'), 'hex').toString('base64'), writer) as string
      assert.notEqual(answer, '')
      assert.equal(await controlPoint.handleGetRequest(writer), answer)
      assert.equal(writer.listenerCount(HAPConnectionEvent.CLOSED), 1)

      management.destroy()
      assert.equal(await controlPoint.handleGetRequest(writer), '')
      assert.equal(writer.listenerCount(HAPConnectionEvent.CLOSED), 0)
    })
  })

  describe('changes', () => {
    it('should raise the configuration state and emit the codes after a change', async () => {
      const management = new AccessCodeManagement()
      const listener = mock.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await write(management, '010103 0206 020431323334')
      assert.equal(management.getService().getCharacteristic(Characteristic.ConfigurationState).value, 1)
      assert.equal(listener.mock.callCount(), 0) // not in sync with the HAP request

      fakeTime.runAll()
      assert.deepEqual(callArguments(listener), [
        [
          [
            { identifier: 0, accessCode: '1234' },
          ],
        ],
      ])
    })

    it('should not count a list, a read or a refused write as a change', async () => {
      const management = seeded()
      const listener = mock.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await write(management, '010101')
      await write(management, '010102 0203 010100')
      await write(management, '010103 0206 020431323334') // a duplicate
      await write(management, '010105 0203 010109') // does not exist
      fakeTime.runAll()

      assert.equal(management.getService().getCharacteristic(Characteristic.ConfigurationState).value, 0)
      assert.equal(listener.mock.callCount(), 0)
    })

    it('should emit the codes of each write, not the state when the timer fires', async () => {
      const management = new AccessCodeManagement()
      const listener = mock.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await write(management, '010103 0206 020431323334')
      await write(management, '010103 0206 020435353535')
      fakeTime.runAll()

      assert.deepEqual(listener.mock.calls[0]?.arguments, [
        [
          { identifier: 0, accessCode: '1234' },
        ],
      ])
      assert.deepEqual(listener.mock.calls[1]?.arguments, [
        [
          { identifier: 0, accessCode: '1234' },
          { identifier: 1, accessCode: '5555' },
        ],
      ])
    })
  })

  describe('a delegate', () => {
    it('should add a code through the delegate and answer with the identifier the delegate gives', async () => {
      const { management, calls, configurationState } = cloudLock()
      const listener = mock.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      assert.equal(await write(management, '010103 0206 020435363738'), hex('010103 030f 010114 020435363738 030100 040100'))
      assert.deepEqual(calls, ['prepare ADD', 'add 5678'])
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      assert.equal(configurationState(), 1)
      fakeTime.runAll()
      assert.equal(listener.mock.callCount(), 1)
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

      assert.deepEqual(answers(response), [
        { identifier: undefined, status: AccessCodeResponseStatus.SMALLER_THAN_MINIMUM_LENGTH },
        { identifier: undefined, status: AccessCodeResponseStatus.DUPLICATE },
        { identifier: undefined, status: AccessCodeResponseStatus.EXCEEDED_MAXIMUM_ALLOWED_ACCESS_CODES },
        { identifier: 30, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls, ['prepare ADD'])
      assert.deepEqual(management.getAccessCodes().map(code => code.identifier), [7, 30])
    })

    it('should change and remove a code through the delegate, and only once the delegate has done it', async () => {
      const { management, calls } = cloudLock()

      assert.deepEqual(answers(await write(management, '010104 0209 010107 020434333231')), [
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '4321' },
      ])

      assert.deepEqual(answers(await write(management, '010105 0203 010163')), [
        { identifier: 99, status: AccessCodeResponseStatus.DOES_NOT_EXIST },
      ])
      assert.deepEqual(answers(await write(management, '010105 0203 010107')), [
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(management.getAccessCodes(), [])
      assert.deepEqual(calls, [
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

      assert.equal(status(await write(management, '010104 0209 010107 020434333231')), AccessCodeResponseStatus.UNKNOWN)
      assert.equal(status(await write(management, '010105 0203 010107')), AccessCodeResponseStatus.UNKNOWN)
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
      ])
    })

    it('should answer a list and a read from the codes it holds, after prepareRequest', async () => {
      const lock = cloudLock({
        prepareRequest: () => lock.management.setAccessCodes([
          { identifier: 9, accessCode: '2468' },
        ]),
      })

      assert.deepEqual(answers(await write(lock.management, '010101')), [
        { identifier: 9, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(answers(await write(lock.management, '010102 0203 010107')), [
        { identifier: 7, status: AccessCodeResponseStatus.DOES_NOT_EXIST },
      ])
      assert.deepEqual(lock.calls, [])
    })

    it('should answer a write with the status of a HapStatusError which prepareRequest throws, and ask for nothing', async () => {
      const { management, calls } = cloudLock({
        prepareRequest: () => {
          throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        },
      })

      await assert.rejects(write(management, '010103 0206 020435363738'), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.deepEqual(calls, [])
      assert.equal(management.getAccessCodes().length, 1)
    })

    it('should answer an add whose Configuration State listener throws with the code\'s success, and report the throw as its warning', async () => {
      const { management } = cloudLock()
      const configurationState = management.getService().getCharacteristic(Characteristic.ConfigurationState)
      const warnings: string[] = []

      configurationState.on('change', () => {
        throw new Error('The listener failed.')
      })
      configurationState.on('characteristic-warning', (_type, message) => warnings.push(message))

      assert.deepEqual(answers(await write(management, ADD_5678)), [
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      assert.deepEqual(warnings, [LISTENER_FAILURE])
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
      const listener = mock.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)
      management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint).on('characteristic-warning', () => {})

      await assert.rejects(write(management, '010103 0206 020435363738  0000 0206 020439393939'), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.deepEqual(management.getAccessCodes().map(code => code.accessCode), ['1234', '5678'])
      assert.equal(configurationState(), 1)
      fakeTime.runAll()
      assert.ok(callArguments(listener).some(given => isDeepStrictEqual(given, [
        [
          { identifier: 7, accessCode: '1234' },
          { identifier: 20, accessCode: '5678' },
        ],
      ])))
    })

    it('should answer as failed a code the delegate gives an identifier another code has', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const { management } = cloudLock({
        handleAddRequest: async () => ({ identifier: 7 }),
      })

      assert.equal(status(await write(management, '010103 0206 020435363738')), AccessCodeResponseStatus.UNKNOWN)
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
      ])
      assert.deepEqual(callArguments(warn), [
        ['[Access Code] The access code delegate answered an add with the identifier 7, but another code holds that '
          + 'identifier. The code is answered as failed.'],
      ])
      warn.mock.restore()
    })

    it('should answer an add as succeeded when the lock reported its identifier with the same code before the delegate answered', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const lock = cloudLock({
        handleAddRequest: async (accessCode) => {
          lock.management.setAccessCodes([
            ...lock.management.getAccessCodes(),
            { identifier: 20, accessCode },
          ])
          return { identifier: 20 }
        },
      })
      const listener = mock.fn()
      lock.management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      assert.deepEqual(answers(await write(lock.management, '010103 0206 020435363738')), [
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(lock.management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      assert.equal(warn.mock.callCount(), 0)
      assert.equal(lock.configurationState(), 2)
      fakeTime.runAll()
      assert.equal(listener.mock.callCount(), 1)
      warn.mock.restore()
    })

    it('should answer as a duplicate an add whose code the lock reported under another identifier before the delegate answered, and hold none of it', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const lock = cloudLock({
        handleAddRequest: async () => {
          lock.management.setAccessCodes([
            { identifier: 7, accessCode: '1234' },
            { identifier: 30, accessCode: '5678' },
          ])
          return { identifier: 20 }
        },
      })
      const listener = mock.fn()
      lock.management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      assert.equal(status(await write(lock.management, ADD_5678)), AccessCodeResponseStatus.DUPLICATE)
      assert.deepEqual(lock.management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
        { identifier: 30, accessCode: '5678' },
      ])
      assert.deepEqual(callArguments(warn), [
        [
          refused('an add with the identifier 20', 'another identifier holds the same code'),
        ],
      ])
      assert.equal(lock.configurationState(), 1)
      fakeTime.runAll()
      assert.equal(listener.mock.callCount(), 0)
      warn.mock.restore()
    })

    it('should answer an add as over the maximum when the lock reported the codes at its maximum before the delegate answered', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const reported = [
        { identifier: 7, accessCode: '1234' },
        { identifier: 30, accessCode: '1111' },
      ]
      const management = limitedLock(2, async () => {
        management.setAccessCodes(reported)
        return { identifier: 20 }
      })

      assert.equal(status(await write(management, ADD_5678)), AccessCodeResponseStatus.EXCEEDED_MAXIMUM_ALLOWED_ACCESS_CODES)
      assert.deepEqual(management.getAccessCodes(), reported)
      assert.deepEqual(callArguments(warn), [
        [
          refused('an add with the identifier 20', 'the codes held are at the lock\'s maximum'),
        ],
      ])
      warn.mock.restore()
    })

    it('should answer by the add\'s own check first an add whose code and identifier the codes both refuse', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const lock = cloudLock({
        handleAddRequest: async () => {
          lock.management.setAccessCodes([
            { identifier: 7, accessCode: '1234' },
            { identifier: 30, accessCode: '5678' },
          ])
          return { identifier: 7 }
        },
      })

      assert.equal(status(await write(lock.management, ADD_5678)), AccessCodeResponseStatus.DUPLICATE)
      assert.deepEqual(lock.management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
        { identifier: 30, accessCode: '5678' },
      ])
      assert.deepEqual(callArguments(warn), [
        [
          refused('an add with the identifier 7', 'another identifier holds the same code'),
        ],
      ])
      warn.mock.restore()
    })

    it('should answer an update as not existing when the lock reported its identifier gone before the delegate answered, and hold nothing', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const lock = cloudLock({
        handleUpdateRequest: async () => {
          lock.management.setAccessCodes([])
        },
      })
      const listener = mock.fn()
      lock.management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      assert.deepEqual(answers(await write(lock.management, UPDATE_7)), [
        { identifier: 7, status: AccessCodeResponseStatus.DOES_NOT_EXIST },
      ])
      assert.deepEqual(lock.management.getAccessCodes(), [])
      assert.deepEqual(callArguments(warn), [
        [
          refused('an update of the identifier 7', 'no code is held under that identifier'),
        ],
      ])
      assert.equal(lock.configurationState(), 1)
      fakeTime.runAll()
      assert.equal(listener.mock.callCount(), 0)
      warn.mock.restore()
    })

    it('should answer as a duplicate an update whose new code the lock reported under another identifier before the delegate answered', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const reported = [
        { identifier: 7, accessCode: '1234' },
        { identifier: 8, accessCode: '4321' },
      ]
      const lock = cloudLock({
        handleUpdateRequest: async () => {
          lock.management.setAccessCodes(reported)
        },
      })

      assert.deepEqual(answers(await write(lock.management, UPDATE_7)), [
        { identifier: 7, status: AccessCodeResponseStatus.DUPLICATE },
      ])
      assert.deepEqual(lock.management.getAccessCodes(), reported)
      assert.deepEqual(callArguments(warn), [
        [
          refused('an update of the identifier 7', 'another identifier holds the same code'),
        ],
      ])
      warn.mock.restore()
    })

    it('should open each warning with the name of its service, or Access Code on the service it builds', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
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

      assert.equal(status(await write(built, '010103 0206 020435363738')), AccessCodeResponseStatus.UNKNOWN)
      assert.equal(status(await write(named, '010103 0206 020435363738')), AccessCodeResponseStatus.UNKNOWN)
      assert.deepEqual(callArguments(warn), [
        ['[Access Code] The access code delegate answered an add with success but no identifier. The code is answered as failed.'],
        ['[Keypad] The access code delegate answered an add with success but no identifier. The code is answered as failed.'],
      ])
      warn.mock.restore()
    })

    it('should answer a change as busy while a change is unfinished, and answer a list and a read written meanwhile once it ends', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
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
      await fakeTime.advanceAsync(0)
      await assert.rejects(write(management, ADD_9999), (reason: unknown) => reason === HAPStatus.RESOURCE_BUSY)
      const list = tracked(write(management, LIST))
      const read = tracked(write(management, '010102 0203 010114'))
      await fakeTime.advanceAsync(0)
      assert.deepEqual([list.settled, read.settled], [undefined, undefined])
      assert.deepEqual(calls, ['prepare ADD', 'add 5678'])

      first.resolve({ identifier: 20 })
      await one
      await fakeTime.advanceAsync(0)
      assert.deepEqual(answers(responseOf(list)), [
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(answers(responseOf(read)), [
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls.slice(2), ['prepare LIST', 'prepare READ'])
      assert.equal(warn.mock.callCount(), 0)

      assert.deepEqual(answers(await write(management, ADD_9999)), [
        { identifier: 21, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls.slice(4), ['prepare ADD', 'add 9999'])
      warn.mock.restore()
    })

    it('should answer an add the delegate never answers as timed out at its write\'s bound, warning once, each later change as busy, and a list and a '
      + 'read from the codes held', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const { management, calls } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          return new Promise<never>(() => {})
        },
      })
      const timers = fakeTime.pending

      await cutChange(management, ADD_5678)
      assert.deepEqual(callArguments(warn), [
        [
          cutWarning('an add'),
        ],
      ])

      await fakeTime.advanceAsync(1000)
      const busy = write(management, ADD_9999)
      assert.equal(fakeTime.pending, timers)
      await assert.rejects(busy, (reason: unknown) => reason === HAPStatus.RESOURCE_BUSY)
      assert.deepEqual(answers(await write(management, LIST)), [
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(answers(await write(management, READ_7)), [
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls, ['prepare ADD', 'add 5678'])
      assert.equal(fakeTime.pending, timers)
      assert.equal(warn.mock.callCount(), 1)
      warn.mock.restore()
    })

    it('should warn once of a prepareRequest that never answers its change, answer a list from the codes held and a change as busy, and handle the '
      + 'next change once it answers', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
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
      assert.deepEqual(callArguments(warn), [
        [
          cutWarning('the prepareRequest of an add'),
        ],
      ])
      assert.deepEqual(answers(await write(management, LIST)), [
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      await assert.rejects(write(management, ADD_9999), (reason: unknown) => reason === HAPStatus.RESOURCE_BUSY)
      assert.deepEqual(calls, ['prepare ADD'])

      first.resolve()
      await fakeTime.advanceAsync(0)
      assert.deepEqual(answers(await write(management, ADD_9999)), [
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls, [
        'prepare ADD',
        'prepare ADD',
        'add 9999',
      ])
      assert.equal(warn.mock.callCount(), 1)
      warn.mock.restore()
    })

    it('should answer a change with the status of a HapStatusError the delegate rejects with, raising no characteristic warning', async () => {
      const { management } = cloudLock({
        handleAddRequest: async () => {
          await Promise.resolve()
          throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
        },
      })
      const characteristicWarning = mock.fn()
      management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint).on('characteristic-warning', characteristicWarning)

      await assert.rejects(write(management, ADD_5678), (reason: unknown) => reason === HAPStatus.RESOURCE_BUSY)
      assert.equal(characteristicWarning.mock.callCount(), 0)
    })

    it('should record an add the delegate answers after its write timed out, as it arrives', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const late = deferred<{ identifier: number }>()
      const { management, calls, configurationState } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          return accessCode === '5678'
            ? late.promise
            : { identifier: 21 }
        },
      })
      const listener = mock.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, ADD_5678)
      assert.equal(configurationState(), 0)

      await fakeTime.advanceAsync(500)
      late.resolve({ identifier: 20 })
      await fakeTime.advanceAsync(0)
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      assert.equal(configurationState(), 1)
      fakeTime.runAll()
      assert.deepEqual(callArguments(listener), [
        [
          management.getAccessCodes(),
        ],
      ])

      assert.deepEqual(answers(await write(management, ADD_9999)), [
        { identifier: 21, status: AccessCodeResponseStatus.SUCCESS },
      ])
      warn.mock.restore()
    })

    it('should record an update the delegate answers after its write timed out, as it arrives', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const late = deferred()
      const { management, configurationState } = cloudLock({
        handleUpdateRequest: async () => late.promise,
      })
      const listener = mock.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, UPDATE_7)
      await fakeTime.advanceAsync(500)
      late.resolve()
      await fakeTime.advanceAsync(0)
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '4321' },
      ])
      assert.equal(configurationState(), 1)
      fakeTime.runAll()
      assert.deepEqual(callArguments(listener), [
        [
          management.getAccessCodes(),
        ],
      ])

      assert.deepEqual(answers(await write(management, ADD_9999)), [
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      warn.mock.restore()
    })

    it('should record a remove the delegate answers after its write timed out, as it arrives', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const late = deferred()
      const { management, configurationState } = cloudLock({
        handleRemoveRequest: async () => late.promise,
      })
      const listener = mock.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, REMOVE_7)
      await fakeTime.advanceAsync(500)
      late.resolve()
      await fakeTime.advanceAsync(0)
      assert.deepEqual(management.getAccessCodes(), [])
      assert.equal(configurationState(), 1)
      fakeTime.runAll()
      assert.deepEqual(callArguments(listener), [
        [[]],
      ])

      assert.deepEqual(answers(await write(management, ADD_9999)), [
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      warn.mock.restore()
    })

    it('should record as a change a late add whose code the lock reported under the identifier answered before it arrived', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const late = deferred<{ identifier: number }>()
      const { management, configurationState } = cloudLock({
        handleAddRequest: async () => late.promise,
      })
      const listener = mock.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, ADD_5678)
      management.setAccessCodes([
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      assert.equal(configurationState(), 1)

      await fakeTime.advanceAsync(500)
      late.resolve({ identifier: 20 })
      await fakeTime.advanceAsync(0)
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      assert.equal(configurationState(), 2)
      fakeTime.runAll()
      assert.equal(listener.mock.callCount(), 1)
      assert.deepEqual(callArguments(warn), [
        [
          cutWarning('an add'),
        ],
      ])
      warn.mock.restore()
    })

    it('should skip with a warning a late success the codes no longer fit, emitting nothing, and handle the next change', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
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
      const listener = mock.fn()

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
      await fakeTime.advanceAsync(0)
      fakeTime.runAll()

      assert.deepEqual(callArguments(warn).map(([line]) => line), [
        cutWarning('an add'),
        cutWarning('an update of the identifier 7'),
        skippedWarning('an add with the identifier 20', 'another code holds that identifier'),
        skippedWarning('an update of the identifier 7', 'no code is held under that identifier'),
      ])
      assert.deepEqual(added.management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '2468' },
      ])
      assert.deepEqual(updated.management.getAccessCodes(), [])
      assert.deepEqual(locks.map(({ configurationState }) => configurationState()), [1, 1])
      assert.equal(listener.mock.callCount(), 0)

      for (const { management } of locks) {
        assert.equal(status(await write(management, ADD_9999)), AccessCodeResponseStatus.SUCCESS)
      }
      warn.mock.restore()
    })

    for (const { label, maximumAccessCodes, code, cause } of [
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
    ]) {
      it(`should skip with a warning a late add ${label}`, async () => {
        const warn = mock.method(console, 'warn', () => undefined)
        const late = deferred<{ identifier: number }>()
        const management = limitedLock(maximumAccessCodes, async () => late.promise)
        const reported = [
          { identifier: 7, accessCode: '1234' },
          { identifier: 30, accessCode: code },
        ]

        await cutChange(management, ADD_5678)
        management.setAccessCodes(reported)
        late.resolve({ identifier: 20 })
        await fakeTime.advanceAsync(0)
        assert.equal(warn.mock.calls.at(-1)?.arguments[0], skippedWarning('an add with the identifier 20', cause))
        assert.deepEqual(management.getAccessCodes(), reported)
        warn.mock.restore()
      })
    }

    it('should record as a change a late remove whose identifier the lock reported removed before it arrived', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const late = deferred()
      const { management, configurationState } = cloudLock({
        handleRemoveRequest: async () => late.promise,
      })
      const listener = mock.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, REMOVE_7)
      management.setAccessCodes([])
      assert.equal(configurationState(), 1)

      late.resolve()
      await fakeTime.advanceAsync(0)
      assert.deepEqual(management.getAccessCodes(), [])
      assert.equal(configurationState(), 2)
      fakeTime.runAll()
      assert.deepEqual(callArguments(listener), [
        [[]],
      ])
      assert.deepEqual(callArguments(warn), [
        [
          cutWarning('a remove of the identifier 7'),
        ],
      ])
      warn.mock.restore()
    })

    it('should change nothing for a failure status, a throw or a rejection the delegate answers after its write timed out, and handle the next change', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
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
      const listener = mock.fn()

      for (const { management } of locks) {
        management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)
        await cutChange(management, ADD_5678)
      }

      await fakeTime.advanceAsync(500)
      failed.resolve({ status: AccessCodeResponseStatus.UNKNOWN })
      thrown.resolve()
      rejected.reject(new Error('The lock went away.'))
      await fakeTime.advanceAsync(0)
      fakeTime.runAll()

      assert.deepEqual(callArguments(warn).map(([line]) => line), Array.from({ length: 3 }, () => cutWarning('an add')))
      assert.deepEqual(locks.map(({ management }) => management.getAccessCodes()), Array.from({ length: 3 }, () => [
        { identifier: 7, accessCode: '1234' },
      ]))
      assert.deepEqual(locks.map(({ configurationState }) => configurationState()), [0, 0, 0])
      assert.equal(listener.mock.callCount(), 0)

      for (const { management } of locks) {
        assert.deepEqual(answers(await write(management, ADD_9999)), [
          { identifier: 21, status: AccessCodeResponseStatus.SUCCESS },
        ])
      }
      warn.mock.restore()
    })

    it('should report a Configuration State listener\'s throw while a late success is recorded as its warning, record the success, and handle the next '
      + 'change', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const error = mock.method(console, 'error', () => undefined)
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
      const listener = mock.fn()

      configurationState.once('change', () => {
        throw new Error('The listener failed.')
      })
      configurationState.on('characteristic-warning', (_type, message) => warnings.push(message))
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, ADD_5678)
      late.resolve({ identifier: 20 })
      await fakeTime.advanceAsync(0)
      fakeTime.runAll()
      assert.deepEqual(warnings, [LISTENER_FAILURE])
      assert.equal(error.mock.callCount(), 0)
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      assert.deepEqual(callArguments(listener), [
        [
          [
            { identifier: 7, accessCode: '1234' },
            { identifier: 20, accessCode: '5678' },
          ],
        ],
      ])

      assert.deepEqual(answers(await write(management, ADD_9999)), [
        { identifier: 21, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls, [
        'prepare ADD',
        'add 5678',
        'prepare ADD',
        'add 9999',
      ])
      error.mock.restore()
      warn.mock.restore()
    })

    it('should log a late answer it cannot read, and handle the next change', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const error = mock.method(console, 'error', () => undefined)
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
      await fakeTime.advanceAsync(0)
      const line = onlyArgument(error)
      assert.match(line, LATE_RECORD_FAILURE)
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
      ])

      assert.deepEqual(answers(await write(management, ADD_9999)), [
        { identifier: 21, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls, [
        'prepare ADD',
        'add 5678',
        'prepare ADD',
        'add 9999',
      ])
      error.mock.restore()
      warn.mock.restore()
    })

    it('should free the change at each way a timely change ends, the next add asked for', async () => {
      const prepareRequest = mock.fn<NonNullable<AccessCodeManagementDelegate['prepareRequest']>>()
      const handleAddRequest = mock.fn<AccessCodeManagementDelegate['handleAddRequest']>(async () => ({ identifier: 20 }))
      const refused = cloudLock()
      const prepared = cloudLock({ prepareRequest })
      const thrown = cloudLock({ handleAddRequest })
      prepareRequest.mock.mockImplementationOnce(() => {
        throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      })
      handleAddRequest.mock.mockImplementationOnce(async () => {
        throw new Error('The lock went away.')
      })
      thrown.management.getService().getCharacteristic(Characteristic.AccessCodeControlPoint).on('characteristic-warning', () => {})

      assert.equal(status(await write(refused.management, '010103 0206 020431323334')), AccessCodeResponseStatus.DUPLICATE)
      await assert.rejects(write(prepared.management, ADD_5678), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await assert.rejects(write(thrown.management, ADD_5678), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      for (const { management } of [refused, prepared, thrown]) {
        assert.deepEqual(answers(await write(management, ADD_9999)), [
          { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
        ])
      }
    })

    it('should keep a first code when the next code\'s call is cut, and record the next code as it arrives late', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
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
      const listener = mock.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)

      await cutChange(management, '010103 0206 020435363738  0000 0206 020439393939')
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
      ])
      assert.equal(configurationState(), 1)

      await fakeTime.advanceAsync(200)
      assert.equal(listener.mock.callCount(), 1)
      await assert.rejects(write(management, '010103 0206 020431313131'), (reason: unknown) => reason === HAPStatus.RESOURCE_BUSY)

      await fakeTime.advanceAsync(300)
      second.resolve({ identifier: 21 })
      await fakeTime.advanceAsync(0)
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
        { identifier: 20, accessCode: '5678' },
        { identifier: 21, accessCode: '9999' },
      ])
      assert.equal(configurationState(), 2)
      fakeTime.runAll()
      assert.equal(listener.mock.callCount(), 2)

      assert.deepEqual(answers(await write(management, '010103 0206 020431313131')), [
        { identifier: 22, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls, [
        'prepare ADD',
        'add 5678',
        'add 9999',
        'prepare ADD',
        'add 1111',
      ])
      warn.mock.restore()
    })

    it('should abort the signal once HAP-NodeJS stops waiting, and ask for no change after that', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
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
      await fakeTime.advanceAsync(8999)
      assert.equal(signal?.aborted, false)
      assert.equal(pending.settled, undefined)
      await fakeTime.advanceAsync(1)
      assert.equal(signal?.aborted, true)
      assert.deepEqual(pending.settled, { status: HAPStatus.OPERATION_TIMED_OUT })

      // The change already asked for finishes late and is held, and the next code is not asked for.
      first.resolve({ identifier: 20 })
      await fakeTime.advanceAsync(0)
      assert.deepEqual(calls, ['prepare ADD', 'add 5678'])
      assert.deepEqual(management.getAccessCodes().map(code => code.accessCode), ['1234', '5678'])
      warn.mock.restore()
    })

    it('should abort the signal of a write the delegate has not answered when destroyed', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const first = deferred<{ identifier: number }>()
      let signal: AbortSignal | undefined
      const { management, configurationState } = cloudLock({
        handleAddRequest: async (_accessCode, given) => {
          signal = given
          return first.promise
        },
      })

      const pending = tracked(write(management, ADD_5678))
      await fakeTime.advanceAsync(0)
      management.destroy()
      assert.equal(signal?.aborted, true)
      await fakeTime.advanceAsync(0)
      assert.deepEqual(pending.settled, { status: HAPStatus.SERVICE_COMMUNICATION_FAILURE })

      first.resolve({ identifier: 20 })
      await fakeTime.advanceAsync(0)
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
      ])
      assert.equal(configurationState(), 0)
      assert.equal(warn.mock.callCount(), 0)
      warn.mock.restore()
    })

    it('should check each update before the delegate, and ask it to update no code it refuses', async () => {
      const { management, calls } = cloudLock({}, [
        { identifier: 7, accessCode: '1234' },
        { identifier: 8, accessCode: '5678' },
      ])

      assert.equal(status(await write(management, '010104 0209 010163 020434333231')), AccessCodeResponseStatus.DOES_NOT_EXIST)
      assert.equal(status(await write(management, '010104 0208 010107 0203313233')), AccessCodeResponseStatus.SMALLER_THAN_MINIMUM_LENGTH)
      assert.equal(status(await write(management, '010104 0209 010107 020435363738')), AccessCodeResponseStatus.DUPLICATE)
      assert.deepEqual(calls, ['prepare UPDATE', 'prepare UPDATE', 'prepare UPDATE'])
    })

    it('should answer as failed an add the delegate gives an identifier which is not a whole number of 0 or more, and hold nothing', async () => {
      const warn = mock.method(console, 'warn', () => undefined)

      for (const identifier of [-1, 1.5]) {
        const { management } = cloudLock({
          handleAddRequest: async () => ({ identifier }),
        })

        assert.equal(status(await write(management, ADD_5678)), AccessCodeResponseStatus.UNKNOWN)
        assert.deepEqual(management.getAccessCodes(), [
          { identifier: 7, accessCode: '1234' },
        ])
      }
      assert.deepEqual(callArguments(warn).map(([line]) => line), [-1, 1.5].map(identifier => '[Access Code] The access code delegate answered an add with the '
        + `identifier ${identifier}, but that identifier is not a whole number of 0 or more. The code is answered as failed.`))
      warn.mock.restore()
    })

    it('should answer as failed an add the delegate answers with success but no identifier, and hold nothing', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const { management } = cloudLock({
        handleAddRequest: async () => ({ status: AccessCodeResponseStatus.SUCCESS }),
      })

      assert.equal(status(await write(management, ADD_5678)), AccessCodeResponseStatus.UNKNOWN)
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
      ])
      warn.mock.restore()
    })

    it('should ask for no change once a prepareRequest has destroyed the management, answering the write as a communication failure', async () => {
      const lock = cloudLock({
        prepareRequest: () => lock.management.destroy(),
      })

      await assert.rejects(write(lock.management, ADD_5678), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      assert.deepEqual(lock.calls, [])
      assert.deepEqual(lock.management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
      ])
    })

    it('should answer a write it cannot read without asking the delegate', async () => {
      const { management, calls } = cloudLock()

      assert.equal(await write(management, '0105ff'), hex('010100 0306 030100 040108'))
      assert.equal(status(await write(management, '010109')), AccessCodeResponseStatus.INVALID_REQUEST)
      assert.deepEqual(calls, [])
    })

    it('should answer as busy the second of two adds written in one tick, asking for the first alone', async () => {
      const { management, calls } = cloudLock()

      const first = write(management, ADD_5678)
      await assert.rejects(write(management, ADD_9999), (reason: unknown) => reason === HAPStatus.RESOURCE_BUSY)
      assert.deepEqual(answers(await first), [
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls, ['prepare ADD', 'add 5678'])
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
      await fakeTime.advanceAsync(0)
      const list = tracked(write(management, LIST))
      await fakeTime.advanceAsync(0)
      assert.equal(list.settled, undefined)

      first.resolve({ identifier: 20 })
      assert.deepEqual(answers(await add), [
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      await fakeTime.advanceAsync(0)
      assert.deepEqual(answers(responseOf(list)), [
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls, ['prepare ADD', 'add 5678', 'prepare LIST'])
      assert.equal(flight.most, 1)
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
      await fakeTime.advanceAsync(0)
      assert.deepEqual([one.settled, two.settled], [undefined, undefined])
      assert.deepEqual(calls, ['prepare LIST'])

      first.resolve()
      await fakeTime.advanceAsync(0)
      for (const list of [one, two]) {
        assert.deepEqual(answers(responseOf(list)), [
          { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
        ])
      }
      assert.deepEqual(calls, ['prepare LIST', 'prepare LIST'])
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
      await assert.rejects(write(management, ADD_9999), (reason: unknown) => reason === HAPStatus.RESOURCE_BUSY)
      assert.deepEqual(calls, ['prepare LIST'])

      first.resolve()
      await fakeTime.advanceAsync(0)
      assert.deepEqual(answers(responseOf(list)), [
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(answers(responseOf(add)), [
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls, ['prepare LIST', 'prepare ADD', 'add 5678'])
    })

    it('should answer as busy at its turn an add queued behind a list whose prepareRequest is cut, warning once of that call', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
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
      await fakeTime.advanceAsync(8999)
      assert.deepEqual([list.settled, add.settled], [undefined, undefined])
      await fakeTime.advanceAsync(1)
      assert.deepEqual(list.settled, { status: HAPStatus.OPERATION_TIMED_OUT })
      assert.deepEqual(add.settled, { status: HAPStatus.RESOURCE_BUSY })
      assert.deepEqual(calls, ['prepare LIST'])
      // the turn after the cut, at whose end a call still unanswered is warned of
      await fakeTime.advanceAsync(1)
      assert.deepEqual(callArguments(warn), [
        [
          cutWarning('the prepareRequest of a list'),
        ],
      ])

      first.resolve()
      await fakeTime.advanceAsync(0)
      assert.deepEqual(answers(await write(management, ADD_9999)), [
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls, ['prepare LIST', 'prepare ADD', 'add 9999'])
      warn.mock.restore()
    })

    it('should answer a list from the codes held while a cut add is unanswered, and call prepareRequest again once it settles', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const late = deferred<AccessCodeAddResult>()
      const { management, calls } = cloudLock({
        handleAddRequest: async (accessCode) => {
          calls.push(`add ${accessCode}`)
          return late.promise
        },
      })

      await cutChange(management, ADD_5678)
      assert.deepEqual(answers(await write(management, LIST)), [
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls, ['prepare ADD', 'add 5678'])

      late.resolve({ status: AccessCodeResponseStatus.UNKNOWN })
      await fakeTime.advanceAsync(0)
      assert.deepEqual(answers(await write(management, LIST)), [
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls, ['prepare ADD', 'add 5678', 'prepare LIST'])
      warn.mock.restore()
    })

    it('should take the next write after an add whose call rejects as its signal aborts, one call in flight at a time and no warning', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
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
      await fakeTime.advanceAsync(0)
      const list = tracked(write(management, LIST))
      await fakeTime.advanceAsync(9000)
      assert.deepEqual(add.settled, { status: HAPStatus.OPERATION_TIMED_OUT })
      // The list is answered with its prepareRequest or from the codes held, by whichever of the add's settlement and the list's turn comes first.
      assert.deepEqual(answers(responseOf(list)), [
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])

      assert.deepEqual(answers(await write(management, ADD_9999)), [
        { identifier: 21, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls.filter(call => call !== 'prepare LIST'), [
        'prepare ADD',
        'add 5678',
        'prepare ADD',
        'add 9999',
      ])
      assert.ok(calls.filter(call => call === 'prepare LIST').length <= 1)
      assert.equal(flight.most, 1)
      // the add's call answered as its signal aborted, so the turn after the cut finds no call left unanswered
      await fakeTime.advanceAsync(1)
      assert.equal(warn.mock.callCount(), 0)
      warn.mock.restore()
    })

    it('should end the write running and every write queued behind it as a communication failure at destroy, asking for nothing more', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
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
      await fakeTime.advanceAsync(0)
      management.destroy()
      await fakeTime.advanceAsync(0)
      assert.deepEqual(writes.map(({ settled }) => settled), Array.from({ length: 4 }, () => ({ status: HAPStatus.SERVICE_COMMUNICATION_FAILURE })))

      first.resolve()
      await fakeTime.advanceAsync(0)
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
      ])
      assert.deepEqual(calls, ['prepare LIST'])
      assert.equal(warn.mock.callCount(), 0)
      warn.mock.restore()
    })

    it('should answer a burst behind a slow prepareRequest in turn, from the codes held once that call is cut, one call in flight at a time', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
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
      await fakeTime.advanceAsync(8999)
      for (const unsettled of [list, add, read, last]) {
        assert.equal(unsettled.settled, undefined)
      }
      assert.deepEqual(second.settled, { status: HAPStatus.RESOURCE_BUSY })
      await fakeTime.advanceAsync(1)
      assert.deepEqual(list.settled, { status: HAPStatus.OPERATION_TIMED_OUT })
      assert.deepEqual(add.settled, { status: HAPStatus.RESOURCE_BUSY })
      for (const answered of [read, last]) {
        assert.deepEqual(answers(responseOf(answered)), [
          { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
        ])
      }
      assert.equal(prepares, 1)

      await fakeTime.advanceAsync(1500)
      const later = [ADD_5678, LIST].map(request => tracked(write(management, request)))
      await fakeTime.advanceAsync(1000)
      assert.deepEqual(answers(responseOf(later[0])), [
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(answers(responseOf(later[1])), [
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.equal(prepares, 3)
      assert.equal(flight.most, 1)
      assert.deepEqual(callArguments(warn), [
        [
          cutWarning('the prepareRequest of a list'),
        ],
      ])
      warn.mock.restore()
    })

    it('should make no delegate call on a signal destroy aborts between two calls of one write, at any count of microtask ticks', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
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
        await fakeTime.advanceAsync(0)
        assert.notEqual(pending.settled, undefined)
        endedBetween ||= asked.join() === '5678' && lock.management.hasAccessCode('5678')
      }

      assert.ok(!seenAborted.includes(true))
      assert.equal(endedBetween, true)
      warn.mock.restore()
    })

    it('should answer a list queued behind a slow list as timed out 9 seconds after its own read', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const never = deferred()
      let prepares = 0
      const { management } = cloudLock({
        prepareRequest: async () => ++prepares === 1
          ? pause(5000)
          : never.promise,
      })

      const one = tracked(write(management, LIST))
      const two = tracked(write(management, LIST))
      await fakeTime.advanceAsync(5000)
      assert.deepEqual(answers(responseOf(one)), [
        { identifier: 7, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.equal(two.settled, undefined)
      assert.equal(prepares, 2)
      await fakeTime.advanceAsync(3999)
      assert.equal(two.settled, undefined)
      await fakeTime.advanceAsync(1)
      assert.deepEqual(two.settled, { status: HAPStatus.OPERATION_TIMED_OUT })
      warn.mock.restore()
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

      assert.equal(status(await write(management, LIST)), AccessCodeResponseStatus.SUCCESS)
      assert.equal(status(await write(management, ADD_5678)), AccessCodeResponseStatus.SUCCESS)
      management.destroy()
      assert.deepEqual(signals.map(signal => signal.aborted), [false, false, false])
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
      await fakeTime.advanceAsync(0)
      assert.equal(status(responseOf(list)), AccessCodeResponseStatus.SUCCESS)
      assert.deepEqual(calls, ['prepare LIST', 'prepare ADD', 'add 5678'])

      // the list's end leaves the mark of the add that waited behind it
      const second = tracked(write(management, ADD_9999))
      await fakeTime.advanceAsync(0)
      assert.deepEqual(second.settled, { status: HAPStatus.RESOURCE_BUSY })

      added.resolve({ identifier: 20 })
      await fakeTime.advanceAsync(0)
      assert.deepEqual(answers(responseOf(first)), [
        { identifier: 20, status: AccessCodeResponseStatus.SUCCESS },
      ])
      assert.deepEqual(calls, ['prepare LIST', 'prepare ADD', 'add 5678'])
    })

    it('should answer an update with the failure status the delegate gives, warning nothing, when the lock reported its identifier gone meanwhile', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const lock = cloudLock({
        handleUpdateRequest: async () => {
          lock.management.setAccessCodes([])
          return AccessCodeResponseStatus.UNKNOWN
        },
      })

      assert.deepEqual(answers(await write(lock.management, UPDATE_7)), [
        { identifier: 7, status: AccessCodeResponseStatus.UNKNOWN },
      ])
      assert.equal(warn.mock.callCount(), 0)
      warn.mock.restore()
    })

    it('should change nothing for a late update the delegate answers with a failure status', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const late = deferred<AccessCodeResponseStatus>()
      const { management, configurationState } = cloudLock({
        handleUpdateRequest: async () => late.promise,
      })

      await cutChange(management, UPDATE_7)
      late.resolve(AccessCodeResponseStatus.UNKNOWN)
      await fakeTime.advanceAsync(0)
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
      ])
      assert.equal(configurationState(), 0)
      assert.deepEqual(callArguments(warn), [
        [
          cutWarning('an update of the identifier 7'),
        ],
      ])
      warn.mock.restore()
    })

    it('should change nothing for a late remove the delegate answers with a failure status', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const late = deferred<AccessCodeResponseStatus>()
      const { management, configurationState } = cloudLock({
        handleRemoveRequest: async () => late.promise,
      })

      await cutChange(management, REMOVE_7)
      late.resolve(AccessCodeResponseStatus.UNKNOWN)
      await fakeTime.advanceAsync(0)
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 7, accessCode: '1234' },
      ])
      assert.equal(configurationState(), 0)
      assert.deepEqual(callArguments(warn), [
        [
          cutWarning('a remove of the identifier 7'),
        ],
      ])
      warn.mock.restore()
    })

    for (const { request, call } of [
      { request: READ_7, call: 'the prepareRequest of a read' },
      { request: UPDATE_7, call: 'the prepareRequest of an update' },
      { request: REMOVE_7, call: 'the prepareRequest of a remove' },
    ]) {
      it(`should name its write in the warning of a cut prepareRequest: ${call}`, async () => {
        const warn = mock.method(console, 'warn', () => undefined)
        const { management } = cloudLock({
          prepareRequest: async () => deferred().promise,
        })

        await cutChange(management, request)
        assert.deepEqual(callArguments(warn), [
          [
            cutWarning(call),
          ],
        ])
        warn.mock.restore()
      })
    }
  })

  describe('setAccessCodes', () => {
    it('should replace the codes, raising the configuration state only when they differ, and emit nothing', async () => {
      const management = seeded()
      const listener = mock.fn()
      management.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, listener)
      const configurationState = () => management.getService().getCharacteristic(Characteristic.ConfigurationState).value

      management.setAccessCodes(management.getAccessCodes().reverse())
      assert.equal(configurationState(), 0)

      management.setAccessCodes([
        { identifier: 5, accessCode: '0000' },
      ])
      assert.deepEqual(management.getAccessCodes(), [
        { identifier: 5, accessCode: '0000' },
      ])
      assert.equal(configurationState(), 1)
      fakeTime.runAll()
      assert.equal(listener.mock.callCount(), 0)
    })

    it('should skip an identifier which is not a whole number of 0 or more and keep the last code of a repeated one, warning once and throwing nothing', () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const management = seeded()
      const configurationState = () => management.getService().getCharacteristic(Characteristic.ConfigurationState).value

      assert.doesNotThrow(() => management.setAccessCodes(UNEVEN_LIST))
      assert.deepEqual(management.getAccessCodes(), UNEVEN_LIST_TAKEN)
      assert.deepEqual(callArguments(warn), [
        [UNEVEN_LIST_WARNING],
      ])
      assert.equal(configurationState(), 1)

      fakeTime.advance(HOUR)
      management.setAccessCodes([
        { identifier: 4, accessCode: '6666' },
      ])
      assert.equal(warn.mock.callCount(), 1)
      warn.mock.restore()
    })

    it('should read the code list given to the constructor as it reads one given here, a clean list warning nothing', () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const management = new AccessCodeManagement({ accessCodes: UNEVEN_LIST })

      assert.deepEqual(management.getAccessCodes(), UNEVEN_LIST_TAKEN)
      assert.deepEqual(callArguments(warn), [
        [UNEVEN_LIST_WARNING],
      ])

      assert.equal(seeded().getAccessCodes().length, 3)
      assert.equal(warn.mock.callCount(), 1)
      warn.mock.restore()
    })

    it('should warn of a code list with a skipped identifier only once in the hour, and then with the count of such lists since the last warning', () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const management = seeded()
      const skipped = '[Access Code] HAP-NodeJS skips the code under the identifier -1 in the access code list, because an identifier must be a whole number '
        + 'of 0 or more.'

      management.setAccessCodes([
        { identifier: -1, accessCode: '3333' },
      ])
      fakeTime.advance(HOUR - 1)
      management.setAccessCodes([
        { identifier: -1, accessCode: '3333' },
        { identifier: 2, accessCode: '4444' },
      ])
      assert.equal(warn.mock.callCount(), 1)

      fakeTime.advance(1)
      management.setAccessCodes([
        { identifier: -1, accessCode: '3333' },
      ])
      assert.deepEqual(callArguments(warn), [
        [skipped],
        [`${skipped} HAP-NodeJS has read 2 such lists since the last warning.`],
      ])
      warn.mock.restore()
    })

    it('should skip an identifier which is not a number, its warning showing it with its type', () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const management = seeded()

      management.setAccessCodes([
        { identifier: '3' as unknown as number, accessCode: '5555' },
      ])
      assert.deepEqual(management.getAccessCodes(), [])
      assert.deepEqual(callArguments(warn), [
        ['[Access Code] HAP-NodeJS skips the code under the identifier \'3\' in the access code list, because an '
          + 'identifier must be a whole number of 0 or more.'],
      ])
      warn.mock.restore()
    })

    it('should skip an identifier whose inspect hook throws without running the hook, and throw nothing', () => {
      const warnings = skippedListWarnings({
        [inspect.custom]: () => {
          throw new Error('The inspect hook ran.')
        },
      })

      assert.equal(warnings.length, 2)
      for (const warning of warnings) {
        assert.match(warning, /^\[Access Code\] HAP-NodeJS skips the code under the identifier \{/)
      }
    })

    it('should name once an identifier several skipped entries share, counting the codes by entry', () => {
      const warn = mock.method(console, 'warn', () => undefined)

      seeded().setAccessCodes([
        { identifier: -1, accessCode: '3333' },
        { identifier: -1, accessCode: '4444' },
      ])
      assert.deepEqual(callArguments(warn), [
        ['[Access Code] HAP-NodeJS skips the codes under the identifier -1 in the access code list, because an '
          + 'identifier must be a whole number of 0 or more.'],
      ])
      warn.mock.restore()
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

      assert.equal(warnings.length, 2)
      for (const warning of warnings) {
        assert.match(warning, named)
      }
    })

    it('should do nothing after destroy, leaving the service to the management which took it over', () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const management = seeded()
      const service = management.getService()
      const configurationState = () => service.getCharacteristic(Characteristic.ConfigurationState).value
      management.destroy()
      const next = new AccessCodeManagement({ service })

      management.setAccessCodes([
        { identifier: 5, accessCode: '0000' },
      ])
      management.setAccessCodes(UNEVEN_LIST)
      assert.equal(management.getAccessCodes().length, 3)
      assert.deepEqual(next.getAccessCodes(), [])
      assert.equal(configurationState(), 0)
      assert.equal(warn.mock.callCount(), 0)
      warn.mock.restore()
    })
  })
})
