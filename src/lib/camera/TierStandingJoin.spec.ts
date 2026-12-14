import type { Mock } from 'vitest'

import type { ScriptedTierDelegate } from '../../test-utils/cameraFixtures.js'
import type { SampleFixture } from '../../test-utils/mp4Fixtures.js'
import type { TierStream } from './StreamingOptions.js'
import type { TierLoss } from './TierStandingJoin.js'
import type { Tier, TierHolder } from './TierTable.js'

import { Buffer } from 'node:buffer'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { disposableFor, disposedOf, FIRST_VIDEO_SENSOR, pendingStart, scriptedTierDelegate, streamsOf, tierSetOf } from '../../test-utils/cameraFixtures.js'
import { pictureSample, TIER_STREAM_PARAMETER_SETS, tierPicture, tierStreamFragment, tierStreamInitialization } from '../../test-utils/mp4Fixtures.js'
import { detachedReporter } from '../../test-utils/reporterFixtures.js'
import { deferred, fakeTimeoutSignals, settle } from '../../test-utils/settle.js'
import { TierBuffer } from './buffer/CameraBuffer.js'
import { TierStandingJoin } from './TierStandingJoin.js'
import { TierHold, TierTable } from './TierTable.js'

// A table of the fixture's tiers with a scripted delegate, and its video tier 1, which every row's members join.
interface Rig {
  readonly delegate: ScriptedTierDelegate
  readonly table: TierTable
  readonly tier: Tier
}

// A standing join of a rig's tier, with each callback it was given as a mock: its join, which joins the table for real, and what it tells its owner.
interface Member {
  readonly failed: Mock<(wait: 'end' | 'start', error: unknown) => void>
  readonly join: Mock<(holder: TierHolder) => TierHold>
  readonly leave: Mock<() => void>
  readonly lost: Mock<(loss: TierLoss) => void>
  readonly returned: Mock<() => void>
  readonly standing: TierStandingJoin
}

// How the scripted delegate answers a start: refused at once, left pending, running, failed inside the start, or failed inside it after its stream
// hands over a keyframe.
type StartScript = 'fail' | 'keyframe and fail' | 'pend' | 'refuse' | 'run'

// Every standing join a row made, disposed after it, which means no ask of one row runs into the next.
const made: TierStandingJoin[] = []

function rigged(): Rig {
  const delegate = scriptedTierDelegate()
  const table = new TierTable(delegate, tierSetOf(FIRST_VIDEO_SENSOR), tier => new TierBuffer(tier), detachedReporter())

  return {
    delegate,
    table,
    tier: table.videoTiers.get(1)!,
  }
}

// A member of the rig's tier: a leading one joins with no consumer for a recording, as the keeper does, and a view's joins with a frame consumer of the
// picture, as a stream from away does.
function member(rig: Rig, kind: 'leading' | 'view', signal?: AbortSignal): Member {
  const { table, tier } = rig
  const join = vi.fn((holder: TierHolder): TierHold => (kind === 'leading')
    ? table.hold(tier, holder, 'recording')
    : table.joinFrames(tier, 'video', holder, {
        take: () => undefined,
      }))
  const failed = vi.fn<(wait: 'end' | 'start', error: unknown) => void>()
  const leave = vi.fn<() => void>()
  const lost = vi.fn<(loss: TierLoss) => void>()
  const returned = vi.fn<() => void>()
  const standing = new TierStandingJoin({
    asks: tier.asks,
    failed,
    join,
    leads: kind === 'leading',
    leave,
    lost,
    returned,
    signal,
  })

  made.push(standing)

  return {
    failed,
    join,
    leave,
    lost,
    returned,
    standing,
  }
}

