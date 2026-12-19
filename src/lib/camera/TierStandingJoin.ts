import type { DebugWriter } from './diagnostics/CameraReporter.js'
import type { StreamTierMedium } from './StreamingOptions.js'
import type { Tier, TierHold, TierHolder } from './TierTable.js'

import { onAbort } from '../util/onAbort.js'
import { settleWithin } from './session/settleWithin.js'

// The waits of a tier's asks: the first, which a keyframe picture the tier's demand takes, a recording's open and a member's entry to a tier that has stood
// with no member for the longest wait each set the wait back to, and the longest, which the doubling stops at.
const FIRST_WAIT = 1000
const LONGEST_WAIT = 30 * 1000

/**
 * How a standing join lost its tier, which its owner tells of: `failed`, the tier's stream failed while the join stood, a silence among the failures;
 * `failed-at-join`, the join met a failed demand no other holder keeps; `refused`, the start the join waited on was refused or withdrawn; `cut`, the start's
 * own bound withdrew it; and `thrown`, the owner's own reading of the tier threw.
 */
export type TierLoss = 'cut' | 'failed' | 'failed-at-join' | 'refused' | 'thrown'

// One member of a tier's schedule, a standing join's: whether it leads a round, whether it waits on the tier's ask, and its join.
interface AskMember {
  readonly join: () => void
  readonly leads: boolean
  waiting: boolean
}

/**
 * A tier's one schedule of asks for its stream, which the tier makes for its life and every holder that waits on the tier shares: the tier keeper and each
 * stream of a view are its members, each through a standing join, from the join's start to its owner's end, in the order they entered. A loss marks its
 * member waiting and arms the schedule's one ask where none is armed, at the wait, which then doubles up to the longest: the wait doubles once a round,
 * whichever members lost. The ask's round joins every waiting member in one turn, the leading member first where it waits, the tier keeper's, and then the
 * others in the order they entered, read from a copy of the members, each checked as still waiting at its turn and joined once: the first raises the tier's
 * demand and the rest join it while its start pends, which means the plugin is asked for the tier once a round however many members wait, and the demand
 * states the reason of the first member the round joins. A member lost inside a round waits on the ask that round's losses arm, and no join inside a round
 * runs a round.
 *
 * A join made outside a round, a member's first or one after a failed demand left the tier, reads the tier's demand and the ask before it joins: on a free
 * tier under an armed ask its member is marked waiting and the round runs at once, joining it in its place by the round's order, and in every other case it
 * joins as any join does and runs no round. The wait starts over at each keyframe picture the tier's demand takes, at each recording's open and as a
 * member enters a tier that has stood with no member for the longest wait. A tier taken up again sooner keeps its wait, which is what holds the doubling
 * through a hub's own restart of a view, the end of one session and the join of the next within the second: a tier that keeps failing is asked for at each
 * new view's join and at the wait the doubling stands at. A member leaves in the turn of its owner's end: once no member waits the ask's timer is cleared,
 * and it keeps no process alive while it is armed.
 */
export class TierAskSchedule {
  private readonly tier: Pick<Tier, 'demand'>
  private readonly members: AskMember[] = []
  private wait = FIRST_WAIT
  // The moment the tier's last member left, which the next member's entry reads.
  private freeSince?: number
  // The armed ask.
  private timer?: ReturnType<typeof setTimeout>

  /**
   * Makes a tier's schedule, with no member and the first wait.
   * @param tier - The tier, whose demand a join outside a round reads.
   */
  constructor(tier: Pick<Tier, 'demand'>) {
    this.tier = tier
  }

  /**
   * Whether an ask is armed.
   */
  get armed(): boolean {
    return this.timer !== undefined
  }

  /**
   * Asks for the tier at once, as a recording's open does, which must not wait on a retry the hub's own wait outlasts: the wait starts over, and an armed
   * ask's round runs in this turn, its timer cleared. With no ask armed nothing else changes.
   */
  askNow(): void {
    this.startOver()

    if (this.timer !== undefined) {
      this.round()
    }
  }

  /**
   * Sets the wait back to the first, as a keyframe picture the tier's demand takes does.
   */
  startOver(): void {
    this.wait = FIRST_WAIT
  }

  /**
   * Adds a standing join's member, not waiting, behind those that entered before it. The first member of a tier that has stood with no member for the
   * longest wait starts the wait over, and one that enters sooner, or beside another, leaves the wait as it stands.
   * @param member - The member.
   */
  enter(member: AskMember): void {
    if ((this.members.length === 0) && (this.freeSince !== undefined) && ((performance.now() - this.freeSince) >= LONGEST_WAIT)) {
      this.wait = FIRST_WAIT
    }

    this.members.push(member)
  }

