import type { RTCDtlsTransport, RTCPeerConnection, RTCPeerConnectionConfig, RTCRtpTransceiver } from 'werift'

import type { VideoStreamTier } from '../capabilities/streamTiers.js'
import type { SFrameKeyData } from '../capabilities/webrtc.js'
import type { CameraReporter } from '../diagnostics/CameraReporter.js'
import type { StreamTierMedium } from '../StreamingOptions.js'
import type { Tier, TierContext, TierHold, TierTable } from '../TierTable.js'
import type {
  WebRTCAnswer,
  WebRTCOffer,
  WebRTCOfferRequest,
  WebRTCReceiveKeysUpdate,
  WebRTCReoffer,
  WebRTCReofferAnswer,
  WebRTCStreamEngine,
  WebRTCStreamingOptions,
} from '../WebRTCStreamManagement.js'
import type { EngineSessionForm, WeriftOutcome } from './EngineSession.js'
import type { ViewerVoiceSetting } from './voice/ViewerVoice.js'
import type { Werift } from './werift.js'

import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'

import { counted } from '../../util/counted.js'
import { inspectInline } from '../diagnostics/debugChannels.js'
import { FrameCutter } from '../rtp/FrameCutter.js'
import { SessionTalkback } from '../session/SessionTalkback.js'
import { settleWithin } from '../session/settleWithin.js'
import { CALL_TIMEOUT, CONNECT_TIMEOUT, ENGINE_DEBUG, ENGINE_PACKET_SIZE, EngineSession, EngineStream, settleWerift } from './EngineSession.js'
import { describeShape, dropMDNSCandidates, isMDNSCandidate, retransmissionSSRCs, writeTierRestrictions } from './sessionDescription.js'
import { deriveStreamKeys, SFRAME_AUDIO_SUITE, SFRAME_VIDEO_SUITE, SFrameSealer } from './sframe.js'
import { PlainVoice } from './voice/PlainVoice.js'
import { ReceiveKeys } from './voice/ReceiveKeys.js'
import { ViewerVoice, viewerVoiceSetting } from './voice/ViewerVoice.js'
import { loadWerift } from './werift.js'

// The offer's budget, from createOffer's entry over the werift load, the connection's build, werift's own offer, which makes the session's certificate,
// and the gather. HAP answers a pending write with a timeout after about nine seconds. The offer settles well inside that window.
const OFFER_TIMEOUT = 5 * 1000

// The most connections an offer builds while a sender's SSRC shares its low sixteen bits with another's, which a viewer reads as a stream's identifier.
// SSRCs drawn at random share them rarely. A second build is rare, and an offer still drawing shared bits at the bound fails rather than build on, since
// only a broken draw reaches it.
const SSRC_BUILDS = 8
const SSRC_LOW_BITS = 0xFFFF

// The channels a plain session's offer writes in its Opus rtpmap line, the form RFC 7587 7 gives every Opus line whatever the sound carries, which a
// browser's answer needs to keep its audio section. A sealed session's offer writes the audio tier's own channels, the form a hub plays.
const PLAIN_OPUS_CHANNELS = 2

// A session's key and its key ID: 32 random octets, and 48 random bits above 0x8000 in the low sixteen, the form of every key ID a hub plays.
const SESSION_KEY_LENGTH = 32
const KEY_ID_LOW_BITS = 0xFFFFn
const KEY_ID_MARK = 0x8000n

// The options every session's connection takes, whatever its sensor: one bundle, a certificate of the connection's own, a keyframe request routed only to
// the sender whose SSRC it names, and no STUN or TURN server, since the camera's side reaches outward to the relay's public address on its host
// candidates, of both families. No compatibility preset and no ICE nomination: toward an ICE-lite far end, as the relay is, werift nominates once.
const CONNECTION_OPTIONS: Readonly<RTCPeerConnectionConfig> = {
  bundlePolicy: 'max-bundle',
  certificateScope: 'standard',
  iceServers: [],
  iceUseDefaultStunServer: false,
  iceUseIpv6: true,
  keyFrameRequestRouting: 'standard',
}

// The DTLS records a transport keeps while its state is new, the far end's ClientHello among them, which arrives within a millisecond of ICE connecting
// and before werift has a DTLS server to hear it: at most this many and this many octets, a record past either dropped and counted. A DTLS record opens
// with an octet from 20 to 63, as RFC 7983 tells it apart from STUN and media.
const EARLY_RECORDS = 8
const EARLY_OCTETS = 16 * 1024
const DTLS_FIRST_OCTET = 20
const DTLS_LAST_OCTET = 63

// The RTCP packet type of transport layer feedback (RFC 4585 6.1), and the format within it of RFC 7728's pause and resume, which werift parses into no
// feedback of its own.
const TRANSPORT_FEEDBACK = 205
const PAUSE_RESUME_FORMAT = 9

/**
 * What the camera controller hands the engine: its reach into each sensor's tier table, its way to end a session of a sensor's WebRTC service, and the
 * camera's voice setting.
 */
export interface WebRTCEngineOptions {
  /**
   * Ends a session of a sensor's WebRTC service through that service's management, which aborts the session's signal and calls the engine's
   * {@link WebRTCEngine.endSession} back.
   */
  endSession: (sensorUUID: string, sessionIdentifier: string) => Promise<void>
  /**
   * Whether the camera's Speaker is muted, which the engine hands each session's reader of its viewers' voices, a sealed session's and a plain session's
   * alike, read as it stands at each voice packet. A muted Speaker has every viewer's packet dropped before it is read, and a sink a viewer started stays
   * started, written nothing until the Speaker is unmuted.
   */
  speakerMuted: () => boolean
  /**
   * The tier table of a video sensor, by its lowercase UUID, or `undefined` for a sensor without one.
   */
  tierTable: (sensorUUID: string) => TierTable | undefined
  /**
   * Which of a HomeKit viewer's voice streams each sealed session plays, as the camera's WebRTC streaming gives it, which the engine's constructor checks.
   * A plain session plays its viewer's one stream whatever the setting.
   */
  voice?: WebRTCStreamingOptions['voice']
}

// A transceiver of one medium, with the video tier whose stream it takes that medium from and the payload type it sends under.
interface TierTransceiver {
  readonly medium: StreamTierMedium
  readonly payloadType: number
  readonly tier: Tier
  readonly transceiver: RTCRtpTransceiver
}

