/* Stands in for the rules of an RTP packet's header in the specs the table of replacements names it for. The draw of a stream's first sequence number is
 * recorded, which lets a row set the number every stream's packets start from. Every other export is the module's own.
 */
import * as packetRules from '../../lib/camera/rtp/packetRules.js'
import { recordedDraw } from '../webRTCEngineFixtures.js'

export * from '../../lib/camera/rtp/packetRules.js'

export const { firstSequence } = recordedDraw(packetRules)
