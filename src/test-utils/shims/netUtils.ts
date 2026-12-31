/* Stands in for net-utils in the specs the table of replacements names it for. A row has the machine's loopback interface go undetected, which a machine that
 * runs the suite always has. Every other export is the module's own.
 */
import { getOSLoopbackAddressIfAvailable as detectedAddress } from '../../lib/util/net-utils.js'

export * from '../../lib/util/net-utils.js'

let isDetected = true

/**
 * Sets whether the machine's loopback interface is detected, which it is until a row says otherwise.
 * @param detected - Whether it is.
 */
export function detectLoopback(detected: boolean): void {
  isDetected = detected
}

export function getOSLoopbackAddressIfAvailable(): string | undefined {
  return isDetected
    ? detectedAddress()
    : undefined
}
