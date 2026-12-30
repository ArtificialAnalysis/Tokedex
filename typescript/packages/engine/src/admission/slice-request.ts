import {
  type CanonicalResponseRequest,
  assertCanonicalResponseRequest,
  FidelityError,
  type FidelityDegradation,
  type InputItem,
} from '@tokedex/core/ir';
import { type CompiledPublicGroup, type CompiledGroupMember, deepFreeze, sameJson, approvalOf } from '../groups/approved-groups.js';
import {
  unsupportedRequestError,
  CompiledGroupError,
  requestError,
  callerToolPosition,
  unsupportedToolError,
  admissionRefusal,
} from '../groups/compiled-group-errors.js';
import type { CompiledGroupOperation } from '@tokedex/provider-configuration';
import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import {
  carryRequestAdmission,
  PROJECTION_DEGRADATIONS,
  REQUEST_PROJECTION_OMISSIONS,
  REQUESTED_REASONING,
  REASONING_CONTROL_ORIGIN,
  SLICE_SOURCES,
  EFFORT_SELECTED_BY_ROUTER,
  EFFORT_NOT_SET_BY_ROUTER,
} from './request-admission-marks.js';
import { carrySearches, signedSearch } from '../continuation/search-replay.js';
import { WireParseError } from '@tokedex/codecs';
import { compiledAnthropicFallbackIntent, usesBasicMessagesSearch } from '@tokedex/codecs/anthropic';
import { reasoningSettings } from './reasoning-report.js';
import { type MemberRefusal } from './candidate-refusals.js';
import { searchDecision, admittedDegradation } from './hosted-search.js';
import { assertProviderContinuationMetadata, assertRoundtripToolControls, customRoundtripHistoryPath, hasReasoningControl } from './request-state.js';
import { admittedCapabilities, dropForeignReasoningState, adoptCarriedReasoning, withoutCarriedOrigins, gateCarriedReasoning, chatMemberKeepsEcho } from './replay-state.js';
import { projectUnsupportedToolFamilies } from './tool-projection.js';
import { memberView, viewMembers, type SliceView } from './slice-view.js';
import { hasHistoryTakenAsText, historyTakenAsText, withoutUnreadCacheControls } from './carried-history.js';
import { degradationRefusal } from './fidelity-decisions.js';
import {
  dropUnboundControls,
  withoutManualMode,
  translatedStateless,
  type RequestBehaviorAdmission,
  assertRequestBehavior,
  assertedRequest,
} from './behaviour-admission.js';

/** Which of the members' refusals a Group reports when none of them admits the request. */
type RefusalOf = (refusals: readonly MemberRefusal[]) => unknown;

const firstRefusal: RefusalOf = ([first]) => first?.error;

/**
 * The prepared input with the signed state the engine put back on its tool
 * calls after `request` was prepared, for members on the same API that take it.
 */
function withRestoredCalls(group: CompiledPublicGroup, source: SliceView, view: SliceView, prepared: CanonicalResponseRequest, request: CanonicalResponseRequest): CanonicalResponseRequest['input'] {
  if (view.slice.providerDialectId !== source.slice.providerDialectId || !admittedCapabilities(group, view.slice).has('continuation.signed-tool-state')
    || !Array.isArray(prepared.input) || !Array.isArray(request.input)) return prepared.input;
  const restored = new Map((request.input as readonly InputItem[]).flatMap((item) => (item.type === 'function_call' && item.providerState !== undefined
    ? [[item.callId, { arguments: item.arguments, providerState: item.providerState }] as const] : [])));
  return restored.size === 0 ? prepared.input : (prepared.input as readonly InputItem[]).map((item) => (
    item.type === 'function_call' && item.providerState === undefined ? { ...item, ...restored.get(item.callId) } : item));
}

/** The prepared request as `member`'s own slice admits it, with what of the conversation the member takes. */
export function memberRequest(group: CompiledPublicGroup, member: CompiledGroupMember, request: CanonicalResponseRequest): CanonicalResponseRequest {
  const source = SLICE_SOURCES.get(request);
  if (source === undefined) return request;
  const { providerDialectId } = memberSlice(group.group, member.binding.deployment);
  // A fallback Group serves the same wires as the Group the request was prepared for.
  const slice = source.group.group.operations.find((candidate) => candidate.providerDialectId === providerDialectId);
  if (slice === undefined) {
    if (source.group.group.operations.length === 1) return request;
    throw new CompiledGroupError(`Group ${source.group.group.groupId} has no ${providerDialectId} wire slice`);
  }
  const view = memberView(source.group, slice, source.needs, member, group);
  if (view.key === source.view.key) return request;
  const prepared = source.prepared.get(view.key) ?? preparedForView(source.group, view, source.needs, source.request);
  source.prepared.set(view.key, prepared);
  const effort = EFFORT_SELECTED_BY_ROUTER.get(request);
  const own = carryRequestAdmission(prepared, {
    ...prepared, input: withRestoredCalls(source.group, source.view, view, prepared, request), model: request.model, ...(request.stream === undefined ? {} : { stream: request.stream }),
    ...(effort === undefined ? {} : { reasoning: { ...prepared.reasoning, effort } }),
  });
  if (effort !== undefined) {
    REASONING_CONTROL_ORIGIN.set(own, 'group-default');
    EFFORT_SELECTED_BY_ROUTER.set(own, effort);
  }
  if (EFFORT_NOT_SET_BY_ROUTER.has(request)) EFFORT_NOT_SET_BY_ROUTER.add(own);
  return own;
}