  /**
   * Joins a member outside a round: on a free tier under an armed ask the member is marked waiting and the round runs, and otherwise the member joins.
   * @param member - The member.
   */
  join(member: AskMember): void {
    if ((this.tier.demand === undefined) && (this.timer !== undefined)) {
      member.waiting = true
      this.round()

      return
    }

    member.join()
  }

  /**
   * Marks a member that lost its tier waiting, and arms the ask at the wait where none is armed, the next wait twice this one up to the longest.
   * @param member - The member.
   */
  lost(member: AskMember): void {
    member.waiting = true

    if (this.timer !== undefined) {
      return
    }

    const { wait } = this

    this.wait = Math.min(wait * 2, LONGEST_WAIT)
    this.timer = setTimeout(() => this.round(), wait).unref()
  }

  /**
   * Takes a member off the schedule in the turn of its owner's end, and does nothing for one not on it: once no member waits the ask's timer is cleared, and
   * once no member is left the moment is kept for the next member's entry, the wait standing as it is.
   * @param member - The member.
   */
  leave(member: AskMember): void {
    const index = this.members.indexOf(member)

    if (index === -1) {
      return
    }

    this.members.splice(index, 1)
    member.waiting = false

    if (this.members.length === 0) {
      this.freeSince = performance.now()
    }

    if (!this.members.some(({ waiting }) => waiting)) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  /* The ask's round, its timer cleared: every waiting member joins in this one turn, the leading member first and then the others in the order they
   * entered. The order is read from a copy, which means a member plugin code ends or makes inside a join is neither joined for nor skipped by the walk, and
   * a member is joined only while it still waits at its turn: one that left has stopped waiting, and one joined already that lost again waits on the ask its
   * loss armed. No join inside a round runs a round, and nothing here needs to hold it: plugin code runs inside a round only within the start of a demand
   * a join raised, where a join a new member makes meets that demand and runs none, and an immediate ask comes from a recording's open, which no plugin
   * call makes.
   */
  private round(): void {
    clearTimeout(this.timer)
    this.timer = undefined

    const order = [
      ...this.members.filter(({ leads }) => leads),
      ...this.members.filter(({ leads }) => !leads),
    ]

    for (const member of order) {
      if (member.waiting) {
        member.waiting = false
        member.join()
      }
    }
  }
}

/**
 * What a standing join is made from: its tier's schedule, the owner's join of the tier, and what the owner hears of the join's life.
 */
export interface TierStandingJoinOptions {
  /**
   * The schedule of the tier the join holds, the tier's own, whose member the join is from its start to its owner's end.
   */
  readonly asks: TierAskSchedule
  /**
   * Hears a wait of the join's own that threw, on its tier's pending start or on the end of a failed demand another holder keeps, given which wait and the
   * thrown value.
   */
  readonly failed: (wait: 'end' | 'start', error: unknown) => void
  /**
   * Joins the tier with the holder given, a holder of its own for each join, and answers the join's hold. Plugin code runs inside it for a join that raises
   * the tier's demand.
   */
  readonly join: (holder: TierHolder) => TierHold
  /**
   * Whether the join leads its schedule's rounds, joined first where it waits, which the tier keeper's join does: the demand a round raises states its reason.
   */
  readonly leads?: boolean
  /**
   * Hears a join stop standing, once for each join: at its loss, as it waits out a failed demand another holder keeps, and at the owner's end.
   */
  readonly leave?: () => void
  /**
   * Hears each loss of the tier, with its kind, once the join has left and before the schedule is asked.
   */
  readonly lost?: (loss: TierLoss) => void
  /**
   * Hears the first join after a loss that reads its tier started.
   */
  readonly returned?: () => void
  /**
   * The owner's signal, whose abort begins the owner's end.
   */
  readonly signal?: AbortSignal
}

/* One join's holder, a holder of its own for each join a standing join makes: the hold the join answered, whether the join is still being made, a loss told
 * while it was, whether the join has left, and the signal the join's waits read, which aborts once the holder is dropped, at its loss or at the owner's end.
 * Its route goes to the standing join, which reads whether the holder still counts.
 */
class JoinHolder implements TierHolder {
  hold?: TierHold
  joining = true
  left = false
  loss?: TierLoss
  private readonly controller = new AbortController()
  private readonly route: (holder: JoinHolder) => void

