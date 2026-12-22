import { Buffer } from 'node:buffer'

import { encode } from '../../util/tlv.js'
import {
  decodeBase64Fields,
  decodeFields,
  encodeOptional,
  listField,
  optionalField,
  readBoolean,
  readEnum,
  readString,
  readUInt64,
  requiredField,
  writeBoolean,
  writeString,
  writeUInt8,
  writeUInt64,
} from './tlvFields.js'

const BufferUploadCommandRequestTypes = {
  SESSION_ID: 0x01,
  COMMAND: 0x02,
  START: 0x03,
  STOP: 0x04,
  STOP_ACTION: 0x05,
} as const

const BufferUploadCommandResponseTypes = {
  CLIP_ID: 0x01,
} as const

const BufferActivityCommandRequestTypes = {
  START: 0x01,
  DURATION: 0x02,
  ACTIVITY: 0x03,
} as const

const BufferEventCommandRequestTypes = {
  COMMAND: 0x01,
  SEQUENCE_NUMBER: 0x02,
  LIMIT: 0x03,
} as const

const BufferEventCommandResponseTypes = {
  EVENTS: 0x01,
} as const

const CameraBufferEventTypes = {
  SEQUENCE_NUMBER: 0x01,
  TYPE: 0x02,
  CMAF_SESSION_START: 0x03,
  CMAF_SESSION_STOP: 0x04,
  MOTION: 0x05,
  CMAF_ERROR: 0x06,
} as const

const CMAFSessionTypes = {
  CMAF_SESSION_ID: 0x01,
} as const

const MotionTypes = {
  ACTIVE: 0x01,
} as const

const CMAFErrorTypes = {
  CMAF_SESSION_ID: 0x01,
  CMAF_ERROR: 0x02,
} as const

const CameraRecordingPublishingPointTypes = {
  URL: 0x01,
  SERVER_CA_CERTIFICATES: 0x02,
} as const

const PublishingPointCertificateTypes = {
  CERTIFICATE: 0x01,
} as const

/**
 * The command a Buffer Upload Command write carries.
 */
export const BufferUploadCommandType = {
  START: 1,
  START_AND_STOP: 2,
  STOP: 3,
} as const

export type BufferUploadCommandType = (typeof BufferUploadCommandType)[keyof typeof BufferUploadCommandType]

const BUFFER_UPLOAD_COMMAND_TYPE_VALUES: ReadonlySet<number> = new Set<number>(Object.values(BufferUploadCommandType))

/**
 * What a stopped upload does with its clip.
 */
export const BufferUploadStopAction = {
  PAUSE: 1,
  FINALIZE: 2,
} as const

export type BufferUploadStopAction = (typeof BufferUploadStopAction)[keyof typeof BufferUploadStopAction]

const BUFFER_UPLOAD_STOP_ACTION_VALUES: ReadonlySet<number> = new Set<number>(Object.values(BufferUploadStopAction))

/**
 * The activity a Buffer Activity Command asks of the buffer.
 */
export const BufferActivity = {
  SHOULD_RECORD: 1,
  SHOULD_NOT_RECORD: 2,
} as const

export type BufferActivity = (typeof BufferActivity)[keyof typeof BufferActivity]

const BUFFER_ACTIVITY_VALUES: ReadonlySet<number> = new Set<number>(Object.values(BufferActivity))

/**
 * The command a Buffer Event Command write carries.
 */
export const BufferEventCommandType = {
  QUERY: 1,
  ACKNOWLEDGE: 2,
} as const

export type BufferEventCommandType = (typeof BufferEventCommandType)[keyof typeof BufferEventCommandType]

const BUFFER_EVENT_COMMAND_TYPE_VALUES: ReadonlySet<number> = new Set<number>(Object.values(BufferEventCommandType))

/**
 * The type of an event in the camera event queue.
 */
export const CameraBufferEventType = {
  CMAF_SESSION_START: 1,
  CMAF_SESSION_STOP: 2,
  MOTION: 3,
  CMAF_ERROR: 4,
} as const

export type CameraBufferEventType = (typeof CameraBufferEventType)[keyof typeof CameraBufferEventType]

