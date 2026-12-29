// The Playground end to end, against a real gateway whose one upstream is a
// fake Chat Completions provider (test/browser-gateway.mjs, `playground`):
// the page makes its own key, calls a model with it, and the request shows in
// Observability with its tokens and cost.

import assert from 'node:assert/strict';
import { expect, test } from './node-test-context.mjs';
import { settled } from './settled.mjs';
import { openCreateAccount, openPage, signInWithKey } from './user-management-harness.mjs';

const OWNER = { name: 'Pia Playground', email: 'pia@example.test', password: 'saffron lantern harbour kettle' };

// The test's own gateway, the model its fake provider answers, and its browser.
let base;
let key;
let model;
let browser;
test.use({ gatewayKind: 'playground' });
test.beforeEach(({ gateway, browser: launched }) => {
  ({ base, masterKey: key, playgroundModel: model } = gateway);
  browser = launched;
});

/** Every playground-key mint the page asks for. */
function countMints(page) {
  const mints = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/control/v1/playground-keys') mints.push(request.postDataJSON());
  });
  return mints;
}

/** Send one prompt on Chat Completions to the fake provider's model, and wait for its answer. */
async function sendPrompt(page, prompt) {
  await page.locator('.key-picker-summary').filter({ hasText: "This session's playground key" }).waitFor();
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await page.locator('#test-endpoint').selectOption('chat');
  await page.locator('#test-model').fill(model);
  // The page has read the key's budget and caps the reply at what it buys. Sent before that read
  // lands, after a refused one, the default cap costs more than the budget and the gateway refuses it.
  await page.locator('#pg-budget-note').waitFor();
  await page.locator('#test-prompt').fill(prompt);
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent?.includes('Fixture reply from the fake provider.'));
}

/** The newest served call this session may read that `matches`, once the gateway has recorded it. */
async function servedCall(page, matches = () => true) {
  let found;
  await expect.poll(async () => {
    const calls = await page.evaluate(async () => (await (await fetch('/observability/v1/calls?status=ok&limit=10')).json()).data);
    found = calls.find(matches);
    return found;
  }, 'the call is recorded').toBeDefined();
  return found;
}

test('the master key opens the Playground with a key of its own, calls a model, and finds the call in Observability with its tokens and cost', async ({ t }) => {
  const page = await openPage(t, browser, base, { modelCalls: true });
  const mints = countMints(page);
  await signInWithKey(page, base, key);
  // A refused budget read leaves the key alone: it is not a model call's refusal.
  await page.route('**/v1/limits', (route) => route.fulfill({ status: 401, json: { error: { message: 'refused' } } }), { times: 1 });
  await page.goto(`${base}/playground/`);
  await sendPrompt(page, 'Say hello from the master key.');
  assert.equal(mints.length, 1, 'one key, minted with no clicks, and kept when its budget read is refused');
  assert.equal(mints[0].workspaceId, 'ws_default', 'in the workspace chosen at the top of the sidebar');
  // The cURL tab is the call as a script sends it: the key from the shell, never this page's.
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  const curl = page.locator('#test-output');
  await expect(curl).toContainText('$TOKEDEX_API_KEY');
  await expect(curl).toContainText('${TOKEDEX_API_KEY:?');
  await page.getByText('Playground uses the selected key here.', { exact: false }).waitFor();
  await expect(curl).not.toContainText('tokedex_ik_');
  // Focus reads the models again and mints nothing.
  const readAgain = page.waitForResponse((reply) => new URL(reply.url()).pathname === '/v1/models');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await readAgain;
  await settled(page);
  assert.equal(mints.length, 1);
  // The call is recorded with the fake provider's usage, priced at $1 a token.
  const call = await servedCall(page);
  assert.deepEqual([call?.inputTokens, call?.outputTokens, call?.costUsd], [3, 2, 0.5]);
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  await page.locator('.pg-trace-link').click();
  await page.waitForURL((url) => url.pathname === '/observability/');
  await page.getByText('$0.50').first().waitFor();
});