// A stream's join of its tier, with the stream that joined.
interface StreamJoin {
  readonly hold: TierHold
  readonly stream: EngineStream
}

// A session's connection, built for its sensor's tiers, its transceivers in the offer's order and each layer's tier by its rid.
interface SessionBuild {
  readonly layers: ReadonlyMap<string, VideoStreamTier>
  readonly peerConnection: RTCPeerConnection
  readonly transceivers: readonly TierTransceiver[]
}

/* The configuration of one connection: the fixed options, the sensor's codecs, and the MID and RID header extensions. The extensions are one fresh array of
 * fresh objects passed for both kinds, since werift writes each extension's identifier into the objects it is handed. Every section carries the same
 * identifiers, as an offer a hub plays does. The Opus codec's channels follow the session's form, and nothing else of the configuration does.
 */
function configuration(werift: Werift, table: TierTable, form: EngineSessionForm): RTCPeerConnectionConfig {
  const { audioStreamTiers, videoStreamTiers } = table.streamTiers
  const { numberOfChannels, packetTime } = table.audioTier.advertised
  const extensions = [
    werift.useSdesMid(),
    werift.useSdesRTPStreamId(),
  ]

  return {
    ...CONNECTION_OPTIONS,
    codecs: {
      audio: [
        new werift.RTCRtpCodecParameters({
          channels: (form === 'plain')
            ? PLAIN_OPUS_CHANNELS
            : numberOfChannels,
          clockRate: 48000,
          mimeType: 'audio/opus',
          parameters: `minptime=${packetTime};useinbandfec=0`,
          payloadType: audioStreamTiers.payloadType,
        }),
      ],
      video: [
        new werift.RTCRtpCodecParameters({
          clockRate: 90000,
          mimeType: 'video/H265',
          payloadType: videoStreamTiers.payloadType,
          rtcpFeedback: [
            { type: 'nack' },
            { parameter: 'pli', type: 'nack' },
            { parameter: 'fir', type: 'ccm' },
          ],
        }),
      ],
    },
    headerExtensions: {
      audio: extensions,
      video: extensions,
    },
  }
}

// Whether every SSRC of a build differs from the others in its low sixteen bits.
function lowBitsDiffer(transceivers: readonly TierTransceiver[]): boolean {
  return new Set(transceivers.map(({ transceiver }) => transceiver.sender.ssrc & SSRC_LOW_BITS)).size === transceivers.length
}

/* Builds a session's connection: a send-only video transceiver for each offered tier, in the order the sensor's services advertise them, the tier's rid
 * its place from 1 and its one simulcast layer with no send encoding, which means werift writes the section's rid and simulcast lines and puts no stream
 * ID on a packet. A tier no viewer is offered has no transceiver. After the video transceivers comes an audio transceiver for the sound of the sensor's
 * sound tier, under the audio tier's payload type: two-way for a plain session whose viewer's voice it reads, since a browser sends only on a section its
 * answer takes to send, and an answer can take to send only a section its offer would receive on; and send-only for every other session, since a HomeKit
 * viewer sends its voice on streams no section names. While a sender's SSRC shares its low sixteen bits with another's, the connection is closed and the
 * transceivers built again on a fresh one, configured for the session's form and with its audio's direction as the first was. werift draws each SSRC as
 * it makes the sender and binds no socket before the gather: a connection discarded here opened nothing, and the engine never writes an SSRC itself.
 */
function build(werift: Werift, table: TierTable, form: EngineSessionForm, hearsViewer: boolean, sessionIdentifier: string, reporter: CameraReporter): SessionBuild {
  for (let built = 1; built <= SSRC_BUILDS; built++) {
    const peerConnection = new werift.RTCPeerConnection(configuration(werift, table, form))
    const layers = new Map<string, VideoStreamTier>()
    const transceivers: TierTransceiver[] = Array.from(table.offeredTiers.values(), (tier, index) => {
      const rid = String(index + 1)

      layers.set(rid, tier.encoding)

      return {
        medium: 'video',
        payloadType: tier.payloadType,
        tier,
        transceiver: peerConnection.addTransceiver('video', {
          direction: 'sendonly',
          simulcast: [
            { direction: 'send', rid },
          ],
        }),
      }
    })

    transceivers.push({
      medium: 'audio',
      payloadType: table.audioTier.payloadType,
      tier: table.soundTier,
      transceiver: peerConnection.addTransceiver('audio', {
        direction: hearsViewer
          ? 'sendrecv'
          : 'sendonly',
      }),
    })

    if (lowBitsDiffer(transceivers)) {
      return { layers, peerConnection, transceivers }
    }

    reporter.debug(ENGINE_DEBUG, 'ssrcs-drawn-again', () => ({
      build: built,
      sentence: `WebRTC session ${sessionIdentifier} drew SSRCs sharing their low sixteen bits on build ${built}.`,
      sessionIdentifier,
    }))
    void peerConnection.close().catch(() => reporter.debug(ENGINE_DEBUG, 'redrawn-close-failed', () => ({
      sentence: `WebRTC session ${sessionIdentifier} failed to close a connection it drew again.`,
      sessionIdentifier,
    })))
  }

  throw new Error(`WebRTC session ${sessionIdentifier} drew SSRCs sharing their low sixteen bits on ${SSRC_BUILDS} connections in a row, and its offer fails.`)
}

// One call of the engine on a session, which the sentences of a failed step name: its call, the budget it runs under, and the signal that cuts it, that
// budget composed with the session's signal.
interface SessionCall {
  readonly budget: number
  readonly cut: AbortSignal
  readonly name: string
  readonly session: EngineSession
}

function sessionCall(session: EngineSession, name: string, budget: number): SessionCall {
  return {
    budget,
    cut: AbortSignal.any([
      session.signal,
      AbortSignal.timeout(budget),
    ]),
    name,
    session,
  }
}

/* Awaits one step of a call on a session within the call's cut, and reads after it whether the session's end has begun. A step the session's end overtook,
 * one cut at the budget and one that failed each reject the call in a sentence of its own, a failure's error as its cause.
 */
async function callStep<T>(call: SessionCall, pending: Promise<T>, step: string): Promise<T> {
  return readStep(call, await settleWerift(pending, call.cut), step)
}

