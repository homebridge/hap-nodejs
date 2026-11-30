import type { Service } from '../../Service.js'
import type { HAPConnection } from '../../util/eventedhttp.js'
import type { DebugWriter } from '../diagnostics/CameraReporter.js'

import { HAPConnectionEvent } from '../../util/eventedhttp.js'
import { releaseControlPointAnswers } from './controlPoint.js'

// One connection's close listener and the identifiers of the sessions it opened.
interface ConnectionEntry {
  readonly identifiers: Set<string>
  readonly listener: () => void
}

/**
 * A session as the session table holds it: its identifier, the HAP connection that opened it, and the disposal the table's exit runs. The disposal opens
 * with {@link ConnectionSessions.beginDisposal} and does nothing more when that answers false.
 */
export interface TableSession extends AsyncDisposable {
  /**
   * The session's identifier, unique among the table's sessions.
   */
  readonly sessionIdentifier: string
  /**
   * The HAP connection that opened the session.
   */
  readonly connection: HAPConnection
}

/**
 * The sessions a stream service holds and the session plane over them: each session keyed by its identifier and tied to the HAP connection that opened
 * it, the mark that the service is destroyed, the reads a write's handler is served by, and the one exit every path that ends a session takes. A
 * connection that closes ends each of its sessions through that exit, and it never leaves a session or a slot behind. Each connection carries one close
 * listener and one extra max-listener slot while it has a session here, however many it opens.
 */
export class ConnectionSessions<Session extends TableSession> {
  private readonly sessions = new Map<string, Session>()
  private readonly connections = new Map<HAPConnection, ConnectionEntry>()
  private readonly service: Service
  private readonly debug: DebugWriter
  private readonly kind: string
  private destroyed = false

  /**
   * Holds one stream service's sessions.
   * @param service - The service whose control points hold the answers the table releases: a connection's when one of its sessions ends, and every one
   * when every session ends.
   * @param debug - The owner's debug writer. The exit's debug event goes on the owner's debug name's channel.
   * @param kind - The word the exit's debug event names a session by, such as `WebRTC`.
   */
  constructor(service: Service, debug: DebugWriter, kind: string) {
    this.service = service
    this.debug = debug
    this.kind = kind
  }

  /**
   * The number of registered sessions.
   */
  get size(): number {
    return this.sessions.size
  }

  /**
   * Registers a session under its identifier and ties it to its connection, adding the connection's close listener with its first session. An identifier a
   * registered session holds is refused with an `Error` and the table left as it was, because a caller checks the table first and only a defect reaches it.
   * @param session - The session, whose identifier is unique among the registered sessions.
   */
  add(session: Session): void {
    const { connection, sessionIdentifier } = session

    if (this.sessions.has(sessionIdentifier)) {
      throw new Error(`The session identifier ${sessionIdentifier} is registered already, and the table refuses a second session under it.`)
    }

    let entry = this.connections.get(connection)

    if (!entry) {
      entry = {
        identifiers: new Set(),
        listener: () => this.handleClosed(connection),
      }
      this.connections.set(connection, entry)
      connection.setMaxListeners(connection.getMaxListeners() + 1)
      connection.on(HAPConnectionEvent.CLOSED, entry.listener)
    }

    entry.identifiers.add(sessionIdentifier)
    this.sessions.set(sessionIdentifier, session)
  }

  /**
   * The session registered under an identifier.
   * @param sessionIdentifier - The session's identifier.
   * @returns The session, or `undefined` when none is registered under the identifier.
   */
  get(sessionIdentifier: string): Session | undefined {
    return this.sessions.get(sessionIdentifier)
  }

  /**
   * Whether the table still holds a session, which a command reads after each await, because an exit can run while it waits.
   * @param session - The session.
   * @returns Whether the session is registered under its identifier.
   */
  holds(session: Session): boolean {
    return this.sessions.get(session.sessionIdentifier) === session
  }

  /**
   * Removes a session, and with a connection's last session its close listener and its extra max-listener slot.
   * @param sessionIdentifier - The session's identifier.
   * @returns The removed session, or `undefined` when none was registered under the identifier.
   */
  remove(sessionIdentifier: string): Session | undefined {
    const session = this.sessions.get(sessionIdentifier)

    if (!session) {
      return undefined
    }

    this.sessions.delete(sessionIdentifier)

    const { connection } = session
    const connectionEntry = this.connections.get(connection)!

    connectionEntry.identifiers.delete(sessionIdentifier)

    if (connectionEntry.identifiers.size === 0) {
      this.connections.delete(connection)
      connection.removeListener(HAPConnectionEvent.CLOSED, connectionEntry.listener)
      connection.setMaxListeners(connection.getMaxListeners() - 1)
    }

    return session
  }

