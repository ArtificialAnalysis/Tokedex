// `POST /v1/keys/report-compromised`, through the assembled root: a live
// secret revokes its key as compromised, journaled by the system actor with
// the leak reason and never with the token; every well-shaped report gets
// the same 202 whatever it named; malformed bodies and floods are refused in
// the `/v1` envelope. Without user management the route does not exist.

import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { validateControlEvent } from '@tokedex/gateway-dashboard/control-events';
import { mintAccessToken, mintAccessTokenFor } from '../auth/access-token.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { AUTH_ATTEMPTS_PER_WINDOW, AUTH_WINDOW_MS, createAuthLimiter } from './identity/auth-limiter.js';
import { trustedProxiesFromEnv } from './identity/client-address.js';
import {
  LEAK_REPORT_MAX_BODY_BYTES,
  LEAK_REPORT_RECEIVED,
  LEAK_RETRY_FIRST_MS,
  PENDING_LEAK_KEPT_PAST_TTL_MS,
  PENDING_LEAK_KIND,
  PENDING_LEAK_NAMESPACE,
  PENDING_LEAK_TTL_MS,
  REPORT_COMPROMISED_PATH,
  createLeakReportPlane,
  type LeakReportPlane,
} from './leak-report.js';
import { ENV, MASTER_AUTH, MASTER_TOKEN, ORIGIN, PLANE_ENV, bearer, chunkedPost, accessHarness, type AccessHarness, accessModels } from './control-plane.fixtures.js';

const chatBody = () => ({ model: accessModels().model, messages: [{ role: 'user', content: 'hi' }] });
const RECEIVED = JSON.stringify(LEAK_REPORT_RECEIVED);

interface Minted {
  readonly id: string;
  readonly token: string;
}

async function report(harness: AccessHarness, body: string, headers: Record<string, string> = {}): Promise<Response> {
  return harness.request(REPORT_COMPROMISED_PATH, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
}

/** Report a token, check the one answer, and wait for the report to be acted on. */
async function reportToken(harness: AccessHarness, token: string, headers: Record<string, string> = {}): Promise<void> {
  const response = await report(harness, JSON.stringify({ token }), headers);
  assert.equal(response.status, 202);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), RECEIVED);
  await harness.plane.leakReport.settled();
}

async function mint(harness: AccessHarness, family: 'inference-keys' | 'management-keys', body: Record<string, unknown>): Promise<Minted> {
  const response = await harness.request(`/control/v1/${family}`, { method: 'POST', headers: MASTER_AUTH, body: JSON.stringify(body) });
  const parsed = (await response.json()) as { id: string; token: string };
  assert.equal(response.status, 201, JSON.stringify(parsed));
  return { id: parsed.id, token: parsed.token };
}

async function keyView(harness: AccessHarness, family: 'inference-keys' | 'management-keys', id: string): Promise<Record<string, unknown>> {
  return (await (await harness.request(`/control/v1/${family}/${id}`, { headers: MASTER_AUTH })).json()) as Record<string, unknown>;
}

function chat(harness: AccessHarness, token: string): Promise<Response> {
  return harness.request('/v1/chat/completions', { method: 'POST', headers: bearer(token), body: JSON.stringify(chatBody()) });
}

async function changeEvents(harness: AccessHarness): Promise<readonly Record<string, unknown>[]> {
  return (await harness.journal()).filter((record) => String(record['eventType']).startsWith('control.change.'));
}