  constructor(route: (holder: JoinHolder) => void) {
    this.route = route
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  get dropped(): boolean {
    return this.controller.signal.aborted
  }

  tierFailed(): void {
    this.route(this)
  }

  drop(): void {
    this.controller.abort()
  }
}

/**
 * One holder's standing join of a tier: it joins the tier and keeps joining it, through the tier's {@link TierAskSchedule}, from its start to its owner's
 * end, which the owner's signal or the join's disposal begins. Each join hands the owner's join a holder of its own, whose route loses that join once and is
 * ignored once the join is lost, dropped or the owner's end has begun.
 *
 * A join whose hold reads started stands, and a pending start is waited on within the holder's signal alone, its answer read once: started stands, and
 * `cut` and `refused` each lose the join as such. A join that finds its tier's demand failed while another holder keeps it leaves, releases its hold at
 * once, waits within the holder's signal for that demand to leave the tier and joins again outside a round, telling nothing and doubling no wait. A join
 * that finds a failed demand no other holder keeps loses it as `failed-at-join`. Each wait of the join's own that throws goes to the owner's `failed` and
 * nothing more.
 *
 * A loss drops its holder, leaves, leaves no join standing, releases the lost hold in a microtask, since a failed tier's route runs inside the stream's own
 * failure, tells the owner, and then asks the schedule, which marks the join waiting. A loss told inside the join, a stream the plugin fails inside the
 * start the join raised or a {@link TierStandingJoin.lose} made there, is handled once the join returns, its hold released then: a join returns its hold
 * whatever its plugin code did. The first join after a loss that reads its tier started tells the owner of the return.
 *
 * From the turn the owner's end begins the join makes no join and no ask, leaves its schedule and ends its holder's waits. The disposal also drops the
 * standing holder, leaves, releases the standing hold at once and removes the listener on the owner's signal, and a second disposal does nothing.
 */
export class TierStandingJoin implements Disposable {
  private readonly options: TierStandingJoinOptions
  private readonly member: AskMember
  // The holder of the join being made, standing or waiting out a failed demand, and the hold that stands, none from a loss to the next join.
  private holder?: JoinHolder
  private standing?: TierHold
  // Whether a loss came since a join last read its tier started, which the next such join tells as the tier's return.
  private returnOwed = false
  // Whether the owner's end has begun, whether the disposal has run, and the registration on the owner's signal, from the start.
  private ended = false
  private disposed = false
  private listener?: Disposable

  /**
   * Makes a standing join, which joins nothing until its start.
   * @param options - The join's options.
   */
  constructor(options: TierStandingJoinOptions) {
    this.options = options
    this.member = {
      join: () => this.join(),
      leads: options.leads === true,
      waiting: false,
    }
  }

  /**
   * Whether the join waits on its tier's armed ask.
   */
  get asking(): boolean {
    return this.member.waiting && this.options.asks.armed
  }

  /**
   * The hold that stands, none from a loss to the next join, through the wait on a failed demand another holder keeps and from the owner's end.
   */
  get hold(): TierHold | undefined {
    return this.standing
  }

  /**
   * Loses the join that stands as `thrown`, the owner's own reading of the tier having thrown, and does nothing where none stands but inside a join, where
   * the loss is handled once the join returns.
   */
  lose(): void {
    const { holder } = this

    if ((holder === undefined) || holder.dropped || (holder.loss !== undefined)) {
      return
    }

    if (holder.joining) {
      holder.loss = 'thrown'
    } else if (this.standing !== undefined) {
      this.lost(holder, 'thrown')
    }
  }

  /**
   * Enters the tier's schedule and makes the first join, a join outside a round. A join whose owner's end began before its start joins nothing.
   */
  start(): void {
    const { asks, signal } = this.options

    if (this.ended) {
      return
    }

    if (signal !== undefined) {
      this.listener = onAbort(signal, () => this.end())
    }

    if (this.ended) {
      return
    }

    asks.enter(this.member)
    asks.join(this.member)
  }

  /**
   * Ends the join for its owner: the join leaves its schedule, its holder dropped and left, its standing hold released at once and the listener on the
   * owner's signal removed. A second call does nothing.
   */
  [Symbol.dispose](): void {
    if (this.disposed) {
      return
    }

    this.disposed = true
    this.end()
    this.listener?.[Symbol.dispose]()

    const { holder, standing } = this

    this.holder = undefined
    this.standing = undefined

    if (holder !== undefined) {
      this.leave(holder)
    }

    standing?.release()
  }

  // The owner's end begins: the join leaves its schedule, which makes no join and no ask for it, and its holder's waits end.
  private end(): void {
    if (this.ended) {
      return
    }

    this.ended = true
    this.options.asks.leave(this.member)
    this.holder?.drop()
  }

