import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, vi } from 'vitest'

import { HAPStorage } from './src/lib/model/HAPStorage.js'

// Characteristic and Service don't load their own definitions (that made an import cycle), so the
// static properties like Service.Lightbulb only exist once the definitions are loaded, as src/index.ts does first
import './src/lib/definitions/index.js'

// Each multicast DNS library the advertisers use is mocked for every test file, from __mocks__/@homebridge, which keeps a suite's accessories off the
// network. Vitest takes a mock from __mocks__ only for a module a vi.mock call names, which is why each is named here. The advertiser suite takes the
// real ciao library in its own file.
vi.mock('@homebridge/bonjour')
vi.mock('@homebridge/ciao')

// Redirect the HAPStorage singleton into a fresh temporary directory for every test file,
// so suites which exercise persistence (e.g. through Accessory.publish()) never touch
// a real "persist" directory inside the repository.
const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hap-nodejs-vitest-'))
HAPStorage.setCustomStoragePath(storageDir)

// Every write the store has waiting lands before the directory goes, which keeps a background write from making it again. A file that never used the
// store builds one here over its empty directory, which reads nothing and writes nothing.
afterAll(async () => {
  await HAPStorage.storage().idle()
  fs.rmSync(storageDir, { recursive: true, force: true })
})
