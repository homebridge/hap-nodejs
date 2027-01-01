import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it, mock } from 'node:test'

import { SRTP_MASTER_KEY, SRTP_MASTER_SALT } from '../../../test-utils/cameraFixtures.js'
import { ReferenceSRTP } from '../../../test-utils/ReferenceSRTP.js'
import { SRTPContext } from './SRTPContext.js'

// The packets ffmpeg's SRTP muxer sent on loopback under SRTP_MASTER_KEY and SRTP_MASTER_SALT, each before and after protection, in sending order. The
// sequence wraps after the third, and the fourth is protected at ROC 1.
const RTP_VECTORS = [
  {
    rtp: '8000fffdd18afd2012345678ffb8afb8ff382f38ffb8afb8ff382f38ffb8',
    srtp: '8000fffdd18afd20123456783650b37177e9f7b1772cbbb145c51db7fbdf65a4fc84fda3d6944bc6',
  },
  {
    rtp: '8000fffed18afd3212345678afb8ff382f38ffb8afb8ff382f38ffb8afb8',
    srtp: '8000fffed18afd32123456780c402d7e3d007aa263daf97f34b2d404a11e8f94896a54df5b7fc96f',
  },
  {
    rtp: '8000ffffd18afd4412345678ff382f38ffb8afb8ff382f38ffb8afb8ff38',
    srtp: '8000ffffd18afd44123456788c6518efe8485a37cbad050956038b34d71f93834ee94184e62477ea',
  },
  {
    rtp: '80000000d18afd56123456782f38ffb8afb8ff382f38ffb8afb8ff382f38',
    srtp: '80000000d18afd5612345678c5e9a16eacf6868e68e13c9f125e2503eb7707c3a42eeba09e1382ba',
  },
]

// The sender report the muxer sent first, before and after protection: SRTCP index 0, the E flag set.
const RTCP_VECTOR = {
  rtcp: '80c8000612345678ee9aa04ed7ced916d18afd200000000000000000',
  srtcp: '80c80006123456789ff3933a380cfd4efd8689ecea0ce67e8f66b5d18000000000f3c05003353a8a9b87',
}

// An RTP packet of the given shape: its CSRC count, a header extension of the given words, its payload length and its padding, each octet distinct.
function rtpPacket({ csrcs = 0, extensionWords, padding = 0, payload, sequence, ssrc = 0x12345678 }: {
  csrcs?: number
  extensionWords?: number
  padding?: number
  payload: number
  sequence: number
  ssrc?: number
}): Buffer {
  const extension = extensionWords === undefined
    ? 0
    : 4 + 4 * extensionWords
  const packet = Buffer.alloc(12 + 4 * csrcs + extension + payload + padding)

  packet[0] = 0x80 | (padding > 0
    ? 0x20
    : 0) | (extensionWords === undefined
    ? 0
    : 0x10) | csrcs
  packet[1] = 96
  packet.writeUInt16BE(sequence, 2)
  packet.writeUInt32BE((sequence * 3000) >>> 0, 4)
  packet.writeUInt32BE(ssrc, 8)

  for (let octet = 12; octet < packet.length; octet++) {
    packet[octet] = (octet * 7 + sequence) & 0xFF
  }

  if (extensionWords !== undefined) {
    const offset = 12 + 4 * csrcs
    packet.writeUInt16BE(0xBEDE, offset)
    packet.writeUInt16BE(extensionWords, offset + 2)
  }

  if (padding > 0) {
    packet[packet.length - 1] = padding
  }

  return packet
}

function protect(context: SRTPContext, packet: Buffer): Buffer {
  const output = Buffer.alloc(packet.length + 10)

  return output.subarray(0, context.protect(packet, output))
}

function protectRTCP(context: SRTPContext, packet: Buffer): Buffer {
  const output = Buffer.alloc(packet.length + 14)

  return output.subarray(0, context.protectRTCP(packet, output))
}

// The RTCP packet a context unprotects, in hex, or undefined for one it refuses.
function unprotectRTCP(context: SRTPContext, packet: Buffer): string | undefined {
  const output = Buffer.alloc(packet.length)
  const length = context.unprotectRTCP(packet, output)

  return length === undefined
    ? undefined
    : output.subarray(0, length).toString('hex')
}

