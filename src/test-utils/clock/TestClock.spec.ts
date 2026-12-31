// The rows of homebridge-plugin-utils' own suite for its `TestClock`, which hold the copy beside this file to the behavior of its source.
import type { Nullable } from '../../types.js'

import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { describe, it } from 'node:test'

import { TestClock } from './TestClock.js'

// A present-day epoch a suite reading `now()` as a date would seed its clock with: midnight UTC on the first of January 2026.
const PRESENT_DAY_EPOCH_MS = 1767225600000

// A decade in milliseconds, the least a mixed comparison of the double's readings has to miss by for no row to take it for a real interval.
const TEN_YEARS_MS = 10 * 365 * 24 * 60 * 60 * 1000

// An hour in milliseconds, the size of every wall step the rows take, forward and back.
const HOUR_MS = 60 * 60 * 1000

// The longest delay a platform timer keeps, its 32-bit signed count of milliseconds.
const TIMER_DELAY_MAX_MS = 2147483647

// The refusals the double's steps throw, each matched in full so a row reads the sentence a suite author meets.
const ADVANCE_REFUSAL = {
  message: 'TestClock.advance: a step is zero or more milliseconds and keeps both readings finite, and stepWall moves the wall clock forward or back.',
  name: 'RangeError',
}
const START_REFUSAL = { message: 'TestClock.constructor: the start is a finite number of milliseconds.', name: 'RangeError' }
const STEP_WALL_REFUSAL = { message: 'TestClock.stepWall: a step is a number of milliseconds that keeps the wall reading finite.', name: 'RangeError' }

// Flush the microtask queue so a delay that became due during a synchronous `advance` has run its `resolve`/`reject` continuation before the test inspects the outcome.
// `advance` settles each due entry synchronously, but the awaiting code runs on a later microtask; a bare `await Promise.resolve()` yields long enough for those to run.
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
}

// Lets every settled promise run its reactions.
async function settle(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve))
}

// Answer whether `promise` has settled, resolved or rejected, once one `settle` turn has let every continuation already released run.
async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false

  const mark = (): void => {
    settled = true
  }

  void promise.then(mark, mark)
  await settle()

  return settled
}

// Assert that `thrown` is the AbortError shape that `node:timers/promises` setTimeout produces on abort: a name of "AbortError" and a STRING code of "ABORT_ERR". We
// assert `name` + `code` ONLY, never `instanceof DOMException` or constructor identity, because the real rejection is a dedicated internal class (not a
// DOMException, whose code is the numeric 20) with no constructable global, so those identities cannot match.
function assertAbortError(thrown: unknown, message: string): void {
  assert.ok(thrown instanceof Error, `${message} - the rejection must be an Error`)
  assert.equal(thrown.name, 'AbortError', `${message} - name must be AbortError`)
  assert.equal((thrown as Error & { code?: unknown }).code, 'ABORT_ERR', `${message} - code must be the string ABORT_ERR`)
}