// Scripts the delegate's starts in order, the last script standing for every later start, and answers the moment of each start from this call, on the
// faked clock. Each start registers a disposable bound to its stream, whose release a row reads as the demand's end.
function startsScripted(delegate: ScriptedTierDelegate, ...scripts: StartScript[]): number[] {
  const moments: number[] = []
  const from = performance.now()

  delegate.tierDemandStarted.mockImplementation(async (stream) => {
    const script = scripts[Math.min(moments.length, scripts.length - 1)]

    moments.push(performance.now() - from)
    stream.use(disposableFor(delegate, stream))

    if (script === 'refuse') {
      throw new Error('The camera is busy.')
    }

    if (script === 'keyframe and fail') {
      feed(stream, tierPicture({ keyframe: true }))
    }

    if (script === 'pend') {
      await deferred().promise
    } else if (script !== 'run') {
      stream.fail('The encoder stopped.')
    }
  })

  return moments
}

// Writes a stream's initialization segment and one picture.
function feed(stream: TierStream, picture: SampleFixture): void {
  stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
  stream.write(tierStreamFragment({
    picture: [picture],
  }))
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'performance'],
  })
  fakeTimeoutSignals()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  for (const standing of made.splice(0)) {
    standing[Symbol.dispose]()
  }

  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('tierStandingJoin', () => {
  describe('the tier\'s ask schedule', () => {
    it('asks for a tier whose start is refused at once at 0, 1, 3, 7, 15, 31, 61 and 91 seconds, the wait doubling to 30 seconds and staying', async () => {
      const rig = rigged()
      const starts = startsScripted(rig.delegate, 'refuse')

      member(rig, 'view').standing.start()
      await vi.advanceTimersByTimeAsync(91000)

      expect(starts).toEqual([
        0,
        1000,
        3000,
        7000,
        15000,
        31000,
        61000,
        91000,
      ])
    })

    it('asks once a round for two members refused at once, at 0, 1, 3 and 7 seconds, each joined once a round', async () => {
      const rig = rigged()
      const starts = startsScripted(rig.delegate, 'refuse')
      const first = member(rig, 'view')
      const second = member(rig, 'view')

      first.standing.start()
      second.standing.start()
      await vi.advanceTimersByTimeAsync(8000)

      expect([starts, first.join.mock.calls.length, second.join.mock.calls.length]).toEqual([
        [0, 1000, 3000, 7000],
        4,
        4,
      ])
    })

    it.each([
      {
        next: 8000,
        picture: tierPicture({ keyframe: true }),
        taken: 'a keyframe the demand takes',
      },
      {
        next: 15000,
        picture: pictureSample(Buffer.alloc(3, 0xA5), true),
        taken: 'no keyframe the format check refuses',
      },
    ])('starts the wait over at $taken', async ({ next, picture }) => {
      const rig = rigged()
      const starts = startsScripted(rig.delegate, 'refuse', 'refuse', 'refuse', 'run', 'pend')

      member(rig, 'view').standing.start()
      await vi.advanceTimersByTimeAsync(7000)

      const stream = streamsOf(rig.delegate).at(-1)!

      feed(stream, picture)
      stream.fail('The encoder stopped.')
      await vi.advanceTimersByTimeAsync(9000)

      expect(starts).toEqual([0, 1000, 3000, 7000, next])
    })

    it('starts the wait over at a keyframe written inside a start that then fails inside it', async () => {
      const rig = rigged()
      const starts = startsScripted(rig.delegate, 'refuse', 'refuse', 'refuse', 'keyframe and fail', 'pend')

      member(rig, 'view').standing.start()
      await vi.advanceTimersByTimeAsync(16000)

      expect(starts).toEqual([0, 1000, 3000, 7000, 8000])
    })

    it('runs the round for a member\'s first join on a free tier under an armed ask, the waiting member joined first and the new one beside it, one '
      + 'start in that turn and none at the old ask\'s moment', async () => {
      const rig = rigged()
      const starts = startsScripted(rig.delegate, 'refuse', 'pend')
      const waiting = member(rig, 'view')
      const fresh = member(rig, 'view')

      waiting.standing.start()
      await vi.advanceTimersByTimeAsync(500)
      fresh.standing.start()

      const inTurn = [
        waiting.join.mock.calls.length,
        fresh.join.mock.calls.length,
        [...starts],
        waiting.join.mock.invocationCallOrder[1] < fresh.join.mock.invocationCallOrder[0],
        rig.tier.asks.armed,
      ]

      await vi.advanceTimersByTimeAsync(1000)

      expect([inTurn, starts]).toEqual([
        [
          2,
          1,
          [0, 500],
          true,
          false,
        ],
        [0, 500],
      ])
    })

    it('loses each member of a round whose start the plugin fails inside it once, one loss told each, and arms one ask at the doubled wait', async () => {
      const rig = rigged()
      const starts = startsScripted(rig.delegate, 'refuse', 'fail', 'pend')
      const waiting = member(rig, 'view')
      const fresh = member(rig, 'view')

      waiting.standing.start()
      await vi.advanceTimersByTimeAsync(500)
      fresh.standing.start()

      const inTurn = [
        waiting.lost.mock.calls,
        fresh.lost.mock.calls,
        rig.tier.asks.armed,
        waiting.standing.asking,
        fresh.standing.asking,
      ]

      await vi.advanceTimersByTimeAsync(2000)

      expect([
        inTurn,
        starts,
        waiting.join.mock.calls.length,
        fresh.join.mock.calls.length,
      ]).toEqual([
        [
          [
            ['refused'],
            ['failed'],
          ],
          [
            ['failed-at-join'],
          ],
          true,
          true,
          true,
        ],
        [0, 500, 2500],
        3,
        2,
      ])
    })

    it('joins a member whose first join meets a failed demand as any join does, running no round under the armed ask', async () => {
      const rig = rigged()

      startsScripted(rig.delegate, 'refuse', 'run')

      const waiting = member(rig, 'view')

      waiting.standing.start()
      await vi.advanceTimersByTimeAsync(0)

      const other = rig.table.hold(rig.tier, {
        tierFailed: vi.fn<() => void>(),
      }, 'keepRunning')

      await vi.advanceTimersByTimeAsync(0)
      streamsOf(rig.delegate)[1].fail('The encoder stopped.')

      const joining = member(rig, 'view')

      joining.standing.start()

      expect([
        waiting.join.mock.calls.length,
        joining.join.mock.calls.length,
        streamsOf(rig.delegate).length,
        joining.lost.mock.calls,
        joining.leave.mock.calls.length,
        rig.tier.asks.armed,
      ]).toEqual([1, 1, 2, [], 1, true])

      other.release()
    })

    it('raises the demand at a first join with no ask armed, in the start\'s turn, the demand stating the join\'s reason', () => {
      const rig = rigged()
      const leading = member(rig, 'leading')

      leading.standing.start()

      const [stream] = streamsOf(rig.delegate)

      expect([
        leading.join.mock.calls.length,
        streamsOf(rig.delegate).length,
        stream.reason,
        leading.standing.hold !== undefined,
        leading.standing.asking,
      ])
        .toEqual([1, 1, 'recording', true, false])
    })

    it('runs an armed ask\'s round at once at an immediate ask, its wait started over, and none at the old ask\'s moment', async () => {
      const rig = rigged()
      const starts = startsScripted(rig.delegate, 'refuse')

      member(rig, 'view').standing.start()
      await vi.advanceTimersByTimeAsync(1500)
      rig.tier.asks.askNow()
      await vi.advanceTimersByTimeAsync(1500)

      expect(starts).toEqual([0, 1000, 1500, 2500])
    })

    it('starts the wait over at an immediate ask with no ask armed, joining nothing', async () => {
      const rig = rigged()
      const starts = startsScripted(rig.delegate, 'refuse', 'refuse', 'run', 'pend')
      const view = member(rig, 'view')

      view.standing.start()
      await vi.advanceTimersByTimeAsync(3000)
      rig.tier.asks.askNow()

      const joins = view.join.mock.calls.length

      streamsOf(rig.delegate).at(-1)!.fail('The encoder stopped.')
      await vi.advanceTimersByTimeAsync(4000)

      expect([joins, starts]).toEqual([
        3,
        [0, 1000, 3000, 4000],
      ])
    })

    it('keeps the wait through a view that ends and another that opens within the longest wait, as a hub\'s restart of a view does: the new view asked for '
      + 'at once and then at the 30 seconds the doubling stood at', async () => {
      const rig = rigged()
      const starts = startsScripted(rig.delegate, 'refuse')
      const first = member(rig, 'view')

      first.standing.start()
      await vi.advanceTimersByTimeAsync(36000)
      first.standing[Symbol.dispose]()
      await vi.advanceTimersByTimeAsync(400)
      member(rig, 'view').standing.start()
      await vi.advanceTimersByTimeAsync(60000)

      expect(starts).toEqual([
        0,
        1000,
        3000,
        7000,
        15000,
        31000,
        36400,
        66400,
        96400,
      ])
    })

    it.each([
      {
        free: 29999,
        next: 30000,
        stood: 'a millisecond short of the longest wait and keeps its wait',
      },
      {
        free: 30000,
        next: 1000,
        stood: 'the longest wait and starts its wait over',
      },
    ])('asks for a tier that stood with no member $stood', async ({ free, next }) => {
      const rig = rigged()
      const starts = startsScripted(rig.delegate, 'refuse')
      const first = member(rig, 'view')

      first.standing.start()
      await vi.advanceTimersByTimeAsync(31000)
      first.standing[Symbol.dispose]()
      await vi.advanceTimersByTimeAsync(free)
      member(rig, 'view').standing.start()
      await vi.advanceTimersByTimeAsync(next)

      expect(starts.slice(6)).toEqual([31000 + free, 31000 + free + next])
    })

    it('keeps the wait for a member that enters beside another, however long before the tier stood with no member', async () => {
      const rig = rigged()
      const starts = startsScripted(rig.delegate, 'refuse')
      const first = member(rig, 'view')

      // The tier stands with no member for a moment at the start, the first member ending in the turn of its join, and the second holds it from then on,
      // joined to the start the first raised.
      first.standing.start()
      first.standing[Symbol.dispose]()
      member(rig, 'view').standing.start()
      await vi.advanceTimersByTimeAsync(45000)

      // A third member enters beside the second 45 seconds on: its join runs the armed round at once, and the next ask waits the 30 seconds the doubling
      // stands at.
      member(rig, 'view').standing.start()
      await vi.advanceTimersByTimeAsync(30000)

      expect(starts).toEqual([
        0,
        1000,
        3000,
        7000,
        15000,
        31000,
        45000,
        75000,
      ])
    })

    it('leaves the others\' ask armed at one member\'s end, clears it at the last waiting member\'s and keeps the wait at the last member\'s', async () => {
      const rig = rigged()

      pendingStart(rig.delegate)

      const other = rig.table.hold(rig.tier, {
        tierFailed: vi.fn<() => void>(),
      }, 'keepRunning')

      // One member's end leaves the others' ask armed: the other waiting member joins at its moment.
      const first = member(rig, 'view')
      const second = member(rig, 'view')

      first.standing.start()
      second.standing.start()
      first.standing.lose()
      second.standing.lose()
      first.standing[Symbol.dispose]()

      const othersAsk = rig.tier.asks.armed

      await vi.advanceTimersByTimeAsync(1000)

      const joined = [first.join.mock.calls.length, second.join.mock.calls.length]

      // The last waiting member's end clears the ask while a member stands, and leaves the wait doubled.
      const holding = member(rig, 'view')

      holding.standing.start()
      second.standing.lose()
      second.standing[Symbol.dispose]()

      const cleared = rig.tier.asks.armed

      holding.standing.lose()
      await vi.advanceTimersByTimeAsync(3999)

      const beforeDoubled = holding.join.mock.calls.length

      await vi.advanceTimersByTimeAsync(1)

      const atDoubled = holding.join.mock.calls.length

      // The last member's end keeps the wait: a member that enters at once and loses the tier is asked for after the wait doubled again.
      holding.standing[Symbol.dispose]()

      const next = member(rig, 'view')

      next.standing.start()
      next.standing.lose()
      await vi.advanceTimersByTimeAsync(7999)

      const beforeKept = next.join.mock.calls.length

      await vi.advanceTimersByTimeAsync(1)

      expect([
        othersAsk,
        joined,
        cleared,
        beforeDoubled,
        atDoubled,
        beforeKept,
        next.join.mock.calls.length,
      ]).toEqual([
        true,
        [1, 2],
        false,
        1,
        2,
        1,
        2,
      ])

      other.release()
    })

    it('joins each waiting member a round reads once, passing over a member plugin code ended inside the round\'s start and joining once a member '
      + 'it made there', async () => {
      const rig = rigged()
      const first = member(rig, 'view')
      const later = member(rig, 'view')
      const fresh: Member[] = []

      rig.delegate.tierDemandStarted.mockImplementationOnce(async () => {
        throw new Error('The camera is busy.')
      })
      rig.delegate.tierDemandStarted.mockImplementationOnce(async () => {
        later.standing[Symbol.dispose]()
        fresh.push(member(rig, 'view'))
        fresh[0].standing.start()
      })
      first.standing.start()
      later.standing.start()
      await vi.advanceTimersByTimeAsync(1000)

      expect([
        first.join.mock.calls.length,
        later.join.mock.calls.length,
        fresh[0].join.mock.calls.length,
        streamsOf(rig.delegate).length,
      ])
        .toEqual([2, 1, 1, 2])
    })

    it('arms an ask whose timer keeps no process alive', async () => {
      vi.useRealTimers()
      vi.mocked(AbortSignal.timeout).mockRestore()

      const timeouts = vi.spyOn(globalThis, 'setTimeout')
      const rig = rigged()

      rig.delegate.tierDemandStarted.mockRejectedValueOnce(new Error('The camera is busy.'))
      member(rig, 'view').standing.start()
      await settle()

      const ask = timeouts.mock.results[timeouts.mock.calls.findIndex(([, delay]) => delay === 1000)].value as ReturnType<typeof setTimeout>

      expect([
        rig.tier.asks.armed,
        ask.hasRef(),
      ]).toEqual([true, false])
    })
  })

  describe('a reason', () => {
    it('joins a leading member first at the timer\'s round though it entered after a view, the round\'s demand stating its reason', async () => {
      const rig = rigged()

      startsScripted(rig.delegate, 'refuse', 'pend')

      const view = member(rig, 'view')
      const leading = member(rig, 'leading')

      view.standing.start()
      leading.standing.start()
      await vi.advanceTimersByTimeAsync(1000)

      const [first, second] = streamsOf(rig.delegate)

      expect([first.reason, second.reason, leading.join.mock.invocationCallOrder[1] < view.join.mock.invocationCallOrder[1]])
        .toEqual(['view', 'recording', true])
    })

    it('joins a leading member first at an immediate ask though it entered after a view, the round\'s demand stating its reason', async () => {
      const rig = rigged()

      startsScripted(rig.delegate, 'refuse', 'pend')

      const view = member(rig, 'view')
      const leading = member(rig, 'leading')

      view.standing.start()
      leading.standing.start()
      await vi.advanceTimersByTimeAsync(500)
      rig.tier.asks.askNow()

      const [first, second] = streamsOf(rig.delegate)

      expect([first.reason, second.reason, leading.join.mock.invocationCallOrder[1] < view.join.mock.invocationCallOrder[1]])
        .toEqual(['view', 'recording', true])
    })

    it('raises a round\'s demand for the first view that entered where no leading member waits, its reason the view\'s', async () => {
      const rig = rigged()

      startsScripted(rig.delegate, 'refuse', 'pend')

      const first = member(rig, 'view')
      const second = member(rig, 'view')
      const leading = member(rig, 'leading')

      first.standing.start()
      second.standing.start()
      leading.standing.start()
      await vi.advanceTimersByTimeAsync(0)
      leading.standing[Symbol.dispose]()
      await vi.advanceTimersByTimeAsync(1000)

      expect([streamsOf(rig.delegate)[1].reason, first.join.mock.invocationCallOrder[1] < second.join.mock.invocationCallOrder[1], leading.join.mock.calls.length])
        .toEqual(['view', true, 1])
    })
  })

  describe('a join', () => {
    it('releases a lost hold in a later turn than its stream\'s failure, the demand\'s cleanups running before the next start', async () => {
      const rig = rigged()

      startsScripted(rig.delegate, 'run', 'pend')

      const view = member(rig, 'view')

      view.standing.start()
      await vi.advanceTimersByTimeAsync(0)

      const [stream] = streamsOf(rig.delegate)

      stream.fail('The encoder stopped.')

      const inTurn = [
        disposedOf(rig.delegate, stream),
        stream.statistics().consumers,
        view.standing.hold,
      ]

      await vi.advanceTimersByTimeAsync(0)

      const later = [
        disposedOf(rig.delegate, stream),
        stream.statistics().consumers,
      ]

      await vi.advanceTimersByTimeAsync(1000)

      const end = rig.delegate.disposals.get(stream)!.mock.invocationCallOrder[0]

      expect([
        inTurn,
        later,
        end < rig.delegate.tierDemandStarted.mock.invocationCallOrder[1],
        streamsOf(rig.delegate).length,
        view.lost.mock.calls,
      ])
        .toEqual([
          [0, 1, undefined],
          [1, 0],
          true,
          2,
          [
            ['failed'],
          ],
        ])
    })

    it('waits out a failed demand another holder keeps, its hold released at once, nothing told and a loss its owner makes meanwhile none, and joins '
      + 'again once that demand has left, doubling no wait', async () => {
      const rig = rigged()
      const other = rig.table.hold(rig.tier, {
        tierFailed: vi.fn<() => void>(),
      }, 'keepRunning')

      await vi.advanceTimersByTimeAsync(0)

      const [failed] = streamsOf(rig.delegate)

      failed.fail('The encoder stopped.')

      const view = member(rig, 'view')

      view.standing.start()
      view.standing.lose()

      const waiting = [
        view.join.mock.calls.length,
        view.leave.mock.calls.length,
        view.standing.hold,
        failed.statistics().consumers,
        rig.tier.asks.armed,
      ]
      const starts = startsScripted(rig.delegate, 'refuse', 'pend')

      other.release()
      await vi.advanceTimersByTimeAsync(0)

      const joined = [
        view.join.mock.calls.length,
        [...starts],
      ]

      await vi.advanceTimersByTimeAsync(1000)

      expect([
        waiting,
        joined,
        starts,
        view.lost.mock.calls,
      ]).toEqual([
        [1, 1, undefined, 1, false],
        [
          2,
          [0],
        ],
        [0, 1000],
        [
          ['refused'],
        ],
      ])
    })

    it.each([
      {
        end: 'its signal',
        ends: (controller: AbortController): void => controller.abort(),
      },
      {
        end: 'its disposal',
        ends: (_controller: AbortController, standing: TierStandingJoin): void => standing[Symbol.dispose](),
      },
    ])('joins nothing at the end of a failed demand it waited out once its owner\'s end began through $end', async ({ ends }) => {
      const rig = rigged()
      const other = rig.table.hold(rig.tier, {
        tierFailed: vi.fn<() => void>(),
      }, 'keepRunning')

      await vi.advanceTimersByTimeAsync(0)
      streamsOf(rig.delegate)[0].fail('The encoder stopped.')

      const controller = new AbortController()
      const view = member(rig, 'view', controller.signal)

      view.standing.start()
      ends(controller, view.standing)
      other.release()
      await vi.advanceTimersByTimeAsync(5000)

      expect([view.join.mock.calls.length, streamsOf(rig.delegate).length, view.leave.mock.calls.length]).toEqual([1, 1, 1])
    })

    it('handles a stream failed inside its own start once the join returns, after the plugin\'s code that followed the failure, its hold released then '
      + 'and its ask armed', () => {
      const rig = rigged()
      const view = member(rig, 'view')
      const inStart: number[] = []

      rig.delegate.tierDemandStarted.mockImplementationOnce(async (stream) => {
        stream.fail('The encoder stopped.')
        inStart.push(view.lost.mock.calls.length, view.leave.mock.calls.length)
      })
      view.standing.start()

      const [stream] = streamsOf(rig.delegate)

      expect([
        inStart,
        view.lost.mock.calls,
        view.leave.mock.calls.length,
        stream.statistics().consumers,
        view.standing.asking,
      ])
        .toEqual([
          [0, 0],
          [
            ['failed'],
          ],
          1,
          0,
          true,
        ])
    })

    it('handles a loss its owner makes during the join once the join returns, as thrown, and none where no join stands', () => {
      const rig = rigged()
      const view = member(rig, 'view')
      const inStart: number[] = []

      rig.delegate.tierDemandStarted.mockImplementationOnce(async () => {
        view.standing.lose()
        inStart.push(view.lost.mock.calls.length)
      })
      view.standing.start()

      const [stream] = streamsOf(rig.delegate)
      const consumers = stream.statistics().consumers

      view.standing.lose()

      expect([
        inStart,
        view.lost.mock.calls,
        consumers,
        view.standing.asking,
      ]).toEqual([
        [0],
        [
          ['thrown'],
        ],
        0,
        true,
      ])
    })

    it('tells each loss with its kind, and the return of the first join after a loss that reads its tier started', async () => {
      const rig = rigged()

      startsScripted(rig.delegate, 'refuse', 'pend', 'run', 'run', 'pend')

      const view = member(rig, 'view')

      // Refused at once, and then cut at the start's bound of 30 seconds from 1 second.
      view.standing.start()
      await vi.advanceTimersByTimeAsync(31000)

      // Started at 33 seconds, a return, and then lost by its owner's own reading.
      await vi.advanceTimersByTimeAsync(2000)

      const afterCut = view.returned.mock.calls.length

      view.standing.lose()

      // Started at 37 seconds, a return, and then its stream failed.
      await vi.advanceTimersByTimeAsync(4000)
      streamsOf(rig.delegate).at(-1)!.fail('The encoder stopped.')

      // A failed demand no other holder keeps, its start pending, which the round at 45 seconds joins.
      await vi.advanceTimersByTimeAsync(7000)

      const other = rig.table.hold(rig.tier, {
        tierFailed: vi.fn<() => void>(),
      }, 'keepRunning')

      streamsOf(rig.delegate).at(-1)!.fail('The encoder stopped.')
      other.release()
      await vi.advanceTimersByTimeAsync(1000)

      expect([afterCut, view.returned.mock.calls.length, view.lost.mock.calls]).toEqual([
        1,
        2,
        [
          ['refused'],
          ['cut'],
          ['thrown'],
          ['failed'],
          ['failed-at-join'],
        ],
      ])
    })

    it('tells no return for a first join that reads its tier started', async () => {
      const rig = rigged()
      const view = member(rig, 'view')

      view.standing.start()
      await vi.advanceTimersByTimeAsync(0)

      expect([view.standing.hold !== undefined, view.returned.mock.calls.length]).toEqual([true, 0])
    })

    it('hands a wait of its own that throws to its owner and nothing more, on a pending start and on a failed demand\'s end', async () => {
      const rig = rigged()
      const onStart = new Error('The wait on the start failed.')
      const onEnd = new Error('The wait on the end failed.')
      const pending = pendingStart(rig.delegate)

      vi.spyOn(TierHold.prototype, 'answer').mockImplementationOnce(() => {
        throw onStart
      })

      const starting = member(rig, 'view')

      starting.standing.start()
      await vi.advanceTimersByTimeAsync(0)
      starting.standing[Symbol.dispose]()
      pending.resolve()
      await vi.advanceTimersByTimeAsync(0)

      const other = rig.table.hold(rig.tier, {
        tierFailed: vi.fn<() => void>(),
      }, 'keepRunning')

      await vi.advanceTimersByTimeAsync(0)
      streamsOf(rig.delegate).at(-1)!.fail('The encoder stopped.')
      vi.spyOn(TierHold.prototype, 'ended').mockImplementationOnce(() => {
        throw onEnd
      })

      const ending = member(rig, 'view')

      ending.standing.start()
      await vi.advanceTimersByTimeAsync(5000)
      other.release()

      expect([
        starting.failed.mock.calls,
        starting.lost.mock.calls,
        ending.failed.mock.calls,
        ending.lost.mock.calls,
        rig.tier.asks.armed,
      ]).toEqual([
        [
          ['start', onStart],
        ],
        [],
        [
          ['end', onEnd],
        ],
        [],
        false,
      ])
    })
  })

  describe('an owner\'s end', () => {
    it('leaves the schedule as its owner\'s signal aborts with its ask armed, no start at the ask\'s moment', async () => {
      const rig = rigged()
      const starts = startsScripted(rig.delegate, 'refuse')
      const controller = new AbortController()
      const view = member(rig, 'view', controller.signal)

      view.standing.start()
      await vi.advanceTimersByTimeAsync(0)

      const armed = rig.tier.asks.armed

      controller.abort()
      await vi.advanceTimersByTimeAsync(5000)

      expect([
        armed,
        rig.tier.asks.armed,
        starts,
        view.join.mock.calls.length,
      ]).toEqual([
        true,
        false,
        [0],
        1,
      ])
    })

    it('ends the wait on a pending start as its owner\'s signal aborts, telling no loss of that start\'s refusal and asking nothing, its hold standing '
      + 'until the disposal', async () => {
      const rig = rigged()
      const pending = pendingStart(rig.delegate)
      const controller = new AbortController()
      const view = member(rig, 'view', controller.signal)

      view.standing.start()
      controller.abort()
      pending.reject(new Error('The camera is busy.'))
      await vi.advanceTimersByTimeAsync(5000)

      const [stream] = streamsOf(rig.delegate)
      const standing = [
        view.lost.mock.calls,
        streamsOf(rig.delegate).length,
        view.standing.hold !== undefined,
        rig.tier.asks.armed,
      ]

      view.standing[Symbol.dispose]()

      expect([standing, view.standing.hold, stream.statistics().consumers]).toEqual([
        [[], 1, true, false],
        undefined,
        0,
      ])
    })

    it('joins nothing at a start after its owner\'s signal aborted', () => {
      const rig = rigged()
      const controller = new AbortController()
      const view = member(rig, 'view', controller.signal)

      controller.abort()
      view.standing.start()

      expect([view.join.mock.calls.length, streamsOf(rig.delegate).length, rig.tier.asks.armed]).toEqual([0, 0, false])
    })

    it('releases its standing hold at once at its disposal and leaves once, a second disposal doing nothing', async () => {
      const rig = rigged()
      const view = member(rig, 'view')

      view.standing.start()
      await vi.advanceTimersByTimeAsync(0)

      const [stream] = streamsOf(rig.delegate)

      view.standing[Symbol.dispose]()

      const consumers = stream.statistics().consumers

      view.standing[Symbol.dispose]()

      expect([
        consumers,
        view.leave.mock.calls.length,
        view.lost.mock.calls,
        view.standing.hold,
        rig.tier.asks.armed,
      ]).toEqual([0, 1, [], undefined, false])
    })

    it('releases as the join returns the hold of a join whose plugin code disposed it, telling no loss and asking nothing', () => {
      const rig = rigged()
      const view = member(rig, 'view')

      rig.delegate.tierDemandStarted.mockImplementationOnce(async () => {
        view.standing[Symbol.dispose]()
      })
      view.standing.start()

      const [stream] = streamsOf(rig.delegate)

      expect([
        stream.statistics().consumers,
        view.leave.mock.calls.length,
        view.lost.mock.calls,
        rig.tier.asks.armed,
      ]).toEqual([0, 1, [], false])
    })

    it('asks for nothing after a loss when its owner\'s end begins as the owner hears of that loss', async () => {
      const rig = rigged()
      const starts = startsScripted(rig.delegate, 'run')
      const view = member(rig, 'view')

      view.lost.mockImplementation(() => view.standing[Symbol.dispose]())
      view.standing.start()
      await vi.advanceTimersByTimeAsync(0)
      streamsOf(rig.delegate)[0].fail('The encoder stopped.')

      const armed = rig.tier.asks.armed

      await vi.advanceTimersByTimeAsync(5000)

      expect([
        armed,
        starts,
        view.join.mock.calls.length,
        view.lost.mock.calls,
      ]).toEqual([
        false,
        [0],
        1,
        [
          ['failed'],
        ],
      ])
    })
  })
})
