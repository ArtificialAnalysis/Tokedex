// The Vitest preset every converted package's `vitest.config.ts` merges, and
// the root `vitest.config.ts` runs all of them through.
//
// It keeps what the node:test runner gave each file: its own process, the
// hermeticity guards of `packages/gateway/src/test-setup.fixtures.ts`.
// Workspace packages are imported through their built `dist`, as
// before, and Node loads them natively, so a test and the code under it share
// one instance of each package.
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig, mergeConfig, type ViteUserConfig } from 'vitest/config';

import { manualVitestOptions } from './vitest.manual.mjs';

export const TYPESCRIPT_ROOT = dirname(fileURLToPath(import.meta.url));

const truthy = (value: string | undefined): boolean => value !== undefined && value !== '' && value !== '0' && value !== 'false';

/** The `AA_TEST_CONCURRENCY` worker cap: unset is Vitest's default; anything but a positive integer is refused. */
export function testConcurrency(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const configured = env.AA_TEST_CONCURRENCY;
  if (configured === undefined) return undefined;
  if (!/^[1-9]\d*$/u.test(configured) || !Number.isSafeInteger(Number(configured))) {
    throw new Error('AA_TEST_CONCURRENCY must be a positive integer');
  }
  return Number(configured);
}

// Built workspace packages (`packages/*/dist`, `packages/providers/*/dist`) run
// natively, as under node:test. The ports conformance entry stays with Vitest,
// so its `node:test` import reaches the alias below.
const WORKSPACE_DIST = /\/typescript\/packages\/(?:providers\/)?[^/]+\/dist\/(?!conformance\/)/;

const concurrency = testConcurrency();
const retryReporter = join(TYPESCRIPT_ROOT, 'scripts/flaky-retry-reporter.ts');
const githubActionsReporter: ['github-actions', { displayAnnotations: boolean }] = ['github-actions', { displayAnnotations: false }];

/** Options of the whole run, which the root config of a run sets (with projects, the root `vitest.config.ts`). */
export const runOptions = {
  ...manualVitestOptions,
  ...(concurrency === undefined ? {} : { maxWorkers: concurrency }),
  passWithNoTests: false,
  // A test's own annotations (node:test diagnostics, before) stay in the log
  // rather than becoming notices on the pull request's files.
  reporters: [
    'default',
    ...(truthy(process.env.GITHUB_ACTIONS) ? [githubActionsReporter] : []),
    ...(process.env.GITHUB_STEP_SUMMARY ? [retryReporter] : []),
  ],
} satisfies NonNullable<ViteUserConfig['test']>;

export const sharedConfig: ViteUserConfig = defineConfig({
  resolve: {
    alias: [{ find: /^node:test$/, replacement: join(TYPESCRIPT_ROOT, 'vitest.node-test.ts') }],
  },
  test: {
    ...runOptions,
    // One process per file, as node:test ran them.
    pool: 'forks',
    isolate: true,
    testTimeout: 0,
    hookTimeout: 0,
    includeTaskLocation: true,
    setupFiles: [join(TYPESCRIPT_ROOT, 'packages/gateway/src/test-setup.fixtures.ts')],
    server: { deps: { external: [WORKSPACE_DIST] } },
  },
});

/**
 * A test project on the shared preset: `name` for `--project`, test files
 * matched by `include` under `root`. `overrides` merges last.
 */
export function defineTestProject(name: string, root: string, include: string[], overrides: ViteUserConfig = {}): ViteUserConfig {
  return mergeConfig(mergeConfig(sharedConfig, defineConfig({ root, test: { name, include } })), overrides);
}

/**
 * A package's Vitest config: the shared preset, the package's `src/**\/*.test.ts`
 * files, and its package name as the project name (`--project @tokedex/ports`).
 * `overrides` merges last.
 */
export function definePackageConfig(configUrl: string, overrides: ViteUserConfig = {}): ViteUserConfig {
  const root = dirname(fileURLToPath(configUrl));
  let name = relative(TYPESCRIPT_ROOT, root);
  try {
    name = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: string }).name ?? name;
  } catch {
    // A test-only project without a manifest is named by its directory.
  }
  return defineTestProject(name, root, ['src/**/*.test.ts'], overrides);
}