describe('leak report: a live secret revokes its key', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness();
  });
  afterAll(async () => {
    await harness.close();
  });

  it('revokes an inference key as compromised, journaled by the system actor without the token', async () => {
    const key = await mint(harness, 'inference-keys', { name: 'leaked', allowedModels: null });
    assert.equal((await chat(harness, key.token)).status, 200);
    const refused = await (await chat(harness, mintAccessToken('ik', 0).token)).text();
    await reportToken(harness, key.token);

    const view = await keyView(harness, 'inference-keys', key.id);
    assert.deepEqual([view['status'], view['revokedReason']], ['revoked', 'compromised']);
    const denied = await chat(harness, key.token);
    assert.equal(denied.status, 401);
    assert.equal(await denied.text(), refused, 'the revoked key gets the one /v1 401');

    const events = (await changeEvents(harness)).filter((record) => (record['resource'] as { id?: string } | undefined)?.id === key.id && (record['data'] as { action: string }).action === 'inference_key.revoke');
    assert.deepEqual(events.map((event) => event['eventType']), ['control.change.requested', 'control.change.completed']);
    for (const event of events) {
      assert.deepEqual(validateControlEvent(event).errors, []);
      assert.deepEqual(event['actor'], { kind: 'system', id: null, authMethod: 'none' });
      assert.equal(event['source'], 'runtime');
      assert.equal(JSON.stringify(event).includes(key.token.slice(38)), false, 'no event carries the secret');
    }
    assert.deepEqual(events[1]!['data'], { action: 'inference_key.revoke', outcome: 'committed', changedFields: ['status', 'secretGeneration'], reasonCode: 'leak_reported' });
    assert.equal((events[0]!['data'] as Record<string, unknown>)['reasonCode'], undefined, 'the reason is on the terminal, where the schema has it');
    assert.ok(harness.warnings.some((line) => line.includes(`inference key ${key.id} was revoked`)), 'the operator log names the key');
    assert.equal(harness.warnings.some((line) => line.includes(key.token.slice(38))), false, 'and never its secret');
  });

  it('revokes a management key and ends the sessions exchanged for it', async () => {
    const key = await mint(harness, 'management-keys', { name: 'leaked admin', preset: 'admin', owner: { kind: 'none', userId: null, workspaceId: null } });
    const exchanged = await harness.request('/auth/v1/session', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ credential: key.token }) });
    assert.equal(exchanged.status, 200);
    const cookie = exchanged.headers.get('set-cookie')!.split(';')[0]!;
    assert.equal((await harness.request('/control/v1/me', { headers: { cookie } })).status, 200);

    await reportToken(harness, key.token);
    assert.deepEqual([(await keyView(harness, 'management-keys', key.id))['status'], (await keyView(harness, 'management-keys', key.id))['revokedReason']], ['revoked', 'compromised']);
    assert.equal((await harness.request('/control/v1/me', { headers: bearer(key.token) })).status, 401);
    assert.equal((await harness.request('/control/v1/me', { headers: { cookie } })).status, 401, 'its session died with it');
  });

  it('takes a superseded secret inside its grace, and a disabled key\'s secret, but not a secret whose grace ended', async () => {
    const rotating = await mint(harness, 'inference-keys', { name: 'rotating', allowedModels: null });
    const rotated = (await (await harness.request(`/control/v1/inference-keys/${rotating.id}/rotate`, { method: 'POST', headers: MASTER_AUTH, body: JSON.stringify({ grace: '1h' }) })).json()) as { token: string };
    await reportToken(harness, rotating.token);
    assert.equal((await keyView(harness, 'inference-keys', rotating.id))['status'], 'revoked', 'the old secret still worked, so it proves a hold on the key');
    assert.equal((await chat(harness, rotated.token)).status, 401, 'every generation died');

    const disabled = await mint(harness, 'inference-keys', { name: 'disabled', allowedModels: null });
    await harness.request(`/control/v1/inference-keys/${disabled.id}/disable`, { method: 'POST', headers: MASTER_AUTH, body: '{}' });
    await reportToken(harness, disabled.token);
    assert.equal((await keyView(harness, 'inference-keys', disabled.id))['status'], 'revoked', 'a disabled key could be enabled again; a leaked one must not be');

    const ended = await mint(harness, 'inference-keys', { name: 'ended', allowedModels: null });
    await harness.request(`/control/v1/inference-keys/${ended.id}/rotate`, { method: 'POST', headers: MASTER_AUTH, body: JSON.stringify({ grace: '1h' }) });
    harness.now += 2 * 3_600_000;
    try {
      await reportToken(harness, ended.token);
      assert.equal((await keyView(harness, 'inference-keys', ended.id))['status'], 'active', 'a secret that no longer authenticates proves nothing');
    } finally {
      harness.now -= 2 * 3_600_000;
    }
  });
});

