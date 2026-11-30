import type { CameraReporter } from '../diagnostics/CameraReporter.js'
import type { CameraProblemKind } from '../diagnostics/problems.js'
import type { TierDemandReason } from '../StreamingOptions.js'
import type { Tier, TierHold, TierHolder, TierTable } from '../TierTable.js'
import type { BufferedSample, BufferPlace, TierBuffer } from './CameraBuffer.js'

import { DELEGATE_CALL_TIMEOUT, settleWithin } from '../session/settleWithin.js'
import { LONG_GAP_TIME, RECOVERING_GAP_TIME } from '../TierTable.js'

// The clocks of a held tier, its pictures alone moving them on: a running stream that hands over no picture for the stall time has stalled, and an open
// recording is told of a gap at the tier table's long-gap time, or at its recovering gap time once the source is stated reconnecting; and a tier is asked
// for again after a wait that doubles from the first to the longest.
const STALL_TIME = 2 * 1000
const FIRST_WAIT = 1000
const LONGEST_WAIT = 30 * 1000

/**
 * Why the library holds a tier, in the words a tier's stream states its demand's reason in: `'recording'`, the recorded tier, held while the user's switch
 * allows recording in the prebuffered mode and while a recording is open or motion is detected in the on-demand mode, or `'keepRunning'`, a tier marked
 * `keepRunning` while the user's switch allows streaming, each while the camera is in service, its accessory published and its source not stated away.
 */
export type TierKeeperReason = Exclude<TierDemandReason, 'view'>

/**
 * What a keeper holds and how it reaches it: the callback that tells an open recording of a gap, the prebuffer the tier's buffer spans while the keeper
 * holds it for its recording, the camera's reporter, the tier by its sensor and identifier, and the lookup the sensor's tier table, which holds the tier's
 * buffer, is reached through, since the tables are built after the keeper.
 */
export interface TierKeeperOptions {
  /**
   * Tells an open recording that the long-gap time passed since the last picture the keeper read from the tier's buffer, whatever the tier's demand did
   * meanwhile, absent on a tier no recording reads.
   */
  readonly gap?: () => void
  /**
   * How far back the tier's buffer reaches while the keeper holds the tier for its recording, in milliseconds. A prebuffer of 0, the on-demand mode's, is
   * also what has the keeper's join state `'recording'` for the demand it raises while the recording reason stands.
   */
  readonly prebuffer: number
  /**
   * The camera's reporter, through which the keeper raises the problems of the held tier, its own and its buffer's, on the camera's channel.
   */
  readonly reporter: CameraReporter
  /**
   * The video sensor whose tier the keeper holds, in lowercase.
   */
  readonly sensorUUID: string
  /**
   * The video tier the keeper holds.
   */
  readonly tierId: number
  /**
   * Finds a sensor's tier table.
   */
  readonly tierTable: (sensorUUID: string) => TierTable | undefined
}

// What a kept hold hands its keeper: each sample the tier's buffer read, each trim of that buffer, the failure of its tier, and the taking off of its own
// place for a throw of one of its calls, the library's own reading failing.
interface KeptHoldRoutes {
  readonly displaced: () => void
  readonly failed: () => void
  readonly taken: (sample: BufferedSample) => void
  readonly trimmed: (sentence: string) => void
}

/* One join of the keeper's tier, from the join to its drop: the join's holder, its place in the tier's buffer, which holds no keyframe and hands each
 * sample the buffer reads and each trim on to the keeper, and the clock that is the join's own, the stall from its demand's last picture. A release or a
 * failure drops it, which gives its place up, aborts its signal and stops its clock: it hears nothing more and its wait on the tier's start ends. A later
 * join is a hold of its own, and nothing of an earlier one reaches it.
 */
class KeptHold implements BufferPlace, TierHolder {
  hold?: TierHold
  // Whether the hold's demand has handed it a picture, which starts the stall clock and lets a reconnect hold the tier.
  running = false
  stallTimer?: ReturnType<typeof setTimeout>
  private readonly buffer: TierBuffer
  private readonly routes: KeptHoldRoutes
  private readonly controller = new AbortController()

  constructor(buffer: TierBuffer, routes: KeptHoldRoutes) {
    this.buffer = buffer
    this.routes = routes
  }

  // Aborts once the hold is dropped.
  get signal(): AbortSignal {
    return this.controller.signal
  }

  get dropped(): boolean {
    return this.controller.signal.aborted
  }

  taken(sample: BufferedSample): void {
    this.routes.taken(sample)
  }

  trimmed(sentence: string): void {
    this.routes.trimmed(sentence)
  }