export function preparedForView(group: CompiledPublicGroup, view: SliceView, needs: ReadonlySet<string>, request: CanonicalResponseRequest, refusalOf: RefusalOf = firstRefusal): CanonicalResponseRequest {
  const { slice } = view;
  const adopted = adoptCarriedReasoning(group, slice, request);
  const asserted = carryRequestAdmission(request, assertedRequest(group, slice, adopted.request));
  if (!REASONING_CONTROL_ORIGIN.has(asserted) && hasReasoningControl(request)) REASONING_CONTROL_ORIGIN.set(asserted, 'client');
  const approval = approvalOf(group);
  const prepare = (input: CanonicalResponseRequest, declaredDegradations: readonly FidelityDegradation[]) => {
    try {
      return approval.projection.prepareCanonicalRequest({ tenantId: group.tenantId, group: group.group, operation: slice, request: input, declaredDegradations });
    } catch (error) {
      if (error instanceof WireParseError) throw requestError('public request is invalid');
      if (error instanceof FidelityError) throw new FidelityError(error.issues, 'request', { cause: error });
      throw error;
    }
  };
  // The Messages codec must verify its original envelope before projecting
  // a hosted declaration or result, even for a Messages-speaking provider.
  const searchEnvelope = group.group.clientDialectId === 'anthropic.messages' && (hasHistoryTakenAsText(group, slice, asserted)
    || (searchDecision(group, slice, asserted) !== undefined && (asserted.tools?.some((tool) => tool.type === 'web_search')
      || (Array.isArray(asserted.input) && asserted.input.some((item) => item.type === 'web_search_call')))));
  // Native server-side fallback requires the original Messages envelope.
  // Translating search would discard its target list or its credit token.
  if (searchEnvelope && compiledAnthropicFallbackIntent(asserted, {
    clientDialectId: group.group.clientDialectId, requestContractId: group.group.projectionContract.requestContractId,
  }) !== undefined) throw unsupportedRequestError('Native fallback cannot preserve translated search', 'web-search-unsupported');
  const verified = searchEnvelope ? prepare(asserted, []) : undefined;
  let source = verified === undefined ? asserted : 'degradations' in verified ? verified.request : verified;
  // Canonicalisation checks exhaustion and deducts past calls for visible
  // history. With the signed blocks restored, the provider sees the
  // calls. Reducing the limit too would change the signed declaration.
  if (verified !== undefined && asserted.tools && signedSearch(asserted)
    && slice.providerDialectId === 'anthropic.messages') {
    source = { ...source, tools: asserted.tools };
  }
  carrySearches(asserted, source);
  const projectedTools = projectUnsupportedToolFamilies(group, slice, source, searchEnvelope && usesBasicMessagesSearch(asserted));
  const uncached = withoutUnreadCacheControls(group, slice, projectedTools.request);
  const history = historyTakenAsText(group, slice, uncached.request);
  const carried = gateCarriedReasoning(group, slice, history.request);
  const dropped = dropForeignReasoningState(group, slice, carried.request);
  const projectedReasoning = { request: dropped.request, degradations: [...adopted.degradations, ...carried.degradations, ...dropped.degradations] };
  const admitted = carryRequestAdmission(asserted, projectedReasoning.request);
  // A past custom call sent as text was never sent as a function.
  const projections = customRoundtripHistoryPath(history.request) !== undefined ? projectedTools.degradations
    : projectedTools.degradations.filter(({ path }) => path !== customRoundtripHistoryPath(source));
  if (projections.length > 0) PROJECTION_DEGRADATIONS.set(admitted, projections);
  assertProviderContinuationMetadata(admitted);
  let behavior: RequestBehaviorAdmission;
  try {
    assertRoundtripToolControls(group, slice, admitted);
    // This has to precede projection preparation and route construction: a
    // Group may deliberately narrow a provider's broader behavior/domain.
    behavior = publicRequestBehavior(group, slice, viewMembers(group, view, needs), admitted, refusalOf);
  } catch (error) {
    throw callerToolPosition(error, request, admitted);
  }
  const result = verified === undefined ? prepare(admitted, behavior.approximated)
    : 'degradations' in verified ? { ...verified, request: admitted } : admitted;
  // The drop runs after canonicalization: a native-preserved envelope is
  // fingerprinted against the request the codec parsed, so removing a
  // control before that check would read as tampering.
  const withoutUnbound = dropUnboundControls(slice, 'degradations' in result ? result.request : result, behavior.dropped);
  // The public ceiling may reject a pin, but only a selected member may
  // perform it and own its disclosure. A Group union is not that member.
  const pinned = translatedStateless(group, slice, withoutCarriedOrigins(withoutManualMode(slice, withoutUnbound.request)));
  const declared = [
    ...projections,
    ...uncached.degradations,
    ...history.degradations,
    ...projectedReasoning.degradations,
    ...withoutUnbound.degradations,
    ...('degradations' in result ? result.degradations : []),
  ];
  const prepared = carryRequestAdmission(admitted, pinned);
  if (request.reasoning != null) REQUESTED_REASONING.set(prepared, reasoningSettings(request));
  if (prepared.fidelity !== admitted.fidelity) {
    throw new CompiledGroupError(`Projection ${approval.projection.implementationId} changed the admitted fidelity policy`);
  }
  assertCanonicalResponseRequest(prepared);
  if (declared.length > 0) {
    if (prepared.fidelity === 'strict') {
      // A reshaped tool is the change the caller can make: send it at best
      // effort, or leave the tool out.
      const reshaped = projectedTools.projected;
      if (reshaped !== undefined) {
        throw unsupportedToolError(`Group ${group.group.groupId} reshapes tool ${reshaped.index} only at best effort`, 'tool-requires-best-effort', reshaped.index, reshaped.tool);
      }
      throw degradationRefusal(declared);
    }
    const unadmitted = declared.filter((degradation) => !admittedDegradation(slice.fidelityAdmission, degradation));
    if (unadmitted.length > 0) throw degradationRefusal(unadmitted);
    PROJECTION_DEGRADATIONS.set(prepared, Object.freeze([...declared]));
  }
  const projectionOmissions = 'degradations' in result ? result.projectionOmissions ?? [] : [];
  if (projectionOmissions.length > 0) {
    const projection = group.group.projectionContract;
    const echo = admitted.extensions?.['tokedex.chat-public']?.['unsignedReasoningEcho'] === true;
    if (projection.clientDialectId !== 'openai.chat-completions'
      || !projection.requestInputOmissions?.includes('chat.unsigned-reasoning-echo')
      || !echo
      || projectionOmissions.length !== 1
      || projectionOmissions.some((loss) => loss.code !== 'provider.degradation.chat.reasoning_echo_omitted'
        || loss.path !== '$.messages' || loss.action !== 'omit' || loss.source !== 'chat.unsigned-reasoning-echo')) {
      throw new CompiledGroupError('projection declared an unreviewed request omission');
    }
    if (prepared.fidelity === 'strict' && chatMemberKeepsEcho(group, admitted)) throw degradationRefusal(projectionOmissions);
    REQUEST_PROJECTION_OMISSIONS.set(prepared, deepFreeze(structuredClone(projectionOmissions)));
  }
  return prepared;
}

