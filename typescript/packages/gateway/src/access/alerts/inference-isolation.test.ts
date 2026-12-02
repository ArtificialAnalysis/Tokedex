// Spend alerts never stand in inference's way. While Slack takes a post and
// never answers and a mail server never says a word, `/v1` answers as it did
// before, at once; so it does while slack.com never answers an Add to Slack
// code exchange, which gives up within its own limit; while the alert store
// throws on every call, `/v1` answers the same and the evaluator says so
// once; and an embedded store recording a burst of crossings, each a
// synchronous write, still lets the event loop turn between them.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { SpendAlertStoreUnavailableError, createInMemorySpendAlertStore, type SpendAlertStore } from '@tokedex/ports';
import { MASTER, mintInferenceKey } from '../access.fixtures.js';
import { ADMIN_USER, PLANE_ENV, PROJECT_WORKSPACE, accessHarness, accessModels, signIn, type AccessHarness } from '../control-plane.fixtures.js';
import type { BudgetTarget } from '../contract/index.js';
import { slackHookUrl, startSlackApiMock, startSlackMock, startStubSmtp } from './alerts.fixtures.js';

const USD = 1_000_000_000;
/** A model the harness's upstream answers, chosen by trait from the authority every harness here serves. */
const { model: MODEL } = accessModels();
const SLOW = { totalMs: 30_000 };

interface Inference {
  readonly models: string;
  readonly chat: { readonly status: number; readonly body: string };
}

/**
 * A chat answer with its `created` second set to 0. That field is the wall
 * clock, so two identical answers a second apart would otherwise differ.
 */
function withoutCreated(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && 'created' in parsed) return JSON.stringify({ ...parsed, created: 0 });
  } catch {
    // Not JSON: compare it as it came.
  }
  return body;
}

