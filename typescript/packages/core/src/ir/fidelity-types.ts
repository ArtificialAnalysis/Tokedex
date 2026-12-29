import type { ReasoningEffort } from './values.js';

/** How faithfully a canonical request maps to a provider: natively, losslessly, lossily, or not at all. */
export type Fidelity = 'native' | 'lossless_transform' | 'lossy_transform' | 'unsupported';

/** Caller-selected provider mapping policy. Omission is strict. */
export type FidelityPolicy = 'strict' | 'best_effort';

/** What the mapping did in place of the requested behavior. */
export type FidelityDegradationAction =
  | 'omit'
  | 'approximate'
  | 'provider_default'
  | 'forward_unhonoured'
  | 'serialize';

/** Validated controls only. An absent field leaves that control to the provider. */
export interface FidelityReasoningSettings {
  /** Thinking mode selected by the caller or the route. */
  readonly mode?: 'standard' | 'pro' | 'manual' | 'adaptive' | 'disabled';
  /** Named or numeric reasoning effort, including a translated thinking level. */
  readonly effort?: ReasoningEffort;
  /** Explicit reasoning token budget, after any cap for the effective settings. */
  readonly budgetTokens?: number;
  /** Requested or effective level of detail for reasoning summaries. */
  readonly summary?: 'auto' | 'concise' | 'detailed';
  /** How the route shows thinking in the reply. */
  readonly display?: 'summarized' | 'omitted';
}

/** A visible, profile-approved semantic compromise. */
export interface FidelityDegradation {
  /** Machine-readable code for the degradation; always starts with `provider.degradation.`. */
  readonly code: `provider.degradation.${string}`;
  /** Path of the request field that was degraded. */
  readonly path: string;
  /** Paths of other request fields involved in the same degradation. */
  readonly relatedPaths?: readonly string[];
  /** Name of the feature that was degraded. */
  readonly feature: string;
  /** What the mapping did instead of honouring the request. */
  readonly action: FidelityDegradationAction;
  /** What the request asked for. */
  readonly source: string;
  /** What was sent to the provider instead, when something was. */
  readonly target?: string;
  /** Caller and serving route settings for a reasoning change. */
  readonly reasoning?: {
    readonly requested: FidelityReasoningSettings;
    readonly effective: FidelityReasoningSettings;
  };
  /** Why the degradation was admitted. */
  readonly reason: string;
  /** Id of the provider profile that approved the degradation. */
  readonly providerProfileId?: string;
}

/** Immutable pre-dispatch mapping decision. */
export interface FidelityDecision {
  /** Policy the request was mapped under. */
  readonly policy: FidelityPolicy;
  /** Id of the provider profile the request was mapped for. */
  readonly providerProfileId: string;
  /** Overall fidelity of the mapping. Unsupported mappings never reach a decision. */
  readonly fidelity: Exclude<Fidelity, 'unsupported'>;
  /** Degradations applied by the mapping; empty when there are none. */
  readonly degradations: readonly FidelityDegradation[];
  /**
   * The admitted issues behind this decision. Present only when non-empty.
   * A native-fidelity issue records something the encoder had to supply or
   * reshape without losing requested semantics, which no other field carries.
   */
  readonly issues?: readonly FidelityIssue[];
}

/** A mapping finding that affects fidelity. */
export interface FidelityIssue {
  /** Stable machine-readable code. Required for provider-constraint issues. */
  readonly code?: string;
  /** Path of the request field the issue concerns. */
  readonly path: string;
  /** Paths of other request fields involved in the same issue. */
  readonly relatedPaths?: readonly string[];
  /** Name of the feature the issue concerns. */
  readonly feature: string;
  /** Fidelity level this issue reduces the mapping to. */
  readonly fidelity: Fidelity;
  /** Why the issue arose. */
  readonly reason?: string;
  /** Id of the provider profile the issue was found under. */
  readonly providerProfileId?: string;
}

/** Fidelity summary of a mapping: the policy, the overall level, and what was found or degraded. */
export interface FidelityReport {
  /** Policy the request was mapped under. */
  readonly policy: FidelityPolicy;
  /** Overall fidelity of the mapping. */
  readonly fidelity: Fidelity;
  /** Issues found while mapping. */
  readonly issues: readonly FidelityIssue[];
  /** Degradations applied by the mapping. */
  readonly degradations: readonly FidelityDegradation[];
}
