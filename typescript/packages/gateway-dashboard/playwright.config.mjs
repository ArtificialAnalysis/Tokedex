// The dashboard's browser suites, each against a fresh built gateway of its
// own, which test/browser-gateways.setup.mjs starts before the run and stops
// after it; each worker of the dashboard suite has its own instead. Build
// first, from typescript/:
//
//   pnpm build:gateway-dashboard && pnpm build:refs
//   pnpm -C packages/gateway-dashboard exec playwright test [--project <suite>]
//
// A gateway prints `[gateway stall]` lines (prefixed with its suite, and with
// its worker where each worker has one) when its event loop or libuv pool
// falls behind, so a browser test that times out waiting on the gateway shows
// it beside the test. TOKEDEX_TEST_CHROMIUM names a Chromium or Chrome binary,
// optionally, and TOKEDEX_TEST_SCREENSHOTS a directory for screenshots.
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

/**
 * Each suite and the files it runs. A suite's cases build on each other, on
 * one worker against the suite's own gateway, unless it says otherwise. A run
 * hands the suites to its workers in this order, so the longest come first
 * and the run takes little longer than the longest of them.
 */
const SUITES = {
  // The workspaces suite's two phases each need a fresh installation.
  'workspaces-onboarding': { files: ['browser-user-management-workspaces.test.mjs'], grep: /@onboarding/ },
  'user-management': { files: ['browser-user-management.test.mjs'] },
  roles: { files: ['browser-user-management-roles.test.mjs'] },
  'workspaces-team': { files: ['browser-user-management-workspaces.test.mjs'], grep: /@team/ },
  alerts: { files: ['browser.user-management-alerts.test.mjs'] },
  documentation: { files: ['browser-documentation.test.mjs'] },
  'roles-snapshot': { files: ['browser-user-drawer-snapshot.test.mjs'] },
  playground: { files: ['browser-playground.test.mjs'] },
  'staged-approval': { files: ['browser-staged-approval.test.mjs'] },
  // These cases refuse browser writes and give each test its own context,
  // routes and session, so they run on every worker the run has free. One
  // gateway answers its reads on a single core, which would limit the suite,
  // so each worker has a gateway of its own.
  dashboard: { files: ['browser.test.mjs'], fullyParallel: true, gatewayPerWorker: true },
};

export default defineConfig({
  testDir: 'test',
  outputDir: 'test-results',
  // A wait that never ends fails its test, with the test named, rather than
  // holding the CI job: each action, navigation and expectation within a
  // minute, each test within two, and a run stops at six minutes (CI's run
  // normally takes under three), inside the browser job's cap in gateway.yml.
  timeout: 120_000,
  globalTimeout: 360_000,
  expect: { timeout: 60_000 },
  use: { actionTimeout: 60_000, navigationTimeout: 60_000 },
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  projects: Object.entries(SUITES).map(([name, { files, fullyParallel = false, grep, gatewayPerWorker = false }]) => ({
    name,
    testMatch: files,
    fullyParallel,
    ...(fullyParallel ? {} : { workers: 1 }),
    metadata: { gatewayPerWorker },
    grep: suiteGrep(grep),
    ...(manualTestsEnabled ? {} : { grepInvert: manualTag }),
  })),
  globalSetup: './test/browser-gateways.setup.mjs',
});
