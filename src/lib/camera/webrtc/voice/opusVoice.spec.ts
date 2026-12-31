import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import { readOpusVoice } from './opusVoice.js'

// A table-of-contents octet: the configuration in the top five bits, the stereo flag and the frame count code in the last two.
function toc(config: number, code: number, stereo = false): number {
  return (config << 3) | (stereo
    ? 0x04
    : 0) | code
}

// The configurations the rows read, each by RFC 6716's table: the speech layer alone at wideband for frames of 10, 20, 40 and 60 milliseconds, the hybrid at
// super-wideband for 20, and the transform layer alone at fullband for 20.
const SPEECH_10 = 8
const SPEECH_20 = 9
const SPEECH_40 = 10
const SPEECH_60 = 11
const HYBRID_20 = 13
const TRANSFORM_20 = 31

interface Case {
  readonly frames: number[][]
  readonly name: string
  readonly packet: number[]
  readonly voice: boolean
}

const PADDED_FRAME = [0x80, 0x01, 0x02]

const CASES: Case[] = [
  {
    frames: [
      [0x80, 0x11],
    ],
    name: 'a frame of 20 milliseconds whose flag is set',
    packet: [
      toc(SPEECH_20, 0),
      0x80,
      0x11,
    ],
    voice: true,
  },
  {
    frames: [
      [0x7F, 0x11],
    ],
    name: 'a frame of 20 milliseconds whose flag is clear and every lower bit set',
    packet: [
      toc(SPEECH_20, 0),
      0x7F,
      0x11,
    ],
    voice: false,
  },
  {
    frames: [
      [0x80, 0x00],
    ],
    name: 'a frame of 10 milliseconds whose flag is set',
    packet: [
      toc(SPEECH_10, 0),
      0x80,
      0x00,
    ],
    voice: true,
  },
  {
    frames: [
      [0x40, 0x00],
    ],
    name: 'a frame of 10 milliseconds whose second bit alone is set',
    packet: [
      toc(SPEECH_10, 0),
      0x40,
      0x00,
    ],
    voice: false,
  },
  {
    frames: [
      [0x40, 0x00],
    ],
    name: 'a frame of 40 milliseconds whose second flag alone is set',
    packet: [
      toc(SPEECH_40, 0),
      0x40,
      0x00,
    ],
    voice: true,
  },
  {
    frames: [
      [0x20, 0x00],
    ],
    name: 'a frame of 40 milliseconds whose third bit alone is set',
    packet: [
      toc(SPEECH_40, 0),
      0x20,
      0x00,
    ],
    voice: false,
  },
  {
    frames: [
      [0x20, 0x00],
    ],
    name: 'a frame of 60 milliseconds whose third flag alone is set',
    packet: [
      toc(SPEECH_60, 0),
      0x20,
      0x00,
    ],
    voice: true,
  },
  {
    frames: [
      [0x10, 0x00],
    ],
    name: 'a frame of 60 milliseconds whose fourth bit alone is set',
    packet: [
      toc(SPEECH_60, 0),
      0x10,
      0x00,
    ],
    voice: false,
  },
  {
    frames: [
      [0x80, 0x05],
    ],
    name: 'a stereo frame whose mid flag is set',
    packet: [
      toc(SPEECH_20, 0, true),
      0x80,
      0x05,
    ],
    voice: true,
  },
  {
    frames: [
      [0x20, 0x05],
    ],
    name: 'a stereo frame whose side flag alone is set',
    packet: [
      toc(SPEECH_20, 0, true),
      0x20,
      0x05,
    ],
    voice: false,
  },
  {
    frames: [
      [0x80, 0x07],
    ],
    name: 'a hybrid frame whose flag is set',
    packet: [
      toc(HYBRID_20, 0),
      0x80,
      0x07,
    ],
    voice: true,
  },
  {
    frames: [
      [0x40, 0x07],
    ],
    name: 'a hybrid frame whose second bit alone is set',
    packet: [
      toc(HYBRID_20, 0),
      0x40,
      0x07,
    ],
    voice: false,
  },
  {
    frames: [
      [0x80],
    ],
    name: 'a frame of 20 milliseconds of one octet whose flag is set',
    packet: [
      toc(SPEECH_20, 0),
      0x80,
    ],
    voice: false,
  },
  {
    frames: [
      [0x00, 0x00],
    ],
    name: 'a frame of the transform layer alone of two zero octets',
    packet: [
      toc(TRANSFORM_20, 0),
      0x00,
      0x00,
    ],
    voice: true,
  },
  {
    frames: [
      [0xFF, 0xFE],
    ],
    name: 'a frame of the transform layer alone opening 0xFF 0xFE, its silence flag set',
    packet: [
      toc(TRANSFORM_20, 0),
      0xFF,
      0xFE,
    ],
    voice: false,
  },
  {
    frames: [
      [0xFF, 0xFF],
    ],
    name: 'a frame of the transform layer alone opening 0xFF 0xFF, its silence flag set',
    packet: [
      toc(TRANSFORM_20, 0),
      0xFF,
      0xFF,
    ],
    voice: false,
  },
  {
    frames: [
      [0xFF, 0xFD],
    ],
    name: 'a frame of the transform layer alone opening 0xFF 0xFD, its silence flag clear',
    packet: [
      toc(TRANSFORM_20, 0),
      0xFF,
      0xFD,
    ],
    voice: true,
  },
  {
    frames: [
      [0xFE, 0xFF],
    ],
    name: 'a frame of the transform layer alone opening 0xFE 0xFF, its silence flag clear',
    packet: [
      toc(TRANSFORM_20, 0),
      0xFE,
      0xFF,
    ],
    voice: true,
  },
  {
    frames: [
      [0xFF, 0xFE, 0x12, 0x34],
    ],
    name: 'a frame of the transform layer alone of four octets opening 0xFF 0xFE, its silence flag set',
    packet: [
      toc(TRANSFORM_20, 0),
      0xFF,
      0xFE,
      0x12,
      0x34,
    ],
    voice: false,
  },
  {
    frames: [
      [0xFF],
    ],
    name: 'a frame of the transform layer alone of the one octet 0xFF',
    packet: [
      toc(TRANSFORM_20, 0),
      0xFF,
    ],
    voice: false,
  },
  {
    frames: [
      [0x00],
    ],
    name: 'a frame of the transform layer alone of the one octet 0x00',
    packet: [
      toc(TRANSFORM_20, 0),
      0x00,
    ],
    voice: false,
  },
  {
    frames: [
      [0xFF, 0xFE],
    ],
    name: 'the silence libopus encodes at fullband, 0xF8 0xFF 0xFE',
    packet: [
      0xF8,
      0xFF,
      0xFE,
    ],
    voice: false,
  },
  {
    frames: [
      [0xFF, 0xFE],
    ],
    name: 'the silence libopus encodes at super-wideband, 0xD8 0xFF 0xFE',
    packet: [
      0xD8,
      0xFF,
      0xFE,
    ],
    voice: false,
  },
  {
    frames: [[]],
    name: 'an empty frame of no speech layer',
    packet: [
      toc(TRANSFORM_20, 0),
    ],
    voice: false,
  },
  {
    frames: [[]],
    name: 'an empty frame of the speech layer',
    packet: [
      toc(SPEECH_20, 0),
    ],
    voice: false,
  },
  {
    frames: [
      [0x00, 0x01],
      [0x80, 0x02],
    ],
    name: 'code 1, two frames of one length, the second saying voice',
    packet: [
      toc(SPEECH_20, 1),
      0x00,
      0x01,
      0x80,
      0x02,
    ],
    voice: true,
  },
  {
    frames: [],
    name: 'code 1 over an odd number of octets',
    packet: [
      toc(SPEECH_20, 1),
      0x80,
      0x01,
      0x02,
    ],
    voice: false,
  },
  {
    frames: [
      [0x00],
      [0x80, 0x05],
    ],
    name: 'code 2, a first frame of one octet',
    packet: [
      toc(SPEECH_20, 2),
      1,
      0x00,
      0x80,
      0x05,
    ],
    voice: true,
  },
  {
    frames: [[], []],
    name: 'code 2, two empty frames',
    packet: [
      toc(SPEECH_20, 2),
      0,
    ],
    voice: false,
  },
  {
    frames: [],
    name: 'code 2 whose first frame runs past the packet',
    packet: [
      toc(SPEECH_20, 2),
      5,
      0x80,
    ],
    voice: false,
  },
  {
    frames: [],
    name: 'code 2 whose length runs past the packet',
    packet: [
      toc(SPEECH_20, 2),
      252,
    ],
    voice: false,
  },
  {
    frames: [
      [0x00, 0x01],
      [0x00, 0x02],
      [0x80, 0x03],
    ],
    name: 'code 3, three frames of one length',
    packet: [
      toc(SPEECH_20, 3),
      0x03,
      0x00,
      0x01,
      0x00,
      0x02,
      0x80,
      0x03,
    ],
    voice: true,
  },
  {
    frames: [
      [0x00],
      [0x80, 0x01],
    ],
    name: 'code 3, frames of their own lengths and padding',
    packet: [
      toc(SPEECH_20, 3),
      0xC2,
      2,
      1,
      0x00,
      0x80,
      0x01,
      0,
      0,
    ],
    voice: true,
  },
  {
    frames: [PADDED_FRAME],
    name: 'code 3, padding of 255 and a further octet',
    packet: [
      toc(SPEECH_20, 3),
      0x41,
      255,
      0,
      ...PADDED_FRAME,
      ...Array.from<number>({ length: 254 }).fill(0),
    ],
    voice: true,
  },
  {
    frames: [],
    name: 'code 3 with no frames',
    packet: [
      toc(SPEECH_20, 3),
      0x00,
      0x80,
    ],
    voice: false,
  },
  {
    frames: [],
    name: 'code 3 whose frame lengths run past the packet',
    packet: [
      toc(SPEECH_20, 3),
      0x82,
      10,
      0x80,
    ],
    voice: false,
  },
  {
    frames: [],
    name: 'code 3 whose padding runs past the packet',
    packet: [
      toc(SPEECH_20, 3),
      0x41,
      9,
      0x80,
    ],
    voice: false,
  },
  {
    frames: [],
    name: 'code 3 whose frames do not divide its octets',
    packet: [
      toc(SPEECH_20, 3),
      0x02,
      0x80,
      0x01,
      0x02,
    ],
    voice: false,
  },
  {
    frames: [],
    name: 'code 3 with no frame count octet',
    packet: [
      toc(SPEECH_20, 3),
    ],
    voice: false,
  },
  {
    frames: [],
    name: 'an empty packet',
    packet: [],
    voice: false,
  },
]

