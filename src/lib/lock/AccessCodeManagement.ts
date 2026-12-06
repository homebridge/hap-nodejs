import type { AccessCode as AccessCodeService } from '../definitions/index.js'

import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'

import createDebug from 'debug'

import { Characteristic } from '../Characteristic.js'
import { HAPStatus } from '../HAPServer.js'
import { Service } from '../Service.js'
import { HapStatusError } from '../util/hapStatusError.js'
import { CHARACTERISTIC_TIMEOUT_AFTER_WARNING, CHARACTERISTIC_TIMEOUT_WARNING } from '../util/request-util.js'
import * as tlv from '../util/tlv.js'

const debug = createDebug('HAP-NodeJS:Lock:AccessCodeManagement')

enum AccessCodeSupportedConfigurationTypes {
  CHARACTER_SET = 0x01,
  MINIMUM_VALUE_LENGTH = 0x02,
  MAXIMUM_VALUE_LENGTH = 0x03,
  MAXIMUM_ACCESS_CODES = 0x04,
}

enum AccessCodeControlTypes {
  OPERATION_TYPE = 0x01,
  REQUEST = 0x02,
  RESPONSE = 0x03,
}

enum AccessCodeControlRequestTypes {
  IDENTIFIER = 0x01,
  ACCESS_CODE = 0x02,
}

enum AccessCodeControlResponseTypes {
  IDENTIFIER = 0x01,
  ACCESS_CODE = 0x02,
  FLAGS = 0x03,
  STATUS_CODE = 0x04,
}

/** The only character set HomeKit defines: the digits 0 to 9. */
const CHARACTER_SET_ARABIC_NUMERALS = 0x01

/**
 * What the Home app asks of the lock in one write to the Access Code Control Point.
 *
 * @group Lock
 */
export enum AccessCodeOperation {
  LIST = 1,
  READ = 2,
  ADD = 3,
  UPDATE = 4,
  REMOVE = 5,
}

/**
 * The result of one access code operation, as sent back to the Home app.
 *
 * @group Lock
 */
export enum AccessCodeResponseStatus {
  SUCCESS = 0,
  UNKNOWN = 1,
  EXCEEDED_MAXIMUM_ALLOWED_ACCESS_CODES = 2,
  TOO_MANY_BULK_OPERATIONS = 3,
  DUPLICATE = 4,
  SMALLER_THAN_MINIMUM_LENGTH = 5,
  LARGER_THAN_MAXIMUM_LENGTH = 6,
  INVALID_CHARACTER = 7,
  INVALID_REQUEST = 8,
  DOES_NOT_EXIST = 9,
}

/**
 * @group Lock
 */
export enum AccessCodeManagementEvent {
  ACCESS_CODES_UPDATED = 'update-access-codes',
}

/**
 * One access code stored on the lock.
 *
 * @group Lock
 */
export interface StoredAccessCode {
  /** The number the lock gave this code. The Home app uses it to read, change and remove the code. */
  identifier: number
  /** The code itself, digits only. */
  accessCode: string
}

/**
 * @group Lock
 */
export interface AccessCodeManagementOptions {
  /** The shortest code the lock accepts. Default 4. */
  minimumLength?: number
  /** The longest code the lock accepts. Default 8. */
  maximumLength?: number
  /** How many codes the lock can hold. Default 16. */
  maximumAccessCodes?: number
  /** The codes already on the lock, for example the ones saved before a restart. */
  accessCodes?: StoredAccessCode[]
  /** Supply your own instance to sideload the AccessCode service. */
  service?: AccessCodeService
  /**
   * For a lock which holds its codes itself, for example one reached through its maker's cloud: the delegate adds, changes and removes each code on
   * the lock before it is answered. See {@link AccessCodeManagementDelegate}.
   */
  delegate?: AccessCodeManagementDelegate
}

/**
 * The answer to {@link AccessCodeManagementDelegate.handleAddRequest}: the identifier of the code the lock now holds, or the status of a code it did
 * not store.
 *
 * @group Lock
 */
export type AccessCodeAddResult = { identifier: number, status?: never } | { identifier?: never, status: AccessCodeResponseStatus }

