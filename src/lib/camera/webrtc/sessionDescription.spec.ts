import type { VideoStreamTier } from '../capabilities/streamTiers.js'

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { SessionDescription } from 'werift'

import { CameraVideoQuality } from '../capabilities/streamTiers.js'
import { describeShape, dropMDNSCandidates, isMDNSCandidate, retransmissionSSRCs, writeTierRestrictions } from './sessionDescription.js'

const FIRST_TIER: VideoStreamTier = {
  identifier: 1,
  quality: CameraVideoQuality.HIGHEST,
  targetAverageBitrate: 1700,
  width: 1920,
  height: 1080,
  frameRate: 30,
}
const SECOND_TIER: VideoStreamTier = {
  identifier: 2,
  quality: CameraVideoQuality.MEDIUM,
  targetAverageBitrate: 600,
  width: 1280,
  height: 720,
  frameRate: 15,
}

// A synthetic description in werift's shape: video sections of one layer each and an audio section, every section repeating a host candidate on a
// documentation address and a server-reflexive candidate.
const CANDIDATES = [
  'a=candidate:1 1 udp 2122317823 192.0.2.10 50000 typ host generation 0',
  'a=candidate:2 1 udp 1686052607 198.51.100.7 50001 typ srflx raddr 192.0.2.10 rport 50000 generation 0',
]
const DESCRIPTION = [
  'v=0',
  'a=group:BUNDLE 0 1 2',
  'm=video 9 UDP/TLS/RTP/SAVPF 99',
  ...CANDIDATES,
  'a=rid:1 send',
  'a=simulcast:send 1',
  'm=video 9 UDP/TLS/RTP/SAVPF 99',
  ...CANDIDATES,
  'a=rid:2 send',
  'a=simulcast:send 2',
  'm=audio 9 UDP/TLS/RTP/SAVPF 110',
  ...CANDIDATES,
  '',
].join('\r\n')

describe('sessionDescription', () => {
  it('writes each layer line with its tier\'s width, height, frame rate and bitrate in bits a second, leaving every other line as written', () => {
    const written = writeTierRestrictions(DESCRIPTION, new Map([
      ['1', FIRST_TIER],
      ['2', SECOND_TIER],
    ]))
    const lines = written.split('\r\n')

    assert.deepEqual(lines.filter(line => line.startsWith('a=rid:')), [
      'a=rid:1 send max-width=1920;max-height=1080;max-fps=30;max-br=1700000',
      'a=rid:2 send max-width=1280;max-height=720;max-fps=15;max-br=600000',
    ])
    assert.deepEqual(lines.filter(line => !line.startsWith('a=rid:')), DESCRIPTION.split('\r\n').filter(line => !line.startsWith('a=rid:')))
    assert.equal(written.endsWith('\r\n'), true)
  })

  it('counts a description\'s sections by kind and its candidates by type, each candidate once however many sections repeat it', () => {
    assert.deepEqual(describeShape(DESCRIPTION), {
      audioSections: 1,
      candidates: { host: 1, srflx: 1 },
      videoSections: 2,
    })
  })

  it('leaves out every candidate line on an mDNS host and counts them, reading a candidate\'s own text alike', () => {
    const mdns = 'a=candidate:3 1 udp 2122317823 0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0.LOCAL 50002 typ host generation 0'
    const answer = [
      'v=0',
      'm=video 9 UDP/TLS/RTP/SAVPF 99',
      ...CANDIDATES,
      mdns,
      'a=sendonly',
      '',
    ].join('\r\n')
    const { dropped, sdp } = dropMDNSCandidates(answer)

    assert.equal(dropped, 1)
    assert.equal(sdp, answer.replace(`${mdns}\r\n`, ''))
    assert.equal(isMDNSCandidate(mdns.slice('a='.length)), true)
    assert.deepEqual(CANDIDATES.map(isMDNSCandidate), [false, false])

    // werift looks up every host that contains .local: a host with a label after it or a trailing dot reads as on an mDNS host too, in any case.
    assert.deepEqual([
      'printer.local',
      'printer.local.example',
      'printer.local.',
      'PRINTER.LOCAL.EXAMPLE',
      '192.0.2.40',
      'printer.example',
    ].map(host => isMDNSCandidate(`a=candidate:4 1 udp 2122317823 ${host} 50003 typ host`)), [true, true, true, true, false, false])
  })

  it('leaves out the same mDNS candidate of an answer written in CRLF and in LF alone, each text keeping its own line ending', () => {
    const mdns = 'a=candidate:3 1 udp 2122317823 0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0.local 50002 typ host generation 0'
    const lines = [
      'v=0',
      'm=video 9 UDP/TLS/RTP/SAVPF 99',
      ...CANDIDATES,
      mdns,
      'a=sendonly',
      '',
    ]

    for (const end of ['\r\n', '\n']) {
      assert.deepEqual(dropMDNSCandidates(lines.join(end)), {
        dropped: 1,
        sdp: lines.filter(line => line !== mdns).join(end),
      })
    }
  })

  it('reads a text whose lines mix CRLF and LF as werift does, on CRLF alone, leaving out the one mDNS candidate werift would read', () => {
    const routable = 'a=candidate:1 1 udp 2122317823 192.0.2.10 50000 typ host'
    // Candidates on an mDNS host inside CRLF lines, each behind an LF, which werift reads as part of the line before it, and one on a CRLF line of its own.
    const answer = [
      'v=0',
      'm=video 9 UDP/TLS/RTP/SAVPF 99',
      `${routable}\na=candidate:2 1 udp 2122317823 printer.local 50002 typ host`,
      'a=sendonly\na=candidate:3 1 udp 2122317823 scanner.local 50004 typ host',
      'a=candidate:4 1 udp 2122317823 camera.local 50006 typ host',
      '',
    ].join('\r\n')
    const hosts = (sdp: string): string[] => SessionDescription.parse(sdp).media.flatMap(({ iceCandidates }) => iceCandidates.map(({ ip }) => ip))
    const { dropped, sdp } = dropMDNSCandidates(answer)

    assert.deepEqual(hosts(answer), ['192.0.2.10', 'camera.local'])
    assert.equal(dropped, 1)
    assert.equal(sdp, answer.replace('a=candidate:4 1 udp 2122317823 camera.local 50006 typ host\r\n', ''))
    assert.deepEqual(hosts(sdp), ['192.0.2.10'])
  })

  it('counts the sections and candidates of a description written in LF alone as those of its CRLF text', () => {
    assert.deepEqual(describeShape(DESCRIPTION.replaceAll('\r\n', '\n')), {
      audioSections: 1,
      candidates: { host: 1, srflx: 1 },
      videoSections: 2,
    })
  })

  it('reads the SSRCs a description gives to retransmission, the second of each FID group, in CRLF and in LF alone', () => {
    const lines = [
      'v=0',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111 97',
      'a=ssrc-group:FID 1111111111 2222222222',
      'a=ssrc:1111111111 cname:viewer',
      'a=ssrc:2222222222 cname:viewer',
      'a=ssrc-group:SIM 3333333333 4444444444',
      'm=video 9 UDP/TLS/RTP/SAVPF 99 98',
      'a=ssrc-group:FID 5555555555 6666666666',
      '',
    ]

    for (const end of ['\r\n', '\n']) {
      assert.deepEqual([
        ...retransmissionSSRCs(lines.join(end)),
      ], [2222222222, 6666666666])
    }

    assert.equal(retransmissionSSRCs(['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', ''].join('\r\n')).size, 0)
  })
})
