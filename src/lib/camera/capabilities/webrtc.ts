import type { TLVField } from './tlvFields.js'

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
  readUInt16,
  readUInt64,
  readUUID,
  requiredField,
  writeBoolean,
  writeString,
  writeUInt8,
  writeUInt16,
  writeUInt64,
  writeUUID,
} from './tlvFields.js'

const WebRTCOfferOptionsTypes = {
  SFRAME_ENABLED: 0x01,
} as const

const WebRTCICECandidateTypes = {
  CANDIDATE: 0x01,
  SDP_MID: 0x02,
  SDP_MLINE_INDEX: 0x03,
} as const

const SFrameKeyDataTypes = {
  KEY: 0x01,
  KID: 0x02,
} as const

const SFrameKIDTypes = {
  KID: 0x01,
} as const

const WebRTCSolicitOfferRequestTypes = {
  OPTIONS: 0x01,
} as const

const WebRTCSolicitOfferResponseTypes = {
  SESSION_IDENTIFIER: 0x01,
  SDP_OFFER: 0x02,
  ADDITIONAL_CANDIDATES: 0x03,
  STATUS: 0x04,
  SFRAME_CONFIGURATION: 0x05,
} as const

const WebRTCProvideAnswerRequestTypes = {
  SESSION_IDENTIFIER: 0x01,
  SDP_ANSWER: 0x02,
  ADDITIONAL_CANDIDATES: 0x03,
} as const

const WebRTCSessionStatusResponseTypes = {
  SESSION_IDENTIFIER: 0x01,
  STATUS: 0x02,
} as const

const WebRTCStreamingControlRequestTypes = {
  SESSION_IDENTIFIER: 0x01,
  COMMAND: 0x02,
} as const

const WebRTCReofferRequestTypes = {
  SESSION_IDENTIFIER: 0x01,
  SDP_OFFER: 0x02,
  OPTIONS: 0x03,
} as const

const WebRTCReofferResponseTypes = {
  SESSION_IDENTIFIER: 0x01,
  SDP_ANSWER: 0x02,
  STATUS: 0x03,
  SFRAME_CONFIGURATION: 0x04,
} as const

const WebRTCUpdateSessionRequestTypes = {
  SESSION_IDENTIFIER: 0x01,
  RECEIVE_KEYS_TO_ADD: 0x02,
  RECEIVE_KIDS_TO_REMOVE: 0x03,
} as const

/**
 * The status of a WebRTC Solicit Offer write.
 */
export const WebRTCSolicitOfferStatus = {
  SUCCESS: 0,
  PRIVACY_MODE_ACTIVE: 1,
  ERROR: 2,
} as const

export type WebRTCSolicitOfferStatus = (typeof WebRTCSolicitOfferStatus)[keyof typeof WebRTCSolicitOfferStatus]

const WEBRTC_SOLICIT_OFFER_STATUS_VALUES: ReadonlySet<number> = new Set<number>(Object.values(WebRTCSolicitOfferStatus))

/**
 * The status of a command on a WebRTC session, which the Provide Answer, Streaming Control, Reoffer and Update Session responses carry.
 */
export const WebRTCStreamingStatus = {
  SUCCESS: 0,
  UNKNOWN_SESSION_IDENTIFIER: 1,
  BUSY: 2,
  ERROR: 3,
} as const

export type WebRTCStreamingStatus = (typeof WebRTCStreamingStatus)[keyof typeof WebRTCStreamingStatus]

const WEBRTC_STREAMING_STATUS_VALUES: ReadonlySet<number> = new Set<number>(Object.values(WebRTCStreamingStatus))

/**
 * The command a WebRTC Streaming Control write carries.
 */
export const WebRTCStreamingCommand = {
  END: 1,
} as const

export type WebRTCStreamingCommand = (typeof WebRTCStreamingCommand)[keyof typeof WebRTCStreamingCommand]

const WEBRTC_STREAMING_COMMAND_VALUES: ReadonlySet<number> = new Set<number>(Object.values(WebRTCStreamingCommand))

/**
 * The options of a WebRTC offer.
 */