describe('TestClock - construction and now()', () => {
  it('a NaN or infinite start is refused, because every reading the clock gives is finite', () => {
    for (const start of [Number.NaN, Infinity, -Infinity]) {
      assert.throws(() => new TestClock(start), START_REFUSAL, `a start of ${start.toString()} is refused`)
    }
  })

  it('a bare new TestClock() seeds the wall reading at 0', () => {
    const clock = new TestClock()

    assert.equal(clock.now(), 0, 'the default-constructed clock must report a wall reading of 0')
  })

  it('the readings start apart: the monotonic reading at one origin whatever the seed, and the wall reading at the seed, decades from it', () => {
    // A zero seed and a present-day epoch seed each read the same monotonic origin, far enough from each seed that a consumer comparing one reading with the other
    // misses by more than any interval a row could mean.
    const unseeded = new TestClock()
    const seeded = new TestClock(PRESENT_DAY_EPOCH_MS)

    assert.equal(unseeded.monotonic(), seeded.monotonic(), 'the monotonic reading starts at the same origin whatever the wall seed')

    for (const [clock, seed] of [
      [unseeded, 0],
      [seeded, PRESENT_DAY_EPOCH_MS],
    ] as const) {
      assert.equal(clock.now(), seed, 'the wall reading starts at the seed')
      assert.ok(Math.abs(clock.monotonic() - clock.now()) > TEN_YEARS_MS, `the readings start more than a decade apart at a seed of ${seed.toString()}`)
    }
  })

  it('advance moves the monotonic and wall readings by the same step', () => {
    const clock = new TestClock(PRESENT_DAY_EPOCH_MS)
    const origin = clock.monotonic()

    clock.advance(250)
    clock.advance(0)
    clock.advance(0.5)

    assert.equal(clock.monotonic() - origin, 250.5, 'each step moves the monotonic reading by its size, a binary fraction exactly')
    assert.equal(clock.now() - PRESENT_DAY_EPOCH_MS, 250.5, 'and the wall reading by the same size')
  })

  it('advance refuses a negative, a NaN and an infinite step before the monotonic or the wall reading moves or anything settles', async () => {
    for (const step of [-1, Number.NaN, Infinity, -Infinity]) {
      const clock = new TestClock(PRESENT_DAY_EPOCH_MS)
      const settled: string[] = []

      // An entry already due and one still ahead, so a refusal that settled before it threw, or moved the timeline first, shows in what settled.
      void clock.delay(0).then((): number => settled.push('already due'))
      void clock.delay(100).then((): number => settled.push('ahead'))

      const before = {
        monotonic: clock.monotonic(),
        nextDeadline: clock.nextDeadline,
        now: clock.now(),
        pending: clock.pending,
      }

      assert.throws(() => clock.advance(step), ADVANCE_REFUSAL, `a step of ${step.toString()} is refused`)

      await flushMicrotasks()

      assert.deepEqual({
        monotonic: clock.monotonic(),
        nextDeadline: clock.nextDeadline,
        now: clock.now(),
        pending: clock.pending,
      }, before,
      `a refused step of ${step.toString()} leaves the monotonic and wall readings and every entry as they were`)
      assert.deepEqual(settled, [], 'and settles nothing')
    }
  })

  it('advance refuses a finite step that would carry either reading past the largest finite number, before anything moves', () => {
    // The monotonic reading overflows: one step of the largest finite number is taken, and a second would carry the timeline to Infinity.
    const timeline = new TestClock()

    timeline.advance(Number.MAX_VALUE)

    const before = {
      monotonic: timeline.monotonic(),
      now: timeline.now(),
    }

    assert.throws(() => timeline.advance(Number.MAX_VALUE), ADVANCE_REFUSAL, 'a step that overflows the monotonic reading is refused')
    assert.deepEqual({
      monotonic: timeline.monotonic(),
      now: timeline.now(),
    }, before, 'and leaves both readings as they were')

    // The wall reading overflows alone: a wall seed near the largest finite number leaves the monotonic reading room the wall reading lacks.
    const wall = new TestClock(Number.MAX_VALUE)

    assert.throws(() => wall.advance(Number.MAX_VALUE), ADVANCE_REFUSAL, 'a step that overflows the wall reading alone is refused')
    assert.equal(wall.now(), Number.MAX_VALUE, 'and leaves the wall reading as it was')
    assert.equal(wall.monotonic(), new TestClock().monotonic(), 'and the monotonic reading at its origin')
  })
})

describe('TestClock - wall steps', () => {
  it('stepWall moves the wall reading alone, forward or back, leaving the timeline, the entries and the ledger as they were and settling nothing', async () => {
    const clock = new TestClock(PRESENT_DAY_EPOCH_MS)
    const settled: string[] = []

    // An unflushed delay(0) the next advance would settle, and a delay a second out, which the forward step below passes on the wall reading.
    void clock.delay(0).then((): number => settled.push('already due'))
    void clock.delay(1000).then((): number => settled.push('a second out'))

    // Everything a wall step must leave as it was, read afresh at each look.
    const timeline = (): { monotonic: number, nextDeadline: Nullable<number>, pending: number, requested: number[] } => ({
      monotonic: clock.monotonic(),
      nextDeadline: clock.nextDeadline,
      pending: clock.pending,
      requested: [...clock.requested],
    })
    const before = timeline()

    clock.stepWall(-HOUR_MS)
    await flushMicrotasks()

    assert.equal(clock.now(), PRESENT_DAY_EPOCH_MS - HOUR_MS, 'a backward step sets the wall reading back by its size')
    assert.deepEqual(timeline(), before, 'and leaves the monotonic reading, the entries and the ledger as they were')
    assert.deepEqual(settled, [], 'settling nothing, not even the entry already due')

    clock.stepWall(2 * HOUR_MS)
    await flushMicrotasks()

    assert.equal(clock.now(), PRESENT_DAY_EPOCH_MS + HOUR_MS, 'a forward step sets the wall reading forward by its size')
    assert.deepEqual(timeline(), before, 'and leaves the monotonic reading, the entries and the ledger as they were')
    assert.deepEqual(settled, [], 'settling nothing, not the entry already due nor the one whose span the wall reading stepped past')

    clock.advance(0)
    await flushMicrotasks()

    assert.deepEqual(settled, ['already due'], 'the next advance settles the entry that was due, and only that one')
  })

  for (const step of [-HOUR_MS, HOUR_MS]) {
    it(`an entry armed before the wall clock is set ${(step < 0)
      ? 'back'
      : 'forward'} comes due at exactly its span, through advance and advanceToNext alike`, async () => {
      // Reached through advance: a millisecond short of the span fires nothing, and the span fires it.
      const stepped = new TestClock(PRESENT_DAY_EPOCH_MS)
      const fired: string[] = []

      stepped.schedule((): number => fired.push('one-shot'), 500)
      stepped.stepWall(step)
      stepped.advance(499)

      assert.deepEqual(fired, [], 'a millisecond short of its span, the entry has not fired')

      stepped.advance(1)

      assert.deepEqual(fired, ['one-shot'], 'and at its span it fires, however the wall clock was set meanwhile')

      // Reached through advanceToNext: the step lands on the span on the monotonic timeline, and the wall reading moves by that same step from where it stood.
      const walked = new TestClock(PRESENT_DAY_EPOCH_MS)
      const armedAt = walked.monotonic()
      let resolved = false

      void walked.delay(500).then((): void => {
        resolved = true
      })

      walked.stepWall(step)

      assert.equal(walked.advanceToNext(), true)

      await flushMicrotasks()

      assert.equal(resolved, true, 'the step settles the delay')
      assert.equal(walked.monotonic() - armedAt, 500, 'at exactly its span on the monotonic timeline')
      assert.equal(walked.now(), PRESENT_DAY_EPOCH_MS + step + 500, 'while the wall reading moves by that same span from where the wall step left it')
    })
  }

  it('stepWall refuses a NaN, an infinite and an overflowing step before the wall reading moves', () => {
    const clock = new TestClock(PRESENT_DAY_EPOCH_MS)

    for (const step of [Number.NaN, Infinity, -Infinity]) {
      assert.throws(() => clock.stepWall(step), STEP_WALL_REFUSAL, `a step of ${step.toString()} is refused`)
      assert.equal(clock.now(), PRESENT_DAY_EPOCH_MS, `and a refused step of ${step.toString()} leaves the wall reading as it was`)
    }

    // A finite step that would carry the wall reading past the largest finite number is refused the same way.
    clock.stepWall(Number.MAX_VALUE)

    assert.throws(() => clock.stepWall(Number.MAX_VALUE), STEP_WALL_REFUSAL, 'a step that overflows the wall reading is refused')
    assert.equal(clock.now(), PRESENT_DAY_EPOCH_MS + Number.MAX_VALUE, 'and leaves the wall reading as it was')
  })
})

