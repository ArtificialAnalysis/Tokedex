// Provider capability registry — type-level linkage from capability ↦
// required strategy methods. `defineProvider()` (see provider.ts) uses
// this map so declaring a capability without implementing its method is
// a compile-time error rather than a runtime footgun.

import type { ChatDelta, ChatRequest, Message, ReasoningEffort } from '../types.js';
import type { ChatRequestContext } from '../provider.js';
import type { ProviderErrorData } from '../errors.js';

// Local definition to avoid a `capabilities ← hooks ← provider ← capabilities`
// cycle through MaybeAsync. The shape mirrors `hooks.ts::MaybeAsync<T>`.
type MaybeAsync<T> = T | Promise<T>;

/** Methods a provider must implement for each capability it declares; declarative-only capabilities map to an empty object. */
export type CapabilityRequirements = {
  // ── method-bearing capabilities ─────────────────────────────────────
  streaming: {
    stream(req: ChatRequest, ctx: ChatRequestContext): AsyncIterable<ChatDelta>;
  };
  cacheControlHints: {
    applyCacheBreakpoints(req: ChatRequest): ChatRequest;
  };
  contextRecovery: {
    recoverFromContextOverflow(err: ProviderErrorData, req: ChatRequest): MaybeAsync<ChatRequest | undefined>;
  };
  tokenEstimation: {
    estimateInputTokens(messages: ReadonlyArray<Message>): number;
  };
  emptyContentPatching: {
    patchEmptyContent(messages: ReadonlyArray<Message>): ReadonlyArray<Message>;
  };
  reasoningEffortMap: {
    mapReasoningEffort(effort: ReasoningEffort): unknown;
  };

  // ── declarative-only capabilities (no method, just a flag) ──────────
  toolCalling: object;
  structuredOutput: object;
  vision: object;
  audioInput: object;
  logprobs: object;
  reasoning: object;
  parallelToolCalls: object;
  multipleSystemMessages: object;
};

/** Name of a capability a provider can declare. */
export type ProviderCapability = keyof CapabilityRequirements;

/**
 * Capabilities whose `CapabilityRequirements` entry has at least one own
 * key — i.e. the method-bearing ones. Declarative-only caps map to
 * `object`, whose `keyof` is `never`, so they're stripped. Source of
 * truth for both the runtime backstop (`internal/validate-provider.ts`)
 * and the contract test suite (`@tokedex/_test-suite`); both import
 * from here.
 */
export type MethodBearingCapability = {
  [K in ProviderCapability]: keyof CapabilityRequirements[K] extends never ? never : K;
}[ProviderCapability];
