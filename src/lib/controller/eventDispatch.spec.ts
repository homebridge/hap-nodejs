import type { CameraProblem } from '../camera/diagnostics/problems.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { CameraRecordingStart } from './CameraController.js'

import { afterEach, describe, it } from 'node:test'

import { expect, vi } from 'vitest'

import {
  bufferCamera,
  createCameraControllerOptions,
  handPublishedContext,
  NUMBERED_ACCESSORY_UUID,
  twoSensorCameraOptions,
} from '../../test-utils/cameraFixtures.js'
import { afterRow } from '../../test-utils/runner/afterRow.js'
import { settle } from '../../test-utils/settle.js'
import { onCameraProblem } from '../camera/diagnostics/problems.js'
import { Characteristic } from '../Characteristic.js'
import { HAPStatus } from '../HAPServer.js'
import { CameraController, CameraControllerEvents } from './CameraController.js'
import { dispatchEvent } from './eventDispatch.js'

const HUB = {} as HAPConnection

const START: CameraRecordingStart = {
  sensorUUID: 'a1b2c3d4-0000-4000-8000-000000000001',
  streamId: 1,
  tierIds: [1],
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('eventDispatch', () => {
  it('calls every listener in turn, a throwing one among them, hears a once listener once and awaits nothing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const camera = new CameraController(createCameraControllerOptions())
    const heard: string[] = []

    camera.on(CameraControllerEvents.RECORDING_STARTED, () => {
      heard.push('throwing')
      throw new Error('The listener failed.')
    })
    camera.on(CameraControllerEvents.RECORDING_STARTED, async () => {
      heard.push('rejecting')
      throw new Error('The listener rejected.')
    })
    camera.on(CameraControllerEvents.RECORDING_STARTED, async () => {
      heard.push('pending')
      await new Promise(() => undefined)
    })
    camera.once(CameraControllerEvents.RECORDING_STARTED, (start) => {
      heard.push(`once ${start.streamId}`)
    })
    camera.on(CameraControllerEvents.RECORDING_STARTED, (start) => {
      heard.push(`last ${start.tierIds.join(' ')}`)
    })
    dispatchEvent(camera, CameraControllerEvents.RECORDING_STARTED, undefined, START)
    dispatchEvent(camera, CameraControllerEvents.RECORDING_STARTED, undefined, START)

    expect(heard).toEqual([
      'throwing',
      'rejecting',
      'pending',
      'once 1',
      'last 1',
      'throwing',
      'rejecting',
      'pending',
      'last 1',
    ])

    await settle()

    expect(error.mock.calls.map(([line]) => String(line).split('\n')[0])).toEqual([
      'A listener of the camera controller\'s recording-started event failed: Error: The listener failed.',
      'A listener of the camera controller\'s recording-started event failed: Error: The listener failed.',
      'A listener of the camera controller\'s recording-started event failed: Error: The listener rejected.',
      'A listener of the camera controller\'s recording-started event failed: Error: The listener rejected.',
    ])
  })

  it('answers the write that carried an operating-mode change and a streaming enabled change whose listener throws, logging the throw', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const camera = new CameraController(twoSensorCameraOptions())
    const map = camera.constructServices()

    camera.configureServices()

    camera.on(CameraControllerEvents.OPERATING_MODE_CHANGED, () => {
      throw new Error('The operating-mode-change listener failed.')
    })
    camera.on(CameraControllerEvents.STREAMING_ENABLED_CHANGED, () => {
      throw new Error('The streaming-enabled-change listener failed.')
    })

    const active = camera.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive)
    const [, streaming] = Object.entries(map).find(([key]) => key.startsWith('cameraCapabilities:multiTierStream:'))!
    const enabled = streaming!.getCharacteristic(Characteristic.StreamingEnabled)

    await expect(active.handleSetRequest(0, HUB)).resolves.toBeUndefined()
    await expect(enabled.handleSetRequest(false, HUB)).resolves.toBeUndefined()

    expect([active.value, enabled.value]).toEqual([0, false])
    expect(error.mock.calls.map(([line]) => String(line).split('\n')[0])).toEqual([
      'A listener of the camera controller\'s operating-mode-change event failed: Error: The operating-mode-change listener failed.',
      'A listener of the camera controller\'s streaming-enabled-change event failed: Error: The streaming-enabled-change listener failed.',
    ])
  })

  it('reports a listener\'s throw and its rejection as the plugin\'s failures on the channel of a camera with the block and an accessory, printing nothing '
    + 'and calling the next listener', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const camera = new CameraController(twoSensorCameraOptions())
    const thrown = new Error('The listener failed.')
    const rejected = new Error('The listener rejected.')
    const heard: string[] = []
    const problems: CameraProblem[] = []
    const subscription = onCameraProblem(NUMBERED_ACCESSORY_UUID, problem => problems.push(problem))

    afterRow(() => {
      subscription[Symbol.dispose]()
      camera.handleControllerRemoved()
    })
    camera.constructServices()
    camera.configureServices()
    handPublishedContext(camera)
    camera.on(CameraControllerEvents.OPERATING_MODE_CHANGED, () => {
      throw thrown
    })
    camera.on(CameraControllerEvents.OPERATING_MODE_CHANGED, async () => {
      throw rejected
    })
    camera.on(CameraControllerEvents.OPERATING_MODE_CHANGED, ({ field }) => heard.push(field))

    const active = camera.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive)

    await expect(active.handleSetRequest(0, HUB)).resolves.toBeUndefined()
    await settle()

    expect(heard).toEqual(['homeKitCameraActive'])
    expect(problems.map(problem => ({ ...problem, sentence: problem.sentence.split('\n')[0] }))).toEqual([
      {
        accessoryUUID: NUMBERED_ACCESSORY_UUID,
        error: thrown,
        kind: 'plugin-failure',
        level: 'error',
        sentence: 'A listener of the camera controller\'s operating-mode-change event failed: Error: The listener failed.',
      },
      {
        accessoryUUID: NUMBERED_ACCESSORY_UUID,
        error: rejected,
        kind: 'plugin-failure',
        level: 'error',
        sentence: 'A listener of the camera controller\'s operating-mode-change event failed: Error: The listener rejected.',
      },
    ])
    expect(error).not.toHaveBeenCalled()
  })

  it('answers a write of each mute whose first listener throws, on a camera without the block and one with it, keeping the characteristic\'s status, '
    + 'calling the next listener and logging the throw', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const cameras = [
      createCameraControllerOptions(),
      bufferCamera().options,
    ]

    for (const options of cameras) {
      const camera = new CameraController(options)
      const map = camera.constructServices()
      const heard: string[] = []

      camera.configureServices()

      camera.on(CameraControllerEvents.MICROPHONE_PROPERTIES_CHANGED, () => {
        throw new Error('The microphone-change listener failed.')
      })
      camera.on(CameraControllerEvents.MICROPHONE_PROPERTIES_CHANGED, muted => heard.push(`microphone-change ${muted}`))
      camera.on(CameraControllerEvents.SPEAKER_PROPERTIES_CHANGED, () => {
        throw new Error('The speaker-change listener failed.')
      })
      camera.on(CameraControllerEvents.SPEAKER_PROPERTIES_CHANGED, muted => heard.push(`speaker-change ${muted}`))

      const mutes = [map.microphone!, map.speaker!].map(service => service.getCharacteristic(Characteristic.Mute))

      for (const mute of mutes) {
        await expect(mute.handleSetRequest(true, HUB)).resolves.toBeUndefined()
      }

      expect(mutes.map(({ statusCode, value }) => ({ statusCode, value }))).toEqual([
        { statusCode: HAPStatus.SUCCESS, value: true },
        { statusCode: HAPStatus.SUCCESS, value: true },
      ])
      expect(heard).toEqual([
        'microphone-change true',
        'speaker-change true',
      ])

      camera.handleControllerRemoved()
    }

    expect(error.mock.calls.map(([line]) => String(line).split('\n')[0])).toEqual([
      'A listener of the camera controller\'s microphone-change event failed: Error: The microphone-change listener failed.',
      'A listener of the camera controller\'s speaker-change event failed: Error: The speaker-change listener failed.',
      'A listener of the camera controller\'s microphone-change event failed: Error: The microphone-change listener failed.',
      'A listener of the camera controller\'s speaker-change event failed: Error: The speaker-change listener failed.',
    ])
  })
})
