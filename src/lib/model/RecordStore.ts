import process from 'node:process'

import { errorMessage } from '../util/errors.js'

// What a store says of a record that parses and holds no record of its kind, in the warning that it was ignored and in the one that names the copy it
// was kept as.
const NO_RECORD = 'holds no record HAP-NodeJS can use'

// One caller's wait for the write or the erase that covers what it asked for.
export interface Waiter {
  readonly reject: (error: unknown) => void
  readonly resolve: () => void
}

// What the background writer has in flight, a write or an erase, which `erases` tells apart: its record, the text it writes or undefined where it leaves
// no record, its temporary file once named where its write makes one, the signal a released method aborts it by, and the waiters it settles.
export interface Flight {
  readonly abort: AbortController
  readonly erases: boolean
  readonly key: string
  temporary?: string
  readonly text: string | undefined
  readonly waiters: Waiter[]
}

/* Each store while one of its records is not saved as wanted, a record whose write failed among them, or an erase of one is not made, as the function
 * its exit runs. The process's exit runs each one, which does with those records what the store's subclass does at the exit. The listener runs nothing
 * where nothing waits and never throws, since a throw there would stop every exit listener after it. The library installs no signal handler, which would
 * change how a consumer's process ends.
 */
const unsettled = new Set<() => void>()

process.on('exit', () => {
  for (const flush of unsettled) {
    flush()
  }
})

/**
 * The half of the library's store that holds for every place its records are kept. Each record's wanted state is kept in memory as its text, which a
 * read parses afresh and a save takes at the call. One background writer saves each record, one write at a time for the whole store and the records in
 * the order their wanted states first arose: a burst of saves to one record is written once, and a state the store knows is saved is not written at
 * all. Each save answers a promise that settles once that state or a later one of the record is saved and rejects where the write that would have
 * covered it failed, marked handled. A failed write is warned of once for its record until a write of it succeeds, and is tried again at the record's
 * next save and at its settlement. What the process's exit does with a record not yet saved is the subclass's.
 *
 * A save and a removal are compared with what this store knows is saved, which another process sharing the place can have changed since. An erase is
 * compared with nothing: it removes what is kept of its record as it runs, whichever process saved it. The same writer runs it, in the record's place in
 * the queue and ahead of any state wanted of the record since, and its promise settles by its own outcome. A failed erase is warned of each time and is
 * never tried again: what it left stays until the record is erased again or saved over.
 *
 * A subclass supplies the steps that touch where the records are kept: the write of one record, the erase of one record, what the process's exit does
 * with the records not yet saved or erased, how a warning names a record, and when a failed write is tried again, as its warning says.
 */
export abstract class RecordStore {
  // each record's wanted state as its text, which a read parses afresh: the store hands out nothing it keeps and keeps nothing a caller holds
  protected readonly data = new Map<string, string>()

  // the text each record holds where it is kept, as far as this store knows, from what it read and its own writes and erases: a wanted state equal to it
  // writes nothing. No entry is no record. Null, which no wanted state equals, marks a record whose state the store does not know
  protected readonly saved = new Map<string, string | null>()

  // keys whose record could not be read, or held no record of its kind when a record loaded it, each with what the store says of the record. Such a
  // record is only warned about when HAP-NodeJS reads its key, and only set aside when it saves or removes that key, where an erase drops the mark and
  // keeps no copy: a record HAP-NodeJS never uses stays where it is, untouched and unmentioned
  protected readonly unreadable = new Map<string, string>()
  private readonly warned = new Set<string>()

  // the records waiting for the writer, in the order their wanted states or erases first arose, each with the waiters of the state wanted of it. Where an
  // erase of the record waits and memory holds no state of it, the erase settles those waiters, and the record's next write settles them otherwise
  protected readonly queued = new Map<string, Waiter[]>()

  // the records an erase of which waits for the writer, each with the waiters it settles, those of the states it covers among them. Each has its entry in
  // the queue, which is the erase's place there
  protected readonly erasing = new Map<string, Waiter[]>()

  // the records whose last write failed, kept in memory as wanted and written again at their next save or settlement: what the exit does with them is
  // the subclass's
  protected readonly failed = new Set<string>()
  protected readonly failureWarned = new Set<string>()

  protected flight?: Flight
  private draining = false

  private readonly flushAtExit = (): void => {
    this.flushNow()
  }