  // A throw from one of the place's own calls took it off the buffer, which the keeper treats as its tier's failure, told as the library's own and ending
  // a hold still kept.
  displaced(): void {
    if (!this.dropped) {
      this.routes.displaced()
    }
  }

  // The route of a failed tier, which ends a hold still kept.
  tierFailed(): void {
    if (!this.dropped) {
      this.routes.failed()
    }
  }

  drop(): void {
    this.controller.abort()
    clearTimeout(this.stallTimer)
    this.buffer.givePlaceUp(this)
  }

  // Drops the hold and releases its join, leaving its demand to end with its last join.
  release(): void {
    this.drop()
    this.hold?.release()
  }
}

/**
 * The library's own hold of one video tier, the one keeper of its tier, kept for as long as any of its reasons stands: raised for its first reason, it
 * joins the tier through the table with no consumer, with a holder that carries no connection, which raises the tier's demand and calls
 * `tierDemandStarted` when the tier has none, stating the reason that demand's stream reads from the reasons standing at that join, `'recording'` while the
 * recording reason stands on a keeper of no prebuffer and `'keepRunning'` otherwise, and reads its clocks from a place of its own in the tier's buffer,
 * which holds no keyframe; released from its last, it leaves the demand, which ends with its last join as any demand does, and every clock it runs
 * stops. The tier's buffer spans the prebuffer while the recording reason stands and nothing otherwise, the head moving at once as the span falls,
 * whatever other reason holds the tier. A closed keeper takes no reason, and once the reasons that stood are released it holds nothing, whatever is
 * raised after.
 *
 * A start still pending is waited on as the engine's joins wait, with no bound of the keeper's own: the start's own bound, `DELEGATE_CALL_TIMEOUT` counted
 * once from its call whoever joined it, withdraws a start that never settles, the hold among the joins it refuses, and a join onto a demand whose start is
 * pending already is refused at that bound and not at one counted from the join. The wait reads a signal the hold's drop aborts. An answer read after a
 * release does nothing: a release while the start is pending is no failure, and neither is the withdrawal of the hold's own demand that a reset or a
 * removal makes through the table.
 *
 * The keeper's clocks read pictures alone, a sound moving none of them on, and none runs while the hold's demand has handed it no picture: the demand
 * holds its own stream to its first-sample bound and its gaps, whoever holds it, and ends a stream that misses them, the keeper ending none. Once the
 * hold runs, its stall counts from its demand's last picture, and a stall opens an outage. The long-gap time from the last picture the keeper read tells
 * an open recording of the gap, whatever the demand does meanwhile, and the keeper reads each picture ahead of its demand, which is why at the deadline
 * they share it tells of the gap before the demand ends. A source stated reconnecting stops a running hold's stall clock and moves the gap to the
 * recovering gap time, once, until the next picture sets each clock back: a reconnect within that time raises no problem. A failure, the stream's own, a
 * silence its demand ends it for, the reader's refusal, a start refused or cut at its bound, or a throw from its place's own call, opens an outage, drops
 * the hold and asks again, the failed join released in a later turn than the failure's route. Neither empties the tier's buffer, which viewers read too:
 * the buffer empties as its demand leaves the tier. Its place raises one `buffer-trimmed` for each episode of trims of the tier's buffer, and a tier no
 * keeper holds raises none.
 *
 * An outage ends at the tier's next picture and raises at most one `tier-stalled` and one `tier-failed`, and one `tier-resumed` as it ends: a camera
 * that stays down is told of once however many asks it takes, as its demands tell its silence once. Each ask is a fresh join after a wait that doubles
 * from a second to its longest and stays there, and the waits start over once the tier hands over a keyframe and at each {@link TierKeeper.raiseNow},
 * the entry a recording's open makes, which clears an ask the keeper has armed and joins at once. An ask that finds the tier's demand failed
 * while other holders keep it releases its join, waits for that demand to leave the tier, its registrations released first and not awaited, and joins
 * again, with no problem and no wait doubled. A release ends an outage with no problem, cancels every timer, and arms no ask, a wait for a failed
 * demand's end among them.
 */
export class TierKeeper implements Disposable {
  private readonly options: TierKeeperOptions
  // The reasons that stand, and whether the keeper is closed, which takes no reason more.
  private readonly reasons = new Set<TierKeeperReason>()
  private closed = false
  // What the keeper holds while it is raised: the tier and the table it joins through.
  private target?: { readonly table: TierTable, readonly tier: Tier }
  private held?: KeptHold
  private askTimer?: ReturnType<typeof setTimeout>
  private gapTimer?: ReturnType<typeof setTimeout>
  // Whether the long-gap clock is moved to the recovering gap time, which the next picture, the gap's telling and a release each set back.
  private gapMoved = false
  private wait = FIRST_WAIT
  // The open outage, with whether it has raised its stall's problem and its failure's.
  private outage?: { stalled: boolean, failed: boolean }