// Reads one settled step of a call on a session as callStep does, for a caller that reads the step's outcome itself first.
function readStep<T>(call: SessionCall, outcome: WeriftOutcome<T>, step: string): T {
  const { budget, name, session } = call
  const { sessionIdentifier } = session

  if (session.ending || session.signal.aborted) {
    throw new Error(`WebRTC session ${sessionIdentifier} ended during ${step}, and its ${name} fails.`)
  }

  if (!outcome) {
    throw new Error(`The ${name} of WebRTC session ${sessionIdentifier} was cut at ${step} by its budget of ${budget / 1000} seconds.`)
  }

  if ('error' in outcome) {
    throw new Error(`WebRTC session ${sessionIdentifier} failed at ${step}, and its ${name} fails.`, { cause: outcome.error })
  }

  return outcome.value
}

/* Wraps a subscriber the engine gives werift, which runs it inside werift's own pass over its subscribers, where a throw would stop the subscribers after
 * it: its throw is reported here as the library's failure on the session and never reaches werift.
 */
function guarded<Args extends unknown[]>(session: EngineSession, event: string, subscriber: (...args: Args) => void): (...args: Args) => void {
  return (...args) => {
    try {
      subscriber(...args)
    } catch (error) {
      engineFailed(session, `The WebRTC engine failed to handle ${event} for WebRTC session ${session.sessionIdentifier}`, error)
    }
  }
}

/* Whether a plain session's viewer takes a stream: the transceiver whose sender is the stream's reads a direction that sends, as werift's apply of an answer
 * leaves a section its far end receives. A section the answer refused or left out reads stopped, and one it answered inactive reads inactive.
 */
function takes(session: EngineSession, stream: EngineStream): boolean {
  const direction = session.peerConnection?.getTransceivers().find(({ sender }) => sender === stream.sender)?.currentDirection

  return (direction === 'sendonly') || (direction === 'sendrecv')
}

// Reports a failure of the engine's own on a session as the library's, through the reporter the session was made under, naming its sensor and the session.
function engineFailed({ reporter, sensorUUID, sessionIdentifier }: EngineSession, failure: string, error: unknown): void {
  reporter.failure('library-failure', failure, error, { sensorUUID, sessionIdentifier })
}

// What a route that ends a session with the engine's own view-failed problem tells of the view's end: its sentence, and the tier that refused the session
// where one did.
interface ViewEndReport {
  readonly sentence: string
  readonly tierId?: number
}

/**
 * The library's WebRTC engine, built on werift: one for a camera, serving the WebRTC service of every video sensor the camera has, its sessions keyed by
 * session identifier. A session's offer names a video section for each tier the sensor advertises and then its audio. A session is sealed or plain, read
 * once from the HAP connection that asked for it as the session is made: a session asked for on a connection that has completed Pair Verify is sealed, its
 * offer carrying a fresh SFrame key, and one asked for on a connection that has not, which only an accessory published in insecure mode lets through, is
 * plain, its offer carrying no key and writing its Opus line as `opus/48000/2`.
 *
 * The receive keys a hub writes for a sealed session are held in the session's one store, by key ID, and zeroed at their removal, their replacement, past
 * the store's bound and at the session's teardown. For a sensor whose delegate takes talkback, a sealed session's reader opens each viewer's voice under
 * those keys and writes it to a talkback sink of that viewer's own while the camera's Speaker is unmuted. A plain session holds no store, and each key handed
 * to it is zeroed at once. For a sensor whose delegate takes talkback, a plain session offers its audio section two-way, and its reader writes its viewer's
 * voice, from the first packet that says voice to the session's end, to one talkback sink for the view while the camera's Speaker is unmuted. Once its
 * connection connects, a sealed session joins every video tier it offered for its picture and the sensor's sound tier for its sound, which the tier table
 * holds back while the camera's Microphone is muted, and a plain session joins only those whose section its viewer's answer takes. A sealed session seals
 * each frame whole and a plain one cuts each into RTP packets of RFC 7798 and RFC 7587, and each sends through its stream's own sender, while each picture
 * stream's keyframe requests go to its own join's hold, whose demand answers that stream alone.
 *
 * Every session holds its resources on its one stack, released in the reverse of the order acquired at its teardown, which is {@link endSession} and
 * nothing beside it. Every method reads whether its session's end has begun after each of its awaits and registers nothing once it has, and every wait
 * on werift is raced against its budget and the session's signal with a handler kept on werift's promise.
 */
export class WebRTCEngine implements WebRTCStreamEngine {
  /**
   * Which of a HomeKit viewer's voice streams each sealed session plays, as the constructor checked it.
   */
  readonly voice: ViewerVoiceSetting
  private readonly endWebRTCSession: WebRTCEngineOptions['endSession']
  private readonly speakerMuted: WebRTCEngineOptions['speakerMuted']
  private readonly tierTable: WebRTCEngineOptions['tierTable']
  private readonly sessions = new Map<string, EngineSession>()

  /**
   * Takes the camera controller's reach into each sensor's tier table, its way to end a session, its reader of the Speaker's mute and the camera's voice
   * setting, which it checks.
   * @param options - The engine's options.
   * @throws TypeError for a voice setting that is neither value.
   */
  constructor(options: WebRTCEngineOptions) {
    this.endWebRTCSession = options.endSession
    this.speakerMuted = options.speakerMuted
    this.tierTable = options.tierTable
    this.voice = viewerVoiceSetting(options.voice)
  }

  /**
   * Starts werift's load ahead of a first offer, as the camera controller builds each sensor's WebRTC service. The load is the process's one, which every
   * offer then awaits, and its promise keeps its handler. A failed load leaves no rejection unhandled here.
   */
  preload(): void {
    void loadWerift()
  }

