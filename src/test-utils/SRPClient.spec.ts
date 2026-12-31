import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { describe, it } from 'node:test'

import { SRPClient } from './SRPClient.js'
import { R15, RECORDED_ANSWERS, RECORDED_INPUTS } from './srpVectors.js'

describe('SRPClient', () => {
  it('gives the public key A of the HAP specification from its a, and its K after its B', () => {
    const client = new SRPClient(R15.s, R15.I, R15.p, R15.a)

    assert.deepEqual(client.computeA(), R15.A)

    client.setB(R15.B)

    assert.deepEqual(client.computeK(), R15.K)
  })

  it('gives the recorded K and M1 after the recorded B, accepts the recorded M2 and refuses one that differs, whatever its length', () => {
    const { clientSecret, code, identity, salt } = RECORDED_INPUTS
    const { B, client: { K, M1, M2 } } = RECORDED_ANSWERS
    const client = new SRPClient(salt, identity, code, clientSecret)

    client.setB(B)

    assert.deepEqual(client.computeK(), K)
    assert.deepEqual(client.computeM1(), M1)
    assert.doesNotThrow(() => client.checkM2(M2))

    const flipped = Buffer.from(M2)

    flipped[0] ^= 1

    assert.throws(() => client.checkM2(flipped), (error: Error) => error.message.includes('The server proof does not match.'))
    assert.throws(() => client.checkM2(M2.subarray(0, 63)), (error: Error) => error.message.includes('The server proof does not match.'))
  })
})
