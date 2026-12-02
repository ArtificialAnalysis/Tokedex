// A credit (`POST /control/v1/budgets/:id/adjustments` with a negative
// amount) gives back at most what the budget has counted, and with replicas
// sharing one Postgres that is judged by the database, under the counter's
// lock: two refunds of one $5 spend sent to two replicas together, or to a
// replica whose view has not yet seen the other's refund, apply once, so the
// counter never drops below where the budget counts from and the budget
// admits no more than its limit.
//
// Every case goes through the real composition root: createBackendsFromEnv
// opens each replica's stores (its own pool, access service, ledger and
// coordinator, over one random schema), startStandaloneServer serves it on a
// random port, spend comes from real `/v1/chat/completions` calls answered in
// process, and every control call is HTTP as the master key.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { spendWindowStart, type SpendStore } from '@tokedex/ports';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import type { StoreState } from '../config/store-state.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import type { AccessStores } from '../access/runtime.js';
import { accessStoresOf, createBackendsFromEnv, type Backends } from '../runtime/backends.js';
import { startStandaloneServer, type StandaloneServer } from '../runtime/standalone.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { limitsModel } from './limits.fixtures.js';

const BASE_ENV = testEnv({ OPENAI_API_KEY: 'sk-test', GEMINI_API_KEY: 'gemini-test' });
const MASTER = 'credits-master';
const CUSTODY = testCredentialCustody();
const NANO = 1_000_000_000;
const LIMITS_MODEL = limitsModel(defaultTestAuthority());
const MODEL = LIMITS_MODEL.model;
const DATABASE_URL = process.env.TOKEDEX_TEST_DATABASE_URL;

type Body = Record<string, unknown>;

function initialState(env: Record<string, string>): StoreState {
  return initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, env) } } }, defaultTestAuthority());
}

/** The upstream, answered in process: a Gemini response of 1 input and 1 output token. */
const upstream: typeof fetch = async () => Response.json({
  responseId: 'google-upstream', modelVersion: MODEL,
  candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
});

/**
 * Forces concurrent adjustments to overlap: while armed, the spend store's
 * `apply` of an adjustment waits until `parties` replicas have reached it.
 * Reaching it means the route has already judged the credit against that
 * replica's view, so every replica passes its own check before any writes:
 * the overlap requests arriving together produce. Disarmed, it is the store.
 */
function adjustmentWriteBarrier(timeoutMs = 3_000) {
  let parties = 0;
  let arrived = 0;
  let release: () => void = () => undefined;
  let all: Promise<void> = Promise.resolve();
  return {
    arm(count: number) {
      parties = count;
      arrived = 0;
      all = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    disarm() {
      parties = 0;
      release();
    },
    wrap(inner: SpendStore): SpendStore {
      return {
        ...inner,
        async apply(entries, options) {
          if (parties > 0 && entries.some((entry) => entry.kind === 'adjustment')) {
            arrived += 1;
            if (arrived >= parties) release();
            await Promise.race([all, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
          }
          return inner.apply(entries, options);
        },
      };
    },
  };
}

async function boot(backends: Backends, env: Record<string, string>, stores: AccessStores): Promise<StandaloneServer> {
  return startStandaloneServer({
    store: backends.configStore,
    baseEnv: env,
    custody: CUSTODY,
    compiled: { ...defaultTestAuthority(), fetchImpl: upstream },
    userManagement: stores,
    backends,
    dataPlane: { warn: () => undefined, logger: () => undefined },
  });
}

async function call(server: StandaloneServer, method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> {
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Body) };
}

async function infer(server: StandaloneServer, token: string): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
  });
  await response.arrayBuffer();
  return response.status;
}

/** Prices the model at $2.50 per token, so each call (1 token in, 1 out) costs $5. */
async function priceModel(server: StandaloneServer): Promise<void> {
  const priced = await call(server, 'POST', '/control/v1/pricing/overrides', { provider: LIMITS_MODEL.provider, model: LIMITS_MODEL.upstream, price: { input: '2500000', output: '2500000' } });
  assert.ok(priced.status === 201 || priced.status === 200, JSON.stringify(priced.body));
}

