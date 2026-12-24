/* Fake time for the suite: `fakeTime` puts a TestClock behind the platform's timer globals, and a row moves it by hand. The library reaches time through those
 * globals, which is why it takes no clock of its own. The module depends on no test runner.
 *
 * TestClock holds the timeline and the wall reading, and settles every entry due at a deadline in one call. A timer here takes more than that: its callback runs
 * at its own moment, and in an awaited advance the promises it settled run their reactions before the next timer runs. The timeline is therefore stepped one
 * deadline at a time, each entry only marks its timer as due, and the callbacks run here, one by one.
 */
import { TestClock } from './TestClock.js'

// The platform's own functions, read as this module loads, which is before a row installs a clock over them.
const platform = {
  clearImmediate: globalThis.clearImmediate,
  clearInterval: globalThis.clearInterval,
  clearTimeout: globalThis.clearTimeout,
  setImmediate: globalThis.setImmediate,
  setInterval: globalThis.setInterval,
}

// The nanoseconds in a millisecond. An advance's fraction is carried in whole ones.
const NANOSECONDS = 1000000

// The milliseconds in a second.
const SECOND = 1000

// The longest delay a platform timer keeps, its 32-bit signed count of milliseconds. The platform arms a longer one for a millisecond.
const LONGEST_DELAY = 2147483647

// How far a paced clock moves at each beat of the platform's interval, and how long the beat is, in milliseconds.
const PACE = 20

// The most timers runAll runs before it takes them for endless, far past what any row arms.
const RUN_LIMIT = 10000

/**
 * A global the clock can stand behind, by the platform's own name for it. A setter's name covers its clearer.
 */
export type FakedGlobal = 'Date' | 'performance' | 'setImmediate' | 'setInterval' | 'setTimeout'

/**
 * How {@link fakeTime} installs its clock.
 */
export interface FakeTimeOptions {
  // The globals the clock stands behind, every one of them by default. Each other global stays the platform's own.
  readonly fake?: readonly FakedGlobal[]
  // The wall reading at the install, cut to a whole millisecond. By default it is what `Date.now()` reads just before, the standing clock's own reading where
  // one stands behind it.
  readonly now?: number
  // Whether the clock also moves by itself with real time, for a row whose work waits on a real socket.
  readonly paced?: boolean
}

type TimerKind = 'immediate' | 'interval' | 'timeout'

// The number the next timer converts to. The first is far past any the platform gives a timer of its own, and none is given again by a later clock, which keeps
// a clearer handed a number from ending another timer.
let nextID = 1000000000000

/* A timer the clock made, which is also the handle its setter answers. It has the members of the platform's `Timeout`, and its number clears it as the handle
 * does.
 */
class FakeTimer implements Disposable {
  // Whether the timer was cleared, after which it never runs again.
  cleared = false
  // The timer's entry on the timeline, from its first arming on.
  entry?: Disposable
  readonly id = nextID++
  // The timer's place among those due at its moment, a later arming behind an earlier one.
  order = 0
  readonly #clock: InstalledClock
  #held = true

  constructor(clock: InstalledClock, readonly kind: TimerKind, readonly delay: number, readonly callback: () => void) {
    this.#clock = clock
  }

  close(): this {
    this.#clock.clear(this)

    return this
  }

  hasRef(): boolean {
    return this.#held
  }

  ref(): this {
    this.#held = true

    return this
  }

  // Arms the timer again from the current reading, whether it is pending or has fired. A cleared one stays cleared, as it does on the platform.
  refresh(): this {
    if (!this.cleared) {
      this.#clock.arm(this)
    }

    return this
  }

  unref(): this {
    this.#held = false

    return this
  }

  [Symbol.dispose](): void {
    this.close()
  }

  [Symbol.toPrimitive](): number {
    return this.id
  }
}

// Of the timers due at one moment an immediate runs first, and the rest run in the order each was last armed.
function byTurn(first: FakeTimer, second: FakeTimer): number {
  return (Number(second.kind === 'immediate') - Number(first.kind === 'immediate')) || (first.order - second.order)
}

// A delay in the whole milliseconds the platform's timers count: zero where it is left out or below zero, and one millisecond past the longest they keep.
function wholeDelay(delay = 0): number {
  if (delay > LONGEST_DELAY) {
    return 1
  }

  return Math.max(0, Math.trunc(delay) || 0)
}

