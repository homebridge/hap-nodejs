import type { CameraProblemReport } from './CameraReporter.js'
import type { CameraProblem } from './problems.js'

import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../../test-utils/callArguments.js'
import { namedReporter } from '../../../test-utils/reporterFixtures.js'
import { afterRow } from '../../../test-utils/runner/afterRow.js'
import { settle } from '../../../test-utils/settle.js'
import * as uuid from '../../util/uuid.js'
import { cameraProblemsChannel, onCameraProblem } from './problems.js'

// The synthetic camera whose problems the rows publish, and the video sensor its tier problems name.
const CAMERA = uuid.generate('problems spec camera')
const SENSOR = uuid.generate('problems spec sensor')

// The problems the rows publish, each as a part of the camera reports it.
const STALLED: CameraProblemReport = {
  kind: 'tier-stalled',
  level: 'warning',
  sensorUUID: SENSOR,
  sentence: 'The synthetic tier handed over no sample.',
  tierId: 1,
}
const RESUMED: CameraProblemReport = {
  kind: 'tier-resumed',
  level: 'warning',
  sensorUUID: SENSOR,
  sentence: 'The synthetic tier hands over its samples again.',
  tierId: 1,
}
const FAILED: CameraProblemReport = {
  kind: 'tier-failed',
  level: 'warning',
  sensorUUID: SENSOR,
  sentence: 'The synthetic tier failed, and HAP-NodeJS asks for it again.',
  tierId: 1,
}

// A subscription that ends as its row finishes, whatever the row reads. No row's subscriber hears another's problems.
function subscribed(accessoryUUID: string, subscriber: (problem: CameraProblem) => void): Disposable {
  const subscription = onCameraProblem(accessoryUUID, subscriber)

  afterRow(() => {
    subscription[Symbol.dispose]()
  })

  return subscription
}

afterEach(() => {
  mock.reset()
})

describe('cameraProblemsChannel', () => {
  it('names a camera\'s problems channel by its accessory\'s UUID', () => {
    assert.equal(cameraProblemsChannel(CAMERA), `HAP-NodeJS:Camera:Problems:${CAMERA}`)
  })
})

describe('onCameraProblem', () => {
  it('hands each problem published from the subscription on to every subscriber in order, as one frozen object, and none published before it', async () => {
    const warn = mock.method(console, 'warn', () => undefined)
    const reporter = namedReporter('Camera', CAMERA)
    const first: CameraProblem[] = []
    const second: CameraProblem[] = []

    reporter.problem(STALLED)
    subscribed(CAMERA, problem => first.push(problem))
    subscribed(CAMERA, problem => second.push(problem))
    reporter.problem(FAILED)
    reporter.problem(RESUMED)
    await settle()

    assert.deepEqual(first, [
      { ...FAILED, accessoryUUID: CAMERA },
      { ...RESUMED, accessoryUUID: CAMERA },
    ])
    assert.deepEqual(second.map((problem, index) => problem === first[index]), [true, true])
    assert.deepEqual(first.map(problem => Object.isFrozen(problem)), [true, true])
    assert.deepEqual(callArguments(warn), [
      [`[Camera] ${STALLED.sentence}`],
    ])
  })

  it('logs a subscriber\'s throw and its rejection once each under the sentence that carries the problem\'s, and still calls the next subscriber, '
    + 'raising no uncaught exception and no unhandled rejection', async () => {
    const error = mock.method(console, 'error', () => undefined)
    const uncaught = mock.fn<(thrown: unknown) => void>()
    const unhandled = mock.fn<(reason: unknown) => void>()
    const thrown = new Error('The subscriber failed.')
    const rejected = new Error('The subscriber rejected.')
    const heard: string[] = []

    process.on('uncaughtException', uncaught)
    process.on('unhandledRejection', unhandled)
    afterRow(() => {
      process.off('uncaughtException', uncaught)
      process.off('unhandledRejection', unhandled)
    })
    subscribed(CAMERA, () => {
      throw thrown
    })
    subscribed(CAMERA, async () => {
      throw rejected
    })
    subscribed(CAMERA, problem => heard.push(problem.kind))
    namedReporter('Camera', CAMERA).problem(STALLED)
    await settle()
    await settle()

    const failure = `A subscriber of the problems of the camera ${CAMERA} failed on the problem "${STALLED.sentence}"`

    assert.deepEqual(callArguments(error), [
      [`${failure}: ${thrown.stack}`],
      [`${failure}: ${rejected.stack}`],
    ])
    assert.deepEqual(heard, ['tier-stalled'])
    assert.deepEqual([
      callArguments(uncaught),
      callArguments(unhandled),
    ], [[], []])
  })

  it('calls a subscriber once the publishing call has returned and its microtasks run, in the order the problems were published, and hands a problem it '
    + 'publishes from inside its call over in a later microtask', async () => {
    const reporter = namedReporter('Camera', CAMERA)
    const heard: string[] = []

    subscribed(CAMERA, (problem) => {
      heard.push(problem.kind)

      if (problem.kind === 'tier-stalled') {
        reporter.problem(RESUMED)
        heard.push('published from inside')
      }
    })
    reporter.problem(STALLED)
    reporter.problem(FAILED)

    assert.deepEqual(heard, [])

    await settle()

    assert.deepEqual(heard, [
      'tier-stalled',
      'published from inside',
      'tier-failed',
      'tier-resumed',
    ])
  })

  it('ends a subscription at its disposal, dropping a problem published before it and not yet handed over, and does nothing at a second disposal', async () => {
    const warn = mock.method(console, 'warn', () => undefined)
    const reporter = namedReporter('Camera', CAMERA)
    const ended: string[] = []
    const standing: string[] = []
    const subscription = subscribed(CAMERA, problem => ended.push(problem.kind))

    subscribed(CAMERA, problem => standing.push(problem.kind))
    reporter.problem(STALLED)
    subscription[Symbol.dispose]()
    reporter.problem(RESUMED)
    subscription[Symbol.dispose]()
    reporter.problem(FAILED)
    await settle()

    assert.deepEqual([ended, standing], [
      [],
      ['tier-stalled', 'tier-resumed', 'tier-failed'],
    ])
    assert.equal(warn.mock.callCount(), 0)
  })

  it('hands a subscription made before any reporter of its camera exists the problems of a reporter made after it', async () => {
    const later = uuid.generate('problems spec later camera')
    const heard: CameraProblem[] = []

    subscribed(later, problem => heard.push(problem))
    namedReporter('Camera', later).problem(STALLED)
    await settle()

    assert.deepEqual(heard, [
      { ...STALLED, accessoryUUID: later },
    ])
  })
})

