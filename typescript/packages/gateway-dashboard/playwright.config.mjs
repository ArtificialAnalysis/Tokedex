// The dashboard's browser suites, each against a fresh built gateway of its
// own, which test/browser-gateways.setup.mjs starts before the run and stops
// after it. Build first, from typescript/:
//
//   pnpm build:gateway-dashboard && pnpm build:refs
//   pnpm -C packages/gateway-dashboard exec playwright test [--project <suite>]
//
// A gateway prints `[gateway stall]` lines (prefixed with its suite) when its
// event loop or libuv pool falls behind, so a browser test that times out
// waiting on the gateway shows it beside the test. TOKEDEX_TEST_CHROMIUM names
// a Chromium or Chrome binary, optionally, and TOKEDEX_TEST_SCREENSHOTS a
// directory for screenshots.
import { randomUUID } from 'node:crypto';

import { defineConfig } from '@playwright/test';

import { manualTestsEnabled } from '../../vitest.manual.mjs';

// One master key for every gateway of the run. The config is evaluated again
// in each worker, which inherits this process's environment, so it is chosen once.
process.env.TOKEDEX_TEST_MASTER_KEY ??= `browser-test-master-${randomUUID()}`;

const manualTag = /(?:^|\s)@manual(?:\s|$)/;

function suiteGrep(grep) {
  if (!manualTestsEnabled) return grep;
  return grep === undefined ? manualTag : new RegExp(`(?=.*(?:${grep.source}))(?=.*${manualTag.source})`, grep.flags);
}

/** Each suite, with a gateway of its own, and the files it runs. */
const SUITES = {
  // These cases refuse browser writes and give each test its own context,
  // routes and session, so they run two at a time on the same gateway.
  dashboard: { files: ['browser.test.mjs'], fullyParallel: true, workers: 2 },
  'user-management': { files: ['browser-user-management.test.mjs'] },
  alerts: { files: ['browser.user-management-alerts.test.mjs'] },
  documentation: { files: ['browser-documentation.test.mjs'] },
  roles: { files: ['browser-user-management-roles.test.mjs'] },
  'roles-snapshot': { files: ['browser-user-drawer-snapshot.test.mjs'] },
  // The workspaces suite's two phases each need a fresh installation.
  'workspaces-onboarding': { files: ['browser-user-management-workspaces.test.mjs'], grep: /@onboarding/ },
  'workspaces-team': { files: ['browser-user-management-workspaces.test.mjs'], grep: /@team/ },
  playground: { files: ['browser-playground.test.mjs'] },
};

export default defineConfig({
  testDir: 'test',
  outputDir: 'test-results',
  // A wait that never ends fails its test rather than holding the CI job, and a
  // run stops at four minutes (a CI shard normally takes about two).
  timeout: 120_000,
  globalTimeout: 240_000,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  projects: Object.entries(SUITES).map(([name, { files, fullyParallel = false, workers = 1, grep }]) => ({
    name,
    testMatch: files,
    fullyParallel,
    workers,
    grep: suiteGrep(grep),
    ...(manualTestsEnabled ? {} : { grepInvert: manualTag }),
  })),
  globalSetup: './test/browser-gateways.setup.mjs',
});