describe('leak report: one answer, whatever the report named', () => {
  let harness: AccessHarness;
  const legacy = mintVirtualKey(undefined, ENV);
  beforeAll(async () => {
    harness = await accessHarness();
  });
  afterAll(async () => {
    await harness.close();
  });

  it('answers the same 202 for noise, near misses and other families, and changes nothing', async () => {
    const live = await mint(harness, 'inference-keys', { name: 'live', allowedModels: null });
    const revoked = await mint(harness, 'inference-keys', { name: 'revoked', allowedModels: null });
    await harness.request(`/control/v1/inference-keys/${revoked.id}/revoke`, { method: 'POST', headers: MASTER_AUTH, body: '{}' });
    const exchanged = await harness.request('/auth/v1/session', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ credential: MASTER_TOKEN }) });
    const sessionToken = exchanged.headers.get('set-cookie')!.split(';')[0]!.split('=')[1]!;
    const badChecksum = `${live.token.slice(0, -1)}${live.token.endsWith('A') ? 'B' : 'A'}`;
    const revision = (await harness.store.revision()).revision;
    const changes = (await changeEvents(harness)).length;

    const reports: readonly (readonly [string, string])[] = [
      ['an unknown key id', mintAccessToken('ik', 0).token],
      ['a bad checksum', badChecksum],
      ['a wrong secret for a live key', mintAccessTokenFor('ik', live.id).token],
      ['a management-key type over an inference key id', mintAccessTokenFor('mk', live.id).token],
      ['a revoked key', revoked.token],
      ['a session token', sessionToken],
      ['a legacy tokedex_vk_ key', legacy.token],
      ['the master key', MASTER_TOKEN],
      ['a provider key', 'sk-test'],
      ['an empty string', ''],
    ];
    for (const [label, token] of reports) {
      const response = await report(harness, JSON.stringify({ token }));
      assert.equal(response.status, 202, label);
      assert.equal(await response.text(), RECEIVED, label);
    }
    // An Authorization header is not read: presenting the master key revokes nothing extra.
    await reportToken(harness, 'not a token', MASTER_AUTH);
    await harness.plane.leakReport.settled();

    assert.equal((await harness.store.revision()).revision, revision, 'no report wrote to the access store');
    assert.equal((await changeEvents(harness)).length, changes, 'no report journaled a change');
    assert.equal((await chat(harness, live.token)).status, 200, 'the live key the near misses named still serves');
    assert.equal((await harness.request('/control/v1/me', { headers: { cookie: `${exchanged.headers.get('set-cookie')!.split(';')[0]!}` } })).status, 200, 'the session survives');
  });

  it('refuses a body that is not a small JSON object with a string token, in the /v1 envelope', async () => {
    for (const body of ['', 'not json', '[]', '"tokedex_ik_"', 'null', '{}', '{"token":5}', JSON.stringify({ token: 'x'.repeat(LEAK_REPORT_MAX_BODY_BYTES) })]) {
      const response = await report(harness, body);
      assert.equal(response.status, 400, body.slice(0, 40));
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), { error: { message: 'the body must be a JSON object with a string "token"', type: 'invalid_request_error', code: 'invalid_request' } });
    }
  });

  it('stops reading an oversized body with no Content-Length at the cap', async () => {
    const upload = chunkedPost({ 'content-type': 'application/json' }, '{"token":"', 64 * 1024 * 1024);
    const response = await harness.request(REPORT_COMPROMISED_PATH, upload.init);
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'invalid_request');
    assert.ok(upload.pulled() < 1024 * 1024, `the report read ${upload.pulled()} bytes of a 64 MiB body`);
  });

  it('limits reports per address, in windows of its own', async () => {
    harness.peer = '203.0.113.7';
    try {
      for (let attempt = 0; attempt < AUTH_ATTEMPTS_PER_WINDOW; attempt += 1) assert.equal((await report(harness, JSON.stringify({ token: 'x' }))).status, 202);
      const limited = await report(harness, JSON.stringify({ token: 'x' }));
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get('cache-control'), 'no-store');
      assert.match(limited.headers.get('retry-after') ?? '', /^[1-9][0-9]*$/);
      assert.deepEqual(((await limited.json()) as { error: Record<string, string> }).error, { message: 'too many leak reports from this address; try again shortly', type: 'rate_limit_error', code: 'rate_limited' });
      // A malformed body counts too: the limit comes before the body is read.
      assert.equal((await report(harness, 'not json')).status, 429);

      // The sign-in limit keeps its own count for the same address.
      const signIn = await harness.request('/auth/v1/session', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ credential: 'wrong' }) });
      assert.equal(signIn.status, 401);

      harness.peer = '203.0.113.8';
      assert.equal((await report(harness, JSON.stringify({ token: 'x' }))).status, 202, 'another address has its own window');
      harness.peer = '203.0.113.7';
      harness.now += AUTH_WINDOW_MS;
      assert.equal((await report(harness, JSON.stringify({ token: 'x' }))).status, 202, 'a window ends');
    } finally {
      harness.peer = undefined;
      await harness.plane.leakReport.settled();
    }
  });
});

