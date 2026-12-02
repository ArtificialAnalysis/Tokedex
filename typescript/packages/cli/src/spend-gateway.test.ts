// The built CLI binary against a real gateway on a loopback port, never a mock:
//   - User management on: booted as the `tokedex-gateway` bin boots it
//     (createBackendsFromEnv over embedded SQLite in a temporary directory,
//     accessStoresOf, startStandaloneServer), with a synthetic master key and
//     upstream calls answered in process.
//   - User management off: the standalone runtime always enables user
//     management, so no full boot serves the legacy usage read. Its read
//     router (createObservabilityReadApp without attribution, the master-gated
//     wire) is served instead over an in-memory embedded observability store,
//     mounted at /observability as the gateway mounts it.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { mintAccessToken } from '../../gateway/src/auth/access-token.js';
import { computeMasterKeyVerifier } from '../../gateway/src/auth/master-key.js';
import { initializeAdminState } from '../../gateway/src/compiled/admin-lifecycle.js';
import { defaultTestAuthority } from '../../gateway/src/compiled/installed-authority.fixtures.js';
import { testCredentialCustody } from '../../gateway/src/control-plane/credential-custody.fixtures.js';
import { workspaceEntity } from '../../gateway/src/access/control-plane.fixtures.js';
import { ENV, OWNER, upstreamAnswer } from '../../gateway/src/limits/limits.fixtures.js';
import { createObservabilityReadApp } from '../../gateway/src/observability/read-api/router.js';
import { createEmbeddedObservability } from '../../gateway/src/observability/store/index.js';
import type { EmbeddedObservability } from '../../gateway/src/observability/store/index.js';
import { accessStoresOf, createBackendsFromEnv } from '../../gateway/src/runtime/backends.js';
import { startStandaloneServer } from '../../gateway/src/runtime/standalone.js';
import type { StandaloneServer } from '../../gateway/src/runtime/standalone.js';

const MASTER_KEY = 'synthetic-cli-gateway-master';
const BIN = new URL('../dist/bin.js', import.meta.url).pathname;

interface Result { code: number; stdout: string; stderr: string }
/** Asynchronous: the gateway answers in this same process. */
function cli(args: string[], env: Record<string, string | undefined>): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, HOME: '/unavailable/home',
      XDG_CONFIG_HOME: '/unavailable/profile', ...env }, stdio: 'pipe' });
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => { child.kill(); }, 15_000);
    child.stdout.on('data', (text) => { stdout += String(text); });
    child.stderr.on('data', (text) => { stderr += String(text); });
    child.on('error', reject);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
    child.stdin.end();
  });
}
function data(result: Result, ...secrets: string[]) {
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, '');
  for (const secret of [MASTER_KEY, ...secrets]) assert.ok(!result.stdout.includes(secret));
  return JSON.parse(result.stdout).data;
}
function failure(result: Result, exit: number, ...secrets: string[]): string {
  assert.equal(result.code, exit, result.stderr); assert.equal(result.stdout, '');
  for (const secret of [MASTER_KEY, ...secrets]) assert.ok(!result.stderr.includes(secret));
  return JSON.parse(result.stderr).error.code as string;
}

