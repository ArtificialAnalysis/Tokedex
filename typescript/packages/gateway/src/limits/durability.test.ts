// Spend outlives the process, and is shared by every replica of a database.
//
// Embedded: the ledger writes each settlement into `access.sqlite` as it
// happens, so a restart reads back what was spent and a spent budget stays
// spent. Postgres: every replica's ledger follows the others through the
// store, so a budget one replica spends is refused on the next after one
// refresh, and concurrent settlements from both add up exactly.

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, it } from 'vitest';
import { createInMemoryAccessStore, type SpendSettlement, type SpendStore } from '@tokedex/ports';
import { openSqliteAccessStore } from '../access/store/sqlite-access-store.js';
import { openSqliteSpendStore } from '../access/store/sqlite-spend-store.js';
import { openSqliteSpendAlertStore } from '../access/store/sqlite-spend-alert-store.js';
import { bootAccessAuthority, startAccessRuntime, type AccessRuntime, type AccessStores } from '../access/runtime.js';
import { MASTER, mintInferenceKey, workspacesService } from '../access/access.fixtures.js';
import { workspaceEntity } from '../access/control-plane.fixtures.js';
import { NANO_USD_PER_USD } from '../access/contract/index.js';
import { createLimitsGate } from './gate.js';
import { openSpendLedger } from './ledger.js';
import { ENV, OWNER, T0, limitsHarness, limitsModel, servingApp, upstreamAnswer } from './limits.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

const usd = (value: number) => Math.round(value * NANO_USD_PER_USD);

describe('limits: restart durability (embedded)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-limits-restart-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'access.sqlite');
  const clock = () => T0;

  /** Boot over the one file; the first boot writes the workspace the key lives in. */
  async function boot(first = false): Promise<{ readonly runtime: AccessRuntime; request(token: string): Promise<number>; close(): Promise<void> }> {
    const store = await openSqliteAccessStore({ path, now: clock });
    if (first) await store.commit(randomUUID(), [{ op: 'put_entity', entity: workspaceEntity(OWNER, 'Project'), expectedRevision: null }]);
    const spend = await openSqliteSpendStore({ path, now: clock });
    const alerts = await openSqliteSpendAlertStore({ path, now: clock });
    const stores: AccessStores = { store, spend, alerts };
    const booted = await bootAccessAuthority(stores, clock(), { clock, warn: () => undefined });
    const runtime = await startAccessRuntime(booted, { env: ENV, shared: false, pollIntervalMs: 0, now: clock, warn: () => undefined });
    const app = servingApp({
      userManagement: { access: booted.holder, limits: booted.limits.gate },
      fetchImpl: async (input) => upstreamAnswer(String(input instanceof Request ? input.url : input)),
      now: clock,
    });
    return {
      runtime,
      request: async (token) => {
        const response = await app.request('/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: limitsModel().model, messages: [{ role: 'user', content: 'hi' }] }) });
        await response.arrayBuffer();
        return response.status;
      },
      close: async () => {
        await runtime.close();
        await alerts.close();
        await spend.close();
        await store.close();
      },
    };
  }

  it('reads back what was spent, so a spent budget stays spent across a restart', async () => {
    const first = await boot(true);
    const { keyId, token } = await mintInferenceKey(first.runtime.service, { type: 'inference', name: 'd', owner: { kind: 'service', userId: null, workspaceId: OWNER }, expiresAt: null, allowedModels: null });
    const { provider, upstream } = limitsModel();
    await first.runtime.service.mutate(MASTER, {
      action: 'price_override.set', resource: { type: 'price_override', id: `${provider}:${upstream}` },
      plan: (tx) => tx.pricing.setPriceOverride({ provider, model: upstream, price: { input: '1000000', output: '1000000' } }),
    });
    await first.runtime.service.mutate(MASTER, {
      action: 'budget.create', resource: { type: 'budget', id: 'bud_pending' },
      plan: (tx) => tx.budgets.put({ target: { kind: 'key', id: keyId }, window: 'total', limitNanoUsd: usd(10), unknownPrice: 'block', alertThresholds: [], note: null }),
    });
    assert.equal(await first.request(token), 200);
    assert.equal(await first.request(token), 200);
    assert.equal(await first.request(token), 402);
    await first.close();

    const second = await boot();
    try {
      assert.equal(second.runtime.limits.ledger.spent({ kind: 'key', id: keyId }, 'total', T0), usd(14), 'the counters were read back');
      assert.equal(await second.request(token), 402, 'and the budget is still spent');
      assert.equal((await second.runtime.spend.settlements({ limit: 10 })).length, 2);
      assert.equal(second.runtime.limits.ledger.health().state, 'ok');
    } finally {
      await second.close();
    }
  });
});

const DATABASE_URL = process.env.TOKEDEX_TEST_DATABASE_URL;

