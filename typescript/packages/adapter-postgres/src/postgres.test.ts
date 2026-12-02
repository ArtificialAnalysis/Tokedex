import { randomBytes } from 'node:crypto';
import { afterAll as after, beforeAll as before, describe, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { PUBLIC_ERROR_CODES, PUBLIC_ERRORS } from '@tokedex/engine';
import {
  conformanceAttempt,
  conformanceCrossing,
  conformanceKey,
  conformanceKeyId,
  describeAccessStoreConformance,
  describeAuditJournalConformance,
  describeLeaseStoreConformance,
  describeObservabilityAttributionConformance,
  describeObservabilityConformance,
  describeProviderFileConformance,
  describeResponseContinuationConformance,
  describeSpendAlertStoreConformance,
  describeSpendStoreConformance,
} from '@tokedex/ports/conformance';
import {
  AccessRecordConflictError,
  AccessStoreUnavailableError,
  SPEND_COUNTER_COLUMNS,
  SpendAlertStoreUnavailableError,
  SpendFloorError,
  SpendStoreUnavailableError,
  spendCounterDeltaRowValues,
  spendDeltas,
  spendSettlementRowValues,
  type SpendAlertDeliveryDraft,
  type SpendSettlement,
  EMPTY_TRACE_FILTERS,
  isGatewayOutcomeStatusCode,
  type StoredCall,
} from '@tokedex/ports';
import { ACCESS_STORE_MIGRATIONS, createPostgresAccessStore } from './access-store.js';
import { continuationKeyId } from '@tokedex/core/ir';
import { createPostgresDatabase, type PostgresDatabase } from './database.js';
import { migrationStatus, runMigrations } from './migrations.js';
import { namespacedMigrationStatus, runNamespacedMigrations } from './namespaced-migrations.js';
import { SPEND_PRUNE_BATCH, SPEND_STORE_MIGRATIONS, createPostgresSpendStore } from './spend-store.js';
import { SPEND_ALERT_STORE_MIGRATIONS, createPostgresSpendAlertStore, crossingLockKey } from './spend-alert-store.js';
import { DB_CLOCK_MS } from './contended-writes.js';
import { openPostgresAuditJournal } from './audit-journal.js';
import { createPostgresObservabilityReadModel, createPostgresObservabilityWriteStore } from './observability.js';
import { createPostgresContinuationLeaseStore } from './continuation.js';
import { createPostgresResponseContinuationStore } from './response-continuation.js';
import { createPostgresProviderFileStore } from './provider-files.js';

// Runs against the real Postgres its Vitest project starts and names in
// TOKEDEX_TEST_DATABASE_URL (../../gateway/vitest.services.ts); each suite gets
// a fresh schema that is dropped afterwards.
const URL = process.env.TOKEDEX_TEST_DATABASE_URL;

if (URL === undefined || URL === '') {
  throw new Error('TOKEDEX_TEST_DATABASE_URL is unset: run this file through its Vitest project (@tokedex/adapter-postgres), which starts a Postgres for it');
} else {
  const url = URL;
  const schema = `aa_test_${randomBytes(4).toString('hex')}`;
  let database: PostgresDatabase;
  before(async () => {
    database = createPostgresDatabase({ url, schema, poolMax: 4 });
    await runMigrations(database.db, schema, 'auto');
    await runNamespacedMigrations(database.db, schema, 'auto', ACCESS_STORE_MIGRATIONS);
    await runNamespacedMigrations(database.db, schema, 'auto', SPEND_STORE_MIGRATIONS);
    await runNamespacedMigrations(database.db, schema, 'auto', SPEND_ALERT_STORE_MIGRATIONS);
  });
  after(async () => {
    const { sql } = await import('kysely');
    await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db);
    await database.close();
  });

  const truncate = async (): Promise<void> => {
    const { sql } = await import('kysely');
    for (const table of ['aa_config_documents', 'aa_journals', 'aa_control_events', 'aa_trace_events', 'aa_spans', 'aa_traces', 'aa_continuation_keys', 'aa_continuation_leases', 'aa_response_continuations', 'aa_response_continuation_reservations', 'aa_provider_files', 'aa_provider_file_uploads']) {
      await sql`TRUNCATE ${sql.id(schema, table)}`.execute(database.db);
    }
    // One statement, because the key secrets reference the keys, and an
    // alert's deliveries and read state reference the alert.
    await sql`TRUNCATE ${sql.join(['aa_access_meta', 'aa_access_keys', 'aa_access_key_secrets', 'aa_access_entities', 'aa_access_changes', 'aa_access_key_usage', 'aa_access_ephemeral',
      'aa_spend_counters', 'aa_spend_model_counters', 'aa_spend_settlements', 'aa_spend_settlement_scopes',
      'aa_alert_marks', 'aa_alerts', 'aa_alert_deliveries', 'aa_alert_reads', 'aa_alert_meta'].map((table) => sql.id(schema, table)))}`.execute(database.db);
  };

  const observabilityCall = (
    requestId: string,
    overrides: Partial<StoredCall> = {},
  ): StoredCall => ({
    requestId,
    trajectoryId: `trace-${requestId}`,
    otelTraceId: null,
    title: 'migration test',
    endpoint: '/v1/responses',
    agentName: null,
    projectId: null,
    projectName: null,
    provider: 'openai',
    model: 'gpt-4o-mini',
    status: 'ok',
    keyHash: null,
    keyLabel: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
    durationMs: null,
    finishReason: null,
    usage: { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: null },
    requestShape: null,
    toolCalls: 0,
    toolCallNames: [],
    tags: [],
    error: null,
    captureText: false,
    requestJson: null,
    responseJson: null,
    events: [],
    ...overrides,
  });

  const NO_USAGE = { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: null };
  const outcomeCall = (requestId: string, httpStatus: number, code: string, overrides: Partial<StoredCall> = {}): StoredCall => observabilityCall(requestId, {
    kind: 'gateway_request_outcome',
    provider: null,
    model: null,
    status: 'error',
    usage: NO_USAGE,
    error: { httpStatus, code, type: 'compiled_gateway', retryable: false, message: null },
    ...overrides,
  });

  // A providerless outcome written past the write boundary, so only the
  // table's own constraint stands between it and the row.
  const insertOutcome = async (db: PostgresDatabase['db'], id: string, httpStatus: number, code: string): Promise<void> => {
    const { sql } = await import('kysely');
    await sql`INSERT INTO aa_spans (
      id, trace_id, kind, provider, model, endpoint, status, started_at,
      tool_calls, capture_text, error_http_status, error_code, error_type
    ) VALUES (${id}, ${`trace-${id}`}, 'gateway_request_outcome', NULL, NULL,
      '/v1/messages', 'error', '2026-01-01T00:00:00.000Z', 0, 0, ${httpStatus},
      ${code}, 'compiled_gateway')`.execute(db);
  };

  const kindShape = async (db: PostgresDatabase['db']): Promise<string> => {
    const { sql } = await import('kysely');
    return (await sql<{ definition: string }>`SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conname = 'aa_spans_kind_shape' AND conrelid = ${`${schema}.aa_spans`}::regclass`.execute(db)).rows[0]!.definition;
  };

  // Rewinds the outcome constraint to a shipped list by removing the pairs a
  // later migration added, and forgets that migration ran.
  const rewindOutcomePairs = async (db: PostgresDatabase['db'], migration: string, pairs: ReadonlyArray<readonly [string, number]>): Promise<void> => {
    const { sql } = await import('kysely');
    const current = await kindShape(db);
    let historical = current;
    for (const [code, httpStatus] of pairs) {
      const next = historical.replace(` OR ((error_code = '${code}'::text) AND (error_http_status = ${httpStatus}))`, '');
      assert.notEqual(next, historical, `${code}:${httpStatus} is in the current constraint`);
      historical = next;
    }
    await sql`ALTER TABLE aa_spans DROP CONSTRAINT aa_spans_kind_shape`.execute(db);
    await sql.raw(`ALTER TABLE aa_spans ADD CONSTRAINT aa_spans_kind_shape ${historical}`).execute(db);
    await sql`DELETE FROM ${sql.id(schema, 'kysely_migration')} WHERE name = ${migration}`.execute(db);
  };

  // The pairs `0009_public_error_registry_outcomes` added.
  const REGISTRY_OUTCOME_PAIRS = [
    ['invalid_json', 400], ['previous_response_unsupported', 400], ['invalid_api_key', 401], ['model_not_found', 404],
    ['previous_response_not_found', 404], ['write_conflict', 409], ['request_too_large', 413], ['continuation_too_large', 413],
    ['continuation_ceiling_reached', 413], ['configuration_error', 500], ['fidelity_report_unavailable', 500], ['provider_unavailable', 503],
    ['continuation_capacity', 503], ['continuation_unavailable', 503], ['limits_unavailable', 503], ['provider_timeout', 504],
  ] as const;

  // The schema as `0012_router_unavailable_outcome` left it.
  const rewindPinOutcome = async (db: PostgresDatabase['db']): Promise<void> => {
    await rewindOutcomePairs(db, '0013_provider_not_served_outcome', [['provider_not_served', 422]]);
  };

  // The schema as `0011_provider_files` left it.
  const rewindRouterOutcome = async (db: PostgresDatabase['db']): Promise<void> => {
    await rewindPinOutcome(db);
    await rewindOutcomePairs(db, '0012_router_unavailable_outcome', [['router_unavailable', 503]]);
  };

  // The schema as `0010_requested_model` left it.
  const rewindProviderFiles = async (db: PostgresDatabase['db']): Promise<void> => {
    const { sql } = await import('kysely');
    await rewindRouterOutcome(db);
    await sql`DROP TABLE aa_provider_file_uploads, aa_provider_files`.execute(db);
    await sql`DELETE FROM ${sql.id(schema, 'kysely_migration')} WHERE name = '0011_provider_files'`.execute(db);
  };

  // The schema as `0008_gateway_error_cause` left it.
  const rewindRegistryOutcomes = async (db: PostgresDatabase['db']): Promise<void> => {
    const { sql } = await import('kysely');
    await rewindProviderFiles(db);
    await sql`ALTER TABLE aa_spans DROP COLUMN requested_model`.execute(db);
    await sql`DELETE FROM ${sql.id(schema, 'kysely_migration')} WHERE name = '0010_requested_model'`.execute(db);
    await rewindOutcomePairs(db, '0009_public_error_registry_outcomes', REGISTRY_OUTCOME_PAIRS);
  };

  // The schema as `0007_observability_sessions` left it.
  const rewindErrorCause = async (db: PostgresDatabase['db']): Promise<void> => {
    const { sql } = await import('kysely');
    await rewindRegistryOutcomes(db);
    await sql`ALTER TABLE aa_spans DROP COLUMN error_cause_class, DROP COLUMN error_check, DROP COLUMN error_fingerprint`.execute(db);
    await sql`DELETE FROM ${sql.id(schema, 'kysely_migration')} WHERE name = '0008_gateway_error_cause'`.execute(db);
  };

  // The schema as `0006_usage_attribution` left it.
  const rewindSessions = async (db: PostgresDatabase['db']): Promise<void> => {
    const { sql } = await import('kysely');
    await rewindErrorCause(db);
    await sql`ALTER TABLE aa_traces DROP COLUMN session_source, DROP COLUMN client_trajectory_id, DROP COLUMN session_principal`.execute(db);
    await sql`DELETE FROM ${sql.id(schema, 'kysely_migration')} WHERE name = '0007_observability_sessions'`.execute(db);
  };

  // The schema as `0005_provider_configuration_gateway_outcomes` left it.
  // Dropping a column drops its indexes and the attribution constraint.
  const rewindUsageAttribution = async (db: PostgresDatabase['db']): Promise<void> => {
    const { sql } = await import('kysely');
    await rewindSessions(db);
    await rewindOutcomePairs(db, '0006_usage_attribution', [['budget_exceeded', 402], ['price_unavailable', 403]]);
    await sql`ALTER TABLE aa_spans DROP COLUMN key_id, DROP COLUMN user_id, DROP COLUMN workspace_id, DROP COLUMN principal_kind`.execute(db);
  };

  describe('postgres migrations', () => {
    it('apply once, then report nothing pending and refuse in check mode only when behind', async () => {
      const status = await migrationStatus(database.db, schema);
      assert.deepEqual(status.pending, []);
      assert.ok(status.applied.length >= 1);
      const again = await runMigrations(database.db, schema, 'check');
      assert.deepEqual(again.pending, []);
    });

    it('let replicas booting together create a fresh schema', async () => {
      const { sql } = await import('kysely');
      const fresh = `aa_test_${randomBytes(4).toString('hex')}`;
      const replicas = Array.from({ length: 4 }, () => createPostgresDatabase({ url, schema: fresh, poolMax: 2 }));
      try {
        await assert.rejects(runMigrations(replicas[0]!.db, fresh, 'off'), /pending migration\(s\) 0001_state_tables/);
        const { rows } = await sql`SELECT 1 FROM pg_namespace WHERE nspname = ${fresh}`.execute(replicas[0]!.db);
        assert.equal(rows.length, 0, 'off mode creates nothing');
        // Open each pool's connection first, so the migration runs start together.
        await Promise.all(replicas.map((replica) => sql`SELECT 1`.execute(replica.db)));
        const statuses = await Promise.all(replicas.map((replica) => runMigrations(replica.db, fresh, 'auto')));
        for (const status of statuses) assert.deepEqual(status, statuses[0]);
        assert.deepEqual(statuses[0]!.pending, []);
      } finally {
        await sql`DROP SCHEMA IF EXISTS ${sql.id(fresh)} CASCADE`.execute(replicas[0]!.db);
        await Promise.all(replicas.map((replica) => replica.close()));
      }
    });
  });

  it('migrates an applied 0004 observability schema and persists a mixed writer batch', async () => {
    await truncate();
    const { sql } = await import('kysely');
    const single = createPostgresDatabase({ url, schema, poolMax: 1 });
    let migrated = false;
    try {
      const writer = createPostgresObservabilityWriteStore(single.db);
      await writer.recordBatch([
        observabilityCall('healthy-before-0005'),
        outcomeCall('outcome-before-0005', 404, 'not_found'),
      ]);
      await rewindUsageAttribution(single.db);
      await rewindOutcomePairs(single.db, '0005_provider_configuration_gateway_outcomes', [['provider_configuration_error', 502]]);

      await assert.rejects(insertOutcome(single.db, 'credential-before-0005', 502, 'provider_configuration_error'), /aa_spans_kind_shape/);
      const pending = await migrationStatus(single.db, schema);
      assert.deepEqual(pending.pending, ['0005_provider_configuration_gateway_outcomes', '0006_usage_attribution', '0007_observability_sessions', '0008_gateway_error_cause', '0009_public_error_registry_outcomes', '0010_requested_model', '0011_provider_files', '0012_router_unavailable_outcome', '0013_provider_not_served_outcome']);
      for (const mode of ['check', 'off'] as const) {
        await assert.rejects(runMigrations(single.db, schema, mode), /pending migration\(s\).*0005_provider_configuration_gateway_outcomes/);
      }

      await runMigrations(single.db, schema, 'auto');
      migrated = true;
      assert.deepEqual((await migrationStatus(single.db, schema)).pending, []);
      await writer.recordBatch([
        observabilityCall('healthy-after-0005'),
        outcomeCall('credential-after-0005', 502, 'provider_configuration_error'),
      ]);
      assert.deepEqual(
        (await sql<{ id: string; kind: string; error_code: string | null; error_http_status: number | null }>`SELECT id, kind, error_code, error_http_status FROM aa_spans ORDER BY id`.execute(single.db)).rows,
        [
          { id: 'credential-after-0005', kind: 'gateway_request_outcome', error_code: 'provider_configuration_error', error_http_status: 502 },
          { id: 'healthy-after-0005', kind: 'provider_call', error_code: null, error_http_status: null },
          { id: 'healthy-before-0005', kind: 'provider_call', error_code: null, error_http_status: null },
          { id: 'outcome-before-0005', kind: 'gateway_request_outcome', error_code: 'not_found', error_http_status: 404 },
        ],
      );
    } finally {
      if (!migrated) await runMigrations(single.db, schema, 'auto').catch(() => undefined);
      await single.close();
    }
    await truncate();
  });

  it('migrates a populated 0005 schema to 0006: rows stay unattributed, and limit refusals and attribution are admitted', async () => {
    await truncate();
    const { sql } = await import('kysely');
    const single = createPostgresDatabase({ url, schema, poolMax: 1 });
    const attribution = { keyId: '01J9ZX0000000000000000AAAA', userId: 'usr_01J9ZX0000000000000000EEE1', workspaceId: 'ws_01J9ZX0000000000000000EEE1', principalKind: 'personal' } as const;
    const attributionOf = async (id: string) =>
      (await sql<Record<string, unknown>>`SELECT key_id, user_id, workspace_id, principal_kind FROM aa_spans WHERE id = ${id}`.execute(single.db)).rows[0];
    let migrated = false;
    try {
      const writer = createPostgresObservabilityWriteStore(single.db);
      await writer.recordBatch([
        observabilityCall('healthy-before-0006', { keyHash: 'kh', keyLabel: 'legacy label', tags: ['prod'], usage: { ...NO_USAGE, inputTokens: 7, totalTokens: 9, costUsd: 0.5 } }),
        outcomeCall('outcome-before-0006', 429, 'rate_limited'),
      ]);
      await rewindUsageAttribution(single.db);
      const before = (await sql<Record<string, unknown>>`SELECT * FROM aa_spans ORDER BY id`.execute(single.db)).rows;
      await assert.rejects(insertOutcome(single.db, 'budget-before-0006', 402, 'budget_exceeded'), /aa_spans_kind_shape/);
      assert.deepEqual((await migrationStatus(single.db, schema)).pending, ['0006_usage_attribution', '0007_observability_sessions', '0008_gateway_error_cause', '0009_public_error_registry_outcomes', '0010_requested_model', '0011_provider_files', '0012_router_unavailable_outcome', '0013_provider_not_served_outcome']);
      await assert.rejects(runMigrations(single.db, schema, 'check'), /pending migration\(s\) 0006_usage_attribution/);

      await runMigrations(single.db, schema, 'auto');
      migrated = true;
      assert.deepEqual(
        (await sql<Record<string, unknown>>`SELECT * FROM aa_spans ORDER BY id`.execute(single.db)).rows,
        before.map((row) => ({ ...row, key_id: null, user_id: null, workspace_id: null, principal_kind: null, error_cause_class: null, error_check: null, error_fingerprint: null, requested_model: null })),
        'every earlier column is kept; attribution is null',
      );
      const indexes = (await sql<{ indexname: string }>`SELECT indexname FROM pg_indexes WHERE schemaname = ${schema} AND tablename = 'aa_spans' AND indexname LIKE 'aa_spans_%_id_started_at' ORDER BY indexname`.execute(single.db)).rows.map((row) => row.indexname);
      assert.deepEqual(indexes, ['aa_spans_key_id_started_at', 'aa_spans_user_id_started_at', 'aa_spans_workspace_id_started_at']);

      await writer.recordBatch([
        observabilityCall('attributed-after-0006', attribution),
        outcomeCall('budget-after-0006', 402, 'budget_exceeded', attribution),
        outcomeCall('price-after-0006', 403, 'price_unavailable'),
      ]);
      assert.deepEqual(await attributionOf('attributed-after-0006'), { key_id: attribution.keyId, user_id: attribution.userId, workspace_id: attribution.workspaceId, principal_kind: 'personal' });
      assert.deepEqual(await attributionOf('budget-after-0006'), { key_id: attribution.keyId, user_id: attribution.userId, workspace_id: attribution.workspaceId, principal_kind: 'personal' });
      assert.deepEqual(await attributionOf('price-after-0006'), { key_id: null, user_id: null, workspace_id: null, principal_kind: null });
    } finally {
      if (!migrated) await runMigrations(single.db, schema, 'auto').catch(() => undefined);
      await single.close();
    }
    await truncate();
  });

  it('migrates a populated 0008 schema to 0009: every row keeps its recorded code, and only registry codes are written', async () => {
    await truncate();
    const { sql } = await import('kysely');
    const single = createPostgresDatabase({ url, schema, poolMax: 1 });
    let migrated = false;
    try {
      const writer = createPostgresObservabilityWriteStore(single.db);
      await writer.recordBatch([observabilityCall('healthy-before-0009')]);
      await rewindRegistryOutcomes(single.db);
      // Codes a gateway recorded before the registry, which no writer sends now.
      for (const [id, httpStatus, code] of [['auth-before-0009', 401, 'authentication_failed'], ['large-before-0009', 413, 'payload_too_large'], ['down-before-0009', 503, 'unavailable'], ['slow-before-0009', 504, 'timeout'], ['missing-before-0009', 404, 'not_found']] as const) {
        await insertOutcome(single.db, id, httpStatus, code);
      }
      await assert.rejects(insertOutcome(single.db, 'model-before-0009', 404, 'model_not_found'), /aa_spans_kind_shape/);
      await assert.rejects(insertOutcome(single.db, 'router-before-0012', 503, 'router_unavailable'), /aa_spans_kind_shape/);
      await assert.rejects(insertOutcome(single.db, 'pin-before-0013', 422, 'provider_not_served'), /aa_spans_kind_shape/);
      const before = (await sql<Record<string, unknown>>`SELECT * FROM aa_spans ORDER BY id`.execute(single.db)).rows;
      assert.equal(before.length, 6);
      assert.deepEqual((await migrationStatus(single.db, schema)).pending, ['0009_public_error_registry_outcomes', '0010_requested_model', '0011_provider_files', '0012_router_unavailable_outcome', '0013_provider_not_served_outcome']);

      await runMigrations(single.db, schema, 'auto');
      migrated = true;
      assert.deepEqual((await sql<Record<string, unknown>>`SELECT * FROM aa_spans ORDER BY id`.execute(single.db)).rows, before.map((row) => ({ ...row, requested_model: null })), 'every row is kept as recorded');
      for (const [code, httpStatus] of REGISTRY_OUTCOME_PAIRS) await insertOutcome(single.db, `${code}-after-0009`, httpStatus, code);
      // A registry code the writers accept must not be refused by the constraint.
      for (const code of PUBLIC_ERROR_CODES) {
        const httpStatus = PUBLIC_ERRORS[code].status;
        if (isGatewayOutcomeStatusCode(httpStatus, code)) await insertOutcome(single.db, `${code}-current`, httpStatus, code);
      }
      await insertOutcome(single.db, 'auth-after-0009', 401, 'authentication_failed');
      for (const [code, httpStatus] of [['model_not_found', 400], ['provider_timeout', 503], ['limits_unavailable', 500], ['router_unavailable', 500], ['provider_not_served', 400]] as const) {
        await assert.rejects(insertOutcome(single.db, `${code}-${httpStatus}`, httpStatus, code), /aa_spans_kind_shape/, `${code}:${httpStatus}`);
      }
      await assert.rejects(async () => writer.recordBatch([outcomeCall('legacy-write', 401, 'authentication_failed')]), /gateway_request_outcome/);
      await writer.recordBatch([outcomeCall('registry-write', 401, 'invalid_api_key')]);
      assert.deepEqual(
        (await sql<{ error_code: string }>`SELECT error_code FROM aa_spans WHERE id IN ('legacy-write', 'registry-write') ORDER BY id`.execute(single.db)).rows,
        [{ error_code: 'invalid_api_key' }],
      );
    } finally {
      if (!migrated) await runMigrations(single.db, schema, 'auto').catch(() => undefined);
      await single.close();
    }
    await truncate();
  });

  it('enforces the attribution shape and the limit refusal pairs directly in Postgres', async () => {
    await truncate();
    const { sql } = await import('kysely');
    const insert = (id: string, keyId: string | null, userId: string | null, workspaceId: string | null, principalKind: string | null) => sql`INSERT INTO aa_spans (
      id, trace_id, provider, model, endpoint, status, started_at, key_id, user_id, workspace_id, principal_kind
    ) VALUES (${id}, 'direct', 'openai', 'gpt-4o-mini', 'direct', 'ok', '2026-01-01T00:00:00.000Z', ${keyId}, ${userId}, ${workspaceId}, ${principalKind})`.execute(database.db);
    await insert('attributed', '01J9ZX0000000000000000AAAA', 'svc_01J9ZX0000000000000000EEE2', null, 'service');
    for (const [id, keyId, userId, workspaceId, kind] of [
      ['user-without-key', null, 'usr_01J9ZX0000000000000000EEE1', null, null],
      ['workspace-without-key', null, null, 'ws_01J9ZX0000000000000000EEE1', null],
      ['kind-without-key', null, null, null, 'personal'],
      ['key-without-kind', '01J9ZX0000000000000000AAAA', null, null, null],
      ['unknown-kind', '01J9ZX0000000000000000AAAA', null, null, 'robot'],
    ] as const) {
      await assert.rejects(() => insert(id, keyId, userId, workspaceId, kind), /aa_spans_attribution_shape/, id);
    }
    await insertOutcome(database.db, 'budget', 402, 'budget_exceeded');
    await insertOutcome(database.db, 'price', 403, 'price_unavailable');
    for (const [code, httpStatus] of [['budget_exceeded', 403], ['budget_exceeded', 429], ['price_unavailable', 402], ['price_unavailable', 404]] as const) {
      await assert.rejects(() => insertOutcome(database.db, `${code}-${httpStatus}`, httpStatus, code), /aa_spans_kind_shape/, `${code}:${httpStatus}`);
    }
    await truncate();
  });

  it('enforces the provider credential outcome pair directly in Postgres', async () => {
    await truncate();
    const { sql } = await import('kysely');
    const insert = (status: number) => sql`INSERT INTO aa_spans (
      id, trace_id, kind, provider, model, endpoint, status, started_at,
      tool_calls, capture_text, error_http_status, error_code, error_type
    ) VALUES (${`auth-${status}`}, 'auth-trace', 'gateway_request_outcome', NULL, NULL,
      '/v1/messages', 'error', '2026-01-01T00:00:00.000Z', 0, 0, ${status},
      'provider_configuration_error', 'compiled_gateway')`.execute(database.db);
    await insert(502);
    for (const status of [401, 403, 500, 503]) {
      await assert.rejects(() => insert(status), /aa_spans_kind_shape/);
    }
    const rows = await sql<{ error_code: string; error_http_status: number }>`SELECT error_code, error_http_status FROM aa_spans`.execute(database.db);
    assert.deepEqual(rows.rows, [{ error_code: 'provider_configuration_error', error_http_status: 502 }]);
  });

  describeAuditJournalConformance('postgres', async (options) => {
    await truncate();
    return openPostgresAuditJournal(database.db, {
      name: `journal-${randomBytes(3).toString('hex')}`,
      fingerprintKey: 'a'.repeat(64),
      ...(options?.validate === undefined ? {} : { validate: options.validate }),
    });
  });

  describe('postgres audit journal: the events API\'s bounded reads', () => {
    it('reads newest first before a sequence, and finds one event by id, parsing only what it returns', async () => {
      await truncate();
      const journal = await openPostgresAuditJournal(database.db, { name: `journal-${randomBytes(3).toString('hex')}`, fingerprintKey: 'a'.repeat(64) });
      for (let index = 1; index <= 6; index += 1) {
        await journal.append({ eventType: 'evt', eventId: `evt-${index}`, data: index === 5 ? { eventId: 'evt-2' } : {} });
      }
      assert.deepEqual((await journal.readBefore(Number.POSITIVE_INFINITY, 2)).map((entry) => entry.sequence), [6, 5]);
      assert.deepEqual((await journal.readBefore(4, 10)).map((entry) => entry.sequence), [3, 2, 1]);
      assert.deepEqual(await journal.readBefore(1, 10), []);
      // The same id nested in another record's data is not that event.
      assert.equal((await journal.findByEventId('evt-2'))?.sequence, 2);
      assert.equal(await journal.findByEventId('evt-404'), undefined);
      assert.equal(await journal.findByEventId('%'), undefined);
    });
  });

  it('lists no sourced session whose row another writer left disagreeing with its calls', async () => {
    await truncate();
    const { sql } = await import('kysely');
    const writer = createPostgresObservabilityWriteStore(database.db);
    const reader = createPostgresObservabilityReadModel(database.db);
    const session = (id: string) => observabilityCall(`call-${id}`, { trajectoryId: id, startedAt: '2026-01-07T00:00:00.000Z', endedAt: '2026-01-07T00:00:01.000Z', keyId: 'key_a', userId: 'usr_a', workspaceId: 'ws_a', principalKind: 'personal', sessionSource: 'claude-code', clientTrajectoryId: id });
    await writer.recordBatch(['ses_kept', 'ses_project', 'ses_ended', 'ses_started', 'ses_status', 'ses_unowned'].map(session));
    // What a writer that does not settle a trace, such as an older gateway, leaves behind.
    await sql`UPDATE aa_traces SET project_name = 'BOB_PRIVATE' WHERE id = 'ses_project'`.execute(database.db);
    await sql`UPDATE aa_traces SET ended_at = '2099-01-01T00:00:00.000Z' WHERE id = 'ses_ended'`.execute(database.db);
    await sql`UPDATE aa_traces SET started_at = '2000-01-01T00:00:00.000Z' WHERE id = 'ses_started'`.execute(database.db);
    await sql`UPDATE aa_traces SET status = 'error' WHERE id = 'ses_status'`.execute(database.db);
    await sql`UPDATE aa_traces SET session_principal = NULL WHERE id = 'ses_unowned'`.execute(database.db);
    const listed = await reader.listTraces({ filters: { ...EMPTY_TRACE_FILTERS, sessions: 'sourced' }, after: null, limit: 10 });
    assert.deepEqual(listed.data.map((trace) => trace.id), ['ses_kept']);
    await truncate();
  });

  describeObservabilityConformance('postgres', async () => {
    await truncate();
    return {
      write: createPostgresObservabilityWriteStore(database.db),
      read: createPostgresObservabilityReadModel(database.db),
      close: async () => undefined,
    };
  });

  describeObservabilityAttributionConformance('postgres', async () => {
    await truncate();
    return {
      write: createPostgresObservabilityWriteStore(database.db),
      read: createPostgresObservabilityReadModel(database.db),
      close: async () => undefined,
    };
  });

  describeResponseContinuationConformance('postgres', async (now, limits) => {
    await truncate();
    return { store: createPostgresResponseContinuationStore(database.db, { now, ...limits }), close: async () => undefined };
  });

  describeProviderFileConformance('postgres', async (now, capacity) => {
    await truncate();
    return { store: createPostgresProviderFileStore(database.db, { now, ...capacity }), close: async () => undefined };
  });

  describeLeaseStoreConformance('postgres', async (now) => {
    await truncate();
    return { store: createPostgresContinuationLeaseStore(database.db, { now }), close: async () => undefined };
  });

  describe('postgres namespaced migrations', () => {
    it('keep a history per namespace beside the untouched main list', async () => {
      const { sql } = await import('kysely');
      assert.deepEqual((await namespacedMigrationStatus(database.db, schema, ACCESS_STORE_MIGRATIONS)), { applied: ['0001_access_store', '0002_key_provider_limits'], pending: [] });
      assert.deepEqual((await namespacedMigrationStatus(database.db, schema, SPEND_STORE_MIGRATIONS)), { applied: ['0001_spend_ledger', '0002_member_scope', '0003_model_scope', '0004_provider_key', '0005_reprice'], pending: [] });
      assert.deepEqual((await namespacedMigrationStatus(database.db, schema, SPEND_ALERT_STORE_MIGRATIONS)), { applied: ['0001_spend_alerts', '0002_person_budgets', '0003_model_budgets'], pending: [] });
      assert.deepEqual(await runNamespacedMigrations(database.db, schema, 'check', ACCESS_STORE_MIGRATIONS), { applied: ['0001_access_store', '0002_key_provider_limits'], pending: [] });
      const main = await migrationStatus(database.db, schema);
      assert.equal(main.applied.some((name) => name.includes('access') || name.includes('spend')), false, 'the main list never records a namespaced migration');
      const tables = (await sql<{ table_name: string }>`SELECT table_name FROM information_schema.tables WHERE table_schema = ${schema} AND table_name LIKE '%migration%' ORDER BY table_name`.execute(database.db)).rows.map((row) => row.table_name);
      assert.deepEqual(tables, ['aa_access_migration', 'aa_access_migration_lock', 'aa_alerts_migration', 'aa_alerts_migration_lock', 'aa_limits_migration', 'aa_limits_migration_lock', 'kysely_migration', 'kysely_migration_lock']);
    });

    it('report a namespace behind as pending in check and off modes, and apply it in auto', async () => {
      const { sql } = await import('kysely');
      const fresh = `aa_test_${randomBytes(4).toString('hex')}`;
      const other = createPostgresDatabase({ url, schema: fresh, poolMax: 2 });
      try {
        await runMigrations(other.db, fresh, 'auto');
        for (const mode of ['check', 'off'] as const) {
          await assert.rejects(runNamespacedMigrations(other.db, fresh, mode, ACCESS_STORE_MIGRATIONS), /pending migration\(s\) access\/0001_access_store/);
        }
        assert.deepEqual(await runNamespacedMigrations(other.db, fresh, 'auto', ACCESS_STORE_MIGRATIONS), { applied: ['0001_access_store', '0002_key_provider_limits'], pending: [] });
        assert.deepEqual((await namespacedMigrationStatus(other.db, fresh, SPEND_STORE_MIGRATIONS)).pending, ['0001_spend_ledger', '0002_member_scope', '0003_model_scope', '0004_provider_key', '0005_reprice'], 'namespaces migrate independently');
        assert.deepEqual((await namespacedMigrationStatus(other.db, fresh, SPEND_ALERT_STORE_MIGRATIONS)).pending, ['0001_spend_alerts', '0002_person_budgets', '0003_model_budgets']);
      } finally {
        await sql`DROP SCHEMA IF EXISTS ${sql.id(fresh)} CASCADE`.execute(other.db);
        await other.close();
      }
    });
  });

  describeAccessStoreConformance('postgres', async (options) => {
    await truncate();
    return createPostgresAccessStore(database.db, { location: database.location, ...options });
  });

  describeSpendStoreConformance('postgres', async () => {
    await truncate();
    return createPostgresSpendStore(database.db, { location: database.location });
  });

  describeSpendAlertStoreConformance('postgres', {
    clock: 'store',
    open: async () => {
      await truncate();
      return createPostgresSpendAlertStore(database.db, { location: database.location });
    },
  });

  describe('postgres access store across replicas', () => {
    const putKey = (n: number, expectedRevision: number | null = null, name = 'key') =>
      ({ op: 'put_key' as const, key: conformanceKey({ keyId: conformanceKeyId(n), name }), expectedRevision });

    it('gives two replicas\' concurrent commits distinct consecutive revisions', async () => {
      await truncate();
      const a = createPostgresAccessStore(database.db, { location: database.location });
      const b = createPostgresAccessStore(database.db, { location: database.location });
      const results = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => (n % 2 === 0 ? a : b).commit(`replica-${n}`, [putKey(n)])));
      assert.deepEqual(results.map((result) => result.revision).sort((x, y) => x - y), [1, 2, 3, 4, 5, 6]);
      assert.equal(new Set(results.map((result) => result.storeId)).size, 1);
      assert.equal((await a.revision()).revision, 6);
    });

    it('lets exactly one of two replicas win a write to the same record revision', async () => {
      await truncate();
      const a = createPostgresAccessStore(database.db, { location: database.location });
      const b = createPostgresAccessStore(database.db, { location: database.location });
      await a.commit('create', [putKey(1)]);
      const outcomes = await Promise.allSettled([a.commit('from-a', [putKey(1, 1, 'a')]), b.commit('from-b', [putKey(1, 1, 'b')])]);
      assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
      const refused = outcomes.find((outcome) => outcome.status === 'rejected');
      assert.ok(refused?.status === 'rejected' && refused.reason instanceof AccessRecordConflictError);
      assert.equal((await b.getKey(conformanceKeyId(1)))?.recordRevision, 2);
    });

    it('checks each op of a commit against what the ops before it left, and keeps the last put\'s secrets', async () => {
      await truncate();
      const store = createPostgresAccessStore(database.db, { location: database.location });
      const key = conformanceKey({ keyId: conformanceKeyId(1) });
      const [first] = key.secrets;
      const rotated = { ...key, secrets: [first!, { ...first!, generation: 1 }] };
      const other = conformanceKey({ keyId: conformanceKeyId(2) });
      await assert.rejects(
        store.commit('late-conflict', [{ op: 'put_key', key: other, expectedRevision: null }, { op: 'put_key', key, expectedRevision: null }, { op: 'put_key', key: rotated, expectedRevision: 2 }]),
        (error: unknown) => error instanceof AccessRecordConflictError && error.record === conformanceKeyId(1),
      );
      assert.equal(await store.getKey(conformanceKeyId(2)), undefined, 'nothing of the refused commit landed');
      const created = await store.commit('twice', [{ op: 'put_key', key, expectedRevision: null }, { op: 'put_key', key: rotated, expectedRevision: 1 }]);
      assert.equal(created.recordRevisions.get(conformanceKeyId(1)), 2);
      assert.deepEqual((await store.getKey(conformanceKeyId(1)))?.secrets.map((secret) => secret.generation), [0, 1]);
      await store.commit('recreate', [{ op: 'purge_key', keyId: conformanceKeyId(1), expectedRevision: 2 }, { op: 'put_key', key, expectedRevision: null }]);
      const recreated = await store.getKey(conformanceKeyId(1));
      assert.equal(recreated?.recordRevision, 1);
      assert.deepEqual(recreated?.secrets.map((secret) => secret.generation), [0]);
      await store.commit('put-then-purge', [{ op: 'put_key', key: rotated, expectedRevision: 1 }, { op: 'purge_key', keyId: conformanceKeyId(1), expectedRevision: 2 }]);
      assert.equal(await store.getKey(conformanceKeyId(1)), undefined);
      const { sql } = await import('kysely');
      const { rows } = await sql<{ n: string }>`SELECT count(*) AS n FROM aa_access_key_secrets`.execute(database.db);
      assert.equal(Number(rows[0]!.n), 0, 'a purged key leaves no secret behind');
    });

    it('lets one replica follow another through the change log', async () => {
      await truncate();
      const writer = createPostgresAccessStore(database.db, { location: database.location });
      const follower = createPostgresAccessStore(database.db, { location: database.location });
      const start = (await follower.revision()).revision;
      await writer.commit('w1', [putKey(1)]);
      await writer.commit('w2', [putKey(2), { op: 'purge_key', keyId: conformanceKeyId(1), expectedRevision: 1 }]);
      const changes = await follower.changesSince(start, { namespaces: ['access'] });
      assert.ok(!('reset' in changes));
      assert.equal(changes.revision, start + 2);
      assert.deepEqual(changes.keys.map((key) => key.keyId), [conformanceKeyId(2)]);
      assert.deepEqual(changes.purgedKeys, [conformanceKeyId(1)]);
      assert.equal(await follower.committed('w2'), true);
    });

    it('re-creates a lost metadata row only while the store holds no record', async () => {
      const { sql } = await import('kysely');
      await truncate();
      const store = createPostgresAccessStore(database.db, { location: database.location });
      const { storeId } = await store.revision();
      await truncate();
      const fresh = await store.revision();
      assert.notEqual(fresh.storeId, storeId, 'an emptied store comes back as a new one, on the same instance');
      assert.equal(fresh.revision, 0);
      assert.equal((await store.commit('after-wipe', [putKey(1)])).revision, 1);
      await sql`TRUNCATE ${sql.id(schema, 'aa_access_meta')}`.execute(database.db);
      await assert.rejects(store.revision(), /holds records but no metadata row/);
      await assert.rejects(store.commit('orphaned', [putKey(2)]), AccessStoreUnavailableError);
      assert.equal(await store.getKey(conformanceKeyId(2)), undefined, 'nothing was written');
      await truncate();
    });

    it('reports an unreachable database as the store being unavailable', async () => {
      const unreachable = createPostgresDatabase({ url: 'postgres://aa:unused@127.0.0.1:1/none', poolMax: 1 });
      try {
        await assert.rejects(createPostgresAccessStore(unreachable.db, { location: unreachable.location }).revision(), AccessStoreUnavailableError);
        await assert.rejects(createPostgresSpendStore(unreachable.db, { location: unreachable.location }).counters({ scopeKind: 'org', window: 'total', from: 0, to: 0 }), SpendStoreUnavailableError);
        await assert.rejects(createPostgresSpendAlertStore(unreachable.db, { location: unreachable.location }).meta(), SpendAlertStoreUnavailableError);
      } finally {
        await unreachable.close();
      }
    });
  });

  describe('postgres spend ledger across replicas', () => {
    it('charges overlapping settlements from two replicas and eight appliers exactly once', async () => {
      await truncate();
      const stores = [createPostgresSpendStore(database.db, { location: database.location }), createPostgresSpendStore(database.db, { location: database.location })];
      const ids = Array.from({ length: 500 }, (_, index) => `req_${index}:0`);
      const scopes = [{ kind: 'key' as const, id: 'k1' }, { kind: 'user' as const, id: 'usr_1' }, { kind: 'org' as const, id: 'org_default' }];
      const settlement = (id: string): SpendSettlement => conformanceAttempt(id, { scopes, costNanoUsd: 7, provider: 'openai', model: 'gpt-a' });
      // Each applier walks the ids from its own offset in its own batch size,
      // so batches overlap across appliers and replicas in every order.
      const appliers = Array.from({ length: 8 }, async (_, applier) => {
        const store = stores[applier % 2]!;
        const size = 20 + applier * 7;
        const rotated = [...ids.slice(applier * 60), ...ids.slice(0, applier * 60)];
        const applied: string[] = [];
        for (let index = 0; index < rotated.length; index += size) applied.push(...(await store.apply(rotated.slice(index, index + size).map(settlement))).applied);
        return applied;
      });
      const applied = (await Promise.all(appliers)).flat();
      assert.deepEqual([...applied].sort(), [...ids].sort(), 'every settlement applied by exactly one call');
      for (const kind of ['key', 'user', 'org'] as const) {
        const [total] = await stores[0]!.counters({ scopeKind: kind, window: 'total', from: 0, to: 0 });
        assert.equal(total?.spentNanoUsd, 3_500, kind);
        assert.equal(total?.calls, 500, kind);
      }
      const [model] = await stores[1]!.modelCounters({ scopeKind: 'org', fromDay: 0, toDay: Number.MAX_SAFE_INTEGER });
      assert.equal(model?.calls, 500);
    });

    it('judges a floor on a counter another writer creates meanwhile by what that writer wrote', async () => {
      await truncate();
      const { sql } = await import('kysely');
      const store = createPostgresSpendStore(database.db, { location: database.location });
      const user = { kind: 'user' as const, id: 'usr_floor' };
      const adjustment = (id: string, cost: number): SpendSettlement => ({ settlementId: id, kind: 'adjustment', admittedAt: 1_000, settledAt: 2_000, scopes: [user], windows: ['month'], costNanoUsd: cost, pricing: 'none', reasonCode: 'correction' });
      // Another replica's credit, sent without a floor, creates the counter at
      // -10 and has not committed yet.
      const created = spendCounterDeltaRowValues(spendDeltas([adjustment('other:1', -10)]).counters[0]!, 1);
      let inserted!: () => void;
      let commit!: () => void;
      const ready = new Promise<void>((resolve) => (inserted = resolve));
      const committing = new Promise<void>((resolve) => (commit = resolve));
      const other = database.db.transaction().execute(async (trx) => {
        await sql`INSERT INTO aa_spend_counters (${sql.raw(SPEND_COUNTER_COLUMNS.join(', '))})
          VALUES (${sql.join(SPEND_COUNTER_COLUMNS.map((column) => (created as unknown as Record<string, unknown>)[column]))})`.execute(trx);
        inserted();
        await committing;
      });
      await ready;
      const guarded = store.apply([adjustment('mine:1', 5)], { floorNanoUsd: 0 });
      guarded.catch(() => undefined);
      for (let waited = 0; ; waited += 10) {
        const { rows } = await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`.execute(database.db);
        if (rows[0]!.n > 0) break;
        if (waited > 5_000) assert.fail('the floored call never waited on the other writer');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      commit();
      await other;
      // Judged on 0 it would pass, and the upsert would then leave -5.
      await assert.rejects(guarded, (error: unknown) => error instanceof SpendFloorError && error.spentNanoUsd === -10);
      const [counter] = await store.counters({ scopeKind: 'user', window: 'month', from: 0, to: Number.MAX_SAFE_INTEGER });
      assert.equal(counter?.spentNanoUsd, -10);
      assert.deepEqual((await store.settlements({ limit: 10 })).map((entry) => entry.settlementId), []);
    });

    it('reads one scope\'s settlements through its own index rows', async () => {
      const { sql } = await import('kysely');
      const fresh = `aa_test_${randomBytes(4).toString('hex')}`;
      const other = createPostgresDatabase({ url, schema: fresh, poolMax: 2 });
      try {
        await runMigrations(other.db, fresh, 'auto');
        assert.deepEqual(await runNamespacedMigrations(other.db, fresh, 'auto', SPEND_STORE_MIGRATIONS), { applied: ['0001_spend_ledger', '0002_member_scope', '0003_model_scope', '0004_provider_key', '0005_reprice'], pending: [] });
        const ledger = createPostgresSpendStore(other.db, { location: other.location });
        const mine = { kind: 'user' as const, id: 'usr_mine' };
        await ledger.apply([
          conformanceAttempt('before:0', { settledAt: 5, scopes: [{ kind: 'key', id: 'key_old' }, mine] }),
          ...Array.from({ length: 300 }, (_, index) => conformanceAttempt(`other:${index}`, { settledAt: 100 + index, scopes: [{ kind: 'user', id: `usr_${index % 7}` }, { kind: 'org', id: 'org_default' }] })),
          ...[30, 10].map((at) => conformanceAttempt(`mine:${at}`, { settledAt: at, scopes: [mine, { kind: 'org', id: 'org_default' }] })),
        ]);
        assert.deepEqual((await ledger.settlements({ scope: mine, limit: 10 })).map((entry) => entry.settlementId), ['before:0', 'mine:10', 'mine:30']);
        assert.deepEqual((await ledger.settlements({ scope: mine, since: 6, limit: 1 })).map((entry) => entry.settlementId), ['mine:10']);
        assert.deepEqual((await ledger.settlements({ scope: { kind: 'key', id: 'key_old' }, limit: 10 })).map((entry) => entry.settlementId), ['before:0']);
        await ledger.prune({ settlementsBefore: 20, unpricedSettlementsBefore: 20, dayCountersBefore: 0 });
        const { rows } = await sql<{ n: string }>`SELECT count(*) AS n FROM aa_spend_settlement_scopes WHERE settled_at < 20`.execute(other.db);
        assert.equal(Number(rows[0]!.n), 0, 'index rows are pruned with their settlements');
      } finally {
        await sql`DROP SCHEMA IF EXISTS ${sql.id(fresh)} CASCADE`.execute(other.db);
        await other.close();
      }
    });

    it('upgrades a ledger and alerts made before model budgets, keeping what they hold', async () => {
      const { sql } = await import('kysely');
      const fresh = `aa_test_${randomBytes(4).toString('hex')}`;
      const other = createPostgresDatabase({ url, schema: fresh, poolMax: 2 });
      const upTo = (set: typeof SPEND_STORE_MIGRATIONS, count: number): typeof SPEND_STORE_MIGRATIONS => ({ namespace: set.namespace, migrations: Object.fromEntries(Object.entries(set.migrations).slice(0, count)) });
      try {
        await runMigrations(other.db, fresh, 'auto');
        await runNamespacedMigrations(other.db, fresh, 'auto', upTo(SPEND_STORE_MIGRATIONS, 2));
        await runNamespacedMigrations(other.db, fresh, 'auto', upTo(SPEND_ALERT_STORE_MIGRATIONS, 2));
        const member = { kind: 'member' as const, id: 'ws_1:usr_1' };
        // Write the old schema directly: the current writer requires the new attribution column.
        const before = conformanceAttempt('before:0', { costNanoUsd: 250, scopes: [member] });
        const { provider_key: _providerKey, usage_detail: _usageDetail, repriced_at: _repricedAt, ...legacyRow } = spendSettlementRowValues(before);
        await other.db.insertInto('aa_spend_settlements').values(legacyRow).execute();
        await sql`INSERT INTO aa_spend_settlement_scopes (scope_kind, scope_id, settled_at, settlement_id)
          VALUES (${member.kind}, ${member.id}, ${before.settledAt}, ${before.settlementId})`.execute(other.db);
        for (const delta of spendDeltas([before]).counters) {
          const row = spendCounterDeltaRowValues(delta, 1);
          await sql`INSERT INTO aa_spend_counters (${sql.raw(SPEND_COUNTER_COLUMNS.join(', '))})
            VALUES (${sql.join(SPEND_COUNTER_COLUMNS.map((column) => row[column]))})`.execute(other.db);
        }
        await createPostgresSpendAlertStore(other.db, { location: other.location }).recordCrossing(conformanceCrossing({ alertId: 'alr_000001' }));

        assert.deepEqual(await runNamespacedMigrations(other.db, fresh, 'auto', SPEND_STORE_MIGRATIONS), { applied: ['0001_spend_ledger', '0002_member_scope', '0003_model_scope', '0004_provider_key', '0005_reprice'], pending: [] });
        assert.deepEqual(await runNamespacedMigrations(other.db, fresh, 'auto', SPEND_ALERT_STORE_MIGRATIONS), { applied: ['0001_spend_alerts', '0002_person_budgets', '0003_model_budgets'], pending: [] });
        const ledger = createPostgresSpendStore(other.db, { location: other.location });
        const model = { kind: 'model' as const, id: 'ws_1:acme/lark-2:preview' };
        const attributed = conformanceAttempt('after:0', { costNanoUsd: 100, scopes: [model], providerKey: { id: 'entry-one', slot: 'provider-slot', origin: 'workspace' } });
        await ledger.apply([attributed]);
        const rows = await ledger.settlements({ limit: 10 });
        assert.deepEqual(rows.find((entry) => entry.settlementId === 'before:0'), before);
        assert.deepEqual(await ledger.settlements({ scope: member, limit: 10 }), [before]);
        assert.deepEqual(rows.find((entry) => entry.settlementId === 'after:0'), attributed);
        assert.deepEqual(await ledger.apply([attributed]), { applied: [], counters: [] });
        assert.deepEqual((await ledger.counters({ scopeKind: 'member', window: 'total', from: 0, to: 0 })).map((row) => [row.scope, row.spentNanoUsd]), [[member, 250]]);
        assert.deepEqual((await ledger.counters({ scopeKind: 'model', window: 'total', from: 0, to: 0 })).map((row) => [row.scope, row.spentNanoUsd]), [[model, 100]]);
        const alerts = createPostgresSpendAlertStore(other.db, { location: other.location });
        const { alert } = await alerts.recordCrossing(conformanceCrossing({
          alertId: 'alr_000002',
          budgetId: 'bud_lark',
          scope: model,
          subject: { target: { kind: 'model', id: 'acme/lark-2:preview', within: { kind: 'workspace', id: 'ws_1' } }, appliesVia: 'explicit', workspaceId: 'ws_1', budgetWorkspaceId: 'ws_1', keyOwnerUserId: null, names: { workspace: null, key: null } },
        }));
        assert.ok(alert, 'a model\'s budget is recorded once upgraded');
        assert.deepEqual((await alerts.listAlerts({ readerId: 'master', unreadHorizonMs: 86_400_000, limit: 10 })).alerts.map((entry) => entry.alertId), ['alr_000002', 'alr_000001']);
      } finally {
        await sql`DROP SCHEMA IF EXISTS ${sql.id(fresh)} CASCADE`.execute(other.db);
        await other.close();
      }
    });

    it('prunes a backlog larger than one batch', async () => {
      await truncate();
      const { sql } = await import('kysely');
      const store = createPostgresSpendStore(database.db, { location: database.location });
      const count = SPEND_PRUNE_BATCH + SPEND_PRUNE_BATCH / 2;
      await store.apply(Array.from({ length: count }, (_, index) => conformanceAttempt(`old:${index}`, { admittedAt: 0, settledAt: 1 + index })));
      await store.apply([conformanceAttempt('kept:0', { admittedAt: 0, settledAt: count + 10 })]);
      await store.prune({ settlementsBefore: count + 5, unpricedSettlementsBefore: count + 5, dayCountersBefore: 0 });
      assert.deepEqual((await store.settlements({ limit: count + 10 })).map((entry) => entry.settlementId), ['kept:0']);
      const { rows } = await sql<{ n: string }>`SELECT count(*) AS n FROM aa_spend_settlement_scopes WHERE settled_at < ${count + 5}`.execute(database.db);
      assert.equal(Number(rows[0]!.n), 0, 'every index row of a pruned settlement goes too');
    });
  });

  describe('postgres spend alerts across replicas', () => {
    const DAY = 86_400_000;
    const replica = () => createPostgresSpendAlertStore(database.db, { location: database.location });
    const slack = (deliveryId: string, channelId: string, maxAttempts = 10): SpendAlertDeliveryDraft =>
      ({ deliveryId, channelId, channelKind: 'slack', recipientKind: 'endpoint', recipient: 'endpoint', minThreshold: 0, maxAttempts });
    const claimRequest = (owner: string, limit: number, perChannelLimit = limit) => ({ owner, kinds: ['slack'] as const, limit, perChannelLimit, leaseMs: 60_000, giveUpAfterMs: DAY });
    const databaseNow = async (): Promise<number> => {
      const { sql } = await import('kysely');
      return Number((await sql<{ now: string }>`SELECT ${DB_CLOCK_MS} AS now`.execute(database.db)).rows[0]!.now);
    };

    it('gives two instances\' concurrent claims disjoint sets of one outbox, each within its channel cap', async () => {
      await truncate();
      const [a, b] = [replica(), replica()];
      for (let alert = 0; alert < 6; alert += 1) {
        await a.recordCrossing(conformanceCrossing({
          alertId: `alr_${alert}`, budgetId: `bud_${alert}`, deliveries: Array.from({ length: 10 }, (_, channel) => slack(`dlv_${alert}_${channel}`, `ach_${channel}`)),
        }));
      }
      const claimed: string[] = [];
      for (let round = 0; round < 20; round += 1) {
        const batches = (await Promise.all([a, b, a, b].map((store, index) => store.claimDeliveries(claimRequest(`replica-${index}`, 7, 2))))).map((claim) => claim.claimed);
        for (const batch of batches) {
          assert.ok(batch.length <= 7);
          const perChannel = new Map<string, number>();
          for (const entry of batch) perChannel.set(entry.delivery.channelId, (perChannel.get(entry.delivery.channelId) ?? 0) + 1);
          assert.ok([...perChannel.values()].every((count) => count <= 2), 'no claim takes more than its cap of one channel');
        }
        const ids = batches.flat().map((entry) => entry.delivery.deliveryId);
        if (ids.length === 0) break;
        claimed.push(...ids);
      }
      assert.equal(claimed.length, 60, 'every row claimed');
      assert.equal(new Set(claimed).size, 60, 'and none twice');
    });

    it('polls an idle outbox with one read, writing nothing, and claims once a row is due', async () => {
      await truncate();
      let statements = 0;
      const counted = database.db.withPlugin({ transformQuery: ({ node }) => ((statements += 1), node), transformResult: async ({ result }) => result });
      const store = createPostgresSpendAlertStore(counted, { location: database.location });
      assert.deepEqual(await store.claimDeliveries(claimRequest('replica-idle', 4, 2)), { claimed: [], gaveUp: [] });
      assert.equal(statements, 1, 'no give-up sweep and no claim transaction');
      await replica().recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_due', 'ach_due')] }));
      statements = 0;
      assert.deepEqual((await store.claimDeliveries(claimRequest('replica-idle', 4, 2))).claimed.map((entry) => entry.delivery.deliveryId), ['dlv_due']);
      assert.ok(statements > 1);
    });

    it('marks each threshold once, and never alerts below another replica\'s mark, when replicas hold different thresholds', async () => {
      await truncate();
      const [a, b] = [replica(), replica()];
      for (let round = 0; round < 12; round += 1) {
        const budgetId = `bud_race_${round}`;
        // Replica b has not yet seen the budget's thresholds change: neither
        // crossing's marks collide with the other's, so only the group lock
        // makes the later one see the earlier.
        const [left, right] = await Promise.all([
          a.recordCrossing(conformanceCrossing({ alertId: `alr_a_${round}`, budgetId, thresholds: [50, 75], budgetThresholds: [50, 75, 90, 100] })),
          b.recordCrossing(conformanceCrossing({ alertId: `alr_b_${round}`, budgetId, thresholds: [60], budgetThresholds: [60, 80, 100] })),
        ]);
        const all = [50, 60, 75];
        if (right.marked.length === 3) {
          assert.deepEqual([left.marked, left.alert?.threshold, right.marked, right.alert], [[50, 75], 75, all, undefined], 'a 60 seen after 75 stays silent');
        } else {
          assert.deepEqual([right.marked, right.alert?.threshold, left.marked, left.alert?.threshold, left.alert?.crossed], [[60], 60, all, 75, [50, 75]], 'a 75 seen after 60 alerts above it');
        }
      }
    });

    it('waits for a group another replica holds no longer than the lock timeout', async () => {
      await truncate();
      const { sql } = await import('kysely');
      const store = replica();
      const draft = conformanceCrossing();
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
      // A replica stalled inside its crossing, holding the group's lock.
      const stalled = database.db.transaction().execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${crossingLockKey(draft)}, 0))`.execute(trx);
        locked();
        await held;
      });
      try {
        await lockTaken;
        await assert.rejects(store.recordCrossing(draft), (error: unknown) => (error as { code?: unknown }).code === '55P03');
      } finally {
        release();
        await stalled;
      }
      assert.equal((await store.recordCrossing(draft)).alert?.threshold, 50, 'the group is crossed once the lock is free');
    });

    it('stamps every stored time with the database clock, never the replica\'s, one per crossing and per claim', async (t) => {
      await truncate();
      const { sql } = await import('kysely');
      const store = replica();
      const before = await databaseNow();
      // A replica clock decades off: nothing stored may come from it.
      vi.spyOn(Date, 'now').mockImplementation(() => Date.UTC(2001, 0, 1));
      const { alert } = await store.recordCrossing(conformanceCrossing({ thresholds: [50, 75], deliveries: [slack('dlv_000001', 'ach_slack')] }));
      const [claimed] = (await store.claimDeliveries(claimRequest('replica-a', 10))).claimed;
      await store.completeDelivery({ deliveryId: 'dlv_000001', token: claimed!.token }, { kind: 'retry', error: 'timeout', delayMs: 1_000 });
      await store.markRead('usr_dana', [alert!.alertId]);
      vi.restoreAllMocks();
      const after = await databaseNow();

      const marks = (await sql<{ created_at: string }>`SELECT created_at FROM aa_alert_marks`.execute(database.db)).rows.map((row) => Number(row.created_at));
      assert.deepEqual(marks, [alert!.createdAt, alert!.createdAt], 'a crossing\'s marks carry its alert\'s time');
      const [pending] = (await store.listDeliveries({ limit: 1 })).deliveries;
      const [read] = (await store.listAlerts({ readerId: 'usr_dana', unreadHorizonMs: DAY, limit: 1 })).alerts;
      for (const stamp of [alert!.createdAt, claimed!.delivery.updatedAt, pending!.updatedAt, read!.readAt!]) {
        assert.ok(stamp >= before && stamp <= after, `${stamp} is within [${before}, ${after}]`);
      }
      assert.ok(alert!.createdAt <= claimed!.delivery.updatedAt && claimed!.delivery.updatedAt <= pending!.updatedAt && pending!.updatedAt <= read!.readAt!);
      assert.equal(claimed!.delivery.nextAttemptAt, claimed!.delivery.updatedAt + 60_000);
      assert.equal(pending!.nextAttemptAt, pending!.updatedAt + 1_000);
    });

    it('refuses a taken id as the reference does, and never claims a row that has used its attempts', async () => {
      await truncate();
      const { sql } = await import('kysely');
      const store = replica();
      await store.recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_000001', 'ach_slack', 2), slack('dlv_000002', 'ach_other', 2)] }));
      await assert.rejects(store.recordCrossing(conformanceCrossing({ budgetId: 'bud_two' })), TypeError, 'an error the evaluator reads as this crossing\'s fault');
      await assert.rejects(store.recordCrossing(conformanceCrossing({ alertId: 'alr_000002', budgetId: 'bud_three', deliveries: [slack('dlv_000001', 'ach_slack')] })), TypeError);
      // Pending at its cap, which no completion leaves behind: the sweep ends
      // only lapsed sends at the cap, so the claim's own guard must hold.
      await sql`UPDATE aa_alert_deliveries SET attempts = 2 WHERE delivery_id = 'dlv_000001'`.execute(database.db);
      assert.deepEqual((await store.claimDeliveries(claimRequest('replica-a', 10))).claimed.map((entry) => entry.delivery.deliveryId), ['dlv_000002']);
      const [row] = (await store.listDeliveries({ channelId: 'ach_slack', limit: 1 })).deliveries;
      assert.deepEqual([row?.status, row?.attempts], ['pending', 2]);
    });

    it('records when it was installed, on the database clock, and starts again from now when that record is lost', async () => {
      const { sql } = await import('kysely');
      const fresh = `aa_test_${randomBytes(4).toString('hex')}`;
      const other = createPostgresDatabase({ url, schema: fresh, poolMax: 2 });
      try {
        await runMigrations(other.db, fresh, 'auto');
        const before = await databaseNow();
        assert.deepEqual(await runNamespacedMigrations(other.db, fresh, 'auto', SPEND_ALERT_STORE_MIGRATIONS), { applied: ['0001_spend_alerts', '0002_person_budgets', '0003_model_budgets'], pending: [] });
        const after = await databaseNow();
        const store = createPostgresSpendAlertStore(other.db, { location: other.location });
        const { installedAt } = await store.meta();
        assert.ok(installedAt >= before && installedAt <= after, 'installed by the migration');
        assert.deepEqual(await createPostgresSpendAlertStore(other.db, { location: other.location }).meta(), { installedAt }, 'every replica reads the one record');
        await sql`DELETE FROM aa_alert_meta`.execute(other.db);
        assert.ok((await store.meta()).installedAt >= after);
      } finally {
        await sql`DROP SCHEMA IF EXISTS ${sql.id(fresh)} CASCADE`.execute(other.db);
        await other.close();
      }
    });
  });

  describe('postgres connections the server ends', () => {
    it('survives a session ended inside a transaction: the transaction fails, and the pool goes on', async () => {
      const { sql } = await import('kysely');
      const ended: Error[] = [];
      const single = createPostgresDatabase({ url, schema, poolMax: 1, onConnectionError: (error) => ended.push(error) });
      try {
        // A replica that stalls mid-transaction, as a paused process or a
        // network gap would: the server ends its session. Unlistened, the
        // client's error event would end this process instead.
        await assert.rejects(single.db.transaction().execute(async (trx) => {
          await sql`SELECT set_config('idle_in_transaction_session_timeout', '200ms', true)`.execute(trx);
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          await sql`SELECT 1`.execute(trx);
        }));
        assert.deepEqual((await sql<{ one: number }>`SELECT 1 AS one`.execute(single.db)).rows, [{ one: 1 }], 'a fresh connection replaces it');
      } finally {
        await single.close();
      }
    });

    it('reports an idle connection the server ends, and opens another', async () => {
      const { sql } = await import('kysely');
      const ended: Error[] = [];
      const single = createPostgresDatabase({ url, schema, poolMax: 1, onConnectionError: (error) => ended.push(error) });
      try {
        const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(single.db);
        await sql`SELECT pg_terminate_backend(${rows[0]!.pid})`.execute(database.db);
        for (let waited = 0; ended.length === 0 && waited < 5_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(ended.length, 1, 'the pool says so');
        assert.deepEqual((await sql<{ one: number }>`SELECT 1 AS one`.execute(single.db)).rows, [{ one: 1 }]);
      } finally {
        await single.close();
      }
    });
  });

  it('refuses malformed persisted native witness data at the Postgres read boundary', async () => {
    await truncate();
    const key = { type: 'tool_call' as const, callId: 'corrupt-call' };
    const corrupted = { schemaVersion: 1, leaseId: 'corrupt-native', ownerKey: 'corrupt-owner', publicModelGroup: 'native', target: { originDeploymentId: 'target', providerProfileId: 'native:test', provider: 'native', continuationDomain: 'account', model: 'target' }, reason: 'client_tool_calls', keys: [], createdAt: 1_000, expiresAt: 2_000, nativeWitness: { version: 2, prompt: 'opaque-token' } };
    await database.db.insertInto('aa_continuation_leases').values({ lease_id: corrupted.leaseId, owner_key: corrupted.ownerKey, public_model_group: Buffer.from(corrupted.publicModelGroup, 'utf8').toString('base64url'), lease_json: JSON.stringify(corrupted), expires_at: corrupted.expiresAt }).execute();
    await database.db.insertInto('aa_continuation_keys').values({ lease_id: corrupted.leaseId, owner_key: corrupted.ownerKey, public_model_group: Buffer.from(corrupted.publicModelGroup, 'utf8').toString('base64url'), lookup_key: Buffer.from(continuationKeyId(key), 'utf8').toString('base64url'), key_json: JSON.stringify(key) }).execute();
    const store = createPostgresContinuationLeaseStore(database.db, { now: () => 1_500 });
    await assert.rejects(store.resolve({ ownerKey: corrupted.ownerKey, publicModelGroup: corrupted.publicModelGroup, keys: [key] }), (error: unknown) => error instanceof TypeError && !error.message.includes('opaque-token'));
  });
}
