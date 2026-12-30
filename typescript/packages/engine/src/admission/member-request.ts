import { type CanonicalResponseRequest, nativeRequestPreservationCapability, FidelityError, type FidelityDegradation, type InputItem } from '@tokedex/core/ir';
import { type CompiledPublicGroup, type CompiledGroupMember, approvalOf } from '../groups/approved-groups.js';
import { unsupportedRequestError, CompiledFidelityRefusal, CompiledGroupError, searchRefusal, admissionRefusal } from '../groups/compiled-group-errors.js';
import { deploymentOperation, memberSlice } from '@tokedex/provider-configuration/group-operations';
import { carryRequestAdmission, EFFORT_SELECTED_BY_ROUTER, DEFAULT_SUMMARY_BASE, PROJECTION_DEGRADATIONS, SLICE_SOURCES } from './request-admission-marks.js';
import type { requestedFileReferences } from '@tokedex/codecs/internal/input-modalities';
import { exactChatControlFeatures } from '@tokedex/provider-configuration/behavior-coverage';
import { ConfigurationError } from '@tokedex/core';
import { resolveAnthropicMaxOutputTokens } from '@tokedex/codecs/anthropic';
import type { GatewayError } from '../contracts/errors.js';
import { approvedCompiledRequestGuard, approvedCompiledCapabilityIds, approvedHasOutputTokenDefault, approvedProviderHosted } from '../bindings/compiled-bindings.js';
import { readMessagesWire } from '@tokedex/provider-configuration/native-registry/anthropic-messages';
import { addressedRefusal } from './candidate-refusals.js';
import { signedSearchRefusal, admittedDegradation } from './hosted-search.js';
import { refusingRequestCapabilities, requestCapabilityRefusal } from './request-state.js';
import { degradationRefusal } from './fidelity-decisions.js';
import {
  memberFidelityAdmission,
  dropUnboundControls,
  withoutSeed,
  withBudgetAsLevel,
  withMemberDefaultEffort,
  withMemberDefaultSummary,
  schemaTranslation,
  assertRequestBehavior,
} from './behaviour-admission.js';
import { deploymentEfforts, exceedsDeploymentOutputMaximum } from './client-profiles.js';
import { memberRequest } from './slice-request.js';
import { fileReferenceRefusal, carriesFileReferences } from './file-references.js';
import { chatMemberKeepsEcho } from './replay-state.js';
import { asksImageDetail } from '@tokedex/codecs/internal/input-modalities';

