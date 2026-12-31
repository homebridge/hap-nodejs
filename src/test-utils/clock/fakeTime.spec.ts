import type { FakedGlobal } from './fakeTime.js'

import assert from 'node:assert/strict'
import { Socket } from 'node:net'
import { performance as platformPerformance } from 'node:perf_hooks'
import { afterEach, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { fakeTime } from './fakeTime.js'

type Timer = ReturnType<typeof setTimeout>

// The wall reading the rows start their clocks at.
const MOMENT = Date.UTC(2026, 0, 1)

const HOUR = 60 * 60 * 1000

// The longest delay a platform timer keeps.
const LONGEST_DELAY = 2147483647

// How far a paced clock moves at each of its beats.
const PACE = 20

// A real wait every paced beat and platform timer a row reads falls well inside. The platform fires its timers in the order they expire, which means each shorter
// one armed before this wait has fired when it ends, however busy the machine is.
const REAL_WAIT = 100

// Every property the clock can stand on, by the global whose name covers it.
const REPLACED: Record<FakedGlobal, readonly (readonly [on: object, name: string])[]> = {
  Date: [
    [Date, 'now'],
  ],
  performance: [
    [globalThis, 'performance'],
  ],
  setImmediate: [
    [globalThis, 'setImmediate'],
    [globalThis, 'clearImmediate'],
  ],
  setInterval: [
    [globalThis, 'setInterval'],
    [globalThis, 'clearInterval'],
  ],
  setTimeout: [
    [globalThis, 'setTimeout'],
    [globalThis, 'clearTimeout'],
  ],
}
const GLOBALS = Object.keys(REPLACED) as FakedGlobal[]

// The platform's own functions, read before any row installs a clock.
const platform = {
  clearTimeout,
  now: performance.now.bind(performance),
  setImmediate,
  setInterval,
  setTimeout,
}

function descriptorsOf(names: readonly FakedGlobal[]): (PropertyDescriptor | undefined)[] {
  return names.flatMap(name => REPLACED[name]).map(([on, name]) => Object.getOwnPropertyDescriptor(on, name))
}

// The wall and the steady clock as a row reads them, the wall from MOMENT on and the steady one to a whole nanosecond.
function readings(): [wall: number, steady: number] {
  return [Date.now() - MOMENT, Math.round(performance.now() * 1000000) / 1000000]
}

// One turn of the platform's event loop.
async function turn(): Promise<void> {
  await new Promise<void>(resolve => platform.setImmediate(resolve))
}

// Holds the event loop for a span of real time, which leaves each platform timer due within it to run at the loop's next pass over its timers.
function holdLoop(ms: number): void {
  const end = platform.now() + ms

  while (platform.now() < end) {
    // The wait is the loop's own: nothing else runs until it ends.
  }
}

// The timers that hold the process open.
function holdingTimers(): number {
  return process.getActiveResourcesInfo().filter(resource => resource === 'Timeout').length
}

describe('fakeTime', () => {
  afterEach(() => {
    fakeTime.uninstall()
  })

  describe('the timeline', () => {
    it('moves in whole milliseconds and carries each advance\'s fraction, cut to a whole nanosecond, until it completes a millisecond of a later advance', () => {
      const ran: [wall: number, steady: number][] = []

      fakeTime.install({ now: MOMENT })
      setTimeout(() => ran.push(readings()), 100)

      const steps = [1, 2, 3].map(() => {
        fakeTime.advance(100 / 3)

        return readings()
      })

      assert.deepEqual(steps, [
        [33, 33.333333],
        [66, 66.666666],
        [99, 99.999999],
      ])
      assert.deepEqual(ran, [], 'the fractions fall a nanosecond short of the timer')

      fakeTime.advance(0.000001)

      assert.deepEqual(readings(), [100, 100])
      assert.deepEqual(ran, [
        [100, 100],
      ], 'the millisecond the fraction completed joins the advance that completed it')
    })

    it('adds the nanoseconds past the last whole second to it in the steady reading, to the reading\'s last digit', () => {
      fakeTime.install({ now: MOMENT })
      fakeTime.advance(1032)
      fakeTime.advance(0.25)

      assert.equal(performance.now(), 1032.25)

      fakeTime.advance(0.749999)

      assert.equal(performance.now(), 1000 + 32.999999)
      assert.notEqual(performance.now(), 1032.999999, 'which another rounding would read')
    })

    it('refuses to move by a negative span or by one that is not finite, before anything moves or runs', async () => {
      let ran = 0

      fakeTime.install({ now: MOMENT })
      fakeTime.advance(0.5)
      setTimeout(() => ran++, 0)

      for (const ms of [-1, -0.75, Number.NaN, Infinity]) {
        assert.throws(() => fakeTime.advance(ms), { message: 'fakeTime moves by a finite number of milliseconds, zero or more.', name: 'RangeError' })
        await assert.rejects(fakeTime.advanceAsync(ms), RangeError)
      }

      assert.deepEqual(readings(), [0, 0.5])
      assert.equal(ran, 0)
    })

    it('runs each callback at its own moment, the advance\'s fraction on the steady reading, and a timer it arms in the same advance when due inside it', () => {
      const ran: [wall: number, steady: number][] = []
      const step = (): void => {
        ran.push(readings())
        setTimeout(step, 10)
      }

      fakeTime.install({ now: MOMENT })
      setTimeout(step, 10)
      fakeTime.advance(35.25)

      assert.deepEqual(ran, [
        [10, 10.25],
        [20, 20.25],
        [30, 30.25],
      ])
      assert.deepEqual(readings(), [35, 35.25])
      assert.equal(fakeTime.pending, 1)
    })

    it('adds an advance a callback makes to the span of the advance that runs the callback', () => {
      fakeTime.install({ now: MOMENT })
      setTimeout(() => fakeTime.advance(5), 10)
      fakeTime.advance(20)

      assert.deepEqual(readings(), [25, 25])
    })

    it('moves the wall reading alone when it is set, to an epoch or to a date, each timer still due when it was', () => {
      const ran: [wall: number, steady: number][] = []

      fakeTime.install({ now: MOMENT })
      fakeTime.advance(0.5)
      setTimeout(() => ran.push(readings()), 100)
      setTimeout(() => ran.push(readings()), 200)

      fakeTime.setWall(MOMENT + HOUR)

      assert.deepEqual(readings(), [HOUR, 0.5])

      fakeTime.advance(100)
      fakeTime.setWall(new Date(MOMENT - HOUR))

      assert.deepEqual(readings(), [-HOUR, 100.5])

      fakeTime.advance(99)

      assert.equal(ran.length, 1)

      fakeTime.advance(1)

      assert.deepEqual(ran, [
        [HOUR + 100, 100.5],
        [100 - HOUR, 200.5],
      ])
    })

    it('sets the wall reading to a whole millisecond, the moment\'s fraction cut', () => {
      fakeTime.install({ now: MOMENT })
      fakeTime.setWall(MOMENT + HOUR + 0.75)

      assert.deepEqual(readings(), [HOUR, 0])
    })
  })

  describe('arming', () => {
    it('drops a delay\'s fraction, takes one left out or below zero as zero, and one past the longest a timer keeps as a millisecond', () => {
      const ran: string[] = []

      fakeTime.install({ now: MOMENT })
      setTimeout(() => ran.push('10.9 ms'), 10.9)
      setTimeout(() => ran.push('past the longest'), LONGEST_DELAY + 1)
      setTimeout(() => ran.push('the longest'), LONGEST_DELAY)
      setTimeout(() => ran.push('left out'))
      setTimeout(() => ran.push('below zero'), -5)
      fakeTime.advance(0)

      assert.deepEqual(ran.splice(0), ['left out', 'below zero'])

      fakeTime.advance(1)

      assert.deepEqual(ran.splice(0), ['past the longest'])

      fakeTime.advance(9)

      assert.deepEqual(ran.splice(0), ['10.9 ms'])
      assert.equal(fakeTime.pending, 1)

      fakeTime.advance(LONGEST_DELAY - 10)

      assert.deepEqual(ran, ['the longest'])
    })

    it('arms from the whole-millisecond reading', () => {
      const ran: [wall: number, steady: number][] = []

      fakeTime.install({ now: MOMENT })
      fakeTime.advance(33.75)
      setTimeout(() => ran.push(readings()), 100)
      fakeTime.advance(99)

      assert.deepEqual(ran, [])

      fakeTime.advance(1)

      assert.deepEqual(ran, [
        [133, 133.75],
      ])
    })

    it('takes a zero delay and an immediate as due at once when armed outside an advance, the first turn of an awaited one among it', async () => {
      const ran: string[] = []

      fakeTime.install({ now: MOMENT })
      setTimeout(() => ran.push('timeout'), 0)
      setImmediate(() => ran.push('immediate'))
      fakeTime.advance(0)

      assert.deepEqual(ran.splice(0).sort(), ['immediate', 'timeout'])

      void Promise.resolve().then(() => setTimeout(() => ran.push('armed in the first turn'), 0))
      await fakeTime.advanceAsync(0)

      assert.deepEqual(ran, ['armed in the first turn'])
    })

    it('takes a zero delay and an immediate as due a millisecond later when armed during an advance', () => {
      const ran: string[] = []

      fakeTime.install({ now: MOMENT })
      setTimeout(() => {
        setTimeout(() => ran.push('timeout'), 0)
        setImmediate(() => ran.push('immediate'))
      }, 10)
      fakeTime.advance(10)
      fakeTime.advance(0)

      assert.deepEqual([ran.length, fakeTime.pending], [0, 2])

      fakeTime.advance(1)

      assert.deepEqual([ran.length, fakeTime.pending], [2, 0])
    })

    it('takes a zero delay a callback arms as due a millisecond later in a step to the next timer and in runAll', async () => {
      const ran: number[] = []
      const arm = (): void => void setTimeout(() => ran.push(Date.now() - MOMENT), 0)

      fakeTime.install({ now: MOMENT })
      setTimeout(arm, 10)
      await fakeTime.advanceToNextAsync()
      setTimeout(arm, 20)
      fakeTime.runAll()

      assert.deepEqual(ran, [11, 31])
    })

    it('takes a zero delay armed in a turn between the timers of an awaited advance as due a millisecond later', async () => {
      const ran: number[] = []

      fakeTime.install({ now: MOMENT })
      setTimeout(() => {
        void Promise.resolve().then(() => setTimeout(() => ran.push(Date.now() - MOMENT), 0))
      }, 10)
      await fakeTime.advanceAsync(20)

      assert.deepEqual(ran, [11])
    })

    it('takes a zero delay armed in an advance as due a millisecond later once another advance inside it has ended', () => {
      const ran: number[] = []

      fakeTime.install({ now: MOMENT })
      setTimeout(() => {
        fakeTime.advance(5)
        setTimeout(() => ran.push(Date.now() - MOMENT), 0)
      }, 10)
      fakeTime.advance(20)

      assert.deepEqual(ran, [16])
    })
  })

  describe('order', () => {
    it('runs timers in the order they fall due, an immediate ahead of each other timer due at its moment', () => {
      const ran: string[] = []

      fakeTime.install({ now: MOMENT })
      setTimeout(() => ran.push('later'), 5)
      setTimeout(() => ran.push('at once'), 0)
      setImmediate(() => ran.push('immediate'))
      fakeTime.advance(5)

      assert.deepEqual(ran, ['immediate', 'at once', 'later'])
    })

    it('runs the timers due at one moment in the order each was last armed, by its setting, its last refresh or an interval\'s last run', () => {
      const ran: string[] = []

      fakeTime.install({ now: MOMENT })
      setInterval(() => ran.push('interval'), 100)

      const refreshed = setTimeout(() => ran.push('refreshed'), 200)

      setTimeout(() => ran.push('set before the refresh'), 200)
      refreshed.refresh()
      setTimeout(() => ran.push('set after the refresh'), 200)
      fakeTime.advance(100)
      setTimeout(() => ran.push('set after the interval ran'), 100)
      ran.length = 0
      fakeTime.advance(100)

      assert.deepEqual(ran, [
        'set before the refresh',
        'refreshed',
        'set after the refresh',
        'interval',
        'set after the interval ran',
      ])
    })

    it('runs an interval ahead of a timer its own callback armed for the same moment', () => {
      const ran: string[] = []

      fakeTime.install({ now: MOMENT })
      setInterval(() => {
        ran.push('interval')

        if (ran.length === 1) {
          setTimeout(() => ran.push('armed'), 10)
        }
      }, 10)
      fakeTime.advance(20)

      assert.deepEqual(ran, ['interval', 'interval', 'armed'])
    })

    it('runs an immediate that comes due while timers wait for their turn ahead of them', async () => {
      const ran: string[] = []

      fakeTime.install({ now: MOMENT })
      setTimeout(() => {
        ran.push('first')
        // The turn the step takes after its timer stands outside an advance, which makes an immediate armed in it due at once.
        void Promise.resolve().then(() => setImmediate(() => ran.push('immediate')))
      }, 10)
      setTimeout(() => ran.push('second'), 10)
      await fakeTime.advanceToNextAsync()

      assert.deepEqual(ran, ['first', 'immediate', 'second'])
    })
  })

  describe('turns', () => {
    // How many immediates of the platform's own have run by an awaited advance's end, each arming the next, which counts the turns the advance took.
    const turnsOf = async (ms: number): Promise<number> => {
      let ran = 0
      let watching = true
      const next = (): void => {
        if (watching) {
          ran++
          platform.setImmediate(next)
        }
      }

      await turn()
      platform.setImmediate(next)
      await fakeTime.advanceAsync(ms)
      watching = false

      return ran
    }

    it('takes one turn in an awaited advance with no timer due, and one more after each timer it runs, two due at one moment among them', async () => {
      fakeTime.install({ now: MOMENT })

      assert.equal(await turnsOf(20), 1)

      setTimeout(() => undefined, 10)

      assert.equal(await turnsOf(20), 2)

      setTimeout(() => undefined, 10)
      setTimeout(() => undefined, 10)
      setTimeout(() => undefined, 15)

      assert.equal(await turnsOf(20), 4)
    })

    it('lets the promise a callback settled arm, clear and refresh timers before the next one runs, in an awaited advance', async () => {
      const ran: string[] = []
      let cleared: Timer | undefined
      let refreshed: Timer | undefined

      fakeTime.install({ now: MOMENT })
      setTimeout(() => {
        void Promise.resolve().then(() => {
          setTimeout(() => ran.push(`armed ${Date.now() - MOMENT}`), 5)
          clearTimeout(cleared)
          refreshed?.refresh()
        })
      }, 10)
      cleared = setTimeout(() => ran.push('cleared'), 10)
      refreshed = setTimeout(() => ran.push(`refreshed ${Date.now() - MOMENT}`), 10)

      await fakeTime.advanceAsync(40)

      assert.deepEqual(ran, ['armed 15', 'refreshed 20'])
    })

    it('takes no turn in an advance that is not awaited, which leaves a promise\'s reactions to run after it', async () => {
      const ran: string[] = []

      fakeTime.install({ now: MOMENT })
      setTimeout(() => void Promise.resolve().then(() => ran.push('reaction')), 10)
      setTimeout(() => ran.push('second'), 20)
      fakeTime.advance(30)

      assert.deepEqual(ran, ['second'])

      await turn()

      assert.deepEqual(ran, ['second', 'reaction'])
    })

    it('moves to the next timer and runs it, takes a turn, then runs what else is due at that moment with no turn between', async () => {
      const ran: string[] = []
      const step = (label: string): void => {
        ran.push(label)
        void Promise.resolve().then(() => ran.push(`${label}'s reaction`))
      }

      fakeTime.install({ now: MOMENT })
      setTimeout(step, 30, 'later')
      setTimeout(step, 10, 'first')
      setTimeout(step, 10, 'second')
      setTimeout(step, 10, 'third')

      const stepped = fakeTime.advanceToNextAsync()

      assert.deepEqual(ran, [], 'a turn comes before the first timer')

      await stepped

      assert.deepEqual(ran, [
        'first',
        'first\'s reaction',
        'second',
        'third',
        'second\'s reaction',
        'third\'s reaction',
      ])
      assert.deepEqual(readings(), [10, 10])
      assert.equal(fakeTime.pending, 1)

      await fakeTime.advanceToNextAsync()
      await fakeTime.advanceToNextAsync()

      assert.deepEqual(readings(), [30, 30], 'with no timer pending, no time moves')
      assert.equal(fakeTime.pending, 0)
    })
  })

  describe('a timer waiting for its turn', () => {
    it('is still pending: it counts, a clear removes it, and a refresh arms it again from the current reading', () => {
      const ran: string[] = []
      let cleared: Timer | undefined
      let refreshed: Timer | undefined

      fakeTime.install({ now: MOMENT })
      setTimeout(() => {
        ran.push(`first, ${fakeTime.pending} pending`)
        clearTimeout(cleared)
        refreshed?.refresh()
        ran.push(`${fakeTime.pending} pending`)
      }, 10)
      cleared = setTimeout(() => ran.push('cleared'), 10)
      refreshed = setTimeout(() => ran.push(`refreshed ${Date.now() - MOMENT}`), 10)
      fakeTime.advance(10)

      assert.deepEqual(ran, ['first, 2 pending', '1 pending'])

      fakeTime.advance(10)

      assert.deepEqual(ran.slice(2), ['refreshed 20'])
    })
  })

  describe('a callback that throws', () => {
    it('ends no advance, awaited or not, and the first error is thrown once each other due timer has run', async () => {
      const ran: string[] = []

      fakeTime.install({ now: MOMENT })

      const arm = (): void => {
        setTimeout(() => {
          throw new Error('The first callback failed.')
        }, 10)
        setTimeout(() => {
          throw new Error('The second callback failed.')
        }, 15)
        setTimeout(() => ran.push(`ran at ${Date.now() - MOMENT}`), 20)
      }

      arm()

      assert.throws(() => fakeTime.advance(30), { message: 'The first callback failed.' })
      assert.deepEqual(ran, ['ran at 20'])
      assert.deepEqual(readings(), [30, 30])

      arm()

      await assert.rejects(fakeTime.advanceAsync(30), { message: 'The first callback failed.' })
      assert.deepEqual(ran, ['ran at 20', 'ran at 50'])
      assert.deepEqual(readings(), [60, 60])
    })

    it('rejects a step to the next timer after its turn, the other timers due at that moment still pending', async () => {
      const ran: string[] = []

      fakeTime.install({ now: MOMENT })
      setTimeout(() => {
        platform.setImmediate(() => ran.push('the turn'))

        throw new Error('The callback failed.')
      }, 10)
      setTimeout(() => ran.push('second'), 10)

      await assert.rejects(fakeTime.advanceToNextAsync(), { message: 'The callback failed.' })
      assert.deepEqual(ran, ['the turn'])
      assert.equal(fakeTime.pending, 1)

      fakeTime.advance(0)

      assert.deepEqual(ran, ['the turn', 'second'])
      assert.equal(fakeTime.pending, 0)
    })
  })

  describe('handles', () => {
    it('answers a handle whose ref, unref and refresh answer it, and whose hasRef answers what ref and unref last set', () => {
      fakeTime.install({ now: MOMENT })

      for (const handle of [
        setTimeout(() => undefined, 10),
        setInterval(() => undefined, 10),
      ]) {
        assert.equal(handle.hasRef(), true)
        assert.equal(handle.unref(), handle)
        assert.equal(handle.hasRef(), false)
        assert.equal(handle.ref(), handle)
        assert.equal(handle.hasRef(), true)
        assert.equal(handle.refresh(), handle)
      }
    })

    it('arms a timer again from the current reading at a refresh, one pending and one that fired alike, and leaves a cleared one alone', () => {
      const ran: number[] = []

      fakeTime.install({ now: MOMENT })

      const handle = setTimeout(() => ran.push(Date.now() - MOMENT), 100)

      fakeTime.advance(60)
      handle.refresh()
      fakeTime.advance(99)

      assert.deepEqual(ran, [])

      fakeTime.advance(1)
      handle.refresh()

      assert.equal(fakeTime.pending, 1)

      fakeTime.advance(100)

      assert.deepEqual(ran, [160, 260])

      clearTimeout(handle)
      handle.refresh()

      assert.equal(fakeTime.pending, 0)
    })

    it('keeps an interval repeating after a refresh', () => {
      const ran: number[] = []

      fakeTime.install({ now: MOMENT })

      const interval = setInterval(() => ran.push(Date.now() - MOMENT), 10)

      fakeTime.advance(5)
      interval.refresh()
      fakeTime.advance(30)

      assert.deepEqual(ran, [15, 25, 35])
    })

    it('counts a timer its own callback refreshed as pending, and runs it again', () => {
      const ran: number[] = []

      fakeTime.install({ now: MOMENT })

      const handle = setTimeout(() => {
        ran.push(Date.now() - MOMENT)

        if (ran.length === 1) {
          handle.refresh()
        }
      }, 10)

      fakeTime.advance(10)

      assert.equal(fakeTime.pending, 1)

      fakeTime.advance(10)

      assert.deepEqual(ran, [10, 20])
      assert.equal(fakeTime.pending, 0)
    })

    it('ends a timer by close, by its disposal and by its number as by its clearer', () => {
      let ran = 0

      fakeTime.install({ now: MOMENT })

      const arm = (): Timer => setInterval(() => ran++, 10)
      const closed = arm()
      const disposed = arm()

      assert.equal(closed.close(), closed)
      disposed[Symbol.dispose]()
      clearInterval(Number(arm()))
      clearTimeout(arm())

      assert.equal(fakeTime.pending, 0)

      fakeTime.advance(100)

      assert.equal(ran, 0)
    })

    it('hands each callback the arguments after the delay', () => {
      const ran: unknown[][] = []

      fakeTime.install({ now: MOMENT })
      setTimeout((...args: unknown[]) => ran.push(args), 10, 'timeout', 1)
      setImmediate((...args: unknown[]) => ran.push(args), 'immediate', 2)

      const interval = setInterval((...args: unknown[]) => ran.push(args), 15, 'interval', 3)

      fakeTime.advance(20)
      clearInterval(interval)

      assert.deepEqual(ran, [
        ['immediate', 2],
        ['timeout', 1],
        ['interval', 3],
      ])
    })

    it('runs an interval once a period until it is cleared, by its own callback too', () => {
      const ran: number[] = []

      fakeTime.install({ now: MOMENT })

      const interval = setInterval(() => {
        ran.push(Date.now() - MOMENT)

        if (ran.length === 3) {
          clearInterval(interval)
        }
      }, 100)

      fakeTime.advance(250)

      assert.deepEqual(ran, [100, 200])
      assert.equal(fakeTime.pending, 1)

      fakeTime.advance(1000)

      assert.deepEqual(ran, [100, 200, 300])
      assert.equal(fakeTime.pending, 0)
    })

    it('ends no timer of its own at a clear of one an earlier clock made', () => {
      const ran: string[] = []

      fakeTime.install({ now: MOMENT })

      const [byHandle, byNumber] = [10, 10].map(delay => setTimeout(() => ran.push('earlier'), delay))

      fakeTime.install({ now: MOMENT })
      setTimeout(() => ran.push('first'), 10)
      setTimeout(() => ran.push('second'), 10)
      clearTimeout(byHandle)
      clearTimeout(Number(byNumber))

      assert.equal(fakeTime.pending, 2)

      fakeTime.advance(10)

      assert.deepEqual(ran, ['first', 'second'])
    })

    it('hands a timer the clock did not make to the platform\'s own clearer', async () => {
      const ran: string[] = []
      const timeout = setTimeout(() => ran.push('timeout'), 1)
      const interval = setInterval(() => ran.push('interval'), 1)
      const immediate = setImmediate(() => ran.push('immediate'))

      fakeTime.install({ now: MOMENT })
      clearTimeout(timeout)
      clearInterval(interval)
      clearImmediate(immediate)
      clearTimeout(undefined)
      await sleep(REAL_WAIT)
      platform.clearTimeout(interval)

      assert.deepEqual(ran, [])
    })

    // The row stands above each row that arms timers by the thousand, runAll's endless one among them. A clock that counted from one would have passed the
    // platform's numbers by then, and the row would pass on it.
    it('ends no timer of its own at a clear of a platform timer by its number', () => {
      const [timeout, interval] = [setTimeout, setInterval].map(set => Number(set(() => undefined, HOUR).unref()))
      const armed = Math.max(timeout, interval)

      fakeTime.install({ now: MOMENT })

      // The clock arms as many timers as the platform's numbers reach, which makes each number cleared below one of theirs if the clock counts from one as well.
      for (let count = 0; count < armed; count++) {
        setTimeout(() => undefined, 10)
      }

      clearTimeout(timeout)
      clearInterval(interval)

      assert.equal(fakeTime.pending, armed)
    })
  })

  describe('runAll', () => {
    it('runs timers until none is pending, those a callback arms among them, and stands at the last one\'s moment', () => {
      const ran: string[] = []

      fakeTime.install({ now: MOMENT })
      setTimeout(() => ran.push('far'), 1000)
      setTimeout(() => setTimeout(() => setTimeout(() => ran.push('armed'), 5000), 20), 10)
      fakeTime.runAll()

      assert.deepEqual(ran, ['far', 'armed'])
      assert.deepEqual(readings(), [5030, 5030])
      assert.equal(fakeTime.pending, 0)
    })

    it('throws where timers never stop arming timers', () => {
      const again = (): void => void setTimeout(again, 0)

      fakeTime.install({ now: MOMENT })
      again()

      assert.throws(() => fakeTime.runAll(), { message: 'Timers were still pending after fakeTime.runAll() ran 10000 of them.' })
    })

    it('ends at a callback\'s throw, every other timer still pending', () => {
      const ran: string[] = []

      fakeTime.install({ now: MOMENT })
      setTimeout(() => {
        throw new Error('The callback failed.')
      }, 10)
      setTimeout(() => ran.push('second'), 10)

      assert.throws(() => fakeTime.runAll(), { message: 'The callback failed.' })
      assert.deepEqual(ran, [])
      assert.equal(fakeTime.pending, 1)
    })
  })

  describe('install', () => {
    it('stands behind every global with no list given', () => {
      const before = descriptorsOf(GLOBALS)

      fakeTime.install()

      for (const [index, descriptor] of descriptorsOf(GLOBALS).entries()) {
        assert.notDeepEqual(descriptor, before[index])
      }
    })

    for (const name of GLOBALS) {
      it(`stands behind ${name} alone where the list names it alone, its clearer covered by its name`, () => {
        const others = GLOBALS.filter(other => other !== name)
        const before = {
          named: descriptorsOf([name]),
          others: descriptorsOf(others),
        }

        fakeTime.install({
          fake: [name],
          now: MOMENT,
        })

        assert.deepEqual(descriptorsOf(others), before.others)

        for (const [index, descriptor] of descriptorsOf([name]).entries()) {
          assert.notDeepEqual(descriptor, before.named[index])
        }
      })
    }

    it('starts the wall reading at the moment given, cut to a whole millisecond', () => {
      fakeTime.install({ now: MOMENT + 0.75 })

      assert.deepEqual(readings(), [0, 0])
    })

    it('starts the wall reading at the platform\'s with no moment given, and at the standing clock\'s where one stands with Date faked', () => {
      const before = Date.now()

      fakeTime.install()

      const started = Date.now()

      assert.ok((started >= before) && (started < before + HOUR))

      fakeTime.setWall(MOMENT)
      fakeTime.advance(20)
      fakeTime.install()

      assert.deepEqual(readings(), [20, 0])
    })

    it('uninstalls a standing clock first, dropping each timer pending on it', () => {
      const before = descriptorsOf(GLOBALS)
      let ran = 0

      fakeTime.install({ now: MOMENT })

      const dropped = setTimeout(() => ran++, 10)

      fakeTime.install({ now: MOMENT })
      dropped.refresh()

      assert.equal(fakeTime.pending, 0)

      fakeTime.advance(100)

      assert.equal(ran, 0)

      fakeTime.uninstall()

      assert.deepEqual(descriptorsOf(GLOBALS), before, 'the second clock put back the platform\'s functions and not the first clock\'s')
    })

    it('moves a paced clock with real time, holding no process open, until it is uninstalled', async () => {
      const held = holdingTimers()
      let ran = 0

      fakeTime.install({ now: MOMENT, paced: true })

      assert.equal(holdingTimers(), held)

      const fired = setTimeout(() => ran++, 1)

      await sleep(REAL_WAIT)

      const [wall, steady] = readings()

      assert.ok((wall > 0) && (wall % PACE === 0), 'the clock moved by whole beats')
      assert.deepEqual([steady, ran], [wall, 1])

      // A timer that fired is armed again on the clock it was made on, which a beat still running would bring to it.
      fakeTime.uninstall()
      fired.refresh()
      await sleep(REAL_WAIT)

      assert.equal(ran, 1)
    })

    it('moves a paced clock no further than the real time that passes', async () => {
      // The platform arms a timer from a reading cut to a whole millisecond, on a system clock that can itself lag by as much, which can bring a beat that much early.
      const early = 2

      // Each wait ends at the clock's first beat, or with the platform's own timer where no beat came. A busy machine can hold beats back, which hides a clock that
      // runs fast from a wait but breaks no bound of real time, and one beat on time in any of the waits shows such a clock.
      for (let waits = 0; waits < 5; waits++) {
        const started = platform.now()

        fakeTime.install({ now: MOMENT, paced: true })
        await Promise.race([
          new Promise<void>(resolve => setTimeout(resolve, 1)),
          sleep(REAL_WAIT),
        ])

        const [wall] = readings()
        const elapsed = platform.now() - started

        assert.ok(wall < elapsed + early, `the clock moved ${wall} ms in ${elapsed} ms`)
      }
    })

    it('leaves a clock that is not paced where it stands as real time passes', async () => {
      fakeTime.install({ now: MOMENT })
      await sleep(REAL_WAIT)

      assert.deepEqual(readings(), [0, 0])
    })

    it('moves an awaited advance its own whole span beside what a paced beat moves inside it', async () => {
      fakeTime.install({ now: MOMENT, paced: true })
      setTimeout(holdLoop, 10, 2 * PACE)
      await fakeTime.advanceAsync(100)

      const [wall] = readings()

      assert.ok(wall > 100, 'a beat ran inside the advance')
      assert.equal((wall - 100) % PACE, 0)
    })
  })

  describe('performance', () => {
    it('stands in for the global alone: its now is the clock\'s, and each other member the platform\'s', () => {
      const own = performance

      fakeTime.install({
        fake: ['performance'],
      })

      assert.equal(performance.now(), 0)

      fakeTime.advance(HOUR)

      assert.equal(performance.now(), HOUR)
      assert.equal(performance.timeOrigin, own.timeOrigin)
      assert.equal(performance.mark('a mark through the stand-in').name, 'a mark through the stand-in')
      assert.equal(own.getEntriesByName('a mark through the stand-in').length, 1)
      assert.equal(platformPerformance, own)
      assert.ok(platformPerformance.now() < HOUR)

      performance.clearMarks('a mark through the stand-in')

      assert.equal(own.getEntriesByName('a mark through the stand-in').length, 0)
    })
  })

  describe('what stays on the platform', () => {
    it('leaves microtasks, ticks, the promise timers, a stream\'s own timeout and AbortSignal.timeout real', async () => {
      const ran: string[] = []
      const own = { nextTick: process.nextTick, queueMicrotask, timeout: AbortSignal.timeout }

      fakeTime.install({ now: MOMENT })

      assert.deepEqual({ nextTick: process.nextTick, queueMicrotask, timeout: AbortSignal.timeout }, own)

      const socket = new Socket()

      socket.setTimeout(1, () => ran.push('stream'))
      AbortSignal.timeout(1).addEventListener('abort', () => ran.push('signal'))
      queueMicrotask(() => ran.push('microtask'))
      process.nextTick(() => ran.push('tick'))
      await sleep(REAL_WAIT)
      socket.destroy()

      assert.deepEqual(ran.sort(), [
        'microtask',
        'signal',
        'stream',
        'tick',
      ])
      assert.deepEqual(readings(), [0, 0])
      assert.equal(fakeTime.pending, 0)
    })
  })

  describe('uninstall', () => {
    it('puts each of the platform\'s functions back as it was and drops every pending timer', async () => {
      const before = descriptorsOf(GLOBALS)
      let ran = 0

      fakeTime.install({ now: MOMENT })
      setTimeout(() => ran++, 10)

      const moving = fakeTime.advanceAsync(100)

      fakeTime.uninstall()
      await moving

      assert.deepEqual(descriptorsOf(GLOBALS), before)
      assert.equal(ran, 0, 'an advance still under way finds nothing to run')
    })

    it('puts a global the list names twice back as it was', () => {
      const before = descriptorsOf(['setTimeout'])

      fakeTime.install({
        fake: ['setTimeout', 'setTimeout'],
        now: MOMENT,
      })
      fakeTime.uninstall()

      assert.deepEqual(descriptorsOf(['setTimeout']), before)
    })

    it('does nothing with no clock installed', () => {
      const before = descriptorsOf(GLOBALS)

      fakeTime.uninstall()

      assert.deepEqual(descriptorsOf(GLOBALS), before)
    })
  })

  describe('with no clock installed', () => {
    const refusal = { message: 'No clock is installed. Call fakeTime.install() first.' }

    it('answers whether one is installed without a throw', () => {
      assert.equal(fakeTime.installed, false)

      fakeTime.install()

      assert.equal(fakeTime.installed, true)

      fakeTime.uninstall()

      assert.equal(fakeTime.installed, false)
    })

    for (const [name, call] of Object.entries({
      advance: () => fakeTime.advance(1),
      pending: () => fakeTime.pending,
      runAll: () => fakeTime.runAll(),
      setWall: () => fakeTime.setWall(MOMENT),
    })) {
      it(`refuses ${name}`, () => {
        assert.throws(call, refusal)
      })
    }

    for (const [name, call] of Object.entries({
      advanceAsync: async () => await fakeTime.advanceAsync(1),
      advanceToNextAsync: async () => await fakeTime.advanceToNextAsync(),
    })) {
      it(`refuses ${name} by rejecting`, async () => {
        await assert.rejects(call, refusal)
      })
    }
  })
})
