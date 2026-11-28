import type { Buffer as NodeBuffer } from 'node:buffer'
import type { Mock } from 'vitest'

import type { KeepingSink } from '../../../../test-utils/talkbackSink.js'
import type { TalkbackSink, Talker } from '../../StreamingOptions.js'
import type * as sframe from '../sframe.js'
import type { SFrameStreamKeys } from '../sframe.js'
import type { ViewerVoiceSetting, VoiceKind, VoicePlace } from './ViewerVoice.js'

import { Buffer } from 'node:buffer'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RtpHeader, RtpPacket } from 'werift'

import { captureDebug, endDebugCapture } from '../../../../test-utils/engineDebug.js'
import { detachedReporter } from '../../../../test-utils/reporterFixtures.js'
import { keepingSink } from '../../../../test-utils/talkbackSink.js'
import { DisposableStack } from '../../../util/disposableStack.js'
import { SessionTalkback } from '../../session/SessionTalkback.js'
import { deriveStreamKeys } from '../sframe.js'
import { ReceiveKeys } from './ReceiveKeys.js'
import { BETTER_VOICE, DEPENDABLE_VOICE, ViewerVoice } from './ViewerVoice.js'

/* The suite's setup file imports the definitions, whose graph imports the sealing module through the camera controller: it stands evaluated before this
 * file's mock is in place. The module registry is reset first, which is why this file's imports evaluate the reader over the recorded derivation.
 */
vi.hoisted(() => vi.resetModules())

// The sealing module as it is, its derivation recorded, which lets a row read the SSRC each stream's keys were derived for and zeroing on their bytes.
vi.mock('../sframe.js', async (importOriginal) => {
  const actual = await importOriginal<typeof sframe>()

  return {
    ...actual,
    deriveStreamKeys: vi.fn(actual.deriveStreamKeys),
  }
})

// The sealing module unrecorded, which seals what the rows' viewers send.
const sealing = await vi.importActual<typeof sframe>('../sframe.js')

const SESSION_IDENTIFIER = '5d2c1b0a-9f8e-4d7c-b6a5-948372615041'

// The UUID of the sensor the rows' talkers talk on, made up.
const SENSOR_UUID = '8e7d6c5b-4a39-4f28-9b1a-0f9e8d7c6b5a'

// The audio tier's payload type the rows' reader writes, and the key IDs a hub wrote for the rows' viewers with the seed of each key, each made up.
const AUDIO_PAYLOAD_TYPE = 110
const KEY_ID = 0x4F3E2D1C8001n
const OTHER_KEY_ID = 0x4F3E2D1C8002n
const KEY_SEED = 0x2A
const OTHER_KEY_SEED = 0x3B

function hubKey(seed = KEY_SEED): NodeBuffer {
  return Buffer.alloc(16, seed)
}

// The SSRCs the rows' viewers send on, made up, none named by any section, each with a low octet of its own, which names its packets.
const DEPENDABLE_SSRC = 0x1A2B3C4D
const BETTER_SSRC = 0x5E6F7081
const SECOND_DEPENDABLE_SSRC = 0x2B3C4D5E
const SECOND_BETTER_SSRC = 0x6F708192

// The milliseconds of voice each packet of a stream holds, which is the step from one of its packets' timestamps to the next.
const PACKET_TIMES: Record<VoicePlace, number> = {
  better: 40,
  dependable: 20,
}

// A viewer's clock in 48 kHz units, and the span of an RTP timestamp.
const TICKS_PER_MILLISECOND = 48
const TIMESTAMP_RANGE = 2 ** 32

/* An Opus packet of the speech layer alone, its first frame's voice flag set or clear, then its stream's octet and its index as two octets, which name the
 * packet in the rows: one frame of 20 milliseconds on the dependable stream, and two of 20 milliseconds on the better stream. A packet lasts its
 * stream's step.
 */
function opus(kind: VoiceKind, voice: boolean, stream: number, index: number): NodeBuffer {
  return Buffer.from([
    kind.place === 'better'
      ? 0x49
      : 0x48,
    voice
      ? 0x80
      : 0x00,
    stream,
    index >> 8,
    index & 0xFF,
  ])
}

// One stream a row's viewer sends: its kind and SSRC, the key ID and key it seals under, the timestamp its viewer's clock reads at the row's time 0, and the
// time, counter and sequence number of its next packet.
interface Sender {
  readonly kind: VoiceKind
  readonly origin: number
  readonly ssrc: number
  at: number
  counter: bigint
  key: NodeBuffer
  keyId: bigint
  sequenceNumber: number
}

// What a row sets of a stream: its key ID and key's seed, its viewer's clock at time 0 and its first sequence number.
interface SenderOptions {
  readonly keyId?: bigint
  readonly origin?: number
  readonly seed?: number
  readonly sequenceNumber?: number
}

function sender(kind: VoiceKind, ssrc: number, options: SenderOptions = {}): Sender {
  return {
    at: 0,
    counter: 0n,
    key: hubKey(options.seed),
    keyId: options.keyId ?? KEY_ID,
    kind,
    origin: options.origin ?? 48000,
    sequenceNumber: options.sequenceNumber ?? 1000,
    ssrc,
  }
}

// A packet's options the rows set by hand: its time, counter, sequence number and marker, a plaintext sealed in place of its Opus packet, and a ciphertext
// a row changes before it is sent.
interface SendOptions {
  readonly at?: number
  readonly counter?: bigint
  readonly marker?: boolean
  readonly plaintext?: NodeBuffer
  readonly sequenceNumber?: number
  readonly spoil?: (ciphertext: NodeBuffer) => void
}

/* The stream's packet at a time, by default its next: the Opus packet sealed under the stream's key and its own SSRC behind the octet that marks a whole
 * ciphertext, its timestamp the viewer's clock at that time and its index the time over the stream's step. The stream steps on by one counter, one
 * sequence number and one step from it.
 */
function send(stream: Sender, voice: boolean, options: SendOptions = {}): RtpPacket {
  const step = PACKET_TIMES[stream.kind.place]
  const at = options.at ?? stream.at
  const counter = options.counter ?? stream.counter
  const sequenceNumber = options.sequenceNumber ?? stream.sequenceNumber
  const keys = sealing.deriveStreamKeys({
    keyId: stream.keyId,
    sessionKey: stream.key,
    ssrc: stream.ssrc,
    suite: sealing.SFRAME_AUDIO_SUITE,
  })
  const ciphertext = sealing.sealSFrame(keys, counter, options.plaintext ?? opus(stream.kind, voice, stream.ssrc & 0xFF, at / step))

  options.spoil?.(ciphertext)
  stream.at = at + step
  stream.counter = counter + 1n
  stream.sequenceNumber = (sequenceNumber + 1) % 0x10000

  return new RtpPacket(new RtpHeader({
    marker: options.marker ?? false,
    payloadType: stream.kind.payloadType,
    sequenceNumber,
    ssrc: stream.ssrc,
    timestamp: (stream.origin + at * TICKS_PER_MILLISECOND) % TIMESTAMP_RANGE,
  }), Buffer.concat([
    Buffer.from([0xC0]),
    ciphertext,
  ]))
}

// A session's reader over a store holding the rows' keys, each viewer's talkback over a stack of the row's own, and the sink each talkback starts, with
// the release it registers on its talker, by the key ID of its viewer.
interface Harness {
  readonly reader: ViewerVoice
  readonly sinks: Map<bigint, KeepingSink>
  readonly stack: DisposableStack
  readonly start: Mock<(keyId: bigint, talker: Talker) => TalkbackSink | undefined>
  readonly store: ReceiveKeys
  // The packets a viewer's sink was written, none for a viewer whose sink never started.
  packets: (keyId?: bigint) => NodeBuffer[]
}

// What a row asks of its harness: the viewers whose talkback the delegate declines, the keys the store holds with their seeds, and the voice setting.
interface HarnessOptions {
  readonly declines?: readonly bigint[]
  readonly keys?: readonly (readonly [keyId: bigint, seed: number])[]
  readonly voice?: ViewerVoiceSetting
}

