// Budget adjustments that share an Idempotency-Key are one adjustment, on one
// gateway or across replicas sharing a Postgres, however close together they
// arrive: a retry with the same amount and reason is answered as the first
// was, a different amount is 409 `unique_conflict`, and only the request
// whose settlement the ledger took is journaled committed. The others are
// journaled as the write conflict they lost, and answered what they would
// have heard had they come second.
//
// Every case goes through the real composition root: createBackendsFromEnv
// opens each replica's stores (its own pool, access service, ledger and
// coordinator, over one random schema), startStandaloneServer serves it on a
// random port, and requests are real HTTP as the master key.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { SpendSettlement, SpendStore } from '@tokedex/ports';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import type { StoreState } from '../config/store-state.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import type { AccessStores } from '../access/runtime.js';
import { accessStoresOf, createBackendsFromEnv, type Backends } from '../runtime/backends.js';
import { startStandaloneServer, type StandaloneServer } from '../runtime/standalone.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

const BASE_ENV = testEnv({ OPENAI_API_KEY: 'sk-test', GEMINI_API_KEY: 'gemini-test' });
const MASTER = 'idempotent-adjust-master';
const CUSTODY = testCredentialCustody();
const NANO = 1_000_000_000;
const DATABASE_URL = process.env.TOKEDEX_TEST_DATABASE_URL;

type Body = Record<string, unknown>;
interface Answer { readonly replica: number; readonly amount: string; readonly status: number; readonly body: Body }

function initialState(env: Record<string, string>): StoreState {
  return initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, env) } } }, defaultTestAuthority());
}

/**
 * Forces two concurrent requests to interleave: while armed, an adjustment's
 * idempotency read returns only once `parties` replicas have made theirs, so
 * each has read "not made yet" before either writes. Disarmed, it is the store.
 */
