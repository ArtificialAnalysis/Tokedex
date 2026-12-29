import { RuleTester } from 'eslint';
import { test } from 'vitest';
import rule from './steady-browser-tests.js';

const ruleTester = new RuleTester({ languageOptions: { ecmaVersion: 'latest', sourceType: 'module' } });

test('flags what reads the page once, waits for something that may never come, runs on too soon or leans on another test', () => {
  ruleTester.run('steady-browser-tests', rule, {
    valid: [
      "const context = await browser.newContext({ reducedMotion: 'reduce', viewport });",
      'const page = await context.newPage();',
      'await expect(rows).toHaveCount(1);',
      'const total = await rows.count();',
      'const total = await rows.count(); await more.click(); await expect(rows).toHaveCount(total + 1);',
      'let shown = await rows.count(); assert.equal(shown, 1);',
      "await page.waitForURL((url) => url.pathname === '/account/');",
      'assert.equal(await response.status(), 200);',
      "await page.keyboard.press('ControlOrMeta+C');",
      "await page.evaluate(() => localStorage.getItem('theme'));",
      'await waitInPage(page, "become idle", idleInPage);',
      "await expect.poll(async () => (await list.allInnerTexts()).length).toBe(1);",
      'await expect(async () => assert.equal(await box.inputValue(), await other.inputValue())).toPass();',
      'await page.evaluate(() => { document.querySelector("button").click(); });',
      'const opened = page.waitForEvent("popup"); await link.click(); await opened;',
      "await page.route('**/me', (route) => route.fallback());",
      'expect(created).toBe(1);',
      "test.describe.configure({ mode: 'parallel' });",
      "test.beforeEach(async () => {});",
      "let page; test.beforeEach(async () => { page = await open(); });",
      "test('reads', async () => { let rows; rows = 1; });",
    ],
    invalid: [
      { code: 'await browser.newContext();', errors: [{ messageId: 'motion' }] },
      { code: 'await browser.newPage({ viewport });', errors: [{ messageId: 'motion' }] },
      { code: "await page.waitForLoadState('networkidle');", errors: [{ messageId: 'idle' }] },
      { code: "await page.goto(url, { waitUntil: 'networkidle' });", errors: [{ messageId: 'idle' }] },
      { code: 'await page.waitForTimeout(500);', errors: [{ messageId: 'fixed' }] },
      { code: "await page.keyboard.press('Control+C');", errors: [{ messageId: 'key' }] },
      { code: 'assert.equal(await page.getByRole("row").count(), 1);', errors: [{ messageId: 'read' }] },
      { code: 'async () => { const rows = await list.allInnerTexts(); assert.equal(rows.length, 1); }', errors: [{ messageId: 'read' }] },
      { code: "const rows = await list.allInnerTexts(); assert.ok(rows.includes('a'));", errors: [{ messageId: 'read' }] },
      { code: "await page.waitForURL('**/account/');", errors: [{ messageId: 'address' }] },
      { code: 'await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));', errors: [{ messageId: 'frame' }] },
      { code: 'assert.ok(await save.isDisabled());', errors: [{ messageId: 'read' }] },
      { code: 'expect(await rows.count()).toBe(1);', errors: [{ messageId: 'read' }] },
      { code: "page.getByRole('button').click();", errors: [{ messageId: 'unawaited' }] },
      { code: "page.goto('/');", errors: [{ messageId: 'unawaited' }] },
      { code: 'expect(rows).not.toHaveCount(1);', errors: [{ messageId: 'unawaited' }] },
      { code: 'expect.poll(() => rows.count()).toBe(1);', errors: [{ messageId: 'unawaited' }] },
      { code: "await page.route('**/me', (route) => route.continue());", errors: [{ messageId: 'handled' }] },
      { code: "test.describe.configure({ mode: 'serial' });", errors: [{ messageId: 'order' }] },
      { code: 'test.beforeAll(async () => {});', errors: [{ messageId: 'order' }] },
      { code: "let account; ownerTest('signs in', async () => { account = await create(); });", errors: [{ messageId: 'shared' }] },
      { code: 'await chromium.launch();', filename: 'browser.test.mjs', errors: [{ messageId: 'launch' }] },
    ],
  });
});
