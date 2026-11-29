/* A clip's packaging as an HLS session folder over CMAF: its paths beneath the publishing point, the content type of each object, and the text of its
 * playlists. Every function is pure. The forms are those of a clip the service accepts and plays back: HLS version 7, one rendition
 * named `high` holding the recording's tracks as the camera served them, segments numbered from 1001, `#EXT-X-PLAYLIST-TYPE:EVENT` in each media playlist
 * and each segment's duration in an `x-extinf-duration` header. A later initialization segment, after a discontinuity, is named by its order in the clip.
 */
import type { Mp4SampleEntry } from '../mp4/mp4Boxes.js'

/**
 * The one rendition of a clip.
 */
export const RENDITION = 'high'

/**
 * The number of a clip's first segment.
 */
export const FIRST_SEGMENT = 1001

/**
 * The content type of each kind of object a clip uploads.
 */
export const CONTENT_TYPES = Object.freeze({
  initialization: 'video/mp4',
  playlist: 'application/vnd.apple.mpegurl',
  segment: 'video/iso.segment',
})

/**
 * The multivariant playlist's path within a session folder.
 */
export const MULTIVARIANT_PLAYLIST = 'index.m3u8'

/**
 * The media playlist's path within a session folder.
 */
export const MEDIA_PLAYLIST = `${RENDITION}/index.m3u8`

/**
 * The header carrying a segment's duration.
 */
export const EXTINF_DURATION_HEADER = 'x-extinf-duration'

/**
 * One segment as the closing media playlist lists it.
 */
export interface PlaylistSegment {
  /**
   * The segment's duration in seconds.
   */
  seconds: number
  /**
   * The order in the clip of the initialization segment the segment follows, from 1.
   */
  initialization: number
}

/**
 * A clip's session folder beneath the publishing point.
 * @param clip - The clip's number.
 * @returns The folder, ending in a slash.
 */
export function sessionFolder(clip: bigint): string {
  return `session_${clip}/`
}

/**
 * An initialization segment's name within the rendition, as its media playlist names it.
 * @param order - The segment's order in the clip, from 1.
 * @returns `high.init` for the first, `high_<k>.init` for the k-th from the second.
 */
export function initializationName(order: number): string {
  return order === 1
    ? `${RENDITION}.init`
    : `${RENDITION}_${order}.init`
}

/**
 * An initialization segment's path within a session folder.
 * @param order - The segment's order in the clip, from 1.
 * @returns The path.
 */
export function initializationPath(order: number): string {
  return `${RENDITION}/${initializationName(order)}`
}

/**
 * A segment's name within the rendition, as its media playlist names it.
 * @param sequence - The segment's number, from {@link FIRST_SEGMENT}.
 * @returns The name.
 */
export function segmentName(sequence: number): string {
  return `segment_${sequence}.m4s`
}

/**
 * A segment's path within a session folder.
 * @param sequence - The segment's number, from {@link FIRST_SEGMENT}.
 * @returns The path.
 */
export function segmentPath(sequence: number): string {
  return `${RENDITION}/${segmentName(sequence)}`
}

/**
 * A segment's `x-extinf-duration` value.
 * @param seconds - The segment's duration in seconds.
 * @returns The duration at five decimals.
 */
export function extinfDuration(seconds: number): string {
  return seconds.toFixed(5)
}

/**
 * The rendition's codecs as the multivariant playlist's `CODECS` attribute names them, read from the initialization segment's sample entries.
 * @param entries - Each track's sample entry, or none for a track whose entry is absent or does not read.
 * @returns Every entry's codec, or `undefined` when a track holds no entry or an entry has no codec, which means the attribute is left out rather than naming the
 * rendition in part.
 */
export function codecsOf(entries: Iterable<Mp4SampleEntry | undefined>): string | undefined {
  const codecs: string[] = []

  for (const entry of entries) {
    if (entry?.codec === undefined) {
      return undefined
    }

    codecs.push(entry.codec)
  }

  return codecs.length === 0
    ? undefined
    : codecs.join(',')
}

/**
 * A rendition's peak and average bit rates over segments, as the multivariant playlist's `BANDWIDTH` and `AVERAGE-BANDWIDTH` state them.
 * @param segments - Each segment's size in bytes and duration in seconds.
 * @returns The peak, the largest of each segment's size over its duration, and the average, the total size over the total duration, each in bits per
 * second rounded up.
 */