  /**
   * Returns a fresh copy of the value the store holds for the given key, read from memory, or undefined where it holds none. The first read of a key
   * whose record could not be used warns of it once.
   */
  getItem(key: string): unknown {
    const unusable = this.unreadable.get(key)
    if (unusable !== undefined && !this.warned.has(key)) {
      this.warned.add(key)
      // an accessory whose record reads as nothing starts as a new, unpaired one. Only the record's name is printed: it can hold keys
      this.warnIgnored(key, unusable)
    }

    const text = this.data.get(key)

    return text === undefined
      ? undefined
      : JSON.parse(text)
  }

  /**
   * Saves the given value in the background. Memory holds it from this call on, and nothing is written on the calling thread. The value is serialized
   * here, which leaves what is stored untouched by any later change to the caller's object.
   *
   * @returns A promise which settles once this state or a later one of the same record is saved, and rejects where the write that would have covered it
   * failed. It is marked handled: a save nobody waits on never ends the process.
   */
  setItem(key: string, value: unknown): Promise<void> {
    const text = RecordStore.serialize(key, value)

    this.data.set(key, text)

    return this.want(key)
  }

  /**
   * Removes the value of the given key in the background. Memory drops it from this call on, and nothing is written on the calling thread.
   *
   * @returns A promise which settles once the record is removed, or a later state of it is saved, and rejects where the write that would have covered it
   * failed. It is marked handled: a removal nobody waits on never ends the process.
   */
  removeItem(key: string): Promise<void> {
    this.data.delete(key)

    return this.want(key)
  }

  /**
   * Removes everything kept of the given key's record in the background, whichever process saved it and whatever this store knows of it.
   * Memory drops the key from this call on, any mark of a damaged record with it, and the removal keeps no copy of such a record. A state of the key saved
   * after this call is written after the erase, and one that waits for the writer at this call is covered by it.
   *
   * @returns A promise which settles once nothing of the record is kept, and rejects with the failure where the erase failed, which is warned of and not
   * tried again. It is marked handled: an erase nobody waits on never ends the process.
   *
   * @private
   */
  erase(key: string): Promise<void> {
    this.data.delete(key)
    this.unreadable.delete(key)
    this.warned.delete(key)

    // the erase is the later state of every one that waits for the writer, and settles their waiters in place of a write
    const waiters = (this.erasing.get(key) ?? []).concat(this.queued.get(key)?.splice(0) ?? [])
    const promise = RecordStore.wait(waiters)

    this.erasing.set(key, waiters)

    if (!this.queued.has(key)) {
      this.queued.set(key, [])
    }

    this.wake()

    return promise
  }

  /**
   * Settles once each record's state that is waiting to be saved at this call is saved, or its write has failed, and each erase that waits or runs at this
   * call has ended, landed or failed. It retries nothing and never rejects. It serves the library's destroy, and the suites, which await it before they
   * remove a storage directory.
   */
  idle(): Promise<void> {
    const keys = new Set(this.queued.keys())

    if (this.flight) {
      keys.add(this.flight.key)
    }

    return Promise.all([...keys].map(key => this.join(key)?.catch(() => undefined))).then(() => undefined)
  }

  /**
   * The record's pending settlement: settled at once with nothing pending, and otherwise the write or the erase that covers the record's present state.
   * Asked of a record whose last write failed, it wakes the writer for that record again and answers that write, which is how a caller's unchanged save
   * tries a failed write again. A failed erase is not pending, and is not tried again here. It is marked handled, as every promise the store hands out is.
   */
  settled(key: string): Promise<void> {
    return this.join(key) ?? (this.failed.has(key)
      ? this.enqueue(key)
      : Promise.resolve())
  }

  /**
   * Treats the record of a key whose value parses but holds no record of its kind as one which could not be read: what it holds is dropped from memory,
   * which reads the key as missing, and the key takes the same mark, which sets the record aside under a new name before anything is saved in its place.
   * Its warning, printed here and naming the record alone, stands for it at every later read of the key.
   *
   * @private
   */
  markUnreadable(key: string): void {
    this.data.delete(key)
    this.unreadable.set(key, NO_RECORD)
    this.warned.add(key)
    this.warnIgnored(key, NO_RECORD)
  }

  /* The background write of one record's state: the flight's text, or a removal where it is undefined. It settles once the record holds that state and
   * throws where it does not, setting aside first a record the store marked as unreadable. A write a released method abandons sees the flight's signal
   * aborted.
   */
  protected abstract write(flight: Flight): Promise<void>

  /* The background step of one record's erase: it removes everything the place keeps of the record, whatever this store knows of it. It settles once
   * nothing is kept and throws where a step fails. An erase a released method abandons sees the flight's signal aborted.
   */
  protected abstract removeKept(flight: Flight): Promise<void>