// The RTP packet a context unprotects, in hex, or undefined for one it refuses.
function unprotect(context: SRTPContext, packet: Buffer): string | undefined {
  const output = Buffer.alloc(packet.length)
  const length = context.unprotect(packet, output)

  return length === undefined
    ? undefined
    : output.subarray(0, length).toString('hex')
}

interface WindowState {
  highest?: number
  words: number[]
}

interface ReceiveState {
  highestSequence?: number
  rolloverCounter: number
  rtpWindow: WindowState
  rtcpWindow: WindowState
}

// What a context holds of the packets it received, read through private access: its RTP index and the replay window over each stream's index.
function receiveState(context: SRTPContext): ReceiveState {
  const held = context as unknown as {
    highestSequence?: number
    rolloverCounter: number
    rtpWindow: { highest?: number, words: Uint32Array }
    rtcpWindow: { highest?: number, words: Uint32Array }
  }
  const windowOf = ({ highest, words }: { highest?: number, words: Uint32Array }): WindowState => ({
    highest,
    words: [...words],
  })

  return {
    highestSequence: held.highestSequence,
    rolloverCounter: held.rolloverCounter,
    rtpWindow: windowOf(held.rtpWindow),
    rtcpWindow: windowOf(held.rtcpWindow),
  }
}

// One RTP packet of each shape and payload length class: no CSRC, fifteen CSRCs, a header extension and padding. The sequence steps 0x2000 from 0xF000,
// and the walk crosses the sequence wrap at least twice.
function shapedPackets(): Buffer[] {
  const shapes = [
    { csrcs: 0 },
    { csrcs: 15 },
    { extensionWords: 3 },
    { padding: 4 },
  ]
  const payloads = [0, 1, 15, 16, 17, 1366]

  return shapes
    .flatMap(shape => payloads.map(payload => ({ ...shape, payload })))
    .map((shape, index) => rtpPacket({ ...shape, sequence: (0xF000 + index * 0x2000) % 0x10000 }))
}

/* A walk of short and long jumps, reorderings and replays across both words of a replay window whose receiver has accepted indexes 0, 1 and 64, each answer
 * checked against the set model of RFC 3711 3.3.2: the read answers the packet at an index, and an index the model admits answers its expected packet.
 */
function expectReplayWalk(read: (index: number) => string | undefined, expected: (index: number) => string): void {
  const order = '70 66 65 70 101 100 69 38 37 135 134 72 71 103 102 103 199 136 137 140 199 198 150 135 136'.split(' ').map(Number)
  const accepted = new Set([0, 1, 64])
  let highest = 64

  for (const index of order) {
    const admitted = index > highest || (highest - index < 64 && !accepted.has(index))

    const answer = read(index)

    assert.deepEqual({ index, answer }, {
      index,
      answer: admitted
        ? expected(index)
        : undefined,
    })

    if (admitted) {
      accepted.add(index)
      highest = Math.max(highest, index)
    }
  }
}

// A receiver report with one report block, then a source description, the compound a controller sends.
const RECEIVER_REPORT = '81c90007aabbccdd112233440000000000000064000000000000000000000000'
const SOURCE_DESCRIPTION = '81ca0003aabbccdd0104697061640000'