export interface WebRTCOfferOptions {
  /**
   * Whether the controller requests end-to-end media encryption for the session. A Solicit Offer or Reoffer write that carries no options reads as false.
   */
  sframeEnabled: boolean
}

/**
 * One ICE candidate of a WebRTC session.
 */
export interface WebRTCICECandidate {
  /**
   * The RFC 8825-compliant ICE candidate.
   */
  candidate: string
  /**
   * The media stream identification tag of the media stream the candidate is associated with, absent when there is none.
   */
  sdpMid?: string
  /**
   * The zero-based index of the media description (RFC 8866) the candidate is associated with, absent when there is none.
   */
  sdpMLineIndex?: number
}

/**
 * One SFrame key.
 */
export interface SFrameKeyData {
  /**
   * The raw key data.
   */
  key: Buffer
  /**
   * The SFrame key ID.
   */
  kid: bigint
}

/**
 * The ID of one SFrame key.
 */
export interface SFrameKID {
  /**
   * The SFrame key ID.
   */
  kid: bigint
}

/**
 * A write to WebRTC Solicit Offer, which solicits a streaming offer.
 */
export interface WebRTCSolicitOfferRequest {
  /**
   * The offer's options.
   */
  options: WebRTCOfferOptions
}

/**
 * The write response of WebRTC Solicit Offer, a union on its status: only a success carries the offer.
 */
export type WebRTCSolicitOfferResponse = {
  /**
   * The status.
   */
  status: typeof WebRTCSolicitOfferStatus.SUCCESS
  /**
   * The UUID identifying the session.
   */
  sessionIdentifier: string
  /**
   * The RFC 8866-compliant SDP offer.
   */
  sdpOffer: string
  /**
   * The ICE candidates the offer does not carry.
   */
  additionalCandidates: WebRTCICECandidate[]
  /**
   * The SFrame key of the session's media.
   */
  sframeConfiguration?: SFrameKeyData
} | {
  /**
   * The status.
   */
  status: typeof WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE | typeof WebRTCSolicitOfferStatus.ERROR
}

/**
 * A write to WebRTC Provide Answer, which carries the answer to a session's offer.
 */
export interface WebRTCProvideAnswerRequest {
  /**
   * The UUID identifying the session.
   */
  sessionIdentifier: string
  /**
   * The RFC 8866-compliant SDP answer.
   */
  sdpAnswer: string
  /**
   * The ICE candidates the answer does not carry.
   */
  additionalCandidates: WebRTCICECandidate[]
}

/**
 * The write response of WebRTC Provide Answer, WebRTC Streaming Control and WebRTC Update Session, whose tables are the same.
 */
export interface WebRTCSessionStatusResponse {
  /**
   * The UUID identifying the session.
   */
  sessionIdentifier: string
  /**
   * The command's status.
   */
  status: WebRTCStreamingStatus
}

/**
 * A write to WebRTC Streaming Control, which controls a session's stream.
 */
export interface WebRTCStreamingControlRequest {
  /**
   * The UUID identifying the session.
   */
  sessionIdentifier: string
  /**
   * The command.
   */
  command: WebRTCStreamingCommand
}

/**
 * A write to WebRTC Reoffer, which renegotiates an existing session.
 */
export interface WebRTCReofferRequest {
  /**
   * The UUID identifying the session.
   */
  sessionIdentifier: string
  /**
   * The RFC 8866-compliant SDP offer.
   */
  sdpOffer: string
  /**
   * The offer's options.
   */
  options: WebRTCOfferOptions
}

/**
 * The write response of WebRTC Reoffer, a union on its status: only a success carries the answer.
 */
export type WebRTCReofferResponse = {
  /**
   * The UUID identifying the session.
   */
  sessionIdentifier: string
  /**
   * The status.
   */
  status: typeof WebRTCStreamingStatus.SUCCESS
  /**
   * The RFC 8866-compliant SDP answer.
   */
  sdpAnswer: string
  /**
   * The SFrame key of the session's media.
   */
  sframeConfiguration?: SFrameKeyData
} | {
  /**
   * The UUID identifying the session.
   */
  sessionIdentifier: string
  /**
   * The status.
   */
  status: typeof WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER | typeof WebRTCStreamingStatus.BUSY | typeof WebRTCStreamingStatus.ERROR
}