/**
 * Carries out the changes the Home app asks for on a lock which holds its codes itself, for example one reached through its maker's cloud.
 * {@link AccessCodeManagement} still reads each write, checks every code against its limits and the codes it holds, and answers the Home app: the
 * delegate is called only for a change it has checked, and the codes it holds change only once the delegate has made the change.
 *
 * Writes are handled one at a time. In a write which carries several codes, a status the delegate answers for one code is that code's answer, and the
 * next code is handled. A throw, or a rejection, ends the write as it ends any write a set handler throws from: a {@link HapStatusError} answers the
 * Home app with its status, and any other error as a communication failure. A change the delegate finished before that stays, and counts as a change.
 *
 * Each call is given a signal, which is aborted as Accessory times the write out, the same 9 seconds after the write arrives, and when the
 * AccessCodeManagement is destroyed. A change not yet sent to the lock should not be sent once it is aborted, and a change the delegate has not begun
 * by then is not asked for at all. The write is left for Accessory to answer with its timeout warning, as the camera's stream management leaves a
 * prepare it cuts off, while the next write starts: a call which never finishes holds up no write after it, and a call which outlasts its signal may
 * overlap the next write.
 *
 * A change the delegate finishes after its write ended still counts, as a write a set handler finishes after Accessory answered it as timed out still
 * sets the value: the codes held change, Configuration State goes up, and {@link AccessCodeManagementEvent.ACCESS_CODES_UPDATED} is emitted, which is
 * how the Home app learns of it when it next lists the codes. A code added by a write the Home app was told failed, a throw or the timeout, is held
 * for the Home app's retry, and so is the code of an add whose call never answered, where the codes held show it while the call still runs or at the
 * next {@link AccessCodeManagement.setAccessCodes} after it threw: the next add of that same code is answered with its identifier without asking the
 * delegate to add it, once a write which claims it is answered. This goes beyond the other parts of HAP-NodeJS, which know no retry: it is how locks
 * reached through a cloud answer an add of a code they already hold.
 *
 * A lock which takes one request at a time keeps a queue of its own, since a call which outlasts its signal may overlap the next write.
 *
 * @group Lock
 */
export interface AccessCodeManagementDelegate {
  /**
   * Called before each write is handled, a list and a read among them, once the write has been read. Throw a {@link HapStatusError} to answer the
   * write with its status, for example while the lock cannot be reached. Call {@link AccessCodeManagement.setAccessCodes} in it where the codes on the
   * lock may have changed.
   *
   * @param operation - what the write asks for
   * @param signal - aborted once HAP-NodeJS stops waiting for the write
   */
  prepareRequest?(operation: AccessCodeOperation, signal: AbortSignal): void | Promise<void>

  /**
   * Adds a code to the lock.
   *
   * @param accessCode - the code to add, which is within the lock's limits and not one of the codes held
   * @param signal - aborted once HAP-NodeJS stops waiting for the write
   * @returns the identifier the lock gave the code, or the status of a code the lock did not store. The lock's identifier stands: a code the codes held
   * show under it is one the lock no longer holds, and is replaced. After a write timed out, the Home app may send the same add again while the first
   * call is still running: answer it from that call, or with the code's identifier once the lock holds it, rather than sending it to the lock again.
   */
  handleAddRequest(accessCode: string, signal: AbortSignal): AccessCodeAddResult | Promise<AccessCodeAddResult>

  /**
   * Changes a code on the lock.
   *
   * @param identifier - the identifier of the code, one of the codes held
   * @param accessCode - the new code, which is within the lock's limits and not one of the other codes held
   * @param signal - aborted once HAP-NodeJS stops waiting for the write
   * @returns nothing or {@link AccessCodeResponseStatus.SUCCESS} once the code is changed, or the status of a code the lock did not change
   */
  handleUpdateRequest(identifier: number, accessCode: string, signal: AbortSignal):
    AccessCodeResponseStatus | void | Promise<AccessCodeResponseStatus | void>

  /**
   * Removes a code from the lock.
   *
   * @param identifier - the identifier of the code, one of the codes held
   * @param signal - aborted once HAP-NodeJS stops waiting for the write
   * @returns nothing or {@link AccessCodeResponseStatus.SUCCESS} once the code is removed, or the status of a code the lock did not remove
   */
  handleRemoveRequest(identifier: number, signal: AbortSignal):
    AccessCodeResponseStatus | void | Promise<AccessCodeResponseStatus | void>
}

interface AccessCodeRequest {
  identifier?: number
  accessCode?: string
}

/**
 * A change the delegate made in one write.
 */
interface AccessCodeChange {
  operation: AccessCodeOperation
  identifier: number
  accessCode: string
}

/**
 * What one write changed, and the codes it answers as added, a claim among them.
 */
interface WriteOutcome {
  changes: AccessCodeChange[]
  added: { identifier: number, accessCode: string }[]
}

function isResponseStatus(value: unknown): value is AccessCodeResponseStatus {
  return typeof value === 'number' && typeof AccessCodeResponseStatus[value] === 'string'
}

interface AccessCodeResult {
  identifier?: number
  accessCode?: string
  status: AccessCodeResponseStatus
}

export declare interface AccessCodeManagement {
  on(event: 'update-access-codes', listener: (accessCodes: StoredAccessCode[]) => void): this

  emit(event: 'update-access-codes', accessCodes: StoredAccessCode[]): boolean
}

