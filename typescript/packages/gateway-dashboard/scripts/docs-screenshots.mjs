// The dashboard screenshots the public docs embed, taken from a disposable
// gateway whose only upstream is docs-screenshots-provider.mjs, which it starts
// in this process (test/browser-gateway.mjs). From typescript/, after
// `pnpm build:gateway-dashboard && pnpm build:refs`:
//
//   TOKEDEX_TEST_CHROMIUM=<Chrome or Chromium binary> node --import tsx packages/gateway-dashboard/scripts/docs-screenshots.mjs
//
// It makes an owner's account, goes through the quick start, adds two
// workspaces, three keys and a monthly budget, sends a few dozen requests,
// and writes one PNG per page to docs-website/public/images/dashboard (or to
// TOKEDEX_TEST_SCREENSHOTS, for a trial run). No real provider is called.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { MODEL_PLACEHOLDER } from '../src/agent-configs.ts';
import { CLIENT_DIALECTS, ROUTER_PREFIX, preferredCodingAgentModel } from '../src/model-choice.ts';
import { startBrowserGateway } from '../test/browser-gateway.mjs';
import { settled, watchReads } from '../test/settled.mjs';
import { openCreateAccount, signInWithKey } from '../test/user-management-harness.mjs';
import { ANSWERED_WIRES, APPLICATIONS, PLAYGROUND_TURN, contextOf } from './docs-screenshots-provider.mjs';

const disposable = await startBrowserGateway('docs-screenshots');
const { base: gateway, masterKey } = disposable;
const out = process.env.TOKEDEX_TEST_SCREENSHOTS ?? fileURLToPath(new URL('../../../../docs-website/public/images/dashboard/', import.meta.url));
mkdirSync(out, { recursive: true });

// The address the docs give for a local gateway. The browser shows it, in
// commands and snippets too, while Chromium connects to the disposable one.
const base = 'http://127.0.0.1:4000';
const OWNER = { name: 'Sam Rivera', email: 'sam@example.com', password: 'harbour lantern meadow kettle' };