  /**
   * Creates the offer of a session the controller solicited, registering the session before its first wait, which is how a teardown during the offer finds it. The
   * offer settles within its budget and the request's signal, and a failed or cut offer rejects and leaves its session to {@link endSession}, which the
   * signaling class calls at every exit.
   * @param request - The session's offer request.
   * @returns The offer, every candidate in its text, and a sealed session's SFrame key, which the solicit's options never decide. A plain session's offer
   * carries no key.
   */
  async createOffer(request: WebRTCOfferRequest): Promise<WebRTCOffer> {
    const { connection, options, reporter, sensorUUID, sessionIdentifier, signal } = request
    const session = new EngineSession({
      connection,
      reporter,
      sensorUUID,
      sessionIdentifier,
      signal,
    })
    const call = sessionCall(session, 'offer', OFFER_TIMEOUT)

    this.sessions.set(sessionIdentifier, session)

    // The decoder reads a solicit with no options and one that does not ask for SFrame alike, which means a solicit that asks is the one the engine can tell.
    if (options.sframeEnabled) {
      reporter.debug(ENGINE_DEBUG, 'sframe-solicited', () => ({
        sentence: `WebRTC session ${sessionIdentifier} was solicited asking for SFrame.`,
        sessionIdentifier,
      }))
    }

    const table = this.tierTable(sensorUUID)

    if (!table) {
      throw new Error(`WebRTC session ${sessionIdentifier} streams from the video sensor "${sensorUUID}", which has no stream tiers, and its offer fails.`)
    }

    // Whether the session reads its viewer's voice from its audio section, read once for the offer: a plain session of a sensor whose delegate takes
    // talkback, which offers that section two-way and makes its reader here.
    const hearsPlainViewer = (session.form === 'plain') && (table.audioTier.context.delegate.talkbackStarted !== undefined)
    const werift = await callStep(call, loadWerift(), 'the werift load')
    const { layers, peerConnection, transceivers } = build(werift, table, session.form, hearsPlainViewer, sessionIdentifier, reporter)

    session.holdPeerConnection(peerConnection)

    // A sealed session's key, its store and its reader stand on the stack before its streams, and a plain session's reader, for a sensor whose delegate
    // takes talkback, stands in their place.
    const sframeConfiguration = (session.form === 'sealed')
      ? this.prepareSealing(session, table, werift)
      : undefined

    if (hearsPlainViewer) {
      this.hearPlainViewer(session, table, werift)
    }

    // Each stream of a sealed session is sealed under the session's key for its section's SSRC, and each of a plain session cuts its frames in a buffer of its
    // own as long as the engine's packets.
    session.streams = transceivers.map(({ medium, payloadType, tier, transceiver: { sender } }) => new EngineStream({
      ...(sframeConfiguration
        ? {
            sealer: session.use(new SFrameSealer(deriveStreamKeys({
              keyId: sframeConfiguration.kid,
              sessionKey: sframeConfiguration.key,
              ssrc: sender.ssrc,
              suite: medium === 'video'
                ? SFRAME_VIDEO_SUITE
                : SFRAME_AUDIO_SUITE,
            }))),
          }
        : {
            cutter: new FrameCutter(medium, Buffer.alloc(ENGINE_PACKET_SIZE)),
          }),
      medium,
      payloadType,
      route: guarded(session, 'a failed tier', () => this.endForFailedTier(session, tier)),
      sender,
      table,
      tier,
      werift,
    }))

    // The counts are stated as the session's joins have released, which the stack runs before this: no frame is sent after them.
    session.defer(() => reporter.debug(ENGINE_DEBUG, 'session-sent', () => {
      const sent = session.streams.map(({ counts }) => counts)
      const total = (count: keyof EngineStream['counts']): number => sent.reduce((sum, counts) => sum + counts[count], 0)
      const failedSends = total('failedSends')
      const frames = total('frames')
      const packets = total('packets')
      const handed = `handed werift ${counted(packets, 'packet')}, ${failedSends} of whose sends werift rejected.`

      return {
        failedSends,
        frames,
        packets,
        sentence: (session.form === 'sealed')
          ? `WebRTC session ${sessionIdentifier} sealed ${counted(frames, 'frame')} and ${handed}`
          : `WebRTC session ${sessionIdentifier} took ${counted(frames, 'frame')} to send plain and ${handed}`,
        sessionIdentifier,
      }
    }))

    const offer = await callStep(call, peerConnection.createOffer(), 'werift\'s offer')

    await callStep(call, peerConnection.setLocalDescription(offer), 'the gather')

    const sdp = peerConnection.localDescription?.sdp

    if (sdp === undefined) {
      throw new Error(`WebRTC session ${sessionIdentifier} has no local description after its gather, and its offer fails.`)
    }

    reporter.debug(ENGINE_DEBUG, 'offer-made', () => {
      const { audioSections, candidates, videoSections } = describeShape(sdp)
      const sections = `${videoSections} video and ${counted(audioSections, 'audio section')} with the candidates ${inspectInline(candidates)}`

      return {
        audioSections,
        candidates,
        form: session.form,
        sentence: (session.form === 'sealed')
          ? `WebRTC session ${sessionIdentifier} offers ${sections}.`
          : `WebRTC session ${sessionIdentifier} offers a plain view of ${sections}.`,
        sessionIdentifier,
        videoSections,
      }
    })

    const sdpOffer = writeTierRestrictions(sdp, layers)

    return sframeConfiguration
      ? { sdpOffer, additionalCandidates: [], sframeConfiguration }
      : { sdpOffer, additionalCandidates: [] }
  }

  /**
   * Accepts the controller's answer. Every candidate on an mDNS host is left out of the answer's text and its additional candidates before werift sees
   * either, the answer is applied and each candidate added within the call budget and the session's signal, and the session's connection is watched from
   * before the apply, which means a DTLS record that arrives early is kept, and a connection that fails, closes or never connects ends the session.
   * @param sessionIdentifier - The session's identifier.
   * @param answer - The controller's answer.
   */
  async acceptAnswer(sessionIdentifier: string, answer: WebRTCAnswer): Promise<void> {
    const session = this.sessions.get(sessionIdentifier)
    const peerConnection = session?.peerConnection

    if (!session || session.ending || !peerConnection) {
      throw new Error(`WebRTC session ${sessionIdentifier} has no offered connection, and its answer fails.`)
    }

    const call = sessionCall(session, 'answer', CALL_TIMEOUT)
    const { dropped, sdp } = dropMDNSCandidates(answer.sdpAnswer)
    const candidates = answer.additionalCandidates.filter(({ candidate }) => !isMDNSCandidate(candidate))

    session.reporter.debug(ENGINE_DEBUG, 'answer-taken', () => {
      const shape = describeShape(sdp)
      const leftOut = dropped + answer.additionalCandidates.length - candidates.length

      return {
        additionalCandidates: candidates.length,
        audioSections: shape.audioSections,
        candidates: shape.candidates,
        leftOut,
        sentence: `WebRTC session ${sessionIdentifier} takes an answer of ${shape.videoSections} video and ${counted(shape.audioSections, 'audio section')} with the `
          + `candidates ${inspectInline(shape.candidates)} and ${candidates.length} more, leaving out ${leftOut} on an mDNS host.`,
        sessionIdentifier,
        videoSections: shape.videoSections,
      }
    })

    this.watch(session, peerConnection)

    await callStep(call, peerConnection.setRemoteDescription({ sdp, type: 'answer' }), 'the answer\'s apply')
    session.voice?.setRetransmissions(retransmissionSSRCs(sdp))

    for (const candidate of candidates) {
      await callStep(call, peerConnection.addIceCandidate(candidate), 'a candidate\'s add')
    }

    session.armConnectBound(guarded(session, 'the connect bound', () => this.routeEnd(session, {
      sentence: `WebRTC session ${sessionIdentifier} did not connect within ${CONNECT_TIMEOUT / 1000} seconds of its accepted answer. The session ends.`,
    })))
  }