/**
 * Handles the AccessCode service of a lock with a keypad: the Home app lists, adds, changes and removes the codes
 * people type on the keypad.
 *
 * The codes are kept in memory. Listen for {@link AccessCodeManagementEvent.ACCESS_CODES_UPDATED} to save them and to
 * send them to the lock, and pass the saved ones back as {@link AccessCodeManagementOptions.accessCodes} on the next start.
 *
 * A lock which holds its codes itself, for example one reached through its maker's cloud, gives an {@link AccessCodeManagementDelegate}, which
 * changes the codes on the lock before the Home app is answered, and hands over the codes the lock holds with {@link setAccessCodes} whenever they
 * change outside the Home app.
 *
 * HomeKit does not document this service. The layout comes from Apple's own HomeKit code, and matches the public
 * reverse engineering in https://github.com/rednblkx/homekit-lock-access-code.
 *
 * @example
 * ```ts
 * // an accessory restored from the cache already has the service: hand it over, so no second one is added
 * const cachedService = accessory.getService(Service.AccessCode);
 * const accessCodes = new AccessCodeManagement({ accessCodes: savedCodes, service: cachedService });
 * if (!cachedService) {
 *   accessory.addService(accessCodes.getService());
 * }
 *
 * accessCodes.on(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, (codes) => {
 *   // save the codes, and send them to the lock
 * });
 *
 * // when someone types a code on the keypad
 * if (accessCodes.hasAccessCode('1234')) {
 *   // unlock
 * }
 * ```
 *
 * @example
 * A lock which holds its codes itself: each change is made on the lock before the Home app is answered.
 *
 * ```ts
 * const cachedService = accessory.getService(Service.AccessCode);
 * const accessCodes = new AccessCodeManagement({
 *   accessCodes: await lock.listCodes(),
 *   service: cachedService,
 *   delegate: {
 *     prepareRequest: () => {
 *       if (!lock.reachable) {
 *         throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
 *       }
 *     },
 *     handleAddRequest: async (accessCode, signal) => ({ identifier: await lock.addCode(accessCode, { signal }) }),
 *     handleUpdateRequest: async (identifier, accessCode, signal) => {
 *       await lock.changeCode(identifier, accessCode, { signal });
 *     },
 *     handleRemoveRequest: async (identifier, signal) => {
 *       await lock.removeCode(identifier, { signal });
 *     },
 *   },
 * });
 * if (!cachedService) {
 *   accessory.addService(accessCodes.getService());
 * }
 *
 * // codes changed outside the Home app
 * lock.on('codes', (codes) => accessCodes.setAccessCodes(codes));
 * ```
 *
 * @group Lock
 */
export class AccessCodeManagement extends EventEmitter {
  private readonly accessCodeService: AccessCodeService

  private readonly minimumLength: number
  private readonly maximumLength: number
  private readonly maximumAccessCodes: number

  private readonly accessCodes = new Map<number, string>()

  private readonly delegate?: AccessCodeManagementDelegate
  // The delegate's writes, one at a time, and the aborts of those not yet answered
  private writeQueue: Promise<unknown> = Promise.resolve()
  private readonly pendingWrites = new Set<AbortController>()
  // After destroy, a change the delegate finishes touches neither the codes held nor the service
  private destroyed = false
  // The codes added by writes the Home app was told failed, by identifier, which the Home app's retry of the same add claims
  private readonly unclaimed = new Map<number, string>()
  // The identifiers an add has been answered with, which no claim hands out again
  private readonly given = new Set<number>()
  // The codes of adds whose call threw, which the next setAccessCodes settles: a code it shows waits for a retry, and any other is dropped
  private readonly unconfirmed = new Set<string>()
  // The adds whose call still runs, by code, which a retry claims where the codes held show the code
  private readonly addsRunning = new Map<string, number>()

  /**
   * A counter which goes up by one whenever the codes change.
   * How the Home app uses the Configuration State characteristic is not confirmed; a change counter is the usual meaning.
   */
  private configurationState = 0

  /**
   * Instantiates a new AccessCodeManagement.
   *
   * @param {AccessCodeManagementOptions} options - the limits of the lock, the codes it holds and your own AccessCode service
   */
  constructor(options: AccessCodeManagementOptions = {}) {
    super()

    this.minimumLength = options.minimumLength ?? 4
    this.maximumLength = options.maximumLength ?? 8
    this.maximumAccessCodes = options.maximumAccessCodes ?? 16
    for (const { identifier, accessCode } of options.accessCodes ?? []) {
      this.accessCodes.set(identifier, accessCode)
    }
    this.delegate = options.delegate

    this.accessCodeService = options.service || new Service.AccessCode()
    this.setupServiceHandlers()
  }

  /**
   * @returns the AccessCode service
   */
  public getService(): AccessCodeService {
    return this.accessCodeService
  }

  /**
   * @returns the codes stored on the lock, in the order of their identifiers
   */
  public getAccessCodes(): StoredAccessCode[] {
    return [...this.accessCodes]
      .sort(([a], [b]) => a - b)
      .map(([identifier, accessCode]) => ({ identifier, accessCode }))
  }

