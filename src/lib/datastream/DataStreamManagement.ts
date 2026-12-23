import type { CharacteristicValue } from '../../types.js'
import type { CharacteristicSetCallback } from '../Characteristic.js'
import type { DataStreamTransportManagement } from '../definitions/index.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type {
  DataStreamConnection,
  DataStreamServerEvent,
  GlobalEventHandler,
  GlobalRequestHandler,
  Protocols,
  Topics,
} from './DataStreamServer.js'

import { Buffer } from 'node:buffer'

import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { HAPStatus } from '../HAPServer.js'
import { Service } from '../Service.js'
import { debugLines } from '../util/debug.js'
import { DisposableStack } from '../util/disposableStack.js'
import { errorMessage } from '../util/errors.js'
import { onCharacteristic } from '../util/onCharacteristic.js'
import * as tlv from '../util/tlv.js'
import { UnreadableWriteError } from '../util/unreadableWriteError.js'
import { DataStreamServer } from './DataStreamServer.js'

const debug = debugLines('HAP-NodeJS:DataStream:Management')

enum TransferTransportConfigurationTypes {
  TRANSFER_TRANSPORT_CONFIGURATION = 1,
}

enum TransportTypeTypes {
  TRANSPORT_TYPE = 1,
}

enum SetupDataStreamSessionTypes {
  SESSION_COMMAND_TYPE = 1,
  TRANSPORT_TYPE = 2,
  CONTROLLER_KEY_SALT = 3,
}

enum SetupDataStreamWriteResponseTypes {
  STATUS = 1,
  TRANSPORT_TYPE_SESSION_PARAMETERS = 2,
  ACCESSORY_KEY_SALT = 3,
}

enum TransportSessionConfiguration {
  TCP_LISTENING_PORT = 1,
}

enum TransportType {
  HOMEKIT_DATA_STREAM = 0,
}

enum SessionCommandType {
  START_SESSION = 0,
}

/**
 * @group HomeKit Data Streams (HDS)
 */
export enum DataStreamStatus {
  SUCCESS = 0,
  GENERIC_ERROR = 1,
  BUSY = 2, // maximum numbers of sessions
}

/**
 * @group HomeKit Data Streams (HDS)
 */
export class DataStreamManagement {
  // one server per accessory is probably the best practice
  private readonly dataStreamServer: DataStreamServer = new DataStreamServer() // TODO how to handle Remote+future HKSV controller at the same time?

  private readonly dataStreamTransportManagementService: DataStreamTransportManagement

  private readonly supportedDataStreamTransportConfiguration: string

  // What destroy releases: the data stream server, adopted last so it is destroyed first and refuses every write still waiting for its port, then its
  // Setup Data Stream Transport write listener and every answer the characteristic holds for its writers.
  private readonly stack = new DisposableStack()

  constructor(service?: DataStreamTransportManagement) {
    const supportedConfiguration: TransportType[] = [TransportType.HOMEKIT_DATA_STREAM]
    this.supportedDataStreamTransportConfiguration = this.buildSupportedDataStreamTransportConfigurationTLV(supportedConfiguration)

    this.dataStreamTransportManagementService = service || this.constructService()
    this.setupServiceHandlers()
    this.stack.adopt(this.dataStreamServer, server => server.destroy())
  }

  public destroy(): void {
    this.stack.dispose()
  }

  /**
   * @returns the DataStreamTransportManagement service
   */
  getService(): DataStreamTransportManagement {
    return this.dataStreamTransportManagementService
  }

  /**
   * Registers a new event handler to handle incoming event messages.
   * The handler is only called for a connection if for the given protocol no ProtocolHandler
   * was registered on the connection level.
   *
   * @param protocol - name of the protocol to register the handler for
   * @param event - name of the event (also referred to as topic. See {@link Topics} for some known ones)
   * @param handler - function to be called for every occurring event
   */
  onEventMessage(protocol: string | Protocols, event: string | Topics, handler: GlobalEventHandler): this {
    this.dataStreamServer.onEventMessage(protocol, event, handler)
    return this
  }

  /**
   * Removes a registered event handler.
   *
   * @param protocol - name of the protocol to unregister the handler for
   * @param event - name of the event (also referred to as topic. See {@link Topics} for some known ones)
   * @param handler - registered event handler
   */
  removeEventHandler(protocol: string | Protocols, event: string | Topics, handler: GlobalEventHandler): this {
    this.dataStreamServer.removeEventHandler(protocol, event, handler)
    return this
  }

  /**
   * Registers a new request handler to handle incoming request messages.
   * The handler is only called for a connection if for the given protocol no ProtocolHandler
   * was registered on the connection level.
   *
   * @param protocol - name of the protocol to register the handler for
   * @param request - name of the request (also referred to as topic. See {@link Topics} for some known ones)
   * @param handler - function to be called for every occurring request
   */
  onRequestMessage(protocol: string | Protocols, request: string | Topics, handler: GlobalRequestHandler): this {
    this.dataStreamServer.onRequestMessage(protocol, request, handler)
    return this
  }

  /**
   * Removes a registered request handler.
   *
   * @param protocol - name of the protocol to unregister the handler for
   * @param request - name of the request (also referred to as topic. See {@link Topics} for some known ones)
   * @param handler - registered request handler
   */
  removeRequestHandler(protocol: string | Protocols, request: string | Topics, handler: GlobalRequestHandler): this {
    this.dataStreamServer.removeRequestHandler(protocol, request, handler)
    return this
  }

