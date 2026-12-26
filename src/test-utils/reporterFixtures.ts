// The camera reporters a spec hands a class it builds alone, in a module of their own. No spec imports another.
import type { CameraProblem } from '../lib/camera/diagnostics/problems.js'
import type { ControllerAccessoryContext } from '../lib/controller/Controller.js'
import type { AccessoryInformation } from '../lib/definitions/index.js'

import { subscribe, unsubscribe } from 'node:diagnostics_channel'

import { CameraReporter } from '../lib/camera/diagnostics/CameraReporter.js'
import { cameraProblemsChannel } from '../lib/camera/diagnostics/problems.js'
import { Service } from '../lib/Service.js'
import * as uuid from '../lib/util/uuid.js'
import { afterRow } from './runner/afterRow.js'

// The accessory a named reporter and a problems reporter stand for where a row names none.
export const REPORTER_ACCESSORY_UUID = uuid.generate('reporter camera accessory')

/**
 * The context of a synthetic camera's accessory: its UUID, and an Accessory Information service carrying the Name given.
 * @param name - The accessory's Name.
 * @param accessoryUUID - The accessory's UUID.
 * @returns The context, as a published accessory with no username hands it.
 */
export function reporterContext(name: string, accessoryUUID = REPORTER_ACCESSORY_UUID): ControllerAccessoryContext {
  return {
    accessoryInformation: new Service.AccessoryInformation(name) as AccessoryInformation,
    accessoryUUID,
    published: true,
  }
}

// A reporter of no camera, as a class built alone holds one: each problem prints its bare sentence.
export function detachedReporter(): CameraReporter {
  return new CameraReporter(() => undefined)
}

// A reporter of a synthetic camera holding a context of the Name given and subscribing to nothing: each problem prints opened by that Name.
export function namedReporter(name: string, accessoryUUID = REPORTER_ACCESSORY_UUID): CameraReporter {
  const context = reporterContext(name, accessoryUUID)

  return new CameraReporter(() => context)
}

/**
 * A reporter of a synthetic camera and the problems heard on that camera's channel while the row runs.
 */
export interface ReportedProblems {
  readonly problems: CameraProblem[]
  readonly reporter: CameraReporter
}

/* A reporter of a synthetic camera with the UUID and the Name given, and the problems a subscription to that camera's channel hears while the row runs, in
 * the order they were published, which a camera holding a context of that UUID publishes on too. The subscription is on the bare channel, which means each problem
 * is kept as it is published and a row reads it in the turn that raised it. The subscription ends as the row finishes.
 */
export function problemsOf(accessoryUUID = REPORTER_ACCESSORY_UUID, name = 'Camera'): ReportedProblems {
  const problems: CameraProblem[] = []
  const channel = cameraProblemsChannel(accessoryUUID)
  const hear = (message: unknown): void => {
    problems.push(message as CameraProblem)
  }

  subscribe(channel, hear)
  afterRow(() => {
    unsubscribe(channel, hear)
  })

  return {
    problems,
    reporter: namedReporter(name, accessoryUUID),
  }
}