const CAMERA_BUFFER_EVENT_TYPE_VALUES: ReadonlySet<number> = new Set<number>(Object.values(CameraBufferEventType))

/**
 * The error a CMAF error event reports.
 */
export const CMAFError = {
  NONE: 0,
  UNKNOWN: 1,
  CANNOT_FIND_HOST: 2,
  CERT_CONNECTION_FAILURE: 3,
  CANNOT_CERTIFY: 4,
  INVALID_STATE: 5,
  REQUIRES_RETRY: 6,
  NO_RESPONSE: 7,
  MAX_SESSION_TIME_EXCEEDED: 8,
  CANCELED: 9,
  MP4_ERROR: 10,
  CONNECTION_FAILED: 11,
  TIMEOUT: 12,
  OUT_OF_RESOURCES: 13,
  INVALID_DATA: 14,
  HTTP_BAD_REQUEST: 15,
  HTTP_INVALID_TOKEN: 16,
  HTTP_CAMERA_ZONE_DISABLED: 17,
  HTTP_MISMATCHED_TOKEN: 18,
  HTTP_NOT_FOUND: 19,
  HTTP_INIT_MISSING: 20,
  HTTP_UNSUPPORTED_MEDIA_TYPE: 21,
  HTTP_BLOCKED: 22,
  HTTP_CERTIFICATE_EXPIRED: 23,
  HTTP_INTERNAL_SERVER_ERROR: 24,
  HTTP_SERVICE_UNAVAILABLE: 25,
  HTTP_CAMERA_ZONE_DOES_NOT_EXIST: 26,
} as const

export type CMAFError = (typeof CMAFError)[keyof typeof CMAFError]

const CMAF_ERROR_VALUES: ReadonlySet<number> = new Set<number>(Object.values(CMAFError))

/**
 * A write to Buffer Upload Command, which asks for a recording from the buffer. The spec does not say which optional fields each command carries, which is why
 * the codec requires none of them.
 */
export interface BufferUploadCommandRequest {
  /**
   * The session's identifier. The spec's description calls it a UUID while its table types it uint64, and it is carried as the uint64 the table states.
   */
  sessionID: bigint
  /**
   * The command.
   */
  command: BufferUploadCommandType
  /**
   * The timestamp the uploaded clip begins at.
   */
  start?: bigint
  /**
   * The timestamp the uploaded clip stops at.
   */
  stop?: bigint
  /**
   * What the stopped upload does with its clip.
   */
  stopAction?: BufferUploadStopAction
}

/**
 * The write response of Buffer Upload Command.
 */
export interface BufferUploadCommandResponse {
  /**
   * The ID of the uploaded clip.
   */
  clipID: bigint
}

/**
 * A write to Buffer Activity Command, which asks the buffer to perform an activity.
 */
export interface BufferActivityCommandRequest {
  /**
   * The NTP timestamp the activity starts at.
   */
  start: bigint
  /**
   * The activity's duration, in milliseconds.
   */
  duration: bigint
  /**
   * The activity.
   */
  activity: BufferActivity
}

/**
 * A write to Buffer Event Command, which fetches or acknowledges events from the camera event queue.
 */
export interface BufferEventCommandRequest {
  /**
   * The command.
   */
  command: BufferEventCommandType
  /**
   * The sequence number the command names.
   */
  sequenceNumber: bigint
  /**
   * The command's limit.
   */
  limit?: bigint
}

/**
 * One event of the camera event queue, a union on its type.
 */
export type CameraBufferEvent = {
  /**
   * The event's sequence number.
   */
  sequenceNumber: bigint
  /**
   * The event's type.
   */
  type: typeof CameraBufferEventType.CMAF_SESSION_START | typeof CameraBufferEventType.CMAF_SESSION_STOP
  /**
   * The CMAF session that started or stopped.
   */
  cmafSessionID: bigint
} | {
  /**
   * The event's sequence number.
   */
  sequenceNumber: bigint
  /**
   * The event's type.
   */
  type: typeof CameraBufferEventType.MOTION
  /**
   * Whether motion was active.
   */
  active: boolean
} | {
  /**
   * The event's sequence number.
   */
  sequenceNumber: bigint
  /**
   * The event's type.
   */
  type: typeof CameraBufferEventType.CMAF_ERROR
  /**
   * The CMAF session the error concerns.
   */
  cmafSessionID: bigint
  /**
   * The error.
   */
  cmafError: CMAFError
}