// The keys a harness's store holds unless a row names its own: the rows' first viewer's alone.
const ONE_VIEWER: NonNullable<HarnessOptions['keys']> = [
  [KEY_ID, KEY_SEED],
]

function harness(options: HarnessOptions = {}): Harness {
  const { declines = [], keys = ONE_VIEWER, voice = 'automatic' } = options
  const store = new ReceiveKeys()
  const stack = new DisposableStack()
  const sinks = new Map<bigint, KeepingSink>()
  const start = vi.fn((keyId: bigint, talker: Talker): TalkbackSink | undefined => {
    if (declines.includes(keyId)) {
      return undefined
    }

    const kept = keepingSink()

    sinks.set(keyId, kept)

    return kept.start(talker)
  })

  store.update({
    receiveKeysToAdd: keys.map(([kid, seed]) => ({
      key: hubKey(seed),
      kid,
    })),
    receiveKIDsToRemove: [],
  })

  return {
    packets: (keyId = KEY_ID) => sinks.get(keyId)?.packets ?? [],
    reader: stack.use(new ViewerVoice({
      keys: store,
      payloadType: AUDIO_PAYLOAD_TYPE,
      reporter: detachedReporter(),
      sessionIdentifier: SESSION_IDENTIFIER,
      speakerMuted: () => false,
      talkback: keyId => new SessionTalkback({
        defer: release => stack.defer(release),
        ended: () => false,
        reporter: detachedReporter(),
        sensorUUID: SENSOR_UUID,
        session: `viewer ${keyId} of WebRTC session ${SESSION_IDENTIFIER}`,
        sessionIdentifier: SESSION_IDENTIFIER,
        start: talker => start(keyId, talker),
      }),
      voice,
      werift: { RtpHeader, RtpPacket },
    })),
    sinks,
    stack,
    start,
    store,
  }
}

// A packet written, read at its octets' offsets in RFC 3550's fixed header, the octets that name the viewer's packet it carries, and that packet's duration
// in 48 kHz units, read from its frame count code.
interface Written {
  readonly duration: number
  readonly length: number
  readonly marker: boolean
  readonly name: string
  readonly payloadType: number
  readonly sequenceNumber: number
  readonly ssrc: number
  readonly timestamp: number
  readonly version: number
}

function written(packets: readonly NodeBuffer[]): Written[] {
  return packets.map(packet => ({
    duration: (packet[12] & 0x03) === 0
      ? 960
      : 1920,
    length: packet.length,
    marker: (packet[1] & 0x80) !== 0,
    name: `${packet[14].toString(16)}:${packet.readUInt16BE(15)}`,
    payloadType: packet[1] & 0x7F,
    sequenceNumber: packet.readUInt16BE(2),
    ssrc: packet.readUInt32BE(8),
    timestamp: packet.readUInt32BE(4),
    version: packet[0],
  }))
}

function names(packets: readonly NodeBuffer[]): string[] {
  return written(packets).map(({ name }) => name)
}

// The name a written packet gives the viewer's packet it carries: the low octet of the stream's SSRC in hex, then its index in that stream.
function nameOf(stream: Sender, index: number): string {
  return `${(stream.ssrc & 0xFF).toString(16)}:${index}`
}

// The names of a stream's packets from one time to another, a step apart.
function namesOf(stream: Sender, from: number, to: number): string[] {
  const step = PACKET_TIMES[stream.kind.place]

  return Array.from({ length: (to - from) / step + 1 }, (_, index) => nameOf(stream, from / step + index))
}

/* The milliseconds of the viewer's clock between each packet written and the end of the one written before it, each difference read modulo 2^32 as
 * signed: none where the packets meet, a gap where a moment was not written, and less than none where a moment was written twice.
 */
function gapsOf(packets: readonly NodeBuffer[]): number[] {
  const read = written(packets)

  return read.slice(1).map(({ timestamp }, index) => {
    const end = read[index].timestamp + read[index].duration

    return (((timestamp - end + TIMESTAMP_RANGE + 2 ** 31) % TIMESTAMP_RANGE) - 2 ** 31) / TICKS_PER_MILLISECOND
  })
}

// One packet a row's viewer sends: the time it arrives, which orders the packets handed to the reader, its time on the stream, its stream, and whether it
// says voice.
type Event = readonly [arrival: number, at: number, stream: Sender, voice: boolean]

// A stream's packets every step from one time to another, each saying voice or not, arriving as its time ends and late or early by the lateness given.
function every(stream: Sender, from: number, to: number, voice: boolean, lateness = 0): Event[] {
  const step = PACKET_TIMES[stream.kind.place]
  const events: Event[] = []

  for (let at = from; at <= to; at += step) {
    events.push([
      at + step + lateness,
      at,
      stream,
      voice,
    ])
  }

  return events
}

// The events of several streams merged in order of arrival, a stream listed first going first at a shared arrival.
function merged(...streams: Event[][]): Event[] {
  return streams.flat().sort((left, right) => left[0] - right[0])
}

// Hands the reader each event's packet in order.
function play(reader: ViewerVoice, events: readonly Event[]): void {
  for (const [, at, stream, voice] of events) {
    reader.take(send(stream, voice, { at }))
  }
}

// The keys each derivation made, by the SSRC they were derived for.
function derivedFor(ssrc: number): SFrameStreamKeys[] {
  const { calls, results } = vi.mocked(deriveStreamKeys).mock

  return results.filter((_, index) => calls[index][0].ssrc === ssrc).map(result => result.value as SFrameStreamKeys)
}

function zeroed(keys: SFrameStreamKeys): boolean {
  return [
    keys.secret,
    keys.encryptionKey,
    keys.authenticationKey,
    keys.salt,
  ].every(buffer => buffer.every(octet => octet === 0))
}

// The reader's closing line among the lines a row captured.
function closingLines(lines: readonly string[]): string[] {
  return lines.filter(line => /voice packets? and wrote/.test(line))
}

// The closing line for the counts a row reads.
function closingLine(counts: { opened: number, stale?: number, unkeyed?: number, unopened?: number, viewers: number, written: number }): string {
  const packets = counts.opened === 1
    ? 'voice packet'
    : 'voice packets'
  const [sinks, viewers] = counts.viewers === 1
    ? ['talkback sink', 'viewer']
    : ['talkback sinks', 'viewers']

  return `WebRTC session ${SESSION_IDENTIFIER} opened ${counts.opened} ${packets} and wrote ${counts.written} of them to the ${sinks} of the `
    + `${counts.viewers} ${viewers} it followed, dropping ${counts.unkeyed ?? 0} whose key was not held, ${counts.stale ?? 0} whose counter did not pass its `
    + `stream's last and ${counts.unopened ?? 0} that did not open.`
}

// Every line console.error is handed, each as one string.
function errorLines(): string[] {
  const lines: string[] = []

  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  })

  return lines
}

