// Playwright Test's `test` for the dashboard's browser suites. It gives each
// test a browser and a gateway nothing else has touched, so a test passes
// alone, in any order and beside any other.
//
//   gateway       a fresh install of the built gateway, the test's own:
//                 `base`, `masterKey`, `config` (its sign-in discovery) and,
//                 for the Playground suite, `playgroundModel`. A suite that
//                 needs more than a fresh install says so once:
//                 `test.use({ gatewayKind: 'playground' })`. `seeded` below
//                 gives it an account or keys before the test begins
//   browser       Playwright's, slowed when the run asks for it (stress.mjs),
//                 and each page says when it has settled and is resized once
//                 `setViewportSize` returns (settled.mjs). A test that leaves a
//                 context open in it fails
//   t             the per-test context these suites were written against
//                 (node:test's `t`):
//     t.after(fn)          runs fn once the test body ends, first registered first;
//                          a throw fails the test, and every hook still runs
//     t.diagnostic(text)   prints text beside the test, and keeps it as an annotation
//     t.passed             in an after hook, whether the test body passed
//     t.name               the test's title
//
// `readOnlyTest` shares one gateway among a worker's tests in a row instead,
// for a suite whose pages change nothing in it, and fails a test that does.
import { test as base } from '@playwright/test';

import { gatewayHost } from './browser-gateway-process.mjs';
import { awaitResizes, watchReads } from './settled.mjs';
import { stress, stressSeed } from './stress.mjs';

export { expect } from '@playwright/test';

export const test = base.extend({
  gatewayHost: [
    async ({}, use, workerInfo) => {
      const host = gatewayHost(`worker ${workerInfo.workerIndex}`);
      try {
        await use(host);
      } finally {
        await host.end();
      }
    },
    { scope: 'worker' },
  ],
  /** What the test's gateway has beyond a fresh install (`startBrowserGateway`). */
  gatewayKind: [undefined, { option: true }],
  gatewaySeed: async ({}, use) => use(undefined),
  gateway: async ({ gatewayHost: host, gatewayKind: kind, gatewaySeed: seed }, use) => {
    try {
      await use(await host.start({ kind, seed }));
    } finally {
      await host.stop();
    }
  },
  browser: [
    async ({ browser }, use) => {
      const seed = stressSeed();
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options) => {
        const context = await newContext(options);
        if (seed !== null) await stress(context, `${seed + base.info().repeatEachIndex} ${base.info().title}`);
        await watchReads(context);
        awaitResizes(context);
        return context;
      };
      await use(browser);
    },
    { scope: 'worker' },
  ],
  closedContexts: [
    async ({ browser }, use) => {
      await use();
      const left = browser.contexts();
      await Promise.all(left.map((context) => context.close()));
      base.expect(left.length, 'browser contexts the test left open, which would run on into the next one').toBe(0);
    },
    { auto: true },
  ],
  t: async ({}, use, testInfo) => {
    const hooks = [];
    const context = {
      after(hook) {
        hooks.push(hook);
      },
      diagnostic(message) {
        console.log(`# ${message}`);
        testInfo.annotations.push({ type: 'diagnostic', description: String(message) });
      },
      get passed() {
        return testInfo.status === 'passed';
      },
      get name() {
        return testInfo.title;
      },
    };
    await use(context);
    const errors = [];
    for (const hook of hooks) {
      try {
        await hook();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} after hooks failed`);
  },
});

/**
 * `test` on a gateway that `seed(gateway)` has already put something in:
 * accounts, keys, a workspace. What it answers is the gateway's `seeded`. It
 * runs once a worker, and each test starts from a copy of what it left, so it
 * may take its time.
 */
export const seeded = (test, seed) => test.extend({ gatewaySeed: async ({}, use) => use(seed) });

export const readOnlyTest = test.extend({
  gateway: async ({ gatewayHost: host }, use) => {
    await use(await host.start({ share: true }));
    base.expect(await host.changes(), 'what the test changed in a gateway it shares; one that changes something needs `test`').toEqual([]);
  },
});
