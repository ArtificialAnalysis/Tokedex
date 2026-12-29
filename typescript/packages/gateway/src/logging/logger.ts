import type { UpstreamErrorBody, Usage } from '@tokedex/core';
import type { CompiledServingKey, NativeBatchDiagnostic } from '@tokedex/engine';

/** One inference attempt, including failures before a credential could sign. */
export interface ProviderKeyAttemptRecord {
  readonly attempt: number;
  readonly providerKey?: CompiledServingKey;
  readonly outcome: 'completed' | 'failed' | 'cancelled';
}

// Per-request structured log line. Metadata ONLY — no prompt or completion
// text ever enters this record from our side, so stdout logs are safe to ship
// to any collector. The one upstream-authored field is `error.upstream`: a
// provider's own error body, scrubbed of the credentials we sent and bounded
// to 2 KiB. It CAN contain fragments of the caller's request text — prompt,
// tool or parameter values — that the provider echoed in its error (an
// invalid-argument message quoting the offending field, say). Treat a log
// line with `error.upstream` as carrying request content.
// `usage` is omitted for error responses that never reached a provider.
export interface RequestLogEntry {
  readonly providerKeyAttempts?: readonly ProviderKeyAttemptRecord[];
  readonly tags?: readonly 'continuation.unleased_served'[];
  readonly id: string;
  readonly route: string;
  readonly model: string;
  /** Omitted when no provider identity was safely admitted for the request. */
  readonly provider?: string;
  readonly status: number;
  readonly latencyMs: number;
  readonly stream: boolean;
  /**
   * Sealed compiled Group identity, never a caller-supplied model string. For
   * a ModelGroup address it is the DeploymentGroup that served.
   */
  readonly groupId?: string;
  /** The sealed ModelGroup the request addressed, when it addressed one. */
  readonly modelGroupId?: string;
  /** Each candidate's closed refusal code, when no ModelGroup candidate admitted the request. */
  readonly modelGroupRefusals?: readonly { readonly groupId: string; readonly code: string }[];
  /**
   * Diagnostic (`modelGroupAdmissionLog`), on a ModelGroup request only:
   * each candidate's admission, with a closed refusal code or the admitted
   * deployments and their projection codes, before readiness and dispatch.
   * Never reason text.
   */
  readonly modelGroupAdmissions?: readonly { readonly groupId: string; readonly admitted: boolean; readonly code?: string; readonly members?: readonly { readonly deploymentId: string; readonly degradations: readonly string[] }[] }[];
  /**
   * Diagnostic (`modelGroupAdmissionLog`), on a ModelGroup request only: the
   * sha256 of what admission reads, the method, path, fidelity policy and
   * body bytes. It lets the endpoint harness tie `modelGroupAdmissions` to
   * the request it sent; neither ever reaches a response.
   */
  readonly requestDigest?: string;
  /** The installed reviewed metadata a cost or quality ModelGroup ranked by. */
  readonly modelMetadataRevision?: string;
  /** Sealed deployment selected by the compiled Engine, when one was reached. */
  readonly deploymentId?: string;
  readonly usage?: Pick<Usage, 'inputTokens' | 'outputTokens' | 'totalTokens'>;
  // Reviewed degradation report codes the compiled Group admitted, in decision
  // order. Present ONLY when non-empty.
  readonly fidelityDegradations?: readonly string[];
  // Fidelity issue codes the compiled Group admitted, in decision order.
  // Includes native-fidelity issues such as a value the provider wire requires
  // and the caller omitted, which no degradation records. An issue carrying no
  // stable code is not machine-addressable and is omitted. Present ONLY when
  // non-empty.
  readonly fidelityIssues?: readonly string[];
  // Present on every failed request. `message` is the text the response
  // envelope carried (it includes the provider's own scrubbed `error.message`
  // only when `upstreamErrorMessages` allows it); `upstream` is the provider's
  // scrubbed, bounded error body, logged whatever that setting. A response
  // that carried no typed error (an unrouted 404, an embedder middleware's
  // own rejection) gets `kind: 'Http'` with the status as its subkind. A
  // stream that fails after its first byte keeps `status: 200` (that status
  // is committed and cannot be retracted), so this field is the ONLY signal
  // the request failed.
  readonly error?: RequestLogError;
  // The embedder's audit sink threw for this request. Metadata only; the
  // record it was handed is never logged.
  readonly auditFailed?: true;
  // Present when the request was served by an operator-declared model.
  readonly trust?: 'unreviewed';
}

export interface RequestLogError {
  /** Bounded classifications only, never provider-authored messages or request content. */
  readonly batchDiagnostic?: NativeBatchDiagnostic;
  readonly kind: string;
  readonly subkind?: string;
  readonly code: string;
  readonly message: string;
  readonly providerType?: string;
  readonly requestId?: string;
  // The upstream provider's own HTTP error response, scrubbed of the
  // credentials the provider client sent and bounded. Operator-facing: this is
  // what makes a provider rejection diagnosable from the log alone.
  readonly upstream?: UpstreamErrorBody;
  // Where an `internal_error` was thrown: the error's class, its first in-repo
  // frame and a hash of its top frames. Never its message or stack text.
  readonly causeClass?: string;
  readonly check?: string;
  readonly fingerprint?: string;
}

export type GatewayLogger = (entry: RequestLogEntry) => void;

// One JSON object per line — the conventional ingestible stdout format.
// `console.log` (not `process.stdout`) keeps this runtime-agnostic; node:
// specifics stay in cli.ts/runtime/ per the package conventions.
export const defaultLogger: GatewayLogger = (entry) => {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
};
