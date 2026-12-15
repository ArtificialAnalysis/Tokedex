// Artifact contracts are shared by their producers, readers and renderers.
// Persisted JSON remains the existing trust boundary; these declarations do
// not change the runtime validation or discard diagnostic fields.

import type { FidelityHeaderFinding } from "../run/types.ts";
import type { ClaudeCompactionDiagnostics } from "../clients/claude-session-diagnostics.ts";
import type { ClaudeSeedEvidence } from "../clients/claude-seed.ts";
import type { MatrixContract } from "../matrix/cells.ts";
import type { ReplayShard } from "../matrix/shards.ts";

export type Coordinates = {
  scenario: string;
  client: string;
  protocol: string;
  slug: string;
  fidelity: string;
  /** Serial fixture lifecycle coordinate, outside the ordinary matrix. */
  loss?: string;
  state?: string;
  /**
   * The providers the cell's requests pin the Group to, sent as the
   * gateway's provider pin header; absent for an unpinned cell.
   */
  providers?: readonly string[];
};
export type DispositionRow = Partial<Coordinates> & {
  classification: string;
  evidence_level?: string;
  evidence_kind?: string;
  provider_dispatched?: boolean | "unknown";
  reason?: string;
  status?: number | string | null;
  status_code?: number | string | null;
  http_status?: number | string | null;
  replay_fallback?: unknown[];
  request_model?: string;
  slug_binding?: string;
  target_runtime?: string;
  /** The target that served the row; a target-scoped rule matches only it. */
  target_kind?: string;
  fidelity_header?: FidelityHeaderFinding;
  /** Present on a compiled row an approved parity exception names. */
  parity_exception?: { approved_by: string; matched: boolean };
  /** The last error the target sent the cell, as its request-budget proxy saw it. */
  proxy_error_status?: number;
  proxy_error_code?: string;
  /** Whether any answer to the cell named a serving deployment. */
  serving_deployment_answered?: boolean;
  /** Each answer the cell's request-budget proxy saw, in order. */
  proxy_answers?: readonly Readonly<{
    /** Responses requested cached search with ordinary automatic selection. */
    cachedWebSearch?: true;
    /** This Chat request asked Copilot to summarize the session. */
    copilotSummary?: boolean;
    path: string;
    status: number;
    route?: Readonly<{ deployment?: string; fidelity_policy?: string }>;
    /** The policy the compiled Group admits on this answer's deployment. */
    admitted_fidelity_policy?: string;
    /**
     * The whole answer reached the client: through its body's end, or
     * through its success terminal when the client left there.
     */
    completed?: boolean;
    /** A 2xx answer's dialect terminal: success, an error frame, or neither. */
    terminal?: string;
    /** An error answer's whole decoded body, bounded. */
    error_body?: string;
    /** A whole 2xx Chat Completions answer's text presence and tool names. */
    output?: Readonly<{ text: boolean; tool_calls: readonly string[] }>;
  }>[];
  /** How many model requests (`/v1/...`) the client sent, answered or not. */
  proxy_model_requests?: number;
};
export type EvidenceRow = Coordinates &
  DispositionRow & {
    cell_id: string;
    outcome?: string;
    reason: string;
    run_id?: string;
    timestamp?: string;
    commit_sha?: string;
    phase?: string;
    boundary?: string;
    gateway_attempted?: boolean;
    supportability?: unknown;
    attempt?: number;
    serving_routes?: Route[];
    client_compaction_diagnostics?: ClaudeCompactionDiagnostics;
    client_seed?: ClaudeSeedEvidence;
  };
export type Route = {
  provider?: string;
  provider_model?: string;
  deployment?: string;
  strategy?: string;
  fidelity_policy?: string;
  fidelity_decision?: unknown;
  local_provider?: string;
};
export type RunScope = {
  name: string;
  shard?: ReplayShard;
  cell_count: number;
  filter_sha256: string;
  matrix_manifest_hash: string;
  matrix_contract?: MatrixContract;
  slug_source?: string;
  gate?: boolean;
  /** Present when a live record run left these slugs out. */
  live_excluded_slugs?: string[];
  /** Present when the run started its cells in another order than the matrix's. */
  cell_order?: string;
  /** Present when the run audited pins, with how many cells it ran report-only. */
  pin_audit?: boolean;
  report_only_cells?: number;
};
export type RunVerdict = {
  green: boolean;
  missing_cells: number;
  out_of_family_cells: number;
  replay_fallback_cells: number;
  coverage_debt_cells?: number;
  fidelity_header?: FidelityHeaderFinding;
  suite_exit?: number;
};
export type TargetRestart = {
  classification?: string;
  [field: string]: unknown;
};
export type RunDiagnostics = {
  target_restarts?: TargetRestart[];
  proxy_post_retries?: number;
  client_exit_hangs?: number;
};
export type RunStamp = {
  kind: string;
  target: string;
  scope?: RunScope;
  diagnostics?: RunDiagnostics;
  verdict?: RunVerdict;
};
export type RunManifest = {
  target_base_url?: string;
  target_kind?: string;
  commit_sha?: string;
  harness_commit_sha?: string;
  run_id?: string;
  compaction_test_context_window?: number;
  compaction_test_auto_compact_token_limit?: number;
  [field: string]: unknown;
};
export type RenderSummary = {
  completed_at?: string;
  recorded_cells?: number;
  total_cells?: number;
  green_cells?: number;
  unresolved_cells?: number;
  assertion_failures?: number;
};
export type Invocation = { filters?: { vitest_name_pattern?: string | null } };
export {};