describe('TestClock - delay resolution and ordering', () => {
  it('a delay does not resolve before advance crosses its deadline, and does after', async () => {
    const clock = new TestClock()
    let resolved = false

    const waited = clock.delay(100).then(() => {
      resolved = true
    })

    clock.advance(50)
    await flushMicrotasks()
    assert.equal(resolved, false, 'a delay must NOT resolve before its deadline is crossed')
    assert.equal(clock.pending, 1, 'the unresolved delay must still be pending')

    clock.advance(50)
    await waited
    assert.equal(resolved, true, 'a delay must resolve once advance crosses its deadline')
    assert.equal(clock.pending, 0, 'the resolved delay must no longer be pending')
  })

  it('out-of-order delays crossed by one advance resolve in ascending-deadline order', async () => {
    const clock = new TestClock()
    const order: number[] = []

    // Register three delays out of deadline order. A single advance crosses all three; they must resolve shortest-deadline first regardless of registration order, which
    // gates the snapshot-filter-sort and rules out a lost-wakeup/index-shift bug.
    const a = clock.delay(300).then(() => order.push(300))
    const b = clock.delay(100).then(() => order.push(100))
    const c = clock.delay(200).then(() => order.push(200))

    clock.advance(300)
    await Promise.all([a, b, c])

    assert.deepEqual(order, [100, 200, 300], 'delays must resolve in ascending-deadline order, not registration order')
    assert.equal(clock.pending, 0, 'every crossed delay must be cleared from pending')
  })

  it('a partial advance resolves only the crossed delays and leaves the rest pending', async () => {
    const clock = new TestClock()
    const resolved: number[] = []

    const a = clock.delay(100).then(() => resolved.push(100))

    clock.delay(300)
    clock.delay(500)

    // Cross only the first deadline; the FALSE arm of `deadline <= now` must leave the other two registered.
    clock.advance(100)
    await a

    assert.deepEqual(resolved, [100], 'only the crossed delay must resolve')
    assert.equal(clock.pending, 2, 'the two un-crossed delays must remain pending')
  })

  it('advance(0) flushes an already-due zero delay', async () => {
    const clock = new TestClock()

    const waited = clock.delay(0)

    // advance(0) moves time nowhere but MUST still flush an already-due entry - the flush is gated by the deadline, never by the sign of the advance delta.
    clock.advance(0)
    await waited

    assert.equal(clock.pending, 0, 'advance(0) must flush an already-due delay(0)')
  })

  it('advance(0) flushes an already-due negative delay', async () => {
    const clock = new TestClock()

    const waited = clock.delay(-100)

    clock.advance(0)
    await waited

    assert.equal(clock.pending, 0, 'advance(0) must flush an already-due delay(-100)')
  })
})