describe('sRTPContext', () => {
  it('protects the muxer\'s packets in order through one context, the fourth at ROC 1', () => {
    const context = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const reference = new ReferenceSRTP({ masterKey: SRTP_MASTER_KEY, masterSalt: SRTP_MASTER_SALT })

    // The reference reproduces the vectors first: every later comparison against it rests on a reference the muxer agrees with.
    assert.deepEqual(RTP_VECTORS.map(({ rtp }) => reference.protect(Buffer.from(rtp, 'hex')).toString('hex')), RTP_VECTORS.map(({ srtp }) => srtp))

    for (const { rtp, srtp } of RTP_VECTORS) {
      assert.equal(protect(context, Buffer.from(rtp, 'hex')).toString('hex'), srtp)
    }
  })

  it('protects the muxer\'s sender report at SRTCP index 0, and a second report at index 1 as the reference does', () => {
    const context = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const reference = new ReferenceSRTP({ masterKey: SRTP_MASTER_KEY, masterSalt: SRTP_MASTER_SALT })
    const report = Buffer.from(RTCP_VECTOR.rtcp, 'hex')

    assert.equal(reference.protectRTCP(report).toString('hex'), RTCP_VECTOR.srtcp)
    assert.equal(protectRTCP(context, report).toString('hex'), RTCP_VECTOR.srtcp)

    const second = protectRTCP(context, report)

    assert.equal(second.readUInt32BE(report.length), 0x80000001)
    assert.equal(second.toString('hex'), reference.protectRTCP(report).toString('hex'))
  })

  it('matches the reference across two sequence wraps for CSRCs, a header extension, padding and payloads of every length class', () => {
    const context = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const reference = new ReferenceSRTP({ masterKey: SRTP_MASTER_KEY, masterSalt: SRTP_MASTER_SALT })
    const packets = shapedPackets()

    for (const packet of packets) {
      assert.equal(protect(context, packet).toString('hex'), reference.protect(packet).toString('hex'))
    }

    // The packets step 0x2000 from 0xF000, and the walk crosses the sequence wrap at least twice.
    assert.ok((packets.length * 0x2000 + 0xF000) > (3 * 0x10000))
  })

  it('matches the reference at ROC 0 for a packet more than 32768 ahead of the highest, the ROC before 0 wrapping to its top, and the reference unprotects both', () => {
    const context = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const reference = new ReferenceSRTP({ masterKey: SRTP_MASTER_KEY, masterSalt: SRTP_MASTER_SALT })
    const receiver = new ReferenceSRTP({ masterKey: SRTP_MASTER_KEY, masterSalt: SRTP_MASTER_SALT })

    // The first sequence number sits below 32768 and the second more than 32768 above it. By RFC 3711 3.3.1 the second packet belongs to the ROC before zero.
    for (const sequence of [0x0010, 0x9000]) {
      const packet = rtpPacket({ payload: 16, sequence })
      const protectedPacket = protect(context, packet)

      assert.equal(protectedPacket.toString('hex'), reference.protect(packet).toString('hex'))
      assert.equal(receiver.unprotect(protectedPacket)?.toString('hex'), packet.toString('hex'))
    }
  })

  it('matches the reference for SRTCP packets of several lengths, the index counting up from 0', () => {
    const context = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const reference = new ReferenceSRTP({ masterKey: SRTP_MASTER_KEY, masterSalt: SRTP_MASTER_SALT })

    for (const [index, length] of [8, 9, 28, 100, 1000].entries()) {
      const packet = Buffer.alloc(length, length & 0xFF)
      packet.writeUInt32BE(0x80C80006, 0)
      packet.writeUInt32BE(0x12345678, 4)

      const protectedPacket = protectRTCP(context, packet)

      assert.equal(protectedPacket.readUInt32BE(length), (0x80000000 | index) >>> 0)
      assert.equal(protectedPacket.toString('hex'), reference.protectRTCP(packet).toString('hex'))
    }
  })

  it('refuses a master key that is not 16 octets and a master salt that is not 14 with a type error', () => {
    assert.throws(() => new SRTPContext(Buffer.alloc(15), SRTP_MASTER_SALT), TypeError)
    assert.throws(() => new SRTPContext(SRTP_MASTER_KEY, Buffer.alloc(13)), TypeError)
  })

  it('refuses a short output and a header longer than its packet with a range error', () => {
    const context = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const packet = rtpPacket({ payload: 16, sequence: 1 })
    const longHeader = rtpPacket({ csrcs: 15, payload: 0, sequence: 2 }).subarray(0, 40)
    const report = Buffer.from(RTCP_VECTOR.rtcp, 'hex')

    assert.throws(() => context.protect(packet, Buffer.alloc(packet.length + 9)), RangeError)
    assert.throws(() => context.protect(longHeader, Buffer.alloc(longHeader.length + 10)), RangeError)
    assert.throws(() => context.protectRTCP(report, Buffer.alloc(report.length + 13)), RangeError)
    assert.throws(() => context.protectRTCP(report.subarray(0, 7), Buffer.alloc(32)), RangeError)
  })

  it('refuses a packet longer than 1500 octets, protects one of 1500 as the reference does, and a feed packet after them', () => {
    const context = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const receiver = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const reference = new ReferenceSRTP({ masterKey: SRTP_MASTER_KEY, masterSalt: SRTP_MASTER_SALT })

    // An RTCP packet of the given length: a sender report's first octets and an SSRC, then distinct octets, since the context reads nothing past the header.
    const rtcpPacket = (length: number): Buffer => {
      const packet = Buffer.alloc(length)

      for (let octet = 0; octet < length; octet++) {
        packet[octet] = (octet * 11) & 0xFF
      }

      packet[0] = 0x80
      packet[1] = 200
      packet.writeUInt32BE(0x12345678, 4)

      return packet
    }

    assert.throws(() => protect(context, rtpPacket({ payload: 1505 - 12, sequence: 1 })), RangeError)
    assert.throws(() => protectRTCP(context, rtcpPacket(1505)), RangeError)
    assert.equal(unprotectRTCP(receiver, new ReferenceSRTP({ masterKey: SRTP_MASTER_KEY, masterSalt: SRTP_MASTER_SALT }).protectRTCP(rtcpPacket(1505))), undefined)

    // At the bound each message, the packet and its ROC or SRTCP index after it, fills the 1504 octets the tag work buffer holds.
    const rtp = rtpPacket({ payload: 1500 - 12, sequence: 2 })
    const rtcp = rtcpPacket(1500)
    const srtcp = protectRTCP(context, rtcp)

    assert.deepEqual(protect(context, rtp), reference.protect(rtp))
    assert.deepEqual(srtcp, reference.protectRTCP(rtcp))
    assert.equal(unprotectRTCP(receiver, srtcp), rtcp.toString('hex'))

    const feed = rtpPacket({ payload: 1378 - 12, sequence: 3 })

    assert.deepEqual(protect(context, feed), reference.protect(feed))
  })

  it('zeroes its keys, salts and work buffers at disposal, after which protect and protectRTCP throw', () => {
    const context = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    protect(context, rtpPacket({ payload: 32, sequence: 1 }))
    // A second report leaves SRTCP index 1 in the ROC word: every work buffer holds a nonzero octet before the disposal.
    protectRTCP(context, Buffer.from(RTCP_VECTOR.rtcp, 'hex'))
    protectRTCP(context, Buffer.from(RTCP_VECTOR.rtcp, 'hex'))

    const held = context as unknown as Record<'counters' | 'iv' | 'roc' | 'rtcpInner' | 'rtcpOuter' | 'rtcpSalt' | 'rtpInner' | 'rtpOuter' | 'rtpSalt', Buffer>
    const buffers = [
      held.rtpInner,
      held.rtpOuter,
      held.rtpSalt,
      held.rtcpInner,
      held.rtcpOuter,
      held.rtcpSalt,
      held.iv,
      held.counters,
      held.roc,
    ]

    assert.equal(buffers.every(buffer => buffer.some(octet => octet !== 0)), true)

    context[Symbol.dispose]()
    context[Symbol.dispose]()

    assert.equal(buffers.every(buffer => buffer.every(octet => octet === 0)), true)
    assert.throws(() => protect(context, rtpPacket({ payload: 1, sequence: 2 })), ReferenceError)
    assert.throws(() => protectRTCP(context, Buffer.from(RTCP_VECTOR.rtcp, 'hex')), ReferenceError)
  })

  it('unprotects the muxer\'s sender report, a compound and an unencrypted packet back to the packets protected', () => {
    const sender = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const reference = new ReferenceSRTP({ masterKey: SRTP_MASTER_KEY, masterSalt: SRTP_MASTER_SALT })
    const muxerReceiver = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const receiver = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const compound = RECEIVER_REPORT + SOURCE_DESCRIPTION

    assert.equal(unprotectRTCP(muxerReceiver, Buffer.from(RTCP_VECTOR.srtcp, 'hex')), RTCP_VECTOR.rtcp)
    assert.equal(unprotectRTCP(receiver, protectRTCP(sender, Buffer.from(compound, 'hex'))), compound)

    // The reference's third packet carries its E flag clear, which means its payload travels unencrypted and the receiver copies it under the tag.
    reference.protectRTCP(Buffer.from(compound, 'hex'))
    reference.protectRTCP(Buffer.from(compound, 'hex'))
    const clear = reference.protectRTCP(Buffer.from(compound, 'hex'), false)

    assert.equal(clear.readUInt32BE(compound.length / 2), 2)
    assert.equal(clear.subarray(8, compound.length / 2).toString('hex'), compound.slice(16))
    assert.equal(unprotectRTCP(receiver, clear), compound)
  })

  it('refuses an SRTCP packet whose tag or payload was altered, or one too short for its trailer, and advances nothing', () => {
    const sender = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const receiver = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const packet = protectRTCP(sender, Buffer.from(RECEIVER_REPORT + SOURCE_DESCRIPTION, 'hex'))

    for (const octet of [packet.length - 1, 10]) {
      const altered = Buffer.from(packet)
      altered[octet] ^= 0x01

      assert.equal(unprotectRTCP(receiver, altered), undefined)
    }

    assert.equal(unprotectRTCP(receiver, packet.subarray(0, 21)), undefined)
    assert.equal(unprotectRTCP(receiver, packet), RECEIVER_REPORT + SOURCE_DESCRIPTION)
  })

  it('refuses a replayed index and one 64 behind the highest accepted, and admits every other index as a set of the indexes seen would', () => {
    const sender = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const receiver = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const packets = Array.from({ length: 200 }, () => protectRTCP(sender, Buffer.from(RECEIVER_REPORT, 'hex')))

    assert.equal(unprotectRTCP(receiver, packets[0]), RECEIVER_REPORT)
    assert.equal(unprotectRTCP(receiver, packets[0]), undefined)
    assert.equal(unprotectRTCP(receiver, packets[64]), RECEIVER_REPORT)
    assert.equal(unprotectRTCP(receiver, packets[0]), undefined)
    assert.equal(unprotectRTCP(receiver, packets[1]), RECEIVER_REPORT)
    assert.equal(unprotectRTCP(receiver, packets[1]), undefined)

    expectReplayWalk(index => unprotectRTCP(receiver, packets[index]), () => RECEIVER_REPORT)
  })

  it('calls no Buffer factory to unprotect a packet or to refuse one once constructed, and throws after disposal', () => {
    const sender = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const receiver = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const packet = protectRTCP(sender, Buffer.from(RECEIVER_REPORT + SOURCE_DESCRIPTION, 'hex'))
    const output = Buffer.alloc(packet.length)
    const factories = ([
      'alloc',
      'allocUnsafe',
      'allocUnsafeSlow',
      'from',
      'concat',
      'copyBytesFrom',
      'of',
    ] as const).map(name => mock.method(Buffer, name))

    try {
      assert.equal(receiver.unprotectRTCP(packet, output), packet.length - 14)
      assert.equal(receiver.unprotectRTCP(packet, output), undefined)

      for (const factory of factories) {
        assert.equal(factory.mock.callCount(), 0)
      }
    } finally {
      for (const factory of factories) {
        factory.mock.restore()
      }
    }

    receiver[Symbol.dispose]()

    assert.throws(() => receiver.unprotectRTCP(packet, output), ReferenceError)
  })

  it('calls no Buffer factory to protect a packet once constructed', () => {
    const context = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const packet = rtpPacket({ payload: 1366, sequence: 0xFFFF })
    const report = Buffer.from(RTCP_VECTOR.rtcp, 'hex')
    const output = Buffer.alloc(packet.length + 14)
    const factories = ([
      'alloc',
      'allocUnsafe',
      'allocUnsafeSlow',
      'from',
      'concat',
      'copyBytesFrom',
      'of',
    ] as const).map(name => mock.method(Buffer, name))

    try {
      context.protect(packet, output)
      context.protect(packet, output)
      context.protectRTCP(report, output)

      for (const factory of factories) {
        assert.equal(factory.mock.callCount(), 0)
      }
    } finally {
      for (const factory of factories) {
        factory.mock.restore()
      }
    }
  })

  it('unprotects the muxer\'s packets in order through one context back to the packets protected, the fourth at ROC 1', () => {
    const context = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)

    assert.deepEqual(RTP_VECTORS.map(({ srtp }) => unprotect(context, Buffer.from(srtp, 'hex'))), RTP_VECTORS.map(({ rtp }) => rtp))
    assert.partialDeepStrictEqual(receiveState(context), { highestSequence: 0, rolloverCounter: 1 })
  })

  it('unprotects the reference\'s packets across two sequence wraps for CSRCs, a header extension, padding and payloads of every length class', () => {
    const context = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const reference = new ReferenceSRTP({ masterKey: SRTP_MASTER_KEY, masterSalt: SRTP_MASTER_SALT })

    for (const packet of shapedPackets()) {
      assert.equal(unprotect(context, reference.protect(packet)), packet.toString('hex'))
    }

    assert.ok(receiveState(context).rolloverCounter >= 2)
  })

  it('refuses a replayed RTP index and one 64 behind the highest accepted, moving nothing, and admits every other index as a set of the indexes seen would', () => {
    const sender = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const receiver = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const plain = Array.from({ length: 200 }, (_packet, sequence) => rtpPacket({ payload: 16, sequence }))
    const packets = plain.map(packet => protect(sender, packet))
    const expected = (index: number): string => plain[index].toString('hex')

    assert.equal(unprotect(receiver, packets[0]), expected(0))

    const first = receiveState(receiver)

    assert.equal(unprotect(receiver, packets[0]), undefined)
    assert.deepEqual(receiveState(receiver), first)
    assert.equal(unprotect(receiver, packets[64]), expected(64))

    const ahead = receiveState(receiver)

    assert.equal(unprotect(receiver, packets[0]), undefined)
    assert.deepEqual(receiveState(receiver), ahead)
    assert.equal(unprotect(receiver, packets[1]), expected(1))
    assert.equal(unprotect(receiver, packets[1]), undefined)

    expectReplayWalk(index => unprotect(receiver, packets[index]), expected)
  })

  it('refuses an RTP packet whose payload or tag was altered, or one too short for its header and tag, past a sequence wrap, and moves nothing', () => {
    const sender = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const receiver = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const last = rtpPacket({ payload: 16, sequence: 0xFFFF })
    const wrapped = rtpPacket({ payload: 16, sequence: 0 })
    const lastPacket = protect(sender, last)
    const wrappedPacket = protect(sender, wrapped)

    assert.equal(unprotect(receiver, lastPacket), last.toString('hex'))

    const state = receiveState(receiver)
    const refused = [
      ...[wrappedPacket.length - 1, 20].map((octet) => {
        const altered = Buffer.from(wrappedPacket)
        altered[octet] ^= 0x01

        return altered
      }),
      wrappedPacket.subarray(0, 21),
      // The first octet announces fifteen CSRCs, a header longer than the packet less its tag.
      Buffer.concat([
        Buffer.from([wrappedPacket[0] | 0x0F]),
        wrappedPacket.subarray(1),
      ]),
    ]

    for (const packet of refused) {
      assert.equal(unprotect(receiver, packet), undefined)
      assert.deepEqual(receiveState(receiver), state)
    }

    assert.equal(unprotect(receiver, wrappedPacket), wrapped.toString('hex'))
    assert.partialDeepStrictEqual(receiveState(receiver), { highestSequence: 0, rolloverCounter: 1 })
  })

  it('refuses an RTP packet longer than 1500 octets whatever its output, unprotects one of 1500, and refuses a short output with a range error', () => {
    const reference = new ReferenceSRTP({ masterKey: SRTP_MASTER_KEY, masterSalt: SRTP_MASTER_SALT })
    const receiver = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const long = reference.protect(rtpPacket({ payload: 1501 - 12, sequence: 0 }))
    const bound = rtpPacket({ payload: 1500 - 12, sequence: 1 })
    const boundPacket = reference.protect(bound)
    const next = reference.protect(rtpPacket({ payload: 16, sequence: 2 }))
    const output = Buffer.alloc(1500)

    assert.equal(receiver.unprotect(long, output), undefined)
    assert.equal(receiver.unprotect(boundPacket, output), 1500)
    assert.deepEqual(output, bound)
    assert.throws(() => receiver.unprotect(next, Buffer.alloc(next.length - 11)), RangeError)
  })

  it('keeps the RTP and SRTCP replay windows apart, admitting index 0 of each once', () => {
    const sender = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const receiver = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const rtp = rtpPacket({ payload: 16, sequence: 0 })
    const srtp = protect(sender, rtp)
    const srtcp = protectRTCP(sender, Buffer.from(RECEIVER_REPORT, 'hex'))

    assert.equal(srtcp.readUInt32BE(RECEIVER_REPORT.length / 2), 0x80000000)
    assert.equal(unprotect(receiver, srtp), rtp.toString('hex'))
    assert.equal(unprotectRTCP(receiver, srtcp), RECEIVER_REPORT)
    assert.equal(unprotect(receiver, srtp), undefined)
    assert.equal(unprotectRTCP(receiver, srtcp), undefined)
  })

  it('calls no Buffer factory to unprotect an RTP packet or to refuse one once constructed, zeroes both replay windows at disposal, and throws after it', () => {
    const sender = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const receiver = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const packet = protect(sender, rtpPacket({ extensionWords: 1, payload: 160, sequence: 7 }))
    const report = protectRTCP(sender, Buffer.from(RECEIVER_REPORT, 'hex'))
    const output = Buffer.alloc(packet.length)
    const factories = ([
      'alloc',
      'allocUnsafe',
      'allocUnsafeSlow',
      'from',
      'concat',
      'copyBytesFrom',
      'of',
    ] as const).map(name => mock.method(Buffer, name))

    try {
      assert.equal(receiver.unprotect(packet, output), packet.length - 10)
      assert.equal(receiver.unprotect(packet, output), undefined)

      for (const factory of factories) {
        assert.equal(factory.mock.callCount(), 0)
      }
    } finally {
      for (const factory of factories) {
        factory.mock.restore()
      }
    }

    assert.equal(unprotectRTCP(receiver, report), RECEIVER_REPORT)

    const { rtpWindow, rtcpWindow } = receiveState(receiver)

    assert.equal([rtpWindow, rtcpWindow].every(window => window.highest !== undefined && window.words.some(word => word !== 0)), true)

    receiver[Symbol.dispose]()

    // Both windows read as a context that never received a packet.
    const zeroed = {
      highest: undefined,
      words: [0, 0],
    }

    const state = receiveState(receiver)

    assert.deepEqual([state.rtpWindow, state.rtcpWindow], [zeroed, zeroed])
    assert.throws(() => receiver.unprotect(packet, output), ReferenceError)
  })

  it('unprotects a packet in its own buffer to the reference\'s plain packet with its tag behind it, and refuses a tampered one with its octets as they arrived', () => {
    const reference = new ReferenceSRTP({ masterKey: SRTP_MASTER_KEY, masterSalt: SRTP_MASTER_SALT })
    const receiver = new SRTPContext(SRTP_MASTER_KEY, SRTP_MASTER_SALT)
    const plain = rtpPacket({ csrcs: 2, payload: 160, sequence: 9 })
    const packet = reference.protect(plain)
    const tag = Buffer.from(packet.subarray(plain.length))
    const tampered = reference.protect(rtpPacket({ payload: 160, sequence: 10 }))
    tampered[40] ^= 0x01
    const arrived = Buffer.from(tampered)

    assert.equal(receiver.unprotect(packet, packet), plain.length)
    assert.deepEqual(packet.subarray(0, plain.length), plain)
    assert.deepEqual(packet.subarray(plain.length), tag)
    assert.equal(receiver.unprotect(tampered, tampered), undefined)
    assert.deepEqual(tampered, arrived)
  })
})
