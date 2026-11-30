// The HAP connection fixtures every spec shares, in a module of their own. A domain spec takes its connection from here and from no camera fixture.
import type { HAPConnection } from '../lib/util/eventedhttp.js'

import { EventEmitter } from 'node:events'

import { HAPConnectionEvent } from '../lib/util/eventedhttp.js'

// A HAP connection's events and addresses on a plain emitter. Like a real connection whose socket closes, it reads as neither alive nor authenticated from
// the moment it emits its close, and a spec can close it while one of its writes waits. An unpaired one, which a server in insecure mode lets through, reads
// as alive and never as authenticated. Its local address answers loopback in either family, and its server reports the family it was built with, as a HAP
// server listening on that family's wildcard does.
class EmitterConnection extends EventEmitter {
  readonly localAddress = '127.0.0.1'
  readonly remoteAddress = '192.168.1.2'
  readonly server: { address: () => { family: 'IPv4' | 'IPv6' } }
  private readonly paired: boolean
  private closed = false

  constructor(family: 'IPv4' | 'IPv6', paired: boolean) {
    super()
    this.paired = paired
    this.server = {
      address: () => ({ family }),
    }
  }

  isAlive(): boolean {
    return !this.closed
  }

  isAuthenticated(): boolean {
    return this.paired && !this.closed
  }

  getLocalAddress(version: 'ipv4' | 'ipv6'): string {
    return version === 'ipv4'
      ? '127.0.0.1'
      : '::1'
  }

  override emit(event: string | symbol, ...args: unknown[]): boolean {
    if (event === HAPConnectionEvent.CLOSED) {
      this.closed = true
    }

    return super.emit(event, ...args)
  }
}

// A connection of the family given, paired unless a row asks for one a server in insecure mode lets through.
export function buildEmitterConnection(family: 'IPv4' | 'IPv6' = 'IPv6', { paired = true }: { paired?: boolean } = {}): HAPConnection {
  return new EmitterConnection(family, paired) as unknown as HAPConnection
}