const browser = await chromium.launch({
  executablePath: process.env.TOKEDEX_TEST_CHROMIUM,
  args: [`--host-resolver-rules=MAP ${new URL(base).host} ${new URL(gateway).host}`],
});
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: 'light', reducedMotion: 'reduce' });
  await context.route('**/*', (route) => (new URL(route.request().url()).origin === base ? route.fallback() : route.abort('blockedbyclient')));
  await watchReads(context);
  const page = await context.newPage();

  /** The page at `path`, once `ready` shows and its reads have settled. */
  async function open(path, ready) {
    await page.goto(new URL(path, base).href);
    await ready.first().waitFor();
    await settled(page);
  }

  /** The viewport as it stands, with nothing hovered or focused. */
  async function shot(name) {
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.activeElement?.blur());
    await settled(page);
    await page.screenshot({ path: join(out, `${name}.png`), animations: 'disabled' });
    console.log(`wrote ${join(out, `${name}.png`)}`);
  }

  // The first account, as a first run makes it.
  await signInWithKey(page, base, masterKey);
  await openCreateAccount(page);
  await page.getByLabel('Name', { exact: true }).fill(OWNER.name);
  await page.getByLabel('Email', { exact: true }).fill(OWNER.email);
  await page.getByLabel('Password', { exact: true }).fill(OWNER.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  const me = await page.evaluate(async () => (await fetch('/control/v1/me')).json());

  /** A control-plane call in the owner's session, so everything made here is a person's. */
  async function control(method, path, body) {
    const reply = await page.evaluate(async ({ method, path, body, csrf }) => {
      const response = await fetch(path, {
        method,
        headers: { 'content-type': 'application/json', 'X-TOKEDEX-CSRF': csrf },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: response.ok, status: response.status, text: await response.text() };
    }, { method, path, body, csrf: me.csrfToken });
    if (!reply.ok) throw new Error(`${method} ${path}: HTTP ${reply.status} ${reply.text}`);
    return JSON.parse(reply.text);
  }

  /** `read()`'s first answer that passes `done`: what the gateway records a moment after a call. */
  async function eventually(read, done, what) {
    let value;
    await expect.poll(async () => done(value = await read()), { message: `the gateway shows ${what}`, timeout: 60_000 }).toBe(true);
    return value;
  }

  /** One model call with a key, from outside the browser as an application makes it. */
  async function chat(token, body) {
    const response = await fetch(`${gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${body.model}: HTTP ${response.status} ${await response.text()}`);
  }

  // The quick start: its own key, then the command it shows, run as shown.
  const card = page.locator('section.quick-start');
  await card.getByRole('button', { name: 'Create API key' }).click();
  await card.getByRole('button', { name: 'Show key' }).click();
  await page.waitForFunction((placeholder) => {
    const command = document.querySelector('.quick-start-command pre')?.textContent ?? '';
    return command.includes('Bearer ') && !command.includes('TOKEDEX_API_KEY') && !command.includes(placeholder);
  }, MODEL_PLACEHOLDER);
  const command = await card.locator('.quick-start-command pre').textContent();
  const first = { token: command.match(/Bearer ([^"\s]+)"/)[1], body: JSON.parse(command.match(/-d '(.+)'$/s)[1]) };
  await chat(first.token, first.body);

  // Models the provider can answer, chosen from what the gateway serves: the
  // quick start's, the one Claude Code is set up with, and one more per wire.
  const catalogue = (await control('GET', '/control/v1/catalogue/models')).data;
  const available = new Set((await control('GET', '/control/v1/workspaces/ws_default/availability')).models.filter((model) => model.status === 'available').map((model) => model.id));
  const wiresOf = (row) => row.clientProfiles?.[CLIENT_DIALECTS.chat]?.providerDialectIds ?? [];
  const callable = catalogue.filter((row) => row.kind === 'group' && available.has(row.id) && !row.id.startsWith(ROUTER_PREFIX)
    && !/(?:^|[-_/])latest(?:$|[-_/])/.test(row.id) && wiresOf(row).length > 0 && wiresOf(row).every((wire) => ANSWERED_WIRES.includes(wire)));
  const agentModel = preferredCodingAgentModel('claude-code', callable);
  if (agentModel === null) throw new Error('the gateway serves no model the docs provider can answer');
  const taken = new Set([first.body.model, agentModel]);
  const others = ANSWERED_WIRES.flatMap((wire) => {
    const found = callable.find((row) => !taken.has(row.id) && wiresOf(row).includes(wire));
    if (found === undefined) return [];
    taken.add(found.id);
    return [found.id];
  });

  // Two workspaces besides Default, one with a monthly budget, and its keys:
  // two services', and the owner's own for a coding agent.
  const platform = await control('POST', '/control/v1/workspaces', { name: 'Platform', purpose: 'team', budget: { window: 'month', limit: '25.00' } });
  await control('POST', '/control/v1/workspaces', { name: 'Research', purpose: 'team' });
  const mint = (name, owner) => control('POST', '/control/v1/inference-keys', { name, allowedModels: null, expiresIn: 'never', owner });
  const checkout = await mint('checkout-service', { kind: 'service', workspaceId: platform.id });
  const support = await mint('support-bot', { kind: 'service', workspaceId: platform.id });
  const agent = await mint('Claude Code', { kind: 'personal', userId: me.id, workspaceId: platform.id });
  const calls = [
    { key: checkout, application: APPLICATIONS.checkout, models: [first.body.model, ...others], count: 16 },
    { key: support, application: APPLICATIONS.support, models: [...others, first.body.model], count: 14 },
    { key: agent, application: APPLICATIONS.coding, models: [agentModel], count: 12 },
  ].flatMap(({ key, application, models, count }) => Array.from({ length: count }, (_, index) => ({
    token: key.token,
    body: {
      model: models[index % models.length],
      messages: [
        { role: 'system', content: `${application.system}\n\n${contextOf(application, index)}` },
        { role: 'user', content: application.turns[index % application.turns.length][0] },
      ],
    },
  })));
  // Interleaved and a few at a time, as separate applications call a gateway.
  const queue = calls.map((call, index) => ({ call, turn: (index * 17) % calls.length })).sort((left, right) => left.turn - right.turn).map(({ call }) => call);
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let call = queue.shift(); call !== undefined; call = queue.shift()) await chat(call.token, call.body);
  }));
  const recorded = await eventually(
    async () => (await control('GET', '/observability/v1/calls?status=ok&limit=100')).data,
    (rows) => rows.length > calls.length,
    'the requests in Observability',
  );

  await open('/?ws=ws_default', card.getByRole('heading', { name: "You're set up" }));
  await shot('home-quick-start');

  await open('/?agent=claude-code&ws=ws_default', page.getByRole('dialog', { name: 'Connect Claude Code' }).getByRole('button', { name: 'Copy setup prompt', exact: true }));
  await shot('connect-coding-agent');

  // Before the Playground makes its own key, so the key counts are the keys the API keys page lists.
  await open('/workspaces/', page.getByText('of $25.00'));
  await shot('workspaces');

  // These two tables are wider than the page beside an open sidebar.
  await open('/providers/?ws=ws_default', page.getByText('From the environment'));
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await shot('providers');
  await open('/models/?ws=ws_default', page.locator('#page-models tbody tr'));
  await shot('models');
  await page.getByRole('button', { name: 'Expand sidebar' }).click();

  await open(`/observability/?ws=${platform.id}`, page.getByRole('cell', { name: 'support-bot', exact: true }));
  await shot('observability');

  const traced = recorded.find((row) => row.keyId === support.id);
  await open(`/observability/?request=${traced.id}&ws=${platform.id}`, page.getByRole('dialog').getByText('Estimated cost'));
  await shot('trace');

  await open(`/spend/?ws=${platform.id}`, page.getByRole('heading', { name: 'Spend per day' }));
  await shot('spend-budgets');

  await open('/playground/?ws=ws_default', page.getByText('Choices reflect public discovery for this API.'));
  await page.locator('#test-endpoint').selectOption('chat');
  await page.locator('#test-model').fill(first.body.model);
  await page.locator('#test-prompt').fill(PLAYGROUND_TURN[0]);
  await page.locator('#sendBtn').click();
  await page.locator('#test-output').getByText(PLAYGROUND_TURN[1]).waitFor();
  // The request and its response together: the playground's card at the top, with the gap above it but nothing of what is above that.
  await page.locator('.pg-workspace').evaluate((card) => {
    card.scrollIntoView({ block: 'start' });
    const bottoms = [...document.querySelectorAll('main *')]
      .filter((element) => !element.contains(card) && (card.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING) !== 0)
      .map((element) => element.getBoundingClientRect())
      .filter((rect) => rect.height > 0)
      .map((rect) => rect.bottom);
    // Two pixels more for the shadow a button draws below its box.
    const gap = bottoms.length === 0 ? 0 : Math.max(0, card.getBoundingClientRect().top - Math.max(...bottoms) - 2);
    document.querySelector('main')?.scrollBy(0, -gap);
    window.scrollBy(0, -gap);
  });
  await shot('playground');

  // Last: the gateway notes when a key was used half a minute at a time.
  await eventually(
    async () => (await control('GET', '/control/v1/inference-keys?status=active&limit=20')).data,
    (keys) => [checkout, support, agent].every(({ id }) => keys.some((key) => key.id === id && key.lastUsedAt !== null)),
    'when the keys were last used',
  );
  await open('/api-keys/?ws=all', page.getByRole('cell', { name: 'checkout-service', exact: true }));
  await shot('api-keys');
} finally {
  try {
    await browser.close();
  } finally {
    await disposable.close();
  }
}