/**
 * The write response of Buffer Event Command.
 */
export interface BufferEventCommandResponse {
  /**
   * One entry per event.
   */
  events: CameraBufferEvent[]
}

/**
 * One server certificate of a publishing point.
 */
export interface PublishingPointCertificate {
  /**
   * The certificate, in DER format.
   */
  certificate: Buffer
}

/**
 * The value of Camera Recording Publishing Point: the URL and server certificates recorded clips are published to.
 */
export interface CameraRecordingPublishingPointPayload {
  /**
   * The CMAF publishing point URL, which the spec has end in a slash.
   */
  url: string
  /**
   * The server's CA certificates.
   */
  serverCACertificates: PublishingPointCertificate[]
}

function encodeCMAFSession(cmafSessionID: bigint): Buffer {
  return encode(CMAFSessionTypes.CMAF_SESSION_ID, writeUInt64(cmafSessionID))
}

function readCMAFSessionID(buffer: Buffer): bigint {
  return readUInt64(requiredField(decodeFields(buffer), CMAFSessionTypes.CMAF_SESSION_ID, 'CMAF Session ID'))
}

function encodeCameraBufferEvent(event: CameraBufferEvent): Buffer {
  const header = encode(
    CameraBufferEventTypes.SEQUENCE_NUMBER,
    writeUInt64(event.sequenceNumber),
    CameraBufferEventTypes.TYPE,
    writeUInt8(event.type),
  )

  switch (event.type) {
    case CameraBufferEventType.CMAF_SESSION_START:
      return Buffer.concat([
        header,
        encode(CameraBufferEventTypes.CMAF_SESSION_START, encodeCMAFSession(event.cmafSessionID)),
      ])
    case CameraBufferEventType.CMAF_SESSION_STOP:
      return Buffer.concat([
        header,
        encode(CameraBufferEventTypes.CMAF_SESSION_STOP, encodeCMAFSession(event.cmafSessionID)),
      ])
    case CameraBufferEventType.MOTION:
      return Buffer.concat([
        header,
        encode(CameraBufferEventTypes.MOTION, encode(MotionTypes.ACTIVE, writeBoolean(event.active))),
      ])
    case CameraBufferEventType.CMAF_ERROR:
      return Buffer.concat([
        header,
        encode(CameraBufferEventTypes.CMAF_ERROR, encode(
          CMAFErrorTypes.CMAF_SESSION_ID,
          writeUInt64(event.cmafSessionID),
          CMAFErrorTypes.CMAF_ERROR,
          writeUInt8(event.cmafError),
        )),
      ])
  }
}

function decodeCameraBufferEvent(buffer: Buffer): CameraBufferEvent {
  const fields = decodeFields(buffer)
  const sequenceNumber = readUInt64(requiredField(fields, CameraBufferEventTypes.SEQUENCE_NUMBER, 'Sequence Number'))
  const type = readEnum<CameraBufferEventType>(requiredField(fields, CameraBufferEventTypes.TYPE, 'Type'), CAMERA_BUFFER_EVENT_TYPE_VALUES)

  switch (type) {
    case CameraBufferEventType.CMAF_SESSION_START:
      return {
        sequenceNumber,
        type,
        cmafSessionID: readCMAFSessionID(requiredField(fields, CameraBufferEventTypes.CMAF_SESSION_START, 'CMAF Session Start').value),
      }
    case CameraBufferEventType.CMAF_SESSION_STOP:
      return {
        sequenceNumber,
        type,
        cmafSessionID: readCMAFSessionID(requiredField(fields, CameraBufferEventTypes.CMAF_SESSION_STOP, 'CMAF Session Stop').value),
      }
    case CameraBufferEventType.MOTION: {
      const motion = decodeFields(requiredField(fields, CameraBufferEventTypes.MOTION, 'Motion').value)

      return {
        sequenceNumber,
        type,
        active: readBoolean(requiredField(motion, MotionTypes.ACTIVE, 'Active')),
      }
    }
    case CameraBufferEventType.CMAF_ERROR: {
      const error = decodeFields(requiredField(fields, CameraBufferEventTypes.CMAF_ERROR, 'CMAF Error').value)

      return {
        sequenceNumber,
        type,
        cmafSessionID: readUInt64(requiredField(error, CMAFErrorTypes.CMAF_SESSION_ID, 'CMAF Session ID')),
        cmafError: readEnum<CMAFError>(requiredField(error, CMAFErrorTypes.CMAF_ERROR, 'CMAF Error'), CMAF_ERROR_VALUES),
      }
    }
  }
}

