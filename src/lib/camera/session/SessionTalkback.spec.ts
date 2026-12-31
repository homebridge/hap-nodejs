import type { Mock } from 'node:test'

import type { TalkbackSink, Talker } from '../StreamingOptions.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { afterEach, describe, it, mock } from 'node:test'

import { detachedReporter } from '../../../test-utils/reporterFixtures.js'
import { afterRow } from '../../../test-utils/runner/afterRow.js'
import { deferred, settle } from '../../../test-utils/settle.js'
import { keepingSink } from '../../../test-utils/talkbackSink.js'
import { DisposableStack } from '../../util/disposableStack.js'
import { SessionTalkback } from './SessionTalkback.js'

// The words the rows' talkback names its session by, the session's identifier, and the UUID of the sensor its talker talks on, each made up.
const SESSION_IDENTIFIER = '6f1e2d3c-4b5a-4968-8796-a5b4c3d2e1f0'
const SESSION = `multi-tier session ${SESSION_IDENTIFIER}`
const SENSOR_UUID = '3a9e8d7c-6b5a-4f49-8e3d-2c1b0a9f8e7d'

// The line a promise answer declines talkback with.
const DECLINED = `MultiTierStreamingDelegate answered talkbackStarted with a promise rather than a sink, and talkback is declined for ${SESSION}.`

// The line an answer with no write function declines talkback with.
const NO_WRITE = `MultiTierStreamingDelegate answered talkbackStarted with a sink that has no write function, and talkback is declined for ${SESSION}.`

// The sentence a talker's failed cleanup is logged under.
const TALKER_FAILURE = `MultiTierStreamingDelegate failed to end the talkback of ${SESSION}`

// A session's talkback over a stack of the row's own, which stands for the session's, its exit begun once the row says so.
interface Harness {
  readonly ending: { begun: boolean }
  readonly stack: DisposableStack
  readonly start: Mock<(talker: Talker) => TalkbackSink | undefined>
  readonly talkback: SessionTalkback
}

// The row's answer is handed the session's ending mark and the talker. An answer can register on its talker and begin the session's exit inside the
// start.
function harness(answer: (ending: { begun: boolean }, talker: Talker) => TalkbackSink | undefined): Harness {
  const ending = { begun: false }
  const stack = new DisposableStack()
  const start = mock.fn((talker: Talker) => answer(ending, talker))

  return {
    ending,
    stack,
    start,
    talkback: new SessionTalkback({
      defer: release => stack.defer(release),
      ended: () => ending.begun,
      reporter: detachedReporter(),
      sensorUUID: SENSOR_UUID,
      session: SESSION,
      sessionIdentifier: SESSION_IDENTIFIER,
      start,
    }),
  }
}

// A talkback packet the rows hand on, its octets patterned from a seed.
function packet(seed: number): Buffer {
  return Buffer.alloc(20, seed)
}

// Every line the rows' console.error is handed, each as one string.
function errorLines(): string[] {
  const lines: string[] = []

  mock.method(console, 'error', (...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  })

  return lines
}

afterEach(() => {
  mock.reset()
})

