import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished, test } from 'vitest';

const harness = new URL('../test/user-management-harness.mjs', import.meta.url).href;
const context = new URL('../test/node-test-context.mjs', import.meta.url).href;
const playwright = fileURLToPath(new URL('../../../node_modules/@playwright/test/cli.js', import.meta.url));

// Exercise openPage through the `t` fixture the browser suites run it with
// (test/node-test-context.mjs) in a real Playwright Test run, so its body and
// after-hook failure accounting are Playwright's. The browser fixture controls
// only Playwright's public request lifecycle events.
async function scenario(t, browser, openPage, EventEmitter, mode) {
  // Playwright prints the failing source lines, so the sentinels the output
  // must never carry are built here rather than spelled out.
  const secret = ['do', 'not', 'log'].join('-');
  const context = new EventEmitter();
  const page = new EventEmitter();
  const request = (pathname) => ({
    method: () => 'GET',
    url: () => `https://${secret}-user:${secret}-password@${secret}.example${pathname}?credential=${secret}-query`,
  });
  context.addInitScript = async () => {};
  context.route = async () => {};
  context.newPage = async () => page;
  context.pages = () => [page];
  page.evaluate = async () => mode === 'csp' ? ['fixture CSP violation'] : [];
  page.unrouteAll = async () => {
    // Cleanup may both abort an old read and send a new one. Neither event
    // may alter the already-frozen failure evidence.
    context.emit('requestfailed', openBody);
    context.emit('request', request('/cleanup-only'));
  };
  context.unrouteAll = async () => {};
  context.close = async () => { console.log('fixture context closed'); };
  browser.newContext = async () => context;
  await openPage(t, browser, `https://${secret}.example`);
  const finished = request('/finished');
  const failed = request('/failed');
  const openBody = request('/body-open');
  for (const read of [finished, failed]) context.emit('request', read);
  context.emit('requestfinished', finished);
  context.emit('requestfailed', failed);
  if (mode !== 'cleanup-only') {
    context.emit('request', openBody);
    // Headers arrived, but the response body has not finished.
    context.emit('response', { request: () => openBody });
  }
  if (mode === 'render') page.emit('pageerror', new Error('fixture render error'));
  if (mode === 'diagnostic-throws') t.diagnostic = () => { throw new Error(['fixture', 'diagnostic', 'error'].join(' ')); };
  if (['body', 'cleanup-only', 'diagnostic-throws'].includes(mode)) throw new Error('fixture body failure');
}

for (const mode of ['pass', 'body', 'render', 'csp', 'cleanup-only', 'diagnostic-throws']) {
  test(`pending request diagnostics: ${mode}`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'user-management-harness-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    writeFileSync(join(directory, 'playwright.config.mjs'), `export default { testDir: '.', testMatch: 'scenario.spec.mjs', outputDir: 'results', reporter: 'list', workers: 1, retries: 0 };\n`);
    writeFileSync(join(directory, 'scenario.spec.mjs'), `
      import { EventEmitter } from 'node:events';
      import { test as browserTest } from ${JSON.stringify(context)};
      import { openPage } from ${JSON.stringify(harness)};
      // A browser of the test's own making, so none is launched.
      const test = browserTest.extend({ browser: [async ({}, use) => use({ contexts: () => [] }), { scope: 'worker' }] });
      test(${JSON.stringify(mode)}, ({ t, browser }) => (${scenario})(t, browser, openPage, EventEmitter, ${JSON.stringify(mode)}));
    `);
    const env = { ...process.env, NODE_OPTIONS: '', FORCE_COLOR: '0' };
    const result = spawnSync(process.execPath, [playwright, 'test', '--config', join(directory, 'playwright.config.mjs')], { cwd: directory, env, encoding: 'utf8' });
    assert.equal(result.status, mode === 'pass' ? 0 : 1, result.stdout + result.stderr);
    assert.match(result.stdout, /fixture context closed/);
    assert.doesNotMatch(result.stdout + result.stderr, /do-not-log|fixture diagnostic error/);
    const diagnostics = [...result.stdout.matchAll(/pending browser requests: (\[.*\])/g)];
    if (['body', 'render', 'csp'].includes(mode)) {
      assert.equal(diagnostics.length, 1, result.stdout);
      const [pending] = JSON.parse(diagnostics[0][1]);
      assert.deepEqual(Object.keys(pending).sort(), ['ageMs', 'method', 'pathname']);
      assert.equal(pending.method, 'GET');
      assert.equal(pending.pathname, '/body-open');
      assert.ok(Number.isFinite(pending.ageMs) && pending.ageMs >= 0);
      assert.equal(JSON.parse(diagnostics[0][1]).length, 1, 'finished and failed requests were removed');
    } else {
      assert.equal(diagnostics.length, 0, result.stdout);
    }
    if (['body', 'cleanup-only', 'diagnostic-throws'].includes(mode)) assert.match(result.stdout, /fixture body failure/);
    if (mode === 'render') assert.match(result.stdout, /no uncaught render or runtime errors/);
    if (mode === 'csp') assert.match(result.stdout, /no Content-Security-Policy violations/);
  });
}
