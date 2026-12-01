// The store's helpers every spec shares, in a module of their own: a row reads a record's file on disk through them, never the store's memory alone.
import fs from 'node:fs'
import path from 'node:path'

import { HAPStorage } from '../lib/model/HAPStorage.js'

// The directory the test file's store reads and writes, the one the setup made for it.
export function storeDirectory(): string {
  return (HAPStorage.storage() as unknown as { dir: string }).dir
}

// The text of a record's file on disk, or undefined where the file does not stand.
export function storedText(key: string): string | undefined {
  try {
    return fs.readFileSync(path.join(storeDirectory(), key), 'utf8')
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') {
      return undefined
    }

    throw error
  }
}
