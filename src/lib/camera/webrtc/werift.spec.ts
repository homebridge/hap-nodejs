import type * as loader from './werift.js'

import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../../test-utils/callArguments.js'
import { afterRow } from '../../../test-utils/runner/afterRow.js'
import { settle } from '../../../test-utils/settle.js'
import { readSettingAgain } from '../../../test-utils/shims/debug.js'
import { handOver } from '../../../test-utils/shims/recordedWerift.js'

const WERIFT_DEBUG_NAME = 'HAP-NodeJS:Camera:WebRTC:werift'

// A werift namespace of each form werift names its loggers in.
const WERIFT_NAMESPACES = ['werift:packages/webrtc/src/peerConnection.ts', 'werift-ice : packages/ice/src/ice.ts : log']

// How many copies of the loader the rows have loaded, each under a query of its own, which has Node load the module again.
let copies = 0

// Gives the environment a debug setting, or takes it out where none is given: a variable assigned undefined would hold that word.
function assignSetting(setting: string | undefined): void {
  if (setting === undefined) {
    delete process.env.DEBUG
  } else {
    process.env.DEBUG = setting
  }
}

// A loader of the row's own, which means a row's first load is the first the loader has made. It reads the debug setting the row gives, and none where the row
// gives none, whatever the shell that runs the suite holds, and the environment has its own setting back once the row has ended. The table of replacements puts
// another module in werift's place by the loader's query, which a row that needs one names.
async function freshLoader(setting?: string, query = `copy=${++copies}`): Promise<typeof loader> {
  const before = process.env.DEBUG

  assignSetting(setting)
  afterRow(() => assignSetting(before))
  await readSettingAgain()

  return await import(`./werift.js?${query}`) as typeof loader
}

// Whether the setting read last has the library's werift debug name on.
async function nameEnabled(): Promise<boolean> {
  const { debugNameEnabled } = await import('../../util/debug.js')

  return debugNameEnabled(WERIFT_DEBUG_NAME)
}

afterEach(async () => {
  mock.reset()

  // werift's log state is one global that every copy of the loader sets, which is why each row leaves werift's own output off, as a process without DEBUG starts.
  const { debug } = await import('werift')
  debug.disable()
})

describe('loadWerift', () => {
  it('answers one promise of werift\'s named exports to every load', async () => {
    const actual = await import('werift')
    const { loadWerift } = await freshLoader()
    const first = loadWerift()

    assert.equal(loadWerift(), first)
    assert.deepEqual(await first, {
      RTCPeerConnection: actual.RTCPeerConnection,
      RTCRtpCodecParameters: actual.RTCRtpCodecParameters,
      RtpHeader: actual.RtpHeader,
      RtpPacket: actual.RtpPacket,
      useSdesMid: actual.useSdesMid,
      useSdesRTPStreamId: actual.useSdesRTPStreamId,
    })
    assert.equal(await loadWerift(), await first)
  })

  it('turns werift\'s own output off as it loads while the library\'s werift debug name is off, though werift\'s own setting turned it on', async () => {
    const { debug } = await import('werift')
    debug.enable('werift*')

    assert.deepEqual(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace)), [true, true])

    const { loadWerift } = await freshLoader()
    await loadWerift()

    assert.equal(await nameEnabled(), false)
    assert.deepEqual(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace)), [false, false])
  })

  it('turns every werift namespace on as it loads while the library\'s werift debug name is on', async () => {
    const { debug } = await import('werift')

    assert.deepEqual(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace)), [false, false])

    const { loadWerift } = await freshLoader(WERIFT_DEBUG_NAME)
    await loadWerift()

    assert.deepEqual(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace)), [true, true])
  })

  it('leaves werift\'s own output off as it loads while the debug setting is *, which covers the library\'s werift debug name', async () => {
    const { debug } = await import('werift')

    // werift reads the same setting as it evaluates, which turns its output on under a *.
    debug.enable('*')

    const { loadWerift } = await freshLoader('*')
    await loadWerift()

    assert.equal(await nameEnabled(), true)
    assert.deepEqual(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace)), [false, false])
  })

  it('leaves werift\'s own output off as it loads while the debug setting is HAP-NodeJS:* or HAP-NodeJS:Camera:WebRTC*, each covering the library\'s werift '
    + 'debug name', async () => {
    const { debug } = await import('werift')

    for (const pattern of ['HAP-NodeJS:*', 'HAP-NodeJS:Camera:WebRTC*']) {
      const { loadWerift } = await freshLoader(pattern)
      await loadWerift()

      assert.equal(await nameEnabled(), true)
      assert.deepEqual({
        enabled: WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace)),
        pattern,
      }, {
        enabled: [false, false],
        pattern,
      })
    }
  })

  it('turns every werift namespace on as it loads while the library\'s werift debug name is listed beside another entry', async () => {
    const { debug } = await import('werift')
    const { loadWerift } = await freshLoader(`HAP-NodeJS:Camera:MultiTier,${WERIFT_DEBUG_NAME}`)
    await loadWerift()

    assert.deepEqual(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace)), [true, true])
  })

  it('leaves werift\'s own output off as it loads while the library\'s werift debug name is listed and skipped', async () => {
    const { debug } = await import('werift')
    debug.enable('werift*')

    const { loadWerift } = await freshLoader(`${WERIFT_DEBUG_NAME},-${WERIFT_DEBUG_NAME}`)
    await loadWerift()

    assert.deepEqual(WERIFT_NAMESPACES.map(namespace => debug.enabled(namespace)), [false, false])
  })

  it('reads werift\'s named exports alone, never a default export', async () => {
    const actual = await import('werift')
    const reads: PropertyKey[] = []

    // The module records every member read of it, and a read of its default export shows whatever the read answers.
    handOver(new Proxy({ ...actual }, {
      get: (target, property, receiver) => {
        reads.push(property)

        return Reflect.get(target, property, receiver) as unknown
      },
    }))

    const { loadWerift } = await freshLoader(undefined, 'werift=recorded')

    assert.partialDeepStrictEqual(await loadWerift(), { RTCPeerConnection: actual.RTCPeerConnection })
    assert.ok(reads.includes('RTCPeerConnection'))
    assert.ok(!reads.includes('default'))
  })

  it('logs a load that fails once as an error, rejects every awaiter of it and leaves no rejection unhandled', async () => {
    const error = mock.method(console, 'error', () => undefined)
    const unhandled = mock.fn()

    process.on('unhandledRejection', unhandled)

    try {
      const { loadWerift } = await freshLoader(undefined, 'werift=broken')

      // A load started and never awaited, as a caller that starts it early makes, leaves the rejection handled as well.
      void loadWerift()

      const awaiters = [
        loadWerift(),
        loadWerift(),
      ]

      for (const awaiter of awaiters) {
        await assert.rejects(awaiter)
      }

      await settle()

      assert.deepEqual(callArguments(error).map(([line, thrown, ...rest]) => [line, thrown !== null && thrown !== undefined, ...rest]), [
        ['The WebRTC engine could not load werift, and every WebRTC offer fails.', true],
      ])
      assert.equal(unhandled.mock.callCount(), 0)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})
