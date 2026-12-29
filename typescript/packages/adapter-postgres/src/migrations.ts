// Schema migrations, in code, run under a cluster-wide advisory lock so two
// replicas starting together apply them once. `auto` applies what is
// pending, `check` refuses to boot with pending migrations (the operator
// runs `tokedex-gateway migrate`), and `off` skips migration application.

import { Migrator, sql, type Kysely, type Migration, type MigrationProvider } from 'kysely';
import type { Database } from './schema.js';

export type MigrateMode = 'auto' | 'check' | 'off';

// One lock id for the whole gateway family, namespaced migrations included;
// `hashtext` keeps it stable across versions of this code.
const MIGRATION_LOCK_KEY = 'tokedex-gateway-migrations';

const MIGRATIONS: Readonly<Record<string, Migration>> = {
  '0001_state_tables': {
    async up(db) {
      await db.schema
        .createTable('aa_config_documents')
        .addColumn('name', 'text', (col) => col.primaryKey())
        .addColumn('document', 'text', (col) => col.notNull())
        .addColumn('revision', 'text', (col) => col.notNull())
        .addColumn('updated_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
        .execute();
      await db.schema
        .createTable('aa_journals')
        .addColumn('name', 'text', (col) => col.primaryKey())
        .addColumn('journal_id', 'text', (col) => col.notNull())
        .addColumn('node_id', 'text', (col) => col.notNull())
        .addColumn('generation', 'integer', (col) => col.notNull().defaultTo(1))
        .addColumn('last_sequence', 'bigint', (col) => col.notNull().defaultTo(0))
        .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
        .execute();
      await db.schema
        .createTable('aa_control_events')
        .addColumn('journal_name', 'text', (col) => col.notNull())
        .addColumn('sequence', 'bigint', (col) => col.notNull())
        .addColumn('recorded_at', 'timestamptz', (col) => col.notNull())
        .addColumn('record', 'text', (col) => col.notNull())
        .addPrimaryKeyConstraint('aa_control_events_pk', ['journal_name', 'sequence'])
        .execute();
      await db.schema
        .createTable('aa_traces')
        .addColumn('id', 'text', (col) => col.primaryKey())
        .addColumn('otel_trace_id', 'text')
        .addColumn('title', 'text', (col) => col.notNull())
        .addColumn('status', 'text', (col) => col.notNull())
        .addColumn('agent_name', 'text')
        .addColumn('project_id', 'text')
        .addColumn('project_name', 'text')
        .addColumn('endpoint', 'text')
        .addColumn('key_hash', 'text')
        .addColumn('key_label', 'text')
        .addColumn('started_at', 'text', (col) => col.notNull())
        .addColumn('ended_at', 'text')
        .addColumn('tags_json', 'jsonb', (col) => col.notNull().defaultTo(sql`'[]'::jsonb`))
        .addColumn('capture_text', 'integer', (col) => col.notNull().defaultTo(0))
        .execute();
      await db.schema.createIndex('aa_traces_started_at_id').on('aa_traces').columns(['started_at desc', 'id desc']).execute();
      await db.schema.createIndex('aa_traces_tags').on('aa_traces').using('gin').column('tags_json').execute();
      await db.schema
        .createTable('aa_spans')
        .addColumn('id', 'text', (col) => col.primaryKey())
        .addColumn('trace_id', 'text', (col) => col.notNull())
        .addColumn('provider', 'text', (col) => col.notNull())
        .addColumn('model', 'text', (col) => col.notNull())
        .addColumn('agent_name', 'text')
        .addColumn('project_id', 'text')
        .addColumn('project_name', 'text')
        .addColumn('endpoint', 'text', (col) => col.notNull())
        .addColumn('status', 'text', (col) => col.notNull())
        .addColumn('key_hash', 'text')
        .addColumn('key_label', 'text')
        .addColumn('started_at', 'text', (col) => col.notNull())
        .addColumn('ended_at', 'text')
        .addColumn('duration_ms', 'integer')
        .addColumn('finish_reason', 'text')
        .addColumn('input_tokens', 'bigint', (col) => col.notNull().defaultTo(0))
        .addColumn('output_tokens', 'bigint', (col) => col.notNull().defaultTo(0))
        .addColumn('total_tokens', 'bigint', (col) => col.notNull().defaultTo(0))
        .addColumn('cached_input_tokens', 'bigint', (col) => col.notNull().defaultTo(0))
        .addColumn('cache_creation_input_tokens', 'bigint', (col) => col.notNull().defaultTo(0))
        .addColumn('reasoning_output_tokens', 'bigint', (col) => col.notNull().defaultTo(0))
        .addColumn('cost_usd', 'double precision', (col) => col.notNull().defaultTo(0))
        .addColumn('tool_calls', 'integer', (col) => col.notNull().defaultTo(0))
        .addColumn('tool_call_names_json', 'jsonb')
        .addColumn('request_shape_json', 'jsonb')
        .addColumn('tags_json', 'jsonb', (col) => col.notNull().defaultTo(sql`'[]'::jsonb`))
        .addColumn('error_message', 'text')
        .addColumn('error_type', 'text')
        .addColumn('error_http_status', 'integer')
        .addColumn('error_code', 'text')
        .addColumn('error_retryable', 'integer')
        .addColumn('capture_text', 'integer', (col) => col.notNull().defaultTo(0))
        .addColumn('request_json', 'text')
        .addColumn('response_json', 'text')
        .execute();
      await db.schema.createIndex('aa_spans_trace_id').on('aa_spans').column('trace_id').execute();
      await db.schema.createIndex('aa_spans_provider').on('aa_spans').column('provider').execute();
      await db.schema.createIndex('aa_spans_model').on('aa_spans').column('model').execute();
      await db.schema.createIndex('aa_spans_started_at').on('aa_spans').column('started_at').execute();
      await db.schema.createIndex('aa_spans_tags').on('aa_spans').using('gin').column('tags_json').execute();
      await db.schema
        .createTable('aa_trace_events')
        .addColumn('id', 'bigserial', (col) => col.primaryKey())
        .addColumn('span_id', 'text', (col) => col.notNull())
        .addColumn('trace_id', 'text', (col) => col.notNull())
        .addColumn('at', 'text', (col) => col.notNull())
        .addColumn('stage', 'text', (col) => col.notNull())
        .addColumn('provider', 'text', (col) => col.notNull())
        .addColumn('model', 'text', (col) => col.notNull())
        .addColumn('data_json', 'text')
        .execute();
      await db.schema.createIndex('aa_trace_events_span_id').on('aa_trace_events').column('span_id').execute();
      await db.schema.createIndex('aa_trace_events_trace_id').on('aa_trace_events').column('trace_id').execute();
      await db.schema
        .createTable('aa_continuation_leases')
        .addColumn('lease_id', 'text', (col) => col.primaryKey())
        .addColumn('owner_key', 'text', (col) => col.notNull())
        .addColumn('public_model_group', 'text', (col) => col.notNull())
        .addColumn('lease_json', 'text', (col) => col.notNull())
        .addColumn('expires_at', 'bigint', (col) => col.notNull())
        .execute();
      await db.schema.createIndex('aa_continuation_leases_expiry').on('aa_continuation_leases').column('expires_at').execute();
      await db.schema
        .createTable('aa_continuation_keys')
        .addColumn('owner_key', 'text', (col) => col.notNull())
        .addColumn('public_model_group', 'text', (col) => col.notNull())
        .addColumn('lookup_key', 'text', (col) => col.notNull())
        .addColumn('lease_id', 'text', (col) => col.notNull())
        .addColumn('key_json', 'text', (col) => col.notNull())
        .addPrimaryKeyConstraint('aa_continuation_keys_pk', ['owner_key', 'public_model_group', 'lookup_key'])
        .execute();
      await db.schema.createIndex('aa_continuation_keys_lease').on('aa_continuation_keys').column('lease_id').execute();
      await db.schema
        .createTable('aa_response_continuations')
        .addColumn('owner_key', 'text', (col) => col.notNull())
        .addColumn('response_id', 'text', (col) => col.notNull())
        .addColumn('expires_at', 'bigint', (col) => col.notNull())
        .addColumn('record', 'text', (col) => col.notNull())
        .addPrimaryKeyConstraint('aa_response_continuations_pk', ['owner_key', 'response_id'])
        .execute();
      await db.schema.createIndex('aa_response_continuations_expiry').on('aa_response_continuations').column('expires_at').execute();
    },
    async down(db) {
      for (const table of [
        'aa_response_continuations',
        'aa_continuation_keys',
        'aa_continuation_leases',
        'aa_trace_events',
        'aa_spans',
        'aa_traces',
        'aa_control_events',
        'aa_journals',
        'aa_config_documents',
      ]) {
        await db.schema.dropTable(table).ifExists().execute();
      }
    },
  },
  '0002_nullable_observability_usage': {
    async up(db) {
      for (const column of [
        'input_tokens', 'output_tokens', 'total_tokens', 'cached_input_tokens',
        'cache_creation_input_tokens', 'reasoning_output_tokens', 'cost_usd',
      ]) {
        await db.schema.alterTable('aa_spans').alterColumn(column, (col) => col.dropNotNull()).execute();
        await sql.raw(`ALTER TABLE aa_spans ALTER COLUMN ${column} DROP DEFAULT`).execute(db);
      }
    },
    async down() {
      // A downgrade cannot safely manufacture values for unknown historical
      // usage, so it deliberately leaves the additive nullable representation.
    },
  },
  // Keep this shipped constraint historical. 0005 widens its closed error-pair
  // list for existing databases.
  '0003_providerless_gateway_request_outcomes': {
    async up(db) {
      await db.schema.alterTable('aa_spans').addColumn('kind', 'text', (col) => col.notNull().defaultTo('provider_call')).execute();
      await db.schema.alterTable('aa_spans').alterColumn('provider', (col) => col.dropNotNull()).execute();
      await db.schema.alterTable('aa_spans').alterColumn('model', (col) => col.dropNotNull()).execute();
      await sql.raw(`ALTER TABLE aa_spans ADD CONSTRAINT aa_spans_kind_shape CHECK (
        (kind = 'provider_call' AND provider IS NOT NULL AND model IS NOT NULL) OR
        (kind = 'gateway_request_outcome' AND provider IS NULL AND model IS NULL AND status = 'error' AND
         finish_reason IS NULL AND input_tokens IS NULL AND output_tokens IS NULL AND total_tokens IS NULL AND
         cached_input_tokens IS NULL AND cache_creation_input_tokens IS NULL AND reasoning_output_tokens IS NULL AND
         cost_usd IS NULL AND tool_calls = 0 AND tool_call_names_json IS NULL AND request_shape_json IS NULL AND
         capture_text = 0 AND request_json IS NULL AND response_json IS NULL AND error_message IS NULL AND
         error_http_status IS NOT NULL AND error_code IS NOT NULL AND error_type = 'compiled_gateway' AND (
           (error_code = 'invalid_request' AND error_http_status = 400) OR
           (error_code = 'authentication_failed' AND error_http_status = 401) OR
           (error_code = 'permission_denied' AND error_http_status = 403) OR
           (error_code = 'not_found' AND error_http_status = 404) OR
           (error_code = 'payload_too_large' AND error_http_status = 413) OR
           (error_code = 'unsupported' AND error_http_status = 422) OR
           (error_code = 'rate_limited' AND error_http_status = 429) OR
           (error_code = 'internal_error' AND error_http_status = 500) OR
           (error_code = 'invalid_upstream_response' AND error_http_status = 502) OR
           (error_code = 'unavailable' AND error_http_status = 503) OR
           (error_code = 'timeout' AND error_http_status = 504)
         ))
      )`).execute(db);
    },
    async down() {
      // A downgrade cannot honestly invent provider/model identities for a
      // providerless outcome, so it deliberately preserves the additive shape.
    },
  },
  // Response continuation write reservations: capacity a compiled replica
  // holds between promising `store: true` and writing the record it
  // promised. A row here counts against the retention ceilings exactly as a
  // record does, and is swept on the same expiry.
  '0004_response_continuation_reservations': {
    async up(db) {
      await db.schema
        .createTable('aa_response_continuation_reservations')
        .addColumn('reservation_id', 'text', (col) => col.primaryKey())
        .addColumn('owner_key', 'text', (col) => col.notNull())
        .addColumn('maximum_bytes', 'bigint', (col) => col.notNull())
        .addColumn('expires_at', 'bigint', (col) => col.notNull())
        .execute();
      await db.schema
        .createIndex('aa_response_continuation_reservations_owner')
        .on('aa_response_continuation_reservations')
        .column('owner_key')
        .execute();
      await db.schema
        .createIndex('aa_response_continuation_reservations_expiry')
        .on('aa_response_continuation_reservations')
        .column('expires_at')
        .execute();
    },
    async down(db) {
      await db.schema.dropTable('aa_response_continuation_reservations').ifExists().execute();
    },
  },
  '0005_provider_configuration_gateway_outcomes': {
    async up(db) {
      await sql.raw('ALTER TABLE aa_spans DROP CONSTRAINT aa_spans_kind_shape').execute(db);
      await sql.raw(`ALTER TABLE aa_spans ADD CONSTRAINT aa_spans_kind_shape CHECK (
        (kind = 'provider_call' AND provider IS NOT NULL AND model IS NOT NULL) OR
        (kind = 'gateway_request_outcome' AND provider IS NULL AND model IS NULL AND status = 'error' AND
         finish_reason IS NULL AND input_tokens IS NULL AND output_tokens IS NULL AND total_tokens IS NULL AND
         cached_input_tokens IS NULL AND cache_creation_input_tokens IS NULL AND reasoning_output_tokens IS NULL AND
         cost_usd IS NULL AND tool_calls = 0 AND tool_call_names_json IS NULL AND request_shape_json IS NULL AND
         capture_text = 0 AND request_json IS NULL AND response_json IS NULL AND error_message IS NULL AND
         error_http_status IS NOT NULL AND error_code IS NOT NULL AND error_type = 'compiled_gateway' AND (
           (error_code = 'invalid_request' AND error_http_status = 400) OR
           (error_code = 'authentication_failed' AND error_http_status = 401) OR
           (error_code = 'permission_denied' AND error_http_status = 403) OR
           (error_code = 'not_found' AND error_http_status = 404) OR
           (error_code = 'payload_too_large' AND error_http_status = 413) OR
           (error_code = 'unsupported' AND error_http_status = 422) OR
           (error_code = 'rate_limited' AND error_http_status = 429) OR
           (error_code = 'internal_error' AND error_http_status = 500) OR
           (error_code = 'provider_configuration_error' AND error_http_status = 502) OR
           (error_code = 'invalid_upstream_response' AND error_http_status = 502) OR
           (error_code = 'unavailable' AND error_http_status = 503) OR
           (error_code = 'timeout' AND error_http_status = 504)
         ))
      )`).execute(db);
    },
    async down() {
      // Downgrade would make stored provider_configuration_error outcomes
      // invalid, so it deliberately preserves the widened representation.
    },
  },
  // Usage attribution: the authenticated key's id, its owner, its container
  // and its owner kind. Only user management records them, so every existing
  // row reads unattributed, and the partial indexes skip those rows. An
  // attributed span names its key and principal kind, as the write boundary
  // requires. The limit refusals join the closed outcome pair list.
  '0006_usage_attribution': {
    async up(db) {
      await db.schema
        .alterTable('aa_spans')
        .addColumn('key_id', 'text')
        .addColumn('user_id', 'text')
        .addColumn('workspace_id', 'text')
        .addColumn('principal_kind', 'text')
        .execute();
      await sql.raw(`ALTER TABLE aa_spans ADD CONSTRAINT aa_spans_attribution_shape CHECK (CASE
        WHEN key_id IS NULL THEN user_id IS NULL AND workspace_id IS NULL AND principal_kind IS NULL
        ELSE COALESCE(principal_kind IN ('personal', 'service', 'none'), false)
      END)`).execute(db);
      for (const column of ['key_id', 'user_id', 'workspace_id']) {
        await sql.raw(`CREATE INDEX aa_spans_${column}_started_at ON aa_spans (${column}, started_at) WHERE ${column} IS NOT NULL`).execute(db);
      }
      await sql.raw('ALTER TABLE aa_spans DROP CONSTRAINT aa_spans_kind_shape').execute(db);
      await sql.raw(`ALTER TABLE aa_spans ADD CONSTRAINT aa_spans_kind_shape CHECK (
        (kind = 'provider_call' AND provider IS NOT NULL AND model IS NOT NULL) OR
        (kind = 'gateway_request_outcome' AND provider IS NULL AND model IS NULL AND status = 'error' AND
         finish_reason IS NULL AND input_tokens IS NULL AND output_tokens IS NULL AND total_tokens IS NULL AND
         cached_input_tokens IS NULL AND cache_creation_input_tokens IS NULL AND reasoning_output_tokens IS NULL AND
         cost_usd IS NULL AND tool_calls = 0 AND tool_call_names_json IS NULL AND request_shape_json IS NULL AND
         capture_text = 0 AND request_json IS NULL AND response_json IS NULL AND error_message IS NULL AND
         error_http_status IS NOT NULL AND error_code IS NOT NULL AND error_type = 'compiled_gateway' AND (
           (error_code = 'invalid_request' AND error_http_status = 400) OR
           (error_code = 'authentication_failed' AND error_http_status = 401) OR
           (error_code = 'budget_exceeded' AND error_http_status = 402) OR
           (error_code = 'permission_denied' AND error_http_status = 403) OR
           (error_code = 'price_unavailable' AND error_http_status = 403) OR
           (error_code = 'not_found' AND error_http_status = 404) OR
           (error_code = 'payload_too_large' AND error_http_status = 413) OR
           (error_code = 'unsupported' AND error_http_status = 422) OR
           (error_code = 'rate_limited' AND error_http_status = 429) OR
           (error_code = 'internal_error' AND error_http_status = 500) OR
           (error_code = 'provider_configuration_error' AND error_http_status = 502) OR
           (error_code = 'invalid_upstream_response' AND error_http_status = 502) OR
           (error_code = 'unavailable' AND error_http_status = 503) OR
           (error_code = 'timeout' AND error_http_status = 504)
         ))
      )`).execute(db);
    },
    async down() {
      // Downgrade would make stored limit refusals and attributed spans
      // invalid, so it deliberately preserves the widened representation.
    },
  },
  '0007_observability_sessions': {
    async up(db) {
      // A trace the gateway grouped into a session says where the grouping
      // came from, the id its client gave it, and whose session it is;
      // existing traces read ungrouped.
      await db.schema.alterTable('aa_traces').addColumn('session_source', 'text').addColumn('client_trajectory_id', 'text').addColumn('session_principal', 'text').execute();
    },
    async down(db) {
      await db.schema.alterTable('aa_traces').dropColumn('session_source').dropColumn('client_trajectory_id').dropColumn('session_principal').execute();
    },
  },
  '0008_gateway_error_cause': {
    async up(db) {
      // Where a gateway `internal_error` was thrown: class, first in-repo
      // frame and frame hash; earlier rows read without a cause.
      await db.schema.alterTable('aa_spans').addColumn('error_cause_class', 'text').addColumn('error_check', 'text').addColumn('error_fingerprint', 'text').execute();
    },
    async down(db) {
      await db.schema.alterTable('aa_spans').dropColumn('error_cause_class').dropColumn('error_check').dropColumn('error_fingerprint').execute();
    },
  },
  '0009_public_error_registry_outcomes': {
    async up(db) {
      // The public error registry's codes join the closed outcome pairs.
      // Earlier pairs stay admitted and no row is relabelled: one old code
      // stands for several of today's.
      await sql.raw('ALTER TABLE aa_spans DROP CONSTRAINT aa_spans_kind_shape').execute(db);
      await sql.raw(`ALTER TABLE aa_spans ADD CONSTRAINT aa_spans_kind_shape CHECK (
        (kind = 'provider_call' AND provider IS NOT NULL AND model IS NOT NULL) OR
        (kind = 'gateway_request_outcome' AND provider IS NULL AND model IS NULL AND status = 'error' AND
         finish_reason IS NULL AND input_tokens IS NULL AND output_tokens IS NULL AND total_tokens IS NULL AND
         cached_input_tokens IS NULL AND cache_creation_input_tokens IS NULL AND reasoning_output_tokens IS NULL AND
         cost_usd IS NULL AND tool_calls = 0 AND tool_call_names_json IS NULL AND request_shape_json IS NULL AND
         capture_text = 0 AND request_json IS NULL AND response_json IS NULL AND error_message IS NULL AND
         error_http_status IS NOT NULL AND error_code IS NOT NULL AND error_type = 'compiled_gateway' AND (
           (error_code = 'invalid_request' AND error_http_status = 400) OR
           (error_code = 'invalid_json' AND error_http_status = 400) OR
           (error_code = 'previous_response_unsupported' AND error_http_status = 400) OR
           (error_code = 'authentication_failed' AND error_http_status = 401) OR
           (error_code = 'invalid_api_key' AND error_http_status = 401) OR
           (error_code = 'budget_exceeded' AND error_http_status = 402) OR
           (error_code = 'permission_denied' AND error_http_status = 403) OR
           (error_code = 'price_unavailable' AND error_http_status = 403) OR
           (error_code = 'not_found' AND error_http_status = 404) OR
           (error_code = 'model_not_found' AND error_http_status = 404) OR
           (error_code = 'previous_response_not_found' AND error_http_status = 404) OR
           (error_code = 'write_conflict' AND error_http_status = 409) OR
           (error_code = 'payload_too_large' AND error_http_status = 413) OR
           (error_code = 'request_too_large' AND error_http_status = 413) OR
           (error_code = 'continuation_too_large' AND error_http_status = 413) OR
           (error_code = 'continuation_ceiling_reached' AND error_http_status = 413) OR
           (error_code = 'unsupported' AND error_http_status = 422) OR
           (error_code = 'rate_limited' AND error_http_status = 429) OR
           (error_code = 'internal_error' AND error_http_status = 500) OR
           (error_code = 'configuration_error' AND error_http_status = 500) OR
           (error_code = 'fidelity_report_unavailable' AND error_http_status = 500) OR
           (error_code = 'provider_configuration_error' AND error_http_status = 502) OR
           (error_code = 'invalid_upstream_response' AND error_http_status = 502) OR
           (error_code = 'unavailable' AND error_http_status = 503) OR
           (error_code = 'provider_unavailable' AND error_http_status = 503) OR
           (error_code = 'continuation_capacity' AND error_http_status = 503) OR
           (error_code = 'continuation_unavailable' AND error_http_status = 503) OR
           (error_code = 'limits_unavailable' AND error_http_status = 503) OR
           (error_code = 'timeout' AND error_http_status = 504) OR
           (error_code = 'provider_timeout' AND error_http_status = 504)
         ))
      )`).execute(db);
    },
    async down() {
      // Downgrade would make stored registry outcomes invalid, so it
      // deliberately preserves the widened representation.
    },
  },
  '0010_requested_model': {
    async up(db) {
      await db.schema.alterTable('aa_spans').addColumn('requested_model', 'text').execute();
      await sql`CREATE INDEX aa_spans_requested_model ON aa_spans(requested_model) WHERE requested_model IS NOT NULL`.execute(db);
    },
    async down(db) {
      await db.schema.alterTable('aa_spans').dropColumn('requested_model').execute();
    },
  },
  '0011_provider_files': {
    async up(db) {
      await db.schema
        .createTable('aa_provider_files')
        .addColumn('owner_key', 'text', (col) => col.notNull())
        .addColumn('name', 'text', (col) => col.notNull())
        .addColumn('account', 'text', (col) => col.notNull())
        .addColumn('size_bytes', 'bigint', (col) => col.notNull())
        .addColumn('created_at', 'bigint', (col) => col.notNull())
        .addColumn('expires_at', 'bigint', (col) => col.notNull())
        .addColumn('resource', 'text', (col) => col.notNull())
        .addPrimaryKeyConstraint('aa_provider_files_pk', ['owner_key', 'name'])
        .execute();
      await db.schema.createIndex('aa_provider_files_listing').on('aa_provider_files').columns(['owner_key', 'created_at', 'name']).execute();
      await db.schema.createIndex('aa_provider_files_expiry').on('aa_provider_files').column('expires_at').execute();
      await db.schema
        .createTable('aa_provider_file_uploads')
        .addColumn('owner_key', 'text', (col) => col.notNull())
        .addColumn('upload_id', 'text', (col) => col.notNull())
        .addColumn('account', 'text', (col) => col.notNull())
        .addColumn('session_url', 'text', (col) => col.notNull())
        .addColumn('declared_bytes', 'bigint', (col) => col.notNull())
        .addColumn('created_at', 'bigint', (col) => col.notNull())
        .addColumn('expires_at', 'bigint', (col) => col.notNull())
        .addPrimaryKeyConstraint('aa_provider_file_uploads_pk', ['owner_key', 'upload_id'])
        .execute();
      await db.schema.createIndex('aa_provider_file_uploads_expiry').on('aa_provider_file_uploads').column('expires_at').execute();
    },
    async down(db) {
      await db.schema.dropTable('aa_provider_file_uploads').ifExists().execute();
      await db.schema.dropTable('aa_provider_files').ifExists().execute();
    },
  },
  '0012_router_unavailable_outcome': {
    async up(db) {
      // `router_unavailable` joins the closed outcome pairs; every earlier
      // pair stays admitted.
      await sql.raw('ALTER TABLE aa_spans DROP CONSTRAINT aa_spans_kind_shape').execute(db);
      await sql.raw(`ALTER TABLE aa_spans ADD CONSTRAINT aa_spans_kind_shape CHECK (
        (kind = 'provider_call' AND provider IS NOT NULL AND model IS NOT NULL) OR
        (kind = 'gateway_request_outcome' AND provider IS NULL AND model IS NULL AND status = 'error' AND
         finish_reason IS NULL AND input_tokens IS NULL AND output_tokens IS NULL AND total_tokens IS NULL AND
         cached_input_tokens IS NULL AND cache_creation_input_tokens IS NULL AND reasoning_output_tokens IS NULL AND
         cost_usd IS NULL AND tool_calls = 0 AND tool_call_names_json IS NULL AND request_shape_json IS NULL AND
         capture_text = 0 AND request_json IS NULL AND response_json IS NULL AND error_message IS NULL AND
         error_http_status IS NOT NULL AND error_code IS NOT NULL AND error_type = 'compiled_gateway' AND (
           (error_code = 'invalid_request' AND error_http_status = 400) OR
           (error_code = 'invalid_json' AND error_http_status = 400) OR
           (error_code = 'previous_response_unsupported' AND error_http_status = 400) OR
           (error_code = 'authentication_failed' AND error_http_status = 401) OR
           (error_code = 'invalid_api_key' AND error_http_status = 401) OR
           (error_code = 'budget_exceeded' AND error_http_status = 402) OR
           (error_code = 'permission_denied' AND error_http_status = 403) OR
           (error_code = 'price_unavailable' AND error_http_status = 403) OR
           (error_code = 'not_found' AND error_http_status = 404) OR
           (error_code = 'model_not_found' AND error_http_status = 404) OR
           (error_code = 'previous_response_not_found' AND error_http_status = 404) OR
           (error_code = 'write_conflict' AND error_http_status = 409) OR
           (error_code = 'payload_too_large' AND error_http_status = 413) OR
           (error_code = 'request_too_large' AND error_http_status = 413) OR
           (error_code = 'continuation_too_large' AND error_http_status = 413) OR
           (error_code = 'continuation_ceiling_reached' AND error_http_status = 413) OR
           (error_code = 'unsupported' AND error_http_status = 422) OR
           (error_code = 'rate_limited' AND error_http_status = 429) OR
           (error_code = 'internal_error' AND error_http_status = 500) OR
           (error_code = 'configuration_error' AND error_http_status = 500) OR
           (error_code = 'fidelity_report_unavailable' AND error_http_status = 500) OR
           (error_code = 'provider_configuration_error' AND error_http_status = 502) OR
           (error_code = 'invalid_upstream_response' AND error_http_status = 502) OR
           (error_code = 'unavailable' AND error_http_status = 503) OR
           (error_code = 'provider_unavailable' AND error_http_status = 503) OR
           (error_code = 'router_unavailable' AND error_http_status = 503) OR
           (error_code = 'continuation_capacity' AND error_http_status = 503) OR
           (error_code = 'continuation_unavailable' AND error_http_status = 503) OR
           (error_code = 'limits_unavailable' AND error_http_status = 503) OR
           (error_code = 'timeout' AND error_http_status = 504) OR
           (error_code = 'provider_timeout' AND error_http_status = 504)
         ))
      )`).execute(db);
    },
    async down() {
      // Downgrade would make stored router outcomes invalid, so it
      // deliberately preserves the widened representation.
    },
  },
  '0013_provider_not_served_outcome': {
    async up(db) {
      // `provider_not_served`, a request whose own provider pin nothing can
      // serve, joins the closed outcome pairs; every earlier pair stays admitted.
      await sql.raw('ALTER TABLE aa_spans DROP CONSTRAINT aa_spans_kind_shape').execute(db);
      await sql.raw(`ALTER TABLE aa_spans ADD CONSTRAINT aa_spans_kind_shape CHECK (
        (kind = 'provider_call' AND provider IS NOT NULL AND model IS NOT NULL) OR
        (kind = 'gateway_request_outcome' AND provider IS NULL AND model IS NULL AND status = 'error' AND
         finish_reason IS NULL AND input_tokens IS NULL AND output_tokens IS NULL AND total_tokens IS NULL AND
         cached_input_tokens IS NULL AND cache_creation_input_tokens IS NULL AND reasoning_output_tokens IS NULL AND
         cost_usd IS NULL AND tool_calls = 0 AND tool_call_names_json IS NULL AND request_shape_json IS NULL AND
         capture_text = 0 AND request_json IS NULL AND response_json IS NULL AND error_message IS NULL AND
         error_http_status IS NOT NULL AND error_code IS NOT NULL AND error_type = 'compiled_gateway' AND (
           (error_code = 'invalid_request' AND error_http_status = 400) OR
           (error_code = 'invalid_json' AND error_http_status = 400) OR
           (error_code = 'previous_response_unsupported' AND error_http_status = 400) OR
           (error_code = 'authentication_failed' AND error_http_status = 401) OR
           (error_code = 'invalid_api_key' AND error_http_status = 401) OR
           (error_code = 'budget_exceeded' AND error_http_status = 402) OR
           (error_code = 'permission_denied' AND error_http_status = 403) OR
           (error_code = 'price_unavailable' AND error_http_status = 403) OR
           (error_code = 'not_found' AND error_http_status = 404) OR
           (error_code = 'model_not_found' AND error_http_status = 404) OR
           (error_code = 'previous_response_not_found' AND error_http_status = 404) OR
           (error_code = 'write_conflict' AND error_http_status = 409) OR
           (error_code = 'payload_too_large' AND error_http_status = 413) OR
           (error_code = 'request_too_large' AND error_http_status = 413) OR
           (error_code = 'continuation_too_large' AND error_http_status = 413) OR
           (error_code = 'continuation_ceiling_reached' AND error_http_status = 413) OR
           (error_code = 'unsupported' AND error_http_status = 422) OR
           (error_code = 'provider_not_served' AND error_http_status = 422) OR
           (error_code = 'rate_limited' AND error_http_status = 429) OR
           (error_code = 'internal_error' AND error_http_status = 500) OR
           (error_code = 'configuration_error' AND error_http_status = 500) OR
           (error_code = 'fidelity_report_unavailable' AND error_http_status = 500) OR
           (error_code = 'provider_configuration_error' AND error_http_status = 502) OR
           (error_code = 'invalid_upstream_response' AND error_http_status = 502) OR
           (error_code = 'unavailable' AND error_http_status = 503) OR
           (error_code = 'provider_unavailable' AND error_http_status = 503) OR
           (error_code = 'router_unavailable' AND error_http_status = 503) OR
           (error_code = 'continuation_capacity' AND error_http_status = 503) OR
           (error_code = 'continuation_unavailable' AND error_http_status = 503) OR
           (error_code = 'limits_unavailable' AND error_http_status = 503) OR
           (error_code = 'timeout' AND error_http_status = 504) OR
           (error_code = 'provider_timeout' AND error_http_status = 504)
         ))
      )`).execute(db);
    },
    async down() {
      // Downgrade would make stored pin refusals invalid, so it
      // deliberately preserves the widened representation.
    },
  },
};

class InCodeMigrationProvider implements MigrationProvider {
  async getMigrations(): Promise<Record<string, Migration>> {
    return MIGRATIONS;
  }
}

export interface MigrationStatus {
  readonly applied: ReadonlyArray<string>;
  readonly pending: ReadonlyArray<string>;
}

/** One migration history on a given connection: the main list, or a namespace's. */
export type MigratorFactory = (db: Kysely<Database>) => Migrator;

const mainMigrator = (schema: string): MigratorFactory => (db) => new Migrator({ db, provider: new InCodeMigrationProvider(), migrationTableSchema: schema });

export async function migratorStatus(migrator: Migrator): Promise<MigrationStatus> {
  const migrations = await migrator.getMigrations();
  return {
    applied: migrations.filter((migration) => migration.executedAt !== undefined).map((migration) => migration.name),
    pending: migrations.filter((migration) => migration.executedAt === undefined).map((migration) => migration.name),
  };
}

export async function migrationStatus(db: Kysely<Database>, schema: string): Promise<MigrationStatus> {
  return migratorStatus(mainMigrator(schema)(db));
}

export class PendingMigrationsError extends Error {
  constructor(readonly pending: ReadonlyArray<string>) {
    super(`the database schema is behind this gateway: pending migration(s) ${pending.join(', ')}. Run \`tokedex-gateway migrate\`, or set TOKEDEX_DATABASE_MIGRATE=auto to apply them at boot.`);
    this.name = 'PendingMigrationsError';
  }
}

/**
 * Apply or verify the schema. The advisory lock is session-scoped on one
 * pinned connection and held across the whole run, so concurrent replicas
 * serialize; each migration still runs in its own transaction.
 */
export async function runMigrations(db: Kysely<Database>, schema: string, mode: MigrateMode): Promise<MigrationStatus> {
  return runMigrationHistory(db, schema, mode, mainMigrator(schema), '');
}

/**
 * `runMigrations` for any history: the namespaced ones share its modes and
 * its lock. `pendingPrefix` goes before each name a refusal reports.
 */
export async function runMigrationHistory(db: Kysely<Database>, schema: string, mode: MigrateMode, migrator: MigratorFactory, pendingPrefix: string): Promise<MigrationStatus> {
  const refusePending = (status: MigrationStatus): MigrationStatus => {
    if (status.pending.length > 0) throw new PendingMigrationsError(status.pending.map((name) => `${pendingPrefix}${name}`));
    return status;
  };
  if (mode === 'off') return refusePending(await migratorStatus(migrator(db)));
  return db.connection().execute(async (pinned) => {
    await sql`SELECT pg_advisory_lock(hashtext(${MIGRATION_LOCK_KEY}))`.execute(pinned);
    try {
      // Everything under the lock runs on the pinned connection: a second
      // pool checkout here would wait forever behind it on a pool of one.
      // The schema is created under it too, because two concurrent
      // `CREATE SCHEMA IF NOT EXISTS` can both find it missing, and the later
      // one then fails on pg_namespace's unique index.
      await sql`CREATE SCHEMA IF NOT EXISTS ${sql.id(schema)}`.execute(pinned);
      if (mode === 'check') return refusePending(await migratorStatus(migrator(pinned)));
      const { error } = await migrator(pinned).migrateToLatest();
      if (error !== undefined) throw error instanceof Error ? error : new Error(String(error));
      return await migratorStatus(migrator(pinned));
    } finally {
      await sql`SELECT pg_advisory_unlock(hashtext(${MIGRATION_LOCK_KEY}))`.execute(pinned);
    }
  });
}
