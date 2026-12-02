// The Postgres schema of the self-host gateway's state, as Kysely table
// types. Migrations (migrations.ts) are the source of truth for what exists;
// these types are what the queries compile against.

import type { ColumnType, Generated } from 'kysely';
import type { SpanPrincipalKind } from '@tokedex/ports';

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type NullableTimestamp = ColumnType<Date | null, string | null, string | null>;
// pg parses jsonb on the way out; queries write it as JSON text.
type Jsonb = ColumnType<unknown, string, string>;
type NullableJsonb = ColumnType<unknown, string | null, string | null>;
// pg returns int8 as text so no precision is lost; the stores convert.
type Int8 = ColumnType<string, number, number>;
type NullableInt8 = ColumnType<string | null, number | null, number | null>;

export interface ConfigDocumentTable {
  name: string;
  document: string;
  revision: string;
  updated_at: Timestamp;
}

export interface JournalTable {
  name: string;
  journal_id: string;
  node_id: string;
  generation: number;
  last_sequence: number;
  created_at: Timestamp;
}

export interface ControlEventTable {
  journal_name: string;
  sequence: number;
  recorded_at: Timestamp;
  record: string;
}

export interface TraceTable {
  id: string;
  otel_trace_id: string | null;
  title: string;
  status: string;
  agent_name: string | null;
  project_id: string | null;
  project_name: string | null;
  endpoint: string | null;
  key_hash: string | null;
  key_label: string | null;
  started_at: string;
  ended_at: string | null;
  tags_json: string;
  capture_text: number;
  session_source: string | null;
  client_trajectory_id: string | null;
  session_principal: string | null;
}

export interface SpanTable {
  id: string;
  trace_id: string;
  kind: 'provider_call' | 'gateway_request_outcome';
  provider: string | null;
  model: string | null;
  requested_model: string | null;
  agent_name: string | null;
  project_id: string | null;
  project_name: string | null;
  endpoint: string;
  status: string;
  key_hash: string | null;
  key_label: string | null;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  finish_reason: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  reasoning_output_tokens: number | null;
  cost_usd: number | null;
  tool_calls: number;
  tool_call_names_json: string | null;
  request_shape_json: string | null;
  tags_json: string;
  error_message: string | null;
  error_type: string | null;
  error_http_status: number | null;
  error_code: string | null;
  error_retryable: number | null;
  capture_text: number;
  request_json: string | null;
  response_json: string | null;
  key_id: string | null;
  user_id: string | null;
  workspace_id: string | null;
  principal_kind: SpanPrincipalKind | null;
  error_cause_class: string | null;
  error_check: string | null;
  error_fingerprint: string | null;
}

export interface TraceEventTable {
  id: Generated<number>;
  span_id: string;
  trace_id: string;
  at: string;
  stage: string;
  provider: string;
  model: string;
  data_json: string | null;
}

export interface ContinuationLeaseTable {
  lease_id: string;
  owner_key: string;
  public_model_group: string;
  lease_json: string;
  expires_at: number;
}

export interface ContinuationKeyTable {
  owner_key: string;
  public_model_group: string;
  lookup_key: string;
  lease_id: string;
  key_json: string;
}

export interface ResponseContinuationTable {
  owner_key: string;
  response_id: string;
  expires_at: number;
  record: string;
}

export interface ResponseContinuationReservationTable {
  reservation_id: string;
  owner_key: string;
  maximum_bytes: number;
  expires_at: number;
}

export interface ProviderFileTable {
  owner_key: string;
  name: string;
  account: string;
  size_bytes: number;
  created_at: number;
  expires_at: number;
  resource: string;
}

export interface ProviderFileUploadTable {
  owner_key: string;
  upload_id: string;
  account: string;
  session_url: string;
  declared_bytes: number;
  created_at: number;
  expires_at: number;
}

export interface AccessMetaTable {
  id: number;
  store_id: string;
  revision: Int8;
}

export interface AccessKeyTable {
  key_id: string;
  key_type: string;
  name: string;
  description: string | null;
  status: string;
  owner_kind: string;
  owner_user_id: string | null;
  workspace_id: string | null;
  created_at: Timestamp;
  created_by_kind: string;
  created_by_id: string | null;
  updated_at: Timestamp;
  expires_at: NullableTimestamp;
  disabled_at: NullableTimestamp;
  revoked_at: NullableTimestamp;
  revoked_reason: string | null;
  allowed_models: NullableJsonb;
  grants: NullableJsonb;
  preset: string | null;
  limits: Jsonb;
  tags: Jsonb;
  extensions: Jsonb;
  held_by: NullableJsonb;
  record_revision: Int8;
}

export interface AccessKeySecretTable {
  key_id: string;
  generation: number;
  format: string;
  verifier: string | null;
  created_at: Timestamp;
  not_after: NullableTimestamp;
  retired_at: NullableTimestamp;
}

export interface AccessEntityTable {
  namespace: string;
  kind: string;
  id: string;
  unique_key: string | null;
  parent_id: string | null;
  status: string | null;
  body: Jsonb;
  record_revision: Int8;
  created_at: Timestamp;
  updated_at: Timestamp;
  deleted_at: NullableTimestamp;
}

