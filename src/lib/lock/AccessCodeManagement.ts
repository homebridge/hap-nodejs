import type { AccessCode as AccessCodeService } from '../definitions/index.js'

import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { inspect } from 'node:util'

import { Characteristic } from '../Characteristic.js'
import { HAPStatus } from '../HAPServer.js'
import { Service } from '../Service.js'
import { counted, nounFor } from '../util/counted.js'
import { HapStatusError } from '../util/hapStatusError.js'
import { RepeatedWarning } from '../util/repeatedWarning.js'
import { CHARACTERISTIC_TIMEOUT_AFTER_WARNING, CHARACTERISTIC_TIMEOUT_WARNING } from '../util/request-util.js'
import * as tlv from '../util/tlv.js'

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

/** Joins the identifiers a warning names into one phrase, as "-1, 1.5, and '3'". */
const IDENTIFIER_LIST = new Intl.ListFormat('en', { type: 'conjunction' })

/**
 * Renders an identifier a code list's warning names as `inspect` renders it with the value's own inspect hook off, since that hook is code a plugin's
 * value carries. A value `inspect` still cannot render reads as the constant text `renderThrown` gives one, which keeps the warning from throwing.
 * `renderThrown` is not this render, because it prints a string bare and the warning shows an identifier's type.
 */
function renderIdentifier(identifier: unknown): string {
  try {
    return inspect(identifier, { customInspect: false })
  } catch {
    return 'a value that could not be rendered'
  }
}

/**
 * What the Home app asks of the lock in one write to the Access Code Control Point.
 *
 * @enum
 * @group Lock
 */
export const AccessCodeOperation = {
  LIST: 1,
  READ: 2,
  ADD: 3,
  UPDATE: 4,
  REMOVE: 5,
} as const

export type AccessCodeOperation = (typeof AccessCodeOperation)[keyof typeof AccessCodeOperation]

const ACCESS_CODE_OPERATION_VALUES: ReadonlySet<number> = new Set<number>(Object.values(AccessCodeOperation))