describe('TestClock - abort and no-leak', () => {
  it('a delay with a pre-aborted signal rejects with an AbortError and never lands in pending', async () => {
    const clock = new TestClock()
    const controller = new AbortController()

    controller.abort()

    await assert.rejects(() => clock.delay(100, { signal: controller.signal }), (error: unknown) => {
      assertAbortError(error, 'TestClock pre-aborted delay')

      return true
    })

    assert.equal(clock.pending, 0, 'a pre-aborted delay must be removed synchronously, never lingering in pending')
  })

  it('a delay aborted mid-wait rejects with an AbortError and returns pending to baseline', async () => {
    const clock = new TestClock()
    const controller = new AbortController()
    const customReason = Symbol('custom-abort-reason')

    const waited = clock.delay(100, { signal: controller.signal })

    assert.equal(clock.pending, 1, 'the registered delay must be pending before the abort')

    controller.abort(customReason)

    await assert.rejects(() => waited, (error: unknown) => {
      assertAbortError(error, 'TestClock mid-wait delay')
      assert.notEqual(error, customReason, 'the rejection must be the AbortError, NOT the custom signal reason - matching node:timers/promises')

      return true
    })

    assert.equal(clock.pending, 0, 'the aborted delay must be removed, returning pending to baseline (no leak)')
  })

  it('a delay that resolves via advance detaches its abort listener (no leak on the resolve path)', async () => {
    const clock = new TestClock()
    const controller = new AbortController()

    // A delay WITH a (non-aborting) signal that resolves by advance. The resolve path must detach the abort listener via dispose - so a later abort of the same signal
    // does nothing (no late rejection, no second settlement). We prove the detachment by reading the listener count on the signal directly, and then by aborting AFTER
    // resolution and confirming nothing changes and no unhandled rejection surfaces.
    const waited = clock.delay(100, { signal: controller.signal })

    clock.advance(100)
    await waited

    assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'the resolve path detaches the abort listener')
    assert.equal(clock.pending, 0, 'the resolved delay must be cleared from pending')

    // Aborting the signal after the listener was detached must be inert: the promise already resolved, and the detached listener cannot fire a late rejection.
    controller.abort()
    await flushMicrotasks()

    assert.equal(clock.pending, 0, 'a post-resolution abort must remain a no-op with the listener detached')
  })
})

