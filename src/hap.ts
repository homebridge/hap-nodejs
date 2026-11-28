import { readFileSync } from 'node:fs'

import createDebug from 'debug'

// only used as types, for the documentation namespace at the end of this file. The definitions themselves are loaded by the import of definitions/index.js below
import * as Characteristics from './lib/definitions/CharacteristicDefinitions.js'
import * as Services from './lib/definitions/ServiceDefinitions.js'

import 'source-map-support/register.js' // registering node-source-map-support for typescript stack traces
import './lib/definitions/index.js'

/**
 * @group Utils
 */
export * as LegacyTypes from './accessories/types.js'

export { PairingStates } from './internal-types.js'
export * from './lib/Accessory.js'
export * from './lib/Bridge.js'
export * from './lib/camera/index.js'
export * from './lib/Characteristic.js'
export * from './lib/controller/index.js'
export * from './lib/datastream/index.js'
export * from './lib/HAPServer.js'
export * from './lib/lock/AccessCodeManagement.js'
export * from './lib/lock/NFCAccessManagement.js'
export * from './lib/model/AccessoryInfo.js'
export * from './lib/model/HAPFileStorage.js'
export * from './lib/model/HAPStorage.js'
export * from './lib/Service.js'
export * from './lib/tv/AccessControlManagement.js'

export * from './lib/util/clone.js'
export * from './lib/util/color-utils.js'
export * from './lib/util/error-status.js'
export * from './lib/util/eventedhttp.js'
export * from './lib/util/hapStatusError.js'
export * from './lib/util/once.js'
export * from './lib/util/time.js'
// The TLV module's helpers are named one by one: the 64-bit helpers the camera's fields read stay the library's own.
export type { TLVEncodable } from './lib/util/tlv.js'
export {
  decode,
  decodeList,
  decodeWithLists,
  encode,
  readUInt16,
  readUInt32,
  readUInt64LE,
  readVariableUIntLE,
  writeFloat32LE,
  writeUInt16,
  writeUInt32,
  writeVariableUIntLE,
} from './lib/util/tlv.js'

/**
 * @group Utils
 */
export * as uuid from './lib/util/uuid.js'
export * from './types.js'

const debug = createDebug('HAP-NodeJS:Init')

let libraryVersion: string | undefined

/**
 * This method can be used to retrieve the current running library version of the HAP-NodeJS framework.
 * @returns The SemVer version string.
 *
 * @group Utils
 */
export function HAPLibraryVersion(): string {
  // the version cannot change while the process runs, so the file is read only once
  libraryVersion ??= JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')).version as string
  return libraryVersion
}

function printInit() {
  debug('Initializing HAP-NodeJS v%s ...', HAPLibraryVersion())
}
printInit()

/**
 * This namespace doesn't actually exist and is only used to generate documentation for all Service and Characteristic Definitions.
 *
 * Please access them via the static properties provided in {@link Service} and {@link Characteristic}.
 *
 * @group Utils
 */
export declare namespace _definitions { // eslint-disable-line ts/no-namespace
  export {
    Characteristics,
    Services,
  }
}
