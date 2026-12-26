import type { Mock } from 'vitest'

import type { TalkbackSink, Talker } from '../StreamingOptions.js'

import { Buffer } from 'node:buffer'
import { afterEach, describe, it } from 'node:test'

import { expect, vi } from 'vitest'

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
  const start = vi.fn((talker: Talker) => answer(ending, talker))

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

  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  })

  return lines
}

afterEach(() => {
  vi.restoreAllMocks()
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

    expect(talkback.closed).toBe(false)
    expect(start).not.toHaveBeenCalled()

    for (const each of written) {
      talkback.write(each)
    }

    expect(start).toHaveBeenCalledOnce()
    expect(packets).toHaveLength(written.length)
    expect(packets.every((each, index) => each === written[index])).toBe(true)
    expect(talkback.closed).toBe(false)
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

      expect(start).toHaveBeenCalledOnce()
      expect(talkback.closed).toBe(true)
    }

    await settle()

    expect(promised.sink.write).not.toHaveBeenCalled()
    expect(thenThrows.sink.write).not.toHaveBeenCalled()
    expect(lines).toEqual([
      `MultiTierStreamingDelegate answered talkbackStarted with a promise rather than a sink, and talkback is declined for ${SESSION}.`,
      expect.stringContaining('MultiTierStreamingDelegate failed to start talkback: Error: The plugin failed to start talkback.'),
      expect.stringContaining('MultiTierStreamingDelegate failed to start talkback: Error: The answer\'s then cannot be read.'),
    ])
  })

  it('logs the first write that throws or rejects as it happens and counts the rest in the one closing line, writing on after each', async () => {
    const lines = errorLines()
    const { packets, sink } = keepingSink()
    const { talkback } = harness(() => sink)

    sink.write.mockImplementationOnce(() => {
      throw new Error('The sink failed to write.')
    }).mockImplementationOnce(async () => Promise.reject(new Error('The sink failed to write later.'))).mockImplementationOnce(() => {
      throw new Error('The sink failed to write again.')
    })

    for (const seed of [1, 2, 3, 4]) {
      talkback.write(packet(seed))
    }

    await settle()
    talkback.logFailedWrites()

    expect(sink.write).toHaveBeenCalledTimes(4)
    expect(packets).toEqual([
      packet(4),
    ])
    expect(lines).toEqual([
      expect.stringContaining('TalkbackSink failed to write a packet: Error: The sink failed to write.'),
      `TalkbackSink failed 2 more writes before ${SESSION} ended.`,
    ])
  })

  it('ends the sink once at the session\'s end, ahead of what the stack held before the start, and starts and writes nothing after', () => {
    const kept = keepingSink()
    const { stack, start, talkback } = harness((_, talker) => kept.start(talker))
    const released: string[] = []

    stack.defer(() => released.push('registered before the start'))
    kept.release.mockImplementation(() => {
      released.push('the talker\'s release')
    })
    talkback.write(packet(1))
    stack.dispose()

    expect(released).toEqual(['the talker\'s release', 'registered before the start'])
    expect(talkback.closed).toBe(true)

    talkback.write(packet(2))

    expect(start).toHaveBeenCalledOnce()
    expect(kept.release).toHaveBeenCalledOnce()
    expect(kept.packets).toEqual([
      packet(1),
    ])
  })

  it('ends a started sink once at its own end, a second end and the session\'s teardown after it ending nothing more', () => {
    const kept = keepingSink()
    const { stack, start, talkback } = harness((_, talker) => kept.start(talker))

    talkback.write(packet(1))
    talkback.end()

    expect(kept.release).toHaveBeenCalledOnce()
    expect(talkback.closed).toBe(true)

    talkback.end()
    stack.dispose()
    talkback.write(packet(2))

    expect(kept.release).toHaveBeenCalledOnce()
    expect(start).toHaveBeenCalledOnce()
    expect(kept.packets).toEqual([
      packet(1),
    ])
  })

  it('closes a talkback ended before its first write, a later write starting nothing', () => {
    const kept = keepingSink()
    const { stack, start, talkback } = harness((_, talker) => kept.start(talker))

    talkback.end()

    expect(talkback.closed).toBe(true)
    expect(talkback.write(packet(1))).toBe(false)

    stack.dispose()

    expect(start).not.toHaveBeenCalled()
    expect(kept.sink.write).not.toHaveBeenCalled()
    expect(kept.release).not.toHaveBeenCalled()
  })

  it('answers whether each write reached a sink: one whose write throws or rejects among them, and neither a closed talkback\'s nor the declined one\'s', async () => {
    errorLines()

    const { packets, sink } = keepingSink()
    const { talkback } = harness(() => sink)
    const declined = harness(() => undefined).talkback

    sink.write.mockImplementationOnce(() => {
      throw new Error('The sink failed to write.')
    }).mockImplementationOnce(async () => Promise.reject(new Error('The sink failed to write later.')))

    expect([1, 2, 3].map(seed => talkback.write(packet(seed)))).toEqual([true, true, true])

    talkback.end()

    expect(talkback.write(packet(4))).toBe(false)
    expect([5, 6].map(seed => declined.write(packet(seed)))).toEqual([false, false])

    await settle()

    expect(sink.write).toHaveBeenCalledTimes(3)
    expect(packets).toEqual([
      packet(3),
    ])
  })

  it('ends at once and writes nothing to a sink started inside a session exit already begun, ending the session inside the start among them', () => {
    const kept = keepingSink()
    const { stack, start, talkback } = harness((ending, talker) => {
      ending.begun = true

      return kept.start(talker)
    })
    const defer = vi.spyOn(stack, 'defer')

    talkback.write(packet(1))
    talkback.write(packet(2))

    expect(start).toHaveBeenCalledOnce()
    expect(kept.release).toHaveBeenCalledOnce()
    expect(kept.sink.write).not.toHaveBeenCalled()
    expect(defer).not.toHaveBeenCalled()
    expect(talkback.closed).toBe(true)
  })

  it('joins a rejection that settles after the closing line to no line, and logs one that is the session\'s first failure then', async () => {
    const lines = errorLines()
    const counted = keepingSink()
    const first = keepingSink()
    const late = deferred<void>()
    const firstLate = deferred<void>()
    const countedTalkback = harness(() => counted.sink).talkback
    const firstTalkback = harness(() => first.sink).talkback

    counted.sink.write.mockImplementationOnce(() => {
      throw new Error('The sink failed to write.')
    }).mockImplementationOnce(async () => late.promise)
    first.sink.write.mockImplementationOnce(async () => firstLate.promise)
    countedTalkback.write(packet(1))
    countedTalkback.write(packet(2))
    firstTalkback.write(packet(3))
    countedTalkback.logFailedWrites()
    firstTalkback.logFailedWrites()

    expect(lines).toEqual([
      expect.stringContaining('TalkbackSink failed to write a packet: Error: The sink failed to write.'),
    ])

    late.reject(new Error('The sink failed after the closing line.'))
    firstLate.reject(new Error('The sink failed first, after the closing line.'))
    await settle()

    expect(lines).toEqual([
      expect.stringContaining('TalkbackSink failed to write a packet: Error: The sink failed to write.'),
      expect.stringContaining('TalkbackSink failed to write a packet: Error: The sink failed first, after the closing line.'),
    ])
  })

  it('declines an answer of nothing, undefined and null among them, with no line, releasing what the call registered before the write returns', () => {
    const lines = errorLines()
    // Each falsy answer a plugin written in JavaScript can give, cast past the contract's types.
    const answers = [undefined, null, false, 0, ''] as unknown as (TalkbackSink | undefined)[]

    for (const answer of answers) {
      const release = vi.fn<() => void>()
      const { stack, start, talkback } = harness((_, talker) => {
        talker.defer(release)

        return answer
      })

      expect(talkback.write(packet(1))).toBe(false)
      expect(release).toHaveBeenCalledOnce()
      expect(talkback.closed).toBe(true)

      talkback.write(packet(2))
      stack.dispose()

      expect(start).toHaveBeenCalledOnce()
      expect(release).toHaveBeenCalledOnce()
    }

    expect(lines).toEqual([])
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
    const releases = answers.map(() => vi.fn<() => void>())

    for (const [index, answer] of answers.entries()) {
      const { start, talkback } = harness((_, talker) => {
        talker.use({ [Symbol.dispose]: releases[index] })

        return answer()
      })

      expect(talkback.write(packet(1))).toBe(false)
      expect(talkback.write(packet(2))).toBe(false)
      expect(start).toHaveBeenCalledOnce()
      expect(talkback.closed).toBe(true)
    }

    expect(releases.map(release => release.mock.calls.length)).toEqual([1, 1])
    expect(sink.write).not.toHaveBeenCalled()
    expect(lines).toEqual([
      expect.stringContaining('MultiTierStreamingDelegate failed to start talkback: Error: The plugin failed to start talkback.'),
      expect.stringContaining('MultiTierStreamingDelegate failed to start talkback: Error: The answer\'s then cannot be read.'),
    ])
  })

  it('declines a promise with one line, writing nothing it resolves to, releases what its function registered in the call at once and what it registers '
    + 'after the decline in a microtask of its own, and logs a rejected promise, leaving no rejection unhandled', async () => {
    const lines = errorLines()
    const unhandled = vi.fn<(reason: unknown) => void>()

    process.on('unhandledRejection', unhandled)
    afterRow(() => {
      process.off('unhandledRejection', unhandled)
    })

    const { sink } = keepingSink()
    const opened = deferred<void>()
    const order: string[] = []
    const early = vi.fn<() => void>()
    const late = vi.fn<() => void>(() => {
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

    expect(resolving.talkback.write(packet(1))).toBe(false)
    expect(early).toHaveBeenCalledOnce()
    expect(late).not.toHaveBeenCalled()
    expect(resolving.talkback.closed).toBe(true)

    opened.resolve()
    await settle()

    expect(order).toEqual(['the line after the late registration', 'the late release'])

    const rejecting = harness((async () => Promise.reject(new Error('The decoder would not start.'))) as unknown as () => TalkbackSink)

    expect(rejecting.talkback.write(packet(2))).toBe(false)

    await settle()
    resolving.talkback.write(packet(3))
    resolving.stack.dispose()
    rejecting.stack.dispose()

    expect([
      early.mock.calls.length,
      late.mock.calls.length,
      resolving.start.mock.calls.length,
      rejecting.start.mock.calls.length,
      sink.write.mock.calls.length,
      unhandled.mock.calls.length,
    ]).toEqual([1, 1, 1, 1, 0, 0])
    expect(lines).toEqual([
      DECLINED,
      DECLINED,
      expect.stringContaining('MultiTierStreamingDelegate failed to start talkback: Error: The decoder would not start.'),
    ])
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

    expect(() => {
      talkback.end()
      stack.dispose()
    }).not.toThrow()

    await settle()

    expect([written, lines]).toEqual([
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
      [Symbol.asyncDispose]: vi.fn<() => Promise<void>>(async () => undefined),
      [Symbol.dispose]: vi.fn<() => void>(),
      write: vi.fn<TalkbackSink['write']>(),
    }
    const { stack, talkback } = harness(() => sink)

    talkback.write(packet(1))
    talkback.end()
    stack.dispose()
    await settle()

    expect([
      sink.write.mock.calls.length,
      sink[Symbol.asyncDispose].mock.calls.length,
      sink[Symbol.dispose].mock.calls.length,
      lines,
    ]).toEqual([1, 0, 0, []])
  })

  it('declines an answer with no write function, logging the line once for each, and releases what the call registered', () => {
    const lines = errorLines()
    // Each answer a plugin written in JavaScript can give with no write function, cast past the contract's types.
    const answers = [
      {},
      { write: 'a decoder' },
      7,
    ] as unknown as TalkbackSink[]
    const releases = answers.map(() => vi.fn<() => void>())

    for (const [index, answer] of answers.entries()) {
      const { stack, start, talkback } = harness((_, talker) => {
        talker.defer(releases[index])

        return answer
      })

      expect(talkback.write(packet(1))).toBe(false)
      expect(talkback.write(packet(2))).toBe(false)

      stack.dispose()

      expect(start).toHaveBeenCalledOnce()
      expect(talkback.closed).toBe(true)
    }

    expect(releases.map(release => release.mock.calls.length)).toEqual([1, 1, 1])
    expect(lines).toEqual([NO_WRITE, NO_WRITE, NO_WRITE])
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
      [Symbol.dispose]: vi.fn<() => void>(),
    }

    expect(talkers).toHaveLength(2)
    expect(other).not.toBe(talker)
    expect(Object.isFrozen(talker)).toBe(true)
    expect(Reflect.ownKeys(talker)).toEqual(['defer', 'sensorUUID', 'use'])
    expect(talker.sensorUUID).toBe(SENSOR_UUID)
    expect(talker.use(disposable)).toBe(disposable)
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

    expect(called).toEqual(['the oldest cleanup'])
    expect(lines).toEqual([
      expect.stringContaining(`${TALKER_FAILURE}: Error: The decoder would not stop.`),
      expect.stringContaining(`${TALKER_FAILURE}: Error: The decoder would not close.`),
    ])
  })
})