describe('sessionTalkback', () => {
  it('starts the sink at the first write and hands it each packet, the very buffer written', () => {
    const { packets, sink } = keepingSink()
    const { start, talkback } = harness(() => sink)
    const written = [
      packet(1),
      packet(2),
      packet(3),
    ]

    assert.equal(talkback.closed, false)
    assert.equal(start.mock.callCount(), 0)

    for (const each of written) {
      talkback.write(each)
    }

    assert.equal(start.mock.callCount(), 1)
    assert.equal(packets.length, written.length)
    assert.equal(packets.every((each, index) => each === written[index]), true)
    assert.equal(talkback.closed, false)
  })

  it('declines talkback for an answer of undefined, a promise, a throw and a then that throws, asking once and logging a promise once in the session\'s '
    + 'words', async () => {
    const lines = errorLines()
    const promised = keepingSink()
    const thenThrows = keepingSink()
    const answers: (() => TalkbackSink | undefined)[] = [
      () => undefined,
      () => Promise.resolve(promised.sink) as unknown as TalkbackSink,
      () => {
        throw new Error('The plugin failed to start talkback.')
      },
      () => Object.defineProperty({ ...thenThrows.sink }, 'then', {
        get: () => {
          throw new Error('The answer\'s then cannot be read.')
        },
      }),
    ]

    for (const answer of answers) {
      const { stack, start, talkback } = harness(answer)

      talkback.write(packet(1))
      talkback.write(packet(2))
      stack.dispose()

      assert.equal(start.mock.callCount(), 1)
      assert.equal(talkback.closed, true)
    }

    await settle()

    assert.equal(promised.sink.write.mock.callCount(), 0)
    assert.equal(thenThrows.sink.write.mock.callCount(), 0)
    assert.deepEqual(lines, [
      `MultiTierStreamingDelegate answered talkbackStarted with a promise rather than a sink, and talkback is declined for ${SESSION}.`,
      lines[1],
      lines[2],
    ])
    assert.ok(lines[1].includes('MultiTierStreamingDelegate failed to start talkback: Error: The plugin failed to start talkback.'))
    assert.ok(lines[2].includes('MultiTierStreamingDelegate failed to start talkback: Error: The answer\'s then cannot be read.'))
  })

  it('logs the first write that throws or rejects as it happens and counts the rest in the one closing line, writing on after each', async () => {
    const lines = errorLines()
    const { packets, sink } = keepingSink()
    const { talkback } = harness(() => sink)

    sink.write.mock.mockImplementationOnce(() => {
      throw new Error('The sink failed to write.')
    }, sink.write.mock.callCount())
    sink.write.mock.mockImplementationOnce(async () => Promise.reject(new Error('The sink failed to write later.')), sink.write.mock.callCount() + 1)
    sink.write.mock.mockImplementationOnce(() => {
      throw new Error('The sink failed to write again.')
    }, sink.write.mock.callCount() + 2)

    for (const seed of [1, 2, 3, 4]) {
      talkback.write(packet(seed))
    }

    await settle()
    talkback.logFailedWrites()

    assert.equal(sink.write.mock.callCount(), 4)
    assert.deepEqual(packets, [
      packet(4),
    ])
    assert.deepEqual(lines, [
      lines[0],
      `TalkbackSink failed 2 more writes before ${SESSION} ended.`,
    ])
    assert.ok(lines[0].includes('TalkbackSink failed to write a packet: Error: The sink failed to write.'))
  })

  it('ends the sink once at the session\'s end, ahead of what the stack held before the start, and starts and writes nothing after', () => {
    const kept = keepingSink()
    const { stack, start, talkback } = harness((_, talker) => kept.start(talker))
    const released: string[] = []

    stack.defer(() => released.push('registered before the start'))
    kept.release.mock.mockImplementation(() => {
      released.push('the talker\'s release')
    })
    talkback.write(packet(1))
    stack.dispose()

    assert.deepEqual(released, ['the talker\'s release', 'registered before the start'])
    assert.equal(talkback.closed, true)

    talkback.write(packet(2))

    assert.equal(start.mock.callCount(), 1)
    assert.equal(kept.release.mock.callCount(), 1)
    assert.deepEqual(kept.packets, [
      packet(1),
    ])
  })

  it('ends a started sink once at its own end, a second end and the session\'s teardown after it ending nothing more', () => {
    const kept = keepingSink()
    const { stack, start, talkback } = harness((_, talker) => kept.start(talker))

    talkback.write(packet(1))
    talkback.end()

    assert.equal(kept.release.mock.callCount(), 1)
    assert.equal(talkback.closed, true)

    talkback.end()
    stack.dispose()
    talkback.write(packet(2))

    assert.equal(kept.release.mock.callCount(), 1)
    assert.equal(start.mock.callCount(), 1)
    assert.deepEqual(kept.packets, [
      packet(1),
    ])
  })

  it('closes a talkback ended before its first write, a later write starting nothing', () => {
    const kept = keepingSink()
    const { stack, start, talkback } = harness((_, talker) => kept.start(talker))

    talkback.end()

    assert.equal(talkback.closed, true)
    assert.equal(talkback.write(packet(1)), false)

    stack.dispose()

    assert.equal(start.mock.callCount(), 0)
    assert.equal(kept.sink.write.mock.callCount(), 0)
    assert.equal(kept.release.mock.callCount(), 0)
  })

  it('answers whether each write reached a sink: one whose write throws or rejects among them, and neither a closed talkback\'s nor the declined one\'s', async () => {
    errorLines()

    const { packets, sink } = keepingSink()
    const { talkback } = harness(() => sink)
    const declined = harness(() => undefined).talkback

    sink.write.mock.mockImplementationOnce(() => {
      throw new Error('The sink failed to write.')
    }, sink.write.mock.callCount())
    sink.write.mock.mockImplementationOnce(async () => Promise.reject(new Error('The sink failed to write later.')), sink.write.mock.callCount() + 1)

    assert.deepEqual([1, 2, 3].map(seed => talkback.write(packet(seed))), [true, true, true])

    talkback.end()

    assert.equal(talkback.write(packet(4)), false)
    assert.deepEqual([5, 6].map(seed => declined.write(packet(seed))), [false, false])

    await settle()

    assert.equal(sink.write.mock.callCount(), 3)
    assert.deepEqual(packets, [
      packet(3),
    ])
  })

  it('ends at once and writes nothing to a sink started inside a session exit already begun, ending the session inside the start among them', () => {
    const kept = keepingSink()
    const { stack, start, talkback } = harness((ending, talker) => {
      ending.begun = true

      return kept.start(talker)
    })
    const defer = mock.method(stack, 'defer')

    talkback.write(packet(1))
    talkback.write(packet(2))

    assert.equal(start.mock.callCount(), 1)
    assert.equal(kept.release.mock.callCount(), 1)
    assert.equal(kept.sink.write.mock.callCount(), 0)
    assert.equal(defer.mock.callCount(), 0)
    assert.equal(talkback.closed, true)
  })

  it('joins a rejection that settles after the closing line to no line, and logs one that is the session\'s first failure then', async () => {
    const lines = errorLines()
    const counted = keepingSink()
    const first = keepingSink()
    const late = deferred<void>()
    const firstLate = deferred<void>()
    const countedTalkback = harness(() => counted.sink).talkback
    const firstTalkback = harness(() => first.sink).talkback

    counted.sink.write.mock.mockImplementationOnce(() => {
      throw new Error('The sink failed to write.')
    }, counted.sink.write.mock.callCount())
    counted.sink.write.mock.mockImplementationOnce(async () => late.promise, counted.sink.write.mock.callCount() + 1)
    first.sink.write.mock.mockImplementationOnce(async () => firstLate.promise)
    countedTalkback.write(packet(1))
    countedTalkback.write(packet(2))
    firstTalkback.write(packet(3))
    countedTalkback.logFailedWrites()
    firstTalkback.logFailedWrites()

    assert.equal(lines.length, 1)
    assert.ok(lines[0].includes('TalkbackSink failed to write a packet: Error: The sink failed to write.'))

    late.reject(new Error('The sink failed after the closing line.'))
    firstLate.reject(new Error('The sink failed first, after the closing line.'))
    await settle()

    assert.equal(lines.length, 2)
    assert.ok(lines[0].includes('TalkbackSink failed to write a packet: Error: The sink failed to write.'))
    assert.ok(lines[1].includes('TalkbackSink failed to write a packet: Error: The sink failed first, after the closing line.'))
  })

  it('declines an answer of nothing, undefined and null among them, with no line, releasing what the call registered before the write returns', () => {
    const lines = errorLines()
    // Each falsy answer a plugin written in JavaScript can give, cast past the contract's types.
    const answers = [undefined, null, false, 0, ''] as unknown as (TalkbackSink | undefined)[]

    for (const answer of answers) {
      const release = mock.fn<() => void>()
      const { stack, start, talkback } = harness((_, talker) => {
        talker.defer(release)

        return answer
      })

      assert.equal(talkback.write(packet(1)), false)
      assert.equal(release.mock.callCount(), 1)
      assert.equal(talkback.closed, true)

      talkback.write(packet(2))
      stack.dispose()

      assert.equal(start.mock.callCount(), 1)
      assert.equal(release.mock.callCount(), 1)
    }

    assert.deepEqual(lines, [])
  })

  it('declines a call that throws and an answer whose then throws when read, logging each as the call\'s failure, and releases what the call registered '
    + 'before the throw', () => {
    const lines = errorLines()
    const { sink } = keepingSink()
    const answers: (() => TalkbackSink)[] = [
      () => {
        throw new Error('The plugin failed to start talkback.')
      },
      () => Object.defineProperty({ ...sink }, 'then', {
        get: () => {
          throw new Error('The answer\'s then cannot be read.')
        },
      }),
    ]
    const releases = answers.map(() => mock.fn<() => void>())

    for (const [index, answer] of answers.entries()) {
      const { start, talkback } = harness((_, talker) => {
        talker.use({ [Symbol.dispose]: releases[index] })

        return answer()
      })

      assert.equal(talkback.write(packet(1)), false)
      assert.equal(talkback.write(packet(2)), false)
      assert.equal(start.mock.callCount(), 1)
      assert.equal(talkback.closed, true)
    }

    assert.deepEqual(releases.map(release => release.mock.callCount()), [1, 1])
    assert.equal(sink.write.mock.callCount(), 0)
    assert.equal(lines.length, 2)
    assert.ok(lines[0].includes('MultiTierStreamingDelegate failed to start talkback: Error: The plugin failed to start talkback.'))
    assert.ok(lines[1].includes('MultiTierStreamingDelegate failed to start talkback: Error: The answer\'s then cannot be read.'))
  })

  it('declines a promise with one line, writing nothing it resolves to, releases what its function registered in the call at once and what it registers '
    + 'after the decline in a microtask of its own, and logs a rejected promise, leaving no rejection unhandled', async () => {
    const lines = errorLines()
    const unhandled = mock.fn<(reason: unknown) => void>()

    process.on('unhandledRejection', unhandled)
    afterRow(() => {
      process.off('unhandledRejection', unhandled)
    })

    const { sink } = keepingSink()
    const opened = deferred<void>()
    const order: string[] = []
    const early = mock.fn<() => void>()
    const late = mock.fn<() => void>(() => {
      order.push('the late release')
    })
    // An async talkbackStarted answers a promise the contract's types refuse, which is why each answer is cast past them.
    const resolving = harness(((_: unknown, talker: Talker) => (async () => {
      talker.defer(early)
      await opened.promise
      talker.defer(late)
      order.push('the line after the late registration')

      return sink
    })()) as unknown as (ending: { begun: boolean }, talker: Talker) => TalkbackSink)

    assert.equal(resolving.talkback.write(packet(1)), false)
    assert.equal(early.mock.callCount(), 1)
    assert.equal(late.mock.callCount(), 0)
    assert.equal(resolving.talkback.closed, true)

    opened.resolve()
    await settle()

    assert.deepEqual(order, ['the line after the late registration', 'the late release'])

    const rejecting = harness((async () => Promise.reject(new Error('The decoder would not start.'))) as unknown as () => TalkbackSink)

    assert.equal(rejecting.talkback.write(packet(2)), false)

    await settle()
    resolving.talkback.write(packet(3))
    resolving.stack.dispose()
    rejecting.stack.dispose()

    assert.deepEqual([
      early.mock.callCount(),
      late.mock.callCount(),
      resolving.start.mock.callCount(),
      rejecting.start.mock.callCount(),
      sink.write.mock.callCount(),
      unhandled.mock.callCount(),
    ], [1, 1, 1, 1, 0, 0])
    assert.deepEqual(lines, [
      DECLINED,
      DECLINED,
      lines[2],
    ])
    assert.ok(lines[2].includes('MultiTierStreamingDelegate failed to start talkback: Error: The decoder would not start.'))
  })

  it('writes a sink with write alone each packet, logging nothing at its start or its end and throwing nothing', async () => {
    const lines = errorLines()
    const written: Buffer[] = []
    const plain: TalkbackSink = {
      write: (each) => {
        written.push(each)
      },
    }
    const { stack, talkback } = harness(() => plain)

    talkback.write(packet(1))
    talkback.write(packet(2))

    assert.doesNotThrow(() => {
      talkback.end()
      stack.dispose()
    })

    await settle()

    assert.deepEqual([written, lines], [
      [
        packet(1),
        packet(2),
      ],
      [],
    ])
  })

  it('never disposes a sink that carries a dispose method and is not registered on its talker, logging nothing', async () => {
    const lines = errorLines()
    const sink = {
      [Symbol.asyncDispose]: mock.fn<() => Promise<void>>(async () => undefined),
      [Symbol.dispose]: mock.fn<() => void>(),
      write: mock.fn<TalkbackSink['write']>(),
    }
    const { stack, talkback } = harness(() => sink)

    talkback.write(packet(1))
    talkback.end()
    stack.dispose()
    await settle()

    assert.deepEqual([
      sink.write.mock.callCount(),
      sink[Symbol.asyncDispose].mock.callCount(),
      sink[Symbol.dispose].mock.callCount(),
      lines,
    ], [1, 0, 0, []])
  })

  it('declines an answer with no write function, logging the line once for each, and releases what the call registered', () => {
    const lines = errorLines()
    // Each answer a plugin written in JavaScript can give with no write function, cast past the contract's types.
    const answers = [
      {},
      { write: 'a decoder' },
      7,
    ] as unknown as TalkbackSink[]
    const releases = answers.map(() => mock.fn<() => void>())

    for (const [index, answer] of answers.entries()) {
      const { stack, start, talkback } = harness((_, talker) => {
        talker.defer(releases[index])

        return answer
      })

      assert.equal(talkback.write(packet(1)), false)
      assert.equal(talkback.write(packet(2)), false)

      stack.dispose()

      assert.equal(start.mock.callCount(), 1)
      assert.equal(talkback.closed, true)
    }

    assert.deepEqual(releases.map(release => release.mock.callCount()), [1, 1, 1])
    assert.deepEqual(lines, [NO_WRITE, NO_WRITE, NO_WRITE])
  })

  it('hands each start a frozen talker of its own, whose own keys are defer, sensorUUID and use alone, sensorUUID the sensor\'s, use answering its value', () => {
    const talkers: Talker[] = []
    const { sink } = keepingSink()
    const answer = (_: unknown, talker: Talker): TalkbackSink => {
      talkers.push(talker)

      return sink
    }

    harness(answer).talkback.write(packet(1))
    harness(answer).talkback.write(packet(2))

    const [talker, other] = talkers
    const disposable = {
      [Symbol.dispose]: mock.fn<() => void>(),
    }

    assert.equal(talkers.length, 2)
    assert.notEqual(other, talker)
    assert.equal(Object.isFrozen(talker), true)
    assert.deepEqual(Reflect.ownKeys(talker), ['defer', 'sensorUUID', 'use'])
    assert.equal(talker.sensorUUID, SENSOR_UUID)
    assert.equal(talker.use(disposable), disposable)
  })

  it('logs a talker\'s cleanup that throws and one that rejects once each under the talker\'s sentence, calling every other cleanup', async () => {
    const lines = errorLines()
    const called: string[] = []
    const { sink } = keepingSink()
    const { stack, talkback } = harness((_, talker) => {
      talker.defer(() => called.push('the oldest cleanup'))
      talker.defer(() => {
        throw new Error('The decoder would not stop.')
      })
      talker.use({
        [Symbol.asyncDispose]: async () => {
          throw new Error('The decoder would not close.')
        },
      })

      return sink
    })

    talkback.write(packet(1))
    stack.dispose()
    await settle()

    assert.deepEqual(called, ['the oldest cleanup'])
    assert.equal(lines.length, 2)
    assert.ok(lines[0].includes(`${TALKER_FAILURE}: Error: The decoder would not stop.`))
    assert.ok(lines[1].includes(`${TALKER_FAILURE}: Error: The decoder would not close.`))
  })
})
