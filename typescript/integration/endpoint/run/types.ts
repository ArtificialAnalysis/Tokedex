import type { RouterTarget as RouterTargetType } from "./target.ts";
import type { SlugBinding } from "../targets/slug-bindings.ts";

export type JsonRecord = Record<string, unknown>;
export type ProbeResponse<Payload extends JsonRecord = JsonRecord> = {
  headers: Record<string, string>;
  payload?: Payload;
  responseText: string;
  status: number;
};
export type PreflightCheck = { name: string; ok: boolean; error?: string };
export type PreflightResult = {
  availableSlugs: Set<string>;
  /** Per-protocol availability of compiled bindings, keyed by `compiledAddress`. */
  availableAddresses?: ReadonlySet<string>;
  checks: PreflightCheck[];
  contextWindows: Map<string, number>;
  errors: string[];
  providerScopes: Map<string, readonly string[]>;
  release?: Release;
  /**
   * Compiled targets only: whether the gateway applies the caller's
   * `x-tokedex-fidelity-policy`. One that ignores it serves every request at its
   * group's default policy, so its strict and best_effort cells prove
   * nothing about fidelity.
   */
  fidelityHeader?: FidelityHeaderFinding;
  raw: { models: ProbeResponse; [field: string]: unknown };
};
/**
 * The fidelity-header probe's finding: `honoured` when the compiled lane
 * refused the invalid policy, `ignored` when it read past it to refuse the
 * body, and `inconclusive` when the answer came from anything else (another
 * lane's refusal, an authentication or availability error).
 */
export type FidelityHeaderFinding = "honoured" | "ignored" | "inconclusive";
export type ProbeTarget = { protocol: string; baseUrl: string };
export type RouterTarget = RouterTargetType;
export type CompiledDiscoveryRow = {
  clientDialectId: string;
  model: string;
};
export type CompiledAuthorityGroup = {
  groupId?: unknown;
  enabled?: boolean;
  discovery?: { listed?: boolean };
  operation?: { clientDialectId?: unknown };
  publicModelId?: unknown;
  clientDialectId?: unknown;
};
export type CompiledAuthorityModelGroup = {
  enabled?: boolean;
  discovery?: { listed?: boolean };
  publicModelId?: unknown;
  clientDialects?: {
    clientDialectId?: unknown;
    candidates?: { groupId?: unknown }[];
  }[];
};
export type CompiledAuthority = {
  deploymentGroups?: CompiledAuthorityGroup[];
  modelGroups?: CompiledAuthorityModelGroup[];
};
export type RouterPreflightState = {
  availableSlugs: Set<string>;
  contextWindows: Map<string, number>;
  localTarget: boolean;
  /** A named-host run owes discovery only for these model and dialect addresses. */
  credentialHostAddresses?: ReadonlySet<string>;
};
export type RouterPreflightAssertion = {
  name: string;
  /** Absent means every router target; a skipped check records nothing. */
  applies?: (probes: RouterProbes) => boolean;
  assert: (probes: RouterProbes, state: RouterPreflightState) => void;
};
export type Release = { environment?: string; commit_sha?: string };
export type DiscoveryModel = {
  id?: string;
  slug?: string;
  model?: string;
  /** `/v1/models` rows carry `client_dialect_id`; the Worker's capabilities rows carry `clientDialectId`. */
  client_dialect_id?: string;
  clientDialectId?: string;
  /** Reviewed native Batch metadata is validated by the managed preflight. */
  nativeBatch?: unknown;
  context_window?: number;
  max_context_window?: number;
  max_input_tokens?: number;
  auto_compact_token_limit?: number;
  object?: string;
  owned_by?: string;
  available?: boolean;
  description?: string;
  display_name?: string;
  supported_in_api?: boolean;
  visibility?: string;
};
export type RouterProbes = {
  target: RouterTarget;
  health: ProbeResponse;
  ready: ProbeResponse<{ ok?: boolean; service?: string; release?: Release }>;
  version: ProbeResponse<{ release?: Release }>;
  models: ProbeResponse<{ data?: DiscoveryModel[]; models?: DiscoveryModel[] }>;
  /** Absent on the Node gateway, which serves no capabilities document. */
  capabilities?: ProbeResponse<{
    catalogue_version?: string;
    compiled_authority?: DiscoveryModel[];
    api?: { endpoints?: unknown[] };
    policy?: unknown;
    models?: unknown[];
  }>;
  missingAuth: ProbeResponse;
  malformedAuth: ProbeResponse;
  protocolProbes: Record<string, ProbeResponse>;
  compiledDiscoveryRows: CompiledDiscoveryRow[];
  discovery: "managed" | "compiled";
  /** Compiled bindings of the matrix slugs, when supplied by the caller. */
  bindings?: ReadonlyMap<string, SlugBinding>;
  /** Sealed window per bound `model\0dialect`; undefined where unsealed. */
  sealedWindows?: ReadonlyMap<string, number | undefined>;
};
export {};
