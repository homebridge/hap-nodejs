import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import { expect } from 'vitest'

import { FrameCutter } from './FrameCutter.js'
import { ClockRun, RTPClock } from './RTPClock.js'

// A frame's time n frames after a source's first at 30 frames a second, rounded to the microsecond as a source's clock gives it.
function frameTime(base: number, frame: number): number {
  return base + Math.round(frame * 1000000 / 30)
}

// Places a picture frame on a run as the frame entry does: a mark ends the run where the picture has placed a sample in it, which an open run has here,
// since the helper places a picture in each run it opens, and a frame that finds the run ended opens it at its own time, a frame carrying no decode time.
function placeFrame(run: ClockRun, time: number, discontinuity: boolean, moment: number): number | undefined {
  if (discontinuity && run.open) {
    run.end()
  }

  if (!run.open) {
    run.openAt(time, moment)
  }

  return run.place('video', time)
}

describe('rtpClock', () => {
  it('places a run\'s first frame at its moment and each later one by its time\'s distance from the first, 3000 ticks a frame with no drift', () => {
    const clock = new RTPClock(1000, 7)
    const run = new ClockRun(clock)
    const base = 5000000
    const timestamps = [
      placeFrame(run, base, false, 2000)!,
    ]

    // Each later frame arrives at a moment of its own, a little late or early, which placement never reads.
    for (let frame = 1; frame <= 1000; frame++) {
      timestamps.push(placeFrame(run, frameTime(base, frame), false, 2000 + frame * 33 + (frame % 7))!)
    }

    expect(timestamps[0]).toBe(clock.timestamp('video', 2000))
    expect(timestamps[0]).toBe(7 + 90000)
    expect(timestamps.slice(1).every((timestamp, index) => timestamp - timestamps[index] === 3000)).toBe(true)
    expect(timestamps[1000] - timestamps[0]).toBe(3000000)
  })

  it('places frames 33,339 microseconds apart by each one\'s distance from the run\'s first, 3000.51 ticks a frame, and never by summing rounded steps', () => {
    const run = new ClockRun(new RTPClock(0, 0))
    const timestamps = Array.from({ length: 1001 }, (_timestamp, frame) => placeFrame(run, frame * 33339, false, frame * 33))

    // Steps rounded one at a time would land the thousandth frame at 3,001,000, where its own distance rounded once lands it at 3,000,510.
    expect(timestamps.every((timestamp, frame) => timestamp === Math.round(frame * 33339 * 90000 / 1000000))).toBe(true)
    expect(timestamps[1000]).toBe(3000510)
  })

  it('places a discontinuity at its moment, and one tick after the highest timestamp given when its moment is not past it', () => {
    const clock = new RTPClock(0, 0)
    const run = new ClockRun(clock)

    expect(placeFrame(run, 0, false, 1000)).toBe(90000)
    expect(placeFrame(run, 0, true, 6000)).toBe(540000)
    expect(run.opened).toBe(true)

    // Ten seconds of the source's time arrive over ten seconds of the clock, which keeps the run, and a discontinuity at that same moment finds its
    // moment's timestamp no later than the highest the run placed.
    expect(placeFrame(run, 10000000, false, 16000)).toBe(540000 + 900000)
    expect(run.opened).toBe(false)
    expect(placeFrame(run, 0, true, 16000)).toBe(540000 + 900000 + 1)
    expect(run.opened).toBe(true)
  })

  it('keeps the run of a source that pauses ten seconds and resumes on its own time', () => {
    const run = new ClockRun(new RTPClock(0, 0))

    placeFrame(run, 0, false, 0)
    placeFrame(run, 33333, false, 33)

    expect(placeFrame(run, 33333 + 10000000, false, 10033)).toBe(3000 + 900000)
    expect(run.opened).toBe(false)
  })

  it('keeps timestamps whole across 2^32: the wire wraps them with their steps kept and a later run never lands behind them', () => {
    const run = new ClockRun(new RTPClock(0, 0x100000000 - 4000))
    const cutter = new FrameCutter('video', Buffer.alloc(200))
    const frame = Buffer.from('0000000302011e', 'hex')
    const written = (timestamp: number): number => {
      cutter.cut(frame, timestamp, false)

      return cutter.next()!.readUInt32BE(4)
    }
    const timestamps = [0, 1, 2].map(index => placeFrame(run, frameTime(0, index), false, index * 33)!)

    expect(timestamps).toEqual([0x100000000 - 4000, 0x100000000 - 1000, 0x100000000 + 2000])
    expect(timestamps.map(written)).toEqual([0xFFFFFFFF - 3999, 0xFFFFFFFF - 999, 2000])
    expect(placeFrame(run, 0, true, 0)).toBe(0x100000000 + 2001)
    expect(written(0x100000000 + 2001)).toBe(2001)
  })

  it('places a frame arriving at one moment on a video run and an audio run of one clock at that moment\'s timestamp, each at its own rate', () => {
    const clock = new RTPClock(0, 1000)
    const video = new ClockRun(clock)
    const audio = new ClockRun(clock)

    video.openAt(123456789, 500)
    audio.openAt(987, 500)

    expect(video.place('video', 123456789)).toBe(1000 + 45000)
    expect(audio.place('audio', 987)).toBe(1000 + 24000)
  })

  it('places a picture and a sound of one run at their presentation times\' distance from its origin, the decode time of its first sample, each at '
    + 'its own rate, and marks each medium\'s first sample of the run', () => {
    const clock = new RTPClock(0, 0)
    const run = new ClockRun(clock)
    const placed: [number | undefined, boolean][] = []
    const place = (medium: 'audio' | 'video', time: number): void => {
      placed.push([
        run.place(medium, time),
        run.opened,
      ])
    }

    // A keyframe decoded at 2 s and presented 66,667 microseconds after, which opens the run at 1 s, then a sound at 2.5 s and a picture at 2.1 s.
    run.openAt(2000000, 1000)
    place('video', 2066667)
    place('audio', 2500000)
    place('video', 2100000)
    place('audio', 2520000)

    expect(placed).toEqual([
      [90000 + 6000, true],
      [48000 + 24000, true],
      [90000 + 9000, false],
      [48000 + 24960, false],
    ])
  })

  it('opens a later run at the least moment whose timestamps pass each medium\'s highest, one moment for both media, lets a sound timed before its '
    + 'origin go and places a picture timed before it at the opening', () => {
    const clock = new RTPClock(0, 0)
    const run = new ClockRun(clock)

    // A run opened at 1 s whose picture stands two seconds of its ticks on and whose sound stands a second of its own on.
    run.openAt(0, 1000)
    run.place('video', 2000000)
    run.place('audio', 1000000)
    run.end()

    // A later run opened at the same moment: the picture's highest, 270,000, binds. The run opens at the moment whose picture timestamp is 270,001,
    // and the sound opens at that one moment's own timestamp, past its highest of 96,000.
    run.openAt(5000000, 1000)

    const opening = clock.momentOf('video', 270001)

    expect([
      run.place('audio', 4990000),
      run.place('video', 4990000),
      run.place('audio', 5000000),
    ]).toEqual([
      undefined,
      270001,
      clock.timestamp('audio', opening),
    ])
    expect(clock.timestamp('audio', opening)).toBeGreaterThan(96000)
    expect(opening).toBeCloseTo(3000 + 1 / 90)
  })
})
