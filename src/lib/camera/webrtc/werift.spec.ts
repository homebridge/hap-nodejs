import type * as werift from 'werift'

import type * as loader from './werift.js'

import createDebug from 'debug'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { settle } from '../../../test-utils/settle.js'

const WERIFT_DEBUG_NAME = 'HAP-NodeJS:Camera:WebRTC:werift'

// A werift namespace of each form werift names its loggers in.
const WERIFT_NAMESPACES = ['werift:packages/webrtc/src/peerConnection.ts', 'werift-ice : packages/ice/src/ice.ts : log']

// The loader of a fresh module graph, which means a row's first load is the first the loader has made.
async function freshLoader(): Promise<typeof loader> {
  vi.resetModules()

  return await import('./werift.js')
}

// The debug package's namespaces as the row found them, restored after it, since a row turns the library's werift debug name on.
let debugNamespaces: string

beforeEach(() => {
  debugNamespaces = createDebug.disable()
  createDebug.enable(debugNamespaces)
})

afterEach(async () => {
  createDebug.enable(debugNamespaces)
  vi.doUnmock('werift')
  vi.restoreAllMocks()

  // werift's log state is one global that a module reset leaves, which is why each row leaves werift's own output off, as a process without DEBUG starts.
  const { debug } = await vi.importActual<typeof werift>('werift')
  debug.disable()
})

describe('loadWerift', () => {
  it('answers one promise of werift\'s named exports to every load', async () => {
    const actual = await vi.importActual<typeof werift>('werift')
    const { loadWerift } = await freshLoader()
    const first = loadWerift()

    expect(loadWerift()).toBe(first)
    expect(await first).toEqual({
      RTCPeerConnection: actual.RTCPeerConnection,
      RTCRtpCodecParameters: actual.RTCRtpCodecParameters,
      RtpHeader: actual.RtpHeader,
      RtpPacket: actual.RtpPacket,
      useSdesMid: actual.useSdesMid,
      useSdesRTPStreamId: actual.useSdesRTPStreamId,
    })
    expect(await loadWerift()).toBe(await first)
  })

  it('turns werift\'s own output off as it loads while the library\'s werift debug name is off, though werift\'s own setting turned it on', async () => {
    const { debug } = await vi.importActual<typeof werift>('werift')
    debug.enable('werift*')

    expect(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace))).toEqual([true, true])

    const { loadWerift } = await freshLoader()
    await loadWerift()

    expect(createDebug.enabled(WERIFT_DEBUG_NAME)).toBe(false)
    expect(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace))).toEqual([false, false])
  })

  it('turns every werift namespace on as it loads while the library\'s werift debug name is on', async () => {
    const { debug } = await vi.importActual<typeof werift>('werift')
    createDebug.enable(WERIFT_DEBUG_NAME)

    expect(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace))).toEqual([false, false])

    const { loadWerift } = await freshLoader()
    await loadWerift()

    expect(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace))).toEqual([true, true])
  })

  it('leaves werift\'s own output off as it loads while the debug setting is *, which covers the library\'s werift debug name', async () => {
    const { debug } = await vi.importActual<typeof werift>('werift')
    createDebug.enable('*')

    expect(createDebug.enabled(WERIFT_DEBUG_NAME)).toBe(true)

    const { loadWerift } = await freshLoader()
    await loadWerift()

    expect(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace))).toEqual([false, false])
  })

  it('leaves werift\'s own output off as it loads while the debug setting is HAP-NodeJS:* or HAP-NodeJS:Camera:WebRTC*, each covering the library\'s werift '
    + 'debug name', async () => {
    const { debug } = await vi.importActual<typeof werift>('werift')

    for (const pattern of ['HAP-NodeJS:*', 'HAP-NodeJS:Camera:WebRTC*']) {
      createDebug.enable(pattern)

      expect(createDebug.enabled(WERIFT_DEBUG_NAME)).toBe(true)

      const { loadWerift } = await freshLoader()
      await loadWerift()

      expect({
        enabled: WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace)),
        pattern,
      }).toEqual({
        enabled: [false, false],
        pattern,
      })
    }
  })

  it('turns every werift namespace on as it loads while the library\'s werift debug name is listed beside another entry', async () => {
    const { debug } = await vi.importActual<typeof werift>('werift')
    createDebug.enable(`HAP-NodeJS:Camera:MultiTier,${WERIFT_DEBUG_NAME}`)

    const { loadWerift } = await freshLoader()
    await loadWerift()

    expect(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace))).toEqual([true, true])
  })

  it('leaves werift\'s own output off as it loads while the library\'s werift debug name is listed and skipped', async () => {
    const { debug } = await vi.importActual<typeof werift>('werift')
    debug.enable('werift*')
    createDebug.enable(`${WERIFT_DEBUG_NAME},-${WERIFT_DEBUG_NAME}`)

    const { loadWerift } = await freshLoader()
    await loadWerift()

    expect(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace))).toEqual([false, false])
  })

  it('finds each entry of a debug setting as written in the debug package\'s names, which the loader reads its werift debug name from', () => {
    createDebug.enable(`HAP-NodeJS:*, ${WERIFT_DEBUG_NAME},-HAP-NodeJS:Camera:MultiTier`)

    expect(createDebug.names).toEqual(['HAP-NodeJS:*', WERIFT_DEBUG_NAME])
  })

  it('reads werift\'s named exports alone, never a default export', async () => {
    const actual = await vi.importActual<typeof werift>('werift')
    const reads: PropertyKey[] = []

    // The module records every member read of it, and a read of its default export shows whatever the read answers.
    vi.doMock('werift', () => new Proxy({ ...actual }, {
      get: (target, property, receiver) => {
        reads.push(property)

        return Reflect.get(target, property, receiver) as unknown
      },
    }))

    const { loadWerift } = await freshLoader()

    expect(await loadWerift()).toMatchObject({ RTCPeerConnection: actual.RTCPeerConnection })
    expect(reads).toContain('RTCPeerConnection')
    expect(reads).not.toContain('default')
  })

  it('logs a load that fails once as an error, rejects every awaiter of it and leaves no rejection unhandled', async () => {
    const failure = new Error('The werift install is broken.')
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const unhandled = vi.fn()

    vi.doMock('werift', () => {
      throw failure
    })
    process.on('unhandledRejection', unhandled)

    try {
      const { loadWerift } = await freshLoader()

      // A load started and never awaited, as a caller that starts it early makes, leaves the rejection handled as well.
      void loadWerift()

      const awaiters = [
        loadWerift(),
        loadWerift(),
      ]

      for (const awaiter of awaiters) {
        await expect(awaiter).rejects.toThrow()
      }

      await settle()

      expect(error).toHaveBeenCalledExactlyOnceWith('The WebRTC engine could not load werift, and every WebRTC offer fails.', expect.anything())
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})
