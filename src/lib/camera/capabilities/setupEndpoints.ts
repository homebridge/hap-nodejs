import { Buffer } from 'node:buffer'

import { encode } from '../../util/tlv.js'
import {
  decodeBase64Fields,
  decodeFields,
  optionalField,
  readEnum,
  readString,
  readUInt16,
  readUInt32,
  readUUID,
  requiredField,
  writeString,
  writeUInt8,
  writeUInt16,
  writeUInt32,
  writeUUID,
} from './tlvFields.js'

/* The Setup Endpoints codec, one for every stream management service that carries the characteristic, because the hubs write the same R15 bytes to the
 * legacy and the multi-tier service alike. The tag enums carry the names the stream management spec's comments use for R15's tables. A key and a salt are
 * carried as their raw bytes with no length rule, and the Disabled suite reads an absent key or salt as zero-length, the form R15 requires that suite to
 * send.
 */

enum SetupEndpointsTypes {
  SESSION_ID = 0x01,
  CONTROLLER_ADDRESS = 0x03,
  VIDEO_SRTP_PARAMETERS = 0x04,
  AUDIO_SRTP_PARAMETERS = 0x05,
}

enum AddressTypes {
  ADDRESS_VERSION = 0x01,
  ADDRESS = 0x02,
  VIDEO_RTP_PORT = 0x03,
  AUDIO_RTP_PORT = 0x04,
}

enum IPAddressVersion {
  IPV4 = 0x00,
  IPV6 = 0x01,
}

const IP_ADDRESS_VERSION_VALUES: ReadonlySet<number> = new Set<number>([
  IPAddressVersion.IPV4,
  IPAddressVersion.IPV6,
])

enum SRTPParametersTypes {
  SRTP_CRYPTO_SUITE = 0x01,
  MASTER_KEY = 0x02,
  MASTER_SALT = 0x03,
}

enum SetupEndpointsResponseTypes {
  SESSION_ID = 0x01,
  STATUS = 0x02,
  ACCESSORY_ADDRESS = 0x03,
  VIDEO_SRTP_PARAMETERS = 0x04,
  AUDIO_SRTP_PARAMETERS = 0x05,
  VIDEO_SSRC = 0x06,
  AUDIO_SSRC = 0x07,
}

/**
 * @group Camera
 */
export enum SRTPCryptoSuites { // public API
  AES_CM_128_HMAC_SHA1_80 = 0x00,
  AES_CM_256_HMAC_SHA1_80 = 0x01,
  NONE = 0x02,
}

// The SRTP Crypto Suite values R15 defines, which every codec that reads the field decodes against.
export const SRTP_CRYPTO_SUITES_VALUES: ReadonlySet<number> = new Set<number>([
  SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
  SRTPCryptoSuites.AES_CM_256_HMAC_SHA1_80,
  SRTPCryptoSuites.NONE,
])

/**
 * The status a Setup Endpoints answer carries.
 */
export enum SetupEndpointsStatus {
  SUCCESS = 0,
  /**
   * Every stream the service offers is in use.
   */
  BUSY = 1,
  ERROR = 2,
}

const SETUP_ENDPOINTS_STATUS_VALUES: ReadonlySet<number> = new Set<number>([
  SetupEndpointsStatus.SUCCESS,
  SetupEndpointsStatus.BUSY,
  SetupEndpointsStatus.ERROR,
])

/**
 * The address and RTP ports of one end of a streaming session: the controller's in a Setup Endpoints write, the accessory's in its answer.
 */
export interface SetupEndpointsAddress {
  /**
   * The IP version of the address, which the answer's address shares with the write's.
   */
  addressVersion: 'ipv4' | 'ipv6'
  /**
   * The IP address.
   */
  address: string
  /**
   * The port that receives the video RTP stream.
   */
  videoRTPPort: number
  /**
   * The port that receives the audio RTP stream, present even when audio and video share one port.
   */
  audioRTPPort: number
}

/**
 * The SRTP crypto suite and keys of one stream of a session.
 */
export interface SRTPParameters {
  /**
   * The crypto suite.
   */
  cryptoSuite: SRTPCryptoSuites
  /**
   * The master key: 16 bytes for AES_CM_128_HMAC_SHA1_80, 32 for AES_256_CM_HMAC_SHA1_80, and zero-length for the Disabled suite.
   */
  masterKey: Buffer
  /**
   * The master salt: 14 bytes, and zero-length for the Disabled suite.
   */
  masterSalt: Buffer
}

/**
 * A write to Setup Endpoints: the controller's end of a streaming session and the SRTP parameters of each stream.
 */