  /**
   * Makes a keeper, which holds nothing until it is raised.
   * @param options - The keeper's options.
   */
  constructor(options: TierKeeperOptions) {
    this.options = options
  }

  /**
   * Adds a reason to hold the tier and raises the hold, which a raise while it is raised leaves as it stands but for the span. A raise whose lookup finds
   * no such tier holds nothing and leaves the keeper unraised, and a closed keeper takes no reason.
   * @param reason - The reason added.
   */
  raise(reason: TierKeeperReason): void {
    if (this.closed) {
      return
    }

    this.reasons.add(reason)

    if (this.target !== undefined) {
      this.target.tier.buffer.span = this.span
      return
    }

    const { sensorUUID, tierId, tierTable } = this.options
    const table = tierTable(sensorUUID)
    const tier = table?.videoTiers.get(tierId)

    if ((table === undefined) || (tier === undefined)) {
      return
    }

    this.target = { table, tier }
    tier.buffer.span = this.span
    this.join()
  }

  /**
   * Adds a reason to hold the tier as {@link raise} does, and asks for the tier now where the keeper waits to ask again: a recording's open, which must
   * not wait on a retry the hub's own wait outlasts. A closed keeper does nothing. In every state the waits start over at the first, which gives every
   * open the same retries. Where the keeper is raised with its ask armed, the ask's timer is cleared and the keeper joins at once, and in every other state
   * the call is {@link raise}: a keeper not raised joins, and a hold that stands, its start pending, its stream running or its wait on a failed demand
   * other holders keep, is left as it stands.
   * @param reason - The reason added.
   */
  raiseNow(reason: TierKeeperReason): void {
    if (this.closed) {
      return
    }

    /* The armed ask is read and the wait set back before the reason is added: a fresh raise whose join is lost in its own turn, a stream failed inside
     * the start or a failed demand no other holder keeps, arms an ask of its own and doubles the wait before raise returns, and that ask is left to its
     * timer. The armed ask's timer is cleared and never left to fire, since its callback joins, which would set a second hold over the first, and the
     * field is set back with it, since a later open reads the field and a cleared timer's callback never runs to unset it.
     */
    const armed = (this.target !== undefined) && (this.askTimer !== undefined)

    this.wait = FIRST_WAIT
    this.raise(reason)

    if (armed) {
      clearTimeout(this.askTimer)
      this.askTimer = undefined
      this.join()
    }
  }

  /**
   * Removes a reason to hold the tier, and releases the hold once no reason stands, doing nothing while it is not raised: every clock and a pending ask
   * stop, an open outage ends with no problem, the span of the tier's buffer falls to nothing at once, and the hold's join leaves the tier's demand, whose end
   * empties the buffer. While another reason stands the hold stays, the span falling to nothing at once with the recording reason.
   * @param reason - The reason removed.
   */
  release(reason: TierKeeperReason): void {
    this.reasons.delete(reason)

    if ((this.target !== undefined) && (this.reasons.size > 0)) {
      this.target.tier.buffer.span = this.span
      return
    }

    this.releaseHold()
  }

  /**
   * Closes the keeper, and no later raise adds a reason, while the reasons that stand keep the hold until each is released.
   */
  close(): void {
    this.closed = true
  }

  /**
   * Holds a running tier through its source's reconnect: on a hold whose demand runs, the hold's stall clock stops and the keeper's long-gap clock moves to
   * the recovering gap time from the call, once. A hold not yet running, no hold, or a long-gap clock already moved does nothing. A repeat cannot stretch
   * the wait. The next picture the keeper reads arms the stall clock afresh and sets the long-gap clock back to the long-gap time from that picture, and at
   * the moved clock's end an open recording is told of the gap, the tier's demand, its own clock moved by the same statement, ending in that same moment.
   * A loss during the wait is told and asked for again as any loss is, and the moved clock runs on: an open recording is told of the gap at its end unless
   * a picture comes first.
   */
  sourceRecovering(): void {
    const { held } = this

    if ((held?.running !== true) || this.gapMoved) {
      return
    }

    clearTimeout(held.stallTimer)
    held.stallTimer = undefined
    clearTimeout(this.gapTimer)
    this.gapTimer = setTimeout(() => this.lapsed(), RECOVERING_GAP_TIME).unref()
    this.gapMoved = true
  }

