import type { ChatRequest, ChatResponse } from './types.js';
import type {
  CanonicalResponseRequest,
  ModelInvocationResult,
  ModelStreamEvent,
  ProviderProfile,
  ProviderRequestAnalysis,
  FidelityPolicy,
  FidelityDecision,
  SensitiveValueResolver,
  Usage,
} from './ir/types.js';
import { validateProviderProfile } from './ir/fidelity.js';
import type { CapabilityRequirements, ProviderCapability } from './provider-utils/capabilities.js';

/** Per-call context handed to a provider. */
export interface RequestContext {
  /** Explicit caller namespace for provider prompt-cache affinity; no fallback is inferred. */
  readonly promptCacheScope?: string;
  /** Aborts the call, including any in-flight request. */
  readonly signal: AbortSignal;
  /** Time limit in milliseconds, forwarded to canonical contexts. The runners never set it and the built-in providers do not enforce it. */
  readonly timeoutMs?: number;
  /**
   * How long the call has left before its deadline, in milliseconds, when it
   * has one. The signal's timer fires late while credentials or serialization
   * hold the thread, so a provider reads this immediately before it sends,
   * through `throwIfRequestEnded`.
   */
  readonly remainingMs?: () => number;
}

/**
 * A Chat-lane call's context (`chat()` and `stream()`). The Chat lane admits
 * the request at `fidelity`, `best_effort` when it is unset, and reports the
 * decision on `ChatResponse.fidelity`.
 */
export interface ChatRequestContext extends RequestContext {
  /** Policy the request is admitted under; `best_effort` when unset. */
  readonly fidelity?: FidelityPolicy;
  /** Vetoable admission of the decision before dispatch, as `respond` applies it. */
  readonly admitFidelity?: (decision: FidelityDecision) => FidelityDecision | void | Promise<FidelityDecision | void>;
}

/**
 * Thrown by a Chat-lane provider when the caller's `admitFidelity` refuses its
 * decision. A veto is the caller's answer, as it is in `respond`, not a route
 * failure, so the runner rethrows `vetoed` and tries no other route.
 */
export class FidelityAdmissionVeto extends Error {
  constructor(readonly vetoed: unknown) {
    super('the caller refused the fidelity decision');
    this.name = 'FidelityAdmissionVeto';
  }
}

/** Per-call context for a provider's canonical execution methods. */
export interface CanonicalRequestContext extends RequestContext {
  /** Opaque, per-attempt permit issued by compiled execution only. */
  readonly nativeRequestPreservationPermit?: object;
  /** Present only for the lifetime of one invocation. */
  readonly secrets?: SensitiveValueResolver;
  /** Immutable pre-dispatch provider mapping decision. */
  readonly fidelity: FidelityDecision;
  /**
   * Receives the parsed raw upstream response body (non-stream) for audit
   * capture. Present only when the caller asked to keep raw responses.
   */
  readonly captureRaw?: (raw: unknown) => void;
  /**
   * Receives each parsed raw upstream stream event, in order, for audit
   * capture. Present only when the caller asked to keep raw responses.
   */
  readonly captureRawEvent?: (raw: unknown) => void;
  /**
   * Receives the attempt's usage as soon as its provider reports it in the
   * stream, ahead of the terminal event that carries it (Anthropic's
   * `message_delta`), so a stream cut in between is billed what was reported.
   * Never delivered to an audit; nothing else reads it.
   */
  readonly observeUsage?: (usage: Usage) => void;
  /**
   * `caller` limits prompt-cache breakpoints to the ones the request already
   * carries. Absent, a provider that caches only at explicit breakpoints may
   * place its own on the wire body it sends.
   */
  readonly promptCachePlacement?: PromptCachePlacement;
  /**
   * The engine cuts the answer at the request's stop sequences itself, so the
   * provider sends none upstream. A canonical request reaches the provider
   * without them already; this tells a provider sending a preserved native
   * body to leave the caller's out of it.
   */
  readonly stopSequencesEmulated?: true;
}

/** Where a provider may place prompt-cache breakpoints; `caller` keeps only the ones the request carries. */
export type PromptCachePlacement = "caller";

