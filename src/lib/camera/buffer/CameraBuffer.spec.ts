import type { TierPictureFixture } from '../../../test-utils/mp4Fixtures.js'
import type { CameraReporter } from '../diagnostics/CameraReporter.js'
import type { StreamTierMedium } from '../StreamingOptions.js'
import type { BufferedSample } from './CameraBuffer.js'

import { Buffer } from 'node:buffer'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  prft,
  sampleFragment,
  soundSample,
  TIER_STREAM_PARAMETER_SETS,
  TIER_STREAM_PICTURE,
  TIER_STREAM_SOUND,
  tierPicture,
  tierStreamFragment,
  tierStreamInitialization,
} from '../../../test-utils/mp4Fixtures.js'
import { detachedReporter, problemsOf, REPORTER_ACCESSORY_UUID } from '../../../test-utils/reporterFixtures.js'
import { ntpSpan, ntpTime } from '../../util/ntp.js'
import { Mp4StreamReader } from '../mp4/Mp4StreamReader.js'
import { longestReach, TierBuffer } from './CameraBuffer.js'

const SENSOR_UUID = 'a1b2c3d4-0000-4000-8000-000000000001'

// The ticks of a second on the picture's 90 kHz track and the sound's 48 kHz track.
const PICTURE_RATE = 90000
const SOUND_RATE = 48000

interface PictureOptions extends TierPictureFixture {
  // The duration the picture states in place of its frame's, 0 among them.
  duration?: number
  // The moment the fragment arrives, in milliseconds, the picture's own time by default.
  moment?: number
  // A sound sample timed with the picture in the same fragment, after it.
  sound?: boolean
}

// One buffer of a tier, fed by the library's own stream reader over a stream a row writes, at moments the row sets, with the span given and a place that
// holds no keyframe and keeps the sentence of each trim it is told, as the keeper's place is told them. A mark is told to the reader and then the buffer, as
// the tier's demand tells them. The buffer reports through a reporter of no camera unless a row hands its own.
interface Rig {
  readonly buffer: TierBuffer
  readonly trims: string[]
  write: (chunk: Buffer, moment?: number) => void
  // Writes one fragment holding one picture at a time in seconds.
  at: (seconds: number, options?: PictureOptions) => void
  // Writes one fragment holding one sound alone at a time in seconds, arriving at that time.
  sound: (seconds: number) => void
  discontinuity: () => void
}

function rig(span: number, { parameterSets = TIER_STREAM_PARAMETER_SETS, reporter = detachedReporter() }: {
  parameterSets?: readonly Buffer[]
  reporter?: CameraReporter
} = {}): Rig {
  const buffer = new TierBuffer({ reporter, sensorUUID: SENSOR_UUID, tierId: 1 })
  const trims: string[] = []

  buffer.span = span
  buffer.takePlace({
    displaced: () => undefined,
    taken: () => undefined,
    trimmed: (sentence) => {
      trims.push(sentence)
    },
  })

  let moment = 0
  const reader = new Mp4StreamReader({
    fail: (reason) => {
      throw new Error(reason)
    },
    fragmentEnd: () => buffer.endFragment(),
    sample: sample => buffer.take(sample, moment),
    tracks: tracks => buffer.describe(tracks),
  })
  const write = (chunk: Buffer, at = moment): void => {
    moment = at
    reader.write(chunk)
  }

  write(tierStreamInitialization({ parameterSets }))

  return {
    at: (seconds, options = {}) => write(tierStreamFragment({
      picture: [
        options.duration === undefined
          ? tierPicture(options)
          : {
              ...tierPicture(options),
              duration: options.duration,
            },
      ],
      pictureTime: BigInt(seconds * PICTURE_RATE),
      sound: options.sound
        ? [
            soundSample(Buffer.alloc(40, 0x5A)),
          ]
        : [],
      soundTime: BigInt(seconds * SOUND_RATE),
    }), options.moment ?? seconds * 1000),
    buffer,
    discontinuity: () => {
      reader.discontinuity()
      buffer.mark()
    },
    sound: seconds => write(tierStreamFragment({
      sound: [
        soundSample(Buffer.alloc(40, 0x5A)),
      ],
      soundTime: BigInt(seconds * SOUND_RATE),
    }), seconds * 1000),
    trims,
    write,
  }
}

// The times in seconds of the samples of one medium the buffer keeps, in the order it keeps them.
function times(buffer: TierBuffer, medium: StreamTierMedium): number[] {
  return buffer.samples.filter(({ track }) => track.medium === medium).map(({ time }) => time / 1000000)
}

// Each sample the buffer keeps as its medium and its time in seconds, in delivery order.
function delivered(buffer: TierBuffer): string[] {
  return buffer.samples.map(({ time, track }) => `${track.medium} ${time / 1000000}`)
}

// The steps of half a second from one time to another, the ends included.
function halves(from: number, to: number): number[] {
  return Array.from({ length: (to - from) * 2 + 1 }, (_, index) => from + index / 2)
}

// The times in seconds of the picture keyframes the buffer keeps.
function keyframeTimes(buffer: TierBuffer): number[] {
  return buffer.samples.filter(({ sync, track }) => sync && (track.medium === 'video')).map(({ time }) => time / 1000000)
}

// A place a row takes, which records each call it is told in a log the row's places share.
interface ScriptedPlace {
  keyframe?: BufferedSample
  taken: (sample: BufferedSample) => void
  trimmed: () => void
  displaced: () => void
}

/* A place named in the shared log, which writes each sample it is told by its medium and its time in seconds, stands at the keyframe of the time given
 * once the buffer tells it of that keyframe, and throws from its call of the sample of the time given.
 */
