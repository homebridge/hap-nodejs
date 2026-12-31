import type { ControllerAccessoryContext } from '../../controller/Controller.js'
import type { CameraProblemReport, DebugBody } from './CameraReporter.js'
import type { CameraProblem } from './problems.js'

import assert from 'node:assert/strict'
import { channel, subscribe, unsubscribe } from 'node:diagnostics_channel'
import { afterEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../../test-utils/callArguments.js'
import { detachedReporter, namedReporter, problemsOf, reporterContext } from '../../../test-utils/reporterFixtures.js'
import { afterRow } from '../../../test-utils/runner/afterRow.js'
import { settle } from '../../../test-utils/settle.js'
import { DEBUG_NAMES, LINE_KIND } from '../../util/debug.js'
import * as uuid from '../../util/uuid.js'
import { CameraReporter } from './CameraReporter.js'
import { cameraProblemsChannel } from './problems.js'

// The synthetic cameras the rows report for, and the video sensor their problems name.
const CAMERA = uuid.generate('reporter spec camera')
const OTHER_CAMERA = uuid.generate('reporter spec other camera')
const SENSOR = uuid.generate('reporter spec sensor')

// A problem at each level, as a part of the camera reports it.
const STALLED: CameraProblemReport = {
  kind: 'tier-stalled',
  level: 'warning',
  sensorUUID: SENSOR,
  sentence: 'The synthetic tier handed over no sample.',
  tierId: 1,
}
const REFUSED: CameraProblemReport = {
  kind: 'plugin-failure',
  level: 'error',
  sensorUUID: SENSOR,
  sentence: 'The synthetic function answered no picture.',
}

// The failure sentence the guard rows name.
const FAILURE = 'The synthetic function failed'

// A debug channel no name of the debug list names: a DEBUG setting in the shell that runs the suite attaches no printer to it.
const SPEC_CHANNEL = 'HAP-NodeJS:Camera:ReporterSpec'

// Every message published on the channel named while the row runs, kept as published.
function heardOn<Message>(name: string): Message[] {
  const heard: Message[] = []
  const hear = (message: unknown): void => {
    heard.push(message as Message)
  }

  subscribe(name, hear)
  afterRow(() => {
    unsubscribe(name, hear)
  })

  return heard
}

afterEach(() => {
  mock.reset()
})

describe('cameraReporter', () => {
  it('prints a problem\'s bare sentence at its level and publishes nothing while it reads no context, and publishes once it reads one', () => {
    const warn = mock.method(console, 'warn', () => undefined)
    const error = mock.method(console, 'error', () => undefined)
    const heard = heardOn<CameraProblem>(cameraProblemsChannel(CAMERA))
    let context: ControllerAccessoryContext | undefined
    const reporter = new CameraReporter(() => context)

    reporter.problem(STALLED)
    reporter.problem(REFUSED)

    assert.deepEqual(callArguments(warn), [
      [STALLED.sentence],
    ])
    assert.deepEqual(callArguments(error), [
      [REFUSED.sentence],
    ])
    assert.deepEqual(heard, [])
    assert.equal(reporter.name, undefined)

    context = reporterContext('Camera', CAMERA)
    reporter.problem(STALLED)

    assert.deepEqual(heard, [
      { ...STALLED, accessoryUUID: CAMERA },
    ])
    assert.deepEqual([
      warn.mock.callCount(),
      error.mock.callCount(),
    ], [1, 1])
  })

  it('prints a problem opened by its camera\'s Name at its level where the camera\'s channel has no subscriber', () => {
    const warn = mock.method(console, 'warn', () => undefined)
    const error = mock.method(console, 'error', () => undefined)
    const reporter = namedReporter('Front Door', CAMERA)

    reporter.problem(STALLED)
    reporter.problem(REFUSED)

    assert.deepEqual(callArguments(warn), [
      [`[Front Door] ${STALLED.sentence}`],
    ])
    assert.deepEqual(callArguments(error), [
      [`[Front Door] ${REFUSED.sentence}`],
    ])
    assert.equal(reporter.name, 'Front Door')
  })

  it('publishes a problem as one frozen object carrying its camera\'s accessory UUID where the camera\'s channel has a subscriber, and prints nothing', () => {
    const warn = mock.method(console, 'warn', () => undefined)
    const { problems, reporter } = problemsOf(CAMERA)

    reporter.problem(STALLED)

    assert.deepEqual(problems, [
      { ...STALLED, accessoryUUID: CAMERA },
    ])
    assert.equal(Object.isFrozen(problems[0]), true)
    assert.equal(warn.mock.callCount(), 0)
  })

  it('reports a failure at the level error, its sentence the failure\'s followed by the thrown value as it renders, the value and the fields kept', () => {
    const { problems, reporter } = problemsOf(CAMERA)
    const thrown = Object.assign(new Error('The synthetic call failed.'), { code: 'E_SYNTHETIC' })

    reporter.failure('library-failure', FAILURE, thrown, { sensorUUID: SENSOR, tierId: 2 })
    reporter.failure('plugin-failure', FAILURE, 'A synthetic reason.')

    assert.deepEqual(problems, [
      {
        accessoryUUID: CAMERA,
        error: thrown,
        kind: 'library-failure',
        level: 'error',
        sensorUUID: SENSOR,
        sentence: `${FAILURE}: ${thrown.stack} {\n  code: 'E_SYNTHETIC'\n}`,
        tierId: 2,
      },
      {
        accessoryUUID: CAMERA,
        error: 'A synthetic reason.',
        kind: 'plugin-failure',
        level: 'error',
        sentence: `${FAILURE}: A synthetic reason.`,
      },
    ])
  })

  it('reports a guarded call\'s throw and its rejection and a rejection it is handed as failures of their kinds with their fields, writing no console '
    + 'line, and nothing for a rejection that settles while its signal reads aborted', async () => {
    const error = mock.method(console, 'error', () => undefined)
    const { problems, reporter } = problemsOf(CAMERA)
    const thrown = new Error('The synthetic call threw.')
    const rejected = new Error('The synthetic call rejected.')
    const handed = new Error('The synthetic answer rejected.')
    const controller = new AbortController()

    reporter.guard('plugin-failure', () => {
      throw thrown
    }, FAILURE, { sensorUUID: SENSOR })
    reporter.guard('library-failure', async () => {
      throw rejected
    }, FAILURE, { sessionIdentifier: 'synthetic-session' })
    reporter.rejection('plugin-failure', Promise.reject(handed), FAILURE, undefined, { tierId: 3 })
    reporter.rejection('plugin-failure', Promise.reject(new Error('The synthetic answer was cut.')), FAILURE, controller.signal)
    controller.abort()
    await settle()

    assert.deepEqual(problems.map(problem => [problem.kind, problem.sentence, 'error' in problem && problem.error]), [
      ['plugin-failure', `${FAILURE}: ${thrown.stack}`, thrown],
      ['library-failure', `${FAILURE}: ${rejected.stack}`, rejected],
      ['plugin-failure', `${FAILURE}: ${handed.stack}`, handed],
    ])
    assert.deepEqual(problems.map(({ sensorUUID, sessionIdentifier, tierId }: Partial<Record<string, unknown>>) => ({ sensorUUID, sessionIdentifier, tierId })), [
      { sensorUUID: SENSOR, sessionIdentifier: undefined, tierId: undefined },
      { sensorUUID: undefined, sessionIdentifier: 'synthetic-session', tierId: undefined },
      { sensorUUID: undefined, sessionIdentifier: undefined, tierId: 3 },
    ])
    assert.equal(error.mock.callCount(), 0)
  })

  it('builds no debug event while its channel has no subscriber, and publishes a frozen one carrying its camera\'s accessory UUID otherwise, and none '
    + 'for a camera that holds no context, its writer alike', () => {
    const debugChannel = channel(SPEC_CHANNEL)
    const build = mock.fn<() => DebugBody>(() => ({ sentence: 'The synthetic tier ran past its peak.', tierId: 4 }))
    const reporter = namedReporter('Camera', CAMERA)

    reporter.debug(debugChannel, 'peak-passed', build)
    reporter.writer(debugChannel)('peak-passed', build)

    assert.ok(!(DEBUG_NAMES as readonly string[]).includes(SPEC_CHANNEL))
    assert.equal(build.mock.callCount(), 0)

    const heard = heardOn<Record<string, unknown>>(SPEC_CHANNEL)

    reporter.debug(debugChannel, 'peak-passed', build)
    reporter.writer(debugChannel)('peak-passed', build)
    detachedReporter().debug(debugChannel, 'peak-passed', build)

    const event = { kind: 'peak-passed', sentence: 'The synthetic tier ran past its peak.', tierId: 4 }

    assert.deepEqual(heard, [
      { ...event, accessoryUUID: CAMERA },
      { ...event, accessoryUUID: CAMERA },
      event,
    ])
    assert.deepEqual(heard.map(published => Object.isFrozen(published)), [true, true, true])
    assert.equal('accessoryUUID' in heard[2], false)
    assert.equal(build.mock.callCount(), 3)
  })

  it('takes no event of the kind reserved for a plain line, which the types refuse of the reporter and of its writer', () => {
    const debugChannel = channel(SPEC_CHANNEL)
    const build = mock.fn<() => DebugBody>(() => ({ sentence: 'The synthetic tier ran past its peak.' }))
    const reporter = namedReporter('Camera', CAMERA)

    // @ts-expect-error: the kind is reserved for a plain line
    reporter.debug(debugChannel, LINE_KIND, build)
    // @ts-expect-error: the kind is reserved for a plain line
    reporter.writer(debugChannel)(LINE_KIND, build)

    assert.equal(LINE_KIND, 'line')
  })

  it('keeps the context its reader answered at its retirement for every later report and its Name, whatever the reader answers after', () => {
    const warn = mock.method(console, 'warn', () => undefined)
    const heard = heardOn<CameraProblem>(cameraProblemsChannel(CAMERA))
    let context: ControllerAccessoryContext | undefined = reporterContext('Camera', CAMERA)
    const reporter = new CameraReporter(() => context)

    reporter.retire()
    context = undefined
    reporter.problem(STALLED)
    context = reporterContext('Other Camera', OTHER_CAMERA)
    reporter.problem(STALLED)

    assert.deepEqual(heard, [
      { ...STALLED, accessoryUUID: CAMERA },
      { ...STALLED, accessoryUUID: CAMERA },
    ])
    assert.equal(reporter.name, 'Camera')
    assert.equal(warn.mock.callCount(), 0)
  })

  describe('a restore\'s problems', () => {
    it('holds each problem while it reads no context, publishing and printing none, reports them in their order at its release through the context it '
      + 'reads then, and holds and prints nothing after, at the end of the step among them', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const error = mock.method(console, 'error', () => undefined)
      const heard = heardOn<CameraProblem>(cameraProblemsChannel(CAMERA))
      let context: ControllerAccessoryContext | undefined
      const reporter = new CameraReporter(() => context)

      reporter.holdProblems()
      reporter.problem(STALLED)
      reporter.problem(REFUSED)

      const before = [
        heard.length,
        warn.mock.callCount(),
        error.mock.callCount(),
      ]

      context = reporterContext('Camera', CAMERA)
      reporter.releaseProblems()

      const released = [...heard]

      context = undefined
      await settle()

      assert.deepEqual(before, [0, 0, 0])
      assert.deepEqual(released, [
        { ...STALLED, accessoryUUID: CAMERA },
        { ...REFUSED, accessoryUUID: CAMERA },
      ])
      assert.deepEqual([
        heard.length,
        warn.mock.callCount(),
        error.mock.callCount(),
      ], [2, 0, 0])
    })

    it('prints each held problem\'s bare sentence once at the end of the step where no context arrives', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const error = mock.method(console, 'error', () => undefined)
      const reporter = detachedReporter()

      reporter.holdProblems()
      reporter.problem(STALLED)
      reporter.problem(REFUSED)

      const before = [
        warn.mock.callCount(),
        error.mock.callCount(),
      ]

      await settle()

      const atEnd = [
        warn.mock.callCount(),
        error.mock.callCount(),
      ]

      // The step's end released the hold, and a later release finds nothing held and prints nothing more.
      reporter.releaseProblems()
      await settle()

      assert.deepEqual([before, atEnd], [
        [0, 0],
        [1, 1],
      ])
      assert.deepEqual(callArguments(warn), [
        [STALLED.sentence],
      ])
      assert.deepEqual(callArguments(error), [
        [REFUSED.sentence],
      ])
    })
  })
})