  /**
   * Closes the keeper, removes every reason and releases the hold. Safe to call more than once.
   */
  [Symbol.dispose](): void {
    this.close()
    this.reasons.clear()
    this.releaseHold()
  }

  // The span of the tier's buffer: the prebuffer while the recording reason stands, and nothing otherwise.
  private get span(): number {
    return this.reasons.has('recording')
      ? this.options.prebuffer
      : 0
  }

  // The reason the keeper's join states for a demand it raises, read from what the span reads, the recording reason and the prebuffer: 'recording' while
  // the recording reason stands on a keeper of no prebuffer, the on-demand mode's, and 'keepRunning' otherwise, a prebuffered recording's hold among them,
  // since its stream runs whether or not a hub records.
  private get demandReason(): TierKeeperReason {
    return (this.reasons.has('recording') && (this.options.prebuffer === 0))
      ? 'recording'
      : 'keepRunning'
  }

  // Releases the hold, and does nothing while it is not raised.
  private releaseHold(): void {
    if (this.target === undefined) {
      return
    }

    const { tier } = this.target

    this.target = undefined
    clearTimeout(this.askTimer)
    clearTimeout(this.gapTimer)
    this.askTimer = undefined
    this.gapTimer = undefined
    this.gapMoved = false
    this.wait = FIRST_WAIT
    this.outage = undefined
    tier.buffer.span = 0
    this.held?.release()
    this.held = undefined
  }

  // The tier's name in the keeper's problems.
  private get tierName(): string {
    const { sensorUUID, tierId } = this.options

    return `the video tier ${tierId} of the video sensor "${sensorUUID}"`
  }

  /* Joins the tier with a hold of its own, its place in the tier's buffer taken first, which is why it reads a sample the plugin writes inside the start of a demand
   * the join raises. Plugin code runs inside the join, and a stream it fails there has dropped the hold already. A started demand is left to its own
   * bounds. A demand found failed that other holders keep, a silence's or any other failure's, is one the keeper has told of already: it gives its place up
   * and releases its own join at once, since the demand ends only as its last hold releases, and joins again once the demand has left the tier, with no
   * problem and no wait doubled. A failed demand no other holder keeps, one whose start is still pending, is lost as any failure is.
   */
  private join(): void {
    const { table, tier } = this.target!
    const held = new KeptHold(tier.buffer, {
      displaced: () => this.lost(held, `The library's own reading of the camera buffer failed and ended its hold of the stream of ${this.tierName}`),
      failed: () => this.lost(held, `The stream of ${this.tierName}, which the library holds, failed`),
      taken: sample => this.taken(held, sample),
      trimmed: sentence => this.problem('buffer-trimmed', sentence),
    })

    this.held = held
    tier.buffer.takePlace(held)

    const hold = held.hold = table.hold(tier, held, this.demandReason)

    if (held.dropped) {
      hold.release()
      return
    }

    if (hold.started) {
      return
    }

    if (hold.waiting) {
      void this.awaitStart(held, hold).catch((error: unknown) => {
        this.waitFailed(`The library failed to wait on the start of ${this.tierName} it holds`, error)
      })
    } else if (hold.shared) {
      tier.buffer.givePlaceUp(held)
      hold.release()
      void this.awaitEnd(held, hold).catch((error: unknown) => {
        this.waitFailed(`The library failed to wait on the end of the failed stream of ${this.tierName} it holds`, error)
      })
    } else {
      this.lost(held, `The stream of ${this.tierName}, which the library holds, had failed when the library joined it`)
    }
  }

  // Waits for a failed demand to leave the tier within the hold's signal, which is why a release while it waits ends the wait and arms nothing. The keeper joins again
  // once the demand has left the tier.
  private async awaitEnd(held: KeptHold, hold: TierHold): Promise<void> {
    await settleWithin(hold.ended(), held.signal)

    if (!held.dropped) {
      this.join()
    }
  }

  /* Waits on the tier's start within the hold's signal alone, since the start's own bound withdraws a start that never settles and refuses every join
   * waiting on it. A hold dropped while it waited is left as it stands. A release, and the withdrawal a reset makes beside it, act on nothing here. The
   * hold's answer is branched on: started leaves the hold to its demand's bounds, cut, a start its bound withdrew, loses the hold as a start that did not
   * settle, beside the demand's one plugin-failure problem, and refused, a refused start, a failed stream or a withdrawal, loses the hold as refused.
   */
  private async awaitStart(held: KeptHold, hold: TierHold): Promise<void> {
    const answer = (await settleWithin(hold.answer(), held.signal))?.value

    if (held.dropped || (answer === 'started')) {
      return
    }

    if (answer === 'cut') {
      this.lost(held, `The start of the stream of ${this.tierName}, which the library holds, did not settle within ${DELEGATE_CALL_TIMEOUT / 1000} seconds`)

      return
    }

    this.lost(held, `The start of the stream of ${this.tierName}, which the library holds, was refused`)
  }