export function prepareMemberRequest(group: CompiledPublicGroup, member: CompiledGroupMember, request: CanonicalResponseRequest, purpose: 'execute' | 'count' = 'execute'): CanonicalResponseRequest {
  const { deployment } = member.binding;
  request = memberRequest(group, member, request);
  if (exceedsDeploymentOutputMaximum(request, deployment)) {
    throw new FidelityError([{ path: '$.maxOutputTokens', feature: 'Requested output exceeds the deployment maximum', fidelity: 'unsupported' }], 'request');
  }
  const approved = approvalOf(group);
  const slice = memberSlice(group.group, member.binding.deployment);
  const operation = deployment.operations.find((candidate) => candidate.operationId === slice.operationId);
  if (operation === undefined) throw new CompiledGroupError('admitted member operation is missing');
  const own = memberFidelityAdmission(operation.fidelityAdmission, group.group.projectionContract.fidelityCeiling);
  const rankedEffort = EFFORT_SELECTED_BY_ROUTER.get(request);
  if (rankedEffort !== undefined && !deploymentEfforts(approved, slice, deployment, operation).includes(rankedEffort)) {
    throw new CompiledGroupError('Deployment cannot send the effort used to rank this model', {
      kind: 'UnsupportedRequest', publicReason: 'reasoning-effort-value-unadmitted',
    });
  }
  if (purpose === 'execute' && operation.providerDialectId === 'anthropic.messages'
    && request.maxOutputTokens == null && deployment.limits.maxOutputTokens === undefined
    && approvedProviderHosted(member.binding) && !approvedHasOutputTokenDefault(member.binding)) {
    try {
      resolveAnthropicMaxOutputTokens({ model: deployment.wireModelId ?? deployment.upstreamModelId });
    } catch (error) {
      if (!(error instanceof ConfigurationError)) throw error;
      throw new CompiledFidelityRefusal([{ path: '$.maxOutputTokens', feature: 'Messages requires an output limit', fidelity: 'unsupported' }], 'output-limit-required');
    }
  }
  const bindings = operation.effectiveBehaviorBindings.filter((binding) => slice.effectiveBehaviorBindings.some((ceiling) => ceiling.behaviorContractId === binding.behaviorContractId));
  if (Array.isArray(request.input) && request.input.some((item: InputItem) => item.type === 'web_search_call'
    && item.extensions?.['anthropic.messages']?.['result'] !== undefined
    && (operation.providerDialectId !== 'anthropic.messages' || (item.extensions['anthropic.messages']['deployment'] ?? member.deploymentId) !== member.deploymentId))) {
    throw signedSearchRefusal();
  }
  const admission = assertRequestBehavior(group, slice, approved, member, request, bindings);
  if (nativeRequestPreservationCapability(request) !== undefined && (admission.dropped.length > 0 || admission.effortPinned !== undefined || admission.budgetLeveled !== undefined || admission.seedOmitted !== undefined || admission.strictOutput !== undefined)) throw unsupportedRequestError('member transformation cannot preserve the native request');
  const defaulted = withMemberDefaultEffort(group, slice, member, request);
  const dropped = dropUnboundControls(slice, defaulted, admission.dropped);
  const pinned = admission.effortPinned === undefined ? dropped.request : { ...dropped.request, reasoning: { ...dropped.request.reasoning, effort: 'none' as const } };
  const leveled = admission.budgetLeveled === undefined ? pinned : withBudgetAsLevel(pinned, admission.budgetLeveled.effort);
  const seeded = admission.seedOmitted === undefined ? leveled : withoutSeed(leveled);
  const prepared = admission.strictOutput === undefined ? seeded : { ...seeded, text: admission.strictOutput };
  const losses = [
    ...dropped.degradations, ...admission.approximated,
    ...(admission.effortPinned === undefined ? [] : [admission.effortPinned]),
    ...(admission.budgetLeveled === undefined ? [] : [admission.budgetLeveled.loss]),
    ...(admission.seedOmitted === undefined ? [] : [admission.seedOmitted]),
  ];
  // A member serves only what it admits itself, the projection's
  // degradations included: a strict member is skipped for a request that
  // needs any, and a best-effort member for one it did not approve.
  const unowned = [...(PROJECTION_DEGRADATIONS.get(request) ?? []), ...losses].filter((loss) => !admittedDegradation(own, loss));
  if (unowned.length > 0) throw degradationRefusal(unowned);
  // Keep candidate disclosures on the effective object, never on a shared input.
  const effective = carryRequestAdmission(defaulted, losses.length === 0 ? prepared : { ...prepared });
  approvedCompiledRequestGuard(member.binding, operation.operationId)(effective);
  const declared = PROJECTION_DEGRADATIONS.get(request) ?? [];
  if (losses.length + declared.length > 0) PROJECTION_DEGRADATIONS.set(effective, Object.freeze([...declared, ...losses]));
  return withMemberDefaultSummary(group, approved, operation, effective);
}

export function memberAdmits(group: CompiledPublicGroup, member: CompiledGroupMember, request: CanonicalResponseRequest, admitted?: readonly FidelityDegradation[]): boolean {
  if (exceedsDeploymentOutputMaximum(request, member.binding.deployment)) return false;
  const approved = approvalOf(group);
  const slice = memberSlice(group.group, member.binding.deployment);
  const operation = member.binding.deployment.operations.find((candidate) => candidate.operationId === slice.operationId);
  if (operation === undefined) throw new CompiledGroupError('admitted member operation is missing');
  const base = DEFAULT_SUMMARY_BASE.get(request) ?? request;
  try {
    if (withMemberDefaultEffort(group, slice, member, base) !== base) return false;
    const admission = assertRequestBehavior(group, slice, approved, member, base, operation.effectiveBehaviorBindings.filter((binding) => slice.effectiveBehaviorBindings.some((ceiling) => ceiling.behaviorContractId === binding.behaviorContractId)));
    const disclosed = admitted ?? PROJECTION_DEGRADATIONS.get(request) ?? [];
    // Disclosure coalesces losses at their report-code/path identity. A
    // reviewed pin and its resulting control share that same loss.
    if (admission.approximated.some((loss) => !disclosed.some((entry) => entry.code === loss.code && entry.path === loss.path && entry.action === loss.action))) return false;
    // This is an effective-input check, not permission to silently perform a
    // new member-specific transformation after public preparation.
    return admission.dropped.length === 0 && admission.effortPinned === undefined && admission.budgetLeveled === undefined && admission.seedOmitted === undefined && admission.strictOutput === undefined;
  } catch (error) {
    if (!admissionRefusal(error)) throw error;
    return false;
  }
}

