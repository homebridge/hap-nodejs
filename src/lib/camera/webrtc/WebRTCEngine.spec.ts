import type { Mock } from 'node:test'
import type * as werift from 'werift'
import type { RTCDtlsTransport, RTCPeerConnection, RTCRtpSender } from 'werift'

import type { KeepingSink } from '../../../test-utils/talkbackSink.js'
import type { ControllerAccessoryContext } from '../../controller/Controller.js'
import type { AsyncDisposableStack } from '../../util/asyncDisposableStack.js'
import type { DebugEvent } from '../../util/debug.js'
import type { CameraProblem } from '../diagnostics/problems.js'
import type { CameraTierUse, CameraVideoSensor, CameraVideoTier, MultiTierStreamingDelegate, SensorStreamTiers, Talker, TierStream } from '../StreamingOptions.js'
import type { TierHolder } from '../TierTable.js'
import type { WebRTCOffer, WebRTCOfferRequest } from '../WebRTCStreamManagement.js'
import type { SFrameStreamKeys } from './sframe.js'
import type { WebRTCEngineOptions } from './WebRTCEngine.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { getEventListeners } from 'node:events'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { format } from 'node:util'

import { RtcpPacketConverter, RtpHeader, RtpPacket } from 'werift'

import { callArguments } from '../../../test-utils/callArguments.js'
import { advanceAsync, keepStreaming, recordedAlone, streamsOf } from '../../../test-utils/cameraFixtures.js'
import { fakeTime } from '../../../test-utils/clock/fakeTime.js'
import { buildEmitterConnection } from '../../../test-utils/connectionFixtures.js'
import { captureDebug, captureDebugEvents } from '../../../test-utils/engineDebug.js'
import { mockSymbolMethod } from '../../../test-utils/mockSymbolMethod.js'
import { pictureSample, soundSample, tierStreamFragment, tierStreamInitialization, withParameterSets, writeTierFrame } from '../../../test-utils/mp4Fixtures.js'
import { onlyArgument } from '../../../test-utils/onlyArgument.js'
import { openingStamp } from '../../../test-utils/openingStamp.js'
import { detachedReporter } from '../../../test-utils/reporterFixtures.js'
import { afterRow } from '../../../test-utils/runner/afterRow.js'
import { titleValue } from '../../../test-utils/runner/titleValue.js'
import { deferred, fakeTimeoutSignals, settle, until } from '../../../test-utils/settle.js'
import { openSFrameReference } from '../../../test-utils/sframeVectors.js'
import { sealing } from '../../../test-utils/shims/sframe.js'
import { connections } from '../../../test-utils/shims/weriftLoader.js'
import { keepingSink } from '../../../test-utils/talkbackSink.js'
import { LATER_BEST_TIERS, picture, SENSOR_UUID, ssrcsOf, STREAM_TIERS } from '../../../test-utils/webRTCEngineFixtures.js'
import { HAPConnectionEvent } from '../../util/eventedhttp.js'
import { TierBuffer } from '../buffer/CameraBuffer.js'
import { TierKeeper } from '../buffer/TierKeeper.js'
import { CameraSensorIntent } from '../capabilities/cameraSensors.js'
import { CameraReporter } from '../diagnostics/CameraReporter.js'
import { cameraProblemsChannel } from '../diagnostics/problems.js'
import { FrameCutter } from '../rtp/FrameCutter.js'
import { firstSequence, SEQUENCE_RANGE } from '../rtp/packetRules.js'
import { SessionTalkback } from '../session/SessionTalkback.js'
import { DELEGATE_CALL_TIMEOUT } from '../session/settleWithin.js'
import { validateVideoSensors } from '../StreamingOptions.js'
import { TierHold, TierTable } from '../TierTable.js'
import { CALL_TIMEOUT, CONNECT_TIMEOUT, ENGINE_PACKET_SIZE, EngineSession, EngineStream } from './EngineSession.js'
import { deriveStreamKeys, SFrameSealer } from './sframe.js'
import { PlainVoice } from './voice/PlainVoice.js'
import { ReceiveKeys } from './voice/ReceiveKeys.js'
import { SinkHeader } from './voice/SinkHeader.js'
import { BETTER_VOICE, DEPENDABLE_VOICE, Viewer, ViewerVoice, VoiceStream } from './voice/ViewerVoice.js'
import { WebRTCEngine } from './WebRTCEngine.js'
import { loadWerift } from './werift.js'

// Every connection made through the stand-in for werift's loader, in the order made, and the configuration each was handed.
const { configs, peers } = connections

// The engine's loader of werift as the mock its stand-in makes, which lets a row script one load.
const loader = loadWerift as Mock<typeof loadWerift>

// The derivation of a stream's keys as the mock its stand-in makes, which lets a row read what each stream was keyed by and the keys it was derived.
const derivation = deriveStreamKeys as Mock<typeof deriveStreamKeys>

const OFFER_TIMEOUT = 5 * 1000

// The accessory of the camera whose reporter a row's caller hands the engine.
const CALLER_ACCESSORY_UUID = 'a1b2c3d4-0000-4000-8000-0000000000ca'

// The username a controller's connection names as it completes Pair Verify, made up.
const CONTROLLER_USERNAME = '5e1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b'

/* A reporter of the caller's camera and every problem published on that camera's channel while the row runs, in the order published. The reporter's context
 * carries its accessory's UUID alone, as the caller's reporter of the rows below does, which is all a published problem reads of it, and a subscription on the
 * bare channel keeps each problem as it is published.
 */
function heardProblems(): { problems: CameraProblem[], reporter: CameraReporter } {
  const problems: CameraProblem[] = []
  const name = cameraProblemsChannel(CALLER_ACCESSORY_UUID)
  const hear = (message: unknown): void => {
    problems.push(message as CameraProblem)
  }

  subscribe(name, hear)
  afterRow(() => {
    unsubscribe(name, hear)
  })

  return {
    problems,
    reporter: new CameraReporter(() => ({ accessoryUUID: CALLER_ACCESSORY_UUID }) as ControllerAccessoryContext),
  }
}

// What the signaling class does for a session it holds, as the engine's way to end one: it aborts the session's request signal and calls the engine's
// endSession in the caller's turn, once.
// The camera's delegate the sensor's tier table reports to, each of its calls a mock, every demand's start registering at once a disposable of its own on
// its stream, whose disposal is a mock kept in the order of the starts, and answering nothing, unless a row scripts it.
interface ScriptedDelegate {
  readonly disposals: Mock<() => void>[]
  readonly talkbackStarted?: Mock<NonNullable<MultiTierStreamingDelegate['talkbackStarted']>>
  readonly tierDemandStarted: Mock<MultiTierStreamingDelegate['tierDemandStarted']>
}

// How many times the library released the disposable each start the delegate did not script registered, in the order of the starts.
function disposalsOf(delegate: ScriptedDelegate): number[] {
  return delegate.disposals.map(dispose => dispose.mock.callCount())
}

// What a start does where its row scripts nothing else, which a row's own script calls for each start it runs as an unscripted one: it registers a disposable
// of its own on its stream, whose disposal is a mock the delegate keeps.
function unscriptedStart(delegate: ScriptedDelegate, stream: TierStream): void {
  const dispose = mock.fn<() => void>()

  delegate.disposals.push(dispose)
  stream.use({ [Symbol.dispose]: dispose })
}

interface Signaling {
  readonly delegate: ScriptedDelegate
  readonly engine: WebRTCEngine
  readonly ends: Mock<(sensorUUID: string, sessionIdentifier: string) => Promise<void>>
  readonly table: TierTable
  // The sink the delegate's first talkbackStarted call answers, with the release it registers on its talker.
  readonly talkback: KeepingSink
  // The sink each talkbackStarted call answers, a sink of its own with a release of its own registered on its talker, in the order called.
  readonly talkbacks: KeepingSink[]
  // Makes a session's offer request, its signal one the double aborts as it ends the session, on a connection paired as the double's options say unless
  // the call says otherwise.
  request: (sframeEnabled?: boolean, paired?: boolean) => WebRTCOfferRequest
  // Ends a session as the signaling class does at any of its exits.
  end: (request: WebRTCOfferRequest) => Promise<void>
}

// What a row asks of its double: whether its requests' connections are paired, paired by default, the reporter its sessions and its table report through,
// one of no camera by default, the reader of the Speaker's mute the engine is handed, unmuted by default, a delegate without talkbackStarted, the sensor's
// tiers when they are not the fixture's, and the voice setting the engine is handed.
interface SignalingOptions {
  readonly paired?: boolean
  readonly reporter?: CameraReporter
  readonly speakerMuted?: () => boolean
  readonly talkback?: boolean
  readonly tiers?: SensorStreamTiers
  readonly voice?: WebRTCEngineOptions['voice']
}

function signaling(options: SignalingOptions = {}): Signaling {
  const controllers = new Map<string, AbortController>()
  const talkbacks = [
    keepingSink(),
  ]
  let started = 0
  const delegate: ScriptedDelegate = {
    disposals: [],
    tierDemandStarted: mock.fn<MultiTierStreamingDelegate['tierDemandStarted']>((stream) => {
      unscriptedStart(delegate, stream)
    }),
    ...(options.talkback === false
      ? {}
      : {
          talkbackStarted: mock.fn((talker: Talker) => (talkbacks[started++] ??= keepingSink()).start(talker)),
        }),
  }
  const reporter = options.reporter ?? detachedReporter()
  const table = new TierTable(delegate, options.tiers ?? STREAM_TIERS, tier => new TierBuffer(tier), reporter)
  let engine: WebRTCEngine | undefined
  const ends = mock.fn(async (_sensorUUID: string, sessionIdentifier: string) => {
    const controller = controllers.get(sessionIdentifier)

    if (!controller) {
      return
    }

    controllers.delete(sessionIdentifier)
    controller.abort()
    await engine?.endSession(sessionIdentifier, reporter)
  })

  engine = new WebRTCEngine({
    endSession: ends,
    speakerMuted: options.speakerMuted ?? (() => false),
    tierTable: sensorUUID => sensorUUID === SENSOR_UUID
      ? table
      : undefined,
    voice: options.voice,
  })

  return {
    delegate,
    engine,
    ends,
    table,
    talkback: talkbacks[0],
    talkbacks,
    request: (sframeEnabled = false, paired = options.paired ?? true) => {
      const controller = new AbortController()
      const sessionIdentifier = randomUUID()

      controllers.set(sessionIdentifier, controller)

      return {
        connection: buildEmitterConnection('IPv6', { paired }),
        options: { sframeEnabled },
        reporter,
        sensorUUID: SENSOR_UUID,
        sessionIdentifier,
        signal: controller.signal,
      }
    },
    end: async request => ends(SENSOR_UUID, request.sessionIdentifier),
  }
}

// The sections of a description, each its lines from its m= line on.
function sectionsOf(sdp: string): string[][] {
  return sdp.split('\r\nm=').slice(1).map(section => `m=${section}`.split('\r\n').filter(line => line !== ''))
}

// The keys each stream of the rows' sessions was derived, in order.
function derivedKeys(): SFrameStreamKeys[] {
  return derivation.mock.calls.map(call => call.result as SFrameStreamKeys)
}

function zeroed(buffer: Buffer): boolean {
  return buffer.every(octet => octet === 0)
}

async function weriftPrototype(): Promise<RTCPeerConnection> {
  return (await loadWerift()).RTCPeerConnection.prototype
}

// An answer the rows hand the engine, each with werift's apply held on a spy, which means werift never parses it: a routable host candidate on a documentation
// address and one on an mDNS host.
const ANSWER_MDNS_LINE = 'a=candidate:2 1 udp 2122317823 0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0.local 50002 typ host'
const ANSWER_SDP = [
  'v=0',
  'm=video 9 UDP/TLS/RTP/SAVPF 99',
  'a=candidate:1 1 udp 2122317823 192.0.2.20 50000 typ host',
  ANSWER_MDNS_LINE,
  '',
].join('\r\n')
const ROUTABLE_CANDIDATE = { candidate: 'candidate:3 1 udp 1686052607 198.51.100.20 50004 typ srflx', sdpMid: '0', sdpMLineIndex: 0 }
const MDNS_CANDIDATE = { candidate: 'candidate:4 1 udp 2122317823 9a8b7c6d-5e4f-4321-8765-0fedcba98765.local 50006 typ host', sdpMid: '0', sdpMLineIndex: 0 }

// The connection the latest offer stands on, which is the last one made: the engine closes a connection whose SSRCs share their low sixteen bits, as werift's
// draw can leave them, and builds another.
function latestPeer(): RTCPeerConnection {
  return peers[peers.length - 1]
}

// Every connection made whose SSRCs all differ in their low sixteen bits, which leaves out one the engine had to replace and keeps one it had no reason to.
function builtPeers(): RTCPeerConnection[] {
  return peers.filter((peer) => {
    const lowBits = peer.getTransceivers().map(({ sender }) => sender.ssrc & 0xFFFF)

    return new Set(lowBits).size === lowBits.length
  })
}

// A session offered by an engine of its own, with the connection its offer built.
async function offered(options?: SignalingOptions): Promise<Signaling & { offer: WebRTCOffer, offerRequest: WebRTCOfferRequest, peer: RTCPeerConnection }> {
  const double = signaling(options)
  const offerRequest = double.request()
  const offer = await double.engine.createOffer(offerRequest)

  return {
    ...double,
    offer,
    offerRequest,
    peer: latestPeer(),
  }
}

// The methods of werift's one prototype the rows hold on spies for each answer accepted and for a Reoffer.
type HeldMethod = 'addIceCandidate' | 'setRemoteDescription'

/* Holds one of those methods on a spy that runs the script given. A row can ask for it more than once, as one that accepts an answer and then hands a Reoffer
 * does: the first call puts the spy on, and each later one changes the script of the spy that stands. A second spy would wrap the first, and a restore of them
 * in the order they were made would leave the first on the prototype for the rest of the file.
 */
function holdMethod(prototype: RTCPeerConnection, name: HeldMethod, script: RTCPeerConnection[HeldMethod]): void {
  const { mock: standing } = prototype[name] as Partial<Mock<typeof script>>

  if (standing) {
    standing.mockImplementation(script)
  } else {
    mock.method(prototype, name, script)
  }
}

// Accepts an answer with werift's apply and its candidate adds held on spies that resolve.
async function answered(engine: WebRTCEngine, offerRequest: WebRTCOfferRequest, additionalCandidates: typeof ROUTABLE_CANDIDATE[] = []): Promise<void> {
  const prototype = await weriftPrototype()

  holdMethod(prototype, 'setRemoteDescription', async () => undefined)
  holdMethod(prototype, 'addIceCandidate', async () => undefined)
  await engine.acceptAnswer(offerRequest.sessionIdentifier, { sdpAnswer: ANSWER_SDP, additionalCandidates })
}

// Sets each transceiver's current direction as werift's apply of an answer that takes every section leaves it, for a session whose answer's apply is held
// on a spy.
function accepted(peer: RTCPeerConnection): void {
  for (const transceiver of peer.getTransceivers()) {
    transceiver.setCurrentDirection('sendonly')
  }
}

// The RTP payloads a cutter of the engine's packet size cuts a picture into, each as hex.
function cutPicture(frame: Buffer): string[] {
  const cutter = new FrameCutter('video', Buffer.alloc(ENGINE_PACKET_SIZE))
  const payloads: string[] = []

  cutter.cut(frame, 0, false)

  for (let packet = cutter.next(); packet !== undefined; packet = cutter.next()) {
    payloads.push(packet.subarray(12).toString('hex'))
  }

  return payloads
}

// An offer's lines, each whose value differs from one offer to the next cut to its attribute's name: the origin, each SSRC and stream, the ICE credentials,
// the fingerprint and each candidate.
function maskedLines(sdp: string): string[] {
  const masked = [
    'o=',
    'a=ssrc:',
    'a=msid:',
    'a=ice-ufrag:',
    'a=ice-pwd:',
    'a=fingerprint:',
    'a=candidate:',
  ]

  return sdp.split('\r\n').map(line => masked.find(name => line.startsWith(name)) ?? line)
}

// The session the engine holds under an identifier.
function heldSession(engine: WebRTCEngine, sessionIdentifier: string): EngineSession | undefined {
  // @ts-expect-error: private access
  return (engine.sessions as Map<string, EngineSession>).get(sessionIdentifier)
}

// A Reoffer the rows hand the engine, a viewer's audio section added to what the hub answered, with a routable candidate and one on an mDNS host, and the
// answer werift's description operations are scripted to make for it.
const REOFFER_MDNS_LINE = 'a=candidate:6 1 udp 2122317823 4c3b2a19-0807-4f6e-9d5c-b4a392817065.local 50010 typ host'
const REOFFER_SDP = [
  'v=0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=candidate:5 1 udp 2122317823 192.0.2.30 50008 typ host',
  REOFFER_MDNS_LINE,
  '',
].join('\r\n')
const REOFFER_ANSWER_SDP = ['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', ''].join('\r\n')

// werift's description operations for a Reoffer, held on spies that run them one at a time as werift does and move the connection's signaling state as
// werift's own do: a remote offer's apply to have-remote-offer, the answer's apply and a rollback back to stable, and a rollback refused in stable. A row
// scripts a step of its own through each step's hook, which runs in the step's place in the queue.
interface ReofferSteps {
  readonly answer: Mock<() => Promise<void>>
  readonly apply: Mock<() => Promise<void>>
  readonly local: Mock<() => Promise<void>>
  // Every description the connection was asked to apply as a remote one, in order.
  readonly remote: Mock<(description: werift.RTCSessionDescriptionInit) => Promise<void>>
  // How many rollbacks werift took.
  rollbacks: number
}

async function reofferSteps(peer: RTCPeerConnection): Promise<ReofferSteps> {
  const prototype = await weriftPrototype()
  const localDescription = { sdp: REOFFER_ANSWER_SDP, type: 'answer' } as werift.RTCSessionDescription
  let tail = Promise.resolve()

  // The rows' answer is applied on a spy, which moves no state. The connection is set as werift leaves an answered one.
  peer.signalingState = 'stable'
  const queued = async <T>(operation: () => Promise<T>): Promise<T> => {
    const run = tail.then(operation)

    tail = run.then(() => undefined, () => undefined)

    return run
  }
  const steps: ReofferSteps = {
    answer: mock.fn(async () => undefined),
    apply: mock.fn(async () => undefined),
    local: mock.fn(async () => undefined),
    remote: mock.fn(async (description: werift.RTCSessionDescriptionInit) => queued(async () => {
      if (description.type === 'rollback') {
        if (peer.signalingState !== 'have-remote-offer') {
          throw new Error('werift refuses a rollback in stable.')
        }

        steps.rollbacks++
        peer.signalingState = 'stable'

        return
      }

      await steps.apply()
      peer.signalingState = 'have-remote-offer'
    })),
    rollbacks: 0,
  }

  holdMethod(prototype, 'setRemoteDescription', steps.remote)
  mock.method(prototype, 'createAnswer', async () => queued(async () => {
    await steps.answer()

    return { sdp: REOFFER_ANSWER_SDP, type: 'answer' } as werift.RTCSessionDescription
  }))
  mock.method(prototype, 'setLocalDescription', async () => queued(async () => {
    await steps.local()
    peer.signalingState = 'stable'

    return {} as werift.SessionDescription
  }))
  mock.getter(prototype, 'localDescription', () => localDescription)

  return steps
}

// Moves a DTLS transport to a state as werift's handshake would, its state read and its subscribers told, since that handshake waits on timers.
function scriptTransport(transport: RTCDtlsTransport, state: RTCDtlsTransport['state']): void {
  transport.state = state
  transport.onStateChange.execute(state)
}

// A packet the engine handed a sender, as it was handed, with a copy of its payload's octets taken at the send.
interface SentPacket {
  readonly packet: werift.RtpPacket
  readonly sentPayload: Buffer
  readonly ssrc: number
}

// A session offered and answered whose senders record every packet the engine hands them, its connection not yet connected, with the SSRC of each section.
async function sending(options?: SignalingOptions): Promise<Awaited<ReturnType<typeof offered>> & { sent: SentPacket[], ssrcs: number[] }> {
  const session = await offered(options)
  const sent: SentPacket[] = []

  for (const sender of session.peer.getSenders()) {
    mock.method(sender, 'sendRtp', async (packet: werift.RtpPacket) => {
      sent.push({
        packet,
        sentPayload: Buffer.from(packet.payload),
        ssrc: sender.ssrc,
      })
    })
  }

  await answered(session.engine, session.offerRequest)

  return {
    ...session,
    sent,
    ssrcs: ssrcsOf(session.offer.sdpOffer),
  }
}

// The stream a video tier's demand handed the plugin at its start.
function streamOf(delegate: ScriptedDelegate, tierId: number): TierStream {
  const call = callArguments(delegate.tierDemandStarted).find(([stream]) => stream.tier.id === tierId)

  if (!call) {
    throw new Error(`The video tier ${tierId} was never started.`)
  }

  return call[0]
}

// The fixture's tiers, each stating the use the row gives it by its identifier.
function usedTiers(use: (tierId: number) => CameraTierUse): CameraVideoTier[] {
  return STREAM_TIERS.videoStreamTiers.tiers.map(({ frameRate, height, identifier, quality, targetAverageBitrate, width }) => ({
    bitrate: targetAverageBitrate,
    frameRate,
    height,
    id: identifier,
    quality,
    use: use(identifier),
    width,
  }))
}

// The fixture's sensor with its audio shared and the tiers given, recorded on every tier whose use is not 'view', its tier set built by the options
// boundary, which chooses its sound tier.
function sharedSet(tiers: CameraVideoTier[]): SensorStreamTiers {
  const sensor: CameraVideoSensor = {
    audio: { bitrate: 32, source: 'shared' },
    dimensions: { height: 1080, width: 1920 },
    intent: CameraSensorIntent.MAIN,
    tiers,
    uuid: SENSOR_UUID,
  }

  const streaming = {
    delegate: {
      tierDemandStarted: (): void => undefined,
    },
  }

  return validateVideoSensors([sensor], streaming, false).tierSets[0]
}

// The fixture's sensor with its audio shared, recorded on the tier of the identifier given, every other tier viewed alone.
function sharedTiers(recordedTierId: number): SensorStreamTiers {
  return sharedSet(usedTiers(tierId => (tierId === recordedTierId)
    ? 'both'
    : 'view'))
}

