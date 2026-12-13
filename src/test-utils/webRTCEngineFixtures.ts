/* The fixtures the WebRTC engine's suites share: the synthetic sensor and its stream tiers, the loader a spec's mock of the engine's werift loader answers,
 * the packet rules a spec's mock of them answers, a video frame of one synthetic picture unit and the SSRC each section of an offer names. A mock's
 * factory is hoisted above every import, which is why it takes what it shares from here by a dynamic import of its own.
 */
import type { Mock } from 'vitest'
import type * as werift from 'werift'
import type { RTCPeerConnection, RTCPeerConnectionConfig } from 'werift'

import type { SupportedVideoStreamTiersPayload } from '../lib/camera/capabilities/streamTiers.js'
import type * as packetRules from '../lib/camera/rtp/packetRules.js'
import type { CameraVideoTierOptions, SensorStreamTiers } from '../lib/camera/StreamingOptions.js'
import type { Werift } from '../lib/camera/webrtc/werift.js'

import { Buffer } from 'node:buffer'

import { vi } from 'vitest'

import {
  CameraVideoQuality,
  TieredAudioBitDepth,
  TieredAudioCodecType,
  TieredAudioSampleRate,
  TieredVideoCodecType,
} from '../lib/camera/capabilities/streamTiers.js'
import { FRAME_LENGTH_SIZE } from '../lib/camera/StreamingOptions.js'

export const SENSOR_UUID = '7d3e0f9a-1b2c-4d5e-8f60-718293a4b5c6'

// The settled entries of a literal tier set, by identifier, each frozen, carrying the sensor's UUID and marked to carry the sensor's sound, as the options
// boundary leaves them for a sensor whose audio states its source 'tier' and offers every tier to viewers.
function settled(...tiers: Required<CameraVideoTierOptions>[]): SensorStreamTiers['tiers'] {
  return new Map(tiers.map(tier => [
    tier.id,
    Object.freeze({ ...tier, sensorUUID: SENSOR_UUID, sound: true }),
  ]))
}

// The encodings of a literal tier set that offers every tier it uses, by identifier: the very objects its own stream tiers advertise.
function encodingsOf(videoStreamTiers: SupportedVideoStreamTiersPayload): SensorStreamTiers['encodings'] {
  return new Map(videoStreamTiers.tiers.map(tier => [tier.identifier, tier]))
}

// The stream tiers of a sensor of several video tiers, the largest first, all synthetic.
const STREAM_VIDEO_TIERS: SupportedVideoStreamTiersPayload = {
  codec: TieredVideoCodecType.H265,
  payloadType: 99,
  tiers: [
    {
      identifier: 1,
      quality: CameraVideoQuality.HIGHEST,
      targetAverageBitrate: 1700,
      width: 1920,
      height: 1080,
      frameRate: 30,
    },
    {
      identifier: 2,
      quality: CameraVideoQuality.MEDIUM,
      targetAverageBitrate: 600,
      width: 1280,
      height: 720,
      frameRate: 30,
    },
    {
      identifier: 3,
      quality: CameraVideoQuality.LOW,
      targetAverageBitrate: 150,
      width: 640,
      height: 360,
      frameRate: 15,
    },
  ],
}

// A sensor of several video tiers, the largest first, and its audio tier, all synthetic, each tier's stream carrying its own sound and the best tier the
// sound tier.
export const STREAM_TIERS: SensorStreamTiers = {
  sensorUUID: SENSOR_UUID,
  videoStreamTiers: STREAM_VIDEO_TIERS,
  encodings: encodingsOf(STREAM_VIDEO_TIERS),
  audioStreamTiers: {
    codec: TieredAudioCodecType.OPUS,
    payloadType: 110,
    tiers: [
      {
        identifier: 1,
        targetAverageBitrate: 32000,
        sampleRate: TieredAudioSampleRate.KHZ_48,
        bitDepth: TieredAudioBitDepth.BITS_16,
        packetTime: 20,
        numberOfChannels: 1,
      },
    ],
  },
  audioSource: 'tier',
  soundTierId: 1,
  tiers: settled(
    {
      bitrate: 1700,
      frameRate: 30,
      height: 1080,
      id: 1,
      keepRunning: false,
      peakBitrate: 1800,
      quality: CameraVideoQuality.HIGHEST,
      recordOnDemand: false,
      use: 'both',
      width: 1920,
    },
    {
      bitrate: 600,
      frameRate: 30,
      height: 720,
      id: 2,
      keepRunning: false,
      peakBitrate: 800,
      quality: CameraVideoQuality.MEDIUM,
      recordOnDemand: false,
      use: 'view',
      width: 1280,
    },
    {
      bitrate: 150,
      frameRate: 15,
      height: 360,
      id: 3,
      keepRunning: false,
      peakBitrate: 190,
      quality: CameraVideoQuality.LOW,
      recordOnDemand: false,
      use: 'view',
      width: 640,
    },
  ),
  strict: false,
}

