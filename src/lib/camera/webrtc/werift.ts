import type * as werift from 'werift'

import { debugNameEnabled, debugNameListed } from '../../util/debug.js'

/* The one place the library loads werift, the WebRTC stack its engine is built on. The load is lazy, since only a camera that serves WebRTC needs it, and
 * made once for the process: every caller shares one promise of the module's named exports, and every other module takes werift's types by type alone.
 * The promise carries a handler from its making. A load that fails, a broken install or a throw as werift evaluates, logs once and is never an unhandled
 * rejection, while every caller that awaits it still rejects.
 */

// The library's debug name that turns werift's own output on. werift logs network addresses, the ICE passwords of both ends and the DTLS record layer's
// write keys and nonces, which is why its output is off unless this name is listed by itself in the debug setting, and a wider pattern that covers the name, `*` or
// `HAP-NodeJS:*` among them, leaves it off.
const WERIFT_DEBUG_NAME = 'HAP-NodeJS:Camera:WebRTC:werift'

/**
 * The werift exports the engine builds on.
 */
export type Werift = Pick<typeof werift, 'RTCPeerConnection' | 'RTCRtpCodecParameters' | 'RtpHeader' | 'RtpPacket' | 'useSdesMid' | 'useSdesRTPStreamId'>

let loading: Promise<Werift> | undefined

/* Imports werift and sets its own output as it resolves. werift keeps its log state in one global: the switch is process-wide and reaches any werift
 * copy in the process, another plugin's among them. Its output carries network addresses, the ICE passwords of both ends and the DTLS record layer's write
 * keys and nonces, which is why only the library's werift debug name listed by itself turns every werift namespace on: the name must be an entry of the debug
 * setting as written, and must read enabled. A skip of it still turns the output off. A wider pattern that covers the name leaves every werift namespace
 * off, as a setting without the name does. werift reads the setting too and turns its own output on for `*`, which is why every other setting turns it off.
 */
async function importWerift(): Promise<Werift> {
  const { debug, RTCPeerConnection, RTCRtpCodecParameters, RtpHeader, RtpPacket, useSdesMid, useSdesRTPStreamId } = await import('werift')

  if (debugNameListed(WERIFT_DEBUG_NAME) && debugNameEnabled(WERIFT_DEBUG_NAME)) {
    debug.enable('werift*')
  } else {
    debug.disable()
  }

  return {
    RTCPeerConnection,
    RTCRtpCodecParameters,
    RtpHeader,
    RtpPacket,
    useSdesMid,
    useSdesRTPStreamId,
  }
}

/**
 * Loads werift once for the process, the first call starting the load and every call answering the same promise. The function is not async: it hands
 * out that promise itself, whose handler is in place, and a caller that starts the load without awaiting it leaves no rejection unhandled.
 * @returns The promise of werift's exports, which rejects for every caller when the load fails.
 */
export function loadWerift(): Promise<Werift> {
  if (!loading) {
    loading = importWerift()
    loading.catch((error: unknown) => console.error('The WebRTC engine could not load werift, and every WebRTC offer fails.', error))
  }

  return loading
}