describe('the cause a problem carries', () => {
  // The members every tier problem the rows type shares beside its kind and its cause.
  const TIER = {
    level: 'warning',
    sensorUUID: SENSOR,
    sentence: 'The synthetic tier has a problem.',
    tierId: 1,
  } as const

  // A problem's cause, read once its kind narrows it to an arm that states one.
  function causeOf(problem: CameraProblemReport): string | undefined {
    switch (problem.kind) {
      case 'recording-declined':
      case 'recording-timed-out':
      case 'stream-failed':
        return problem.cause

      default:
        return undefined
    }
  }

  it('types a cause of its own kind on each kind that states one, absent alone on recording-timed-out, and refuses another kind\'s cause, a missing '
    + 'one and one on a kind that states none', () => {
    const accepted: CameraProblemReport[] = [
      { ...TIER, cause: 'silent-gap', kind: 'stream-failed' },
      { ...TIER, cause: 'undecodable-keyframe', kind: 'recording-declined' },
      { ...TIER, cause: 'no-segment', kind: 'recording-timed-out' },
      { ...TIER, kind: 'recording-timed-out' },
    ]
    const refused: CameraProblemReport[] = [
      // @ts-expect-error: a stream-failed problem names a stream's cause, never a declined recording's.
      { ...TIER, cause: 'undecodable-keyframe', kind: 'stream-failed' },
      // @ts-expect-error: a stream-failed problem always names its cause.
      { ...TIER, kind: 'stream-failed' },
      // @ts-expect-error: a recording-timed-out problem names what the recording had not sent, never a stream's cause.
      { ...TIER, cause: 'silent-gap', kind: 'recording-timed-out' },
      // @ts-expect-error: a tier-stalled problem names no cause.
      { ...TIER, cause: 'silent-gap', kind: 'tier-stalled' },
    ]

    assert.deepEqual(accepted.map(causeOf), [
      'silent-gap',
      'undecodable-keyframe',
      'no-segment',
      undefined,
    ])
    assert.deepEqual(refused.map(({ kind }) => kind), [
      'stream-failed',
      'stream-failed',
      'recording-timed-out',
      'tier-stalled',
    ])
  })
})
