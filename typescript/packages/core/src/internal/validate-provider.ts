import type { MethodBearingCapability, ProviderCapability } from '../provider-utils/capabilities.js';
import type { ProviderClient } from '../provider.js';
import { ConfigurationError } from '../errors.js';

// Runtime backstop for providers NOT built through `defineProvider()` —
// third-party plugins, hand-rolled mocks, anything that constructs a
// ProviderClient object directly and lies about its capability set. The
// authoring-time linkage in defineProvider is the
// primary defense; this is the safety net that catches the ones that
// slip past.

// Densely-typed source of truth — `satisfies` on the next const enforces
// that every method-bearing capability has an entry AND no extraneous
// keys appear here. Adding a new method-bearing capability to
// CapabilityRequirements without updating this table is a compile error.
const METHOD_CHECKS = {
  streaming: (p: ProviderClient): string | null => (typeof p.stream === 'function' ? null : 'stream'),
  cacheControlHints: (p: ProviderClient): string | null =>
    typeof p.applyCacheBreakpoints === 'function' ? null : 'applyCacheBreakpoints',
  contextRecovery: (p: ProviderClient): string | null =>
    typeof p.recoverFromContextOverflow === 'function' ? null : 'recoverFromContextOverflow',
  tokenEstimation: (p: ProviderClient): string | null =>
    typeof p.estimateInputTokens === 'function' ? null : 'estimateInputTokens',
  emptyContentPatching: (p: ProviderClient): string | null =>
    typeof p.patchEmptyContent === 'function' ? null : 'patchEmptyContent',
  reasoningEffortMap: (p: ProviderClient): string | null =>
    typeof p.mapReasoningEffort === 'function' ? null : 'mapReasoningEffort',
} satisfies Record<MethodBearingCapability, (p: ProviderClient) => string | null>;

// Wide-typed access alias — `noUncheckedIndexedAccess` turns the lookup
// into `Fn | undefined`, which is the runtime-correct shape for arbitrary
// capability keys. Declarative-only caps return `undefined` and skip.
const TABLE: Partial<Record<ProviderCapability, (p: ProviderClient) => string | null>> = METHOD_CHECKS;

/** Throws a configuration error if the provider declares a capability but lacks the method that capability needs. */
export function validateProviderCapabilities(provider: ProviderClient): void {
  for (const cap of provider.capabilities) {
    const check = TABLE[cap];
    if (check === undefined) continue;
    const missing = check(provider);
    if (missing === null) continue;
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: `Provider "${provider.name}" declares capability "${cap}" but is missing method "${missing}"`,
    });
  }
}
