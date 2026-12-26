import type { DebugEvent } from '../../util/debug.js'
import type { HAPConnection } from '../../util/eventedhttp.js'
import type { DebugWriter } from '../diagnostics/CameraReporter.js'
import type { SessionBinding, TableSession } from './ConnectionSessions.js'

import { describe, it } from 'node:test'

import { expect, vi } from 'vitest'

import { buildEmitterConnection } from '../../../test-utils/connectionFixtures.js'
import { deferred, settle } from '../../../test-utils/settle.js'
import { Characteristic, Formats, Perms } from '../../Characteristic.js'
import { Service } from '../../Service.js'
import * as uuid from '../../util/uuid.js'
import { ConnectionSessions } from './ConnectionSessions.js'

// The word the exit's line names a session by here.
const KIND = 'fixture'

// The answers the rows' connections hold on the control point, each a value the control point's handler answers its writer with.
const ANSWER = 'AQA='
const OTHER_ANSWER = 'AgA='

// A table over a service with one transient control point, whose handler answers each write with the value written, which means a connection that writes holds that
// answer, and over a debug writer that records each event the exit writes.
function table(): { controlPoint: Characteristic, exits: DebugEvent[], sessions: ConnectionSessions<TableSession> } {
  const service = new Service('Session Table', uuid.generate('ConnectionSessions'))
  const controlPoint = service.addCharacteristic(new Characteristic('Control Point', uuid.generate('ConnectionSessions control point'), {
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    transient: true,
  }))
  const exits: DebugEvent[] = []
  const debug: DebugWriter = (kind, build) => {
    exits.push({
      ...build(),
      kind,
    })
  }

  controlPoint.onSet(value => value)

  return {
    controlPoint,
    exits,
    sessions: new ConnectionSessions<TableSession>(service, debug, KIND),
  }
}

// The debug event the exit writes for a session, its sentence naming the session by the table's word.
function exitEvent(sessionIdentifier: string, remoteAddress: string, reason: string): DebugEvent {
  return {
    kind: 'session-ending',
    reason,
    remoteAddress,
    sentence: `Ending ${KIND} session ${sessionIdentifier} from ${remoteAddress}: ${reason}.`,
    sessionIdentifier,
  }
}

// A session on a connection, bound to it unless a row binds it to its identifier, whose disposal hands the row's callback its identifier and the session.
function session(
  sessionIdentifier: string,
  connection: HAPConnection,
  disposed: (sessionIdentifier: string, session: TableSession) => unknown = () => undefined,
  binding: SessionBinding = 'connection',
): TableSession {
  const fixture: TableSession = {
    sessionIdentifier,
    connection,
    binding,
    [Symbol.asyncDispose]: async () => {
      await disposed(sessionIdentifier, fixture)
    },
  }

  return fixture
}

