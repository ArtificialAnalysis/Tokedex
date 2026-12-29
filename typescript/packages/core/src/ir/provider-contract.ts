import type { FidelityIssue, FidelityReport, Fidelity, FidelityDegradationAction, FidelityDecision } from './fidelity-types.js';
import type { ReasoningEffort, Dialect, SensitiveReference } from './values.js';
import type { CanonicalResponseRequest } from './request.js';
import type { ModelStreamEvent } from './stream-events.js';
import type { ModelInvocationResult } from './response.js';

/** A decoded canonical value together with the fidelity issues recorded while decoding. */
export interface DecodeResult<T> {
  /** Canonical value decoded from the wire body. */
  readonly value: T;
  /** Fidelity issues recorded while decoding; they did not stop the decode. */
  readonly warnings: readonly FidelityIssue[];
}

/** Name of a request semantic that constraint and degradation predicates test; profiles may define their own. */
export type ProviderRequestFeature =
  | 'reasoning.manual'
  | 'reasoning.adaptive'
  | 'reasoning.manual_budget'
  | 'reasoning.display'
  | 'reasoning.display_omitted'
  | 'reasoning.encrypted_replay'
  | 'tool_choice.auto'
  | 'tool_choice.none'
  | 'tool_choice.required'
  | 'tool_choice.named'
  | 'tool_calls.parallel'
  | 'prompt_cache.transport_hint'
  | 'text.verbosity'
  | 'structured_output.grammar'
  | 'structured_output.native'
  | 'structured_output.synthetic_forced_tool'
  | (string & {});

/** A condition over the feature set of a planned request. Every clause that is present must hold. */
export interface ProviderConstraintPredicate {
  /** Every listed feature must be present. */
  readonly all?: readonly ProviderRequestFeature[];
  /** At least one listed feature must be present. */
  readonly any?: readonly ProviderRequestFeature[];
  /** No listed feature may be present. */
  readonly none?: readonly ProviderRequestFeature[];
}

/** A profile rule that makes a request unsupported when its predicate matches. */
export interface ProviderConstraint {
  /** Stable public diagnostic code; never include a model ID or request value. */
  readonly code: `provider.constraint.${string}`;
  /** Condition under which the constraint applies. */
  readonly when: ProviderConstraintPredicate;
  /** Always unsupported; a profile with any other value fails validation. */
  readonly fidelity: 'unsupported';
  /** What the resulting fidelity issue reports. */
  readonly diagnostic: {
    readonly path: string;
    readonly relatedPaths?: readonly string[];
    readonly feature: string;
    readonly reason: string;
  };
}

/** Fidelity report for a planned provider request, plus the semantics that request uses. */
export interface ProviderRequestAnalysis extends FidelityReport {
  /** Semantics of the exact wire request the provider mapping plans to emit. */
  readonly features: ReadonlySet<ProviderRequestFeature>;
}

/** How a provider reports token usage, so it can be normalized to canonical totals. */
export interface ProviderUsageSemantics {
  /** Whether reported input tokens already include cached tokens (cache_inclusive) or exclude them (cache_exclusive). */
  readonly inputTokens: 'cache_inclusive' | 'cache_exclusive';
  /** Whether reported output tokens include reasoning tokens, exclude them, or must be inferred from the reported total. */
  readonly outputTokens: 'reasoning_inclusive' | 'reasoning_exclusive' | 'infer_from_total';
  /** Whether streamed usage snapshots are running totals that replace earlier values, or increments that are added. */
  readonly streaming: 'cumulative' | 'delta';
}

/** The reasoning efforts a provider accepts. An effort not declared here is unsupported. */
export interface ProviderReasoningEffortSemantics {
  /** Named efforts accepted as written. */
  readonly named?: readonly Exclude<ReasoningEffort, number>[];
  /** Range of numeric efforts accepted, inclusive at both ends. */
  readonly numeric?: {
    readonly minimum: number;
    readonly maximum: number;
    readonly integer?: boolean;
  };
}

/** What a provider requires of a function tool's input schema. */
export interface ProviderFunctionInputSchemaSemantics {
  /** With required, a function tool that has no parameters schema is unsupported. */
  readonly presence: 'optional' | 'required';
  /** With non_null, a function tool whose parameters schema is null is unsupported. */
  readonly nullability: 'nullable' | 'non_null';
  /** With object, a parameters schema whose top-level type is not the literal object is unsupported. */
  readonly topLevel: 'general_json_schema' | 'object';
}

/** What the router knows about one provider wire format: its capabilities, limits and usage semantics. */
export interface ProviderProfile {
  /** Unique id of the profile; fidelity decisions and egress targets refer to it. */
  readonly id: string;
  /** Name of the provider this profile describes. */
  readonly provider: string;
  /** Wire dialect the provider speaks. */
  readonly dialect: Dialect;
  /** Provider-scoped domain whose deployments may resume the same open continuation. */
  readonly continuationDomain?: string;
  /** Fidelity the provider offers for each named capability, such as function_tools. */
  readonly capabilities: Readonly<Record<string, Fidelity>>;
  /** Rules that make matching requests unsupported, evaluated in declaration order. */
  readonly constraints?: readonly ProviderConstraint[];
  /** Compromises the profile allows under a best-effort policy; strict policy never applies them. */
  readonly degradations?: readonly ProviderDegradationRule[];
  /** How the provider counts input, output and streamed usage. */
  readonly usage: ProviderUsageSemantics;
  /** Reasoning efforts the provider accepts. When absent, any explicit effort is unsupported. */
  readonly reasoningEffort?: ProviderReasoningEffortSemantics;
  /** Requirements on function tool input schemas. Required when function_tools is not unsupported. */
  readonly functionInputSchema?: ProviderFunctionInputSchemaSemantics;
}

