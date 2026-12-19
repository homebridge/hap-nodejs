// The SRTP reference every spec that checks SRTP packets shares, in a module of its own. No spec carries its own copy.
import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'

// The rollover counter's 32-bit range, the modulus of RFC 3711 3.3.1's ROC arithmetic.
const ROC_RANGE = 0x100000000

/* The reference: a slow SRTP peer written from RFC 3711 sections 3.1, 3.3, 3.4, 4.1.1, 4.2 and 4.3.1 alone, importing nothing from the library. Each value
 * is derived with a fresh AES-128-CTR cipher, each packet is decrypted or encrypted with a fresh AES-128-CTR cipher on its own IV, and each tag is a fresh
 * HMAC-SHA1: it shares no code path with the SRTP context's keystream, its work buffers or its index arithmetic. One instance keeps one RTP index
 * estimate, and a row protects RTP with it or unprotects RTP with it, never both.
 */
export class ReferenceSRTP {
  private readonly rtpKey: Buffer
  private readonly rtpAuthKey: Buffer
  private readonly rtpSalt: Buffer
  private readonly rtcpKey: Buffer
  private readonly rtcpAuthKey: Buffer
  private readonly rtcpSalt: Buffer
  private highest?: number
  private roc = 0
  private rtcpIndex = 0

  constructor({ masterKey, masterSalt }: { masterKey: Buffer, masterSalt: Buffer }) {
    this.rtpKey = ReferenceSRTP.derive(masterKey, masterSalt, 0x00, 16)
    this.rtpAuthKey = ReferenceSRTP.derive(masterKey, masterSalt, 0x01, 20)
    this.rtpSalt = ReferenceSRTP.derive(masterKey, masterSalt, 0x02, 14)
    this.rtcpKey = ReferenceSRTP.derive(masterKey, masterSalt, 0x03, 16)
    this.rtcpAuthKey = ReferenceSRTP.derive(masterKey, masterSalt, 0x04, 20)
    this.rtcpSalt = ReferenceSRTP.derive(masterKey, masterSalt, 0x05, 14)
  }

  // 4.3.1 at a key derivation rate of zero: key_id is the label then six zero octets, XORed into the salt's last seven octets, the result times 2^16 the
  // counter-mode IV under the master key.
  private static derive(masterKey: Buffer, masterSalt: Buffer, label: number, length: number): Buffer {
    const keyId = Buffer.concat([
      Buffer.alloc(7),
      Buffer.from([label]),
      Buffer.alloc(6),
    ])
    const x = Buffer.from(masterSalt.map((octet, index) => octet ^ keyId[index]))

    return ReferenceSRTP.ctr(masterKey, Buffer.concat([
      x,
      Buffer.alloc(2),
    ]), Buffer.alloc(length))
  }

  // 4.1.1: IV = (k_s * 2^16) XOR (SSRC * 2^64) XOR (i * 2^16), each term a 128-bit big-endian integer, computed here as bigints over whole blocks.
  private static iv(salt: Buffer, ssrc: number, index: bigint): Buffer {
    const value = (BigInt(`0x${salt.toString('hex')}`) << 16n) ^ (BigInt(ssrc) << 64n) ^ (index << 16n)

    return Buffer.from(value.toString(16).padStart(32, '0'), 'hex')
  }

  private static ctr(key: Buffer, iv: Buffer, data: Buffer): Buffer {
    const cipher = crypto.createCipheriv('aes-128-ctr', key, iv)

    return Buffer.concat([
      cipher.update(data),
      cipher.final(),
    ])
  }

  private static tag(authKey: Buffer, data: Buffer): Buffer {
    return crypto.createHmac('sha1', authKey).update(data).digest().subarray(0, 10)
  }

  // RFC 3550 5.1: the header is twelve octets, four per CSRC, and the extension the X bit announces, all of which RFC 3711 3.1 leaves clear.
  private static headerLength(packet: Buffer): number {
    let headerLength = 12 + 4 * (packet[0] & 0x0F)

    if (packet[0] & 0x10) {
      headerLength += 4 + 4 * packet.readUInt16BE(headerLength + 2)
    }

    return headerLength
  }

