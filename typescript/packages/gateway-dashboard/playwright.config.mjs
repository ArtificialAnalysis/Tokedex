// The dashboard's browser suites. Each test runs against a built gateway and
// in a browser context of its own (test/node-test-context.mjs), so tests run
// in parallel, in any order. Build first, from typescript/:
//
//   pnpm build:gateway-dashboard && pnpm build:refs
//   pnpm -C packages/gateway-dashboard exec playwright test [<suite's file>] [-g '<title>']
//
// A gateway prints `[gateway stall]` lines (prefixed with its
// worker) when its event loop or libuv pool falls behind, so a browser test
// that times out waiting on the gateway shows it beside the test. A failed
// test leaves its trace in test-results/ and prints the command that runs it
// again (test/reproduce-reporter.mjs).
//
//   TOKEDEX_TEST_STRESS       a whole number: slow pages, and replies that come late and out of order (test/stress.mjs)
//   TOKEDEX_TEST_CHROMIUM     a Chromium or Chrome binary, optional
//   TOKEDEX_TEST_SCREENSHOTS  a directory for screenshots, optional
import { defineConfig } from '@playwright/test';

import { testConcurrency } from '../../vitest.concurrency.mjs';
import { manualTestsEnabled } from '../../vitest.manual.mjs';
import { stressSeed } from './test/stress.mjs';

const manualTag = /(?:^|\s)@manual(?:\s|$)/;

export default defineConfig({
  testDir: 'test',
  // One project for every suite: a worker keeps its browser and its gateway
  // process from one suite to the next, and starts new ones for a new project.
  testMatch: /\/browser[^/]*\.test\.mjs$/u,
  ...(manualTestsEnabled ? { grep: manualTag } : { grepInvert: manualTag }),
  outputDir: 'test-results',
  // A wait that never ends fails its test, with the test named, rather than
  // holding the CI job: each action, navigation and expectation within a
  // minute, each test within two, and a run stops at six minutes (CI's run
  // normally takes under three), inside the browser job's cap in gateway.yml.
  timeout: 120_000,
  globalTimeout: 360_000,
  // `toPass` has no limit of its own unless one is set here.
  expect: { timeout: 60_000, toPass: { timeout: 60_000 } },
  use: {
    actionTimeout: 60_000,
    navigationTimeout: 60_000,
    // What a failed test did, and every request and console line. Keeping each
    // page's content around every action as well slows all the tests that pass,
    // so only a stressed run does.
    trace: { mode: 'retain-on-failure', screenshots: false, snapshots: stressSeed() !== null },
    screenshot: 'only-on-failure',
    launchOptions: { executablePath: process.env.TOKEDEX_TEST_CHROMIUM },
  },
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: testConcurrency(),
  fullyParallel: true,
  reporter: [['list'], ...(process.env.CI ? [['github']] : []), ['./test/reproduce-reporter.mjs']],
});