  /* Joins the tier with a holder of its own and reads the hold the join answers. A holder dropped inside the join, the owner's end begun there, has its hold
   * released as the join returns, and so does one lost there, whose loss is handled then. A hold that reads started stands, a pending start is waited on, a
   * failed demand another holder keeps is waited out, and any other failed demand is lost.
   */
  private join(): void {
    const holder = new JoinHolder(failed => this.tierFailed(failed))

    this.holder = holder

    const hold = this.options.join(holder)

    holder.hold = hold
    holder.joining = false

    if (holder.dropped) {
      hold.release()

      return
    }

    if (holder.loss !== undefined) {
      this.drop(holder)
      hold.release()
      this.tell(holder.loss)

      return
    }

    if (hold.started) {
      this.stand(hold)
    } else if (hold.waiting) {
      this.standing = hold
      void this.awaitStart(holder, hold).catch((error: unknown) => {
        this.options.failed('start', error)
      })
    } else if (hold.shared) {
      this.leave(holder)
      hold.release()
      void this.awaitEnd(holder, hold).catch((error: unknown) => {
        this.options.failed('end', error)
      })
    } else {
      this.lost(holder, 'failed-at-join')
    }
  }

  // A holder's route for its tier's failed stream, which loses its join once: told inside the join, the loss waits for the join to return.
  private tierFailed(holder: JoinHolder): void {
    if (holder.dropped || (holder.loss !== undefined) || this.ended) {
      return
    }

    if (holder.joining) {
      holder.loss = 'failed'
    } else {
      this.lost(holder, 'failed')
    }
  }

  /* Waits on the tier's start within the holder's signal alone, since the start's own bound withdraws a start that never settles and refuses every join
   * waiting on it. A holder dropped while it waited is left as it stands. A started answer stands, and a cut or a refused one loses the join as such.
   */
  private async awaitStart(holder: JoinHolder, hold: TierHold): Promise<void> {
    const answer = (await settleWithin(hold.answer(), holder.signal))?.value

    if (holder.dropped || (answer === undefined)) {
      return
    }

    if (answer === 'started') {
      this.stand(hold)
    } else {
      this.lost(holder, answer)
    }
  }

  // Waits for a failed demand another holder keeps to leave the tier, within the holder's signal, and joins again outside a round unless the holder was
  // dropped meanwhile.
  private async awaitEnd(holder: JoinHolder, hold: TierHold): Promise<void> {
    await settleWithin(hold.ended(), holder.signal)

    if (!holder.dropped) {
      this.options.asks.join(this.member)
    }
  }

  // A hold that reads started stands, and the first after a loss tells of the tier's return.
  private stand(hold: TierHold): void {
    this.standing = hold

    if (this.returnOwed) {
      this.returnOwed = false
      this.options.returned?.()
    }
  }

  // A loss of a join that has returned, its hold released in a microtask, since a failed tier's route runs inside the stream's own failure.
  private lost(holder: JoinHolder, loss: TierLoss): void {
    const { hold } = holder

    this.drop(holder)
    queueMicrotask(() => hold?.release())
    this.tell(loss)
  }

  // Drops a lost join's holder and leaves no join standing.
  private drop(holder: JoinHolder): void {
    holder.drop()
    this.holder = undefined
    this.standing = undefined
    this.leave(holder)
  }

  // Tells the owner of a loss and asks the schedule, which marks the join waiting, unless the owner's end began as it heard the loss.
  private tell(loss: TierLoss): void {
    this.returnOwed = true
    this.options.lost?.(loss)

    if (!this.ended) {
      this.options.asks.lost(this.member)
    }
  }

  // A join's leave, once for each join.
  private leave(holder: JoinHolder): void {
    if (holder.left) {
      return
    }

    holder.left = true
    this.options.leave?.()
  }
}

/**
 * One stream of a view as the debug events of its standing join name it: the view's session, by its identifier and by the words a sentence of it opens
 * with, the medium the stream sends and the video tier it takes that medium from.
 */
export interface ViewStream {
  readonly medium: StreamTierMedium
  readonly session: string
  readonly sessionIdentifier: string
  readonly tierId: number
}

/**
 * What a view's standing join tells its view of the stream's life, written as debug events through the writer of the view's own debug name: `stream-lost`
 * at each loss, naming its kind, and `stream-returned` at the first join after it that reads its tier started. A view from away and a view at home each
 * write them through this one writer, on their own debug names.
 * @param debug - The writer of the view's debug name.
 * @param stream - The view's stream.
 * @returns The standing join's `lost` and `returned`.
 */
export function viewStreamEvents(debug: DebugWriter, stream: ViewStream): Required<Pick<TierStandingJoinOptions, 'lost' | 'returned'>> {
  const { medium, session, sessionIdentifier, tierId } = stream

  return {
    lost: (loss) => {
      debug('stream-lost', () => ({
        loss,
        medium,
        sentence: `${session} lost its ${medium} stream from video tier ${tierId} (${loss}), and HAP-NodeJS asks for the tier again.`,
        sessionIdentifier,
        tierId,
      }))
    },
    returned: () => {
      debug('stream-returned', () => ({
        medium,
        sentence: `${session} takes its ${medium} stream from video tier ${tierId} again.`,
        sessionIdentifier,
        tierId,
      }))
    },
  }
}