describe('connectionSessions', () => {
  it('adds, gets and removes sessions and reports their count and identifiers', () => {
    const { sessions } = table()
    const connection = buildEmitterConnection()
    const a = session('a', connection)
    const b = session('b', connection)

    sessions.add(a)
    sessions.add(b)
    const identifiers = sessions.identifiers()

    expect(sessions.size).toBe(2)
    expect(sessions.get('a')).toBe(a)
    expect(sessions.get('c')).toBeUndefined()
    expect(sessions.remove('a')).toBe(a)
    expect(sessions.remove('a')).toBeUndefined()
    expect(sessions.size).toBe(1)
    expect(sessions.identifiers()).toEqual(['b'])
    expect(identifiers).toEqual(['a', 'b'])
  })

  it('holds one close listener and one listener slot per connection until its last session leaves', () => {
    const { sessions } = table()
    const connection = buildEmitterConnection()
    const limit = connection.getMaxListeners()

    sessions.add(session('a', connection))
    sessions.add(session('b', connection))

    expect(connection.listenerCount('closed')).toBe(1)
    expect(connection.getMaxListeners()).toBe(limit + 1)

    sessions.remove('a')

    expect(connection.listenerCount('closed')).toBe(1)
    expect(connection.getMaxListeners()).toBe(limit + 1)

    sessions.remove('b')

    expect(connection.listenerCount('closed')).toBe(0)
    expect(connection.getMaxListeners()).toBe(limit)
  })

  it('hands each session of a closing connection and none of another to a callback that removes it', () => {
    const closed = vi.fn<(sessionIdentifier: string, session: TableSession) => void>()
    const { sessions } = table()
    const closing = buildEmitterConnection()
    const other = buildEmitterConnection()
    const a1 = session('a1', closing, closed)
    const a2 = session('a2', closing, closed)

    closed.mockImplementation((sessionIdentifier) => {
      sessions.remove(sessionIdentifier)
    })
    sessions.add(a1)
    sessions.add(a2)
    sessions.add(session('b1', other, closed))
    closing.emit('closed')

    expect(closed.mock.calls).toEqual([
      ['a1', a1],
      ['a2', a2],
    ])
    expect(sessions.identifiers()).toEqual(['b1'])
    expect(closing.listenerCount('closed')).toBe(0)
    expect(other.listenerCount('closed')).toBe(1)
  })

  it('skips a session of a closing connection that an earlier callback removed', () => {
    const closed = vi.fn<(sessionIdentifier: string, session: TableSession) => void>()
    const { sessions } = table()
    const connection = buildEmitterConnection()
    const a1 = session('a1', connection, closed)

    closed.mockImplementation(() => {
      for (const sessionIdentifier of sessions.identifiers()) {
        sessions.remove(sessionIdentifier)
      }
    })
    sessions.add(a1)
    sessions.add(session('a2', connection, closed))
    connection.emit('closed')

    expect(closed).toHaveBeenCalledExactlyOnceWith('a1', a1)
    expect(sessions.size).toBe(0)
  })

  it('refuses a second session under a registered identifier and leaves the table as it was', () => {
    const { sessions } = table()
    const first = buildEmitterConnection()
    const second = buildEmitterConnection()
    const a = session('a', first)

    const refusal = new Error('The session identifier a is registered already, and the table refuses a second session under it.')
    sessions.add(a)

    expect(() => sessions.add(session('a', second))).toThrow(refusal)
    expect(sessions.get('a')).toBe(a)
    expect(sessions.identifiers()).toEqual(['a'])
    expect(first.listenerCount('closed')).toBe(1)
    expect(second.listenerCount('closed')).toBe(0)
  })

  it('serves a connection that is alive until the table is marked destroyed, and never a connection that closed', () => {
    const { sessions } = table()
    const connection = buildEmitterConnection()
    const closed = buildEmitterConnection()

    closed.emit('closed')

    expect(sessions.serves(connection)).toBe(true)
    expect(sessions.serves(closed)).toBe(false)

    sessions.markDestroyed()

    expect(sessions.serves(connection)).toBe(false)
  })

  // An unpaired opener is one a server in insecure mode lets through: alive, and never authenticated.
  for (const { kind, paired } of [
    { kind: 'a paired', paired: true },
    { kind: 'an unpaired', paired: false },
  ]) {
    it(`serves ${kind} opener that is alive and answers it its session alone, and serves nobody and answers nobody once its opener is not alive or the `
      + 'table is marked destroyed', () => {
      const { sessions } = table()
      const opener = buildEmitterConnection('IPv6', { paired })
      const other = buildEmitterConnection()
      const a = session('a', opener)

      sessions.add(a)

      expect(sessions.serves(opener)).toBe(true)
      expect(sessions.liveSession('a', opener)).toBe(a)
      expect(sessions.liveSession('a', other)).toBeUndefined()
      expect(sessions.liveSession('b', opener)).toBeUndefined()

      const alive = vi.spyOn(opener, 'isAlive').mockReturnValue(false)

      expect(sessions.serves(opener)).toBe(false)
      expect(sessions.liveSession('a', opener)).toBeUndefined()

      alive.mockRestore()
      sessions.markDestroyed()

      expect(sessions.serves(opener)).toBe(false)
      expect(sessions.liveSession('a', opener)).toBeUndefined()
      expect(sessions.get('a')).toBe(a)
    })
  }

  it('opens a disposal once, releasing its connection\'s answer then and nothing after, and leaves another connection\'s answer held', async () => {
    const { controlPoint, sessions } = table()
    const opener = buildEmitterConnection()
    const other = buildEmitterConnection()
    const a = session('a', opener)

    sessions.add(a)
    await controlPoint.handleSetRequest(ANSWER, opener)
    await controlPoint.handleSetRequest(OTHER_ANSWER, other)

    expect(sessions.holds(a)).toBe(true)
    expect(sessions.beginDisposal(a)).toBe(true)
    expect(sessions.holds(a)).toBe(false)
    await expect(controlPoint.handleGetRequest(opener)).resolves.toBe('')
    await expect(controlPoint.handleGetRequest(other)).resolves.toBe(OTHER_ANSWER)

    await controlPoint.handleSetRequest(ANSWER, opener)

    expect(sessions.beginDisposal(a)).toBe(false)
    await expect(controlPoint.handleGetRequest(opener)).resolves.toBe(ANSWER)
    await expect(controlPoint.handleGetRequest(other)).resolves.toBe(OTHER_ANSWER)
  })

  it('leaves a later session under the same identifier registered when a replaced session\'s disposal opens again', async () => {
    const { controlPoint, sessions } = table()
    const connection = buildEmitterConnection()
    const replaced = session('a', connection)
    const successor = session('a', connection)

    sessions.add(replaced)

    expect(sessions.beginDisposal(replaced)).toBe(true)

    sessions.add(successor)
    await controlPoint.handleSetRequest(ANSWER, connection)

    expect(sessions.beginDisposal(replaced)).toBe(false)
    expect(sessions.get('a')).toBe(successor)
    expect(sessions.holds(successor)).toBe(true)
    await expect(controlPoint.handleGetRequest(connection)).resolves.toBe(ANSWER)
  })

  it('exits each session of a closing connection through the exit, its reason in the line, and none of another connection\'s', () => {
    const { exits, sessions } = table()
    const disposed = vi.fn<(sessionIdentifier: string) => void>()
    const close = (sessionIdentifier: string, fixture: TableSession): void => {
      if (sessions.beginDisposal(fixture)) {
        disposed(sessionIdentifier)
      }
    }
    const closing = buildEmitterConnection()
    const other = buildEmitterConnection()

    sessions.add(session('a1', closing, close))
    sessions.add(session('a2', closing, close))
    sessions.add(session('b1', other, close))
    closing.emit('closed')

    expect(exits).toEqual([
      exitEvent('a1', closing.remoteAddress, 'its connection closed'),
      exitEvent('a2', closing.remoteAddress, 'its connection closed'),
    ])
    expect(disposed.mock.calls).toEqual([
      ['a1'],
      ['a2'],
    ])
    expect(sessions.identifiers()).toEqual(['b1'])
    expect(closing.listenerCount('closed')).toBe(0)
    expect(other.listenerCount('closed')).toBe(1)
  })

  it('resolves an end only once the session\'s whole disposal has, its promise pending after a settle while the disposal is held', async () => {
    const { sessions } = table()
    const held = deferred()
    const resolved: string[] = []

    sessions.add(session('a', buildEmitterConnection(), async (_sessionIdentifier, fixture) => {
      if (sessions.beginDisposal(fixture)) {
        await held.promise
      }
    }))

    const ending = sessions.end('a', 'its owner ended it').then(() => {
      resolved.push('end')
    })
    await settle()

    expect(sessions.size).toBe(0)
    expect(resolved).toEqual([])

    held.resolve()
    await ending

    expect(resolved).toEqual(['end'])
  })

  it('prints the exit\'s debug line on a second exit of a session the table has already removed', async () => {
    const { exits, sessions } = table()
    const connection = buildEmitterConnection()
    const a = session('a', connection, (_sessionIdentifier, fixture) => sessions.beginDisposal(fixture))

    sessions.add(a)
    await sessions.exit(a, 'its controller ended it')
    await sessions.exit(a, 'its connection closed')

    expect(sessions.holds(a)).toBe(false)
    expect(exits).toEqual([
      exitEvent('a', connection.remoteAddress, 'its controller ended it'),
      exitEvent('a', connection.remoteAddress, 'its connection closed'),
    ])
  })

  it('passes over a connection\'s close once an earlier listener of that close has ended its last session', () => {
    const { exits, sessions } = table()
    const connection = buildEmitterConnection()
    const a = session('a', connection, (_sessionIdentifier, fixture) => sessions.beginDisposal(fixture))

    connection.on('closed', () => void sessions.exit(a, 'its owner ended it'))
    sessions.add(a)

    expect(() => connection.emit('closed')).not.toThrow()
    expect(exits).toEqual([
      exitEvent('a', connection.remoteAddress, 'its owner ended it'),
    ])
    expect(sessions.size).toBe(0)
    expect(connection.listenerCount('closed')).toBe(1)
  })

  it('releases every answer, a connection\'s without a session among them, before any exit starts, and starts every exit before the first resolves', async () => {
    const { controlPoint, exits, sessions } = table()
    const release = vi.spyOn(controlPoint, 'releaseTransientAnswers')
    const held = deferred()
    const started = vi.fn<(sessionIdentifier: string) => void>()
    const finished = vi.fn<(sessionIdentifier: string) => void>()
    const dispose = async (sessionIdentifier: string, fixture: TableSession): Promise<void> => {
      started(sessionIdentifier)

      if (sessions.beginDisposal(fixture)) {
        await held.promise
        finished(sessionIdentifier)
      }
    }
    const idle = buildEmitterConnection()
    const first = buildEmitterConnection()
    const second = buildEmitterConnection()

    sessions.add(session('a', first, dispose))
    sessions.add(session('b', second, dispose))
    await controlPoint.handleSetRequest(ANSWER, idle)

    const ending = sessions.endAll('its owner ended it')

    expect(release.mock.calls[0]).toEqual([undefined])
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(started.mock.invocationCallOrder[0])
    expect(started.mock.calls).toEqual([
      ['a'],
      ['b'],
    ])
    expect(finished).not.toHaveBeenCalled()
    await expect(controlPoint.handleGetRequest(idle)).resolves.toBe('')

    held.resolve()
    await ending

    expect(finished.mock.calls).toEqual([
      ['a'],
      ['b'],
    ])
    expect(exits).toEqual([
      exitEvent('a', first.remoteAddress, 'its owner ended it'),
      exitEvent('b', second.remoteAddress, 'its owner ended it'),
    ])
    expect(sessions.size).toBe(0)
  })

  it('gives its opener no listener and no slot for a session bound to its identifier, and exits at that opener\'s close the session bound to it alone',
    () => {
      const closed = vi.fn<(sessionIdentifier: string, session: TableSession) => void>()
      const { sessions } = table()
      const opener = buildEmitterConnection('IPv6', { paired: false })
      const other = buildEmitterConnection('IPv6', { paired: false })
      const limit = opener.getMaxListeners()
      const viewed = session('a', opener, closed, 'identifier')
      const bound = session('b', opener, closed)
      // A connection's close listeners and its slots past the limit every fixture connection starts with.
      const hold = (connection: HAPConnection): number[] => [
        connection.listenerCount('closed'),
        connection.getMaxListeners() - limit,
      ]

      closed.mockImplementation((sessionIdentifier) => {
        sessions.remove(sessionIdentifier)
      })
      sessions.add(viewed)

      expect(hold(opener)).toEqual([0, 0])

      sessions.add(bound)

      expect(hold(opener)).toEqual([1, 1])

      opener.emit('closed')

      expect(closed.mock.calls).toEqual([
        ['b', bound],
      ])
      expect(sessions.holds(viewed)).toBe(true)
      expect(hold(opener)).toEqual([0, 0])
      expect(sessions.remove('a')).toBe(viewed)
      expect(hold(opener)).toEqual([0, 0])

      // Another opener's session bound to it stands while one bound to its identifier comes and goes, its listener and slot untouched.
      sessions.add(session('c', other))
      sessions.add(session('d', other, closed, 'identifier'))
      sessions.remove('d')

      expect(hold(other)).toEqual([1, 1])
    })

  it('answers a session bound to its identifier to every connection the table serves, its opener before and after it completes Pair Verify and another, '
    + 'paired or not, and a session bound to its connection to that connection alone', () => {
    const { sessions } = table()
    const opener = buildEmitterConnection('IPv6', { paired: false })
    const unpaired = buildEmitterConnection('IPv6', { paired: false })
    const paired = buildEmitterConnection()
    const boundOpener = buildEmitterConnection('IPv6', { paired: false })
    const viewed = session('a', opener, undefined, 'identifier')
    const bound = session('b', boundOpener)
    const answers = (sessionIdentifier: string, connections: readonly HAPConnection[]): (TableSession | undefined)[] => connections.map(connection =>
      sessions.liveSession(sessionIdentifier, connection))

    sessions.add(viewed)
    sessions.add(bound)

    expect(answers('a', [opener, unpaired, paired])).toEqual([viewed, viewed, viewed])
    expect(answers('b', [boundOpener, unpaired, paired, opener])).toEqual([bound, undefined, undefined, undefined])

    vi.spyOn(opener, 'isAuthenticated').mockReturnValue(true)

    expect(answers('a', [opener, unpaired, paired])).toEqual([viewed, viewed, viewed])

    opener.emit('closed')

    expect(answers('a', [opener, unpaired, paired])).toEqual([undefined, viewed, viewed])

    vi.spyOn(unpaired, 'isAlive').mockReturnValue(false)

    expect(answers('a', [unpaired, paired])).toEqual([undefined, viewed])

    sessions.markDestroyed()

    expect(answers('a', [paired])).toEqual([undefined])
    expect(answers('b', [boundOpener])).toEqual([undefined])
  })

  it('releases no answer at the disposal of a session bound to its identifier, its opener\'s and another connection\'s each held until that connection '
    + 'closes, and every answer as every session ends', async () => {
    const { controlPoint, sessions } = table()
    const opener = buildEmitterConnection('IPv6', { paired: false })
    const other = buildEmitterConnection('IPv6', { paired: false })
    const last = buildEmitterConnection('IPv6', { paired: false })
    const disposed = vi.fn<(sessionIdentifier: string) => void>()
    const viewed = session('a', opener, undefined, 'identifier')
    const ended = session('b', last, sessionIdentifier => disposed(sessionIdentifier), 'identifier')

    sessions.add(viewed)
    await controlPoint.handleSetRequest(ANSWER, opener)
    await controlPoint.handleSetRequest(OTHER_ANSWER, other)

    expect(sessions.beginDisposal(viewed)).toBe(true)
    expect(sessions.beginDisposal(viewed)).toBe(false)
    await expect(controlPoint.handleGetRequest(opener)).resolves.toBe(ANSWER)
    await expect(controlPoint.handleGetRequest(other)).resolves.toBe(OTHER_ANSWER)

    other.emit('closed')

    await expect(controlPoint.handleGetRequest(other)).resolves.toBe('')
    await expect(controlPoint.handleGetRequest(opener)).resolves.toBe(ANSWER)

    opener.emit('closed')

    await expect(controlPoint.handleGetRequest(opener)).resolves.toBe('')

    sessions.add(ended)
    await controlPoint.handleSetRequest(ANSWER, last)

    const ending = sessions.endAll('its owner ended it')

    await expect(controlPoint.handleGetRequest(last)).resolves.toBe('')
    expect(disposed).toHaveBeenCalledExactlyOnceWith('b')

    await ending
  })

  it('names its closed opener\'s own remote address in the exit\'s line of a session bound to its identifier', async () => {
    const { exits, sessions } = table()
    const opener = buildEmitterConnection('IPv6', { paired: false })
    const a = session('a', opener, (_sessionIdentifier, fixture) => sessions.beginDisposal(fixture), 'identifier')

    Object.defineProperty(opener, 'remoteAddress', { value: '192.0.2.41' })
    sessions.add(a)
    opener.emit('closed')
    await sessions.exit(a, 'its controller ended it')

    expect(exits).toEqual([
      exitEvent('a', '192.0.2.41', 'its controller ended it'),
    ])
  })
})
