import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import { TIER_STREAM_PARAMETER_SETS } from '../../../test-utils/mp4Fixtures.js'
import { nalUnit, RTP_VECTORS, tierFrameData, vectorFrameData } from '../../../test-utils/rtpVectors.js'
import { decodable, FrameCutter, wellFormedFrame } from './FrameCutter.js'

// The packet sizes the vectors were cut at, and the small one the boundary rows cut at, whose payload holds 188 octets.
const PACKET_SIZES = [1228, 200] as const
const SMALL_PACKET = 200
const SMALL_PAYLOAD = SMALL_PACKET - 12

// The NAL unit header of an HEVC picture slice, TRAIL_R in the lowest temporal sub-layer, which a row's own units open with.
const HEADER = Buffer.from([0x02, 0x01])

// A packet's type, from its payload header's first octet.
function typeOf(packet: Buffer): number {
  return (packet[12] >> 1) & 0x3F
}

// Every packet of a frame, each copied out of the cutter's buffer before the next is made.
function cutAll(cutter: FrameCutter, frame: Buffer, timestamp = 0, opensRun = false): Buffer[] {
  const packets: Buffer[] = []

  cutter.cut(frame, timestamp, opensRun)

  for (let packet = cutter.next(); packet !== undefined; packet = cutter.next()) {
    packets.push(Buffer.from(packet))
  }

  return packets
}

function payloads(packets: readonly Buffer[]): string[] {
  return packets.map(packet => packet.subarray(12).toString('hex'))
}

function markers(packets: readonly Buffer[]): boolean[] {
  return packets.map(packet => (packet[1] & 0x80) !== 0)
}

// The frame's one marker on its last packet.
function lastMarked(count: number): boolean[] {
  return Array.from({ length: count }, (_marker, index) => index === count - 1)
}

