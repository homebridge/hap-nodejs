import type { Mock } from 'vitest'

import type { ScriptedTierDelegate } from '../../../test-utils/cameraFixtures.js'
import type { CameraProblem } from '../diagnostics/problems.js'
import type { TierFrame, TierStream } from '../StreamingOptions.js'
import type { FrameConsumer, TierHolder } from '../TierTable.js'
import type { BufferedSample, BufferPlace } from './CameraBuffer.js'

import { Buffer } from 'node:buffer'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  buildEmitterConnection,
  disposedOf,
  endedOf,
  endsOf,
  FIRST_VIDEO_SENSOR,
  pendingStart,
  scriptedTierDelegate,
  signalOf,
  streamsOf,
  tierSetOf,
} from '../../../test-utils/cameraFixtures.js'
import { captureDebug } from '../../../test-utils/engineDebug.js'
import {
  pictureSample,
  soundSample,
  TIER_STREAM_PARAMETER_SETS,
  tierPicture,
  tierStreamFragment,
  tierStreamInitialization,
} from '../../../test-utils/mp4Fixtures.js'
import { detachedReporter, problemsOf } from '../../../test-utils/reporterFixtures.js'
import { deferred, fakeTimeoutSignals, settle } from '../../../test-utils/settle.js'
import * as uuid from '../../util/uuid.js'
import { TierHold, TierTable } from '../TierTable.js'
import { TierBuffer } from './CameraBuffer.js'
import { TierKeeper } from './TierKeeper.js'

// The fixture's tiers: video tiers 1 to 3 and the audio tier, of the first video sensor.
const TIERS = tierSetOf(FIRST_VIDEO_SENSOR)

// The ticks of a second on the picture's 90 kHz track and the sound's 48 kHz track.
const PICTURE_RATE = 90000
const SOUND_RATE = 48000

interface Rig {
  readonly delegate: ScriptedTierDelegate
  readonly table: TierTable
  readonly keeper: TierKeeper
  // The synthetic camera whose reporter the keeper holds, the problems the keeper raised on that camera's channel, and its calls telling an open
  // recording of a gap.
  readonly accessoryUUID: string
  readonly alerts: CameraProblem[]
  readonly gap: Mock<() => void>
  // The held tier's buffer, which the tier holds for the table's life.
  readonly buffer: () => TierBuffer
}

// Every keeper a row made, closed after it. No clock of one row runs into the next.
const keepers: TierKeeper[] = []

// A keeper of the fixture's video tier 1 over a table of its own, each of whose video tiers holds a buffer, which the keeper reaches through the lookup a
// controller hands it, reporting for a synthetic camera of its own, which means the keepers of one row hear none of each other's problems.
function rig(prebuffer = 0): Rig {
  const delegate = scriptedTierDelegate()
  const table = new TierTable(delegate, TIERS, tier => new TierBuffer(tier), detachedReporter())
  const accessoryUUID = uuid.generate(`tier keeper spec camera ${keepers.length}`)
  const { problems: alerts, reporter } = problemsOf(accessoryUUID)
  const gap = vi.fn<() => void>()
  const keeper = new TierKeeper({
    gap,
    prebuffer,
    reporter,
    sensorUUID: table.sensorUUID,
    tierId: 1,
    tierTable: sensorUUID => sensorUUID === table.sensorUUID
      ? table
      : undefined,
  })

  keepers.push(keeper)

  return {
    accessoryUUID,
    alerts,
    buffer: () => table.videoTiers.get(1)!.buffer,
    delegate,
    gap,
    keeper,
    table,
  }
}

// The kinds of the problems a keeper raised, in order.
function kinds(alerts: readonly CameraProblem[]): string[] {
  return alerts.map(({ kind }) => kind)
}

// The stream the delegate was handed for video tier 1's latest demand.
function streamOf(delegate: ScriptedTierDelegate): TierStream {
  return delegate.tierDemandStarted.mock.calls.at(-1)![0]
}

// A fragment of one picture at a time in seconds, a keyframe or not, with a sound timed beside it.
function fragmentAt(seconds: number, keyframe = false, octets = 100): Buffer {
  return tierStreamFragment({
    picture: [
      tierPicture({ keyframe, octets }),
    ],
    pictureTime: BigInt(seconds * PICTURE_RATE),
    sound: [
      soundSample(Buffer.alloc(40, 0x5A)),
    ],
    soundTime: BigInt(seconds * SOUND_RATE),
  })
}

// A fragment of one sound alone at a time in seconds.
function soundAt(seconds: number): Buffer {
  return tierStreamFragment({
    sound: [
      soundSample(Buffer.alloc(40, 0x5A)),
    ],
    soundTime: BigInt(seconds * SOUND_RATE),
  })
}

function scriptedHolder(): TierHolder & { tierFailed: Mock<() => void> } {
  return {
    tierFailed: vi.fn<() => void>(),
  }
}

// A frame consumer that keeps each frame it is handed.
function keepingConsumer(): FrameConsumer & { frames: TierFrame[] } {
  const frames: TierFrame[] = []

  return {
    frames,
    take: (frame) => {
      frames.push(frame)
    },
  }
}

// A place a row takes in a tier's buffer, which holds no keyframe and keeps each sample it is told by its medium and its time in seconds.
function listeningPlace(): BufferPlace & { told: string[] } {
  const told: string[] = []

  return {
    displaced: () => {
      told.push('displaced')
    },
    taken: (sample: BufferedSample) => {
      told.push(`${sample.track.medium} ${sample.time / 1000000}`)
    },
    told,
  }
}

// The samples a tier's buffer keeps, each by its medium and its time in seconds, in delivery order.
function kept(buffer: TierBuffer): string[] {
  return buffer.samples.map(({ time, track }) => `${track.medium} ${time / 1000000}`)
}

// The times in seconds of the picture keyframes a tier's buffer keeps.
function keyframeTimes(buffer: TierBuffer): number[] {
  return buffer.samples.filter(({ sync, track }) => sync && (track.medium === 'video')).map(({ time }) => time / 1000000)
}

// Whether a sample's octets are a view of a written chunk's own memory, read by the range they cover, since a small buffer and its copy can share a pool.
function inside(data: Buffer, chunk: Buffer): boolean {
  return (data.buffer === chunk.buffer) && (data.byteOffset >= chunk.byteOffset) && (data.byteOffset + data.length <= chunk.byteOffset + chunk.length)
}