function scriptedPlace(log: string[], name: string, { standsAt, throwsAt }: { standsAt?: number, throwsAt?: number } = {}): ScriptedPlace {
  const place: ScriptedPlace = {
    displaced: () => {
      log.push(`${name}: displaced`)
    },
    taken: (sample) => {
      const seconds = sample.time / 1000000

      log.push(`${name}: ${sample.track.medium} ${seconds}`)

      if (sample.sync && (seconds === standsAt)) {
        place.keyframe = sample
      }

      if (seconds === throwsAt) {
        throw new Error('The reader failed.')
      }
    },
    trimmed: () => {
      log.push(`${name}: trimmed`)
    },
  }

  return place
}

// A place a row takes, which holds no keyframe and writes what it is told in the order told: each sample by its medium and its time in seconds, and each
// end of a run.
function hearing(buffer: TierBuffer): string[] {
  const told: string[] = []

  buffer.takePlace({
    displaced: () => undefined,
    ending: () => {
      told.push('end')
    },
    taken: ({ time, track }) => {
      told.push(`${track.medium} ${time / 1000000}`)
    },
  })

  return told
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('cameraBuffer', () => {
  describe('the span rule', () => {
    it('reaches back to the latest keyframe its span allows, over prebuffers of nothing, one keyframe interval and more than it holds, with no sound '
      + 'timed before that keyframe', () => {
      for (const [span, from] of [
        [0, 5],
        [2000, 3],
        [30000, 1],
      ]) {
        const { at, buffer } = rig(span)

        for (const seconds of halves(0, 6)) {
          at(seconds, {
            keyframe: [1, 3, 5].includes(seconds),
            sound: true,
          })
        }

        expect({
          span,
          pictures: times(buffer, 'video'),
          sound: times(buffer, 'audio'),
        }).toEqual({
          span,
          pictures: halves(from, 6),
          sound: halves(from, 6),
        })
      }
    })

    it('keeps the sound a fragment delivers before its keyframe when it is timed at or after that keyframe, and none timed before', () => {
      const { at, buffer, write } = rig(0)
      // A fragment whose sound run stands before its picture: two sounds of 20 milliseconds from 20 milliseconds before a keyframe.
      const soundFirst = (seconds: number): Buffer => sampleFragment(
        {
          decodeTime: BigInt(seconds * SOUND_RATE - 960),
          samples: [
            soundSample(Buffer.alloc(40, 1)),
            soundSample(Buffer.alloc(40, 2)),
          ],
          trackId: TIER_STREAM_SOUND,
        },
        {
          decodeTime: BigInt(seconds * PICTURE_RATE),
          samples: [
            tierPicture({ keyframe: true }),
          ],
          trackId: TIER_STREAM_PICTURE,
        },
      )

      write(soundFirst(1), 1000)
      at(1.5, { sound: true })

      expect(delivered(buffer)).toEqual([
        'audio 1',
        'video 1',
        'video 1.5',
        'audio 1.5',
      ])

      // The head moves to a later keyframe whose fragment delivers its sound first.
      write(soundFirst(2), 2000)

      expect(delivered(buffer)).toEqual(['audio 2', 'video 2'])
    })

    it('takes a sample\'s duration from its track\'s next decode time once that arrives, whatever the stream states, its run\'s newest keeping its stated '
      + 'duration, or the duration of the sample before it when it states 0 or none', () => {
      const { at, buffer, discontinuity } = rig(30000)
      const durations = (samples: readonly BufferedSample[]): (number | undefined)[] => samples.map(({ duration }) => duration)
      const ticks = (...seconds: number[]): number[] => seconds.map(second => second * PICTURE_RATE)

      // A run's first sample that states none has no sample before it to take a duration from.
      at(0, { keyframe: true, untimed: true })

      expect(durations(buffer.samples)).toEqual([undefined])

      // The newest stating 0, and then none, takes the duration of the sample before it.
      at(0.5, { duration: 0 })

      expect(durations(buffer.samples)).toEqual(ticks(0.5, 0.5))

      at(1.25, { untimed: true })

      expect(durations(buffer.samples)).toEqual(ticks(0.5, 0.75, 0.75))

      // Each picture from here states its frame's duration, which stands while it is the newest and gives way to the next decode time.
      at(1.5)
      at(2)

      const run = [...buffer.samples]

      expect(durations(run)).toEqual([
        ...ticks(0.5, 0.75, 0.25, 0.5),
        3000,
      ])

      discontinuity()
      at(3, { keyframe: true })

      // The run's newest keeps its stated duration at the run's end, and the next run starts on its own.
      expect(durations(run)).toEqual([
        ...ticks(0.5, 0.75, 0.25, 0.5),
        3000,
      ])
      expect(durations(buffer.samples)).toEqual([3000])
    })
  })

  describe('the ceilings', () => {
    it('answers how far back a buffer may reach as its span and the keyframe allowance, over a span of nothing and a prebuffer', () => {
      expect([0, 5000].map(span => longestReach(span))).toEqual([10000, 15000])
    })

    it('drops to its next keyframe once it reaches back past its span and the keyframe allowance, telling its places once an episode, and holds nothing '
      + 'with no later keyframe', () => {
      const { at, buffer, trims } = rig(5000)

      for (let seconds = 0; seconds <= 16; seconds++) {
        at(seconds, {
          keyframe: [0, 12].includes(seconds),
        })
      }

      expect(times(buffer, 'video')).toEqual([12, 13, 14, 15, 16])
      expect(trims).toEqual([
        `The camera buffer of the video tier 1 of the video sensor "${SENSOR_UUID}" reached back more than its prebuffer and the 10-second keyframe `
        + 'allowance between the stream\'s keyframes: it dropped its oldest samples up to a later keyframe, or every sample without one, and holds less '
        + 'than its prebuffer.',
      ])

      // It holds its span again at 17 seconds, which ends the episode, and the next trim opens an episode of its own.
      for (let seconds = 17; seconds <= 28; seconds++) {
        at(seconds, { keyframe: seconds === 24 })
      }

      expect(times(buffer, 'video')).toEqual([24, 25, 26, 27, 28])
      expect(trims).toHaveLength(2)

      const short = rig(0)

      for (let seconds = 0; seconds <= 12; seconds++) {
        short.at(seconds, { keyframe: seconds === 0 })
      }

      expect([short.buffer.samples, short.trims.length]).toEqual([[], 1])

      short.at(13, { keyframe: true })

      expect(times(short.buffer, 'video')).toEqual([13])
    })

    it('keeps its head keyframe with its newest picture exactly its span and the keyframe allowance from it, and drops to its next keyframe at a picture '
      + 'one tick of the picture\'s clock further', () => {
      const { at, buffer, trims, write } = rig(5000)

      for (let seconds = 0; seconds <= 15; seconds++) {
        at(seconds, {
          keyframe: [0, 12].includes(seconds),
        })
      }

      expect([times(buffer, 'video')[0], trims.length]).toEqual([0, 0])

      // A picture one tick past the newest, written at a picture time of its own where the rig's pictures stand whole seconds apart.
      write(tierStreamFragment({
        picture: [
          tierPicture({}),
        ],
        pictureTime: BigInt(15 * PICTURE_RATE) + 1n,
        sound: [],
        soundTime: BigInt(15 * SOUND_RATE),
      }), 15000)

      expect([times(buffer, 'video')[0], trims.length]).toEqual([12, 1])
    })

    it('drops to its next keyframe once its octets pass its reach at the segment rate, telling its places once for an episode of several drops, and holds '
      + 'nothing with no later keyframe', () => {
      const { at, buffer, trims } = rig(2000)
      const large = 4000000

      // Four-megabyte pictures four times a second pass the 30,000,000 octets of a two-second span: the buffer drops a second at a time.
      for (let quarter = 0; quarter <= 15; quarter++) {
        at(quarter / 4, { keyframe: quarter % 4 === 0, octets: large })
      }

      expect([
        times(buffer, 'video'),
        trims.length,
      ]).toEqual([
        [3, 3.25, 3.5, 3.75],
        1,
      ])
      expect(trims[0]).toBe(`The camera buffer of the video tier 1 of the video sensor "${SENSOR_UUID}" held more than its ceiling of 30000000 octets: it `
        + 'dropped its oldest samples up to a later keyframe, or every sample without one, and holds less than its prebuffer.')

      // Small pictures let it hold its span again at five seconds, and large ones then pass the ceiling at seven, an episode of its own.
      for (let quarter = 16; quarter <= 28; quarter++) {
        at(quarter / 4, {
          keyframe: quarter % 4 === 0,
          octets: quarter > 20
            ? large
            : 100,
        })
      }

      expect([
        times(buffer, 'video'),
        trims.length,
      ]).toEqual([
        [6, 6.25, 6.5, 6.75, 7],
        2,
      ])
      expect(buffer.octets).toBe(5 * large)

      const short = rig(0)

      for (let quarter = 0; quarter <= 6; quarter++) {
        short.at(quarter / 4, { keyframe: quarter === 0, octets: large })
      }

      expect([short.buffer.samples, short.buffer.octets, short.trims.length]).toEqual([[], 0, 1])
    })

    it('tells its places of the first trim a later demand brings, the episode an earlier demand opened ending as that demand leaves', () => {
      const { at, buffer, trims, write } = rig(2000)
      const large = 4000000

      // Four-megabyte pictures four times a second pass the 30,000,000 octets of a two-second span before the buffer holds that span: the demand
      // leaves with its episode still open.
      for (let quarter = 0; quarter <= 7; quarter++) {
        at(quarter / 4, { keyframe: quarter % 4 === 0, octets: large })
      }

      expect(trims).toHaveLength(1)

      buffer.empty()

      // The next demand's stream passes the ceiling again before the buffer holds its span.
      write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))

      for (let quarter = 0; quarter <= 7; quarter++) {
        at(quarter / 4, { keyframe: quarter % 4 === 0, octets: large })
      }

      expect(trims).toHaveLength(2)
    })
  })

  describe('emptying', () => {
    it('empties at a discontinuity, a new initialization segment and the end of its tier\'s demand, and fills again from the next keyframe', () => {
      const { at, buffer, discontinuity, write } = rig(0)

      at(0, { keyframe: true, sound: true })
      at(0.5, { sound: true })
      discontinuity()
      at(1, { sound: true })

      expect(buffer.samples).toEqual([])

      // The mark ends the run at the picture, the first sample after it, and the sound after that picture empties nothing more.
      at(1.5, { keyframe: true, sound: true })
      discontinuity()
      at(2, { keyframe: true, sound: true })

      expect(delivered(buffer)).toEqual(['video 2', 'audio 2'])

      write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }), 2100)

      expect(buffer.samples).toEqual([])

      at(2.5)
      at(3, { keyframe: true })

      expect(times(buffer, 'video')).toEqual([3])

      // The tier empties its buffer as its demand leaves it.
      buffer.empty()

      expect(buffer.samples).toEqual([])
    })

    it('empties at a jump of more than a second in a track\'s times with no mark, ahead of the time since the sample before, and keeps a source that '
      + 'pauses on its own time', () => {
      const { at, buffer } = rig(30000)

      at(0, { keyframe: true })
      at(0.5)
      at(5, { moment: 600 })

      expect(buffer.samples).toEqual([])

      at(5.5, { keyframe: true, moment: 700 })
      at(6, { moment: 1200 })
      at(14, { moment: 9200 })

      expect(times(buffer, 'video')).toEqual([5.5, 6, 14])
    })
  })

  describe('a restart its demand marks', () => {
    it('ends the run once, at a picture that is the first sample after the mark, and nothing more at the sound after it', () => {
      const { at, buffer, discontinuity, sound } = rig(0)

      at(0, { keyframe: true, sound: true })
      at(0.5, { sound: true })

      const told = hearing(buffer)

      discontinuity()
      at(1, { keyframe: true })
      sound(1)

      expect(told).toEqual(['end', 'video 1', 'audio 1'])
      expect(delivered(buffer)).toEqual(['video 1', 'audio 1'])
    })

    it('ends the run at a sound that opens the restart where it holds no run of sound, and keeps the restart\'s keyframe after it', () => {
      const { at, buffer, discontinuity, sound } = rig(0)

      at(0, { keyframe: true })
      at(0.5)

      const told = hearing(buffer)

      discontinuity()
      sound(1)
      at(1, { keyframe: true })

      expect(told).toEqual(['end', 'audio 1', 'video 1'])
      expect(delivered(buffer)).toEqual(['video 1'])
    })

    it('ends the run at a sound that opens a second restart after a first restart of pictures alone', () => {
      const { at, buffer, discontinuity, sound } = rig(0)

      at(0, { keyframe: true, sound: true })

      const told = hearing(buffer)

      discontinuity()
      at(1, { keyframe: true })
      at(1.5)
      discontinuity()
      sound(2)
      at(2, { keyframe: true })

      expect(told).toEqual([
        'end',
        'video 1',
        'video 1.5',
        'end',
        'audio 2',
        'video 2',
      ])
      expect(delivered(buffer)).toEqual(['video 2'])
    })

    it('ends nothing at a mark made while it holds a run of no track, the mark spent at the first sample after it', () => {
      const { at, buffer, discontinuity } = rig(0)
      const told = hearing(buffer)

      discontinuity()
      at(0, { keyframe: true, sound: true })
      at(0.5)

      expect(told).toEqual(['video 0', 'audio 0', 'video 0.5'])
      expect(delivered(buffer)).toEqual(['video 0', 'audio 0', 'video 0.5'])
    })

    it('ends the run once at a mark and the initialization segment after it, at the segment', () => {
      const { at, buffer, discontinuity, write } = rig(0)

      at(0, { keyframe: true, sound: true })

      const told = hearing(buffer)

      discontinuity()
      write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }), 500)
      at(1, { keyframe: true, sound: true })

      expect(told).toEqual(['end', 'video 1', 'audio 1'])
    })

    it('ends the run once at a mark and its demand\'s leave after it, at the leave', () => {
      const { at, buffer, discontinuity } = rig(0)

      at(0, { keyframe: true, sound: true })

      const told = hearing(buffer)

      discontinuity()
      buffer.empty()
      at(1, { keyframe: true, sound: true })

      expect(told).toEqual(['end', 'video 1', 'audio 1'])
    })

    it('ends the run at the next sample after a mark made once a fragment\'s end left it holding no sample', () => {
      const { at, buffer, discontinuity } = rig(0)

      // A picture that is no keyframe, passed over, and its sound, dropped as its fragment ends.
      at(0, { sound: true })

      expect(buffer.samples).toEqual([])

      const told = hearing(buffer)

      discontinuity()
      at(0.5, { keyframe: true })

      expect(told).toEqual(['end', 'video 0.5'])
    })

    it('ends the run once at a sample after a mark that also leaps more than a second ahead', () => {
      const { at, buffer, discontinuity } = rig(30000)

      at(0, { keyframe: true })
      at(0.5)

      const told = hearing(buffer)

      discontinuity()
      at(5, { keyframe: true, moment: 600 })

      expect(told).toEqual(['end', 'video 5'])
      expect(delivered(buffer)).toEqual(['video 5'])
    })
  })

  describe('places', () => {
    it('holds its head at the earliest keyframe a place stands at, whichever place was taken first, gives each place up alone, and holds no head for a '
      + 'place that holds no keyframe', () => {
      const { at, buffer } = rig(0)
      const log: string[] = []
      const later = scriptedPlace(log, 'later', { standsAt: 3 })
      const earlier = scriptedPlace(log, 'earlier', { standsAt: 1 })

      buffer.takePlace(later)
      buffer.takePlace(earlier)

      for (const seconds of halves(0, 6)) {
        at(seconds, {
          keyframe: [1, 3, 5].includes(seconds),
        })
      }

      expect(keyframeTimes(buffer)).toEqual([1, 3, 5])

      buffer.givePlaceUp(earlier)

      expect(keyframeTimes(buffer)).toEqual([3, 5])

      // The rig's own place, which holds no keyframe, stays and holds nothing.
      buffer.givePlaceUp(later)

      expect([
        keyframeTimes(buffer),
        times(buffer, 'video'),
      ]).toEqual([
        [5],
        [5, 5.5, 6],
      ])
    })

    it('holds its head at the earliest keyframe a place stands at when the place standing there was taken before the place standing later', () => {
      const { at, buffer } = rig(0)
      const log: string[] = []

      buffer.takePlace(scriptedPlace(log, 'earlier', { standsAt: 1 }))
      buffer.takePlace(scriptedPlace(log, 'later', { standsAt: 3 }))

      for (const seconds of halves(0, 6)) {
        at(seconds, {
          keyframe: [1, 3, 5].includes(seconds),
        })
      }

      expect(keyframeTimes(buffer)).toEqual([1, 3, 5])
    })

    it('takes a place whose call throws off, logs it once and tells it it is displaced once the step has finished, the other places and the write '
      + 'carrying on', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { at, buffer } = rig(0)
      const log: string[] = []

      buffer.takePlace(scriptedPlace(log, 'before'))
      buffer.takePlace(scriptedPlace(log, 'failing', { standsAt: 1, throwsAt: 2 }))
      buffer.takePlace(scriptedPlace(log, 'after'))

      expect(() => {
        for (const seconds of halves(1, 3)) {
          at(seconds, {
            keyframe: [1, 3].includes(seconds),
          })
        }
      }).not.toThrow()

      expect(log.filter(line => line.startsWith('failing'))).toEqual([
        'failing: video 1',
        'failing: video 1.5',
        'failing: video 2',
        'failing: displaced',
      ])
      expect(log.slice(log.indexOf('failing: video 2'), log.indexOf('failing: displaced') + 1)).toEqual([
        'failing: video 2',
        'after: video 2',
        'failing: displaced',
      ])
      expect(['before', 'after'].map(name => log.filter(line => line.startsWith(name)).length)).toEqual([5, 5])
      expect(keyframeTimes(buffer)).toEqual([3])
      expect(error.mock.calls.map(([line]) => String(line).split(': ')[0])).toEqual([
        `A reader of the camera buffer of the video tier 1 of the video sensor "${SENSOR_UUID}" failed to take the buffer's step, and its place is taken off`,
      ])
    })

    it('reports a reader\'s throw from its step and the throw of its displacement each as a library failure of its tier on its camera\'s channel, printing '
      + 'nothing', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { problems, reporter } = problemsOf()
      const { at, buffer } = rig(0, { reporter })
      const stepFailure = new Error('The reader failed to take a step.')
      const endFailure = new Error('The reader failed to end.')
      const tier = `A reader of the camera buffer of the video tier 1 of the video sensor "${SENSOR_UUID}"`

      buffer.takePlace({
        displaced: () => {
          throw endFailure
        },
        taken: () => {
          throw stepFailure
        },
      })
      at(1, { keyframe: true })

      expect(problems.map(problem => ({ ...problem, sentence: problem.sentence.split('\n')[0] }))).toEqual([
        {
          accessoryUUID: REPORTER_ACCESSORY_UUID,
          error: stepFailure,
          kind: 'library-failure',
          level: 'error',
          sensorUUID: SENSOR_UUID,
          sentence: `${tier} failed to take the buffer's step, and its place is taken off: Error: The reader failed to take a step.`,
          tierId: 1,
        },
        {
          accessoryUUID: REPORTER_ACCESSORY_UUID,
          error: endFailure,
          kind: 'library-failure',
          level: 'error',
          sensorUUID: SENSOR_UUID,
          sentence: `${tier} failed to take the end of its place: Error: The reader failed to end.`,
          tierId: 1,
        },
      ])
      expect(error).not.toHaveBeenCalled()
    })

    it('tells a place a ceiling\'s trim passes that it is displaced once the step has finished, after the other places hear of the trim and the sample', () => {
      const { at, buffer } = rig(0)
      const log: string[] = []

      buffer.takePlace(scriptedPlace(log, 'standing', { standsAt: 0 }))
      buffer.takePlace(scriptedPlace(log, 'other'))

      for (let seconds = 0; seconds <= 11; seconds++) {
        at(seconds, { keyframe: seconds === 0 })
      }

      expect(log.slice(log.indexOf('standing: video 10') + 1)).toEqual([
        'other: video 10',
        'other: trimmed',
        'other: video 11',
        'standing: displaced',
      ])
    })
  })

  describe('ready', () => {
    it('is ready once it holds its prebuffer, and again after a trim or an emptying only once it holds it anew', () => {
      const { at, buffer, discontinuity } = rig(2000)
      const readings: boolean[] = []

      for (const seconds of halves(0, 2)) {
        at(seconds, { keyframe: seconds === 0 })
        readings.push(buffer.ready)
      }

      expect(readings).toEqual([false, false, false, false, true])

      // Twelve seconds with no later keyframe pass the reach ceiling, which leaves nothing.
      for (let seconds = 3; seconds <= 13; seconds++) {
        at(seconds)
      }

      expect([buffer.samples, buffer.ready]).toEqual([[], false])

      at(14, { keyframe: true })
      at(15)

      expect(buffer.ready).toBe(false)

      at(16)

      expect(buffer.ready).toBe(true)

      discontinuity()
      at(17, { keyframe: true })

      expect(buffer.ready).toBe(false)

      at(19)

      expect(buffer.ready).toBe(true)
    })

    it('is never ready for a tier whose description and keyframes both lack parameter sets, and ready once a keyframe carries them in band', () => {
      const { at, buffer } = rig(0, { parameterSets: [] })

      at(0, { keyframe: true })
      at(0.5)

      expect([buffer.tracks!.video!.parameterSets.length, buffer.ready]).toEqual([0, false])

      at(1, { inBand: true, keyframe: true })

      expect(buffer.ready).toBe(true)
    })

    it('is never ready for a tier whose description holds the sequence and picture parameter sets alone and whose keyframes carry none, and ready once '
      + 'its head keyframe carries the video set in band', () => {
      const [VPS, ...described] = TIER_STREAM_PARAMETER_SETS
      // The span is 0: the head the buffer opens on is its newest keyframe.
      const { at, buffer } = rig(0, { parameterSets: described })

      at(0, { keyframe: true })
      at(0.5)
      at(1, { keyframe: true })
      at(1.5)

      expect([buffer.tracks!.video!.parameterSets.length > 0, buffer.head?.time, buffer.ready]).toEqual([true, 1000000, false])

      at(2, {
        inBand: [VPS],
        keyframe: true,
      })

      expect([buffer.head?.time, buffer.ready]).toEqual([2000000, true])
    })
  })

  describe('the wall clock a sample was taken at', () => {
    it('keeps the duration a sample states beside the wall clock its stream states for it, while the sample is its run\'s newest', () => {
      const { buffer, write } = rig(0)

      write(Buffer.concat([
        prft({ mediaTime: 0n, ntpTime: 0xEE9F800000000000n, trackId: TIER_STREAM_PICTURE }),
        tierStreamFragment({
          picture: [
            {
              ...tierPicture({ keyframe: true }),
              duration: 4500,
            },
          ],
          pictureTime: 0n,
        }),
      ]), 2500)

      const [stated] = buffer.samples

      expect([
        stated.duration,
        Object.hasOwn(stated, 'wallClock'),
      ]).toEqual([4500, true])
    })

    it('dates the keyframe of a run that states its wall clock as its stream states it, and a picture its stream states none for on the run\'s clock, '
      + 'its presentation time on from the keyframe\'s, never its arrival', () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-12T00:00:10.000Z'))
      vi.spyOn(performance, 'now').mockReturnValue(10000.6)

      const { buffer, write } = rig(0)

      // The box states 2026-11-12T00:00:00.000Z at the keyframe's decode time, an NTP time the producer reference time writer's vectors hold.
      write(Buffer.concat([
        prft({ mediaTime: 0n, ntpTime: 0xEE9F800000000000n, trackId: TIER_STREAM_PICTURE }),
        tierStreamFragment({
          picture: [
            tierPicture({ keyframe: true }),
          ],
          pictureTime: 0n,
        }),
      ]), 2500.2)
      write(tierStreamFragment({
        picture: [
          tierPicture(),
        ],
        pictureTime: 3000n,
      }), 7499.9)

      const [stated, unstated] = buffer.samples

      expect([stated, unstated].map(sample => Object.hasOwn(sample, 'wallClock'))).toEqual([true, false])
      expect([
        buffer.takenAt(stated),
        buffer.takenAt(unstated),
      ]).toEqual([
        Date.parse('2026-11-12T00:00:00.000Z'),
        Date.parse('2026-11-12T00:00:00.033Z'),
      ])
    })

    describe('on its run\'s clock', () => {
      // The wall clock a row's stated stream reads at its time zero, and the ticks of a picture at 25 a second on the picture's 90 kHz track.
      const EPOCH = Date.parse('2026-11-12T00:00:00.000Z')
      const STEP = 3600

      /* One fragment of the picture at the index given, a step of the track's ticks apart from time zero, a keyframe every 25th unless the row says, with
       * the composition offset given in the track's ticks, a sound timed at its decode time where the row asks, and, where the row gives how many
       * milliseconds late its stated time stands against the stream's own, a producer reference time box stating EPOCH that much late at time zero, moved
       * on to the picture's decode time.
       */
      function timedPicture(index: number, { keyframe = index % 25 === 0, late, offset, sound = false, step = STEP }: {
        keyframe?: boolean
        late?: number
        offset?: number
        sound?: boolean
        step?: number
      } = {}): Buffer {
        const pictureTime = BigInt(index * step)
        const picture = {
          ...tierPicture({ keyframe }),
          compositionOffset: offset,
        }
        const fragment = tierStreamFragment({
          picture: [picture],
          pictureTime,
          sound: sound
            ? [
                soundSample(Buffer.alloc(40, 0x5A)),
              ]
            : [],
          soundTime: pictureTime * BigInt(SOUND_RATE) / BigInt(PICTURE_RATE),
        })

        return (late === undefined)
          ? fragment
          : Buffer.concat([
              prft({
                mediaTime: pictureTime,
                ntpTime: ntpTime(EPOCH + late) + ntpSpan(pictureTime, BigInt(PICTURE_RATE)),
                trackId: TIER_STREAM_PICTURE,
              }),
              fragment,
            ])
      }

      // The steady clock and the wall clock a row reads its dates at, which turns a moment of the steady clock into EPOCH that many milliseconds on.
      function steadyClock(): void {
        vi.spyOn(Date, 'now').mockReturnValue(EPOCH + 100000)
        vi.spyOn(performance, 'now').mockReturnValue(100000)
      }

      /* The pictures a buffer tells a place of from here on, in the order told, whatever it keeps, and the dates of those at the indices given as the buffer
       * reads them at the call, in milliseconds after EPOCH, an index of -1 the latest picture's.
       */
      function dating(buffer: TierBuffer): { readonly dates: (...indices: number[]) => number[], readonly pictures: readonly BufferedSample[] } {
        const pictures: BufferedSample[] = []

        buffer.takePlace({
          displaced: () => undefined,
          taken: (sample) => {
            if (sample.track.medium === 'video') {
              pictures.push(sample)
            }
          },
        })

        return {
          dates: (...indices) => indices.map(index => buffer.takenAt(pictures.at(index)!) - EPOCH),
          pictures,
        }
      }

      it('dates a stream that states no wall clock on the earliest any picture arrived against its time, a stretch arriving late moving the clock later '
        + 'by no more than 2 milliseconds for each second of video, and pictures arriving on time again moving it back at once', () => {
        steadyClock()

        const { buffer, write } = rig(30000)
        const { dates } = dating(buffer)

        for (let index = 0; index < 25; index++) {
          write(timedPicture(index), index * 40)
        }

        // A second of video arrives 300 milliseconds late, and the clock moves later by 2 milliseconds over it.
        for (let index = 25; index < 50; index++) {
          write(timedPicture(index), index * 40 + 300)
        }

        const late = dates(0, 25, 49)

        for (let index = 50; index < 75; index++) {
          write(timedPicture(index), index * 40)
        }

        expect([
          late,
          dates(0, 25, 49, 74),
        ]).toEqual([
          [2, 1002, 1962],
          [0, 1000, 1960, 2960],
        ])
      })

      it('dates a stream that states no wall clock whose first second of video arrives at one moment from the earliest its pictures arrived against their '
        + 'times, and on it once the stream arrives in real time', () => {
        steadyClock()

        const { buffer, write } = rig(30000)
        const { dates } = dating(buffer)

        for (let index = 0; index < 25; index++) {
          write(timedPicture(index), 1000)
        }

        for (let index = 25; index < 50; index++) {
          write(timedPicture(index), index * 40 + 40)
        }

        // The burst's last picture stood earliest against its time, 40 milliseconds ahead of its arrival at a second.
        expect(dates(0, 24, 49)).toEqual([40, 1000, 2000])
      })

      it('dates a stream whose stated wall clock steps 500 milliseconds late for a second on its run\'s clock, moved later by no more than 2 milliseconds, '
        + 'and on the stated wall clock again at once once it agrees', () => {
        const { buffer, write } = rig(30000)
        const { dates, pictures } = dating(buffer)

        for (let index = 0; index < 25; index++) {
          write(timedPicture(index, { late: 0 }), index * 40)
        }

        for (let index = 25; index < 50; index++) {
          write(timedPicture(index, { late: 500 }), index * 40)
        }

        const late = dates(0, 25, 49)

        for (let index = 50; index < 75; index++) {
          write(timedPicture(index, { late: 0 }), index * 40)
        }

        expect([
          [pictures[25].wallClock! - EPOCH, pictures[49].wallClock! - EPOCH],
          late,
          dates(0, 25, 49, 74),
        ]).toEqual([
          [1500, 2460],
          [2, 1002, 1962],
          [0, 1000, 1960, 2960],
        ])
      })

      it('dates every picture and sound of a stream whose stated wall clock agrees with its own times exactly as stated, a picture presented 10 '
        + 'milliseconds after its decode time among them, at 30 pictures a second whose times fall between whole milliseconds', () => {
        const { buffer, write } = rig(30000)

        for (let index = 0; index < 30; index++) {
          write(timedPicture(index, {
            late: 0,
            offset: (index === 10)
              ? 900
              : undefined,
            sound: true,
            step: 3000,
          }), index * 100 / 3)
        }

        const offset = buffer.samples.find(({ compositionOffset }) => compositionOffset === 900)!

        expect(buffer.samples.map(({ wallClock }) => wallClock !== undefined)).not.toContain(false)
        expect([
          buffer.samples.length,
          buffer.takenAt(offset) - EPOCH,
          buffer.samples.map(sample => buffer.takenAt(sample)),
        ]).toEqual([
          60,
          343,
          buffer.samples.map(({ wallClock }) => wallClock),
        ])
      })

      it('dates a run that states its wall clock from its first stated picture, every picture of the run before it among them, and a picture that states '
        + 'none after it on that clock, its arrival read nowhere', () => {
        steadyClock()

        const { buffer, write } = rig(30000)
        const { dates } = dating(buffer)

        for (let index = 0; index < 5; index++) {
          write(timedPicture(index), 5000 + index * 40)
        }

        const unstated = dates(0, 1, 2, 3, 4)

        for (let index = 5; index < 10; index++) {
          write(timedPicture(index, { late: 0 }), 5000 + index * 40)
        }

        // A picture that states none reads nothing in a run that states its wall clock, and its arrival dates nothing.
        write(timedPicture(10), 5400)

        for (let index = 11; index < 15; index++) {
          write(timedPicture(index, { late: 0 }), 5000 + index * 40)
        }

        expect([
          unstated,
          dates(...Array.from({ length: 15 }, (_, index) => index)),
        ]).toEqual([
          [5000, 5040, 5080, 5120, 5160],
          Array.from({ length: 15 }, (_, index) => index * 40),
        ])
      })

      it('ends its clock with each run, at a new description, a marked restart, a leap and its demand\'s leave, each next run dated afresh, keeps it '
        + 'through a ceiling\'s trim and a fragment\'s end, and dates a sample of the ending run on its clock for a place told of the end', () => {
        steadyClock()

        const { buffer, discontinuity, trims, write } = rig(0)
        const { dates } = dating(buffer)
        const ended: number[] = []

        // A first second handed over at one moment, its clock 40 milliseconds behind that moment.
        for (let index = 0; index < 25; index++) {
          write(timedPicture(index, { keyframe: index === 0 }), 1000)
        }

        // A picture 10.96 seconds from the only keyframe passes the ceiling, which drops everything, and its fragment's end drops nothing more. The next
        // keyframe arrives 460 milliseconds later against its time, which moves the clock that kept on by its allowance alone.
        write(timedPicture(274), 11000)
        write(timedPicture(275), 11500)

        const kept = dates(0, -1)

        buffer.takePlace({
          displaced: () => undefined,
          ending: () => {
            ended.push(...dates(-1))
          },
          taken: () => undefined,
        })

        // Each end below starts the next run's clock afresh, at a keyframe whose reading the ended clock would not have moved to.
        write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }), 20000)
        write(timedPicture(0), 20000)

        const described = dates(-1)

        discontinuity()
        write(timedPicture(0), 30000)

        const restarted = dates(-1)

        // The run then states its wall clock, and a picture that leaps four seconds ahead states none.
        write(timedPicture(1, { late: 0 }), 30040)
        write(timedPicture(100), 30080)

        const leapt = dates(-1)

        // The demand's leave ends the run where the stream goes on, its next picture passed over until a keyframe and read into the clock all the same.
        buffer.empty()
        write(timedPicture(101), 40000)

        expect([
          trims.length,
          kept,
          ended,
          described,
          restarted,
          leapt,
          dates(-1),
        ]).toEqual([
          1,
          [40, 11040],
          [11040, 20000, 40, 30080],
          [20000],
          [30000],
          [30080],
          [40000],
        ])
      })

      it('reads no sound into its clock: a sound handed over a second ahead of its time leaves the clock where the pictures set it, and is dated on it', () => {
        steadyClock()

        const { buffer, write } = rig(30000)
        const { dates } = dating(buffer)

        for (let index = 0; index < 25; index++) {
          write(timedPicture(index), index * 40)
        }

        write(tierStreamFragment({
          sound: [
            soundSample(Buffer.alloc(40, 0x5A)),
          ],
          soundTime: 2n * BigInt(SOUND_RATE),
        }), 1000)

        const sound = buffer.samples.find(({ track }) => track.medium === 'audio')!

        expect([
          dates(0, 24),
          buffer.takenAt(sound) - EPOCH,
        ]).toEqual([
          [0, 960],
          2000,
        ])
      })

      it('reads a picture it passes over for want of a keyframe into its run\'s clock, dating the first keyframe of a run that states no wall clock and '
        + 'opens between keyframes on the clock the pictures before it set, a date its own late arrival does not give', () => {
        steadyClock()

        const { buffer, write } = rig(30000)
        const { dates } = dating(buffer)

        // The run opens a picture past a keyframe, its pictures arriving on time up to the next keyframe, which arrives 300 milliseconds late.
        for (let index = 1; index < 25; index++) {
          write(timedPicture(index), index * 40)
        }

        write(timedPicture(25), 1300)

        expect([
          times(buffer, 'video'),
          dates(-1),
        ]).toEqual([
          [1],
          [1000],
        ])
      })

      it('moves its clock later across a late stretch by the allowance for the presentation time its pictures rise by, and by none for a picture presented '
        + 'before an earlier one, in a run whose pictures are presented out of their decode order', () => {
        steadyClock()

        const { buffer, write } = rig(30000)
        const { dates } = dating(buffer)

        // Every picture but one is presented a second after its decode time. A first second arrives on time and the rest 300 milliseconds late, the clock
        // moving later by its allowance at each picture whose presentation time rises.
        for (let index = 0; index < 25; index++) {
          write(timedPicture(index, { offset: PICTURE_RATE }), index * 40)
        }

        const onTime = dates(0)

        for (let index = 25; index < 37; index++) {
          write(timedPicture(index, { offset: PICTURE_RATE }), index * 40 + 300)
        }

        const rising = dates(0)

        // The picture at 1.48 seconds is presented at its decode time, 960 milliseconds before the picture decoded ahead of it, a step back long enough
        // that an allowance read for it would move the dates read just after it by whole milliseconds.
        write(timedPicture(37), 37 * 40 + 300)

        const steppedBack = dates(0, 37)

        for (let index = 38; index < 50; index++) {
          write(timedPicture(index, { offset: PICTURE_RATE }), index * 40 + 300)
        }

        expect([
          onTime,
          rising,
          steppedBack,
          dates(0, 37),
        ]).toEqual([
          [0],
          [1],
          [1, 481],
          [2, 482],
        ])
      })

      it('starts the clock of a run that begins at a marked restart, and of one that begins at a leap, at that run\'s own first picture, which arrives '
        + 'earlier against its time than the run\'s second and is dated by its own reading', () => {
        steadyClock()

        const { buffer, discontinuity, write } = rig(30000)
        const { dates } = dating(buffer)

        for (let index = 0; index < 25; index++) {
          write(timedPicture(index), index * 40)
        }

        // Each new run's keyframe arrives 100 milliseconds earlier against its time than the picture after it.
        discontinuity()
        write(timedPicture(0), 5000)
        write(timedPicture(1), 5140)

        const restarted = dates(-2, -1)

        // A keyframe timed at 4 seconds arrives 40 milliseconds after the picture before it, timed at 0.04 seconds, a leap ahead.
        write(timedPicture(100), 5180)
        write(timedPicture(101), 5320)

        expect([
          restarted,
          dates(-2, -1),
        ]).toEqual([
          [5000, 5040],
          [5180, 5220],
        ])
      })
    })
  })

  describe('a recording\'s lead-up', () => {
    // The NTP time of 2026-11-12T00:00:00.000Z, an NTP time the producer reference time writer's vectors hold, which a row's stream states.
    const STATED = 0xEE9F800000000000n

    /* A buffer at a span of ten seconds fed through a reader of the row's own, built as rig builds one, whose sample callback hands the buffer the mark
     * the row gives with each chunk it writes, each chunk arriving at the moment given.
     */
    function marking(): { readonly buffer: TierBuffer, readonly write: (chunk: Buffer, moment: number, leadUp: boolean) => void } {
      const buffer = new TierBuffer({
        reporter: detachedReporter(),
        sensorUUID: SENSOR_UUID,
        tierId: 1,
      })
      let arrival = 0
      let marked = false
      const reader = new Mp4StreamReader({
        fail: (reason) => {
          throw new Error(reason)
        },
        fragmentEnd: () => buffer.endFragment(),
        sample: sample => buffer.take(sample, arrival, marked),
        tracks: tracks => buffer.describe(tracks),
      })

      buffer.span = 10000
      reader.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))

      return {
        buffer,
        write: (chunk, moment, leadUp) => {
          arrival = moment
          marked = leadUp
          reader.write(chunk)
        },
      }
    }

    // A fragment of one picture at a time in seconds, a keyframe or not, behind a producer reference time box stating STATED at its decode time where
    // the row asks.
    function pictureAt(seconds: number, { keyframe = false, stated = false }: { keyframe?: boolean, stated?: boolean } = {}): Buffer {
      const fragment = tierStreamFragment({
        picture: [
          tierPicture({ keyframe }),
        ],
        pictureTime: BigInt(seconds * PICTURE_RATE),
      })

      return stated
        ? Buffer.concat([
            prft({
              mediaTime: BigInt(seconds * PICTURE_RATE),
              ntpTime: STATED,
              trackId: TIER_STREAM_PICTURE,
            }),
            fragment,
          ])
        : fragment
    }

    it('marks a sample handed over as lead-up with leadUp true, keeping the wall clock its stream states for it, and leaves the member off every other '
      + 'sample', () => {
      const { buffer, write } = marking()

      write(pictureAt(0, { keyframe: true, stated: true }), 0, true)
      write(tierStreamFragment({
        sound: [
          soundSample(Buffer.alloc(40, 0x5A)),
        ],
        soundTime: BigInt(0.5 * SOUND_RATE),
      }), 500, true)
      write(pictureAt(1, { stated: true }), 1000, false)
      write(pictureAt(1.5), 1500, false)

      expect(buffer.samples.map(sample => [
        sample.track.medium,
        Object.hasOwn(sample, 'leadUp')
          ? sample.leadUp
          : 'absent',
        Object.hasOwn(sample, 'wallClock'),
      ])).toEqual([
        ['video', true, true],
        ['audio', true, false],
        ['video', 'absent', true],
        ['video', 'absent', false],
      ])
    })

    it('answers no keyframe before a place whose latest keyframe is a recording\'s lead-up, and the live keyframe once one stands', () => {
      const { buffer, write } = marking()

      write(pictureAt(0, { keyframe: true }), 0, true)
      write(pictureAt(1), 1000, true)
      write(pictureAt(2, { keyframe: true }), 2000, true)

      const during = buffer.keyframeBefore(Number.POSITIVE_INFINITY)

      write(pictureAt(3, { keyframe: true }), 3000, false)

      const live = buffer.keyframeBefore(Number.POSITIVE_INFINITY)

      expect([
        during,
        live?.time,
        buffer.keyframeBefore(live!.order),
      ]).toEqual([undefined, 3000000, undefined])
    })
  })
})