export function bandwidthsOf(segments: Iterable<{ bytes: number, seconds: number }>): { average: number, peak: number } {
  let peak = 0
  let bytes = 0
  let seconds = 0

  for (const segment of segments) {
    peak = Math.max(peak, (segment.bytes * 8) / segment.seconds)
    bytes += segment.bytes
    seconds += segment.seconds
  }

  return {
    average: seconds === 0
      ? 0
      : Math.ceil((bytes * 8) / seconds),
    peak: Math.ceil(peak),
  }
}

/**
 * The multivariant playlist, naming the one rendition and stating the clip's start, sealed, in its date line.
 * @param options - The rendition's attributes.
 * @param options.average - Its average bit rate.
 * @param options.codecs - Its codecs, left out when absent.
 * @param options.keyAttributes - The key's attributes, which the session key line after `#EXT-X-INDEPENDENT-SEGMENTS` carries.
 * @param options.peak - Its peak bit rate.
 * @param options.resolution - Its picture's size, left out when absent.
 * @param options.resolution.height - The picture's height in pixels.
 * @param options.resolution.width - The picture's width in pixels.
 * @param options.sealedStart - The clip's start sealed under its content key, which the date line after the session key line carries.
 * @returns The playlist, every line ending in a newline.
 */
export function multivariantPlaylist({ average, codecs, keyAttributes, peak, resolution, sealedStart }: {
  average: number
  codecs?: string
  keyAttributes: string
  peak: number
  resolution?: { height: number, width: number }
  sealedStart: string
}): string {
  const attributes = [
    `BANDWIDTH=${peak}`,
    `AVERAGE-BANDWIDTH=${average}`,
    ...(resolution === undefined
      ? []
      : [`RESOLUTION=${resolution.width}x${resolution.height}`]),
    ...(codecs === undefined
      ? []
      : [`CODECS="${codecs}"`]),
  ]

  return lines([
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-SESSION-KEY:${keyAttributes}`,
    `#EXT-X-SESSION-DATA:DATA-ID="com.apple.encrypted-datetime.timestamp",VALUE="${sealedStart}"`,
    '',
    `#EXT-X-STREAM-INF:${attributes.join(',')}`,
    MEDIA_PLAYLIST,
  ])
}

/**
 * The media playlist's opening form, sent before any segment: its header and its first initialization segment's key line and map.
 * @param options - The playlist's attributes.
 * @param options.keyAttributes - The key's attributes, which the key line before the map carries.
 * @param options.targetDuration - The longest segment the camera's recording can cut, in whole seconds, which the closing form states too.
 * @returns The playlist, every line ending in a newline.
 */
export function openingMediaPlaylist({ keyAttributes, targetDuration }: { keyAttributes: string, targetDuration: number }): string {
  return lines(mediaHeader(targetDuration, keyAttributes))
}

/**
 * The media playlist's closing form, listing every segment the clip sent and ending the playlist. A segment that follows a later initialization segment
 * opens a discontinuity with the key line and that segment's map.
 * @param options - The playlist's attributes.
 * @param options.keyAttributes - The key's attributes, which the key line before each map carries.
 * @param options.segments - Each segment the clip sent, in order.
 * @param options.targetDuration - The longest segment the camera's recording can cut, in whole seconds, which the opening form states too.
 * @returns The playlist, every line ending in a newline.
 */
export function closingMediaPlaylist({ keyAttributes, segments, targetDuration }: {
  keyAttributes: string
  segments: readonly PlaylistSegment[]
  targetDuration: number
}): string {
  const body: string[] = []
  let initialization = 1

  for (const [index, segment] of segments.entries()) {
    if (segment.initialization !== initialization) {
      initialization = segment.initialization
      body.push('#EXT-X-DISCONTINUITY', ...mapLines(initialization, keyAttributes))
    }

    body.push(`#EXTINF:${segment.seconds.toFixed(6)},`, segmentName(FIRST_SEGMENT + index))
  }

  return lines([
    ...mediaHeader(targetDuration, keyAttributes),
    ...body,
    '#EXT-X-ENDLIST',
  ])
}

// A media playlist's header, through its first initialization segment's key line and map.
function mediaHeader(targetDuration: number, keyAttributes: string): string[] {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    `#EXT-X-MEDIA-SEQUENCE:${FIRST_SEGMENT}`,
    '#EXT-X-PLAYLIST-TYPE:EVENT',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    ...mapLines(1, keyAttributes),
  ]
}

// The key line, then an initialization segment's map: a key line applies to the map after it, which states that the initialization segment is sealed.
function mapLines(order: number, keyAttributes: string): string[] {
  return [
    `#EXT-X-KEY:${keyAttributes}`,
    `#EXT-X-MAP:URI="${initializationName(order)}"`,
  ]
}

// A playlist's text: every line ends in a newline.
function lines(text: readonly string[]): string {
  return `${text.join('\n')}\n`
}
