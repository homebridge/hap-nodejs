import type { TrackFixture } from '../../../test-utils/mp4Fixtures.js'
import type { CameraProblem } from '../diagnostics/problems.js'
import type { WrittenPacket } from './ProducerReferenceTimeWriter.js'
import type { ServedFragment, ServedReader, ServedRecording } from './ServedRecording.js'

import { Buffer } from 'node:buffer'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { initializationSegment, mediaFragment, skeletonPackets, STYP } from '../../../test-utils/mp4Fixtures.js'
import { detachedReporter, problemsOf } from '../../../test-utils/reporterFixtures.js'
import { settle } from '../../../test-utils/settle.js'
import * as uuid from '../../util/uuid.js'
import { ProducerReferenceTimeWriter } from './ProducerReferenceTimeWriter.js'
import { SERVED_RECORDING_GRACE, SERVED_RECORDINGS_CEILING, ServedRecordings } from './ServedRecording.js'

const VIDEO: TrackFixture = { handler: 'vide', id: 1, timescale: 90000 }
const WALL_CLOCK = Date.parse('2026-11-12T00:00:00.000Z')
const SENSOR = '1a2b3c4d-0000-4000-8000-00000000000a'

// The synthetic camera whose channel a feed that raises its problems is heard on.
const CAMERA = uuid.generate('served recordings spec camera')

// One block every large fragment's bytes view, a quarter of the store's ceiling. A few fragments reach the ceiling without the memory for each.
const QUARTER = Buffer.alloc(SERVED_RECORDINGS_CEILING / 4)
const STORE_FULL = `The camera that records the video sensor "${SENSOR}" held more than the ceiling of 100000000 octets in the recordings it served: the `
  + 'library released their oldest bytes, and a clip that had not begun to send them skips them and goes on.'

// Each fragment's samples sum to FRAGMENT_TICKS at 90 kHz, a whole number of seconds, and its NTP duration D is those seconds in 32.32.
const SAMPLES = 120
const SAMPLE_DURATION = 3000
const FRAGMENT_TICKS = 360000n
const D = 4n << 32n
const P0 = 0xEE9F800000000000n

// A recording stream's packets as a writer wrote them: its initialization segment, then fragments whose decode times count on from the first given.
function stream(count: number, { decodeStart = 0n, wallClock = WALL_CLOCK, writer = new ProducerReferenceTimeWriter() } = {}): WrittenPacket[] {
  return [
    writer.writePacket(initializationSegment(VIDEO), wallClock),
    ...Array.from({ length: count }, (_, index) => writer.writePacket(mediaFragment({
      decodeTime: decodeStart + BigInt(index) * FRAGMENT_TICKS,
      defaultDuration: SAMPLE_DURATION,
      samples: SAMPLES,
      trackId: 1,
    }), wallClock)),
  ]
}

// A stream's packets as `stream` writes them, each fragment's bytes the quarter block.
function largeStream(count: number, options?: Parameters<typeof stream>[1]): WrittenPacket[] {
  return stream(count, options).map(packet => ({
    ...packet,
    fragments: packet.fragments.map(fragment => ({ ...fragment, bytes: QUARTER })),
  }))
}

// A feed whose problems a row does not read, its reporter of no camera.
function quietFeed(): ServedRecordings {
  return new ServedRecordings({
    reporter: detachedReporter(),
    sensorUUID: SENSOR,
  })
}

// A feed that holds, raising its problems for the synthetic camera, and the problems heard on that camera's channel.
function alertingFeed(): { alerts: CameraProblem[], feed: ServedRecordings } {
  const { problems, reporter } = problemsOf(CAMERA)

  return {
    alerts: problems,
    feed: Object.assign(new ServedRecordings({ reporter, sensorUUID: SENSOR }), { holding: true }),
  }
}

// A recording of a feed that holds, with the packets given added.
function recorded(packets: WrittenPacket[], feed = Object.assign(quietFeed(), { holding: true })): ServedRecording {
  const recording = feed.begin()

  for (const packet of packets) {
    recording.add(packet)
  }

  return recording
}

// Which of a recording's fragments still hold their bytes.
function held(recording: ServedRecording): boolean[] {
  return Array.from({ length: recording.length }, (_, index) => recording.fragment(index)?.bytes !== undefined)
}