/**
 * A write to WebRTC Update Session, which updates the receive keys of an existing session.
 */
export interface WebRTCUpdateSessionRequest {
  /**
   * The UUID identifying the session.
   */
  sessionIdentifier: string
  /**
   * The SFrame receive keys to add.
   */
  receiveKeysToAdd: SFrameKeyData[]
  /**
   * The SFrame key IDs of the receive keys to remove.
   */
  receiveKIDsToRemove: SFrameKID[]
}

function encodeOfferOptions(options: WebRTCOfferOptions): Buffer {
  return encode(WebRTCOfferOptionsTypes.SFRAME_ENABLED, writeBoolean(options.sframeEnabled))
}

// Decodes the Options field of a Solicit Offer or Reoffer write. A write that carries no Options field asks for no option, and it reads as not requesting
// SFrame, while an Options field that is present must carry SFrame Enabled.
function decodeOfferOptions(field: TLVField | undefined): WebRTCOfferOptions {
  if (field === undefined) {
    return { sframeEnabled: false }
  }

  return {
    sframeEnabled: readBoolean(requiredField(decodeFields(field.value), WebRTCOfferOptionsTypes.SFRAME_ENABLED, 'SFrame Enabled')),
  }
}

function encodeICECandidate(candidate: WebRTCICECandidate): Buffer {
  return Buffer.concat([
    encode(WebRTCICECandidateTypes.CANDIDATE, writeString(candidate.candidate)),
    encodeOptional(
      WebRTCICECandidateTypes.SDP_MID,
      candidate.sdpMid === undefined
        ? undefined
        : writeString(candidate.sdpMid),
    ),
    encodeOptional(
      WebRTCICECandidateTypes.SDP_MLINE_INDEX,
      candidate.sdpMLineIndex === undefined
        ? undefined
        : writeUInt16(candidate.sdpMLineIndex),
    ),
  ])
}

function decodeICECandidate(buffer: Buffer): WebRTCICECandidate {
  const fields = decodeFields(buffer)
  const sdpMid = optionalField(fields, WebRTCICECandidateTypes.SDP_MID, 'SDP Mid')
  const sdpMLineIndex = optionalField(fields, WebRTCICECandidateTypes.SDP_MLINE_INDEX, 'SDP MLine Index')

  return {
    candidate: readString(requiredField(fields, WebRTCICECandidateTypes.CANDIDATE, 'Candidate')),
    ...(sdpMid && {
      sdpMid: readString(sdpMid),
    }),
    ...(sdpMLineIndex && {
      sdpMLineIndex: readUInt16(sdpMLineIndex),
    }),
  }
}

function encodeSFrameKeyData(keyData: SFrameKeyData): Buffer {
  return encode(
    SFrameKeyDataTypes.KEY,
    keyData.key,
    SFrameKeyDataTypes.KID,
    writeUInt64(keyData.kid),
  )
}

function decodeSFrameKeyData(buffer: Buffer): SFrameKeyData {
  const fields = decodeFields(buffer)

  return {
    key: requiredField(fields, SFrameKeyDataTypes.KEY, 'Key').value,
    kid: readUInt64(requiredField(fields, SFrameKeyDataTypes.KID, 'KID')),
  }
}

function encodeSFrameKID(kid: SFrameKID): Buffer {
  return encode(SFrameKIDTypes.KID, writeUInt64(kid.kid))
}

function decodeSFrameKID(buffer: Buffer): SFrameKID {
  return {
    kid: readUInt64(requiredField(decodeFields(buffer), SFrameKIDTypes.KID, 'KID')),
  }
}

