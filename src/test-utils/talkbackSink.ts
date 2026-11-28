// The talkback sink every spec that hands a session's talkback to a plugin reads, in a module of its own. No spec imports another.
import type { Buffer } from 'node:buffer'
import type { Mock } from 'vitest'

import type { TalkbackSink, Talker } from '../lib/camera/StreamingOptions.js'

import { vi } from 'vitest'

export interface KeepingSink {
  sink: { write: Mock<TalkbackSink['write']> }
  packets: Buffer[]
  // The cleanup the start registers on its talker, a mock a row reads for the talker's release.
  release: Mock<() => void>
  // A talkbackStarted that registers the release on the talker it is handed and answers the sink.
  start: (talker: Talker) => TalkbackSink
}

// A talkback sink, write alone, that keeps each packet it is written as it was handed over, with no copy, which lets a row read the very buffers the session
// wrote. The sink comes with a start that registers a release of its own on its talker.
export function keepingSink(): KeepingSink {
  const packets: Buffer[] = []
  const release = vi.fn<() => void>()
  const sink = {
    write: vi.fn<TalkbackSink['write']>((packet) => {
      packets.push(packet)
    }),
  }

  return {
    sink,
    packets,
    release,
    start: (talker) => {
      talker.defer(release)

      return sink
    },
  }
}
