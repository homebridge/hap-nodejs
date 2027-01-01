import type { Buffer as NodeBuffer } from 'node:buffer'
import type { Mock } from 'node:test'

import type { KeepingSink } from '../../../../test-utils/talkbackSink.js'
import type { TalkbackSink, Talker } from '../../StreamingOptions.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { afterEach, describe, it, mock } from 'node:test'

import { RtpHeader, RtpPacket } from 'werift'

import { callArguments } from '../../../../test-utils/callArguments.js'
import { captureDebugEvents } from '../../../../test-utils/engineDebug.js'
import { detachedReporter } from '../../../../test-utils/reporterFixtures.js'
import { settle } from '../../../../test-utils/settle.js'
import { keepingSink } from '../../../../test-utils/talkbackSink.js'
import { DisposableStack } from '../../../util/disposableStack.js'
import { SessionTalkback } from '../../session/SessionTalkback.js'
import { PlainVoice } from './PlainVoice.js'

// The rows' session's identifier, the UUID of the sensor its talker talks on, and the words its talkback names that talker by, each made up.
const SESSION_IDENTIFIER = '2b3c4d5e-6f70-4812-9a3b-4c5d6e7f8091'
const SENSOR_UUID = '7c6b5a49-3827-4f16-8e5d-4c3b2a190807'
const TALKER = `the viewer of WebRTC session ${SESSION_IDENTIFIER}`

// The audio tier's payload type the rows' reader reads and writes, and another a page could send on.
const AUDIO_PAYLOAD_TYPE = 110
const OTHER_PAYLOAD_TYPE = 111

// The SSRCs the rows' page sends its voice on, made up.
const SSRC = 0x3D4E5F60
const OTHER_SSRC = 0x71829304

// The timestamp step of a packet of 20 milliseconds on Opus's 48 kHz clock, and the spans of an RTP sequence number and timestamp.
const PACKET_TICKS = 960
const SEQUENCE_RANGE = 0x10000
const TIMESTAMP_RANGE = 2 ** 32

/* The Opus packets the rows' page sends, each naming itself by its last octet: silence as libopus encodes it at fullband, a frame of the transform layer
 * alone whose silence flag is set whatever follows it, and a frame of 20 milliseconds of the speech layer whose voice flag is set or clear.
 */
function silence(name: number): number[] {
  return [0xF8, 0xFF, 0xFE, name]
}

function speech(voice: boolean, name: number): number[] {
  return [
    0x48,
    voice
      ? 0x80
      : 0x00,
    0x00,
    name,
  ]
}

// A stream the rows' page sends on: its SSRC, and the sequence number and timestamp of its next packet, which each packet sent steps on by one and by 960.
interface Page {
  readonly ssrc: number
  sequenceNumber: number
  timestamp: number
}

function page(ssrc = SSRC, sequenceNumber = 4000, timestamp = 96000): Page {
  return { sequenceNumber, ssrc, timestamp }
}

// What a row sets of a packet by hand: its sequence number, timestamp, marker and payload type, and the MID header extension a browser puts on its first.
interface SendOptions {
  readonly extension?: boolean
  readonly marker?: boolean
  readonly payloadType?: number
  readonly sequenceNumber?: number
  readonly timestamp?: number
}

// The stream's packet carrying an Opus packet, by default its next, as werift parses it. The stream steps on from it by one sequence number and 960.
function send(stream: Page, opus: readonly number[], options: SendOptions = {}): RtpPacket {
  const sequenceNumber = options.sequenceNumber ?? stream.sequenceNumber
  const timestamp = options.timestamp ?? stream.timestamp

  stream.sequenceNumber = (sequenceNumber + 1) % SEQUENCE_RANGE
  stream.timestamp = (timestamp + PACKET_TICKS) % TIMESTAMP_RANGE

  return new RtpPacket(new RtpHeader({
    ...(options.extension
      ? {
          extension: true,
          extensionProfile: 0xBEDE,
          extensions: [
            {
              id: 1,
              payload: Buffer.from('0'),
            },
          ],
        }
      : {}),
    marker: options.marker ?? false,
    payloadType: options.payloadType ?? AUDIO_PAYLOAD_TYPE,
    sequenceNumber,
    ssrc: stream.ssrc,
    timestamp,
  }), Buffer.from(opus))
}

// A plain session's reader over the view's one talkback on a stack of the row's own, which stands for the session's, and the sink its start answers, with
// the release that start registers on its talker. The reader stands on the stack below the talkback's end, which its sink's start registers, as it does on
// a session's.
interface Harness {
  readonly reader: PlainVoice
  readonly sink: KeepingSink
  readonly stack: DisposableStack
  readonly start: Mock<(talker: Talker) => TalkbackSink | undefined>
  readonly talkback: SessionTalkback
}

