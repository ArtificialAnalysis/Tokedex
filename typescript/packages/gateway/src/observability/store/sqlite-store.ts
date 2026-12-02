// The embedded SQLite observability store (DASH1).
//
// STORAGE CHOICE: `node:sqlite` (the Node built-in `DatabaseSync`), per the
// DASH0 recommendation — zero native-dep distribution cost and cross-language
// symmetry with the Python (`sqlite3`) / Rust (`rusqlite`) gateways. The
// module needs no flag from Node 22.13, the gateway's floor (see package.json
// `engines`), and loads through `sqlite/load-database-sync.ts`, which
// suppresses only its load-time `ExperimentalWarning`.
//
// The store is INTERNAL: hand-written SQL against a private schema (WAL,
// owner-only file perms, a tiny versioned migration runner keyed on
// `PRAGMA user_version`). Its only external boundary is the versioned HTTP read
// API (DASH2), never the file. It is fed exclusively by the in-process drain
// (drain.ts), which applies the ingest allowlist (ingest.ts) before a row ever
// reaches disk.

import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { assertSpanCosts, assertStoredCallShape, spanRowFromCall, traceRowFromCall, type SpanCost } from '@tokedex/ports';
import { loadDatabaseSync } from '../../sqlite/load-database-sync.js';
import { enforceOwnerOnlyPerms, SQLITE_DIR_MODE } from '../../sqlite/owner-only-database.js';
import type { RetentionBounds, StoredCall, StoreStats } from './records.js';
import { SETTLE_TRACE_SQL } from './trace-fields-sql.js';

export function defaultObservabilityStorePath(): string {
  // Beside the config store (~/.tokedex/config.json), per DASH1.
  return join(homedir(), '.tokedex', 'observability.sqlite');
}

// A tiny forward-only migration runner. Each entry's `statements` run inside one
// transaction when the DB's `user_version` is below its `version`; `user_version`
// is then bumped. Never edit a shipped migration — append a new one.
interface Migration {
  readonly version: number;
  readonly statements: ReadonlyArray<string>;
}

/**
 * A stored schema cannot be safely ignored: a failed forward migration may
 * leave the old schema intact, but it cannot serve the new writer contract.
 * Gateways use this type to keep that condition fail-closed while still allowing
 * the implicit embedded store to fail open for ordinary filesystem failures.
 */
export class ObservabilityStoreSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObservabilityStoreSchemaError';
  }
}

// Keep the v6 table definition historical. v7 widens its closed error-pair
// list with a transactional rebuild, so existing v6 files migrate in place.
// Keep the definitions compact enough that the fresh schema does not consume
// an extra SQLite page.
const GATEWAY_OUTCOME_NULL_COLUMNS = 'provider,model,finish_reason,input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_creation_input_tokens,reasoning_output_tokens,cost_usd,tool_call_names_json,request_shape_json,error_message,request_json,response_json';
const GATEWAY_OUTCOME_STATUS_PAIRS_V6 = "'invalid_request:400','authentication_failed:401','permission_denied:403','not_found:404','payload_too_large:413','unsupported:422','rate_limited:429','internal_error:500','invalid_upstream_response:502','unavailable:503','timeout:504'";
const GATEWAY_OUTCOME_STATUS_PAIRS_V7 = "'invalid_request:400','authentication_failed:401','permission_denied:403','not_found:404','payload_too_large:413','unsupported:422','rate_limited:429','internal_error:500','provider_configuration_error:502','invalid_upstream_response:502','unavailable:503','timeout:504'";
const GATEWAY_OUTCOME_STATUS_PAIRS_V8 = "'invalid_request:400','authentication_failed:401','budget_exceeded:402','permission_denied:403','price_unavailable:403','not_found:404','payload_too_large:413','unsupported:422','rate_limited:429','internal_error:500','provider_configuration_error:502','invalid_upstream_response:502','unavailable:503','timeout:504'";
// v11 admits the public error registry's codes alongside every earlier pair,
// so rows written before it keep their recorded codes.
const GATEWAY_OUTCOME_STATUS_PAIRS_V11 = "'invalid_request:400','invalid_json:400','previous_response_unsupported:400','authentication_failed:401','invalid_api_key:401','budget_exceeded:402','permission_denied:403','price_unavailable:403','not_found:404','model_not_found:404','previous_response_not_found:404','write_conflict:409','payload_too_large:413','request_too_large:413','continuation_too_large:413','continuation_ceiling_reached:413','unsupported:422','rate_limited:429','internal_error:500','configuration_error:500','fidelity_report_unavailable:500','provider_configuration_error:502','invalid_upstream_response:502','unavailable:503','provider_unavailable:503','continuation_capacity:503','continuation_unavailable:503','limits_unavailable:503','timeout:504','provider_timeout:504'";
// v13 admits `router_unavailable` alongside every v11 pair.
const GATEWAY_OUTCOME_STATUS_PAIRS_V13 = "'invalid_request:400','invalid_json:400','previous_response_unsupported:400','authentication_failed:401','invalid_api_key:401','budget_exceeded:402','permission_denied:403','price_unavailable:403','not_found:404','model_not_found:404','previous_response_not_found:404','write_conflict:409','payload_too_large:413','request_too_large:413','continuation_too_large:413','continuation_ceiling_reached:413','unsupported:422','rate_limited:429','internal_error:500','configuration_error:500','fidelity_report_unavailable:500','provider_configuration_error:502','invalid_upstream_response:502','unavailable:503','provider_unavailable:503','router_unavailable:503','continuation_capacity:503','continuation_unavailable:503','limits_unavailable:503','timeout:504','provider_timeout:504'";
// v14 admits `provider_not_served`, a request whose own provider pin nothing can serve, alongside every v13 pair.
const GATEWAY_OUTCOME_STATUS_PAIRS_V14 = "'invalid_request:400','invalid_json:400','previous_response_unsupported:400','authentication_failed:401','invalid_api_key:401','budget_exceeded:402','permission_denied:403','price_unavailable:403','not_found:404','model_not_found:404','previous_response_not_found:404','write_conflict:409','payload_too_large:413','request_too_large:413','continuation_too_large:413','continuation_ceiling_reached:413','unsupported:422','provider_not_served:422','rate_limited:429','internal_error:500','configuration_error:500','fidelity_report_unavailable:500','provider_configuration_error:502','invalid_upstream_response:502','unavailable:503','provider_unavailable:503','router_unavailable:503','continuation_capacity:503','continuation_unavailable:503','limits_unavailable:503','timeout:504','provider_timeout:504'";
// The v7 span columns, which the v8 rebuild copies verbatim.
const SPAN_COLUMNS_V7 = 'id,trace_id,kind,provider,model,agent_name,project_id,project_name,endpoint,status,key_hash,key_label,started_at,ended_at,duration_ms,finish_reason,input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_creation_input_tokens,reasoning_output_tokens,cost_usd,tool_calls,tool_call_names_json,request_shape_json,tags_json,error_message,error_type,error_http_status,error_code,error_retryable,capture_text,request_json,response_json';
// The v10 span columns, which the v11 rebuild copies verbatim.
const SPAN_COLUMNS_V10 = `${SPAN_COLUMNS_V7},key_id,user_id,workspace_id,principal_kind,error_cause_class,error_check,error_fingerprint`;
// The v12 span columns, which the v13 rebuild copies verbatim.
const SPAN_COLUMNS_V12 = `${SPAN_COLUMNS_V10},requested_model`;

