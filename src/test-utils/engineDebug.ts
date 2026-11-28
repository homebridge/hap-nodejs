// The capture a spec takes of the debug events of one debug name or several while a row runs, the WebRTC engine's where the row names none, in a module of
// its own. No spec imports another.
import type { CameraDebugEvent } from '../lib/camera/diagnostics/debugChannels.js'

import { subscribe, unsubscribe } from 'node:diagnostics_channel'

import { onTestFinished } from 'vitest'

import { DEBUG_NAMES } from '../lib/camera/diagnostics/debugChannels.js'

// The one debug name every module of the engine writes under.
const ENGINE_DEBUG_NAME = 'HAP-NodeJS:Camera:WebRTC:engine'

// The end of each capture a row still holds, by the list the capture answered, which lets a row end its capture before the row does.
const captures = new WeakMap<object, () => void>()

/* The channels the names given open, the engine's where none is given: each name as itself, and a name ending in `:*` standing for every debug name it
 * opens, as the DEBUG setting reads such a name.
 */
function channelsOf(names: readonly string[]): string[] {
  const given = (names.length === 0)
    ? [ENGINE_DEBUG_NAME]
    : names

  const channels = given.flatMap(name => name.endsWith(':*')
    ? DEBUG_NAMES.filter(debugName => debugName.startsWith(name.slice(0, -1)))
    : [name])

  return Array.from(new Set(channels))
}

/* Subscribes one listener to the channels the names given open until the row finishes or the capture is ended, and answers the list the listener fills,
 * kept as the capture's key.
 */
function capture<Entry>(names: readonly string[], entry: (event: CameraDebugEvent) => Entry): Entry[] {
  const entries: Entry[] = []
  const channels = channelsOf(names)
  const listener = (message: unknown): void => {
    entries.push(entry(message as CameraDebugEvent))
  }
  const end = (): void => {
    if (captures.delete(entries)) {
      for (const name of channels) {
        unsubscribe(name, listener)
      }
    }
  }

  for (const name of channels) {
    subscribe(name, listener)
  }

  captures.set(entries, end)
  onTestFinished(end)

  return entries
}

/* Every debug event the debug names given publish while a row runs, the engine's where none is given, each as its sentence, in the order published. A
 * subscription is what has a camera build its events, and a row reads what one call adds by the list's length before and after that call.
 */
export function captureDebug(...names: string[]): string[] {
  return capture(names, event => event.sentence)
}

// Every debug event the debug names given publish while a row runs, as `captureDebug` reads them, each whole.
export function captureDebugEvents(...names: string[]): CameraDebugEvent[] {
  return capture(names, event => event)
}

// Ends a capture before its row does: the row's later calls publish to no subscriber of the capture and build no event for it.
export function endDebugCapture(captured: readonly unknown[]): void {
  captures.get(captured)?.()
}