// DELIBERATELY ABSENT: a per-request `fetch`.
//
// This interface used to declare one. No provider ever read it — every provider
// binds `opts.fetch ?? globalThis.fetch` at FACTORY construction and ignores the
// context entirely — so injecting there looked supported, was silently dropped,
// and the request went to the real API. A dead injection point that causes live
// egress is a trap rather than an API, and it is worse than a missing one,
// because the field's presence gives a caller every reason to believe it works.
// (Found by the test-egress audit; Rust's RequestContext never had it,
// so removing this restores three-language parity.)
//
// Inject at the factory instead: `openai({ apiKey, fetch: myFake })`. If a
// per-request override is ever genuinely wanted, it should be designed — with
// providers actually honouring it and a conformance vector proving they do —
// not resurrected because a field once existed.
//
// TypeScript cannot police re-introduction on its own: the excess-property
// check skips named literals (`const ctx = { signal, fetch }`), which is the
// dominant context style. The `tokedex/no-request-context-fetch` lint rule
// (eslint/no-request-context-fetch.js) covers that shape and gates CI.

// Distribute over a union, then collect into an intersection. Standard
// pattern; see https://github.com/microsoft/TypeScript/issues/13298.
type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void ? I : never;

/**
 * Methods every capability in `Caps` requires the provider to implement.
 * `RequirementsFor<"streaming" | "cacheControlHints">` resolves to
 * `{ stream(...): ... } & { applyCacheBreakpoints(...): ... }`.
 */
export type RequirementsFor<Caps extends ProviderCapability> = UnionToIntersection<CapabilityRequirements[Caps]>;

/** Canonical execution methods, shared by the client type and `defineProvider`. */
interface CanonicalProviderMethods {
  /** Canonical SDK execution contract. Built-in providers all implement it. */
  readonly profile?: ProviderProfile;
  /** Analyze the exact canonical request plan before this provider is selected. */
  analyzeRequest?(req: CanonicalResponseRequest, policy?: FidelityPolicy): ProviderRequestAnalysis;
  invoke?(req: CanonicalResponseRequest, ctx: CanonicalRequestContext): Promise<ModelInvocationResult>;
  streamEvents?(req: CanonicalResponseRequest, ctx: CanonicalRequestContext): AsyncIterable<ModelStreamEvent>;
  /**
   * The request with this client's constructor defaults merged in, as `invoke`
   * sends it, so a caller can see what the defaults add before dispatch.
   */
  withDefaults?(req: CanonicalResponseRequest): CanonicalResponseRequest;
  /**
   * The provider's own count of the input tokens `invoke` would send for this
   * request, without generating. Absent, callers fall back to an estimate.
   */
  countInputTokens?(req: CanonicalResponseRequest, ctx: CanonicalRequestContext): Promise<number>;
  close?(): Promise<void>;
}

/** The surface every provider client implements. */
export interface BaseProviderClient extends CanonicalProviderMethods {
  /** Provider name, as shown on lifecycle events and errors. */
  readonly name: string;
  /** Capabilities the provider declares; each one requires its matching strategy method. */
  readonly capabilities: ReadonlySet<ProviderCapability>;
  /** Runs one chat request against the provider. */
  chat(req: ChatRequest, ctx: ChatRequestContext): Promise<ChatResponse>;
}

/**
 * Wide public type — the runner and hook contexts work with this. Every
 * strategy method is optional at the call site because the consumer
 * doesn't know statically which capabilities the matched provider carries.
 * Hooks that depend on a method declare `requires: [...]` so the runner
 * can filter or warn.
 */
export type ProviderClient = BaseProviderClient & Partial<RequirementsFor<ProviderCapability>>;

/**
 * Authoring-time helper. `defineProvider({...})` enforces that every
 * declared capability has its corresponding method present, *at the
 * definition site*. Missing methods are a TS error, not a runtime
 * surprise. The `const` modifier on `Caps` infers the literal array type
 * without callers needing `as const` — but `as const` is still encouraged
 * for clarity at call sites.
 */
export function defineProvider<const Caps extends ReadonlyArray<ProviderCapability>>(
  config: {
    readonly name: string;
    readonly capabilities: Caps;
    chat(req: ChatRequest, ctx: ChatRequestContext): Promise<ChatResponse>;
  } & CanonicalProviderMethods & RequirementsFor<Caps[number]>
): BaseProviderClient & RequirementsFor<Caps[number]> {
  if (config.profile !== undefined) validateProviderProfile(config.profile);
  // Override `capabilities` on a spread of the full config — keeps
  // `chat`, optional `close`, and the per-capability strategy methods on
  // the result without an Omit-shaped intermediary that TS can't always
  // re-fold into RequirementsFor<...> under exactOptionalPropertyTypes.
  return {
    ...config,
    capabilities: new Set<ProviderCapability>(config.capabilities),
  };
}