/**
 * Why one member refuses the request, or `undefined` when it admits it. A
 * member that refuses without a reason has none to give (`error` undefined).
 * `surfaces` marks the refusals a Group with no admitting member names in
 * place of its own: a missing capability, a file reference the member cannot
 * read, a search refusal and a request-phase fidelity refusal.
 */
export function memberRefusal(
  group: CompiledPublicGroup,
  member: CompiledGroupMember,
  request: CanonicalResponseRequest,
  references: ReturnType<typeof requestedFileReferences>,
  purpose: 'execute' | 'count',
  observe?: (member: CompiledGroupMember, prepared: CanonicalResponseRequest) => void,
): { readonly error: unknown; readonly surfaces: boolean } | undefined {
  const slice = memberSlice(group.group, member.binding.deployment);
  const approved = approvedCompiledCapabilityIds(member.binding, slice.operationId);
  const missing = refusingRequestCapabilities(request, slice.providerDialectId).find(([capabilityId]) => !approved.includes(capabilityId));
  if (missing !== undefined) return { error: missing[1](group, slice, request), surfaces: true };
  // Admission bound the request's file references to one account, so
  // only that account's members carry them: this is what keeps every
  // retry, fallback and candidate on it.
  if (!carriesFileReferences(group, member, references)) {
    return { error: fileReferenceRefusal('router.file_reference.incompatible_route', references, 'This member cannot read the provider file reference: another provider or account holds it, or its wire has no carrier for it.'), surfaces: true };
  }
  try {
    const prepared = prepareMemberRequest(group, member, request, purpose);
    if (!memberAdmits(group, member, prepared)) return { error: undefined, surfaces: false };
    observe?.(member, prepared);
    return undefined;
  } catch (error) {
    if (!admissionRefusal(error)) throw error;
    return { error, surfaces: searchRefusal(error) || (error instanceof FidelityError && error.phase === 'request') };
  }
}

export function honouringFirst(group: CompiledPublicGroup, request: CanonicalResponseRequest, members: readonly CompiledGroupMember[]): readonly CompiledGroupMember[] {
  const [first] = members;
  const schema = request.text?.format?.type === 'json_schema';
  const budget = request.reasoning?.budgetTokens != null;
  const echo = chatMemberKeepsEcho(group, SLICE_SOURCES.get(request)?.request ?? request);
  const detail = asksImageDetail(request);
  if (first === undefined || members.length < 2 || (!schema && !budget && !echo && !detail)
    || (request.fidelity ?? memberSlice(group.group, first.binding.deployment).fidelityAdmission.defaultMode) !== 'best_effort') return members;
  const approved = approvalOf(group);
  const lookups = { getBehaviorContract: (id: string) => approved.behaviorContracts.get(id), getParameterDomain: (id: string) => approved.parameterDomains.get(id) };
  const ranked = members.map((member) => {
    const { deployment } = member.binding;
    const wire = readMessagesWire(deployment.native);
    const operation = deploymentOperation(deployment);
    const keepsSchema = schema && exactChatControlFeatures(operation.effectiveBehaviorBindings, lookups).has('operational.json-schema-format')
      && schemaTranslation(group.group.clientDialectId, request, operation) !== 'unverified';
    const keepsBudget = budget && (wire.kind !== 'wire' || wire.wire.thinkingBudget === undefined);
    // The schema outweighs the budget, so stating a budget never costs a request its schema.
    const keepsEcho = echo && operation.providerDialectId === 'openai.chat-completions';
    const keepsDetail = detail && operation.providerDialectId !== 'anthropic.messages' && operation.providerDialectId !== 'google.generate-content';
    return { member, rank: (keepsSchema ? 8 : 0) + (keepsBudget ? 4 : 0) + (keepsEcho ? 2 : 0) + (keepsDetail ? 1 : 0) };
  });
  return ranked.sort((left, right) => right.rank - left.rank).map(({ member }) => member);
}

/** The refusal for a request no member can admit, naming what the addressed model lacks. */
export function capabilityRefusal(group: CompiledPublicGroup, request: CanonicalResponseRequest, addressed?: string): GatewayError | undefined {
  const refusals = group.group.operations.map((slice) => requestCapabilityRefusal(group, slice, request));
  return refusals.includes(undefined) ? undefined : addressedRefusal(refusals[0], addressed);
}