  /* Reads each picture the tier's buffer read, through the hold's place, a sound moving nothing on: the hold runs from its first, the stall and the gap
   * each count again from this one, the waits start over at a keyframe, and an open outage ends. Each clock is made once and moved on at each picture
   * after, but a long-gap clock moved to the recovering gap time, which is made again at the long-gap time, since a refresh keeps a timer's own duration.
   */
  private taken(held: KeptHold, sample: BufferedSample): void {
    if (sample.track.medium !== 'video') {
      return
    }

    held.running = true

    if (held.stallTimer === undefined) {
      held.stallTimer = setTimeout(() => this.stalled(held), STALL_TIME).unref()
    } else {
      held.stallTimer.refresh()
    }

    if ((this.gapTimer === undefined) || this.gapMoved) {
      clearTimeout(this.gapTimer)
      this.gapTimer = setTimeout(() => this.lapsed(), LONG_GAP_TIME).unref()
      this.gapMoved = false
    } else {
      this.gapTimer.refresh()
    }

    if (sample.sync) {
      this.wait = FIRST_WAIT
    }

    if (this.outage !== undefined) {
      this.outage = undefined
      this.problem('tier-resumed', `The stream of ${this.tierName}, which the library holds, hands over its pictures again.`)
    }
  }

  // A running stream with no picture for the stall time opens an outage, which raises its one `tier-stalled` problem. The stall's clock moves on again at
  // the next picture.
  private stalled(held: KeptHold): void {
    held.stallTimer = undefined
    this.outage ??= { failed: false, stalled: false }

    if (!this.outage.stalled) {
      this.outage.stalled = true
      this.problem('tier-stalled', `The stream of ${this.tierName}, which the library holds, handed over no picture for ${STALL_TIME / 1000} seconds.`)
    }
  }

  /* The long-gap time, or the recovering gap time it was moved to, passed since the last picture the keeper read: an open recording is told of the gap,
   * and nothing more. The demand holds its own stream to its bounds and ends one that misses them, which reaches the keeper through its hold's route as
   * any failure does: at a gap the keeper's clock and the demand's count from the same picture, the keeper's read first, which is why the gap is told
   * before the demand ends.
   */
  private lapsed(): void {
    this.gapTimer = undefined
    this.gapMoved = false
    this.options.gap?.()
  }

  /* A kept hold whose tier failed or was refused is dropped, giving its place up, the outage it opens or holds raises its one `tier-failed` problem, and the tier is
   * asked for again. The tier's buffer is left to its demand, which empties it as it leaves the tier. The join is released in a later turn, since a failed
   * tier's route runs inside the stream's own failure.
   */
  private lost(held: KeptHold, failure: string): void {
    held.drop()
    this.held = undefined
    queueMicrotask(() => held.release())
    this.outage ??= { failed: false, stalled: false }

    if (!this.outage.failed) {
      this.outage.failed = true
      this.problem('tier-failed', `${failure}, and the library asks for it again.`)
    }

    this.ask()
  }

  // Asks for the tier again once the wait passes, the next wait twice this one up to the longest.
  private ask(): void {
    const { wait } = this

    this.wait = Math.min(wait * 2, LONGEST_WAIT)
    this.askTimer = setTimeout(() => {
      this.askTimer = undefined
      this.join()
    }, wait).unref()
  }

  // Raises a problem of the held tier on the camera's channel, at the level the console warns at where nothing subscribes.
  private problem(kind: Extract<CameraProblemKind, 'buffer-trimmed' | 'tier-failed' | 'tier-resumed' | 'tier-stalled'>, sentence: string): void {
    const { reporter, sensorUUID, tierId } = this.options

    reporter.problem({
      kind,
      level: 'warning',
      sensorUUID,
      sentence,
      tierId,
    })
  }

  // Reports a wait of the keeper's own that failed as the library's failure on the held tier, its sentence followed by the thrown value as it renders.
  private waitFailed(failure: string, error: unknown): void {
    const { reporter, sensorUUID, tierId } = this.options

    reporter.failure('library-failure', failure, error, { sensorUUID, tierId })
  }
}
