import type { Mock } from 'node:test'

import type { HAPConnection } from '../../util/eventedhttp.js'
import type { DebugWriter } from '../diagnostics/CameraReporter.js'

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { beforeEach, describe, it, mock } from 'node:test'

import { callArguments } from '../../../test-utils/callArguments.js'
import { buildEmitterConnection } from '../../../test-utils/connectionFixtures.js'
import { hubWrite, unreadableWriteSentence } from '../../../test-utils/hubWrite.js'
import { deferred } from '../../../test-utils/settle.js'
import { Accessory } from '../../Accessory.js'
import { Characteristic, Formats, Perms } from '../../Characteristic.js'
import { HAPStatus } from '../../HAPServer.js'
import { Service } from '../../Service.js'
import { CommandQueue } from '../../util/commandQueue.js'
import * as uuid from '../../util/uuid.js'
import { wireControlPoint } from './controlPoint.js'

// A decoded request and the response the handler answers it with, the status the helper logs.
interface Response {
  readonly request: string
  readonly status: number
}

// The written value this decoder refuses, which lets a row drive the refusal.
const MALFORMED = 'AA=='

function decode(value: string): string {
  if (value === MALFORMED) {
    throw new Error('The request is malformed.')
  }

  return Buffer.from(value, 'base64').toString('utf8')
}

function encode(response: Response): string {
  return Buffer.from(`${response.request}:${response.status}`).toString('base64')
}

function write(request: string): string {
  return Buffer.from(request).toString('base64')
}