  /**
   * Whether a code typed on the keypad is one of the stored codes.
   *
   * @param accessCode - the code which was typed
   */
  public hasAccessCode(accessCode: string): boolean {
    return [
      ...this.accessCodes.values(),
    ].includes(accessCode)
  }

  /**
   * Replaces the codes held with the codes on the lock, for codes which changed outside the Home app.
   * Configuration State goes up when they differ. {@link AccessCodeManagementEvent.ACCESS_CODES_UPDATED} is not emitted: it tells of the changes the
   * Home app makes. It throws an `Error` for an identifier which is not a whole number of 0 or more, and for two codes which share one. After
   * {@link destroy} it does nothing.
   *
   * @param accessCodes - every code on the lock
   */
  public setAccessCodes(accessCodes: StoredAccessCode[]): void {
    if (this.destroyed) {
      return
    }

    const next = new Map<number, string>()
    for (const { identifier, accessCode } of accessCodes) {
      if (!Number.isSafeInteger(identifier) || identifier < 0) {
        throw new Error(`An access code identifier must be a whole number of 0 or more, not ${identifier}`)
      }
      if (next.has(identifier)) {
        throw new Error(`Two access codes share the identifier ${identifier}`)
      }
      next.set(identifier, accessCode)
    }

    // An add whose call threw is settled by the first list after it: a code the lock shows waits for the Home app's retry, and any other is dropped
    for (const accessCode of this.unconfirmed) {
      for (const [identifier, held] of next) {
        if (held === accessCode && !this.given.has(identifier)) {
          this.unclaimed.set(identifier, accessCode)
        }
      }
    }
    this.unconfirmed.clear()

    if (next.size === this.accessCodes.size && [...next].every(([identifier, accessCode]) => this.accessCodes.get(identifier) === accessCode)) {
      return
    }

    this.accessCodes.clear()
    for (const [identifier, accessCode] of next) {
      this.accessCodes.set(identifier, accessCode)
    }
    for (const [identifier, accessCode] of this.unclaimed) {
      if (next.get(identifier) !== accessCode) {
        this.unclaimed.delete(identifier)
      }
    }
    for (const identifier of this.given) {
      if (!next.has(identifier)) {
        this.given.delete(identifier)
      }
    }
    this.raiseConfigurationState()
  }

  /**
   * This destroys the AccessCodeManagement.
   * It unregisters the SET handler it has associated with the given AccessCode service.
   * It removes all event handlers which were registered to this object.
   * It aborts the signal of every write the delegate has not answered: a queued write is answered as a communication failure, as is a running one
   * once its call returns, unless Accessory has timed it out by then. It releases the answers held for the controllers which wrote, as the camera's
   * stream management does at its destroy. A change the delegate finishes after this touches neither the codes held nor the service, which a new
   * AccessCodeManagement may own by then: hand it the codes on the lock with {@link setAccessCodes}.
   */
  public destroy(): void {
    this.destroyed = true
    this.removeAllListeners()

    for (const pending of this.pendingWrites) {
      pending.abort(new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE))
    }
    this.pendingWrites.clear()