/** A profile rule that turns a matching unsupported issue into a visible, approved compromise. */
export interface ProviderDegradationRule {
  /** Stable diagnostic code; must be unique within the profile. */
  readonly code: `provider.degradation.${string}`;
  /** Condition under which the rule applies. */
  readonly when: ProviderConstraintPredicate;
  /** Canonical request path the compromise affects, starting with `$`. Profile validation rejects a path with a segment naming mandatory semantics such as tools or ids, except the advisory reasoning summary, mode and display leaves. A forward_unhonoured rule must use the fixed path of one of a closed list of codes. */
  readonly path: string;
  /** Further paths that the same compromise covers. */
  readonly relatedPaths?: readonly string[];
  /** The report also names the paths the matching issue relates to: what is given up is known only from the request. */
  readonly namesRelatedPaths?: true;
  /** Name of the feature that is compromised. */
  readonly feature: string;
  /** How the request is changed: the value is omitted, approximated, replaced by the provider default, forwarded unhonoured, or serialized. */
  readonly action: FidelityDegradationAction;
  /** Only advisory rules may target the reasoning summary, mode and display paths; forward_unhonoured rules must be operational. Validation rejects any other value. */
  readonly semantic: 'advisory' | 'operational';
  /** Identifier of the canonical semantic that is given up. */
  readonly source: string;
  /** Identifier of what the provider does instead, when there is one. */
  readonly target?: string;
  /** Why the compromise is acceptable, shown in the degradation report. */
  readonly reason: string;
}

/** What a provider decoder needs to turn a provider response into canonical form. */
export interface ProviderIngressContext {
  /** Profile of the provider that produced the response. */
  readonly profile: ProviderProfile;
  /** The model the request named. The Google and Chat Completions decoders use it when the wire response names none; the Responses and Anthropic decoders do not read it. */
  readonly requestModel?: string;
  /**
   * The custom tools the request declared. A provider with no custom tool
   * sends each as a function tool, and its decoders turn that tool's calls
   * back into custom tool calls by name.
   */
  readonly customToolNames?: ReadonlySet<string>;
  /** Returns the public response id for the candidate at a coordinate. Decoders pass the provider's own response id when they have one, but the provider clients' implementations ignore it and mint a router id, once per context for the Anthropic, OpenAI and xAI Responses clients and once per coordinate for the Google and OpenAI-compatible chat clients. */
  readonly publicResponseIdFor: (
    coordinate: { readonly inputIndex: number; readonly candidateIndex: number },
    providerResponseId?: string | null,
  ) => string;
}

/** A provider endpoint that has passed target validation. */
export interface ValidatedProviderTarget {
  /** Id of the provider profile the target was validated for. */
  readonly profileId: string;
  /** Scheme, host and port of the provider, without a path. */
  readonly origin: string;
  /** Request path and query string on that origin. */
  readonly endpoint: string;
}

/** Turns sensitive references back into the secret strings they stand for. */
export interface SensitiveValueResolver {
  /** Returns the secret a reference points to; throws for a reference it did not issue. */
  resolve(reference: SensitiveReference): string;
}

/** What a provider encoder needs to build a provider request. */
export interface ProviderEgressContext {
  /** Profile of the provider the request is built for. */
  readonly profile: ProviderProfile;
  /** Validated endpoint the request will be sent to. */
  readonly target: ValidatedProviderTarget;
  /** Resolves sensitive references while the request is encoded. */
  readonly sensitiveValues: SensitiveValueResolver;
  /** Fidelity decision made for this request before dispatch. Its profile id must match the profile. */
  readonly fidelity: FidelityDecision;
  /** Reviewed output-token ceiling of the model THIS attempt selected, not the Group's first. The Anthropic encoder reads it when sizing `max_tokens`. */
  readonly maxOutputTokens?: number;
}

/** Encodes canonical requests into a provider's wire format. */
export interface ProviderEgressCodec<WireRequest> {
  /** Wire dialect this codec writes. */
  readonly dialect: Dialect;
  /** Builds the wire request for the profile and target in the context. */
  encodeRequest(value: CanonicalResponseRequest, context: ProviderEgressContext): WireRequest;
  /** Reports how faithfully the request maps to the profile, and which features the wire request would use. */
  analyzeRequest(value: CanonicalResponseRequest, profile: ProviderProfile): ProviderRequestAnalysis;
}

/** Decodes one provider stream into canonical events, holding state between calls. */
export interface ProviderStreamDecoder<WireEvent> {
  /** Decodes one wire event into zero or more canonical stream events. */
  decode(value: WireEvent): readonly ModelStreamEvent[];
  /** Marks the end of the provider stream and returns any events still pending. A decoder may throw if the stream ended before a terminal event. */
  finish(): readonly ModelStreamEvent[];
}

/** Decodes a provider's wire responses and streams into canonical form. */
export interface ProviderIngressCodec<WireResponse, WireEvent> {
  /** Wire dialect this codec reads. */
  readonly dialect: Dialect;
  /** Decodes a complete wire response into a model invocation result. */
  decodeResponse(value: WireResponse, context: ProviderIngressContext): DecodeResult<ModelInvocationResult>;
  /** Creates a decoder for one provider stream. */
  createStreamDecoder(context: ProviderIngressContext): ProviderStreamDecoder<WireEvent>;
}
