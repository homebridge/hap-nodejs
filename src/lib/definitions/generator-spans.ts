/**
 * A span of a class file's lines the definitions generator rewrites: the indices of the line that opens it and the line that closes it, the lines between
 * them being the ones the generator replaces.
 */
export interface GeneratorSpan {
  readonly start: number
  readonly end: number
}

/**
 * The spans of a class file the definitions generator rewrites.
 */
export interface GeneratorSpans {
  /**
   * The import of the generated definitions, its members between the opener and the closing line.
   */
  readonly imports: GeneratorSpan

  /**
   * The static properties of the generated definitions, between the start and the stop markers.
   */
  readonly properties: GeneratorSpan
}

const IMPORT_OPENER = 'import type {'
const IMPORT_CLOSER = /^\} from ['"]\.\/definitions(?:\/index\.js)?['"];?$/
const IMPORT_MEMBER = /^ {2}[A-Z_$][\w$]*,$/i
const PROPERTIES_START = '  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-'
const PROPERTIES_STOP = '  // =-=-=-=-=-=-=-=-=-=-=-=-=-=-='

/**
 * Finds the spans of a class file the definitions generator rewrites, and throws for a file whose spans it cannot read whole. The import span closes at the
 * first line importing from the definitions and opens at the last line before it that is exactly the opener, every line between them an import member.
 * Any other line there, an opener reformatted onto the line of its first member or another module's import among them, leaves the generator no span it
 * may rewrite, because a span opened at another block's opener would splice that block's closing line away.
 *
 * @param lines - The class file's lines.
 */
export function generatorSpans(lines: readonly string[]): GeneratorSpans {
  const importEnd = lines.findIndex(line => IMPORT_CLOSER.test(line))

  if (importEnd === -1) {
    throw new Error('Could not find import section!')
  }

  const importStart = lines.lastIndexOf(IMPORT_OPENER, importEnd)

  if (importStart === -1 || !lines.slice(importStart + 1, importEnd).every(line => IMPORT_MEMBER.test(line))) {
    throw new Error(`The import section closing at line ${importEnd + 1} does not open with an '${IMPORT_OPENER}' line followed only by its members.`)
  }

  const propertiesStart = lines.indexOf(PROPERTIES_START, importEnd)

  if (propertiesStart === -1) {
    throw new Error('Could not find start pattern in file!')
  }

  const propertiesEnd = lines.indexOf(PROPERTIES_STOP, propertiesStart)

  if (propertiesEnd === -1) {
    throw new Error('Could not find stop pattern in file!')
  }

  return {
    imports: { start: importStart, end: importEnd },
    properties: { start: propertiesStart, end: propertiesEnd },
  }
}