// Every fragment a reader yields until it ends.
async function drain(reader: ServedReader): Promise<number[]> {
  const indexes: number[] = []

  for await (const { index } of reader) {
    indexes.push(index)
  }

  return indexes
}

function placeOf(fragment: ServedFragment | undefined): bigint | undefined {
  return fragment?.place
}

// A video level's fragment as its stamp wrote it on a stream the writer given has anchored, at the decode time given, its bytes the block given where one
// is given.
function levelFragment(writer: ProducerReferenceTimeWriter, decodeTime: bigint, bytes?: Buffer): WrittenPacket {
  const written = writer.writeLevel(2, mediaFragment({
    decodeTime,
    defaultDuration: SAMPLE_DURATION,
    samples: SAMPLES,
    trackId: 1,
  }))

  return (bytes === undefined)
    ? written
    : {
        ...written,
        fragments: written.fragments.map(fragment => ({ ...fragment, bytes })),
      }
}

// Adds to a recording the initialization segment of tier 2's level and a fragment of it for each served fragment named, each settling the ones before it.
function addLevel(recording: ServedRecording, writer: ProducerReferenceTimeWriter, hangs: number[], bytes?: Buffer): void {
  recording.add(writer.writeLevel(2, initializationSegment(VIDEO)), { settled: 0, tierId: 2 })

  for (const index of hangs) {
    recording.add(levelFragment(writer, BigInt(index) * FRAGMENT_TICKS, bytes), { fragment: index, settled: index, tierId: 2 })
  }
}

// Which fragments of tier 2's latest level run still hold their bytes.
function levelHeld(recording: ServedRecording): boolean[] {
  return recording.levels.get(2)?.at(-1)?.fragments.map(({ bytes }) => bytes !== undefined) ?? []
}

// The octets a feed counts.
function octetsOf(feed: ServedRecordings): number {
  // @ts-expect-error: private access
  return feed.octets as number
}