  /**
   * The identifiers of the registered sessions.
   * @returns A snapshot, which later changes to the table leave as it is.
   */
  identifiers(): string[] {
    return Array.from(this.sessions.keys())
  }

  /**
   * Marks the service destroyed, and {@link serves} answers false from then on. It ends nothing: the owner ends its sessions after it.
   */
  markDestroyed(): void {
    this.destroyed = true
  }

  /**
   * Whether a write's handler serves it. A write waits in the service's queue, which is why its handler serves it only while the service stands and the writer's
   * connection has not closed meanwhile, and a write it does not serve calls no delegate and registers nothing. Recording stays out of an unpaired
   * connection's reach, since the data stream's keys come from a paired session.
   * @param connection - The writer's connection.
   * @returns Whether the service is not destroyed and the connection is alive.
   */
  serves(connection: HAPConnection): boolean {
    return !this.destroyed && connection.isAlive()
  }

  /**
   * The session a command names, when the handler serves its writer and the writer opened it. A command from any other connection finds none.
   * @param sessionIdentifier - The identifier the command names.
   * @param connection - The writer's connection.
   * @returns The session, or `undefined` when the command reaches none.
   */
  liveSession(sessionIdentifier: string, connection: HAPConnection): Session | undefined {
    const session = this.serves(connection)
      ? this.sessions.get(sessionIdentifier)
      : undefined

    return session?.connection === connection
      ? session
      : undefined
  }

  /**
   * Ends a session through its disposal, the one exit every path that ends a session takes. The debug event comes first and on every call, a call for a
   * session already removed included. The disposal starts in the caller's turn, and the promise resolves once the whole disposal has.
   * @param session - The session.
   * @param reason - Why the session ends, for the debug event.
   */
  async exit(session: Session, reason: string): Promise<void> {
    await using ending = session
    this.debug('session-ending', () => {
      const { connection: { remoteAddress }, sessionIdentifier } = ending

      return {
        reason,
        remoteAddress,
        sentence: `Ending ${this.kind} session ${sessionIdentifier} from ${remoteAddress}: ${reason}.`,
        sessionIdentifier,
      }
    })
  }

  /**
   * Opens a session's disposal. Removal comes first and guards the rest: a session the table holds goes, and the answers its connection holds on every
   * control point go with it, another live session's answer on that connection among them, because an answer is held per connection and not per session.
   * A session the table does not hold is left alone, and so is whatever session is registered under its identifier by then. The second disposal of a
   * session whose identifier a later session has taken never removes that later session.
   * @param session - The session whose disposal opens.
   * @returns Whether the table held the session: a disposal that finds it gone has run already and does nothing more.
   */
  beginDisposal(session: Session): boolean {
    if (!this.holds(session)) {
      return false
    }

    this.remove(session.sessionIdentifier)
    releaseControlPointAnswers(this.service, session.connection)

    return true
  }

  /**
   * Ends the session registered under an identifier through the exit. An identifier no registered session carries is ignored.
   * @param sessionIdentifier - The session's identifier.
   * @param reason - Why the session ends, for the debug event.
   */
  async end(sessionIdentifier: string, reason: string): Promise<void> {
    const session = this.sessions.get(sessionIdentifier)

    if (session) {
      await this.exit(session, reason)
    }
  }

  /**
   * Releases every answer the service's control points hold, then starts every session's exit in one turn, over a snapshot of their identifiers. A
   * connection can hold an answer with no session left, which is why the release reaches every connection and not only those whose sessions end here.
   * @param reason - Why the sessions end, for each one's debug event.
   */
  async endAll(reason: string): Promise<void> {
    releaseControlPointAnswers(this.service)
    await Promise.all(this.identifiers().map(sessionIdentifier => this.end(sessionIdentifier, reason)))
  }

  // A connection's close exits each of its sessions over a snapshot of their identifiers: an exit may change the table as it runs, and a session an
  // earlier exit removed is passed over. The entry's last removal takes the listener with it, yet an emit under way still calls a listener that an earlier
  // listener of the same emit removed. A close that finds no entry has no session left to exit and does nothing.
  private handleClosed(connection: HAPConnection): void {
    const entry = this.connections.get(connection)

    if (!entry) {
      return
    }

    for (const sessionIdentifier of Array.from(entry.identifiers)) {
      const session = this.sessions.get(sessionIdentifier)

      if (session) {
        void this.exit(session, 'its connection closed')
      }
    }
  }
}