export interface SetupEndpointsRequest {
  /**
   * The UUID identifying the session.
   */
  sessionIdentifier: string
  /**
   * The controller's address and ports.
   */
  controllerAddress: SetupEndpointsAddress
  /**
   * The SRTP parameters of the video stream.
   */
  videoSRTPParameters: SRTPParameters
  /**
   * The SRTP parameters of the audio stream.
   */
  audioSRTPParameters: SRTPParameters
}

/**
 * The answer a read of Setup Endpoints carries, a union on its status: only a success names the accessory's end of the session, and a busy or an error
 * names the session it answers when there is one, an error answering a read before any write naming none.
 */
export type SetupEndpointsResponse = {
  /**
   * The status.
   */
  status: SetupEndpointsStatus.SUCCESS
  /**
   * The UUID identifying the session, the one the write named.
   */
  sessionIdentifier: string
  /**
   * The accessory's address and ports, its IP version the write's.
   */
  accessoryAddress: SetupEndpointsAddress
  /**
   * The SRTP parameters of the video stream.
   */
  videoSRTPParameters: SRTPParameters
  /**
   * The SRTP parameters of the audio stream.
   */
  audioSRTPParameters: SRTPParameters
  /**
   * The SSRC of the video RTP stream.
   */
  videoSSRC: number
  /**
   * The SSRC of the audio RTP stream.
   */
  audioSSRC: number
} | {
  /**
   * The status.
   */
  status: SetupEndpointsStatus.BUSY | SetupEndpointsStatus.ERROR
  /**
   * The UUID identifying the session, the one the write named, absent from an answer to a read before any write.
   */
  sessionIdentifier?: string
}

function encodeAddress(address: SetupEndpointsAddress): Buffer {
  return encode(
    AddressTypes.ADDRESS_VERSION,
    writeUInt8(address.addressVersion === 'ipv6'
      ? IPAddressVersion.IPV6
      : IPAddressVersion.IPV4),
    AddressTypes.ADDRESS,
    writeString(address.address),
    AddressTypes.VIDEO_RTP_PORT,
    writeUInt16(address.videoRTPPort),
    AddressTypes.AUDIO_RTP_PORT,
    writeUInt16(address.audioRTPPort),
  )
}

function decodeAddress(buffer: Buffer): SetupEndpointsAddress {
  const fields = decodeFields(buffer)
  const version = readEnum<IPAddressVersion>(requiredField(fields, AddressTypes.ADDRESS_VERSION, 'IP address version'), IP_ADDRESS_VERSION_VALUES)

  return {
    addressVersion: version === IPAddressVersion.IPV6
      ? 'ipv6'
      : 'ipv4',
    address: readString(requiredField(fields, AddressTypes.ADDRESS, 'IP Address')),
    videoRTPPort: readUInt16(requiredField(fields, AddressTypes.VIDEO_RTP_PORT, 'Video RTP port')),
    audioRTPPort: readUInt16(requiredField(fields, AddressTypes.AUDIO_RTP_PORT, 'Audio RTP port')),
  }
}

function encodeSRTPParameters(parameters: SRTPParameters): Buffer {
  return encode(
    SRTPParametersTypes.SRTP_CRYPTO_SUITE,
    writeUInt8(parameters.cryptoSuite),
    SRTPParametersTypes.MASTER_KEY,
    parameters.masterKey,
    SRTPParametersTypes.MASTER_SALT,
    parameters.masterSalt,
  )
}

function decodeSRTPParameters(buffer: Buffer): SRTPParameters {
  const fields = decodeFields(buffer)
  const cryptoSuite = readEnum<SRTPCryptoSuites>(requiredField(fields, SRTPParametersTypes.SRTP_CRYPTO_SUITE, 'SRTP Crypto Suite'), SRTP_CRYPTO_SUITES_VALUES)

  // The Disabled suite sends a zero-length key and salt: an absent one reads the same, while every other suite needs the key and the salt.
  const keyField = (tag: number, name: string): Buffer => cryptoSuite === SRTPCryptoSuites.NONE
    ? optionalField(fields, tag, name)?.value ?? Buffer.alloc(0)
    : requiredField(fields, tag, name).value

  return {
    cryptoSuite,
    masterKey: keyField(SRTPParametersTypes.MASTER_KEY, 'SRTP Master Key'),
    masterSalt: keyField(SRTPParametersTypes.MASTER_SALT, 'SRTP Master Salt'),
  }
}