// The fixture's sensor with its audio shared, each of its tiers viewed alone beside a 4K tier 4 recorded alone, its served tier and its sound tier.
function recordedAloneTiers(): SensorStreamTiers {
  return sharedSet([
    ...usedTiers(() => 'view'),
    recordedAlone(),
  ])
}

// Each frame the picture stream of a video tier was handed, in the order handed: its time in milliseconds and the timestamp it was handed at, whole, read
// from a spy on the streams' hand-over.
function handed(take: Mock<EngineStream['take']>, tierId: number): { readonly time: number, readonly timestamp: number }[] {
  return callArguments(take).flatMap(([frame, timestamp], index) => {
    const stream = take.mock.calls[index].this as EngineStream

    return ((stream.medium === 'video') && (stream.tier.tierId === tierId))
      ? [
          {
            time: Math.round(frame.time / 1000),
            timestamp,
          },
        ]
      : []
  })
}

// A frame's ciphertext put back from its packets, each payload's octet in front taken off.
function ciphertextOf(packets: readonly SentPacket[]): Buffer {
  return Buffer.concat(packets.map(({ sentPayload }) => sentPayload.subarray(1)))
}

// A ciphertext's counter, read from its SFrame header as RFC 9605 writes it.
function counterOf(ciphertext: Buffer): bigint {
  const config = ciphertext[0]
  const keyLength = (config & 0x80)
    ? ((config >> 4) & 0x07) + 1
    : 0

  if (!(config & 0x08)) {
    return BigInt(config & 0x07)
  }

  return ciphertext.subarray(1 + keyLength, 2 + keyLength + (config & 0x07)).reduce((value, octet) => (value << 8n) | BigInt(octet), 0n)
}

// A holder of the rows' own for a frame consumer they join beside the engine's streams.
function rowHolder(): TierHolder {
  return {
    tierFailed: mock.fn(),
  }
}

// Scripts the delegate's starts: each runs as the double's own does, but a start the row's refusal names, which rejects at once. Answers the moments of
// each tier's starts by tier, in milliseconds from this call on the clock as it stands.
function startsTimed(delegate: ScriptedDelegate, refuses: (tierId: number, start: number) => boolean): Map<number, number[]> {
  const from = performance.now()
  const moments = new Map<number, number[]>()

  delegate.tierDemandStarted.mock.mockImplementation(async (stream) => {
    const starts = moments.get(stream.tier.id) ?? []

    moments.set(stream.tier.id, [
      ...starts,
      Math.round(performance.now() - from),
    ])

    if (refuses(stream.tier.id, starts.length)) {
      throw new Error('The camera is busy.')
    }

    unscriptedStart(delegate, stream)
  })

  return moments
}

// What the debug events captured tell of each stream's losses and returns, in the order told: each event's kind, its stream's medium and tier, and a
// loss's kind.
function streamLife(events: readonly DebugEvent[]): Partial<Record<string, unknown>>[] {
  return events.filter(({ kind }) => ['stream-lost', 'stream-returned'].includes(kind)).map(({ kind, loss, medium, tierId }) => ({
    kind,
    loss,
    medium,
    tierId,
  }))
}

// An event of a connection the engine subscribes to, read loosely, since each carries arguments of its own.
interface Subscribable {
  subscribe: (...args: never[]) => { unSubscribe: () => void }
}

// Spies on every event of a connection the engine subscribes to, answering the unSubscribe of each subscription made on one from then on.
function subscriptions(peer: RTCPeerConnection): Mock<() => void>[] {
  return subscriptionsOf([
    peer.connectionStateChange,
    ...peer.dtlsTransports.flatMap(transport => [
      transport.onStateChange,
      transport.iceTransport.connection.onData,
      transport.onRtp,
      transport.onRtcp,
    ]),
    ...peer.getSenders().map(sender => sender.onKeyFrameRequest),
  ])
}

// Spies on each event handed, answering the unSubscribe of each subscription made on one from then on.
function subscriptionsOf(events: readonly Subscribable[]): Mock<() => void>[] {
  const made: Mock<() => void>[] = []

  for (const event of events) {
    const subscribe = event.subscribe

    mock.method(event, 'subscribe', (...args: never[]) => {
      const subscription = subscribe(...args)
      const unSubscribe = mock.fn(subscription.unSubscribe)

      made.push(unSubscribe)

      return { ...subscription, unSubscribe }
    })
  }

  return made
}

// Whether any of the targets is reachable from the engine through the engine's own objects, its sessions, their streams, their key stores, their voice
// readers, a sealed session's with its viewers and a plain session's, each reader's talkbacks, sink headers and voice streams, and the plain values they
// hold, werift's objects and the tier table being the library's or werift's own.
function reaches(engine: WebRTCEngine, targets: readonly unknown[]): boolean {
  const seen = new Set<unknown>()
  const pending: unknown[] = [engine]
  const owned = (value: object): boolean => [
    Array.prototype,
    EngineSession.prototype,
    EngineStream.prototype,
    Map.prototype,
    Object.prototype,
    PlainVoice.prototype,
    ReceiveKeys.prototype,
    SessionTalkback.prototype,
    SinkHeader.prototype,
    Viewer.prototype,
    ViewerVoice.prototype,
    VoiceStream.prototype,
    WebRTCEngine.prototype,
  ].includes(Object.getPrototypeOf(value) as object)

  while (pending.length > 0) {
    const value = pending.pop()

    if (targets.includes(value)) {
      return true
    }

    if ((typeof value !== 'object') || (value === null) || seen.has(value) || !owned(value)) {
      continue
    }

    seen.add(value)
    pending.push(...(value instanceof Map
      ? value.values()
      : Object.values(value)))
  }

  return false
}

// The key ID and key a hub wrote for the rows' viewer, the SSRC its voice comes on and the Opus packet it says, each made up, and a second viewer's key ID,
// key and SSRC.
const VOICE_KEY_ID = 0x6B5A49388001n
const VOICE_SSRC = 0x3C4D5E6F
const VIEWER_SSRC = 0x4D5E6F70
const VOICE_OPUS = [0x48, 0x80, 0x01, 0x02]
const SECOND_VOICE_KEY_ID = 0x6B5A49388002n
const SECOND_VOICE_SSRC = 0x5E6F7081

// A viewer of the rows' sessions: the key ID its packets are sealed under, its key's seed and the SSRC its voice comes on.
interface VoiceViewer {
  readonly keyId: bigint
  readonly seed: number
  readonly ssrc: number
}

const FIRST_VIEWER: VoiceViewer = { keyId: VOICE_KEY_ID, seed: 0x6A, ssrc: VOICE_SSRC }
const SECOND_VIEWER: VoiceViewer = { keyId: SECOND_VOICE_KEY_ID, seed: 0x7B, ssrc: SECOND_VOICE_SSRC }

function voiceKey(viewer: VoiceViewer = FIRST_VIEWER): Buffer {
  return Buffer.alloc(16, viewer.seed)
}

// A viewer's voice packet on a payload type, sealed under the viewer's key and its own SSRC at a counter behind the octet that marks a whole ciphertext.
function voicePacket(payloadType: number, counter: bigint, viewer: VoiceViewer = FIRST_VIEWER): RtpPacket {
  const keys = sealing.deriveStreamKeys({
    keyId: viewer.keyId,
    sessionKey: voiceKey(viewer),
    ssrc: viewer.ssrc,
    suite: sealing.SFRAME_AUDIO_SUITE,
  })
  const ciphertext = sealing.sealSFrame(keys, counter, Buffer.from(VOICE_OPUS))

  return new RtpPacket(new RtpHeader({
    payloadType,
    sequenceNumber: 500 + Number(counter),
    ssrc: viewer.ssrc,
    timestamp: 96000 + Number(counter) * 960,
  }), Buffer.concat([
    Buffer.from([0xC0]),
    ciphertext,
  ]))
}

// Hands a session's engine a viewer's key.
async function writeVoiceKey(engine: WebRTCEngine, sessionIdentifier: string, viewer: VoiceViewer = FIRST_VIEWER): Promise<void> {
  await engine.updateReceiveKeys(sessionIdentifier, {
    receiveKeysToAdd: [
      {
        key: voiceKey(viewer),
        kid: viewer.keyId,
      },
    ],
    receiveKIDsToRemove: [],
  }, detachedReporter())
}

// The SSRCs a browser sends its voice on in the rows' plain views, each made up, and the silence libopus encodes at fullband, a frame of the transform
// layer alone whose silence flag is set.
const PLAIN_SSRC = 0x2C3D4E5F
const SECOND_PLAIN_SSRC = 0x3E4F5061
const PLAIN_SILENCE = [0xF8, 0xFF, 0xFE]

// A browser's voice packet carrying an Opus packet on the audio tier's payload type, with no SFrame, its timestamp stepping 960 a sequence number.
function plainPacket(opus: readonly number[], sequenceNumber: number, ssrc = PLAIN_SSRC): RtpPacket {
  return new RtpPacket(new RtpHeader({
    payloadType: STREAM_TIERS.audioStreamTiers.payloadType,
    sequenceNumber,
    ssrc,
    timestamp: 48000 + sequenceNumber * 960,
  }), Buffer.from(opus))
}

beforeEach(() => {
  derivation.mock.resetCalls()
})

// The mocks are restored before the real timers return, which means a row that spies on a mock timer leaves the real one in place for the rows after it.
afterEach(async () => {
  mock.reset()
  fakeTime.uninstall()
  configs.length = 0

  for (const peer of peers.splice(0)) {
    await peer.close()
  }
})

