import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    coverage: {
      include: ['src/**'],
      exclude: [
        'src/accessories/**',
        'src/lib/definitions/generate-definitions.ts',
        'src/lib/definitions/generator-configuration.ts',
        'src/lib/definitions/generator-spans.ts',
        'src/test-utils/**',
      ],
    },
    // The suite is the spec files under src alone. Without this directory, Vitest collects every spec file below the checkout's root, those of a git
    // worktree or a scratch copy inside the checkout among them. A path filter on the command line is matched against each file's path below src.
    dir: 'src',
    // HAPStorage tests change the working directory, which worker threads do not allow
    pool: 'forks',
    setupFiles: ['./vitest.setup.ts'],
    testTimeout: 10000,
  },
})
