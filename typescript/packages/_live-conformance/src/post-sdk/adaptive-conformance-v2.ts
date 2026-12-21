import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import * as z from 'zod';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import type { ScenarioCaseAuthority, ScenarioParameterValue } from '../framework/types.js';
import { POST_SDK_RICH_SCENARIOS_V2 } from './cohort-v2.js';

const adaptive = 'behavior.anthropic.messages.adaptive-reasoning.v1';
/** A planning result about this reviewed snapshot, never a provider capability claim. */
export function planAdaptiveConformanceSupportV2(input: {
  readonly compiled: CompiledProviderConfiguration;
  readonly groupId: string;
  readonly behaviorContractIds: readonly string[];
  readonly parameterValues: readonly ScenarioParameterValue[];
}): { readonly status: 'supported' } | { readonly status: 'unsupported'; readonly reason: 'not-declared-by-compiled-group' } {
  if (!input.behaviorContractIds.includes(adaptive)) return { status: 'supported' };
  const group = input.compiled.deploymentGroups.find(candidate => candidate.groupId === input.groupId);
  const bindings = group === undefined ? undefined : singleWireOperation(group).effectiveBehaviorBindings;
  if (bindings === undefined || input.behaviorContractIds.some(id => !bindings.some(binding => binding.behaviorContractId === id)) || input.parameterValues.some(value => {
    const parameter = bindings.find(binding => binding.behaviorContractId === value.behaviorContractId)?.parameterBindings.find(parameter => parameter.parameterId === value.parameterId);
    const domain = input.compiled.parameterDomainDefinitions.find(domain => domain.parameterDomainId === parameter?.parameterDomainId)?.domain;
    return domain === undefined || (domain.kind === 'enum' ? !domain.values.some(candidate => Object.is(candidate, value.value)) : !(typeof value.value === 'number' && Number.isInteger(value.value) && value.value >= domain.minimum && value.value <= domain.maximum && (value.value - domain.minimum) % domain.step === 0));
  })) return { status: 'unsupported', reason: 'not-declared-by-compiled-group' };
  return { status: 'supported' };
}

export const AdaptiveCoverageObservationV2Schema = z.strictObject({
  phase: z.enum(['buffered', 'selection', 'replay']),
  reasoningPresent: z.boolean(),
  toolSelected: z.boolean(),
  signedState: z.enum(['observed', 'not-observed']),
  signedReplay: z.enum(['observed', 'not-observed']),
});
export type AdaptiveCoverageObservationV2 = z.infer<typeof AdaptiveCoverageObservationV2Schema>;
export function validateAdaptiveCoverageObservationV2(input: unknown): AdaptiveCoverageObservationV2 {
  const value = AdaptiveCoverageObservationV2Schema.parse(input);
  if ((value.phase === 'buffered' && value.toolSelected) || (value.phase === 'replay' && !value.toolSelected)) throw new Error('adaptive coverage phase/tool mismatch');
  if (!value.reasoningPresent && value.signedState !== 'not-observed') throw new Error('signed state requires captured reasoning');
  if (value.signedReplay === 'observed' && (value.phase !== 'replay' || value.signedState !== 'observed')) throw new Error('signed replay requires captured signed state and completed replay');
  return value;
}

/** Ordinary coverage is issued only for these exact revised, sealed rich cases. */
export function adaptiveCoverageCaseV2(authority: ScenarioCaseAuthority, groupId: string): 'buffered' | 'selection' | undefined {
  const expected = POST_SDK_RICH_SCENARIOS_V2.find(item => (item.kind === 'adaptive-reasoning-state' || item.kind === 'adaptive-signed-tool-continuation') && item.id === authority.scenario.caseId);
  if (expected === undefined || groupId !== 'anthropic-claude-sonnet-5-messages' || authority.scenario.scenarioContractId !== `scenario.post-sdk.current-config.${expected.id}.v3` || authority.executorContractId !== 'executor.post-sdk.current-config.in-artifact-sdk.anthropic-claude-sonnet-5-messages.v3' || authority.scenario.route.providerId !== 'anthropic' || authority.scenario.route.trustedImplementationId !== 'anthropic.direct' || authority.scenario.route.deploymentId !== 'anthropic-messages--claude-sonnet-5--default' || authority.scenario.route.providerDialectId !== 'anthropic.messages' || authority.scenario.route.nativeOperationId !== 'anthropic.messages.create' || authority.scenario.minCalls !== expected.minCalls || authority.scenario.maxCalls !== expected.maxCalls || JSON.stringify(authority.scenario.behaviorContractIds) !== JSON.stringify(expected.behaviorContractIds) || JSON.stringify(authority.scenario.parameterValues) !== JSON.stringify(expected.parameterValues)) return undefined;
  return expected.kind === 'adaptive-reasoning-state' ? 'buffered' : 'selection';
}

/** State forms are admitted by effective contracts, never by a model-name switch. */
export function adaptiveStateKindsV2(compiled: CompiledProviderConfiguration, model: string): readonly string[] {
  const group = compiled.deploymentGroups.find(candidate => candidate.clientDialectId === 'anthropic.messages' && candidate.publicModelId === model);
  const bindings = group === undefined ? [] : singleWireOperation(group).effectiveBehaviorBindings;
  return [
    ...(bindings.some(binding => binding.behaviorContractId === 'behavior.anthropic.messages.adaptive-signed-reasoning-state.v1' && binding.parameterBindings.some(parameter => parameter.parameterId === 'continuation.signed-state-kind')) ? ['anthropic.thinking'] : []),
    ...(bindings.some(binding => binding.behaviorContractId === 'behavior.anthropic.messages.adaptive-redacted-reasoning-state.v1') ? ['anthropic.redacted_thinking'] : []),
  ];
}
