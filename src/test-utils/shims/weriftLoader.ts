/* Stands in for the WebRTC engine's loader of werift in the specs the table of replacements names it for. The engine reaches werift through that one loader, which
 * is why every connection a row makes, the engine's and a far end's alike, has its transports on the loopback interface. A row scripts the load through the mock
 * that answers it. Every other export is the module's own.
 */
import type { LoopbackConnections } from '../webRTCEngineFixtures.js'

import { loopbackLoader } from '../webRTCEngineFixtures.js'

export * from '../../lib/camera/webrtc/werift.js'

/**
 * Every connection the loader's class makes in this test file's process, and the configuration each was handed.
 */
export const connections: LoopbackConnections = { configs: [], peers: [] }

export const { loadWerift } = loopbackLoader(connections)