describe('servedRecording', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  describe('the timeline', () => {
    it('places the first fragment at its prft time and each later one at the end of the one before, with its bytes, durations and initialization segment', () => {
      const packets = stream(3)
      const recording = recorded(packets)

      expect(recording.length).toBe(3)

      for (let index = 0; index < 3; index++) {
        expect(recording.fragment(index)).toEqual({
          bytes: packets[index + 1].fragments[0].bytes,
          duration: D,
          index,
          place: P0 + BigInt(index) * D,
          runs: [
            { baseMediaDecodeTime: BigInt(index) * FRAGMENT_TICKS, duration: FRAGMENT_TICKS, trackId: 1 },
          ],
          timescaleDuration: FRAGMENT_TICKS,
        })
      }

      expect(recording.run?.initialization).toEqual(packets[0].initialization?.bytes)
    })

    it('keeps each track\'s run of a fragment of picture and sound as the writer read it, its decode time and its duration, and places the fragment by its '
      + 'video run alone', () => {
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded([
        writer.writePacket(initializationSegment(VIDEO, { handler: 'soun', id: 2, timescale: 48000 }), WALL_CLOCK),
        ...[0n, 1n].map(index => writer.writePacket(mediaFragment(
          {
            decodeTime: index * FRAGMENT_TICKS,
            defaultDuration: SAMPLE_DURATION,
            samples: SAMPLES,
            trackId: 1,
          },
          {
            decodeTime: 960n + index * 192960n,
            defaultDuration: 960,
            samples: 201,
            trackId: 2,
          },
        ), WALL_CLOCK)),
      ])

      expect(recording.fragment(0)?.runs).toEqual([
        { baseMediaDecodeTime: 0n, duration: FRAGMENT_TICKS, trackId: 1 },
        { baseMediaDecodeTime: 960n, duration: 192960n, trackId: 2 },
      ])
      expect(recording.fragment(1)?.runs).toEqual([
        { baseMediaDecodeTime: FRAGMENT_TICKS, duration: FRAGMENT_TICKS, trackId: 1 },
        { baseMediaDecodeTime: 960n + 192960n, duration: 192960n, trackId: 2 },
      ])
      expect(recording.fragment(0)).toMatchObject({ duration: D, place: P0, timescaleDuration: FRAGMENT_TICKS })
      expect(recording.fragment(1)?.place).toBe(P0 + D)
    })

    it('finds a fragment start within half a fragment of a place, inclusive, the earlier when two are, and none outside', () => {
      const recording = recorded(stream(3))

      expect(placeOf(recording.fragmentAt(P0 + D + D / 2n, 'start'))).toBe(P0 + D)
      expect(placeOf(recording.fragmentAt(P0 + D + D / 2n + 1n, 'start'))).toBe(P0 + 2n * D)
      expect(placeOf(recording.fragmentAt(P0 - D / 2n, 'start'))).toBe(P0)
      expect(recording.fragmentAt(P0 - D / 2n - 1n, 'start')).toBeUndefined()
      expect(recording.fragmentAt(P0 + 2n * D + D / 2n + 1n, 'start')).toBeUndefined()
    })

    it('finds a fragment end within half a fragment of a place, and none past the last end\'s reach', () => {
      const recording = recorded(stream(3))

      expect(placeOf(recording.fragmentAt(P0 + D - 10n, 'end'))).toBe(P0)
      expect(placeOf(recording.fragmentAt(P0 + 3n * D + D / 2n, 'end'))).toBe(P0 + 2n * D)
      expect(recording.fragmentAt(P0 + 3n * D + D / 2n + 1n, 'end')).toBeUndefined()
    })

    it('places fragments and finds them across the NTP era\'s wrap', () => {
      const recording = recorded(stream(2, {
        wallClock: Date.parse('2036-02-07T06:28:15.000Z'),
      }))
      const first = 0xFFFFFFFF00000000n

      expect(recording.fragment(0)?.place).toBe(first)
      expect(recording.fragment(1)?.place).toBe(0x300000000n)
      expect(placeOf(recording.fragmentAt(0x300000000n - 1000n, 'start'))).toBe(0x300000000n)
      expect(placeOf(recording.fragmentAt(2n ** 64n - 1n, 'start'))).toBe(first)
      expect(placeOf(recording.fragmentAt(0x300000000n, 'end'))).toBe(first)
    })

    // Half a fragment past the first fragment's start lies past the wrap, where the place restarts from zero.
    it('finds a fragment that starts before the NTP era\'s wrap from a place past it', () => {
      const recording = recorded(stream(2, {
        wallClock: Date.parse('2036-02-07T06:28:15.000Z'),
      }))

      expect(placeOf(recording.fragmentAt(0x100000000n, 'start'))).toBe(0xFFFFFFFF00000000n)
    })

    it('follows a recording live from a fragment and ends at the recording\'s end', async () => {
      const packets = stream(4)
      const recording = recorded(packets.slice(0, 2))
      const reading = drain(recording.read(0))

      await settle()
      recording.add(packets[2])
      await settle()
      recording.add(packets[3])
      recording.end()
      recording.add(stream(1)[1])

      await expect(reading).resolves.toEqual([0, 1, 2])
      expect(recording.length).toBe(3)
    })
  })

  describe('what a recording holds', () => {
    it('keeps every fragment until the first verdict, then from the one before the latest judged, never moving back', () => {
      const recording = recorded(stream(6))

      expect(held(recording)).toEqual([true, true, true, true, true, true])
      expect(recording.judged(P0 + 2n * D, true)).toBe(true)
      expect(held(recording)).toEqual([false, true, true, true, true, true])
      expect(recording.judged(P0 + 3n * D, false)).toBe(true)
      expect(held(recording)).toEqual([false, false, true, true, true, true])
      expect(recording.judged(P0 + D, true)).toBe(true)
      expect(held(recording)).toEqual([false, false, true, true, true, true])
      expect(recording.latestShouldRecord).toBe(2)
      expect(recording.judged(P0 + 5n * D + D / 2n + 1n, true)).toBe(false)
      expect(recording.latestShouldRecord).toBe(2)
      expect(recording.fragmentAt(P0, 'start')).toEqual({
        duration: D,
        index: 0,
        place: P0,
        runs: [
          { baseMediaDecodeTime: 0n, duration: FRAGMENT_TICKS, trackId: 1 },
        ],
        timescaleDuration: FRAGMENT_TICKS,
      })
    })

    it('skips a packet with no reading or with neither initialization nor fragment, and turns unusable at a fragment it cannot place, never throwing', async () => {
      const writer = new ProducerReferenceTimeWriter()
      const packets = stream(2, { writer })
      const recording = recorded(packets)
      const reading = drain(recording.read(0))

      recording.add(writer.writePacket(Buffer.alloc(1), WALL_CLOCK))
      recording.add(writer.writePacket(STYP, WALL_CLOCK))

      expect(recording.closed).toBe(false)

      // A fragment whose video run has no samples has no duration.
      expect(() => recording.add(writer.writePacket(mediaFragment({ decodeTime: 2n * FRAGMENT_TICKS, trackId: 1 }), WALL_CLOCK))).not.toThrow()
      expect(recording.closed).toBe(true)
      await expect(reading).resolves.toEqual([0, 1])

      const orphan = recorded([packets[1]])

      expect(orphan.closed).toBe(true)
      expect(orphan.length).toBe(0)
    })

    it('turns unusable at a fragment whose video run\'s samples sum to no time, reading it as closed, never throwing', async () => {
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(2, { writer }))
      const reading = drain(recording.read(0))
      const zeroLength = mediaFragment({
        decodeTime: 2n * FRAGMENT_TICKS,
        defaultDuration: 0,
        samples: SAMPLES,
        trackId: 1,
      })

      expect(() => recording.add(writer.writePacket(zeroLength, WALL_CLOCK))).not.toThrow()
      expect(recording.closed).toBe(true)
      expect(recording.length).toBe(2)
      await expect(reading).resolves.toEqual([0, 1])
    })

    it('keeps every fragment a reader has not reported sent, releasing a sent one once the verdicts pass it, and all it kept once it ends', async () => {
      const packets = stream(6)
      const recording = recorded(packets.slice(0, 1))
      const reader = recording.read(0)

      for (let index = 0; index < 6; index++) {
        recording.add(packets[index + 1])
        recording.judged(P0 + BigInt(index) * D, true)
      }

      expect(held(recording)).toEqual([true, true, true, true, true, true])

      reader.sent(0)
      reader.sent(1)
      reader.sent(4)

      expect(held(recording)).toEqual([false, false, true, true, true, true])

      reader.end()

      expect(held(recording)).toEqual([false, false, false, false, true, true])
      await expect(drain(reader)).resolves.toEqual([])
    })

    it('yields a reader the recording\'s own record of a fragment another reader reported sent and released, with no bytes, and ends it at the '
      + 'recording\'s end', async () => {
      const feed = quietFeed()
      const packets = stream(3)
      const recording = recorded(packets.slice(0, 1), feed)
      const first = recording.read(1)

      recording.add(packets[1])
      recording.add(packets[2])
      recording.add(packets[3])
      first.sent(2)

      expect(held(recording)).toEqual([false, true, false])

      const yielded: ServedFragment[] = []
      const second = recording.read(1)

      recording.end()

      for await (const fragment of second) {
        yielded.push(fragment)
      }

      expect(yielded.map(({ index }) => index)).toEqual([1, 2])
      expect(yielded[1]).toBe(recording.fragment(2))
      expect(yielded[1].bytes).toBeUndefined()
      first.end()
    })

    it('keeps for a reader bounded at a fragment every one through it not reported sent and none past it, releasing those past it as the bound moves, '
      + 'and needs them again once the bound is lifted', () => {
      const feed = quietFeed()
      const packets = stream(5)
      const recording = recorded(packets.slice(0, 1), feed)
      const reader = recording.read(0)

      for (const packet of packets.slice(1, 5)) {
        recording.add(packet)
      }

      reader.sent(0)

      expect(held(recording)).toEqual([false, true, true, true])

      reader.needThrough(1)

      expect([0, 1, 2, 3].map(index => reader.needs(index))).toEqual([false, true, false, false])
      expect(held(recording)).toEqual([false, true, false, false])

      reader.needThrough()
      recording.add(packets[5])

      expect([0, 1, 2, 3, 4].map(index => reader.needs(index))).toEqual([false, true, true, true, true])
      expect(held(recording)).toEqual([false, true, false, false, true])
      reader.end()
    })

    it('keeps no fragment\'s bytes with no reader while the feed does not hold, and keeps them from the moment it holds', () => {
      const feed = quietFeed()
      const packets = stream(5)
      const recording = recorded(packets.slice(0, 2), feed)

      expect(held(recording)).toEqual([false])

      const reader = recording.read(1)

      recording.add(packets[2])
      recording.add(packets[3])

      expect(held(recording)).toEqual([false, true, true])

      reader.sent(1)

      expect(held(recording)).toEqual([false, false, true])

      feed.holding = true
      recording.add(packets[4])
      reader.end()

      expect(held(recording)).toEqual([false, false, true, true])

      feed.holding = false

      expect(held(recording)).toEqual([false, false, false, false])
    })
  })

  describe('the feed', () => {
    it('begins a recording per stream, finds a start and takes a verdict in an older one a reader reads, and drops every one at a clear', async () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const older = recorded(stream(2), feed)
      const newer = recorded(stream(2, { wallClock: WALL_CLOCK + 60000 }), feed)
      const reader = older.read(0)
      const reading = drain(reader)

      older.end()

      expect(feed.fragmentAt(P0 + D, 'start')).toEqual({
        fragment: older.fragment(1),
        recording: older,
      })
      expect(feed.judged(P0 + D, true)).toEqual({ index: 1, recording: older })
      expect(older.latestShouldRecord).toBe(1)
      expect(newer.latestShouldRecord).toBeUndefined()
      expect(feed.judged(P0 - D, true)).toBeUndefined()
      await expect(reading).resolves.toEqual([0, 1])

      // The iterator ended with its recording, and the reader keeps what it needs until the clear ends it.
      expect(reader.done).toBe(false)

      feed.clear()

      expect(reader.done).toBe(true)
      expect(feed.fragmentAt(P0 + D, 'start')).toBeUndefined()
      expect([older.closed, newer.closed]).toEqual([true, true])

      newer.add(stream(1)[1])

      expect(newer.length).toBe(0)

      {
        using disposed = Object.assign(quietFeed(), { holding: true })

        recorded(stream(1), disposed).read(0)
      }
    })

    it('finds a start and takes a verdict in the newer of two recordings that hold the same place', () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const older = recorded(stream(2), feed)
      const newer = recorded(stream(2), feed)

      expect(feed.fragmentAt(P0 + D, 'start')?.recording).toBe(newer)
      expect(feed.judged(P0 + D, true)).toEqual({ index: 1, recording: newer })
      expect([older.latestShouldRecord, newer.latestShouldRecord]).toEqual([undefined, 1])
    })
  })

  describe('the ceiling', () => {
    it('releases the oldest bytes past the ceiling, the older recording\'s first, needed or not, with one alert, and a reader yields their record with no '
      + 'bytes', async () => {
      const { alerts, feed } = alertingFeed()
      const newerPackets = largeStream(5, { wallClock: WALL_CLOCK + 60000 })
      const older = recorded(largeStream(2), feed)
      const iterator = older.read(0)[Symbol.asyncIterator]()
      const newer = recorded(newerPackets.slice(0, 3), feed)

      await expect(iterator.next()).resolves.toMatchObject({
        done: false,
        value: { index: 0 },
      })

      // Four quarters stand at the ceiling, which the store may hold.
      expect([
        held(older),
        held(newer),
      ]).toEqual([
        [true, true],
        [true, true],
      ])
      expect(alerts).toEqual([])

      newer.add(newerPackets[3])

      expect([
        held(older),
        held(newer),
      ]).toEqual([
        [false, true],
        [true, true, true],
      ])

      newer.add(newerPackets[4])

      expect([
        held(older),
        held(newer),
      ]).toEqual([
        [false, false],
        [true, true, true, true],
      ])

      newer.add(newerPackets[5])

      expect([
        held(older),
        held(newer),
      ]).toEqual([
        [false, false],
        [false, true, true, true, true],
      ])
      expect(alerts).toEqual([
        {
          accessoryUUID: CAMERA,
          kind: 'store-full',
          level: 'warning',
          sensorUUID: SENSOR,
          sentence: STORE_FULL,
        },
      ])

      // The reader had yielded the first fragment, and yields the recording's own record of the second, whose bytes the ceiling released, without ending.
      const { done, value } = await iterator.next()

      expect(done).toBe(false)
      expect(value).toBe(older.fragment(1))
      expect(older.fragment(1)?.bytes).toBeUndefined()
      await iterator.return(undefined)
    })

    it('keeps an episode open while the rules keep the bytes it released, ends it once they keep the store under the ceiling, and alerts the next', () => {
      const { alerts, feed } = alertingFeed()
      const packets = largeStream(9)
      const recording = recorded(packets.slice(0, 6), feed)
      const reader = recording.read(0)

      expect(held(recording)).toEqual([false, true, true, true, true])
      expect(alerts).toHaveLength(1)

      // A reading that releases nothing leaves the episode open while the reader still needs the fragment the ceiling released.
      expect(recording.judged(P0, true)).toBe(true)
      recording.add(packets[6])

      expect(held(recording)).toEqual([false, false, true, true, true, true])
      expect(alerts).toHaveLength(1)

      // With the reader gone and the verdicts past them, the rules keep none of what the ceiling released, and three quarters stand under it.
      expect(recording.judged(P0 + 4n * D, true)).toBe(true)
      reader.end()

      expect(held(recording)).toEqual([false, false, false, true, true, true])

      recording.add(packets[7])

      expect(alerts).toHaveLength(1)

      recording.add(packets[8])

      expect(held(recording)).toEqual([
        false,
        false,
        false,
        false,
        true,
        true,
        true,
        true,
      ])
      expect(alerts).toHaveLength(2)
    })

    it('ends an episode at a clear, the next store past the ceiling raising its own problem', () => {
      const { alerts, feed } = alertingFeed()

      recorded(largeStream(5), feed)
      feed.clear()
      recorded(largeStream(5), feed)

      expect(alerts).toHaveLength(2)
    })
  })

  describe('the grace', () => {
    it('keeps an ended recording for the grace, a reader holding it until the grace after its end, the last of two readers arming it', () => {
      vi.useFakeTimers()

      const feed = Object.assign(quietFeed(), { holding: true })
      const recording = recorded(stream(2), feed)

      recording.end()
      vi.advanceTimersByTime(SERVED_RECORDING_GRACE - 1)

      expect(feed.fragmentAt(P0 + D, 'start')?.recording).toBe(recording)
      expect(feed.judged(P0 + D, true)).toEqual({ index: 1, recording })

      const first = recording.read(1)
      const second = recording.read(1)

      vi.advanceTimersByTime(SERVED_RECORDING_GRACE)
      first.end()

      expect(vi.getTimerCount()).toBe(0)

      second.end()
      vi.advanceTimersByTime(SERVED_RECORDING_GRACE - 1)

      expect(feed.fragmentAt(P0 + D, 'start')?.recording).toBe(recording)

      vi.advanceTimersByTime(1)

      expect(feed.fragmentAt(P0 + D, 'start')).toBeUndefined()
      expect(recording.length).toBe(0)
    })

    it('leaves no timer after a clear with a reader open on an ended recording, or after disposal', () => {
      vi.useFakeTimers()

      const feed = Object.assign(quietFeed(), { holding: true })
      const read = recorded(stream(1), feed)

      read.read(0)
      read.end()
      recorded(stream(1), feed).end()

      expect(vi.getTimerCount()).toBe(1)

      feed.clear()

      expect(vi.getTimerCount()).toBe(0)

      {
        using disposed = quietFeed()

        recorded(stream(1), disposed).end()

        expect(vi.getTimerCount()).toBe(1)
      }

      expect(vi.getTimerCount()).toBe(0)
    })
  })

  describe('a real muxer\'s boxes', () => {
    it('places the skeleton\'s fragments by their durations from the first fragment\'s box', () => {
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(skeletonPackets().map(packet => writer.writePacket(packet, WALL_CLOCK)))

      expect(recording.length).toBe(2)
      expect(recording.fragment(0)?.place).toBe(P0)
      expect(recording.fragment(1)?.place).toBe(P0 + (62424n << 32n) / 15360n)
      expect(recording.run?.sampleEntries.get(1)).toEqual({
        codec: 'avc1.4d400a',
        height: 36,
        type: 'avc1',
        width: 64,
      })
    })
  })

  describe('video levels', () => {
    // One block every large level fragment's bytes view, an eighth of the store's ceiling.
    const EIGHTH = QUARTER.subarray(0, SERVED_RECORDINGS_CEILING / 8)

    it('keeps each level\'s fragment on the served fragment it hangs from, its bytes tallied, and releases them with that fragment by the release rule', () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(3, { writer }), feed)
      const served = octetsOf(feed)

      addLevel(recording, writer, [0, 1, 2])

      const level = recording.levels.get(2)![0]
      const octets = level.fragments.map(({ bytes }) => bytes!.length)

      expect(level.fragments.map(({ decodeTime, hangsFrom, timescaleDuration }) => [hangsFrom, decodeTime, timescaleDuration])).toEqual([
        [0, 0n, FRAGMENT_TICKS],
        [1, FRAGMENT_TICKS, FRAGMENT_TICKS],
        [2, 2n * FRAGMENT_TICKS, FRAGMENT_TICKS],
      ])
      expect(octetsOf(feed)).toBe(served + octets[0] + octets[1] + octets[2])

      // A verdict on the third fragment keeps the one before it on, and the first goes with its level's fragment.
      expect(recording.judged(P0 + 2n * D, true)).toBe(true)
      expect([
        held(recording),
        levelHeld(recording),
      ]).toEqual([
        [false, true, true],
        [false, true, true],
      ])
      expect(octetsOf(feed)).toBe(served * 2 / 3 + octets[1] + octets[2])
    })

    it('releases a level\'s bytes with its served fragment past the ceiling, oldest first, a level\'s add past it releasing at once, with one alert', () => {
      const { alerts, feed } = alertingFeed()
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(largeStream(3, { writer }), feed)

      // Three quarters served and two eighths of levels stand at the ceiling, and a third eighth passes it.
      addLevel(recording, writer, [0, 1], EIGHTH)

      expect([
        held(recording),
        levelHeld(recording),
        alerts,
      ]).toEqual([
        [true, true, true],
        [true, true],
        [],
      ])

      recording.add(levelFragment(writer, 2n * FRAGMENT_TICKS, EIGHTH), { fragment: 2, settled: 2, tierId: 2 })

      expect([
        held(recording),
        levelHeld(recording),
        octetsOf(feed),
        alerts.map(({ kind }) => kind),
      ]).toEqual([
        [false, true, true],
        [false, true, true],
        SERVED_RECORDINGS_CEILING * 3 / 4,
        ['store-full'],
      ])
    })

    it('keeps one episode open while the rules keep the level bytes the ceiling released with their served fragment, alerting once', () => {
      const { alerts, feed } = alertingFeed()
      const writer = new ProducerReferenceTimeWriter()
      const packets = largeStream(4, { writer })
      const recording = recorded(packets.slice(0, 4), feed)

      recording.read(0)
      addLevel(recording, writer, [0, 1, 2], EIGHTH)

      // The ceiling released the first fragment with its level's, which the reader still needs: a reading that releases nothing leaves the episode open,
      // the store three quarters and the owed bytes three eighths.
      recording.add({
        bytes: Buffer.alloc(0),
        fragments: [],
      }, { settled: 3, tierId: 2 })
      recording.add(packets[4])
      recording.add(levelFragment(writer, 3n * FRAGMENT_TICKS, EIGHTH), { fragment: 3, settled: 3, tierId: 2 })

      expect([
        held(recording),
        levelHeld(recording),
        alerts.map(({ kind }) => kind),
      ]).toEqual([
        [false, false, true, true],
        [false, false, true, true],
        ['store-full'],
      ])
    })

    it('drops a level\'s fragment for a served fragment whose bytes are released, counting it nowhere', () => {
      const feed = quietFeed()
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(2, { writer }), feed)

      addLevel(recording, writer, [0, 1])

      expect([
        held(recording),
        recording.levels.get(2)![0].fragments,
        octetsOf(feed),
      ]).toEqual([
        [false, false],
        [],
        0,
      ])
    })

    it('keeps with no bytes and counting nowhere a level\'s fragment whose served fragment the ceiling released while a reader needs it, and drops one '
      + 'whose served fragment the release rule released or the recording never placed', () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(2, { writer }), feed)

      // A reader needs every fragment, and the ceiling takes the first, which the release rule still keeps.
      recording.read(0)
      recording.releaseOldest()

      const octets = octetsOf(feed)

      addLevel(recording, writer, [0])
      // A level fragment hanging from a served fragment the recording never placed, as a close's drain can hand one.
      recording.add(levelFragment(writer, 2n * FRAGMENT_TICKS), { fragment: 2, settled: 3, tierId: 2 })

      // A recording whose feed does not hold and which no reader reads releases each served fragment by the rule as it arrives.
      const ruleWriter = new ProducerReferenceTimeWriter()
      const released = recorded(stream(1, { writer: ruleWriter }), quietFeed())

      addLevel(released, ruleWriter, [0])

      expect([
        held(recording),
        recording.levels.get(2)![0].fragments.map(({ bytes, decodeTime, hangsFrom, timescaleDuration }) => [
          hangsFrom,
          decodeTime,
          timescaleDuration,
          bytes,
        ]),
        octetsOf(feed) - octets,
        held(released),
        released.levels.get(2)![0].fragments,
      ]).toEqual([
        [false, true],
        [
          [0, 0n, FRAGMENT_TICKS, undefined],
        ],
        0,
        [false],
        [],
      ])
    })

    it('keeps no record of a level\'s fragment whose served fragment the release rule released, though the rule keeps that fragment by the time the '
      + 'level\'s arrives: as the feed starts holding, and as a reader opens at it', () => {
      // A recording whose feed does not hold and which no reader reads releases its served fragment by the rule as it arrives, and the feed then holds.
      const feed = quietFeed()
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(1, { writer }), feed)

      feed.holding = true
      addLevel(recording, writer, [0])

      // A reader opens at the first fragment of a recording the rule released both fragments of.
      const readWriter = new ProducerReferenceTimeWriter()
      const read = recorded(stream(2, { writer: readWriter }), quietFeed())

      read.read(0)
      addLevel(read, readWriter, [0, 1])

      expect([
        held(recording),
        recording.levels.get(2)![0].fragments,
        held(read),
        read.levels.get(2)![0].fragments,
      ]).toEqual([
        [false],
        [],
        [false, false],
        [],
      ])
    })

    it('takes a settled mark that carries no bytes, moving it forward only, settles a run at its end mark, and settles every run at the recording\'s end and '
      + 'drop, dropping a level packet before its run\'s initialization segment', () => {
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(3, { writer }))
      const mark = (settled: number, tierId = 2): void => recording.add({
        bytes: Buffer.alloc(0),
        fragments: [],
      }, { settled, tierId })
      const settled = (): number[] => [
        ...recording.levels.values(),
      ].flatMap(runs => runs.map(run => run.settled))

      addLevel(recording, writer, [])
      recording.add(levelFragment(writer, 0n), { fragment: 0, settled: 1, tierId: 3 })
      mark(2, 3)
      mark(2)
      mark(1)

      expect([
        [
          ...recording.levels.keys(),
        ],
        settled(),
      ]).toEqual([
        [2],
        [2],
      ])

      mark(Infinity)
      addLevel(recording, writer, [0])

      expect(settled()).toEqual([Infinity, 0])

      recording.end()

      expect(settled()).toEqual([Infinity, Infinity])

      const runs = recording.levels.get(2)!

      recording.drop()

      expect([
        runs.map(run => run.settled),
        recording.levels.size,
        levelHeld(recording),
      ]).toEqual([
        [Infinity, Infinity],
        0,
        [],
      ])

      // A fragment a recording cannot place turns it unusable, which settles every run as its end does.
      const unusableWriter = new ProducerReferenceTimeWriter()
      const unusable = recorded(stream(1, { writer: unusableWriter }))

      addLevel(unusable, unusableWriter, [0])
      unusable.add(unusableWriter.writePacket(mediaFragment({ decodeTime: FRAGMENT_TICKS, trackId: 1 }), WALL_CLOCK))

      expect([
        unusable.closed,
        unusable.levels.get(2)!.map(run => run.settled),
      ]).toEqual([
        true,
        [Infinity],
      ])
    })
  })
})
