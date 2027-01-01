import type { Mock } from 'node:test'
import type * as werift from 'werift'
import type { RTCPeerConnection } from 'werift'

import type { KeepingSink } from '../../../test-utils/talkbackSink.js'
import type { AccessoryInformation, CameraWebRTCStreamManagement } from '../../definitions/index.js'
import type { TierStream } from '../StreamingOptions.js'
import type { WebRTCOffer, WebRTCOfferRequest } from '../WebRTCStreamManagement.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, it, mock } from 'node:test'

import { H265RtpPayload } from 'werift'

import { CameraController, Characteristic, Service } from '../../../index.js'
import { callArguments } from '../../../test-utils/callArguments.js'
import {
  disposedOf,
  endsOf,
  FIRST_VIDEO_SENSOR,
  handPublishedContext,
  NUMBERED_ACCESSORY_UUID,
  pendingStart,
  scriptedTierDelegate,
  SECOND_VIDEO_SENSOR,
  signalOf,
  streamsOf,
  twoSensorCameraOptions,
} from '../../../test-utils/cameraFixtures.js'
import { buildEmitterConnection } from '../../../test-utils/connectionFixtures.js'
import { withParameterSets, writeTierFrame } from '../../../test-utils/mp4Fixtures.js'
import { onlyArgument } from '../../../test-utils/onlyArgument.js'
import { detachedReporter } from '../../../test-utils/reporterFixtures.js'
import { afterRow } from '../../../test-utils/runner/afterRow.js'
import { until } from '../../../test-utils/settle.js'
import { openSFrameReference } from '../../../test-utils/sframeVectors.js'
import { connections } from '../../../test-utils/shims/weriftLoader.js'
import { keepingSink } from '../../../test-utils/talkbackSink.js'
import { picture, realTimePause, SENSOR_UUID, ssrcsOf, STREAM_TIERS } from '../../../test-utils/webRTCEngineFixtures.js'
import { TierBuffer } from '../buffer/CameraBuffer.js'
import {
  decodeWebRTCSessionStatusResponse,
  decodeWebRTCSolicitOfferResponse,
  encodeWebRTCProvideAnswerRequest,
  encodeWebRTCSolicitOfferRequest,
  WebRTCSolicitOfferStatus,
  WebRTCStreamingStatus,
} from '../capabilities/webrtc.js'
import { FrameCutter } from '../rtp/FrameCutter.js'
import { firstSequence, SEQUENCE_RANGE } from '../rtp/packetRules.js'
import { FRAME_LENGTH_SIZE } from '../StreamingOptions.js'
import { TierTable } from '../TierTable.js'
import { ENGINE_PACKET_SIZE } from './EngineSession.js'
import { deriveStreamKeys, FIRST_PAYLOAD, LAST_PAYLOAD, sealSFrame, SFRAME_AUDIO_SUITE } from './sframe.js'
import { BETTER_VOICE, DEPENDABLE_VOICE } from './voice/ViewerVoice.js'
import { WebRTCEngine } from './WebRTCEngine.js'
import { loadWerift } from './werift.js'

// Every connection made through the stand-in for werift's loader, the engine's and the far end's, in the order made, each with its transports on 127.0.0.1.
const { peers } = connections

// The identifier the offer gives the RID header extension in every section, after the MID's.
const RID_EXTENSION = 4

// A session the engine offered, the far end answered and both connected over the loopback interface, with what the far end received by SSRC.
interface Loopback {
  readonly delegate: { readonly tierDemandStarted: Mock<(...args: any[]) => any> }
  readonly engine: WebRTCEngine
  readonly far: RTCPeerConnection
  readonly near: RTCPeerConnection
  readonly offer: WebRTCOffer
  readonly offerRequest: WebRTCOfferRequest
  readonly received: Map<number, werift.RtpPacket[]>
  // The sink the delegate's talkbackStarted answers.
  readonly talkback: KeepingSink
  // Ends the session as the signaling class does at any of its exits: the request's signal aborted, then the engine's endSession.
  end: () => Promise<void>
  // The stream a video tier's demand handed the plugin at its start.
  streamOf: (tierId: number) => TierStream
}

