import type { CameraRecordingOptions, CameraStreamingOptions, Resolution, VideoStreamingOptions } from './index.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'
import { isDeepStrictEqual } from 'node:util'

import { MockDelegate, mockRecordingOptions } from '../../test-utils/cameraFixtures.js'
import { Characteristic } from '../Characteristic.js'
import { EventTriggerOption, H264Level, H264Profile } from './index.js'
import { RecordingManagement } from './RecordingManagement.js'
import { RTPStreamManagement } from './RTPStreamManagement.js'
import { readableOrder, REQUIRED_VIDEO_RESOLUTIONS } from './videoCodecConfiguration.js'

// The bytes the encoder before the shared module wrote for the lists the rows give it, kept as it wrote them.
const STREAM_OF_255_BYTES = 'Af0BAQACGQEBAAAAAQEBAgEAAAACAQEDAQAEAQEFAQEDCwECgAcCAqAFAwEeAAADCwECgAcCAqAFAwEPAAADCwECQAYCArAEAwEeAAADCwECQAYCArAEAwEPAAADCwECoAUCAjgEAwEe'
  + 'AAADCwECoAUCAjgEAwEPAAADCwECAAUCAsADAwEeAAADCwECAAUCAsADAwEPAAADCwECgAQCAmADAwEeAAADCwECgAQCAmADAwEPAAADCwECAAQCAgADAwEeAAADCwECAAQCAgADAwEP'
  + 'AAADCwECwAMCAtACAwEeAAADCwECwAMCAtACAwEPAAADCwEC0AICAhwCAwEe'
const RECORDING_SHORT = 'AcIBAQACGgEBAAAAAQEBAAABAQICAQAAAAIBAQAAAgECAwsBAoAHAgI4BAMBHgAAAwsBAgAFAgLAAwMBHgAAAwsBAgAFAgLQAgMBHgAAAwsBAgAEAgIAAwMBHgAAAwsBAoACAgLgAQMB'
  + 'HgAAAwsBAoACAgJoAQMBHgAAAwsBAuABAgJoAQMBHgAAAwsBAuABAgIOAQMBHgAAAwsBAkABAgLwAAMBHgAAAwsBAkABAgLwAAMBDwAAAwsBAkABAgK0AAMBHg=='
const RECORDING_SHORT_HASH = 'd1ccc6e88cfbb142ff81d235b3c9af110bca0a65c6b318d090d067c3d602f5eb'
const RECORDING_LONG = 'Af8BAQACGgEBAAAAAQEBAAABAQICAQAAAAIBAQAAAgECAwsBAoAHAgKgBQMBHgAAAwsBAoAHAgKgBQMBGAAAAwsBAoAHAgKgBQMBDwAAAwsBAkAGAgKwBAMBHgAAAwsBAkAGAgKwBAMB'
  + 'GAAAAwsBAkAGAgKwBAMBDwAAAwsBAqAFAgI4BAMBHgAAAwsBAqAFAgI4BAMBGAAAAwsBAqAFAgI4BAMBDwAAAwsBAgAFAgLAAwMBHgAAAwsBAgAFAgLAAwMBGAAAAwsBAgAFAgLAAwMB'
  + 'DwAAAwsBAoAEAgJgAwMBHgAAAwsBAoAEAgJgAwMBGAAAAwsBAoAEAgJgAwMBDwAB/wADCwECAAQCAgADAwEeAAADCwECAAQCAgADAwEYAAADCwECAAQCAgADAwEPAAADCwECwAMCAtAC'
  + 'AwEeAAADCwECwAMCAtACAwEYAAADCwECwAMCAtACAwEPAAADCwECgAICAuABAwEeAAADCwECgAICAuABAwEYAAADCwECgAICAuABAwEPAAADCwECAAICAoABAwEeAAADCwECAAICAoAB'
  + 'AwEYAAADCwECAAICAoABAwEPAAADCwEC4AECAmgBAwEeAAADCwEC4AECAmgBAwEYAAADCwEC4AECAmgBAwEPAAADCwECQAECAvAAAwEeAAADCwECQAECAvAAAwEYAAEOAAMLAQJAAQIC'
  + '8AADAQ8='