function encodePublishingPointCertificate(certificate: PublishingPointCertificate): Buffer {
  return encode(PublishingPointCertificateTypes.CERTIFICATE, certificate.certificate)
}

function decodePublishingPointCertificate(buffer: Buffer): PublishingPointCertificate {
  return {
    certificate: requiredField(decodeFields(buffer), PublishingPointCertificateTypes.CERTIFICATE, 'Certificate').value,
  }
}

/**
 * Encodes a Buffer Upload Command write.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeBufferUploadCommandRequest(request: BufferUploadCommandRequest): string {
  return Buffer.concat([
    encode(
      BufferUploadCommandRequestTypes.SESSION_ID,
      writeUInt64(request.sessionID),
      BufferUploadCommandRequestTypes.COMMAND,
      writeUInt8(request.command),
    ),
    encodeOptional(
      BufferUploadCommandRequestTypes.START,
      request.start === undefined
        ? undefined
        : writeUInt64(request.start),
    ),
    encodeOptional(
      BufferUploadCommandRequestTypes.STOP,
      request.stop === undefined
        ? undefined
        : writeUInt64(request.stop),
    ),
    encodeOptional(
      BufferUploadCommandRequestTypes.STOP_ACTION,
      request.stopAction === undefined
        ? undefined
        : writeUInt8(request.stopAction),
    ),
  ]).toString('base64')
}

/**
 * Decodes a Buffer Upload Command write.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeBufferUploadCommandRequest(value: string): BufferUploadCommandRequest {
  const fields = decodeBase64Fields(value)
  const start = optionalField(fields, BufferUploadCommandRequestTypes.START, 'Start')
  const stop = optionalField(fields, BufferUploadCommandRequestTypes.STOP, 'Stop')
  const stopAction = optionalField(fields, BufferUploadCommandRequestTypes.STOP_ACTION, 'Stop Action')

  return {
    sessionID: readUInt64(requiredField(fields, BufferUploadCommandRequestTypes.SESSION_ID, 'Session ID')),
    command: readEnum<BufferUploadCommandType>(requiredField(fields, BufferUploadCommandRequestTypes.COMMAND, 'Command'), BUFFER_UPLOAD_COMMAND_TYPE_VALUES),
    ...(start && {
      start: readUInt64(start),
    }),
    ...(stop && {
      stop: readUInt64(stop),
    }),
    ...(stopAction && {
      stopAction: readEnum<BufferUploadStopAction>(stopAction, BUFFER_UPLOAD_STOP_ACTION_VALUES),
    }),
  }
}

/**
 * Encodes the write response of Buffer Upload Command.
 * @param response - The response's model.
 * @returns The base64 characteristic value.
 */
export function encodeBufferUploadCommandResponse(response: BufferUploadCommandResponse): string {
  return encode(BufferUploadCommandResponseTypes.CLIP_ID, writeUInt64(response.clipID)).toString('base64')
}

/**
 * Decodes the write response of Buffer Upload Command.
 * @param value - The base64 characteristic value.
 * @returns The response's model.
 */
export function decodeBufferUploadCommandResponse(value: string): BufferUploadCommandResponse {
  return {
    clipID: readUInt64(requiredField(decodeBase64Fields(value), BufferUploadCommandResponseTypes.CLIP_ID, 'Clip ID')),
  }
}