/** A key and a $5 monthly budget on it; one $5 call spends it, and the next is refused. */
async function spentBudget(server: StandaloneServer): Promise<{ keyId: string; token: string; budgetId: string }> {
  const minted = await call(server, 'POST', '/control/v1/inference-keys', { name: 'credits', allowedModels: [MODEL] });
  assert.equal(minted.status, 201, JSON.stringify(minted.body));
  const keyId = String(minted.body['id']);
  const token = String(minted.body['token']);
  const budget = await call(server, 'POST', '/control/v1/budgets', { target: { kind: 'key', id: keyId }, window: 'month', limit: '5' });
  assert.equal(budget.status, 201, JSON.stringify(budget.body));
  assert.equal(await infer(server, token), 200);
  assert.equal(await infer(server, token), 402);
  return { keyId, token, budgetId: String(budget.body['id']) };
}

async function refund(server: StandaloneServer, budgetId: string): Promise<{ status: number; body: Body }> {
  return call(server, 'POST', `/control/v1/budgets/${budgetId}/adjustments`, { amount: '-5', reasonCode: 'refund' });
}

/** The key's monthly counter as the store holds it. */
async function storedCounter(spend: SpendStore, keyId: string): Promise<number> {
  const start = spendWindowStart('month', Date.now());
  return (await spend.counters({ scopeKind: 'key', window: 'month', from: start, to: start, scopeIds: [keyId] }))[0]?.spentNanoUsd ?? 0;
}

function viewOf(server: StandaloneServer, keyId: string): number {
  return server.userManagement.limits.ledger.spent({ kind: 'key', id: keyId }, 'month', Date.now());
}

async function waitFor(what: string, condition: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** How many more $5 calls the key's budget admits on this replica, up to `cap`. */
async function admittedUntilRefused(server: StandaloneServer, token: string, cap = 4): Promise<number> {
  for (let admitted = 0; admitted < cap; admitted += 1) {
    const status = await infer(server, token);
    if (status !== 200) {
      assert.equal(status, 402, 'refused for its budget');
      return admitted;
    }
  }
  return cap;
}

/**
 * Refunds of $5 of one $5 spend: one is applied and every other refused as
 * the over-credit it is (400 `validation_failed`), the stored counter is back
 * at $0 and never below it, and the budget admits exactly one more $5 call.
 */
async function assertOneCredit(answers: readonly { status: number; body: Body }[], counter: number, admitted: () => Promise<number>): Promise<void> {
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [201, ...answers.slice(1).map(() => 400)], JSON.stringify(answers.map((answer) => answer.body)));
  for (const answer of answers.filter((each) => each.status === 400)) assert.equal((answer.body['error'] as Body)['code'], 'validation_failed');
  assert.equal(counter, 0, 'the counter returns to $0, never below it');
  assert.equal(await admitted(), 1, 'after one $5 refund of a $5 budget, one more $5 call fits');
}

