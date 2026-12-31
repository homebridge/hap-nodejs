import type { Socket } from 'node:dgram'
import type { Mock } from 'node:test'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import dgram from 'node:dgram'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../test-utils/callArguments.js'
import RTPProxy from './RTPProxy.js'

describe('RTPProxy', () => {
  let proxy: RTPProxy | undefined

  afterEach(() => {
    proxy?.destroy()
    proxy = undefined
  })

  it('should close its sockets when it was destroyed while they were being bound', async () => {
    proxy = new RTPProxy({
      outgoingAddress: '127.0.0.1',
      outgoingPort: 5000,
      outgoingSSRC: 1,
      disabled: false,
    })
    const setup = proxy.setup()
    proxy.destroy() // e.g. the stream session ended in the meantime
    await setup

    for (const socket of [proxy.incomingRTPSocket, proxy.incomingRTCPSocket, proxy.outgoingSocket]) {
      assert.throws(() => socket.address()) // a closed socket has no address
    }
    assert.doesNotThrow(() => proxy!.destroy())
  })

  describe('binds which always fail', () => {
    const bindError = new Error('bind EACCES 0.0.0.0')
    let sockets: FailingSocket[]
    let gaveUp: Promise<string>
    let stopTest: (reason: string) => void

    // a socket which can never be bound, like when the system forbids it
    class FailingSocket extends EventEmitter {
      port?: number
      close = mock.fn()

      bind(port: number): void {
        this.port = port
        if (sockets.length > 200000) {
          stopTest('still trying after 200000 sockets') // the test must end, also when the binds are tried for ever
          return
        }
        queueMicrotask(() => this.emit('error', bindError))
      }
    }

    beforeEach(() => {
      sockets = []
      gaveUp = new Promise(resolve => stopTest = resolve)
      mock.method(dgram, 'createSocket', () => {
        const socket = new FailingSocket()
        sockets.push(socket)
        return socket as unknown as Socket
      })
    })

    afterEach(() => {
      mock.reset()
    })

    function failingProxy(): RTPProxy {
      return new RTPProxy({
        outgoingAddress: '127.0.0.1',
        outgoingPort: 5000,
        outgoingSSRC: 1,
        disabled: false,
      })
    }

    function outcome(promise: Promise<unknown>): Promise<unknown> {
      return Promise.race([
        promise.then(() => 'resolved', error => error),
        gaveUp,
      ])
    }

    it('should reject the single socket once every port was tried', async () => {
      const result = await outcome(failingProxy().createSocket('udp4'))

      assert.ok(result instanceof Error)
      assert.ok((result as Error).message.includes(bindError.message))
      assert.equal(sockets.length, 65535 - 10000 + 1)
      assert.equal(new Set(sockets.map(socket => socket.port)).size, sockets.length) // no port was tried twice
      assert.equal(sockets.every(socket => socket.close.mock.callCount() === 1), true)
    })

    it('should reject the socket pair once every pair of ports was tried', async () => {
      const result = await outcome(failingProxy().createSocketPair('udp4'))

      assert.ok(result instanceof Error)
      assert.ok((result as Error).message.includes(bindError.message))
      assert.equal(sockets.length, 2 * (65535 - 10000))
      assert.equal(sockets.reduce((lowest, socket) => Math.min(lowest, socket.port!), Infinity), 10000)
      assert.equal(sockets.reduce((highest, socket) => Math.max(highest, socket.port!), -Infinity), 65535)
      assert.equal(sockets.every(socket => socket.close.mock.callCount() === 1), true)
    })

    it('should reject the setup', async () => {
      const result = await outcome(failingProxy().setup())

      assert.ok(result instanceof Error)
      assert.ok((result as Error).message.includes(bindError.message))
    })
  })

  describe('packets', () => {
    function boundProxy(): { proxy: RTPProxy, send: Mock<(...args: any[]) => any> } {
      const instance = new RTPProxy({
        outgoingAddress: '127.0.0.1',
        outgoingPort: 5000,
        outgoingSSRC: 0x0A0B0C0D,
        disabled: false,
      })
      const send = mock.fn()
      instance.outgoingSocket = { send } as unknown as RTPProxy['outgoingSocket']
      return { proxy: instance, send }
    }

    it('should learn the SSRC of the server from the SSRC field of the first RTP packet', () => {
      const { proxy: instance, send } = boundProxy()
      const packet = Buffer.alloc(12)
      packet.writeUInt32BE(0x11111111, 4) // timestamp
      packet.writeUInt32BE(0x22222222, 8) // SSRC

      instance.rtpMessage(packet)

      assert.equal(instance.incomingSSRC, 0x22222222)
      assert.deepEqual(callArguments(send), [
        [packet, 5000, '127.0.0.1'],
      ])
      assert.equal(packet.readUInt32BE(8), 0x0A0B0C0D)
    })

    it('should pass RTCP from the controller on to the server', () => {
      const { proxy: instance, send } = boundProxy()
      instance.setServerAddress('10.0.0.1')
      instance.setServerRTCPPort(6001)
      instance.incomingSSRC = 0x22222222

      // a receiver report (201) with one report block for the outgoing SSRC
      const report = Buffer.alloc(32)
      report.writeUInt8(0x81, 0)
      report.writeUInt8(201, 1)
      report.writeUInt16BE(7, 2)
      report.writeUInt32BE(0x0A0B0C0D, 8)

      instance.rtcpReply(report)

      assert.equal(send.mock.callCount(), 1)
      assert.deepEqual(send.mock.calls[0].arguments.slice(1), [6001, '10.0.0.1'])
      assert.equal((send.mock.calls[0].arguments[0] as Buffer).readUInt32BE(8), 0x22222222)
    })
  })

  it('should keep its bound sockets open when they report runtime errors', async () => {
    proxy = new RTPProxy({
      outgoingAddress: '127.0.0.1',
      outgoingPort: 5000,
      outgoingSSRC: 1,
      disabled: false,
    })
    await proxy.setup()

    const sockets = [proxy.incomingRTPSocket, proxy.incomingRTCPSocket, proxy.outgoingSocket]
    for (const socket of sockets) {
      // e.g. a send to a controller which left the network. The second error would have no listener left.
      assert.doesNotThrow(() => socket.emit('error', new Error('EHOSTUNREACH')))
      assert.doesNotThrow(() => socket.emit('error', new Error('EHOSTUNREACH')))
      assert.doesNotThrow(() => socket.address()) // throws if the socket was closed
    }

    assert.equal(proxy.incomingRTPSocket, sockets[0])
    assert.equal(proxy.incomingRTCPSocket, sockets[1])
    assert.equal(proxy.outgoingSocket, sockets[2])
  })
})
