import type { PackageReplacement, Replacement } from './replacements.js'

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { sep } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { replacementFor, REPLACEMENTS, standInsFor } from './replacements.js'

// The library module that imports the multicast DNS libraries, and the fake of each by its name.
const ADVERTISERS = new URL('../../lib/Advertiser.js', import.meta.url).href
const FAKES = {
  '@homebridge/bonjour': new URL('../mdns/bonjour.js', import.meta.url).href,
  '@homebridge/ciao': new URL('../mdns/ciao.js', import.meta.url).href,
}

// The path of the advertiser suite, whose rows hold what the real ciao library does, and of this file.
const ADVERTISER_SPEC = fileURLToPath(new URL('../../lib/Advertiser.spec.js', import.meta.url))
const THIS_SPEC = fileURLToPath(import.meta.url)

// A module that stands in for another in the tables the rows below state themselves.
const SHIM = new URL('./waitFor.js', import.meta.url).href

describe('the replacements - the multicast DNS libraries', () => {
  for (const [specifier, fake] of Object.entries(FAKES)) {
    it(`resolves ${specifier} to its fake, in this process and for the library module that imports it`, () => {
      assert.equal(import.meta.resolve(specifier), fake)
      assert.equal(replacementFor({ importer: ADVERTISERS, spec: THIS_SPEC, specifier }), fake)
    })
  }

  it('leaves the advertiser suite the real ciao library and gives it the fake of the other', () => {
    assert.equal(replacementFor({ importer: ADVERTISERS, spec: ADVERTISER_SPEC, specifier: '@homebridge/ciao' }), undefined)
    assert.equal(replacementFor({ importer: ADVERTISERS, spec: ADVERTISER_SPEC, specifier: '@homebridge/bonjour' }), FAKES['@homebridge/bonjour'])
  })

  it('matches a library\'s name exactly, which leaves a deeper path into its package to Node', () => {
    assert.equal(replacementFor({ importer: ADVERTISERS, spec: THIS_SPEC, specifier: '@homebridge/ciao/lib/CiaoService.js' }), undefined)
  })
})

describe('the replacements - a module replaced for one spec', () => {
  const ROW: PackageReplacement = {
    importer: 'lib/Advertiser.js',
    shim: 'test-utils/runner/waitFor.js',
    spec: 'test-utils/runner/replacements.spec.js',
    specifier: 'dbus-native',
  }
  const TABLE = [ROW]
  const REQUEST = { importer: ADVERTISERS, spec: THIS_SPEC, specifier: 'dbus-native' }

  it('serves the shim to the importer the row names, in the process of the spec it names', () => {
    assert.equal(replacementFor(REQUEST, TABLE), SHIM)
  })

  it('tells apart the copies of an importer, by the query each was loaded under', () => {
    const table = [
      { ...ROW, importer: 'lib/Advertiser.js?copy=1' },
    ]

    assert.equal(replacementFor({ ...REQUEST, importer: `${ADVERTISERS}?copy=1` }, table), SHIM)
    assert.equal(replacementFor({ ...REQUEST, importer: `${ADVERTISERS}?copy=2` }, table), undefined)
    assert.equal(replacementFor(REQUEST, table), undefined)
  })

  // Each request differs from the row in one respect.
  for (const [respect, change] of [
    [
      'another importer',
      { importer: new URL('../../lib/Accessory.js', import.meta.url).href },
    ],
    [
      'another spec\'s process',
      { spec: ADVERTISER_SPEC },
    ],
    [
      'a process that runs no file',
      { spec: undefined },
    ],
    [
      'another specifier',
      { specifier: 'dbus-native/index.js' },
    ],
  ] as const) {
    it(`leaves the module itself to ${respect}`, () => {
      assert.equal(replacementFor({
        ...REQUEST,
        ...change,
      }, TABLE), undefined)
    })
  }
})

