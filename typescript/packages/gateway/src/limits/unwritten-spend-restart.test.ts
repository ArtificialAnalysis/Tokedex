// Spend a gateway served while its spend store refused writes is still
// counted after the gateway restarts, so a budget it exhausted stays
// exhausted. The settlements wait in the ledger's queue, are kept on disk
// when a write fails and at shutdown, and are written by the next start
// before it reads the counters; a start that cannot write them refuses to
// serve rather than serve a budget without them.
//
// Every gateway is composed as the `tokedex-gateway` bin composes it:
// createBackendsFromEnv opens the stores, accessStoresOf hands them over,
// startStandaloneServer serves on a random port with `onShutdown` closing the
// backends, and `close()` is what SIGTERM runs before the bin exits. Every
// call is a real HTTP request priced at $20 by an operator override; the
// upstream is answered in process. The store is made to refuse writes below
// it, as the field would:
//   - embedded SQLite: another connection to access.sqlite holds the write
//     lock (an operator's `sqlite3` shell, a CLI verb), so each write waits
//     out busy_timeout and fails;
//   - Postgres: a trigger in this test's own schema refuses inserts into
//     aa_spend_settlements with SQLSTATE 53100 (disk_full), as a full volume
//     would.

import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, it } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { MASTER, mintInferenceKey } from '../access/access.fixtures.js';
import { workspaceEntity } from '../access/control-plane.fixtures.js';
import { NANO_USD_PER_USD } from '../access/contract/index.js';
import type { AccessRuntime } from '../access/runtime.js';
import { accessStoresOf, createBackendsFromEnv } from '../runtime/backends.js';
import { startStandaloneServer } from '../runtime/standalone.js';
import { ENV, OWNER, limitsModel, upstreamAnswer } from './limits.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

const usd = (value: number) => Math.round(value * NANO_USD_PER_USD);
// 5 input tokens at $2 and 2 output tokens at $5 (per token): $20 a call.
const PRICE = { input: '2000000', output: '5000000' };
const MASTER_KEY = 'unwritten-spend-master';
const CUSTODY = testCredentialCustody();
const installed = defaultTestAuthority();
const MODEL = limitsModel(installed);

interface Gateway {
  readonly runtime: AccessRuntime;
  readonly warnings: string[];
  request(token: string): Promise<number>;
  /** The bin's graceful shutdown: the server, user management, then `onShutdown` closes the backends. */
  close(): Promise<void>;
}

/** One gateway process, booted the way the bin boots one. */
async function gateway(env: Record<string, string>, options: { readonly storePath?: string; readonly first?: boolean } = {}): Promise<Gateway> {
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  const backends = await createBackendsFromEnv(env, { installed: defaultTestAuthority(), ...(options.storePath === undefined ? {} : { storePath: options.storePath }), warn });
  try {
    if (options.first === true) {
      await backends.configStore.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER_KEY, env) } } }, installed));
    }
    const stores = await accessStoresOf(backends);
    if (options.first === true) await stores.store.commit(randomUUID(), [{ op: 'put_entity', entity: workspaceEntity(OWNER, 'Project'), expectedRevision: null }]);
    const server = await startStandaloneServer({
      store: backends.configStore,
      baseEnv: env,
      custody: CUSTODY,
      compiled: { ...installed, fetchImpl: async (input) => upstreamAnswer(String(input instanceof Request ? input.url : input)) },
      userManagement: stores,
      backends,
      onShutdown: () => backends.close(),
      dataPlane: { warn, logger: () => undefined },
    });
    return {
      runtime: server.userManagement,
      warnings,
      request: async (token) => {
        const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: MODEL.model, messages: [{ role: 'user', content: 'hi' }] }),
        });
        await response.arrayBuffer();
        return response.status;
      },
      close: () => server.close(),
    };
  } catch (error) {
    await backends.close();
    throw error;
  }
}

/** A workspace key, the $20 price, and, when `limitUsd` is given, a lifetime budget on the key. */
async function provision(runtime: AccessRuntime, limitUsd?: number): Promise<{ keyId: string; token: string }> {
  const { keyId, token } = await mintInferenceKey(runtime.service, { type: 'inference', name: limitUsd === undefined ? 'unbudgeted' : 'budgeted', owner: { kind: 'service', userId: null, workspaceId: OWNER }, expiresAt: null, allowedModels: null });
  await runtime.service.mutate(MASTER, {
    action: 'price_override.set', resource: { type: 'price_override', id: `${MODEL.provider}:${MODEL.upstream}` },
    plan: (tx) => tx.pricing.setPriceOverride({ provider: MODEL.provider, model: MODEL.upstream, price: PRICE }),
  });
  if (limitUsd !== undefined) {
    await runtime.service.mutate(MASTER, {
      action: 'budget.create', resource: { type: 'budget', id: 'bud_pending' },
      plan: (tx) => tx.budgets.put({ target: { kind: 'key', id: keyId }, window: 'total', limitNanoUsd: usd(limitUsd), unknownPrice: 'block', alertThresholds: [], note: null }),
    });
  }
  return { keyId, token };
}

