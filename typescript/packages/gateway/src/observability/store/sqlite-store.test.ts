import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { PUBLIC_ERROR_CODES, PUBLIC_ERRORS } from '@tokedex/engine';
import { isGatewayOutcomeStatusCode } from '@tokedex/ports';
import type { StoredCall } from './records.js';
import { ObservabilityStoreSchemaError, openObservabilityStore, type ObservabilityStore } from './sqlite-store.js';

let dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'aa-obs-store-'));
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

function call(overrides: Partial<StoredCall> = {}): StoredCall {
  return {
    requestId: 'req_1',
    trajectoryId: 'traj_1',
    otelTraceId: null,
    title: 'fast',
    endpoint: 'chat_completions',
    agentName: 'fast',
    projectId: null,
    projectName: null,
    provider: 'openai',
    model: 'gpt-4o-mini',
    status: 'ok',
    keyHash: 'key_abc',
    keyLabel: 'virtual abc',
    startedAt: '2026-07-01T00:00:00.000Z',
    endedAt: '2026-07-01T00:00:01.000Z',
    durationMs: 1000,
    finishReason: 'stop',
    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, cachedInputTokens: 20, cacheCreationInputTokens: 10, reasoningOutputTokens: 5, costUsd: 0.001 },
    requestShape: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false, toolCount: 0 },
    toolCalls: 0,
    toolCallNames: [],
    tags: ['prod'],
    error: null,
    captureText: false,
    requestJson: null,
    responseJson: null,
    events: [{ at: '2026-07-01T00:00:00.500Z', stage: 'completion', provider: 'openai', model: 'gpt-4o-mini', dataJson: null }],
    ...overrides,
  };
}