function idempotencyReadBarrier(parties: number, timeoutMs = 3_000) {
  let armed = false;
  let arrived = 0;
  let release: () => void = () => undefined;
  let all: Promise<void> = Promise.resolve();
  return {
    arm() {
      armed = true;
      arrived = 0;
      all = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    disarm() {
      armed = false;
      release();
    },
    wrap(inner: SpendStore): SpendStore {
      return {
        ...inner,
        async settlements(filter) {
          const rows = await inner.settlements(filter);
          if (armed && filter.requestId?.startsWith('adj:') === true) {
            arrived += 1;
            if (arrived >= parties) release();
            await Promise.race([all, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
          }
          return rows;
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
    compiled: defaultTestAuthority(),
    userManagement: stores,
    backends,
    manualPolls: true,
    dataPlane: { warn: () => undefined, logger: () => undefined },
  });
}

async function call(server: StandaloneServer, method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<{ status: number; body: Body }> {
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json', ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Body) };
}

/** A key and a monthly budget on it, through the HTTP routes. */
async function keyBudget(server: StandaloneServer): Promise<string> {
  const minted = await call(server, 'POST', '/control/v1/inference-keys', { name: 'adjusted', allowedModels: null });
  assert.equal(minted.status, 201, JSON.stringify(minted.body));
  const budget = await call(server, 'POST', '/control/v1/budgets', { target: { kind: 'key', id: String(minted.body['id']) }, window: 'month', limit: '1000' });
  assert.equal(budget.status, 201, JSON.stringify(budget.body));
  return String(budget.body['id']);
}

function adjuster(servers: readonly StandaloneServer[], budgetId: () => string) {
  return async (replica: number, key: string, amount: string): Promise<Answer> => {
    const answer = await call(servers[replica]!, 'POST', `/control/v1/budgets/${budgetId()}/adjustments`, { amount, reasonCode: 'correction' }, { 'idempotency-key': key });
    return { replica, amount, ...answer };
  };
}

async function held(spend: SpendStore, answers: readonly Answer[]): Promise<readonly SpendSettlement[]> {
  const settlementId = String(answers.find((answer) => answer.body['id'] !== undefined)?.body['id'] ?? '');
  return (await spend.settlements({ requestId: settlementId, limit: 10 })).filter((entry) => entry.settlementId === settlementId);
}

/**
 * Two requests on one key with different amounts: exactly one 201, the other
 * 409 `unique_conflict`, and the ledger holds the one settlement the 201
 * announced, for the amount it announced.
 */
async function assertOneWinner(answers: readonly Answer[], spend: SpendStore): Promise<SpendSettlement> {
  const rows = await held(spend, answers);
  assert.equal(rows.length, 1, 'the ledger holds one settlement for the key');
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [201, 409], JSON.stringify(answers.map((answer) => answer.body)));
  const loser = answers.find((answer) => answer.status === 409)!;
  assert.equal((loser.body['error'] as Body)['code'], 'unique_conflict');
  const winner = answers.find((answer) => answer.status === 201)!;
  assert.equal(rows[0]!.costNanoUsd, Number(winner.amount) * NANO, 'the 201 announced the amount the ledger holds');
  return rows[0]!;
}

describe('adjustments sharing an Idempotency-Key on one embedded gateway', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-idempotent-adjust-'));
  const env = { ...BASE_ENV, TOKEDEX_OBSERVABILITY: '0' };
  const servers: StandaloneServer[] = [];
  let backends: Backends;
  let stores: AccessStores;
  let budgetId: string;
  const adjust = adjuster(servers, () => budgetId);

  beforeAll(async () => {
    backends = await createBackendsFromEnv(env, { installed: defaultTestAuthority(), storePath: join(dir, 'config.json'), warn: () => undefined });
    await backends.configStore.write(initialState(env));
    stores = await accessStoresOf(backends);
    servers.push(await boot(backends, env, stores));
    budgetId = await keyBudget(servers[0]!);
  });

  afterAll(async () => {
    for (const server of servers) await server.close();
    await backends?.close();
    rmSync(dir, { recursive: true, force: true });
  });


  it('applies one of two concurrent requests with different amounts', async () => {
    await assertOneWinner(await Promise.all([adjust(0, 'conc-1', '3'), adjust(0, 'conc-1', '5')]), stores.spend);
  });
});

describe('adjustments sharing an Idempotency-Key across Postgres replicas', () => {
  const schema = `aa_idempotent_${randomBytes(6).toString('hex')}`;
  const root = mkdtempSync(join(tmpdir(), 'aa-idempotent-adjust-pg-'));
  const env = testEnv({
    OPENAI_API_KEY: 'sk-test',
    GEMINI_API_KEY: 'gemini-test',
    TOKEDEX_DATABASE_URL: DATABASE_URL ?? '',
    TOKEDEX_DATABASE_SCHEMA: schema,
    TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
    TOKEDEX_KEK_DIR: join(root, 'kek'),
    TOKEDEX_SPEND_SPILL_DIR: join(root, 'spend-unwritten'),
    TOKEDEX_OBSERVABILITY: '0',
  });
  const barrier = idempotencyReadBarrier(2);
  const backends: Backends[] = [];
  const servers: StandaloneServer[] = [];
  let spend: SpendStore;
  let budgetId: string;
  const adjust = adjuster(servers, () => budgetId);

  beforeAll(async () => {
    for (let replica = 0; replica < 2; replica += 1) {
      const opened = await createBackendsFromEnv(env, { installed: defaultTestAuthority(), warn: () => undefined });
      if (replica === 0) await opened.configStore.write(initialState(env));
      backends.push(opened);
      const access = await accessStoresOf(opened);
      assert.equal(access.spendShared, true);
      if (replica === 0) spend = access.spend;
      servers.push(await boot(opened, env, { ...access, spend: barrier.wrap(access.spend) }));
    }
    budgetId = await keyBudget(servers[0]!);
    // Replica B learns of the budget through its replication poll.
    await servers[1]!.userManagement.replication!.poll();
    assert.ok(servers[1]!.userManagement.service.model().entities.has(`limits/budget/${budgetId}`));
  });

  afterAll(async () => {
    barrier.disarm();
    for (const server of servers) await server.close();
    for (const opened of backends) await opened.close();
    rmSync(root, { recursive: true, force: true });
    const { sql } = await import('kysely');
    const postgres = await import('@tokedex/adapter-postgres');
    const database = postgres.createPostgresDatabase({ url: DATABASE_URL ?? '', schema: 'public' });
    await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db);
    await database.close();
  });

  /** How each request for this settlement ended in the shared journal: `outcome` or `outcome:reasonCode`. */
  async function outcomes(settlementId: string): Promise<string[]> {
    const journal = ((await backends[0]!.auditJournal?.readAll()) ?? []).map((entry) => entry.record as unknown as Body);
    return journal
      .filter((record) => record['eventType'] === 'control.change.completed' && (record['correlation'] as Body)['correlationId'] === settlementId)
      .map((record) => {
        const data = record['data'] as Body;
        return data['reasonCode'] === undefined ? String(data['outcome']) : `${String(data['outcome'])}:${String(data['reasonCode'])}`;
      })
      .sort();
  }

  it('refuses on one replica a different amount another already made', async () => {
    await assertOneWinner([await adjust(0, 'pg-seq', '3'), await adjust(1, 'pg-seq', '5')], spend);
  });

  it('applies one of two concurrent requests with different amounts on one replica', async () => {
    await assertOneWinner(await Promise.all([adjust(0, 'pg-one', '3'), adjust(0, 'pg-one', '5')]), spend);
  });

  it('applies one of two requests that both read "not made yet" on different replicas, and journals only it committed', async () => {
    barrier.arm();
    const answers = await Promise.all([adjust(0, 'pg-race', '3'), adjust(1, 'pg-race', '5')]).finally(() => barrier.disarm());
    const settlement = await assertOneWinner(answers, spend);
    assert.deepEqual(await outcomes(settlement.settlementId), ['committed', 'failed:write_conflict']);
    // What the caller who heard 201 does next: retry with its own amount, and hear it again.
    const winner = answers.find((answer) => answer.status === 201)!;
    const retry = await adjust(winner.replica, 'pg-race', winner.amount);
    assert.deepEqual([retry.status, retry.body], [201, winner.body]);
  });

  it('never answers 201 to both of two different amounts sent together to two replicas', async () => {
    for (let trial = 0; trial < 10; trial += 1) {
      const answers = await Promise.all([adjust(0, `pg-natural-${trial}`, '3'), adjust(1, `pg-natural-${trial}`, '5')]);
      await assertOneWinner(answers, spend);
    }
  });

  it('answers both of two identical retries sent together to two replicas, with one settlement and one committed change', async () => {
    for (let trial = 0; trial < 5; trial += 1) {
      const answers = await Promise.all([adjust(0, `pg-same-${trial}`, '2'), adjust(1, `pg-same-${trial}`, '2')]);
      assert.deepEqual(answers.map((answer) => answer.status), [201, 201]);
      assert.deepEqual(answers[0]!.body, answers[1]!.body);
      const rows = await held(spend, answers);
      assert.equal(rows.length, 1);
      assert.equal((await outcomes(rows[0]!.settlementId)).filter((outcome) => outcome === 'committed').length, 1, 'journaled committed once');
    }
  });
});