beforeEach(() => {
  vi.mocked(deriveStreamKeys).mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('viewerVoice', () => {
  describe('opening', () => {
    it('opens no packet of another payload type, one not behind the octet of a whole ciphertext, or one on an SSRC given to retransmission', () => {
      const { packets, reader, stack } = harness()
      const lines = captureDebug()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const retransmitted = sender(BETTER_VOICE, BETTER_SSRC)
      const other = send(dependable, true)
      const notWhole = send(dependable, true)

      other.header.payloadType = 111
      notWhole.payload[0] = 0x80
      reader.setRetransmissions(new Set([BETTER_SSRC]))
      reader.take(other)
      reader.take(notWhole)
      reader.take(send(retransmitted, true))
      stack.dispose()

      expect(deriveStreamKeys).not.toHaveBeenCalled()
      expect(packets()).toEqual([])
      expect(closingLines(lines)).toEqual([
        closingLine({ opened: 0, viewers: 0, written: 0 }),
      ])
    })

    it('drops a packet whose key is not held, holding nothing of it, and opens the next once its key is written', () => {
      const { packets, reader, stack, store } = harness()
      const lines = captureDebug()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC, { keyId: OTHER_KEY_ID, seed: OTHER_KEY_SEED })

      reader.take(send(dependable, true))
      store.update({
        receiveKeysToAdd: [
          {
            key: hubKey(OTHER_KEY_SEED),
            kid: OTHER_KEY_ID,
          },
        ],
        receiveKIDsToRemove: [],
      })
      reader.take(send(dependable, true))
      stack.dispose()

      expect(names(packets(OTHER_KEY_ID))).toEqual([
        nameOf(dependable, 1),
      ])
      expect(closingLines(lines)).toEqual([
        closingLine({
          opened: 1,
          unkeyed: 1,
          viewers: 1,
          written: 1,
        }),
      ])
    })

    it('drops a packet whose counter does not pass the last its stream opened, before any cryptography', () => {
      const { packets, reader, stack } = harness()
      const lines = captureDebug()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)

      reader.take(send(dependable, true, { counter: 5n }))
      reader.take(send(dependable, true, { counter: 5n }))
      reader.take(send(dependable, true, { counter: 3n }))
      reader.take(send(dependable, true, { counter: 6n }))
      stack.dispose()

      expect(names(packets())).toEqual([
        nameOf(dependable, 0),
        nameOf(dependable, 3),
      ])
      expect(deriveStreamKeys).toHaveBeenCalledOnce()
      expect(closingLines(lines)).toEqual([
        closingLine({
          opened: 2,
          stale: 2,
          viewers: 1,
          written: 2,
        }),
      ])
    })

    it('drops a packet whose tag does not hold, making no viewer for it and zeroing the keys derived for it', () => {
      const { packets, reader, stack } = harness({
        keys: [
          [KEY_ID, KEY_SEED],
          [OTHER_KEY_ID, OTHER_KEY_SEED],
        ],
      })
      const lines = captureDebug()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const other = sender(DEPENDABLE_VOICE, SECOND_DEPENDABLE_SSRC, { keyId: OTHER_KEY_ID, seed: OTHER_KEY_SEED })
      const spoil = (ciphertext: NodeBuffer): void => {
        ciphertext[ciphertext.length - 1] ^= 0x01
      }

      reader.take(send(dependable, true, { spoil }))
      reader.take(send(dependable, true))
      reader.take(send(other, true, { spoil }))
      stack.dispose()

      const [spoiled, kept] = derivedFor(DEPENDABLE_SSRC)

      expect(names(packets())).toEqual([
        nameOf(dependable, 1),
      ])
      expect(derivedFor(DEPENDABLE_SSRC)).toHaveLength(2)
      expect(zeroed(spoiled)).toBe(true)
      expect(kept).not.toBe(spoiled)
      expect(derivedFor(SECOND_DEPENDABLE_SSRC).map(zeroed)).toEqual([true])
      expect(closingLines(lines)).toEqual([
        closingLine({
          opened: 1,
          unopened: 2,
          viewers: 1,
          written: 1,
        }),
      ])
    })
  })

  describe('talk', () => {
    it('starts nothing for a viewer\'s packets that say no voice, starts its sink at the first that says voice, asked for once, and writes every later packet '
      + 'of its stream', () => {
      const { packets, reader, sinks, start } = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const better = sender(BETTER_VOICE, BETTER_SSRC)

      play(reader, merged(every(dependable, 0, 40, false), every(better, 0, 40, false)))

      expect(start).not.toHaveBeenCalled()
      expect(packets()).toEqual([])

      play(reader, merged(every(dependable, 60, 60, true), every(dependable, 80, 100, false)))

      expect(start).toHaveBeenCalledExactlyOnceWith(KEY_ID, expect.objectContaining({ sensorUUID: SENSOR_UUID }))
      expect(sinks.get(KEY_ID)?.sink.write).toHaveBeenCalledTimes(3)
      expect(names(packets())).toEqual(namesOf(dependable, 60, 100))
    })

    it('starts a sink of its own for a viewer under a second key ID, each sink written its own viewer\'s packets alone while both talk at once', () => {
      const { packets, reader, start } = harness({
        keys: [
          [KEY_ID, KEY_SEED],
          [OTHER_KEY_ID, OTHER_KEY_SEED],
        ],
      })
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const better = sender(BETTER_VOICE, BETTER_SSRC)
      const second = sender(DEPENDABLE_VOICE, SECOND_DEPENDABLE_SSRC, { keyId: OTHER_KEY_ID, seed: OTHER_KEY_SEED })

      play(reader, merged(every(dependable, 0, 200, true), every(second, 0, 200, true), every(better, 0, 200, true)))

      expect(start.mock.calls.map(([keyId]) => keyId)).toEqual([
        KEY_ID,
        OTHER_KEY_ID,
      ])
      expect(names(packets())).toEqual(namesOf(dependable, 0, 20).concat(namesOf(better, 40, 200)))
      expect(names(packets(OTHER_KEY_ID))).toEqual(namesOf(second, 0, 200))
    })

    it('declines a viewer whose talkback the delegate declines alone, opening and counting none of its later packets and zeroing its keys', () => {
      const { packets, reader, stack, start } = harness({
        declines: [KEY_ID],
        keys: [
          [KEY_ID, KEY_SEED],
          [OTHER_KEY_ID, OTHER_KEY_SEED],
        ],
      })
      const lines = captureDebug()
      const declined = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const second = sender(DEPENDABLE_VOICE, SECOND_DEPENDABLE_SSRC, { keyId: OTHER_KEY_ID, seed: OTHER_KEY_SEED })

      for (const stream of [
        declined,
        declined,
        declined,
        second,
        second,
      ]) {
        reader.take(send(stream, true))
      }

      // The declined viewer's keys are zeroed at the decline, before the disposal zeroes every viewer's.
      expect(derivedFor(DEPENDABLE_SSRC).map(zeroed)).toEqual([true])

      stack.dispose()

      expect(start.mock.calls.map(([keyId]) => keyId)).toEqual([
        KEY_ID,
        OTHER_KEY_ID,
      ])
      expect(packets()).toEqual([])
      expect(names(packets(OTHER_KEY_ID))).toEqual(namesOf(second, 0, 20))
      expect(lines.filter(line => line.includes(`opened a voice packet of payload type 119 on SSRC ${DEPENDABLE_SSRC} `))).toHaveLength(1)
      expect(closingLines(lines)).toEqual([
        closingLine({ opened: 3, viewers: 2, written: 2 }),
      ])
    })

    it('writes each header at its offsets: one SSRC, the payload type, the sequence rule, the timestamp stepping by media time across a change of stream '
      + 'and a fall back\'s unwritten span, a gap kept in both, and the marker', () => {
      const { packets, reader } = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC, { origin: 9600, sequenceNumber: 100 })
      const better = sender(BETTER_VOICE, BETTER_SSRC, { origin: 9600, sequenceNumber: 7000 })

      // The dependable stream starts the sink, the better stream marks 40 milliseconds and plays from there to 120, and the dependable stream falls back at
      // the packet whose end is the lag bound past it, then loses a packet and marks one of its own.
      reader.take(send(dependable, true))
      reader.take(send(dependable, true))
      reader.take(send(better, true))
      reader.take(send(dependable, true))
      reader.take(send(better, true))
      reader.take(send(better, true))

      for (let at = 60; at <= 260; at += 20) {
        reader.take(send(dependable, true, { at }))
      }

      reader.take(send(dependable, true, { at: 300, sequenceNumber: 115 }))
      reader.take(send(dependable, true, { marker: true }))

      // Each packet written: the viewer's packet it carries, and the sequence number, timestamp and marker its header is written.
      const expected = [
        {
          index: 0,
          marker: true,
          sequenceNumber: 100,
          stream: dependable,
          timestamp: 9600,
        },
        {
          index: 1,
          marker: false,
          sequenceNumber: 101,
          stream: dependable,
          timestamp: 10560,
        },
        {
          index: 1,
          marker: false,
          sequenceNumber: 102,
          stream: better,
          timestamp: 11520,
        },
        {
          index: 2,
          marker: false,
          sequenceNumber: 103,
          stream: better,
          timestamp: 13440,
        },
        {
          index: 13,
          marker: false,
          sequenceNumber: 104,
          stream: dependable,
          timestamp: 22080,
        },
        {
          index: 15,
          marker: false,
          sequenceNumber: 106,
          stream: dependable,
          timestamp: 24000,
        },
        {
          index: 16,
          marker: true,
          sequenceNumber: 107,
          stream: dependable,
          timestamp: 24960,
        },
      ]

      expect(packets().every(packet => packet.length === 12 + 5)).toBe(true)
      expect(written(packets()).map(({ marker, name, payloadType, sequenceNumber, ssrc, timestamp, version }) => ({
        marker,
        name,
        payloadType,
        sequenceNumber,
        ssrc,
        timestamp,
        version,
      }))).toEqual(expected.map(({ index, marker, sequenceNumber, stream, timestamp }) => ({
        marker,
        name: nameOf(stream, index),
        payloadType: AUDIO_PAYLOAD_TYPE,
        sequenceNumber,
        ssrc: DEPENDABLE_SSRC,
        timestamp,
        version: 0x80,
      })))
      expect(packets().map(packet => [
        ...packet.subarray(12),
      ])).toEqual(expected.map(({ index, stream }) => [
        ...opus(stream.kind, true, stream.ssrc & 0xFF, index),
      ]))
    })

    it('writes a viewer whose timestamps and sequence numbers wrap in order, throwing nothing, its header wrapping too, with a mark and a fall back each '
      + 'falling across the wrap', () => {
      const marking = harness()
      const origin = TIMESTAMP_RANGE - 30 * TICKS_PER_MILLISECOND
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC, { origin, sequenceNumber: 0xFFFD })
      const better = sender(BETTER_VOICE, BETTER_SSRC, { origin, sequenceNumber: 0xFFFE })

      // The better stream marks the moment 40 milliseconds in, past the wrap, and plays from there.
      play(marking.reader, merged(every(dependable, 0, 200, true), every(better, 0, 200, true)))

      expect(written(marking.packets()).map(({ name, sequenceNumber, timestamp }) => ({ name, sequenceNumber, timestamp }))).toEqual([
        {
          index: 0,
          sequenceNumber: 0xFFFD,
          stream: dependable,
          timestamp: origin,
        },
        {
          index: 1,
          sequenceNumber: 0xFFFE,
          stream: dependable,
          timestamp: TIMESTAMP_RANGE - 480,
        },
        {
          index: 1,
          sequenceNumber: 0xFFFF,
          stream: better,
          timestamp: 480,
        },
        {
          index: 2,
          sequenceNumber: 0,
          stream: better,
          timestamp: 2400,
        },
        {
          index: 3,
          sequenceNumber: 1,
          stream: better,
          timestamp: 4320,
        },
        {
          index: 4,
          sequenceNumber: 2,
          stream: better,
          timestamp: 6240,
        },
        {
          index: 5,
          sequenceNumber: 3,
          stream: better,
          timestamp: 8160,
        },
      ].map(({ index, sequenceNumber, stream, timestamp }) => ({
        name: nameOf(stream, index),
        sequenceNumber,
        timestamp,
      })))

      const falling = harness()
      const lateOrigin = TIMESTAMP_RANGE - 500 * TICKS_PER_MILLISECOND
      const lateDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC, { origin: lateOrigin })
      const lateBetter = sender(BETTER_VOICE, BETTER_SSRC, { origin: lateOrigin })

      // The better stream plays from its first packet, ahead of the dependable packets it covers, and stops 100 milliseconds before the wrap. The
      // dependable stream falls back after it.
      play(falling.reader, merged(every(lateDependable, 0, 700, true), every(lateBetter, 0, 360, true, -30)))

      expect(written(falling.packets()).map(({ name, timestamp }) => [name, timestamp])).toEqual([
        ...namesOf(lateBetter, 0, 360).map((name, index) => [name, (lateOrigin + index * 40 * TICKS_PER_MILLISECOND) % TIMESTAMP_RANGE]),
        ...namesOf(lateDependable, 540, 700).map((name, index) => [name, (lateOrigin + (540 + index * 20) * TICKS_PER_MILLISECOND) % TIMESTAMP_RANGE]),
      ])
      expect(gapsOf(falling.packets())).toEqual([
        ...Array.from<number>({ length: 9 }).fill(0),
        140,
        ...Array.from<number>({ length: 8 }).fill(0),
      ])
    })
  })

  describe('the stream that plays', () => {
    it('plays the dependable stream of a viewer whose better stream sends nothing from its first packet that says voice, every packet written', () => {
      const { packets, reader } = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)

      play(reader, merged(every(dependable, 0, 40, false), every(dependable, 60, 60, true), every(dependable, 80, 120, false), every(dependable, 140, 200, true)))

      expect(names(packets())).toEqual(namesOf(dependable, 60, 200))
      expect(gapsOf(packets()).every(gap => gap === 0)).toBe(true)
    })

    it.each([
      { arrives: 'before the dependable packets it covers', lateness: -30, takes: 120 },
      { arrives: 'just after the dependable packets it covers', lateness: 0, takes: 120 },
      { arrives: 'after one later dependable packet', lateness: 20, takes: 160 },
      { arrives: 'after two later dependable packets', lateness: 40, takes: 160 },
    ])('moves a start on the dependable stream to a better stream that keeps pace at its first packet at or past the mark, each moment written once, for a '
      + 'better packet that arrives $arrives', ({ lateness, takes }) => {
      const { packets, reader } = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const better = sender(BETTER_VOICE, BETTER_SSRC)

      play(reader, merged(every(dependable, 0, 400, true), every(better, 80, 400, true, lateness)))

      expect(names(packets())).toEqual(namesOf(dependable, 0, takes - 20).concat(namesOf(better, takes, 400)))
      expect(gapsOf(packets()).every(gap => gap === 0)).toBe(true)
    })

    it('writes no moment twice for a better stream stamped off the dependable stream\'s packets, a dependable packet that would run past the mark left '
      + 'unwritten', () => {
      // The better stream's packets start 5, 10 or 15 milliseconds off the dependable stream's: its mark falls inside the dependable packet from 120,
      // which runs past it by 15, 10 or 5, and the one span unwritten is the offset.
      for (const offset of [5, 10, 15]) {
        const { packets, reader } = harness()
        const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
        const better = sender(BETTER_VOICE, BETTER_SSRC)

        play(reader, merged(every(dependable, 0, 400, true), every(better, 80 + offset, 400 + offset, true)))

        expect(written(packets()).at(-1)?.duration).toBe(1920)
        expect(gapsOf(packets()).filter(gap => gap !== 0)).toEqual([offset])
      }
    })

    it('marks nothing for an unreadable better packet behind the dependable stream, the next readable packet marking as usual, each moment written '
      + 'once', () => {
      const { packets, reader } = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const better = sender(BETTER_VOICE, BETTER_SSRC)

      // The better stream's first packet, at 40 milliseconds, opens to a frame count code 3 with no count octet, which lasts no time, and arrives 80
      // behind the dependable stream's end. Its next packet arrives 20 behind and marks 160.
      play(reader, every(dependable, 0, 100, true))
      reader.take(send(better, true, {
        at: 40,
        plaintext: Buffer.from([0x4B]),
      }))
      play(reader, merged(every(dependable, 120, 400, true), every(better, 80, 400, true, 20)))

      expect(names(packets())).toEqual(namesOf(dependable, 0, 140).concat(namesOf(better, 160, 400)))
      expect(gapsOf(packets()).every(gap => gap === 0)).toBe(true)
    })

    it('marks nothing for a better packet exactly the keeping-pace bound behind the dependable stream, which plays on', () => {
      const { packets, reader } = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const better = sender(BETTER_VOICE, BETTER_SSRC)

      // The better stream's only packet ends at 40 milliseconds and arrives as the dependable stream's end reaches 160.
      play(reader, merged(every(dependable, 0, 200, true), every(better, 0, 0, true, 120)))

      expect(names(packets())).toEqual(namesOf(dependable, 0, 200))
    })

    it('holds nothing down at a stop for a better stream never read behind, which moves up at its first packet after the stop that keeps pace', () => {
      const { packets, reader } = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const better = sender(BETTER_VOICE, BETTER_SSRC)

      // The better stream's only packet arrives the keeping-pace bound behind, and both streams stop before the dependable stream reads it as behind,
      // resuming at 3,000 milliseconds. The better stream marks 3,040 with no stay-down wait.
      play(reader, merged(every(dependable, 0, 160, true), every(better, 0, 0, true, 120), every(dependable, 3000, 3200, true),
        every(better, 3000, 3200, true)))

      expect(names(packets())).toEqual([
        ...namesOf(dependable, 0, 160),
        ...namesOf(dependable, 3000, 3020),
        ...namesOf(better, 3040, 3200),
      ])
    })

    it('falls back for no single lost better packet, and for a better stream gone at the dependable packet that reaches the lag bound and at none before, '
      + 'that packet written and none between', () => {
      const lost = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const better = sender(BETTER_VOICE, BETTER_SSRC)

      // The better stream starts the sink, its packets arriving ahead of the dependable packets they cover, and loses its packet at 200 milliseconds.
      play(lost.reader, merged(every(dependable, 0, 600, true), every(better, 0, 160, true, -30), every(better, 240, 600, true, -30)))

      expect(names(lost.packets())).toEqual(namesOf(better, 0, 600).filter(name => name !== nameOf(better, 5)))

      const gone = harness()
      const goneDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const goneBetter = sender(BETTER_VOICE, BETTER_SSRC)

      // The better stream ends at 400 milliseconds, and the dependable packet ending at 560 is the first the lag bound reads it behind at.
      play(gone.reader, merged(every(goneDependable, 0, 700, true), every(goneBetter, 0, 360, true, -30)))

      expect(names(gone.packets())).toEqual(namesOf(goneBetter, 0, 360).concat(namesOf(goneDependable, 540, 700)))
      expect(gapsOf(gone.packets()).filter(gap => gap !== 0)).toEqual([140])
    })

    it('lets a better stream that returns after a fall back take the talk back in the middle of talk once it keeps pace and has run the stay-down bound '
      + 'past the hold, which its return after a drop-out moves on, and at no packet before, each moment written once', () => {
      const { packets, reader } = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const better = sender(BETTER_VOICE, BETTER_SSRC)

      // The better stream takes the talk at 40 milliseconds and stops at 400, the dependable stream falls back at 540 and is read ahead of the better stream
      // until the better stream returns at 800. The hold stands at 840 and the better stream marks 1,840.
      play(reader, merged(every(dependable, 0, 2000, true), every(better, 0, 360, true), every(better, 800, 2000, true)))

      expect(names(packets())).toEqual([
        ...namesOf(dependable, 0, 20),
        ...namesOf(better, 40, 360),
        ...namesOf(dependable, 540, 1820),
        ...namesOf(better, 1840, 2000),
      ])
      expect(gapsOf(packets()).filter(gap => gap !== 0)).toEqual([140])
    })

    it('makes no change of stream when both streams resume after a stop and the better packet comes within the lag bound, and plays the dependable stream '
      + 'when none does', () => {
      const returning = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const better = sender(BETTER_VOICE, BETTER_SSRC)

      play(returning.reader, merged(every(dependable, 0, 400, true), every(better, 0, 360, true), every(dependable, 3000, 3400, true),
        every(better, 3000, 3360, true)))

      expect(names(returning.packets())).toEqual([
        ...namesOf(dependable, 0, 20),
        ...namesOf(better, 40, 360),
        ...namesOf(better, 3000, 3360),
      ])

      const alone = harness()
      const aloneDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const aloneBetter = sender(BETTER_VOICE, BETTER_SSRC)

      play(alone.reader, merged(every(aloneDependable, 0, 400, true), every(aloneBetter, 0, 360, true), every(aloneDependable, 3000, 3400, true)))

      expect(names(alone.packets())).toEqual([
        ...namesOf(aloneDependable, 0, 20),
        ...namesOf(aloneBetter, 40, 360),
        ...namesOf(aloneDependable, 3140, 3400),
      ])
    })

    it('writes the same packets with the debug name off and every clock throwing, and changes nothing for a packet that says no voice in the middle of '
      + 'talk', () => {
      const lines = captureDebug()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const better = sender(BETTER_VOICE, BETTER_SSRC)
      // The packets of the row on a return after a fall back, from streams of their own for each run, some of each stream's in the middle of talk saying
      // no voice when the run is quiet.
      const events = (quiet: boolean): Event[] => {
        const runDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
        const runBetter = sender(BETTER_VOICE, BETTER_SSRC)

        return merged(every(runDependable, 0, 580, true), every(runDependable, 600, 700, !quiet), every(runDependable, 720, 2000, true),
          every(runBetter, 0, 360, true), every(runBetter, 800, 960, true), every(runBetter, 1000, 1200, !quiet), every(runBetter, 1240, 2000, true))
      }
      const header = (packets: readonly NodeBuffer[]): unknown[] => written(packets).map(({ marker, name, sequenceNumber, ssrc, timestamp }) => ({
        marker,
        name,
        sequenceNumber,
        ssrc,
        timestamp,
      }))
      const plain = harness()

      play(plain.reader, events(false))

      expect(lines.length).toBeGreaterThan(0)
      expect(names(plain.packets())).toEqual([
        ...namesOf(dependable, 0, 20),
        ...namesOf(better, 40, 360),
        ...namesOf(dependable, 540, 1820),
        ...namesOf(better, 1840, 2000),
      ])

      endDebugCapture(lines)

      for (const clock of [performance, Date]) {
        vi.spyOn(clock, 'now').mockImplementation(() => {
          throw new Error('The reader read a clock.')
        })
      }

      const unclocked = harness()

      play(unclocked.reader, events(true))

      expect(header(unclocked.packets())).toEqual(header(plain.packets()))
    })

    it('holds the better stream down after a fall back: one gone past the stay-down bound waits it from its return, one that comes and goes inside it '
      + 'never takes the talk back, and one lost packet counts nothing again', () => {
      const away = harness()
      const awayDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const awayBetter = sender(BETTER_VOICE, BETTER_SSRC)

      // The better stream is gone from 400 to 2,000 milliseconds: the hold stands at 2,040 as it returns and it marks 3,040.
      play(away.reader, merged(every(awayDependable, 0, 3200, true), every(awayBetter, 0, 360, true), every(awayBetter, 2000, 3200, true)))

      expect(names(away.packets())).toEqual([
        ...namesOf(awayDependable, 0, 20),
        ...namesOf(awayBetter, 40, 360),
        ...namesOf(awayDependable, 540, 3020),
        ...namesOf(awayBetter, 3040, 3200),
      ])

      // A better stream that stops and returns, each stretch shorter than the bound.
      const cutting = harness()
      const cuttingDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const cuttingBetter = sender(BETTER_VOICE, BETTER_SSRC)

      play(cutting.reader, merged(every(cuttingDependable, 0, 3200, true), every(cuttingBetter, 0, 360, true), every(cuttingBetter, 800, 1200, true),
        every(cuttingBetter, 1600, 2000, true), every(cuttingBetter, 2400, 2800, true)))

      expect(names(cutting.packets())).toEqual([
        ...namesOf(cuttingDependable, 0, 20),
        ...namesOf(cuttingBetter, 40, 360),
        ...namesOf(cuttingDependable, 540, 3200),
      ])

      // A better stream that sends unbroken from its return at 800 milliseconds but falls behind in arrival and catches up in a clump, each time inside the
      // bound, which is why each fall behind moves the hold on.
      const clumped = harness()
      const clumpedDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const clumpedBetter = sender(BETTER_VOICE, BETTER_SSRC)
      const clumps = every(clumpedBetter, 800, 3200, true).map(([arrival, at, stream, voice]): Event => {
        const clump = [1400, 2200].find(from => (at >= from) && (at < from + 200))
        const arrives = (clump === undefined)
          ? arrival
          : clump + 230

        return [arrives, at, stream, voice]
      })

      play(clumped.reader, merged(every(clumpedDependable, 0, 3200, true), every(clumpedBetter, 0, 360, true), clumps))

      expect(names(clumped.packets())).toEqual([
        ...namesOf(clumpedDependable, 0, 20),
        ...namesOf(clumpedBetter, 40, 360),
        ...namesOf(clumpedDependable, 540, 3200),
      ])

      // A better stream that returns at 800 milliseconds and loses its packet at 1,200, a gap short of the lag bound, which means the hold stays at 840 and it
      // marks 1,840.
      const lossy = harness()
      const lossyDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const lossyBetter = sender(BETTER_VOICE, BETTER_SSRC)

      play(lossy.reader, merged(every(lossyDependable, 0, 2600, true), every(lossyBetter, 0, 360, true), every(lossyBetter, 800, 1160, true),
        every(lossyBetter, 1240, 2600, true)))

      expect(names(lossy.packets())).toEqual([
        ...namesOf(lossyDependable, 0, 20),
        ...namesOf(lossyBetter, 40, 360),
        ...namesOf(lossyDependable, 540, 1820),
        ...namesOf(lossyBetter, 1840, 2600),
      ])
    })

    it('holds the better stream down at a mark dropped as at a fall back, leaving the lag bound less a packet unwritten once and waiting the stay-down bound '
      + 'at its return', () => {
      const { packets, reader } = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const better = sender(BETTER_VOICE, BETTER_SSRC)

      // The better stream's one packet marks 40 milliseconds and it sends nothing more until 200, just after the dependable packet that drops the mark, its
      // packets from then on arriving ahead of the dependable packets they cover.
      play(reader, merged(every(dependable, 0, 1400, true), every(better, 0, 0, true), every(better, 200, 1400, true, -30)))

      expect(names(packets())).toEqual([
        ...namesOf(dependable, 0, 20),
        ...namesOf(dependable, 180, 1180),
        ...namesOf(better, 1200, 1400),
      ])
      expect(gapsOf(packets()).filter(gap => gap !== 0)).toEqual([140])

      // The sequence numbers written run on by one across the span the dropped mark leaves unwritten, each step taken from the last packet opened.
      expect(written(packets()).map(({ sequenceNumber }) => sequenceNumber)).toEqual(Array.from({ length: packets().length }, (_, index) => 1000 + index))
    })

    it('counts the stay-down bound again from the better stream\'s return after a stop while it is held down, a stop of the lag bound counting it and one a '
      + 'better packet shorter counting nothing, and keeps a standing mark across a stop when the better packet comes within the lag bound, dropping it when '
      + 'none does', () => {
      const held = harness()
      const heldDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const heldBetter = sender(BETTER_VOICE, BETTER_SSRC)

      // The better stream is held down from 840 milliseconds when both streams stop at 1,240 and resume at 3,000: it marks 4,000.
      play(held.reader, merged(every(heldDependable, 0, 1200, true), every(heldBetter, 0, 360, true), every(heldBetter, 800, 1200, true),
        every(heldDependable, 3000, 4200, true), every(heldBetter, 3000, 4200, true)))

      expect(names(held.packets())).toEqual([
        ...namesOf(heldDependable, 0, 20),
        ...namesOf(heldBetter, 40, 360),
        ...namesOf(heldDependable, 540, 1200),
        ...namesOf(heldDependable, 3000, 3980),
        ...namesOf(heldBetter, 4000, 4200),
      ])

      // Both streams stop at 1,200 milliseconds and resume at 1,360, a stop of the lag bound. The hold moves on to 1,360 and the better stream marks 2,360.
      const edge = harness()
      const edgeDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const edgeBetter = sender(BETTER_VOICE, BETTER_SSRC)

      play(edge.reader, merged(every(edgeDependable, 0, 1180, true), every(edgeBetter, 0, 360, true), every(edgeBetter, 800, 1160, true),
        every(edgeDependable, 1360, 2600, true), every(edgeBetter, 1360, 2600, true)))

      expect(names(edge.packets())).toEqual([
        ...namesOf(edgeDependable, 0, 20),
        ...namesOf(edgeBetter, 40, 360),
        ...namesOf(edgeDependable, 540, 1180),
        ...namesOf(edgeDependable, 1360, 2340),
        ...namesOf(edgeBetter, 2360, 2600),
      ])

      // They resume at 1,320 instead, a stop one better packet short of the lag bound. The hold stays at 840 and the better stream marks 1,840.
      const short = harness()
      const shortDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const shortBetter = sender(BETTER_VOICE, BETTER_SSRC)

      play(short.reader, merged(every(shortDependable, 0, 1180, true), every(shortBetter, 0, 360, true), every(shortBetter, 800, 1160, true),
        every(shortDependable, 1320, 2600, true), every(shortBetter, 1320, 2600, true)))

      expect(names(short.packets())).toEqual([
        ...namesOf(shortDependable, 0, 20),
        ...namesOf(shortBetter, 40, 360),
        ...namesOf(shortDependable, 540, 1180),
        ...namesOf(shortDependable, 1320, 1820),
        ...namesOf(shortBetter, 1840, 2600),
      ])

      // The better stream's one packet marks 40 milliseconds and both streams stop before the dependable stream reaches it, resuming at 3,000.
      const kept = harness()
      const keptDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const keptBetter = sender(BETTER_VOICE, BETTER_SSRC)

      play(kept.reader, merged(every(keptDependable, 0, 20, true), every(keptBetter, 0, 0, true), every(keptDependable, 3000, 3200, true),
        every(keptBetter, 3000, 3200, true)))

      expect(names(kept.packets())).toEqual([
        ...namesOf(keptDependable, 0, 20),
        ...namesOf(keptBetter, 3000, 3200),
      ])

      const dropped = harness()
      const droppedDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const droppedBetter = sender(BETTER_VOICE, BETTER_SSRC)

      play(dropped.reader, merged(every(droppedDependable, 0, 20, true), every(droppedBetter, 0, 0, true), every(droppedDependable, 3000, 3300, true)))

      expect(names(dropped.packets())).toEqual([
        ...namesOf(droppedDependable, 0, 20),
        ...namesOf(droppedDependable, 3140, 3300),
      ])
    })

    it('takes a packet on a new SSRC of a kind its viewer holds in that stream\'s place, zeroing the old stream\'s keys, the replaced stream playing on and '
      + 'the sequence number written stepping by one', () => {
      const { packets, reader } = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const better = sender(BETTER_VOICE, BETTER_SSRC, { sequenceNumber: 5000 })
      const replacing = sender(BETTER_VOICE, SECOND_BETTER_SSRC, { sequenceNumber: 9000 })

      play(reader, merged(every(dependable, 0, 800, true), every(better, 0, 360, true), every(replacing, 400, 800, true)))

      expect(derivedFor(BETTER_SSRC).map(zeroed)).toEqual([true])
      expect(derivedFor(SECOND_BETTER_SSRC).map(zeroed)).toEqual([false])
      expect(names(packets())).toEqual([
        ...namesOf(dependable, 0, 20),
        ...namesOf(better, 40, 360),
        ...namesOf(replacing, 400, 800),
      ])
      expect(written(packets()).map(({ sequenceNumber }) => sequenceNumber)).toEqual(Array.from({ length: 22 }, (_, index) => 1000 + index))
    })

    it('reads a replaced stream\'s first packet against the end of the stream it replaces: a better stream that returns on a new SSRC after a stop while it '
      + 'is held down counts the stay-down bound again, and one that moves to a new SSRC where the old stream ended counts nothing', () => {
      const returning = harness()
      const returningDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const returningBetter = sender(BETTER_VOICE, BETTER_SSRC)
      const returningReplacing = sender(BETTER_VOICE, SECOND_BETTER_SSRC, { sequenceNumber: 9000 })

      // The better stream is held down from 840 milliseconds when both streams stop at 1,240 and resume at 3,000, the better stream on a new SSRC, whose
      // first packet comes 1,760 after the old stream's end: it marks 4,000.
      play(returning.reader, merged(every(returningDependable, 0, 1200, true), every(returningBetter, 0, 360, true), every(returningBetter, 800, 1200, true),
        every(returningDependable, 3000, 4200, true), every(returningReplacing, 3000, 4200, true)))

      expect(names(returning.packets())).toEqual([
        ...namesOf(returningDependable, 0, 20),
        ...namesOf(returningBetter, 40, 360),
        ...namesOf(returningDependable, 540, 1200),
        ...namesOf(returningDependable, 3000, 3980),
        ...namesOf(returningReplacing, 4000, 4200),
      ])

      // The better stream is held down from 840 milliseconds and moves to a new SSRC at 1,200, its first packet there starting where the old stream ended,
      // which means the hold stays at 840 and it marks 1,840.
      const seamless = harness()
      const seamlessDependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const seamlessBetter = sender(BETTER_VOICE, BETTER_SSRC)
      const seamlessReplacing = sender(BETTER_VOICE, SECOND_BETTER_SSRC, { sequenceNumber: 9000 })

      play(seamless.reader, merged(every(seamlessDependable, 0, 2600, true), every(seamlessBetter, 0, 360, true), every(seamlessBetter, 800, 1160, true),
        every(seamlessReplacing, 1200, 2600, true)))

      expect(names(seamless.packets())).toEqual([
        ...namesOf(seamlessDependable, 0, 20),
        ...namesOf(seamlessBetter, 40, 360),
        ...namesOf(seamlessDependable, 540, 1820),
        ...namesOf(seamlessReplacing, 1840, 2600),
      ])
    })

    it('never reads the better payload type under the dependable setting, and reads its move between dependable streams as a stream replaced', () => {
      const { packets, reader } = harness({ voice: 'dependable' })
      const first = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const second = sender(DEPENDABLE_VOICE, SECOND_DEPENDABLE_SSRC, { sequenceNumber: 3000 })
      const better = sender(BETTER_VOICE, BETTER_SSRC)

      play(reader, merged(every(first, 0, 100, true), every(better, 0, 400, true), every(second, 300, 340, true)))

      expect(derivedFor(BETTER_SSRC)).toEqual([])
      expect(names(packets())).toEqual(namesOf(first, 0, 100).concat(namesOf(second, 300, 340)))
      expect(written(packets()).map(({ sequenceNumber }) => sequenceNumber)).toEqual([
        1000,
        1001,
        1002,
        1003,
        1004,
        1005,
        1006,
        1007,
        1008,
      ])
    })
  })

  describe('keys', () => {
    it('ends the sink of a viewer whose key the store no longer holds once, logging its failed writes under its own words, zeroing its keys and dropping '
      + 'it, which means a later packet naming the key is dropped as not held', () => {
      const lines = errorLines()
      const debugLines = captureDebug()
      const { reader, sinks, stack, store } = harness({
        keys: [
          [KEY_ID, KEY_SEED],
          [OTHER_KEY_ID, OTHER_KEY_SEED],
        ],
      })
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const second = sender(DEPENDABLE_VOICE, SECOND_DEPENDABLE_SSRC, { keyId: OTHER_KEY_ID, seed: OTHER_KEY_SEED })

      reader.take(send(dependable, true))
      reader.take(send(second, true))

      const leaving = sinks.get(KEY_ID)
      const staying = sinks.get(OTHER_KEY_ID)

      leaving?.sink.write.mockImplementation(() => {
        throw new Error('The sink failed to write.')
      })
      reader.take(send(dependable, true))
      reader.take(send(dependable, true))
      reader.forget(store.update({
        receiveKeysToAdd: [],
        receiveKIDsToRemove: [
          { kid: KEY_ID },
        ],
      }))

      expect(leaving?.release).toHaveBeenCalledOnce()
      expect(staying?.release).not.toHaveBeenCalled()
      expect(derivedFor(DEPENDABLE_SSRC).map(zeroed)).toEqual([true])
      expect(lines).toEqual([
        expect.stringContaining('TalkbackSink failed to write a packet: Error: The sink failed to write.'),
        `TalkbackSink failed 1 more write before viewer ${KEY_ID} of WebRTC session ${SESSION_IDENTIFIER} ended.`,
      ])

      reader.take(send(dependable, true))
      reader.take(send(second, true))
      stack.dispose()

      expect(leaving?.release).toHaveBeenCalledOnce()
      expect(staying?.release).toHaveBeenCalledOnce()
      expect(leaving?.sink.write).toHaveBeenCalledTimes(3)
      expect(names(staying?.packets ?? [])).toEqual(namesOf(second, 0, 20))
      expect(closingLines(debugLines)).toEqual([
        closingLine({
          opened: 5,
          unkeyed: 1,
          viewers: 2,
          written: 5,
        }),
      ])
    })

    it('starts a new talker for a key written again in a later update than the one that removed it, the first talker\'s registrations released once, inside '
      + 'the removal', () => {
      const { reader, sinks, stack, start, store } = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)

      reader.take(send(dependable, true))

      const first = sinks.get(KEY_ID)

      reader.forget(store.update({
        receiveKeysToAdd: [],
        receiveKIDsToRemove: [
          { kid: KEY_ID },
        ],
      }))

      expect(first?.release).toHaveBeenCalledOnce()

      reader.forget(store.update({
        receiveKeysToAdd: [
          {
            key: hubKey(),
            kid: KEY_ID,
          },
        ],
        receiveKIDsToRemove: [],
      }))
      reader.take(send(dependable, true))

      const second = sinks.get(KEY_ID)
      const [[, firstTalker], [, secondTalker]] = start.mock.calls

      expect(start.mock.calls.map(([keyId]) => keyId)).toEqual([KEY_ID, KEY_ID])
      expect(secondTalker).not.toBe(firstTalker)
      expect(second).not.toBe(first)
      expect([first?.packets.length, second?.packets.length]).toEqual([1, 1])
      expect([first?.release.mock.calls.length, second?.release.mock.calls.length]).toEqual([1, 0])

      stack.dispose()

      expect([first?.release.mock.calls.length, second?.release.mock.calls.length]).toEqual([1, 1])
    })

    it('keeps a viewer whose key is replaced under its ID with its sink, zeroing what it derived and opening its next packet from a first count', () => {
      const { packets, reader, sinks, start, store } = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)

      reader.take(send(dependable, true))
      reader.take(send(dependable, true))
      reader.forget(store.update({
        receiveKeysToAdd: [
          {
            key: hubKey(0x5C),
            kid: KEY_ID,
          },
        ],
        receiveKIDsToRemove: [],
      }))
      dependable.key = hubKey(0x5C)
      reader.take(send(dependable, true, { counter: 0n }))

      const [replaced, written] = derivedFor(DEPENDABLE_SSRC)

      expect(zeroed(replaced)).toBe(true)
      expect(zeroed(written)).toBe(false)
      expect(start).toHaveBeenCalledOnce()
      expect(sinks.get(KEY_ID)?.release).not.toHaveBeenCalled()
      expect(names(packets())).toEqual(namesOf(dependable, 0, 40))
    })

    it('follows five viewers talking at once, each written to a sink of its own and none ending another\'s', () => {
      const viewers = [1n, 2n, 3n, 4n, 5n].map(offset => ({ keyId: KEY_ID + offset, seed: 0x40 + Number(offset) }))
      const { packets, reader, sinks, stack, start } = harness({
        keys: viewers.map(({ keyId, seed }) => [keyId, seed] as const),
      })
      const lines = captureDebug()
      const streams = viewers.map(({ keyId, seed }, index) => sender(DEPENDABLE_VOICE, 0x10000001 + index, { keyId, seed }))

      play(reader, merged(...streams.map(stream => every(stream, 0, 100, true))))

      expect(start.mock.calls.map(([keyId]) => keyId)).toEqual(viewers.map(({ keyId }) => keyId))
      expect(viewers.map(({ keyId }) => names(packets(keyId)))).toEqual(streams.map(stream => namesOf(stream, 0, 100)))
      expect(viewers.map(({ keyId }) => sinks.get(keyId)?.release.mock.calls.length)).toEqual([0, 0, 0, 0, 0])

      stack.dispose()

      expect(viewers.map(({ keyId }) => sinks.get(keyId)?.release.mock.calls.length)).toEqual([1, 1, 1, 1, 1])
      expect(closingLines(lines)).toEqual([
        closingLine({ opened: 30, viewers: 5, written: 30 }),
      ])
    })

    it('ends no sink at its disposal, zeroing every derived key and writing its closing line once, its written count leaving out a declined write', () => {
      const { reader, sinks } = harness({
        declines: [OTHER_KEY_ID],
        keys: [
          [KEY_ID, KEY_SEED],
          [OTHER_KEY_ID, OTHER_KEY_SEED],
        ],
      })
      const lines = captureDebug()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)

      reader.take(send(dependable, true))
      reader.take(send(dependable, true))
      reader.take(send(sender(BETTER_VOICE, BETTER_SSRC), false))
      reader.take(send(sender(DEPENDABLE_VOICE, SECOND_DEPENDABLE_SSRC, { keyId: OTHER_KEY_ID, seed: OTHER_KEY_SEED }), true))
      reader[Symbol.dispose]()

      expect(sinks.get(KEY_ID)?.release).not.toHaveBeenCalled()
      expect(vi.mocked(deriveStreamKeys).mock.results.map(result => zeroed(result.value as SFrameStreamKeys))).toEqual([true, true, true])
      expect(closingLines(lines)).toEqual([
        closingLine({ opened: 4, viewers: 2, written: 2 }),
      ])
    })

    it('writes the failed-writes line of each viewer it still holds at its disposal, for the writes that failed after the first it logged', () => {
      const lines = errorLines()
      const { reader, sinks } = harness()
      const dependable = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC)
      const firstFailure = expect.stringContaining('TalkbackSink failed to write a packet: Error: The sink failed to write.')

      reader.take(send(dependable, true))
      sinks.get(KEY_ID)?.sink.write.mockImplementation(() => {
        throw new Error('The sink failed to write.')
      })
      reader.take(send(dependable, true))
      reader.take(send(dependable, true))

      expect(lines).toEqual([firstFailure])

      reader[Symbol.dispose]()

      expect(lines).toEqual([
        firstFailure,
        `TalkbackSink failed 1 more write before viewer ${KEY_ID} of WebRTC session ${SESSION_IDENTIFIER} ended.`,
      ])
    })
  })

  describe('debug', () => {
    it('states each opened packet\'s fields, a sink\'s start, each change of stream with its reason, a mark dropped, a viewer leaving and the closing line, '
      + 'with no key\'s bytes, and makes none of them with the debug name off', () => {
      const lines = captureDebug()
      const opened = harness()
      const fields = sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC, { origin: 654321, sequenceNumber: 321 })

      opened.reader.take(send(fields, true, { marker: true }))
      opened.reader.take(send(fields, false))

      expect(lines).toEqual([
        `WebRTC session ${SESSION_IDENTIFIER} opened a voice packet of payload type 119 on SSRC ${DEPENDABLE_SSRC} under key ID ${KEY_ID}, sequence 321, `
        + 'timestamp 654321, marker true: 5 octets opening 4880, frames opening 80, saying voice.',
        `WebRTC session ${SESSION_IDENTIFIER} starts the talkback sink of viewer ${KEY_ID} on its dependable stream, SSRC ${DEPENDABLE_SSRC}.`,
        `WebRTC session ${SESSION_IDENTIFIER} opened a voice packet of payload type 119 on SSRC ${DEPENDABLE_SSRC} under key ID ${KEY_ID}, sequence 322, `
        + 'timestamp 655281, marker false: 5 octets opening 4800, frames opening 00, saying no voice.',
      ])

      // One viewer starts on its dependable stream, moves to its better stream and falls back, and a second starts, has its mark dropped and leaves.
      const scenario = (reader: ViewerVoice): Event[] => {
        const events = merged(every(sender(DEPENDABLE_VOICE, DEPENDABLE_SSRC), 0, 600, true), every(sender(BETTER_VOICE, BETTER_SSRC), 0, 200, true),
          every(sender(DEPENDABLE_VOICE, SECOND_DEPENDABLE_SSRC, { keyId: OTHER_KEY_ID, seed: OTHER_KEY_SEED }), 0, 400, true),
          every(sender(BETTER_VOICE, SECOND_BETTER_SSRC, { keyId: OTHER_KEY_ID, seed: OTHER_KEY_SEED }), 0, 0, true))

        play(reader, events)

        return events
      }
      const both = harness({
        keys: [
          [KEY_ID, KEY_SEED],
          [OTHER_KEY_ID, OTHER_KEY_SEED],
        ],
      })

      lines.length = 0

      const events = scenario(both.reader)
      // Every key's bytes as a line would state them in hex: the keys the hub wrote and those the reader derived, read before any is zeroed.
      const secrets = [
        hubKey(KEY_SEED),
        hubKey(OTHER_KEY_SEED),
        ...vi.mocked(deriveStreamKeys).mock.results.flatMap(({ value }) => {
          const { authenticationKey, encryptionKey, salt, secret } = value as SFrameStreamKeys

          return [
            authenticationKey,
            encryptionKey,
            salt,
            secret,
          ]
        }),
      ].map(key => key.toString('hex'))

      both.reader.forget(both.store.update({
        receiveKeysToAdd: [],
        receiveKIDsToRemove: [
          { kid: OTHER_KEY_ID },
        ],
      }))
      both.stack.dispose()

      expect(lines.filter(line => !line.includes('opened a voice packet'))).toEqual([
        `WebRTC session ${SESSION_IDENTIFIER} starts the talkback sink of viewer ${KEY_ID} on its dependable stream, SSRC ${DEPENDABLE_SSRC}.`,
        `WebRTC session ${SESSION_IDENTIFIER} starts the talkback sink of viewer ${OTHER_KEY_ID} on its dependable stream, SSRC ${SECOND_DEPENDABLE_SSRC}.`,
        `WebRTC session ${SESSION_IDENTIFIER} moves viewer ${KEY_ID} to its better stream, SSRC ${BETTER_SSRC}, the better stream keeping pace.`,
        `WebRTC session ${SESSION_IDENTIFIER} drops the mark of viewer ${OTHER_KEY_ID}, its better stream having fallen behind.`,
        `WebRTC session ${SESSION_IDENTIFIER} moves viewer ${KEY_ID} to its dependable stream, SSRC ${DEPENDABLE_SSRC}, the better stream having fallen `
        + 'behind.',
        `WebRTC session ${SESSION_IDENTIFIER} drops viewer ${OTHER_KEY_ID}, whose key the session no longer holds, and ends its talkback.`,
        closingLine({ opened: events.length, viewers: 2, written: both.packets().length + both.packets(OTHER_KEY_ID).length }),
      ])
      expect(both.packets(OTHER_KEY_ID)).not.toHaveLength(0)
      expect(lines.filter(line => secrets.some(secret => line.includes(secret)))).toEqual([])

      endDebugCapture(lines)

      const quiet = harness({
        keys: [
          [KEY_ID, KEY_SEED],
          [OTHER_KEY_ID, OTHER_KEY_SEED],
        ],
      })
      const before = lines.length
      const hex = vi.spyOn(Buffer.prototype, 'toString')
      const bigint = vi.spyOn(BigInt.prototype, 'toString')

      scenario(quiet.reader)
      quiet.reader.forget(quiet.store.update({
        receiveKeysToAdd: [],
        receiveKIDsToRemove: [
          { kid: OTHER_KEY_ID },
        ],
      }))
      quiet.stack.dispose()

      expect(hex.mock.calls.filter(([encoding]) => encoding === 'hex')).toEqual([])
      expect(bigint).not.toHaveBeenCalled()
      expect(lines).toHaveLength(before)
    })
  })
})