describe('TestClock - requested history and stepping', () => {
  it('requested records every delay\'s ms in call order, across all three settlement paths', async () => {
    const clock = new TestClock()
    const midWait = new AbortController()
    const preAborted = new AbortController()

    preAborted.abort()

    // One delay per settlement path - crossed by advance, aborted mid-wait, and pre-aborted - so the history is proven to carry the waits that never came due
    // alongside the one that did. A wait a consumer asked for belongs to its cadence whatever became of the wait.
    const crossed = clock.delay(100)
    const aborting = clock.delay(250, { signal: midWait.signal })
    const preRejected = clock.delay(500, { signal: preAborted.signal })

    await assert.rejects(() => preRejected, (error: unknown) => {
      assertAbortError(error, 'TestClock pre-aborted delay')

      return true
    })

    midWait.abort()

    await assert.rejects(() => aborting, (error: unknown) => {
      assertAbortError(error, 'TestClock mid-wait delay')

      return true
    })

    clock.advance(100)
    await crossed

    assert.deepEqual(clock.requested, [100, 250, 500], 'every requested delay is recorded, in call order')
    assert.equal(clock.pending, 0, 'and every one of them has left the pending list')
  })

  it('nextDeadline reads null on a fresh clock, the earliest of out-of-order deadlines, and null again once the last wait leaves', async () => {
    const clock = new TestClock()
    const origin = clock.monotonic()
    const controller = new AbortController()

    assert.equal(clock.nextDeadline, null, 'a clock with nothing pending has no next deadline')

    // Registered out of deadline order, so the answer cannot be registration order dressed up as a minimum.
    const late = clock.delay(300)
    const early = clock.delay(100)
    const aborting = clock.delay(200, { signal: controller.signal })

    assert.equal(clock.nextDeadline, origin + 100, 'the earliest deadline answers, whatever order the waits were registered in')

    clock.advance(100)
    await early

    assert.equal(clock.nextDeadline, origin + 200, 'the answer moves up to the next wait as each one settles')

    controller.abort()

    await assert.rejects(() => aborting, (error: unknown) => {
      assertAbortError(error, 'TestClock mid-wait delay')

      return true
    })

    assert.equal(clock.nextDeadline, origin + 300, 'an aborted wait leaves the pending list, so it stops answering')

    clock.advance(200)
    await late

    assert.equal(clock.nextDeadline, null, 'the last wait settling returns the answer to null')
  })

  it('nextDeadline reads the monotonic reading plus the span for a delay, a one-shot and a repeat, wherever the wall reading stands', () => {
    // Each shape is armed after the timeline has moved and the wall clock has been set back, so an answer read from the origin or from the wall reading misses.
    const shapes: readonly (readonly [string, (clock: TestClock) => Nullable<Disposable>])[] = [
      [
        'a delay',
        (clock): null => {
          void clock.delay(700)

          return null
        },
      ],
      [
        'a one-shot',
        (clock): Disposable => clock.schedule((): void => undefined, 700),
      ],
      [
        'a repeat',
        (clock): Disposable => clock.schedule((): void => undefined, 700, { repeat: true }),
      ],
    ]

    for (const [shape, arm] of shapes) {
      const clock = new TestClock(PRESENT_DAY_EPOCH_MS)

      clock.advance(250)
      clock.stepWall(-HOUR_MS)

      const handle = arm(clock)

      assert.equal(clock.nextDeadline, clock.monotonic() + 700, `${shape} comes due its span past the monotonic reading it was armed at`)

      handle?.[Symbol.dispose]()
    }
  })

  it('advanceToNext answers false and moves no time when nothing is pending', () => {
    const clock = new TestClock(1000)

    assert.equal(clock.advanceToNext(), false, 'there is no deadline to step to')
    assert.equal(clock.now(), 1000, 'and an empty clock\'s step is not a step at all')
  })

  it('advanceToNext lands exactly on the earliest deadline, settling everything due there and nothing later', async () => {
    const clock = new TestClock()
    const origin = clock.monotonic()
    const settled: string[] = []

    // Two waits share the earliest deadline and a third comes later, so one step is proven to settle a whole deadline's worth at once without reaching past it.
    const firstAtHundred = clock.delay(100).then(() => settled.push('first at 100'))
    const secondAtHundred = clock.delay(100).then(() => settled.push('second at 100'))

    clock.delay(400)

    assert.equal(clock.advanceToNext(), true)

    await Promise.all([firstAtHundred, secondAtHundred])

    assert.equal(clock.now(), 100, 'the step lands on the deadline itself, never past it')
    assert.deepEqual(settled, ['first at 100', 'second at 100'], 'waits sharing a deadline settle together, in registration order')
    assert.equal(clock.pending, 1, 'the later wait is left alone')
    assert.equal(clock.nextDeadline, origin + 400, 'and it is what the next step would land on')
  })

  it('advanceToNext flushes an already-due negative delay without moving time backward', async () => {
    const clock = new TestClock(1000)
    const origin = clock.monotonic()

    const waited = clock.delay(-100)

    assert.equal(clock.nextDeadline, origin - 100, 'a negative delay\'s deadline is already behind the clock')
    assert.equal(clock.advanceToNext(), true)

    await waited

    assert.equal(clock.now(), 1000, 'the step is clamped at zero, so an already-due wait is flushed rather than reached backward for')
    assert.equal(clock.pending, 0, 'and it is flushed, not stranded')
  })

  it('a while drain settles every registered wait, in deadline order', async () => {
    const clock = new TestClock()
    const settled: number[] = []
    const waits = [300, 100, 200].map(ms => clock.delay(ms).then(() => settled.push(ms)))

    let steps = 0

    while (clock.advanceToNext()) {
      steps++
    }

    await Promise.all(waits)

    assert.deepEqual(settled, [100, 200, 300], 'the drain walks the deadlines in ascending order')
    assert.equal(steps, 3, 'one step per distinct deadline')
    assert.equal(clock.now(), 300, 'the drain leaves the clock standing on the last deadline')
    assert.equal(clock.pending, 0, 'and nothing is left pending')
    assert.deepEqual(clock.requested, [300, 100, 200], 'the history keeps call order, not deadline order')
  })
})

