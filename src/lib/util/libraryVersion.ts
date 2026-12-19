import { readFileSync } from 'node:fs'

// The package's version, read once as the module loads. No later caller reads the package file.
const VERSION = (JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }).version

/**
 * The library's version, as its package states it.
 * @returns The SemVer version string.
 */
export function libraryVersion(): string {
  return VERSION
}
