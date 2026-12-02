import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import reactHooks from 'eslint-plugin-react-hooks';
import tokedex from './eslint/plugin.js';

// The TypeScript rules stay deliberately narrow: request contexts may not
// carry fetch, and known static properties use dot notation. The plugins also
// keep pre-existing `eslint-disable` directives resolvable; unused-directive
// reporting stays off because those directives predate this config.
export default [
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/.local/**', '**/.next/**', '**/frontend/out/**', '**/.wrangler/**', '.tmp/**'],
  },
  {
    linterOptions: {
      reportUnusedDisableDirectives: 'off',
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
      'react-hooks': reactHooks,
      'tokedex': tokedex,
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', {
        disallowTypeAnnotations: true,
        prefer: 'type-imports',
      }],
      'tokedex/no-request-context-fetch': 'error',
      // ProcessEnv has a string index signature, but literal environment names
      // are still valid static properties. Keep this narrow exception from
      // creating a blanket escape hatch for them.
      'no-restricted-syntax': ['error', {
        selector: "MemberExpression[computed=true][object.type='MemberExpression'][object.computed=false][object.object.name='process'][object.property.name='env'][property.type='Literal'][property.value=/^[A-Za-z_$][A-Za-z0-9_$]*$/]",
        message: 'Use dot notation for a static process.env name.',
      }],
    },
  },
  {
    // Type information distinguishes a known static member from an opaque
    // string-indexed provider payload. The lint-only project covers every
    // maintained TypeScript input, including scripts and fixtures that belong
    // to no build project.
    files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.eslint.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/dot-notation': ['error', {
        allowIndexSignaturePropertyAccess: true,
        allowKeywords: true,
      }],
    },
  },
  {
    // The SDK's public files: what a caller hovers over in an editor.
    files: ['packages/sdk/src/router.ts', 'packages/sdk/src/batch.ts', 'packages/sdk/src/chat.ts'],
    rules: {
      'tokedex/require-public-jsdoc': 'error',
    },
  },
  {
    // Core, which the SDK re-exports.
    files: ['packages/core/src/**/*.ts'],
    ignores: ['**/*.test.ts', '**/*.test-d.ts'],
    rules: {
      'tokedex/require-public-jsdoc': 'error',
    },
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    plugins: { 'tokedex': tokedex },
    rules: {
      'tokedex/no-request-context-fetch': 'error',
    },
  },
];