/** Every message an error carries, through the AggregateErrors shutdown nests. */
const messages = (error: unknown): string[] =>
  error instanceof AggregateError ? [error.message, ...error.errors.flatMap(messages)] : [error instanceof Error ? error.message : String(error)];

const kept = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  } catch {
    return [];
  }
};

describe('spend served while the store refuses writes, across a restart (embedded SQLite)', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-unwritten-restart-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  let runs = 0;

  /** A state directory (a fresh one by default), its gateway, and a lock on its access.sqlite another connection can hold. */
  function embedded(dir = join(root, `run-${(runs += 1)}`)) {
    const env = { ...ENV, TOKEDEX_OBSERVABILITY: '0', TOKEDEX_KEK_DIR: join(dir, 'kek') };
    let other: DatabaseSync | undefined;
    return {
      dir,
      spill: join(dir, 'spend-unwritten'),
      boot: (first = false) => gateway(env, { storePath: join(dir, 'config.json'), first }),
      lock: {
        on() {
          other = new DatabaseSync(join(dir, 'access.sqlite'));
          other.exec('BEGIN IMMEDIATE');
        },
        off() {
          if (other === undefined) return;
          other.exec('ROLLBACK');
          other.close();
          other = undefined;
        },
      },
    };
  }

  it('keeps a $20 call that exhausted a $20 budget counted, and an unbudgeted call in the spend report', async () => {
    const { spill, boot, lock } = embedded();
    const first = await boot(true);
    const budgeted = await provision(first.runtime, 20);
    const unbudgeted = await provision(first.runtime);
    const scope = { kind: 'key' as const, id: budgeted.keyId };
    lock.on();
    try {
      assert.equal(await first.request(budgeted.token), 200, 'the call completes while its settlement cannot be written');
      assert.equal(first.runtime.limits.ledger.spent(scope, 'total', Date.now()), usd(20));
      assert.equal(kept(spill).length, 1, 'kept on disk when the write failed');
      assert.equal(await first.request(unbudgeted.token), 200, 'a key no budget binds is served throughout');
      await first.close();
      assert.ok(first.warnings.some((message) => message.includes('2 spend settlements could not be written before shutdown; they are kept in')), first.warnings.join('\n'));
    } finally {
      lock.off();
    }

    const second = await boot();
    try {
      assert.equal(second.runtime.limits.ledger.spent(scope, 'total', Date.now()), usd(20), 'the $20 call is still counted');
      assert.equal((await second.runtime.spend.settlements({ scope, limit: 10 })).length, 1, 'and its settlement is in the store');
      assert.equal(await second.request(budgeted.token), 402, 'so the exhausted budget still refuses');
      assert.equal((await second.runtime.spend.settlements({ scope: { kind: 'key', id: unbudgeted.keyId }, limit: 10 })).length, 1, 'the unbudgeted call is reported');
      assert.deepEqual(kept(spill), []);
    } finally {
      await second.close();
    }
  });

  it('still counts it after the state directory is moved', async () => {
    const original = embedded();
    const first = await original.boot(true);
    const { keyId, token } = await provision(first.runtime, 20);
    original.lock.on();
    try {
      assert.equal(await first.request(token), 200);
      await first.close();
    } finally {
      original.lock.off();
    }
    assert.equal(kept(original.spill).length, 1);
    // To a bigger disk, say: access.sqlite and the spend it could not take go together.
    const moved = embedded(join(root, `moved-${runs}`));
    renameSync(original.dir, moved.dir);
    const second = await moved.boot();
    try {
      assert.equal(second.runtime.limits.ledger.spent({ kind: 'key', id: keyId }, 'total', Date.now()), usd(20));
      assert.equal(await second.request(token), 402);
      assert.deepEqual(kept(moved.spill), []);
    } finally {
      await second.close();
    }
  });

  it('writes what waited as soon as the lock clears, while the gateway runs', async () => {
    const { spill, boot, lock } = embedded();
    const first = await boot(true);
    const { keyId, token } = await provision(first.runtime, 20);
    lock.on();
    try {
      assert.equal(await first.request(token), 200);
      assert.equal(first.runtime.limits.ledger.health().state, 'failed');
    } finally {
      lock.off();
    }
    // What the ledger's retry timer does.
    await first.runtime.limits.ledger.flush();
    assert.deepEqual([first.runtime.limits.ledger.health().state, first.runtime.limits.ledger.health().pending, kept(spill)], ['ok', 0, []]);
    await first.close();
    const second = await boot();
    try {
      assert.equal(second.runtime.limits.ledger.spent({ kind: 'key', id: keyId }, 'total', Date.now()), usd(20));
      assert.equal(await second.request(token), 402);
    } finally {
      await second.close();
    }
  });
});