describe('leak report: while the audit journal cannot append', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness();
  });
  afterAll(async () => {
    await harness.close();
  });

  it('leak-report-kept-through-journal-outage: the revocation follows the audit mode, and the report is kept and retried until the key is revoked', async () => {
    const key = await mint(harness, 'inference-keys', { name: 'leaked', allowedModels: null });
    const journal = harness.coordinator.journal as { append: (event: unknown) => Promise<unknown> };
    const append = journal.append.bind(journal);
    journal.append = async () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    };
    // local-required: no unaudited change, an administrator's included.
    const byAdmin = await harness.request(`/control/v1/inference-keys/${key.id}/revoke`, { method: 'POST', headers: MASTER_AUTH, body: JSON.stringify({ reason: 'compromised' }) });
    assert.equal(byAdmin.status, 503);
    await reportToken(harness, key.token);
    assert.equal((await chat(harness, key.token)).status, 200, 'the key serves while nothing can be revoked');
    const pending = await harness.store.ephemeral.listByParent(PENDING_LEAK_NAMESPACE, PENDING_LEAK_KIND, 'pending', new Date(harness.now).toISOString(), 10);
    assert.deepEqual(pending.map((record) => record.id), [key.id], 'the report is kept, by key id');
    assert.equal(JSON.stringify(pending).includes(key.token), false, 'never the token');
    const logged = harness.warnings.filter((line) => line.includes(key.id));
    assert.ok(logged.some((line) => /retried until the key is revoked/.test(line) && /local-best-effort/.test(line)), JSON.stringify(logged));
    assert.equal(logged.some((line) => line.includes(key.token)), false);

    // Still down: a retry is refused again and the report stays.
    await harness.plane.leakReport.retryPending();
    assert.equal((await chat(harness, key.token)).status, 200);

    journal.append = append;
    await harness.plane.leakReport.retryPending();
    assert.equal((await chat(harness, key.token)).status, 401, 'revoked once the journal takes the event');
    const view = await keyView(harness, 'inference-keys', key.id);
    assert.deepEqual([view['status'], view['revokedReason']], ['revoked', 'compromised']);
    const completed = (await changeEvents(harness)).find((record) => record['eventType'] === 'control.change.completed' && (record['resource'] as { id?: string } | undefined)?.id === key.id && (record['data'] as { action: string }).action === 'inference_key.revoke');
    assert.equal((completed?.['data'] as { reasonCode?: string } | undefined)?.reasonCode, 'leak_reported');
    assert.deepEqual(await harness.store.ephemeral.listByParent(PENDING_LEAK_NAMESPACE, PENDING_LEAK_KIND, 'pending', new Date(harness.now).toISOString(), 10), []);
  });
});

/** Make `target[method]` reject with `error` until the returned function puts it back. */
function failing(target: object, method: string, error: Error): () => void {
  const slots = target as Record<string, unknown>;
  const own = Object.prototype.hasOwnProperty.call(target, method);
  const original = slots[method];
  slots[method] = async () => {
    throw error;
  };
  return () => {
    if (own) slots[method] = original;
    else delete slots[method];
  };
}

interface RetryTimer {
  readonly ms: number;
  readonly run: () => Promise<void>;
}

/** A plane over the harness's service whose retries wait in `timers` until a test runs them. */
function timedPlane(harness: AccessHarness): { readonly plane: LeakReportPlane; readonly timers: RetryTimer[]; readonly warnings: string[] } {
  const timers: RetryTimer[] = [];
  const warnings: string[] = [];
  const plane = createLeakReportPlane({
    service: harness.runtime.service,
    env: PLANE_ENV,
    limiter: createAuthLimiter({ trusted: trustedProxiesFromEnv(PLANE_ENV), now: () => harness.now, warn: () => undefined }),
    now: () => harness.now,
    warn: (message) => warnings.push(message),
    retryAfter: (ms, run) => timers.push({ ms, run }),
  });
  return { plane, timers, warnings };
}

