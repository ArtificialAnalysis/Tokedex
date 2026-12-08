// Playwright Test's `test`, with the per-test context these suites were
// written against (node:test's `t`) as the `t` fixture: the browser helpers
// take it to register their clean-up and to print what they saw.
//
//   t.after(fn)          runs fn once the test body ends, first registered first;
//                        a throw fails the test, and every hook still runs
//   t.diagnostic(text)   prints text beside the test, and keeps it as an annotation
//   t.passed             in an after hook, whether the test body passed
//   t.name               the test's title
//
// A suite whose cases run on several workers at once takes the `gateway`
// fixture: a built gateway of the worker's own, started with the worker and
// stopped with it, so the workers do not wait on one gateway's single core.
//
//   gateway.base         the gateway's address
import { test as base } from '@playwright/test';

import { startGatewayProcess } from './browser-gateway-process.mjs';

export { expect } from '@playwright/test';

export const test = base.extend({
  gateway: [
    // eslint-disable-next-line no-empty-pattern -- Playwright fixtures take their dependencies destructured.
    async ({}, use, workerInfo) => {
      const suite = workerInfo.project.name;
      const gateway = startGatewayProcess(suite, `${suite} worker ${workerInfo.workerIndex}`);
      try {
        const { url } = await gateway.ready;
        await use({ base: url });
      } finally {
        await gateway.stop();
      }
    },
    { scope: 'worker' },
  ],
  // eslint-disable-next-line no-empty-pattern -- Playwright fixtures take their dependencies destructured.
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
