// The embedded manual against a disposable, built gateway, never Next dev.
// Public-reading tests use fresh browser contexts and no credentials. The one
// signed-in test exchanges the supplied master key through the real auth plane.
// The shared harness refuses model writes and other origins, so no provider is
// reached. Run after a build with TOKEDEX_TEST_URL, TOKEDEX_TEST_MASTER_KEY,
// and optionally TOKEDEX_TEST_CHROMIUM, like the other dashboard suites.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from './node-test-context.mjs';
import { chromium } from 'playwright';
import { chooseTheme, cspViolations, detectUserManagement, masterKeySession, openPage, themeControl } from './user-management-harness.mjs';

const base = process.env.TOKEDEX_TEST_URL_DOCUMENTATION;
if (!base) throw new Error('TOKEDEX_TEST_URL_DOCUMENTATION is unset: run this suite with Playwright (playwright.config.mjs), which starts the disposable built gateway');
const key = process.env.TOKEDEX_TEST_MASTER_KEY;
if (!key) throw new Error('Set TOKEDEX_TEST_MASTER_KEY to its master key');
const config = await detectUserManagement(base);
const operationalPath = /^\/(?:auth|control|observability|v1)(?:\/|$)/;

let browser;
test.beforeAll(async () => {
  browser = await chromium.launch({ executablePath: process.env.TOKEDEX_TEST_CHROMIUM });
});
test.afterAll(async () => browser?.close());

async function publicPage(t) {
  const page = await openPage(t, browser, base);
  const operationalRequests = [];
  page.on('request', (request) => {
    if (operationalPath.test(new URL(request.url()).pathname)) operationalRequests.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  t.after(() => assert.deepEqual(operationalRequests, [], 'reading the manual makes no auth, control, observability or inference requests'));
  return page;
}

async function openGuide(page, slug, title) {
  const response = await page.goto(new URL(`/docs/${slug}/`, base).href);
  assert.equal(response.status(), 200, 'an article is directly reachable without sign-in');
  await page.getByRole('heading', { name: title, exact: true, level: 1 }).waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(await page.getByRole('heading', { name: /Sign in/, level: 1 }).count(), 0);
  return response;
}

async function noHorizontalOverflow(page) {
  const dimensions = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth }));
  assert.ok(dimensions.document <= dimensions.viewport + 1, `document width ${dimensions.document} fits viewport ${dimensions.viewport}`);
}

test('a Node upgrade link opens the matching instructions without changing the saved platform', async ({ t }) => {
  const page = await publicPage(t);
  const runWith = page.getByRole('radiogroup', { name: 'Run with' });
  const npm = runWith.getByRole('radio', { name: 'npm', checked: true });
  await page.goto(new URL('/docs/upgrades/?platform=npm#with-the-cli-on-node', base).href);
  await npm.waitFor();
  await page.locator('#with-the-cli-on-node').waitFor();
  assert.ok(await page.locator('.docs-prose pre').filter({ hasText: 'gateway_admin catalogue check' }).count() > 0);
  await runWith.getByRole('radio', { name: 'Docker' }).click();
  await runWith.getByRole('radio', { name: 'Docker', checked: true }).waitFor();
  await page.goto(new URL('/docs/upgrades/?platform=npm#approve-a-catalogue-change', base).href);
  await npm.waitFor();
  await page.locator('#approve-a-catalogue-change').waitFor();
  assert.equal(await page.locator('.docs-prose pre').filter({ hasText: 'helm upgrade' }).count(), 0);
  await page.goto(new URL('/docs/upgrades/', base).href);
  await runWith.getByRole('radio', { name: 'Docker', checked: true }).waitFor();
});