// A far end made from the exports of the loader's stand-in, ICE-lite as Apple's relay is: the engine nominates toward it as toward a hub's view, and it takes the
// DTLS client's part. It takes no STUN server, as the engine's own connection takes none: with an empty list alone werift still looks up the public server it
// defaults to.
async function farEnd(): Promise<RTCPeerConnection> {
  const { RTCPeerConnection: PeerConnection, RTCRtpCodecParameters, useSdesMid, useSdesRTPStreamId } = await loadWerift()
  const extensions = [
    useSdesMid(),
    useSdesRTPStreamId(),
  ]

  return new PeerConnection({
    bundlePolicy: 'max-bundle',
    codecs: {
      audio: [
        new RTCRtpCodecParameters({
          channels: 1,
          clockRate: 48000,
          mimeType: 'audio/opus',
          payloadType: 110,
        }),
      ],
      video: [
        new RTCRtpCodecParameters({
          clockRate: 90000,
          mimeType: 'video/H265',
          payloadType: 99,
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
    iceLite: true,
    iceServers: [],
    iceUseDefaultStunServer: false,
  })
}

// The far end's answer to an offer, as an ICE-lite DTLS client writes it.
function answerOf(far: RTCPeerConnection): string {
  const answer = far.localDescription?.sdp ?? ''

  assert.ok(answer.includes('a=ice-lite'))
  assert.ok(answer.includes('a=setup:active'))

  return answer
}

// What a row asks of its loopback session: an edit of the far end's answer before the engine takes it, none by default, how many demands it waits to see
// started, one for each tier by default, whether its connection is paired, paired by default, and whether its far end talks, answering the audio section
// two-way as a browser that sends its voice does, silent by default.
interface LoopbackOptions {
  readonly answer?: (sdp: string) => string
  readonly demands?: number
  readonly paired?: boolean
  readonly talks?: boolean
}

async function loopback({ answer = sdp => sdp, demands = 3, paired = true, talks = false }: LoopbackOptions = {}): Promise<Loopback> {
  const controller = new AbortController()
  const talkback = keepingSink()
  const delegate = {
    talkbackStarted: mock.fn(() => talkback.sink),
    tierDemandStarted: mock.fn(),
  }
  const reporter = detachedReporter()
  const table = new TierTable(delegate, STREAM_TIERS, tier => new TierBuffer(tier), reporter)
  const offerRequest: WebRTCOfferRequest = {
    connection: buildEmitterConnection('IPv6', { paired }),
    options: { sframeEnabled: false },
    reporter,
    sensorUUID: SENSOR_UUID,
    sessionIdentifier: randomUUID(),
    signal: controller.signal,
  }
  let engine: WebRTCEngine | undefined
  const ended = mock.fn(async () => {
    controller.abort()
    await engine?.endSession(offerRequest.sessionIdentifier, reporter)
  })

  engine = new WebRTCEngine({
    endSession: ended,
    speakerMuted: () => false,
    tierTable: sensorUUID => sensorUUID === SENSOR_UUID
      ? table
      : undefined,
  })
  const offer = await engine.createOffer(offerRequest)
  // The connection the offer stands on is the last one made: the engine closes a connection whose SSRCs share their low sixteen bits and builds another.
  const near = peers[peers.length - 1]
  const far = await farEnd()
  const received = new Map<number, werift.RtpPacket[]>()
  // Each end that has reported connected, kept as it reports: a session can end at its first report, which closes the engine's end at once.
  const connected = new Set<RTCPeerConnection>()

  for (const side of [near, far]) {
    side.connectionStateChange.subscribe((state) => {
      if (state === 'connected') {
        connected.add(side)
      }
    })
  }

  await far.setRemoteDescription({ sdp: offer.sdpOffer, type: 'offer' })

  if (talks) {
    far.getTransceivers().find(({ kind }) => kind === 'audio')?.setDirection('sendrecv')
  }

  await far.setLocalDescription(await far.createAnswer())
  far.dtlsTransports[0].onRtp.subscribe((packet) => {
    received.set(packet.header.ssrc, [
      ...(received.get(packet.header.ssrc) ?? []),
      packet,
    ])
  })

  await engine.acceptAnswer(offerRequest.sessionIdentifier, {
    sdpAnswer: answer(answerOf(far)),
    additionalCandidates: [],
  })
  // Both ends report connected before a row sends: the far end, the DTLS client, may finish its handshake a moment after the engine's side does.
  await until(() => (connected.size === 2) && (delegate.tierDemandStarted.mock.callCount() === demands), realTimePause)

  return {
    delegate,
    end: async () => ended(),
    engine,
    far,
    near,
    offer,
    offerRequest,
    received,
    streamOf: tierId => callArguments(delegate.tierDemandStarted).find(([started]) => (started as TierStream).tier.id === tierId)![0] as TierStream,
    talkback,
  }
}

/* The ciphertexts a stream's packets carry, each put back from the payloads that run from one marked first to the next. The packets are read in sequence
 * order, each by its distance from the stream's first packet within the sequence range, which means a stream whose numbers wrap reads in the order it was sent.
 */
function ciphertextsOf(packets: readonly werift.RtpPacket[]): Buffer[] {
  const first = packets[0]?.header.sequenceNumber ?? 0
  const distance = ({ header }: werift.RtpPacket): number => (header.sequenceNumber - first + SEQUENCE_RANGE) % SEQUENCE_RANGE
  const ordered = packets.toSorted((left, right) => distance(left) - distance(right))
  const ciphertexts: Buffer[][] = []

  for (const { payload } of ordered) {
    if (payload[0] & FIRST_PAYLOAD) {
      ciphertexts.push([])
    }

    ciphertexts.at(-1)?.push(payload.subarray(1))
  }

  return ciphertexts.map(pieces => Buffer.concat(pieces))
}

/* An answer with the sections its MIDs name refused as a browser refuses one, on port 0 and out of the bundle group, and the section of one more MID
 * answered inactive.
 */
function edited(sdp: string, refused: readonly string[], inactive?: string): string {
  const [head, ...sections] = sdp.split('\r\nm=')
  const midOf = (section: string): string => /\r\na=mid:(\S+)/.exec(section)?.[1] ?? ''
  const bundled = sections.map(midOf).filter(mid => !refused.includes(mid))
  const answered = sections.map((section) => {
    if (refused.includes(midOf(section))) {
      return section.replace(/^(\w+) 9 /, '$1 0 ')
    }

    return (midOf(section) === inactive)
      ? section.replace('a=recvonly', 'a=inactive')
      : section
  })

  return [
    head.replace(/a=group:BUNDLE[^\r]*/, `a=group:BUNDLE ${bundled.join(' ')}`),
    ...answered,
  ].join('\r\nm=')
}

// The far end's answer with the second video section refused and the third answered inactive, the directions werift's apply of it leaves on the engine's
// transceivers in the offer's order, and the answer with every video section refused.
const refusedAndIdle = (sdp: string): string => edited(sdp, ['1'], '2')
const REFUSED_AND_IDLE_DIRECTIONS = [
  'sendonly',
  'stopped',
  'inactive',
  'sendonly',
]
const videoRefused = (sdp: string): string => edited(sdp, ['0', '1', '2'])

// The tiers whose demands a session started, in the order started.
function startedTiers(delegate: Loopback['delegate']): number[] {
  return callArguments(delegate.tierDemandStarted).map(([started]) => (started as TierStream).tier.id)
}

// A stream's packets in the order sent, each read by its distance from the stream's first packet within the sequence range.
function inSequence(packets: readonly werift.RtpPacket[]): werift.RtpPacket[] {
  const first = packets[0]?.header.sequenceNumber ?? 0

  return packets.toSorted((left, right) => ((left.header.sequenceNumber - first + SEQUENCE_RANGE) % SEQUENCE_RANGE)
    - ((right.header.sequenceNumber - first + SEQUENCE_RANGE) % SEQUENCE_RANGE))
}

// The RTP payloads a cutter of the engine's packet size cuts a picture into.
function cutPicture(frame: Buffer): Buffer[] {
  const cutter = new FrameCutter('video', Buffer.alloc(ENGINE_PACKET_SIZE))
  const payloads: Buffer[] = []

  cutter.cut(frame, 0, false)

  for (let packet = cutter.next(); packet !== undefined; packet = cutter.next()) {
    payloads.push(Buffer.from(packet.subarray(12)))
  }

  return payloads
}

// HEVC's four-octet start code, which the Annex B form puts ahead of each unit.
const START_CODE = Buffer.from([0, 0, 0, 1])

// A picture's units in the Annex B form, each behind the start code in place of its length.
function annexB(frame: Buffer): Buffer {
  const pieces: Buffer[] = []

  for (let offset = 0; offset < frame.length; offset += FRAME_LENGTH_SIZE + frame.readUInt32BE(offset)) {
    pieces.push(START_CODE, frame.subarray(offset + FRAME_LENGTH_SIZE, offset + FRAME_LENGTH_SIZE + frame.readUInt32BE(offset)))
  }

  return Buffer.concat(pieces)
}

// What werift's own reader of RFC 7798 payloads makes of a stream's payloads, in the order given: each unit it reads whole, in the Annex B form.
function unitsRead(payloads: readonly Buffer[]): Buffer {
  const units: Buffer[] = []
  let fragment: Buffer | undefined

  for (const payload of payloads) {
    const read = H265RtpPayload.deSerialize(payload, fragment)

    fragment = read.fragment

    if (read.payload) {
      units.push(read.payload)
    }
  }

  return Buffer.concat(units)
}

// Waits for a sink to be written and then for its writes to stop, reading its count a tenth of a second apart.
async function writesSettled(packets: readonly Buffer[]): Promise<void> {
  let seen = -1

  await until(() => {
    const settled = (packets.length > 0) && (packets.length === seen)

    seen = packets.length

    return settled
  }, async () => new Promise(resolve => setTimeout(resolve, 100)))
}

// The sockets the process holds open, which a connection opens as it gathers and closes a turn or more after its close.
function sockets(): number {
  return process.getActiveResourcesInfo().filter(resource => resource === 'UDPWrap').length
}

// What a session's far end made of the frames written to every tier and to the sound: what was written and what the far end opened by SSRC, and every
// packet it received carrying a stream ID.
interface EveryTierReceived {
  readonly opened: Map<number, (Buffer | undefined)[]>
  readonly streamIdentified: werift.RtpPacket[]
  readonly written: Map<number, Buffer[]>
}

// Connects a session, writes frames to every tier, each tier's first a keyframe, and to the sound, and ends the session once the far end has received them
// all.
async function everyTierReceived(): Promise<EveryTierReceived> {
  const { end, offer, received, streamOf } = await loopback()
  const ssrcs = ssrcsOf(offer.sdpOffer)
  const key = Buffer.from(offer.sframeConfiguration?.key ?? Buffer.alloc(0))
  const written = new Map<number, Buffer[]>([
    [
      ssrcs[0],
      [
        withParameterSets(picture(3000, 1)),
        picture(900, 2),
      ],
    ],
    [
      ssrcs[1],
      [
        withParameterSets(picture(1500, 3)),
        picture(400, 4),
      ],
    ],
    [
      ssrcs[2],
      [
        withParameterSets(picture(500, 5)),
        picture(200, 6),
      ],
    ],
    [
      ssrcs[3],
      [
        Buffer.alloc(60, 7),
        Buffer.alloc(80, 8),
      ],
    ],
  ])

  for (const [index, ssrc] of ssrcs.entries()) {
    const video = index < 3
    const stream = streamOf(video
      ? index + 1
      : 1)

    for (const [frame, data] of written.get(ssrc)!.entries()) {
      writeTierFrame(stream, video
        ? 'video'
        : 'audio', { data, keyframe: video && (frame === 0), time: frame * 20000 })
    }
  }

  await until(
    () => ssrcs.every(ssrc => ciphertextsOf(received.get(ssrc) ?? []).length === 2 && (received.get(ssrc)!.at(-1)!.payload[0] & LAST_PAYLOAD) !== 0),
    realTimePause,
  )
  await end()

  const opened = new Map<number, (Buffer | undefined)[]>()

  for (const [index, ssrc] of ssrcs.entries()) {
    const video = index < 3

    opened.set(ssrc, ciphertextsOf(received.get(ssrc)!).map(ciphertext => openSFrameReference({
      ciphertext,
      sessionKey: key,
      ssrc,
      suite: video
        ? 6
        : 8,
      tagLength: video
        ? 10
        : 4,
    })))
  }

  return {
    opened,
    streamIdentified: [
      ...received.values(),
    ].flat().filter(({ header }) => header.extensions.some(({ id }) => id === RID_EXTENSION)),
    written,
  }
}

afterEach(async () => {
  mock.reset()
  connections.configs.length = 0

  for (const peer of peers.splice(0)) {
    await peer.close()
  }

  await until(() => sockets() === 0, realTimePause)
})

describe('webRTCEngine over the loopback interface', () => {
  it('connects to an ICE-lite far end, which receives every tier\'s frames and the sound, each opening to what the plugin wrote, and no '
    + 'stream ID', { timeout: 20000 }, async () => {
    const { opened, streamIdentified, written } = await everyTierReceived()

    assert.deepEqual(opened, written)
    assert.deepEqual(streamIdentified, [])
  })

  it('delivers every tier\'s frames and the sound in the order written when every stream starts at the sequence range\'s last number and '
    + 'wraps', { timeout: 20000 }, async () => {
    const draw = firstSequence as Mock<typeof firstSequence>

    // One mock serves every row of this file and keeps the draws of the rows before, which would pass the check below without one of this row's own.
    draw.mock.resetCalls()
    draw.mock.mockImplementation(() => SEQUENCE_RANGE - 1)

    afterRow(() => {
      draw.mock.restore()
    })

    const { opened, written } = await everyTierReceived()

    assert.ok(draw.mock.callCount() > 0)
    assert.deepEqual(opened, written)
  })

  it('hands the far end the best tier\'s picture and the sound each with its timestamps stepping as their one run places them', { timeout: 20000 }, async () => {
    const { end, offer, received, streamOf } = await loopback()
    const ssrcs = ssrcsOf(offer.sdpOffer)
    const stream = streamOf(1)
    // Each timestamp a stream's packets carry, in sequence order, less its first.
    const steps = (ssrc: number): number[] => {
      const packets = received.get(ssrc)!
      const first = packets[0].header.sequenceNumber
      const timestamps = packets.toSorted((left, right) => ((left.header.sequenceNumber - first + SEQUENCE_RANGE) % SEQUENCE_RANGE)
        - ((right.header.sequenceNumber - first + SEQUENCE_RANGE) % SEQUENCE_RANGE)).map(({ header }) => header.timestamp)

      return timestamps.slice(1).map(timestamp => (timestamp - timestamps[0]) >>> 0)
    }

    writeTierFrame(stream, 'video', {
      data: withParameterSets(picture(300, 1)),
      keyframe: true,
      time: 0,
    })
    writeTierFrame(stream, 'audio', {
      data: Buffer.alloc(60, 2),
      time: 0,
    })
    writeTierFrame(stream, 'video', {
      data: picture(300, 3),
      time: 33333,
    })
    writeTierFrame(stream, 'audio', {
      data: Buffer.alloc(60, 4),
      time: 20000,
    })
    writeTierFrame(stream, 'audio', {
      data: Buffer.alloc(60, 5),
      time: 40000,
    })
    writeTierFrame(stream, 'video', {
      data: picture(300, 6),
      time: 66667,
    })

    await until(() => (received.get(ssrcs[0])?.length === 3) && (received.get(ssrcs[3])?.length === 3), realTimePause)
    await end()

    assert.deepEqual([
      steps(ssrcs[0]),
      steps(ssrcs[3]),
    ], [
      [3000, 6000],
      [960, 1920],
    ])
  })

  it('brings the far end tier 2\'s picture again from its latest keyframe released at a PLI it sends for tier 2\'s SSRC, on timestamps above the last it '
    + 'received', { timeout: 20000 }, async () => {
    const { end, far, offer, received, streamOf } = await loopback()
    const ssrcs = ssrcsOf(offer.sdpOffer)
    const key = Buffer.from(offer.sframeConfiguration?.key ?? Buffer.alloc(0))
    const stream = streamOf(2)
    const frames = [
      picture(300, 1),
      picture(300, 2),
      picture(300, 3),
    ]

    // A keyframe and a picture after it, each one packet, which the far end receives live.
    writeTierFrame(stream, 'video', {
      data: frames[0],
      keyframe: true,
      time: 0,
    })
    writeTierFrame(stream, 'video', {
      data: frames[1],
      time: 33333,
    })
    await until(() => received.get(ssrcs[1])?.length === 2, realTimePause)

    const last = received.get(ssrcs[1])!.at(-1)!.header.timestamp

    // The far end reports a lost picture, and a picture written once the request has reached the engine moves the live edge past the stretch.
    await far.getTransceivers()[0].receiver.sendRtcpPLI(ssrcs[1])
    await new Promise(resolve => setTimeout(resolve, 100))
    writeTierFrame(stream, 'video', {
      data: frames[2],
      time: 66667,
    })

    // The live picture's release is the turn that hands the opening: once it arrives a short pause lets every packet of that turn arrive.
    await until(() => (received.get(ssrcs[1])?.length ?? 0) >= 3, realTimePause)
    await new Promise(resolve => setTimeout(resolve, 200))
    await end()

    const packets = received.get(ssrcs[1])!

    assert.deepEqual(ciphertextsOf(packets).map(ciphertext => openSFrameReference({
      ciphertext,
      sessionKey: key,
      ssrc: ssrcs[1],
      suite: 6,
      tagLength: 10,
    })), [frames[0], frames[1], ...frames])
    assert.deepEqual(packets.slice(2).map(({ header }) => ((header.timestamp - last) >>> 0) > 0 && ((header.timestamp - last) >>> 0) < 90000), [true, true, true])
  })

  it('closes both transports at the session\'s end, leaving no socket open', { timeout: 20000 }, async () => {
    assert.equal(sockets(), 0)

    const { end, far, near } = await loopback()

    assert.ok(sockets() > 0)

    await end()
    await until(() => far.dtlsTransports[0].state === 'closed', realTimePause)

    assert.equal(near.connectionState, 'closed')

    await far.close()
    await until(() => sockets() === 0, realTimePause)
  })

  it('serves a session on a two-sensor camera\'s second sensor from that sensor\'s tiers through the camera\'s engine, and ends it through that sensor\'s '
    + 'service when the far end closes', { timeout: 20000 }, async () => {
    const warn = mock.method(console, 'warn', () => undefined)
    const delegate = scriptedTierDelegate()
    const options = twoSensorCameraOptions()
    const camera = new CameraController({
      ...options,
      cameraCapabilities: {
        ...options.cameraCapabilities!,
        streaming: {
          ...options.cameraCapabilities!.streaming,
          delegate,
        },
        webrtc: {},
      },
    })

    afterRow(() => {
      camera.handleControllerRemoved()
    })

    const sensorUUID = SECOND_VIDEO_SENSOR.uuid.toLowerCase()
    const service = camera.constructServices()[`cameraCapabilities:webRTCStream:${sensorUUID}`] as CameraWebRTCStreamManagement
    const connection = buildEmitterConnection()
    const solicitOffer = service.getCharacteristic(Characteristic.WebRTCSolicitOffer)
    const provideAnswer = service.getCharacteristic(Characteristic.WebRTCProvideAnswer)
    const activeSessions = (): unknown => service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions).value
    const sensorsOf = (): string[] => streamsOf(delegate).map(({ tier }) => tier.sensorUUID)

    camera.configureServices()
    handPublishedContext(camera)

    const solicit = encodeWebRTCSolicitOfferRequest({
      options: { sframeEnabled: false },
    })
    const solicited = decodeWebRTCSolicitOfferResponse(await solicitOffer.handleSetRequest(solicit, connection) as string)

    assert.equal(solicited.status, WebRTCSolicitOfferStatus.SUCCESS)

    const { sdpOffer, sessionIdentifier } = solicited as Extract<typeof solicited, { status: typeof WebRTCSolicitOfferStatus.SUCCESS }>
    const far = await farEnd()

    await far.setRemoteDescription({ sdp: sdpOffer, type: 'offer' })
    await far.setLocalDescription(await far.createAnswer())

    const answer = encodeWebRTCProvideAnswerRequest({
      additionalCandidates: [],
      sdpAnswer: answerOf(far),
      sessionIdentifier,
    })

    assert.deepEqual(decodeWebRTCSessionStatusResponse(await provideAnswer.handleSetRequest(answer, connection) as string), {
      sessionIdentifier,
      status: WebRTCStreamingStatus.SUCCESS,
    })

    await until(() => delegate.tierDemandStarted.mock.callCount() === 3, realTimePause)

    assert.deepEqual(sensorsOf(), Array.from({ length: 3 }).fill(sensorUUID))
    assert.equal(activeSessions(), 1)

    await far.close()
    await until(() => (endsOf(delegate) === 3) && (activeSessions() === 0), realTimePause)

    // Each demand of the sensor ended once, through the disposable its start registered on its own stream.
    assert.deepEqual(streamsOf(delegate).map(stream => disposedOf(delegate, stream)), [1, 1, 1])
    assert.deepEqual(callArguments(warn), [
      [`[Camera] WebRTC session ${sessionIdentifier} had its DTLS transport closed. The session ends.`],
    ])
  })

  it('ends a view from away whose joins wait on a pending start of its tier as the camera\'s accessory is unpublished, aborting the start\'s signal and '
    + 'warning neither that the tier refused the session nor that the start did not settle', { timeout: 20000 }, async () => {
    const warn = mock.method(console, 'warn', () => undefined)
    const delegate = scriptedTierDelegate()
    // The session's first join raises video tier 1, whose start stays pending, and every join on that tier waits on it.
    const pending = pendingStart(delegate)
    const options = twoSensorCameraOptions()
    const camera = new CameraController({
      ...options,
      cameraCapabilities: {
        ...options.cameraCapabilities!,
        streaming: {
          ...options.cameraCapabilities!.streaming,
          delegate,
        },
        webrtc: {},
      },
    })

    afterRow(() => {
      pending.resolve()
      camera.handleControllerRemoved()
    })

    const service = camera.constructServices()[`cameraCapabilities:webRTCStream:${FIRST_VIDEO_SENSOR.uuid.toLowerCase()}`] as CameraWebRTCStreamManagement
    const connection = buildEmitterConnection()
    const activeSessions = (): unknown => service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions).value

    camera.configureServices()
    handPublishedContext(camera)

    const solicit = encodeWebRTCSolicitOfferRequest({
      options: { sframeEnabled: false },
    })
    const solicited = decodeWebRTCSolicitOfferResponse(await service.getCharacteristic(Characteristic.WebRTCSolicitOffer).handleSetRequest(solicit,
      connection) as string)
    const { sdpOffer, sessionIdentifier } = solicited as Extract<typeof solicited, { status: typeof WebRTCSolicitOfferStatus.SUCCESS }>
    const far = await farEnd()

    await far.setRemoteDescription({ sdp: sdpOffer, type: 'offer' })
    await far.setLocalDescription(await far.createAnswer())
    await service.getCharacteristic(Characteristic.WebRTCProvideAnswer).handleSetRequest(encodeWebRTCProvideAnswerRequest({
      additionalCandidates: [],
      sdpAnswer: answerOf(far),
      sessionIdentifier,
    }), connection)
    await until(() => delegate.tierDemandStarted.mock.callCount() === 3, realTimePause)

    const [waitedOn] = streamsOf(delegate)

    // The accessory's unpublish hands the camera the context it holds, reading not published.
    camera.handleAccessoryContext({
      accessoryInformation: new Service.AccessoryInformation() as AccessoryInformation,
      accessoryUUID: NUMBERED_ACCESSORY_UUID,
      published: false,
      username: undefined,
    })
    await until(() => activeSessions() === 0, realTimePause)
    await new Promise(resolve => setTimeout(resolve, 100))

    assert.deepEqual([
      waitedOn.tier.id,
      activeSessions(),
      signalOf(delegate, waitedOn).aborted,
      callArguments(warn).filter(([line]) => ['refused WebRTC session', 'did not settle tierDemandStarted'].some(words => String(line).includes(words))),
    ], [1, 0, true, []])
  })

  it('keeps a camera\'s view from away through the loss and return of a tier\'s stream, telling one live-view-started, Number of Active Sessions at one, '
    + 'and one live-view-ended at its end', { timeout: 20000 }, async () => {
    mock.method(console, 'warn', () => undefined)

    const delegate = scriptedTierDelegate()
    const options = twoSensorCameraOptions()
    const camera = new CameraController({
      ...options,
      cameraCapabilities: {
        ...options.cameraCapabilities!,
        streaming: {
          ...options.cameraCapabilities!.streaming,
          delegate,
        },
        webrtc: {},
      },
    })

    afterRow(() => {
      camera.handleControllerRemoved()
    })

    const service = camera.constructServices()[`cameraCapabilities:webRTCStream:${FIRST_VIDEO_SENSOR.uuid.toLowerCase()}`] as CameraWebRTCStreamManagement
    const connection = buildEmitterConnection()
    const activeSessions = (): unknown => service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions).value
    const views: string[] = []

    camera.on('live-view-started', ({ where }) => views.push(`started ${where}`))
    camera.on('live-view-ended', ({ where }) => views.push(`ended ${where}`))
    camera.configureServices()
    handPublishedContext(camera)

    const solicit = encodeWebRTCSolicitOfferRequest({
      options: { sframeEnabled: false },
    })
    const solicited = decodeWebRTCSolicitOfferResponse(await service.getCharacteristic(Characteristic.WebRTCSolicitOffer).handleSetRequest(solicit,
      connection) as string)
    const { sdpOffer, sessionIdentifier } = solicited as Extract<typeof solicited, { status: typeof WebRTCSolicitOfferStatus.SUCCESS }>
    const far = await farEnd()

    await far.setRemoteDescription({ sdp: sdpOffer, type: 'offer' })
    await far.setLocalDescription(await far.createAnswer())
    await service.getCharacteristic(Characteristic.WebRTCProvideAnswer).handleSetRequest(encodeWebRTCProvideAnswerRequest({
      additionalCandidates: [],
      sdpAnswer: answerOf(far),
      sessionIdentifier,
    }), connection)
    await until(() => delegate.tierDemandStarted.mock.callCount() === 3, realTimePause)

    // The plugin fails tier 2's stream, and the view's join asks for the tier again a second later.
    const [, lost] = streamsOf(delegate)
    const across: unknown[] = []

    lost.fail('The encoder stopped.')
    await until(() => {
      across.push(activeSessions())

      return streamsOf(delegate, 2).length === 2
    }, realTimePause)

    assert.deepEqual([
      lost.tier.id,
      [
        ...new Set(across),
      ],
      views,
    ], [
      2,
      [1],
      ['started away'],
    ])

    await far.close()
    await until(() => activeSessions() === 0, realTimePause)

    assert.deepEqual(views, ['started away', 'ended away'])
  })

  it('hands the plugin\'s sink the sealed voice the far end sends on both payload types and SSRCs no section names, as one stream in '
    + 'order', { timeout: 20000 }, async () => {
    const { end, engine, far, offer, offerRequest, talkback } = await loopback()
    const { RtpHeader } = await loadWerift()
    const key = Buffer.alloc(16, 0x4E)
    const keyId = 0x5A6978698001n
    // The viewer's dependable stream and its better one, each on an SSRC of its own made up here and with the milliseconds from one of its packets to the
    // next, and the table-of-contents octet of its Opus packets, which say voice in speech-layer frames of 20 milliseconds and last the stream's step:
    // one frame on the dependable stream, and two of one length on the better.
    const streams = [
      {
        kind: DEPENDABLE_VOICE,
        ssrc: 0x51525354,
        step: 20,
        tag: 0x19,
        toc: 0x48,
      },
      {
        kind: BETTER_VOICE,
        ssrc: 0x61626364,
        step: 40,
        tag: 0x97,
        toc: 0x49,
      },
    ]
    const sent = new Set<string>()
    const [transport] = far.dtlsTransports

    assert.deepEqual([
      ...ssrcsOf(offer.sdpOffer),
      ...ssrcsOf(answerOf(far)),
    ].filter(ssrc => streams.some(stream => stream.ssrc === ssrc)), [])

    await engine.updateReceiveKeys(offerRequest.sessionIdentifier, {
      receiveKeysToAdd: [
        {
          key: Buffer.from(key),
          kid: keyId,
        },
      ],
      receiveKIDsToRemove: [],
    }, detachedReporter())

    // A fifth of a second of talk in real time, a packet of the dependable stream every 20 milliseconds and one of the better stream every 40.
    for (let at = 0; at < 200; at += 20) {
      for (const { kind, ssrc, step, tag, toc } of streams.filter(({ step }) => at % step === 0)) {
        const index = at / step
        const opus = Buffer.from([
          toc,
          0x80,
          tag,
          index >> 8,
          index & 0xFF,
        ])
        const keys = deriveStreamKeys({
          keyId,
          sessionKey: key,
          ssrc,
          suite: SFRAME_AUDIO_SUITE,
        })
        const payload = Buffer.concat([
          Buffer.from([FIRST_PAYLOAD | LAST_PAYLOAD]),
          sealSFrame(keys, BigInt(index), opus),
        ])

        sent.add(opus.toString('hex'))
        await transport.sendRtp(payload, new RtpHeader({
          payloadType: kind.payloadType,
          sequenceNumber: 3000 + index,
          ssrc,
          timestamp: 48000 + index * step * 48,
        }))
      }

      await new Promise(resolve => setTimeout(resolve, 20))
    }

    await writesSettled(talkback.packets)
    await end()

    // Each packet handed, its duration in 48 kHz units read from its frame count code.
    const handed = talkback.packets.map(packet => ({
      duration: (packet[12] & 0x03) === 0
        ? 960
        : 1920,
      opus: packet.subarray(12).toString('hex'),
      payloadType: packet[1] & 0x7F,
      sequenceNumber: packet.readUInt16BE(2),
      ssrc: packet.readUInt32BE(8),
      timestamp: packet.readUInt32BE(4),
    }))

    assert.deepEqual(new Set(handed.map(({ payloadType }) => payloadType)), new Set([STREAM_TIERS.audioStreamTiers.payloadType]))
    assert.equal(new Set(handed.map(({ ssrc }) => ssrc)).size, 1)
    assert.ok(streams.map(({ ssrc }) => ssrc).includes(handed[0].ssrc))
    assert.equal(handed.slice(1).every(({ sequenceNumber }, index) => (sequenceNumber - handed[index].sequenceNumber + SEQUENCE_RANGE) % SEQUENCE_RANGE === 1), true)
    assert.equal(handed.every(({ opus }) => sent.has(opus)), true)
    assert.equal(new Set(handed.map(({ opus }) => opus)).size, handed.length)

    // Every packet lasts its stream's step: each one handed starts where the one before it ends, a change of stream among them.
    assert.deepEqual(handed.slice(1).map(({ timestamp }, index) => timestamp - handed[index].timestamp - handed[index].duration), handed.slice(1).map(() => 0))
  })

  it('sends a plain view asked for on an unpaired connection to an ICE-lite far end, each tier\'s pictures as a cutter of the engine\'s size cuts them, '
    + 'read back by werift\'s reader of RFC 7798 to the units written, and the sound as written, with no stream ID', { timeout: 20000 }, async () => {
    const { end, offer, received, streamOf } = await loopback({ paired: false })
    const ssrcs = ssrcsOf(offer.sdpOffer)
    const written = new Map<number, Buffer[]>([
      [
        ssrcs[0],
        [
          withParameterSets(picture(3000, 1)),
          picture(900, 2),
        ],
      ],
      [
        ssrcs[1],
        [
          withParameterSets(picture(1500, 3)),
          picture(400, 4),
        ],
      ],
      [
        ssrcs[2],
        [
          withParameterSets(picture(500, 5)),
          picture(200, 6),
        ],
      ],
      [
        ssrcs[3],
        [
          Buffer.alloc(60, 7),
          Buffer.alloc(80, 8),
        ],
      ],
    ])
    // The packets each stream sends: a picture's every cut, and a sound's one packet a frame.
    const expected = new Map(ssrcs.map((ssrc, index) => [
      ssrc,
      index < 3
        ? written.get(ssrc)!.flatMap(cutPicture)
        : written.get(ssrc)!,
    ]))

    for (const [index, ssrc] of ssrcs.entries()) {
      const video = index < 3
      const stream = streamOf(video
        ? index + 1
        : 1)

      for (const [frame, data] of written.get(ssrc)!.entries()) {
        writeTierFrame(stream, video
          ? 'video'
          : 'audio', { data, keyframe: video && (frame === 0), time: frame * 20000 })
      }
    }

    await until(() => ssrcs.every(ssrc => received.get(ssrc)?.length === expected.get(ssrc)!.length), realTimePause)
    await end()

    const payloads = new Map(ssrcs.map(ssrc => [
      ssrc,
      inSequence(received.get(ssrc)!).map(({ payload }) => payload),
    ]))
    const streamIdentified = Array.from(received.values()).flat().filter(({ header }) => header.extensions.some(({ id }) => id === RID_EXTENSION))

    assert.deepEqual(payloads, expected)

    for (const ssrc of ssrcs.slice(0, 3)) {
      assert.deepEqual(unitsRead(payloads.get(ssrc)!), Buffer.concat(written.get(ssrc)!.map(annexB)))
    }

    assert.deepEqual(streamIdentified, [])
  })

  it('hands the plugin\'s sink the voice a plain view\'s far end sends on its audio section answered two-way, from its first packet that says voice on and '
    + 'under the library\'s own header, while the far end receives the sound as written', { timeout: 20000 }, async () => {
    const { delegate, end, far, near, offer, received, streamOf, talkback } = await loopback({ paired: false, talks: true })
    const { RtpHeader, RtpPacket } = await loadWerift()
    const ssrcs = ssrcsOf(offer.sdpOffer)
    const { sender } = far.getTransceivers().find(({ kind }) => kind === 'audio')!
    // The far end's Opus packets: libopus's silence at fullband, then speech-layer frames of 20 milliseconds whose voice flag is set, then silence, each
    // after the first naming itself by its last octet.
    const voice = [
      [0xF8, 0xFF, 0xFE],
      ...Array.from({ length: 4 }, (_, index) => [0x48, 0x80, 0x00, index]),
      [0xF8, 0xFF, 0xFE, 0x10],
      [0xF8, 0xFF, 0xFE, 0x11],
    ]
    const sounds = [
      Buffer.alloc(60, 7),
      Buffer.alloc(80, 8),
    ]
    const stream = streamOf(1)

    assert.equal(near.getTransceivers().at(-1)?.currentDirection, 'sendrecv')

    writeTierFrame(stream, 'video', {
      data: withParameterSets(picture(300, 1)),
      keyframe: true,
      time: 0,
    })

    for (const [index, data] of sounds.entries()) {
      writeTierFrame(stream, 'audio', { data, time: index * 20000 })
    }

    // The far end's audio sender sends each packet in real time, 20 milliseconds apart, putting its own SSRC, numbers and MID extension on it.
    for (const [index, opus] of voice.entries()) {
      await sender.sendRtp(new RtpPacket(new RtpHeader({
        payloadType: 110,
        sequenceNumber: 300 + index,
        timestamp: 9600 + index * 960,
      }), Buffer.from(opus)))
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    await until(() => (talkback.packets.length === voice.length - 1) && ((received.get(ssrcs[3])?.length ?? 0) === sounds.length), realTimePause)
    await end()

    // Each packet handed, its first octet reading version 2 with no padding, no extension and no CSRC, which makes its header the fixed 12 octets.
    const handed = talkback.packets.map(packet => ({
      first: packet[0],
      opus: packet.toString('hex', 12),
      sequenceNumber: packet.readUInt16BE(2),
      ssrc: packet.readUInt32BE(8),
    }))

    assert.equal((delegate as Loopback['delegate'] & { readonly talkbackStarted: Mock<(...args: any[]) => any> }).talkbackStarted.mock.callCount(), 1)
    assert.deepEqual(handed.map(({ opus }) => opus), voice.slice(1).map(opus => Buffer.from(opus).toString('hex')))
    assert.equal(handed.every(({ first, ssrc }) => (first === 0x80) && (ssrc === sender.ssrc)), true)
    assert.equal(handed.slice(1).every(({ sequenceNumber }, index) => (sequenceNumber - handed[index].sequenceNumber + SEQUENCE_RANGE) % SEQUENCE_RANGE === 1), true)
    assert.deepEqual(inSequence(received.get(ssrcs[3])!).map(({ payload }) => payload), sounds)
  })

  it('answers a solicit written through a camera\'s webrtc service on an unpaired connection with no key, connecting its answer and starting three '
    + 'demands, and one written on a paired connection with a key', { timeout: 20000 }, async () => {
    const warn = mock.method(console, 'warn', () => undefined)
    const delegate = scriptedTierDelegate()
    const options = twoSensorCameraOptions()
    const camera = new CameraController({
      ...options,
      cameraCapabilities: {
        ...options.cameraCapabilities!,
        streaming: {
          ...options.cameraCapabilities!.streaming,
          delegate,
        },
        webrtc: {},
      },
    })

    afterRow(() => {
      camera.handleControllerRemoved()
    })

    const sensorUUID = SECOND_VIDEO_SENSOR.uuid.toLowerCase()
    const service = camera.constructServices()[`cameraCapabilities:webRTCStream:${sensorUUID}`] as CameraWebRTCStreamManagement
    const unpaired = buildEmitterConnection('IPv6', { paired: false })
    const solicitOffer = service.getCharacteristic(Characteristic.WebRTCSolicitOffer)
    const activeSessions = (): unknown => service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions).value
    const solicit = encodeWebRTCSolicitOfferRequest({
      options: { sframeEnabled: false },
    })

    camera.configureServices()
    handPublishedContext(camera)

    const plain = decodeWebRTCSolicitOfferResponse(await solicitOffer.handleSetRequest(solicit, unpaired) as string)

    assert.equal(plain.status, WebRTCSolicitOfferStatus.SUCCESS)

    const { sdpOffer, sessionIdentifier, sframeConfiguration } = plain as Extract<typeof plain, { status: typeof WebRTCSolicitOfferStatus.SUCCESS }>
    const far = await farEnd()

    assert.equal(sframeConfiguration, undefined)

    await far.setRemoteDescription({ sdp: sdpOffer, type: 'offer' })
    await far.setLocalDescription(await far.createAnswer())

    assert.deepEqual(decodeWebRTCSessionStatusResponse(await service.getCharacteristic(Characteristic.WebRTCProvideAnswer).handleSetRequest(
      encodeWebRTCProvideAnswerRequest({
        additionalCandidates: [],
        sdpAnswer: answerOf(far),
        sessionIdentifier,
      }),
      unpaired,
    ) as string), {
      sessionIdentifier,
      status: WebRTCStreamingStatus.SUCCESS,
    })

    await until(() => (delegate.tierDemandStarted.mock.callCount() === 3) && (far.connectionState === 'connected'), realTimePause)

    assert.equal(activeSessions(), 1)

    const sealed = decodeWebRTCSolicitOfferResponse(await solicitOffer.handleSetRequest(solicit, buildEmitterConnection()) as string)

    assert.equal(sealed.status, WebRTCSolicitOfferStatus.SUCCESS)
    assert.equal((sealed as Extract<typeof sealed, { status: typeof WebRTCSolicitOfferStatus.SUCCESS }>).sframeConfiguration?.key.length, 32)

    await far.close()
    await until(() => (endsOf(delegate) === 3) && (activeSessions() === 0), realTimePause)

    assert.equal(warn.mock.callCount(), 0)
  })

  it('starts a plain view on the tiers whose sections its viewer\'s answer takes alone, its far end sent tier 1\'s picture and the sound and nothing on '
    + 'a section refused or answered inactive', { timeout: 20000 }, async () => {
    const { delegate, end, near, offer, received, streamOf } = await loopback({
      answer: refusedAndIdle,
      demands: 1,
      paired: false,
    })
    const ssrcs = ssrcsOf(offer.sdpOffer)
    const stream = streamOf(1)

    assert.deepEqual(near.getTransceivers().map(({ currentDirection }) => currentDirection), REFUSED_AND_IDLE_DIRECTIONS)
    assert.deepEqual(startedTiers(delegate), [1])

    writeTierFrame(stream, 'video', {
      data: withParameterSets(picture(300, 1)),
      keyframe: true,
      time: 0,
    })
    writeTierFrame(stream, 'audio', {
      data: Buffer.alloc(60, 2),
      time: 0,
    })
    await until(() => (received.get(ssrcs[0])?.length ?? 0) > 0 && (received.get(ssrcs[3])?.length ?? 0) > 0, realTimePause)
    await new Promise(resolve => setTimeout(resolve, 100))
    await end()

    assert.deepEqual([ssrcs[1], ssrcs[2]].map(ssrc => received.get(ssrc)), [undefined, undefined])
  })

  it('starts a paired view on every tier whatever its viewer\'s answer takes, a section refused and another answered inactive', { timeout: 20000 }, async () => {
    const { delegate, end, near } = await loopback({ answer: refusedAndIdle })

    assert.deepEqual(near.getTransceivers().map(({ currentDirection }) => currentDirection), REFUSED_AND_IDLE_DIRECTIONS)
    assert.deepEqual(startedTiers(delegate), [1, 2, 3])

    await end()
  })

  it('ends a plain view whose viewer\'s answer refuses every video section at its connected report, with one view-failed warning and no tier started',
    { timeout: 20000 }, async () => {
      const warn = mock.method(console, 'warn', () => undefined)
      const { delegate, near, offerRequest } = await loopback({
        answer: videoRefused,
        demands: 0,
        paired: false,
      })

      await until(() => near.connectionState === 'closed', realTimePause)

      assert.equal(delegate.tierDemandStarted.mock.callCount(), 0)

      const line = onlyArgument(warn)
      assert.ok(line.includes(`The viewer of WebRTC session ${offerRequest.sessionIdentifier} accepted none of its video sections. The session ends.`))
    })

  it('serves a plain view whose answer comes through a camera\'s webrtc service on an unpaired connection other than its asker\'s, sending on past both '
    + 'connections\' close and ending through that service at its far end\'s close', { timeout: 20000 }, async () => {
    const warn = mock.method(console, 'warn', () => undefined)
    const delegate = scriptedTierDelegate()
    const options = twoSensorCameraOptions()
    const camera = new CameraController({
      ...options,
      cameraCapabilities: {
        ...options.cameraCapabilities!,
        streaming: {
          ...options.cameraCapabilities!.streaming,
          delegate,
        },
        webrtc: {},
      },
    })

    afterRow(() => {
      camera.handleControllerRemoved()
    })

    const sensorUUID = SECOND_VIDEO_SENSOR.uuid.toLowerCase()
    const service = camera.constructServices()[`cameraCapabilities:webRTCStream:${sensorUUID}`] as CameraWebRTCStreamManagement
    const asker = buildEmitterConnection('IPv6', { paired: false })
    const answering = buildEmitterConnection('IPv6', { paired: false })
    const activeSessions = (): unknown => service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions).value
    const solicit = encodeWebRTCSolicitOfferRequest({
      options: { sframeEnabled: false },
    })

    camera.configureServices()
    handPublishedContext(camera)

    const solicited = decodeWebRTCSolicitOfferResponse(await service.getCharacteristic(Characteristic.WebRTCSolicitOffer).handleSetRequest(solicit,
      asker) as string)
    const { sdpOffer, sessionIdentifier } = solicited as Extract<typeof solicited, { status: typeof WebRTCSolicitOfferStatus.SUCCESS }>
    const [firstTierSSRC] = ssrcsOf(sdpOffer)
    const far = await farEnd()
    const received: werift.RtpPacket[] = []

    await far.setRemoteDescription({ sdp: sdpOffer, type: 'offer' })
    await far.setLocalDescription(await far.createAnswer())
    far.dtlsTransports[0].onRtp.subscribe((packet) => {
      if (packet.header.ssrc === firstTierSSRC) {
        received.push(packet)
      }
    })

    assert.deepEqual(decodeWebRTCSessionStatusResponse(await service.getCharacteristic(Characteristic.WebRTCProvideAnswer).handleSetRequest(
      encodeWebRTCProvideAnswerRequest({
        additionalCandidates: [],
        sdpAnswer: answerOf(far),
        sessionIdentifier,
      }),
      answering,
    ) as string), {
      sessionIdentifier,
      status: WebRTCStreamingStatus.SUCCESS,
    })

    await until(() => (delegate.tierDemandStarted.mock.callCount() === 3) && (far.connectionState === 'connected'), realTimePause)

    asker.emit('closed')
    answering.emit('closed')
    await new Promise(resolve => setTimeout(resolve, 100))

    writeTierFrame(streamsOf(delegate, 1)[0], 'video', {
      data: withParameterSets(picture(300, 1)),
      keyframe: true,
      time: 0,
    })
    await until(() => received.length > 0, realTimePause)

    assert.equal(activeSessions(), 1)

    await far.close()
    await until(() => (endsOf(delegate) === 3) && (activeSessions() === 0), realTimePause)

    assert.equal(warn.mock.callCount(), 0)
  })
})