const RECORDING_LONG_HASH = 'a7448df0ad86a93b726d9de42a7b4fc192e41e41bde19d0e309ad26e2f8cf3e1'

const WATCH: Resolution = [320, 240, 15]

// Each complete TLV item of a buffer, as its type and value. An item whose length runs past the buffer ends the list.
function items(buffer: Buffer): [type: number, value: Buffer][] {
  const found: [type: number, value: Buffer][] = []

  for (let offset = 0; offset + 2 <= buffer.length;) {
    const end = offset + 2 + buffer[offset + 1]

    if (end > buffer.length) {
      break
    }

    found.push([
      buffer[offset],
      buffer.subarray(offset + 2, end),
    ])
    offset = end
  }

  return found
}

// Each size a Video Codec Configuration's bytes hold whole, in order.
function sizesIn(configuration: Buffer): Resolution[] {
  return items(configuration).filter(([type]) => type === 0x03).map(([, attributes]) => {
    const fields = new Map(items(attributes))

    return [
      fields.get(0x01)!.readUInt16LE(0),
      fields.get(0x02)!.readUInt16LE(0),
      fields.get(0x03)![0],
    ]
  })
}

// Reads a Supported Video Stream or Recording Configuration as Apple's devices do: the first item of its Video Codec Configuration alone, never joined with
// the items after it.
function deviceRead(value: string): Resolution[] {
  return sizesIn(items(Buffer.from(value, 'base64'))[0][1])
}

// Reads the whole list a value carries, its Video Codec Configuration's items joined, as the specification's TLV rules read a fragmented value.
function sentWhole(value: string): Resolution[] {
  const fragments: Buffer[] = []

  for (const [type, fragment] of items(Buffer.from(value, 'base64'))) {
    if (type !== 0x01) {
      break
    }

    fragments.push(fragment)
  }

  return sizesIn(Buffer.concat(fragments))
}

// A stream list's management, as a legacy camera's stream builds it.
function stream(video: VideoStreamingOptions): RTPStreamManagement {
  return new RTPStreamManagement(0, { srtp: true, video } as CameraStreamingOptions, new MockDelegate())
}

// The options of a stream list over the profiles given, every level and the sizes given.
function streaming(resolutions: Resolution[], profiles: H264Profile[] = [H264Profile.BASELINE, H264Profile.MAIN]): VideoStreamingOptions {
  return {
    codec: {
      levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
      profiles,
    },
    resolutions,
  }
}

// Each size of a list as its width and height.
function sizeOf([width, height]: Resolution): string {
  return `${width}x${height}`
}

// The issue's list of 26 sizes, as its helper builds it: a 4:3 ladder at 30 and 15 fps, its 320x240 at 30 alone, and 320x240 at 15 placed at the position
// given, counted from one.
function issueList(position: number): Resolution[] {
  const resolutions: Resolution[] = []

  for (const height of [
    1440,
    1200,
    1080,
    960,
    864,
    768,
    720,
    540,
    480,
    384,
    360,
    240,
    180,
  ]) {
    const width = height * 4 / 3

    resolutions.push([width, height, 30])

    if (height !== 240) {
      resolutions.push([width, height, 15])
    }
  }

  resolutions.splice(position - 1, 0, [320, 240, 15])

  return resolutions
}

// Each size at each frame rate, the rates of a size together.
function atRates(sizes: readonly (readonly [number, number])[], frameRates: readonly number[]): Resolution[] {
  return sizes.flatMap(([width, height]) => frameRates.map((frameRate): Resolution => [width, height, frameRate]))
}

// The issue's list of 33 sizes: a 4:3 ladder at 30, 24 and 15 fps, its 320x240 at 15 last.
const ISSUE_33 = atRates([
  [1920, 1440],
  [1600, 1200],
  [1440, 1080],
  [1280, 960],
  [1152, 864],
  [1024, 768],
  [960, 720],
  [640, 480],
  [512, 384],
  [480, 360],
  [320, 240],
], [30, 24, 15])