describe('wireControlPoint', () => {
  let characteristic: Characteristic
  let connection: HAPConnection
  let decoder: Mock<typeof decode>
  let handler: Mock<(request: string, connection: HAPConnection) => Promise<Response>>

  beforeEach(() => {
    // A transient control point with Write Response, as the definitions declare each one the helper wires.
    characteristic = new Characteristic('Control Point', uuid.generate('wireControlPoint'), {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
      transient: true,
    })
    connection = buildEmitterConnection()
    decoder = mock.fn(decode)
    handler = mock.fn(async (request: string) => ({ request, status: 0 }))
    wireControlPoint(characteristic, new CommandQueue(), mock.fn<DebugWriter>(), decoder, handler, encode)
  })

  it('refuses a write without a connection as an invalid value, calling neither the decoder nor the handler', async () => {
    await assert.rejects(characteristic.handleSetRequest(write('end')), (reason: unknown) => reason === HAPStatus.INVALID_VALUE_IN_REQUEST)
    assert.equal(decoder.mock.callCount(), 0)
    assert.equal(handler.mock.callCount(), 0)
  })

  it('refuses a write the decoder refuses as an invalid value, calling no handler', async () => {
    await assert.rejects(characteristic.handleSetRequest(MALFORMED, connection), (reason: unknown) => reason === HAPStatus.INVALID_VALUE_IN_REQUEST)
    assert.deepEqual(callArguments(decoder), [
      [MALFORMED],
    ])
    assert.equal(handler.mock.callCount(), 0)
  })

  it('refuses a write the decoder refuses, written as a hub does to a control point on an accessory, as an invalid value with one warning of the '
    + 'library\'s', async () => {
    const accessory = new Accessory('Camera', uuid.generate('wireControlPoint accessory'))
    const warn = mock.method(console, 'warn', () => undefined)

    accessory.addService(new Service('Control', uuid.generate('wireControlPoint service'))).addCharacteristic(characteristic)

    try {
      assert.equal(await hubWrite(accessory, characteristic, MALFORMED), HAPStatus.INVALID_VALUE_IN_REQUEST)
      assert.deepEqual([
        handler.mock.callCount(),
        callArguments(warn),
      ], [
        0,
        [
          [
            unreadableWriteSentence('Camera', 'Control Point'),
          ],
        ],
      ])
    } finally {
      warn.mock.restore()
    }
  })

  it('answers a decoded write with the encoded response as its write response and on its writer\'s next plain read', async () => {
    const answer = encode({ request: 'end', status: 0 })

    assert.equal(await characteristic.handleSetRequest(write('end'), connection), answer)
    assert.deepEqual(callArguments(handler).map(([request, writer, ...rest]) => [request, writer === connection, ...rest]), [
      ['end', true],
    ])
    assert.equal(await characteristic.handleGetRequest(connection), answer)
  })

  it('runs two writes one at a time, in the order they arrive', async () => {
    const order: string[] = []
    const firstStarted = deferred()
    const gate = deferred()
    handler.mock.mockImplementation(async (request: string) => {
      order.push(`${request}-start`)

      if (request === 'first') {
        firstStarted.resolve()
        await gate.promise
      }

      order.push(`${request}-end`)

      return { request, status: 0 }
    })

    const first = characteristic.handleSetRequest(write('first'), connection)
    const second = characteristic.handleSetRequest(write('second'), connection)
    await firstStarted.promise

    assert.deepEqual(order, ['first-start'])

    gate.resolve()
    await Promise.all([first, second])

    assert.deepEqual(order, [
      'first-start',
      'first-end',
      'second-start',
      'second-end',
    ])
  })

  it('answers a response its encoder refuses with the refusal\'s response inside the same command, and rejects it without a refusal', async () => {
    const order: string[] = []
    const failure = new RangeError('The response cannot be encoded.')
    let thrown = false
    const refusalStarted = deferred()
    const refusalGate = deferred()
    const secondGate = deferred()

    // The encoder throws for the first response it meets and encodes every later one.
    const refusingEncode = (response: Response): string => {
      if (!thrown) {
        thrown = true
        throw failure
      }

      return encode(response)
    }
    const refusal = mock.fn(async (response: Response): Promise<Response> => {
      order.push('refusal-start')
      refusalStarted.resolve()
      await refusalGate.promise
      order.push('refusal-end')

      return { request: response.request, status: 2 }
    })
    handler.mock.mockImplementation(async (request: string) => {
      order.push(`${request}-start`)

      if (request === 'second') {
        await secondGate.promise
      }

      return { request, status: 0 }
    })

    const refusing = new Characteristic('Refusing Control Point', uuid.generate('wireControlPoint refusal'), {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
      transient: true,
    })
    wireControlPoint(refusing, new CommandQueue(), mock.fn<DebugWriter>(), decoder, handler, refusingEncode, refusal)

    const first = refusing.handleSetRequest(write('first'), connection)
    const second = refusing.handleSetRequest(write('second'), connection)

    // The first write settles only after its refusal, and a write that settles before the refusal starts fails the row here rather than at its timeout.
    await Promise.race([refusalStarted.promise, first])

    assert.deepEqual(order, [
      'first-start',
      'refusal-start',
    ])

    refusalGate.resolve()

    assert.equal(await first, encode({ request: 'first', status: 2 }))
    assert.equal(await refusing.handleGetRequest(connection), encode({ request: 'first', status: 2 }))
    assert.deepEqual(callArguments(refusal), [
      [
        { request: 'first', status: 0 },
        failure,
      ],
    ])

    secondGate.resolve()

    assert.equal(await second, encode({ request: 'second', status: 0 }))
    assert.deepEqual(order, [
      'first-start',
      'refusal-start',
      'refusal-end',
      'second-start',
    ])

    // The same write through a helper wired without a refusal rejects, as a handler's throw does.
    const plain = new Characteristic('Plain Control Point', uuid.generate('wireControlPoint plain'), {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
      transient: true,
    })
    wireControlPoint(plain, new CommandQueue(), mock.fn<DebugWriter>(), decoder, handler, () => {
      throw failure
    })

    await assert.rejects(plain.handleSetRequest(write('first'), connection), (reason: unknown) => reason === HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  })
})