async function reportTo(plane: LeakReportPlane, token: string): Promise<void> {
  const response = await plane.app.request(`${ORIGIN}${REPORT_COMPROMISED_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  assert.equal(response.status, 202);
  await plane.settled();
}

async function pendingReports(harness: AccessHarness) {
  return harness.store.ephemeral.listByParent(PENDING_LEAK_NAMESPACE, PENDING_LEAK_KIND, 'pending', new Date(harness.now).toISOString(), 10);
}

describe('leak report: while the access store fails too', () => {
  let harness: AccessHarness;
  let journal: object;
  const journalDown = () => failing(journal, 'append', Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
  const storeDown = (method: 'put' | 'listByParent' | 'compareAndSet', message: string) => failing(harness.store.ephemeral, method, new Error(message));
  beforeAll(async () => {
    harness = await accessHarness();
    journal = harness.coordinator.journal!;
  });
  afterAll(async () => {
    await harness.close();
  });

  it('holds a report the store cannot take, says the key is still live, stores it once the store answers, and revokes it once the journal does', async () => {
    const key = await mint(harness, 'inference-keys', { name: 'leaked', allowedModels: null });
    const { plane, timers, warnings } = timedPlane(harness);
    const journalUp = journalDown();
    const storeUp = storeDown('put', 'connection terminated unexpectedly');
    const reportedAt = harness.now;
    try {
      await reportTo(plane, key.token);
      assert.equal((await chat(harness, key.token)).status, 200, 'nothing can revoke it yet');
      assert.deepEqual(await pendingReports(harness), [], 'the store took nothing');
      const logged = warnings.filter((line) => line.includes(key.id));
      assert.ok(logged.some((line) => /still live/.test(line) && /could not be stored/.test(line) && /this replica holds it/.test(line)), JSON.stringify(logged));
      assert.equal(logged.some((line) => line.includes(key.token)), false, 'never the token');
      assert.deepEqual(timers.map((timer) => timer.ms), [LEAK_RETRY_FIRST_MS], 'yet a retry is on the timer');

      // Both still down: refused again, and the next retry a longer wait away.
      await timers.shift()!.run();
      assert.deepEqual(timers.map((timer) => timer.ms), [2 * LEAK_RETRY_FIRST_MS]);
      assert.equal(warnings.filter((line) => /could not be stored/.test(line)).length, 1, 'the store refusal is logged once, not every retry');

      // The store answers first: the report moves into it, dated when it was made.
      storeUp();
      harness.now += 5_000;
      await timers.shift()!.run();
      const stored = await pendingReports(harness);
      assert.deepEqual(stored.map((record) => [record.id, record.body['reportedAt'], record.expiresAt]), [[key.id, reportedAt, new Date(reportedAt + PENDING_LEAK_TTL_MS + PENDING_LEAK_KEPT_PAST_TTL_MS).toISOString()]]);
      assert.equal(timers.length, 1);

      journalUp();
      await timers.shift()!.run();
      assert.equal((await chat(harness, key.token)).status, 401, 'revoked once the journal takes the event');
      assert.deepEqual(await pendingReports(harness), []);
      assert.deepEqual(timers, [], 'nothing is left, so nothing is scheduled');
    } finally {
      storeUp();
      journalUp();
      harness.now = reportedAt;
    }
  });

  it('revokes a held report from memory when the journal returns first, and gives one up only after a week, saying the key is still live', async () => {
    const held = await mint(harness, 'inference-keys', { name: 'held', allowedModels: null });
    const abandoned = await mint(harness, 'inference-keys', { name: 'abandoned', allowedModels: null });
    const { plane, timers, warnings } = timedPlane(harness);
    let journalUp = journalDown();
    const storeUp = storeDown('put', 'connection refused');
    const start = harness.now;
    try {
      await reportTo(plane, held.token);
      journalUp();
      await timers.shift()!.run();
      assert.equal((await chat(harness, held.token)).status, 401, 'the replica that held it revoked it');
      assert.equal(timers.length, 0);

      journalUp = journalDown();
      await reportTo(plane, abandoned.token);
      assert.deepEqual(timers.map((timer) => timer.ms), [LEAK_RETRY_FIRST_MS], 'a clean pass started the delay over');
      harness.now += PENDING_LEAK_TTL_MS;
      await timers.shift()!.run();
      assert.ok(warnings.some((line) => line.includes(abandoned.id) && /still live/.test(line) && /given up/.test(line)), JSON.stringify(warnings));
      assert.deepEqual(timers, [], 'nothing is left to retry');
    } finally {
      storeUp();
      journalUp();
      harness.now = start;
    }
    assert.equal((await chat(harness, abandoned.token)).status, 200);
  });

  it('gives up a stored report after a week, saying once that the key is still live, before the store lets it lapse', async () => {
    const key = await mint(harness, 'inference-keys', { name: 'lapsed', allowedModels: null });
    const { plane, timers, warnings } = timedPlane(harness);
    const journalUp = journalDown();
    const start = harness.now;
    const givenUp = (lines: readonly string[]) => lines.filter((line) => line.includes(key.id) && /given up/.test(line));
    try {
      await reportTo(plane, key.token);
      assert.deepEqual((await pendingReports(harness)).map((record) => record.expiresAt), [new Date(start + PENDING_LEAK_TTL_MS + PENDING_LEAK_KEPT_PAST_TTL_MS).toISOString()], 'the store keeps it past its week');

      harness.now = start + PENDING_LEAK_TTL_MS - 1;
      await timers.shift()!.run();
      assert.deepEqual(givenUp(warnings), []);
      assert.deepEqual((await pendingReports(harness)).map((record) => record.id), [key.id], 'still retried within its week');

      harness.now = start + PENDING_LEAK_TTL_MS;
      await timers.shift()!.run();
      assert.equal(givenUp(warnings).length, 1, JSON.stringify(warnings));
      assert.match(givenUp(warnings)[0]!, /still live/);
      assert.deepEqual(await pendingReports(harness), [], 'cleared once given up');
      assert.deepEqual(timers, [], 'nothing is left to retry');

      // A replica starting afterwards has nothing left to give up, or to log.
      const later = timedPlane(harness);
      await later.plane.retryPending();
      assert.deepEqual([later.warnings, later.timers], [[], []]);
    } finally {
      journalUp();
      harness.now = start;
    }
    assert.equal((await chat(harness, key.token)).status, 200, 'the key is still live, as the line says');
  });

  it('keeps retrying when a retry cannot read or clear the store, and says the key is still live', async () => {
    const key = await mint(harness, 'inference-keys', { name: 'leaked', allowedModels: null });
    const { plane, timers, warnings } = timedPlane(harness);
    const journalUp = journalDown();
    let readUp = () => undefined as void;
    let clearUp = () => undefined as void;
    try {
      await reportTo(plane, key.token);
      assert.deepEqual((await pendingReports(harness)).map((record) => record.id), [key.id]);
      assert.deepEqual(timers.map((timer) => timer.ms), [LEAK_RETRY_FIRST_MS]);

      readUp = storeDown('listByParent', 'connection reset by peer');
      await timers.shift()!.run();
      assert.ok(warnings.some((line) => /pending leak reports could not be read/.test(line) && /still live/.test(line)), JSON.stringify(warnings));
      assert.deepEqual(timers.map((timer) => timer.ms), [2 * LEAK_RETRY_FIRST_MS], 'the failed retry scheduled the next');
      // As at boot: the read error is logged, not thrown, and one retry stays on the timer.
      await plane.retryPending();
      assert.equal(timers.length, 1);

      readUp();
      journalUp();
      clearUp = storeDown('compareAndSet', 'canceling statement due to statement timeout');
      await timers.shift()!.run();
      assert.equal((await chat(harness, key.token)).status, 401, 'revoked');
      assert.ok(warnings.some((line) => line.includes(key.id) && /could not be cleared/.test(line)), JSON.stringify(warnings));
      assert.deepEqual(timers.map((timer) => timer.ms), [4 * LEAK_RETRY_FIRST_MS], 'the report it could not clear is retried');

      clearUp();
      await timers.shift()!.run();
      assert.deepEqual(await pendingReports(harness), [], 'the next retry finds the key revoked and clears its report');
      assert.deepEqual(timers, []);
    } finally {
      readUp();
      clearUp();
      journalUp();
    }
  });
});