describe('limits: shared counters over Postgres', () => {
  const schema = `aa_limits_${Date.now().toString(36)}`;
  const pricedSchema = `${schema}_priced`;
  const kekDir = mkdtempSync(join(tmpdir(), 'aa-limits-kek-'));
  const opened: { close(): Promise<void> }[] = [];

  afterAll(async () => {
    rmSync(kekDir, { recursive: true, force: true });
    for (const each of opened) await each.close();
    const { sql } = await import('kysely');
    const postgres = await import('@tokedex/adapter-postgres');
    const database = postgres.createPostgresDatabase({ url: DATABASE_URL ?? '', schema: 'public' });
    for (const each of [schema, pricedSchema]) await sql`DROP SCHEMA IF EXISTS ${sql.id(each)} CASCADE`.execute(database.db);
    await database.close();
  });

  async function replicaStore(schemaName = schema): Promise<SpendStore> {
    const { createBackendsFromEnv } = await import('../runtime/backends.js');
    const backends = await createBackendsFromEnv({
      ...ENV,
      TOKEDEX_DATABASE_URL: DATABASE_URL ?? '',
      TOKEDEX_DATABASE_SCHEMA: schemaName,
      TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
      TOKEDEX_KEK_DIR: kekDir,
      TOKEDEX_OBSERVABILITY: '0',
    }, { warn: () => undefined, installed: defaultTestAuthority() });
    opened.push(backends);
    return (await backends.openAccess()).spend;
  }

  it('settles a catalogue-priced request and reads back its full catalogue price version', async () => {
    const harness = await limitsHarness({ spend: await replicaStore(pricedSchema) });
    const { token } = await harness.key();
    const response = await harness.request('chat', token);
    await response.arrayBuffer();
    assert.equal(response.status, 200);
    await harness.ledger.flush();

    const [settled] = await (await replicaStore(pricedSchema)).settlements({ limit: 10 });
    assert.equal(settled?.priceSource, 'catalogue');
    assert.equal(settled.priceVersion, `catalogue:${defaultTestAuthority().authority.modelMetadata?.priceLedgerDigest}@unknown`);
    assert.match(settled.priceVersion ?? '', /^catalogue:sha256:[0-9a-f]{64}@unknown$/);
    await harness.ledger.close();
  });

  it('refuses on one replica what another spent, after one refresh, and adds concurrent settlements exactly', async () => {
    let now = T0;
    const clock = () => now;
    const [storeA, storeB] = [await replicaStore(), await replicaStore()];
    const ledgerA = await openSpendLedger({ store: storeA, mode: 'shared', now: clock, syncIntervalMs: 50 });
    const ledgerB = await openSpendLedger({ store: storeB, mode: 'shared', now: clock, syncIntervalMs: 50 });
    const store = createInMemoryAccessStore({ now: clock });
    await store.commit(randomUUID(), [{ op: 'put_entity', entity: workspaceEntity(OWNER, 'Project'), expectedRevision: null }]);
    const { service, holder } = await workspacesService({ store, now: clock });
    const { keyId } = await mintInferenceKey(service, { type: 'inference', name: 'p', owner: { kind: 'service', userId: null, workspaceId: OWNER }, expiresAt: null, allowedModels: null });
    await service.mutate(MASTER, {
      action: 'budget.create', resource: { type: 'budget', id: 'bud_pending' },
      // A workspace's budget is policy, written as the policy routes write it.
      plan: (tx) => tx.budgets.put({ target: { kind: 'workspace', id: OWNER }, window: 'day', limitNanoUsd: usd(5), unknownPrice: 'allow', alertThresholds: [], note: null }, { policy: true }),
    });
    const gateA = createLimitsGate({ authority: holder, ledger: ledgerA, now: clock, warn: () => undefined });
    const gateB = createLimitsGate({ authority: holder, ledger: ledgerB, now: clock, warn: () => undefined });
    const auth = () => {
      const key = holder.current().keys.get(keyId)!;
      return { kind: 'inference' as const, keyId, generation: 0, source: 'access' as const, modelLayers: key.modelLayers, deniedModels: key.deniedModels, deniedProviders: key.deniedProviders, rateLimits: key.rateLimits, limitSubject: key.limitSubject, attribution: key.attribution };
    };
    const settlement = (id: string, cost: number): SpendSettlement => ({
      settlementId: id, kind: 'attempt', admittedAt: now, settledAt: now, costNanoUsd: cost, pricing: 'priced',
      scopes: [{ kind: 'key', id: keyId }, { kind: 'workspace', id: OWNER }, { kind: 'org', id: 'org_default' }],
    });

    gateA.admit(auth(), { requestId: randomUUID(), prices: gateA.priceSnapshot({}) }).finish();
    ledgerA.settle(settlement('a:1', usd(6)));
    assert.throws(() => gateA.admit(auth(), { requestId: randomUUID(), prices: gateA.priceSnapshot({}) }), { code: 'budget_exceeded' }, 'at once on the replica that spent it');
    gateB.admit(auth(), { requestId: randomUUID(), prices: gateB.priceSnapshot({}) }).finish();
    await ledgerA.flush();
    await ledgerB.refresh();
    assert.throws(() => gateB.admit(auth(), { requestId: randomUUID(), prices: gateB.priceSnapshot({}) }), { code: 'budget_exceeded' }, 'on the other after one refresh');

    // Both replicas settle at once; the store's counters are exact.
    const perReplica = 200;
    for (let index = 0; index < perReplica; index += 1) {
      ledgerA.settle(settlement(`a:${index + 2}`, 1_000));
      ledgerB.settle(settlement(`b:${index + 1}`, 1_000));
      // A replayed id counts once, whichever replica replays it.
      if (index % 50 === 0) ledgerB.settle(settlement(`a:${index + 2}`, 1_000));
    }
    await Promise.all([ledgerA.flush(), ledgerB.flush()]);
    now += 1;
    await Promise.all([ledgerA.refresh({ full: true }), ledgerB.refresh({ full: true })]);
    const expected = usd(6) + 2 * perReplica * 1_000;
    assert.equal(ledgerA.spent({ kind: 'workspace', id: OWNER }, 'day', now), expected);
    assert.equal(ledgerB.spent({ kind: 'workspace', id: OWNER }, 'day', now), expected);
    assert.equal(ledgerA.health().state, 'ok');
    await Promise.all([ledgerA.close(), ledgerB.close()]);
  });
});