/**
 * Encodes a Buffer Activity Command write.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeBufferActivityCommandRequest(request: BufferActivityCommandRequest): string {
  return encode(
    BufferActivityCommandRequestTypes.START,
    writeUInt64(request.start),
    BufferActivityCommandRequestTypes.DURATION,
    writeUInt64(request.duration),
    BufferActivityCommandRequestTypes.ACTIVITY,
    writeUInt8(request.activity),
  ).toString('base64')
}

/**
 * Decodes a Buffer Activity Command write.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeBufferActivityCommandRequest(value: string): BufferActivityCommandRequest {
  const fields = decodeBase64Fields(value)

  return {
    start: readUInt64(requiredField(fields, BufferActivityCommandRequestTypes.START, 'Start')),
    duration: readUInt64(requiredField(fields, BufferActivityCommandRequestTypes.DURATION, 'Duration')),
    activity: readEnum<BufferActivity>(requiredField(fields, BufferActivityCommandRequestTypes.ACTIVITY, 'Activity'), BUFFER_ACTIVITY_VALUES),
  }
}

/**
 * Encodes a Buffer Event Command write.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeBufferEventCommandRequest(request: BufferEventCommandRequest): string {
  return Buffer.concat([
    encode(
      BufferEventCommandRequestTypes.COMMAND,
      writeUInt8(request.command),
      BufferEventCommandRequestTypes.SEQUENCE_NUMBER,
      writeUInt64(request.sequenceNumber),
    ),
    encodeOptional(
      BufferEventCommandRequestTypes.LIMIT,
      request.limit === undefined
        ? undefined
        : writeUInt64(request.limit),
    ),
  ]).toString('base64')
}

/**
 * Decodes a Buffer Event Command write.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeBufferEventCommandRequest(value: string): BufferEventCommandRequest {
  const fields = decodeBase64Fields(value)
  const limit = optionalField(fields, BufferEventCommandRequestTypes.LIMIT, 'Limit')

  return {
    command: readEnum<BufferEventCommandType>(requiredField(fields, BufferEventCommandRequestTypes.COMMAND, 'Command'), BUFFER_EVENT_COMMAND_TYPE_VALUES),
    sequenceNumber: readUInt64(requiredField(fields, BufferEventCommandRequestTypes.SEQUENCE_NUMBER, 'Sequence Number')),
    ...(limit && {
      limit: readUInt64(limit),
    }),
  }
}

/**
 * Encodes the write response of Buffer Event Command.
 * @param response - The response's model.
 * @returns The base64 characteristic value.
 */
export function encodeBufferEventCommandResponse(response: BufferEventCommandResponse): string {
  return encode(BufferEventCommandResponseTypes.EVENTS, response.events.map(encodeCameraBufferEvent)).toString('base64')
}

/**
 * Decodes the write response of Buffer Event Command.
 * @param value - The base64 characteristic value.
 * @returns The response's model.
 */
export function decodeBufferEventCommandResponse(value: string): BufferEventCommandResponse {
  return {
    events: listField(decodeBase64Fields(value), BufferEventCommandResponseTypes.EVENTS).map(decodeCameraBufferEvent),
  }
}

/**
 * Encodes a Camera Recording Publishing Point value.
 * @param payload - The value's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraRecordingPublishingPoint(payload: CameraRecordingPublishingPointPayload): string {
  return encode(
    CameraRecordingPublishingPointTypes.URL,
    writeString(payload.url),
    CameraRecordingPublishingPointTypes.SERVER_CA_CERTIFICATES,
    payload.serverCACertificates.map(encodePublishingPointCertificate),
  ).toString('base64')
}

/**
 * Decodes a Camera Recording Publishing Point value.
 * @param value - The base64 characteristic value.
 * @returns The value's model.
 */
export function decodeCameraRecordingPublishingPoint(value: string): CameraRecordingPublishingPointPayload {
  const fields = decodeBase64Fields(value)

  return {
    url: readString(requiredField(fields, CameraRecordingPublishingPointTypes.URL, 'URL')),
    serverCACertificates: listField(fields, CameraRecordingPublishingPointTypes.SERVER_CA_CERTIFICATES).map(decodePublishingPointCertificate),
  }
}