test('the first account\'s Playground does the same, attributed to the person, replaces a revoked key once, and stops at the daily allowance', async ({ t }) => {
  const page = await openPage(t, browser, base, { modelCalls: true });
  await signInWithKey(page, base, key);
  await openCreateAccount(page);
  await page.getByLabel('Name', { exact: true }).fill(OWNER.name);
  await page.getByLabel('Email', { exact: true }).fill(OWNER.email);
  await page.getByLabel('Password', { exact: true }).fill(OWNER.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  const mints = countMints(page);
  const sent = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/v1/chat/completions') sent.push(request.postDataJSON());
  });
  // Send waits while the key's budget is read, so it never sends a cap the budget has not allowed.
  let releaseLimits;
  const limitsHeld = new Promise((resolve) => { releaseLimits = resolve; });
  // A read the page has already abandoned is gone by the time it is released.
  await page.route('**/v1/limits', async (route) => { await limitsHeld; await route.fallback(); });
  await page.goto(`${base}/playground/`);
  await page.locator('.key-picker-summary').filter({ hasText: "This session's playground key" }).waitFor();
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await page.locator('#test-endpoint').selectOption('chat');
  await page.locator('#test-model').fill(model);
  await page.locator('#test-prompt').fill('Sent before the budget is read?');
  await expect(page.locator('#sendBtn'), 'Send waits for the budget').toBeDisabled();
  // The page handles the key before the press returns; a send would be asked for by then.
  await page.locator('#test-model').press('Enter');
  assert.equal(sent.length, 0, 'Enter does not send while the budget is read');
  releaseLimits();
  // At $0.10 a token, the $1 allowance buys 10 output tokens: the page caps the reply there, and says so.
  await page.getByText("Today's playground budget is nearly spent: replies are limited to 10 tokens.").waitFor();
  await expect(page.locator('#pg-max-tokens')).toHaveValue('10');
  await sendPrompt(page, 'Say hello from the first account.');
  assert.equal(sent.at(-1)?.max_completion_tokens, 10, 'the first send is capped at what the allowance buys');
  const call = await servedCall(page, (row) => row.principalKind === 'personal');
  assert.deepEqual([call.inputTokens, call.outputTokens, call.costUsd], [3, 2, 0.5]);
  assert.equal(mints.length, 1);
  // Revoked behind the page, the key is refused once, and the page makes another.
  const keys = await page.evaluate(async () => (await (await fetch('/control/v1/inference-keys?includePlayground=true&status=active&limit=10')).json()).data);
  const playground = keys.find((entry) => entry.tags?.includes('playground'));
  assert.ok(playground !== undefined, JSON.stringify(keys));
  const revoked = await page.request.post(`${base}/control/v1/inference-keys/${playground.id}/revoke`, { headers: { authorization: `Bearer ${key}` }, data: { reason: 'operator' } });
  assert.equal(revoked.status(), 200, await revoked.text());
  await page.locator('#test-prompt').fill('Once more, after the revoke.');
  await page.locator('#sendBtn').click();
  await expect.poll(() => mints.length, 'one new key after the refusal').toBe(2);
  // The new key lists its models, then the same request goes through.
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await page.waitForFunction(() => document.querySelector('#sendBtn')?.disabled === false);
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent?.includes('Fixture reply from the fake provider.'));
  assert.equal(mints.length, 2);
  // Two $0.50 calls spent the person's $1 playground allowance for today: Send is off, and the page says why.
  await page.locator('#test-prompt').fill('One more than the allowance.');
  await page.getByText("Today's playground budget is spent: Send is off until it resets.").waitFor();
  await expect(page.locator('#sendBtn')).toBeDisabled();
  const before = sent.length;
  await page.locator('#test-model').press('Enter');
  await settled(page);
  assert.equal(sent.length, before, 'Enter does not send once the budget is spent');
  assert.equal(mints.length, 2, 'a spent allowance is not a refused key');
});

test('with every workspace chosen the Playground asks which one to call models from, and makes its key there', async ({ t }) => {
  const page = await openPage(t, browser, base, { modelCalls: true });
  const mints = countMints(page);
  await signInWithKey(page, base, key);
  await page.goto(`${base}/playground/?ws=all`);
  const ask = page.getByRole('region', { name: 'Choose a workspace' });
  await ask.getByRole('heading', { name: 'Choose a workspace to call models from' }).waitFor();
  await expect(page.locator('#sendBtn'), 'nothing to send until a workspace is chosen').toHaveCount(0);
  assert.equal(mints.length, 0, 'no key for every workspace at once');
  await ask.getByRole('button', { name: 'Default', exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/playground/' && url.searchParams.get('ws') === 'ws_default');
  await sendPrompt(page, 'Say hello from the Default workspace.');
  assert.deepEqual(mints.map((mint) => mint.workspaceId), ['ws_default']);
});