describe('readOpusVoice', () => {
  it('reads every frame count code, padding and frame lengths of one octet and two, and says voice by the flags of each configuration\'s speech layer', () => {
    for (const { frames, name, packet, voice } of CASES) {
      const read = readOpusVoice(Buffer.from(packet))

      assert.deepEqual({
        frames: read.frames.map(frame => [...frame]),
        name,
      }, { frames, name })
      assert.deepEqual({ name, voice: read.voice }, { name, voice })
    }
  })

  it('reads every frame of two octets of the transform layer alone as voice but the two whose silence flag is set', () => {
    const silent: string[] = []

    for (let octets = 0; octets <= 0xFFFF; octets++) {
      const packet = Buffer.from([
        toc(TRANSFORM_20, 0),
        octets >> 8,
        octets & 0xFF,
      ])

      if (!readOpusVoice(packet).voice) {
        silent.push(packet.toString('hex', 1))
      }
    }

    assert.deepEqual(silent, ['fffe', 'ffff'])
  })

  it('reads a first frame whose length takes two octets', () => {
    const first = Buffer.alloc(260, 0x00)
    const read = readOpusVoice(Buffer.concat([
      Buffer.from([
        toc(SPEECH_20, 2),
        252,
        2,
      ]),
      first,
      Buffer.from([0x80, 0x09]),
    ]))

    assert.deepEqual(read.frames.map(frame => frame.length), [260, 2])
    assert.equal(read.frames[1][0], 0x80)
    assert.equal(read.voice, true)
  })

  it('reads a packet\'s duration as its frame count times its configuration\'s frame time, for every configuration and frame count code, and none for no '
    + 'frames', () => {
    // The frame time of each configuration in milliseconds, a row of RFC 6716 3.1's table a line, in configuration order.
    const frameTimes = [
      [10, 20, 40, 60],
      [10, 20, 40, 60],
      [10, 20, 40, 60],
      [10, 20],
      [10, 20],
      [2.5, 5, 10, 20],
      [2.5, 5, 10, 20],
      [2.5, 5, 10, 20],
      [2.5, 5, 10, 20],
    ].flat()
    // The octets after a table-of-contents octet of each frame count code, with the frames they pack: one, two of one length, two of their own lengths,
    // and three of one length behind a frame count octet.
    const packings: { readonly after: number[], readonly code: number, readonly frames: number }[] = [
      {
        after: [0x00],
        code: 0,
        frames: 1,
      },
      {
        after: [0x00, 0x00],
        code: 1,
        frames: 2,
      },
      {
        after: [1, 0x00, 0x00],
        code: 2,
        frames: 2,
      },
      {
        after: [0x03, 0x00, 0x00, 0x00],
        code: 3,
        frames: 3,
      },
    ]

    assert.equal(frameTimes.length, 32)

    for (const [config, time] of frameTimes.entries()) {
      for (const { after, code, frames } of packings) {
        const packet = Buffer.from([
          toc(config, code),
          ...after,
        ])

        assert.equal(readOpusVoice(packet).duration, frames * time * 48, `configuration ${config}, code ${code}`)
      }
    }

    // An empty packet, a packet of frame count code 3 with no frames, and one whose packing breaks its own rule.
    const unread = [
      [],
      [
        toc(SPEECH_20, 3),
        0x00,
      ],
      [
        toc(SPEECH_20, 1),
        0x80,
        0x01,
        0x02,
      ],
    ]

    for (const packet of unread) {
      assert.equal(readOpusVoice(Buffer.from(packet)).duration, 0)
    }
  })

  it('answers each frame as a view of the packet\'s own octets', () => {
    const packet = Buffer.from([
      toc(SPEECH_20, 1),
      0x80,
      0x01,
      0x00,
      0x02,
    ])
    const [first] = readOpusVoice(packet).frames

    packet[1] = 0x00

    assert.equal(first[0], 0x00)
  })
})
