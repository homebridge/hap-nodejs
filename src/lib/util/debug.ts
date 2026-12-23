import type { Channel } from 'node:diagnostics_channel'
import type { InspectOptions } from 'node:util'

import { channel, subscribe } from 'node:diagnostics_channel'
import process from 'node:process'
import { formatWithOptions, inspect } from 'node:util'

/* The debug output of HAP-NodeJS. Every debug line is an event on a channel of `node:diagnostics_channel` named exactly as its debug name, and the one
 * list of names below serves the channels and the DEBUG setting alike: a name a user turns on is the channel a tool subscribes to. A module writes its
 * plain lines through the writer `debugLines` gives it, and a camera with the camera capabilities block publishes structured events through its reporter.
 *
 * A printer writes each event's sentence to standard error under its channel's name, attached once, as the library loads, for each name the DEBUG setting
 * turns on then. The setting is read once, and a later change of the environment turns no name on or off. werift's own output keeps its own switch, in
 * `werift.ts`.
 *
 * Every layer of the library publishes here, the protocol and the stored records among them, which is why this module imports Node's own modules alone.
 */
export const DEBUG_NAMES = [
  'HAP-NodeJS:Accessory',
  'HAP-NodeJS:AccessoryInfo',
  'HAP-NodeJS:Advertiser',
  'HAP-NodeJS:Camera:BufferRecorder',
  'HAP-NodeJS:Camera:CMAFRecording',
  'HAP-NodeJS:Camera:Controller',
  'HAP-NodeJS:Camera:Ingest',
  'HAP-NodeJS:Camera:MultiTier',
  'HAP-NodeJS:Camera:RTPProxy',
  'HAP-NodeJS:Camera:RTPStreamManagement',
  'HAP-NodeJS:Camera:Recording',
  'HAP-NodeJS:Camera:RecordingManagement',
  'HAP-NodeJS:Camera:ServedRecording',
  'HAP-NodeJS:Camera:Tier',
  'HAP-NodeJS:Camera:WebRTC',
  'HAP-NodeJS:Camera:WebRTC:engine',
  'HAP-NodeJS:Characteristic',
  'HAP-NodeJS:Controller:TransitionControl',
  'HAP-NodeJS:ControllerStorage',
  'HAP-NodeJS:DataStream:Management',
  'HAP-NodeJS:DataStream:Parser',
  'HAP-NodeJS:DataStream:Server',
  'HAP-NodeJS:EventEmitter',
  'HAP-NodeJS:EventedHTTPServer',
  'HAP-NodeJS:EventedHTTPServer:Connection',
  'HAP-NodeJS:HAPServer',
  'HAP-NodeJS:HKSV',
  'HAP-NodeJS:Init',
  'HAP-NodeJS:RecordingProvisioning',
  'HAP-NodeJS:Remote:Controller',
  'HAP-NodeJS:Service',
  'HAP-NodeJS:Television:AccessControl',
] as const

export type DebugName = typeof DEBUG_NAMES[number]

/**
 * The kind of a plain line, reserved for the lines {@link debugLines} publishes.
 */
export const LINE_KIND = 'line'

/**
 * The kind of a structured event: the kind given, or `never` where that is the kind reserved for a plain line.
 */
export type StructuredKind<Kind extends string> = Kind extends typeof LINE_KIND ? never : Kind

/**
 * A debug event, as it is published on its debug name's channel. Its kind states what it carries, never the channel it arrives on: a plain line and a
 * camera's event can share one. Every event carries `kind` and `sentence`.
 *
 * The kind `line` is a plain line. Its sentence is all it carries, and it never carries an `accessoryUUID`, whatever camera's work wrote it.
 *
 * Every other kind is a structured event with fields of its own. A camera's carries `accessoryUUID`, its camera's accessory UUID, absent while the camera
 * holds no accessory, and the values its sentence names under the names its call site holds them by. Every field of these events is promised too:
 * `recording-ended` on `HAP-NodeJS:Camera:BufferRecorder` carries `dropped`, `outcome`, `seconds`, `segments`, `sensorUUID`, `streamId` and `tierIds`, its
 * `seconds` the length of the video in the segments it counts, the prebuffer among them where the camera keeps one, and `reason`, the reason a hub named as
 * it closed the recording, present only where a hub's close ended it, and `clip-finalized` on `HAP-NodeJS:Camera:CMAFRecording` carries `clipID`, `seconds`
 * and `segments`, its `seconds` the durations its media playlist states for the segments it uploaded, summed.
 *
 * A sentence's wording is never a promise, and every other event's kind and details may change in any release.
 */
export interface DebugEvent {
  readonly accessoryUUID?: string
  readonly kind: string
  readonly sentence: string
  readonly [detail: string]: unknown
}

/**
 * The options the environment's `DEBUG_*` variables state, each named by the rest of its variable's name in camel case, `DEBUG_SHOW_HIDDEN` as
 * `showHidden`. `colors` turns a printed line's colors on or off, `hideDate` leaves its time out, and the others are options of Node's `inspect`.
 */