/**
 * Encodes a WebRTC Solicit Offer write.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeWebRTCSolicitOfferRequest(request: WebRTCSolicitOfferRequest): string {
  return encode(WebRTCSolicitOfferRequestTypes.OPTIONS, encodeOfferOptions(request.options)).toString('base64')
}

/**
 * Decodes a WebRTC Solicit Offer write. A write without its Options field, the empty value among them, reads as not requesting SFrame.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeWebRTCSolicitOfferRequest(value: string): WebRTCSolicitOfferRequest {
  return {
    options: decodeOfferOptions(optionalField(decodeBase64Fields(value), WebRTCSolicitOfferRequestTypes.OPTIONS, 'Options')),
  }
}

/**
 * Encodes the write response of WebRTC Solicit Offer.
 * @param response - The response's model.
 * @returns The base64 characteristic value.
 */
export function encodeWebRTCSolicitOfferResponse(response: WebRTCSolicitOfferResponse): string {
  if (response.status !== WebRTCSolicitOfferStatus.SUCCESS) {
    return encode(WebRTCSolicitOfferResponseTypes.STATUS, writeUInt8(response.status)).toString('base64')
  }

  return Buffer.concat([
    encode(
      WebRTCSolicitOfferResponseTypes.SESSION_IDENTIFIER,
      writeUUID(response.sessionIdentifier, 'Session Identifier'),
      WebRTCSolicitOfferResponseTypes.SDP_OFFER,
      writeString(response.sdpOffer),
      WebRTCSolicitOfferResponseTypes.ADDITIONAL_CANDIDATES,
      response.additionalCandidates.map(encodeICECandidate),
      WebRTCSolicitOfferResponseTypes.STATUS,
      writeUInt8(response.status),
    ),
    encodeOptional(
      WebRTCSolicitOfferResponseTypes.SFRAME_CONFIGURATION,
      response.sframeConfiguration === undefined
        ? undefined
        : encodeSFrameKeyData(response.sframeConfiguration),
    ),
  ]).toString('base64')
}

/**
 * Decodes the write response of WebRTC Solicit Offer. A status other than success ignores any other field it carries.
 * @param value - The base64 characteristic value.
 * @returns The response's model.
 */
export function decodeWebRTCSolicitOfferResponse(value: string): WebRTCSolicitOfferResponse {
  const fields = decodeBase64Fields(value)
  const status = readEnum<WebRTCSolicitOfferStatus>(requiredField(fields, WebRTCSolicitOfferResponseTypes.STATUS, 'Status'), WEBRTC_SOLICIT_OFFER_STATUS_VALUES)

  if (status !== WebRTCSolicitOfferStatus.SUCCESS) {
    return { status }
  }

  const sframeConfiguration = optionalField(fields, WebRTCSolicitOfferResponseTypes.SFRAME_CONFIGURATION, 'SFrame Configuration')

  return {
    status,
    sessionIdentifier: readUUID(requiredField(fields, WebRTCSolicitOfferResponseTypes.SESSION_IDENTIFIER, 'Session Identifier')),
    sdpOffer: readString(requiredField(fields, WebRTCSolicitOfferResponseTypes.SDP_OFFER, 'SDP Offer')),
    additionalCandidates: listField(fields, WebRTCSolicitOfferResponseTypes.ADDITIONAL_CANDIDATES).map(decodeICECandidate),
    ...(sframeConfiguration && {
      sframeConfiguration: decodeSFrameKeyData(sframeConfiguration.value),
    }),
  }
}

/**
 * Encodes a WebRTC Provide Answer write.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeWebRTCProvideAnswerRequest(request: WebRTCProvideAnswerRequest): string {
  return encode(
    WebRTCProvideAnswerRequestTypes.SESSION_IDENTIFIER,
    writeUUID(request.sessionIdentifier, 'Session Identifier'),
    WebRTCProvideAnswerRequestTypes.SDP_ANSWER,
    writeString(request.sdpAnswer),
    WebRTCProvideAnswerRequestTypes.ADDITIONAL_CANDIDATES,
    request.additionalCandidates.map(encodeICECandidate),
  ).toString('base64')
}

/**
 * Decodes a WebRTC Provide Answer write.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeWebRTCProvideAnswerRequest(value: string): WebRTCProvideAnswerRequest {
  const fields = decodeBase64Fields(value)

  return {
    sessionIdentifier: readUUID(requiredField(fields, WebRTCProvideAnswerRequestTypes.SESSION_IDENTIFIER, 'Session Identifier')),
    sdpAnswer: readString(requiredField(fields, WebRTCProvideAnswerRequestTypes.SDP_ANSWER, 'SDP Answer')),
    additionalCandidates: listField(fields, WebRTCProvideAnswerRequestTypes.ADDITIONAL_CANDIDATES).map(decodeICECandidate),
  }
}

/**
 * Encodes the write response of WebRTC Provide Answer, WebRTC Streaming Control or WebRTC Update Session.
 * @param response - The response's model.
 * @returns The base64 characteristic value.
 */