  /**
   * Answers the controller's renegotiation of an active session, all or nothing. Every candidate on an mDNS host is left out of the offer before werift
   * sees it, the offer is applied, and an answer made and applied within the call budget and the session's signal. A Reoffer that rejects leaves the
   * session as it was, its form and a sealed session's key untouched: werift's own recovery leaves an offer it refuses stable, and a failure after the
   * offer applied, or a cut before the answer's apply begins, rolls the offer back. A cut by the session's end rolls nothing back, since the teardown
   * closes the connection.
   * @param sessionIdentifier - The session's identifier.
   * @param offer - The controller's offer.
   * @returns The answer's text, every candidate in it, and no key, since a Reoffer changes neither the session's form nor a sealed session's key.
   */
  async reoffer(sessionIdentifier: string, offer: WebRTCReoffer): Promise<WebRTCReofferAnswer> {
    const session = this.sessions.get(sessionIdentifier)
    const peerConnection = session?.peerConnection

    if (!session || session.ending || !peerConnection) {
      throw new Error(`WebRTC session ${sessionIdentifier} has no offered connection, and its reoffer fails.`)
    }

    const call = sessionCall(session, 'reoffer', CALL_TIMEOUT)
    const { dropped, sdp } = dropMDNSCandidates(offer.sdpOffer)
    const listed = [...peerConnection.dtlsTransports]
    // Whether a failure owes the offer's rollback: from the moment its apply is asked, since a cut leaves that apply pending, until the answer applies.
    let owed = true

    session.reporter.debug(ENGINE_DEBUG, 'reoffer-taken', () => {
      const { audioSections, candidates, videoSections } = describeShape(sdp)

      return {
        audioSections,
        candidates,
        leftOut: dropped,
        sentence: `WebRTC session ${sessionIdentifier} takes a reoffer of ${videoSections} video and ${counted(audioSections, 'audio section')} with the candidates `
          + `${inspectInline(candidates)}, leaving out ${dropped} on an mDNS host.`,
        sessionIdentifier,
        videoSections,
      }
    })

    try {
      const applied = await settleWerift(peerConnection.setRemoteDescription({ sdp, type: 'offer' }), call.cut)

      owed = !(applied && ('error' in applied))
      readStep(call, applied, 'the reoffer\'s apply')

      const answer = await callStep(call, peerConnection.createAnswer(), 'werift\'s answer')

      // callStep read the budget and the signal as werift's answer settled, and no turn passes before the answer's apply begins. werift runs description
      // operations one at a time, which is why that apply, once begun, is awaited whole: a cut there would let the descriptions apply after the hub was told Error.
      readStep(call, await peerConnection.setLocalDescription(answer).then(value => ({ value }), (error: unknown) => ({ error })),
        'the reoffer answer\'s apply')
      owed = false
    } catch (error) {
      if (owed && !session.ending && !session.signal.aborted) {
        this.rollBack(session, peerConnection)
      }

      throw error
    }

    const sdpAnswer = peerConnection.localDescription?.sdp

    if (sdpAnswer === undefined) {
      throw new Error(`WebRTC session ${sessionIdentifier} has no local description after its reoffer, and its reoffer fails.`)
    }

    session.voice?.setRetransmissions(retransmissionSSRCs(sdp))

    for (const transport of peerConnection.dtlsTransports) {
      if (!listed.includes(transport)) {
        this.watchTransport(session, peerConnection, transport)
      }
    }

    return { sdpAnswer }
  }

  /**
   * Applies the controller's receive keys to the session's store in the call's own turn, its removals and then its additions, and resolves. The engine owns
   * each key from this call on and is its one holder: the store holds the very buffer it is handed by its key ID and zeroes it at its removal, at its
   * replacement, past the store's bound and at the session's teardown, and the session's reader zeroes what it derived from each key the store zeroed. A
   * removal that leaves a key ID unheld after the call, or a key's drop past the store's bound, ends its viewer's talkback inside the call, releasing what
   * its talker registered, while a key replaced under its ID, one removed and written again in the same call among them, leaves its viewer's talker as it
   * is, and a key written again in a later call starts a new talker. For a session the engine does not hold, one whose end has begun, one whose offer
   * has not built its store, and a plain session, which never holds one, each key handed is zeroed at once and nothing is held. The debug event counts
   * keys and never states a key's bytes, and goes through the reporter of the session the call finds, or the caller's where it finds none.
   * @param sessionIdentifier - The session's identifier.
   * @param update - The keys to add and the key IDs to remove.
   * @param reporter - The caller's reporter, for a call that finds no session.
   */
  async updateReceiveKeys(sessionIdentifier: string, update: WebRTCReceiveKeysUpdate, reporter: CameraReporter): Promise<void> {
    const session = this.sessions.get(sessionIdentifier)
    const store = session?.receiveKeys

    if (!session || session.ending || session.signal.aborted || !store) {
      for (const { key } of update.receiveKeysToAdd) {
        key.fill(0)
      }

      const { length } = update.receiveKeysToAdd
      const sessionReporter = session?.reporter ?? reporter

      sessionReporter.debug(ENGINE_DEBUG, 'keys-zeroed', () => ({
        keys: length,
        sentence: `WebRTC session ${sessionIdentifier} is handed ${counted(length, 'receive key')} while the engine holds no live store for it, and zeroes each.`,
        sessionIdentifier,
      }))
      return
    }

    const zeroed = store.update(update)

    session.voice?.forget(zeroed)

    session.reporter.debug(ENGINE_DEBUG, 'keys-added', () => {
      const added = update.receiveKeysToAdd.length
      const held = store.size

      return {
        added,
        held,
        sentence: `WebRTC session ${sessionIdentifier} adds ${counted(added, 'receive key')} and zeroes ${zeroed.length}, holding ${held}.`,
        sessionIdentifier,
        zeroed: zeroed.length,
      }
    })
  }