  protect(packet: Buffer): Buffer {
    const headerLength = ReferenceSRTP.headerLength(packet)
    const sequence = packet.readUInt16BE(2)
    const v = this.estimate(sequence)
    const index = BigInt(v) * 65536n + BigInt(sequence)

    const payload = ReferenceSRTP.ctr(this.rtpKey, ReferenceSRTP.iv(this.rtpSalt, packet.readUInt32BE(8), index), packet.subarray(headerLength))
    const authenticated = Buffer.concat([
      packet.subarray(0, headerLength),
      payload,
    ])
    const roc = Buffer.alloc(4)
    roc.writeUInt32BE(v)

    this.advance(sequence, v)

    return Buffer.concat([
      authenticated,
      ReferenceSRTP.tag(this.rtpAuthKey, Buffer.concat([authenticated, roc])),
    ])
  }

  // 3.3: the tag over the packet and the estimated ROC is checked, then the payload past the header is decrypted under the packet's index; only a packet
  // whose tag verifies advances the estimate.
  unprotect(packet: Buffer): Buffer | undefined {
    const authenticated = packet.subarray(0, packet.length - 10)
    const sequence = packet.readUInt16BE(2)
    const v = this.estimate(sequence)

    const roc = Buffer.alloc(4)
    roc.writeUInt32BE(v)

    if (!ReferenceSRTP.tag(this.rtpAuthKey, Buffer.concat([authenticated, roc])).equals(packet.subarray(packet.length - 10))) {
      return undefined
    }

    this.advance(sequence, v)

    const headerLength = ReferenceSRTP.headerLength(packet)
    const index = BigInt(v) * 65536n + BigInt(sequence)

    return Buffer.concat([
      authenticated.subarray(0, headerLength),
      ReferenceSRTP.ctr(this.rtpKey, ReferenceSRTP.iv(this.rtpSalt, packet.readUInt32BE(8), index), authenticated.subarray(headerLength)),
    ])
  }

  // 3.4: the first eight octets stay clear, the rest is encrypted under the SRTCP index unless the E flag is clear, and E || index follows before the tag.
  protectRTCP(packet: Buffer, encrypt = true): Buffer {
    const body = encrypt
      ? ReferenceSRTP.ctr(this.rtcpKey, ReferenceSRTP.iv(this.rtcpSalt, packet.readUInt32BE(4), BigInt(this.rtcpIndex)), packet.subarray(8))
      : packet.subarray(8)
    const trailer = Buffer.alloc(4)
    trailer.writeUInt32BE(((encrypt
      ? 0x80000000
      : 0) | this.rtcpIndex) >>> 0)
    this.rtcpIndex++

    const authenticated = Buffer.concat([
      packet.subarray(0, 8),
      body,
      trailer,
    ])

    return Buffer.concat([
      authenticated,
      ReferenceSRTP.tag(this.rtcpAuthKey, authenticated),
    ])
  }

  // 3.4: the tag over the packet and its E flag and index is checked, then everything after the first eight octets is decrypted when E is set.
  unprotectRTCP(packet: Buffer): Buffer | undefined {
    const authenticated = packet.subarray(0, packet.length - 10)

    if (!ReferenceSRTP.tag(this.rtcpAuthKey, authenticated).equals(packet.subarray(packet.length - 10))) {
      return undefined
    }

    const trailer = authenticated.readUInt32BE(authenticated.length - 4)
    const body = authenticated.subarray(8, authenticated.length - 4)

    return Buffer.concat([
      packet.subarray(0, 8),
      trailer >= 0x80000000
        ? ReferenceSRTP.ctr(this.rtcpKey, ReferenceSRTP.iv(this.rtcpSalt, packet.readUInt32BE(4), BigInt(trailer - 0x80000000)), body)
        : body,
    ])
  }

  // 3.3.1: the index estimate from the highest sequence number seen and the ROC, each ROC step taken modulo the counter's range. The ROC before zero is its top.
  private estimate(sequence: number): number {
    if (this.highest === undefined) {
      return this.roc
    }

    if (this.highest < 32768) {
      return sequence - this.highest > 32768
        ? (this.roc + ROC_RANGE - 1) % ROC_RANGE
        : this.roc
    }

    return this.highest - 32768 > sequence
      ? (this.roc + 1) % ROC_RANGE
      : this.roc
  }

  // 3.3.1: a packet at the next ROC, or at this ROC past the highest sequence number, becomes the highest.
  private advance(sequence: number, v: number): void {
    if (this.highest === undefined || v === (this.roc + 1) % ROC_RANGE || (v === this.roc && sequence > this.highest)) {
      this.highest = sequence
      this.roc = v
    }
  }
}
