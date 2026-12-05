import type { RtpPacket } from 'werift'

import type { CameraReporter } from '../../diagnostics/CameraReporter.js'
import type { SessionTalkback } from '../../session/SessionTalkback.js'
import type { Werift } from '../werift.js'
import type { SinkStream } from './SinkHeader.js'

import { counted } from '../../../util/counted.js'
import { ENGINE_DEBUG } from '../EngineSession.js'
import { readOpusVoice } from './opusVoice.js'
import { SinkHeader } from './SinkHeader.js'

/**
 * What a plain session's voice reader is made from: the audio tier's payload type, the session's reporter and identifier, the engine's reader of the
 * Speaker's mute, the view's one talkback, and the werift exports the packets it writes are built from.
 */
export interface PlainVoiceOptions {
  /**
   * The audio tier's payload type, which a voice packet arrives on and every packet written carries.
   */
  readonly payloadType: number
  /**
   * The reporter the session was made under, which the reader's debug events go through.
   */
  readonly reporter: CameraReporter
  /**
   * The session's identifier, which the debug events name.
   */
  readonly sessionIdentifier: string
  /**
   * Whether the camera's Speaker is muted, read as it stands at each voice packet. A muted Speaker has every packet dropped before it is read, and a sink
   * already started stays started, written nothing until the Speaker is unmuted.
   */
  readonly speakerMuted: () => boolean
  /**
   * The view's one talkback, which every packet written goes through and which starts the sink at its first.
   */
  readonly talkback: SessionTalkback
  /**
   * The werift exports the packets written are built from.
   */
  readonly werift: Pick<Werift, 'RtpHeader' | 'RtpPacket'>
}

// What the reader has done with what its viewer sent: the voice packets read and those the sink was handed.
interface PlainVoiceCounts {
  read: number
  written: number
}

/**
 * A plain session's reader of its viewer's voice, handed every RTP packet a transport of the session receives. A voice packet is one on the audio tier's
 * payload type, whatever its SSRC, and nothing of the answer's text is read: the reader follows the stream of the first such packet by its SSRC, and a
 * packet under another SSRC takes that stream's place. A packet is dropped before it is read once the view's talkback is closed, declined or ended, and
 * while the camera's Speaker is muted. Before the sink starts, a packet that says no voice starts nothing and is written nowhere; the first that says
 * voice starts the view's one talkback and is written, and every packet after it is written whatever it says. No timer runs and no packet is held.
 */
export class PlainVoice implements Disposable {
  private readonly header: SinkHeader
  private readonly payloadType: number
  private readonly reporter: CameraReporter
  private readonly sessionIdentifier: string
  private readonly speakerMuted: PlainVoiceOptions['speakerMuted']
  private readonly talkback: SessionTalkback
  private readonly counts: PlainVoiceCounts = {
    read: 0,
    written: 0,
  }

  // The stream the reader follows, made afresh from the first packet read on each new SSRC, and whether the sink has started.
  private stream?: SinkStream
  private started = false

  /**
   * Makes a plain session's voice reader, following no stream.
   * @param options - The reader's options.
   */
  constructor(options: PlainVoiceOptions) {
    this.header = new SinkHeader(options.payloadType, options.werift)
    this.payloadType = options.payloadType
    this.reporter = options.reporter
    this.sessionIdentifier = options.sessionIdentifier
    this.speakerMuted = options.speakerMuted
    this.talkback = options.talkback
  }

  /**
   * Reads one RTP packet a transport of the session received. A packet of another payload type is nothing, and a voice packet is dropped before it is read
   * once the view's talkback is closed, declined or ended, and while the camera's Speaker is muted: a dropped packet starts no sink and moves no stream's
   * sequence number. A packet read on a new SSRC takes the followed stream's place, its stream made with that packet's own sequence number as its last, and
   * each packet read moves its stream's sequence number on to its own.
   * @param packet - The packet, as werift parsed it.
   */
  take(packet: RtpPacket): void {
    const { header, payload } = packet

    if ((header.payloadType !== this.payloadType) || this.talkback.closed || this.speakerMuted()) {
      return
    }

    const { voice } = readOpusVoice(payload)

    this.counts.read++

    if (this.stream?.ssrc !== header.ssrc) {
      this.stream = { sequenceNumber: header.sequenceNumber, ssrc: header.ssrc }
    }

    const { stream } = this

    if (this.started || voice) {
      this.write(stream, packet)
    }

    stream.sequenceNumber = header.sequenceNumber
  }

  /**
   * Raises the talkback's failed-writes problem and states what the reader read. It ends no talkback, since the talkback's end, which releases what its
   * talker registered, stands on the session's stack above the reader and has run by then.
   */
  [Symbol.dispose](): void {
    this.talkback.logFailedWrites()

    this.reporter.debug(ENGINE_DEBUG, 'plain-voice-summary', () => {
      const { read, written } = this.counts

      return {
        read,
        sentence: `WebRTC session ${this.sessionIdentifier} read ${counted(read, 'voice packet')} and wrote ${written} of them to the talkback sink of its viewer.`,
        sessionIdentifier: this.sessionIdentifier,
        written,
      }
    })
  }

  /* Writes one read packet to the view's talkback under the sink's header, its payload the viewer's own Opus packet untouched. The first packet written is
   * the one that starts the sink, stated as a debug event made only while the engine's channel has a subscriber. A packet is counted written once the sink
   * was handed it.
   */
  private write(stream: SinkStream, packet: RtpPacket): void {
    if (!this.started) {
      this.started = true

      if (ENGINE_DEBUG.hasSubscribers) {
        this.reporter.debug(ENGINE_DEBUG, 'talkback-sink-started', () => ({
          form: 'plain',
          sentence: `WebRTC session ${this.sessionIdentifier} starts the talkback sink of its viewer on SSRC ${stream.ssrc}.`,
          sessionIdentifier: this.sessionIdentifier,
          ssrc: stream.ssrc,
        }))
      }
    }

    if (this.talkback.write(this.header.packet(stream, packet.header, packet.payload))) {
      this.counts.written++
    }
  }
}