describe('the replacements - a module replaced for every importer', () => {
  const TABLE: readonly Replacement[] = [
    { shim: 'test-utils/runner/waitFor.js', spec: 'test-utils/runner/replacements.spec.js', specifier: 'dbus-native' },
    { module: 'lib/util/once.js', shim: 'test-utils/runner/waitFor.js', spec: 'test-utils/runner/replacements.spec.js' },
  ]

  it('gives the spec the row names the stand-in of the module, by the module\'s address, and a package none', () => {
    assert.deepEqual([
      ...standInsFor(THIS_SPEC, TABLE),
    ], [
      [new URL('../../lib/util/once.js', import.meta.url).href, SHIM],
    ])
  })

  it('gives none to another spec\'s process or to a process that runs no file', () => {
    assert.equal(standInsFor(ADVERTISER_SPEC, TABLE).size, 0)
    assert.equal(standInsFor(undefined, TABLE).size, 0)
  })
})

describe('the replacements - the table', () => {
  const urlOf = (file: string): string => new URL(`../../${file}`, import.meta.url).href
  const pathOf = (file: string): string => fileURLToPath(urlOf(file))

  // The address of each import a compiled module writes with its path, by `from` or by `import()`.
  const importsOf = (file: string): string[] => [
    ...readFileSync(pathOf(file), 'utf8').matchAll(/(?: from |\bimport\()'([^']+)'/g),
  ].map(([, specifier]) => new URL(specifier, urlOf(file)).href)

  // A row that named a module wrongly would serve nothing, and the spec that counts on it could pass on the real module.
  it('names files that stand, and an import its importer makes', () => {
    for (const row of REPLACEMENTS) {
      const files = 'module' in row
        ? [row.module, row.shim, row.spec]
        : [
            row.except,
            row.importer,
            row.shim,
            row.spec,
          ]

      for (const file of files.filter(file => file !== undefined)) {
        assert.ok(existsSync(pathOf(file)), `${file} does not stand.`)
      }

      if (('specifier' in row) && (row.importer !== undefined)) {
        const { importer, specifier } = row
        const text = readFileSync(pathOf(importer), 'utf8')

        assert.ok([`from '${specifier}'`, `import('${specifier}')`].some(form => text.includes(form)), `${importer} does not import ${specifier}.`)
      }
    }
  })

  // The spec's own import of a replaced module takes the stand-in, which is why a spec can name the one or the other.
  it('names, for a module replaced for every importer, a spec that imports the module or its stand-in', () => {
    for (const { module, shim, spec } of REPLACEMENTS.filter(row => 'module' in row)) {
      const imports = importsOf(spec)

      assert.ok(imports.includes(urlOf(module)) || imports.includes(urlOf(shim)), `${spec} imports neither ${module} nor ${shim}.`)
    }
  })

  // A stand-in the hook never serves changes nothing, and a row that steers it could still pass, on the module itself.
  it('names every spec that imports a stand-in with that stand-in, and for each stand-in a module it imports itself', () => {
    const specs = readdirSync(pathOf(''), { encoding: 'utf8', recursive: true })
      .map(file => file.split(sep).join('/'))
      .filter(file => file.endsWith('.spec.js'))
    const imported = specs.flatMap(spec => importsOf(spec)
      .filter(url => url.startsWith(urlOf('test-utils/shims/')))
      .map(shim => ({ shim, spec })))

    assert.notEqual(imported.length, 0, 'No spec was read to import a stand-in.')

    for (const { shim, spec } of imported) {
      assert.ok(REPLACEMENTS.some(row => (row.spec === spec) && (urlOf(row.shim) === shim)), `No entry serves ${spec} the stand-in it imports, ${shim}.`)
    }

    for (const { module, shim } of REPLACEMENTS.filter(row => 'module' in row)) {
      assert.ok(importsOf(shim).includes(urlOf(module)), `${shim} stands in for ${module} and does not import it.`)
    }
  })
})