export function encodeWebRTCSessionStatusResponse(response: WebRTCSessionStatusResponse): string {
  return encode(
    WebRTCSessionStatusResponseTypes.SESSION_IDENTIFIER,
    writeUUID(response.sessionIdentifier, 'Session Identifier'),
    WebRTCSessionStatusResponseTypes.STATUS,
    writeUInt8(response.status),
  ).toString('base64')
}

/**
 * Decodes the write response of WebRTC Provide Answer, WebRTC Streaming Control or WebRTC Update Session.
 * @param value - The base64 characteristic value.
 * @returns The response's model.
 */
export function decodeWebRTCSessionStatusResponse(value: string): WebRTCSessionStatusResponse {
  const fields = decodeBase64Fields(value)

  return {
    sessionIdentifier: readUUID(requiredField(fields, WebRTCSessionStatusResponseTypes.SESSION_IDENTIFIER, 'Session Identifier')),
    status: readEnum<WebRTCStreamingStatus>(requiredField(fields, WebRTCSessionStatusResponseTypes.STATUS, 'Status'), WEBRTC_STREAMING_STATUS_VALUES),
  }
}

/**
 * Encodes a WebRTC Streaming Control write.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeWebRTCStreamingControlRequest(request: WebRTCStreamingControlRequest): string {
  return encode(
    WebRTCStreamingControlRequestTypes.SESSION_IDENTIFIER,
    writeUUID(request.sessionIdentifier, 'Session Identifier'),
    WebRTCStreamingControlRequestTypes.COMMAND,
    writeUInt8(request.command),
  ).toString('base64')
}

/**
 * Decodes a WebRTC Streaming Control write.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeWebRTCStreamingControlRequest(value: string): WebRTCStreamingControlRequest {
  const fields = decodeBase64Fields(value)

  return {
    sessionIdentifier: readUUID(requiredField(fields, WebRTCStreamingControlRequestTypes.SESSION_IDENTIFIER, 'Session Identifier')),
    command: readEnum<WebRTCStreamingCommand>(requiredField(fields, WebRTCStreamingControlRequestTypes.COMMAND, 'Command'), WEBRTC_STREAMING_COMMAND_VALUES),
  }
}

/**
 * Encodes a WebRTC Reoffer write.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeWebRTCReofferRequest(request: WebRTCReofferRequest): string {
  return encode(
    WebRTCReofferRequestTypes.SESSION_IDENTIFIER,
    writeUUID(request.sessionIdentifier, 'Session Identifier'),
    WebRTCReofferRequestTypes.SDP_OFFER,
    writeString(request.sdpOffer),
    WebRTCReofferRequestTypes.OPTIONS,
    encodeOfferOptions(request.options),
  ).toString('base64')
}

/**
 * Decodes a WebRTC Reoffer write. A write without its Options field reads as not requesting SFrame, while its Session Identifier and SDP Offer are
 * required.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeWebRTCReofferRequest(value: string): WebRTCReofferRequest {
  const fields = decodeBase64Fields(value)

  return {
    sessionIdentifier: readUUID(requiredField(fields, WebRTCReofferRequestTypes.SESSION_IDENTIFIER, 'Session Identifier')),
    sdpOffer: readString(requiredField(fields, WebRTCReofferRequestTypes.SDP_OFFER, 'SDP Offer')),
    options: decodeOfferOptions(optionalField(fields, WebRTCReofferRequestTypes.OPTIONS, 'Options')),
  }
}

/**
 * Encodes the write response of WebRTC Reoffer.
 * @param response - The response's model.
 * @returns The base64 characteristic value.
 */