    const controlPoint = this.accessCodeService.getCharacteristic(Characteristic.AccessCodeControlPoint)
    controlPoint.removeOnSet()
    controlPoint.releaseTransientAnswers()
  }

  /**
   * Reads a write: the operation as far as it can be read, and its requests, or none where the write cannot be read.
   */
  private decodeWrite(value: string): { operation?: number, requests?: AccessCodeRequest[] } {
    let operation: number | undefined
    try {
      const objects = tlv.decodeWithLists(Buffer.from(value, 'base64'))
      const operationData = objects[AccessCodeControlTypes.OPERATION_TYPE] as Buffer | undefined
      operation = operationData
        ? tlv.readVariableUIntLE(operationData)
        : undefined

      const requestData = objects[AccessCodeControlTypes.REQUEST]
      const requests = (requestData === undefined
        ? []
        : Array.isArray(requestData)
          ? requestData
          : [requestData])
        .map((data) => {
          const fields = tlv.decode(data)
          const identifier = fields[AccessCodeControlRequestTypes.IDENTIFIER]
          return {
            identifier: identifier
              ? tlv.readVariableUIntLE(identifier)
              : undefined,
            accessCode: fields[AccessCodeControlRequestTypes.ACCESS_CODE]?.toString('utf8'),
          }
        })
      return { operation, requests }
    } catch {
      return { operation }
    }
  }

  private handleControlPointWrite(value: string): string | Promise<string> {
    if (this.delegate) {
      return this.handleDelegatedWrite(this.delegate, value)
    }

    const { operation, requests } = this.decodeWrite(value)
    let results: AccessCodeResult[]
    let changed = false

    if (requests === undefined) {
      results = [
        { status: AccessCodeResponseStatus.INVALID_REQUEST },
      ]
    } else {
      switch (operation) {
        case AccessCodeOperation.LIST:
          results = this.getAccessCodes().map(code => ({ ...code, status: AccessCodeResponseStatus.SUCCESS }))
          break
        case AccessCodeOperation.READ:
          results = requests.map(({ identifier }) => this.read(identifier))
          break
        case AccessCodeOperation.ADD:
          results = requests.map(({ accessCode }) => this.add(accessCode))
          break
        case AccessCodeOperation.UPDATE:
          results = requests.map(({ identifier, accessCode }) => this.update(identifier, accessCode))
          break
        case AccessCodeOperation.REMOVE:
          results = requests.map(({ identifier }) => this.remove(identifier))
          break
        default:
          results = [
            { status: AccessCodeResponseStatus.INVALID_REQUEST },
          ]
      }
      // READ never changes anything, and LIST has no requests
      changed = operation !== AccessCodeOperation.LIST && operation !== AccessCodeOperation.READ
        && results.some(result => result.status === AccessCodeResponseStatus.SUCCESS)
    }

    if (changed) {
      this.codesChanged()
    }

    return this.encodeResponse(operation, results).toString('base64')
  }

  /**
   * A write on a lock with a delegate: read and checked here, each change made by the delegate, one write at a time.
   */
  private async handleDelegatedWrite(delegate: AccessCodeManagementDelegate, value: string): Promise<string> {
    const { operation, requests } = this.decodeWrite(value)
    if (requests === undefined || operation === undefined || !(operation in AccessCodeOperation)) {
      return this.encodeResponse(operation, [
        { status: AccessCodeResponseStatus.INVALID_REQUEST },
      ]).toString('base64')
    }

    return this.inTurn(signal => this.runDelegatedWrite(delegate, operation, requests, signal))
  }

  /**
   * Runs one write of the queue with a signal of its own, which aborts at the time Accessory times a write out, the time the camera's stream management
   * gives a prepare, and at destroy. Its time starts as the write is queued, so a write which waits for the one before it has less of it left. The next
   * write starts as this one settles or its signal aborts, whichever comes first, while this one is left for Accessory's own timer to answer.
   */
  private async inTurn<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(new HapStatusError(HAPStatus.OPERATION_TIMED_OUT)),
      CHARACTERISTIC_TIMEOUT_WARNING + CHARACTERISTIC_TIMEOUT_AFTER_WARNING)
    timer.unref()
    this.pendingWrites.add(abort)

    const aborted = new Promise<void>((resolve) => {
      abort.signal.addEventListener('abort', () => {
        this.pendingWrites.delete(abort)
        resolve()
      }, { once: true })
    })

    const turn = this.writeQueue.then(() => work(abort.signal))
    this.writeQueue = Promise.race([turn, aborted]).catch(() => undefined)
    try {
      return await turn
    } finally {
      clearTimeout(timer)
      this.pendingWrites.delete(abort)
    }
  }

  private async runDelegatedWrite(
    delegate: AccessCodeManagementDelegate,
    operation: AccessCodeOperation,
    requests: AccessCodeRequest[],
    signal: AbortSignal,
  ): Promise<string> {
    signal.throwIfAborted()
    await delegate.prepareRequest?.(operation, signal)

    const results: AccessCodeResult[] = []
    const outcome: WriteOutcome = { changes: [], added: [] }
    let failure: { error: unknown } | undefined
    try {
      switch (operation) {
        case AccessCodeOperation.LIST:
          results.push(...this.getAccessCodes().map(code => ({ ...code, status: AccessCodeResponseStatus.SUCCESS })))
          break
        case AccessCodeOperation.READ:
          results.push(...requests.map(({ identifier }) => this.read(identifier)))
          break
        default:
          for (const request of requests) {
            results.push(await this.delegatedChange(delegate, operation, request, signal, outcome))
          }
      }
    } catch (error) {
      failure = { error }
    }

    // A write whose signal aborted was timed out, or failed at destroy, before it was finished
    this.settleWrite(outcome, failure !== undefined || signal.aborted)

    if (failure) {
      throw failure.error
    }
    // A write answered only after its signal aborted was timed out or failed at destroy, as it is settled above
    signal.throwIfAborted()
    return this.encodeResponse(operation, results).toString('base64')
  }

  /**
   * Asks the delegate for one code's change, and notes what it changed in the write's outcome. A write which already ended asks for nothing more, and a
   * call which returns after destroy changes nothing and fails its write, as the camera's stream management answers a prepare of an ended session.
   */
  private async delegatedChange(
    delegate: AccessCodeManagementDelegate,
    operation: AccessCodeOperation,
    { identifier, accessCode }: AccessCodeRequest,
    signal: AbortSignal,
    outcome: WriteOutcome,
  ): Promise<AccessCodeResult> {
    signal.throwIfAborted()

    switch (operation) {
      case AccessCodeOperation.ADD: {
        const claimed = accessCode === undefined
          ? undefined
          : this.claim(accessCode)
        if (claimed !== undefined && accessCode !== undefined) {
          debug('[%s] An add claims access code %d, which a write the Home app was told failed left on the lock', this.accessCodeService.displayName, claimed)
          outcome.added.push({ identifier: claimed, accessCode })
          return { identifier: claimed, accessCode, status: AccessCodeResponseStatus.SUCCESS }
        }

        const refused = this.refuseAdd(accessCode)
        if (refused || accessCode === undefined) {
          return refused ?? { accessCode, status: AccessCodeResponseStatus.INVALID_REQUEST }
        }

        // the add is unconfirmed until its call returns an answer
        let answer: { identifier: number } | { status: AccessCodeResponseStatus }
        this.addsRunning.set(accessCode, (this.addsRunning.get(accessCode) ?? 0) + 1)
        try {
          answer = this.readAddAnswer(await delegate.handleAddRequest(accessCode, signal))
        } catch (error) {
          this.unconfirmed.add(accessCode)
          throw error
        } finally {
          const running = (this.addsRunning.get(accessCode) ?? 1) - 1
          if (running > 0) {
            this.addsRunning.set(accessCode, running)
          } else {
            this.addsRunning.delete(accessCode)
          }
        }
        this.unconfirmed.delete(accessCode)
        this.throwIfDestroyed()
        if (!('identifier' in answer)) {
          return { accessCode, status: answer.status }
        }

        // The lock's identifier stands: a code the codes held show under it is one the lock no longer holds
        const held = this.accessCodes.get(answer.identifier)
        if (held !== undefined && held !== accessCode) {
          console.warn(`[${this.accessCodeService.displayName}] The access code delegate gave an added code the identifier ${answer.identifier}, which the `
            + 'codes held showed for another code. That code is no longer on the lock, and the added code replaces it.')
        }
        if (held !== accessCode) {
          this.accessCodes.set(answer.identifier, accessCode)
          outcome.changes.push({ operation, identifier: answer.identifier, accessCode })
        }
        outcome.added.push({ identifier: answer.identifier, accessCode })
        return { identifier: answer.identifier, accessCode, status: AccessCodeResponseStatus.SUCCESS }
      }
      case AccessCodeOperation.UPDATE: {
        const refused = this.refuseUpdate(identifier, accessCode)
        if (refused || identifier === undefined || accessCode === undefined) {
          return refused ?? { identifier, status: AccessCodeResponseStatus.INVALID_REQUEST }
        }

        const status = this.readChangeAnswer(await delegate.handleUpdateRequest(identifier, accessCode, signal), 'change')
        this.throwIfDestroyed()
        if (status !== AccessCodeResponseStatus.SUCCESS) {
          return { identifier, status }
        }

        if (this.accessCodes.get(identifier) !== accessCode) {
          this.accessCodes.set(identifier, accessCode)
          outcome.changes.push({ operation, identifier, accessCode })
        }
        this.unclaimed.delete(identifier)
        return { identifier, accessCode, status: AccessCodeResponseStatus.SUCCESS }
      }
      default: {
        const held = this.read(identifier)
        if (held.status !== AccessCodeResponseStatus.SUCCESS || identifier === undefined || held.accessCode === undefined) {
          return held
        }

        const status = this.readChangeAnswer(await delegate.handleRemoveRequest(identifier, signal), 'remove')
        this.throwIfDestroyed()
        if (status !== AccessCodeResponseStatus.SUCCESS) {
          return { identifier, status }
        }

        if (this.accessCodes.delete(identifier)) {
          outcome.changes.push({ operation: AccessCodeOperation.REMOVE, identifier, accessCode: held.accessCode })
        }
        this.unclaimed.delete(identifier)
        this.given.delete(identifier)
        return held
      }
    }
  }

  private throwIfDestroyed(): void {
    if (this.destroyed) {
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
  }

  /**
   * Reads the delegate's answer to an add. An answer with both an identifier and a status is read by its identifier, since the lock holds the code, with a
   * warning, as Characteristic warns of a write response it cannot use. An answer of another form, which the types do not allow, is answered as a failed
   * code with a warning, as a success without an identifier is.
   */
  private readAddAnswer(answer: unknown): { identifier: number } | { status: AccessCodeResponseStatus } {
    if (typeof answer === 'object' && answer !== null) {
      const { identifier, status } = answer as { identifier?: unknown, status?: unknown }
      if (typeof identifier === 'number' && Number.isSafeInteger(identifier) && identifier >= 0) {
        if (status !== undefined) {
          console.warn(`[${this.accessCodeService.displayName}] The access code delegate answered an add with both an identifier and a status. The lock `
            + 'holds the code, which is answered with its identifier, and the status is ignored.')
        }
        return { identifier }
      }
      if (identifier === undefined && isResponseStatus(status) && status !== AccessCodeResponseStatus.SUCCESS) {
        return { status }
      }
    }

    console.warn(`[${this.accessCodeService.displayName}] The access code delegate answered an add with neither { identifier }, a whole number of 0 or `
      + 'more, nor { status }, a status other than success. The code is answered as failed.')
    return { status: AccessCodeResponseStatus.UNKNOWN }
  }

  /**
   * Reads the delegate's answer to a change or a remove: nothing for a success, or an {@link AccessCodeResponseStatus}. An answer of another form is
   * answered as a failed code with a warning.
   */
  private readChangeAnswer(answer: unknown, request: 'change' | 'remove'): AccessCodeResponseStatus {
    if (answer === undefined) {
      return AccessCodeResponseStatus.SUCCESS
    }
    if (isResponseStatus(answer)) {
      return answer
    }

    console.warn(`[${this.accessCodeService.displayName}] The access code delegate answered a ${request} with neither nothing nor an `
      + 'AccessCodeResponseStatus. The code is answered as failed.')
    return AccessCodeResponseStatus.UNKNOWN
  }

  /**
   * Settles a write. Every change counts however late it finished, as a write a set handler finishes after its timeout still sets the value, and the
   * lock keeps it. The codes a write answered to the Home app are given, and no claim hands them out again. The codes a write added or claimed which the
   * Home app was told failed wait for the Home app's retry, unless an answered write gave them out already.
   */
  private settleWrite(outcome: WriteOutcome, failed: boolean): void {
    if (this.destroyed) {
      return
    }

    for (const { identifier, accessCode } of outcome.added) {
      if (!failed) {
        this.given.add(identifier)
        this.unclaimed.delete(identifier)
        this.unconfirmed.delete(accessCode)
      } else if (!this.given.has(identifier)) {
        debug('[%s] Access code %d was added by a write the Home app was told failed, and waits for a retry to claim it',
          this.accessCodeService.displayName, identifier)
        this.unclaimed.set(identifier, accessCode)
      }
    }

    if (outcome.changes.length > 0) {
      this.codesChanged()
    }
  }

  /**
   * Claims a code which a write the Home app was told failed left on the lock: one a failed write added, or one whose add never returned an answer and
   * which the codes held show while its call still runs. A code given to the Home app is never claimed.
   *
   * @returns the code's identifier, or `undefined` where no such code waits
   */
  private claim(accessCode: string): number | undefined {
    for (const [identifier, waiting] of this.unclaimed) {
      if (waiting === accessCode) {
        this.unclaimed.delete(identifier)
        if (this.accessCodes.get(identifier) === accessCode && !this.given.has(identifier)) {
          return identifier
        }
      }
    }

    if (this.addsRunning.has(accessCode)) {
      for (const [identifier, held] of this.accessCodes) {
        if (held === accessCode && !this.given.has(identifier)) {
          return identifier
        }
      }
    }
    return undefined
  }

  private raiseConfigurationState(): void {
    this.configurationState = this.configurationState >= 0xFFFF
      ? 1
      : this.configurationState + 1
    this.accessCodeService.updateCharacteristic(Characteristic.ConfigurationState, this.configurationState)
  }

  /**
   * The Home app changed the codes: Configuration State goes up, and the codes are emitted.
   */
  private codesChanged(): void {
    this.raiseConfigurationState()

    const accessCodes = this.getAccessCodes()
    setTimeout(() => { // timeout this so any action won't be executed on sync to the HAP request
      // the codes of this write, not the state at the time the timer fires: another write may have followed by then
      this.emit(AccessCodeManagementEvent.ACCESS_CODES_UPDATED, accessCodes)
    }, 0).unref()
  }

  private read(identifier: number | undefined): AccessCodeResult {
    const accessCode = identifier === undefined
      ? undefined
      : this.accessCodes.get(identifier)
    return accessCode === undefined
      ? { identifier, status: AccessCodeResponseStatus.DOES_NOT_EXIST }
      : { identifier, accessCode, status: AccessCodeResponseStatus.SUCCESS }
  }

  /**
   * @returns the answer to a code which cannot be added, or `undefined` for a code which can
   */
  private refuseAdd(accessCode: string | undefined): AccessCodeResult | undefined {
    const invalid = this.validate(accessCode)
    if (invalid !== undefined) {
      return { accessCode, status: invalid }
    }
    if (this.accessCodes.size >= this.maximumAccessCodes) {
      return { accessCode, status: AccessCodeResponseStatus.EXCEEDED_MAXIMUM_ALLOWED_ACCESS_CODES }
    }
    return undefined
  }

  /**
   * @returns the answer to a change which cannot be made, or `undefined` for one which can
   */
  private refuseUpdate(identifier: number | undefined, accessCode: string | undefined): AccessCodeResult | undefined {
    if (identifier === undefined || !this.accessCodes.has(identifier)) {
      return { identifier, status: AccessCodeResponseStatus.DOES_NOT_EXIST }
    }
    const invalid = this.validate(accessCode, identifier)
    if (invalid !== undefined) {
      return { identifier, status: invalid }
    }
    return undefined
  }

  private add(accessCode: string | undefined): AccessCodeResult {
    const refused = this.refuseAdd(accessCode)
    if (refused || accessCode === undefined) {
      return refused ?? { accessCode, status: AccessCodeResponseStatus.INVALID_REQUEST }
    }

    let identifier = 0
    while (this.accessCodes.has(identifier)) {
      identifier++
    }
    this.accessCodes.set(identifier, accessCode)
    return { identifier, accessCode, status: AccessCodeResponseStatus.SUCCESS }
  }

  private update(identifier: number | undefined, accessCode: string | undefined): AccessCodeResult {
    const refused = this.refuseUpdate(identifier, accessCode)
    if (refused || identifier === undefined || accessCode === undefined) {
      return refused ?? { identifier, status: AccessCodeResponseStatus.INVALID_REQUEST }
    }

    this.accessCodes.set(identifier, accessCode)
    return { identifier, accessCode, status: AccessCodeResponseStatus.SUCCESS }
  }

  private remove(identifier: number | undefined): AccessCodeResult {
    const result = this.read(identifier)
    if (result.status === AccessCodeResponseStatus.SUCCESS && identifier !== undefined) {
      this.accessCodes.delete(identifier)
    }
    return result
  }

  /**
   * @returns the status for a code which cannot be stored, or `undefined` for a code which can
   */
  private validate(accessCode: string | undefined, ignoreIdentifier?: number): AccessCodeResponseStatus | undefined {
    if (accessCode === undefined) {
      return AccessCodeResponseStatus.INVALID_REQUEST
    }
    if (!/^\d*$/.test(accessCode)) {
      return AccessCodeResponseStatus.INVALID_CHARACTER
    }
    if (accessCode.length < this.minimumLength) {
      return AccessCodeResponseStatus.SMALLER_THAN_MINIMUM_LENGTH
    }
    if (accessCode.length > this.maximumLength) {
      return AccessCodeResponseStatus.LARGER_THAN_MAXIMUM_LENGTH
    }
    for (const [identifier, existing] of this.accessCodes) {
      if (existing === accessCode && identifier !== ignoreIdentifier) {
        return AccessCodeResponseStatus.DUPLICATE
      }
    }
    return undefined
  }

  private encodeResponse(operation: number | undefined, results: AccessCodeResult[]): Buffer {
    const responses = results.map((result) => {
      const fields: Buffer[] = []
      if (result.identifier !== undefined) {
        fields.push(tlv.encode(AccessCodeControlResponseTypes.IDENTIFIER, tlv.writeVariableUIntLE(result.identifier)))
      }
      if (result.accessCode !== undefined) {
        fields.push(tlv.encode(AccessCodeControlResponseTypes.ACCESS_CODE, result.accessCode))
      }
      fields.push(
        tlv.encode(AccessCodeControlResponseTypes.FLAGS, 0),
        tlv.encode(AccessCodeControlResponseTypes.STATUS_CODE, result.status),
      )
      return Buffer.concat(fields)
    })

    return Buffer.concat([
      // the operation is echoed: Apple's HomeKit daemon is reported to crash on an answer without it
      tlv.encode(AccessCodeControlTypes.OPERATION_TYPE, operation ?? 0),
      // an empty list is no entry at all, not an entry of zero length
      ...(responses.length > 0
        ? [
            tlv.encode(AccessCodeControlTypes.RESPONSE, responses),
          ]
        : []),
    ])
  }

  private setupServiceHandlers() {
    this.accessCodeService.getCharacteristic(Characteristic.AccessCodeSupportedConfiguration)
      .updateValue(Buffer.concat([
        tlv.encode(AccessCodeSupportedConfigurationTypes.CHARACTER_SET, CHARACTER_SET_ARABIC_NUMERALS),
        tlv.encode(AccessCodeSupportedConfigurationTypes.MINIMUM_VALUE_LENGTH, this.minimumLength),
        tlv.encode(AccessCodeSupportedConfigurationTypes.MAXIMUM_VALUE_LENGTH, this.maximumLength),
        tlv.encode(AccessCodeSupportedConfigurationTypes.MAXIMUM_ACCESS_CODES, this.maximumAccessCodes),
      ]).toString('base64'))

    this.accessCodeService.getCharacteristic(Characteristic.ConfigurationState)
      .updateValue(this.configurationState)

    this.accessCodeService.getCharacteristic(Characteristic.AccessCodeControlPoint)
      .onSet(value => this.handleControlPointWrite(value as string))
      .updateValue('')
  }
}
