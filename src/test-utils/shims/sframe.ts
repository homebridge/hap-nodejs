/* Stands in for the sealing module in the specs the table of replacements names it for. Its derivation of a stream's keys is recorded, which lets a row read the SSRC
 * each stream was keyed by and the zeroing of every derived key's bytes. Every other export is the module's own.
 */
import { mock } from 'node:test'

import { deriveStreamKeys as derive } from '../../lib/camera/webrtc/sframe.js'

export * from '../../lib/camera/webrtc/sframe.js'

/**
 * The sealing module unrecorded, which seals what a row's own viewers send and leaves the record to the library's calls.
 */
export * as sealing from '../../lib/camera/webrtc/sframe.js'

export const deriveStreamKeys = mock.fn(derive)
