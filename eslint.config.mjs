import antfu from '@antfu/eslint-config'

// Every debug line goes through the writer of the library's own module. The package named `debug` stays installed with its types through other packages,
// and an import of it would resolve, typecheck and print past every debug channel. Every entry below that restricts imports carries this path, because a
// later entry's options replace those of an earlier one that matches the same file.
const DEBUG_IMPORT = { message: 'Write a debug line through debugLines of src/lib/util/debug.ts.', name: 'debug' }

export default antfu(
  {
    ignores: ['dist', 'dist-spec', 'docs'],
    rules: {
      'antfu/consistent-list-newline': 'off',
      'curly': ['error'],
      'format/prettier': 'off',
      'import/extensions': 'off',
      'import/order': 'off',
      'jsdoc/check-alignment': 'error',
      'jsdoc/check-line-alignment': 'error',
      'new-cap': 'off',
      // HAP-NodeJS has no logger of its own; the console is where its warnings are meant to go
      'no-console': 'off',
      // The disposal stack globals arrive with Node 24 and the library shares its process with every plugin, which is why every site imports the internal stacks by
      // name. The preset's own restrictions stay beside them, because this entry replaces its list.
      'no-restricted-globals': [
        'error',
        { message: 'Use `globalThis` instead.', name: 'global' },
        { message: 'Use `globalThis` instead.', name: 'self' },
        { message: 'Import DisposableStack from src/lib/util/disposableStack.ts, because Node 22 has no such global.', name: 'DisposableStack' },
        { message: 'Import AsyncDisposableStack from src/lib/util/asyncDisposableStack.ts, because Node 22 has no such global.', name: 'AsyncDisposableStack' },
        { message: 'Import SuppressedError from src/lib/util/disposableStack.ts, because Node 22 has no such global.', name: 'SuppressedError' },
      ],
      'no-undef': 'error',
      'perfectionist/sort-exports': 'error',
      'perfectionist/sort-imports': [
        'error',
        {
          groups: [
            ['type-builtin', 'type-external', 'type-internal'],
            ['type-parent', 'type-sibling', 'type-index'],
            'builtin',
            'external',
            'internal',
            ['parent', 'sibling', 'index'],
            'side-effect',
            'unknown',
          ],
          internalPattern: ['^@/.*'],
          order: 'asc',
          type: 'natural',
          newlinesBetween: 1,
        },
      ],
      'perfectionist/sort-named-exports': 'error',
      'perfectionist/sort-named-imports': 'error',
      'quotes': ['error', 'single'],
      'sort-imports': 'off',
      'style/brace-style': ['error', '1tbs'],
      'style/quote-props': ['error', 'consistent-as-needed'],
      // a list in parentheses stays as written: the rule knows no line width, and joins an argument list that wraps under its call into one line of any length
      'style/list-style': [
        'error',
        {
          overrides: { '()': 'off' },
        },
      ],
      // the events of the EventEmitter classes are typed with an interface of the same name as the class
      'ts/no-unsafe-declaration-merging': 'off',
      // a public library: exported functions and methods declare their types
      'ts/explicit-module-boundary-types': 'error',
      // method signatures are deliberate in a public API: the property form checks parameters more strictly,
      // so rewriting them would break plugins that implement these interfaces with narrower parameter types
      'ts/method-signature-style': 'off',
      // it puts `new` in front of any call whose name ends in Error, which turned calls to the
      // IsKnownHAPStatusError() function into objects that are always truthy
      'unicorn/throw-new-error': 'off',
      // the event enums are declared after the interfaces that describe their listeners, as before
      'ts/no-use-before-define': [
        'error',
        {
          classes: false,
          enums: false,
          functions: false,
          variables: true,
        },
      ],
      // A `using` binding that nothing reads after its declaration is still used: its scope's end disposes what it holds.
      'unused-imports/no-unused-vars': [
        'error',
        { caughtErrors: 'none', ignoreUsingDeclarations: true },
      ],
    },
    typescript: true,
    formatters: {
      markdown: true,
    },
  })
  .append({
    files: ['**/*.md'],
    rules: {
      'jsdoc/check-alignment': 'off',
      'jsdoc/check-line-alignment': 'off',
      'markdown/fenced-code-language': 'off',
      'markdown/require-alt-text': 'off',
      'perfectionist/sort-exports': 'off',
      'perfectionist/sort-imports': 'off',
      'perfectionist/sort-named-exports': 'off',
      'perfectionist/sort-named-imports': 'off',
    },
  })
  .append({
    // A code sample in a guide shows a few lines of a plugin: the names around them are the reader's own, and its lines are laid out to be read.
    files: ['guides/**/*.md/**'],
    rules: {
      'antfu/reasonable-newline': 'off',
      'no-undef': 'off',
      'node/prefer-global/buffer': 'off',
      'unused-imports/no-unused-vars': 'off',
    },
  })
  .append({
    files: ['src/**/*.spec.ts'],
    // The plugin behind the `test` rules takes a row for a test where its `it` comes from a module it knows, which is Vitest's alone until this setting names one
    // more. The setting's name is the plugin's own.
    settings: {
      vitest: {
        vitestImports: ['node:test'],
      },
    },
    rules: {
      // What counts as a row's check: a member of `assert`, a helper a spec names for what it asserts, a function the assertion bound's spec takes by name, and by
      // `*.assert` a check of the row's own context, as context.assert.equal or t.assert.snapshot. testRequestResponse() makes its own assertions on the HAP response.
      'test/expect-expect': [
        'error',
        {
          assertFunctionNames: [
            'assert*',
            '*.assert',
            'deepEqual',
            'equal',
            'match',
            'ok',
            'testRequestResponse',
          ],
        },
      ],
      'test/no-commented-out-tests': 'error',
      'test/no-disabled-tests': 'warn',
      'test/no-focused-tests': 'error',
      'test/no-identical-title': 'error',
      // The specs run on Node's own test runner, whose import the preset refuses in a spec.
      'test/no-import-node-test': 'off',
      'test/no-mocks-import': 'error',
      'test/padding-around-before-each-blocks': 'error',
      'test/padding-around-after-each-blocks': 'error',
      'test/padding-around-describe-blocks': 'error',
      'test/padding-around-test-blocks': 'error',
      // a describe block is often named after a class (HAPServer), and a test after a request or a constant (GET, ADD_PAIRING).
      // The autofix of this rule turned those into "hAPServer" and "gET", so such names are left alone
      'test/prefer-lowercase-title': [
        'error',
        {
          allowedPrefixes: [
            'ADD_PAIRING',
            'GET',
            'POST',
            'PUT',
            'REMOVE_PAIRING',
          ],
          ignore: ['describe'],
        },
      ],
      'test/valid-describe-callback': 'error',
      // A row whose title a second place reads takes it from a constant, which the rule accepts under this option alone.
      'test/valid-title': [
        'error',
        { allowArguments: true },
      ],
    },
  })
  .append({
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [DEBUG_IMPORT],
        },
      ],
    },
  })
  .append({
    // The number-based 64-bit helpers lose precision above 2^53, which is why none of these modules reaches them: the Camera Capabilities codecs carry every uint64 wire
    // value as a bigint, the MP4 box readers carry decode times as bigints, the recording modules carry sequence numbers, key numbers and session identifiers
    // as bigints, the camera session helpers hold the sessions that carry those values, the SRTP context keeps its packet index exact as Numbers and reaches
    // none of these helpers, the multi-tier stream management carries every session value as a Number or a Buffer and reaches no number-based 64-bit helper,
    // the WebRTC stream management hands SFrame key IDs to its delegate as the bigints the codecs decode, the DER writer takes every INTEGER as a bigint, the
    // NTP conversion answers its 64-bit fixed-point time as a bigint, and the recording provisioning record keeps the Camera Key's number and its high-water
    // marks as bigints.
    files: [
      'src/lib/camera/capabilities/**/*.ts',
      'src/lib/camera/mp4/**/*.ts',
      'src/lib/camera/recording/**/*.ts',
      'src/lib/camera/session/**/*.ts',
      'src/lib/camera/srtp/**/*.ts',
      'src/lib/camera/MultiTierStreamManagement.ts',
      'src/lib/camera/WebRTCStreamManagement.ts',
      'src/lib/util/der.ts',
      'src/lib/util/ntp.ts',
      'src/lib/model/RecordingProvisioning.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [DEBUG_IMPORT],
          patterns: [
            {
              regex: '(?:^|/)util/tlv\\.js$',
              importNames: ['readUInt64LE', 'readVariableUIntLE', 'writeVariableUIntLE'],
              message: 'Read and write 64-bit integers as bigint through readBigUInt64LE and writeBigUInt64LE.',
            },
            {
              regex: '(?:^|/)util/hapCrypto\\.js$',
              importNames: ['writeUInt64LE'],
              message: 'Write 64-bit integers as bigint through writeBigUInt64LE from tlv.js.',
            },
            {
              regex: '(?:^|/)util/time\\.js$',
              importNames: ['epochMillisFromMillisSince2001_01_01Buffer'],
              message: 'Read 64-bit integers as bigint through readBigUInt64LE from tlv.js.',
            },
            {
              regex: '(?:^|/)datastream/(?:index|DataStreamParser)\\.js$',
              importNames: ['Int64'],
              message: 'Carry 64-bit integers as bigint, which Int64 cannot hold exactly.',
            },
          ],
        },
      ],
    },
  })
  .append({
    // Every characteristic update the library makes itself goes through the guarded update, which reports a change listener's throw as the characteristic's
    // warning and returns. The classes that define the update and the guarded update itself make the bare call, and so does a generated service constructor,
    // whose Name it writes on a service no listener can hold yet. The preset's own restrictions stay beside this one, because this entry replaces its list.
    files: ['src/lib/**/*.ts'],
    ignores: [
      'src/lib/**/*.spec.ts',
      'src/lib/Characteristic.ts',
      'src/lib/definitions/ServiceDefinitions.ts',
      'src/lib/Service.ts',
      'src/lib/util/guardedUpdate.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        'TSEnumDeclaration[const=true]',
        'TSExportAssignment',
        {
          selector: 'CallExpression[callee.property.name=/^(updateValue|updateCharacteristic|sendEventNotification)$/]',
          message: 'Update a characteristic through guardedUpdate or guardedEventNotification, which report a change listener\'s throw as its warning.',
        },
      ],
    },
  })
  .append({
    // A constant set and the type derived from it share one name, which this rule reads as a redeclaration. The rule is off only where the library declares
    // such a set, and stays on for every other file.
    files: ['src/lib/camera/capabilities/**/*.ts', 'src/lib/camera/recording/clipPackaging.ts', 'src/lib/lock/AccessCodeManagement.ts'],
    rules: {
      'ts/no-redeclare': 'off',
    },
  })
  .append({
    files: ['package.json'],
    rules: {
      // npm reads `files` in order and a negated entry keeps a file out only when it comes after the entry it narrows, which is why negated entries come last.
      'jsonc/sort-array-values': [
        'error',
        {
          order: [
            {
              order: { type: 'asc' },
              valuePattern: '^[^!]',
            },
            {
              order: { type: 'asc' },
              valuePattern: '^!',
            },
          ],
          pathPattern: '^files$',
        },
      ],
    },
  })