// The stream tiers of the same sensor with its best tier advertised after another: a smaller tier first, then two of one size, the later at the higher
// target bitrate.
const LATER_BEST_VIDEO_TIERS: SupportedVideoStreamTiersPayload = {
  ...STREAM_VIDEO_TIERS,
  tiers: [
    {
      identifier: 1,
      quality: CameraVideoQuality.MEDIUM,
      targetAverageBitrate: 600,
      width: 1280,
      height: 720,
      frameRate: 30,
    },
    {
      identifier: 2,
      quality: CameraVideoQuality.HIGH,
      targetAverageBitrate: 1000,
      width: 1920,
      height: 1080,
      frameRate: 30,
    },
    {
      identifier: 3,
      quality: CameraVideoQuality.HIGH,
      targetAverageBitrate: 1700,
      width: 1920,
      height: 1080,
      frameRate: 30,
    },
  ],
}

// The same sensor with its best tier, its sound tier, advertised after another, its encodings the very objects of its own stream tiers.
export const LATER_BEST_TIERS: SensorStreamTiers = {
  ...STREAM_TIERS,
  encodings: encodingsOf(LATER_BEST_VIDEO_TIERS),
  soundTierId: 3,
  videoStreamTiers: LATER_BEST_VIDEO_TIERS,
  tiers: settled(
    {
      bitrate: 600,
      frameRate: 30,
      height: 720,
      id: 1,
      keepRunning: false,
      peakBitrate: 800,
      quality: CameraVideoQuality.MEDIUM,
      recordOnDemand: false,
      use: 'view',
      width: 1280,
    },
    {
      bitrate: 1000,
      frameRate: 30,
      height: 1080,
      id: 2,
      keepRunning: false,
      peakBitrate: 1800,
      quality: CameraVideoQuality.HIGH,
      recordOnDemand: false,
      use: 'view',
      width: 1920,
    },
    {
      bitrate: 1700,
      frameRate: 30,
      height: 1080,
      id: 3,
      keepRunning: false,
      peakBitrate: 1800,
      quality: CameraVideoQuality.HIGH,
      recordOnDemand: false,
      use: 'both',
      width: 1920,
    },
  ),
}

// What a spec's loopback loader records of the connections its class makes: each connection in the order made, and the configuration each was handed
// before the class bound it to the loopback interface.
export interface LoopbackConnections {
  readonly configs: (Partial<RTCPeerConnectionConfig> | undefined)[]
  readonly peers: RTCPeerConnection[]
}

/* The engine's werift loader as a spec's mock of it answers: werift's own exports with a connection class that binds the loopback interface alone. No
 * row opens a socket on another address or prints one in a failed assertion, and no production code carries a test option. The far end of a loopback row
 * is made from the same exports.
 */
export async function loopbackLoader(connections: LoopbackConnections): Promise<{ loadWerift: Mock<() => Promise<Werift>> }> {
  const actual = await vi.importActual<typeof werift>('werift')

  class LoopbackPeerConnection extends actual.RTCPeerConnection {
    constructor(config?: Partial<RTCPeerConnectionConfig>) {
      super({
        ...config,
        iceInterfaceAddresses: { udp4: '127.0.0.1' },
        iceUseIpv6: false,
      })
      connections.configs.push(config)
      connections.peers.push(this)
    }
  }

  const exports: Werift = {
    RTCPeerConnection: LoopbackPeerConnection,
    RTCRtpCodecParameters: actual.RTCRtpCodecParameters,
    RtpHeader: actual.RtpHeader,
    RtpPacket: actual.RtpPacket,
    useSdesMid: actual.useSdesMid,
    useSdesRTPStreamId: actual.useSdesRTPStreamId,
  }

  return {
    loadWerift: vi.fn(async () => exports),
  }
}

// The packet rules as a spec's mock of them answers: the rules as they are, the first sequence number's draw recorded, which lets a row set the number every
// stream's packets start from.
export function recordedDraw(actual: typeof packetRules): typeof packetRules {
  return {
    ...actual,
    firstSequence: vi.fn(actual.firstSequence),
  }
}

// A video frame of one synthetic NAL unit of a picture type, which no keyframe walk reads, its octets patterned from a seed.
export function picture(length: number, seed: number): Buffer {
  const frame = Buffer.alloc(FRAME_LENGTH_SIZE + 2 + length, seed)

  frame.writeUInt32BE(2 + length)
  frame[FRAME_LENGTH_SIZE] = 0x02
  frame[FRAME_LENGTH_SIZE + 1] = 0x01

  return frame
}

// The SSRC each section of a description names in its first ssrc line, in section order.
export function ssrcsOf(sdp: string): number[] {
  return sdp.split('\r\nm=').slice(1).map(section => Number(/\r\na=ssrc:(\d+) /.exec(section)?.[1]))
}

// A pause of real time, for a row whose check waits on sockets and timers of its own.
export async function realTimePause(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 10))
}
