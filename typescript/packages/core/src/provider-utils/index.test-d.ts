// Type-level pin for the provider-author path. This file "passes" iff `tsc` accepts it.

import type * as ir from '@tokedex/core/ir';
import type {
  CanonicalIdGenerator,
  CanonicalIdKind,
  CanonicalResponseRequest,
  FidelityDecision,
  FidelityPolicy,
  FidelityReport,
  FunctionInputSchemaTarget,
  ModelInvocationResult,
  ModelStreamEvent,
  ProviderEgressContext,
  ProviderIngressContext,
  ProviderProfile,
  ProviderRequestAnalysis,
  RawProviderUsageSnapshot,
} from '@tokedex/core/provider-utils';

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Expect<T extends true> = T;

// What the helpers and the canonical lane's methods take resolves here, and is the IR's own type.
export type PromisedTypes = [
  Expect<Same<CanonicalIdGenerator, ir.CanonicalIdGenerator>>,
  Expect<Same<CanonicalIdKind, ir.CanonicalIdKind>>,
  Expect<Same<CanonicalResponseRequest, ir.CanonicalResponseRequest>>,
  Expect<Same<FidelityDecision, ir.FidelityDecision>>,
  Expect<Same<FidelityPolicy, ir.FidelityPolicy>>,
  Expect<Same<FidelityReport, ir.FidelityReport>>,
  Expect<Same<FunctionInputSchemaTarget, ir.FunctionInputSchemaTarget>>,
  Expect<Same<ModelInvocationResult, ir.ModelInvocationResult>>,
  Expect<Same<ModelStreamEvent, ir.ModelStreamEvent>>,
  Expect<Same<ProviderEgressContext, ir.ProviderEgressContext>>,
  Expect<Same<ProviderIngressContext, ir.ProviderIngressContext>>,
  Expect<Same<ProviderProfile, ir.ProviderProfile>>,
  Expect<Same<ProviderRequestAnalysis, ir.ProviderRequestAnalysis>>,
  Expect<Same<RawProviderUsageSnapshot, ir.RawProviderUsageSnapshot>>,
];