/**
 * Decodes a Setup Endpoints write, checking every field before the caller changes any state.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeSetupEndpointsRequest(value: string): SetupEndpointsRequest {
  const fields = decodeBase64Fields(value)

  return {
    sessionIdentifier: readUUID(requiredField(fields, SetupEndpointsTypes.SESSION_ID, 'Session ID')),
    controllerAddress: decodeAddress(requiredField(fields, SetupEndpointsTypes.CONTROLLER_ADDRESS, 'Controller Address').value),
    videoSRTPParameters: decodeSRTPParameters(requiredField(fields, SetupEndpointsTypes.VIDEO_SRTP_PARAMETERS, 'SRTP Parameters for Video').value),
    audioSRTPParameters: decodeSRTPParameters(requiredField(fields, SetupEndpointsTypes.AUDIO_SRTP_PARAMETERS, 'SRTP Parameters for Audio').value),
  }
}

/**
 * Encodes a Setup Endpoints answer.
 * @param response - The answer's model.
 * @returns The base64 characteristic value.
 */
export function encodeSetupEndpointsResponse(response: SetupEndpointsResponse): string {
  const session = response.sessionIdentifier === undefined
    ? Buffer.alloc(0)
    : encode(SetupEndpointsResponseTypes.SESSION_ID, writeUUID(response.sessionIdentifier, 'Session Identifier'))
  const status = encode(SetupEndpointsResponseTypes.STATUS, writeUInt8(response.status))

  if (response.status !== SetupEndpointsStatus.SUCCESS) {
    return Buffer.concat([session, status]).toString('base64')
  }

  return Buffer.concat([
    session,
    status,
    encode(
      SetupEndpointsResponseTypes.ACCESSORY_ADDRESS,
      encodeAddress(response.accessoryAddress),
      SetupEndpointsResponseTypes.VIDEO_SRTP_PARAMETERS,
      encodeSRTPParameters(response.videoSRTPParameters),
      SetupEndpointsResponseTypes.AUDIO_SRTP_PARAMETERS,
      encodeSRTPParameters(response.audioSRTPParameters),
      SetupEndpointsResponseTypes.VIDEO_SSRC,
      writeUInt32(response.videoSSRC),
      SetupEndpointsResponseTypes.AUDIO_SSRC,
      writeUInt32(response.audioSSRC),
    ),
  ]).toString('base64')
}

// The answer to a read from a connection that holds no answer of its own, before any write, after a refused one, without a connection or while
// streaming is disabled: Error, naming no session, as R15 requires of a read before any write.
export const SETUP_ENDPOINTS_ERROR = encodeSetupEndpointsResponse({ status: SetupEndpointsStatus.ERROR })

/**
 * Encodes a Setup Endpoints write, as a controller sends it.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeSetupEndpointsRequest(request: SetupEndpointsRequest): string {
  return encode(
    SetupEndpointsTypes.SESSION_ID,
    writeUUID(request.sessionIdentifier, 'Session ID'),
    SetupEndpointsTypes.CONTROLLER_ADDRESS,
    encodeAddress(request.controllerAddress),
    SetupEndpointsTypes.VIDEO_SRTP_PARAMETERS,
    encodeSRTPParameters(request.videoSRTPParameters),
    SetupEndpointsTypes.AUDIO_SRTP_PARAMETERS,
    encodeSRTPParameters(request.audioSRTPParameters),
  ).toString('base64')
}

/**
 * Decodes a Setup Endpoints answer, as a controller reads it.
 * @param value - The base64 characteristic value.
 * @returns The answer's model.
 */
export function decodeSetupEndpointsResponse(value: string): SetupEndpointsResponse {
  const fields = decodeBase64Fields(value)
  const status = readEnum<SetupEndpointsStatus>(requiredField(fields, SetupEndpointsResponseTypes.STATUS, 'Status'), SETUP_ENDPOINTS_STATUS_VALUES)

  if (status !== SetupEndpointsStatus.SUCCESS) {
    const session = optionalField(fields, SetupEndpointsResponseTypes.SESSION_ID, 'Session Identifier')

    return session === undefined
      ? { status }
      : {
          status,
          sessionIdentifier: readUUID(session),
        }
  }

  return {
    status,
    sessionIdentifier: readUUID(requiredField(fields, SetupEndpointsResponseTypes.SESSION_ID, 'Session Identifier')),
    accessoryAddress: decodeAddress(requiredField(fields, SetupEndpointsResponseTypes.ACCESSORY_ADDRESS, 'Accessory Address').value),
    videoSRTPParameters: decodeSRTPParameters(requiredField(fields, SetupEndpointsResponseTypes.VIDEO_SRTP_PARAMETERS, 'SRTP Parameters for Video').value),
    audioSRTPParameters: decodeSRTPParameters(requiredField(fields, SetupEndpointsResponseTypes.AUDIO_SRTP_PARAMETERS, 'SRTP Parameters for Audio').value),
    videoSSRC: readUInt32(requiredField(fields, SetupEndpointsResponseTypes.VIDEO_SSRC, 'SynchronizationSource for Video')),
    audioSSRC: readUInt32(requiredField(fields, SetupEndpointsResponseTypes.AUDIO_SSRC, 'SynchronizationSource for Audio')),
  }
}