export interface AccessChangeTable {
  revision: Int8;
  nonce: string;
  committed_at: Timestamp;
  entries: Jsonb;
}

export interface AccessKeyUsageTable {
  key_id: string;
  generation: number;
  last_used_at: Timestamp;
}

export interface AccessEphemeralTable {
  namespace: string;
  kind: string;
  id: string;
  parent_id: string | null;
  body: Jsonb;
  expires_at: Timestamp;
  version: Int8;
}

interface SpendTokenColumns {
  input_tokens: Int8;
  output_tokens: Int8;
  cached_input_tokens: Int8;
  cache_creation_input_tokens: Int8;
  reasoning_output_tokens: Int8;
}

export interface SpendCounterTable extends SpendTokenColumns {
  scope_kind: string;
  scope_id: string;
  window_kind: string;
  window_start: Int8;
  spent_nano_usd: Int8;
  calls: Int8;
  unpriced_calls: Int8;
  estimated_calls: Int8;
  updated_at: Int8;
}

export interface SpendModelCounterTable extends SpendTokenColumns {
  scope_kind: string;
  scope_id: string;
  day: Int8;
  provider: string;
  model: string;
  spent_nano_usd: Int8;
  calls: Int8;
  updated_at: Int8;
}

export interface SpendSettlementTable {
  settlement_id: string;
  kind: string;
  request_id: string | null;
  admitted_at: Int8;
  settled_at: Int8;
  scopes: Jsonb;
  windows: NullableJsonb;
  cost_nano_usd: Int8;
  pricing: string;
  provider: string | null;
  model: string | null;
  deployment_id: string | null;
  price_source: string | null;
  price_version: string | null;
  usage: NullableJsonb;
  usage_detail: NullableJsonb;
  reason_code: string | null;
  repriced_at: ColumnType<string | null, number | null, number | null>;
}

export interface AlertMarkTable {
  budget_id: string;
  scope_kind: string;
  scope_id: string;
  window_start: Int8;
  threshold: number;
  spent_nano_usd: Int8;
  window_end: NullableInt8;
  created_at: Int8;
}

export interface AlertTable {
  alert_id: string;
  created_at: Int8;
  observed_at: Int8;
  detected_by: string;
  budget_id: string;
  budget_window: string;
  window_start: Int8;
  window_end: NullableInt8;
  scope_kind: string;
  scope_id: string;
  threshold: number;
  crossed: Jsonb;
  budget_thresholds: Jsonb;
  spent_nano_usd: Int8;
  limit_nano_usd: Int8;
  // Written as 0 or 1, which Postgres reads as a boolean, so both stores share one row mapping.
  exhausted: ColumnType<boolean, 0 | 1, 0 | 1>;
  applies_via: string;
  target_kind: string;
  target: Jsonb;
  workspace_id: string | null;
  budget_workspace_id: string | null;
  key_owner_user_id: string | null;
  names: Jsonb;
}

export interface AlertDeliveryTable {
  delivery_id: string;
  alert_id: string;
  channel_id: string;
  channel_kind: string;
  recipient_kind: string;
  recipient: string;
  status: string;
  attempts: number;
  max_attempts: number;
  created_at: Int8;
  updated_at: Int8;
  next_attempt_at: Int8;
  claim_owner: string | null;
  claim_token: string | null;
  last_error: string | null;
  last_status: number | null;
  finished_at: NullableInt8;
}

export interface AlertReadTable {
  reader_id: string;
  alert_id: string;
  read_at: Int8;
}

export interface AlertMetaTable {
  id: number;
  installed_at: Int8;
}

export interface Database {
  aa_config_documents: ConfigDocumentTable;
  aa_journals: JournalTable;
  aa_control_events: ControlEventTable;
  aa_traces: TraceTable;
  aa_spans: SpanTable;
  aa_trace_events: TraceEventTable;
  aa_continuation_leases: ContinuationLeaseTable;
  aa_continuation_keys: ContinuationKeyTable;
  aa_response_continuations: ResponseContinuationTable;
  aa_response_continuation_reservations: ResponseContinuationReservationTable;
  aa_provider_files: ProviderFileTable;
  aa_provider_file_uploads: ProviderFileUploadTable;
  aa_access_meta: AccessMetaTable;
  aa_access_keys: AccessKeyTable;
  aa_access_key_secrets: AccessKeySecretTable;
  aa_access_entities: AccessEntityTable;
  aa_access_changes: AccessChangeTable;
  aa_access_key_usage: AccessKeyUsageTable;
  aa_access_ephemeral: AccessEphemeralTable;
  aa_spend_counters: SpendCounterTable;
  aa_spend_model_counters: SpendModelCounterTable;
  aa_spend_settlements: SpendSettlementTable;
  aa_alert_marks: AlertMarkTable;
  aa_alerts: AlertTable;
  aa_alert_deliveries: AlertDeliveryTable;
  aa_alert_reads: AlertReadTable;
  aa_alert_meta: AlertMetaTable;
}