  /**
   * Forwards any event listener for a DataStreamServer event to the DataStreamServer instance
   *
   * @param event - the event to register for
   * @param listener - the event handler
   */
  onServerEvent(event: DataStreamServerEvent, listener: (connection: DataStreamConnection) => void): this {
    this.dataStreamServer.on(event, listener)
    return this
  }

  private handleSetupDataStreamTransportWrite(value: CharacteristicValue, callback: CharacteristicSetCallback, connection: HAPConnection) {
    if (typeof value !== 'string') {
      callback(HAPStatus.INVALID_VALUE_IN_REQUEST)
      return
    }

    /* A value HAP-NodeJS cannot read is answered as an invalid value with HAP-NodeJS's own kind of error, which the accessory warns of: one that is not
     * canonical base64, one whose TLV does not decode, one missing its Session Command Type, and a Start Session missing its Transport Type or its Controller
     * Key Salt or carrying a salt of another length than the 32 bytes the specification fixes, a missing entry and an empty one alike. A value HAP-NodeJS
     * reads and refuses for what it states, a command other than Start Session or a transport other than the data stream, is answered as an invalid value
     * with no warning. The transport and the salt are read for a Start Session alone, so a command HAP-NodeJS does not take is answered alike whatever else
     * it carries.
     */
    let objects: Record<number, Buffer>
    try {
      objects = tlv.decode(tlv.decodeCanonicalBase64(value))
    } catch (error) {
      debug('Received a setup write whose TLV does not decode: %s', errorMessage(error))
      callback(new UnreadableWriteError())
      return
    }

    const sessionCommandType = objects[SetupDataStreamSessionTypes.SESSION_COMMAND_TYPE]?.[0]
    const transportType = objects[SetupDataStreamSessionTypes.TRANSPORT_TYPE]?.[0]
    const controllerKeySalt = objects[SetupDataStreamSessionTypes.CONTROLLER_KEY_SALT]

    debug('Received setup write with command %s and transport type %s', SessionCommandType[sessionCommandType], TransportType[transportType])

    if (sessionCommandType === undefined
      || (sessionCommandType === SessionCommandType.START_SESSION && (transportType === undefined || controllerKeySalt?.length !== 32))) {
      debug('Received a setup write missing an entry its command reads, or with a salt of other than 32 bytes.')
      callback(new UnreadableWriteError())
      return
    }

    if (sessionCommandType === SessionCommandType.START_SESSION) {
      if (transportType !== TransportType.HOMEKIT_DATA_STREAM) {
        callback(HAPStatus.INVALID_VALUE_IN_REQUEST)
        return
      }

      this.dataStreamServer.prepareSession(connection, controllerKeySalt, (error, preparedSession) => {
        if (error || preparedSession?.port == null) {
          callback(error ?? new Error('PreparedSession was undefined!'))
          return
        }

        const listeningPort = tlv.encode(TransportSessionConfiguration.TCP_LISTENING_PORT, tlv.writeUInt16(preparedSession.port))

        const response = Buffer.concat([
          tlv.encode(SetupDataStreamWriteResponseTypes.STATUS, DataStreamStatus.SUCCESS),
          tlv.encode(SetupDataStreamWriteResponseTypes.TRANSPORT_TYPE_SESSION_PARAMETERS, listeningPort),
          tlv.encode(SetupDataStreamWriteResponseTypes.ACCESSORY_KEY_SALT, preparedSession.accessoryKeySalt),
        ])
        callback(null, response.toString('base64'))
      })
    } else {
      callback(HAPStatus.INVALID_VALUE_IN_REQUEST)
    }
  }

  private buildSupportedDataStreamTransportConfigurationTLV(supportedConfiguration: TransportType[]): string {
    const buffers: Buffer[] = []
    for (const type of supportedConfiguration) {
      const transportType = tlv.encode(TransportTypeTypes.TRANSPORT_TYPE, type)
      const transferTransportConfiguration = tlv.encode(TransferTransportConfigurationTypes.TRANSFER_TRANSPORT_CONFIGURATION, transportType)

      buffers.push(transferTransportConfiguration)
    }

    return Buffer.concat(buffers).toString('base64')
  }

  private constructService(): DataStreamTransportManagement {
    const dataStreamTransportManagement = new Service.DataStreamTransportManagement('', '')

    dataStreamTransportManagement.setCharacteristic(Characteristic.SupportedDataStreamTransportConfiguration, this.supportedDataStreamTransportConfiguration)
    dataStreamTransportManagement.setCharacteristic(Characteristic.Version, DataStreamServer.version)

    return dataStreamTransportManagement
  }

  private setupServiceHandlers() {
    const setupDataStreamTransport = this.dataStreamTransportManagementService.getCharacteristic(Characteristic.SetupDataStreamTransport)

    this.stack.defer(() => setupDataStreamTransport.releaseTransientAnswers())
    this.stack.use(onCharacteristic(setupDataStreamTransport, CharacteristicEventTypes.SET, (value, callback, _context, connection) => {
      if (!connection) {
        debug('Set event handler for SetupDataStreamTransport cannot be called from plugin! Connection undefined!')
        callback(HAPStatus.INVALID_VALUE_IN_REQUEST)
        return
      }
      this.handleSetupDataStreamTransportWrite(value, callback, connection)
    }))
  }
}
