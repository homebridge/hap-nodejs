import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { describe, it, mock } from 'node:test'

// we just test that we can import index e.g. without any cyclic imports
import { HAPLibraryVersion } from './index.js'

describe('index', () => {
  it('index import', () => {
    assert.ok(true)
  })

  it('should export PairingStates, the type of the pairing state fields of a connection', async () => {
    const index = await import('./index.js')
    assert.equal(index.PairingStates.M1, 1)
    assert.equal(index.PairingStates.M6, 6)
  })

  it('should not read package.json again for every call of HAPLibraryVersion', () => {
    const readFileSync = mock.method(fs, 'readFileSync')
    syncBuiltinESMExports() // makes the spy visible to the named import in hap.ts
    try {
      const version = HAPLibraryVersion()
      assert.match(version, /^\d+\.\d+\.\d+/)
      assert.equal(HAPLibraryVersion(), version)
      // the module already read the file when it was loaded
      assert.equal(readFileSync.mock.callCount(), 0)
    } finally {
      readFileSync.mock.restore()
      syncBuiltinESMExports()
    }
  })
})
