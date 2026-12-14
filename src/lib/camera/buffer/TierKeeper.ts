import type { CameraReporter } from '../diagnostics/CameraReporter.js'
import type { CameraProblemKind } from '../diagnostics/problems.js'
import type { TierDemandReason } from '../StreamingOptions.js'
import type { TierLoss } from '../TierStandingJoin.js'
import type { Tier, TierHold, TierHolder, TierTable } from '../TierTable.js'
import type { BufferedSample, BufferPlace, TierBuffer } from './CameraBuffer.js'

import { DELEGATE_CALL_TIMEOUT } from '../session/settleWithin.js'
import { TierStandingJoin } from '../TierStandingJoin.js'
import { LONG_GAP_TIME, RECOVERING_GAP_TIME } from '../TierTable.js'

// The clocks of a held tier, its pictures alone moving them on: a running stream that hands over no picture for the stall time has stalled, and an open
// recording is told of a gap at the tier table's long-gap time, or at its recovering gap time once the source is stated reconnecting.
const STALL_TIME = 2 * 1000

/**
 * Why the library holds a tier, in the words a tier's stream states its demand's reason in: `'recording'`, each recorded tier, a buffered tier held while
 * the user's switch allows recording and a tier on demand while a recording is open or motion is detected, or `'keepRunning'`, a tier marked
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
   * How far back the tier's buffer reaches while the keeper holds the tier for its recording, in milliseconds, the tier's own. A prebuffer of 0, a tier on
   * demand's, is also what has the keeper's join state `'recording'` for the demand it raises while the recording reason stands.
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

// What a kept place hands its keeper: each sample the tier's buffer read, each trim of that buffer, and the taking off of the place for a throw of one of
// its calls, the library's own reading failing.
interface KeptPlaceRoutes {
  readonly displaced: () => void
  readonly taken: (sample: BufferedSample) => void
  readonly trimmed: (sentence: string) => void
}

/* The keeper's place in its tier's buffer for one join, from the join to its leave, which holds no keyframe and hands each sample the buffer reads and each
 * trim on to the keeper, with the clock that is the join's own, the stall from its demand's last picture. A leave drops it, which gives its place up and
 * stops its clock: it hears nothing more. A throw from one of its own calls took it off the buffer, which loses the join while the place is not dropped. A
 * later join takes a place of its own, and nothing of an earlier one reaches it.
 */
class KeptPlace implements BufferPlace {
  // Whether the join's demand has handed the place a picture, which starts the stall clock and lets a reconnect hold the tier.
  running = false
  stallTimer?: ReturnType<typeof setTimeout>
  private readonly buffer: TierBuffer
  private readonly routes: KeptPlaceRoutes
  private dropped = false

  constructor(buffer: TierBuffer, routes: KeptPlaceRoutes) {
    this.buffer = buffer
    this.routes = routes
  }

  taken(sample: BufferedSample): void {
    this.routes.taken(sample)
  }

  trimmed(sentence: string): void {
    this.routes.trimmed(sentence)
  }

  // A throw from one of the place's own calls took it off the buffer, which the keeper treats as its tier's failure, told as the library's own and losing a
  // join still kept.
  displaced(): void {
    if (!this.dropped) {
      this.routes.displaced()
    }
  }