test('public direct articles retain gateway security headers, local links and heading anchors', async ({ t }) => {
  const page = await publicPage(t);
  const response = await openGuide(page, 'quickstart', 'Gateway quickstart');
  if (config !== null) {
    assert.match(response.headers()['content-security-policy'] ?? '', /script-src 'self'/);
    assert.match(response.headers()['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(response.headers()['x-content-type-options'], 'nosniff');
  }
  assert.deepEqual(await page.context().cookies(), [], 'the public manual establishes no session');

  const links = await page.locator('.docs-prose a').evaluateAll((entries) => entries.map((entry) => entry.getAttribute('href')));
  assert.ok(links.includes('/docs/deploy/'), 'the quickstart points to the bundled deployment article');
  assert.ok(links.includes('/docs/provider-credentials/'), 'website manual links point to local articles');
  const localLinks = [...new Set(links.filter((href) => href?.startsWith('/docs/')))];
  for (const href of localLinks) {
    const linked = await page.context().request.get(new URL(href, base).href);
    assert.equal(linked.status(), 200, `local article ${href} is served`);
  }

  const headingLink = page.getByRole('navigation', { name: 'On this page', exact: true }).locator('a').first();
  const target = await headingLink.getAttribute('href');
  assert.ok(target?.startsWith('#'));
  assert.equal(await page.locator(target).count(), 1, 'the table of contents names an existing heading');
  await headingLink.click();
  await page.waitForURL((url) => url.hash === target);

  const control = await page.context().request.get(new URL(config === null ? '/control/status' : '/control/v1/me', base).href);
  assert.equal(control.status(), 401, 'public help grants no management access');
  await page.locator('.docs-prose a[href="/docs/deploy/"]').first().click();
  await page.getByRole('heading', { name: 'Deploy to production', exact: true, level: 1 }).waitFor();
  await page.locator('.docs-prose a[href="/docs/https/"]').first().click();
  await page.getByRole('heading', { name: 'HTTPS and reverse proxies', exact: true, level: 1 }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: 'HTTPS and reverse proxies', exact: true, level: 1 }).waitFor();
});

test('a page in views shows one view at a time and remembers each choice across pages and reloads', async ({ t }) => {
  const page = await publicPage(t);
  await openGuide(page, 'connect-your-app', 'Connect your app');
  const bar = page.getByRole('group', { name: 'Page view', exact: true });
  const language = bar.getByRole('radiogroup', { name: 'Language', exact: true });
  const client = bar.getByRole('radiogroup', { name: 'Client', exact: true });
  assert.deepEqual(await client.getByRole('radio').allTextContents(), ['OpenAI SDK', 'Anthropic SDK', 'curl', 'Tokedex SDK']);
  assert.equal(await client.getByRole('radio', { checked: true }).textContent(), 'OpenAI SDK', 'the page\'s first client is its default');
  assert.equal(await language.getByRole('radio', { checked: true }).textContent(), 'TypeScript');
  const prose = page.locator('.docs-prose');
  const baseUrl = prose.locator('td').filter({ hasText: /^The gateway's address/ });
  assert.match(await baseUrl.textContent(), /followed by \/v1, such as https:\/\/gateway\.example\.com\/v1$/);
  const tabs = prose.getByRole('tablist').first();
  assert.deepEqual(await tabs.getByRole('tab').allTextContents(), ['TypeScript', 'Python']);
  assert.match(await prose.getByRole('tabpanel').first().textContent(), /from 'openai'/);

  await client.getByRole('radio', { name: 'curl', exact: true }).click();
  assert.equal(await prose.getByRole('tablist').count(), 0, 'the curl view has no SDK tabs');
  assert.match(await prose.locator('pre').first().textContent(), /^curl /);
  assert.match(await baseUrl.textContent(), /followed by \/v1/);
  await page.keyboard.press('ArrowRight');
  assert.equal(await client.getByRole('radio', { checked: true }).textContent(), 'Tokedex SDK', 'arrow keys move the choice');
  assert.match(await baseUrl.textContent(), /without \/v1, such as https:\/\/gateway\.example\.com$/);

  // A code tab in a language sets the Language choice, and the bar follows.
  await prose.getByRole('tab', { name: 'Rust', exact: true }).first().click();
  assert.equal(await language.getByRole('radio', { checked: true }).textContent(), 'Rust');
  assert.match(await prose.getByRole('tabpanel').first().textContent(), /use tokedex|tokedex::/);
  await client.getByRole('radio', { name: 'OpenAI SDK', exact: true }).click();
  assert.equal(await prose.getByRole('tab', { selected: true }).first().textContent(), 'TypeScript', 'a group without the chosen language shows its first tab');
  assert.ok(await prose.getByText(/choose Tokedex SDK/).count() > 0, 'a block for Rust on the OpenAI SDK shows');

  await page.reload();
  await page.getByRole('heading', { name: 'Connect your app', exact: true, level: 1 }).waitFor();
  assert.equal(await client.getByRole('radio', { checked: true }).textContent(), 'OpenAI SDK');
  await page.waitForFunction(() => document.querySelector('.docs-view-option[aria-checked="true"]')?.textContent === 'Rust');

  await openGuide(page, 'budgets', 'Budgets');
  const using = bar.getByRole('radiogroup', { name: 'Using', exact: true });
  assert.equal(await bar.getByRole('radiogroup').count(), 1, 'a page with interfaces and shell samples has no Language switch');
  assert.equal(await using.getByRole('radio', { checked: true }).textContent(), 'Dashboard');
  assert.equal(await prose.locator('pre').filter({ hasText: '/control/v1/budgets' }).count(), 0, 'the HTTP requests are hidden in the dashboard view');
  await using.getByRole('radio', { name: 'HTTP API', exact: true }).click();
  assert.ok(await prose.locator('pre').filter({ hasText: '/control/v1/budgets' }).count() > 0);
  await openGuide(page, 'quickstart', 'Gateway quickstart');
  assert.equal(await bar.getByRole('radiogroup', { name: 'Run with', exact: true }).getByRole('radio', { checked: true }).textContent(), 'Docker');
  assert.match(await prose.locator('pre').first().textContent(), /^docker context inspect /);
  assert.equal(await prose.locator('pre').filter({ hasText: 'docker run --rm --name tokedex-gateway' }).count(), 1);
  await bar.getByRole('radio', { name: 'npm', exact: true }).click();
  await page.reload();
  await prose.getByText('npx @tokedex/cli gateway run', { exact: true }).waitFor();
  assert.equal(await bar.getByRole('radio', { checked: true }).textContent(), 'npm');
  await openGuide(page, 'budgets', 'Budgets');
  assert.equal(await using.getByRole('radio', { checked: true }).textContent(), 'HTTP API', 'the choice applies on the next visit');
  assert.equal(await page.locator('.docs-view-bar').count(), 1);
  await openGuide(page, 'migrations', 'Migrations with several replicas');
  assert.equal(await page.locator('.docs-view-bar').count(), 0, 'a page with one view has no bar');
});

test('every bundled article renders in every view without errors', async ({ t }) => {
  const articles = JSON.parse(await readFile(new URL('../frontend/generated/documentation.json', import.meta.url), 'utf8'));
  const page = await publicPage(t);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const bar = page.getByRole('group', { name: 'Page view', exact: true });
  for (const article of articles) {
    await openGuide(page, article.slug, article.title);
    for (const view of article.views) {
      for (const option of view.options) {
        await bar.getByRole('radiogroup', { name: view.label, exact: true }).getByRole('radio', { name: option.label, exact: true }).click();
        assert.ok((await page.locator('.docs-prose').innerText()).trim().length > 200, `${article.slug} shows text with ${view.label} ${option.label}`);
        for (const href of await page.locator('.docs-toc nav a').evaluateAll((links) => links.map((link) => link.getAttribute('href')))) {
          assert.equal(await page.locator(`[id="${href.slice(1)}"]`).count(), 1, `${article.slug} lists ${href} only where it is shown`);
        }
      }
    }
  }
  assert.deepEqual(errors, []);
});

test('search finds words that only one view of a page shows', async ({ t }) => {
  const page = await publicPage(t);
  await openGuide(page, 'quickstart', 'Gateway quickstart');
  await page.getByRole('button', { name: 'Search documentation', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Search documentation', exact: true });
  // Only the non-default npm view describes the runtime cache.
  await dialog.getByRole('searchbox', { name: 'Search documentation', exact: true }).fill('tokedex-runtime');
  await dialog.locator('a[href="/docs/quickstart/"]').waitFor();
});

test('search finds article body and code, reports no results, and supports keyboard focus', async ({ t }) => {
  const page = await publicPage(t);
  await page.goto(new URL('/docs/', base).href);
  await page.getByRole('heading', { name: 'Gateway documentation', exact: true, level: 1 }).waitFor();
  const trigger = page.getByRole('button', { name: 'Search documentation', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Search documentation', exact: true });
  await dialog.waitFor();
  const input = dialog.getByRole('searchbox', { name: 'Search documentation', exact: true });
  assert.equal(await input.evaluate((element) => document.activeElement === element), true);

  await input.fill('key');
  const results = dialog.locator('.docs-search-result');
  await results.nth(8).waitFor();
  const reported = Number((await dialog.getByRole('status').textContent()).match(/^(\d+) guides found$/)?.[1]);
  assert.ok(reported > 8, 'a broad query finds more than eight articles');
  assert.equal(await results.count(), reported, 'every reported match is available to open');
  const lastResult = results.last();
  const lastTitle = await lastResult.locator('strong').textContent();
  await lastResult.scrollIntoViewIfNeeded();
  await lastResult.click();
  await page.getByRole('heading', { name: lastTitle, exact: true, level: 1 }).waitFor();
  await dialog.waitFor({ state: 'hidden' });
  await trigger.click();
  await dialog.waitFor();

  // This setting occurs inside the deploy article's body, outside its title and description.
  await input.fill('noeviction');
  const deploy = dialog.locator('a[href="/docs/deploy/"]');
  await deploy.waitFor();
  await deploy.click();
  await page.getByRole('heading', { name: 'Deploy to production', exact: true, level: 1 }).waitFor();
  await dialog.waitFor({ state: 'hidden' });

  await trigger.focus();
  await page.keyboard.press('/');
  await dialog.waitFor();
  assert.equal(await input.evaluate((element) => document.activeElement === element), true);
  await input.fill('zzzz-no-matching-guide-zzzz');
  await dialog.getByRole('heading', { name: 'No guides found', exact: true }).waitFor();
  assert.equal(await dialog.getByRole('status').textContent(), '0 guides found');
  await dialog.getByRole('button', { name: 'Clear search', exact: true }).click();
  await dialog.getByText('Suggested articles', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await trigger.evaluate((element) => document.activeElement === element), true, 'closing search restores its initiating focus');

  await page.keyboard.press('Control+k');
  await dialog.waitFor();
  await input.fill('Gateway quickstart');
  await dialog.locator('a[href="/docs/quickstart/"]').waitFor();
  await input.press('Enter');
  await page.getByRole('heading', { name: 'Gateway quickstart', exact: true, level: 1 }).waitFor();
  await dialog.waitFor({ state: 'hidden' });
});

test('article code copies its visible text without running a request', async ({ t }) => {
  const page = await publicPage(t);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(base).origin });
  await openGuide(page, 'quickstart', 'Gateway quickstart');
  for (const command of ['docker run --rm --name tokedex-gateway', 'npx @tokedex/cli gateway run']) {
    if (command.startsWith('npx')) await page.getByRole('radio', { name: 'npm', exact: true }).click();
    const block = page.locator('.docs-code-block').filter({ hasText: command });
    const text = await block.locator('code').textContent();
    assert.equal(text.split(' \\\n')[0], command);
    assert.ok(await block.locator('.syntax-code .token').count() > 0, 'copyable documentation is highlighted');
    await block.getByRole('button', { name: 'Copy code', exact: true }).click();
    await page.getByRole('status').filter({ hasText: 'Code copied to clipboard.' }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), text);
    assert.equal(await block.getByRole('button', { name: 'Copy code', exact: true }).textContent(), 'Copied');
  }
});

test('documentation highlighting preserves code across themes and narrow screens', async ({ t }) => {
  const page = await publicPage(t);
  await openGuide(page, 'quickstart', 'Gateway quickstart');
  for (const platform of ['Docker', 'npm']) {
    await page.getByRole('radio', { name: platform, exact: true }).click();
    const blocks = page.locator('.docs-code-block');
    const original = await blocks.locator('code').allTextContents();
    // The guide also shows responses as plain text, which has nothing to colour.
    const shell = blocks.filter({ has: page.getByRole('region', { name: 'bash code example', exact: true }) });
    assert.ok(await shell.count() > 1, 'the guide includes shell setup and a request');
    for (const viewport of [{ width: 1280, height: 860 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      for (const theme of ['Light', 'Dark']) {
        await chooseTheme(page, theme);
        // A short block may hold one token kind; the guide's shell code as a whole must not be monochrome.
        const colors = new Set();
        for (const block of await shell.all()) {
          const blockColors = await block.locator('.syntax-code .token').evaluateAll((tokens) => tokens.map((token) => getComputedStyle(token).color));
          assert.ok(blockColors.length > 0, `every shell block is highlighted in ${theme}`);
          for (const color of blockColors) colors.add(color);
        }
        assert.ok(colors.size > 1, `shell code has distinct colors in ${theme}`);
        assert.deepEqual(await blocks.locator('code').allTextContents(), original, 'theme and width never change the code');
        await noHorizontalOverflow(page);
      }
    }
  }
});

test('code copy falls back to selection and shows a manual recovery when copying is denied', async ({ t }) => {
  const page = await publicPage(t);
  await page.addInitScript(() => {
    window.__copyAllowed = true;
    window.__fallbackCopies = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Clipboard denied'); } } });
    document.execCommand = (command) => {
      if (command !== 'copy') return false;
      window.__fallbackCopies.push(document.activeElement?.value ?? '');
      return window.__copyAllowed;
    };
  });
  await openGuide(page, 'quickstart', 'Gateway quickstart');
  const blocks = page.locator('.docs-code-block');
  const first = blocks.first();
  const text = await first.locator('code').textContent();
  await first.getByRole('button', { name: 'Copy code', exact: true }).click();
  await first.getByRole('status').filter({ hasText: 'Code copied to clipboard.' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__fallbackCopies), [text]);
  assert.equal(await page.locator('textarea.sr-only').count(), 0, 'temporary copy text is removed');

  await page.evaluate(() => { window.__copyAllowed = false; });
  const second = blocks.nth(1);
  const secondText = await second.locator('code').textContent();
  await second.getByRole('button', { name: 'Copy code', exact: true }).click();
  await second.getByRole('status').filter({ hasText: 'Could not copy.' }).waitFor();
  assert.equal(await second.getByRole('status').isVisible(), true, 'copy failure is visible beside the affected code');
  await second.getByRole('button', { name: 'Select code', exact: true }).click();
  assert.equal(await page.evaluate(() => window.getSelection()?.toString()), secondText);
  assert.equal(await second.getByRole('region').evaluate((element) => document.activeElement === element), true, 'manual recovery leaves keyboard focus at the code');
});

test('failed search can retry in place while preserving the query and returning focus', async ({ t }) => {
  const page = await publicPage(t);
  let attempts = 0;
  await page.route('**/docs-search.json', (route) => {
    attempts += 1;
    return attempts === 1 ? route.fulfill({ status: 503, json: { error: 'Index unavailable' } }) : route.continue();
  });
  await page.goto(new URL('/docs/', base).href);
  await page.getByRole('heading', { name: 'Gateway documentation', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Search documentation', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Search documentation', exact: true });
  const input = dialog.getByRole('searchbox', { name: 'Search documentation', exact: true });
  await input.fill('pepper');
  await dialog.getByRole('alert').waitFor();
  await dialog.getByRole('button', { name: 'Retry search', exact: true }).click();
  await dialog.locator('a[href="/docs/recover-access/"]').waitFor();
  assert.equal(await input.inputValue(), 'pepper');
  assert.equal(await input.evaluate((element) => document.activeElement === element), true);
  assert.equal(attempts, 2);
  assert.equal(await dialog.getByRole('alert').count(), 0);
});

test('long articles expose the same headings on desktop, tablet and mobile', async ({ t }) => {
  const page = await publicPage(t);
  await openGuide(page, 'recording-and-retention', 'What the gateway records');
  const current = page.locator('.docs-sidebar a[aria-current="page"]');
  assert.equal(await current.isVisible(), true, 'the current article is revealed in its category');
  const category = current.locator('..');
  await category.locator('summary').click();
  await current.waitFor({ state: 'hidden' });
  await category.locator('summary').click();
  await current.waitFor();
  const headings = await page.locator('.docs-toc nav a').evaluateAll((links) => links.map((link) => link.getAttribute('href')));
  assert.ok(headings.length >= 6, 'the article exercises a long contents list');
  const publicLink = await page.locator('.docs-public-link').boundingBox();
  assert.ok(publicLink && publicLink.y >= 72 && publicLink.y + publicLink.height <= 860, 'the public-site link stays visible beside a long article menu');
  assert.equal(await page.locator('.docs-prose').evaluate((element) => getComputedStyle(element).fontSize), '16px');
  for (const width of [1024, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const contents = page.locator('.docs-mobile-toc');
    await contents.locator('summary').click();
    assert.deepEqual(await contents.locator('nav a').evaluateAll((links) => links.map((link) => link.getAttribute('href'))), headings);
    const target = headings[Math.floor(headings.length / 2)];
    await contents.locator(`a[href="${target}"]`).click();
    await page.waitForURL((url) => url.hash === target);
    assert.equal(await contents.evaluate((element) => element.open), false);
    const selected = page.locator(`[id="${decodeURIComponent(target.slice(1))}"]`);
    assert.equal(await selected.evaluate((element) => document.activeElement === element), true, 'closing contents moves focus to the selected heading');
    const heading = await selected.boundingBox();
    assert.ok(heading && heading.y >= 64 && heading.y < 250, 'the selected heading clears the fixed reader controls');
    await noHorizontalOverflow(page);
    assert.equal(await page.locator('.docs-prose').evaluate((element) => getComputedStyle(element).fontSize), '16px');
  }
});

test('mobile navigation, article code and search fit the screen and remember dark theme', async ({ t }) => {
  const page = await publicPage(t);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(new URL('/docs/', base).href);
  await page.getByRole('heading', { name: 'Gateway documentation', exact: true, level: 1 }).waitFor();
  await page.getByText('Set up the gateway, connect clients, and manage access, routing, and operations.', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Make your first request', exact: true }).waitFor();
  await noHorizontalOverflow(page);
  await openGuide(page, 'deploy', 'Deploy to production');
  const menu = page.getByRole('button', { name: 'Browse documentation', exact: true });
  await menu.waitFor();
  assert.equal(await menu.getAttribute('aria-expanded'), 'false');
  await page.evaluate(() => window.scrollTo(0, 1000));
  await page.waitForFunction(() => window.scrollY >= 900);
  await menu.click();
  assert.equal(await menu.getAttribute('aria-expanded'), 'true');
  const publicDocs = page.getByRole('link', { name: 'Public documentation', exact: true });
  assert.equal(await publicDocs.isVisible(), true, 'the public site is reachable from mobile documentation navigation');
  assert.equal(await publicDocs.getAttribute('href'), 'https://tokedex.artificialanalysis.ai/');
  assert.equal(await publicDocs.getAttribute('target'), '_blank');
  assert.equal(await page.locator('#docs-main').evaluate((element) => element.inert), true, 'the page behind mobile navigation is inert');
  const navigation = page.getByRole('navigation', { name: 'Documentation', exact: true });
  const currentCategory = navigation.locator('details').filter({ has: page.locator('a[aria-current="page"]') });
  assert.equal(await currentCategory.getAttribute('open'), '', 'the current article category is revealed');
  const bounds = await navigation.boundingBox();
  assert.ok(bounds && bounds.y >= 64 && bounds.y < 844, 'navigation opens below the sticky header after scrolling');
  await noHorizontalOverflow(page);
  await page.keyboard.press('Escape');
  assert.equal(await menu.getAttribute('aria-expanded'), 'false');
  assert.equal(await menu.evaluate((element) => document.activeElement === element), true, 'closing mobile navigation returns focus to its button');
  await menu.click();
  await navigation.locator('summary').filter({ hasText: 'Get started with the gateway' }).click();
  await navigation.getByRole('link', { name: 'Gateway quickstart', exact: true }).click();
  await page.getByRole('heading', { name: 'Gateway quickstart', exact: true, level: 1 }).waitFor();
  assert.equal(await menu.getAttribute('aria-expanded'), 'false', 'choosing an article closes mobile navigation');
  assert.equal(await page.locator('#docs-main').evaluate((element) => element.inert), false);
  await noHorizontalOverflow(page);

  await chooseTheme(page, 'Dark');
  await page.locator('.docs-shell.theme-dark').waitFor();
  await page.reload();
  await page.locator('.docs-shell.theme-dark').waitFor();
  assert.equal(await themeControl(page).getAttribute('title'), 'Theme: Dark. Switch to System');
  await page.getByRole('button', { name: 'Search documentation', exact: true }).click();
  await page.getByRole('dialog', { name: 'Search documentation', exact: true }).waitFor();
  await noHorizontalOverflow(page);
  await page.keyboard.press('Escape');
});

test('sign-in help opens separately while the original form keeps its draft', async ({ t }) => {

  test.skip(config === null);
  const page = await openPage(t, browser, base);
  await page.goto(base);
  await page.getByRole('heading', { name: 'Sign in to Tokedex', exact: true }).waitFor();
  const keyInput = page.getByLabel('Master key', { exact: true });
  if (!(await keyInput.isVisible())) await page.locator('details').getByText('Use the master key', { exact: true }).click();
  await keyInput.fill('documentation-draft-key');
  const originalUrl = page.url();
  const requests = [];
  page.context().on('request', (request) => {
    if (operationalPath.test(new URL(request.url()).pathname)) requests.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });

  const [guide] = await Promise.all([
    page.context().waitForEvent('page'),
    page.getByRole('link', { name: /^Setup guide\b/ }).click(),
  ]);
  const errors = [];
  guide.on('pageerror', (error) => errors.push(error.message));
  await guide.getByRole('heading', { name: 'Gateway quickstart', exact: true, level: 1 }).waitFor();
  await guide.waitForLoadState('networkidle');
  assert.deepEqual(errors, [], 'the help tab has no uncaught errors');
  assert.deepEqual(await cspViolations(guide), [], 'the help tab obeys the gateway CSP');
  assert.deepEqual(requests, [], 'opening help neither submits the draft nor loads authenticated APIs');
  await guide.close();
  assert.equal(page.url(), originalUrl, 'the form stays at the sign-in page');
  assert.equal(await keyInput.inputValue(), 'documentation-draft-key', 'the unsent key draft remains available when help closes');
});

test('signed-in Help opens both documentation sites separately and preserves the draft on desktop and mobile', async ({ t }) => {

  test.skip(config === null);
  const page = await openPage(t, browser, base);
  await masterKeySession(page.context(), base, key);
  await page.goto(new URL('/playground/', base).href);
  // The address names the workspace chosen once it is resolved; the draft is typed after that.
  await page.waitForURL((url) => url.searchParams.get('ws') === 'ws_default');
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill('Keep this unfinished prompt while reading the documentation.');
  const originalUrl = page.url();
  // Fulfil only the public-site destination locally; all other external origins
  // remain blocked by the harness and no provider is reached.
  await page.context().route('https://tokedex.artificialanalysis.ai/', (route) => route.fulfill({ contentType: 'text/html', body: '<h1>Public documentation</h1>' }));
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const help = page.getByRole('navigation', { name: 'Help', exact: true });
    const docs = help.getByRole('link', { name: 'Gateway documentation', exact: true });
    const publicDocs = help.getByRole('link', { name: 'Public documentation', exact: true });
    assert.equal(await docs.getAttribute('href'), '/docs/');
    assert.equal(await publicDocs.getAttribute('href'), 'https://tokedex.artificialanalysis.ai/');
    for (const link of [docs, publicDocs]) {
      assert.equal(await link.getAttribute('target'), '_blank');
      assert.match(await link.getAttribute('rel'), /noopener/);
      await link.scrollIntoViewIfNeeded();
      const box = await link.boundingBox();
      const footerBox = await page.locator('.sb-footer').boundingBox();
      assert.ok(box && footerBox && box.y >= 0 && box.y + box.height <= footerBox.y, 'Help stays visible above the account footer');
    }
    const localPopup = page.waitForEvent('popup');
    await docs.click();
    const guide = await localPopup;
    await guide.getByRole('heading', { name: 'Gateway documentation', exact: true, level: 1 }).waitFor();
    assert.equal(await guide.locator('.docs-public-link').getAttribute('href'), 'https://tokedex.artificialanalysis.ai/');
    assert.equal(await guide.evaluate(() => window.opener), null);
    await guide.close();
    const publicPopup = page.waitForEvent('popup');
    await publicDocs.click();
    const website = await publicPopup;
    await website.getByRole('heading', { name: 'Public documentation', exact: true }).waitFor();
    assert.equal(await website.evaluate(() => window.opener), null);
    await website.close();
    assert.equal(page.url(), originalUrl);
    assert.equal(await prompt.inputValue(), 'Keep this unfinished prompt while reading the documentation.');
  }
});