afterEach(() => {
  for (const keeper of keepers.splice(0)) {
    keeper[Symbol.dispose]()
  }

  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('tierKeeper', () => {
  it('raises its tier\'s demand with no connection, calling tierDemandStarted once, and a session at home joining later cuts at its own server\'s size',
    async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })

      for (const [family, sizes] of [
        [
          'IPv4',
          [12 + 1300],
        ],
        [
          'IPv6',
          [1228, 12 + 3 + 1298 - 1213],
        ],
      ] as const) {
        const { delegate, keeper, table } = rig()

        keeper.raise('recording')
        keeper.raise('recording')
        await settle()

        const stream = streamOf(delegate)

        expect(delegate.tierDemandStarted.mock.calls.map(([{ tier }]) => [tier.sensorUUID, tier.id])).toEqual([
          [table.sensorUUID, 1],
        ])

        stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
        stream.write(fragmentAt(0, true))

        // With no session joined the demand cuts nothing.
        expect(stream.statistics()).toMatchObject({ packets: 0, consumers: 1 })

        const offered: number[] = []
        const sent: number[] = []

        table.join(table.videoTiers.get(1)!, scriptedHolder(), buildEmitterConnection(family), ['video'], (_medium, packetSize) => {
          offered.push(packetSize)

          return {
            capacity: Number.POSITIVE_INFINITY,
            free: Number.POSITIVE_INFINITY,
            send: (packet) => {
              sent.push(packet.length)

              return true
            },
          }
        })
        // A picture of one slice of 1300 octets, whole under IPv4's packets and in two fragments under IPv6's.
        stream.write(fragmentAt(0.5, false, 4 + 1300))
        await vi.advanceTimersByTimeAsync(500)

        // The session opens behind the keyframe the library's hold let go, which it is handed first, its parameter sets and its slice in one aggregation
        // packet.
        expect({ family, offered, sent }).toEqual({
          family,
          offered: [
            family === 'IPv4'
              ? 1378
              : 1228,
          ],
          sent: [
            12 + 2 + 3 * (2 + 12) + 2 + 96,
            ...sizes,
          ],
        })
      }
    })

  it('keeps each sample as the stream reader handed it over, a view of the written chunk or the reader\'s own joined copy, and copies none', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    })

    const { buffer, delegate, keeper, table } = rig()
    const consumer = keepingConsumer()

    keeper.raise('recording')
    table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), consumer)
    await settle()

    const stream = streamOf(delegate)
    const chunk = fragmentAt(0, true, 6000)

    stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
    stream.write(chunk)

    expect(buffer()!.samples.map(({ data }) => inside(data, chunk))).toEqual([true, true])

    // A fragment cut inside its picture's sample, whose octets the reader joins once and hands the frame consumer and the buffer alike.
    const spanning = fragmentAt(0.5, false, 6000)
    const cut = spanning.length - 3000

    stream.write(spanning.subarray(0, cut))
    stream.write(spanning.subarray(cut))
    await vi.advanceTimersByTimeAsync(500)

    const [joined] = buffer()!.samples.slice(2)

    expect(joined.data).toBe(consumer.frames.at(-1)!.data)
    expect([
      inside(joined.data, spanning),
      joined.data.length,
    ]).toEqual([false, 6000])
  })

  it('counts its hold among the stream\'s consumers', async () => {
    const { delegate, keeper, table } = rig()

    keeper.raise('recording')
    await settle()

    const stream = streamOf(delegate)

    expect(stream.statistics().consumers).toBe(1)

    const viewer = table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), keepingConsumer())

    expect(stream.statistics().consumers).toBe(2)

    keeper.release('recording')

    expect(stream.statistics().consumers).toBe(1)

    viewer.release()
  })

  it('joins a demand a viewer raised, whose tier\'s buffer holds the stream\'s tracks and its samples from its latest keyframe, and is ready once that '
    + 'buffer holds the prebuffer', async () => {
    const { buffer, delegate, keeper, table } = rig(1000)

    table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), keepingConsumer())
    await settle()

    const stream = streamOf(delegate)

    // Every fragment arrives on the row's own timeline, the first at 0 ms. The buffer reads each arrival after the one before it however long the
    // suite's worker has run: an arrival at the worker's own clock would stand past the later ones, which the buffer reads as a jump.
    vi.spyOn(performance, 'now').mockReturnValue(0)
    stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
    stream.write(fragmentAt(0, true))
    keeper.raise('recording')

    expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(1)
    expect([
      buffer().tracks?.video?.parameterSets.length,
      buffer().samples.map(({ time, track }) => [track.medium, time]),
    ]).toEqual([
      3 * 16,
      [
        ['video', 0],
        ['audio', 0],
      ],
    ])

    const readings: boolean[] = []

    for (const [seconds, keyframe] of [
      [0.5, false],
      [1, true],
      [1.5, false],
      [2, false],
    ] as const) {
      vi.spyOn(performance, 'now').mockReturnValue(seconds * 1000)
      stream.write(fragmentAt(seconds, keyframe))
      readings.push(buffer().ready)
    }

    expect(readings).toEqual([false, true, true, true])
  })

  it('ends its hold for a tier whose stream fails, the tier\'s buffer fed nothing more and emptied as the demand ends with its last join', async () => {
    const { buffer, delegate, keeper } = rig()

    keeper.raise('recording')
    await settle()

    const stream = streamOf(delegate)

    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
    stream.write(fragmentAt(0, true))
    stream.fail('the camera went away')
    stream.write(fragmentAt(0.5))

    expect(buffer().samples.map(({ time }) => time)).toEqual([0, 0])
    expect(endsOf(delegate)).toBe(0)

    await settle()

    expect(endedOf(delegate).map(ended => [ended.tier.id, ended === stream])).toEqual([
      [1, true],
    ])
    expect(buffer()!.samples).toEqual([])
  })

  describe('the tier\'s buffer', () => {
    it('keeps the samples since its latest keyframe in every running tier\'s buffer, a tier only a viewer holds among them, and empties each as its '
      + 'demand ends', async () => {
      const { buffer, delegate, keeper, table } = rig()
      const viewed = table.videoTiers.get(2)!.buffer

      keeper.raise('recording')

      const viewer = table.joinFrames(table.videoTiers.get(2)!, 'video', scriptedHolder(), keepingConsumer())

      await settle()

      for (const [stream] of delegate.tierDemandStarted.mock.calls) {
        stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))

        for (const seconds of [0, 0.5, 1, 1.5]) {
          stream.write(fragmentAt(seconds, Number.isInteger(seconds)))
        }
      }

      expect([
        kept(buffer()),
        kept(viewed),
      ]).toEqual([
        [
          'video 1',
          'audio 1',
          'video 1.5',
          'audio 1.5',
        ],
        [
          'video 1',
          'audio 1',
          'video 1.5',
          'audio 1.5',
        ],
      ])

      keeper.release('recording')
      viewer.release()
      await settle()

      expect([
        buffer().samples,
        viewed.samples,
        endsOf(delegate),
      ]).toEqual([[], [], 2])
    })

    it('lets its tier\'s buffer fall at once to the samples since its latest keyframe as its hold is released while a viewer keeps the tier', async () => {
      const { buffer, delegate, keeper, table } = rig(2000)

      keeper.raise('recording')
      table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), keepingConsumer())
      await settle()

      const stream = streamOf(delegate)

      stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))

      for (let half = 0; half <= 8; half++) {
        stream.write(fragmentAt(half / 2, half % 2 === 0))
      }

      expect(keyframeTimes(buffer())).toEqual([2, 3, 4])

      keeper.release('recording')

      expect([
        keyframeTimes(buffer()),
        buffer().span,
      ]).toEqual([
        [4],
        0,
      ])

      stream.write(fragmentAt(4.5))

      expect(kept(buffer())).toEqual([
        'video 4',
        'audio 4',
        'video 4.5',
        'audio 4.5',
      ])
    })

    it('holds its tier with one join while any of its reasons stands, its tier\'s buffer spanning the prebuffer only while the recording reason stands, '
      + 'and takes no reason once closed, the reasons that stood keeping it until each is released', async () => {
      const { buffer, delegate, keeper } = rig(2000)
      // The demands started and ended, the joins of the latest one and the span of the tier's buffer.
      const reading = (): number[] => [
        delegate.tierDemandStarted.mock.calls.length,
        endsOf(delegate),
        streamOf(delegate).statistics().consumers,
        buffer().span,
      ]
      const readings: number[][] = []

      keeper.raise('keepRunning')
      await settle()
      readings.push(reading())
      keeper.raise('recording')
      keeper.raise('recording')
      readings.push(reading())
      keeper.release('recording')
      readings.push(reading())
      keeper.raise('recording')
      keeper.release('keepRunning')
      readings.push(reading())
      keeper.release('recording')
      await settle()
      readings.push(reading())
      keeper.raise('recording')
      await settle()
      keeper.close()
      keeper.raise('keepRunning')
      readings.push(reading())
      keeper.release('recording')
      await settle()
      readings.push(reading())
      keeper.raise('recording')
      keeper[Symbol.dispose]()
      keeper[Symbol.dispose]()
      await settle()
      readings.push(reading())

      expect(readings).toEqual([
        [1, 0, 1, 0],
        [1, 0, 1, 2000],
        [1, 0, 1, 0],
        [1, 0, 1, 2000],
        [1, 1, 0, 0],
        [2, 1, 1, 2000],
        [2, 2, 0, 0],
        [2, 2, 0, 0],
      ])
    })

    it('tells each place in its tier\'s buffer of a sample before any packet of it is sent', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })

      const { buffer, delegate, keeper, table } = rig()
      const order: string[] = []

      keeper.raise('recording')
      await settle()

      const stream = streamOf(delegate)

      buffer().takePlace({
        displaced: () => undefined,
        taken: (sample) => {
          order.push(`told ${sample.track.medium}`)
        },
      })
      table.join(table.videoTiers.get(1)!, scriptedHolder(), buildEmitterConnection('IPv4'), ['video', 'audio'], medium => ({
        capacity: Number.POSITIVE_INFINITY,
        free: Number.POSITIVE_INFINITY,
        send: () => {
          order.push(`sent ${medium}`)

          return true
        },
      }))
      stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
      stream.write(fragmentAt(0, true))

      // Each place is told of the picture and of the sound inside the write, and the pacer sends the picture and the sound in a turn of its own.
      expect(order).toEqual([
        'told video',
        'told audio',
      ])

      await vi.advanceTimersByTimeAsync(0)

      expect(order).toEqual([
        'told video',
        'told audio',
        'sent video',
        'sent audio',
      ])
    })

    it('counts a picture whose lengths do not tile it and a sound of no octets once each, and keeps neither in its tier\'s buffer nor tells a place of '
      + 'them', async () => {
      const { buffer, delegate, keeper } = rig()
      const place = listeningPlace()

      keeper.raise('recording')
      await settle()

      const stream = streamOf(delegate)

      buffer().takePlace(place)
      stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
      stream.write(fragmentAt(0, true))
      stream.write(tierStreamFragment({
        picture: [
          pictureSample(Buffer.from('0000000a0201', 'hex')),
        ],
        pictureTime: BigInt(0.5 * PICTURE_RATE),
        sound: [
          soundSample(Buffer.alloc(0)),
        ],
        soundTime: BigInt(0.5 * SOUND_RATE),
      }))
      stream.write(fragmentAt(1))

      expect(stream.statistics().drops).toBe(2)
      expect([
        place.told,
        kept(buffer()),
      ]).toEqual([
        [
          'video 0',
          'audio 0',
          'video 1',
          'audio 1',
        ],
        [
          'video 0',
          'audio 0',
          'video 1',
          'audio 1',
        ],
      ])
    })
  })

  describe('the reason its join states', () => {
    // A keeper of no prebuffer, a tier on demand's, states recording while the recording reason stands, and one of a prebuffer states keepRunning.
    const KEEPERS = [
      { prebuffer: 0, recording: 'recording' },
      { prebuffer: 2000, recording: 'keepRunning' },
    ] as const

    // The reason each start of the keeper's tier read, in the order of the starts.
    function reasons(delegate: ScriptedTierDelegate): string[] {
      return streamsOf(delegate).map(({ reason }) => reason)
    }

    // A keeper of the prebuffer given on the fake clock, whose tier's failed streams warn on no console.
    function fakedKeeper(prebuffer: number): Rig {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      return rig(prebuffer)
    }

    it.each(KEEPERS)('states keepRunning on a keeper of a prebuffer of $prebuffer raised for keepRunning, and a raise for the recording reason onto '
      + 'that running hold starts nothing', async ({ prebuffer }) => {
      const { delegate, keeper } = fakedKeeper(prebuffer)

      keeper.raise('keepRunning')
      await settle()
      keeper.raise('recording')
      await settle()

      expect(reasons(delegate)).toEqual(['keepRunning'])
    })

    it.each(KEEPERS)('states $recording on a keeper of a prebuffer of $prebuffer raised for the recording reason alone', async ({ prebuffer, recording }) => {
      const { delegate, keeper } = fakedKeeper(prebuffer)

      keeper.raise('recording')
      await settle()

      expect(reasons(delegate)).toEqual([recording])
    })

    it.each(KEEPERS)('states $recording on a keeper of a prebuffer of $prebuffer at its join after a failure while both reasons stand', async ({
      prebuffer,
      recording,
    }) => {
      const { delegate, keeper } = fakedKeeper(prebuffer)

      keeper.raise('keepRunning')
      keeper.raise('recording')
      await settle()
      streamOf(delegate).fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(1000)

      expect(reasons(delegate)).toEqual(['keepRunning', recording])
    })

    it.each(KEEPERS)('states $recording on a keeper of a prebuffer of $prebuffer at the join of a raiseNow for the recording reason that clears an '
      + 'armed ask while keepRunning stands', async ({ prebuffer, recording }) => {
      const { delegate, keeper } = fakedKeeper(prebuffer)

      keeper.raise('keepRunning')
      await settle()
      streamOf(delegate).fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(10)
      keeper.raiseNow('recording')

      expect(reasons(delegate)).toEqual(['keepRunning', recording])
    })
  })

  describe('a release while the tier\'s start is pending', () => {
    it('leaves the keeper doing nothing more after a release, a reset and a removal, the start settling afterwards and the reset\'s own withdrawal among '
      + 'them', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const lines = captureDebug('HAP-NodeJS:Camera:Tier')
      const reasons = ['release', 'reset', 'removal'] as const

      for (const reason of reasons) {
        const { buffer, delegate, keeper, table } = rig()
        const start = pendingStart(delegate)

        keeper.raise('recording')

        // A reset and a removal also withdraw each pending demand through the table, which the camera controller does once it has released every keeper;
        // here the withdrawal comes first, in the release's own turn, and the keeper does nothing more whatever the order.
        if (reason !== 'release') {
          table.withdraw('when its service ended every session: the demand is withdrawn and every join waiting on it is refused')
        }

        if (reason === 'removal') {
          keeper[Symbol.dispose]()
        } else {
          keeper.release('recording')
        }

        start.resolve()
        await settle()

        // A release ends the demand as its start settles, releasing what the start registered; a withdrawal aborts the start's signal and then releases what
        // the start registered at once, and the start's settling releases nothing more.
        expect({
          reason,
          starts: delegate.tierDemandStarted.mock.calls.length,
          aborted: signalOf(delegate, streamOf(delegate)).aborted,
          disposed: disposedOf(delegate, streamOf(delegate)),
          samples: buffer().samples.length,
          span: buffer().span,
        }).toEqual({
          reason,
          starts: 1,
          aborted: reason !== 'release',
          disposed: 1,
          samples: 0,
          span: 0,
        })
      }

      // Each withdrawal is the library's own, written as a debug event, which is why none prints a warning.
      expect(lines.filter(line => line.startsWith('The library withdrew'))).toEqual([
        `The library withdrew the pending start of the video tier 1 of the video sensor "${TIERS.sensorUUID.toLowerCase()}" when its service ended every `
        + 'session: the demand is withdrawn and every join waiting on it is refused.',
        `The library withdrew the pending start of the video tier 1 of the video sensor "${TIERS.sensorUUID.toLowerCase()}" when its service ended every `
        + 'session: the demand is withdrawn and every join waiting on it is refused.',
      ])
      expect(warn).not.toHaveBeenCalled()
    })

    it('lets no wait left from an earlier raise act on a later one, which its own bound withdraws', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { alerts, buffer, delegate, keeper, table } = rig()
      const start = pendingStart(delegate)

      keeper.raise('recording')
      await vi.advanceTimersByTimeAsync(20000)
      keeper.release('recording')
      keeper.raise('recording')

      const stream = streamOf(delegate)

      stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
      stream.write(fragmentAt(0, true))
      await settle()

      expect([delegate.tierDemandStarted.mock.calls.length, buffer()!.samples.length]).toEqual([1, 2])

      // The stream runs on, a keyframe a second, up to the moment the start's bound falls, 30 seconds from its call and 10 from the later raise's join.
      const runFor = async (from: number, to: number): Promise<void> => {
        for (let second = from; second <= to; second++) {
          await vi.advanceTimersByTimeAsync(1000)
          stream.write(fragmentAt(second, true))
        }
      }

      await runFor(1, 9)

      expect([
        warn.mock.calls.length,
        endsOf(delegate),
        buffer()!.samples.length,
        alerts,
      ]).toEqual([0, 0, 2, []])

      await runFor(10, 10)

      expect(warn.mock.calls.map(([line]) => line)).toEqual([
        `MultiTierStreamingDelegate did not settle tierDemandStarted for the video tier 1 of the video sensor "${table.sensorUUID}" within 30 seconds: `
        + 'the demand is withdrawn and every join waiting on it is refused.',
      ])
      expect([
        endsOf(delegate),
        signalOf(delegate, stream).aborted,
        buffer()!.samples,
      ]).toEqual([1, true, []])

      // The later raise's hold alone answers the withdrawal, once, and the earlier raise's wait acts on nothing.
      expect(alerts.map(({ kind, sentence }) => [kind, sentence])).toEqual([
        [
          'tier-failed',
          `The start of the stream of the video tier 1 of the video sensor "${table.sensorUUID}", which the library holds, did not settle within 30 seconds, `
          + 'and the library asks for it again.',
        ],
      ])

      // The withdrawal released what the start registered, and its later settling releases nothing more.
      start.resolve()
      await settle()

      expect(disposedOf(delegate, stream)).toBe(1)
    })

    it('raises one tier-failed alert at 30 seconds, saying the start did not settle, for a keeper raised at 20 seconds onto a pending demand another hold '
      + 'left at 10 seconds, the demand\'s one warning beside it, and asks again', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { alerts, delegate, keeper, table } = rig()

      pendingStart(delegate)

      const other = table.hold(table.videoTiers.get(1)!, scriptedHolder(), 'recording')

      await vi.advanceTimersByTimeAsync(10000)
      other.release()
      await vi.advanceTimersByTimeAsync(10000)
      keeper.raise('recording')
      await vi.advanceTimersByTimeAsync(9999)

      expect([alerts, warn.mock.calls.length, delegate.tierDemandStarted.mock.calls.length]).toEqual([[], 0, 1])

      await vi.advanceTimersByTimeAsync(1)

      expect(alerts.map(({ kind, sentence }) => [kind, sentence])).toEqual([
        [
          'tier-failed',
          `The start of the stream of the video tier 1 of the video sensor "${table.sensorUUID}", which the library holds, did not settle within 30 seconds, `
          + 'and the library asks for it again.',
        ],
      ])
      expect(warn.mock.calls).toEqual([
        [
          `MultiTierStreamingDelegate did not settle tierDemandStarted for the video tier 1 of the video sensor "${table.sensorUUID}" within 30 seconds: `
          + 'the demand is withdrawn and every join waiting on it is refused.',
        ],
      ])

      // The keeper asks again once its first wait passes, which raises the tier's demand anew.
      await vi.advanceTimersByTimeAsync(1000)

      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(2)
    })

    it('raises one tier-failed alert saying the start was refused for a keeper whose pending start rejects, with no warning, and asks again', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      vi.spyOn(console, 'error').mockImplementation(() => undefined)

      const { alerts, delegate, keeper, table } = rig()
      const start = pendingStart(delegate)

      keeper.raise('recording')
      start.reject(new Error('The encoder would not start.'))
      await settle()

      expect(alerts.map(({ kind, sentence }) => [kind, sentence])).toEqual([
        [
          'tier-failed',
          `The start of the stream of the video tier 1 of the video sensor "${table.sensorUUID}", which the library holds, was refused, and the library asks `
          + 'for it again.',
        ],
      ])
      expect(warn).not.toHaveBeenCalled()

      // The keeper asks again once its first wait passes, which raises the tier's demand anew.
      await vi.advanceTimersByTimeAsync(1000)

      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(2)
    })
  })

  describe('the clocks of a held tier', () => {
    const name = (sensorUUID: string): string => `the video tier 1 of the video sensor "${sensorUUID}"`

    // The fake clock the clocks run on, the bound on a start among them.
    function fakeClock(): void {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
    }

    // A raised keeper whose tier's stream has started and handed over its initialization segment and a keyframe.
    async function running(prebuffer = 0): Promise<Rig & { stream: TierStream }> {
      const kept = rig(prebuffer)

      kept.keeper.raise('recording')
      await settle()

      const stream = streamOf(kept.delegate)

      stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
      stream.write(fragmentAt(0, true))

      return { ...kept, stream }
    }

    it('raises tier-stalled once, two seconds after a running demand\'s last picture, and tier-resumed once at its next, and neither for a start slower '
      + 'than the stall time to its first picture', async () => {
      fakeClock()

      const { accessoryUUID, alerts, delegate, keeper, table } = rig()
      const start = deferred()

      delegate.tierDemandStarted.mockReturnValueOnce(start.promise)
      keeper.raise('recording')
      await vi.advanceTimersByTimeAsync(3000)
      start.resolve()
      await vi.advanceTimersByTimeAsync(3000)

      expect(alerts).toEqual([])

      const stream = streamOf(delegate)

      stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
      stream.write(fragmentAt(0, true))
      await vi.advanceTimersByTimeAsync(1999)

      expect(alerts).toEqual([])

      await vi.advanceTimersByTimeAsync(4001)
      stream.write(fragmentAt(0.5))
      stream.write(fragmentAt(1))

      expect(alerts).toEqual([
        {
          accessoryUUID,
          kind: 'tier-stalled',
          level: 'warning',
          sensorUUID: table.sensorUUID,
          sentence: `The stream of ${name(table.sensorUUID)}, which the library holds, handed over no picture for 2 seconds.`,
          tierId: 1,
        },
        {
          accessoryUUID,
          kind: 'tier-resumed',
          level: 'warning',
          sensorUUID: table.sensorUUID,
          sentence: `The stream of ${name(table.sensorUUID)}, which the library holds, hands over its pictures again.`,
          tierId: 1,
        },
      ])
    })

    it('raises no alert and asks for no tier again while a started stream writes a fragment every second for 40 seconds', async () => {
      fakeClock()

      const { alerts, delegate, stream } = await running()

      for (let seconds = 1; seconds <= 40; seconds++) {
        await vi.advanceTimersByTimeAsync(1000)
        stream.write(fragmentAt(seconds, seconds % 4 === 0))
      }

      expect(alerts).toEqual([])
      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(1)
    })

    it('keeps doubling its waits for a stream whose failures come after sound and pictures that are no keyframe, and starts them over once the stream '
      + 'hands over a keyframe', async () => {
      fakeClock()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const { delegate, keeper } = rig()
      const moments: number[] = []

      delegate.tierDemandStarted.mockImplementation(async () => {
        moments.push(performance.now())
      })
      keeper.raise('recording')

      // Each start's stream hands over sound and a picture that is no keyframe before it fails, and the fourth a keyframe as well.
      for (let start = 1; start <= 4; start++) {
        while (delegate.tierDemandStarted.mock.calls.length < start) {
          await vi.advanceTimersByTimeAsync(100)
        }

        const stream = streamOf(delegate)

        stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))

        if (start === 4) {
          stream.write(fragmentAt(0, true))
        }

        stream.write(fragmentAt(0.5))
        stream.fail('The camera went away.')
      }

      await vi.advanceTimersByTimeAsync(1000)

      expect(moments.slice(1).map((moment, index) => moment - moments[index])).toEqual([
        1000,
        2000,
        4000,
        1000,
      ])
    })

    it('empties the buffer and ends the demand with every view on it at a long gap, the demand telling its silence once and the keeper raising one '
      + 'tier-failed beside the stall\'s alert, asks again once a second later, and asks again for a demand that then stays silent past its first-sample '
      + 'bound, telling nothing more', async () => {
      fakeClock()

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { alerts, buffer, delegate, gap, table } = await running()
      const viewer = scriptedHolder()
      const view = table.joinFrames(table.videoTiers.get(1)!, 'video', viewer, keepingConsumer())

      viewer.tierFailed.mockImplementation(() => queueMicrotask(() => view.release()))
      await vi.advanceTimersByTimeAsync(9999)

      expect([
        kinds(alerts),
        gap.mock.calls.length,
        buffer()!.samples.length,
      ]).toEqual([
        ['tier-stalled'],
        0,
        2,
      ])

      await vi.advanceTimersByTimeAsync(1)

      // The tier table reports through a reporter of no camera, which prints its one stream-failed problem.
      expect({
        alerts: kinds(alerts),
        gap: gap.mock.calls.length,
        samples: buffer()!.samples.length,
        views: viewer.tierFailed.mock.calls.length,
        ends: endsOf(delegate),
        warnings: warn.mock.calls.map(([line]) => line),
      }).toEqual({
        alerts: ['tier-stalled', 'tier-failed'],
        gap: 1,
        samples: 0,
        views: 1,
        ends: 1,
        warnings: [
          `The library ended the stream of ${name(table.sensorUUID)} (no picture for 10 seconds), and every session on the tier ends.`,
        ],
      })
      expect(alerts[1].sentence).toBe(`The stream of ${name(table.sensorUUID)}, which the library holds, failed, and the library asks for it again.`)

      await vi.advanceTimersByTimeAsync(999)

      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1)

      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(2)

      // The next demand hands over nothing and ends at its first-sample bound, its silence the tier's told already and the outage's failure raised.
      await vi.advanceTimersByTimeAsync(30000)

      expect([
        kinds(alerts),
        delegate.tierDemandStarted.mock.calls.length,
        warn.mock.calls.length,
      ]).toEqual([
        ['tier-stalled', 'tier-failed'],
        2,
        1,
      ])

      await vi.advanceTimersByTimeAsync(2000)

      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(3)
    })

    it('tells a held tier\'s silence as one tier-stalled at 2 seconds and, at 10 seconds, the gap once before the demand ends with one stream-failed '
      + 'problem and one tier-failed, and asks again after its first wait, raising tier-resumed at the next demand\'s first picture', async () => {
      fakeClock()

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { alerts, delegate, gap, stream, table } = await running()
      const viewer = scriptedHolder()
      const view = table.joinFrames(table.videoTiers.get(1)!, 'video', viewer, keepingConsumer())

      viewer.tierFailed.mockImplementation(() => queueMicrotask(() => view.release()))
      await vi.advanceTimersByTimeAsync(2000)

      const stalled = kinds(alerts)

      await vi.advanceTimersByTimeAsync(8000)

      // The gap is told before the demand's end releases what its start registered, the keeper reading each picture ahead of the demand.
      expect({
        stalled,
        alerts: kinds(alerts),
        gaps: gap.mock.calls.length,
        warnings: warn.mock.calls.map(([line]) => line),
        gapBeforeEnd: gap.mock.invocationCallOrder[0] < delegate.disposals.get(stream)!.mock.invocationCallOrder[0],
      }).toEqual({
        stalled: ['tier-stalled'],
        alerts: ['tier-stalled', 'tier-failed'],
        gaps: 1,
        warnings: [
          `The library ended the stream of ${name(table.sensorUUID)} (no picture for 10 seconds), and every session on the tier ends.`,
        ],
        gapBeforeEnd: true,
      })

      await vi.advanceTimersByTimeAsync(999)

      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1)

      const next = streamOf(delegate)

      next.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
      next.write(fragmentAt(0, true))

      expect([
        delegate.tierDemandStarted.mock.calls.length,
        kinds(alerts),
        gap.mock.calls.length,
      ]).toEqual([
        2,
        ['tier-stalled', 'tier-failed', 'tier-resumed'],
        1,
      ])
    })

    it('ends a demand a viewer raised that is already silent as the keeper joins it, at the demand\'s own first-sample bound, and asks again after its '
      + 'first wait for a fresh one', async () => {
      fakeClock()

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { alerts, delegate, keeper, table } = rig()
      const viewer = scriptedHolder()
      const view = table.joinFrames(table.videoTiers.get(1)!, 'video', viewer, keepingConsumer())

      // The viewer's demand starts at once and hands over nothing, and the keeper joins it ten seconds on.
      viewer.tierFailed.mockImplementation(() => queueMicrotask(() => view.release()))
      await vi.advanceTimersByTimeAsync(10000)
      keeper.raise('recording')
      await vi.advanceTimersByTimeAsync(19999)

      expect([
        kinds(alerts),
        delegate.tierDemandStarted.mock.calls.length,
        warn.mock.calls.length,
      ]).toEqual([[], 1, 0])

      await vi.advanceTimersByTimeAsync(1)

      expect({
        alerts: kinds(alerts),
        views: viewer.tierFailed.mock.calls.length,
        ends: endsOf(delegate),
        warnings: warn.mock.calls.map(([line]) => line),
      }).toEqual({
        alerts: ['tier-failed'],
        views: 1,
        ends: 1,
        warnings: [
          `The library ended the stream of ${name(table.sensorUUID)} (no picture within 30 seconds of its start's settling), and every session on the tier ends.`,
        ],
      })

      await vi.advanceTimersByTimeAsync(1000)

      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(2)
    })

    it('stalls a held tier whose stream hands over sound and no picture, tells its recording of the gap and ends its demand at 10 seconds, the sound '
      + 'moving no clock on', async () => {
      fakeClock()

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { alerts, delegate, gap, stream, table } = await running()
      // Writes a fragment of sound alone each half second after the keyframe, from one half second to another.
      const sounds = async (from: number, to: number): Promise<void> => {
        for (let half = from; half <= to; half++) {
          await vi.advanceTimersByTimeAsync(500)
          stream.write(soundAt(half / 2))
        }
      }

      await sounds(1, 4)

      const stalled = kinds(alerts)

      await sounds(5, 19)
      await vi.advanceTimersByTimeAsync(499)

      expect([
        stalled,
        kinds(alerts),
        gap.mock.calls.length,
        endsOf(delegate),
      ]).toEqual([
        ['tier-stalled'],
        ['tier-stalled'],
        0,
        0,
      ])

      await vi.advanceTimersByTimeAsync(1)

      expect({
        alerts: kinds(alerts),
        gaps: gap.mock.calls.length,
        ends: endsOf(delegate),
        warnings: warn.mock.calls.map(([line]) => line),
      }).toEqual({
        alerts: ['tier-stalled', 'tier-failed'],
        gaps: 1,
        ends: 1,
        warnings: [
          `The library ended the stream of ${name(table.sensorUUID)} (no picture for 10 seconds), and every session on the tier ends.`,
        ],
      })
    })

    it('raises tier-resumed for a stalled held tier at its next picture and not at a sound', async () => {
      fakeClock()

      const { alerts, stream } = await running()

      await vi.advanceTimersByTimeAsync(2500)
      stream.write(soundAt(2.5))

      const sounded = kinds(alerts)

      await vi.advanceTimersByTimeAsync(500)
      stream.write(fragmentAt(3))

      expect([
        sounded,
        kinds(alerts),
      ]).toEqual([
        ['tier-stalled'],
        ['tier-stalled', 'tier-resumed'],
      ])
    })

    it('asks again after waits of 1, 2, 4 and on to 30 seconds, staying at 30, and starts over once the tier hands over a keyframe', async () => {
      fakeClock()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const { delegate, keeper } = rig()
      const moments: number[] = []

      delegate.tierDemandStarted.mockImplementation(async () => {
        moments.push(performance.now())

        if (moments.length <= 7) {
          throw new Error('The camera is busy.')
        }
      })
      keeper.raise('recording')
      await vi.advanceTimersByTimeAsync(91000)

      const stream = streamOf(delegate)

      stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
      stream.write(fragmentAt(0, true))
      stream.fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(1000)

      expect(moments.slice(1).map((moment, index) => moment - moments[index])).toEqual([
        1000,
        2000,
        4000,
        8000,
        16000,
        30000,
        30000,
        1000,
      ])
    })

    it('stops asking at a release, and does nothing after a release, a reset or a removal, one made while a start is pending among them', async () => {
      fakeClock()

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const lines = captureDebug('HAP-NodeJS:Camera:Tier')
      const failed = await running()

      failed.stream.fail('The camera went away.')
      failed.keeper.release('recording')

      const running2 = await running()

      running2.keeper.release('recording')

      const pending = rig()
      const removed = rig()

      for (const { delegate, keeper, table } of [pending, removed]) {
        delegate.tierDemandStarted.mockReturnValueOnce(new Promise(() => undefined))
        keeper.raise('recording')
        table.withdraw('when its service ended every session: the demand is withdrawn and every join waiting on it is refused')
      }

      pending.keeper.release('recording')
      removed.keeper[Symbol.dispose]()
      await vi.advanceTimersByTimeAsync(60000)

      expect([failed, running2, pending, removed].map(({ alerts, delegate, gap }) => [
        kinds(alerts),
        delegate.tierDemandStarted.mock.calls.length,
        gap.mock.calls.length,
      ])).toEqual([
        [
          ['tier-failed'],
          1,
          0,
        ],
        [[], 1, 0],
        [[], 1, 0],
        [[], 1, 0],
      ])
      // Each withdrawal is the library's own, written as a debug event, which is why none prints a warning.
      expect(lines.filter(line => line.startsWith('The library withdrew the pending start'))).toHaveLength(2)
      expect(warn.mock.calls.filter(([line]) => String(line).startsWith('MultiTierStreamingDelegate did not settle'))).toHaveLength(0)
    })

    it('asks again once for each failure, the stream\'s own, the reader\'s refusal, a refused start, a start cut at its bound and a first sample past '
      + 'its bound, and raises tier-failed once and tier-resumed once for an outage of several failed asks', async () => {
      fakeClock()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const failures: [string, (kept: Rig) => Promise<void>][] = [
        [
          'the stream',
          async ({ delegate }) => {
            await settle()
            streamOf(delegate).fail('The camera went away.')
          },
        ],
        [
          'the reader',
          async ({ delegate }) => {
            await settle()
            streamOf(delegate).write(Buffer.from('0000000466726565', 'hex'))
          },
        ],
        [
          'a refusal',
          async () => undefined,
        ],
        [
          'the bound',
          async () => {
            await vi.advanceTimersByTimeAsync(30000)
          },
        ],
        [
          'the first sample',
          async () => {
            await vi.advanceTimersByTimeAsync(30000)
          },
        ],
      ]
      const readings: unknown[] = []

      for (const [failure, fail] of failures) {
        const kept = rig()

        if (failure === 'a refusal') {
          kept.delegate.tierDemandStarted.mockRejectedValueOnce(new Error('The camera is busy.'))
        } else if (failure === 'the bound') {
          kept.delegate.tierDemandStarted.mockReturnValueOnce(new Promise(() => undefined))
        }

        kept.keeper.raise('recording')
        await fail(kept)
        await vi.advanceTimersByTimeAsync(999)

        const before = kept.delegate.tierDemandStarted.mock.calls.length

        await vi.advanceTimersByTimeAsync(1)
        readings.push([
          failure,
          kinds(kept.alerts),
          before,
          kept.delegate.tierDemandStarted.mock.calls.length,
        ])
        kept.keeper.release('recording')
      }

      expect(readings).toEqual(failures.map(([failure]) => [
        failure,
        ['tier-failed'],
        1,
        2,
      ]))

      const { alerts, delegate, keeper } = rig()

      delegate.tierDemandStarted.mockRejectedValueOnce(new Error('The camera is busy.'))
      delegate.tierDemandStarted.mockRejectedValueOnce(new Error('The camera is busy.'))
      delegate.tierDemandStarted.mockRejectedValueOnce(new Error('The camera is busy.'))
      keeper.raise('recording')
      await vi.advanceTimersByTimeAsync(7000)

      const stream = streamOf(delegate)

      stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
      stream.write(fragmentAt(0, true))
      stream.write(fragmentAt(0.5))

      expect([
        kinds(alerts),
        delegate.tierDemandStarted.mock.calls.length,
      ]).toEqual([
        ['tier-failed', 'tier-resumed'],
        4,
      ])
    })

    it('raises tier-failed once and asks again after its first wait for a held tier whose stream repeats a decode time', async () => {
      fakeClock()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const { accessoryUUID, alerts, delegate, stream, table } = await running()

      stream.write(fragmentAt(0.5))
      stream.write(fragmentAt(0.5))
      await vi.advanceTimersByTimeAsync(999)

      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1)

      expect(alerts).toEqual([
        {
          accessoryUUID,
          kind: 'tier-failed',
          level: 'warning',
          sensorUUID: table.sensorUUID,
          sentence: `The stream of ${name(table.sensorUUID)}, which the library holds, failed, and the library asks for it again.`,
          tierId: 1,
        },
      ])
      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(2)
    })

    it('waits at its first ask for the end of a silent demand a viewer still holds, raising one tier-failed beside the stall\'s alert, and starts the next '
      + 'demand after that demand\'s end', async () => {
      fakeClock()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const { alerts, delegate, table } = await running()
      const viewer = scriptedHolder()
      const view = table.joinFrames(table.videoTiers.get(1)!, 'video', viewer, keepingConsumer())

      // The viewer releases a second and a half after the demand's silence end ends its view, half a second after the keeper's first ask.
      viewer.tierFailed.mockImplementation(() => {
        setTimeout(() => view.release(), 1500)
      })
      await vi.advanceTimersByTimeAsync(11000)

      expect([
        kinds(alerts),
        delegate.tierDemandStarted.mock.calls.length,
        endsOf(delegate),
      ]).toEqual([
        ['tier-stalled', 'tier-failed'],
        1,
        0,
      ])

      await vi.advanceTimersByTimeAsync(500)

      expect([
        kinds(alerts),
        delegate.tierDemandStarted.mock.calls.length,
        endsOf(delegate),
      ]).toEqual([
        ['tier-stalled', 'tier-failed'],
        2,
        1,
      ])
      expect(delegate.disposals.get(streamsOf(delegate)[0])!.mock.invocationCallOrder[0]).toBeLessThan(delegate.tierDemandStarted.mock.invocationCallOrder[1])
    })

    it('doubles no wait for a failed demand a viewer still holds at its ask, its own join on that demand released before it waits', async () => {
      fakeClock()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const { alerts, delegate, stream, table } = await running()
      const view = table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), keepingConsumer())
      const moments: number[] = []

      delegate.tierDemandStarted.mockImplementation(async () => {
        moments.push(performance.now())
      })
      stream.fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(1000)

      // The keeper's join on the failed demand is released: the viewer's release ends the demand, and the keeper joins the next at once.
      expect(endsOf(delegate)).toBe(0)

      view.release()
      await vi.advanceTimersByTimeAsync(0)

      expect([
        endsOf(delegate),
        moments.length,
      ]).toEqual([1, 1])

      // The next stream fails at once, and the keeper asks again after the wait the first failure doubled, and once only.
      streamOf(delegate).fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(5000)

      expect(moments.slice(1).map((moment, index) => moment - moments[index])).toEqual([2000])
      expect(kinds(alerts)).toEqual(['tier-failed'])
    })

    it('arms nothing after a release while it waits for the end of a failed demand a viewer holds', async () => {
      fakeClock()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { alerts, delegate, keeper, stream, table } = await running()
      const view = table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), keepingConsumer())

      stream.fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(1000)
      keeper.release('recording')
      view.release()
      await vi.advanceTimersByTimeAsync(60000)

      expect([
        kinds(alerts),
        delegate.tierDemandStarted.mock.calls.length,
        endsOf(delegate),
        error.mock.calls.length,
      ]).toEqual([
        ['tier-failed'],
        1,
        1,
        0,
      ])
    })

    it('reports a wait of its own that fails, on its tier\'s pending start and on the end of a failed demand a viewer holds, as the library\'s failure on '
      + 'its tier, printing nothing', async () => {
      fakeClock()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const starting = rig()
      const onStart = new Error('The wait on the start failed.')
      const onEnd = new Error('The wait on the end failed.')
      // Each problem a keeper raised, its sentence's first line alone, a failure's stack left out.
      const firstLines = (problems: readonly CameraProblem[]): CameraProblem[] => problems.map(problem => ({
        ...problem,
        sentence: problem.sentence.split('\n')[0],
      }))

      // The keeper's join finds the start pending, and its wait on the start's answer throws as it begins.
      pendingStart(starting.delegate)
      vi.spyOn(TierHold.prototype, 'answer').mockImplementationOnce(() => {
        throw onStart
      })
      starting.keeper.raise('recording')
      await settle()

      // The keeper's join after its failed stream finds the failed demand a viewer still holds, and its wait on that demand's end throws as it begins.
      const { accessoryUUID, alerts, stream, table } = await running()
      const view = table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), keepingConsumer())

      vi.spyOn(TierHold.prototype, 'ended').mockImplementationOnce(() => {
        throw onEnd
      })
      stream.fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(1000)
      view.release()

      const tierName = `the video tier 1 of the video sensor "${table.sensorUUID}"`

      expect(firstLines(starting.alerts)).toEqual([
        {
          accessoryUUID: starting.accessoryUUID,
          error: onStart,
          kind: 'library-failure',
          level: 'error',
          sensorUUID: table.sensorUUID,
          sentence: `The library failed to wait on the start of ${tierName} it holds: Error: The wait on the start failed.`,
          tierId: 1,
        },
      ])
      expect(firstLines(alerts.filter(({ kind }) => kind === 'library-failure'))).toEqual([
        {
          accessoryUUID,
          error: onEnd,
          kind: 'library-failure',
          level: 'error',
          sensorUUID: table.sensorUUID,
          sentence: `The library failed to wait on the end of the failed stream of ${tierName} it holds: Error: The wait on the end failed.`,
          tierId: 1,
        },
      ])
      expect(error).not.toHaveBeenCalled()
    })

    it('starts one fresh demand for a release and a raise while it waits for the end of a failed demand a viewer holds, logging no error, and ends that '
      + 'demand at its last release', async () => {
      fakeClock()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, keeper, stream, table } = await running()
      const view = table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), keepingConsumer())

      // The keeper's first ask waits for the failed demand's end, and a release and a raise in one turn leave that wait stale behind a fresh one.
      stream.fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(1000)
      keeper.release('recording')
      keeper.raise('recording')
      await vi.advanceTimersByTimeAsync(0)
      view.release()
      await vi.advanceTimersByTimeAsync(0)

      expect([
        delegate.tierDemandStarted.mock.calls.length,
        endsOf(delegate),
      ]).toEqual([2, 1])

      // The demand ends at the final release itself, read before any of the keeper's clocks could end a hold a stale wait left behind.
      keeper.release('recording')
      await vi.advanceTimersByTimeAsync(0)

      expect([
        delegate.tierDemandStarted.mock.calls.length,
        endsOf(delegate),
        error.mock.calls.length,
      ]).toEqual([2, 2, 0])
    })

    it('raises no alert for a tier a viewer alone holds, one the keeper released among them', async () => {
      fakeClock()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const { alerts, delegate, keeper, stream, table } = await running()

      table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), keepingConsumer())
      table.joinFrames(table.videoTiers.get(2)!, 'video', scriptedHolder(), keepingConsumer())
      await settle()
      keeper.release('recording')
      stream.write(fragmentAt(0.5))
      await vi.advanceTimersByTimeAsync(15000)
      delegate.tierDemandStarted.mock.calls.find(([stream]) => stream.tier.id === 2)![0].fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(15000)

      expect(alerts).toEqual([])
    })

    it('raises buffer-trimmed once an episode for its held tier, naming a prebuffer only where the tier has one, and none for a tier no keeper holds, one '
      + 'the keeper released among them', async () => {
      fakeClock()

      // Writes a fragment each second from one time to another, a keyframe at the first alone: the buffer reaches back past its ceiling.
      const runFor = async (stream: TierStream, from: number, to: number): Promise<void> => {
        for (let seconds = from; seconds <= to; seconds++) {
          await vi.advanceTimersByTimeAsync(1000)
          stream.write(fragmentAt(seconds, seconds === from))
        }
      }
      const sentences: string[][] = []

      for (const prebuffer of [2000, 0]) {
        const { alerts, stream } = await running(prebuffer)

        await runFor(stream, 1, 30)
        sentences.push(alerts.map(({ kind, sentence }) => `${kind}: ${sentence}`))
      }

      const tier = `the video tier 1 of the video sensor "${TIERS.sensorUUID.toLowerCase()}"`

      expect(sentences).toEqual([
        [
          `buffer-trimmed: The camera buffer of ${tier} reached back more than its prebuffer and the 10-second keyframe allowance between the stream's `
          + 'keyframes: it dropped its oldest samples up to a later keyframe, or every sample without one, and holds less than its prebuffer.',
        ],
        [
          `buffer-trimmed: The camera buffer of ${tier} reached back more than the 10-second keyframe allowance between the stream's keyframes: it dropped `
          + 'its oldest samples up to a later keyframe, or every sample without one.',
        ],
      ])

      // A tier a viewer alone holds, and the keeper's own tier once it is released while a viewer keeps it.
      const { alerts, delegate, keeper, stream, table } = await running()

      table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), keepingConsumer())
      table.joinFrames(table.videoTiers.get(2)!, 'video', scriptedHolder(), keepingConsumer())
      await settle()
      keeper.release('recording')

      const viewed = delegate.tierDemandStarted.mock.calls.find(([stream]) => stream.tier.id === 2)![0]

      viewed.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))

      for (let seconds = 1; seconds <= 30; seconds++) {
        await vi.advanceTimersByTimeAsync(1000)
        stream.write(fragmentAt(seconds, seconds === 1))
        viewed.write(fragmentAt(seconds, seconds === 1))
      }

      expect([alerts, table.videoTiers.get(1)!.buffer.samples, table.videoTiers.get(2)!.buffer.samples]).toEqual([[], [], []])
    })

    it('keeps nothing a plugin writes after its own fail in its tier\'s buffer while a viewer still holds the failed demand, tells no place of it and raises '
      + 'no tier-resumed', async () => {
      fakeClock()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const { alerts, buffer, stream, table } = await running()
      const place = listeningPlace()

      buffer().takePlace(place)
      table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), keepingConsumer())
      stream.write(fragmentAt(0.5))
      stream.fail('The camera went away.')
      stream.write(fragmentAt(1, true))
      stream.write(fragmentAt(1.5))
      await vi.advanceTimersByTimeAsync(500)

      expect({
        alerts: kinds(alerts),
        kept: kept(buffer()),
        told: place.told,
      }).toEqual({
        alerts: ['tier-failed'],
        kept: [
          'video 0',
          'audio 0',
          'video 0.5',
          'audio 0.5',
        ],
        told: ['video 0.5', 'audio 0.5'],
      })
    })

    it('empties no buffer a viewer reads at its failure or at a long gap, the buffer emptying as the demand leaves its tier', async () => {
      fakeClock()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const ends: [string, number, number][] = []

      for (const end of ['failure', 'long gap'] as const) {
        const { buffer, stream, table } = await running()
        const view = table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), keepingConsumer())

        if (end === 'failure') {
          stream.fail('The camera went away.')
        }

        await vi.advanceTimersByTimeAsync(10000)

        const before = buffer().samples.length

        view.release()
        ends.push([end, before, buffer().samples.length])
      }

      expect(ends).toEqual([
        ['failure', 2, 0],
        ['long gap', 2, 0],
      ])
    })

    it('treats a throw from its place\'s own call as its tier\'s failure, raising tier-failed once and asking again after its first wait', async () => {
      fakeClock()

      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { accessoryUUID, alerts, delegate, stream, table } = await running()

      vi.spyOn(TierKeeper.prototype, 'taken').mockImplementationOnce(() => {
        throw new Error('The keeper failed to read its clock.')
      })
      stream.write(fragmentAt(0.5))
      await vi.advanceTimersByTimeAsync(999)

      expect([alerts, delegate.tierDemandStarted.mock.calls.length, error.mock.calls.length]).toEqual([
        [
          {
            accessoryUUID,
            kind: 'tier-failed',
            level: 'warning',
            sensorUUID: table.sensorUUID,
            sentence: `The library's own reading of the camera buffer failed and ended its hold of the stream of ${name(table.sensorUUID)}, and the library `
              + 'asks for it again.',
            tierId: 1,
          },
        ],
        1,
        1,
      ])

      await vi.advanceTimersByTimeAsync(1)

      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(2)
    })

    describe('a source recovering', () => {
      it('raises no stall and ends nothing at the long gap for a running tier whose source is recovering, and at 30 seconds tells its recording of the '
        + 'gap and ends the view on it, with one stream-failed problem and one tier-failed, and asks for it again', async () => {
        fakeClock()

        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const { alerts, delegate, gap, keeper, table } = await running()
        const viewer = scriptedHolder()
        const view = table.joinFrames(table.videoTiers.get(1)!, 'video', viewer, keepingConsumer())

        viewer.tierFailed.mockImplementation(() => queueMicrotask(() => view.release()))
        // The keeper is told and then the tier table, as the camera controller tells them.
        keeper.sourceRecovering()
        table.sourceRecovering()
        await vi.advanceTimersByTimeAsync(29999)

        const waiting = [
          gap.mock.calls.length,
          viewer.tierFailed.mock.calls.length,
          endsOf(delegate),
        ]

        await vi.advanceTimersByTimeAsync(1)

        const lapsed = [
          gap.mock.calls.length,
          viewer.tierFailed.mock.calls.length,
          endsOf(delegate),
        ]

        await vi.advanceTimersByTimeAsync(1000)

        expect([
          waiting,
          lapsed,
          delegate.tierDemandStarted.mock.calls.length,
          kinds(alerts),
          warn.mock.calls.map(([line]) => line),
        ]).toEqual([
          [0, 0, 0],
          [1, 1, 1],
          2,
          ['tier-failed'],
          [
            `The library ended the stream of ${name(table.sensorUUID)} (no picture within 30 seconds of its source being stated reconnecting), and every `
            + 'session on the tier ends.',
          ],
        ])
      })

      it('restores the stall two seconds and the long gap ten seconds after the next picture, which lands within the 30 seconds, and stretches nothing '
        + 'at a second recovering before it', async () => {
        fakeClock()
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        // One tier hands over a picture five seconds into the wait, and the other is told it is recovering a second time then and hands over nothing. Each
        // keeper is told and then its tier table, as the camera controller tells them.
        const resumed = await running()
        const repeated = await running()
        const recovering = ({ keeper, table }: Rig): void => {
          keeper.sourceRecovering()
          table.sourceRecovering()
        }

        recovering(resumed)
        recovering(repeated)
        await vi.advanceTimersByTimeAsync(5000)
        resumed.stream.write(fragmentAt(1))
        recovering(repeated)

        // Each reading: the resumed tier's alerts, its gaps told and the repeated tier's, at 6.999, 7, 14.999, 15, 29.999 and 30 seconds. Each tier's
        // demand ends as its gap is told, with the keeper's one tier-failed.
        const readings: number[][] = []

        for (const step of [1999, 1, 7999, 1, 14999, 1]) {
          await vi.advanceTimersByTimeAsync(step)
          readings.push([
            resumed.alerts.length,
            resumed.gap.mock.calls.length,
            repeated.gap.mock.calls.length,
          ])
        }

        expect(readings).toEqual([
          [0, 0, 0],
          [1, 0, 0],
          [1, 0, 0],
          [2, 1, 0],
          [2, 1, 0],
          [2, 1, 1],
        ])
        expect([
          kinds(resumed.alerts),
          kinds(repeated.alerts),
        ]).toEqual([
          ['tier-stalled', 'tier-failed'],
          ['tier-failed'],
        ])
      })

      it.each([
        { first: 'the keeper' },
        { first: 'the tier table' },
      ])('tells a held tier still silent 30 seconds after a reconnect told to $first first the same: the gap once, one stream-failed problem and one '
        + 'tier-failed, the view ended and the tier asked for again', async ({ first }) => {
        fakeClock()

        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const { alerts, delegate, gap, keeper, table } = await running()
        const viewer = scriptedHolder()
        const view = table.joinFrames(table.videoTiers.get(1)!, 'video', viewer, keepingConsumer())

        viewer.tierFailed.mockImplementation(() => queueMicrotask(() => view.release()))

        // The tier table told first makes its demand's clock the earlier of the two due at 30 seconds, which the camera controller never does.
        if (first === 'the keeper') {
          keeper.sourceRecovering()
          table.sourceRecovering()
        } else {
          table.sourceRecovering()
          keeper.sourceRecovering()
        }

        await vi.advanceTimersByTimeAsync(29999)

        const waiting = [
          kinds(alerts),
          gap.mock.calls.length,
          endsOf(delegate),
        ]

        await vi.advanceTimersByTimeAsync(1001)

        expect({
          waiting,
          alerts: kinds(alerts),
          gaps: gap.mock.calls.length,
          views: viewer.tierFailed.mock.calls.length,
          ends: endsOf(delegate),
          starts: delegate.tierDemandStarted.mock.calls.length,
          warnings: warn.mock.calls.map(([line]) => line),
        }).toEqual({
          waiting: [[], 0, 0],
          alerts: ['tier-failed'],
          gaps: 1,
          views: 1,
          ends: 1,
          starts: 2,
          warnings: [
            `The library ended the stream of ${name(table.sensorUUID)} (no picture within 30 seconds of its source being stated reconnecting), and every `
            + 'session on the tier ends.',
          ],
        })
      })

      it('raises one tier-failed and asks again for a tier lost while its source is recovering, and still tells its recording of the gap at 30 '
        + 'seconds', async () => {
        fakeClock()
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        const { alerts, delegate, gap, keeper, stream } = await running()

        keeper.sourceRecovering()
        await vi.advanceTimersByTimeAsync(5000)
        stream.fail('The camera went away.')
        await vi.advanceTimersByTimeAsync(1000)

        const asked = delegate.tierDemandStarted.mock.calls.length

        await vi.advanceTimersByTimeAsync(23999)

        const waiting = gap.mock.calls.length

        await vi.advanceTimersByTimeAsync(1)

        expect([
          kinds(alerts),
          asked,
          waiting,
          gap.mock.calls.length,
        ]).toEqual([
          ['tier-failed'],
          2,
          0,
          1,
        ])
      })

      it('leaves a tier not yet running to its first sample\'s bound and a released keeper doing nothing, a clock moved before the release among it',
        async () => {
          fakeClock()

          // A raised keeper whose tier's start has settled and whose stream has handed over nothing.
          const waiting = rig()

          waiting.keeper.raise('recording')
          await settle()
          waiting.keeper.sourceRecovering()

          // A released keeper, told it is recovering before its release and after it.
          const released = await running()

          released.keeper.sourceRecovering()
          released.keeper.release('recording')
          released.keeper.sourceRecovering()
          await vi.advanceTimersByTimeAsync(60000)

          expect([waiting, released].map(({ alerts, delegate, gap }) => [
            kinds(alerts),
            gap.mock.calls.length,
            delegate.tierDemandStarted.mock.calls.length,
          ])).toEqual([
            [
              ['tier-failed'],
              0,
              2,
            ],
            [
              [],
              0,
              1,
            ],
          ])
        },
      )
    })

    describe('an open\'s ask', () => {
      // The moment of each start the delegate was handed, on the faked clock, which a row's script records as each start is called.
      let started: number[] = []

      // The moments of the starts a row's script recorded, each from the moment given.
      function startsFrom(from: number): number[] {
        return started.map(moment => moment - from)
      }

      // Refuses every start of the delegate at once, each recorded at its moment.
      function refusing(delegate: ScriptedTierDelegate): void {
        started = []
        delegate.tierDemandStarted.mockImplementation(async () => {
          started.push(performance.now())
          throw new Error('The camera is busy.')
        })
      }

      // Whether the keeper has armed an ask.
      function asking(keeper: TierKeeper): boolean {
        // @ts-expect-error: private access
        return keeper.target?.standing.asking === true
      }

      it('joins at once as raise does on a keeper not raised, its span set, and starts nothing on a closed keeper whose ask is armed, that ask joining at '
        + 'its own time', async () => {
        fakeClock()
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        const fresh = rig(2000)

        fresh.keeper.raiseNow('recording')

        expect([
          fresh.delegate.tierDemandStarted.mock.calls.length,
          fresh.buffer().span,
        ]).toEqual([1, 2000])

        const closed = rig()

        closed.delegate.tierDemandStarted.mockRejectedValueOnce(new Error('The camera is busy.'))
        closed.keeper.raise('recording')
        await vi.advanceTimersByTimeAsync(0)
        closed.keeper.close()
        closed.keeper.raiseNow('recording')

        const calls = [closed.delegate.tierDemandStarted.mock.calls.length]

        await vi.advanceTimersByTimeAsync(999)
        calls.push(closed.delegate.tierDemandStarted.mock.calls.length)
        await vi.advanceTimersByTimeAsync(1)
        calls.push(closed.delegate.tierDemandStarted.mock.calls.length)

        expect(calls).toEqual([1, 1, 2])
      })

      it.each([
        { reason: 'recording' as const },
        { reason: 'keepRunning' as const },
      ])('asks in its own turn on a keeper raised for $reason whose ask is armed after a refused start, and none at the old ask\'s moment, the next '
        + 'start after a refusal of that one a second on and one tier-failed standing across the call', async ({ reason }) => {
        fakeClock()
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        const { alerts, delegate, keeper } = rig()
        const from = performance.now()

        refusing(delegate)
        keeper.raise(reason)
        await vi.advanceTimersByTimeAsync(500)
        keeper.raiseNow('recording')

        const inTurn = startsFrom(from)

        await vi.advanceTimersByTimeAsync(2500)

        expect([
          inTurn,
          startsFrom(from),
          kinds(alerts),
        ]).toEqual([
          [0, 500],
          [0, 500, 1500],
          ['tier-failed'],
        ])
      })

      it.each([
        {
          hold: 'a start pending',
          raised: async ({ delegate, keeper }: Rig): Promise<void> => {
            pendingStart(delegate)
            keeper.raise('keepRunning')
            await settle()
          },
        },
        {
          hold: 'a stream running',
          raised: async ({ delegate, keeper }: Rig): Promise<void> => {
            keeper.raise('keepRunning')
            await settle()
            streamOf(delegate).write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
            streamOf(delegate).write(fragmentAt(0, true))
          },
        },
        {
          hold: 'the wait on a failed demand another holder keeps',
          raised: async ({ delegate, keeper, table }: Rig): Promise<void> => {
            keeper.raise('keepRunning')
            await settle()
            streamOf(delegate).write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
            streamOf(delegate).write(fragmentAt(0, true))
            table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), keepingConsumer())
            streamOf(delegate).fail('The camera went away.')
            await vi.advanceTimersByTimeAsync(1000)
          },
        },
      ])('leaves a hold that stands as it stands on a keeper with $hold, calling no tierDemandStarted, joining no second hold and setting the span',
        async ({ raised }) => {
          fakeClock()
          vi.spyOn(console, 'warn').mockImplementation(() => undefined)

          const kept = rig(2000)

          await raised(kept)

          const before = kept.delegate.tierDemandStarted.mock.calls.length
          const consumers = streamOf(kept.delegate).statistics().consumers

          kept.keeper.raiseNow('recording')
          await settle()

          expect([
            kept.delegate.tierDemandStarted.mock.calls.length - before,
            streamOf(kept.delegate).statistics().consumers - consumers,
            kept.buffer().span,
          ]).toEqual([0, 0, 2000])
        })

      // The open's own turn cannot show a second hold over the wait on a failed demand, which forms only once that demand leaves the tier: the row reads
      // on until the other holder's release ends it.
      it('leaves the wait on a failed demand another holder keeps as it stands, starting nothing in its turn, and joins one hold once that demand leaves '
        + 'the tier', async () => {
        fakeClock()
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        const { delegate, keeper, table } = rig(2000)

        keeper.raise('keepRunning')
        await settle()
        streamOf(delegate).write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
        streamOf(delegate).write(fragmentAt(0, true))

        const view = table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), keepingConsumer())

        streamOf(delegate).fail('The camera went away.')
        await vi.advanceTimersByTimeAsync(1000)

        const before = delegate.tierDemandStarted.mock.calls.length

        keeper.raiseNow('recording')
        await settle()

        const inTurn = delegate.tierDemandStarted.mock.calls.length - before

        view.release()
        await settle()
        await vi.advanceTimersByTimeAsync(0)
        await settle()

        expect([
          inTurn,
          delegate.tierDemandStarted.mock.calls.length - before,
          streamOf(delegate).statistics().consumers,
        ]).toEqual([0, 1, 1])
      })

      it('starts nothing on a keeper whose wait has doubled past the first and whose latest ask\'s start pends, and asks a second after that start\'s '
        + 'refusal', async () => {
        fakeClock()
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        const { delegate, keeper } = rig()
        const from = performance.now()

        refusing(delegate)
        keeper.raise('recording')
        await vi.advanceTimersByTimeAsync(1000)

        // The third start, at 3 seconds after refusals at 0 and 1, pends until the row refuses it.
        const pending = deferred()

        delegate.tierDemandStarted.mockImplementationOnce(async () => {
          started.push(performance.now())
          await pending.promise
        })
        await vi.advanceTimersByTimeAsync(2500)
        keeper.raiseNow('recording')

        const inTurn = startsFrom(from)

        await vi.advanceTimersByTimeAsync(500)
        pending.reject(new Error('The camera is busy.'))
        await vi.advanceTimersByTimeAsync(2000)

        expect([
          inTurn,
          startsFrom(from),
        ]).toEqual([
          [0, 1000, 3000],
          [0, 1000, 3000, 5000],
        ])
      })

      it('leaves the ask a fresh join lost in its own turn armed, the stream failed inside its start, the next start a second on and the one after a '
        + 'refusal of that one two seconds on', async () => {
        fakeClock()
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        const { delegate, keeper } = rig()
        const from = performance.now()

        refusing(delegate)
        delegate.tierDemandStarted.mockImplementationOnce((stream) => {
          started.push(performance.now())
          stream.fail('The camera went away.')

          return Promise.resolve()
        })
        keeper.raiseNow('recording')

        const inTurn = [
          startsFrom(from),
          asking(keeper),
        ]

        await vi.advanceTimersByTimeAsync(4000)

        expect([
          inTurn,
          startsFrom(from),
        ]).toEqual([
          [
            [0],
            true,
          ],
          [0, 1000, 3000],
        ])
      })

      it('joins one hold at once on a keeper whose ask is armed and none at a second call while that join\'s start pends, its demand ending once the '
        + 'start settles and the reason is released', async () => {
        fakeClock()
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        const { delegate, keeper } = rig()

        delegate.tierDemandStarted.mockRejectedValueOnce(new Error('The camera is busy.'))
        keeper.raise('recording')
        await vi.advanceTimersByTimeAsync(0)

        const pending = pendingStart(delegate)

        keeper.raiseNow('recording')
        keeper.raiseNow('recording')

        const stream = streamOf(delegate)
        const joined = [delegate.tierDemandStarted.mock.calls.length, stream.statistics().consumers]

        pending.resolve()
        await settle()
        keeper.release('recording')
        await settle()

        expect([
          joined,
          endsOf(delegate),
        ]).toEqual([
          [2, 1],
          1,
        ])
      })
    })
  })
})