const DATABASE_URL = process.env.TOKEDEX_TEST_DATABASE_URL;

describe('spend served while the store refuses writes, across a restart (Postgres)', () => {
  const schema = `aa_unwritten_${randomBytes(6).toString('hex')}`;
  const unkeptSchema = `${schema}_unkept`;
  const root = mkdtempSync(join(tmpdir(), 'aa-unwritten-restart-pg-'));
  const spill = join(root, 'spend-unwritten');
  const env = {
    ...ENV,
    TOKEDEX_DATABASE_URL: DATABASE_URL ?? '',
    TOKEDEX_DATABASE_SCHEMA: schema,
    TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
    TOKEDEX_KEK_DIR: join(root, 'kek'),
    TOKEDEX_SPEND_SPILL_DIR: spill,
    TOKEDEX_OBSERVABILITY: '0',
  };

  afterAll(async () => {
    rmSync(root, { recursive: true, force: true });
    const { sql } = await import('kysely');
    const postgres = await import('@tokedex/adapter-postgres');
    const database = postgres.createPostgresDatabase({ url: DATABASE_URL ?? '', schema: 'public' });
    for (const each of [schema, unkeptSchema]) await sql`DROP SCHEMA IF EXISTS ${sql.id(each)} CASCADE`.execute(database.db);
    await database.close();
  });

  /** A full volume, as Postgres reports it: every insert into the settlements table fails with 53100. */
  async function diskFull(on: boolean, inSchema = schema): Promise<void> {
    const { sql } = await import('kysely');
    const postgres = await import('@tokedex/adapter-postgres');
    const database = postgres.createPostgresDatabase({ url: DATABASE_URL ?? '', schema: inSchema });
    try {
      if (on) {
        await sql`CREATE OR REPLACE FUNCTION aa_test_disk_full() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'could not extend file: No space left on device' USING ERRCODE = '53100'; END $$`.execute(database.db);
        await sql`CREATE TRIGGER aa_test_disk_full BEFORE INSERT ON aa_spend_settlements FOR EACH ROW EXECUTE FUNCTION aa_test_disk_full()`.execute(database.db);
      } else {
        await sql`DROP TRIGGER IF EXISTS aa_test_disk_full ON aa_spend_settlements`.execute(database.db);
      }
    } finally {
      await database.close();
    }
  }

  /** Calls until the budget refuses, at most four, returning each status. */
  async function spendDown(served: Gateway, token: string): Promise<number[]> {
    const statuses: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      const status = await served.request(token);
      statuses.push(status);
      if (status !== 200) break;
    }
    return statuses;
  }

  it('does not serve a spent $40 budget again by restarting while writes fail', async () => {
    const first = await gateway(env, { first: true });
    const { keyId, token } = await provision(first.runtime, 40);
    const scope = { kind: 'key' as const, id: keyId };
    await diskFull(true);
    try {
      // Reads still work, so the replica keeps enforcing from its own view.
      assert.deepEqual(await spendDown(first, token), [200, 200, 402]);
      await first.close();
      assert.ok(kept(spill).length > 0, 'kept on disk');
      await assert.rejects(gateway(env), /could not be written to the spend ledger/, 'a restart while writes fail refuses to serve the budget afresh');
    } finally {
      await diskFull(false);
    }

    const next = await gateway(env);
    try {
      assert.equal(next.runtime.limits.ledger.spent(scope, 'total', Date.now()), usd(40), 'both calls are still counted');
      assert.equal((await next.runtime.spend.settlements({ scope, limit: 10 })).length, 2);
      assert.deepEqual(await spendDown(next, token), [402]);
      assert.deepEqual(kept(spill), []);
    } finally {
      await next.close();
    }
  });

  it('fails the shutdown when spend the store would not take can be kept nowhere either', async () => {
    const blocked = join(root, 'not-a-directory');
    writeFileSync(blocked, '');
    const unkeepable = { ...env, TOKEDEX_DATABASE_SCHEMA: unkeptSchema, TOKEDEX_SPEND_SPILL_DIR: join(blocked, 'spend-unwritten') };
    const first = await gateway(unkeepable, { first: true });
    const { token } = await provision(first.runtime);
    await diskFull(true, unkeptSchema);
    try {
      assert.equal(await first.request(token), 200);
      await first.runtime.limits.ledger.flush();
      assert.ok(first.warnings.some((message) => message.includes('could not be kept in')), first.warnings.join('\n'));
      // What SIGTERM turns into a non-zero exit.
      await assert.rejects(first.close(), (error: unknown) => messages(error).some((message) => /1 spend settlements could not be written before shutdown .* so their spend is lost/.test(message)));
    } finally {
      await diskFull(false, unkeptSchema);
    }
  });
});