describe('frameCutter', () => {
  it('cuts every HEVC vector at both packet sizes octet for octet, the marker on each frame\'s last packet alone', () => {
    const hevc = RTP_VECTORS.stream

    for (const size of PACKET_SIZES) {
      const cutter = new FrameCutter('video', Buffer.alloc(size))

      for (const [index, frame] of hevc.frames.entries()) {
        const packets = cutAll(cutter, vectorFrameData(frame))

        assert.deepEqual({
          size,
          index,
          payloads: payloads(packets),
        }, { size, index, payloads: frame.cuts[size] })
        assert.deepEqual(markers(packets), lastMarked(packets.length))
      }
    }
  })

  it('sends a unit of exactly a payload single and fragments one an octet longer in two, and aggregates units that fill a payload exactly and no more', () => {
    const cutter = new FrameCutter('video', Buffer.alloc(SMALL_PACKET))
    const whole = nalUnit(HEADER, SMALL_PAYLOAD)
    const longer = nalUnit(HEADER, SMALL_PAYLOAD + 1)

    assert.deepEqual(payloads(cutAll(cutter, tierFrameData([whole]))), [
      whole.toString('hex'),
    ])
    assert.deepEqual(cutAll(cutter, tierFrameData([longer])).map(typeOf), [49, 49])

    // The aggregation header and each unit's length of two octets leave the rest of the payload to the units.
    const first = nalUnit(HEADER, 40)
    const filling = nalUnit(HEADER, SMALL_PAYLOAD - HEADER.length - 4 - first.length)
    const exact = cutAll(cutter, tierFrameData([first, filling]))
    const over = cutAll(cutter, tierFrameData([
      first,
      nalUnit(HEADER, filling.length + 1),
    ]))

    assert.deepEqual(exact.map(packet => packet.length - 12), [SMALL_PAYLOAD])
    assert.deepEqual(exact.map(typeOf), [48])
    assert.deepEqual(payloads(over), [
      first.toString('hex'),
      nalUnit(HEADER, filling.length + 1).toString('hex'),
    ])
  })

  it('numbers no packet, leaving each consumer to number its own, each packet carrying its frame\'s timestamp in the fixed header across frames', () => {
    const hevc = RTP_VECTORS.stream
    const cutter = new FrameCutter('video', Buffer.alloc(SMALL_PACKET))
    const keyframe = cutAll(cutter, vectorFrameData(hevc.frames[0]), 0x100000000 + 3000)
    const next = cutAll(cutter, vectorFrameData(hevc.frames[1]), 0x100000000 + 6000)

    assert.deepEqual(keyframe.map(packet => packet.readUInt32BE(4)), Array.from({ length: 6 }).fill(3000))
    assert.deepEqual(next.map(packet => packet.readUInt32BE(4)), [6000])

    for (const packet of [
      ...keyframe,
      ...next,
    ]) {
      assert.deepEqual([
        packet[0],
        packet[1] & 0x7F,
        packet.readUInt16BE(2),
        packet.readUInt32BE(8),
      ], [0x80, 0, 0, 0])
    }
  })

  it('refuses a video frame with a length past its end, trailing octets, a unit shorter than its header or no octets, and takes a whole one', () => {
    const unit = tierFrameData([
      nalUnit(HEADER, 10),
    ])
    const pastEnd = Buffer.from(unit)
    pastEnd.writeUInt32BE(11)
    // A unit exactly its header long, as HEVC's end of bitstream is.
    const headerOnly = Buffer.from('4a01', 'hex')

    assert.deepEqual({
      whole: wellFormedFrame('video', tierFrameData([
        nalUnit(HEADER, 10),
        nalUnit(HEADER, 300),
      ])),
      headerOnly: wellFormedFrame('video', tierFrameData([
        nalUnit(HEADER, 10),
        headerOnly,
      ])),
      pastEnd: wellFormedFrame('video', pastEnd),
      trailing: wellFormedFrame('video', Buffer.concat([
        unit,
        Buffer.alloc(3),
      ])),
      short: wellFormedFrame('video', tierFrameData([
        nalUnit(HEADER, 10),
        HEADER.subarray(0, HEADER.length - 1),
      ])),
      empty: wellFormedFrame('video', Buffer.alloc(0)),
    }, {
      whole: true,
      headerOnly: true,
      pastEnd: false,
      trailing: false,
      short: false,
      empty: false,
    })
  })

  it('cuts an audio frame into one packet of its bytes, marked only when it opens a run, and refuses an empty one and one larger than a payload', () => {
    const cutter = new FrameCutter('audio', Buffer.alloc(SMALL_PACKET))
    const opus = nalUnit(Buffer.from([0x78]), 160)
    const opening = cutAll(cutter, opus, 48000, true)
    const following = cutAll(cutter, opus, 48960, false)

    assert.deepEqual(payloads([
      ...opening,
      ...following,
    ]), [
      opus.toString('hex'),
      opus.toString('hex'),
    ])
    assert.deepEqual(markers([
      ...opening,
      ...following,
    ]), [true, false])
    assert.deepEqual([
      wellFormedFrame('audio', Buffer.alloc(0)),
      cutter.cut(Buffer.alloc(SMALL_PAYLOAD), 49920, false),
      cutter.cut(Buffer.alloc(SMALL_PAYLOAD + 1), 50880, false),
    ], [false, true, false])
  })

  it('aggregates HEVC units of temporal identifier fields 2 and 1 under 1, and carries a fragmented unit\'s field of 2 in every fragment', () => {
    const cutter = new FrameCutter('video', Buffer.alloc(SMALL_PACKET))
    const [aggregation] = cutAll(cutter, tierFrameData([
      nalUnit(Buffer.from([0x02, 0x02]), 20),
      nalUnit(Buffer.from([0x02, 0x01]), 20),
    ]))
    const fragments = cutAll(cutter, tierFrameData([
      nalUnit(Buffer.from([0x02, 0x02]), 600),
    ]))

    assert.equal(aggregation.subarray(12, 14).toString('hex'), '6001')
    assert.deepEqual(fragments.map(packet => packet.subarray(12, 15).toString('hex')), ['620281', '620201', '620201', '620241'])

    // The lowest identifier last and first alike: units of 1 then 2 aggregate under 1 too.
    const [ascending] = cutAll(cutter, tierFrameData([
      nalUnit(Buffer.from([0x02, 0x01]), 20),
      nalUnit(Buffer.from([0x02, 0x02]), 20),
    ]))

    assert.equal(ascending.subarray(12, 14).toString('hex'), '6001')
  })

  it('aggregates HEVC units under their joined F bits and lowest layer identifier, and carries a fragmented unit\'s F bit and layer in every fragment', () => {
    const cutter = new FrameCutter('video', Buffer.alloc(SMALL_PACKET))

    // A unit of layer 34 with no F bit, then one of layer 33 with it, each a TRAIL_R slice of temporal identifier 1: the layer's high bit closes the first
    // octet and its low five bits open the second.
    const [aggregation] = cutAll(cutter, tierFrameData([
      nalUnit(Buffer.from([0x03, 0x11]), 20),
      nalUnit(Buffer.from([0x83, 0x09]), 20),
    ]))
    const fragments = cutAll(cutter, tierFrameData([
      nalUnit(Buffer.from([0x83, 0x09]), 600),
    ]))

    assert.equal(aggregation.subarray(12, 14).toString('hex'), 'e109')
    assert.deepEqual(fragments.map(packet => packet.subarray(12, 15).toString('hex')), ['e30981', 'e30901', 'e30901', 'e30941'])
  })
})

describe('decodable', () => {
  // HEVC's video, sequence and picture parameter sets, which a reading hands a keyframe and its track's description some of each.
  const [VPS, SPS, PPS] = TIER_STREAM_PARAMETER_SETS

  // The IDR slice every keyframe ends with, after the parameter sets it carries in band.
  const SLICE = nalUnit(Buffer.from([0x26, 0x01]), 20)

  // Whether a keyframe carrying the sets given in band before its slice is decodable beside a description holding the sets given.
  function read(inBand: readonly Buffer[], described: readonly Buffer[]): boolean {
    return decodable(tierFrameData([...inBand, SLICE]), tierFrameData(described))
  }

  it('reads a keyframe as decodable where its units and its track\'s description hold every HEVC parameter set between them, and nowhere else', () => {
    assert.deepEqual({
      describedAlone: read([], [VPS, SPS, PPS]),
      inBandAlone: read([VPS, SPS, PPS], []),
      neither: read([], []),
      sequenceAndPictureDescribed: read([], [SPS, PPS]),
      videoDescribedOthersInBand: read([SPS, PPS], [VPS]),
    }, {
      describedAlone: true,
      inBandAlone: true,
      neither: false,
      sequenceAndPictureDescribed: false,
      videoDescribedOthersInBand: true,
    })
  })
})