describe('TestClock - callback timers', () => {
  it('a one-shot fires exactly once at its deadline, and its handle is inert afterwards', () => {
    const clock = new TestClock()
    const fired: string[] = []
    const handle = clock.schedule(() => fired.push('one-shot'), 100)

    assert.equal(clock.pending, 1, 'an armed timer is outstanding until it fires')

    clock.advance(99)

    assert.deepEqual(fired, [], 'an advance short of the deadline fires nothing')

    clock.advance(1)

    assert.deepEqual(fired, ['one-shot'], 'crossing the deadline fires the callback')
    assert.equal(clock.pending, 0, 'and a fired one-shot has left the timeline')

    clock.advance(1000)

    assert.deepEqual(fired, ['one-shot'], 'a one-shot fires once, never again on a later advance')

    // Disposing a handle whose one-shot already fired finds nothing to remove, so it must neither throw nor disturb the timeline.
    handle[Symbol.dispose]()
    handle[Symbol.dispose]()

    assert.equal(clock.pending, 0, 'disposing after the fire, and disposing twice, are both no-ops')
  })

  it('disposing a one-shot before its deadline cancels it', () => {
    const clock = new TestClock()
    const fired: string[] = []
    const handle = clock.schedule(() => fired.push('cancelled'), 100)

    handle[Symbol.dispose]()

    assert.equal(clock.pending, 0, 'a cancelled timer leaves the timeline immediately')

    clock.advance(1000)

    assert.deepEqual(fired, [], 'and nothing fires once the deadline passes')
  })

  it('a repeat re-arms from its own deadline rather than from the current time, and its dispose stops it', () => {
    const clock = new TestClock()
    const fired: number[] = []
    const handle = clock.schedule(() => fired.push(clock.now()), 10, { repeat: true })

    // A span of 25 covers the deadlines at 10 and at 20 but not the one at 30. A repeat re-armed from the current time instead of from its own deadline would fire
    // once here and land its next deadline at 35, so this input separates the correct cadence from that drift.
    clock.advance(25)

    assert.deepEqual(fired, [25, 25], 'one fire per elapsed interval, not one per advance')
    assert.equal(clock.pending, 1, 'a repeat stays on the timeline across its fires')

    clock.advance(5)

    assert.equal(fired.length, 3, 'the third window elapses at 30, exactly one interval past the second')

    handle[Symbol.dispose]()

    assert.equal(clock.pending, 0, 'disposing the handle takes the repeat off the timeline')

    clock.advance(1000)

    assert.equal(fired.length, 3, 'and nothing fires afterwards')
  })

  it('a repeat re-arms from its own deadline before its callback runs, so a fire reads its next one an interval past the monotonic reading', () => {
    const clock = new TestClock()
    const ahead: Nullable<number>[] = []

    // Each step lands exactly on a deadline, so the monotonic reading inside the fire is that deadline, and a re-arm still to come would read as nothing ahead.
    const handle = clock.schedule((): number => ahead.push((clock.nextDeadline === null)
      ? null
      : (clock.nextDeadline - clock.monotonic())), 40, { repeat: true })

    clock.advance(40)
    clock.advance(40)

    assert.deepEqual(ahead, [40, 40], 'each fire reads the next one already armed, one interval past the monotonic reading')
    assert.equal(clock.pending, 1, 'and the repeat stays on the timeline')

    handle[Symbol.dispose]()
  })

  it('a repeat floors its first deadline and its period at one millisecond', () => {
    const clock = new TestClock()
    let fired = 0
    const handle = clock.schedule(() => fired++, 0, { repeat: true })

    // The platform floors a zero-period interval at one millisecond, first fire included. A first deadline seeded from the raw zero would come due immediately and
    // then once more per pass, so this span reads four fires against a floored three.
    clock.advance(3)

    assert.equal(fired, 3, 'a zero-period repeat fires once per millisecond of elapsed virtual time')
    assert.deepEqual(clock.requested, [0], 'and the ledger records the window as asked, before the floor')

    handle[Symbol.dispose]()
  })

  it('delays and callbacks settle on one timeline in deadline order, FIFO on a tie', async () => {
    const clock = new TestClock()
    const origin = clock.monotonic()
    const observed: number[] = []

    // A delay registered FIRST at the same deadline as a callback, so the tie is decided by registration order rather than by kind. The delay's continuation runs on
    // a later microtask while a callback runs inside `advance`, so each callback reads the pending count `advance` has reached at the moment it fires.
    const waited = clock.delay(10)

    clock.schedule(() => observed.push(clock.pending), 10)
    clock.schedule(() => observed.push(clock.pending), 20)

    assert.equal(clock.nextDeadline, origin + 10, 'the shared earliest deadline answers before anything settles')

    clock.advance(20)

    assert.deepEqual(observed, [1, 0], 'the delay left the list on the tie before the callback at 10 ran, and the callback at 20 ran last')
    assert.equal(clock.pending, 0, 'every entry has settled')

    await waited
  })

  it('a callback that arms an already-due timer from inside its fire settles it in the same advance', () => {
    const clock = new TestClock()
    const origin = clock.monotonic()
    const fired: string[] = []

    clock.schedule(() => {
      fired.push('outer')
      clock.schedule(() => fired.push('inner, already due'), 0)
      clock.schedule(() => fired.push('inner, still future'), 50)
    }, 10)

    clock.advance(10)

    assert.deepEqual(fired, ['outer', 'inner, already due'], 'an already-due timer armed mid-pass settles in that pass, as the platform settles it in one tick')
    assert.equal(clock.pending, 1, 'the future timer is left armed')
    assert.equal(clock.nextDeadline, origin + 60, 'measured from the monotonic reading at which it was armed')
  })

  it('a callback that disposes a sibling due at the same deadline cancels it mid-pass', () => {
    const clock = new TestClock()
    const fired: string[] = []

    // The first callback closes over the second handle, which the next statement assigns. The closure runs during `advance`, long after that assignment, so it
    // reads a live handle rather than a hole.
    let second: Disposable | undefined

    clock.schedule(() => {
      fired.push('first')
      second?.[Symbol.dispose]()
    }, 10)

    second = clock.schedule(() => fired.push('second'), 10)

    clock.advance(10)

    assert.deepEqual(fired, ['first'], 'the pass re-checks each entry at fire time, so a sibling cancelled mid-pass never fires')
    assert.equal(clock.pending, 0, 'and neither entry is stranded on the timeline')
  })

  it('a repeat fired by a nested advance is not fired again by the outer pass', () => {
    const clock = new TestClock()

    let repeats = 0

    // A one-shot that advances the clock from inside its own fire, registered BEFORE a repeat sharing its deadline. The nested advance settles the repeat's first two
    // windows; the outer pass then reaches the repeat's snapshot entry with a deadline it has already pushed past, which the fire-time due check must decline.
    clock.schedule(() => clock.advance(10), 10)

    const handle = clock.schedule(() => repeats++, 10, { repeat: true })

    clock.advance(10)

    assert.equal(repeats, 2, 'the repeat fires once per window the nested advance crossed, and no extra time for the outer pass')
    assert.equal(clock.now(), 20, 'the nested advance moved the timeline the outer pass then measures against')

    handle[Symbol.dispose]()
  })

  it('requested and advanceToNext cover callback timers beside delays', () => {
    const clock = new TestClock()
    const origin = clock.monotonic()
    const fired: string[] = []

    clock.delay(100)
    clock.schedule(() => fired.push('timer at 40'), 40)
    clock.delay(250)

    assert.deepEqual(clock.requested, [100, 40, 250], 'a scheduled window lands in the ledger in call order, beside the delays')
    assert.equal(clock.nextDeadline, origin + 40, 'a callback timer is an equal candidate for the earliest deadline')
    assert.equal(clock.advanceToNext(), true)
    assert.equal(clock.now(), 40, 'the step lands on the callback timer\'s deadline')
    assert.deepEqual(fired, ['timer at 40'], 'and the step fires it rather than only settling delays')
    assert.equal(clock.pending, 2, 'the two later delays are left alone')
  })

  it('an unreferenced timer is an ordinary entry on the timeline, because a virtual timeline has no process to hold open', () => {
    const clock = new TestClock()
    const fired: string[] = []

    clock.schedule(() => fired.push('one-shot'), 100, { unref: true })

    const repeat = clock.schedule(() => fired.push('repeat'), 100, { repeat: true, unref: true })

    assert.equal(clock.pending, 2, 'the double counts an unreferenced timer as outstanding, exactly as it counts a referenced one')

    clock.advance(100)

    assert.deepEqual(fired, ['one-shot', 'repeat'], 'both come due at their deadline, in registration order on the tie')
    assert.equal(clock.pending, 1, 'the one-shot has left the timeline and the repeat stands, as they would without the flag')

    repeat[Symbol.dispose]()
  })

  it('a window past the platform ceiling is an ordinary entry on the virtual timeline, coming due at exactly the moment asked for', async () => {
    const clock = new TestClock()
    const origin = clock.monotonic()
    const fired: string[] = []

    // Each shape at one past the platform's ceiling, which a virtual timeline does not have, so each entry comes due when the clock reaches it.
    clock.schedule((): number => fired.push('one-shot'), TIMER_DELAY_MAX_MS + 1)

    const waited = clock.delay(TIMER_DELAY_MAX_MS + 1)

    assert.equal(clock.nextDeadline, origin + TIMER_DELAY_MAX_MS + 1, 'the entries come due at the window asked for')

    clock.advance(TIMER_DELAY_MAX_MS)

    assert.deepEqual(fired, [], 'a ceiling\'s worth of virtual time fires nothing')

    clock.advance(1)
    await waited

    assert.deepEqual(fired, ['one-shot'], 'the remainder fires the timer')
    assert.deepEqual(clock.requested, [TIMER_DELAY_MAX_MS + 1, TIMER_DELAY_MAX_MS + 1], 'and the ledger records each window as asked')
  })
})