function harness(speakerMuted: () => boolean = () => false): Harness {
  const stack = new DisposableStack()
  const sink = keepingSink()
  const start = mock.fn((talker: Talker): TalkbackSink | undefined => sink.start(talker))
  const talkback = new SessionTalkback({
    defer: release => stack.defer(release),
    ended: () => false,
    reporter: detachedReporter(),
    sensorUUID: SENSOR_UUID,
    session: TALKER,
    sessionIdentifier: SESSION_IDENTIFIER,
    start: talker => start(talker),
  })

  return {
    reader: stack.use(new PlainVoice({
      payloadType: AUDIO_PAYLOAD_TYPE,
      reporter: detachedReporter(),
      sessionIdentifier: SESSION_IDENTIFIER,
      speakerMuted,
      talkback,
      werift: { RtpHeader, RtpPacket },
    })),
    sink,
    stack,
    start,
    talkback,
  }
}

// A packet written, read at its octets' offsets in RFC 3550's fixed header, with its payload in hex.
interface Written {
  readonly length: number
  readonly marker: boolean
  readonly opus: string
  readonly payloadType: number
  readonly sequenceNumber: number
  readonly ssrc: number
  readonly timestamp: number
  readonly version: number
}

function written(packets: readonly NodeBuffer[]): Written[] {
  return packets.map(packet => ({
    length: packet.length,
    marker: (packet[1] & 0x80) !== 0,
    opus: packet.toString('hex', 12),
    payloadType: packet[1] & 0x7F,
    sequenceNumber: packet.readUInt16BE(2),
    ssrc: packet.readUInt32BE(8),
    timestamp: packet.readUInt32BE(4),
    version: packet[0],
  }))
}

function hex(opus: readonly number[]): string {
  return Buffer.from(opus).toString('hex')
}

// Every line console.error is handed, each as one string.
function errorLines(): string[] {
  const lines: string[] = []

  mock.method(console, 'error', (...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  })

  return lines
}

// The plain reader's closing events among a row's captured debug events, each with the fields the rows read.
function summaries(events: readonly { kind: string }[]): unknown[] {
  return events.filter(({ kind }) => ['plain-voice-summary', 'voice-summary'].includes(kind))
}

afterEach(() => {
  mock.reset()
})

