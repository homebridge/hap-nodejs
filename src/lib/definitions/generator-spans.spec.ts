import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'

import { generatorSpans } from './generator-spans.js'

// The sources of the class files the generator rewrites. The suite runs from its compiled folder, which holds none.
const LIB = path.resolve(import.meta.dirname, '../../../src/lib')

const START = '  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-'
const STOP = '  // =-=-=-=-=-=-=-=-=-=-=-=-=-=-='

// A class file's lines in the layout the generator rewrites, its definitions import opened by the line given.
function classFile(before: string[], opener: string[]): string[] {
  return [
    ...before,
    ...opener,
    '  Lightbulb,',
    '  Switch,',
    '} from \'./definitions/index.js\'',
    'import type { IdentifierCache } from \'./model/IdentifierCache.js\'',
    '',
    'export class Service {',
    START,
    '  public static Lightbulb: typeof Lightbulb',
    '  public static Switch: typeof Switch',
    STOP,
    '}',
  ]
}

describe('generatorSpans', () => {
  for (const className of ['Characteristic', 'Service']) {
    it(`maps the ${className} class file as it stands to its definitions import and its static properties`, () => {
      const lines = fs.readFileSync(path.join(LIB, `${className}.ts`), 'utf8').split('\n')
      const { imports, properties } = generatorSpans(lines)
      const members = lines.slice(imports.start + 1, imports.end).map(line => line.trim().slice(0, -1))
      // The generator imports each class a static property names under its own name, and a deprecated name's property imports nothing of its own.
      const classes = lines.slice(properties.start + 1, properties.end).flatMap((line) => {
        const [, key, type] = /^ {2}public static (\w+): typeof (\w+)$/.exec(line) ?? []

        return key !== undefined && key === type
          ? [key]
          : []
      })

      assert.equal(lines[imports.start], 'import type {')
      assert.equal(lines[imports.end], '} from \'./definitions/index.js\'')
      assert.equal(lines[properties.start], START)
      assert.equal(lines[properties.end], STOP)
      assert.ok(imports.end < properties.start)
      assert.ok(members.length > 0)
      assert.deepEqual(members.toSorted(), classes.toSorted())
    })
  }

  it('throws for a definitions import whose opener shares its first member\'s line, after another module\'s whole import block', () => {
    const lines = classFile([
      'import type {',
      '  CharacteristicValue,',
      '  Nullable,',
      '} from \'../types.js\'',
    ], ['import type { Accessory,'])

    assert.throws(
      () => generatorSpans(lines),
      { message: 'The import section closing at line 8 does not open with an \'import type {\' line followed only by its members.' },
    )
  })

  it('takes the definitions import\'s own opener where another module\'s import block stands before it', () => {
    const lines = classFile([
      'import type {',
      '  CharacteristicValue,',
      '  Nullable,',
      '} from \'../types.js\'',
    ], ['import type {'])

    assert.deepEqual(generatorSpans(lines), {
      imports: { start: 4, end: 7 },
      properties: { start: 11, end: 14 },
    })
  })
})