  drop(): void {
    this.dropped = true
    clearTimeout(this.stallTimer)
    this.buffer.givePlaceUp(this)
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
 * The keeper holds its tier through a {@link TierStandingJoin} that leads its tier's ask schedule. A start still pending is waited on by that join, with no
 * bound of the keeper's own: the start's own bound, `DELEGATE_CALL_TIMEOUT` counted once from its call whoever joined it, withdraws a start that never
 * settles, the hold among the joins it refuses, and a join onto a demand whose start is pending already is refused at that bound and not at one counted
 * from the join. An answer read after a release does nothing: a release while the start is pending is no failure, and neither is the withdrawal of the
 * hold's own demand that a reset or a removal makes through the table.
 *
 * The keeper's clocks read pictures alone, a sound moving none of them on, and none runs while the hold's demand has handed it no picture: the demand
 * holds its own stream to its first-sample bound and its gaps, whoever holds it, and ends a stream that misses them, the keeper ending none. Once the
 * hold runs, its stall counts from its demand's last picture, and a stall opens an outage. The long-gap time from the last picture the keeper read tells
 * an open recording of the gap, whatever the demand does meanwhile, and the keeper reads each picture ahead of its demand, which is why at the deadline
 * they share it tells of the gap before the demand ends. A source stated reconnecting stops a running hold's stall clock and moves the gap to the
 * recovering gap time, once, until the next picture sets each clock back: a reconnect within that time raises no problem. A failure, the stream's own, a
 * silence its demand ends it for, the reader's refusal, a start refused or cut at its bound, or a throw from its place's own call, opens an outage, loses
 * the join and asks again, the failed join released in a later turn than the failure's route. Neither empties the tier's buffer, which viewers read too:
 * the buffer empties as its demand leaves the tier. Its place raises one `buffer-trimmed` for each episode of trims of the tier's buffer, and a tier no
 * keeper holds raises none.
 *
 * An outage ends at the tier's next picture and raises at most one `tier-stalled` and one `tier-failed`, and one `tier-resumed` as it ends: a camera
 * that stays down is told of once however many asks it takes, as its demands tell its silence once. Each ask is a fresh join in a round of the tier's
 * one ask, which every holder that lost the tier waits on: its wait doubles from a second to its longest once a round, whoever lost, and stays there, and
 * the keeper joins first in each round it waits in, which means the demand a round raises states the keeper's reason. The wait starts over at each
 * keyframe picture the tier's demand takes and at each {@link TierKeeper.raiseNow}, the entry a recording's open makes, which runs at once a round the
 * keeper waits on. An ask that finds the tier's demand failed while other holders keep it releases its join, waits for that demand to leave the tier, its
 * registrations released first and not awaited, and joins again, with no problem and no wait doubled. A release ends an outage with no problem, cancels
 * every timer of the keeper's own and leaves the tier's schedule, arming no ask, a wait for a failed demand's end among them.
 */
export class TierKeeper implements Disposable {
  private readonly options: TierKeeperOptions
  // The reasons that stand, and whether the keeper is closed, which takes no reason more.
  private readonly reasons = new Set<TierKeeperReason>()
  private closed = false
  // What the keeper holds while it is raised: the tier, the table it joins through and its standing join of the tier.
  private target?: { readonly standing: TierStandingJoin, readonly table: TierTable, readonly tier: Tier }
  // The place of the join that stands or waits on its start, none from a loss or a leave to the next join.
  private place?: KeptPlace
  private gapTimer?: ReturnType<typeof setTimeout>
  // Whether the long-gap clock is moved to the recovering gap time, which the next picture, the gap's telling and a release each set back.
  private gapMoved = false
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

    const found = this.find()

    if (found === undefined) {
      return
    }

    const { table, tier } = found
    const standing = new TierStandingJoin({
      asks: tier.asks,
      failed: (wait, error) => this.waitFailed(wait, error),
      join: holder => this.join(holder),
      leads: true,
      leave: () => this.leave(),
      lost: loss => this.lost(loss),
    })

    this.target = { standing, table, tier }
    tier.buffer.span = this.span
    standing.start()
  }

  /**
   * Adds a reason to hold the tier as {@link raise} does, and asks for the tier now where the keeper waits to ask again: a recording's open, which must
   * not wait on a retry the hub's own wait outlasts. A closed keeper does nothing. In every state the tier's wait starts over at the first, which gives every
   * open the same retries. Where the keeper is raised and waits on its tier's armed ask, the ask's round runs at once, the keeper joining first, and in every
   * other state the call is {@link raise}: a keeper not raised joins, and a hold that stands, its start pending, its stream running or its wait on a failed
   * demand other holders keep, is left as it stands.
   * @param reason - The reason added.
   */
  raiseNow(reason: TierKeeperReason): void {
    if (this.closed) {
      return
    }

    /* Whether the keeper waits on its tier's armed ask is read, and the tier's wait set back, before the reason is added: a fresh raise whose join is lost in
     * its own turn, a stream failed inside the start or a failed demand no other holder keeps, arms an ask on its tier and doubles the wait before raise
     * returns, and that ask is left to its timer. The ask's round runs in place of its timer, which the round clears, since the round joins once for every
     * member that waits.
     */
    const waited = this.target?.standing.asking === true
    const tier = this.target?.tier ?? this.find()?.tier

    tier?.asks.startOver()
    this.raise(reason)

    if (waited) {
      tier?.asks.askNow()
    }
  }

  /**
   * Removes a reason to hold the tier, and releases the hold once no reason stands, doing nothing while it is not raised: every clock stops and the keeper
   * leaves its tier's ask, an open outage ends with no problem, the span of the tier's buffer falls to nothing at once, and the hold's join leaves the tier's
   * demand, whose end empties the buffer. While another reason stands the hold stays, the span falling to nothing at once with the recording reason.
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
    const { place } = this

    if ((place?.running !== true) || this.gapMoved) {
      return
    }

    clearTimeout(place.stallTimer)
    place.stallTimer = undefined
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
  // the recording reason stands on a keeper of no prebuffer, a tier on demand's, and 'keepRunning' otherwise, a buffered tier's hold among them, since its
  // stream runs whether or not a hub records.
  private get demandReason(): TierKeeperReason {
    return (this.reasons.has('recording') && (this.options.prebuffer === 0))
      ? 'recording'
      : 'keepRunning'
  }

  // The tier the keeper holds and the table it joins through, found through the lookup the keeper was handed, or none where the lookup finds no such tier.
  private find(): { readonly table: TierTable, readonly tier: Tier } | undefined {
    const { sensorUUID, tierId, tierTable } = this.options
    const table = tierTable(sensorUUID)
    const tier = table?.videoTiers.get(tierId)

    return ((table === undefined) || (tier === undefined))
      ? undefined
      : { table, tier }
  }

  // Releases the hold, its standing join ended after the span falls, and does nothing while it is not raised.
  private releaseHold(): void {
    if (this.target === undefined) {
      return
    }

    const { standing, tier } = this.target

    this.target = undefined
    clearTimeout(this.gapTimer)
    this.gapTimer = undefined
    this.gapMoved = false
    this.outage = undefined
    tier.buffer.span = 0
    standing[Symbol.dispose]()
  }

  // The tier's name in the keeper's problems.
  private get tierName(): string {
    const { sensorUUID, tierId } = this.options

    return `the video tier ${tierId} of the video sensor "${sensorUUID}"`
  }

  /* Joins the tier for the standing join with the holder it hands, a place of the join's own in the tier's buffer made and taken first, which is why it
   * reads a sample the plugin writes inside the start of a demand the join raises. Plugin code runs inside the join, and a stream it fails there is lost
   * once the join returns.
   */
  private join(holder: TierHolder): TierHold {
    const { standing, table, tier } = this.target!
    const place = new KeptPlace(tier.buffer, {
      displaced: () => standing.lose(),
      taken: sample => this.taken(place, sample),
      trimmed: sentence => this.problem('buffer-trimmed', sentence),
    })

    this.place = place
    tier.buffer.takePlace(place)

    return table.hold(tier, holder, this.demandReason)
  }

  // A join that stops standing gives its place up and stops the place's clock, at a loss, as it waits out a failed demand other holders keep, and at a
  // release.
  private leave(): void {
    this.place?.drop()
    this.place = undefined
  }

  /* Reads each picture the tier's buffer read, through the join's place, a sound moving nothing on: the place runs from its first, the stall and the gap
   * each count again from this one, and an open outage ends. Each clock is made once and moved on at each picture after, but a long-gap clock moved to the
   * recovering gap time, which is made again at the long-gap time, since a refresh keeps a timer's own duration.
   */
  private taken(place: KeptPlace, sample: BufferedSample): void {
    if (sample.track.medium !== 'video') {
      return
    }

    place.running = true

    if (place.stallTimer === undefined) {
      place.stallTimer = setTimeout(() => this.stalled(place), STALL_TIME).unref()
    } else {
      place.stallTimer.refresh()
    }

    if ((this.gapTimer === undefined) || this.gapMoved) {
      clearTimeout(this.gapTimer)
      this.gapTimer = setTimeout(() => this.lapsed(), LONG_GAP_TIME).unref()
      this.gapMoved = false
    } else {
      this.gapTimer.refresh()
    }

    if (this.outage !== undefined) {
      this.outage = undefined
      this.problem('tier-resumed', `The stream of ${this.tierName}, which the library holds, hands over its pictures again.`)
    }
  }

  // A running stream with no picture for the stall time opens an outage, which raises its one `tier-stalled` problem. The stall's clock moves on again at
  // the next picture.
  private stalled(place: KeptPlace): void {
    place.stallTimer = undefined
    this.outage ??= { failed: false, stalled: false }

    if (!this.outage.stalled) {
      this.outage.stalled = true
      this.problem('tier-stalled', `The stream of ${this.tierName}, which the library holds, handed over no picture for ${STALL_TIME / 1000} seconds.`)
    }
  }

  /* The long-gap time, or the recovering gap time it was moved to, passed since the last picture the keeper read: an open recording is told of the gap,
   * and nothing more. The demand holds its own stream to its bounds and ends one that misses them, which reaches the keeper through its join's route as
   * any failure does: at a gap the keeper's clock and the demand's count from the same picture, the keeper's read first, which is why the gap is told
   * before the demand ends.
   */
  private lapsed(): void {
    this.gapTimer = undefined
    this.gapMoved = false
    this.options.gap?.()
  }

  /* A join whose tier failed or was refused has been lost and has left, giving its place up, and the outage it opens or holds raises its one `tier-failed`
   * problem, its sentence the loss's own, before the standing join asks for the tier again. The tier's buffer is left to its demand, which empties it as it
   * leaves the tier.
   */
  private lost(loss: TierLoss): void {
    this.outage ??= { failed: false, stalled: false }

    if (!this.outage.failed) {
      this.outage.failed = true
      this.problem('tier-failed', `${this.failure(loss)}, and the library asks for it again.`)
    }
  }

  // What a loss of the held tier was, as its tier-failed problem's sentence opens.
  private failure(loss: TierLoss): string {
    const { tierName } = this

    switch (loss) {
      case 'cut':
        return `The start of the stream of ${tierName}, which the library holds, did not settle within ${DELEGATE_CALL_TIMEOUT / 1000} seconds`
      case 'failed':
        return `The stream of ${tierName}, which the library holds, failed`
      case 'failed-at-join':
        return `The stream of ${tierName}, which the library holds, had failed when the library joined it`
      case 'refused':
        return `The start of the stream of ${tierName}, which the library holds, was refused`
      case 'thrown':
        return `The library's own reading of the camera buffer failed and ended its hold of the stream of ${tierName}`
    }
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

  // Reports a wait of the keeper's own that failed as the library's failure on the held tier, its sentence naming the wait, followed by the thrown value as
  // it renders.
  private waitFailed(wait: 'end' | 'start', error: unknown): void {
    const { reporter, sensorUUID, tierId } = this.options
    const failure = (wait === 'start')
      ? `The library failed to wait on the start of ${this.tierName} it holds`
      : `The library failed to wait on the end of the failed stream of ${this.tierName} it holds`

    reporter.failure('library-failure', failure, error, { sensorUUID, tierId })
  }
}