describe('plainVoice', () => {
  it('starts nothing for silence, a frame of the transform layer alone of one octet or a speech frame whose flag is clear, and starts the talker once at '
    + 'the first packet that says voice, writing it', () => {
    const { reader, sink, start } = harness()
    const stream = page()

    for (const opus of [
      [0xF8, 0xFF, 0xFE],
      [0xD8, 0xFF, 0xFE],
      [0xF8, 0x00],
      speech(false, 1),
    ]) {
      reader.take(send(stream, opus))
    }

    assert.equal(start.mock.callCount(), 0)
    assert.deepEqual(sink.packets, [])

    reader.take(send(stream, speech(true, 2)))
    reader.take(send(stream, speech(true, 3)))

    assert.deepEqual(callArguments(start).map(([{ sensorUUID }, ...rest]) => [sensorUUID, ...rest]), [
      [SENSOR_UUID],
    ])
    assert.deepEqual(written(sink.packets).map(({ opus }) => opus), [
      hex(speech(true, 2)),
      hex(speech(true, 3)),
    ])
  })

  it('writes each packet under the library\'s own header: the payload type, the first packet\'s SSRC, sequence number and timestamp with the marker and no '
    + 'extension, the page\'s marks, its losses, repeats and reorderings by its own numbers, and numbers that wrap', () => {
    const { reader, sink } = harness()
    const stream = page(SSRC, 4000, 96000)

    // The first packet carries a browser's MID extension and no marker. The page then marks one, loses 4003, repeats 4004 and sends 4006 before 4005.
    reader.take(send(stream, speech(true, 0), { extension: true }))
    reader.take(send(stream, silence(1)))
    reader.take(send(stream, silence(2), { marker: true }))
    reader.take(send(stream, silence(4), { sequenceNumber: 4004, timestamp: 96000 + 4 * PACKET_TICKS }))
    reader.take(send(stream, silence(4), { sequenceNumber: 4004, timestamp: 96000 + 4 * PACKET_TICKS }))
    reader.take(send(stream, silence(6), { sequenceNumber: 4006, timestamp: 96000 + 6 * PACKET_TICKS }))
    reader.take(send(stream, silence(5), { sequenceNumber: 4005, timestamp: 96000 + 5 * PACKET_TICKS }))

    // Each packet written: the name of the page's packet it carries, which is also its step from the first on the page's clock, its marker and its
    // sequence number.
    const expected: (readonly [name: number, marker: boolean, sequenceNumber: number])[] = [
      [0, true, 4000],
      [1, false, 4001],
      [2, true, 4002],
      [4, false, 4004],
      [4, false, 4004],
      [6, false, 4006],
      [5, false, 4005],
    ]

    assert.deepEqual(written(sink.packets), expected.map(([name, marker, sequenceNumber]) => {
      const opus = (name === 0)
        ? speech(true, 0)
        : silence(name)

      return {
        length: 12 + opus.length,
        marker,
        opus: hex(opus),
        payloadType: AUDIO_PAYLOAD_TYPE,
        sequenceNumber,
        ssrc: SSRC,
        timestamp: 96000 + name * PACKET_TICKS,
        version: 0x80,
      }
    }))

    const wrapping = harness()
    const late = page(OTHER_SSRC, 0xFFFE, TIMESTAMP_RANGE - PACKET_TICKS)

    for (let name = 0; name < 4; name++) {
      wrapping.reader.take(send(late, speech(true, name)))
    }

    assert.deepEqual(written(wrapping.sink.packets).map(({ sequenceNumber, timestamp }) => [sequenceNumber, timestamp]), [
      [0xFFFE, TIMESTAMP_RANGE - PACKET_TICKS],
      [0xFFFF, 0],
      [0, PACKET_TICKS],
      [1, 2 * PACKET_TICKS],
    ])
  })

  it('writes every packet after the sink starts whatever it says, silence among them, each in a buffer of its own', () => {
    const { reader, sink } = harness()
    const stream = page()
    const read = [
      send(stream, speech(true, 0)),
      send(stream, silence(1)),
      send(stream, speech(false, 2)),
      send(stream, silence(3)),
      send(stream, speech(true, 4)),
    ]

    for (const packet of read) {
      reader.take(packet)
    }

    const buffers = [
      ...sink.packets,
      ...read.map(({ payload }) => payload),
    ]
    const overlapping = buffers.some((buffer, index) => buffers.slice(index + 1).some(other => (other.buffer === buffer.buffer)
      && (other.byteOffset < buffer.byteOffset + buffer.length) && (buffer.byteOffset < other.byteOffset + other.length)))

    assert.deepEqual(written(sink.packets).map(({ opus }) => opus), read.map(({ payload }) => payload.toString('hex')))
    assert.equal(overlapping, false)
  })

  it('reads a packet of another payload type as nothing, before the sink starts and after, its summary counting none of them', () => {
    const events = captureDebugEvents()
    const { reader, sink, stack, start } = harness()
    const stream = page()

    reader.take(send(stream, speech(true, 0), { payloadType: OTHER_PAYLOAD_TYPE }))

    assert.equal(start.mock.callCount(), 0)

    reader.take(send(stream, speech(true, 1)))
    reader.take(send(stream, speech(true, 2), { payloadType: OTHER_PAYLOAD_TYPE }))
    reader.take(send(stream, speech(true, 3)))
    stack.dispose()

    const closings = summaries(events)

    assert.deepEqual(written(sink.packets).map(({ opus }) => opus), [
      hex(speech(true, 1)),
      hex(speech(true, 3)),
    ])
    assert.equal(closings.length, 1)
    assert.partialDeepStrictEqual(closings[0], { kind: 'plain-voice-summary', read: 2, written: 2 })
  })

  it('reads no packet while the camera\'s Speaker is muted, starting nothing before talk and writing nothing in it, the talker kept, and writes the next '
    + 'packet once unmuted stepping over those dropped', () => {
    const events = captureDebugEvents()
    let muted = true
    const { reader, sink, stack, start } = harness(() => muted)
    const stream = page()

    reader.take(send(stream, speech(true, 0)))

    assert.equal(start.mock.callCount(), 0)

    muted = false
    reader.take(send(stream, speech(true, 1)))
    muted = true
    reader.take(send(stream, speech(true, 2)))
    reader.take(send(stream, speech(true, 3)))

    assert.equal(start.mock.callCount(), 1)
    assert.equal(sink.packets.length, 1)
    assert.equal(sink.release.mock.callCount(), 0)

    muted = false
    reader.take(send(stream, speech(true, 4)))
    stack.dispose()

    const closings = summaries(events)

    assert.deepEqual(written(sink.packets).map(({ opus }) => opus), [
      hex(speech(true, 1)),
      hex(speech(true, 4)),
    ])
    assert.deepEqual(written(sink.packets).map(({ sequenceNumber }) => sequenceNumber), [4001, 4004])
    assert.equal(closings.length, 1)
    assert.partialDeepStrictEqual(closings[0], { kind: 'plain-voice-summary', read: 2, written: 2 })
  })

  it('follows a packet on a new SSRC in its stream\'s place, the first to say voice giving the sink its SSRC, and writes a new stream in talk under the '
    + 'sink\'s SSRC at the last number written plus one and then by its own steps, asking the talker once', () => {
    const before = harness()
    const silent = page(SSRC, 100)
    const talking = page(OTHER_SSRC, 7000)

    before.reader.take(send(silent, silence(0)))
    before.reader.take(send(talking, speech(true, 1)))
    before.reader.take(send(talking, speech(true, 2)))

    assert.deepEqual(written(before.sink.packets).map(({ sequenceNumber, ssrc }) => [ssrc, sequenceNumber]), [
      [OTHER_SSRC, 7000],
      [OTHER_SSRC, 7001],
    ])

    const { reader, sink, start } = harness()
    const first = page(SSRC, 100, 48000)
    const second = page(OTHER_SSRC, 7000, 2000000)

    reader.take(send(first, speech(true, 0)))
    reader.take(send(first, speech(true, 1)))
    reader.take(send(second, speech(true, 2)))
    reader.take(send(second, speech(true, 3)))
    reader.take(send(second, speech(true, 5), { sequenceNumber: 7003, timestamp: 2000000 + 3 * PACKET_TICKS }))

    assert.equal(start.mock.callCount(), 1)
    assert.deepEqual(written(sink.packets).map(({ sequenceNumber, ssrc, timestamp }) => [ssrc, sequenceNumber, timestamp]), [
      [SSRC, 100, 48000],
      [SSRC, 101, 48000 + PACKET_TICKS],
      [SSRC, 102, 2000000],
      [SSRC, 103, 2000000 + PACKET_TICKS],
      [SSRC, 105, 2000000 + 3 * PACKET_TICKS],
    ])
  })

  it('writes a new stream\'s first packet in talk though it says no voice, under the sink\'s SSRC at the last number written plus one, and the stream\'s '
    + 'next silence by its own step, asking the talker once and stating the sink\'s start once', () => {
    const events = captureDebugEvents()
    const { reader, sink, start } = harness()
    const first = page(SSRC, 100)
    const second = page(OTHER_SSRC, 7000, 2000000)

    // The new stream opens in silence after the sink has started, and the page then loses 7001.
    reader.take(send(first, speech(true, 0)))
    reader.take(send(first, speech(true, 1)))
    reader.take(send(second, silence(2)))
    reader.take(send(second, silence(4), { sequenceNumber: 7002, timestamp: 2000000 + 2 * PACKET_TICKS }))

    assert.equal(start.mock.callCount(), 1)
    assert.deepEqual(written(sink.packets).map(({ opus }) => opus), [
      hex(speech(true, 0)),
      hex(speech(true, 1)),
      hex(silence(2)),
      hex(silence(4)),
    ])
    assert.deepEqual(written(sink.packets).map(({ sequenceNumber, ssrc }) => [ssrc, sequenceNumber]), [
      [SSRC, 100],
      [SSRC, 101],
      [SSRC, 102],
      [SSRC, 104],
    ])
    assert.deepEqual(events.filter(({ kind }) => kind === 'talkback-sink-started').map(({ ssrc }) => ssrc), [SSRC])
  })

  it('declines the view\'s talker at an answer of nothing, a promise, a sink with no write and a throw, asking once, reading nothing after, and raising a '
    + 'problem for each but nothing', async () => {
    const lines = errorLines()
    const events = captureDebugEvents()
    const answers: (() => TalkbackSink | undefined)[] = [
      () => undefined,
      () => Promise.resolve(keepingSink().sink) as unknown as TalkbackSink,
      () => ({}) as unknown as TalkbackSink,
      () => {
        throw new Error('The plugin failed to start talkback.')
      },
    ]

    for (const answer of answers) {
      const { reader, stack, start, talkback } = harness()
      const stream = page()

      start.mock.mockImplementation(answer)
      reader.take(send(stream, speech(true, 0)))
      reader.take(send(stream, speech(true, 1)))
      reader.take(send(stream, silence(2)))
      stack.dispose()

      assert.equal(start.mock.callCount(), 1)
      assert.equal(talkback.closed, true)
    }

    await settle()

    const closings = summaries(events)
    const thrown = lines[2]

    assert.equal(closings.length, answers.length)
    assert.partialDeepStrictEqual(closings, answers.map(() => ({ kind: 'plain-voice-summary', read: 1, written: 0 })))
    assert.deepEqual(lines, [
      `MultiTierStreamingDelegate answered talkbackStarted with a promise rather than a sink, and talkback is declined for ${TALKER}.`,
      `MultiTierStreamingDelegate answered talkbackStarted with a sink that has no write function, and talkback is declined for ${TALKER}.`,
      thrown,
    ])
    assert.ok(thrown.includes('MultiTierStreamingDelegate failed to start talkback: Error: The plugin failed to start talkback.'))
  })

  it('raises a sink\'s first failed write at once and writes on, and states the rest in one closing line at the disposal in the talker\'s words', () => {
    const lines = errorLines()
    const firstFailure = 'TalkbackSink failed to write a packet: Error: The sink failed to write.'
    const once = harness()
    const stream = page()

    once.reader.take(send(stream, speech(true, 0)))
    once.sink.sink.write.mock.mockImplementationOnce(() => {
      throw new Error('The sink failed to write.')
    })
    once.reader.take(send(stream, speech(true, 1)))
    once.reader.take(send(stream, speech(true, 2)))
    once.stack.dispose()

    assert.equal(once.sink.sink.write.mock.callCount(), 3)
    assert.equal(lines.length, 1)
    assert.ok(lines[0].includes(firstFailure))

    const always = harness()
    const failing = page()

    always.reader.take(send(failing, speech(true, 0)))
    always.sink.sink.write.mock.mockImplementation(() => {
      throw new Error('The sink failed to write.')
    })
    always.reader.take(send(failing, speech(true, 1)))
    always.reader.take(send(failing, speech(true, 2)))
    always.reader.take(send(failing, speech(true, 3)))

    assert.equal(lines.length, 2)
    assert.ok(lines.every(line => line.includes(firstFailure)))

    always.stack.dispose()

    assert.deepEqual(lines.slice(2), [`TalkbackSink failed 2 more writes before ${TALKER} ended.`])
    assert.ok(lines.slice(0, 2).every(line => line.includes(firstFailure)))
  })

  it('ends no talkback at its disposal, its talker released by the stack\'s end alone, writing its summary once, one that read nothing among them, and '
    + 'states the sink\'s start with the plain form', () => {
    const events = captureDebugEvents()
    const alone = harness()
    const stream = page()

    alone.reader.take(send(stream, speech(true, 0)))
    alone.reader.take(send(stream, silence(1)))
    alone.reader[Symbol.dispose]()

    assert.equal(alone.sink.release.mock.callCount(), 0)
    assert.equal(alone.talkback.closed, false)

    const stacked = harness()

    stacked.reader.take(send(page(), speech(true, 0)))
    stacked.stack.dispose()

    assert.equal(stacked.sink.release.mock.callCount(), 1)

    const idle = harness()

    idle.stack.dispose()

    const started = events.filter(({ kind }) => kind === 'talkback-sink-started')
    const closings = summaries(events)

    assert.equal(idle.start.mock.callCount(), 0)
    assert.deepEqual(started, [
      {
        form: 'plain',
        kind: 'talkback-sink-started',
        sentence: `WebRTC session ${SESSION_IDENTIFIER} starts the talkback sink of its viewer on SSRC ${SSRC}.`,
        sessionIdentifier: SESSION_IDENTIFIER,
        ssrc: SSRC,
      },
      started[1],
    ])
    assert.partialDeepStrictEqual(started[1], { kind: 'talkback-sink-started', ssrc: SSRC })
    assert.deepEqual(closings, [
      {
        kind: 'plain-voice-summary',
        read: 2,
        sentence: `WebRTC session ${SESSION_IDENTIFIER} read 2 voice packets and wrote 2 of them to the talkback sink of its viewer.`,
        sessionIdentifier: SESSION_IDENTIFIER,
        written: 2,
      },
      closings[1],
      {
        kind: 'plain-voice-summary',
        read: 0,
        sentence: `WebRTC session ${SESSION_IDENTIFIER} read 0 voice packets and wrote 0 of them to the talkback sink of its viewer.`,
        sessionIdentifier: SESSION_IDENTIFIER,
        written: 0,
      },
    ])
    assert.partialDeepStrictEqual(closings[1], {
      kind: 'plain-voice-summary',
      read: 1,
      sentence: `WebRTC session ${SESSION_IDENTIFIER} read 1 voice packet and wrote 1 of them to the talkback sink of its viewer.`,
    })
  })
})
