import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { describe, expect, it } from 'vitest'

// The repository's root, where the child process resolves the source and tsx.
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))

// The Tier event's sentence, carrying a percent sign alone and the marks a format string would read.
const SENTENCE = 'The synthetic tier ran at 100% of its peak, past the marks %s, %o and %%.'

/* The child's script: it imports the debug module, which attaches its printers as it loads, attaches them a second time, publishes one event on the Tier
 * channel and one on the MultiTier channel, and writes to its standard output whether each channel has a subscriber.
 */
const SCRIPT = [
  'import { attachDebugPrinters, debugChannel } from \'./src/lib/camera/diagnostics/debugChannels.ts\'',
  'attachDebugPrinters()',
  'const tier = debugChannel(\'HAP-NodeJS:Camera:Tier\')',
  'const multiTier = debugChannel(\'HAP-NodeJS:Camera:MultiTier\')',
  `tier.publish({ kind: 'peak-passed', sentence: ${JSON.stringify(SENTENCE)} })`,
  'multiTier.publish({ kind: \'packet-sent\', sentence: \'The synthetic multi-tier session sent a packet.\' })',
  'process.stdout.write(JSON.stringify({ multiTier: multiTier.hasSubscribers, tier: tier.hasSubscribers }))',
].join('\n')

/* Runs the script in a child process of the Node line the suite runs on, its environment built from nothing but the path, tsx's cache turned off so it
 * writes nothing, and the DEBUG setting given. Neither the shell's own DEBUG nor its color settings reach it.
 */
async function run(debug?: string): Promise<{ stderr: string, stdout: string }> {
  const env: Record<string, string | undefined> = { PATH: process.env.PATH, TSX_DISABLE_CACHE: '1' }

  if (debug !== undefined) {
    env.DEBUG = debug
  }

  return await promisify(execFile)(process.execPath, [
    '--import',
    'tsx',
    '--input-type=module',
    '-e',
    SCRIPT,
  ], { cwd: ROOT, env })
}

describe('attachDebugPrinters', () => {
  it('prints each event of a name the DEBUG setting turned on at the load once, its sentence after the name with every percent sign as itself, and '
    + 'subscribes to no other name, nor to any with no DEBUG setting', async () => {
    const [on, off] = await Promise.all([
      run('HAP-NodeJS:Camera:Tier'),
      run(),
    ])

    expect(on.stderr.split(`HAP-NodeJS:Camera:Tier ${SENTENCE}\n`).length - 1).toBe(1)
    expect(on.stderr).not.toContain('multi-tier')
    expect(JSON.parse(on.stdout)).toEqual({ multiTier: false, tier: true })
    expect(off).toEqual({
      stderr: '',
      stdout: JSON.stringify({ multiTier: false, tier: false }),
    })
  }, 60000)
})
