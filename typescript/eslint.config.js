import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import reactHooks from 'eslint-plugin-react-hooks';
import tokedex from './eslint/plugin.js';

// ProcessEnv has a string index signature, but literal environment names
// are still valid static properties. Keep this narrow exception from
// creating a blanket escape hatch for them.
const STATIC_ENVIRONMENT_NAME = {
  selector: "MemberExpression[computed=true][object.type='MemberExpression'][object.computed=false][object.object.name='process'][object.property.name='env'][property.type='Literal'][property.value=/^[A-Za-z_$][A-Za-z0-9_$]*$/]",
  message: 'Use dot notation for a static process.env name.',
};

// An alias of any switches the compiler off wherever it is used.
const ALIAS_OF_ANY = {
  selector: 'TSTypeAliasDeclaration > TSAnyKeyword.typeAnnotation',
  message: 'An alias of any switches the compiler off wherever it is used. Name the type the value has, or use unknown.',
};
const CAST_TO_ANY = {
  selector: ':matches(TSAsExpression, TSTypeAssertion) > TSAnyKeyword.typeAnnotation',
  message: 'A cast to any switches the compiler off. Narrow the value, or cast to the type it has.',
};
/** Ways to read a number that let a wrong one through. */
const LOOSE_READS = [{
  selector: ':matches(CallExpression[callee.name=/^parse(?:Int|Float)$/], CallExpression[callee.object.name="Number"][callee.property.name=/^parse(?:Int|Float)$/]):not([arguments.1.raw=/^(?:2|8|16)$/])',
  message: "parseInt reads '12abc' as 12 and '1.5' as 1. Use Number, and check the result with Number.isSafeInteger.",
}, {
  selector: 'LogicalExpression[operator="||"][right.raw!="0"] > CallExpression.left[callee.name="Number"]',
  message: 'This turns a value that is no number, and 0, into the default. Refuse what is no number.',
}];
const COPIED_EFFORTS = {
  selector: 'ArrayExpression:not(VariableDeclarator[id.name="REASONING_EFFORTS"] *):has(> Literal[value="low"]):has(> Literal[value="medium"]):has(> Literal[value="high"]):has(> Literal[value=/^(?:none|minimal|xhigh|max)$/])',
  message: "A copied list of efforts misses the next one. Derive it from core's REASONING_EFFORTS, leaving out what doesn't apply.",
};
const PRODUCTION_SYNTAX = [STATIC_ENVIRONMENT_NAME, ALIAS_OF_ANY, CAST_TO_ANY];

// Most rules here are errors with nothing left to fix. eslint-suppressions.json
// counts what is left of two of them, by file. What no rule here covers is held
// by count in the maintainers' repository policy.
export default [
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/.local/**', '**/.next/**', '**/frontend/out/**', '**/.wrangler/**', '.tmp/**'],
  },
  {
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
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
      'tokedex/no-task-citation': 'error',
      '@typescript-eslint/ban-ts-comment': ['error', {
        'ts-ignore': true, 'ts-nocheck': true, 'ts-expect-error': false, 'ts-check': false,
      }],
      'no-restricted-syntax': ['error', STATIC_ENVIRONMENT_NAME, ALIAS_OF_ANY],
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_', args: 'all', caughtErrorsIgnorePattern: '^_', destructuredArrayIgnorePattern: '^_', ignoreRestSiblings: true, varsIgnorePattern: '^_',
      }],
    },
  },
  {
    files: ['packages/**/src/**/*.{ts,mts,cts}', 'packages/gateway-dashboard/frontend/**/*.{ts,tsx}'],
    ignores: ['**/*.{test,test-d,fixtures}.{ts,mts,cts,tsx}', 'packages/_*/**'],
    rules: {
      '@typescript-eslint/ban-ts-comment': ['error', {
        'ts-ignore': true, 'ts-nocheck': true, 'ts-expect-error': true, 'ts-check': false,
      }],
      'no-restricted-syntax': ['error', ...PRODUCTION_SYNTAX],
    },
  },
  {
    files: ['packages/**/src/**/*.{ts,mts,cts}', 'packages/gateway-dashboard/frontend/**/*.{ts,tsx}'],
    ignores: ['**/*.{test,test-d,fixtures,generated}.{ts,mts,cts,tsx}', 'packages/_*/**'],
    rules: { 'no-restricted-syntax': ['error', ...PRODUCTION_SYNTAX, ...LOOSE_READS] },
  },
  {
    // The dashboard doesn't depend on core, and orders efforts by preference.
    files: ['packages/**/src/**/*.{ts,mts,cts}'],
    ignores: ['**/*.{test,test-d,fixtures,generated}.{ts,mts,cts,tsx}', 'packages/{_*,gateway-dashboard}/**'],
    rules: { 'no-restricted-syntax': ['error', ...PRODUCTION_SYNTAX, ...LOOSE_READS, COPIED_EFFORTS] },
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
      '@typescript-eslint/no-floating-promises': ['error', {
        // The runner awaits these, so nothing is lost by not awaiting them.
        allowForKnownSafeCalls: [{ from: 'package', package: 'node:test', name: ['describe', 'it', 'suite', 'test'] }],
      }],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      // A default covers a union's remaining members, so a switch that must stay
      // complete ends with a default that calls assertNever.
      '@typescript-eslint/switch-exhaustiveness-check': ['error', {
        considerDefaultExhaustiveForUnions: true, requireDefaultForNonUnion: true,
      }],
    },
  },
  {
    // Mistakes that reached users before, in the code that ships.
    files: ['packages/**/src/**/*.{ts,mts,cts}', 'packages/gateway-dashboard/frontend/**/*.{ts,tsx}'],
    ignores: ['**/*.{test,test-d,fixtures}.{ts,mts,cts,tsx}', 'packages/_*/**'],
    rules: {
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/return-await': ['error', 'error-handling-correctness-only'],
      // An object in a message reads as [object Object].
      '@typescript-eslint/no-base-to-string': ['error', { checkUnknown: true }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true, allowBoolean: true, allowNullish: true, allowAny: true, allowNever: true }],
      // The default order compares text, so 10 sorts before 9.
      '@typescript-eslint/require-array-sort-compare': ['error', { ignoreStringArrays: true }],
      '@typescript-eslint/use-unknown-in-catch-callback-variable': 'error',
    },
  },
  {
    // The dashboard's browser code calls only its own origin.
    files: ['packages/**/src/**/*.{ts,mts,cts}'],
    ignores: ['**/*.{test,test-d,fixtures}.{ts,mts,cts}', 'packages/_*/**'],
    rules: { 'tokedex/fetch-declares-redirect': 'error' },
  },
  {
    files: ['packages/gateway-dashboard/frontend/**/*.{ts,tsx}'],
    rules: { 'react-hooks/rules-of-hooks': 'error' },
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
      'tokedex/no-task-citation': 'error',
    },
  },
  {
    files: ['packages/gateway-dashboard/test/**/*.mjs', 'packages/gateway-dashboard/scripts/docs-screenshots.mjs'],
    rules: { 'tokedex/steady-browser-tests': 'error' },
  },
];