export function publicRequestBehavior(group: CompiledPublicGroup, slice: CompiledGroupOperation, members: readonly CompiledGroupMember[], request: CanonicalResponseRequest, refusalOf: RefusalOf): RequestBehaviorAdmission {
  // Only a fallback Group's member takes this view: it makes its own changes.
  if (members.length === 0) return { dropped: [], approximated: [] };
  const approved = approvalOf(group);
  const admissions: RequestBehaviorAdmission[] = [];
  const refusals: MemberRefusal[] = [];
  for (const member of members) {
    const operation = member.binding.deployment.operations.find((candidate) => candidate.operationId === slice.operationId);
    if (operation === undefined) throw new CompiledGroupError('admitted member operation is missing');
    try {
      admissions.push(assertRequestBehavior(group, slice, approved, member, request, operation.effectiveBehaviorBindings.filter((binding) => slice.effectiveBehaviorBindings.some((ceiling) => ceiling.behaviorContractId === binding.behaviorContractId))));
    } catch (error) {
      if (!admissionRefusal(error)) throw error;
      refusals.push({ member, error });
    }
  }
  if (admissions.length === 0) throw refusalOf(refusals) ?? unsupportedRequestError('No member admits the whole request');
  // A member that refused the original request must not become eligible
  // because a sibling omitted the very control it refused. When only some
  // members admit the request, let each prepare its own changes.
  if (admissions.length !== members.length) return { dropped: [], approximated: [] };
  // Only common transformations belong to public preparation. Alternative
  // members own their additional transformations and disclosures at selection.
  return {
    dropped: admissions[0]!.dropped.filter((parameter) => admissions.every((entry) => entry.dropped.includes(parameter))),
    approximated: admissions[0]!.approximated.filter((loss) => admissions.every((entry) => entry.approximated.some((candidate) => sameJson(candidate, loss)))),
  };
}