  /**
   * Tears a session down: the first call for an identifier takes the session out of the engine and disposes its stack, in any state, while another call
   * on the session is in flight too, and settles within the call budget. A later call, and one for an identifier the engine never held, finds no session
   * and resolves, its debug event going through the caller's reporter.
   * @param sessionIdentifier - The session's identifier.
   * @param reporter - The caller's reporter, for a call that finds no session.
   */
  async endSession(sessionIdentifier: string, reporter: CameraReporter): Promise<void> {
    const session = this.sessions.get(sessionIdentifier)

    if (!session) {
      reporter.debug(ENGINE_DEBUG, 'end-unheld', () => ({
        sentence: `WebRTC session ${sessionIdentifier} has ended already or was never held.`,
        sessionIdentifier,
      }))
      return
    }

    this.sessions.delete(sessionIdentifier)
    await session.end()
  }

  /* Prepares a sealed session's sealing on its stack, after its connection and before its streams: the session's key, then the store of the keys a hub
   * writes, which stands above the connection and the session's own key, which is why the teardown zeroes every key it holds before it zeroes the session's
   * own key and closes the connection, and then the reader of its viewers' voices. Answers the key and key ID its offer returns.
   */
  private prepareSealing(session: EngineSession, table: TierTable, werift: Werift): SFrameKeyData {
    const { key, keyId } = this.makeKey(session)
    const receiveKeys = session.receiveKeys = session.use(new ReceiveKeys())

    this.hearViewer(session, receiveKeys, table, werift)

    return { key, kid: keyId }
  }

  /* Makes the reader of its viewers' voices for a sealed session of a sensor whose delegate takes talkback, on the stack above the store it reads, with the
   * way it makes each viewer's talkback, whose talker carries the sensor's UUID, and the engine's reader of the Speaker's mute. The reader keeps no copy of
   * the camera's value. A talkback's end, which releases what its talker registered, is registered as its sink starts: it stands above the reader, whose
   * disposal raises the failed-writes problem of each viewer it still holds once every talker's registrations have been released. A talkback names its
   * viewer by the key ID, as the opened-packet event writes it, and its session: its reports tell viewers apart and stay true when a viewer leaves
   * before its session ends. A session of a sensor whose delegate has no talkbackStarted gets none of them, and no transport of its session is
   * subscribed for RTP.
   */
  private hearViewer(session: EngineSession, keys: ReceiveKeys, table: TierTable, werift: Werift): void {
    const { context, payloadType } = table.audioTier

    if (!context.delegate.talkbackStarted) {
      return
    }

    const { sessionIdentifier } = session

    session.voice = session.use(new ViewerVoice({
      keys,
      payloadType,
      reporter: session.reporter,
      sessionIdentifier,
      speakerMuted: this.speakerMuted,
      talkback: keyId => this.talkbackOf(session, context, `viewer ${keyId} of WebRTC session ${sessionIdentifier}`),
      voice: this.voice,
      werift,
    }))
  }

  /* Makes the reader of a plain session's viewer's voice, for a sensor whose delegate takes talkback, on the stack where a sealed session's sealing stands,
   * with the view's one talkback, whose talker carries the sensor's UUID and is named by its session, and the engine's reader of the Speaker's mute. The
   * talkback's end is registered as its sink starts, above the reader, whose disposal raises its failed-writes problem once the talker's registrations have
   * been released.
   */
  private hearPlainViewer(session: EngineSession, table: TierTable, werift: Werift): void {
    const { context, payloadType } = table.audioTier
    const { sessionIdentifier } = session

    session.plainVoice = session.use(new PlainVoice({
      payloadType,
      reporter: session.reporter,
      sessionIdentifier,
      speakerMuted: this.speakerMuted,
      talkback: this.talkbackOf(session, context, `the viewer of WebRTC session ${sessionIdentifier}`),
      werift,
    }))
  }

  /* Makes one talker's talkback on a session, named in its problems by the words given: its talker carries the sensor's UUID, its start is the delegate's
   * talkbackStarted, its end goes onto the session's stack as its sink starts, and it reads the session's exit as begun once the session is ending or its
   * signal has aborted.
   */
  private talkbackOf(session: EngineSession, context: TierContext, words: string): SessionTalkback {
    const { delegate, sensorUUID } = context

    return new SessionTalkback({
      defer: release => session.defer(release),
      ended: () => session.ending || session.signal.aborted,
      reporter: session.reporter,
      sensorUUID,
      session: words,
      sessionIdentifier: session.sessionIdentifier,
      start: talker => delegate.talkbackStarted?.(talker),
    })
  }

  // Makes a session's key and key ID, the key zeroed at the session's teardown, a sealer it keys standing above it on the stack and zeroed before it.
  private makeKey(session: EngineSession): { key: Buffer, keyId: bigint } {
    const key = randomBytes(SESSION_KEY_LENGTH)
    const keyId = (randomBytes(8).readBigUInt64BE() & ~KEY_ID_LOW_BITS) | KEY_ID_MARK

    session.defer(() => key.fill(0))

    return { key, keyId }
  }

  /* Watches a session's connection from before its answer's apply: each DTLS transport's early records, its state, its RTCP packets and, for a session
   * that reads a viewer's voice, the RTP packets it receives, and the connection's state, whose first report of connected joins the session's tiers, on
   * the connection the offer kept and never on one the SSRC rule discarded. Each subscription is registered on the session's stack as it is made: the
   * teardown takes it off before the connection closes, and the closed state the engine's own close sets is never read as the far end's.
   */
  private watch(session: EngineSession, peerConnection: RTCPeerConnection): void {
    const { sessionIdentifier } = session
    const connectionState = peerConnection.connectionStateChange.subscribe(guarded(session, 'a connection state', (state) => {
      if (state === 'connected') {
        if (session.reportConnected() && !session.ending) {
          this.join(session)
        }
      } else if (state === 'failed') {
        this.routeEnd(session, { sentence: `WebRTC session ${sessionIdentifier} lost its connection. The session ends.` })
      }
    }))

    session.defer(() => connectionState.unSubscribe())

    for (const transport of peerConnection.dtlsTransports) {
      this.watchTransport(session, peerConnection, transport)
    }
  }