  // What the process's exit does with every record not yet saved as wanted and every erase not yet made. It never throws.
  protected abstract flushNow(): void

  // How a warning names a record: its file, or its key in an application's store.
  protected abstract describe(key: string): string

  // When a record whose write failed is written again, as its warning says.
  protected abstract readonly retried: string

  // A value's text as the store keeps and writes it: its compact JSON. A value with no JSON form is refused at the call, before anything is stored, the
  // refusal naming the value's type and never its text, which for a function is its whole source.
  protected static serialize(key: string, value: unknown): string {
    const text = JSON.stringify(value) as string | undefined
    if (text === undefined) {
      throw new TypeError(`HAP-NodeJS's storage cannot save a value of type ${typeof value} under ${JSON.stringify(key)}, as it has no JSON form.`)
    }

    return text
  }

  // Whether the record holds its wanted state where it is kept, as far as this store knows: a record the store could not use never does.
  protected matchesSaved(key: string): boolean {
    return !this.unreadable.has(key) && this.saved.get(key) === this.data.get(key)
  }

  // The answer to a save whose state is in memory: settled at once where the record already holds it and no write or erase of the record is waiting or in
  // flight, and otherwise the write that covers it.
  private want(key: string): Promise<void> {
    if (!this.queued.has(key) && this.flight?.key !== key && this.matchesSaved(key)) {
      this.failed.delete(key)
      this.track()

      return Promise.resolve()
    }

    return this.enqueue(key)
  }

  // Puts the record in the writer's queue, keeping its place where it waits already, and answers the write that covers its present state.
  private enqueue(key: string): Promise<void> {
    let waiters = this.queued.get(key)
    if (!waiters) {
      waiters = []
      this.queued.set(key, waiters)
    }

    const promise = RecordStore.wait(waiters)
    this.wake()

    return promise
  }

  // What a waiter joins: the record's place in the queue where it has one, whose state or erase the writer reaches next, the write or erase in flight
  // where that is the record's, or none.
  private join(key: string): Promise<void> | undefined {
    const waiters = this.queued.get(key)
    if (waiters) {
      return RecordStore.wait(waiters)
    }

    if (this.flight?.key === key) {
      return RecordStore.wait(this.flight.waiters)
    }

    return undefined
  }

  // A promise settled by the write or the erase the waiter list belongs to, marked handled at once on that same promise.
  private static wait(waiters: Waiter[]): Promise<void> {
    const promise = new Promise<void>((resolve, reject) => {
      waiters.push({ reject, resolve })
    })

    promise.catch(() => undefined)

    return promise
  }

  /* Starts the writer's pass where none runs. The pass starts in a microtask, after the caller's stack and before the turn ends, which takes no write
   * into the save's own call, and holds a burst of saves made in one turn to one write a record. One pass runs at a time and takes every record that
   * waits, those that arrive while it runs among them.
   */
  protected wake(): void {
    this.track()

    if (this.draining) {
      return
    }

    this.draining = true
    queueMicrotask(() => {
      void this.drain()
    })
  }

  private async drain(): Promise<void> {
    for (let next = this.queued.entries().next(); !next.done; next = this.queued.entries().next()) {
      const [key, waiters] = next.value
      const erasing = this.takeErase(key)

      if (erasing) {
        await this.eraseRecord(key, erasing)
      } else {
        this.queued.delete(key)
        await this.writeRecord(key, waiters)
      }
    }

    this.draining = false
    this.track()
  }

  /* Takes the record's place in the queue for the erase that waits there, and answers the waiters the erase settles, or nothing where no erase of the
   * record waits. A state wanted since, which memory holds, goes back to the queue with its waiters, behind every other record that waits, and is written
   * after the erase. Where memory holds none, the erase leaves what its entry's waiters asked for, and settles them too.
   */
  protected takeErase(key: string): Waiter[] | undefined {
    const waiters = this.erasing.get(key)
    if (!waiters) {
      return undefined
    }

    const waiting = this.queued.get(key) ?? []

    this.erasing.delete(key)
    this.queued.delete(key)

    if (!this.data.has(key)) {
      return waiters.concat(waiting)
    }

    this.queued.set(key, waiting)

    return waiters
  }

  // One record's write in the background, its waiters settled by its outcome. It never throws: a failure is warned of and rejects the waiters.
  private async writeRecord(key: string, waiters: Waiter[]): Promise<void> {
    // the store's comparison with what it knows is saved is the one skip: a state the record holds is not written again
    if (this.matchesSaved(key)) {
      this.failed.delete(key)
      RecordStore.resolve(waiters)

      return
    }

    await this.runFlight({
      abort: new AbortController(),
      erases: false,
      key,
      text: this.data.get(key),
      waiters,
    })
  }

