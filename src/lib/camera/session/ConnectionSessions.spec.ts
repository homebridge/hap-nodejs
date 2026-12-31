import type { DebugEvent } from '../../util/debug.js'
import type { HAPConnection } from '../../util/eventedhttp.js'
import type { DebugWriter } from '../diagnostics/CameraReporter.js'
import type { SessionBinding, TableSession } from './ConnectionSessions.js'

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { callArguments } from '../../../test-utils/callArguments.js'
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

    assert.equal(sessions.size, 2)
    assert.equal(sessions.get('a'), a)
    assert.equal(sessions.get('c'), undefined)
    assert.equal(sessions.remove('a'), a)
    assert.equal(sessions.remove('a'), undefined)
    assert.equal(sessions.size, 1)
    assert.deepEqual(sessions.identifiers(), ['b'])
    assert.deepEqual(identifiers, ['a', 'b'])
  })

  it('holds one close listener and one listener slot per connection until its last session leaves', () => {
    const { sessions } = table()
    const connection = buildEmitterConnection()
    const limit = connection.getMaxListeners()

    sessions.add(session('a', connection))
    sessions.add(session('b', connection))

    assert.equal(connection.listenerCount('closed'), 1)
    assert.equal(connection.getMaxListeners(), limit + 1)

    sessions.remove('a')

    assert.equal(connection.listenerCount('closed'), 1)
    assert.equal(connection.getMaxListeners(), limit + 1)

    sessions.remove('b')

    assert.equal(connection.listenerCount('closed'), 0)
    assert.equal(connection.getMaxListeners(), limit)
  })

  it('hands each session of a closing connection and none of another to a callback that removes it', () => {
    const closed = mock.fn<(sessionIdentifier: string, session: TableSession) => void>()
    const { sessions } = table()
    const closing = buildEmitterConnection()
    const other = buildEmitterConnection()
    const a1 = session('a1', closing, closed)
    const a2 = session('a2', closing, closed)

    closed.mock.mockImplementation((sessionIdentifier) => {
      sessions.remove(sessionIdentifier)
    })
    sessions.add(a1)
    sessions.add(a2)
    sessions.add(session('b1', other, closed))
    closing.emit('closed')

    assert.deepEqual(callArguments(closed).map(([sessionIdentifier, each, ...rest]) => [
      sessionIdentifier,
      [a1, a2].indexOf(each),
      ...rest,
    ]), [
      ['a1', 0],
      ['a2', 1],
    ])
    assert.deepEqual(sessions.identifiers(), ['b1'])
    assert.equal(closing.listenerCount('closed'), 0)
    assert.equal(other.listenerCount('closed'), 1)
  })

  it('skips a session of a closing connection that an earlier callback removed', () => {
    const closed = mock.fn<(sessionIdentifier: string, session: TableSession) => void>()
    const { sessions } = table()
    const connection = buildEmitterConnection()
    const a1 = session('a1', connection, closed)

    closed.mock.mockImplementation(() => {
      for (const sessionIdentifier of sessions.identifiers()) {
        sessions.remove(sessionIdentifier)
      }
    })
    sessions.add(a1)
    sessions.add(session('a2', connection, closed))
    connection.emit('closed')

    assert.deepEqual(callArguments(closed).map(([sessionIdentifier, each, ...rest]) => [sessionIdentifier, each === a1, ...rest]), [
      ['a1', true],
    ])
    assert.equal(sessions.size, 0)
  })

  it('refuses a second session under a registered identifier and leaves the table as it was', () => {
    const { sessions } = table()
    const first = buildEmitterConnection()
    const second = buildEmitterConnection()
    const a = session('a', first)

    const refusal = new Error('The session identifier a is registered already, and the table refuses a second session under it.')
    sessions.add(a)

    assert.throws(() => sessions.add(session('a', second)), (thrown: unknown) => isDeepStrictEqual(thrown, refusal))
    assert.equal(sessions.get('a'), a)
    assert.deepEqual(sessions.identifiers(), ['a'])
    assert.equal(first.listenerCount('closed'), 1)
    assert.equal(second.listenerCount('closed'), 0)
  })

  it('serves a connection that is alive until the table is marked destroyed, and never a connection that closed', () => {
    const { sessions } = table()
    const connection = buildEmitterConnection()
    const closed = buildEmitterConnection()

    closed.emit('closed')

    assert.equal(sessions.serves(connection), true)
    assert.equal(sessions.serves(closed), false)

    sessions.markDestroyed()

    assert.equal(sessions.serves(connection), false)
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

      assert.equal(sessions.serves(opener), true)
      assert.equal(sessions.liveSession('a', opener), a)
      assert.equal(sessions.liveSession('a', other), undefined)
      assert.equal(sessions.liveSession('b', opener), undefined)

      const alive = mock.method(opener, 'isAlive', () => false)

      assert.equal(sessions.serves(opener), false)
      assert.equal(sessions.liveSession('a', opener), undefined)

      alive.mock.restore()
      sessions.markDestroyed()

      assert.equal(sessions.serves(opener), false)
      assert.equal(sessions.liveSession('a', opener), undefined)
      assert.equal(sessions.get('a'), a)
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

    assert.equal(sessions.holds(a), true)
    assert.equal(sessions.beginDisposal(a), true)
    assert.equal(sessions.holds(a), false)
    assert.equal(await controlPoint.handleGetRequest(opener), '')
    assert.equal(await controlPoint.handleGetRequest(other), OTHER_ANSWER)

    await controlPoint.handleSetRequest(ANSWER, opener)

    assert.equal(sessions.beginDisposal(a), false)
    assert.equal(await controlPoint.handleGetRequest(opener), ANSWER)
    assert.equal(await controlPoint.handleGetRequest(other), OTHER_ANSWER)
  })

  it('leaves a later session under the same identifier registered when a replaced session\'s disposal opens again', async () => {
    const { controlPoint, sessions } = table()
    const connection = buildEmitterConnection()
    const replaced = session('a', connection)
    const successor = session('a', connection)

    sessions.add(replaced)

    assert.equal(sessions.beginDisposal(replaced), true)

    sessions.add(successor)
    await controlPoint.handleSetRequest(ANSWER, connection)

    assert.equal(sessions.beginDisposal(replaced), false)
    assert.equal(sessions.get('a'), successor)
    assert.equal(sessions.holds(successor), true)
    assert.equal(await controlPoint.handleGetRequest(connection), ANSWER)
  })

  it('exits each session of a closing connection through the exit, its reason in the line, and none of another connection\'s', () => {
    const { exits, sessions } = table()
    const disposed = mock.fn<(sessionIdentifier: string) => void>()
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

    assert.deepEqual(exits, [
      exitEvent('a1', closing.remoteAddress, 'its connection closed'),
      exitEvent('a2', closing.remoteAddress, 'its connection closed'),
    ])
    assert.deepEqual(callArguments(disposed), [
      ['a1'],
      ['a2'],
    ])
    assert.deepEqual(sessions.identifiers(), ['b1'])
    assert.equal(closing.listenerCount('closed'), 0)
    assert.equal(other.listenerCount('closed'), 1)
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

    assert.equal(sessions.size, 0)
    assert.deepEqual(resolved, [])

    held.resolve()
    await ending

    assert.deepEqual(resolved, ['end'])
  })

  it('prints the exit\'s debug line on a second exit of a session the table has already removed', async () => {
    const { exits, sessions } = table()
    const connection = buildEmitterConnection()
    const a = session('a', connection, (_sessionIdentifier, fixture) => sessions.beginDisposal(fixture))

    sessions.add(a)
    await sessions.exit(a, 'its controller ended it')
    await sessions.exit(a, 'its connection closed')

    assert.equal(sessions.holds(a), false)
    assert.deepEqual(exits, [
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

    assert.doesNotThrow(() => connection.emit('closed'))
    assert.deepEqual(exits, [
      exitEvent('a', connection.remoteAddress, 'its owner ended it'),
    ])
    assert.equal(sessions.size, 0)
    assert.equal(connection.listenerCount('closed'), 1)
  })

  it('releases every answer, a connection\'s without a session among them, before any exit starts, and starts every exit before the first resolves', async () => {
    const { controlPoint, exits, sessions } = table()
    const order: string[] = []
    const releaseAnswers = controlPoint.releaseTransientAnswers.bind(controlPoint)
    // The order lists each release that names no connection and each start, as the call begins. A session's own release names its connection and is left out.
    const release = mock.method(controlPoint, 'releaseTransientAnswers', (connection?: HAPConnection) => {
      if (!connection) {
        order.push('release')
      }

      releaseAnswers(connection)
    })
    const held = deferred()
    const started = mock.fn<(sessionIdentifier: string) => void>((sessionIdentifier) => {
      order.push(`start ${sessionIdentifier}`)
    })
    const finished = mock.fn<(sessionIdentifier: string) => void>()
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

    assert.deepEqual(release.mock.calls[0].arguments, [undefined])
    assert.deepEqual(order, ['release', 'start a', 'start b'])
    assert.deepEqual(callArguments(started), [
      ['a'],
      ['b'],
    ])
    assert.equal(finished.mock.callCount(), 0)
    assert.equal(await controlPoint.handleGetRequest(idle), '')

    held.resolve()
    await ending

    assert.deepEqual(callArguments(finished), [
      ['a'],
      ['b'],
    ])
    assert.deepEqual(exits, [
      exitEvent('a', first.remoteAddress, 'its owner ended it'),
      exitEvent('b', second.remoteAddress, 'its owner ended it'),
    ])
    assert.equal(sessions.size, 0)
  })

  it('gives its opener no listener and no slot for a session bound to its identifier, and exits at that opener\'s close the session bound to it alone',
    () => {
      const closed = mock.fn<(sessionIdentifier: string, session: TableSession) => void>()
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

      closed.mock.mockImplementation((sessionIdentifier) => {
        sessions.remove(sessionIdentifier)
      })
      sessions.add(viewed)

      assert.deepEqual(hold(opener), [0, 0])

      sessions.add(bound)

      assert.deepEqual(hold(opener), [1, 1])

      opener.emit('closed')

      assert.deepEqual(callArguments(closed).map(([sessionIdentifier, each, ...rest]) => [sessionIdentifier, each === bound, ...rest]), [
        ['b', true],
      ])
      assert.equal(sessions.holds(viewed), true)
      assert.deepEqual(hold(opener), [0, 0])
      assert.equal(sessions.remove('a'), viewed)
      assert.deepEqual(hold(opener), [0, 0])

      // Another opener's session bound to it stands while one bound to its identifier comes and goes, its listener and slot untouched.
      sessions.add(session('c', other))
      sessions.add(session('d', other, closed, 'identifier'))
      sessions.remove('d')

      assert.deepEqual(hold(other), [1, 1])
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
    // The session each connection is answered, by the word the row gives it. An object that is no session of the row's own has no word.
    const answers = (sessionIdentifier: string, connections: readonly HAPConnection[]): string[] => connections.map(connection =>
      ['none', 'viewed', 'bound'][[undefined, viewed, bound].indexOf(sessions.liveSession(sessionIdentifier, connection))])

    sessions.add(viewed)
    sessions.add(bound)

    assert.deepEqual(answers('a', [opener, unpaired, paired]), ['viewed', 'viewed', 'viewed'])
    assert.deepEqual(answers('b', [boundOpener, unpaired, paired, opener]), ['bound', 'none', 'none', 'none'])

    mock.method(opener, 'isAuthenticated', () => true)

    assert.deepEqual(answers('a', [opener, unpaired, paired]), ['viewed', 'viewed', 'viewed'])

    opener.emit('closed')

    assert.deepEqual(answers('a', [opener, unpaired, paired]), ['none', 'viewed', 'viewed'])

    mock.method(unpaired, 'isAlive', () => false)

    assert.deepEqual(answers('a', [unpaired, paired]), ['none', 'viewed'])

    sessions.markDestroyed()

    assert.deepEqual(answers('a', [paired]), ['none'])
    assert.deepEqual(answers('b', [boundOpener]), ['none'])
  })

  it('releases no answer at the disposal of a session bound to its identifier, its opener\'s and another connection\'s each held until that connection '
    + 'closes, and every answer as every session ends', async () => {
    const { controlPoint, sessions } = table()
    const opener = buildEmitterConnection('IPv6', { paired: false })
    const other = buildEmitterConnection('IPv6', { paired: false })
    const last = buildEmitterConnection('IPv6', { paired: false })
    const disposed = mock.fn<(sessionIdentifier: string) => void>()
    const viewed = session('a', opener, undefined, 'identifier')
    const ended = session('b', last, sessionIdentifier => disposed(sessionIdentifier), 'identifier')

    sessions.add(viewed)
    await controlPoint.handleSetRequest(ANSWER, opener)
    await controlPoint.handleSetRequest(OTHER_ANSWER, other)

    assert.equal(sessions.beginDisposal(viewed), true)
    assert.equal(sessions.beginDisposal(viewed), false)
    assert.equal(await controlPoint.handleGetRequest(opener), ANSWER)
    assert.equal(await controlPoint.handleGetRequest(other), OTHER_ANSWER)

    other.emit('closed')

    assert.equal(await controlPoint.handleGetRequest(other), '')
    assert.equal(await controlPoint.handleGetRequest(opener), ANSWER)

    opener.emit('closed')

    assert.equal(await controlPoint.handleGetRequest(opener), '')

    sessions.add(ended)
    await controlPoint.handleSetRequest(ANSWER, last)

    const ending = sessions.endAll('its owner ended it')

    assert.equal(await controlPoint.handleGetRequest(last), '')
    assert.deepEqual(callArguments(disposed), [
      ['b'],
    ])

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

    assert.deepEqual(exits, [
      exitEvent('a', '192.0.2.41', 'its controller ended it'),
    ])
  })
})