export type DebugOptions = InspectOptions & { readonly hideDate?: boolean | number | null }

/**
 * The debug setting an environment states.
 */
export interface DebugSetting {
  /**
   * Whether the setting turns a debug name on: an entry covers it and no skip does.
   */
  readonly enabled: (name: string) => boolean
  /**
   * Whether a debug name is an entry of the setting as written. A wider pattern that covers the name is not that entry, nor is a skip of it.
   */
  readonly listed: (name: string) => boolean
  /**
   * The options its `DEBUG_*` variables state.
   */
  readonly options: DebugOptions
}

/**
 * The writer of a debug name's plain lines.
 */
export interface DebugLineWriter {
  /**
   * Publishes one plain line on the name's channel, and does nothing where the channel has no subscriber.
   * @param format - The line's text with its format letters, or the value to show where it is no string.
   * @param values - The values the letters take in order, and any more to follow the text.
   */
  (format: unknown, ...values: unknown[]): void
  /**
   * Whether the name's channel has a subscriber, for a caller whose line is costly to put together.
   */
  readonly enabled: boolean
}

// The key of the process's registry of the names a printer writes, a key of the process rather than of this module: every copy of the library loaded
// in one process reads the one registry. A released copy reads it under this key, which is why the key keeps its words though every name is held there.
const PRINTED_NAMES = Symbol.for('HAP-NodeJS:Camera:DebugPrinters')

// The terminal's basic colors, by the numbers its escape codes give them, in the order a name's hash picks from.
const NAME_COLORS = [6, 2, 3, 4, 5, 1] as const

// The units a line's elapsed time is shown in from one second up, the longest first, each with its milliseconds.
const ELAPSED_UNITS = [
  { milliseconds: 86400000, unit: 'd' },
  { milliseconds: 3600000, unit: 'h' },
  { milliseconds: 60000, unit: 'm' },
  { milliseconds: 1000, unit: 's' },
] as const

// The setting the library runs under, read from the environment as the module loads.
const setting = readDebugSetting(process.env)

// A pattern of the setting as the expression it stands for, each `*` any run of characters and every other character itself.
function patternOf(entry: string): RegExp {
  return new RegExp(`^${entry.split('*').map(text => text.replaceAll(/[\\^$.+?()[\]{}|]/g, '\\$&')).join('.*')}$`)
}

// The option a `DEBUG_*` variable names: the rest of its name in camel case.
function optionName(variable: string): string {
  return variable.slice('DEBUG_'.length).toLowerCase().replaceAll(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase())
}

// The value a `DEBUG_*` variable states: a word for on or off as a boolean, `null` as itself, and anything else as the number it reads as.
function optionValue(text: string): boolean | number | null {
  if (/^(?:yes|on|true|enabled)$/i.test(text)) {
    return true
  }

  if (/^(?:no|off|false|disabled)$/i.test(text)) {
    return false
  }

  return text === 'null'
    ? null
    : Number(text)
}

/**
 * Reads the debug setting an environment states. `DEBUG` lists the names it turns on, its entries apart by commas or whitespace, with `*` in an entry
 * standing for any run of characters and a leading `-` making the entry a skip, which turns off what it covers wherever it stands. Each `DEBUG_*`
 * variable states an option.
 * @param environment - The environment's variables.
 * @returns The setting.
 */
export function readDebugSetting(environment: Readonly<Record<string, string | undefined>>): DebugSetting {
  const entries = (environment.DEBUG ?? '').split(/[\s,]+/).filter(Boolean)
  const names = entries.filter(entry => !entry.startsWith('-'))
  const patterns = names.map(patternOf)
  const skips = entries.filter(entry => entry.startsWith('-')).map(entry => patternOf(entry.slice(1)))
  const options = Object.entries(environment)
    .filter(([variable]) => /^debug_/i.test(variable))
    .map(([variable, text = '']) => [
      optionName(variable),
      optionValue(text),
    ])

  return {
    enabled: name => patterns.some(pattern => pattern.test(name)) && !skips.some(pattern => pattern.test(name)),
    listed: name => names.includes(name),
    options: Object.fromEntries(options) as DebugOptions,
  }
}

/**
 * Whether the DEBUG setting turned a debug name on as the library loaded.
 * @param name - The debug name, one the library writes under or not.
 * @returns Whether an entry of the setting covers the name and no skip does.
 */
export function debugNameEnabled(name: string): boolean {
  return setting.enabled(name)
}

/**
 * Whether the DEBUG setting listed a debug name by itself as the library loaded, for a name whose output no wider pattern may turn on.
 * @param name - The debug name, one the library writes under or not.
 * @returns Whether the name is an entry of the setting as written, a skip of it being none.
 */
export function debugNameListed(name: string): boolean {
  return setting.listed(name)
}

/**
 * The channel of one debug name.
 * @param name - The debug name.
 * @returns The channel named exactly as the debug name.
 */
export function debugChannel(name: DebugName): Channel {
  return channel(name)
}

