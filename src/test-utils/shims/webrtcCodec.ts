/* Stands in for the WebRTC codec in the spec the table of replacements names it for. A row spies on the decoder of an Update Session write and reads the keys it
 * decoded. Every other export is the module's own.
 */
import type { WebRTCUpdateSessionRequest } from '../../lib/camera/capabilities/webrtc.js'

import { decodeWebRTCUpdateSessionRequest as decode } from '../../lib/camera/capabilities/webrtc.js'

export * from '../../lib/camera/capabilities/webrtc.js'

/**
 * What every importer's call of the decoder goes through. An object takes a spy, which a module's namespace does not, and `vi.restoreAllMocks` puts the module's own
 * decoder back.
 */
export const decoder = { decodeWebRTCUpdateSessionRequest: decode }

export function decodeWebRTCUpdateSessionRequest(value: string): WebRTCUpdateSessionRequest {
  return decoder.decodeWebRTCUpdateSessionRequest(value)
}
