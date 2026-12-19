/* A hub's write of one characteristic as an accessory's write loop answers it, which every suite that writes as a hub does shares: the write goes through
 * the accessory the hub reaches, a bridge for a bridged accessory, on a connection of its own each call, and the row reads the status the hub reads.
 */
import type { Accessory } from '../lib/Accessory.js'
import type { Characteristic } from '../lib/Characteristic.js'
import type { HAPStatus, WriteCharacteristicsCallback } from '../lib/HAPServer.js'
import type { HAPConnection } from '../lib/util/eventedhttp.js'
import type { CharacteristicsWriteRequest, CharacteristicValue } from '../types.js'

import crypto from 'node:crypto'

import { AccessoryInfo, PermissionTypes } from '../lib/model/AccessoryInfo.js'
import { IdentifierCache } from '../lib/model/IdentifierCache.js'
import { buildEmitterConnection } from './connectionFixtures.js'

// The accessory's own username, and the hub's, which the helper pairs as an admin.
const ACCESSORY_USERNAME = 'AA:BB:CC:DD:EE:F0'
const HUB_USERNAME = 'AA:BB:CC:DD:EE:F1'

// The write loop's entry, which the accessory keeps to itself.
interface WriteLoop {
  handleSetCharacteristics: (connection: HAPConnection, writeRequest: CharacteristicsWriteRequest, callback: WriteCharacteristicsCallback) => void
}

/**
 * The warning an accessory prints at a characteristic's first write the library could not read, as a row reads it.
 * @param accessory - The name of the accessory the write named.
 * @param characteristic - The characteristic's name.
 * @returns The warning's sentence.
 */
export function unreadableWriteSentence(accessory: string, characteristic: string): string {
  return `HomeKit sent a value HAP-NodeJS could not read for the characteristic '${characteristic}' on the accessory '${accessory}', and the write was refused.`
}

/**
 * Writes a value to a characteristic as a hub does, through the accessory the hub reaches. The accessory is numbered and the hub paired as an admin first,
 * as the write loop's checks of an admin-only characteristic require, which leaves numbers and pairings it already holds as they stand.
 * @param accessory - The accessory the hub reaches: the characteristic's own, or the bridge of a bridged one.
 * @param characteristic - The characteristic written, on the accessory or on one it bridges.
 * @param value - The value the hub writes.
 * @returns The status the hub reads for the write.
 */
export async function hubWrite(accessory: Accessory, characteristic: Characteristic, value: CharacteristicValue): Promise<HAPStatus> {
  accessory._identifierCache ??= new IdentifierCache(ACCESSORY_USERNAME)
  accessory._assignIDs(accessory._identifierCache)
  accessory._accessoryInfo ??= AccessoryInfo.create(ACCESSORY_USERNAME)

  if (!accessory._accessoryInfo.hasAdminPermissions(HUB_USERNAME)) {
    accessory._accessoryInfo.addPairedClient(HUB_USERNAME, crypto.randomBytes(32), PermissionTypes.ADMIN)
  }

  const holder = [accessory, ...accessory.bridgedAccessories].find(candidate => candidate.services.some(service => service.characteristics.includes(characteristic)))
  const connection = Object.assign(buildEmitterConnection(), { username: HUB_USERNAME })

  return await new Promise((resolve, reject) => {
    const callback: WriteCharacteristicsCallback = (error, response) => {
      if (error !== undefined) {
        reject(error)
        return
      }

      resolve(response!.characteristics[0].status)
    }

    ;(accessory as unknown as WriteLoop).handleSetCharacteristics(connection, {
      characteristics: [
        { aid: holder!.aid!, iid: characteristic.iid!, value },
      ],
    }, callback)
  })
}