/**
 * A value as a debug event's sentence shows it: inspected without colors, each line trimmed and the lines joined by a space. An array long enough for
 * inspect to break over several lines stays on one.
 * @param value - The value.
 * @param options - The options inspect reads, its defaults where none are given. A camera's sentence gives none, because it is published to every
 * subscriber and reads the same under every setting.
 * @returns The value's text.
 */
export function inspectInline(value: unknown, options?: InspectOptions): string {
  return inspect(value, { ...options, colors: false }).split('\n').map(line => line.trim()).join(' ')
}

/* The text of a plain line. A first pass writes `%%` as a percent sign, `%o` as `inspectInline` shows its value and `%O` as inspect does, and Node's own
 * format then takes the text with the values left for its letters. The first pass is what keeps `%o` in the short form a line needs, where Node's own shows
 * hidden properties. An error given first stands as its stack, and any other value given first that is no string is shown as `%O` shows it.
 */
function lineSentence(format: unknown, values: unknown[]): string {
  const options = { ...setting.options, colors: false }
  const opening = format instanceof Error
    ? format.stack || format.message
    : format
  const isText = typeof opening === 'string'
  const text = isText ? opening : '%O'
  const rest = isText
    ? [...values]
    : [opening, ...values]
  let index = 0

  const filled = text.replaceAll(/%[a-z%]/gi, (letter) => {
    switch (letter) {
      case '%%':
        return '%'

      case '%O':
        return inspect(rest.splice(index, 1)[0], options)

      case '%o':
        return inspectInline(rest.splice(index, 1)[0], options)

      default:
        index++

        return letter
    }
  })

  return formatWithOptions(options, filled, ...rest)
}

/**
 * The writer of a debug name's plain lines. Each line it publishes is a {@link DebugEvent} of the kind `line`, frozen, its sentence put together at the
 * call and only where the name's channel has a subscriber. A value the caller changes afterwards reads as it stood.
 * @param name - The debug name.
 * @returns The writer.
 */
export function debugLines(name: DebugName): DebugLineWriter {
  const lines = debugChannel(name)
  const write = (format: unknown, ...values: unknown[]): void => {
    if (lines.hasSubscribers) {
      lines.publish(Object.freeze({
        kind: LINE_KIND,
        sentence: lineSentence(format, values),
      }))
    }
  }

  return Object.defineProperty(write, 'enabled', {
    get: () => lines.hasSubscribers,
  }) as DebugLineWriter
}

// The color a name is printed in, picked by a 32-bit hash of its characters. A name keeps its color from one run to the next.
function colorOf(name: string): number {
  let hash = 0

  for (let index = 0; index < name.length; index++) {
    hash = (Math.imul(hash, 31) + name.charCodeAt(index)) | 0
  }

  return NAME_COLORS[Math.abs(hash) % NAME_COLORS.length]
}

// The time since a name's last line in its short form: whole milliseconds below one second, and above it the longest unit it reaches, rounded.
function elapsedText(elapsed: number): string {
  const reached = ELAPSED_UNITS.find(({ milliseconds }) => Math.abs(elapsed) >= milliseconds)

  return reached
    ? `${Math.round(elapsed / reached.milliseconds)}${reached.unit}`
    : `${elapsed}ms`
}

/* The printer of one name. Without colors a line is its time, unless the setting hides it, the name and the sentence, and with them it is the name in its
 * color, the sentence, and the time since the name's last line.
 */
function printerOf(name: DebugName): (event: unknown) => void {
  const colored = 'colors' in setting.options
    ? Boolean(setting.options.colors)
    : process.stderr.isTTY
  const color = `\u001B[3${colorOf(name)}`
  let previous: number | undefined

  return (event) => {
    const { sentence } = event as DebugEvent
    const now = Date.now()
    const elapsed = now - (previous ?? now)

    previous = now

    if (colored) {
      process.stderr.write(`  ${color};1m${name} \u001B[0m${sentence} ${color}m+${elapsedText(elapsed)}\u001B[0m\n`)

      return
    }

    const time = setting.options.hideDate
      ? ''
      : `${new Date(now).toISOString()} `

    process.stderr.write(`${time}${name} ${sentence}\n`)
  }
}

/**
 * Attaches the printer of each debug name the DEBUG setting turns on and the process's registry does not yet hold. A channel's name is the process's,
 * which is why the registry, kept on `globalThis`, lets a second copy of the library loaded in the same process, or a second call, attach no second
 * printer, and each line prints once. A name joins the registry once and never leaves it, as its printer is never removed. A printer writes the sentence as
 * it stands, and a `%` in a sentence prints as itself.
 */
export function attachDebugPrinters(): void {
  const registry = globalThis as typeof globalThis & { [PRINTED_NAMES]?: Set<string> }
  const printed = registry[PRINTED_NAMES] ??= new Set<string>()

  for (const name of DEBUG_NAMES) {
    if (debugNameEnabled(name) && !printed.has(name)) {
      printed.add(name)
      subscribe(name, printerOf(name))
    }
  }
}

attachDebugPrinters()
