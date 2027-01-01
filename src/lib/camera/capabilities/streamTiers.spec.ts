import type { SupportedAudioStreamTiersPayload, SupportedVideoStreamTiersPayload } from './streamTiers.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import {
  CameraVideoQuality,
  decodeSupportedAudioStreamTiers,
  decodeSupportedVideoStreamTiers,
  encodeSupportedAudioStreamTiers,
  encodeSupportedVideoStreamTiers,
  TieredAudioBitDepth,
  TieredAudioCodecType,
  TieredAudioSampleRate,
  TieredVideoCodecType,
} from './streamTiers.js'

// The golden vectors are computed from the spec's tables by an independent TLV8 writer, every integer little-endian at its table width.
const SUPPORTED_VIDEO_STREAM_TIERS: SupportedVideoStreamTiersPayload = {
  codec: TieredVideoCodecType.H265,
  payloadType: 99,
  tiers: [
    {
      identifier: 1,
      quality: CameraVideoQuality.HIGH,
      targetAverageBitrate: 4500,
      width: 3840,
      height: 2160,
      frameRate: 30,
    },
    {
      identifier: 2,
      quality: CameraVideoQuality.MEDIUM,
      targetAverageBitrate: 1700,
      width: 1920,
      height: 1080,
      frameRate: 30,
    },
    {
      identifier: 4294967295,
      quality: CameraVideoQuality.LOW,
      targetAverageBitrate: 180,
      width: 640,
      height: 360,
      frameRate: 15,
    },
  ],
}
const SUPPORTED_VIDEO_STREAM_TIERS_HEX = '010102020163031a0104010000000201020304941100000402000f0502700806011e0000031a0104020000000201030304a4060000040280'
  + '070502380406011e0000031a0104ffffffff0201040304b4000000040280020502680106010f'

const SUPPORTED_AUDIO_STREAM_TIERS: SupportedAudioStreamTiersPayload = {
  codec: TieredAudioCodecType.OPUS,
  payloadType: 110,
  tiers: [
    {
      identifier: 1,
      targetAverageBitrate: 24000,
      sampleRate: TieredAudioSampleRate.KHZ_48,
      bitDepth: TieredAudioBitDepth.BITS_16,
      packetTime: 20,
      numberOfChannels: 1,
    },
  ],
}
const SUPPORTED_AUDIO_STREAM_TIERS_HEX = '01010302016e03180104010000000204c05d0000030104040102050114060101'

// The first tier's Identifier three bytes long, every enclosing length recomputed.
const THREE_BYTE_IDENTIFIER_STREAM_TIERS_HEX = '010102020163031901030100000201020304941100000402000f0502700806011e0000031a0104020000000201030304a406000004028007'
  + '0502380406011e0000031a0104ffffffff0201040304b4000000040280020502680106010f'

describe('stream tiers', () => {
  it('encodes and decodes supported video stream tiers', () => {
    const value = Buffer.from(SUPPORTED_VIDEO_STREAM_TIERS_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeSupportedVideoStreamTiers(SUPPORTED_VIDEO_STREAM_TIERS), 'base64').toString('hex'), SUPPORTED_VIDEO_STREAM_TIERS_HEX)
    assert.deepEqual(decodeSupportedVideoStreamTiers(value), SUPPORTED_VIDEO_STREAM_TIERS)
  })

  it('encodes and decodes supported audio stream tiers', () => {
    const value = Buffer.from(SUPPORTED_AUDIO_STREAM_TIERS_HEX, 'hex').toString('base64')

    assert.equal(Buffer.from(encodeSupportedAudioStreamTiers(SUPPORTED_AUDIO_STREAM_TIERS), 'base64').toString('hex'), SUPPORTED_AUDIO_STREAM_TIERS_HEX)
    assert.deepEqual(decodeSupportedAudioStreamTiers(value), SUPPORTED_AUDIO_STREAM_TIERS)
  })

  it('ignores an unknown tag', () => {
    const value = Buffer.from(`${SUPPORTED_VIDEO_STREAM_TIERS_HEX}ff0100`, 'hex').toString('base64')

    assert.deepEqual(decodeSupportedVideoStreamTiers(value), SUPPORTED_VIDEO_STREAM_TIERS)
  })

  it('refuses a value without its codec, naming the field', () => {
    const value = Buffer.from(SUPPORTED_VIDEO_STREAM_TIERS_HEX.replace(/^010102/, ''), 'hex').toString('base64')

    assert.throws(() => decodeSupportedVideoStreamTiers(value), (error: Error) => error.message.includes('The Codec field is missing.'))
  })

  it('decodes a tier whose identifier is three bytes long', () => {
    const value = Buffer.from(THREE_BYTE_IDENTIFIER_STREAM_TIERS_HEX, 'hex').toString('base64')

    assert.deepEqual(decodeSupportedVideoStreamTiers(value), SUPPORTED_VIDEO_STREAM_TIERS)
  })

  it('refuses a tier identifier five bytes long, naming the field', () => {
    const value = Buffer.from(SUPPORTED_VIDEO_STREAM_TIERS_HEX.replace('031a010401000000', '031b01050100000000'), 'hex').toString('base64')

    assert.throws(() => decodeSupportedVideoStreamTiers(value), RangeError)
    assert.throws(() => decodeSupportedVideoStreamTiers(value), { message: 'The Identifier field is 5 bytes long, but its format takes at most 4 bytes.' })
  })
})
