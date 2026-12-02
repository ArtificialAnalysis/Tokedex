// The self-hoster journey, scripted against the API as Fatima would drive it
// from a fresh install: each step asserts the outcome, not just a status.
// Fatima runs one gateway for herself, with a workspace per project.

import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { AccessHarness } from '../control-plane.fixtures.js';
import { GOOD_PASSWORD, JSON_POST, masterPage, pageOf, passwordLogin } from '../identity/identity.fixtures.js';
import {
  CALL_NANO_USD,
  DAY_MS,
  otherModel,
  servedModel,
  api,
  infer,
  mint,
  ok,
  priceEveryCall,
  refusal,
  type Api,
  type Body,
  workspacesHarness,
} from './workspaces.fixtures.js';

const BANNED = /role|approve|queue|sso|scope|policy|membership/i;

function tokenOf(url: unknown): string {
  const text = String(url);
  return text.slice(text.indexOf('#invite=') + '#invite='.length);
}

describe('self-hoster journey (workspaces)', () => {
  let harness: AccessHarness;
  let fatima: Api;
  let fatimaId: string;
  let personal: { readonly id: string; readonly token: string };
  let acme: string;
  let globex: string;
  let acmeKey: { readonly id: string; readonly token: string };
  let contractor: { readonly token: string; readonly ends: number };
  const served = servedModel().model;

  beforeAll(async () => {
    harness = await workspacesHarness({ fresh: true });
    await priceEveryCall(harness);
  });

  afterAll(async () => {
    await harness.close();
  });

  it('fresh install to the first Claude Code request, three fields and no organisation noun', async () => {
    const masterSession = await masterPage(harness);
    const created = await harness.request('/control/v1/profile', {
      method: 'POST',
      headers: masterSession,
      body: JSON.stringify({ displayName: 'Fatima Okafor', email: 'fatima@example.test', password: GOOD_PASSWORD }),
    });
    const page = await pageOf(created);
    fatima = api(harness, page);
    fatimaId = String(((await ok(created))['user'] as Body)['id']);

    const features = await ok(await fatima.get('/control/v1/features'));
    assert.equal(features['identityTier'], 'solo');
    const flags = features['workspaces'] as Body;
    assert.deepEqual(flags, { stage: 'solo', defaultName: 'Default' });
    for (const [name, value] of Object.entries(flags)) assert.doesNotMatch(`${name} ${String(value)}`, BANNED, 'solo flags never name an organisation word');

    const listed = (await ok(await fatima.get('/control/v1/workspaces')))['data'] as Body[];
    assert.deepEqual(listed.map((entry) => [entry['id'], entry['name']]), [['ws_default', 'Default']]);

    const preview = await ok(await fatima.post('/control/v1/workspaces/ws_default/key-preview', { templateId: 'coding-agent' }));
    assert.deepEqual(preview['adjustments'], [], 'the Coding-agent template fits as it is');
    const minted = await mint(fatima, { name: 'Claude Code', ...(preview['draft'] as Body), expiresIn: '30d', expiresAt: undefined });
    personal = minted;
    assert.equal((minted.body['owner'] as Body)['workspaceId'], 'ws_default');
    const reply = await harness.request('/v1/messages', {
      method: 'POST',
      // Claude Code sends ANTHROPIC_AUTH_TOKEN as a bearer.
      headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: served, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    await reply.arrayBuffer();
    assert.equal(reply.status, 200);
    const ledger = harness.runtime.limits.ledger;
    assert.equal(ledger.spent({ kind: 'workspace', id: 'ws_default' }, 'month', harness.now), CALL_NANO_USD, 'the call is charged to Default');
    assert.equal(ledger.spent({ kind: 'user', id: fatimaId }, 'month', harness.now), CALL_NANO_USD, 'and to Fatima');
  });

  it('start a project with 2 models and $10 a month in one form, and its first key', async () => {
    const fields = { name: 'Acme', purpose: 'project', guardrail: { models: [served, 'gpt-5-mini'] }, budget: { window: 'month', limit: '10.00' } };
    const billed = await refusal(await fatima.post('/control/v1/workspaces', { ...fields, billing: { reference: 'PO-1' } }));
    assert.deepEqual([billed.status, (billed.body['error'] as Body)['param']], [400, 'billing'], 'a workspace carries no billing');
    assert.equal((await refusal(await fatima.post('/control/v1/workspaces', { ...fields, purpose: 'client' }))).status, 400, 'a project is a project');
    const created = await ok(await fatima.post('/control/v1/workspaces', fields), 201);
    acme = String(created['id']);
    assert.deepEqual([created['slug'], created['purpose'], created['budget'], 'billing' in created], ['acme', 'project', { window: 'month', limit: '10.00' }, false]);
    const first = created['firstKey'] as Body;
    const firstKey = await mint(fatima, first['body'] as Body);
    acmeKey = firstKey;
    assert.equal((firstKey.body['owner'] as Body)['workspaceId'], acme);
    assert.equal((await infer(harness, acmeKey.token, otherModel())).status, 403, 'a model Acme does not allow');
    assert.equal((await infer(harness, acmeKey.token, served)).status, 200);
    globex = String((await ok(await fatima.post('/control/v1/workspaces', { name: 'Globex', purpose: 'project' }), 201))['id']);
    assert.equal((await refusal(await fatima.patch(`/control/v1/workspaces/${globex}`, { billing: { reference: 'PO-1' } }))).status, 400);
    const flags = (await ok(await fatima.get('/control/v1/features')))['workspaces'] as Body;
    assert.deepEqual(flags, { stage: 'multi', defaultName: 'Default', switcher: true, pause: true, workspaceCount: 3 });
  });

  it('a month\'s spend per project, and across all of them, with a tidy CSV', async () => {
    const period = new Date(harness.now).toISOString().slice(0, 7);
    const exported = await fatima.get(`/control/v1/workspaces/${acme}/spend-report?format=csv&period=${period}`);
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get('content-disposition') ?? '', new RegExp(`spend_acme_${period}_by-key\\.csv`));
    const lines = (await exported.text()).trim().split('\n');
    const header = lines[0]!.split(',');
    const cell = (line: string, column: string) => line.split(',')[header.indexOf(column)];
    assert.equal(lines.length, 2, 'one key, and no total or coverage row');
    assert.deepEqual([cell(lines[1]!, 'key_name'), cell(lines[1]!, 'cost_usd'), cell(lines[1]!, 'calls')], ['Acme app', '2.000000000', '1'], 'amounts to the nano-dollar');
    const all = await ok(await fatima.get(`/control/v1/workspaces/spend-report?period=${period}`));
    assert.deepEqual((all['data'] as Body[]).map((row) => [row['name'], row['costUsd']]), [['Acme', '2.000000'], ['Default', '2.000000']]);
    assert.deepEqual([(all['total'] as Body)['costUsd'], (all['coverage'] as Body)['calls']], ['4.000000', 2]);
  });

  it('pause a project after a review, and resume it', async () => {
    const path = `/control/v1/workspaces/${acme}/pause`;
    const unreviewed = await refusal(await fatima.post(path, { reason: 'security review' }));
    assert.deepEqual([unreviewed.status, unreviewed.code], [409, 'review_required']);
    const review = (unreviewed.body['error'] as Body)['review'] as Body;
    assert.deepEqual((review['keysSuspended'] as Body[]).map((entry) => entry['keyId']), [acmeKey.id], 'the review says which keys stop');
    await ok(await fatima.post(path, { reason: 'security review', acknowledge: review['digest'] }));
    const refused = await infer(harness, acmeKey.token, served);
    assert.deepEqual([refused.status, (refused.body['error'] as Body)['code']], [403, 'key_suspended']);
    assert.equal((await infer(harness, personal.token, served)).status, 200, 'only Acme stops');
    await ok(await fatima.post(`/control/v1/workspaces/${acme}/resume`, {}));
    assert.equal((await infer(harness, acmeKey.token, served)).status, 200);
  });

  it('a leaked key rotated with grace, the old secret watched until unused, then retired', async () => {
    const rotated = await ok(await fatima.post(`/control/v1/inference-keys/${acmeKey.id}/rotate`, { grace: '24h' }), 201);
    const fresh = String(rotated['token']);
    assert.equal((await infer(harness, acmeKey.token, served)).status, 200, 'the old secret still works in its grace');
    assert.equal((await infer(harness, fresh, served)).status, 200);
    await harness.runtime.usage.flush();
    const view = await ok(await fatima.get(`/control/v1/inference-keys/${acmeKey.id}`));
    const old = (view['secrets'] as Body[]).find((secret) => secret['generation'] === 0)!;
    assert.equal(old['lastUsedAt'], new Date(harness.now).toISOString(), 'the old generation\'s last use is shown');
    await ok(await fatima.post(`/control/v1/inference-keys/${acmeKey.id}/secrets/0/retire`, {}));
    assert.equal((await infer(harness, acmeKey.token, served)).status, 401);
    acmeKey = { id: acmeKey.id, token: fresh };
  });

  it('hitting the project\'s cap from the OpenAI SDK is a 402 that says why and never shows the budget', async () => {
    let refused: { readonly status: number; readonly body: Body } | undefined;
    for (let call = 0; call < 8 && refused === undefined; call += 1) {
      const result = await infer(harness, acmeKey.token, served);
      if (result.status !== 200) refused = result;
    }
    assert.equal(refused?.status, 402);
    const error = refused?.body['error'] as Body;
    assert.deepEqual([error['code'], error['type']], ['budget_exceeded', 'insufficient_quota']);
    assert.deepEqual((error['limit'] as Body)['scope'], 'workspace');
    assert.match(String(error['message']), /workspace budget for this month/);
    assert.doesNotMatch(JSON.stringify(error), /10\.00|limit_usd|Acme/, 'a workspace budget\'s amount and name are not the key holder\'s');
  });

  it('a contractor gets 30 days of access that ends by itself, and keys that cannot outlive it', async () => {
    const ends = harness.now + 30 * DAY_MS;
    const invited = await ok(await fatima.post('/control/v1/invites', { target: { workspaceId: acme, role: 'developer', accessEndsAt: new Date(ends).toISOString() } }), 201);
    assert.equal(invited['targetLabel'] ?? invited['label'] ?? 'Developer of Acme', 'Developer of Acme');
    const accepted = await harness.request('/auth/v1/invites/accept', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token: tokenOf(invited['url']), displayName: 'Frank Contractor', password: GOOD_PASSWORD, email: 'frank@contractor.test' }) });
    const frank = api(harness, await pageOf(accepted));
    const me = await ok(await frank.get('/control/v1/me'));
    // A developer previews their own key, and sees the clamp the mint then makes.
    const own = await ok(await frank.post(`/control/v1/workspaces/${acme}/key-preview`, { owner: 'personal', expiresIn: '90d' }), 200);
    assert.deepEqual((own['adjustments'] as Body[]).map((adjustment) => adjustment['field']), ['expiresAt']);
    assert.equal((own['draft'] as Body)['expiresAt'], new Date(ends).toISOString());
    const frankKey = await ok(await frank.post('/control/v1/inference-keys', { name: 'frank', allowedModels: null, owner: { kind: 'personal', userId: me['id'], workspaceId: acme }, expiresIn: '90d' }), 201);
    assert.equal(frankKey['expiresAt'], new Date(ends).toISOString());
    assert.deepEqual((frankKey['adjustments'] as Body[]).map((adjustment) => adjustment['field']), ['expiresAt']);
    assert.equal((await frank.get(`/control/v1/workspaces/${globex}`)).status, 404, 'another project is not there');
    const workspaces = ((await ok(await frank.get('/control/v1/workspaces')))['data'] as Body[]).map((entry) => entry['id']);
    assert.deepEqual(workspaces, [acme], 'Acme is the only workspace Frank sees');
    // A contractor who never signs in: a Contractor-template workspace key, held by Frank, with $500 in total.
    const preview = await ok(await fatima.post(`/control/v1/workspaces/${acme}/key-preview`, { templateId: 'contractor' }));
    const held = await mint(fatima, { name: 'frank (no sign-in)', ...(preview['draft'] as Body), heldByLabel: 'Frank (frank@contractor.test)' });
    assert.equal((held.body['heldBy'] as Body)['label'], 'Frank (frank@contractor.test)');
    // The template's budget is the key's own, from the mint.
    const budgets = (await ok(await fatima.get(`/control/v1/budgets?targetKind=key&targetId=${held.id}`)))['data'] as Body[];
    assert.deepEqual(budgets.map((budget) => [budget['window'], (budget['limit'] as Body)['amount']]), [['total', '500.000000']]);
    contractor = { token: String(frankKey['token']), ends };
  });

  it('a read-only teammate sees one project, its cost and its budget, and changes nothing', async () => {
    const invited = await ok(await fatima.post('/control/v1/invites', { target: { workspaceId: acme, role: 'viewer' } }), 201);
    const accepted = await harness.request('/auth/v1/invites/accept', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token: tokenOf(invited['url']), displayName: 'Jo Reviewer', password: GOOD_PASSWORD, email: 'jo@example.test' }) });
    const jo = api(harness, await pageOf(accepted));
    const flags = (await ok(await jo.get('/control/v1/features')))['workspaces'] as Body;
    assert.deepEqual([flags['stage'], flags['lockedWorkspaceId'], flags['mintsOwnKeys']], ['scoped', acme, false]);
    const detail = await ok(await jo.get(`/control/v1/workspaces/${acme}`));
    assert.deepEqual(detail['budget'], { window: 'month', limit: '10.00' }, 'the budget\'s size');
    const cost = harness.runtime.limits.ledger.spent({ kind: 'workspace', id: acme }, 'month', harness.now);
    const meter = detail['spend'] as Body;
    assert.deepEqual([meter['limit'], meter['spent']], ['10.00', (cost / 1e9).toFixed(2)], 'the budget meter in cost');
    const listed = ((await ok(await jo.get('/control/v1/workspaces')))['data'] as Body[]).find((entry) => entry['id'] === acme)!;
    assert.equal((listed['spend'] as Body)['limit'], '10.00', 'and in the list');
    const report = await ok(await jo.get(`/control/v1/workspaces/${acme}/spend-report`));
    assert.equal((report['total'] as Body)['costUsd'], (cost / 1e9).toFixed(6));
    const csv = (await (await jo.get(`/control/v1/workspaces/${acme}/spend-report?format=csv`)).text()).trimEnd().split('\n');
    // Counted from the end: the amounts are the last two columns, and never quoted.
    assert.deepEqual(csv[0]!.split(',').slice(-2), ['cost_usd', 'previous_cost_usd']);
    const csvNano = csv.slice(1).reduce((total, line) => total + Number(line.split(',').at(-2)!.replace('.', '')), 0);
    assert.equal(csvNano, cost, 'the export adds up to the report, to the nano-dollar');
    assert.equal((csvNano / 1e9).toFixed(6), (report['total'] as Body)['costUsd']);
    const subject = JSON.stringify(await ok(await jo.get(`/control/v1/spend/subject?workspaceId=${acme}`)));
    assert.match(subject, /"currency":"USD"/);
    assert.doesNotMatch(subject, /basis/);
    assert.equal((await jo.get(`/control/v1/workspaces/${globex}`)).status, 404);
    assert.equal((await jo.post('/control/v1/inference-keys', { name: 'x', allowedModels: null, owner: { kind: 'service', workspaceId: acme } })).status, 403, 'read-only');
    assert.equal((await jo.post(`/control/v1/workspaces/${acme}/pause`, {})).status, 403);
  });

  it('day 30: the contractor\'s access and keys end on their own', async () => {
    harness.now = contractor.ends + 1;
    const ended = await infer(harness, contractor.token, served);
    assert.deepEqual([ended.status, (ended.body['error'] as Body)['code']], [403, 'key_expired']);
    const signedIn = await passwordLogin(harness, 'frank@contractor.test', GOOD_PASSWORD);
    const frank = api(harness, await pageOf(signedIn));
    assert.equal((await frank.get('/control/v1/workspaces')).status, 403, 'signing in again reaches nothing: the role ended');
    assert.equal((await frank.get(`/control/v1/workspaces/${acme}`)).status, 403);
  });
});
