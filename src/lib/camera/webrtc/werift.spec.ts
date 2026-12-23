import type * as werift from 'werift'

import type * as loader from './werift.js'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { settle } from '../../../test-utils/settle.js'

const WERIFT_DEBUG_NAME = 'HAP-NodeJS:Camera:WebRTC:werift'

// A werift namespace of each form werift names its loggers in.
const WERIFT_NAMESPACES = ['werift:packages/webrtc/src/peerConnection.ts', 'werift-ice : packages/ice/src/ice.ts : log']

// The loader of a fresh module graph, which means a row's first load is the first the loader has made. The graph reads the debug setting the row gives as it
// loads, and none where the row gives none, whatever the shell that runs the suite holds.
async function freshLoader(setting?: string): Promise<typeof loader> {
  vi.resetModules()
  vi.stubEnv('DEBUG', setting)

  return await import('./werift.js')
}

// Whether the graph loaded last reads the library's werift debug name as on.
async function nameEnabled(): Promise<boolean> {
  const { debugNameEnabled } = await import('../../util/debug.js')

  return debugNameEnabled(WERIFT_DEBUG_NAME)
}

afterEach(async () => {
  vi.unstubAllEnvs()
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

    expect(await nameEnabled()).toBe(false)
    expect(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace))).toEqual([false, false])
  })

  it('turns every werift namespace on as it loads while the library\'s werift debug name is on', async () => {
    const { debug } = await vi.importActual<typeof werift>('werift')

    expect(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace))).toEqual([false, false])

    const { loadWerift } = await freshLoader(WERIFT_DEBUG_NAME)
    await loadWerift()

    expect(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace))).toEqual([true, true])
  })

  it('leaves werift\'s own output off as it loads while the debug setting is *, which covers the library\'s werift debug name', async () => {
    const { debug } = await vi.importActual<typeof werift>('werift')

    // werift reads the same setting as it evaluates, which turns its output on under a *.
    debug.enable('*')

    const { loadWerift } = await freshLoader('*')
    await loadWerift()

    expect(await nameEnabled()).toBe(true)
    expect(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace))).toEqual([false, false])
  })

  it('leaves werift\'s own output off as it loads while the debug setting is HAP-NodeJS:* or HAP-NodeJS:Camera:WebRTC*, each covering the library\'s werift '
    + 'debug name', async () => {
    const { debug } = await vi.importActual<typeof werift>('werift')

    for (const pattern of ['HAP-NodeJS:*', 'HAP-NodeJS:Camera:WebRTC*']) {
      const { loadWerift } = await freshLoader(pattern)
      await loadWerift()

      expect(await nameEnabled()).toBe(true)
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
    const { loadWerift } = await freshLoader(`HAP-NodeJS:Camera:MultiTier,${WERIFT_DEBUG_NAME}`)
    await loadWerift()

    expect(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace))).toEqual([true, true])
  })

  it('leaves werift\'s own output off as it loads while the library\'s werift debug name is listed and skipped', async () => {
    const { debug } = await vi.importActual<typeof werift>('werift')
    debug.enable('werift*')

    const { loadWerift } = await freshLoader(`${WERIFT_DEBUG_NAME},-${WERIFT_DEBUG_NAME}`)
    await loadWerift()

    expect(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace))).toEqual([false, false])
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