describe('TestClock - infinite, NaN and negative-infinity spans', () => {
  it('an infinite delay, one-shot and repeat leave pending, nextDeadline and advanceToNext empty, the longest finite advance fires none, and requested holds each',
    async () => {
      const clock = new TestClock()
      const fired: string[] = []
      const delayed = clock.delay(Infinity)
      const oneShot = clock.schedule((): number => fired.push('one-shot'), Infinity)
      const repeat = clock.schedule((): number => fired.push('repeat'), Infinity, { repeat: true })

      // The counts are read before any step, so they show what the spans registered rather than what a step left behind.
      assert.equal(clock.pending, 0, 'no infinite span registers an entry')
      assert.equal(clock.nextDeadline, null, 'so the timeline has no deadline to answer')
      assert.deepEqual(clock.requested, [Infinity, Infinity, Infinity], 'while the ledger records each span as asked')
      assert.equal(clock.advanceToNext(), false, 'the step finds nothing to step to')
      assert.equal(clock.now(), 0, 'and moves no time')

      // The longest step `advance` takes is the largest finite one, which carries the timeline past every finite deadline.
      clock.advance(Number.MAX_VALUE)
      await flushMicrotasks()

      assert.deepEqual(fired, [], 'even the longest finite advance fires neither timer')
      assert.equal(await isSettled(delayed), false, 'or settles the delay')

      oneShot[Symbol.dispose]()
      oneShot[Symbol.dispose]()
      repeat[Symbol.dispose]()
      repeat[Symbol.dispose]()

      assert.equal(clock.pending, 0, 'disposing each handle twice finds nothing to remove')
    })

  it('an infinite delay with a signal registers no entry in pending and rejects with the AbortError on abort, leaving a finite sibling in place', async () => {
    // A finite sibling sits on the timeline first, because the abort handler and the infinite handle's disposer each remove an entry that was never registered,
    // and a removal that did not find it must leave the sibling where it is.
    const clock = new TestClock()
    const origin = clock.monotonic()
    const controller = new AbortController()

    void clock.delay(100)

    const waited = clock.delay(Infinity, { signal: controller.signal })
    const handle = clock.schedule((): void => undefined, Infinity)

    assert.equal(clock.pending, 1, 'only the finite sibling registers an entry')
    assert.equal(clock.nextDeadline, origin + 100, 'so the sibling\'s deadline is the only one')

    controller.abort()

    await assert.rejects(() => waited, (error: unknown) => {
      assertAbortError(error, 'an infinite TestClock delay aborted mid-wait')

      return true
    })

    handle[Symbol.dispose]()
    handle[Symbol.dispose]()

    assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'the abort listener leaves with the abort')
    assert.equal(clock.pending, 1, 'and neither the abort nor disposing the infinite handle twice removes the sibling')
    assert.equal(clock.nextDeadline, origin + 100, 'which still comes due when asked')
  })

  it('a NaN delay, one-shot and repeat come due one millisecond out, so nextDeadline, advanceToNext and the virtual time stay numeric for a later delay', async () => {
    const clock = new TestClock()
    const origin = clock.monotonic()
    const fired: string[] = []
    let nanSettled = false
    let laterSettled = false

    // The NaN delay is registered first, because the earliest-deadline read seeds from the first entry, and a NaN deadline there would stay the answer however the
    // entries after it compared.
    void clock.delay(NaN).then((): void => {
      nanSettled = true
    })

    clock.schedule((): number => fired.push('one-shot'), NaN)

    const repeat = clock.schedule((): number => fired.push('repeat'), NaN, { repeat: true })

    assert.equal(clock.pending, 3, 'each NaN span registers an entry')
    assert.equal(clock.nextDeadline, origin + 1, 'coming due one millisecond out, as the platform fires a NaN timer')
    assert.deepEqual(clock.requested, [NaN, NaN, NaN], 'and the ledger records each span as asked')
    assert.equal(clock.advanceToNext(), true)

    await flushMicrotasks()

    assert.equal(clock.now(), 1, 'the step lands on a numeric time')
    assert.equal(nanSettled, true, 'settling the NaN delay')
    assert.deepEqual(fired, ['one-shot', 'repeat'], 'and firing the NaN one-shot and the repeat\'s first period')

    clock.advance(1)

    assert.deepEqual(fired, ['one-shot', 'repeat', 'repeat'], 'the NaN repeat\'s period is one millisecond')

    repeat[Symbol.dispose]()

    void clock.delay(100).then((): void => {
      laterSettled = true
    })

    clock.advance(100)
    await flushMicrotasks()

    assert.equal(laterSettled, true, 'and a later delay settles on the timeline the NaN entries left numeric')
  })

  it('a negative-infinity delay and one-shot are already due, so advance(0) flushes them without moving time', async () => {
    const clock = new TestClock()
    const fired: string[] = []
    const delayed = clock.delay(-Infinity)

    clock.schedule((): number => fired.push('one-shot'), -Infinity)

    assert.equal(clock.pending, 2, 'a negative-infinity span registers an entry, as every negative span does')
    assert.equal(clock.nextDeadline, -Infinity, 'with a deadline already behind the clock')

    clock.advance(0)

    assert.equal(await isSettled(delayed), true, 'advance(0) flushes the delay')
    assert.deepEqual(fired, ['one-shot'], 'and the one-shot')
    assert.equal(clock.now(), 0, 'without moving time')
    assert.equal(clock.pending, 0, 'leaving nothing pending')
  })
})