// A 16:9 list up to 3840x2160 at 30 and 15 fps, with 320x240 at 15 added at its end.
const WIDE = [
  ...atRates([
    [3840, 2160],
    [2560, 1440],
    [1920, 1080],
    [1600, 900],
    [1280, 720],
    [960, 540],
    [640, 360],
    [480, 270],
    [320, 180],
  ], [30, 15]),
  [320, 240, 15] as Resolution,
]

const EVERY_PROFILE = [H264Profile.BASELINE, H264Profile.MAIN, H264Profile.HIGH]

describe('video codec configuration', () => {
  describe('the stream list', () => {
    for (const [position, named, high] of [
      [1, 'Baseline and Main', false],
      [15, 'Baseline and Main', false],
      [16, 'Baseline and Main', false],
      [17, 'Baseline and Main', false],
      [24, 'Baseline and Main', false],
      [14, 'Baseline, Main and High', true],
      [15, 'Baseline, Main and High', true],
    ] as const) {
      it(`puts 320x240 at 15 in the part a device reads of the issue's list with it at position ${position} over ${named}`, () => {
        const profiles = high
          ? EVERY_PROFILE
          : [H264Profile.BASELINE, H264Profile.MAIN]
        const list = issueList(position)

        assert.equal(list.length, 26)
        assert.deepEqual(list[position - 1], WATCH)
        assert.ok(deviceRead(stream(streaming(list, profiles)).supportedVideoStreamConfiguration).some(item => isDeepStrictEqual(item, WATCH)))
      })
    }

    it('sends a list whose Supported Video Stream Configuration is exactly 255 bytes as the encoder before the shared module did, in the plugin\'s order', () => {
      const list = issueList(26).slice(0, 15)
      const management = stream({
        codec: {
          levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2],
          profiles: [H264Profile.BASELINE, H264Profile.MAIN],
        },
        cvoId: 1,
        resolutions: list,
      })

      assert.equal(Buffer.from(management.supportedVideoStreamConfiguration, 'base64').length, 255)
      assert.equal(management.supportedVideoStreamConfiguration, STREAM_OF_255_BYTES)
      assert.deepEqual(deviceRead(management.supportedVideoStreamConfiguration), list)
      assert.deepEqual(management.unreadVideoResolutions, [])
    })

    for (const [what, list, profiles] of [
      [
        'the issue\'s 26',
        issueList(24),
        [H264Profile.BASELINE, H264Profile.MAIN],
      ],
      ['the issue\'s 33 at three rates with three profiles', ISSUE_33, EVERY_PROFILE],
      [
        'a 16:9 list up to 3840x2160 with 320x240 at 15 added at its end',
        WIDE,
        [H264Profile.BASELINE, H264Profile.MAIN],
      ],
      [
        'the whole table at two rates',
        atRates(REQUIRED_VIDEO_RESOLUTIONS, [30, 15]),
        [H264Profile.BASELINE, H264Profile.MAIN],
      ],
    ] as [string, Resolution[], H264Profile[]][]) {
      it(`holds every size of the table it offers, 320x240 at 15 and its own largest size in the part a device reads: ${what}`, () => {
        const read = deviceRead(stream(streaming(list, profiles)).supportedVideoStreamConfiguration)
        const largest = list.reduce((held, resolution) => (resolution[0] * resolution[1] > held[0] * held[1])
          ? resolution
          : held)
        const offered = REQUIRED_VIDEO_RESOLUTIONS.filter(([width, height]) => list.some(resolution => sizeOf(resolution) === `${width}x${height}`))

        assert.deepEqual(offered.filter(([width, height]) => !read.some(resolution => sizeOf(resolution) === `${width}x${height}`)), [])
        assert.ok(read.some(item => isDeepStrictEqual(item, WATCH)))
        assert.ok(read.map(sizeOf).includes(sizeOf(largest)))
      })
    }

    it('leads with the whole table and 320x240 at 15 inside the part a device reads, with every profile, every level and a CVO ID', () => {
      const list = [
        ...atRates([
          [3840, 2160],
          [2560, 1440],
          [1600, 900],
          [960, 540],
        ], [30, 24, 15]),
        ...atRates(REQUIRED_VIDEO_RESOLUTIONS, [15, 30]),
      ]
      const read = deviceRead(stream({
        ...streaming(list, EVERY_PROFILE),
        cvoId: 14,
      }).supportedVideoStreamConfiguration)

      assert.deepEqual(read.slice(0, REQUIRED_VIDEO_RESOLUTIONS.length).map(sizeOf), REQUIRED_VIDEO_RESOLUTIONS.map(([width, height]) => `${width}x${height}`))
      assert.deepEqual(read[REQUIRED_VIDEO_RESOLUTIONS.length], WATCH)
    })

    it('keeps the order of a list too long to be read whole that offers no size of the table', () => {
      // The sizes follow no order of their own, which a reorder of any kind would change.
      const list = atRates([
        [1152, 864],
        [1920, 1440],
        [512, 384],
        [1600, 1200],
        [240, 180],
        [1440, 1080],
        [960, 720],
        [720, 540],
      ], [15, 30])
      const management = stream(streaming(list))

      assert.deepEqual(sentWhole(management.supportedVideoStreamConfiguration), list)
      assert.deepEqual(management.unreadVideoResolutions, list.slice(15))
    })

    it('neither adds nor loses an entry, read as a multiset, moves the first statement alone of an entry stated twice and leaves the plugin\'s list as it '
      + 'was', () => {
      const list: Resolution[] = [
        ...issueList(24),
        [320, 240, 15],
        [1280, 960, 30],
      ]
      const kept = list.map(resolution => [...resolution])
      const entries = [...list]
      const sent = sentWhole(stream(streaming(list)).supportedVideoStreamConfiguration)
      const sorted = (resolutions: Resolution[]): string[] => resolutions.map(resolution => resolution.join('x')).sort()

      assert.deepEqual(sorted(sent), sorted(list))
      assert.deepEqual(list, kept)
      assert.equal(list.every((resolution, index) => resolution === entries[index]), true)
      assert.deepEqual(readableOrder([
        [2560, 1440, 30],
        [320, 240, 15],
        [1280, 720, 15],
        [1280, 720, 30],
        [320, 240, 15],
        [1280, 720, 30],
      ]), [
        [320, 240, 15],
        [1280, 720, 30],
        [2560, 1440, 30],
        [1280, 720, 15],
        [320, 240, 15],
        [1280, 720, 30],
      ])
    })

    it('answers as unread each size past the part a device reads of the list as it is sent', () => {
      const management = stream(streaming(issueList(24)))
      const sent = sentWhole(management.supportedVideoStreamConfiguration)
      const read = deviceRead(management.supportedVideoStreamConfiguration)

      assert.deepEqual(sent.slice(0, read.length), read)
      assert.deepEqual(management.unreadVideoResolutions, sent.slice(read.length))
    })
  })

  describe('the recording list', () => {
    // A legacy recording's management over the video options given, its Supported Video Recording Configuration and the hash it stores.
    function recording(video: CameraRecordingOptions['video']): { hash: string, unread: readonly Resolution[], value: string } {
      const management = new RecordingManagement({ ...mockRecordingOptions, video }, new MockDelegate(), new Set([EventTriggerOption.MOTION]))

      return {
        hash: management.serialize()!.configurationHash.hash,
        unread: management.unreadVideoResolutions,
        value: management.recordingManagementService.getCharacteristic(Characteristic.SupportedVideoRecordingConfiguration).value as string,
      }
    }

    it('sends a short and a long list and stores their hash as the encoder before the shared module did, the long one in the plugin\'s order', () => {
      const short = recording(mockRecordingOptions.video)
      const long = recording({
        ...mockRecordingOptions.video,
        parameters: {
          levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
          profiles: EVERY_PROFILE,
        },
        resolutions: ISSUE_33,
      })

      assert.deepEqual([short.value, short.hash, short.unread], [RECORDING_SHORT, RECORDING_SHORT_HASH, []])
      assert.deepEqual([long.value, long.hash], [RECORDING_LONG, RECORDING_LONG_HASH])
      assert.deepEqual(sentWhole(long.value), ISSUE_33)
      assert.deepEqual(long.unread, ISSUE_33.slice(deviceRead(long.value).length))
    })
  })
})