  // Watches one DTLS transport of a session's connection: its early records, its state, whose failed ends the session with the view-failed problem and
  // whose closed ends a sealed session with it and a plain session with none, its RTCP packets, whose pause and resume feedback is written as one debug
  // event a session, and, for a session that reads a viewer's voice, the RTP packets it receives, each handed to the reader.
  private watchTransport(session: EngineSession, peerConnection: RTCPeerConnection, transport: RTCDtlsTransport): void {
    this.keepEarlyRecords(session, transport)

    // A transport the connection no longer lists is read as nothing, as werift's own reading does, since werift stops its transceivers before it marks a
    // transport closed. A far end's close_notify closes a transport and leaves the connection's state as it was, and it stops every send: for a plain view
    // it is its viewer's own close, an ordinary end, and for a sealed view it is a failure.
    const transportState = transport.onStateChange.subscribe(guarded(session, 'a DTLS transport state', (state) => {
      if (((state !== 'closed') && (state !== 'failed')) || !peerConnection.dtlsTransports.includes(transport)) {
        return
      }

      if ((state === 'closed') && (session.form === 'plain')) {
        this.endForViewerClose(session)

        return
      }

      this.routeEnd(session, { sentence: `WebRTC session ${session.sessionIdentifier} had its DTLS transport ${state}. The session ends.` })
    }))

    session.defer(() => transportState.unSubscribe())

    // A viewer sends RFC 7728's pause and resume feedback about its own voice stream, which asks nothing of the camera: the first is a debug event and
    // every RTCP packet is left to werift as it stands.
    const feedback = transport.onRtcp.subscribe(guarded(session, 'an RTCP packet', (rtcp) => {
      if ((rtcp.type === TRANSPORT_FEEDBACK) && (rtcp.header.count === PAUSE_RESUME_FORMAT) && session.reportPause()) {
        session.reporter.debug(ENGINE_DEBUG, 'pause-feedback', () => ({
          sentence: `WebRTC session ${session.sessionIdentifier} was sent pause and resume feedback by its viewer, which changes nothing it sends.`,
          sessionIdentifier: session.sessionIdentifier,
        }))
      }
    }))

    session.defer(() => feedback.unSubscribe())

    const reader = session.voice ?? session.plainVoice

    if (reader) {
      const packets = transport.onRtp.subscribe(guarded(session, 'a viewer\'s RTP packet', (packet) => {
        reader.take(packet)
      }))

      session.defer(() => packets.unSubscribe())
    }
  }

  /* Keeps the DTLS records that reach a transport while its state is new, within EARLY_RECORDS and EARLY_OCTETS, and hands them back through the ICE
   * connection's data event on the turn after the transport reports connecting, once werift has built its DTLS server over that event. The keep's
   * subscriber comes off at the replay, or as the transport leaves new with nothing kept, and the teardown takes it off and cancels a replay still
   * pending.
   */
  private keepEarlyRecords(session: EngineSession, transport: RTCDtlsTransport): void {
    const { connection } = transport.iceTransport
    const kept: Buffer[] = []
    let octets = 0
    let dropped = 0
    let leftNew = false
    let replay: ReturnType<typeof setImmediate> | undefined

    const records = connection.onData.subscribe(guarded(session, 'an early DTLS record', (record) => {
      if ((transport.state !== 'new') || (record[0] < DTLS_FIRST_OCTET) || (record[0] > DTLS_LAST_OCTET)) {
        return
      }

      if ((kept.length === EARLY_RECORDS) || (octets + record.length > EARLY_OCTETS)) {
        dropped++
        return
      }

      kept.push(record)
      octets += record.length
    }))

    const states = transport.onStateChange.subscribe(guarded(session, 'a DTLS transport state', (state) => {
      if (leftNew || (state === 'new')) {
        return
      }

      leftNew = true

      if ((state !== 'connecting') || (kept.length === 0)) {
        records.unSubscribe()
        kept.length = 0
        return
      }

      replay = setImmediate(guarded(session, 'the early DTLS records', () => {
        replay = undefined
        records.unSubscribe()
        session.reporter.debug(ENGINE_DEBUG, 'early-records-replayed', () => ({
          dropped,
          replayed: kept.length,
          sentence: `WebRTC session ${session.sessionIdentifier} replays ${counted(kept.length, 'early DTLS record')}, ${dropped} dropped.`,
          sessionIdentifier: session.sessionIdentifier,
        }))

        for (const record of kept.splice(0)) {
          connection.onData.execute(record)
        }
      }))
    }))

    session.defer(() => {
      clearImmediate(replay)
      records.unSubscribe()
      states.unSubscribe()
      kept.length = 0
    })
  }

