// The publish of an accessory a row then connects to, and the loopback address a server of the suite listens on, in a module of their own.
import type { Accessory, PublishInfo } from '../lib/Accessory.js'

import assert from 'node:assert/strict'
import os from 'node:os'
import { mock } from 'node:test'

import { AccessoryEventTypes } from '../lib/Accessory.js'
import { HAPServer } from '../lib/HAPServer.js'
import { awaitEventOnce } from '../lib/util/promise-utils.js'

// Whether the machine has the IPv6 loopback address. One without IPv6 refuses an IPv6 socket.
export function hasIPv6Loopback(): boolean {
  return Object.values(os.networkInterfaces()).some(addresses => addresses?.some(({ address }) => address === '::1'))
}

// The address the server listens on: 127.0.0.1, named as an IPv6 socket names it wherever the machine has IPv6. The library then reads a row's connection as it
// reads one of a server that listens on every address. The server is of the IPv6 family, by which the library sizes a connection's packets, and the connection's
// local address is an IPv4 one mapped into IPv6, from which the library tells its network interface.
const LOOPBACK = hasIPv6Loopback()
  ? '::ffff:127.0.0.1'
  : '127.0.0.1'

/* Publishes an accessory whose server listens on the loopback address alone, and answers its port, which a row connects to at 127.0.0.1. An accessory listens on
 * every address, whatever `bind` its row gives it, and the system can hand such a listen a port another program holds on 127.0.0.1 alone. The row's client then
 * reaches that program. The system hands a listen on the loopback address no port held there.
 *
 * The stand-in over the server's listen serves this one publish and comes off with it, which is why a row publishes one accessory at a time. Of two at once, the
 * second would wrap the first, and a restore of them in the order they were made would leave the first in place for the rest of the file.
 */
export async function publishOnLoopback(accessory: Accessory, info: PublishInfo, allowInsecureRequest?: boolean): Promise<number> {
  const listening: Promise<[port: number, hostname: string]> = awaitEventOnce(accessory, AccessoryEventTypes.LISTENING)
  const { listen } = HAPServer.prototype
  const standIn = mock.method(HAPServer.prototype, 'listen', function (this: HAPServer, port?: number): void {
    listen.call(this, port, LOOPBACK)
  })

  try {
    await accessory.publish(info, allowInsecureRequest)
  } finally {
    standIn.mock.restore()
  }

  const [port, hostname] = await listening

  assert.equal(hostname, LOOPBACK)

  return port
}