describe('embedded sqlite store: migrations', () => {

  it('opens a fresh file at the latest schema version and reopens idempotently', async () => {
    const path = join(dir, 'migrate.sqlite');
    const store = await openObservabilityStore({ path });
    const version = (store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    assert.equal(version, 14);
    // The core relations exist.
    const names = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
    for (const t of ['traces', 'spans', 'trace_events']) assert.ok(names.includes(t), `missing table ${t}`);
    // Migration 2 landed the bounded-error columns and dropped the old error_json.
    const spanCols = (store.db.prepare('PRAGMA table_info(spans)').all() as Array<{ name: string }>).map((r) => r.name);
    for (const c of ['error_http_status', 'error_code', 'error_retryable', 'error_message', 'error_type']) assert.ok(spanCols.includes(c), `missing column ${c}`);
    assert.equal(spanCols.includes('error_json'), false, 'legacy error_json dropped by migration 2');
    // Migration 3 added project identity to BOTH tables.
    for (const c of ['project_id', 'project_name']) assert.ok(spanCols.includes(c), `missing span column ${c}`);
    const traceCols = (store.db.prepare('PRAGMA table_info(traces)').all() as Array<{ name: string }>).map((r) => r.name);
    for (const c of ['project_id', 'project_name']) assert.ok(traceCols.includes(c), `missing trace column ${c}`);
    // Migration 4 added the emitted tool-call names column.
    assert.ok(spanCols.includes('tool_call_names_json'), 'missing span column tool_call_names_json');
    store.close();

    // Reopen: no migration re-runs or probe rows remain.
    // Existing data remains intact.
    const reopened = await openObservabilityStore({ path });
    assert.equal((reopened.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 14);
    assert.equal((reopened.db.prepare('SELECT COUNT(*) AS n FROM spans').get() as { n: number }).n, 0);
    reopened.close();
  });



  it('rejects a providerless outcome carrying cached usage, cost, or tool metadata', async () => {
    const store = await openObservabilityStore({ path: ':memory:' });
    try {
      assert.throws(() => store.db.prepare(`INSERT INTO spans (
        id, trace_id, kind, provider, model, endpoint, status, started_at,
        cached_input_tokens, cost_usd, tool_calls, tool_call_names_json, capture_text
      ) VALUES (?, ?, 'gateway_request_outcome', NULL, NULL, ?, 'error', ?, 7, 1.25, 0, NULL, 0)`).run(
        'forged-outcome', 'forged-trace', 'direct', '2026-01-01T00:00:00.000Z'
      ));
      assert.throws(() => store.db.prepare(`INSERT INTO spans (
        id, trace_id, kind, provider, model, endpoint, status, started_at,
        tool_calls, tool_call_names_json, capture_text, error_http_status, error_code, error_type
      ) VALUES (?, ?, 'gateway_request_outcome', NULL, NULL, ?, 'error', ?, 0, '["forged"]', 0, 404, 'not_found', 'compiled_gateway')`).run(
        'forged-tool-outcome', 'forged-tool-trace', 'direct', '2026-01-01T00:00:00.000Z'
      ));
      assert.throws(() => store.db.prepare(`INSERT INTO spans (
        id, trace_id, kind, provider, model, endpoint, status, started_at,
        tool_calls, capture_text, error_http_status, error_code, error_type
      ) VALUES (?, ?, 'gateway_request_outcome', NULL, NULL, ?, 'error', ?, 0, 0, 401, 'not_found', 'compiled_gateway')`).run(
        'forged-code-outcome', 'forged-code-trace', 'direct', '2026-01-01T00:00:00.000Z'
      ));
      assert.throws(() => store.db.prepare(`INSERT INTO spans (
        id, trace_id, kind, provider, model, endpoint, status, started_at,
        tool_calls, capture_text, error_http_status, error_code, error_type
      ) VALUES (?, ?, 'gateway_request_outcome', NULL, NULL, ?, 'error', ?, 0, 0, NULL, NULL, 'compiled_gateway')`).run(
        'forged-null-code-outcome', 'forged-null-code-trace', 'direct', '2026-01-01T00:00:00.000Z'
      ));
      assert.throws(() => store.db.prepare(`INSERT INTO spans (
        id, trace_id, kind, provider, model, endpoint, status, started_at,
        tool_calls, capture_text, error_http_status, error_code, error_type
      ) VALUES (?, ?, 'gateway_request_outcome', NULL, NULL, ?, 'error', ?, 0, 0, 404, ?, 'compiled_gateway')`).run(
        'forged-nul-code-outcome', 'forged-nul-code-trace', 'direct', '2026-01-01T00:00:00.000Z', 'not_found\0forged'
      ));
      assert.throws(() => store.db.prepare(`INSERT INTO spans (
        id, trace_id, kind, provider, model, endpoint, status, started_at,
        tool_calls, capture_text, error_http_status, error_code, error_type
      ) VALUES (?, ?, 'gateway_request_outcome', NULL, NULL, ?, 'error', ?, 0, 0, 404, ?, 'compiled_gateway')`).run(
        'forged-blob-code-outcome', 'forged-blob-code-trace', 'direct', '2026-01-01T00:00:00.000Z', new Uint8Array([110, 111, 116, 95, 102, 111, 117, 110, 100])
      ));
      assert.throws(() => store.db.prepare(`INSERT INTO spans (
        id, trace_id, kind, provider, model, endpoint, status, started_at,
        tool_calls, capture_text, error_http_status, error_code, error_type
      ) VALUES (?, ?, 'gateway_request_outcome', NULL, NULL, ?, 'error', ?, 0, 0, ?, 'not_found', 'compiled_gateway')`).run(
        'forged-blob-status-outcome', 'forged-blob-status-trace', 'direct', '2026-01-01T00:00:00.000Z', new Uint8Array([52, 48, 52])
      ));
      assert.throws(() => store.recordBatch([call({
        kind: 'gateway_request_outcome', provider: null, model: null, status: 'error',
        usage: { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: 7, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: null },
        requestShape: null, toolCalls: 0, toolCallNames: [], finishReason: null, captureText: false,
        requestJson: null, responseJson: null, events: [], error: { httpStatus: 404, code: 'not_found', type: 'compiled_gateway', retryable: false, message: null },
      })]));
      assert.throws(() => store.recordBatch([call({
        kind: 'gateway_request_outcome', provider: null, model: null, status: 'error',
        usage: { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: null },
        requestShape: null, toolCalls: 0, toolCallNames: [], finishReason: null, captureText: false,
        requestJson: null, responseJson: null, events: [], error: { httpStatus: 401, code: 'not_found', type: 'compiled_gateway', retryable: false, message: null },
      })]));
    } finally {
      store.close();
    }
  });

  it('applies migrations 4 and 5 to a v3 store, preserving old span values', async () => {
    const path = join(dir, 'migrate-v3-v4.sqlite');
    // Hand-build a v3 store (v1+v2+v3 schema, stamped user_version=3) with one row,
    // so opening it exercises the v3→v4 upgrade on a populated file.
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(path);
    raw.exec('PRAGMA journal_mode = WAL');
    raw.exec(`CREATE TABLE traces (id TEXT PRIMARY KEY, otel_trace_id TEXT, title TEXT NOT NULL, status TEXT NOT NULL, agent_name TEXT, endpoint TEXT, key_hash TEXT, key_label TEXT, started_at TEXT NOT NULL, ended_at TEXT, tags_json TEXT NOT NULL DEFAULT '[]', capture_text INTEGER NOT NULL DEFAULT 0, project_id TEXT, project_name TEXT)`);
    raw.exec(`CREATE TABLE spans (id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, agent_name TEXT, endpoint TEXT NOT NULL, status TEXT NOT NULL, key_hash TEXT, key_label TEXT, started_at TEXT NOT NULL, ended_at TEXT, duration_ms INTEGER, finish_reason TEXT, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, cached_input_tokens INTEGER NOT NULL DEFAULT 0, cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0, reasoning_output_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0, request_shape_json TEXT, tags_json TEXT NOT NULL DEFAULT '[]', error_message TEXT, error_type TEXT, capture_text INTEGER NOT NULL DEFAULT 0, request_json TEXT, response_json TEXT, error_http_status INTEGER, error_code TEXT, error_retryable INTEGER, project_id TEXT, project_name TEXT)`);
    raw.exec(`CREATE TABLE trace_events (id INTEGER PRIMARY KEY AUTOINCREMENT, span_id TEXT NOT NULL, trace_id TEXT NOT NULL, at TEXT NOT NULL, stage TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, data_json TEXT)`);
    raw.exec(`INSERT INTO traces (id, title, status, started_at) VALUES ('t_old', 'legacy', 'ok', '2026-01-01T00:00:00.000Z')`);
    raw.exec(`INSERT INTO spans (id, trace_id, provider, model, endpoint, status, started_at, tool_calls) VALUES ('s_old', 't_old', 'openai', 'gpt-4o', 'chat_completions', 'ok', '2026-01-01T00:00:00.000Z', 2)`);
    raw.exec('PRAGMA user_version = 3');
    raw.close();

    const store = await openObservabilityStore({ path });
    assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 14);
    // The pre-existing span survives; the new names column is NULL (the read API
    // maps that to an absent `toolCallNames`, so the UI falls back to counts-only).
    const span = store.db.prepare('SELECT kind, provider, model, tool_calls, tool_call_names_json FROM spans WHERE id = ?').get('s_old') as Record<string, unknown>;
    assert.equal(span['kind'], 'provider_call', 'v5 rows keep their real provider-call discriminant');
    assert.equal(span['provider'], 'openai');
    assert.equal(span['model'], 'gpt-4o');
    assert.equal(span['tool_calls'], 2);
    assert.equal(span['tool_call_names_json'], null);
    store.close();
  });

  it('upgrades a populated v5 store to the current schema without losing calls, events, or indexes', async () => {
    const path = join(dir, 'migrate-v5-v7.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(path);
    raw.exec(`CREATE TABLE traces (id TEXT PRIMARY KEY, otel_trace_id TEXT, title TEXT NOT NULL, status TEXT NOT NULL, agent_name TEXT, project_id TEXT, project_name TEXT, endpoint TEXT, key_hash TEXT, key_label TEXT, started_at TEXT NOT NULL, ended_at TEXT, tags_json TEXT NOT NULL DEFAULT '[]', capture_text INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE spans (id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, agent_name TEXT, project_id TEXT, project_name TEXT, endpoint TEXT NOT NULL, status TEXT NOT NULL, key_hash TEXT, key_label TEXT, started_at TEXT NOT NULL, ended_at TEXT, duration_ms INTEGER, finish_reason TEXT, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER, cached_input_tokens INTEGER, cache_creation_input_tokens INTEGER, reasoning_output_tokens INTEGER, cost_usd REAL, tool_calls INTEGER NOT NULL DEFAULT 0, tool_call_names_json TEXT, request_shape_json TEXT, tags_json TEXT NOT NULL DEFAULT '[]', error_message TEXT, error_type TEXT, error_http_status INTEGER, error_code TEXT, error_retryable INTEGER, capture_text INTEGER NOT NULL DEFAULT 0, request_json TEXT, response_json TEXT);
      CREATE TABLE trace_events (id INTEGER PRIMARY KEY AUTOINCREMENT, span_id TEXT NOT NULL, trace_id TEXT NOT NULL, at TEXT NOT NULL, stage TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, data_json TEXT);
      CREATE INDEX spans_trace_id ON spans (trace_id); CREATE INDEX spans_provider ON spans (provider); CREATE INDEX spans_model ON spans (model);`);
    raw.exec(`INSERT INTO traces (id, title, status, started_at) VALUES ('t_v5', 'legacy', 'ok', '2026-01-01T00:00:00.000Z');
      INSERT INTO spans (id, trace_id, provider, model, endpoint, status, started_at) VALUES ('s_v5', 't_v5', 'openai', 'gpt-4o', 'chat_completions', 'ok', '2026-01-01T00:00:00.000Z');
      INSERT INTO trace_events (span_id, trace_id, at, stage, provider, model) VALUES ('s_v5', 't_v5', '2026-01-01T00:00:00.000Z', 'pre-submit', 'openai', 'gpt-4o');
      PRAGMA user_version = 5;`);
    raw.close();
    const store = await openObservabilityStore({ path });
    try {
      const span = store.db.prepare('SELECT kind, provider, model FROM spans WHERE id = ?').get('s_v5') as Record<string, unknown>;
      assert.deepEqual({ ...span }, { kind: 'provider_call', provider: 'openai', model: 'gpt-4o' });
      assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM trace_events WHERE span_id = ?').get('s_v5') as { n: number }).n, 1);
      const indexes = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'spans'").all() as Array<{ name: string }>).map((row) => row.name);
      for (const index of ['spans_trace_id', 'spans_provider', 'spans_model']) assert.ok(indexes.includes(index));
    } finally { store.close(); }
    const reopened = await openObservabilityStore({ path });
    assert.equal((reopened.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 14);
    assert.equal((reopened.db.prepare('SELECT COUNT(*) AS n FROM spans').get() as { n: number }).n, 1);
    reopened.close();
  });

  it('rolls back a failed v5→v6 migration without changing the original rows or schema', async () => {
    const path = join(dir, 'migrate-v5-v6-rollback.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(path);
    // This deliberately malformed v5 schema omits response_json. Migration 6
    // reaches its copy step only after renaming the table, making it a useful
    // transactional rollback proof rather than a preflight-only failure.
    raw.exec(`CREATE TABLE spans (
      id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
      agent_name TEXT, project_id TEXT, project_name TEXT, endpoint TEXT NOT NULL, status TEXT NOT NULL,
      key_hash TEXT, key_label TEXT, started_at TEXT NOT NULL, ended_at TEXT, duration_ms INTEGER,
      finish_reason TEXT, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
      cached_input_tokens INTEGER, cache_creation_input_tokens INTEGER, reasoning_output_tokens INTEGER,
      cost_usd REAL, tool_calls INTEGER NOT NULL DEFAULT 0, tool_call_names_json TEXT,
      request_shape_json TEXT, tags_json TEXT NOT NULL DEFAULT '[]', error_message TEXT, error_type TEXT,
      error_http_status INTEGER, error_code TEXT, error_retryable INTEGER, capture_text INTEGER NOT NULL DEFAULT 0,
      request_json TEXT
    );
    INSERT INTO spans (id, trace_id, provider, model, endpoint, status, started_at)
      VALUES ('s_v5_bad', 't_v5_bad', 'openai', 'gpt-4o', 'chat_completions', 'ok', '2026-01-01T00:00:00.000Z');
    PRAGMA user_version = 5;`);
    raw.close();

    await assert.rejects(openObservabilityStore({ path }), ObservabilityStoreSchemaError);

    const inspected = new DatabaseSync(path);
    try {
      assert.equal((inspected.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 5);
      const columns = (inspected.prepare('PRAGMA table_info(spans)').all() as Array<{ name: string }>).map((column) => column.name);
      assert.equal(columns.includes('kind'), false, 'renamed/recreated schema was rolled back');
      assert.equal((inspected.prepare('SELECT COUNT(*) AS n FROM spans WHERE id = ?').get('s_v5_bad') as { n: number }).n, 1);
    } finally {
      inspected.close();
    }
  });

  it('applies migration 3 to a v2 store, preserving existing rows (nullable project cols)', async () => {
    const path = join(dir, 'migrate-v2-v3.sqlite');
    // Hand-build a v2 store: create the v1+v2 schema and stamp user_version=2, so
    // opening it exercises the v2→v3 upgrade path on a populated file.
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(path);
    raw.exec('PRAGMA journal_mode = WAL');
    raw.exec(`CREATE TABLE traces (id TEXT PRIMARY KEY, otel_trace_id TEXT, title TEXT NOT NULL, status TEXT NOT NULL, agent_name TEXT, endpoint TEXT, key_hash TEXT, key_label TEXT, started_at TEXT NOT NULL, ended_at TEXT, tags_json TEXT NOT NULL DEFAULT '[]', capture_text INTEGER NOT NULL DEFAULT 0)`);
    raw.exec(`CREATE TABLE spans (id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, agent_name TEXT, endpoint TEXT NOT NULL, status TEXT NOT NULL, key_hash TEXT, key_label TEXT, started_at TEXT NOT NULL, ended_at TEXT, duration_ms INTEGER, finish_reason TEXT, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, cached_input_tokens INTEGER NOT NULL DEFAULT 0, cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0, reasoning_output_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0, request_shape_json TEXT, tags_json TEXT NOT NULL DEFAULT '[]', error_message TEXT, error_type TEXT, capture_text INTEGER NOT NULL DEFAULT 0, request_json TEXT, response_json TEXT, error_http_status INTEGER, error_code TEXT, error_retryable INTEGER)`);
    raw.exec(`CREATE TABLE trace_events (id INTEGER PRIMARY KEY AUTOINCREMENT, span_id TEXT NOT NULL, trace_id TEXT NOT NULL, at TEXT NOT NULL, stage TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, data_json TEXT)`);
    raw.exec(`INSERT INTO traces (id, title, status, started_at) VALUES ('t_old', 'legacy', 'ok', '2026-01-01T00:00:00.000Z')`);
    raw.exec(`INSERT INTO spans (id, trace_id, provider, model, endpoint, status, started_at) VALUES ('s_old', 't_old', 'openai', 'gpt-4o', 'chat_completions', 'ok', '2026-01-01T00:00:00.000Z')`);
    raw.exec('PRAGMA user_version = 2');
    raw.close();

    const store = await openObservabilityStore({ path });
    // The runner always migrates to the latest version; opening a v2 file now
    // applies v3 (project cols), v4 (tool-call names), and v5 (nullable usage).
    assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 14);
    // The pre-existing rows survive; the new project columns default to NULL.
    const trace = store.db.prepare('SELECT project_id, project_name FROM traces WHERE id = ?').get('t_old') as Record<string, unknown>;
    assert.equal(trace['project_id'], null);
    assert.equal(trace['project_name'], null);
    const span = store.db.prepare('SELECT project_id, project_name FROM spans WHERE id = ?').get('s_old') as Record<string, unknown>;
    assert.equal(span['project_id'], null);
    assert.equal(span['project_name'], null);
    store.close();
  });


});

describe('embedded sqlite store: CRUD + aggregation', () => {
  let store: ObservabilityStore;
  before(async () => {
    store = await openObservabilityStore({ path: ':memory:' });
  });
  after(() => store.close());


  it('folds multiple calls of one trajectory into a single trace: min start, error wins', () => {
    const s2 = call({
      requestId: 'req_2',
      trajectoryId: 'traj_multi',
      startedAt: '2026-07-01T00:00:05.000Z',
      endedAt: '2026-07-01T00:00:06.000Z',
      status: 'ok',
    });
    const s1 = call({
      requestId: 'req_3',
      trajectoryId: 'traj_multi',
      startedAt: '2026-07-01T00:00:00.000Z',
      endedAt: '2026-07-01T00:00:02.000Z',
      status: 'error',
      error: { httpStatus: 500, code: 'server_error', type: 'ProviderError', retryable: true, message: 'boom' },
    });
    // Insert the LATER call first to prove min()/max() ordering is content-based.
    store.recordBatch([s2, s1]);
    const trace = store.db.prepare('SELECT * FROM traces WHERE id = ?').get('traj_multi') as Record<string, unknown>;
    assert.equal(trace['started_at'], '2026-07-01T00:00:00.000Z', 'earliest start wins');
    assert.equal(trace['ended_at'], '2026-07-01T00:00:06.000Z', 'latest end wins');
    assert.equal(trace['status'], 'error', 'any error marks the trace errored');
    const spans = (store.db.prepare('SELECT COUNT(*) AS n FROM spans WHERE trace_id = ?').get('traj_multi') as { n: number }).n;
    assert.equal(spans, 2);
  });
});


const NO_USAGE = { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: null };

function limitRefusal(requestId: string, overrides: Partial<StoredCall> = {}): StoredCall {
  return call({
    requestId, trajectoryId: requestId, kind: 'gateway_request_outcome', provider: null, model: null, status: 'error',
    finishReason: null, usage: NO_USAGE, requestShape: null, toolCalls: 0, toolCallNames: [], events: [],
    error: { httpStatus: 402, code: 'budget_exceeded', type: 'compiled_gateway', retryable: false, message: null },
    ...overrides,
  });
}

const KEY_ID = '01J9ZX0000000000000000AAAA';
const ATTRIBUTION = { keyId: KEY_ID, userId: 'usr_01J9ZX0000000000000000EEE1', workspaceId: 'ws_01J9ZX0000000000000000EEE1', principalKind: 'personal' } as const;

function attributionColumns(store: ObservabilityStore, id: string): Record<string, unknown> {
  return { ...(store.db.prepare('SELECT key_id, user_id, workspace_id, principal_kind FROM spans WHERE id = ?').get(id) as Record<string, unknown>) };
}

describe('embedded sqlite store: usage attribution (v8)', () => {
  it('upgrades a populated v7 store: rows stay unattributed, and limit refusals and attribution are admitted', async () => {
    const path = join(dir, 'migrate-v7-v8.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(path);
    // Exact v7 span shape, built directly rather than from a newer definition,
    // in a file with the incremental auto-vacuum every opened store has.
    raw.exec('PRAGMA auto_vacuum = INCREMENTAL');
    raw.exec(`CREATE TABLE traces (id TEXT PRIMARY KEY, otel_trace_id TEXT, title TEXT NOT NULL, status TEXT NOT NULL, agent_name TEXT, project_id TEXT, project_name TEXT, endpoint TEXT, key_hash TEXT, key_label TEXT, started_at TEXT NOT NULL, ended_at TEXT, tags_json TEXT NOT NULL DEFAULT '[]', capture_text INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX traces_started_at_id ON traces (started_at DESC, id DESC);
      CREATE TABLE spans(id TEXT PRIMARY KEY,trace_id TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'provider_call',provider TEXT,model TEXT,agent_name TEXT,project_id TEXT,project_name TEXT,endpoint TEXT NOT NULL,status TEXT NOT NULL,key_hash TEXT,key_label TEXT,started_at TEXT NOT NULL,ended_at TEXT,duration_ms INTEGER,finish_reason TEXT,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER,cached_input_tokens INTEGER,cache_creation_input_tokens INTEGER,reasoning_output_tokens INTEGER,cost_usd REAL,tool_calls INTEGER NOT NULL DEFAULT 0,tool_call_names_json TEXT,request_shape_json TEXT,tags_json TEXT NOT NULL DEFAULT '[]',error_message TEXT,error_type TEXT,error_http_status INTEGER,error_code TEXT,error_retryable INTEGER,capture_text INTEGER NOT NULL DEFAULT 0,request_json TEXT,response_json TEXT,CHECK((kind='provider_call' AND provider IS NOT NULL AND model IS NOT NULL)OR(kind='gateway_request_outcome' AND status='error' AND COALESCE(provider,model,finish_reason,input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_creation_input_tokens,reasoning_output_tokens,cost_usd,tool_call_names_json,request_shape_json,error_message,request_json,response_json)IS NULL AND tool_calls=0 AND capture_text=0 AND error_type='compiled_gateway' AND typeof(error_code)='text' AND typeof(error_http_status)='integer' AND COALESCE(error_code||':'||error_http_status,'')IN('invalid_request:400','authentication_failed:401','permission_denied:403','not_found:404','payload_too_large:413','unsupported:422','rate_limited:429','internal_error:500','provider_configuration_error:502','invalid_upstream_response:502','unavailable:503','timeout:504'))));
      CREATE INDEX spans_trace_id ON spans (trace_id);
      CREATE INDEX spans_provider ON spans (provider);
      CREATE INDEX spans_model ON spans (model);
      CREATE TABLE trace_events (id INTEGER PRIMARY KEY AUTOINCREMENT, span_id TEXT NOT NULL, trace_id TEXT NOT NULL, at TEXT NOT NULL, stage TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, data_json TEXT);
      CREATE INDEX trace_events_span_id ON trace_events (span_id);
      CREATE INDEX trace_events_trace_id ON trace_events (trace_id);
      INSERT INTO traces (id, title, status, key_hash, started_at) VALUES ('healthy-before-v8', 'healthy', 'ok', 'kh', '2026-01-01T00:00:00.000Z'), ('outcome-before-v8', 'outcome', 'error', NULL, '2026-01-01T00:00:00.000Z');
      INSERT INTO spans (id, trace_id, provider, model, endpoint, status, key_hash, key_label, started_at, input_tokens, total_tokens, cost_usd, tags_json) VALUES ('healthy-before-v8', 'healthy-before-v8', 'openai', 'gpt-4o-mini', '/v1/responses', 'ok', 'kh', 'legacy label', '2026-01-01T00:00:00.000Z', 7, 9, 0.5, '["prod"]');
      INSERT INTO spans (id, trace_id, kind, endpoint, status, started_at, tool_calls, capture_text, error_http_status, error_code, error_type) VALUES ('outcome-before-v8', 'outcome-before-v8', 'gateway_request_outcome', '/v1/responses', 'error', '2026-01-01T00:00:00.000Z', 0, 0, 429, 'rate_limited', 'compiled_gateway');
      INSERT INTO trace_events (span_id, trace_id, at, stage, provider, model) VALUES ('healthy-before-v8', 'healthy-before-v8', '2026-01-01T00:00:00.000Z', 'completion', 'openai', 'gpt-4o-mini');
      INSERT INTO traces (id, title, status, started_at) VALUES ('bulk-before-v8', 'bulk', 'ok', '2026-01-01T00:00:00.000Z');
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500)
        INSERT INTO spans (id, trace_id, provider, model, endpoint, status, started_at, request_json)
        SELECT printf('bulk-%04d', i), 'bulk-before-v8', 'openai', 'gpt-4o-mini', '/v1/responses', 'ok', '2026-01-01T00:00:00.000Z', hex(zeroblob(200)) FROM n;
      PRAGMA user_version = 7;`);
    const before = raw.prepare('SELECT * FROM spans ORDER BY id').all().map((row) => ({ ...row }));
    assert.throws(
      () => raw.prepare(`INSERT INTO spans (id, trace_id, kind, endpoint, status, started_at, tool_calls, capture_text, error_http_status, error_code, error_type)
        VALUES ('budget-before-v8', 'budget-before-v8', 'gateway_request_outcome', '/v1/responses', 'error', '2026-01-01T00:00:00.000Z', 0, 0, 402, 'budget_exceeded', 'compiled_gateway')`).run(),
      /CHECK constraint/,
    );
    raw.close();

    const upgraded = await openObservabilityStore({ path });
    try {
      assert.equal((upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 14);
      const after = upgraded.db.prepare('SELECT * FROM spans ORDER BY id').all().map((row) => ({ ...row }));
      assert.deepEqual(after, before.map((row) => ({ ...row, key_id: null, user_id: null, workspace_id: null, principal_kind: null, error_cause_class: null, error_check: null, error_fingerprint: null, requested_model: null })), 'every v7 column is copied verbatim; attribution, cause and requested model are null');
      assert.equal((upgraded.db.prepare('SELECT COUNT(*) AS n FROM trace_events').get() as { n: number }).n, 1);
      const indexes = (upgraded.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'spans' AND sql IS NOT NULL ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
      assert.deepEqual(indexes, ['spans_key_id_started_at', 'spans_model', 'spans_provider', 'spans_requested_model', 'spans_started_at_id', 'spans_trace_id', 'spans_user_id_started_at', 'spans_workspace_id_started_at']);
      assert.equal(upgraded.db.prepare("SELECT name FROM sqlite_master WHERE name = 'spans_v7'").get(), undefined, 'the v7 table is gone');
      assert.equal((upgraded.db.prepare('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count, 0, 'the pages of the v7 table are returned, so the store size is not inflated');

      upgraded.recordBatch([
        call({ requestId: 'attributed-after-v8', trajectoryId: 'attributed-after-v8', ...ATTRIBUTION }),
        limitRefusal('budget-after-v8', ATTRIBUTION),
        limitRefusal('price-after-v8', { error: { httpStatus: 403, code: 'price_unavailable', type: 'compiled_gateway', retryable: false, message: null } }),
      ]);
      assert.deepEqual(attributionColumns(upgraded, 'attributed-after-v8'), { key_id: KEY_ID, user_id: ATTRIBUTION.userId, workspace_id: ATTRIBUTION.workspaceId, principal_kind: 'personal' });
      assert.deepEqual(attributionColumns(upgraded, 'budget-after-v8'), { key_id: KEY_ID, user_id: ATTRIBUTION.userId, workspace_id: ATTRIBUTION.workspaceId, principal_kind: 'personal' });
      assert.deepEqual(attributionColumns(upgraded, 'price-after-v8'), { key_id: null, user_id: null, workspace_id: null, principal_kind: null });
    } finally {
      upgraded.close();
    }
  });

  it('writes a call without attribution exactly as before: all four columns null', async () => {
    const store = await openObservabilityStore({ path: ':memory:' });
    try {
      store.recordBatch([call({ requestId: 'plain', trajectoryId: 'plain' }), call({ requestId: 'explicit-null', trajectoryId: 'plain', keyId: null, userId: null, workspaceId: null, principalKind: null })]);
      for (const id of ['plain', 'explicit-null']) {
        assert.deepEqual(attributionColumns(store, id), { key_id: null, user_id: null, workspace_id: null, principal_kind: null });
      }
      // An unowned key is attributed with no user or workspace.
      store.recordBatch([call({ requestId: 'unowned', trajectoryId: 'unowned', keyId: KEY_ID, principalKind: 'none' })]);
      assert.deepEqual(attributionColumns(store, 'unowned'), { key_id: KEY_ID, user_id: null, workspace_id: null, principal_kind: 'none' });
    } finally {
      store.close();
    }
  });

});

describe('embedded sqlite store: public error registry outcomes (v11)', () => {
  it('upgrades a populated v7 store keeping every recorded code, and writes only registry codes', async () => {
    const path = join(dir, 'migrate-v7-v11.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(path);
    raw.exec('PRAGMA auto_vacuum = INCREMENTAL');
    raw.exec(`CREATE TABLE traces (id TEXT PRIMARY KEY, otel_trace_id TEXT, title TEXT NOT NULL, status TEXT NOT NULL, agent_name TEXT, project_id TEXT, project_name TEXT, endpoint TEXT, key_hash TEXT, key_label TEXT, started_at TEXT NOT NULL, ended_at TEXT, tags_json TEXT NOT NULL DEFAULT '[]', capture_text INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX traces_started_at_id ON traces (started_at DESC, id DESC);
      CREATE TABLE spans(id TEXT PRIMARY KEY,trace_id TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'provider_call',provider TEXT,model TEXT,agent_name TEXT,project_id TEXT,project_name TEXT,endpoint TEXT NOT NULL,status TEXT NOT NULL,key_hash TEXT,key_label TEXT,started_at TEXT NOT NULL,ended_at TEXT,duration_ms INTEGER,finish_reason TEXT,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER,cached_input_tokens INTEGER,cache_creation_input_tokens INTEGER,reasoning_output_tokens INTEGER,cost_usd REAL,tool_calls INTEGER NOT NULL DEFAULT 0,tool_call_names_json TEXT,request_shape_json TEXT,tags_json TEXT NOT NULL DEFAULT '[]',error_message TEXT,error_type TEXT,error_http_status INTEGER,error_code TEXT,error_retryable INTEGER,capture_text INTEGER NOT NULL DEFAULT 0,request_json TEXT,response_json TEXT,CHECK((kind='provider_call' AND provider IS NOT NULL AND model IS NOT NULL)OR(kind='gateway_request_outcome' AND status='error' AND COALESCE(provider,model,finish_reason,input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_creation_input_tokens,reasoning_output_tokens,cost_usd,tool_call_names_json,request_shape_json,error_message,request_json,response_json)IS NULL AND tool_calls=0 AND capture_text=0 AND error_type='compiled_gateway' AND typeof(error_code)='text' AND typeof(error_http_status)='integer' AND COALESCE(error_code||':'||error_http_status,'')IN('invalid_request:400','authentication_failed:401','permission_denied:403','not_found:404','payload_too_large:413','unsupported:422','rate_limited:429','internal_error:500','provider_configuration_error:502','invalid_upstream_response:502','unavailable:503','timeout:504'))));
      CREATE INDEX spans_trace_id ON spans (trace_id);
      CREATE INDEX spans_provider ON spans (provider);
      CREATE INDEX spans_model ON spans (model);
      CREATE TABLE trace_events (id INTEGER PRIMARY KEY AUTOINCREMENT, span_id TEXT NOT NULL, trace_id TEXT NOT NULL, at TEXT NOT NULL, stage TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, data_json TEXT);
      CREATE INDEX trace_events_span_id ON trace_events (span_id);
      CREATE INDEX trace_events_trace_id ON trace_events (trace_id);
      INSERT INTO traces (id, title, status, started_at) VALUES ('legacy', 'legacy', 'error', '2026-01-01T00:00:00.000Z');
      PRAGMA user_version = 7;`);
    // Codes a gateway recorded before the registry, which no writer sends now.
    const insert = raw.prepare(`INSERT INTO spans (id, trace_id, kind, endpoint, status, started_at, tool_calls, capture_text, error_http_status, error_code, error_type)
      VALUES (?, 'legacy', 'gateway_request_outcome', '/v1/responses', 'error', '2026-01-01T00:00:00.000Z', 0, 0, ?, ?, 'compiled_gateway')`);
    for (const [id, status, code] of [['auth', 401, 'authentication_failed'], ['large', 413, 'payload_too_large'], ['down', 503, 'unavailable'], ['slow', 504, 'timeout'], ['missing', 404, 'not_found']] as const) {
      insert.run(id, status, code);
    }
    const before = raw.prepare('SELECT * FROM spans ORDER BY id').all().map((row) => ({ ...row }));
    raw.close();

    const upgraded = await openObservabilityStore({ path });
    try {
      assert.equal((upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 14);
      assert.deepEqual(
        upgraded.db.prepare('SELECT * FROM spans ORDER BY id').all().map((row) => ({ ...row })),
        before.map((row) => ({ ...row, key_id: null, user_id: null, workspace_id: null, principal_kind: null, error_cause_class: null, error_check: null, error_fingerprint: null, requested_model: null })),
        'every row keeps its recorded code',
      );
      assert.equal(upgraded.db.prepare("SELECT name FROM sqlite_master WHERE name = 'spans_v10'").get(), undefined, 'the v10 table is gone');
      const direct = upgraded.db.prepare(`INSERT INTO spans (id, trace_id, kind, endpoint, status, started_at, tool_calls, capture_text, error_http_status, error_code, error_type)
        VALUES (?, 'legacy', 'gateway_request_outcome', '/v1/responses', 'error', '2026-01-01T00:00:00.000Z', 0, 0, ?, ?, 'compiled_gateway')`);
      // Every pair a writer may send is admitted, so a registry code added without a migration fails here.
      for (const code of PUBLIC_ERROR_CODES) {
        if (isGatewayOutcomeStatusCode(PUBLIC_ERRORS[code].status, code)) direct.run(`${code}-after`, PUBLIC_ERRORS[code].status, code);
      }
      direct.run('auth-after', 401, 'authentication_failed');
      for (const [code, status] of [['model_not_found', 400], ['provider_timeout', 503], ['limits_unavailable', 500], ['router_unavailable', 500]] as const) {
        assert.throws(() => direct.run(`${code}-${status}`, status, code), /CHECK constraint/, `${code}:${status}`);
      }

      const outcome = (requestId: string, httpStatus: number, code: string) =>
        limitRefusal(requestId, { error: { httpStatus, code, type: 'compiled_gateway', retryable: false, message: null } });
      assert.throws(() => upgraded.recordBatch([outcome('legacy-write', 401, 'authentication_failed')]), /current public error code/);
      assert.throws(() => upgraded.recordBatch([outcome('wrong-status-write', 503, 'provider_timeout')]), /current public error code/);
      upgraded.recordBatch([outcome('registry-write', 401, 'invalid_api_key'), outcome('limits-write', 503, 'limits_unavailable')]);
      assert.deepEqual(
        (upgraded.db.prepare("SELECT id, error_code FROM spans WHERE id LIKE '%-write' ORDER BY id").all() as Array<Record<string, unknown>>).map((row) => ({ ...row })),
        [{ id: 'limits-write', error_code: 'limits_unavailable' }, { id: 'registry-write', error_code: 'invalid_api_key' }],
      );
    } finally {
      upgraded.close();
    }
  });
});

describe('embedded sqlite store: refused provider pins (v14)', () => {
  it('rebuilds a v13 store keeping its rows, and admits provider_not_served only at 422', async () => {
    const path = join(dir, 'migrate-v13-v14.sqlite');
    const store = await openObservabilityStore({ path });
    store.recordBatch([limitRefusal('router-down', { error: { httpStatus: 503, code: 'router_unavailable', type: 'compiled_gateway', retryable: false, message: null } })]);
    store.close();
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(path);
    // Stamped back to v13, the file runs the v14 rebuild over its rows again.
    raw.exec('PRAGMA user_version = 13');
    const before = raw.prepare('SELECT * FROM spans ORDER BY id').all().map((row) => ({ ...row }));
    raw.close();

    const upgraded = await openObservabilityStore({ path });
    try {
      assert.equal((upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 14);
      assert.deepEqual(upgraded.db.prepare('SELECT * FROM spans ORDER BY id').all().map((row) => ({ ...row })), before);
      assert.equal(upgraded.db.prepare("SELECT name FROM sqlite_master WHERE name = 'spans_v13'").get(), undefined, 'the v13 table is gone');
      const pinned = (requestId: string, httpStatus: number) =>
        limitRefusal(requestId, { error: { httpStatus, code: 'provider_not_served', type: 'compiled_gateway', retryable: false, message: null } });
      upgraded.recordBatch([pinned('pin-write', 422)]);
      assert.throws(() => upgraded.recordBatch([pinned('pin-wrong-status', 400)]), /current public error code/);
      assert.deepEqual(
        (upgraded.db.prepare("SELECT id, error_code, error_http_status FROM spans WHERE id LIKE 'pin-%'").all() as Array<Record<string, unknown>>).map((row) => ({ ...row })),
        [{ id: 'pin-write', error_code: 'provider_not_served', error_http_status: 422 }],
      );
    } finally {
      upgraded.close();
    }
  });
});

describe('embedded sqlite store: router outcomes (v13)', () => {
  it('rebuilds a v12 store keeping requested models, and admits router_unavailable only at 503', async () => {
    const path = join(dir, 'migrate-v12-v13.sqlite');
    const store = await openObservabilityStore({ path });
    store.recordBatch([limitRefusal('missing-model', { requestedModel: 'invented-model', error: { httpStatus: 404, code: 'model_not_found', type: 'compiled_gateway', retryable: false, message: null } })]);
    store.close();
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(path);
    // Stamped back to v12, the file runs the v13 rebuild over its rows again.
    raw.exec('PRAGMA user_version = 12');
    const before = raw.prepare('SELECT * FROM spans ORDER BY id').all().map((row) => ({ ...row }));
    raw.close();

    const upgraded = await openObservabilityStore({ path });
    try {
      assert.equal((upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 14);
      assert.deepEqual(upgraded.db.prepare('SELECT * FROM spans ORDER BY id').all().map((row) => ({ ...row })), before);
      assert.equal(upgraded.db.prepare("SELECT name FROM sqlite_master WHERE name = 'spans_v12'").get(), undefined, 'the v12 table is gone');
      assert.ok(upgraded.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'spans_requested_model'").get(), 'the requested model index is rebuilt');
      const router = (requestId: string, httpStatus: number) =>
        limitRefusal(requestId, { error: { httpStatus, code: 'router_unavailable', type: 'compiled_gateway', retryable: false, message: null } });
      upgraded.recordBatch([router('router-write', 503)]);
      assert.throws(() => upgraded.recordBatch([router('router-wrong-status', 500)]), /current public error code/);
      assert.throws(() => upgraded.db.prepare(`INSERT INTO spans (id, trace_id, kind, endpoint, status, started_at, tool_calls, capture_text, error_http_status, error_code, error_type)
        VALUES ('router-direct-500', 'router-write', 'gateway_request_outcome', '/v1/responses', 'error', '2026-01-01T00:00:00.000Z', 0, 0, 500, 'router_unavailable', 'compiled_gateway')`).run(), /CHECK constraint/);
      assert.deepEqual(
        (upgraded.db.prepare("SELECT id, error_code, error_http_status FROM spans WHERE id LIKE 'router-%'").all() as Array<Record<string, unknown>>).map((row) => ({ ...row })),
        [{ id: 'router-write', error_code: 'router_unavailable', error_http_status: 503 }],
      );
    } finally {
      upgraded.close();
    }
  });
});