describe('webRTCEngine', () => {
  describe('offer', () => {
    it('offers one bundle of a video section for each tier in the advertised order and then the audio section, every candidate in its text', async () => {
      const { end, engine, request } = signaling()
      const offerRequest = request()
      const offer = await engine.createOffer(offerRequest)
      const sections = sectionsOf(offer.sdpOffer)
      const videoSections = sections.slice(0, 3)
      const extensions = sections.map(section => section.filter(line => line.startsWith('a=extmap:')))

      assert.ok(offer.sdpOffer.includes('\r\na=group:BUNDLE 0 1 2 3\r\n'))
      assert.deepEqual(sections.map(section => section[0]), [
        'm=video 9 UDP/TLS/RTP/SAVPF 99',
        'm=video 9 UDP/TLS/RTP/SAVPF 99',
        'm=video 9 UDP/TLS/RTP/SAVPF 99',
        'm=audio 9 UDP/TLS/RTP/SAVPF 110',
      ])

      for (const section of sections) {
        assert.ok(section.includes('a=sendonly'))
        assert.equal(section.filter(line => line.startsWith('a=ssrc:')).length, 1)
        assert.ok(section.some(line => line.startsWith('a=candidate:')))
      }

      for (const [index, section] of videoSections.entries()) {
        const { frameRate, height, targetAverageBitrate, width } = STREAM_TIERS.videoStreamTiers.tiers[index]

        assert.deepEqual(section.filter(line => /^a=(?:rtpmap|rtcp-fb|fmtp|rid|simulcast):/.test(line)), [
          'a=rtpmap:99 H265/90000',
          'a=rtcp-fb:99 nack',
          'a=rtcp-fb:99 nack pli',
          'a=rtcp-fb:99 ccm fir',
          `a=rid:${index + 1} send max-width=${width};max-height=${height};max-fps=${frameRate};max-br=${targetAverageBitrate * 1000}`,
          `a=simulcast:send ${index + 1}`,
        ])
      }

      assert.deepEqual(sections[3].filter(line => /^a=(?:rtpmap|fmtp|rid|simulcast):/.test(line)), [
        'a=rtpmap:110 opus/48000',
        'a=fmtp:110 minptime=20;useinbandfec=0',
      ])
      assert.equal(extensions[0].length, 2)
      assert.match(extensions[0][0], /^a=extmap:\d+ urn:ietf:params:rtp-hdrext:sdes:mid$/)
      assert.match(extensions[0][1], /^a=extmap:\d+ urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id$/)
      assert.deepEqual(extensions, [
        extensions[0],
        extensions[0],
        extensions[0],
        extensions[0],
      ])
      assert.deepEqual(offer.additionalCandidates, [])

      await end(offerRequest)
    })

    it('offers no section for a tier whose use is \'record\', a video section for each offered tier in the advertised order, its rid its place among them',
      async () => {
        const tiers = recordedAloneTiers()
        const { end, engine, request } = signaling({ tiers })
        const offerRequest = request()
        const offer = await engine.createOffer(offerRequest)
        const sections = sectionsOf(offer.sdpOffer)

        assert.deepEqual(sections.map(section => section[0]), [
          'm=video 9 UDP/TLS/RTP/SAVPF 99',
          'm=video 9 UDP/TLS/RTP/SAVPF 99',
          'm=video 9 UDP/TLS/RTP/SAVPF 99',
          'm=audio 9 UDP/TLS/RTP/SAVPF 110',
        ])
        assert.deepEqual(sections.slice(0, 3).map(section => section.find(line => line.startsWith('a=rid:'))), tiers.videoStreamTiers.tiers.map((
          { frameRate, height, targetAverageBitrate, width },
          index,
        ) => `a=rid:${index + 1} send max-width=${width};max-height=${height};max-fps=${frameRate};max-br=${targetAverageBitrate * 1000}`))
        assert.deepEqual(tiers.videoStreamTiers.tiers.map(({ identifier }) => identifier), [1, 2, 3])

        await end(offerRequest)
      })

    it('builds the transceivers again on a fresh connection while two SSRCs share their low sixteen bits, keying each stream by the final SSRCs', async () => {
      const prototype = await weriftPrototype()
      const addTransceiver = prototype.addTransceiver
      const { end, engine, request } = signaling()
      const offerRequest = request()

      // The first build's SSRCs share their low sixteen bits and the second's differ, every SSRC written as werift writes a sender's, before the offer.
      mock.method(prototype, 'addTransceiver', function (this: RTCPeerConnection, ...args: Parameters<RTCPeerConnection['addTransceiver']>) {
        const transceiver = addTransceiver.apply(this, args)
        const index = this.getTransceivers().length - 1
        const low = peers.indexOf(this) === 0
          ? 0x4242
          : index;

        (transceiver.sender as { ssrc: number }).ssrc = ((index + 1) * 0x10000) + low

        return transceiver
      })

      const offer = await engine.createOffer(offerRequest)
      const finalSSRCs = [0x10000, 0x20001, 0x30002, 0x40003]

      assert.equal(peers.length, 2)
      assert.equal(peers[0].connectionState, 'closed')
      assert.deepEqual(ssrcsOf(offer.sdpOffer), finalSSRCs)
      assert.deepEqual(callArguments(derivation).map(([stream]) => stream.ssrc), finalSSRCs)

      await end(offerRequest)
    })

    it('fails the offer once every build draws SSRCs sharing their low sixteen bits, closing every connection it built', async () => {
      const prototype = await weriftPrototype()
      const addTransceiver = prototype.addTransceiver
      const { end, engine, request } = signaling()
      const offerRequest = request()

      mock.method(prototype, 'addTransceiver', function (this: RTCPeerConnection, ...args: Parameters<RTCPeerConnection['addTransceiver']>) {
        const transceiver = addTransceiver.apply(this, args);

        (transceiver.sender as { ssrc: number }).ssrc = (this.getTransceivers().length * 0x10000) + 0x4242

        return transceiver
      })

      await assert.rejects(engine.createOffer(offerRequest), {
        message: `WebRTC session ${offerRequest.sessionIdentifier} drew SSRCs sharing their low sixteen bits on 8 connections in a row, and its offer fails.`,
      })
      assert.equal(peers.length, 8)
      assert.deepEqual(peers.map(peer => peer.connectionState), Array.from({ length: 8 }).fill('closed'))
      assert.equal(derivation.mock.callCount(), 0)

      await end(offerRequest)
    })

    it('fails an offer whose gather never ends at 5 seconds, the teardown the signaling class then calls closing its connection', async () => {
      const prototype = await weriftPrototype()
      const gather = mock.method(prototype, 'setLocalDescription', async () => new Promise(() => undefined))
      const { end, engine, request } = signaling()
      const offerRequest = request()

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      let settled = false
      const offer = engine.createOffer(offerRequest).finally(() => {
        settled = true
      })

      void offer.catch(() => undefined)

      await until(() => gather.mock.callCount() > 0)
      await fakeTime.advanceAsync(OFFER_TIMEOUT - 1)

      assert.equal(settled, false)

      await fakeTime.advanceAsync(1)
      await assert.rejects(offer, { message: `The offer of WebRTC session ${offerRequest.sessionIdentifier} was cut at the gather by its budget of 5 seconds.` })

      assert.equal(builtPeers().length, 1)
      assert.notEqual(latestPeer().connectionState, 'closed')

      await end(offerRequest)

      assert.equal(latestPeer().connectionState, 'closed')
    })

    it('fails an offer at once when its signal aborts during the gather', async () => {
      const prototype = await weriftPrototype()
      const gather = mock.method(prototype, 'setLocalDescription', async () => new Promise(() => undefined))
      const { end, engine, request } = signaling()
      const offerRequest = request()
      const offer = engine.createOffer(offerRequest)

      void offer.catch(() => undefined)

      await until(() => gather.mock.callCount() > 0)
      await end(offerRequest)
      await assert.rejects(offer, { message: `WebRTC session ${offerRequest.sessionIdentifier} ended during the gather, and its offer fails.` })

      assert.deepEqual(new Set(peers.map(peer => peer.connectionState)), new Set(['closed']))
    })

    it('returns a fresh 32-octet key under a key ID whose low sixteen bits read 0x8000 with every offer, whether or not the solicit asks for SFrame', async () => {
      const { end, engine, request } = signaling()
      const requests = [
        request(false),
        request(true),
      ]
      const offers: WebRTCOffer[] = []

      for (const offerRequest of requests) {
        offers.push(await engine.createOffer(offerRequest))
      }

      const configurations = offers.map(({ sframeConfiguration }) => sframeConfiguration)

      for (const configuration of configurations) {
        assert.equal(configuration?.key.length, 32)
        assert.equal((configuration?.kid ?? 0n) & 0xFFFFn, 0x8000n)
      }

      assert.equal(configurations[0]?.key.equals(configurations[1]?.key ?? Buffer.alloc(0)), false)
      assert.notEqual(configurations[0]?.kid, configurations[1]?.kid)

      for (const offerRequest of requests) {
        await end(offerRequest)
      }
    })

    it('logs a solicit that asks for SFrame once at debug, and one that does not ask nothing', async () => {
      const lines = captureDebug()
      const { end, engine, request } = signaling()
      const asking = request(true)
      const silent = request(false)

      await engine.createOffer(asking)
      await engine.createOffer(silent)
      await end(asking)
      await end(silent)

      const logged = lines.filter(line => line.includes('asking for SFrame'))

      assert.equal(logged.length, 1)
      assert.ok(logged[0].includes(`WebRTC session ${asking.sessionIdentifier} was solicited asking for SFrame.`))
    })

    it('writes no SDP text, address, candidate or key to any console or debug line of an offer and its teardown', async () => {
      const events = captureDebugEvents()
      const consoleLines: unknown[][] = []

      for (const method of [
        'debug',
        'error',
        'info',
        'log',
        'warn',
      ] as const) {
        mock.method(console, method, (...args: unknown[]) => {
          consoleLines.push(args)
        })
      }

      const { end, engine, request } = signaling()
      const offerRequest = request(true)
      const offer = await engine.createOffer(offerRequest)
      const key = offer.sframeConfiguration?.key.toString('hex') ?? ''
      const credentials = sectionsOf(offer.sdpOffer)[0].filter(line => /^a=(?:ice-ufrag|ice-pwd|fingerprint):/.test(line)).map(line => line.slice(line.indexOf(':') + 1))

      await answered(engine, offerRequest, [ROUTABLE_CANDIDATE, MDNS_CANDIDATE])
      await reofferSteps(latestPeer())
      await engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: true },
      })
      latestPeer().connectionStateChange.execute('failed')
      await settle()
      await end(offerRequest)

      // Each debug event is read whole, its sentence and every detail it carries, but for the session's identifier, whose random digits can hold the offer's
      // four-digit ICE username fragment by chance.
      const written = [
        ...events.map(event => JSON.stringify(event)),
        ...consoleLines.map(args => format(...args)),
      ].map(line => line.replaceAll(offerRequest.sessionIdentifier, ''))
      const made = events.find(({ kind }) => kind === 'offer-made')!

      assert.ok(events.length > 0)
      assert.equal(made.form, 'sealed')
      assert.match(made.sentence, new RegExp(`^WebRTC session ${offerRequest.sessionIdentifier} offers 3 video and 1 audio section with the candidates `))
      assert.equal(credentials.length, 3)

      for (const line of written) {
        for (const needle of [
          '127.0.0.1',
          'candidate:',
          'a=',
          'v=0',
          'IN IP4',
          '192.0.2.20',
          '192.0.2.30',
          '198.51.100.20',
          '.local',
          key,
          ...credentials,
        ]) {
          assert.ok(!line.includes(needle))
        }
      }
    })

    for (const { step } of [
      { step: 'the werift load' },
      { step: 'werift\'s offer' },
      { step: 'the gather' },
    ]) {
      it(`fails an offer whose session ends during ${step}, leaving no connection open and registering nothing on the ended session`, async () => {
        const exports = await loadWerift()
        const prototype = exports.RTCPeerConnection.prototype
        const held = deferred<typeof exports>()
        const reached = mock.fn()
        const { end, engine, request } = signaling()
        const offerRequest = request()

        switch (step) {
          case 'the werift load':
            loader.mock.mockImplementationOnce(async () => {
              reached()

              return held.promise
            })
            break

          case 'werift\'s offer':
            mock.method(prototype, 'createOffer').mock.mockImplementationOnce(async () => {
              reached()

              return new Promise(() => undefined)
            })
            break

          default:
            mock.method(prototype, 'setLocalDescription').mock.mockImplementationOnce(async () => {
              reached()

              return new Promise(() => undefined)
            })
        }

        const offer = engine.createOffer(offerRequest)

        void offer.catch(() => undefined)

        await until(() => reached.mock.callCount() > 0)

        const derived = derivation.mock.callCount()

        await end(offerRequest)
        held.resolve(exports)
        await assert.rejects(offer, { message: `WebRTC session ${offerRequest.sessionIdentifier} ended during ${step}, and its offer fails.` })
        await settle()

        assert.deepEqual(peers.map(peer => peer.connectionState).filter(state => state !== 'closed'), [])
        assert.equal(derivation.mock.callCount(), derived)
        assert.equal(derivedKeys().every(({ secret }) => zeroed(secret)), true)
      })
    }

    it('fails an offer that awaits a failed werift load, as a failed offer', async () => {
      const failure = new Error('The werift install is broken.')
      const { end, engine, request } = signaling()
      const offerRequest = request()

      loader.mock.mockImplementationOnce(async () => {
        throw failure
      })

      const rejection = await engine.createOffer(offerRequest).then(() => undefined, (error: unknown) => error as Error)

      assert.equal(rejection?.message, `WebRTC session ${offerRequest.sessionIdentifier} failed at the werift load, and its offer fails.`)
      assert.equal(rejection?.cause, failure)
      assert.equal(peers.length, 0)

      await end(offerRequest)
    })
  })

  describe('answer and transport', () => {
    it('hands werift the answer and its additional candidates without a candidate on an mDNS host', async () => {
      const prototype = await weriftPrototype()
      const apply = mock.method(prototype, 'setRemoteDescription', async () => undefined)
      const add = mock.method(prototype, 'addIceCandidate', async () => undefined)
      const { end, engine, offerRequest, peer } = await offered()
      // A host with a label after .local, which werift looks up by multicast DNS too, in the answer's text and in its additional candidates.
      const labelled = 'a=candidate:7 1 udp 2122317823 printer.local.example 50012 typ host'
      const labelledCandidate = { candidate: 'candidate:8 1 udp 2122317823 printer.local.example 50014 typ host', sdpMid: '0', sdpMLineIndex: 0 }

      await engine.acceptAnswer(offerRequest.sessionIdentifier, {
        sdpAnswer: ANSWER_SDP.replace(`${ANSWER_MDNS_LINE}\r\n`, `${ANSWER_MDNS_LINE}\r\n${labelled}\r\n`),
        additionalCandidates: [ROUTABLE_CANDIDATE, MDNS_CANDIDATE, labelledCandidate],
      })

      assert.deepEqual(callArguments(apply), [
        [
          {
            sdp: ANSWER_SDP.replace(`${ANSWER_MDNS_LINE}\r\n`, ''),
            type: 'answer',
          },
        ],
      ])
      assert.deepEqual(callArguments(add), [
        [ROUTABLE_CANDIDATE],
      ])

      const { remote } = await reofferSteps(peer)

      await engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: false },
      })

      assert.deepEqual(callArguments(remote), [
        [
          {
            sdp: REOFFER_SDP.replace(`${REOFFER_MDNS_LINE}\r\n`, ''),
            type: 'offer',
          },
        ],
      ])

      await end(offerRequest)
    })

    it('replays a DTLS record that arrives while its transport is new once, on the turn after the transport reports connecting', async () => {
      const { end, engine, offerRequest, peer } = await offered()
      const transport = peer.dtlsTransports[0]
      const { connection } = transport.iceTransport
      const record = Buffer.from([22, 0xFE, 0xFD, 0, 1, 2, 3])
      const heard = mock.fn()

      await answered(engine, offerRequest)
      connection.onData.execute(record)
      connection.onData.subscribe(heard)
      scriptTransport(transport, 'connecting')

      assert.equal(heard.mock.callCount(), 0)

      await settle()
      await settle()

      assert.deepEqual(callArguments(heard), [
        [record],
      ])

      await end(offerRequest)
    })

    it('keeps at most 8 early DTLS records and 16,384 octets, dropping and counting the rest, and holds nothing after its replay', async () => {
      const lines = captureDebug()
      const { end, engine, offerRequest, peer } = await offered()
      const transport = peer.dtlsTransports[0]
      const { connection } = transport.iceTransport
      const subscribers = connection.onData.length
      const records = Array.from({ length: 9 }, (_, index) => Buffer.alloc(100, 20 + index))
      const large = Buffer.alloc(16 * 1024, 23)
      const heard = mock.fn()

      await answered(engine, offerRequest)

      for (const record of [
        ...records,
        Buffer.from([0, 1, 0, 0]),
        large,
      ]) {
        connection.onData.execute(record)
      }

      connection.onData.subscribe(heard)
      scriptTransport(transport, 'connecting')
      await settle()
      await settle()

      assert.deepEqual(callArguments(heard).map(([record]) => record as Buffer), records.slice(0, 8))
      assert.ok(lines.some(line => line.includes(`WebRTC session ${offerRequest.sessionIdentifier} replays 8 early DTLS records, 2 dropped.`)))
      assert.equal(connection.onData.length, subscribers + 1)

      await end(offerRequest)
    })

    for (const { failure, script, warning } of [
      {
        failure: 'its connection fails',
        script: (peer: RTCPeerConnection) => peer.connectionStateChange.execute('failed'),
        warning: 'lost its connection. The session ends.',
      },
      {
        failure: 'a connected DTLS transport closes',
        script: (peer: RTCPeerConnection) => {
          peer.connectionStateChange.execute('connected')
          scriptTransport(peer.dtlsTransports[0], 'closed')
        },
        warning: 'had its DTLS transport closed. The session ends.',
      },
      {
        failure: 'its DTLS transport and connection fail',
        script: (peer: RTCPeerConnection) => {
          scriptTransport(peer.dtlsTransports[0], 'failed')
          peer.connectionStateChange.execute('failed')
        },
        // werift turns the connection failed inside the transport's own pass: the connection's route is the one that ends the session.
        warning: 'lost its connection. The session ends.',
      },
    ]) {
      it(`ends a session once through the signaling class with one warning when ${failure}, closing its connection and zeroing its key`, async () => {
        const warn = mock.method(console, 'warn', () => undefined)
        const { ends, engine, offer, offerRequest, peer } = await offered()
        const { sessionIdentifier } = offerRequest

        await answered(engine, offerRequest)
        script(peer)
        await settle()

        assert.deepEqual(callArguments(ends), [
          [SENSOR_UUID, sessionIdentifier],
        ])
        assert.deepEqual(callArguments(warn), [
          [`WebRTC session ${sessionIdentifier} ${warning}`],
        ])
        assert.equal(peer.connectionState, 'closed')
        assert.equal(zeroed(offer.sframeConfiguration?.key ?? Buffer.alloc(1, 1)), true)
      })
    }

    it('ends nothing again at the engine\'s own teardown, whose close sets the DTLS transport closed', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const { end, ends, engine, offerRequest, peer } = await offered()
      const transport = peer.dtlsTransports[0]

      await answered(engine, offerRequest)
      peer.connectionStateChange.execute('connected')
      await end(offerRequest)
      await settle()

      assert.equal(transport.state, 'closed')
      assert.equal(ends.mock.callCount(), 1)
      assert.equal(warn.mock.callCount(), 0)
    })

    it('rejects an answer whose apply fails, and cuts one whose apply never settles at 2 seconds', async () => {
      const prototype = await weriftPrototype()
      const failure = new Error('The apply failed.')
      const apply = mock.method(prototype, 'setRemoteDescription')
      apply.mock.mockImplementationOnce(async () => {
        throw failure
      })
      const failing = await offered()
      const rejection = await failing.engine.acceptAnswer(failing.offerRequest.sessionIdentifier, { sdpAnswer: ANSWER_SDP, additionalCandidates: [] })
        .then(() => undefined, (error: unknown) => error as Error)

      assert.equal(rejection?.message, `WebRTC session ${failing.offerRequest.sessionIdentifier} failed at the answer's apply, and its answer fails.`)
      assert.equal(rejection?.cause, failure)

      const stuck = await offered()

      apply.mock.mockImplementation(async () => new Promise(() => undefined))
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      const accepting = stuck.engine.acceptAnswer(stuck.offerRequest.sessionIdentifier, { sdpAnswer: ANSWER_SDP, additionalCandidates: [] })

      void accepting.catch(() => undefined)

      await fakeTime.advanceAsync(CALL_TIMEOUT)
      await assert.rejects(accepting, {
        message: `The answer of WebRTC session ${stuck.offerRequest.sessionIdentifier} was cut at the answer's apply by its budget of 2 seconds.`,
      })
      fakeTime.uninstall()
      await failing.end(failing.offerRequest)
      await stuck.end(stuck.offerRequest)
    })

    it('ends a session whose connection has not connected 30 seconds after its accepted answer once, with one warning, and leaves one that connects', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const late = await offered()
      const prompt = await offered()

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      await answered(late.engine, late.offerRequest)
      await answered(prompt.engine, prompt.offerRequest)
      await fakeTime.advanceAsync(CONNECT_TIMEOUT - 1000)
      prompt.peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(999)

      assert.equal(late.ends.mock.callCount(), 0)

      // Every tier the connected session joined hands over pictures through the wait, which keeps each demand inside its silence bounds and leaves the
      // connect bound alone to end a session.
      await fakeTime.advanceAsync(1)
      await keepStreaming(streamsOf(prompt.delegate), CONNECT_TIMEOUT, { advance: advanceAsync })

      assert.deepEqual(callArguments(late.ends), [
        [SENSOR_UUID, late.offerRequest.sessionIdentifier],
      ])
      assert.equal(prompt.ends.mock.callCount(), 0)
      assert.deepEqual(callArguments(warn), [
        [
          `WebRTC session ${late.offerRequest.sessionIdentifier} did not connect within 30 seconds of its accepted answer. The session ends.`,
        ],
      ])

      fakeTime.uninstall()
      await prompt.end(prompt.offerRequest)
    })

    it('arms no bound for a session whose connection reported connected before its answer\'s apply settled and then dropped', async () => {
      const prototype = await weriftPrototype()
      const held = deferred()
      const { delegate, end, ends, engine, offerRequest, peer } = await offered()

      mock.method(prototype, 'setRemoteDescription').mock.mockImplementationOnce(() => held.promise)
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      const accepted = engine.acceptAnswer(offerRequest.sessionIdentifier, { sdpAnswer: ANSWER_SDP, additionalCandidates: [] })

      await settle()
      peer.connectionStateChange.execute('connected')
      peer.connectionStateChange.execute('disconnected')
      held.resolve()
      await accepted
      // Every tier the session joined as it connected hands over pictures through the wait, which keeps each demand inside its silence bounds.
      await keepStreaming(streamsOf(delegate), CONNECT_TIMEOUT * 2, { advance: advanceAsync })

      assert.equal(ends.mock.callCount(), 0)

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('warns nothing of the bound for a session the signaling class ends before it, ending it once and leaving no listener on the bound', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const { end, ends, engine, offerRequest } = await offered()

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      await answered(engine, offerRequest)

      const standIn = AbortSignal.timeout as Mock<typeof AbortSignal.timeout>
      const bound = callArguments(standIn).findIndex(([delay]) => delay === CONNECT_TIMEOUT)
      const signal = standIn.mock.calls[bound].result as AbortSignal

      assert.equal(getEventListeners(signal, 'abort').length, 1)

      await fakeTime.advanceAsync(CONNECT_TIMEOUT / 3)

      const ending = end(offerRequest)

      await fakeTime.advanceAsync(CALL_TIMEOUT)
      await ending

      assert.equal(getEventListeners(signal, 'abort').length, 0)

      await fakeTime.advanceAsync(CONNECT_TIMEOUT)

      assert.equal(ends.mock.callCount(), 1)
      assert.equal(warn.mock.callCount(), 0)
    })

    it('logs the throw of a subscriber\'s work and throws nothing into werift', async () => {
      const error = mock.method(console, 'error', () => undefined)
      mock.method(console, 'warn', () => undefined)
      const { end, ends, engine, offerRequest, peer } = await offered()

      await answered(engine, offerRequest)
      ends.mock.mockImplementationOnce(() => {
        throw new Error('The signaling class failed.')
      })

      assert.doesNotThrow(() => peer.connectionStateChange.execute('failed'))

      const line = onlyArgument(error)
      assert.ok(line.includes('The WebRTC engine failed to handle a connection state for WebRTC session '
        + `${offerRequest.sessionIdentifier}: Error: The signaling class failed.`))

      await end(offerRequest)
    })

    it('logs once a route\'s call of the signaling class that rejects, leaving no rejection unhandled', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const failure = new Error('The signaling class failed to end the session.')
      const unhandled = mock.fn()
      const { end, ends, engine, offerRequest, peer } = await offered()

      mock.method(console, 'warn', () => undefined)
      await answered(engine, offerRequest)
      ends.mock.mockImplementationOnce(async () => {
        throw failure
      })
      process.on('unhandledRejection', unhandled)

      try {
        peer.connectionStateChange.execute('failed')
        await settle()
        await settle()

        assert.equal(ends.mock.callCount(), 1)

        const line = onlyArgument(error)
        assert.ok(line.includes(`The WebRTC engine failed to end WebRTC session ${offerRequest.sessionIdentifier}: `
          + 'Error: The signaling class failed to end the session.'))
        assert.equal(unhandled.mock.callCount(), 0)
      } finally {
        process.off('unhandledRejection', unhandled)
      }

      await end(offerRequest)
    })

    for (const { site, failing } of [
      {
        // The route that ends a session whose connection fails, with the view's own problem.
        failing: false,
        site: 'a route that ends its session',
      },
      {
        // The same route, the signaling class throwing inside it. The subscriber's work fails and its guard reports the engine's own failure after the
        // view's problem.
        failing: true,
        site: 'a subscriber\'s work that throws',
      },
    ]) {
      it(`raises each problem of its kind and level naming the sensor and the session for ${site}`, async () => {
        const { problems, reporter } = heardProblems()
        const thrown = new Error('The signaling class failed.')
        const { end, ends, engine, offerRequest, peer } = await offered({ reporter })
        const { sessionIdentifier } = offerRequest

        await answered(engine, offerRequest)

        if (failing) {
          ends.mock.mockImplementationOnce(() => {
            throw thrown
          })
        }

        peer.connectionStateChange.execute('failed')
        await settle()

        // Each problem is read whole, its sentence's wording aside, and a field it gains or loses is read too.
        const [viewSentence, engineSentence] = problems.map(({ sentence }) => sentence)
        const viewFailed = {
          accessoryUUID: CALLER_ACCESSORY_UUID,
          kind: 'view-failed',
          level: 'warning',
          sensorUUID: SENSOR_UUID,
          sentence: viewSentence,
          sessionIdentifier,
        }
        const engineFailed = {
          accessoryUUID: CALLER_ACCESSORY_UUID,
          error: thrown,
          kind: 'library-failure',
          level: 'error',
          sensorUUID: SENSOR_UUID,
          sentence: engineSentence,
          sessionIdentifier,
        }

        assert.deepEqual(problems, [
          viewFailed,
          ...(failing
            ? [engineFailed]
            : []),
        ])
        assert.ok(problems.every(({ sentence }) => typeof sentence === 'string'))

        await end(offerRequest)
      })
    }

    it('hands each connection it builds the fixed options, host candidates of both families among them, before the loopback class binds it', async () => {
      const { end, offerRequest } = await offered()

      assert.notEqual(peers.length, 0)
      // The partial form takes a longer list for a shorter one, and any ICE server for none, which leaves the lists to a check of their own.
      assert.deepEqual(configs.map(config => config?.iceServers), peers.map(() => []))
      assert.partialDeepStrictEqual(configs, peers.map(() => ({
        bundlePolicy: 'max-bundle',
        certificateScope: 'standard',
        iceUseDefaultStunServer: false,
        iceUseIpv6: true,
        keyFrameRequestRouting: 'standard',
      })))

      await end(offerRequest)
    })

    it('replays nothing for a session torn down while the replay of its early DTLS records is pending', async () => {
      const { end, engine, offerRequest, peer } = await offered()
      const transport = peer.dtlsTransports[0]
      const { connection } = transport.iceTransport
      const heard = mock.fn()

      await answered(engine, offerRequest)
      connection.onData.execute(Buffer.from([22, 0xFE, 0xFD, 0, 1, 2, 3]))
      connection.onData.subscribe(heard)
      scriptTransport(transport, 'connecting')
      await end(offerRequest)
      await settle()
      await settle()

      assert.equal(heard.mock.callCount(), 0)
    })

    it('keeps no early record whose first octet passes 63, the last octet RFC 7983 gives a DTLS record', async () => {
      const { end, engine, offerRequest, peer } = await offered()
      const transport = peer.dtlsTransports[0]
      const { connection } = transport.iceTransport
      const records = [63, 64, 127, 128].map(first => Buffer.from([first, 0xFE, 0xFD, 0]))
      const heard = mock.fn()

      await answered(engine, offerRequest)

      for (const record of records) {
        connection.onData.execute(record)
      }

      connection.onData.subscribe(heard)
      scriptTransport(transport, 'connecting')
      await settle()
      await settle()

      assert.deepEqual(callArguments(heard).map(([record]) => record as Buffer), records.slice(0, 1))

      await end(offerRequest)
    })

    it('holds no subscriber on a DTLS transport\'s state once its session\'s teardown has run, before werift closes the transport', async () => {
      const prototype = await weriftPrototype()
      const { end, engine, offerRequest, peer } = await offered()
      const transport = peer.dtlsTransports[0]
      const subscribers = transport.onStateChange.length

      await answered(engine, offerRequest)

      assert.ok(transport.onStateChange.length > subscribers)

      // The connection's close is held: werift's own close, which drops every subscriber of the transport, leaves the count to the engine's teardown.
      mock.method(prototype, 'close', async () => undefined)
      await end(offerRequest)

      assert.equal(transport.onStateChange.length, subscribers)
    })

    it('starts no tier at a report of connected for a session whose end has begun', async () => {
      const { delegate, end, engine, offerRequest, peer } = await offered()

      await answered(engine, offerRequest)

      const ending = end(offerRequest)

      peer.connectionStateChange.execute('connected')
      await ending
      await settle()

      assert.equal(delegate.tierDemandStarted.mock.callCount(), 0)
    })
  })

  describe('media', () => {
    it('joins every tier at connected and sends each frame after it sealed whole through its tier\'s sender, none released before', async () => {
      const { delegate, end, offer, offerRequest, peer, sent, ssrcs, table } = await sending()

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })

      const key = Buffer.from(offer.sframeConfiguration?.key ?? Buffer.alloc(0))
      const placed: number[] = []
      const watching = table.joinFrames(table.videoTiers.get(1)!, 'video', rowHolder(), {
        take: (_frame, timestamp) => placed.push(timestamp),
      })

      await settle()

      const stream = streamOf(delegate, 1)

      // A picture and a sound released before the view connects, and after the connect a keyframe and a picture after it. The picture reaches no
      // consumer, since none has been sent a keyframe, and the sound, which a consumer joined then would be sent at once, reaches none, since the view
      // joins its tiers only at connected.
      writeTierFrame(stream, 'video', {
        data: picture(500, 1),
        time: 0,
      })
      writeTierFrame(stream, 'audio', {
        data: Buffer.alloc(60, 9),
        time: 0,
      })
      await fakeTime.advanceAsync(0)
      peer.connectionStateChange.execute('connected')
      await settle()

      assert.equal(sent.length, 0)
      assert.deepEqual(callArguments(delegate.tierDemandStarted).map(([stream]) => stream.tier.id), [1, 2, 3])

      const frames = [
        withParameterSets(picture(3000, 2)),
        picture(40, 3),
      ]

      writeTierFrame(stream, 'video', { data: frames[0], keyframe: true, time: 33333 })
      writeTierFrame(stream, 'video', { data: frames[1], time: 66667 })
      await fakeTime.advanceAsync(67)

      const packets = sent.filter(({ ssrc }) => ssrc === ssrcs[0])
      const first = packets[0].packet.header.sequenceNumber

      assert.equal(sent.length, packets.length)
      assert.deepEqual(packets.map(({ packet }) => packet.header.marker), [false, false, true, true])
      assert.deepEqual(packets.map(({ packet }) => packet.header.sequenceNumber), [0, 1, 2, 3].map(step => (first + step) % 0x10000))
      assert.deepEqual(packets.map(({ packet }) => packet.header.timestamp), [
        placed[0],
        placed[0],
        placed[0],
        placed[1],
      ].map(timestamp => timestamp >>> 0))
      assert.equal(packets.every(({ packet }) => packet.header.payloadType === 99 && packet.payload.length <= 1088), true)
      assert.deepEqual([
        packets.slice(0, 3),
        packets.slice(3),
      ].map(ciphertextOf).map(ciphertext => openSFrameReference({
        ciphertext,
        sessionKey: key,
        ssrc: ssrcs[0],
        suite: 6,
        tagLength: 10,
      })), frames)

      watching.release()
      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('takes a view\'s sound from the sensor\'s best tier, a tie of pixels going to the higher bitrate, sent under the audio tier\'s payload type and sealed '
      + 'as sound', async () => {
      const { delegate, end, offer, offerRequest, peer, sent, ssrcs, table } = await sending({ tiers: LATER_BEST_TIERS })

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })

      const key = Buffer.from(offer.sframeConfiguration?.key ?? Buffer.alloc(0))

      peer.connectionStateChange.execute('connected')
      await settle()

      // Each tier's stream carries a sound of its own, which only the best tier's reaches the view.
      for (const tierId of [1, 2, 3]) {
        writeTierFrame(streamOf(delegate, tierId), 'audio', {
          data: Buffer.alloc(60, tierId),
          time: 0,
        })
      }

      await fakeTime.advanceAsync(0)

      assert.equal(table.soundTier.tierId, 3)
      assert.deepEqual(Array.from(table.offeredTiers.values()).map((tier, index) => [
        tier.encoding === LATER_BEST_TIERS.videoStreamTiers.tiers[index],
        tier.encoding === LATER_BEST_TIERS.encodings.get(tier.tierId),
      ]), [
        [true, true],
        [true, true],
        [true, true],
      ])
      assert.deepEqual(sent.map(({ ssrc }) => ssrc), [ssrcs[3]])
      assert.deepEqual(sent.map(({ packet }) => packet.header.payloadType), [110])
      assert.deepEqual(sent.map(({ sentPayload }) => sentPayload[0]), [0xC0])
      assert.deepEqual(sent.map(packet => openSFrameReference({
        ciphertext: ciphertextOf([packet]),
        sessionKey: key,
        ssrc: ssrcs[3],
        suite: 8,
        tagLength: 4,
      })), [
        Buffer.alloc(60, 3),
      ])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('takes a view\'s sound from the sound tier of a shared sensor recorded on a tier that is not its best, and none from the best tier\'s Opus, '
      + 'which the best tier\'s stream reads as none', async () => {
      const tiers = sharedTiers(2)
      const { delegate, end, offer, offerRequest, peer, sent, ssrcs, table } = await sending({ tiers })

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })

      const key = Buffer.from(offer.sframeConfiguration?.key ?? Buffer.alloc(0))

      peer.connectionStateChange.execute('connected')
      await settle()

      // Each tier's stream carries a sound of its own, which only the sound tier's reaches the view.
      for (const tierId of [1, 2, 3]) {
        writeTierFrame(streamOf(delegate, tierId), 'audio', {
          data: Buffer.alloc(60, tierId),
          time: 0,
        })
      }

      await fakeTime.advanceAsync(0)

      assert.equal(table.soundTier.tierId, 2)
      assert.deepEqual([1, 2, 3].map(tierId => table.videoTiers.get(tierId)!.buffer.tracks?.audio !== undefined), [false, true, false])
      assert.deepEqual(sent.map(({ ssrc }) => ssrc), [ssrcs[3]])
      assert.deepEqual(sent.map(packet => openSFrameReference({
        ciphertext: ciphertextOf([packet]),
        sessionKey: key,
        ssrc: ssrcs[3],
        suite: 8,
        tagLength: 4,
      })), [
        Buffer.alloc(60, 2),
      ])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('takes a view\'s sound from a shared sensor\'s tier no viewer is offered where it is the served tier, its demand raised for the view, and offers no '
      + 'layer of it', async () => {
      const tiers = recordedAloneTiers()
      const { delegate, end, offer, offerRequest, peer, sent, ssrcs, table } = await sending({ tiers })

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })

      const key = Buffer.from(offer.sframeConfiguration?.key ?? Buffer.alloc(0))

      peer.connectionStateChange.execute('connected')
      await settle()

      writeTierFrame(streamOf(delegate, 4), 'audio', {
        data: Buffer.alloc(60, 4),
        time: 0,
      })
      await fakeTime.advanceAsync(0)

      assert.deepEqual([
        table.soundTier.tierId,
        table.offeredTiers.has(4),
        streamsOf(delegate, 4).map(({ reason }) => reason),
      ], [
        4,
        false,
        ['view'],
      ])
      assert.deepEqual(sent.map(packet => openSFrameReference({
        ciphertext: ciphertextOf([packet]),
        sessionKey: key,
        ssrc: ssrcs[3],
        suite: 8,
        tagLength: 4,
      })), [
        Buffer.alloc(60, 4),
      ])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('places the best tier\'s picture and a sound written a fragment after it on one run, at their presentation times\' distance, each at its own '
      + 'rate', async () => {
      const { delegate, end, offerRequest, peer, sent, ssrcs, table } = await sending()

      // The row reads the steady clock through its own spies: the mock clock runs the pacer's timer alone.
      fakeTime.install({
        fake: ['setTimeout'],
      })
      peer.connectionStateChange.execute('connected')
      await settle()

      const { clock } = table.videoTiers.get(1)!.context
      const stream = callArguments(delegate.tierDemandStarted).find(([started]) => started.tier.id === 1)![0]
      const timestamps = (ssrc: number): number[] => sent.filter(packet => packet.ssrc === ssrc).map(({ packet }) => packet.header.timestamp)
      const moment = performance.now()

      // A fragment of a keyframe alone decoded at 1 s, and half a second later a fragment of the next picture and a sound presented at 1.02 s.
      const now = mock.method(performance, 'now', () => moment)
      stream.write(tierStreamInitialization())
      stream.write(tierStreamFragment({
        picture: [
          pictureSample(withParameterSets(picture(300, 1)), true),
        ],
        pictureTime: 90000n,
      }))
      await fakeTime.advanceAsync(0)
      now.mock.mockImplementation(() => moment + 500)
      stream.write(tierStreamFragment({
        picture: [
          pictureSample(picture(300, 2)),
        ],
        pictureTime: 93000n,
        sound: [
          soundSample(Buffer.alloc(60, 3)),
        ],
        soundTime: 48960n,
      }))
      await fakeTime.advanceAsync(0)
      now.mock.restore()

      // The run opened at the first picture's arrival: the sound stands 20 ms of its own ticks after that moment, not at its own arrival.
      assert.deepEqual([
        timestamps(ssrcs[0]),
        timestamps(ssrcs[3]),
      ], [
        [
          clock.timestamp('video', moment),
          clock.timestamp('video', moment) + 3000,
        ].map(timestamp => timestamp >>> 0),
        [
          (clock.timestamp('audio', moment) + 960) >>> 0,
        ],
      ])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('sends a view from away no sound while the camera\'s Microphone is muted and its picture all the while, and unmuted the next sound at the timestamp '
      + 'the clock gives it, unmarked, as if none were withheld', async () => {
      const { delegate, end, offerRequest, peer, sent, ssrcs, table } = await sending()

      // The row reads the steady clock through its own spies: the mock clock runs the pacer's timer alone.
      fakeTime.install({
        fake: ['setTimeout'],
      })
      peer.connectionStateChange.execute('connected')
      await settle()

      const { clock } = table.videoTiers.get(1)!.context
      const stream = streamOf(delegate, 1)
      const headers = (ssrc: number): { marker: boolean, timestamp: number }[] => sent.filter(packet => packet.ssrc === ssrc)
        .map(({ packet: { header: { marker, timestamp } } }) => ({ marker, timestamp }))
      // The run opens at a whole millisecond, which is why its second sound falls due exactly 20 ms later: on a fractional moment that sum can round up, which
      // arms the pacer's timer a millisecond past the row's 20 ms step and sends that sound once the mute is off.
      const moment = Math.ceil(performance.now())

      table.muteMicrophone(true)

      // A fragment of a keyframe decoded at 1 s with sounds presented with it and 20 ms after it opens the run, the run's first sound among those the mute
      // holds back, and once the mute is off a fragment of the next picture and a sound presented at 1.04 s.
      const now = mock.method(performance, 'now', () => moment)
      stream.write(tierStreamInitialization())
      stream.write(tierStreamFragment({
        picture: [
          pictureSample(withParameterSets(picture(300, 1)), true),
        ],
        pictureTime: 90000n,
        sound: [
          soundSample(Buffer.alloc(60, 1)),
          soundSample(Buffer.alloc(60, 2)),
        ],
        soundTime: 48000n,
      }))
      await fakeTime.advanceAsync(0)
      now.mock.mockImplementation(() => moment + 500)
      await fakeTime.advanceAsync(20)

      assert.deepEqual([
        headers(ssrcs[0]).length,
        headers(ssrcs[3]),
      ], [1, []])

      table.muteMicrophone(false)
      stream.write(tierStreamFragment({
        picture: [
          pictureSample(picture(300, 2)),
        ],
        pictureTime: 93000n,
        sound: [
          soundSample(Buffer.alloc(60, 3)),
        ],
        soundTime: 49920n,
      }))
      // The sound falls due by its own decode time, 7 ms after the fragment's picture.
      now.mock.mockImplementation(() => moment + 510)
      await fakeTime.advanceAsync(10)
      now.mock.restore()

      // The sound sent is the one written once the mute was off, 40 ms of its own ticks after the moment the run opened at, and it carries no marker, since
      // the run's first sound was placed as the mute held it back.
      assert.deepEqual([
        headers(ssrcs[0]).length,
        headers(ssrcs[3]),
      ], [
        2,
        [
          {
            marker: false,
            timestamp: (clock.timestamp('audio', moment) + 1920) >>> 0,
          },
        ],
      ])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('hands a view the picture and the sound the plugin writes inside the best tier\'s start, in a turn after every join of the view', async () => {
      const { delegate, end, offer, offerRequest, peer, sent, ssrcs } = await sending()

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })

      const key = Buffer.from(offer.sframeConfiguration?.key ?? Buffer.alloc(0))

      // The view's picture join raises the best tier's demand before its sound join, and the plugin writes inside that start.
      delegate.tierDemandStarted.mock.mockImplementation(async (stream) => {
        if (stream.tier.id === 1) {
          stream.write(tierStreamInitialization())
          stream.write(tierStreamFragment({
            picture: [
              pictureSample(withParameterSets(picture(300, 1)), true),
            ],
            sound: [
              soundSample(Buffer.alloc(60, 2)),
            ],
          }))
        }
      })
      peer.connectionStateChange.execute('connected')

      assert.deepEqual(sent, [])

      await settle()
      await fakeTime.advanceAsync(0)

      assert.ok(sent.some(({ ssrc }) => ssrc === ssrcs[0]))
      assert.deepEqual(sent.filter(({ ssrc }) => ssrc === ssrcs[3]).map(packet => openSFrameReference({
        ciphertext: ciphertextOf([packet]),
        sessionKey: key,
        ssrc: ssrcs[3],
        suite: 8,
        tagLength: 4,
      })), [
        Buffer.alloc(60, 2),
      ])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('sends an audio frame as one payload behind 0xC0, marked when it opens a run', async () => {
      const { delegate, end, offer, offerRequest, peer, sent, ssrcs } = await sending()
      const key = Buffer.from(offer.sframeConfiguration?.key ?? Buffer.alloc(0))
      const frames = [
        Buffer.alloc(60, 7),
        Buffer.alloc(80, 8),
      ]

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      peer.connectionStateChange.execute('connected')
      await settle()

      const stream = streamOf(delegate, 1)

      writeTierFrame(stream, 'audio', { data: frames[0], time: 0 })
      writeTierFrame(stream, 'audio', { data: frames[1], time: 20000 })
      await fakeTime.advanceAsync(0)

      const packets = sent.filter(({ ssrc }) => ssrc === ssrcs[3])

      assert.deepEqual(packets.map(({ packet }) => packet.header.marker), [true, false])
      assert.deepEqual(packets.map(({ sentPayload }) => sentPayload[0]), [0xC0, 0xC0])
      assert.deepEqual(packets.map(({ packet }) => packet.header.payloadType), [110, 110])
      assert.deepEqual(packets.map(packet => openSFrameReference({
        ciphertext: ciphertextOf([packet]),
        sessionKey: key,
        ssrc: ssrcs[3],
        suite: 8,
        tagLength: 4,
      })), frames)

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('sends a stream\'s first packet at the sequence number its draw answered and each packet after it one more, wrapping to 0', async () => {
      // Every stream of the session draws the range's last sequence number, and the second packet of each stream wraps.
      const draw = firstSequence as Mock<typeof firstSequence>

      draw.mock.mockImplementation(() => SEQUENCE_RANGE - 1)

      afterRow(() => {
        draw.mock.restore()
      })

      const { delegate, end, offerRequest, peer, sent, ssrcs } = await sending()
      const sequences = (ssrc: number): number[] => sent.filter(packet => packet.ssrc === ssrc).map(({ packet }) => packet.header.sequenceNumber)

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      peer.connectionStateChange.execute('connected')
      await settle()

      const stream = streamOf(delegate, 1)

      writeTierFrame(stream, 'video', {
        data: withParameterSets(picture(2000, 1)),
        keyframe: true,
        time: 0,
      })
      writeTierFrame(stream, 'audio', {
        data: Buffer.alloc(60, 2),
        time: 0,
      })
      writeTierFrame(stream, 'audio', {
        data: Buffer.alloc(60, 3),
        time: 20000,
      })
      await fakeTime.advanceAsync(20)

      assert.deepEqual(sequences(ssrcs[0]), [SEQUENCE_RANGE - 1, 0])
      assert.deepEqual(sequences(ssrcs[3]), [SEQUENCE_RANGE - 1, 0])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('runs each stream\'s count from zero across a keyframe request and a discontinuity', async () => {
      const { delegate, end, offerRequest, peer, sent, ssrcs } = await sending()

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      peer.connectionStateChange.execute('connected')
      await settle()

      const stream = streamOf(delegate, 2)

      writeTierFrame(stream, 'video', {
        data: withParameterSets(picture(100, 1)),
        keyframe: true,
        time: 0,
      })
      await fakeTime.advanceAsync(0)
      peer.getSenders()[1].onKeyFrameRequest.execute('pli')
      writeTierFrame(stream, 'video', {
        data: picture(100, 2),
        time: 33333,
      })
      await fakeTime.advanceAsync(34)
      writeTierFrame(stream, 'video', {
        data: withParameterSets(picture(100, 3)),
        keyframe: true,
        time: 5000000,
        discontinuity: true,
      })
      await fakeTime.advanceAsync(0)
      writeTierFrame(stream, 'video', {
        data: picture(100, 4),
        time: 5033333,
      })
      await fakeTime.advanceAsync(34)

      // The request finds the stream's keyframe released and opens the stream again from it. The stream seals that keyframe a second time, its count
      // running on across the answer and the discontinuity.
      assert.deepEqual(sent.filter(({ ssrc }) => ssrc === ssrcs[1]).map(packet => counterOf(ciphertextOf([packet]))), [0n, 1n, 2n, 3n, 4n])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('opens the picture stream of the one tier whose sender reports a lost picture again from its latest keyframe released, each frame sealed at the '
      + 'stream\'s next count, while another tier\'s stream takes the live releases alone, and nothing after the session\'s end',
    async () => {
      const { delegate, end, offerRequest, peer, sent, ssrcs } = await sending()
      const take = mock.method(EngineStream.prototype, 'take')

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(0)

      // Tiers 1 and 2 each release a keyframe and a picture after it, every frame one packet, and after tier 2's sender reports a lost picture, a picture
      // written to each moves the live edge.
      const write = (time: number, keyframe = false): void => {
        for (const tierId of [1, 2]) {
          writeTierFrame(streamOf(delegate, tierId), 'video', {
            data: picture(100, tierId),
            keyframe,
            time,
          })
        }
      }

      write(0, true)
      write(33333)
      await fakeTime.advanceAsync(50)

      peer.getSenders()[1].onKeyFrameRequest.execute('pli')
      write(66667)
      await fakeTime.advanceAsync(50)

      const live = handed(take, 1)
      const answered = handed(take, 2)

      assert.deepEqual(live.map(({ time }) => time), [0, 33, 67])
      assert.deepEqual(answered, [
        ...answered.slice(0, 2),
        ...[0, 100 / 3, 200 / 3].map(distance => ({
          time: Math.round(distance),
          timestamp: openingStamp(answered[1].timestamp, distance),
        })),
      ])
      assert.deepEqual(sent.filter(({ ssrc }) => ssrc === ssrcs[1]).map(packet => counterOf(ciphertextOf([packet]))), [0n, 1n, 2n, 3n, 4n])

      fakeTime.uninstall()
      await end(offerRequest)

      // After the session's end a report on the sender reaches nothing.
      const taken = take.mock.callCount()

      assert.doesNotThrow(() => peer.getSenders()[1].onKeyFrameRequest.execute('pli'))
      assert.equal(take.mock.callCount(), taken)
    })

    it('writes one debug line for each of a picture stream\'s keyframe requests, naming the session, its video tier and what the request came to',
      async () => {
        const { delegate, end, offerRequest, peer } = await sending()

        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        fakeTimeoutSignals()
        peer.connectionStateChange.execute('connected')
        await fakeTime.advanceAsync(0)

        const lines = captureDebug()

        // Tier 2's sender reports a lost picture before its stream writes a keyframe, and twice once the keyframe is released.
        peer.getSenders()[1].onKeyFrameRequest.execute('pli')
        writeTierFrame(streamOf(delegate, 2), 'video', {
          data: picture(100, 2),
          keyframe: true,
          time: 0,
        })
        await fakeTime.advanceAsync(50)
        peer.getSenders()[1].onKeyFrameRequest.execute('pli')
        peer.getSenders()[1].onKeyFrameRequest.execute('pli')

        assert.deepEqual(lines.filter(line => line.includes('takes a keyframe request')), [
          'no keyframe kept',
          'answered',
          'answered from this keyframe already',
        ].map(outcome => `WebRTC session ${offerRequest.sessionIdentifier} takes a keyframe request on video tier 2: ${outcome}.`))

        fakeTime.uninstall()
        await end(offerRequest)
      })

    it('answers a picture stream level after its join\'s opening at its first request, passes by a second that finds the keyframe it was answered from, '
      + 'and answers a request after the next keyframe\'s release and one after a restart\'s keyframe from each', async () => {
      const { delegate, end, offerRequest, peer, table } = await sending()
      const take = mock.method(EngineStream.prototype, 'take')

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      // The library holds tier 2, whose stream releases a keyframe and a picture before the session connects. The session's picture stream of tier 2
      // joins with an opening from that keyframe. Each frame written falls due as it arrives.
      table.hold(table.videoTiers.get(2)!, rowHolder(), 'recording')
      await fakeTime.advanceAsync(0)

      const stream = streamOf(delegate, 2)
      let seed = 0
      let read = 0
      const write = async (time: number, { discontinuity = false, keyframe = false } = {}): Promise<void> => {
        writeTierFrame(stream, 'video', {
          data: picture(100, ++seed),
          discontinuity,
          keyframe,
          time,
        })
        await fakeTime.advanceAsync(40)
      }
      // The frames the stream was handed since the last reading.
      const since = (): number => {
        const count = handed(take, 2).length - read

        read += count

        return count
      }
      // A viewer's request, and the turn a millisecond after it that takes its opening's start.
      const request = async (): Promise<void> => {
        peer.getSenders()[1].onKeyFrameRequest.execute('pli')
        await fakeTime.advanceAsync(1)
      }

      await write(0, { keyframe: true })
      await write(33333)
      peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(1)
      await write(66667)

      const steps = [
        since(),
      ]

      await request()
      await write(100000)
      steps.push(since())
      await request()
      await write(133333)
      steps.push(since())
      await write(166667, { keyframe: true })
      steps.push(since())
      await request()
      await write(200000)
      steps.push(since())
      await write(5000000, { discontinuity: true, keyframe: true })
      steps.push(since())
      await request()
      await write(5033333)
      steps.push(since())

      // The join's opening, the first answer's stretch, a request passed by, the next keyframe live, its answer, the restart's keyframe live and its answer.
      assert.deepEqual(steps, [3, 4, 1, 1, 2, 1, 2])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('answers a request where the buffer keeps a keyframe released and a newer one not yet released from the released one', async () => {
      const { delegate, end, offerRequest, peer, table } = await sending()
      const take = mock.method(EngineStream.prototype, 'take')

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      table.videoTiers.get(2)!.buffer.span = 5000
      peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(0)

      const stream = streamOf(delegate, 2)

      // A keyframe and a picture released, and a keyframe timed a second ahead of its arrival, which the buffer keeps beside them while the pacer holds it.
      writeTierFrame(stream, 'video', {
        data: picture(100, 1),
        keyframe: true,
        time: 0,
      })
      writeTierFrame(stream, 'video', {
        data: picture(100, 2),
        time: 33333,
      })
      await fakeTime.advanceAsync(50)
      writeTierFrame(stream, 'video', {
        data: picture(100, 3),
        keyframe: true,
        time: 1000000,
      })
      await fakeTime.advanceAsync(10)

      const before = handed(take, 2).length

      peer.getSenders()[1].onKeyFrameRequest.execute('pli')
      await fakeTime.advanceAsync(1100)

      assert.deepEqual(handed(take, 2).slice(before).map(({ time }) => time), [0, 33, 1000])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('counts the keyframe an answer\'s opening carries on to as the one its stream was answered from, passing by a request once level that finds it',
      async () => {
        const { delegate, end, offerRequest, peer, table } = await sending()
        const take = mock.method(EngineStream.prototype, 'take')
        // The timestamp each picture of tier 2 was placed at, by its time in milliseconds, which a frame consumer of the live releases is handed.
        const placed = new Map<number, number>()

        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        fakeTimeoutSignals()
        peer.connectionStateChange.execute('connected')
        await fakeTime.advanceAsync(0)
        table.joinFrames(table.videoTiers.get(2)!, 'video', rowHolder(), {
          take: (frame, timestamp) => placed.set(Math.round(frame.time / 1000), timestamp),
        })

        const stream = streamOf(delegate, 2)
        let seed = 0
        const write = async (time: number, keyframe = false): Promise<void> => {
          writeTierFrame(stream, 'video', {
            data: picture(100, ++seed),
            keyframe,
            time,
          })
          await fakeTime.advanceAsync(40)
        }
        // A viewer's request, and the turn a millisecond after it that takes its opening's start.
        const request = async (): Promise<void> => {
          peer.getSenders()[1].onKeyFrameRequest.execute('pli')
          await fakeTime.advanceAsync(1)
        }

        await write(0, true)
        await write(33333)

        // An answer's opening from the first keyframe, which a keyframe falling due as it arrives lets go of: the opening carries on from it, and a picture
        // written after it moves the live edge past the keyframe and itself.
        const answered = handed(take, 2).length

        await request()
        await write(66667, true)
        await write(100000)

        const passed = handed(take, 2).length

        await request()
        await write(133333)

        // The answer's opening hands the keyframe it carried on to and the picture after it on the opening's own timestamps, and the request that finds that
        // keyframe leaves the stream the live release alone, at its placement.
        assert.deepEqual([
          handed(take, 2).slice(answered, passed),
          handed(take, 2).slice(passed),
        ], [
          [0, 100 / 3].map(distance => ({
            time: Math.round(200 / 3 + distance),
            timestamp: openingStamp(placed.get(67)!, distance),
          })),
          [
            {
              time: 133,
              timestamp: placed.get(133),
            },
          ],
        ])

        fakeTime.uninstall()
        await end(offerRequest)
      })

    it('counts nothing for a join\'s opening that carries on to a newer keyframe, and a request once level that finds that keyframe is answered', async () => {
      const { delegate, end, offerRequest, peer, table } = await sending()
      const take = mock.method(EngineStream.prototype, 'take')

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      table.hold(table.videoTiers.get(2)!, rowHolder(), 'recording')
      await fakeTime.advanceAsync(0)

      const stream = streamOf(delegate, 2)
      let seed = 0
      const write = async (time: number, keyframe = false): Promise<void> => {
        writeTierFrame(stream, 'video', {
          data: picture(100, ++seed),
          keyframe,
          time,
        })
        await fakeTime.advanceAsync(40)
      }

      // The session's picture stream of tier 2 joins with an opening from the keyframe the library's hold released, which a keyframe falling due as it
      // arrives lets go of: the join's opening carries on from it, and a picture written after it moves the live edge past the keyframe and itself.
      await write(0, true)
      await write(33333)
      peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(1)
      await write(66667, true)
      await write(100000)

      const level = handed(take, 2).length

      // A request once level, and the turn a millisecond after it that takes its opening's start.
      peer.getSenders()[1].onKeyFrameRequest.execute('pli')
      await fakeTime.advanceAsync(1)
      await write(133333)

      assert.deepEqual([
        handed(take, 2).slice(0, level).map(({ time }) => time),
        handed(take, 2).slice(level).map(({ time }) => time),
      ], [
        [67, 100],
        [67, 100, 133],
      ])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('answers a request made between a keyframe\'s due moment and the turn that releases it, on a demand that has placed no picture, on finite timestamps '
      + 'from one millisecond past that keyframe\'s own', async () => {
      const { delegate, end, offerRequest, peer, table } = await sending()
      const take = mock.method(EngineStream.prototype, 'take')
      const placed: number[] = []

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(0)
      table.joinFrames(table.videoTiers.get(2)!, 'video', rowHolder(), {
        take: (_frame, timestamp) => placed.push(timestamp),
      })

      const stream = streamOf(delegate, 2)

      // The keyframe falls due as it is written, and the request comes before the pacer's turn releases it.
      writeTierFrame(stream, 'video', {
        data: picture(100, 1),
        keyframe: true,
        time: 0,
      })
      peer.getSenders()[1].onKeyFrameRequest.execute('pli')
      await fakeTime.advanceAsync(10)
      writeTierFrame(stream, 'video', {
        data: picture(100, 2),
        time: 33333,
      })
      await fakeTime.advanceAsync(50)

      const answered = handed(take, 2)

      assert.equal(answered.every(({ timestamp }) => Number.isFinite(timestamp)), true)
      assert.deepEqual(answered, [0, 100 / 3].map(distance => ({
        time: Math.round(distance),
        timestamp: openingStamp(placed[0], distance),
      })))

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('keeps a view open on the tiers that start, warning nothing of its own, and asks again a second later for each tier whose start is refused', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      mock.method(console, 'error', () => undefined)
      const events = captureDebugEvents()
      const { delegate, end, ends, offerRequest, peer } = await sending()

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      const starts = startsTimed(delegate, tierId => tierId > 1)

      peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(1000)

      assert.deepEqual([
        ends.mock.callCount(),
        warn.mock.callCount(),
        starts,
        streamLife(events),
      ], [
        0,
        0,
        new Map([
          [
            1,
            [0],
          ],
          [
            2,
            [0, 1000],
          ],
          [
            3,
            [0, 1000],
          ],
        ]),
        [2, 3, 2, 3].map(tierId => ({
          kind: 'stream-lost',
          loss: 'refused',
          medium: 'video',
          tierId,
        })),
      ])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    for (const { tiers, refused } of [
      {
        refused: [3],
        tiers: 'one tier',
      },
      {
        refused: [1, 2, 3],
        tiers: 'every tier',
      },
    ]) {
      it(`keeps a view open where ${tiers} refuses its start, with no problem of the engine's own, and asks a second later for each tier refused`, async () => {
        const { problems, reporter } = heardProblems()
        const { delegate, end, ends, offerRequest, peer } = await sending({ reporter })

        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        fakeTimeoutSignals()

        const starts = startsTimed(delegate, tierId => refused.includes(tierId))

        peer.connectionStateChange.execute('connected')
        await fakeTime.advanceAsync(1000)

        assert.deepEqual([
          ends.mock.callCount(),
          problems.filter(({ kind }) => kind === 'view-failed'),
          starts,
        ], [
          0,
          [],
          new Map([1, 2, 3].map(tierId => [
            tierId,
            refused.includes(tierId)
              ? [0, 1000]
              : [0],
          ])),
        ])

        fakeTime.uninstall()
        await end(offerRequest)
      })
    }

    it('keeps a view open past the bound of a join\'s pending start under the table\'s one warning, and asks for the tier again a second after the cut',
      async () => {
        const warn = mock.method(console, 'warn', () => undefined)
        const events = captureDebugEvents()
        const { delegate, end, ends, offerRequest, peer, table } = await sending()

        delegate.tierDemandStarted.mock.mockImplementation(async ({ tier }) => tier.id === 3
          ? new Promise(() => undefined)
          : undefined)
        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        fakeTimeoutSignals()
        peer.connectionStateChange.execute('connected')
        await fakeTime.advanceAsync(0)

        // Tiers 1 and 2 hand over pictures through the bound, which keeps each within its silence bounds.
        await keepStreaming([
          streamOf(delegate, 1),
          streamOf(delegate, 2),
        ], DELEGATE_CALL_TIMEOUT, { advance: advanceAsync })

        const atCut = [
          ends.mock.callCount(),
          table.videoTiers.get(3)?.demand,
          streamsOf(delegate, 3).length,
        ]

        await fakeTime.advanceAsync(999)

        const before = streamsOf(delegate, 3).length

        await fakeTime.advanceAsync(1)

        assert.deepEqual([
          atCut,
          before,
          streamsOf(delegate, 3).length,
          callArguments(warn),
          streamLife(events),
        ], [
          [0, undefined, 1],
          1,
          2,
          [
            [
              'MultiTierStreamingDelegate did not settle tierDemandStarted for the video tier 3 of the video sensor '
              + `"${SENSOR_UUID}" within 30 seconds: the demand is withdrawn and every join waiting on it is refused.`,
            ],
          ],
          [
            {
              kind: 'stream-lost',
              loss: 'cut',
              medium: 'video',
              tierId: 3,
            },
          ],
        ])

        fakeTime.uninstall()
        await end(offerRequest)
      })

    it('keeps a view from away open past the bound of a pending demand its join at 20 seconds took back from a library hold that left it at 10, under the '
      + 'demand\'s one warning and no debug line of the engine\'s own, and asks again a second after the cut', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const lines = captureDebug()
      const events = captureDebugEvents()
      const { delegate, end, ends, offerRequest, peer, table } = await sending()

      delegate.tierDemandStarted.mock.mockImplementation(async ({ tier }) => tier.id === 3
        ? new Promise(() => undefined)
        : undefined)
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      // The library holds tier 3, whose start never settles, and leaves it at 10 seconds. The session's join at 20 seconds takes the demand back.
      const held = table.hold(table.videoTiers.get(3)!, rowHolder(), 'recording')

      await fakeTime.advanceAsync(10000)
      held.release()
      await fakeTime.advanceAsync(10000)
      peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(10000)

      const atCut = [
        ends.mock.callCount(),
        warn.mock.callCount(),
        streamsOf(delegate, 3).length,
      ]

      await fakeTime.advanceAsync(1000)

      assert.deepEqual([
        atCut,
        streamsOf(delegate, 3).length,
        callArguments(warn),
        lines.filter(line => line.includes('not started within its bound')),
        streamLife(events),
      ], [
        [0, 1, 1],
        2,
        [
          [
            'MultiTierStreamingDelegate did not settle tierDemandStarted for the video tier 3 of the video sensor '
            + `"${SENSOR_UUID}" within 30 seconds: the demand is withdrawn and every join waiting on it is refused.`,
          ],
        ],
        [],
        [
          {
            kind: 'stream-lost',
            loss: 'cut',
            medium: 'video',
            tierId: 3,
          },
        ],
      ])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('keeps a view open under the table\'s one warning when a tier it joined fails, and sends the tier\'s next stream on the same SSRC', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const { delegate, end, ends, offerRequest, peer, sent, ssrcs } = await sending()

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(0)
      streamOf(delegate, 2).fail('a synthetic failure')
      await fakeTime.advanceAsync(1000)
      writeTierFrame(streamsOf(delegate, 2).at(-1)!, 'video', {
        data: withParameterSets(picture(500, 1)),
        keyframe: true,
        time: 0,
      })
      await fakeTime.advanceAsync(0)

      assert.deepEqual([
        ends.mock.callCount(),
        streamsOf(delegate, 2).length,
        [
          ...new Set(sent.map(({ ssrc }) => ssrc)),
        ],
        callArguments(warn),
      ], [
        0,
        2,
        [ssrcs[1]],
        [
          [
            `The plugin failed the stream of the video tier 2 of the video sensor "${SENSOR_UUID}" (a synthetic failure), `
            + 'and HAP-NodeJS asks for it again.',
          ],
        ],
      ])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('takes a lost tier back on its stream\'s own SSRC, at its next sequence number and its next SFrame counter, a keyframe request while it is lost '
      + 'answered stopped', async () => {
      mock.method(console, 'warn', () => undefined)
      const events = captureDebugEvents()
      const { delegate, end, offerRequest, peer, sent, ssrcs } = await sending()
      const ofTier = (): SentPacket[] => sent.filter(({ ssrc }) => ssrc === ssrcs[1])

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(0)
      writeTierFrame(streamOf(delegate, 2), 'video', {
        data: withParameterSets(picture(500, 1)),
        keyframe: true,
        time: 0,
      })
      await fakeTime.advanceAsync(0)

      const before = ofTier()

      streamOf(delegate, 2).fail('a synthetic failure')
      await fakeTime.advanceAsync(0)
      peer.getSenders()[1].onKeyFrameRequest.execute('pli')
      await fakeTime.advanceAsync(1000)
      writeTierFrame(streamsOf(delegate, 2).at(-1)!, 'video', {
        data: withParameterSets(picture(500, 2)),
        keyframe: true,
        time: 0,
      })
      await fakeTime.advanceAsync(0)

      const after = ofTier().slice(before.length)

      assert.deepEqual([
        after[0]?.packet.header.sequenceNumber,
        counterOf(ciphertextOf(after)),
        events.filter(({ kind }) => kind === 'keyframe-request').map(({ outcome }) => outcome),
        streamLife(events),
      ], [
        (before.at(-1)!.packet.header.sequenceNumber + 1) % 0x10000,
        counterOf(ciphertextOf(before)) + 1n,
        ['stopped'],
        [
          {
            kind: 'stream-lost',
            loss: 'failed',
            medium: 'video',
            tierId: 2,
          },
          {
            kind: 'stream-returned',
            loss: undefined,
            medium: 'video',
            tierId: 2,
          },
        ],
      ])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('loses a sealed view\'s picture and sound of the sound tier together, asks for the tier once a round, at 1, 3 and 7 seconds, and takes both back',
      async () => {
        mock.method(console, 'warn', () => undefined)
        mock.method(console, 'error', () => undefined)
        const events = captureDebugEvents()
        const { delegate, end, offerRequest, peer, sent, ssrcs } = await sending()

        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        fakeTimeoutSignals()

        const starts = startsTimed(delegate, (tierId, start) => (tierId === 1) && (start > 0) && (start < 3))

        peer.connectionStateChange.execute('connected')
        await fakeTime.advanceAsync(0)
        streamOf(delegate, 1).fail('a synthetic failure')
        await fakeTime.advanceAsync(7000)
        writeTierFrame(streamsOf(delegate, 1).at(-1)!, 'audio', {
          data: Buffer.alloc(60, 5),
          time: 0,
        })
        await fakeTime.advanceAsync(0)

        assert.deepEqual([
          starts.get(1),
          streamLife(events),
          sent.filter(({ ssrc }) => ssrc === ssrcs[3]).length,
        ], [
          [0, 1000, 3000, 7000],
          [
            ...['failed', 'refused', 'refused'].flatMap(loss => ['video', 'audio'].map(medium => ({
              kind: 'stream-lost',
              loss,
              medium,
              tierId: 1,
            }))),
            ...['video', 'audio'].map(medium => ({
              kind: 'stream-returned',
              loss: undefined,
              medium,
              tierId: 1,
            })),
          ],
          1,
        ])

        fakeTime.uninstall()
        await end(offerRequest)
      })

    it('takes a stream the plugin fails inside its tier\'s start as a loss, joining the tiers after it and asking for that tier again a second later',
      async () => {
        mock.method(console, 'warn', () => undefined)
        const events = captureDebugEvents()
        const { delegate, end, ends, offerRequest, peer, table } = await sending()

        delegate.tierDemandStarted.mock.mockImplementation((stream) => {
          unscriptedStart(delegate, stream)

          // The mock counts a call as it returns, which leaves the start under way out of its own reading.
          if ((stream.tier.id === 2) && (streamsOf(delegate, 2).length === 0)) {
            stream.fail('a failure inside the start')
          }
        })
        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        fakeTimeoutSignals()
        peer.connectionStateChange.execute('connected')
        await fakeTime.advanceAsync(0)

        const inPass = streamsOf(delegate).map(({ tier }) => tier.id)

        await fakeTime.advanceAsync(1000)

        assert.deepEqual([
          ends.mock.callCount(),
          inPass,
          streamsOf(delegate).map(({ tier }) => tier.id),
          table.videoTiers.get(2)?.demand?.statistics().consumers,
          streamLife(events),
        ], [
          0,
          [1, 2, 3],
          [1, 2, 3, 2],
          1,
          [
            {
              kind: 'stream-lost',
              loss: 'failed',
              medium: 'video',
              tierId: 2,
            },
            {
              kind: 'stream-returned',
              loss: undefined,
              medium: 'video',
              tierId: 2,
            },
          ],
        ])

        fakeTime.uninstall()
        await end(offerRequest)
      })

    it('joins no further tier, subscribes to no further keyframe request and holds no tier once the teardown has run, for a session that plugin code '
      + 'ends inside a tier\'s start', async () => {
      mock.method(console, 'warn', () => undefined)
      const { delegate, end, ends, offerRequest, peer, table } = await sending()
      const requests = subscriptionsOf(peer.getSenders().map(sender => sender.onKeyFrameRequest))

      delegate.tierDemandStarted.mock.mockImplementation((stream) => {
        if (stream.tier.id === 2) {
          void end(offerRequest)
        }
      })
      peer.connectionStateChange.execute('connected')
      await settle()
      await settle()

      assert.deepEqual([
        ends.mock.callCount(),
        streamsOf(delegate).map(({ tier }) => tier.id),
        requests.length,
        [
          ...table.videoTiers.values(),
        ].map(({ demand }) => demand?.statistics().consumers ?? 0),
      ], [
        1,
        [1, 2],
        1,
        [0, 0, 0],
      ])
    })

    it('registers nothing more on its session\'s stack across a hundred losses and returns of a tier after the join pass', async () => {
      mock.method(console, 'warn', () => undefined)
      mock.method(console, 'error', () => undefined)
      const { delegate, end, engine, offerRequest, peer } = await sending()

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(0)

      // @ts-expect-error: private access
      const stack = heldSession(engine, offerRequest.sessionIdentifier)!.stack as AsyncDisposableStack
      const registrations = [
        mock.method(stack, 'adopt'),
        mock.method(stack, 'defer'),
        mock.method(stack, 'use'),
      ]

      // Each loss follows a keyframe the tier's stream hands over, which starts the tier's wait over: the tier is asked for a second after each loss.
      for (let loss = 1; loss <= 100; loss++) {
        const stream = streamsOf(delegate, 2).at(-1)!

        writeTierFrame(stream, 'video', {
          data: withParameterSets(picture(100, loss)),
          keyframe: true,
          time: 0,
        })
        stream.fail('a synthetic failure')
        await fakeTime.advanceAsync(1000)
      }

      assert.deepEqual([
        streamsOf(delegate, 2).length,
        registrations.map(({ mock }) => mock.calls.length),
      ], [
        101,
        [0, 0, 0],
      ])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('asks a plugin that refuses every start for each tier six times in a view\'s first minute, at 0, 1, 3, 7, 15 and 31 seconds, ending nothing',
      async () => {
        const { problems, reporter } = heardProblems()
        const { delegate, end, ends, offerRequest, peer } = await sending({ reporter })

        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        fakeTimeoutSignals()

        const starts = startsTimed(delegate, () => true)

        peer.connectionStateChange.execute('connected')
        await fakeTime.advanceAsync(60000)

        assert.deepEqual([
          starts,
          ends.mock.callCount(),
          problems.filter(({ kind }) => kind === 'view-failed'),
        ], [
          new Map([1, 2, 3].map(tierId => [
            tierId,
            [0, 1000, 3000, 7000, 15000, 31000],
          ])),
          0,
          [],
        ])

        fakeTime.uninstall()
        await end(offerRequest)
      })

    it('leaves a tier the library holds for a recording joined first beside a view that loses it, its demand raised again for the recording, the '
      + 'recording told of no gap and the view open', async () => {
      mock.method(console, 'warn', () => undefined)
      const { delegate, end, ends, offerRequest, peer, table } = await sending()

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      // The library's hold of tier 1 for an open recording, which tells that recording of a gap in the tier's pictures, the gap that ends it.
      const gap = mock.fn<() => void>()
      const keeper = new TierKeeper({
        gap,
        prebuffer: 0,
        reporter: detachedReporter(),
        sensorUUID: SENSOR_UUID,
        tierId: 1,
        tierTable: () => table,
      })

      keeper.raise('recording')
      await fakeTime.advanceAsync(0)
      writeTierFrame(streamOf(delegate, 1), 'video', {
        data: withParameterSets(picture(100, 1)),
        keyframe: true,
        time: 0,
      })
      peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(0)
      streamOf(delegate, 1).fail('a synthetic failure')
      await fakeTime.advanceAsync(1000)
      writeTierFrame(streamsOf(delegate, 1).at(-1)!, 'video', {
        data: withParameterSets(picture(100, 2)),
        keyframe: true,
        time: 0,
      })

      // Past the gap the recording's first picture would have opened, had its tier not come back.
      await fakeTime.advanceAsync(9500)

      assert.deepEqual([
        streamsOf(delegate, 1).map(({ reason }) => reason),
        gap.mock.callCount(),
        ends.mock.callCount(),
      ], [
        ['recording', 'recording'],
        0,
        0,
      ])

      keeper[Symbol.dispose]()
      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('counts a send whose promise rejects, throwing nothing and stopping nothing', async () => {
      const lines = captureDebug()
      const { delegate, end, offerRequest, peer, sent, ssrcs } = await sending()
      const sendRtp = peer.getSenders()[0].sendRtp as Mock<RTCRtpSender['sendRtp']>

      sendRtp.mock.mockImplementationOnce(async () => {
        throw new Error('The send failed.')
      })
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      peer.connectionStateChange.execute('connected')
      await settle()
      assert.doesNotThrow(() => writeTierFrame(streamOf(delegate, 1), 'video', {
        data: withParameterSets(picture(3000, 5)),
        keyframe: true,
        time: 0,
      }))
      await fakeTime.advanceAsync(0)
      await settle()

      assert.equal(sendRtp.mock.callCount(), 3)
      assert.equal(sent.filter(({ ssrc }) => ssrc === ssrcs[0]).length, 2)

      fakeTime.uninstall()
      await end(offerRequest)

      assert.ok(lines.some(line => line.includes(`WebRTC session ${offerRequest.sessionIdentifier} sealed 1 frame and handed werift 3 packets, 1 of whose `
        + 'sends werift rejected.')))
    })

    it('logs the throw of a keyframe request\'s work and throws nothing into werift', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const { end, offerRequest, peer } = await sending()

      peer.connectionStateChange.execute('connected')
      await settle()
      mock.method(TierHold.prototype, 'answerKeyframeRequest', () => {
        throw new Error('The hold failed.')
      })

      assert.doesNotThrow(() => peer.getSenders()[0].onKeyFrameRequest.execute('pli'))

      const line = onlyArgument(error)
      assert.ok(line.includes('The WebRTC engine failed to handle a keyframe request for WebRTC session '
        + `${offerRequest.sessionIdentifier}: Error: The hold failed.`))

      await end(offerRequest)
    })

    it('logs once a wait on the pending start of a tier a stream joined that fails, with the thrown value, and throws nothing into werift', async () => {
      const error = mock.method(console, 'error', () => undefined)
      const { delegate, end, offerRequest, peer } = await sending()

      delegate.tierDemandStarted.mock.mockImplementation(async ({ tier }) => tier.id === 1
        ? new Promise(() => undefined)
        : undefined)
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      // The picture stream's join finds tier 1's start pending, and its wait on the start's answer throws as it begins.
      mock.method(TierHold.prototype, 'answer').mock.mockImplementationOnce(() => {
        throw new Error('The answer could not be read.')
      })

      assert.doesNotThrow(() => peer.connectionStateChange.execute('connected'))
      await fakeTime.advanceAsync(0)

      const line = onlyArgument(error)
      assert.ok(line.includes('The WebRTC engine failed to wait on the start of video tier 1 for the video '
        + `stream of WebRTC session ${offerRequest.sessionIdentifier}: Error: The answer could not be read.`))

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('hands each packet a payload buffer of its own, shared with no other packet and unchanged after its send', async () => {
      const { delegate, end, offerRequest, peer, sent } = await sending()

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      peer.connectionStateChange.execute('connected')
      await settle()

      for (const [tierId, length] of [
        [1, 3000],
        [2, 2500],
        [3, 900],
      ]) {
        writeTierFrame(streamOf(delegate, tierId), 'video', {
          data: withParameterSets(picture(length, tierId)),
          keyframe: true,
          time: 0,
        })
      }

      writeTierFrame(streamOf(delegate, 1), 'audio', {
        data: Buffer.alloc(60, 9),
        time: 0,
      })
      await fakeTime.advanceAsync(0)

      const payloads = sent.map(({ packet }) => packet.payload)
      const overlapping = payloads.some((payload, index) => payloads.slice(index + 1).some(other => (other.buffer === payload.buffer)
        && (other.byteOffset < payload.byteOffset + payload.length) && (payload.byteOffset < other.byteOffset + other.length)))

      assert.ok(payloads.length > 4)
      assert.equal(overlapping, false)
      assert.equal(sent.every(({ packet, sentPayload }) => packet.payload.equals(sentPayload)), true)

      fakeTime.uninstall()
      await end(offerRequest)
    })
  })

  describe('reoffer and keys', () => {
    it('leaves the key and every count running across a Reoffer, answering its text and no key', async () => {
      const { delegate, end, engine, offer, offerRequest, peer, sent, ssrcs } = await sending()
      const key = offer.sframeConfiguration?.key ?? Buffer.alloc(0)
      const keyCopy = Buffer.from(key)

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      peer.connectionStateChange.execute('connected')
      await settle()

      const stream = streamOf(delegate, 1)

      writeTierFrame(stream, 'video', {
        data: withParameterSets(picture(100, 1)),
        keyframe: true,
        time: 0,
      })
      await fakeTime.advanceAsync(0)
      await reofferSteps(peer)
      assert.deepEqual(await engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: true },
      }), {
        sdpAnswer: REOFFER_ANSWER_SDP,
      })
      writeTierFrame(stream, 'video', {
        data: picture(100, 2),
        time: 33333,
      })
      await fakeTime.advanceAsync(34)

      assert.deepEqual(sent.filter(({ ssrc }) => ssrc === ssrcs[0]).map(packet => counterOf(ciphertextOf([packet]))), [0n, 1n])
      assert.equal(key.equals(keyCopy), true)
      assert.equal(derivation.mock.callCount(), 4)

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('rejects a Reoffer whose remote offer werift refuses, the connection stable and no rollback sent', async () => {
      const { end, engine, offerRequest, peer } = await sending()
      const steps = await reofferSteps(peer)
      const failure = new Error('werift refused the offer.')

      steps.apply.mock.mockImplementationOnce(async () => {
        throw failure
      })

      const rejection = await engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: false },
      })
        .then(() => undefined, (error: unknown) => error as Error)

      await settle()

      assert.equal(rejection?.message, `WebRTC session ${offerRequest.sessionIdentifier} failed at the reoffer's apply, and its reoffer fails.`)
      assert.equal(rejection?.cause, failure)
      assert.deepEqual(callArguments(steps.remote).map(([description]) => description.type), ['offer'])
      assert.equal(peer.signalingState, 'stable')

      await end(offerRequest)
    })

    it('rolls back a Reoffer that fails at werift\'s answer and answers a later one, streaming throughout', async () => {
      const { delegate, end, engine, offerRequest, peer, sent, ssrcs } = await sending()

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      peer.connectionStateChange.execute('connected')
      await settle()

      const stream = streamOf(delegate, 1)
      const steps = await reofferSteps(peer)

      steps.answer.mock.mockImplementationOnce(async () => {
        throw new Error('werift failed to answer.')
      })
      writeTierFrame(stream, 'video', {
        data: withParameterSets(picture(100, 1)),
        keyframe: true,
        time: 0,
      })
      await fakeTime.advanceAsync(0)
      await assert.rejects(engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: false },
      }), (error: Error) => error.message.includes(`WebRTC session ${offerRequest.sessionIdentifier} failed at werift's answer, and its reoffer fails.`))
      await settle()

      assert.equal(steps.rollbacks, 1)
      assert.equal(peer.signalingState, 'stable')

      writeTierFrame(stream, 'video', {
        data: picture(100, 2),
        time: 33333,
      })
      await fakeTime.advanceAsync(34)
      assert.deepEqual(await engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: false },
      }), {
        sdpAnswer: REOFFER_ANSWER_SDP,
      })
      writeTierFrame(stream, 'video', {
        data: picture(100, 3),
        time: 66667,
      })
      await fakeTime.advanceAsync(34)

      assert.deepEqual(sent.filter(({ ssrc }) => ssrc === ssrcs[0]).map(packet => counterOf(ciphertextOf([packet]))), [0n, 1n, 2n])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('rejects a Reoffer whose answer\'s apply fails with that failure as its cause, rolling its offer back', async () => {
      const { end, engine, offerRequest, peer } = await sending()
      const failure = new Error('werift failed to apply the answer.')
      const steps = await reofferSteps(peer)

      steps.local.mock.mockImplementationOnce(async () => {
        throw failure
      })

      const rejection = await engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: false },
      }).then(() => undefined, (error: unknown) => error as Error)

      await settle()

      assert.equal(rejection?.message, `WebRTC session ${offerRequest.sessionIdentifier} failed at the reoffer answer's apply, and its reoffer fails.`)
      assert.equal(rejection?.cause, failure)
      assert.equal(steps.rollbacks, 1)
      assert.equal(peer.signalingState, 'stable')

      await end(offerRequest)
    })

    it('cuts a Reoffer at 2 seconds before its answer\'s apply begins, rolling its offer back once werift\'s answer settles', async () => {
      const { end, engine, offerRequest, peer } = await sending()
      const steps = await reofferSteps(peer)
      const held = deferred()

      steps.answer.mock.mockImplementationOnce(async () => held.promise)
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      const reoffering = engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: false },
      })

      void reoffering.catch(() => undefined)

      await fakeTime.advanceAsync(CALL_TIMEOUT)
      await assert.rejects(reoffering, {
        message: `The reoffer of WebRTC session ${offerRequest.sessionIdentifier} was cut at werift's answer by its budget of 2 seconds.`,
      })
      held.resolve()
      await fakeTime.advanceAsync(0)

      assert.equal(steps.rollbacks, 1)
      assert.equal(steps.local.mock.callCount(), 0)
      assert.equal(peer.signalingState, 'stable')

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('rolls back a Reoffer cut while its remote offer\'s apply is pending once that apply settles, and takes the refusal of one it never applied', async () => {
      const unhandled = mock.fn()
      const { end, engine, offerRequest, peer } = await sending()
      const steps = await reofferSteps(peer)
      const applying = deferred()
      const refusing = deferred()

      process.on('unhandledRejection', unhandled)
      afterRow(() => {
        process.off('unhandledRejection', unhandled)
      })
      steps.apply.mock.mockImplementationOnce(async () => applying.promise, steps.apply.mock.callCount())
      steps.apply.mock.mockImplementationOnce(async () => refusing.promise, steps.apply.mock.callCount() + 1)
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      // The first held apply then applies, and its rollback, queued behind it, takes it back; the second is then refused, and its rollback is refused too.
      for (const [settleHeld, taken] of [
        [
          () => applying.resolve(),
          1,
        ],
        [
          () => refusing.reject(new Error('werift refused the offer.')),
          0,
        ],
      ] as const) {
        const reoffering = engine.reoffer(offerRequest.sessionIdentifier, {
          sdpOffer: REOFFER_SDP,
          options: { sframeEnabled: false },
        })

        void reoffering.catch(() => undefined)

        await fakeTime.advanceAsync(CALL_TIMEOUT)
        await assert.rejects(reoffering, {
          message: `The reoffer of WebRTC session ${offerRequest.sessionIdentifier} was cut at the reoffer's apply by its budget of 2 seconds.`,
        })

        assert.equal(steps.rollbacks, 0)

        settleHeld()
        await fakeTime.advanceAsync(0)

        assert.equal(steps.rollbacks, taken)
        assert.equal(peer.signalingState, 'stable')
        steps.rollbacks = 0
      }

      assert.deepEqual(callArguments(steps.remote).map(([description]) => description.type), [
        'offer',
        'rollback',
        'offer',
        'rollback',
      ])

      fakeTime.uninstall()
      await settle()

      assert.equal(unhandled.mock.callCount(), 0)

      await end(offerRequest)
    })

    it('awaits a Reoffer whose answer\'s apply has begun whole, past its budget', async () => {
      const { end, engine, offerRequest, peer } = await sending()
      const steps = await reofferSteps(peer)
      const held = deferred()
      let answered: unknown

      steps.local.mock.mockImplementationOnce(async () => held.promise)
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      const answering = engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: false },
      }).then((answer) => {
        answered = answer
      })

      await fakeTime.advanceAsync(CALL_TIMEOUT * 2)

      assert.equal(steps.local.mock.callCount(), 1)
      assert.equal(answered, undefined)

      held.resolve()
      await answering

      assert.deepEqual(answered, { sdpAnswer: REOFFER_ANSWER_SDP })
      assert.equal(steps.rollbacks, 0)

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('fails a Reoffer at once when its session ends during werift\'s answer, rolling nothing back', async () => {
      const { end, engine, offerRequest, peer } = await sending()
      const steps = await reofferSteps(peer)
      const held = deferred()

      steps.answer.mock.mockImplementationOnce(async () => held.promise)

      const reoffering = engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: false },
      })

      void reoffering.catch(() => undefined)

      await until(() => steps.answer.mock.callCount() > 0)
      await end(offerRequest)
      await assert.rejects(reoffering, { message: `WebRTC session ${offerRequest.sessionIdentifier} ended during werift's answer, and its reoffer fails.` })
      held.resolve()
      await settle()

      assert.deepEqual(callArguments(steps.remote).map(([description]) => description.type), ['offer'])
    })

    it('watches a DTLS transport an applied Reoffer adds, its close ending the session once', async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const { ends, engine, offerRequest, peer } = await sending()
      // Another engine's offered session, whose transport stands for the one a Reoffer adds.
      const other = await offered()
      const added = other.peer.dtlsTransports[0]
      const steps = await reofferSteps(peer)

      steps.local.mock.mockImplementationOnce(async () => {
        const listed = [...peer.dtlsTransports, added]

        Object.defineProperty(peer, 'dtlsTransports', {
          configurable: true,
          get: () => listed,
        })
      })
      await engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: false },
      })
      scriptTransport(added, 'closed')
      await settle()

      assert.deepEqual(callArguments(ends), [
        [SENSOR_UUID, offerRequest.sessionIdentifier],
      ])
      assert.deepEqual(callArguments(warn), [
        [`WebRTC session ${offerRequest.sessionIdentifier} had its DTLS transport closed. The session ends.`],
      ])

      await other.end(other.offerRequest)
    })

    it('holds each receive key by its key ID as the very buffer handed, zeroing one removed and one replaced, and keeps the key an update removes and adds '
      + 'under one ID, every key zeroed at the session\'s end', async () => {
      const lines = captureDebug()
      const { end, engine, offerRequest } = await sending()
      const { sessionIdentifier } = offerRequest
      const removed = Buffer.alloc(32, 0x5A)
      const replaced = Buffer.alloc(32, 0x5B)
      const replacing = Buffer.alloc(32, 0x5C)
      const readded = Buffer.alloc(32, 0x5D)

      assert.equal(await engine.updateReceiveKeys(sessionIdentifier, {
        receiveKeysToAdd: [
          { key: removed, kid: 0x8001n },
          { key: replaced, kid: 0x8002n },
        ],
        receiveKIDsToRemove: [],
      }, detachedReporter()), undefined)

      assert.equal(reaches(engine, [removed]), true)
      assert.equal(reaches(engine, [replaced]), true)

      await engine.updateReceiveKeys(sessionIdentifier, {
        receiveKeysToAdd: [],
        receiveKIDsToRemove: [
          { kid: 0x8001n },
        ],
      }, detachedReporter())

      assert.equal(zeroed(removed), true)
      assert.equal(reaches(engine, [removed]), false)

      await engine.updateReceiveKeys(sessionIdentifier, {
        receiveKeysToAdd: [
          { key: replacing, kid: 0x8002n },
        ],
        receiveKIDsToRemove: [],
      }, detachedReporter())

      assert.equal(zeroed(replaced), true)
      assert.equal(reaches(engine, [replaced]), false)
      assert.equal(reaches(engine, [replacing]), true)

      await engine.updateReceiveKeys(sessionIdentifier, {
        receiveKeysToAdd: [
          { key: readded, kid: 0x8002n },
        ],
        receiveKIDsToRemove: [
          { kid: 0x8002n },
        ],
      }, detachedReporter())

      assert.equal(zeroed(replacing), true)
      assert.equal(readded.every(octet => octet === 0x5D), true)
      assert.equal(reaches(engine, [readded]), true)

      await end(offerRequest)

      const updates = lines.filter(line => line.includes('receive key'))
      const counts = [
        'adds 2 receive keys and zeroes 0, holding 2.',
        'adds 0 receive keys and zeroes 1, holding 1.',
        'adds 1 receive key and zeroes 1, holding 1.',
        'adds 1 receive key and zeroes 1, holding 1.',
      ]

      assert.equal(zeroed(readded), true)
      assert.equal(updates.length, counts.length)

      for (const [index, count] of counts.entries()) {
        assert.ok(updates[index].includes(`WebRTC session ${sessionIdentifier} ${count}`))
      }

      for (const octet of [0x5A, 0x5B, 0x5C, 0x5D]) {
        assert.equal(lines.some(line => line.includes(Buffer.alloc(32, octet).toString('hex'))), false)
      }
    })

    it('resolves an update with no key and no key ID, and zeroes at once and holds nothing of a key handed for a session it does not hold or one whose '
      + 'end has begun', async () => {
      mock.method(console, 'warn', () => undefined)

      const { ends, engine, offerRequest, peer } = await sending()
      const { sessionIdentifier } = offerRequest
      const unheld = Buffer.alloc(32, 0x11)
      const ending = Buffer.alloc(32, 0x22)

      assert.equal(await engine.updateReceiveKeys(sessionIdentifier, { receiveKeysToAdd: [], receiveKIDsToRemove: [] }, detachedReporter()), undefined)
      assert.equal(await engine.updateReceiveKeys(randomUUID(), {
        receiveKeysToAdd: [
          { key: unheld, kid: 0x8001n },
        ],
        receiveKIDsToRemove: [],
      }, detachedReporter()), undefined)

      assert.equal(zeroed(unheld), true)

      // A route marks the session ending and calls the signaling class, held here. The engine still holds a session whose end has begun.
      ends.mock.mockImplementationOnce(async () => undefined)
      peer.connectionStateChange.execute('failed')

      assert.equal(await engine.updateReceiveKeys(sessionIdentifier, {
        receiveKeysToAdd: [
          { key: ending, kid: 0x8002n },
        ],
        receiveKIDsToRemove: [],
      }, detachedReporter()), undefined)

      assert.equal(ends.mock.callCount(), 1)
      assert.equal(zeroed(ending), true)
      assert.equal(reaches(engine, [unheld, ending]), false)

      await engine.endSession(sessionIdentifier, detachedReporter())
    })

    it('zeroes every receive key held at a teardown in which another release throws', async () => {
      const failure = new Error('A release failed.')
      // The stack takes a sealer's disposal as the sealer is registered, which is why the spy stands before the offer that registers them.
      const dispose = mockSymbolMethod(SFrameSealer.prototype, Symbol.dispose)

      dispose.mock.mockImplementationOnce(() => {
        throw failure
      })

      const { engine, offerRequest } = await sending()
      const { sessionIdentifier } = offerRequest
      const keys = [
        Buffer.alloc(32, 0x31),
        Buffer.alloc(32, 0x32),
      ]

      await engine.updateReceiveKeys(sessionIdentifier, {
        receiveKeysToAdd: keys.map((key, index) => ({
          key,
          kid: BigInt(0x8001 + index),
        })),
        receiveKIDsToRemove: [],
      }, detachedReporter())

      await assert.rejects(engine.endSession(sessionIdentifier, detachedReporter()), (reason: unknown) => reason === failure)

      assert.equal(dispose.mock.callCount(), 4)

      assert.deepEqual(keys.map(zeroed), [true, true])
    })
  })

  describe('teardown', () => {
    for (const { state } of [
      { state: 'an offer pending' },
      { state: 'offered' },
      { state: 'answered' },
      { state: 'connected' },
      { state: 'streaming' },
    ]) {
      it(`settles its teardown ${state} within its bound, leaving no connection, signal listener, join or subscriber`, async () => {
        const prototype = await weriftPrototype()
        const { delegate, end, engine, request, table } = signaling()
        const offerRequest = request()
        let made: Mock<() => void>[] = []
        let offering: Promise<unknown> = Promise.resolve()

        if (state === 'an offer pending') {
          const gather = mock.method(prototype, 'setLocalDescription')
          gather.mock.mockImplementationOnce(async () => new Promise(() => undefined))

          offering = engine.createOffer(offerRequest).catch(() => undefined)
          await until(() => gather.mock.callCount() > 0)
        } else {
          await engine.createOffer(offerRequest)
          made = subscriptions(latestPeer())
        }

        if (['answered', 'connected', 'streaming'].includes(state)) {
          await answered(engine, offerRequest)
        }

        if (state === 'connected') {
          delegate.tierDemandStarted.mock.mockImplementation(async () => new Promise(() => undefined))
        }

        if (['connected', 'streaming'].includes(state)) {
          latestPeer().connectionStateChange.execute('connected')
          await settle()
        }

        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        fakeTimeoutSignals()

        if (state === 'streaming') {
          writeTierFrame(streamOf(delegate, 1), 'video', {
            data: picture(100, 1),
            time: 0,
          })
          await fakeTime.advanceAsync(0)
        }

        let settled = false
        const teardown = end(offerRequest).then(() => {
          settled = true
        })

        await fakeTime.advanceAsync(CALL_TIMEOUT)
        await teardown
        await offering

        assert.equal(settled, true)
        assert.deepEqual([
          builtPeers().length,
          new Set(peers.map(peer => peer.connectionState)),
        ], [
          1,
          new Set(['closed']),
        ])
        assert.equal(getEventListeners(offerRequest.signal, 'abort').length, 0)
        assert.deepEqual([
          ...table.videoTiers.values(),
        ].map(({ demand }) => demand?.statistics().consumers ?? 0), [0, 0, 0])
        assert.equal(made.length > 0, !['an offer pending', 'offered'].includes(state))
        assert.equal(made.filter(unSubscribe => unSubscribe.mock.callCount() === 0).length, 0)

        fakeTime.uninstall()
      })
    }

    it('releases every join before its connection closes at the End of a view one of whose streams was lost, its tier\'s ask armed, and asks for '
      + 'nothing after', async () => {
      const prototype = await weriftPrototype()
      const { delegate, end, offerRequest, peer, table } = await sending()

      mock.method(console, 'warn', () => undefined)
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(0)
      streamOf(delegate, 2).fail('a synthetic failure')
      await fakeTime.advanceAsync(0)

      const armed = table.videoTiers.get(2)!.asks.armed
      const close = mock.method(prototype, 'close', async () => new Promise(() => undefined))

      void end(offerRequest)
      await fakeTime.advanceAsync(0)

      assert.deepEqual([
        armed,
        close.mock.callCount() > 0,
        [
          ...table.videoTiers.values(),
        ].map(({ demand }) => demand?.statistics().consumers ?? 0),
        disposalsOf(delegate),
        table.videoTiers.get(2)!.asks.armed,
      ], [
        true,
        true,
        [0, 0, 0],
        [1, 1, 1],
        false,
      ])

      await fakeTime.advanceAsync(CALL_TIMEOUT)

      assert.equal(streamsOf(delegate).length, 3)

      fakeTime.uninstall()
    })

    for (const { path, ending, paired } of [
      {
        ending: ({ end, offerRequest }: Awaited<ReturnType<typeof sending>>) => void end(offerRequest),
        paired: true,
        path: 'its End',
      },
      {
        ending: ({ peer }: Awaited<ReturnType<typeof sending>>) => peer.connectionStateChange.execute('failed'),
        paired: true,
        path: 'a lost connection',
      },
      {
        ending: ({ peer }: Awaited<ReturnType<typeof sending>>) => scriptTransport(peer.dtlsTransports[0], 'failed'),
        paired: true,
        path: 'a failed DTLS transport',
      },
      {
        ending: ({ peer }: Awaited<ReturnType<typeof sending>>) => scriptTransport(peer.dtlsTransports[0], 'closed'),
        paired: false,
        path: 'its plain viewer\'s close of its DTLS transport',
      },
    ]) {
      it(`asks for no tier in the minute after a view ends at ${titleValue(path)} with a tier's ask armed, holding no tier`, async () => {
        mock.method(console, 'warn', () => undefined)
        mock.method(console, 'error', () => undefined)
        const session = await sending({ paired })
        const { delegate, peer, table } = session

        accepted(peer)
        fakeTime.install({
          fake: ['setTimeout', 'performance'],
        })
        fakeTimeoutSignals()

        const starts = startsTimed(delegate, tierId => tierId === 2)

        peer.connectionStateChange.execute('connected')
        await fakeTime.advanceAsync(0)

        const armed = table.videoTiers.get(2)!.asks.armed

        ending(session)
        await fakeTime.advanceAsync(60000)

        assert.deepEqual([
          armed,
          starts,
          [
            ...table.videoTiers.values(),
          ].map(({ asks, demand }) => [asks.armed, demand?.statistics().consumers ?? 0]),
        ], [
          true,
          new Map([1, 2, 3].map(tierId => [
            tierId,
            [0],
          ])),
          [
            [false, 0],
            [false, 0],
            [false, 0],
          ],
        ])

        fakeTime.uninstall()
      })
    }

    it('tells no loss and asks for no tier in the minute after a sealed view of several tiers ends as the camera goes out of service, every tier\'s start '
      + 'pending and withdrawn in the turn the view\'s end begins', async () => {
      const events = captureDebugEvents()
      const { delegate, end, offerRequest, peer, table } = await sending()

      delegate.tierDemandStarted.mock.mockImplementation(async () => new Promise(() => undefined))
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      peer.connectionStateChange.execute('connected')
      await fakeTime.advanceAsync(0)

      // A camera stated out of service ends each of its sessions and then withdraws every start still pending on its tables, all in one turn.
      void end(offerRequest)
      table.withdraw('as the camera went out of service: every join waiting on it is refused')
      await fakeTime.advanceAsync(60000)

      assert.deepEqual([
        streamLife(events),
        streamsOf(delegate).map(({ tier }) => tier.id),
        [
          ...table.videoTiers.values(),
        ].map(({ asks, demand }) => [asks.armed, demand?.statistics().consumers ?? 0]),
      ], [
        [],
        [1, 2, 3],
        [
          [false, 0],
          [false, 0],
          [false, 0],
        ],
      ])

      fakeTime.uninstall()
    })

    it('publishes the debug event of an end and of a key update that find no session through the reporter their caller hands, naming its camera', async () => {
      const events = captureDebugEvents()
      const { engine } = signaling()
      // The caller's camera holds a context of its accessory's UUID alone, which is all a debug event reads of it.
      const caller = new CameraReporter(() => ({ accessoryUUID: CALLER_ACCESSORY_UUID }) as ControllerAccessoryContext)
      const sessionIdentifier = randomUUID()

      await engine.endSession(sessionIdentifier, caller)
      await engine.updateReceiveKeys(sessionIdentifier, {
        receiveKeysToAdd: [
          {
            key: Buffer.alloc(16, 0x11),
            kid: 1n,
          },
        ],
        receiveKIDsToRemove: [],
      }, caller)

      assert.deepEqual(events, [
        {
          accessoryUUID: CALLER_ACCESSORY_UUID,
          kind: 'end-unheld',
          sentence: `WebRTC session ${sessionIdentifier} has ended already or was never held.`,
          sessionIdentifier,
        },
        {
          accessoryUUID: CALLER_ACCESSORY_UUID,
          keys: 1,
          kind: 'keys-zeroed',
          sentence: `WebRTC session ${sessionIdentifier} is handed 1 receive key while the engine holds no live store for it, and zeroes each.`,
          sessionIdentifier,
        },
      ])
    })

    it('ends a session once for two calls and a later one, and resolves for an identifier it never held', async () => {
      const dispose = mockSymbolMethod(SFrameSealer.prototype, Symbol.dispose)
      const { engine, request } = signaling()
      const offerRequest = request()

      await engine.createOffer(offerRequest)
      await Promise.all([
        engine.endSession(offerRequest.sessionIdentifier, detachedReporter()),
        engine.endSession(offerRequest.sessionIdentifier, detachedReporter()),
      ])
      await engine.endSession(offerRequest.sessionIdentifier, detachedReporter())

      assert.equal(dispose.mock.callCount(), 4)
      assert.deepEqual(new Set(peers.map(peer => peer.connectionState)), new Set(['closed']))
      assert.equal(await engine.endSession(randomUUID(), detachedReporter()), undefined)
    })

    it('zeroes the session key and every stream\'s secret, keys and salt at the teardown, read on the bytes', async () => {
      const { end, engine, request } = signaling()
      const offerRequest = request()
      const offer = await engine.createOffer(offerRequest)
      const key = offer.sframeConfiguration?.key ?? Buffer.alloc(0)

      assert.equal(derivedKeys().length, 4)
      assert.equal(zeroed(key), false)
      assert.equal(derivedKeys().some(({ secret }) => zeroed(secret)), false)

      await end(offerRequest)

      assert.equal(key.length, 32)
      assert.equal(zeroed(key), true)

      for (const { authenticationKey, encryptionKey, salt, secret } of derivedKeys()) {
        assert.deepEqual([
          secret,
          encryptionKey,
          authenticationKey,
          salt,
        ].map(zeroed), [true, true, true, true])
      }
    })

    it('fails the offer of a session ended during it and zeroes its key through the one teardown', async () => {
      const prototype = await weriftPrototype()
      const gather = mock.method(prototype, 'setLocalDescription', async () => new Promise(() => undefined))
      const dispose = mockSymbolMethod(SFrameSealer.prototype, Symbol.dispose)
      const { end, engine, request } = signaling()
      const offerRequest = request()
      const offer = engine.createOffer(offerRequest)

      void offer.catch(() => undefined)

      await until(() => gather.mock.callCount() > 0)

      const [{ sessionKey }] = derivation.mock.calls[0].arguments

      assert.equal(zeroed(sessionKey), false)

      await end(offerRequest)
      await assert.rejects(offer, (error: Error) => error.message.includes(`WebRTC session ${offerRequest.sessionIdentifier} ended during the gather`))

      assert.equal(zeroed(sessionKey), true)
      assert.equal(dispose.mock.callCount(), 4)
      assert.deepEqual([
        builtPeers().length,
        new Set(peers.map(peer => peer.connectionState)),
      ], [
        1,
        new Set(['closed']),
      ])
    })

    it('settles its teardown at the call budget when the connection\'s close never settles', async () => {
      const prototype = await weriftPrototype()
      const { end, engine, request } = signaling()
      const offerRequest = request()

      await engine.createOffer(offerRequest)

      mock.method(prototype, 'close', async () => new Promise(() => undefined))
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      fakeTimeoutSignals()

      let settled = false
      const teardown = end(offerRequest).then(() => {
        settled = true
      })

      await fakeTime.advanceAsync(CALL_TIMEOUT - 1)

      assert.equal(settled, false)

      await fakeTime.advanceAsync(1)
      await teardown

      assert.equal(settled, true)
    })
  })

  describe('a viewer\'s voice', () => {
    it('gives a session of a sensor whose delegate has no talkbackStarted no reader and no RTP subscriber', async () => {
      const lines = captureDebug()
      const { end, engine, offerRequest, peer } = await offered({ talkback: false })
      const made = peer.dtlsTransports.map(transport => subscriptionsOf([transport.onRtp]))

      await answered(engine, offerRequest)
      await end(offerRequest)

      assert.deepEqual(made.flat(), [])
      assert.equal(lines.some(line => /voice packets? and wrote/.test(line)), false)
    })

    it('subscribes the reader to each transport listed at the answer and each a Reoffer newly lists, and takes every subscription off at the teardown', async () => {
      const { end, engine, offerRequest, peer } = await offered()
      // Another engine's offered session, whose transport stands for the one a Reoffer adds.
      const other = await offered()
      const added = other.peer.dtlsTransports[0]
      const listed = peer.dtlsTransports.map(transport => subscriptionsOf([transport.onRtp]))
      const addedMade = subscriptionsOf([added.onRtp])

      await answered(engine, offerRequest)

      assert.deepEqual(listed.map(made => made.length), peer.dtlsTransports.map(() => 1))

      const steps = await reofferSteps(peer)

      steps.local.mock.mockImplementationOnce(async () => {
        const transports = [...peer.dtlsTransports, added]

        Object.defineProperty(peer, 'dtlsTransports', {
          configurable: true,
          get: () => transports,
        })
      })
      await engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: false },
      })

      assert.equal(addedMade.length, 1)

      await end(offerRequest)

      assert.deepEqual([
        ...listed.flat(),
        ...addedMade,
      ].map(unSubscribe => unSubscribe.mock.callCount()), [
        ...listed.flat(),
        ...addedMade,
      ].map(() => 1))

      await other.end(other.offerRequest)
    })

    it('hands a sealed voice packet a transport receives to a sink of its viewer\'s own, starting talkback once for each of two viewers, and ends each sink '
      + 'at the teardown', async () => {
      const { delegate, end, engine, offerRequest, peer, table, talkbacks } = await sending()
      const [transport] = peer.dtlsTransports

      await writeVoiceKey(engine, offerRequest.sessionIdentifier)
      await writeVoiceKey(engine, offerRequest.sessionIdentifier, SECOND_VIEWER)
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 0n))
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 0n, SECOND_VIEWER))
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 1n, SECOND_VIEWER))

      assert.deepEqual(callArguments(delegate.talkbackStarted!).map(([talker]) => talker.sensorUUID), [
        table.sensorUUID,
        table.sensorUUID,
      ])
      assert.deepEqual(talkbacks.map(({ packets }) => packets.length), [1, 2])
      assert.deepEqual(talkbacks.map(({ packets }) => packets[0].readUInt32BE(8)), [VOICE_SSRC, SECOND_VOICE_SSRC])

      for (const packet of talkbacks.flatMap(({ packets }) => packets)) {
        assert.equal(packet[1] & 0x7F, STREAM_TIERS.audioStreamTiers.payloadType)
        assert.deepEqual([
          ...packet.subarray(12),
        ], VOICE_OPUS)
      }

      await end(offerRequest)

      assert.deepEqual(talkbacks.map(({ release }) => release.mock.callCount()), [1, 1])
    })

    it('opens no viewer\'s voice packet while the camera\'s Speaker is muted, starting no sink and keeping a started one, and writes each once the Speaker is '
      + 'unmuted, those that arrived muted among them', async () => {
      let muted = true
      const lines = captureDebug()
      const { delegate, end, engine, offerRequest, peer, talkback } = await sending({
        speakerMuted: () => muted,
      })
      const [transport] = peer.dtlsTransports

      await writeVoiceKey(engine, offerRequest.sessionIdentifier)
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 0n))

      assert.equal(delegate.talkbackStarted?.mock.callCount(), 0)

      muted = false
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 0n))
      muted = true
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 1n))

      assert.equal(talkback.packets.length, 1)
      assert.equal(talkback.release.mock.callCount(), 0)

      muted = false
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 1n))

      assert.equal(delegate.talkbackStarted?.mock.callCount(), 1)
      assert.deepEqual(talkback.packets.map(packet => [
        ...packet.subarray(12),
      ]), [
        VOICE_OPUS,
        VOICE_OPUS,
      ])

      await end(offerRequest)

      // The reader opened only the packets it read unmuted, and no muted packet moved its stream's counter.
      assert.deepEqual(lines.filter(line => /voice packets? and wrote/.test(line)).map(line => line.split(' of them')[0]), [
        `WebRTC session ${offerRequest.sessionIdentifier} opened 2 voice packets and wrote 2`,
      ])
      assert.equal(talkback.release.mock.callCount(), 1)
    })

    it('names a viewer\'s talkback in its lines by the viewer\'s key ID and its session, the second viewer\'s failed writes stated at the teardown', async () => {
      const lines: string[] = []

      mock.method(console, 'error', (...args: unknown[]) => {
        lines.push(args.map(String).join(' '))
      })

      const { end, engine, offerRequest, peer, talkbacks } = await sending()
      const [transport] = peer.dtlsTransports
      const firstFailure = 'TalkbackSink failed to write a packet: Error: The sink failed to write.'

      await writeVoiceKey(engine, offerRequest.sessionIdentifier)
      await writeVoiceKey(engine, offerRequest.sessionIdentifier, SECOND_VIEWER)
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 0n))
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 0n, SECOND_VIEWER))
      talkbacks[1].sink.write.mock.mockImplementation(() => {
        throw new Error('The sink failed to write.')
      })
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 1n, SECOND_VIEWER))
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 2n, SECOND_VIEWER))

      assert.equal(lines.length, 1)
      assert.ok(lines[0].includes(firstFailure))

      await end(offerRequest)

      assert.deepEqual(lines, [
        lines[0],
        `TalkbackSink failed 1 more write before viewer ${SECOND_VOICE_KEY_ID} of WebRTC session ${offerRequest.sessionIdentifier} ended.`,
      ])
      assert.ok(lines[0].includes(firstFailure))
    })

    it('reads no longer as voice the second SSRC of a FID group an applied Reoffer names, a Reoffer that rejects changing nothing', async () => {
      const { end, engine, offerRequest, peer, talkback } = await sending()
      const steps = await reofferSteps(peer)
      const reoffer = {
        sdpOffer: [
          'v=0',
          'm=audio 9 UDP/TLS/RTP/SAVPF 111 97',
          `a=ssrc-group:FID ${VIEWER_SSRC} ${VOICE_SSRC}`,
          '',
        ].join('\r\n'),
        options: { sframeEnabled: false },
      }

      await writeVoiceKey(engine, offerRequest.sessionIdentifier)
      steps.apply.mock.mockImplementationOnce(async () => {
        throw new Error('werift refuses the offer.')
      })
      await assert.rejects(engine.reoffer(offerRequest.sessionIdentifier, reoffer))
      peer.dtlsTransports[0].onRtp.execute(voicePacket(BETTER_VOICE.payloadType, 0n))

      assert.equal(talkback.packets.length, 1)

      await engine.reoffer(offerRequest.sessionIdentifier, reoffer)
      peer.dtlsTransports[0].onRtp.execute(voicePacket(BETTER_VOICE.payloadType, 1n))

      assert.equal(talkback.packets.length, 1)

      await end(offerRequest)
    })

    it('ends a viewer\'s sink inside the update that removes its key, zeroing what the reader derived from it, and leaves the other viewer\'s sink', async () => {
      const { delegate, end, engine, offerRequest, peer, talkbacks } = await sending()
      const [transport] = peer.dtlsTransports

      await writeVoiceKey(engine, offerRequest.sessionIdentifier)
      await writeVoiceKey(engine, offerRequest.sessionIdentifier, SECOND_VIEWER)
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 0n))
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 0n, SECOND_VIEWER))

      const derived = derivedKeys().filter((_, index) => derivation.mock.calls[index].arguments[0].ssrc === VOICE_SSRC)

      await engine.updateReceiveKeys(offerRequest.sessionIdentifier, {
        receiveKeysToAdd: [],
        receiveKIDsToRemove: [
          { kid: VOICE_KEY_ID },
        ],
      }, detachedReporter())

      assert.deepEqual(talkbacks.map(({ release }) => release.mock.callCount()), [1, 0])

      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 1n))
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 1n, SECOND_VIEWER))

      assert.equal(derived.length, 1)
      assert.deepEqual(derived.map(({ secret }) => zeroed(secret)), [true])
      assert.deepEqual(talkbacks.map(({ packets }) => packets.length), [1, 2])

      // The removed key written again in a later update is a new talker, asked for again with a talker of its own, the first one's release left at one.
      await writeVoiceKey(engine, offerRequest.sessionIdentifier)
      transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 2n))

      const talkers = callArguments(delegate.talkbackStarted!).map(([talker]) => talker)

      assert.equal(talkers.length, 3)
      assert.notEqual(talkers[2], talkers[0])
      assert.deepEqual(talkbacks.map(({ packets }) => packets.length), [1, 2, 1])
      assert.deepEqual(talkbacks.map(({ release }) => release.mock.callCount()), [1, 0, 0])

      await end(offerRequest)

      assert.deepEqual(talkbacks.map(({ release }) => release.mock.callCount()), [1, 1, 1])
    })

    for (const { route } of [
      { route: 'the signaling class' },
      { route: 'a failed connection' },
      { route: 'the second viewer\'s talkbackStarted' },
    ]) {
      it(`ends each viewer's sink once when ${route} ends the session`, async () => {
        mock.method(console, 'warn', () => undefined)

        const { delegate, end, engine, offerRequest, peer, talkback } = await sending()
        // The transport is read before the session ends, since the connection's close leaves its list empty.
        const [transport] = peer.dtlsTransports
        const inside = route === 'the second viewer\'s talkbackStarted'
        // The second viewer's sink, answered by its talkbackStarted call.
        const second = keepingSink()

        await writeVoiceKey(engine, offerRequest.sessionIdentifier)
        await writeVoiceKey(engine, offerRequest.sessionIdentifier, SECOND_VIEWER)
        transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 0n))
        delegate.talkbackStarted?.mock.mockImplementationOnce((talker) => {
          if (inside) {
            void end(offerRequest)
          }

          return second.start(talker)
        })
        transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 0n, SECOND_VIEWER))

        if (route === 'a failed connection') {
          peer.connectionStateChange.execute('failed')
        } else {
          await end(offerRequest)
        }

        await settle()
        await end(offerRequest)
        transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 1n))
        transport.onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 1n, SECOND_VIEWER))

        assert.equal(delegate.talkbackStarted?.mock.callCount(), 2)
        assert.deepEqual([talkback, second].map(({ release }) => release.mock.callCount()), [1, 1])
        assert.equal(talkback.packets.length, 1)
        assert.equal(second.packets.length, inside
          ? 0
          : 1)
      })
    }

    it('hands its reader the dependable setting, which reads no packet of the better payload type', async () => {
      const { end, engine, offerRequest, peer, talkback } = await sending({ voice: 'dependable' })

      await writeVoiceKey(engine, offerRequest.sessionIdentifier)
      peer.dtlsTransports[0].onRtp.execute(voicePacket(BETTER_VOICE.payloadType, 0n))

      assert.equal(engine.voice, 'dependable')
      assert.deepEqual(talkback.packets, [])

      peer.dtlsTransports[0].onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 1n))

      assert.equal(talkback.packets.length, 1)

      await end(offerRequest)
    })
  })

  describe('transport feedback', () => {
    // An RTCP transport layer feedback packet of a format, from the viewer's SSRC about its voice stream's: of format 9, one PAUSED entry of RFC 7728,
    // PauseID 1, and of format 1, one generic NACK.
    function feedback(format: number): ReturnType<typeof RtcpPacketConverter.deSerialize>[number] {
      const packet = Buffer.alloc(20)

      packet[0] = 0x80 | format
      packet[1] = 205
      packet.writeUInt16BE(4, 2)
      packet.writeUInt32BE(VIEWER_SSRC, 4)
      packet.writeUInt32BE(format === 9
        ? 0
        : VOICE_SSRC, 8)
      packet.writeUInt32BE(format === 9
        ? VOICE_SSRC
        : 0x00010000, 12)
      packet.writeUInt32BE(format === 9
        ? 0x20000001
        : 0, 16)

      return RtcpPacketConverter.deSerialize(packet)[0]
    }

    // A receiver report from the viewer's SSRC, with no report block.
    function receiverReport(): ReturnType<typeof RtcpPacketConverter.deSerialize>[number] {
      const packet = Buffer.alloc(8)

      packet[0] = 0x80
      packet[1] = 201
      packet.writeUInt16BE(1, 2)
      packet.writeUInt32BE(VIEWER_SSRC, 4)

      return RtcpPacketConverter.deSerialize(packet)[0]
    }

    it('logs a viewer\'s pause and resume feedback once a session, a second and every other RTCP packet logging nothing, and sends nothing for it', async () => {
      const lines = captureDebug()
      const { end, offerRequest, peer, sent } = await sending()
      const [transport] = peer.dtlsTransports

      for (const packet of [
        feedback(9),
        feedback(9),
        feedback(1),
        receiverReport(),
      ]) {
        transport.onRtcp.execute(packet)
      }

      const logged = lines.filter(line => line.includes('pause and resume'))

      assert.equal(logged.length, 1)
      assert.ok(logged[0].includes(`WebRTC session ${offerRequest.sessionIdentifier} was sent pause and resume feedback by its viewer, which changes nothing it `
        + 'sends.'))
      assert.deepEqual(sent, [])

      await end(offerRequest)
    })

    it('takes every RTCP subscription off at the teardown', async () => {
      const { end, engine, offerRequest, peer } = await offered({ talkback: false })
      const made = peer.dtlsTransports.map(transport => subscriptionsOf([transport.onRtcp]))

      await answered(engine, offerRequest)

      assert.deepEqual(made.map(subscribed => subscribed.length), peer.dtlsTransports.map(() => 1))

      await end(offerRequest)

      assert.deepEqual(made.flat().map(unSubscribe => unSubscribe.mock.callCount()), made.flat().map(() => 1))
    })
  })

  // A view asked for on an unpaired connection, which a server in insecure mode lets through: alive, and never authenticated.
  describe('a plain view', () => {
    it('offers a view asked for on an unpaired connection of a sensor whose delegate has no talkbackStarted with no key, no receive store, no reader and no '
      + 'RTP subscriber, its text a paired offer\'s but for its Opus line', async () => {
      const { end, engine, request } = signaling({ talkback: false })
      const unpaired = request(false, false)
      const plain = await engine.createOffer(unpaired)
      const made = latestPeer().dtlsTransports.map(transport => subscriptionsOf([transport.onRtp]))

      assert.equal(derivation.mock.callCount(), 0)

      await answered(engine, unpaired)

      const paired = request()
      const sealed = await engine.createOffer(paired)
      const plainLines = maskedLines(plain.sdpOffer)
      const sealedLines = maskedLines(sealed.sdpOffer)
      const session = heldSession(engine, unpaired.sessionIdentifier)

      assert.equal(Object.hasOwn(plain, 'sframeConfiguration'), false)
      assert.equal(sealed.sframeConfiguration?.key.length, 32)
      assert.deepEqual(made.flat(), [])
      assert.deepEqual([session?.form, session?.receiveKeys, session?.voice], ['plain', undefined, undefined])
      assert.equal(plainLines.length, sealedLines.length)
      assert.deepEqual(sealedLines.map((line, index) => [line, plainLines[index]]).filter(([sealedLine, plainLine]) => sealedLine !== plainLine), [
        ['a=rtpmap:110 opus/48000', 'a=rtpmap:110 opus/48000/2'],
      ])
      assert.deepEqual([plainLines, sealedLines].map(lines => lines.filter(line => line.startsWith('a=fmtp:110'))), [
        ['a=fmtp:110 minptime=20;useinbandfec=0'],
        ['a=fmtp:110 minptime=20;useinbandfec=0'],
      ])

      await end(unpaired)
      await end(paired)
    })

    it('joins every tier of a plain view at connected and sends each frame unsealed, a picture in the packets a cutter of the engine\'s size cuts and a '
      + 'sound in one', async () => {
      const { delegate, end, offerRequest, peer, sent, ssrcs, table } = await sending({ paired: false })

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })

      const placed: number[] = []
      const watching = table.joinFrames(table.videoTiers.get(1)!, 'video', rowHolder(), {
        take: (_frame, timestamp) => placed.push(timestamp),
      })

      await settle()
      accepted(peer)
      peer.connectionStateChange.execute('connected')
      await settle()

      assert.deepEqual(callArguments(delegate.tierDemandStarted).map(([stream]) => stream.tier.id), [1, 2, 3])

      const stream = streamOf(delegate, 1)
      const frames = [
        withParameterSets(picture(3000, 2)),
        picture(40, 3),
      ]
      const sound = Buffer.alloc(60, 9)

      writeTierFrame(stream, 'video', { data: frames[0], keyframe: true, time: 33333 })
      writeTierFrame(stream, 'audio', { data: sound, time: 33333 })
      writeTierFrame(stream, 'video', { data: frames[1], time: 66667 })
      await fakeTime.advanceAsync(67)

      const cuts = frames.map(cutPicture)
      const packets = sent.filter(({ ssrc }) => ssrc === ssrcs[0])
      const sounds = sent.filter(({ ssrc }) => ssrc === ssrcs[3])
      const first = packets[0].packet.header.sequenceNumber

      assert.equal(sent.length, packets.length + sounds.length)
      assert.deepEqual(packets.map(({ sentPayload }) => sentPayload.toString('hex')), cuts.flat())
      assert.deepEqual(packets.map(({ packet }) => packet.header.marker), cuts.flatMap(cut => cut.map((_payload, index) => index === cut.length - 1)))
      assert.deepEqual(packets.map(({ packet }) => packet.header.sequenceNumber), packets.map((_packet, step) => (first + step) % 0x10000))
      assert.deepEqual(packets.map(({ packet }) => packet.header.timestamp), cuts.flatMap((cut, index) => cut.map(() => placed[index] >>> 0)))
      assert.equal(packets.every(({ packet }) => packet.header.payloadType === 99 && packet.payload.length <= 1088), true)
      assert.deepEqual(sounds.map(({ packet, sentPayload }) => [packet.header.payloadType, sentPayload]), [
        [110, sound],
      ])

      watching.release()
      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('hands each packet of a plain view a payload buffer of its own, shared with no other packet and unchanged after its send', async () => {
      const { delegate, end, offerRequest, peer, sent } = await sending({ paired: false })

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      accepted(peer)
      peer.connectionStateChange.execute('connected')
      await settle()

      for (const [tierId, length] of [
        [1, 3000],
        [2, 2500],
        [3, 900],
      ]) {
        writeTierFrame(streamOf(delegate, tierId), 'video', {
          data: withParameterSets(picture(length, tierId)),
          keyframe: true,
          time: 0,
        })
      }

      writeTierFrame(streamOf(delegate, 1), 'audio', {
        data: Buffer.alloc(60, 9),
        time: 0,
      })
      await fakeTime.advanceAsync(0)

      const payloads = sent.map(({ packet }) => packet.payload)
      const overlapping = payloads.some((payload, index) => payloads.slice(index + 1).some(other => (other.buffer === payload.buffer)
        && (other.byteOffset < payload.byteOffset + payload.length) && (payload.byteOffset < other.byteOffset + other.length)))

      assert.ok(payloads.length > 4)
      assert.equal(overlapping, false)
      assert.equal(sent.every(({ packet, sentPayload }) => packet.payload.equals(sentPayload)), true)

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('keeps a plain view plain when its connection completes Pair Verify before it connects, holding no listener on that connection', async () => {
      const { delegate, end, offerRequest, peer, sent, ssrcs } = await sending({ paired: false })
      const { connection } = offerRequest

      mock.method(connection, 'isAuthenticated', () => true)
      connection.emit(HAPConnectionEvent.AUTHENTICATED, CONTROLLER_USERNAME)
      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      accepted(peer)
      peer.connectionStateChange.execute('connected')
      await settle()

      const frame = withParameterSets(picture(3000, 4))

      writeTierFrame(streamOf(delegate, 1), 'video', { data: frame, keyframe: true, time: 0 })
      await fakeTime.advanceAsync(0)

      assert.deepEqual(sent.filter(({ ssrc }) => ssrc === ssrcs[0]).map(({ sentPayload }) => sentPayload.toString('hex')), cutPicture(frame))
      assert.equal(derivation.mock.callCount(), 0)
      assert.deepEqual(getEventListeners(connection, HAPConnectionEvent.AUTHENTICATED), [])

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('zeroes inside the call every receive key an update hands a plain view, holding none, and writes the keys-zeroed event', async () => {
      const events = captureDebugEvents()
      const { end, engine, offerRequest } = await sending({ paired: false })
      const { sessionIdentifier } = offerRequest
      const keys = [
        Buffer.alloc(32, 0x41),
        Buffer.alloc(32, 0x42),
      ]
      const update = engine.updateReceiveKeys(sessionIdentifier, {
        receiveKeysToAdd: keys.map((key, index) => ({
          key,
          kid: BigInt(0x8001 + index),
        })),
        receiveKIDsToRemove: [],
      }, detachedReporter())

      assert.deepEqual(keys.map(zeroed), [true, true])

      await update

      const zeroings = events.filter(({ kind }) => kind === 'keys-zeroed')

      assert.equal(reaches(engine, keys), false)
      assert.equal(zeroings.length, 1)
      assert.partialDeepStrictEqual(zeroings[0], {
        keys: 2,
        sentence: `WebRTC session ${sessionIdentifier} is handed 2 receive keys while the engine holds no live store for it, and zeroes each.`,
        sessionIdentifier,
      })

      await end(offerRequest)
    })

    it('answers a plain view\'s Reoffer with its text and no key, and goes on sending each picture cut after it', async () => {
      const { delegate, end, engine, offerRequest, peer, sent, ssrcs } = await sending({ paired: false })

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      accepted(peer)
      peer.connectionStateChange.execute('connected')
      await settle()

      const stream = streamOf(delegate, 1)
      const frames = [
        withParameterSets(picture(100, 1)),
        picture(100, 2),
      ]

      writeTierFrame(stream, 'video', { data: frames[0], keyframe: true, time: 0 })
      await fakeTime.advanceAsync(0)
      await reofferSteps(peer)
      assert.deepEqual(await engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: true },
      }), {
        sdpAnswer: REOFFER_ANSWER_SDP,
      })
      writeTierFrame(stream, 'video', { data: frames[1], time: 33333 })
      await fakeTime.advanceAsync(34)

      assert.deepEqual(sent.filter(({ ssrc }) => ssrc === ssrcs[0]).map(({ sentPayload }) => sentPayload.toString('hex')), frames.flatMap(cutPicture))
      assert.equal(derivation.mock.callCount(), 0)

      fakeTime.uninstall()
      await end(offerRequest)
    })

    it('writes a plain view\'s form in its offer event and its frames taken in its sent event, and no SDP text, address or candidate in any event', async () => {
      const events = captureDebugEvents()
      const { delegate, end, offer, offerRequest, peer } = await sending({ paired: false })
      const { sessionIdentifier } = offerRequest
      const credentials = sectionsOf(offer.sdpOffer)[0].filter(line => /^a=(?:ice-ufrag|ice-pwd|fingerprint):/.test(line))
        .map(line => line.slice(line.indexOf(':') + 1))
      const frame = withParameterSets(picture(3000, 6))

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      accepted(peer)
      peer.connectionStateChange.execute('connected')
      await settle()
      writeTierFrame(streamOf(delegate, 1), 'video', { data: frame, keyframe: true, time: 0 })
      await fakeTime.advanceAsync(0)
      fakeTime.uninstall()
      await end(offerRequest)

      const packets = cutPicture(frame).length
      const made = events.find(({ kind }) => kind === 'offer-made')!

      assert.equal(made.form, 'plain')
      assert.match(made.sentence, new RegExp(`^WebRTC session ${sessionIdentifier} offers a plain view of 3 video and 1 audio section with the candidates `))
      assert.partialDeepStrictEqual(events.find(({ kind }) => kind === 'session-sent'), {
        failedSends: 0,
        frames: 1,
        packets,
        sentence: `WebRTC session ${sessionIdentifier} took 1 frame to send plain and handed werift ${packets} packets, 0 of whose sends werift rejected.`,
      })
      assert.equal(credentials.length, 3)

      // Each event is read whole but for the session's identifier, whose random digits can hold the offer's four-digit ICE username fragment by chance.
      for (const line of events.map(event => JSON.stringify(event).replaceAll(sessionIdentifier, ''))) {
        for (const needle of [
          '127.0.0.1',
          'candidate:',
          'a=',
          'v=0',
          'IN IP4',
          '192.0.2.20',
          '.local',
          ...credentials,
        ]) {
          assert.ok(!line.includes(needle))
        }
      }
    })
  })

  // A plain view of a sensor whose delegate takes talkback, whose viewer, a browser, sends its voice on the view's audio section with no SFrame.
  describe('a plain view\'s voice', () => {
    it('offers a plain view of a sensor whose delegate takes talkback its audio section two-way, its text a paired offer\'s but for that direction and its '
      + 'Opus line, and holds its plain reader where a sealed session holds its keyed one', async () => {
      const { end, engine, request } = signaling()
      const unpaired = request(false, false)
      const plain = await engine.createOffer(unpaired)
      const paired = request()
      const sealed = await engine.createOffer(paired)
      const plainLines = maskedLines(plain.sdpOffer)
      const sealedLines = maskedLines(sealed.sdpOffer)
      const plainSession = heldSession(engine, unpaired.sessionIdentifier)
      const sealedSession = heldSession(engine, paired.sessionIdentifier)

      assert.equal(plainLines.length, sealedLines.length)
      assert.deepEqual(sealedLines.map((line, index) => [line, plainLines[index]]).filter(([sealedLine, plainLine]) => sealedLine !== plainLine), [
        ['a=sendonly', 'a=sendrecv'],
        ['a=rtpmap:110 opus/48000', 'a=rtpmap:110 opus/48000/2'],
      ])
      assert.deepEqual([plainLines, sealedLines].map(lines => lines.filter(line => line.startsWith('a=fmtp:110'))), [
        ['a=fmtp:110 minptime=20;useinbandfec=0'],
        ['a=fmtp:110 minptime=20;useinbandfec=0'],
      ])
      assert.ok(plainSession?.plainVoice instanceof PlainVoice)
      assert.deepEqual([plainSession?.voice, plainSession?.receiveKeys], [undefined, undefined])
      assert.ok(sealedSession?.voice instanceof ViewerVoice)
      assert.equal(sealedSession?.plainVoice, undefined)

      await end(unpaired)
      await end(paired)
    })

    it('subscribes a plain session\'s reader to each transport listed at the answer and each a Reoffer newly lists, and takes every subscription off at the '
      + 'teardown', async () => {
      const { end, engine, offerRequest, peer } = await offered({ paired: false })
      // Another engine's offered session, whose transport stands for the one a Reoffer adds.
      const other = await offered({ paired: false })
      const added = other.peer.dtlsTransports[0]
      const listed = peer.dtlsTransports.map(transport => subscriptionsOf([transport.onRtp]))
      const addedMade = subscriptionsOf([added.onRtp])

      await answered(engine, offerRequest)

      assert.deepEqual(listed.map(made => made.length), peer.dtlsTransports.map(() => 1))

      const steps = await reofferSteps(peer)

      steps.local.mock.mockImplementationOnce(async () => {
        const transports = [...peer.dtlsTransports, added]

        Object.defineProperty(peer, 'dtlsTransports', {
          configurable: true,
          get: () => transports,
        })
      })
      await engine.reoffer(offerRequest.sessionIdentifier, {
        sdpOffer: REOFFER_SDP,
        options: { sframeEnabled: false },
      })

      assert.equal(addedMade.length, 1)

      await end(offerRequest)

      assert.deepEqual([
        ...listed.flat(),
        ...addedMade,
      ].map(unSubscribe => unSubscribe.mock.callCount()), [
        ...listed.flat(),
        ...addedMade,
      ].map(() => 1))

      await other.end(other.offerRequest)
    })

    it('hands a plain view\'s sink what a transport receives from its viewer\'s first packet that says voice on, under the library\'s header, asking the '
      + 'talker once, and starts nothing while the camera\'s Speaker is muted', async () => {
      const { delegate, end, offerRequest, peer, table, talkback } = await sending({ paired: false })
      const [transport] = peer.dtlsTransports

      transport.onRtp.execute(plainPacket(PLAIN_SILENCE, 10))
      transport.onRtp.execute(plainPacket(VOICE_OPUS, 11))
      transport.onRtp.execute(plainPacket(PLAIN_SILENCE, 12))

      assert.deepEqual(callArguments(delegate.talkbackStarted!).map(([talker]) => talker.sensorUUID), [table.sensorUUID])
      assert.deepEqual(talkback.packets.map(packet => [
        packet[0],
        packet[1],
        packet.readUInt16BE(2),
        packet.readUInt32BE(4),
        packet.readUInt32BE(8),
        packet.toString('hex', 12),
      ]), [
        [
          0x80,
          0x80 | STREAM_TIERS.audioStreamTiers.payloadType,
          11,
          48000 + 11 * 960,
          PLAIN_SSRC,
          Buffer.from(VOICE_OPUS).toString('hex'),
        ],
        [
          0x80,
          STREAM_TIERS.audioStreamTiers.payloadType,
          12,
          48000 + 12 * 960,
          PLAIN_SSRC,
          Buffer.from(PLAIN_SILENCE).toString('hex'),
        ],
      ])

      await end(offerRequest)

      const muted = await sending({
        paired: false,
        speakerMuted: () => true,
      })

      muted.peer.dtlsTransports[0].onRtp.execute(plainPacket(VOICE_OPUS, 11))

      assert.equal(muted.delegate.talkbackStarted?.mock.callCount(), 0)
      assert.deepEqual(muted.talkback.packets, [])

      await muted.end(muted.offerRequest)
    })

    for (const { route } of [
      { route: 'the signaling class' },
      { route: 'a failed connection' },
      { route: 'the plain view\'s closed transport' },
      { route: 'an end begun inside talkbackStarted' },
    ]) {
      it(`releases a plain view's talker once when ${route} ends the session, writing nothing after and asking no second time`, async () => {
        mock.method(console, 'warn', () => undefined)

        const events = captureDebugEvents()
        const { delegate, end, offerRequest, peer, talkback } = await sending({ paired: false })
        // The transport is read before the session ends, since the connection's close leaves its list empty.
        const [transport] = peer.dtlsTransports
        const inside = route === 'an end begun inside talkbackStarted'

        delegate.talkbackStarted?.mock.mockImplementationOnce((talker) => {
          if (inside) {
            void end(offerRequest)
          }

          return talkback.start(talker)
        })
        transport.onRtp.execute(plainPacket(VOICE_OPUS, 0))

        if (route === 'a failed connection') {
          peer.connectionStateChange.execute('failed')
        } else if (route === 'the plain view\'s closed transport') {
          scriptTransport(transport, 'closed')
        } else {
          await end(offerRequest)
        }

        await settle()
        await end(offerRequest)
        transport.onRtp.execute(plainPacket(VOICE_OPUS, 1))

        assert.equal(delegate.talkbackStarted?.mock.callCount(), 1)
        assert.equal(talkback.release.mock.callCount(), 1)
        assert.equal(talkback.packets.length, inside
          ? 0
          : 1)
        assert.equal(events.filter(({ kind }) => kind === 'plain-voice-summary').length, 1)
      })
    }

    it('starts a talker of its own for each of two plain views of one engine, each written its own packets, and reaches talkbackStarted through a call of '
      + 'its own for a plain and a sealed view of one sensor', async () => {
      const { delegate, end, engine, request, talkbacks } = signaling()
      const requests = [
        request(false, false),
        request(false, false),
        request(),
      ]
      const transports: RTCDtlsTransport[] = []

      for (const offerRequest of requests) {
        await engine.createOffer(offerRequest)
        transports.push(latestPeer().dtlsTransports[0])
        await answered(engine, offerRequest)
      }

      await writeVoiceKey(engine, requests[2].sessionIdentifier)
      transports[0].onRtp.execute(plainPacket(VOICE_OPUS, 0))
      transports[1].onRtp.execute(plainPacket(VOICE_OPUS, 100, SECOND_PLAIN_SSRC))
      transports[1].onRtp.execute(plainPacket(VOICE_OPUS, 101, SECOND_PLAIN_SSRC))
      transports[2].onRtp.execute(voicePacket(DEPENDABLE_VOICE.payloadType, 0n))

      assert.equal(delegate.talkbackStarted?.mock.callCount(), 3)
      assert.deepEqual(talkbacks.map(({ packets }) => packets.map(packet => [
        packet.readUInt32BE(8),
        packet.readUInt16BE(2),
      ])), [
        [
          [PLAIN_SSRC, 0],
        ],
        [
          [SECOND_PLAIN_SSRC, 100],
          [SECOND_PLAIN_SSRC, 101],
        ],
        [
          [VOICE_SSRC, 500],
        ],
      ])

      for (const offerRequest of requests) {
        await end(offerRequest)
      }

      assert.deepEqual(talkbacks.map(({ release }) => release.mock.callCount()), [1, 1, 1])
    })

    it('names a plain view\'s talker in its lines by its session, its failed writes stated at the teardown', async () => {
      const lines: string[] = []

      mock.method(console, 'error', (...args: unknown[]) => {
        lines.push(args.map(String).join(' '))
      })

      const { end, offerRequest, peer, talkback } = await sending({ paired: false })
      const [transport] = peer.dtlsTransports
      const firstFailure = 'TalkbackSink failed to write a packet: Error: The sink failed to write.'

      transport.onRtp.execute(plainPacket(VOICE_OPUS, 0))
      talkback.sink.write.mock.mockImplementation(() => {
        throw new Error('The sink failed to write.')
      })
      transport.onRtp.execute(plainPacket(VOICE_OPUS, 1))
      transport.onRtp.execute(plainPacket(VOICE_OPUS, 2))

      assert.equal(lines.length, 1)
      assert.ok(lines[0].includes(firstFailure))

      await end(offerRequest)

      assert.deepEqual(lines, [
        lines[0],
        `TalkbackSink failed 1 more write before the viewer of WebRTC session ${offerRequest.sessionIdentifier} ended.`,
      ])
      assert.ok(lines[0].includes(firstFailure))
    })

    it('serves a plain view of a sensor whose delegate has no talkbackStarted with its audio section send-only, no reader and no RTP subscriber, sending '
      + 'its sound once and writing no voice summary at its end', async () => {
      const events = captureDebugEvents()
      const { delegate, end, engine, offer, offerRequest, peer } = await offered({ paired: false, talkback: false })
      const made = peer.dtlsTransports.map(transport => subscriptionsOf([transport.onRtp]))
      const ssrcs = ssrcsOf(offer.sdpOffer)
      const sent: { readonly payload: Buffer, readonly ssrc: number }[] = []

      for (const sender of peer.getSenders()) {
        mock.method(sender, 'sendRtp', async (packet: werift.RtpPacket) => {
          sent.push({
            payload: Buffer.from(packet.payload),
            ssrc: sender.ssrc,
          })
        })
      }

      await answered(engine, offerRequest)

      const session = heldSession(engine, offerRequest.sessionIdentifier)

      fakeTime.install({
        fake: ['setTimeout', 'performance'],
      })
      accepted(peer)
      peer.connectionStateChange.execute('connected')
      await settle()

      const sound = Buffer.alloc(60, 9)

      writeTierFrame(streamOf(delegate, 1), 'video', {
        data: withParameterSets(picture(300, 1)),
        keyframe: true,
        time: 0,
      })
      writeTierFrame(streamOf(delegate, 1), 'audio', { data: sound, time: 0 })
      await fakeTime.advanceAsync(0)
      fakeTime.uninstall()
      await end(offerRequest)

      assert.ok(sectionsOf(offer.sdpOffer).at(-1)?.includes('a=sendonly'))
      assert.deepEqual(made.flat(), [])
      assert.deepEqual([session?.plainVoice, session?.voice], [undefined, undefined])
      assert.deepEqual(sent.filter(({ ssrc }) => ssrc === ssrcs[3]).map(({ payload }) => payload), [sound])
      assert.equal(events.filter(({ kind }) => kind === 'session-sent').length, 1)
      assert.deepEqual(events.filter(({ kind }) => ['plain-voice-summary', 'voice-summary'].includes(kind)), [])
    })
  })

  // How a view ends at its own DTLS transport's close or failure, its own transport's or one an applied Reoffer added.
  describe('a plain view\'s end', () => {
    for (const { transport, outcome, paired, reoffered, state, talkback, warning } of [
      {
        outcome: 'raising no problem',
        paired: false,
        reoffered: false,
        state: 'closed' as const,
        talkback: true,
        transport: 'a plain view\'s connected DTLS transport',
        warning: undefined,
      },
      {
        outcome: 'raising no problem, without talkback',
        paired: false,
        reoffered: false,
        state: 'closed' as const,
        talkback: false,
        transport: 'a plain view\'s connected DTLS transport',
        warning: undefined,
      },
      {
        outcome: 'warning of a lost connection',
        paired: false,
        reoffered: false,
        state: 'failed' as const,
        talkback: true,
        transport: 'a plain view\'s own DTLS transport',
        warning: 'lost its connection. The session ends.',
      },
      {
        outcome: 'warning of a failed DTLS transport',
        paired: false,
        reoffered: true,
        state: 'failed' as const,
        talkback: true,
        transport: 'a plain view\'s Reoffer-added transport',
        warning: 'had its DTLS transport failed. The session ends.',
      },
      {
        outcome: 'raising no problem',
        paired: false,
        reoffered: true,
        state: 'closed' as const,
        talkback: true,
        transport: 'a plain view\'s Reoffer-added transport',
        warning: undefined,
      },
      {
        outcome: 'warning of a failed DTLS transport',
        paired: true,
        reoffered: true,
        state: 'failed' as const,
        talkback: true,
        transport: 'a sealed view\'s Reoffer-added transport',
        warning: 'had its DTLS transport failed. The session ends.',
      },
    ]) {
      it(`ends a session once through the signaling class when ${transport} reads ${state}, ${outcome}`, async () => {
        const { problems, reporter } = heardProblems()
        const events = captureDebugEvents()
        const { ends, engine, offerRequest, peer } = await sending({ paired, reporter, talkback })
        const { sessionIdentifier } = offerRequest
        // Another engine's offered session, whose transport stands for the one a Reoffer adds.
        const other = await offered()
        const [own] = peer.dtlsTransports
        const added = other.peer.dtlsTransports[0]

        if (reoffered) {
          const steps = await reofferSteps(peer)

          steps.local.mock.mockImplementationOnce(async () => {
            const listed = [...peer.dtlsTransports, added]

            Object.defineProperty(peer, 'dtlsTransports', {
              configurable: true,
              get: () => listed,
            })
          })
          await engine.reoffer(sessionIdentifier, {
            sdpOffer: REOFFER_SDP,
            options: { sframeEnabled: false },
          })
          scriptTransport(added, state)
        } else {
          accepted(peer)
          peer.connectionStateChange.execute('connected')
          scriptTransport(own, state)

          if (state === 'failed') {
            peer.connectionStateChange.execute('failed')
          }
        }

        await settle()

        assert.deepEqual(callArguments(ends), [
          [SENSOR_UUID, sessionIdentifier],
        ])
        assert.deepEqual(problems.map(({ kind, sentence }) => [kind, sentence]), (warning === undefined)
          ? []
          : [
              ['view-failed', `WebRTC session ${sessionIdentifier} ${warning}`],
            ])
        assert.deepEqual(events.filter(({ kind }) => kind === 'viewer-closed').map(({ sentence }) => sentence), (warning === undefined)
          ? [`WebRTC session ${sessionIdentifier} ends, its viewer having closed its DTLS transport.`]
          : [])

        await other.end(other.offerRequest)
      })
    }
  })
})