describe('built CLI against a standalone gateway with user management on (embedded SQLite)', () => {
  // Created only when the suite runs, so a filtered-out suite leaves nothing behind.
  let dir = '';
  const installed = defaultTestAuthority();
  let server: StandaloneServer | undefined;
  let master: Record<string, string>;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cli-spend-gateway-'));
    const env = { ...ENV, TOKEDEX_OBSERVABILITY: '0', TOKEDEX_KEK_DIR: join(dir, 'kek') };
    const backends = await createBackendsFromEnv(env, { installed, storePath: join(dir, 'config.json'), warn: () => undefined });
    try {
      await backends.configStore.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER_KEY, env) } } }, installed));
      const stores = await accessStoresOf(backends);
      await stores.store.commit(randomUUID(), [{ op: 'put_entity', entity: workspaceEntity(OWNER, 'Project'), expectedRevision: null }]);
      server = await startStandaloneServer({
        store: backends.configStore, baseEnv: env, custody: testCredentialCustody(),
        compiled: { ...installed, fetchImpl: async (input) => upstreamAnswer(String(input instanceof Request ? input.url : input)) },
        userManagement: stores, backends, onShutdown: () => backends.close(), dataPlane: { warn: () => undefined, logger: () => undefined },
      });
    } catch (error) {
      await backends.close();
      throw error;
    }
    master = { TOKEDEX_HOST: `http://127.0.0.1:${server.port}`, TOKEDEX_TOKEN: MASTER_KEY };
  });
  afterAll(async () => {
    try { await server?.close(); } finally { if (dir !== '') rmSync(dir, { recursive: true, force: true }); }
  });

  /** An inference key minted by the CLI into a new owner-only file, and its public id. */
  async function inferenceKey(name: string) {
    const path = join(dir, `${name}.key`);
    const created = data(await cli(['api-keys', 'create', '--name', name, '--all-models', '--owner', JSON.stringify({ kind: 'service', workspaceId: OWNER }),
      '--token-file', path, '--json'], master));
    return { id: created.key.id as string, path, token: readFileSync(path, 'utf8').trim() };
  }

  it('names the cause of a duplicate budget, a rotation during grace and enabling a revoked key, never the gateway message', async () => {
    const key = await inferenceKey('conflicted');
    const refused = async (args: string[], code: string, fix: RegExp) => {
      const result = await cli([...args, '--json'], master);
      assert.equal(failure(result, 6, key.token), code);
      assert.match(JSON.parse(result.stderr).error.fix, fix);
      assert.doesNotMatch(result.stderr, /budget for this week|endPreviousGrace: true|a key that is/u);
    };
    const budget = ['budgets', 'create', '--target-kind', 'key', '--target-id', key.id, '--window', 'week', '--limit', '3'];
    data(await cli([...budget, '--json'], master));
    await refused(budget, 'BUDGET_EXISTS', /budgets edit/u);
    data(await cli(['api-keys', 'rotate', '--id', key.id, '--token-file', join(dir, 'conflicted-1.key'), '--json'], master));
    await refused(['api-keys', 'rotate', '--id', key.id, '--token-file', join(dir, 'conflicted-2.key')], 'ROTATION_IN_PROGRESS', /--end-previous-grace/u);
    data(await cli(['api-keys', 'revoke', '--id', key.id, '--json'], master));
    await refused(['api-keys', 'enable', '--id', key.id], 'KEY_REVOKED', /api-keys create/u);
  });

  it('creates, reads and adjusts a budget; an Idempotency-Key replays and refuses a different reuse', async () => {
    const key = await inferenceKey('adjusted');
    const created = data(await cli(['budgets', 'create', '--target-kind', 'key', '--target-id', key.id, '--window', 'total', '--limit', '10',
      '--alert-threshold', '40', '--alert-threshold', '90', '--note', 'Synthetic cap', '--json'], master)).budget;
    assert.deepEqual([created.target, created.window, created.limit, created.alertThresholds, created.note, created.counting],
      [{ kind: 'key', id: key.id }, 'total', { amount: '10.000000', currency: 'USD' }, [40, 90], 'Synthetic cap', 'since_creation']);
    const id = created.id as string;
    const spent = async () => data(await cli(['budgets', 'view', '--id', id, '--json'], master)).budget.progress.spent;
    assert.deepEqual(await spent(), { amount: '0.000000', currency: 'USD' });
    const listed = data(await cli(['budgets', 'list', '--target-kind', 'key', '--target-id', key.id, '--json'], master));
    assert.deepEqual(listed.budgets.map((budget: { id: string }) => budget.id), [id]);

    const adjust = ['budgets', 'adjust', '--id', id, '--reason-code', 'grant', '--idempotency-key', 'synthetic-retry-1', '--json'];
    const first = data(await cli([...adjust, '--amount', '1.25'], master)).adjustment;
    assert.deepEqual([first.budgetId, first.scope, first.window, first.amount, first.reasonCode],
      [id, { kind: 'key', id: key.id }, 'total', { amount: '1.250000', currency: 'USD' }, 'grant']);
    const again = data(await cli([...adjust, '--amount', '1.25'], master)).adjustment;
    assert.equal(again.id, first.id, 'the same key replays the first adjustment');
    assert.deepEqual(await spent(), { amount: '1.250000', currency: 'USD' }, 'and applies nothing twice');
    assert.equal(failure(await cli([...adjust, '--amount', '2'], master), 6), 'CONFLICT');
    assert.deepEqual(await spent(), { amount: '1.250000', currency: 'USD' });

    // A short key is public data: the real handler's reply keeps its field names, and a replay returns the same settlement.
    const short = ['budgets', 'adjust', '--id', id, '--reason-code', 'grant', '--idempotency-key', 'id', '--amount', '0.75', '--json'];
    const made = data(await cli(short, master)).adjustment;
    assert.deepEqual(Object.keys(made), ['id', 'budgetId', 'scope', 'window', 'amount', 'reasonCode']);
    assert.match(made.id, /^adj:[0-9a-f]{40}$/u);
    assert.deepEqual({ ...made, id: null }, { id: null, budgetId: id, scope: { kind: 'key', id: key.id }, window: 'total',
      amount: { amount: '0.750000', currency: 'USD' }, reasonCode: 'grant' });
    assert.deepEqual(data(await cli(short, master)).adjustment, made, 'the short key replays the same settlement');
    assert.deepEqual(await spent(), { amount: '2.000000', currency: 'USD' });
  });

  it('credits a signed negative amount, and refusals leave the budget list unchanged', async () => {
    const key = await inferenceKey('credited');
    const id = data(await cli(['budgets', 'create', '--target-kind', 'key', '--target-id', key.id, '--window', 'total', '--limit', '5', '--json'], master)).budget.id as string;
    data(await cli(['budgets', 'adjust', '--id', id, '--amount', '2', '--reason-code', 'correction', '--json'], master));
    const credit = data(await cli(['budgets', 'adjust', '--id', id, '--amount', '-0.5', '--reason-code', 'refund', '--json'], master)).adjustment;
    assert.deepEqual(credit.amount, { amount: '-0.500000', currency: 'USD' });
    // $2 counted, then $0.50 credited back: $1.50 spent and $3.50 of $5 remaining.
    const viewed = data(await cli(['budgets', 'view', '--id', id, '--json'], master)).budget.progress;
    assert.deepEqual([viewed.spent, viewed.remaining], [{ amount: '1.500000', currency: 'USD' }, { amount: '3.500000', currency: 'USD' }]);
    // Every field but progress.asOf, which is the time of the read.
    const list = async () => {
      const listed = data(await cli(['budgets', 'list', '--json'], master));
      for (const budget of listed.budgets) delete budget.progress?.asOf;
      return listed;
    };
    const before = await list();
    assert.deepEqual(before.budgets.find((budget: { id: string }) => budget.id === id).progress.spent, { amount: '1.500000', currency: 'USD' });

    const response = await fetch(`${master.TOKEDEX_HOST}/control/v1/management-keys`, { method: 'POST',
      headers: { authorization: `Bearer ${MASTER_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'scoped', grants: [{ permissions: ['budgets.manage', 'budgets.read'], scope: { workspaceIds: [OWNER] } }],
        owner: { kind: 'none', userId: null, workspaceId: null } }) });
    assert.equal(response.status, 201);
    const scoped = String(((await response.json()) as { token: string }).token);
    const credit2 = ['budgets', 'adjust', '--id', id, '--amount', '-0.5', '--reason-code', 'refund', '--json'];
    assert.equal(failure(await cli(credit2, { ...master, TOKEDEX_TOKEN: scoped }), 4, scoped), 'FORBIDDEN');
    assert.equal(data(await cli([...credit2, '--dry-run'], master)).preview.applied, false);
    assert.equal(failure(await cli(['budgets', 'adjust', '--id', id, '--amount', '0', '--reason-code', 'refund', '--json'], master), 2), 'USAGE');
    assert.deepEqual(await list(), before);
  });

  it('masks credential-shaped text, encoded master-key echoes and token links the gateway stores in a note', async () => {
    const send = async (method: string, path: string, body: unknown) => {
      const response = await fetch(`${master.TOKEDEX_HOST}${path}`, { method, headers: { authorization: `Bearer ${MASTER_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify(body) });
      assert.ok(response.ok, String(response.status));
      return (await response.json()) as { id: string };
    };
    // Written straight to the gateway: the CLI refuses these notes as input.
    const key = await inferenceKey('noted');
    const { id } = await send('POST', '/control/v1/budgets', { target: { kind: 'key', id: key.id }, window: 'month', limit: '100', note: 'Cap tokedex_mk_synthetic-placeholder-gateway' });
    const once = [...Buffer.from(MASTER_KEY)].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join('');
    for (const note of [null, `Echo ${once}`, `Echo ${once.replaceAll('%', '%25')}`, 'Visit https://gateway.example.test/?token=synthetic-link-value']) {
      if (note !== null) await send('PATCH', `/control/v1/budgets/${id}`, { note });
      const result = await cli(['budgets', 'view', '--id', id, '--json'], master);
      assert.equal(data(result, 'synthetic-placeholder', once, 'synthetic-link-value').budget.note, '█');
      assert.equal(result.stderr, '');
    }
  });

  it('reads limits with an explicit inference key only, and maps the real 401 for an unknown key', async () => {
    const key = await inferenceKey('self');
    const host = master.TOKEDEX_HOST!;
    data(await cli(['budgets', 'create', '--target-kind', 'key', '--target-id', key.id, '--window', 'total', '--limit', '3', '--json'], master));
    // Two org-wide model budgets that differ only in their public model id: two the installed test catalogue serves.
    const served = [...new Set((installed.authority.input as { deploymentGroups: readonly { publicModelId: string }[] }).deploymentGroups
      .map((group) => group.publicModelId))].sort().slice(0, 2);
    assert.equal(served.length, 2);
    for (const model of served) {
      data(await cli(['budgets', 'create', '--target-kind', 'model', '--target-id', model, '--window', 'total', '--limit', '4', '--json'], master));
    }
    const read = await cli(['limits', '--key-file', key.path, '--host', host, '--json'], { TOKEDEX_TOKEN: MASTER_KEY });
    const view = data(read, key.token);
    assert.ok(!read.stderr.includes(key.token));
    // The key's own $3 budget, nothing spent, then each model's budget with its model id, and no
    // rate limit set on the key. The raw key_id is a secret-named field, so the masker treats the
    // key's public id as an alias (accepted over-masking).
    assert.deepEqual(view, { keyId: '█', budgets: [{ scope: 'key', window: 'total', applies_via: 'explicit', resets_at: null, exhausted: false,
      limit_usd: '3.000000', spent_usd: '0.000000', remaining_usd: '3.000000' }, ...served.map((model) => (
      // The gateway discloses no amounts of a model's budget to the key.
      { scope: 'model', model, window: 'total', applies_via: 'explicit', resets_at: null, exhausted: false }))], rateLimits: [] });
    const unknown = mintAccessToken('ik', 0).token;
    const path = join(dir, 'unknown.key');
    writeFileSync(path, `${unknown}\n`, { mode: 0o600 });
    const refused = await cli(['limits', '--key-file', path, '--host', host, '--json'], {});
    assert.equal(failure(refused, 3, unknown), 'AUTHENTICATION_FAILED');
    assert.match(JSON.parse(refused.stderr).error.fix, /admin login does not apply/u);
  });

  it('refuses budget writes to an org policy budget with a conflict, leaving it unchanged', async () => {
    // The org budget is policy: set it through the gateway's policy route, as the master, in setup.
    const put = (acknowledge?: string) => fetch(`${master.TOKEDEX_HOST}/control/v1/policy`, { method: 'PUT',
      headers: { authorization: `Bearer ${MASTER_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ budget: { window: 'month', limit: '40' }, ...(acknowledge === undefined ? {} : { acknowledge }) }) });
    let response = await put();
    if (response.status === 409) {
      const review = ((await response.json()) as { error?: { review?: { digest?: string } } }).error?.review?.digest;
      response = await put(review);
    }
    assert.equal(response.status, 200, String(response.status));
    const orgBudget = async () => {
      const listed = data(await cli(['budgets', 'list', '--target-kind', 'org', '--json'], master)).budgets as Record<string, unknown>[];
      assert.equal(listed.length, 1);
      const [only] = listed as [{ progress?: { asOf?: string } }];
      delete only.progress?.asOf;
      return only as { id: string; target: unknown; limit: unknown };
    };
    const before = await orgBudget();
    assert.deepEqual([before.target, before.limit], [{ kind: 'org' }, { amount: '40.000000', currency: 'USD' }]);
    assert.equal(failure(await cli(['budgets', 'edit', '--id', before.id, '--limit', '6', '--json'], master), 6), 'CONFLICT');
    assert.equal(failure(await cli(['budgets', 'adjust', '--id', before.id, '--amount', '1', '--reason-code', 'grant', '--json'], master), 6), 'CONFLICT');
    assert.equal(failure(await cli(['budgets', 'remove', '--id', before.id, '--json'], master), 6), 'CONFLICT');
    assert.deepEqual(await orgBudget(), before);
  });
});

describe('built CLI against the legacy usage read with user management off', () => {
  const env = { ...ENV };
  let embedded: EmbeddedObservability | undefined;
  let server: Server | undefined;
  let master: Record<string, string>;

  beforeAll(async () => {
    embedded = await createEmbeddedObservability({ path: ':memory:' });
    const startedAt = '2026-09-01T10:00:00.000Z';
    embedded.store.recordBatch([{ requestId: 'req-legacy-1', trajectoryId: 'traj-legacy-1', otelTraceId: null, title: 'synthetic', endpoint: 'chat_completions',
      agentName: 'agent-synthetic', projectId: null, projectName: null, provider: 'provider-synthetic', model: 'model-synthetic', status: 'ok', keyHash: null,
      keyLabel: null, startedAt, endedAt: startedAt, durationMs: 1, finishReason: 'stop',
      usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, costUsd: 0.25 },
      requestShape: null, toolCalls: 0, toolCallNames: [], tags: [], error: null, captureText: false, requestJson: null, responseJson: null, events: [] }]);
    const reads = embedded;
    const app = createObservabilityReadApp({ env, masterKeyVerifier: computeMasterKeyVerifier(MASTER_KEY, env), readModel: reads.readModel,
      captureText: reads.captureText, status: () => reads.status() });
    server = createServer((req, res) => {
      const url = req.url ?? '/';
      if (!url.startsWith('/observability/')) { res.writeHead(404).end(); return; }
      const headers = new Headers();
      for (const name of ['authorization', 'accept']) if (typeof req.headers[name] === 'string') headers.set(name, req.headers[name]);
      void Promise.resolve(app.fetch(new Request(`http://127.0.0.1${url.slice('/observability'.length)}`, { method: req.method ?? 'GET', headers })))
        .then(async (response) => {
          res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
          res.end(Buffer.from(await response.arrayBuffer()));
        }, () => { res.writeHead(500).end(); });
    });
    await new Promise<void>((resolve) => { server!.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    assert.ok(address !== null && typeof address !== 'string');
    master = { TOKEDEX_HOST: `http://127.0.0.1:${address.port}`, TOKEDEX_TOKEN: MASTER_KEY };
  });
  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => { if (server) server.close(() => { resolve(); }); else resolve(); });
    await embedded?.close();
  });

  it('refuses ignored attribution filters, and reads install-wide totals without them', async () => {
    const report = ['usage', 'report', '--group-by', 'model', '--json'];
    assert.equal(failure(await cli([...report, '--key-id', 'key-synthetic-filter'], master), 7, 'key-synthetic-filter'), 'FILTER_UNSUPPORTED');
    const control = data(await cli(report, master));
    assert.deepEqual([control.rows.map((row: { name: string; calls: number }) => [row.name, row.calls]), control.money, control.directory],
      [[['model-synthetic', 1]], null, null]);
  });
});