// One turn of the platform's event loop, in which every promise already settled runs its reactions.
async function turn(): Promise<void> {
  await new Promise<void>(resolve => platform.setImmediate(resolve))
}

function throwFirst(thrown: readonly unknown[]): void {
  if (thrown.length > 0) {
    throw thrown[0]
  }
}

// The timers of one install, on a TestClock of their own.
class InstalledClock {
  // Above zero where a zero delay armed now waits a millisecond, which is while an advance is under way or a timer's callback runs. It is a count because one can
  // run inside another.
  #advances = 0
  // How many times a timer was armed or an interval ran, which gives each its order.
  #armings = 0
  // The timers waiting for their turn at the moment the timeline stands at.
  readonly #due = new Set<FakeTimer>()
  // The fraction of a millisecond the advances have carried, always short of a whole one. The timeline itself moves in whole milliseconds alone.
  #nanoseconds = 0
  readonly #origin: number
  // Every timer still to run, one waiting for its turn among them, by its number.
  readonly #pending = new Map<number, FakeTimer>()
  readonly #timeline: TestClock

  constructor(now: number) {
    this.#timeline = new TestClock(Math.floor(now))
    this.#origin = this.#timeline.monotonic()
  }

  get pending(): number {
    return this.#pending.size
  }

  /* The time since the install, which is what the faked `performance.now()` reads: the whole seconds, and the nanoseconds past them. A row that moves the clock on
   * to a moment of its own advances by the difference between the two, which is cut to a whole nanosecond. A reading that rounded its last digit another way
   * would cut some of those a nanosecond short and put the timers after them a millisecond off.
   */
  get steady(): number {
    const elapsed = this.#timeline.monotonic() - this.#origin
    const past = elapsed % SECOND

    return elapsed - past + (past * NANOSECONDS + this.#nanoseconds) / NANOSECONDS
  }

  get wall(): number {
    return this.#timeline.now()
  }

  advance(ms: number): void {
    const steps = this.#steps(ms)

    while (!steps.next().done) {
      // Each step ran one timer, and the next step follows with no turn between.
    }
  }

  async advanceAsync(ms: number): Promise<void> {
    await turn()

    const steps = this.#steps(ms)

    while (!steps.next().done) {
      await turn()
    }
  }

  async advanceToNextAsync(): Promise<void> {
    await turn()

    const timer = this.#next(Infinity)

    if (timer === undefined) {
      return
    }

    const thrown = this.#run(timer)

    await turn()
    throwFirst(thrown)
    this.advance(0)
  }

  /* Arms a timer from the current reading, whether it is new, pending or fired. A zero delay armed during an advance waits a millisecond, which is what ends an
   * advance over a timer that arms itself again with none, and the timeline holds an interval's period to a millisecond at least.
   */
  arm(timer: FakeTimer): void {
    timer.entry?.[Symbol.dispose]()
    timer.entry = this.#timeline.schedule(() => this.#due.add(timer), timer.delay || Number(this.#advances > 0), { repeat: timer.kind === 'interval' })
    timer.order = ++this.#armings
    this.#due.delete(timer)
    this.#pending.set(timer.id, timer)
  }

  clear(timer: FakeTimer): void {
    timer.cleared = true
    timer.entry?.[Symbol.dispose]()
    this.#due.delete(timer)
    this.#pending.delete(timer.id)
  }

  // Clears every pending timer, which leaves an advance still under way nothing to run.
  clearAll(): void {
    for (const timer of this.#pending.values()) {
      this.clear(timer)
    }
  }

  // The timer a clearer was handed, as its handle or as the number the handle converts to. A number is looked up among the pending timers alone, which finds
  // nothing for a timer that fired, was cleared or stood on an earlier clock.
  made(handle: unknown): FakeTimer | undefined {
    if (handle instanceof FakeTimer) {
      return handle
    }

    return this.#pending.get(Number(handle))
  }

  runAll(): void {
    for (let run = 0; run < RUN_LIMIT; run++) {
      const timer = this.#next(Infinity)

      if (timer === undefined) {
        return
      }

      throwFirst(this.#run(timer))
    }

    throw new Error(`Timers were still pending after fakeTime.runAll() ran ${RUN_LIMIT} of them.`)
  }

  setWall(time: Date | number): void {
    this.#timeline.stepWall(Math.floor(Number(time)) - this.#timeline.now())
  }

  start(kind: TimerKind, delay: number | undefined, callback: () => void): FakeTimer {
    const timer = new FakeTimer(this, kind, wholeDelay(delay), callback)

    this.arm(timer)

    return timer
  }

  // The timer whose turn comes next, no later than the reading given, with the timeline moved to its moment. While a timer waits for its turn no time passes, and
  // only what is due by now joins it.
  #next(end: number): FakeTimer | undefined {
    const waiting = this.#due.size > 0
    const reading = this.#timeline.monotonic()
    const reach = waiting ? reading : end

    if ((this.#timeline.nextDeadline ?? Infinity) <= reach) {
      this.#timeline.advanceToNext()
    }

    return [...this.#due].sort(byTurn).at(0)
  }

  // Runs a timer whose turn has come and answers what its callback threw, in a list that is empty when it threw nothing. A one-shot has left the count when its
  // callback runs. An interval, which the timeline has armed again already, takes its place behind each timer armed before this run.
  #run(timer: FakeTimer): unknown[] {
    this.#due.delete(timer)

    if (timer.kind === 'interval') {
      timer.order = ++this.#armings
    } else {
      this.#pending.delete(timer.id)
    }

    this.#advances++

    try {
      timer.callback()

      return []
    } catch (error) {
      return [error]
    } finally {
      this.#advances--
    }
  }

  /* An advance as the timers it runs. It stops after each timer's callback, which is where an awaited advance takes its turn. A callback's throw ends no advance:
   * the first one is thrown once every timer due has run.
   */
  * #steps(ms: number): Generator<void, void> {
    if (!Number.isFinite(ms) || (ms < 0)) {
      throw new RangeError('fakeTime moves by a finite number of milliseconds, zero or more.')
    }

    // The fraction is cut to a whole nanosecond, and a millisecond the carried fractions complete joins this advance.
    this.#nanoseconds += Math.floor((ms * NANOSECONDS) % NANOSECONDS)

    const carried = Math.floor(this.#nanoseconds / NANOSECONDS)

    this.#nanoseconds -= carried * NANOSECONDS
    this.#advances++

    const thrown: unknown[] = []
    let end = this.#timeline.monotonic() + Math.floor(ms) + carried

    for (let timer = this.#next(end); timer !== undefined; timer = this.#next(end)) {
      const reading = this.#timeline.monotonic()

      thrown.push(...this.#run(timer))
      yield

      // What a paced beat moved meanwhile, or an advance the callback made itself, comes on top of this advance's own span.
      end += this.#timeline.monotonic() - reading
    }

    this.#timeline.advance(end - this.#timeline.monotonic())
    this.#advances--
    throwFirst(thrown)
  }
}

type Callback = (...args: unknown[]) => void

function setter(clock: InstalledClock, kind: TimerKind): (callback: Callback, delay?: number, ...args: unknown[]) => FakeTimer {
  return (callback, delay, ...args) => clock.start(kind, delay, () => callback(...args))
}

// A clearer over the timers of a clock. A handle no clock made goes to the platform's own clearer, that of a timer armed before the install among them, and so does
// a number none of the clock's pending timers has. The number of a timer that fired, was cleared or stood on an earlier clock is such a one and matches nothing there.
function clearer(clock: InstalledClock, own: (handle: never) => void): (handle: unknown) => void {
  return (handle) => {
    const timer = clock.made(handle)

    if (timer === undefined) {
      own(handle as never)
    } else {
      timer.close()
    }
  }
}

/* The global `performance` with the clock's `now`, each other member the platform's own, read from it and called on it, because the platform refuses any other
 * receiver. The platform's object itself stays as it is, which leaves a module that imports it from `node:perf_hooks` on the platform's clock.
 */
function steadyPerformance(clock: InstalledClock): Performance {
  const own = globalThis.performance
  const standIn: Performance = Object.create(own, {
    now: {
      configurable: true,
      value: () => clock.steady,
      writable: true,
    },
  })

  return new Proxy(standIn, {
    get: (target, name) => {
      if (Object.hasOwn(target, name)) {
        return Reflect.get(target, name)
      }

      const member: unknown = Reflect.get(own, name)

      if (typeof member === 'function') {
        return member.bind(own)
      }

      return member
    },
  })
}

// Puts values in the place of an object's own properties and answers the act that puts back what stood there.
function replace(on: object, values: Record<string, unknown>): () => void {
  const stood: PropertyDescriptorMap = {}

  for (const [name, value] of Object.entries(values)) {
    stood[name] = Object.getOwnPropertyDescriptor(on, name)!

    Object.defineProperty(on, name, {
      configurable: true,
      enumerable: stood[name].enumerable,
      value,
      writable: true,
    })
  }

  return () => Object.defineProperties(on, stood)
}

// What puts a clock behind each global, answering the act that puts the platform's own back.
const STAND_INS: Record<FakedGlobal, (clock: InstalledClock) => () => void> = {
  Date: clock => replace(Date, {
    now: () => clock.wall,
  }),
  performance: clock => replace(globalThis, {
    performance: steadyPerformance(clock),
  }),
  setImmediate: clock => replace(globalThis, {
    clearImmediate: clearer(clock, platform.clearImmediate),
    setImmediate: (callback: Callback, ...args: unknown[]) => clock.start('immediate', 0, () => callback(...args)),
  }),
  setInterval: clock => replace(globalThis, {
    clearInterval: clearer(clock, platform.clearInterval),
    setInterval: setter(clock, 'interval'),
  }),
  setTimeout: clock => replace(globalThis, {
    clearTimeout: clearer(clock, platform.clearTimeout),
    setTimeout: setter(clock, 'timeout'),
  }),
}

const EVERY_GLOBAL = Object.keys(STAND_INS) as FakedGlobal[]

// The standing install: its clock, and the acts that end it. There is one at most, because the globals it stands behind are the process's.
let standing: { readonly clock: InstalledClock, readonly ends: readonly (() => void)[] } | undefined

function standingClock(): InstalledClock {
  if (standing === undefined) {
    throw new Error('No clock is installed. Call fakeTime.install() first.')
  }

  return standing.clock
}

/**
 * The suite's fake time. Every member but `install`, `uninstall` and `installed` throws while no clock is installed.
 */
export const fakeTime = {
  /**
   * Moves time, each due timer running at its own moment, with no turn of the event loop between: a promise a callback settles runs its reactions after the call.
   * The first throw of a callback is thrown once every due timer has run.
   * @param ms - The time that passes, in milliseconds, zero or more.
   */
  advance(ms: number): void {
    standingClock().advance(ms)
  },

  /**
   * Moves time as `advance` does, with a turn of the platform's event loop before the first timer and after each timer, which lets every promise a callback
   * settled run its reactions before the next timer runs.
   * @param ms - The time that passes, in milliseconds, zero or more.
   */
  async advanceAsync(ms: number): Promise<void> {
    await standingClock().advanceAsync(ms)
  },

  /**
   * Moves time to the next timer and runs it, with a turn before it and after it, then every other timer due at that moment, with no turn between.
   */
  async advanceToNextAsync(): Promise<void> {
    await standingClock().advanceToNextAsync()
  },

  /**
   * Puts a fresh clock behind the globals named. A clock already installed is uninstalled first, which drops every timer still pending on it.
   * @param options - The options, each stated on {@link FakeTimeOptions}.
   */
  install(options: FakeTimeOptions = {}): void {
    const { fake = EVERY_GLOBAL, now = Date.now(), paced = false } = options

    fakeTime.uninstall()

    const clock = new InstalledClock(now)
    const ends = fake.map(name => STAND_INS[name](clock))

    if (paced) {
      const beat = platform.setInterval(() => clock.advance(PACE), PACE)

      beat.unref()
      ends.push(() => platform.clearInterval(beat))
    }

    standing = { clock, ends }
  },

  /**
   * @returns Whether a clock is installed.
   */
  get installed(): boolean {
    return standing !== undefined
  },

  /**
   * @returns How many timers are still to run, a repeating one counted once.
   */
  get pending(): number {
    return standingClock().pending
  },

  /**
   * Runs timer after timer, each at its own moment, until none is pending. It throws where timers never stop arming timers, and a callback's own throw ends it.
   */
  runAll(): void {
    standingClock().runAll()
  },

  /**
   * Sets what `Date.now()` reads, as setting the platform's clock does: every timer stays due when it was, and `performance.now()` does not move.
   * @param time - The epoch in milliseconds, or a date.
   */
  setWall(time: Date | number): void {
    standingClock().setWall(time)
  },

  /**
   * Puts the platform's functions back and drops every pending timer. Does nothing while no clock is installed.
   */
  uninstall(): void {
    if (standing === undefined) {
      return
    }

    const { clock, ends } = standing

    standing = undefined
    clock.clearAll()

    // The acts run last to first, which puts a global the install's list names twice back as it stood before the install.
    for (const end of ends.toReversed()) {
      end()
    }
  },
}