const MIGRATIONS: ReadonlyArray<Migration> = [
  {
    version: 1,
    statements: [
      `CREATE TABLE traces (
        id TEXT PRIMARY KEY,
        otel_trace_id TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        agent_name TEXT,
        endpoint TEXT,
        key_hash TEXT,
        key_label TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        capture_text INTEGER NOT NULL DEFAULT 0
      )`,
      // The keyset list order is (started_at DESC, id DESC); index it so the
      // read API's seek pagination stays cheap as the table grows.
      'CREATE INDEX traces_started_at_id ON traces (started_at DESC, id DESC)',
      `CREATE TABLE spans (
        id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        agent_name TEXT,
        endpoint TEXT NOT NULL,
        status TEXT NOT NULL,
        key_hash TEXT,
        key_label TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        finish_reason TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        total_tokens INTEGER,
        cached_input_tokens INTEGER,
        cache_creation_input_tokens INTEGER,
        reasoning_output_tokens INTEGER,
        cost_usd REAL,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        request_shape_json TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT,
        error_type TEXT,
        capture_text INTEGER NOT NULL DEFAULT 0,
        request_json TEXT,
        response_json TEXT,
        error_json TEXT
      )`,
      'CREATE INDEX spans_trace_id ON spans (trace_id)',
      'CREATE INDEX spans_provider ON spans (provider)',
      'CREATE INDEX spans_model ON spans (model)',
      `CREATE TABLE trace_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        span_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        at TEXT NOT NULL,
        stage TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        data_json TEXT
      )`,
      'CREATE INDEX trace_events_span_id ON trace_events (span_id)',
      'CREATE INDEX trace_events_trace_id ON trace_events (trace_id)',
    ],
  },
  {
    // F2 (bounded error): split the provider error into a secret-free STRUCTURED
    // signal (always persisted) and the freeform `error_message` (now
    // capture-gated at ingest). The old freeform `error_json` payload dump is
    // dropped — the structured fields replace it.
    version: 2,
    statements: [
      'ALTER TABLE spans ADD COLUMN error_http_status INTEGER',
      'ALTER TABLE spans ADD COLUMN error_code TEXT',
      'ALTER TABLE spans ADD COLUMN error_retryable INTEGER',
      'ALTER TABLE spans DROP COLUMN error_json',
    ],
  },
  {
    // Project identity capture: the request context already carries
    // projectId/projectName (x-tokedex-project-id / x-tokedex-project-name), but v1/v2
    // dropped them. Add them to BOTH tables — traces for the list `project`
    // filter + scope summary, spans for the `project` usage rollup — mirroring
    // how agent_name lives on both. Nullable, no backfill (older rows keep NULL).
    version: 3,
    statements: [
      'ALTER TABLE traces ADD COLUMN project_id TEXT',
      'ALTER TABLE traces ADD COLUMN project_name TEXT',
      'ALTER TABLE spans ADD COLUMN project_id TEXT',
      'ALTER TABLE spans ADD COLUMN project_name TEXT',
    ],
  },
  {
    // Emitted tool-call NAMES: the identifier companion to the existing
    // `tool_calls` count. A JSON array of the names the model emitted, in
    // emission order (repeats preserved, so its length equals `tool_calls`).
    // Derived at ingest from the completion event like `tool_calls` — NOT
    // captured text — so it is capture-independent. NULL on older rows written
    // before this column existed; the read API omits `toolCallNames` for those
    // so the UI falls back to its counts-only display.
    version: 4,
    statements: [
      'ALTER TABLE spans ADD COLUMN tool_call_names_json TEXT',
    ],
  },
  {
    // Provider-native terminal usage is optional. Preserve the known values of
    // existing rows, but permit a new row to represent absence as SQL NULL.
    version: 5,
    statements: [
      'DROP INDEX IF EXISTS spans_trace_id',
      'DROP INDEX IF EXISTS spans_provider',
      'DROP INDEX IF EXISTS spans_model',
      'ALTER TABLE spans RENAME TO spans_v4',
      `CREATE TABLE spans (
        id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, provider TEXT NOT NULL,
        model TEXT NOT NULL, agent_name TEXT, project_id TEXT, project_name TEXT,
        endpoint TEXT NOT NULL, status TEXT NOT NULL, key_hash TEXT, key_label TEXT,
        started_at TEXT NOT NULL, ended_at TEXT, duration_ms INTEGER, finish_reason TEXT,
        input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
        cached_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
        reasoning_output_tokens INTEGER, cost_usd REAL, tool_calls INTEGER NOT NULL DEFAULT 0,
        tool_call_names_json TEXT, request_shape_json TEXT, tags_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT, error_type TEXT, error_http_status INTEGER, error_code TEXT,
        error_retryable INTEGER, capture_text INTEGER NOT NULL DEFAULT 0,
        request_json TEXT, response_json TEXT
      )`,
      `INSERT INTO spans (
        id, trace_id, provider, model, agent_name, project_id, project_name, endpoint, status, key_hash, key_label,
        started_at, ended_at, duration_ms, finish_reason, input_tokens, output_tokens, total_tokens,
        cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens, cost_usd, tool_calls,
        tool_call_names_json, request_shape_json, tags_json, error_message, error_type, error_http_status,
        error_code, error_retryable, capture_text, request_json, response_json
      ) SELECT
        id, trace_id, provider, model, agent_name, project_id, project_name, endpoint, status, key_hash, key_label,
        started_at, ended_at, duration_ms, finish_reason, input_tokens, output_tokens, total_tokens,
        cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens, cost_usd, tool_calls,
        tool_call_names_json, request_shape_json, tags_json, error_message, error_type, error_http_status,
        error_code, error_retryable, capture_text, request_json, response_json FROM spans_v4`,
      'DROP TABLE spans_v4',
      'CREATE INDEX spans_trace_id ON spans (trace_id)',
      'CREATE INDEX spans_provider ON spans (provider)',
      'CREATE INDEX spans_model ON spans (model)',
    ],
  },
  {
    // A gateway rejection can finish before the Engine admits any provider or
    // model. Preserve existing provider-call rows verbatim while making that
    // absence explicit (NULL), never a fabricated provider/model sentinel.
    version: 6,
    statements: [
      'DROP INDEX IF EXISTS spans_trace_id',
      'DROP INDEX IF EXISTS spans_provider',
      'DROP INDEX IF EXISTS spans_model',
      'ALTER TABLE spans RENAME TO spans_v5',
      `CREATE TABLE spans(id TEXT PRIMARY KEY,trace_id TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'provider_call',provider TEXT,model TEXT,agent_name TEXT,project_id TEXT,project_name TEXT,endpoint TEXT NOT NULL,status TEXT NOT NULL,key_hash TEXT,key_label TEXT,started_at TEXT NOT NULL,ended_at TEXT,duration_ms INTEGER,finish_reason TEXT,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER,cached_input_tokens INTEGER,cache_creation_input_tokens INTEGER,reasoning_output_tokens INTEGER,cost_usd REAL,tool_calls INTEGER NOT NULL DEFAULT 0,tool_call_names_json TEXT,request_shape_json TEXT,tags_json TEXT NOT NULL DEFAULT '[]',error_message TEXT,error_type TEXT,error_http_status INTEGER,error_code TEXT,error_retryable INTEGER,capture_text INTEGER NOT NULL DEFAULT 0,request_json TEXT,response_json TEXT,CHECK((kind='provider_call' AND provider IS NOT NULL AND model IS NOT NULL)OR(kind='gateway_request_outcome' AND status='error' AND COALESCE(${GATEWAY_OUTCOME_NULL_COLUMNS})IS NULL AND tool_calls=0 AND capture_text=0 AND error_type='compiled_gateway' AND typeof(error_code)='text' AND typeof(error_http_status)='integer' AND COALESCE(error_code||':'||error_http_status,'')IN(${GATEWAY_OUTCOME_STATUS_PAIRS_V6}))))`,
      `INSERT INTO spans (
        id, trace_id, kind, provider, model, agent_name, project_id, project_name, endpoint, status, key_hash, key_label,
        started_at, ended_at, duration_ms, finish_reason, input_tokens, output_tokens, total_tokens,
        cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens, cost_usd, tool_calls,
        tool_call_names_json, request_shape_json, tags_json, error_message, error_type, error_http_status,
        error_code, error_retryable, capture_text, request_json, response_json
      ) SELECT
        id, trace_id, 'provider_call', provider, model, agent_name, project_id, project_name, endpoint, status, key_hash, key_label,
        started_at, ended_at, duration_ms, finish_reason, input_tokens, output_tokens, total_tokens,
        cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens, cost_usd, tool_calls,
        tool_call_names_json, request_shape_json, tags_json, error_message, error_type, error_http_status,
        error_code, error_retryable, capture_text, request_json, response_json FROM spans_v5`,
      'DROP TABLE spans_v5',
      'CREATE INDEX spans_trace_id ON spans (trace_id)',
      'CREATE INDEX spans_provider ON spans (provider)',
      'CREATE INDEX spans_model ON spans (model)',
    ],
  },
  {
    // Widen the closed gateway-outcome error pair list without mutating the
    // shipped v6 definition. SQLite requires a table rebuild for CHECK changes.
    version: 7,
    statements: [
      'DROP INDEX IF EXISTS spans_trace_id',
      'DROP INDEX IF EXISTS spans_provider',
      'DROP INDEX IF EXISTS spans_model',
      'ALTER TABLE spans RENAME TO spans_v6',
      `CREATE TABLE spans(id TEXT PRIMARY KEY,trace_id TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'provider_call',provider TEXT,model TEXT,agent_name TEXT,project_id TEXT,project_name TEXT,endpoint TEXT NOT NULL,status TEXT NOT NULL,key_hash TEXT,key_label TEXT,started_at TEXT NOT NULL,ended_at TEXT,duration_ms INTEGER,finish_reason TEXT,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER,cached_input_tokens INTEGER,cache_creation_input_tokens INTEGER,reasoning_output_tokens INTEGER,cost_usd REAL,tool_calls INTEGER NOT NULL DEFAULT 0,tool_call_names_json TEXT,request_shape_json TEXT,tags_json TEXT NOT NULL DEFAULT '[]',error_message TEXT,error_type TEXT,error_http_status INTEGER,error_code TEXT,error_retryable INTEGER,capture_text INTEGER NOT NULL DEFAULT 0,request_json TEXT,response_json TEXT,CHECK((kind='provider_call' AND provider IS NOT NULL AND model IS NOT NULL)OR(kind='gateway_request_outcome' AND status='error' AND COALESCE(${GATEWAY_OUTCOME_NULL_COLUMNS})IS NULL AND tool_calls=0 AND capture_text=0 AND error_type='compiled_gateway' AND typeof(error_code)='text' AND typeof(error_http_status)='integer' AND COALESCE(error_code||':'||error_http_status,'')IN(${GATEWAY_OUTCOME_STATUS_PAIRS_V7}))))`,
      `INSERT INTO spans (
        id, trace_id, kind, provider, model, agent_name, project_id, project_name, endpoint, status, key_hash, key_label,
        started_at, ended_at, duration_ms, finish_reason, input_tokens, output_tokens, total_tokens,
        cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens, cost_usd, tool_calls,
        tool_call_names_json, request_shape_json, tags_json, error_message, error_type, error_http_status,
        error_code, error_retryable, capture_text, request_json, response_json
      ) SELECT
        id, trace_id, kind, provider, model, agent_name, project_id, project_name, endpoint, status, key_hash, key_label,
        started_at, ended_at, duration_ms, finish_reason, input_tokens, output_tokens, total_tokens,
        cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens, cost_usd, tool_calls,
        tool_call_names_json, request_shape_json, tags_json, error_message, error_type, error_http_status,
        error_code, error_retryable, capture_text, request_json, response_json FROM spans_v6`,
      'DROP TABLE spans_v6',
      'CREATE INDEX spans_trace_id ON spans (trace_id)',
      'CREATE INDEX spans_provider ON spans (provider)',
      'CREATE INDEX spans_model ON spans (model)',
    ],
  },
  {
    // Usage attribution: the authenticated key's id, its owner, its container
    // and its owner kind. Only user management records them, so every existing
    // row reads unattributed, and the partial indexes skip those rows. The
    // limit refusals join the closed outcome pair list, which is again a
    // rebuild. An attributed span names its key and principal kind, as the
    // write boundary requires.
    version: 8,
    statements: [
      'DROP INDEX IF EXISTS spans_trace_id',
      'DROP INDEX IF EXISTS spans_provider',
      'DROP INDEX IF EXISTS spans_model',
      'ALTER TABLE spans RENAME TO spans_v7',
      `CREATE TABLE spans(id TEXT PRIMARY KEY,trace_id TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'provider_call',provider TEXT,model TEXT,agent_name TEXT,project_id TEXT,project_name TEXT,endpoint TEXT NOT NULL,status TEXT NOT NULL,key_hash TEXT,key_label TEXT,started_at TEXT NOT NULL,ended_at TEXT,duration_ms INTEGER,finish_reason TEXT,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER,cached_input_tokens INTEGER,cache_creation_input_tokens INTEGER,reasoning_output_tokens INTEGER,cost_usd REAL,tool_calls INTEGER NOT NULL DEFAULT 0,tool_call_names_json TEXT,request_shape_json TEXT,tags_json TEXT NOT NULL DEFAULT '[]',error_message TEXT,error_type TEXT,error_http_status INTEGER,error_code TEXT,error_retryable INTEGER,capture_text INTEGER NOT NULL DEFAULT 0,request_json TEXT,response_json TEXT,key_id TEXT,user_id TEXT,workspace_id TEXT,principal_kind TEXT,CHECK((kind='provider_call' AND provider IS NOT NULL AND model IS NOT NULL)OR(kind='gateway_request_outcome' AND status='error' AND COALESCE(${GATEWAY_OUTCOME_NULL_COLUMNS})IS NULL AND tool_calls=0 AND capture_text=0 AND error_type='compiled_gateway' AND typeof(error_code)='text' AND typeof(error_http_status)='integer' AND COALESCE(error_code||':'||error_http_status,'')IN(${GATEWAY_OUTCOME_STATUS_PAIRS_V8}))),CHECK(CASE WHEN key_id IS NULL THEN COALESCE(user_id,workspace_id,principal_kind)IS NULL ELSE COALESCE(principal_kind IN('personal','service','none'),0)END))`,
      `INSERT INTO spans(${SPAN_COLUMNS_V7}) SELECT ${SPAN_COLUMNS_V7} FROM spans_v7`,
      'DROP TABLE spans_v7',
      'CREATE INDEX spans_trace_id ON spans (trace_id)',
      'CREATE INDEX spans_provider ON spans (provider)',
      'CREATE INDEX spans_model ON spans (model)',
      // The call list pages spans newest first, and a series reads a time
      // window, both on the gateway's main thread.
      'CREATE INDEX spans_started_at_id ON spans(started_at DESC,id DESC)',
      'CREATE INDEX spans_key_id_started_at ON spans(key_id,started_at)WHERE key_id IS NOT NULL',
      'CREATE INDEX spans_user_id_started_at ON spans(user_id,started_at)WHERE user_id IS NOT NULL',
      'CREATE INDEX spans_workspace_id_started_at ON spans(workspace_id,started_at)WHERE workspace_id IS NOT NULL',
    ],
  },
  {
    // Sessions: a trace the gateway grouped says where the grouping came from,
    // the id the client gave it, and whose session it is. Additive, so no
    // rebuild; every existing trace reads ungrouped.
    version: 9,
    statements: [
      'ALTER TABLE traces ADD COLUMN session_source TEXT',
      'ALTER TABLE traces ADD COLUMN client_trajectory_id TEXT',
      'ALTER TABLE traces ADD COLUMN session_principal TEXT',
    ],
  },
  {
    // Where a gateway `internal_error` was thrown: class, first in-repo frame
    // and frame hash. Additive; earlier rows read without a cause.
    version: 10,
    statements: [
      'ALTER TABLE spans ADD COLUMN error_cause_class TEXT',
      'ALTER TABLE spans ADD COLUMN error_check TEXT',
      'ALTER TABLE spans ADD COLUMN error_fingerprint TEXT',
    ],
  },
  {
    // The public error registry's codes join the closed outcome pair list,
    // which is a rebuild. Earlier pairs stay admitted and no row is relabelled:
    // one old code stands for several of today's.
    version: 11,
    statements: [
      'DROP INDEX IF EXISTS spans_trace_id',
      'DROP INDEX IF EXISTS spans_provider',
      'DROP INDEX IF EXISTS spans_model',
      'DROP INDEX IF EXISTS spans_started_at_id',
      'DROP INDEX IF EXISTS spans_key_id_started_at',
      'DROP INDEX IF EXISTS spans_user_id_started_at',
      'DROP INDEX IF EXISTS spans_workspace_id_started_at',
      'ALTER TABLE spans RENAME TO spans_v10',
      `CREATE TABLE spans(id TEXT PRIMARY KEY,trace_id TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'provider_call',provider TEXT,model TEXT,agent_name TEXT,project_id TEXT,project_name TEXT,endpoint TEXT NOT NULL,status TEXT NOT NULL,key_hash TEXT,key_label TEXT,started_at TEXT NOT NULL,ended_at TEXT,duration_ms INTEGER,finish_reason TEXT,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER,cached_input_tokens INTEGER,cache_creation_input_tokens INTEGER,reasoning_output_tokens INTEGER,cost_usd REAL,tool_calls INTEGER NOT NULL DEFAULT 0,tool_call_names_json TEXT,request_shape_json TEXT,tags_json TEXT NOT NULL DEFAULT '[]',error_message TEXT,error_type TEXT,error_http_status INTEGER,error_code TEXT,error_retryable INTEGER,capture_text INTEGER NOT NULL DEFAULT 0,request_json TEXT,response_json TEXT,key_id TEXT,user_id TEXT,workspace_id TEXT,principal_kind TEXT,error_cause_class TEXT,error_check TEXT,error_fingerprint TEXT,CHECK((kind='provider_call' AND provider IS NOT NULL AND model IS NOT NULL)OR(kind='gateway_request_outcome' AND status='error' AND COALESCE(${GATEWAY_OUTCOME_NULL_COLUMNS})IS NULL AND tool_calls=0 AND capture_text=0 AND error_type='compiled_gateway' AND typeof(error_code)='text' AND typeof(error_http_status)='integer' AND COALESCE(error_code||':'||error_http_status,'')IN(${GATEWAY_OUTCOME_STATUS_PAIRS_V11}))),CHECK(CASE WHEN key_id IS NULL THEN COALESCE(user_id,workspace_id,principal_kind)IS NULL ELSE COALESCE(principal_kind IN('personal','service','none'),0)END))`,
      `INSERT INTO spans(${SPAN_COLUMNS_V10}) SELECT ${SPAN_COLUMNS_V10} FROM spans_v10`,
      'DROP TABLE spans_v10',
      'CREATE INDEX spans_trace_id ON spans (trace_id)',
      'CREATE INDEX spans_provider ON spans (provider)',
      'CREATE INDEX spans_model ON spans (model)',
      'CREATE INDEX spans_started_at_id ON spans(started_at DESC,id DESC)',
      'CREATE INDEX spans_key_id_started_at ON spans(key_id,started_at)WHERE key_id IS NOT NULL',
      'CREATE INDEX spans_user_id_started_at ON spans(user_id,started_at)WHERE user_id IS NOT NULL',
      'CREATE INDEX spans_workspace_id_started_at ON spans(workspace_id,started_at)WHERE workspace_id IS NOT NULL',
    ],
  },
  {
    version: 12,
    statements: [
      'ALTER TABLE spans ADD COLUMN requested_model TEXT',
      'CREATE INDEX spans_requested_model ON spans(requested_model) WHERE requested_model IS NOT NULL',
    ],
  },
  {
    // `router_unavailable` joins the closed outcome pair list, which is a
    // rebuild. Every earlier pair stays admitted and no row is relabelled.
    version: 13,
    statements: [
      'DROP INDEX IF EXISTS spans_trace_id',
      'DROP INDEX IF EXISTS spans_provider',
      'DROP INDEX IF EXISTS spans_model',
      'DROP INDEX IF EXISTS spans_started_at_id',
      'DROP INDEX IF EXISTS spans_key_id_started_at',
      'DROP INDEX IF EXISTS spans_user_id_started_at',
      'DROP INDEX IF EXISTS spans_workspace_id_started_at',
      'DROP INDEX IF EXISTS spans_requested_model',
      'ALTER TABLE spans RENAME TO spans_v12',
      `CREATE TABLE spans(id TEXT PRIMARY KEY,trace_id TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'provider_call',provider TEXT,model TEXT,agent_name TEXT,project_id TEXT,project_name TEXT,endpoint TEXT NOT NULL,status TEXT NOT NULL,key_hash TEXT,key_label TEXT,started_at TEXT NOT NULL,ended_at TEXT,duration_ms INTEGER,finish_reason TEXT,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER,cached_input_tokens INTEGER,cache_creation_input_tokens INTEGER,reasoning_output_tokens INTEGER,cost_usd REAL,tool_calls INTEGER NOT NULL DEFAULT 0,tool_call_names_json TEXT,request_shape_json TEXT,tags_json TEXT NOT NULL DEFAULT '[]',error_message TEXT,error_type TEXT,error_http_status INTEGER,error_code TEXT,error_retryable INTEGER,capture_text INTEGER NOT NULL DEFAULT 0,request_json TEXT,response_json TEXT,key_id TEXT,user_id TEXT,workspace_id TEXT,principal_kind TEXT,error_cause_class TEXT,error_check TEXT,error_fingerprint TEXT,requested_model TEXT,CHECK((kind='provider_call' AND provider IS NOT NULL AND model IS NOT NULL)OR(kind='gateway_request_outcome' AND status='error' AND COALESCE(${GATEWAY_OUTCOME_NULL_COLUMNS})IS NULL AND tool_calls=0 AND capture_text=0 AND error_type='compiled_gateway' AND typeof(error_code)='text' AND typeof(error_http_status)='integer' AND COALESCE(error_code||':'||error_http_status,'')IN(${GATEWAY_OUTCOME_STATUS_PAIRS_V13}))),CHECK(CASE WHEN key_id IS NULL THEN COALESCE(user_id,workspace_id,principal_kind)IS NULL ELSE COALESCE(principal_kind IN('personal','service','none'),0)END))`,
      `INSERT INTO spans(${SPAN_COLUMNS_V12}) SELECT ${SPAN_COLUMNS_V12} FROM spans_v12`,
      'DROP TABLE spans_v12',
      'CREATE INDEX spans_trace_id ON spans (trace_id)',
      'CREATE INDEX spans_provider ON spans (provider)',
      'CREATE INDEX spans_model ON spans (model)',
      'CREATE INDEX spans_started_at_id ON spans(started_at DESC,id DESC)',
      'CREATE INDEX spans_key_id_started_at ON spans(key_id,started_at)WHERE key_id IS NOT NULL',
      'CREATE INDEX spans_user_id_started_at ON spans(user_id,started_at)WHERE user_id IS NOT NULL',
      'CREATE INDEX spans_workspace_id_started_at ON spans(workspace_id,started_at)WHERE workspace_id IS NOT NULL',
      'CREATE INDEX spans_requested_model ON spans(requested_model) WHERE requested_model IS NOT NULL',
    ],
  },
  {
    // `provider_not_served` joins the closed outcome pair list, which is a
    // rebuild. Every earlier pair stays admitted and no row is relabelled.
    version: 14,
    statements: [
      'DROP INDEX IF EXISTS spans_trace_id',
      'DROP INDEX IF EXISTS spans_provider',
      'DROP INDEX IF EXISTS spans_model',
      'DROP INDEX IF EXISTS spans_started_at_id',
      'DROP INDEX IF EXISTS spans_key_id_started_at',
      'DROP INDEX IF EXISTS spans_user_id_started_at',
      'DROP INDEX IF EXISTS spans_workspace_id_started_at',
      'DROP INDEX IF EXISTS spans_requested_model',
      'ALTER TABLE spans RENAME TO spans_v13',
      `CREATE TABLE spans(id TEXT PRIMARY KEY,trace_id TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'provider_call',provider TEXT,model TEXT,agent_name TEXT,project_id TEXT,project_name TEXT,endpoint TEXT NOT NULL,status TEXT NOT NULL,key_hash TEXT,key_label TEXT,started_at TEXT NOT NULL,ended_at TEXT,duration_ms INTEGER,finish_reason TEXT,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER,cached_input_tokens INTEGER,cache_creation_input_tokens INTEGER,reasoning_output_tokens INTEGER,cost_usd REAL,tool_calls INTEGER NOT NULL DEFAULT 0,tool_call_names_json TEXT,request_shape_json TEXT,tags_json TEXT NOT NULL DEFAULT '[]',error_message TEXT,error_type TEXT,error_http_status INTEGER,error_code TEXT,error_retryable INTEGER,capture_text INTEGER NOT NULL DEFAULT 0,request_json TEXT,response_json TEXT,key_id TEXT,user_id TEXT,workspace_id TEXT,principal_kind TEXT,error_cause_class TEXT,error_check TEXT,error_fingerprint TEXT,requested_model TEXT,CHECK((kind='provider_call' AND provider IS NOT NULL AND model IS NOT NULL)OR(kind='gateway_request_outcome' AND status='error' AND COALESCE(${GATEWAY_OUTCOME_NULL_COLUMNS})IS NULL AND tool_calls=0 AND capture_text=0 AND error_type='compiled_gateway' AND typeof(error_code)='text' AND typeof(error_http_status)='integer' AND COALESCE(error_code||':'||error_http_status,'')IN(${GATEWAY_OUTCOME_STATUS_PAIRS_V14}))),CHECK(CASE WHEN key_id IS NULL THEN COALESCE(user_id,workspace_id,principal_kind)IS NULL ELSE COALESCE(principal_kind IN('personal','service','none'),0)END))`,
      `INSERT INTO spans(${SPAN_COLUMNS_V12}) SELECT ${SPAN_COLUMNS_V12} FROM spans_v13`,
      'DROP TABLE spans_v13',
      'CREATE INDEX spans_trace_id ON spans (trace_id)',
      'CREATE INDEX spans_provider ON spans (provider)',
      'CREATE INDEX spans_model ON spans (model)',
      'CREATE INDEX spans_started_at_id ON spans(started_at DESC,id DESC)',
      'CREATE INDEX spans_key_id_started_at ON spans(key_id,started_at)WHERE key_id IS NOT NULL',
      'CREATE INDEX spans_user_id_started_at ON spans(user_id,started_at)WHERE user_id IS NOT NULL',
      'CREATE INDEX spans_workspace_id_started_at ON spans(workspace_id,started_at)WHERE workspace_id IS NOT NULL',
      'CREATE INDEX spans_requested_model ON spans(requested_model) WHERE requested_model IS NOT NULL',
    ],
  },
];