  /* Joins a session's streams at its connection's first report of connected, in one synchronous pass, each video tier's picture and then the sound tier's
   * sound, which is why the sound's stream joins the live releases in the turn the pictures open. A sealed session joins every stream it offered, whatever
   * its answer took. A plain session joins only the streams whose section its viewer's answer takes, read from each stream's transceiver as that answer's
   * apply left it: werift drops every send on a section that does not send, and the demand of a tier whose section was refused is never raised. A plain
   * session whose viewer takes none of its video sections joins nothing and ends with one view-failed problem. Each stream joins its tier as the frame
   * consumer of its own medium and the join's holder. A picture stream opens from the latest keyframe its tier's pacer has released, handed across the
   * pacer's turns as the live edge reaches each picture, as a session's at home is, and starts at the stream's next keyframe where its tier's buffer keeps
   * no such keyframe; the sound stream joins the live releases. A join that raises a demand runs plugin code, the delegate's tierDemandStarted, which can
   * end the session. The pass reads the session's ending after each join, joins nothing once that end has begun and releases at once a join made after
   * it began. Each kept join's release is registered on the session's stack, and after it each picture stream's subscription of its keyframe requests to
   * its own join's hold, which is why the subscription is undone before the hold's release and no request reaches a released hold, each request writing
   * one debug event with what it came to.
   */
  private join(session: EngineSession): void {
    const streams = (session.form === 'sealed')
      ? session.streams
      : session.streams.filter(stream => takes(session, stream))

    if ((session.form === 'plain') && !streams.some(({ medium }) => medium === 'video')) {
      this.routeEnd(session, { sentence: `The viewer of WebRTC session ${session.sessionIdentifier} accepted none of its video sections. The session ends.` })

      return
    }

    const joins: StreamJoin[] = []

    for (const stream of streams) {
      const { medium, table, tier } = stream
      const hold = table.joinFrames(tier, medium, stream, stream)

      if (session.ending) {
        hold.release()
        return
      }

      session.defer(() => hold.release())
      joins.push({ hold, stream })

      if (medium === 'video') {
        const requests = stream.sender.onKeyFrameRequest.subscribe(guarded(session, 'a keyframe request', () => {
          const outcome = hold.answerKeyframeRequest()

          session.reporter.debug(ENGINE_DEBUG, 'keyframe-request', () => ({
            outcome,
            sentence: `WebRTC session ${session.sessionIdentifier} takes a keyframe request on video tier ${tier.tierId}: ${outcome}.`,
            sessionIdentifier: session.sessionIdentifier,
            tierId: tier.tierId,
          }))
        }))

        session.defer(() => requests.unSubscribe())
      }
    }

    void this.awaitJoins(session, joins).catch((error: unknown) => {
      engineFailed(session, `The WebRTC engine failed to wait on the tiers of WebRTC session ${session.sessionIdentifier}`, error)
    })
  }

  /* Waits for every join whose demand is still starting, together, within the session's signal alone, as a Start at home does, while the frames written
   * during the wait are sent, since each demand's own bound withdraws a start that never settles and refuses every join waiting on it. A waiting join
   * answered cut, its demand withdrawn at its bound, ends the session with no problem of the engine's own, the demand's one plugin-failure problem naming
   * its tier, and a tier that refused its join, read over every join as not started, ends the session with the engine's one view-failed problem, naming
   * the first such tier. A session whose end began during the wait, a tier that failed among the ways, is left to that end.
   */
  private async awaitJoins(session: EngineSession, joins: readonly StreamJoin[]): Promise<void> {
    const { sensorUUID, sessionIdentifier, signal } = session
    const waiting = joins.filter(({ hold }) => hold.waiting)
    const answers = (waiting.length > 0)
      ? (await settleWithin(Promise.all(waiting.map(async ({ hold }) => hold.answer())), signal))?.value
      : []

    if (session.ending || signal.aborted) {
      return
    }

    if (answers?.includes('cut')) {
      if (this.routeEnd(session)) {
        session.reporter.debug(ENGINE_DEBUG, 'join-cut', () => ({
          sentence: `WebRTC session ${sessionIdentifier} ends, a demand it joined not started within its bound.`,
          sessionIdentifier,
        }))
      }

      return
    }

    const refused = joins.find(({ hold }) => !hold.started)?.stream.tier

    if (refused) {
      this.routeEnd(session, {
        sentence: `The video tier ${refused.tierId} of the video sensor "${sensorUUID}" refused WebRTC session ${sessionIdentifier}. The session ends.`,
        tierId: refused.tierId,
      })
    }
  }

  /* Rolls a Reoffer's remote offer back through werift's setRemoteDescription, which takes a rollback in have-remote-offer and refuses it in stable. The
   * rollback is queued whatever the state reads, since werift runs description operations one at a time: one asked while the offer's apply is pending runs
   * once that apply settles, and its handler takes the refusal where the offer never applied.
   */
  private rollBack(session: EngineSession, peerConnection: RTCPeerConnection): void {
    void peerConnection.setRemoteDescription({ type: 'rollback' }).catch(() => {
      session.reporter.debug(ENGINE_DEBUG, 'rollback-unapplied', () => ({
        sentence: `WebRTC session ${session.sessionIdentifier} had no applied reoffer to roll back.`,
        sessionIdentifier: session.sessionIdentifier,
      }))
    })
  }

  // Ends a session for a tier it joined whose stream failed, a silence among the failures, under the problem the tier table raises for it, which names the
  // tier, or under the one its silence raised already: the engine adds no second one.
  private endForFailedTier(session: EngineSession, tier: Tier): void {
    if (this.routeEnd(session)) {
      session.reporter.debug(ENGINE_DEBUG, 'ended-for-tier', () => ({
        sentence: `WebRTC session ${session.sessionIdentifier} ends, the stream of its video tier ${tier.tierId} failed.`,
        sessionIdentifier: session.sessionIdentifier,
        tierId: tier.tierId,
      }))
    }
  }

  // Ends a plain session whose viewer closed its own DTLS transport, an ordinary end of the view that raises no problem, and writes its debug event only
  // where it ended the session.
  private endForViewerClose(session: EngineSession): void {
    if (this.routeEnd(session)) {
      session.reporter.debug(ENGINE_DEBUG, 'viewer-closed', () => ({
        sentence: `WebRTC session ${session.sessionIdentifier} ends, its viewer having closed its DTLS transport.`,
        sessionIdentifier: session.sessionIdentifier,
      }))
    }
  }

  /* Ends a session from a route of the engine's own, through the signaling class, with one view-failed problem, the view's failure on the session's sensor
   * and the tier that refused it where one did, or with none for a route whose failure the tier table reports itself and for a plain view whose viewer
   * closed its own connection. The route marks the session ending synchronously, before it calls the signaling class, which calls endSession back in
   * that same turn, and a route that finds the mark set does nothing. The routes for one failure end a session once between them: werift runs the
   * connection's failed subscribers inside the DTLS transport's own pass, where an unSubscribe made during the pass does not stop them. A handler is kept
   * on the call's promise.
   */
  private routeEnd(session: EngineSession, report?: ViewEndReport): boolean {
    if (!session.markEnding()) {
      return false
    }

    const { reporter, sensorUUID, sessionIdentifier } = session

    if (report !== undefined) {
      reporter.problem({
        ...report,
        kind: 'view-failed',
        level: 'warning',
        sensorUUID,
        sessionIdentifier,
      })
    }

    void this.endWebRTCSession(sensorUUID, sessionIdentifier).catch((error: unknown) => {
      engineFailed(session, `The WebRTC engine failed to end WebRTC session ${sessionIdentifier}`, error)
    })

    return true
  }
}
