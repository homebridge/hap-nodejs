import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { BonjourHAPAdvertiser, CiaoAdvertiser } from '../../lib/Advertiser.js'
import { AccessoryInfo } from '../../lib/model/AccessoryInfo.js'
import { getOSLoopbackAddressIfAvailable } from '../../lib/util/net-utils.js'
import bonjour from '../mdns/bonjour.js'
import ciao from '../mdns/ciao.js'
import * as standIn from '../shims/netUtils.js'
import { afterRow } from './afterRow.js'
import { runSuiteProcess } from './suiteProcess.js'

// The replaced module loaded again, by a query, which makes it another module.
const COPY = '../../lib/util/net-utils.js?copy=1'

describe('the resolve hook', () => {
  it('stands before the library loads, whose advertisers hold the fakes of the multicast DNS libraries', () => {
    const accessory = AccessoryInfo.create('0E:AE:FC:45:7B:E1')

    // The real library refuses a service with no name once its responder is open, which would leave no advertiser to destroy.
    accessory.displayName = 'Hooked'

    const legacy = new BonjourHAPAdvertiser(accessory)
    const usual = new CiaoAdvertiser(accessory)

    // A real library's responder holds its sockets open until its advertiser is destroyed, and the process would never end on them.
    afterRow(() => Promise.all([
      legacy.destroy(),
      usual.destroy(),
    ]))

    assert.equal((legacy as unknown as { bonjour: object }).bonjour.constructor, bonjour().constructor)
    assert.equal((usual as unknown as { responder: object }).responder.constructor, ciao.getResponder().constructor)
  })

  it('leaves every import no replacement names to Node, a deeper path into a replaced package among them', () => {
    assert.equal(import.meta.resolve('./hooks.js'), new URL('./hooks.js', import.meta.url).href)
    assert.equal(import.meta.resolve('node:fs'), 'node:fs')
    assert.match(import.meta.resolve('@homebridge/ciao/lib/CiaoService.js'), /\/node_modules\/@homebridge\/ciao\/lib\/CiaoService\.js$/)
  })
})

// The table has netUtils.ts stand in for net-utils.ts in this file's process.
describe('the resolve hook - a module replaced for every importer', () => {
  const SERVED = 'serves the stand-in to an import of the spec itself'

  it(SERVED, () => {
    standIn.detectLoopback(false)
    afterRow(() => standIn.detectLoopback(true))

    assert.equal(getOSLoopbackAddressIfAvailable(), undefined)
  })

  // Each importer writes the path from its own place. The import is made through a `require` of that place, which reaches the hook as the importer's own import
  // does, with the same address for its importer.
  for (const [importer, specifier] of [
    ['lib/util/eventedhttp.js', './net-utils.js'],
    ['test-utils/HAPHTTPClient.js', '../lib/util/net-utils.js'],
  ]) {
    it(`serves it to ${importer}, for which the module is ${specifier}`, () => {
      assert.equal(createRequire(new URL(`../../${importer}`, import.meta.url))(specifier), standIn)
    })
  }

  it('gives the stand-in\'s own import the module itself', () => {
    assert.notEqual(getOSLoopbackAddressIfAvailable(), undefined)
  })

  it('leaves the module loaded under a query to Node', async () => {
    const copy = await import(COPY) as typeof import('../../lib/util/net-utils.js')

    assert.notEqual(copy.getOSLoopbackAddressIfAvailable, getOSLoopbackAddressIfAvailable)
    assert.equal('detectLoopback' in copy, false)
  })

  // The process of the test file named through a link runs the row SERVED names alone, which reads the stand-in.
  it('serves it where the test file is named through a symbolic link', { skip: process.platform === 'win32' }, async () => {
    const folder = mkdtempSync(join(tmpdir(), 'hap-nodejs-link-'))
    const link = join(folder, 'linked.spec.js')

    afterRow(() => rmSync(folder, { force: true, recursive: true }))
    symlinkSync(fileURLToPath(import.meta.url), link)

    const { code, stdout } = await runSuiteProcess(['--test-reporter=tap', `--test-name-pattern=${SERVED}`, link])

    assert.match(stdout, /^# pass 1$/m)
    assert.equal(code, 0)
  })
})
