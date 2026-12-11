import * as z from 'zod';
import type { ScenarioCaseAuthority } from '../framework/types.js';
import { FrameworkIdSchema } from '../framework/types.js';
import { POST_SDK_GATEWAY_CELLS_V2, POST_SDK_RICH_SCENARIOS_V2 } from './cohort-v2.js';
import { estimatesConfigurationV2, estimateStandardTokenCostV2, POST_SDK_RATE_SNAPSHOT_DIGEST_V2, standardTokenRouteV2, totalStandardTokenEstimatesV2 } from './cost-estimate-v2.js';
import { NativeUsageObservationV2Schema, type NativeUsageObservationV2 } from './native-usage-observation-v2.js';

const Amount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Estimate = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('estimated'), rateSnapshotDigest: z.literal(POST_SDK_RATE_SNAPSHOT_DIGEST_V2), profileId: z.string(), amountNanoUsd: Amount }),
  z.strictObject({ status: z.literal('unavailable'), reason: z.enum(['unbound-configuration', 'unsupported-route', 'unsupported-billing-context', 'incomplete-usage', 'invalid-quantities', 'missing-billing-quantities']) }),
]);
export const CallAccountingV3Schema = z.strictObject({ caseId: FrameworkIdSchema, callId: FrameworkIdSchema, usage: NativeUsageObservationV2Schema, estimate: Estimate });
export type CallAccountingV3 = z.infer<typeof CallAccountingV3Schema>;
export const AccountingV3Schema = z.strictObject({
  rateSnapshotDigest: z.literal(POST_SDK_RATE_SNAPSHOT_DIGEST_V2),
  calls: z.array(CallAccountingV3Schema),
  total: z.strictObject({ currency: z.literal('USD'), unit: z.literal('nano-usd'), pricedCalls: Amount, unpricedCalls: Amount, subtotalNanoUsd: Amount, estimatedTotalNanoUsd: Amount.nullable(), actualBilledTotalNanoUsd: z.null() }),
});

/** This context is selected by sealed request semantics, never by receipt input.
 * New cases and models must be reviewed before receiving a standard-text tariff.
 */
function standardTextCase(authority: ScenarioCaseAuthority): boolean {
  const s = authority.scenario;
  // Several Groups may share one deployment (a Chat Group translated onto a
  // Responses member), so each case is matched to its own cell's Group.
  const cells = POST_SDK_GATEWAY_CELLS_V2.filter(c => c.deploymentId === s.route.deploymentId && c.model === s.route.upstreamModelId && c.providerDialectId === s.route.providerDialectId);
  if (cells.length === 0 || s.route.trustedImplementationId !== `${s.route.providerId}.direct`) return false;
  const rich = POST_SDK_RICH_SCENARIOS_V2.find(r => r.id === s.caseId);
  const richCell = rich === undefined ? undefined : cells.find(c => c.id === rich.cellId);
  if (rich !== undefined && richCell !== undefined) {
    const version = (rich.behaviorContractIds as readonly string[]).includes('behavior.anthropic.messages.adaptive-reasoning.v1') ? 'v3' : 'v2';
    return s.scenarioContractId === `scenario.post-sdk.current-config.${rich.id}.${version}` && authority.executorContractId === `executor.post-sdk.current-config.in-artifact-sdk.${richCell.groupId}.${version}` && s.minCalls === rich.minCalls && s.maxCalls === rich.maxCalls && JSON.stringify(s.behaviorContractIds) === JSON.stringify(rich.behaviorContractIds) && JSON.stringify(s.parameterValues) === JSON.stringify(rich.parameterValues);
  }
  for (const gatewayCell of cells) for (const runtime of ['node', 'docker', 'worker']) {
    const id = `post-sdk.${runtime}.${gatewayCell.id}.v5`;
    if (s.caseId === id && s.scenarioContractId === `scenario.post-sdk.current-config.${id}.v2` && authority.executorContractId === `executor.post-sdk.current-config.external-proxy.${gatewayCell.groupId}.${gatewayCell.stream ? 'streamed' : 'buffered'}.v2` && s.minCalls === 1 && s.maxCalls === 1 && s.parameterValues.length === 0 && s.behaviorContractIds.every(id => id.endsWith('.history.v1') || (gatewayCell.stream && id.endsWith('.streaming.v1')))) return true;
  }
  const diagnostic = [
    ['post-sdk.anthropic.history-diagnostic.buffered.v2', 'anthropic', 'scenario.post-sdk.anthropic.history-diagnostic.buffered.v2', 'executor.post-sdk.anthropic.history-diagnostic.buffered.v2'],
    ['post-sdk.anthropic.adaptive-diagnostic.initial.v5', 'anthropic', 'scenario.post-sdk.adaptive-diagnostic.initial.v5', 'executor.post-sdk.adaptive-diagnostic.initial.v5'],
  ].find(([id]) => id === s.caseId);
  return diagnostic !== undefined && s.route.providerId === diagnostic[1] && s.scenarioContractId === diagnostic[2] && authority.executorContractId === diagnostic[3] && s.minCalls === 1 && s.maxCalls === 1;
}

export function assertAccountingPlanV3(cases: readonly ScenarioCaseAuthority[], compiledConfigurationDigest: string): void {
  if (!estimatesConfigurationV2(compiledConfigurationDigest)) throw new Error('paid accounting requires the plan to bind the compiled configuration the estimate routes by');
  for (const authority of cases) {
    const r = authority.scenario.route;
    if (!standardTextCase(authority) || standardTokenRouteV2(r) === undefined) throw new Error('paid accounting requires reviewed standard-text case and a catalogue-priced route before credentials');
  }
}

export function accountNativeCallV3(authority: ScenarioCaseAuthority, compiledConfigurationDigest: string, callId: string, candidate: NativeUsageObservationV2): CallAccountingV3 {
  const usage = NativeUsageObservationV2Schema.parse(candidate);
  const hasCounters = Object.keys(usage.quantities).length > 0;
  if ((usage.status === 'complete') !== (usage.reason === 'complete') || (usage.status === 'unavailable') === hasCounters || (usage.status === 'complete' && (usage.quantities.inputTokens === undefined || usage.quantities.outputTokens === undefined))) throw new Error('native usage status is incoherent');
  const route = authority.scenario.route;
  return {
    caseId: authority.scenario.caseId, callId, usage,
    estimate: Estimate.parse(estimateStandardTokenCostV2({ compiledConfigurationDigest, providerId: route.providerId, providerDialectId: route.providerDialectId, upstreamModelId: route.upstreamModelId, standardTextBillingContext: standardTextCase(authority) && usage.billingTier !== 'unsupported', usageComplete: usage.status === 'complete', quantities: usage.quantities })),
  };
}

export function totalCallAccountingV3(calls: readonly CallAccountingV3[]) {
  return { rateSnapshotDigest: POST_SDK_RATE_SNAPSHOT_DIGEST_V2, calls: [...calls], total: totalStandardTokenEstimatesV2(calls.map(call => call.estimate)) };
}
