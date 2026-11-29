import { describe, expect, it } from 'vitest'

import { hvc1SampleEntry, initializationSegment, mp4aSampleEntry } from '../../../test-utils/mp4Fixtures.js'
import {
  bandwidthsOf,
  closingMediaPlaylist,
  codecsOf,
  CONTENT_TYPES,
  extinfDuration,
  initializationPath,
  MEDIA_PLAYLIST,
  MULTIVARIANT_PLAYLIST,
  multivariantPlaylist,
  openingMediaPlaylist,
  segmentPath,
  sessionFolder,
} from './clipPackaging.js'
import { ProducerReferenceTimeWriter } from './ProducerReferenceTimeWriter.js'

const KEY = 'METHOD=AES-256-GCM,URI="hksv3:10004000.key"'

// A sealed start as the packaging takes it, base64 text it writes as given.
const SEALED_START = 'c2VhbGVkIHN0YXJ0'

// The longest segment a camera's recording can cut, which a media playlist states as its target duration in its opening and its closing form.
const TARGET_DURATION = 15

describe('clipPackaging', () => {
  it('writes the multivariant playlist with its session key line and its date line after it, naming the one rendition with its bit rates, picture and '
    + 'codecs, leaving out any it lacks', () => {
    const [named, partial] = [
      multivariantPlaylist({
        average: 400000,
        codecs: 'avc1.4d0028,mp4a.40.2',
        keyAttributes: KEY,
        peak: 450000,
        resolution: { height: 1080, width: 1920 },
        sealedStart: SEALED_START,
      }),
      multivariantPlaylist({
        average: 1,
        keyAttributes: KEY,
        peak: 2,
        sealedStart: SEALED_START,
      }),
    ]
    const header = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      `#EXT-X-SESSION-KEY:${KEY}`,
      `#EXT-X-SESSION-DATA:DATA-ID="com.apple.encrypted-datetime.timestamp",VALUE="${SEALED_START}"`,
      '',
    ]

    expect(named).toBe([
      ...header,
      '#EXT-X-STREAM-INF:BANDWIDTH=450000,AVERAGE-BANDWIDTH=400000,RESOLUTION=1920x1080,CODECS="avc1.4d0028,mp4a.40.2"',
      'high/index.m3u8',
      '',
    ].join('\n'))
    expect(partial).toBe([
      ...header,
      '#EXT-X-STREAM-INF:BANDWIDTH=2,AVERAGE-BANDWIDTH=1',
      'high/index.m3u8',
      '',
    ].join('\n'))
  })

  it('writes the opening media playlist as an event from segment 1001 with its key line, and its first map after the key line', () => {
    expect(openingMediaPlaylist({ keyAttributes: KEY, targetDuration: TARGET_DURATION })).toBe([
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:15',
      '#EXT-X-MEDIA-SEQUENCE:1001',
      '#EXT-X-PLAYLIST-TYPE:EVENT',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      `#EXT-X-KEY:${KEY}`,
      '#EXT-X-MAP:URI="high.init"',
      '',
    ].join('\n'))
  })

  it('writes the closing media playlist listing every segment at six decimals, stating the target it is given whatever its segments last, and its end', () => {
    expect(closingMediaPlaylist({
      keyAttributes: KEY,
      segments: [
        { initialization: 1, seconds: 4 },
        { initialization: 1, seconds: 3.9666666 },
        { initialization: 1, seconds: 4.1 },
      ],
      targetDuration: TARGET_DURATION,
    })).toBe([
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:15',
      '#EXT-X-MEDIA-SEQUENCE:1001',
      '#EXT-X-PLAYLIST-TYPE:EVENT',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      `#EXT-X-KEY:${KEY}`,
      '#EXT-X-MAP:URI="high.init"',
      '#EXTINF:4.000000,',
      'segment_1001.m4s',
      '#EXTINF:3.966667,',
      'segment_1002.m4s',
      '#EXTINF:4.100000,',
      'segment_1003.m4s',
      '#EXT-X-ENDLIST',
      '',
    ].join('\n'))
  })

  it('opens a discontinuity with the key line, and after it the later initialization segment\'s map named by its order', () => {
    expect(closingMediaPlaylist({
      keyAttributes: KEY,
      segments: [
        { initialization: 1, seconds: 4 },
        { initialization: 2, seconds: 4 },
        { initialization: 2, seconds: 2.5 },
      ],
      targetDuration: TARGET_DURATION,
    })).toBe([
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:15',
      '#EXT-X-MEDIA-SEQUENCE:1001',
      '#EXT-X-PLAYLIST-TYPE:EVENT',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      `#EXT-X-KEY:${KEY}`,
      '#EXT-X-MAP:URI="high.init"',
      '#EXTINF:4.000000,',
      'segment_1001.m4s',
      '#EXT-X-DISCONTINUITY',
      `#EXT-X-KEY:${KEY}`,
      '#EXT-X-MAP:URI="high_2.init"',
      '#EXTINF:4.000000,',
      'segment_1002.m4s',
      '#EXTINF:2.500000,',
      'segment_1003.m4s',
      '#EXT-X-ENDLIST',
      '',
    ].join('\n'))
  })

  it('names every path and type, a segment\'s duration header at five decimals, and the codecs and bit rates read from the media', () => {
    expect(sessionFolder(17n)).toBe('session_17/')
    expect([
      MULTIVARIANT_PLAYLIST,
      MEDIA_PLAYLIST,
      initializationPath(1),
      initializationPath(2),
      segmentPath(1001),
    ]).toEqual([
      'index.m3u8',
      'high/index.m3u8',
      'high/high.init',
      'high/high_2.init',
      'high/segment_1001.m4s',
    ])
    expect(CONTENT_TYPES).toEqual({ initialization: 'video/mp4', playlist: 'application/vnd.apple.mpegurl', segment: 'video/iso.segment' })
    expect([
      extinfDuration(4),
      extinfDuration(3.9666666),
    ]).toEqual(['4.00000', '3.96667'])
    expect(codecsOf([
      { codec: 'avc1.4d0028', type: 'avc1' },
      { codec: 'mp4a.40.2', type: 'mp4a' },
    ])).toBe('avc1.4d0028,mp4a.40.2')
    expect(codecsOf([
      { codec: 'avc1.4d0028', type: 'avc1' },
      { type: 'opus' },
    ])).toBeUndefined()
    expect(bandwidthsOf([
      { bytes: 200000, seconds: 4 },
      { bytes: 100000, seconds: 3 },
    ])).toEqual({ average: 342858, peak: 400000 })
  })

  it('names an HEVC rendition\'s codecs in the multivariant playlist as its initialization segment\'s sample entries read', () => {
    const { initialization } = new ProducerReferenceTimeWriter().writePacket(initializationSegment(
      {
        handler: 'vide',
        id: 1,
        sampleEntry: hvc1SampleEntry(1920, 1080),
        timescale: 90000,
      },
      {
        handler: 'soun',
        id: 2,
        sampleEntry: mp4aSampleEntry(2),
        timescale: 16000,
      },
    ), Date.parse('2026-11-12T00:00:00.000Z'))

    expect(multivariantPlaylist({
      average: 400000,
      codecs: codecsOf(initialization!.sampleEntries.values()),
      keyAttributes: KEY,
      peak: 450000,
      sealedStart: SEALED_START,
    })).toContain('#EXT-X-STREAM-INF:BANDWIDTH=450000,AVERAGE-BANDWIDTH=400000,CODECS="hvc1.1.6.L120.90,mp4a.40.2"\n')
  })

  it('leaves the codecs out when a track holds no sample entry beside one with a codec', () => {
    expect(codecsOf([
      undefined,
      { codec: 'mp4a.40.2', type: 'mp4a' },
    ])).toBeUndefined()
  })
})