  // One record's erase in the background, its waiters settled by its outcome. Nothing is compared first, since what this store knows is kept can be out of
  // date. It never throws: a failure is warned of and rejects the waiters.
  private async eraseRecord(key: string, waiters: Waiter[]): Promise<void> {
    await this.runFlight({
      abort: new AbortController(),
      erases: true,
      key,
      text: undefined,
      waiters,
    })
  }

  // The run of one write or one erase in the background: it is the flight until it ends, and its outcome is recorded and settles its waiters. A released
  // method that took the record over meanwhile has settled them itself, and what the record holds is its own.
  private async runFlight(flight: Flight): Promise<void> {
    const { abort: { signal }, erases, key, text, waiters } = flight
    this.flight = flight

    try {
      await (erases
        ? this.removeKept(flight)
        : this.write(flight))

      if (signal.aborted) {
        return
      }

      if (erases) {
        this.erased(key, waiters)
      } else {
        this.wrote(key, text)
        RecordStore.resolve(waiters)
      }
    } catch (error) {
      if (signal.aborted) {
        return
      }

      if (erases) {
        this.eraseFailed(key, waiters, error)
      } else {
        this.failed.add(key)
        this.warnFailure(key, text, error)
        RecordStore.reject(waiters, error)
      }
    } finally {
      this.flight = undefined
      this.track()
    }
  }

  // The record holds its state where it is kept: its text, or no record where the text is undefined.
  protected wrote(key: string, text: string | undefined): void {
    if (text === undefined) {
      this.saved.delete(key)
    } else {
      this.saved.set(key, text)
    }

    this.failed.delete(key)
    this.failureWarned.delete(key)
  }

  // The end of an erase that landed, in the background or on the calling thread: nothing of the record is kept, and its waiters settle.
  protected erased(key: string, waiters: Waiter[]): void {
    this.wrote(key, undefined)
    RecordStore.resolve(waiters)
  }

  /* The end of an erase that failed, in the background or on the calling thread. What is left of the record is not known, which the next save of any state
   * then reaches, and nothing is owed: a write that failed before the erase was covered by it, and the erase itself is never tried again. It is warned of
   * each time, naming the record and the failure, and its waiters reject with the failure.
   */
  protected eraseFailed(key: string, waiters: Waiter[], error: unknown): void {
    this.saved.set(key, null)
    this.failed.delete(key)
    this.failureWarned.delete(key)
    console.warn(`HAP-NodeJS WARNING: The ${this.describe(key)} could not be erased (${errorMessage(error)}). What is left of it stays until it is erased `
      + 'again or saved over.')
    RecordStore.reject(waiters, error)
  }

  // A failed write is warned of once for its record until a write of it succeeds, naming the record and the failure and never the value.
  private warnFailure(key: string, text: string | undefined, error: unknown): void {
    if (this.failureWarned.has(key)) {
      return
    }

    this.failureWarned.add(key)
    const act = text === undefined
      ? 'removed'
      : 'written'

    console.warn(`HAP-NodeJS WARNING: The ${this.describe(key)} could not be ${act} (${errorMessage(error)}). It is written again at ${this.retried}.`)
  }

  // Holds this store in the exit's set while one of its records is not saved as wanted or its erase is not made, and takes it out once none is. An erase
  // that waits has its entry in the queue.
  protected track(): void {
    if (this.queued.size > 0 || this.flight !== undefined || this.failed.size > 0) {
      unsettled.add(this.flushAtExit)
    } else {
      unsettled.delete(this.flushAtExit)
    }
  }

  // A record the store cannot use is warned of once, naming the record alone: it can hold keys.
  private warnIgnored(key: string, unusable: string): void {
    console.warn(`HAP-NodeJS WARNING: The ${this.describe(key)} ${unusable} and was ignored. `
      + 'What it stored is treated as missing. It is kept under a new name before anything is saved in its place.')
  }

  // Every set-aside names the record, what the store found in it and the name it was kept under in this one sentence.
  protected warnKeptAside(key: string, unusable: string, aside: string): void {
    console.warn(`HAP-NodeJS WARNING: The ${this.describe(key)}, which ${unusable}, was kept as '${aside}'.`)
  }

  protected static resolve(waiters: Waiter[]): void {
    for (const waiter of waiters.splice(0)) {
      waiter.resolve()
    }
  }

  private static reject(waiters: Waiter[], error: unknown): void {
    for (const waiter of waiters.splice(0)) {
      waiter.reject(error)
    }
  }
}