describe('budget credits on one embedded gateway', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-credits-'));
  const env = { ...BASE_ENV, TOKEDEX_OBSERVABILITY: '0' };
  let backends: Backends;
  let stores: AccessStores;
  let server: StandaloneServer;

  before(async () => {
    backends = await createBackendsFromEnv(env, { installed: defaultTestAuthority(), storePath: join(dir, 'config.json'), warn: () => undefined });
    await backends.configStore.write(initialState(env));
    stores = await accessStoresOf(backends);
    server = await boot(backends, env, stores);
    await priceModel(server);
  });

  after(async () => {
    await server?.close();
    await backends?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('applies one of two concurrent refunds of one spend', async () => {
    const { keyId, token, budgetId } = await spentBudget(server);
    const answers = await Promise.all([refund(server, budgetId), refund(server, budgetId)]);
    await assertOneCredit(answers, await storedCounter(stores.spend, keyId), () => admittedUntilRefused(server, token));
  });
});

describe('budget credits across Postgres replicas', () => {
  const schema = `aa_credits_${randomBytes(6).toString('hex')}`;
  const root = mkdtempSync(join(tmpdir(), 'aa-credits-pg-'));
  const env = {
    ...BASE_ENV,
    TOKEDEX_DATABASE_URL: DATABASE_URL ?? '',
    TOKEDEX_DATABASE_SCHEMA: schema,
    TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
    TOKEDEX_KEK_DIR: join(root, 'kek'),
    TOKEDEX_SPEND_SPILL_DIR: join(root, 'spend-unwritten'),
    TOKEDEX_OBSERVABILITY: '0',
    // Lets the other replicas learn of a budget replica A created within 200 ms.
    TOKEDEX_CONFIG_POLL_INTERVAL_MS: '200',
    // No replica re-reads spend on its own during a case, so each view is as
    // stale as the case makes it; `refresh` below is the timer's work.
    TOKEDEX_SPEND_SYNC_INTERVAL_MS: '600000',
  };
  const barrier = adjustmentWriteBarrier();
  const backends: Backends[] = [];
  const stores: AccessStores[] = [];
  const servers: StandaloneServer[] = [];

  before(async () => {
    for (let replica = 0; replica < 3; replica += 1) {
      const opened = await createBackendsFromEnv(env, { installed: defaultTestAuthority(), warn: () => undefined });
      if (replica === 0) await opened.configStore.write(initialState(env));
      backends.push(opened);
      const access = await accessStoresOf(opened);
      assert.equal(access.spendShared, true);
      stores.push({ ...access, spend: barrier.wrap(access.spend) });
      servers.push(await boot(opened, env, stores[replica]!));
    }
    await priceModel(servers[0]!);
  });

  after(async () => {
    barrier.disarm();
    for (const server of servers) await server.close();
    for (const opened of backends) await opened.close();
    const postgres = await import('@tokedex/adapter-postgres');
    const { sql } = await import('kysely');
    const database = postgres.createPostgresDatabase({ url: DATABASE_URL ?? '', schema: 'public' });
    try {
      await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db);
    } finally {
      await database.close();
    }
    rmSync(root, { recursive: true, force: true });
  });

  /** Every replica's view re-read from the store, as its refresh timer would. */
  async function refreshAll(): Promise<void> {
    for (const server of servers) await server.userManagement.limits.ledger.refresh();
  }

  /** Until every replica knows the budget and counts the key's $5. */
  async function allSee(keyId: string, budgetId: string): Promise<void> {
    await servers[0]!.userManagement.limits.ledger.flush();
    await refreshAll();
    for (const server of servers) {
      await waitFor('every replica to load the budget', () => server.userManagement.service.model().entities.has(`limits/budget/${budgetId}`));
      assert.equal(viewOf(server, keyId), 5 * NANO);
    }
  }

  /** How each adjustment this journal holds ended: `outcome` or `outcome:reasonCode`. */
  async function adjustmentOutcomes(): Promise<string[]> {
    const journal = ((await backends[0]!.auditJournal?.readAll()) ?? []).map((entry) => entry.record as unknown as Body);
    return journal
      .filter((record) => record['eventType'] === 'control.change.completed' && (record['data'] as Body)['action'] === 'budget.adjust')
      .map((record) => {
        const data = record['data'] as Body;
        return data['reasonCode'] === undefined ? String(data['outcome']) : `${String(data['outcome'])}:${String(data['reasonCode'])}`;
      });
  }


  it('applies one of three refunds sent together to three replicas, each of which passed its own check', async () => {
    const [a] = servers as [StandaloneServer];
    const { keyId, token, budgetId } = await spentBudget(a);
    await allSee(keyId, budgetId);
    const before = (await adjustmentOutcomes()).length;
    barrier.arm(servers.length);
    const answers = await Promise.all(servers.map((server) => refund(server, budgetId))).finally(() => barrier.disarm());
    await refreshAll();
    await assertOneCredit(answers, await storedCounter(stores[0]!.spend, keyId), () => admittedUntilRefused(a, token));
    assert.deepEqual((await adjustmentOutcomes()).slice(before).sort(), ['committed', 'failed:write_conflict', 'failed:write_conflict'], 'the refused ones journaled as the conflict they lost, never committed');
  });

  it('refuses a second refund on a replica whose view has not seen the first', async () => {
    const [a, b] = servers as [StandaloneServer, StandaloneServer];
    const { keyId, token, budgetId } = await spentBudget(a);
    await allSee(keyId, budgetId);
    const before = (await adjustmentOutcomes()).length;
    const first = await refund(a, budgetId);
    assert.equal(viewOf(b, keyId), 5 * NANO, 'B still counts the $5 A gave back');
    const second = await refund(b, budgetId);
    await refreshAll();
    await assertOneCredit([first, second], await storedCounter(stores[0]!.spend, keyId), () => admittedUntilRefused(a, token));
    assert.equal(first.status, 201);
    assert.deepEqual((await adjustmentOutcomes()).slice(before), ['committed', 'failed:write_conflict'], 'B passed its own check and lost at the store');
  });
});