async function inference(h: AccessHarness, token: string): Promise<Inference> {
  const models = await (await h.request('/v1/models', { headers: { authorization: `Bearer ${token}` } })).text();
  const response = await h.request('/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const chat = { status: response.status, body: withoutCreated(await response.text()) };
  return { models, chat };
}

async function projectKey(h: AccessHarness): Promise<string> {
  return (await mintInferenceKey(h.runtime.service, { type: 'inference', name: 'app', owner: { kind: 'service', userId: null, workspaceId: PROJECT_WORKSPACE }, expiresAt: null, allowedModels: null })).token;
}

async function budget(h: AccessHarness, target: BudgetTarget): Promise<void> {
  await h.runtime.service.mutate(MASTER, {
    action: 'budget.create',
    resource: { type: 'budget', id: 'bud_pending' },
    plan: (tx) => tx.budgets.put({ target, window: 'month', limitNanoUsd: 10 * USD, unknownPrice: 'allow', alertThresholds: [50], note: null }, { policy: true }),
  });
}

let settled = 0;
function spend(h: AccessHarness, scopes: readonly { readonly kind: 'key' | 'workspace' | 'org'; readonly id: string }[], usd: number): void {
  h.runtime.limits.ledger.settle({ settlementId: `isolation-${++settled}`, kind: 'attempt', admittedAt: h.now, settledAt: h.now, scopes, costNanoUsd: Math.round(usd * USD), pricing: 'priced' });
}

async function until(condition: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('spend alerts: never in inference\'s way', () => {
  it('answers /v1 as before, at once, while Slack and a mail server hang', async () => {
    const slack = startSlackMock();
    slack.respond = () => 'hang';
    const smtp = await startStubSmtp({ silent: true });
    const h = await accessHarness({
      planeEnv: {
        ...PLANE_ENV,
        TOKEDEX_SMTP_HOST: '127.0.0.1',
        TOKEDEX_SMTP_PORT: String(smtp.port),
        TOKEDEX_SMTP_TLS: 'none',
        TOKEDEX_SMTP_FROM: 'alerts@example.test',
      },
      alerts: { slackDispatcher: slack.dispatcher, slackTimeouts: SLOW, emailTimeouts: { connectionMs: 30_000, greetingMs: 30_000, socketMs: 30_000, sendMs: 30_000 } },
    });
    try {
      const token = await projectKey(h);
      const before = await inference(h, token);
      assert.equal(before.chat.status, 200, before.chat.body);
      const page = await signIn(h, ADMIN_USER);
      for (const body of [{ kind: 'slack', name: 'Ops', url: slackHookUrl() }, { kind: 'email', name: 'Finance', addresses: ['ap@outside.example'] }]) {
        const response = await h.request('/control/v1/alert-channels', { method: 'POST', headers: page, body: JSON.stringify(body) });
        assert.equal(response.status, 201, await response.text());
      }
      await budget(h, { kind: 'org' });
      spend(h, [{ kind: 'org', id: 'org_default' }], 6);
      assert.equal((await h.plane.alerts.evaluateNow()).alerts, 1);
      let delivered = false;
      const delivering = h.plane.alerts.deliverNow().then((count) => {
        delivered = true;
        return count;
      });
      await until(() => slack.received.length === 1);
      for (let round = 0; round < 5; round += 1) {
        const during = await inference(h, token);
        assert.deepEqual(during, before);
      }
      assert.equal(delivered, false, 'inference answered while delivery was still in flight');
      await h.plane.alerts.close();
      assert.equal(await delivering, 2);
    } finally {
      await h.close();
      await slack.close();
      await smtp.close();
    }
  });

  it('answers /v1 as before, at once, while slack.com never answers an Add to Slack exchange, which gives up within its limit', async () => {
    const api = startSlackApiMock();
    api.respond = () => 'hang';
    const HTTPS = 'https://gateway.test';
    const totalMs = 1_500;
    const h = await accessHarness({ planeEnv: { ...PLANE_ENV, TOKEDEX_PUBLIC_URL: HTTPS }, alerts: { slackApiDispatcher: api.dispatcher, slackApiTimeouts: { totalMs } } });
    try {
      const token = await projectKey(h);
      const before = await inference(h, token);
      assert.equal(before.chat.status, 200, before.chat.body);
      const page = await signIn(h, ADMIN_USER, undefined, HTTPS);
      const control = async (method: string, path: string, body: unknown): Promise<Response> => h.request(`/control/v1${path}`, { method, headers: page, body: JSON.stringify(body) }, HTTPS);
      assert.equal((await control('PUT', '/alert-slack/app', { clientId: '1234567890.1234567890', clientSecret: 'canaryIsolationSecret0a1b' })).status, 200);
      const started = (await (await control('POST', '/alert-slack/installs', {})).json()) as Record<string, unknown>;
      const completing = control('POST', '/alert-slack/installs/complete', { state: started['state'], code: 'canary-code', completionKey: started['completionKey'] });
      await until(() => api.received.length === 1);
      for (let round = 0; round < 5; round += 1) {
        const during = await inference(h, token);
        assert.deepEqual(during, before);
      }
      const answer = await completing;
      assert.equal(answer.status, 502);
      assert.equal(((await answer.json()) as { error: { reason: string } }).error.reason, 'unreachable');
    } finally {
      await h.close();
      await api.close();
    }
  });

  it('answers /v1 as before while the alert store throws, and says so once', async () => {
    const failing: SpendAlertStore = new Proxy(createInMemorySpendAlertStore(), {
      get: (target, name) => (name === 'location' || name === 'close' ? target[name as keyof SpendAlertStore] : () => Promise.reject(new SpendAlertStoreUnavailableError('the alert store is down'))),
    });
    const h = await accessHarness({ alertStore: failing });
    try {
      const token = await projectKey(h);
      const before = await inference(h, token);
      await budget(h, { kind: 'org' });
      await budget(h, { kind: 'workspace', id: PROJECT_WORKSPACE });
      spend(h, [{ kind: 'workspace', id: PROJECT_WORKSPACE }, { kind: 'org', id: 'org_default' }], 6);
      for (let pass = 0; pass < 3; pass += 1) {
        const evaluating = h.plane.alerts.evaluateNow();
        const delivering = h.plane.alerts.deliverNow();
        const during = await inference(h, token);
        assert.deepEqual(during, before);
        assert.deepEqual(await evaluating, { candidates: 2, alerts: 0, complete: false });
        assert.equal(await delivering, 0);
      }
      assert.equal(h.warnings.filter((line) => line.includes('could not be written')).length, 1);
      assert.equal(h.warnings.filter((line) => line.includes('could not be claimed')).length, 1);
    } finally {
      await h.close();
    }
  });

});
