import type * as werift from 'werift'
import type { RTCPeerConnection } from 'werift'

import type { Tier, TierTable } from '../TierTable.js'

import { Buffer } from 'node:buffer'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildEmitterConnection } from '../../../test-utils/connectionFixtures.js'
import { detachedReporter } from '../../../test-utils/reporterFixtures.js'
import { deferred, fakeTimeoutSignals, settle } from '../../../test-utils/settle.js'
import { CALL_TIMEOUT, EngineSession, EngineStream, settleWerift } from './EngineSession.js'
import { deriveStreamKeys, SFRAME_VIDEO_SUITE, SFrameSealer } from './sframe.js'

function engineSession(): EngineSession {
  return new EngineSession({
    connection: buildEmitterConnection(),
    reporter: detachedReporter(),
    sensorUUID: '7d3e0f9a-1b2c-4d5e-8f60-718293a4b5c6',
    sessionIdentifier: 'e7f1c3a2-5b4d-4e6f-9a8b-0c1d2e3f4a5b',
    signal: new AbortController().signal,
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('engineSession', () => {
  it('releases what a session holds in the reverse of the order it was made, none of it inside the turn its teardown begins in', async () => {
    const session = engineSession()
    const released: string[] = []
    const close = vi.fn(async () => {
      released.push('connection')
    })

    session.holdPeerConnection({ close } as unknown as RTCPeerConnection)
    session.defer(() => released.push('key'))
    session.use({
      [Symbol.dispose]: () => released.push('sealer'),
    })

    const teardown = session.end()

    expect(session.ending).toBe(true)
    expect(released).toEqual([])

    await teardown

    expect(released).toEqual(['sealer', 'key', 'connection'])
    expect(close).toHaveBeenCalledOnce()
  })

  it('marks its end once, answering whether the call set the mark', () => {
    const session = engineSession()

    expect(session.ending).toBe(false)
    expect(session.markEnding()).toBe(true)
    expect(session.markEnding()).toBe(false)
    expect(session.ending).toBe(true)
  })

  it('settles its teardown within the call budget when the connection\'s close never settles', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    })
    fakeTimeoutSignals()

    const session = engineSession()
    let settled = false

    session.holdPeerConnection({
      close: async () => new Promise<void>(() => undefined),
    } as unknown as RTCPeerConnection)

    const teardown = session.end().then(() => {
      settled = true
    })

    await vi.advanceTimersByTimeAsync(CALL_TIMEOUT - 1)

    expect(settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await teardown

    expect(settled).toBe(true)
  })

  it('rejects its teardown with a release\'s failure, every other release still run', async () => {
    const session = engineSession()
    const failure = new Error('The release failed.')
    const released = vi.fn()

    session.defer(released)
    session.defer(() => {
      throw failure
    })

    await expect(session.end()).rejects.toBe(failure)
    expect(released).toHaveBeenCalledOnce()
  })

  it('answers a werift operation\'s value or failure, or nothing for a wait its signal cut, keeping a handler on an operation that rejects after the cut', async () => {
    const failure = new Error('The operation failed.')
    const unhandled = vi.fn()
    const late = deferred<number>()
    const controller = new AbortController()

    process.on('unhandledRejection', unhandled)

    try {
      expect(await settleWerift(Promise.resolve(7), new AbortController().signal)).toEqual({ value: 7 })
      expect(await settleWerift(Promise.reject(failure), new AbortController().signal)).toEqual({ error: failure })

      const cut = settleWerift(late.promise, controller.signal)

      controller.abort()

      expect(await cut).toBeUndefined()

      late.reject(failure)
      await settle()

      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('sends a stream\'s frame at its placed timestamp modulo 2^32, its sequence stepping by one', async () => {
    const actual = await vi.importActual<typeof werift>('werift')
    const sent: werift.RtpPacket[] = []
    const sender = {
      sendRtp: vi.fn(async (packet: werift.RtpPacket) => {
        sent.push(packet)
      }),
      ssrc: 0x1A2B3C4D,
    }
    const stream = new EngineStream({
      medium: 'video',
      payloadType: 99,
      route: vi.fn(),
      sealer: new SFrameSealer(deriveStreamKeys({
        keyId: 0x8000n,
        sessionKey: Buffer.alloc(32, 1),
        ssrc: sender.ssrc,
        suite: SFRAME_VIDEO_SUITE,
      })),
      sender: sender as unknown as werift.RTCRtpSender,
      table: {} as TierTable,
      tier: {} as Tier,
      werift: actual,
    })

    stream.take({
      data: Buffer.alloc(2000, 3),
      time: 0,
    }, 2 ** 32 + 7, false)

    const [first] = sent.map(({ header }) => header.sequenceNumber)

    expect(sent.map(({ header }) => header.timestamp)).toEqual([7, 7])
    expect(sent.map(({ header }) => header.sequenceNumber)).toEqual([first, (first + 1) % 0x10000])
    expect(stream.counts).toEqual({ failedSends: 0, frames: 1, packets: 2 })
  })
})
