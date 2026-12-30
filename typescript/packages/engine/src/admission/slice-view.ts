import type { CanonicalResponseRequest, InputItem } from '@tokedex/core/ir';
import type { CompiledGroupOperation } from '@tokedex/provider-configuration';
import { deploymentOperation, memberSlice } from '@tokedex/provider-configuration/group-operations';
import { isToolItem, namespacedCalls } from '@tokedex/codecs/internal/conversation-details';
import { CHAT_REASONING_ECHO_EXTENSION } from '@tokedex/codecs/openai-chat';
import { approvedCompiledCapabilityIds, approvedCompiledCustomToolLowering } from '../bindings/compiled-bindings.js';
import { approvalOf, type CompiledGroupMember, type CompiledPublicGroup } from '../groups/approved-groups.js';
import { memberFidelityAdmission } from './behaviour-admission.js';
import { conversationDetailLoss, declaresTool } from './carried-history.js';
import type { CompiledDegradationDecision } from './fidelity-decisions.js';
import { admittedCapabilities } from './replay-state.js';
import { CACHED_WEB_SEARCH, CANONICAL_REQUEST_CAPABILITIES } from './request-state.js';
import { customToolApproximated } from './tool-projection.js';

// A slice holds what any of its members can do. A conversation's earlier turns
// can hold what only some of them take back: a search, a kind of tool call,
// another provider's reasoning. Preparing one request from the whole slice
// would leave the others out of a turn that asks them for nothing they lack,
// so each member is prepared for from the part of the slice it shares.

/** A slice as the members that take the same of a conversation's earlier turns share it. */
export interface SliceView {
  /** The slice's API and what of `needs` these members lack. */
  readonly key: string;
  readonly slice: CompiledGroupOperation;
}

const REASONING_NEEDS = ['continuation.provider-state', 'continuation.signed-tool-state', 'reasoning.signed-state', 'reasoning.redacted-state', 'operational.foreign-reasoning-replay'];

/**
 * The capabilities and reviewed losses this conversation's earlier turns call
 * for. What this turn asks for itself isn't here: a member that lacks that
 * refuses the request. Strict takes each turn as it is or refuses it.
 */
export function historyNeeds(request: CanonicalResponseRequest): ReadonlySet<string> {
  const needs = new Set<string>();
  if ((request.fidelity ?? 'best_effort') !== 'best_effort') return needs;
  const items = [request.instructions, request.input].flatMap((carried) => (Array.isArray(carried) ? carried as readonly InputItem[] : []));
  const add = (held: boolean, ...ids: readonly string[]): void => { if (held) for (const id of ids) needs.add(id); };
  const calls = items.filter(isToolItem);
  add(!declaresTool(request, 'web_search', 'web_search_preview') && items.some((item) => item.type === 'web_search_call'),
    'tools.web-search', CACHED_WEB_SEARCH, 'operational.hosted-tool-access');
  add(!declaresTool(request, 'function') && calls.some((item) => !item.type.startsWith('custom_')), 'tools.function-roundtrip');
  add(!declaresTool(request, 'custom') && calls.some((item) => item.type.startsWith('custom_')), 'tools.custom-roundtrip', 'operational.custom-tool');
  add(!declaresTool(request, 'namespace') && (namespacedCalls(request).size > 0 || items.some((item) => item.type === 'additional_tools')),
    'tools.namespace', 'tools.namespaced-custom-roundtrip', 'operational.tool-namespace');
  add(request.extensions?.[CHAT_REASONING_ECHO_EXTENSION] !== undefined
    || items.some((item) => item.type === 'reasoning' || (item.type === 'function_call' && item.providerState !== undefined)), ...REASONING_NEEDS);
  add(CANONICAL_REQUEST_CAPABILITIES['conversation.explicit-cache-breakpoints']!(request), 'conversation.explicit-cache-breakpoints', 'advisory.prompt-cache-breakpoint');
  return needs;
}

const lossKey = ({ when, action, resultContract }: CompiledDegradationDecision): string =>
  [when.semanticFeatureId, when.canonicalPath, action, resultContract.reportCode].join(' ');

/** `slice` without what of `needs` one member lacks. The member may be a fallback Group's, where `owner` is that Group. */
export function memberView(group: CompiledPublicGroup, slice: CompiledGroupOperation, needs: ReadonlySet<string>, member: CompiledGroupMember, owner: CompiledPublicGroup = group): SliceView {
  if (needs.size === 0 || !slice.fidelityAdmission.requestModes.includes('best_effort')) return { key: slice.providerDialectId, slice };
  const operation = deploymentOperation(member.binding.deployment);
  const fidelityAdmission = memberFidelityAdmission(operation.fidelityAdmission, owner.group.projectionContract.fidelityCeiling);
  const capabilities = new Set(approvedCompiledCapabilityIds(member.binding, operation.operationId));
  // It would send a past custom call as a function, which isn't approved for this caller. As text, it can go.
  if (conversationDetailLoss(slice) !== undefined && approvedCompiledCustomToolLowering(member.binding, operation.operationId) && !customToolApproximated({ fidelityAdmission })) capabilities.delete('tools.custom-roundtrip');
  const losses = new Set(fidelityAdmission.degradationDecisions.map(lossKey));
  const lacking = new Set([
    ...[...admittedCapabilities(group, slice)].filter((id) => needs.has(id) && !capabilities.has(id)),
    ...slice.fidelityAdmission.degradationDecisions.filter((decision) => needs.has(decision.when.semanticFeatureId)).map(lossKey).filter((key) => !losses.has(key)),
  ]);
  if (lacking.size === 0) return { key: slice.providerDialectId, slice };
  const { behaviorContracts } = approvalOf(group);
  return {
    key: [slice.providerDialectId, ...[...lacking].sort()].join('\n'),
    slice: {
      ...slice,
      effectiveBehaviorBindings: slice.effectiveBehaviorBindings.filter(({ behaviorContractId }) => !lacking.has(behaviorContracts.get(behaviorContractId)?.capabilityId ?? '')),
      fidelityAdmission: { ...slice.fidelityAdmission, degradationDecisions: slice.fidelityAdmission.degradationDecisions.filter((decision) => !lacking.has(lossKey(decision))) },
    },
  };
}

export const sliceMembers = (group: CompiledPublicGroup, slice: CompiledGroupOperation): readonly CompiledGroupMember[] =>
  approvalOf(group).members.filter(({ binding }) => memberSlice(group.group, binding.deployment).providerDialectId === slice.providerDialectId);

/** The members that share one view of their slice. */
export function viewMembers(group: CompiledPublicGroup, { key, slice }: SliceView, needs: ReadonlySet<string>): readonly CompiledGroupMember[] {
  const members = sliceMembers(group, slice);
  const whole = group.group.operations.find(({ providerDialectId }) => providerDialectId === slice.providerDialectId)!;
  return needs.size === 0 ? members : members.filter((member) => memberView(group, whole, needs, member).key === key);
}

/** Each distinct view of a slice, the whole slice first where a member takes all of it. */
export function sliceViews(group: CompiledPublicGroup, slice: CompiledGroupOperation, needs: ReadonlySet<string>): readonly SliceView[] {
  if (needs.size === 0) return [{ key: slice.providerDialectId, slice }];
  const views = new Map(sliceMembers(group, slice).map((member) => memberView(group, slice, needs, member)).map((view) => [view.key, view]));
  return [...views.values()].sort((left, right) => Number(left.slice !== slice) - Number(right.slice !== slice));
}