export function encodeWebRTCReofferResponse(response: WebRTCReofferResponse): string {
  const sessionIdentifier = encode(WebRTCReofferResponseTypes.SESSION_IDENTIFIER, writeUUID(response.sessionIdentifier, 'Session Identifier'))

  if (response.status !== WebRTCStreamingStatus.SUCCESS) {
    return Buffer.concat([
      sessionIdentifier,
      encode(WebRTCReofferResponseTypes.STATUS, writeUInt8(response.status)),
    ]).toString('base64')
  }

  return Buffer.concat([
    sessionIdentifier,
    encode(
      WebRTCReofferResponseTypes.SDP_ANSWER,
      writeString(response.sdpAnswer),
      WebRTCReofferResponseTypes.STATUS,
      writeUInt8(response.status),
    ),
    encodeOptional(
      WebRTCReofferResponseTypes.SFRAME_CONFIGURATION,
      response.sframeConfiguration === undefined
        ? undefined
        : encodeSFrameKeyData(response.sframeConfiguration),
    ),
  ]).toString('base64')
}

/**
 * Decodes the write response of WebRTC Reoffer. A status other than success ignores any answer or SFrame field it carries.
 * @param value - The base64 characteristic value.
 * @returns The response's model.
 */
export function decodeWebRTCReofferResponse(value: string): WebRTCReofferResponse {
  const fields = decodeBase64Fields(value)
  const sessionIdentifier = readUUID(requiredField(fields, WebRTCReofferResponseTypes.SESSION_IDENTIFIER, 'Session Identifier'))
  const status = readEnum<WebRTCStreamingStatus>(requiredField(fields, WebRTCReofferResponseTypes.STATUS, 'Status'), WEBRTC_STREAMING_STATUS_VALUES)

  if (status !== WebRTCStreamingStatus.SUCCESS) {
    return { sessionIdentifier, status }
  }

  const sframeConfiguration = optionalField(fields, WebRTCReofferResponseTypes.SFRAME_CONFIGURATION, 'SFrame Configuration')

  return {
    sessionIdentifier,
    status,
    sdpAnswer: readString(requiredField(fields, WebRTCReofferResponseTypes.SDP_ANSWER, 'SDP Answer')),
    ...(sframeConfiguration && {
      sframeConfiguration: decodeSFrameKeyData(sframeConfiguration.value),
    }),
  }
}

/**
 * Encodes a WebRTC Update Session write.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeWebRTCUpdateSessionRequest(request: WebRTCUpdateSessionRequest): string {
  return encode(
    WebRTCUpdateSessionRequestTypes.SESSION_IDENTIFIER,
    writeUUID(request.sessionIdentifier, 'Session Identifier'),
    WebRTCUpdateSessionRequestTypes.RECEIVE_KEYS_TO_ADD,
    request.receiveKeysToAdd.map(encodeSFrameKeyData),
    WebRTCUpdateSessionRequestTypes.RECEIVE_KIDS_TO_REMOVE,
    request.receiveKIDsToRemove.map(encodeSFrameKID),
  ).toString('base64')
}

/**
 * Decodes a WebRTC Update Session write.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeWebRTCUpdateSessionRequest(value: string): WebRTCUpdateSessionRequest {
  const fields = decodeBase64Fields(value)

  return {
    sessionIdentifier: readUUID(requiredField(fields, WebRTCUpdateSessionRequestTypes.SESSION_IDENTIFIER, 'Session Identifier')),
    receiveKeysToAdd: listField(fields, WebRTCUpdateSessionRequestTypes.RECEIVE_KEYS_TO_ADD).map(decodeSFrameKeyData),
    receiveKIDsToRemove: listField(fields, WebRTCUpdateSessionRequestTypes.RECEIVE_KIDS_TO_REMOVE).map(decodeSFrameKID),
  }
}