const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

export interface ObservabilityStore {
  readonly path: string;
  // The live DB handle — the DASH2 read API queries it directly (hand-written
  // SQL against the private schema). Callers must not mutate outside the store.
  readonly db: DatabaseSync;
  // Persist a batch of allowlist-applied calls in one transaction. Throws only
  // on a genuine store failure; the drain catches and records it as degraded
  // health so a write failure never reaches the inference path.
  recordBatch(calls: ReadonlyArray<StoredCall>): void;
  fillCosts(costs: ReadonlyArray<SpanCost>): number;
  stats(): StoreStats;
  // Age / trace-count / byte retention under an injectable `now`. Returns the
  // number of traces deleted. Deterministic and oldest-first, so freshly written
  // (newest) rows are never targeted.
  prune(now: Date, bounds: RetentionBounds): number;
  close(): void;
}

export interface OpenStoreOptions {
  readonly path?: string;
}

export async function openObservabilityStore(options: OpenStoreOptions = {}): Promise<ObservabilityStore> {
  const path = options.path ?? defaultObservabilityStorePath();
  const inMemory = path === ':memory:';
  const DatabaseSyncCtor = await loadDatabaseSync();

  const dir = dirname(path);
  if (!inMemory) {
    // Owner-only dir (0700) BEFORE the file is created, so the DB is never
    // briefly world-readable. `recursive` is idempotent on reopen. mkdir's mode
    // is masked by the process umask, so `enforceOwnerOnlyPerms` chmods it unconditionally.
    mkdirSync(dir, { recursive: true, mode: SQLITE_DIR_MODE });
  }

  const db = new DatabaseSyncCtor(path);
  try {
    // auto_vacuum must be set OUTSIDE a transaction and BEFORE any table exists
    // (SQLite silently ignores it otherwise), so it leads — on a fresh file it
    // sticks; on reopen the value already matches and this is a no-op. It lets
    // `incremental_vacuum` return freed pages after a retention prune so the byte
    // budget is actually enforceable.
    db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 2000');
    db.exec('PRAGMA synchronous = NORMAL');
    runMigrations(db);
  } catch (err) {
    // A failed forward migration has already rolled back its transaction. Close
    // this transient handle too, so callers can immediately inspect or repair
    // the original database without a leaked lock.
    db.close();
    throw err;
  }

  if (!inMemory) enforceOwnerOnlyPerms(path, dir);

  const insertSpan = db.prepare(INSERT_SPAN_SQL);
  const upsertTrace = db.prepare(UPSERT_TRACE_SQL);
  const insertEvent = db.prepare(INSERT_EVENT_SQL);
  const spanTrace = db.prepare('SELECT trace_id FROM spans WHERE id = ?');
  const deleteSpanEvents = db.prepare('DELETE FROM trace_events WHERE span_id = ?');
  const settleStatements = SETTLE_TRACE_SQL.map((statement) => db.prepare(statement));
  const settleTrace = (id: string): void => {
    for (const statement of settleStatements) statement.run(id);
  };

  function recordBatch(calls: ReadonlyArray<StoredCall>): void {
    if (calls.length === 0) return;
    db.exec('BEGIN');
    try {
      for (const call of calls) {
        assertStoredCallShape(call);
        const previous = spanTrace.get(call.requestId) as { trace_id: string } | undefined;
        upsertTrace.run(traceRowFromCall(call));
        // A re-recorded span (a failover's next attempt) replaces the earlier
        // one whole, events included, and its trace's status, times and project
        // follow the spans it now holds, so a recovered failover does not leave
        // the trace failed and a span that moves out leaves none of its own.
        insertSpan.run(spanRowFromCall(call));
        deleteSpanEvents.run(call.requestId);
        for (const event of call.events) insertEvent.run(eventRow(call.requestId, call.trajectoryId, event));
        settleTrace(call.trajectoryId);
        if (previous !== undefined && previous.trace_id !== call.trajectoryId) settleTrace(previous.trace_id);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function fillCosts(costs: ReadonlyArray<SpanCost>): number {
    assertSpanCosts(costs);
    if (costs.length === 0) return 0;
    const fill = db.prepare(`UPDATE spans SET cost_usd = ? WHERE id = ? AND kind = 'provider_call' AND total_tokens IS NOT NULL AND cost_usd IS NULL`);
    let changed = 0;
    db.exec('BEGIN');
    try {
      for (const { requestId, costUsd } of costs) changed += Number(fill.run(costUsd, requestId).changes);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return changed;
  }

  function stats(): StoreStats {
    const traceAgg = db
      .prepare('SELECT COUNT(*) AS n, MIN(started_at) AS oldest, MAX(started_at) AS newest FROM traces')
      .get() as { n: number; oldest: string | null; newest: string | null };
    const spanAgg = db.prepare('SELECT COUNT(*) AS n FROM spans').get() as { n: number };
    return {
      traces: traceAgg.n,
      spans: spanAgg.n,
      oldestStartedAt: traceAgg.oldest,
      newestStartedAt: traceAgg.newest,
      storageBytes: storageBytes(db),
      lastPrunedAt,
    };
  }

  let lastPrunedAt: string | null = null;

  function prune(now: Date, bounds: RetentionBounds): number {
    let deleted = 0;
    // 1) Age: drop traces whose start is older than the cutoff. ISO-8601 UTC
    //    strings sort lexicographically, so a string compare is a time compare.
    if (bounds.maxAgeSeconds !== null && bounds.maxAgeSeconds > 0) {
      const cutoff = new Date(now.getTime() - bounds.maxAgeSeconds * 1000).toISOString();
      deleted += deleteTraces(db, 'SELECT id FROM traces WHERE started_at < ?', [cutoff]);
    }
    // 2) Count: keep only the newest `maxTraces`, dropping the oldest overflow.
    if (bounds.maxTraces !== null && bounds.maxTraces >= 0) {
      deleted += deleteTraces(
        db,
        'SELECT id FROM traces ORDER BY started_at DESC, id DESC LIMIT -1 OFFSET ?',
        [bounds.maxTraces]
      );
    }
    // 3) Bytes: delete oldest traces in chunks until under budget, or only the
    //    single newest trace remains (never prune the just-written batch away).
    if (bounds.maxBytes !== null && bounds.maxBytes > 0) {
      deleted += pruneToByteBudget(db, bounds.maxBytes);
    }
    lastPrunedAt = now.toISOString();
    return deleted;
  }

  function close(): void {
    // Checkpoint so buffered WAL pages fold into the main DB file before close;
    // keeps the on-disk file self-contained for a subsequent reopen.
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // best-effort
    }
    db.close();
  }

  return { path, db, recordBatch, fillCosts, stats, prune, close };
}

function runMigrations(db: DatabaseSync): void {
  let current: number | undefined;
  try {
    current = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (current > SCHEMA_VERSION) {
      throw new ObservabilityStoreSchemaError(
        `observability store schema version ${current} is newer than supported version ${SCHEMA_VERSION}`,
      );
    }
    let migrated = false;
    for (const migration of MIGRATIONS) {
      if (migration.version <= current) continue;
      migrated = true;
      db.exec('BEGIN');
      try {
        for (const statement of migration.statements) db.exec(statement);
        // user_version can't be parameterized; the value is our own integer.
        db.exec(`PRAGMA user_version = ${migration.version}`);
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // The original SQL failure is the actionable one.
        }
        throw err;
      }
    }
    // A rebuild frees every page of the old table. Under incremental
    // auto-vacuum they stay in the file until reclaimed, and `storageBytes`
    // counts them, so the first byte-budget prune would delete live traces to
    // pay for pages that hold nothing.
    if (migrated) db.exec('PRAGMA incremental_vacuum');
    const after = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (after !== SCHEMA_VERSION) {
      throw new ObservabilityStoreSchemaError(
        `observability store migration failed: at version ${after}, expected ${SCHEMA_VERSION}`,
      );
    }
  } catch (error) {
    if (error instanceof ObservabilityStoreSchemaError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new ObservabilityStoreSchemaError(
      `observability store migration failed at version ${current ?? 'unknown'}: ${detail}`,
    );
  }
}

function storageBytes(db: DatabaseSync): number {
  const pageCount = (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count;
  const pageSize = (db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size;
  return pageCount * pageSize;
}

function deleteTraces(db: DatabaseSync, selectSql: string, params: ReadonlyArray<string | number>): number {
  const ids = (db.prepare(selectSql).all(...params) as Array<{ id: string }>).map((row) => row.id);
  if (ids.length === 0) return 0;
  db.exec('BEGIN');
  try {
    const placeholders = ids.map(() => '?').join(',');
    db.prepare(`DELETE FROM trace_events WHERE trace_id IN (${placeholders})`).run(...ids);
    db.prepare(`DELETE FROM spans WHERE trace_id IN (${placeholders})`).run(...ids);
    db.prepare(`DELETE FROM traces WHERE id IN (${placeholders})`).run(...ids);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return ids.length;
}

function pruneToByteBudget(db: DatabaseSync, maxBytes: number): number {
  let deleted = 0;
  // Chunked oldest-first deletion. incremental_vacuum returns freed pages so the
  // measured size actually falls; the loop stops once under budget or a single
  // trace remains (so a large newest trace can't trigger its own deletion).
  for (let guard = 0; guard < 10_000; guard += 1) {
    if (storageBytes(db) <= maxBytes) break;
    const remaining = (db.prepare('SELECT COUNT(*) AS n FROM traces').get() as { n: number }).n;
    if (remaining <= 1) break;
    const removed = deleteTraces(
      db,
      'SELECT id FROM traces ORDER BY started_at ASC, id ASC LIMIT ?',
      [Math.max(1, Math.ceil(remaining / 10))]
    );
    if (removed === 0) break;
    deleted += removed;
    db.exec('PRAGMA incremental_vacuum');
  }
  return deleted;
}

// --- row binding ------------------------------------------------------------

function eventRow(
  spanId: string,
  traceId: string,
  event: StoredCall['events'][number]
): Record<string, string | null> {
  return {
    span_id: spanId,
    trace_id: traceId,
    at: event.at,
    stage: event.stage,
    provider: event.provider,
    model: event.model,
    data_json: event.dataJson,
  };
}

// A trace's session fields are set only when it is created (see TraceSummary).
const UPSERT_TRACE_SQL = `
  INSERT INTO traces (id, otel_trace_id, title, status, agent_name, project_id, project_name, endpoint, key_hash, key_label, started_at, ended_at, tags_json, capture_text, session_source, client_trajectory_id, session_principal)
  VALUES (@id, @otel_trace_id, @title, @status, @agent_name, @project_id, @project_name, @endpoint, @key_hash, @key_label, @started_at, @ended_at, @tags_json, @capture_text, @session_source, @client_trajectory_id, @session_principal)
  ON CONFLICT(id) DO UPDATE SET
    otel_trace_id = COALESCE(traces.otel_trace_id, excluded.otel_trace_id),
    project_id = COALESCE(traces.project_id, excluded.project_id),
    project_name = COALESCE(traces.project_name, excluded.project_name),
    started_at = min(traces.started_at, excluded.started_at),
    ended_at = CASE
      WHEN traces.ended_at IS NULL THEN excluded.ended_at
      WHEN excluded.ended_at IS NULL THEN traces.ended_at
      ELSE max(traces.ended_at, excluded.ended_at)
    END,
    status = CASE WHEN excluded.status = 'error' THEN 'error' ELSE traces.status END,
    capture_text = CASE WHEN excluded.capture_text = 1 THEN 1 ELSE traces.capture_text END
`;

const INSERT_SPAN_SQL = `
  INSERT OR REPLACE INTO spans (
    id, trace_id, kind, provider, model, requested_model, agent_name, project_id, project_name, endpoint, status, key_hash, key_label,
    started_at, ended_at, duration_ms, finish_reason,
    input_tokens, output_tokens, total_tokens, cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens, cost_usd,
    tool_calls, tool_call_names_json, request_shape_json, tags_json, error_message, error_type, error_http_status, error_code, error_retryable, capture_text, request_json, response_json,
    key_id, user_id, workspace_id, principal_kind, error_cause_class, error_check, error_fingerprint
  ) VALUES (
    @id, @trace_id, @kind, @provider, @model, @requested_model, @agent_name, @project_id, @project_name, @endpoint, @status, @key_hash, @key_label,
    @started_at, @ended_at, @duration_ms, @finish_reason,
    @input_tokens, @output_tokens, @total_tokens, @cached_input_tokens, @cache_creation_input_tokens, @reasoning_output_tokens, @cost_usd,
    @tool_calls, @tool_call_names_json, @request_shape_json, @tags_json, @error_message, @error_type, @error_http_status, @error_code, @error_retryable, @capture_text, @request_json, @response_json,
    @key_id, @user_id, @workspace_id, @principal_kind, @error_cause_class, @error_check, @error_fingerprint
  )
`;

const INSERT_EVENT_SQL = `
  INSERT INTO trace_events (span_id, trace_id, at, stage, provider, model, data_json)
  VALUES (@span_id, @trace_id, @at, @stage, @provider, @model, @data_json)
`;