function isAccessCodeOperation(operation: number): operation is AccessCodeOperation {
  return ACCESS_CODE_OPERATION_VALUES.has(operation)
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
  /**
   * The codes already on the lock, for example the ones saved before a restart. An entry whose identifier is not a whole number of 0 or more is skipped,
   * and of entries that share an identifier the last is kept, each with a warning.
   */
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
export type AccessCodeAddResult = { identifier: number } | { status: AccessCodeResponseStatus }

/**
 * Carries out the changes the Home app asks for on a lock which holds its codes itself, for example one reached through its maker's cloud.
 * {@link AccessCodeManagement} still reads each write, checks every code against its limits and the codes it holds, and answers the Home app: the
 * delegate is called only for a change it has checked, and the codes it holds change only once the delegate has made the change.
 *
 * Writes are handled one at a time. In a write which carries several codes, a status the delegate answers for one code is that code's answer, and the
 * next code is handled. A throw, or a rejection, ends the write as it ends any write a set handler throws from: a {@link HapStatusError} answers the
 * Home app with its status, and any other error as a communication failure. A change the delegate finished before that stays, and counts as a change.
 *
 * Each call is given a signal, which is aborted once HAP-NodeJS stops waiting for the write, when the Home app has been told it timed out, and when
 * the AccessCodeManagement is destroyed. A change not yet sent to the lock should not be sent once it is aborted. A change the delegate has not begun
 * by then is not asked for at all.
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
   * @returns the identifier the lock gave the code, which no other code may have, or the status of a code the lock did not store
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
 * const accessCodes = new AccessCodeManagement({
 *   accessCodes: await lock.listCodes(),
 *   service: accessory.getService(Service.AccessCode),
 *   delegate: {
 *     prepareRequest: () => {
 *       if (!lock.reachable) {
 *         throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
 *       }
 *     },
 *     handleAddRequest: async (accessCode, signal) => ({ identifier: await lock.addCode(accessCode, { signal }) }),
 *     handleUpdateRequest: (identifier, accessCode, signal) => lock.changeCode(identifier, accessCode, { signal }),
 *     handleRemoveRequest: (identifier, signal) => lock.removeCode(identifier, { signal }),
 *   },
 * });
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

  private readonly accessCodes: Map<number, string>

  private readonly delegate?: AccessCodeManagementDelegate
  // The delegate's writes, one at a time, and the aborts of those not yet answered
  private writeQueue: Promise<unknown> = Promise.resolve()
  private readonly pendingWrites = new Set<AbortController>()

  // The warning of the code lists read with an identifier skipped or repeated, by the rule of a repeated warning.
  private readonly codeListWarnings = new RepeatedWarning()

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
    this.delegate = options.delegate

    // The service comes first, so a warning of the code list carries its name.
    this.accessCodeService = options.service || new Service.AccessCode()
    this.accessCodes = this.readCodeList(options.accessCodes ?? [])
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
   * Configuration State goes up when they differ. {@link AccessCodeManagementEvent.ACCESS_CODES_UPDATED} is not emitted: it tells of the changes
   * the Home app makes. An entry whose identifier is not a whole number of 0 or more is skipped, and of entries that share an identifier the last is
   * kept, each with a warning.
   *
   * @param accessCodes - every code on the lock
   */
  public setAccessCodes(accessCodes: StoredAccessCode[]): void {
    const next = this.readCodeList(accessCodes)

    if (next.size === this.accessCodes.size && [...next].every(([identifier, accessCode]) => this.accessCodes.get(identifier) === accessCode)) {
      return
    }

    this.accessCodes.clear()
    for (const [identifier, accessCode] of next) {
      this.accessCodes.set(identifier, accessCode)
    }
    this.raiseConfigurationState()
  }

  /**
   * This destroys the AccessCodeManagement.
   * It unregisters the SET handler it has associated with the given AccessCode service.
   * It removes all event handlers which were registered to this object.
   * It aborts the signal of every write the delegate has not answered.
   */
  public destroy(): void {
    this.removeAllListeners()

    for (const pending of this.pendingWrites) {
      pending.abort(new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE))
    }
    this.pendingWrites.clear()

    this.accessCodeService.getCharacteristic(Characteristic.AccessCodeControlPoint).removeOnSet()
  }

  /**
   * Reads a code list, the constructor's and {@link setAccessCodes}' alike, in order: an entry whose identifier is not a whole number of 0 or more is
   * skipped, an entry whose identifier an earlier entry holds replaces it, and every other entry is taken. A list with a skipped or a repeated identifier
   * counts once toward the warning of code lists.
   */
  private readCodeList(accessCodes: StoredAccessCode[]): Map<number, string> {
    const codes = new Map<number, string>()
    const skipped: unknown[] = []
    const repeated = new Set<number>()

    for (const { identifier, accessCode } of accessCodes) {
      if (!Number.isSafeInteger(identifier) || identifier < 0) {
        skipped.push(identifier)
        continue
      }
      if (codes.has(identifier)) {
        repeated.add(identifier)
      }
      codes.set(identifier, accessCode)
    }

    if (skipped.length > 0 || repeated.size > 0) {
      this.codeListWarning(skipped, [...repeated])
    }

    return codes
  }

  /**
   * Warns of a code list read with skipped or repeated identifiers, by the rule of a repeated warning: at the first such list, and after it only once the
   * interval has passed since the last warning, then naming how many such lists were read since it, this one among them. Each identifier is named once,
   * as {@link renderIdentifier} renders it, so one that is not a number shows its type, and no code is named; the skipped codes are counted by entry.
   */
  private codeListWarning(skipped: unknown[], repeated: number[]): void {
    const due = this.codeListWarnings.occur()

    if (due === undefined) {
      return
    }

    const sentences = [`[${this.warningName()}]`]

    if (skipped.length > 0) {
      const names = [
        ...new Set(skipped.map(renderIdentifier)),
      ]
      sentences.push(`HAP-NodeJS skips the ${nounFor(skipped.length, 'code')} under the ${nounFor(names.length, 'identifier')} ${IDENTIFIER_LIST.format(names)} `
        + 'in the access code list, because an identifier must be a whole number of 0 or more.')
    }
    if (repeated.length > 0) {
      sentences.push(`The access code list repeats the ${nounFor(repeated.length, 'identifier')} ${IDENTIFIER_LIST.format(repeated.map(renderIdentifier))}, `
        + 'and HAP-NodeJS keeps the last code under a repeated identifier.')
    }
    if (due.since !== undefined) {
      sentences.push(`HAP-NodeJS has read ${counted(due.since, 'such list')} since the last warning.`)
    }

    console.warn(sentences.join(' '))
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
   * A write on a lock with a delegate: read and checked here, each change made by the delegate, one write at a time. The signal's time starts as the
   * write arrives, so a write that waits for the one before it has less of it left.
   */
  private async handleDelegatedWrite(delegate: AccessCodeManagementDelegate, value: string): Promise<string> {
    const { operation, requests } = this.decodeWrite(value)
    if (requests === undefined || operation === undefined || !isAccessCodeOperation(operation)) {
      return this.encodeResponse(operation, [
        { status: AccessCodeResponseStatus.INVALID_REQUEST },
      ]).toString('base64')
    }

    const abort = new AbortController()
    // HAP-NodeJS answers the Home app that the write timed out once its handler has run this long, and stops waiting for it
    const timer = setTimeout(() => abort.abort(new HapStatusError(HAPStatus.OPERATION_TIMED_OUT)),
      CHARACTERISTIC_TIMEOUT_WARNING + CHARACTERISTIC_TIMEOUT_AFTER_WARNING)
    timer.unref()
    this.pendingWrites.add(abort)

    const turn = this.writeQueue.then(() => this.runDelegatedWrite(delegate, operation, requests, abort.signal))
    this.writeQueue = turn.catch(() => undefined)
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
    let changed = false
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
            const result = await this.delegatedChange(delegate, operation, request, signal)
            results.push(result)
            if (result.status === AccessCodeResponseStatus.SUCCESS) {
              changed = true
            }
          }
      }
    } finally {
      // also when the delegate threw for a later code: what it changed before stays changed
      if (changed) {
        this.codesChanged()
      }
    }

    return this.encodeResponse(operation, results).toString('base64')
  }

  private async delegatedChange(
    delegate: AccessCodeManagementDelegate,
    operation: AccessCodeOperation,
    { identifier, accessCode }: AccessCodeRequest,
    signal: AbortSignal,
  ): Promise<AccessCodeResult> {
    switch (operation) {
      case AccessCodeOperation.ADD: {
        const refused = this.refuseAdd(accessCode)
        if (refused || accessCode === undefined) {
          return refused ?? { accessCode, status: AccessCodeResponseStatus.INVALID_REQUEST }
        }

        signal.throwIfAborted()
        const answer = await delegate.handleAddRequest(accessCode, signal)
        if (!('identifier' in answer)) {
          return {
            accessCode,
            status: this.failureStatus(answer.status),
          }
        }
        if (!Number.isSafeInteger(answer.identifier) || answer.identifier < 0) {
          console.warn(`[${this.warningName()}] The access code delegate answered an add with the identifier ${answer.identifier}, but that identifier is not a `
            + 'whole number of 0 or more. The code is answered as failed.')
          return { accessCode, status: AccessCodeResponseStatus.UNKNOWN }
        }
        if (this.accessCodes.has(answer.identifier)) {
          console.warn(`[${this.warningName()}] The access code delegate answered an add with the identifier ${answer.identifier}, but another code holds `
            + 'that identifier. The code is answered as failed.')
          return { accessCode, status: AccessCodeResponseStatus.UNKNOWN }
        }

        this.accessCodes.set(answer.identifier, accessCode)
        return { identifier: answer.identifier, accessCode, status: AccessCodeResponseStatus.SUCCESS }
      }
      case AccessCodeOperation.UPDATE: {
        const refused = this.refuseUpdate(identifier, accessCode)
        if (refused || identifier === undefined || accessCode === undefined) {
          return refused ?? { identifier, status: AccessCodeResponseStatus.INVALID_REQUEST }
        }

        signal.throwIfAborted()
        const status = await delegate.handleUpdateRequest(identifier, accessCode, signal)
        if (status !== undefined && status !== AccessCodeResponseStatus.SUCCESS) {
          return { identifier, status }
        }

        this.accessCodes.set(identifier, accessCode)
        return { identifier, accessCode, status: AccessCodeResponseStatus.SUCCESS }
      }
      default: {
        const held = this.read(identifier)
        if (held.status !== AccessCodeResponseStatus.SUCCESS || identifier === undefined) {
          return held
        }

        signal.throwIfAborted()
        const status = await delegate.handleRemoveRequest(identifier, signal)
        if (status !== undefined && status !== AccessCodeResponseStatus.SUCCESS) {
          return { identifier, status }
        }

        this.accessCodes.delete(identifier)
        return held
      }
    }
  }

  /**
   * A status answering a code the delegate did not store. A success without an identifier is answered as unknown.
   */
  private failureStatus(status: AccessCodeResponseStatus): AccessCodeResponseStatus {
    if (status === AccessCodeResponseStatus.SUCCESS) {
      console.warn(`[${this.warningName()}] The access code delegate answered an add with success but no identifier. `
        + 'The code is answered as failed.')
      return AccessCodeResponseStatus.UNKNOWN
    }
    return status
  }

  /**
   * The name each warning opens with: the service's display name, or `Access Code` for a service with none, as the service the management builds is.
   */
  private warningName(): string {
    return this.accessCodeService.displayName || 'Access Code'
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
