import { KEYLESS_THINKING_DOMAINS } from '@tokedex/provider-configuration/messages-hosts';
import { mixesContinuationDomains } from '@tokedex/provider-configuration/vertex-hosts';
import { deploymentOperation, memberSlice } from '@tokedex/provider-configuration/group-operations';
import { assertCanonicalInput, type JsonObject, FidelityError, type CanonicalResponseRequest, type FidelityDegradation, type InputItem } from '@tokedex/core/ir';
import type { CompiledDeploymentGroup, CompiledGroupOperation } from '@tokedex/provider-configuration';
import { xaiReasoningOrigin } from '@tokedex/codecs/responses';
import { omitCompiledAnthropicReasoning, hasNativeRequestEnvelope, compiledAnthropicOpenAiReasoning, withCompiledAnthropicReasoning, withoutCompiledAnthropicCallSignatures } from '@tokedex/codecs/anthropic';
import { CHAT_REASONING_DETAILS_KEY, CHAT_REASONING_ECHO_EXTENSION, chatReasoningReplay, encryptedReasoningRequested, reasoningOrigin, sameReasoningOrigin, withReasoningOrigin, withoutReasoningOrigin, type ReasoningOrigin } from '@tokedex/codecs/openai-chat';
import { approvedProviderHosted } from '../bindings/compiled-bindings.js';
import type { ResponseCarrier } from './response-projection.js';
import { CompiledGroupError, requestError } from '../groups/compiled-group-errors.js';
import { type CompiledGroupMember, APPROVED_GROUPS, type CompiledPublicGroup } from '../groups/approved-groups.js';
import { carryRequestAdmission } from './request-admission-marks.js';
import { CANONICAL_REQUEST_CAPABILITIES, chatProviderContinuationStatePath } from './request-state.js';

/** A stored turn is replayed by the Group, so it records every slice's domain, not the serving member's. */
export function groupContinuationDomain(group: CompiledDeploymentGroup): string {
  return group.operations.map((slice) => slice.continuationDomainId).join('+');
}

/** The shortest replay retention among the Group's slices: a lease is stored before the turn that replays it picks a member. */
export function groupReplayRetentionMs(group: CompiledPublicGroup): number | undefined {
  const retentions = group.group.operations.flatMap((slice) => slice.replayRetentionMs ?? []);
  return retentions.length === 0 ? undefined : Math.min(...retentions);
}

export function continuationNamespace(group: CompiledPublicGroup): string {
  // A lease must not survive a compiled replacement, even when its public
  // alias and deployment happen to be unchanged. Core additionally pins the
  // selected route's deployment identity inside the lease itself.
  return [
    'compiled', group.configurationRevision, group.tenantId,
    group.group.clientDialectId, group.group.groupId,
    groupContinuationDomain(group.group), group.group.continuationPolicyId,
  ].join('\0');
}

/** Only failures another member could serve are admitted to compiled routing. */
/**
 * Whether a Group's members span continuation domains (Gemini on Google AI
 * Studio beside Vertex). Each host refuses the other's signature, and such a
 * Group retries that refusal on a member of another domain.
 */
export function membersSpanContinuationDomains(group: CompiledPublicGroup, members: readonly CompiledGroupMember[]): boolean {
  return group.group.operations.some((slice) => mixesContinuationDomains(slice.providerDialectId)
    && new Set(members.filter((member) => memberSlice(group.group, member.binding.deployment) === slice)
      .map((member) => deploymentOperation(member.binding.deployment).continuationDomainId)).size > 1);
}

const FOREIGN_REASONING_PATH = '$.input';

const FOREIGN_REASONING_FEATURE = 'operational.foreign-reasoning-replay';

// The signed replay families each target can read back, keyed by its sealed
// continuation domain: two providers can share a wire (xAI and OpenAI both
// speak Responses) and still read only their own state. A reasoning item
// signed by any other provider is history the target cannot interpret.
const NATIVE_REPLAY_STATE_TYPES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'anthropic.messages.conversation': ['anthropic.thinking', 'anthropic.redacted_thinking'],
  'minimax.messages.conversation': ['minimax.thinking'],
  // xAI serves grok on the Messages wire, so its thinking arrives in Anthropic's
  // shape, signed by xAI. It holds its own domain: neither host can read the
  // other's signature, and a Group serving both would retry on the other member.
  'xai.messages.conversation': ['anthropic.thinking', 'anthropic.redacted_thinking'],
  // Meta serves Muse on the Messages wire under its own signature custody.
  'meta.messages.conversation': ['anthropic.thinking', 'anthropic.redacted_thinking'],
  // Z.ai's GLM thinking blocks are interchangeable with those of the other GLM
  // Messages hosts (Baseten, Verda, FriendliAI, GMI Cloud), which share this
  // domain: each accepts the others' blocks, and none checks a signature.
  'zai.messages.conversation': ['anthropic.thinking', 'anthropic.redacted_thinking'],
  // Alibaba serves Qwen on the Messages wire; its thinking returns unsigned.
  'alibaba.messages.conversation': ['anthropic.thinking', 'anthropic.redacted_thinking'],
  'google.generate-content.conversation': ['google.thought_signature'],
  // Gemini on Vertex holds its own domain, reading its family's state type:
  // Vertex and the Gemini API refuse each other's signatures (compiler/signed-replay.ts).
  // Claude on Vertex shares the Anthropic Messages domain.
  'vertex.generate-content.conversation': ['google.thought_signature'],
  'openai.responses.conversation': ['openai.reasoning', 'openai.audio'],
  // Azure OpenAI reads OpenAI's state types but refuses OpenAI's encrypted
  // items (and OpenAI Azure's); a Group serving both retries that refusal on
  // the other host.
  'azure.responses.conversation': ['openai.reasoning', 'openai.audio'],
  'xai.responses.conversation': ['xai.reasoning'],
  // Bedrock Runtime's OpenAI-compatible Responses API reads OpenAI's reasoning
  // state but refuses another host's encrypted items, so it holds its own
  // domain. The surface serves no audio: an audio item stays foreign here.
  'amazon-bedrock-runtime.responses.conversation': ['openai.reasoning'],
  // Nebius's Responses API, under its own custody of OpenAI-shaped reasoning.
  'nebius.responses.conversation': ['openai.reasoning'],
  'upstage.responses.conversation': ['openai.reasoning'],
  'wafer.responses.conversation': ['openai.reasoning'],
  'bedrock.converse.conversation': ['bedrock.reasoning', 'bedrock.redacted_reasoning'],
  'cohere.chat.conversation': [],
  'openai.chat-completions.conversation': [],
});

// A public reasoning id decodes as an OpenAI reference whoever produced it;
// the router's id prefix is what names xAI's, on any carrier.
function replayStateKinds(item: InputItem): readonly string[] {
  if (xaiReasoningOrigin(item)) return ['xai.reasoning'];
  if (item.type !== 'reasoning' || !Array.isArray(item.providerState)) return [];
  return item.providerState.flatMap((state) => state !== null && typeof state === 'object' ? [state.type] : []);
}

/** The provider state types a continuation domain reads as its own; undefined for a domain with no row. */
export function nativeReplayStateTypes(continuationDomainId: string): readonly string[] | undefined {
  return Object.hasOwn(NATIVE_REPLAY_STATE_TYPES, continuationDomainId) ? NATIVE_REPLAY_STATE_TYPES[continuationDomainId] : undefined;
}

export function foreignSignedReasoningItem(operation: CompiledGroupOperation, item: InputItem, includeRequested: boolean): boolean {
  const kinds = replayStateKinds(item);
  if (kinds.length === 0) return false;
  // A Chat target's own replay is the router's plain envelope or the item's
  // visible text; its codec replays that, or refuses a mismatched echo.
  if (operation.providerDialectId === 'openai.chat-completions' && chatReasoningReplay(item, includeRequested) !== undefined) return false;
  const own = NATIVE_REPLAY_STATE_TYPES[operation.continuationDomainId];
  if (own === undefined) return false;
  return kinds.some((kind) => !own.includes(kind));
}

/**
 * Whether this target is sent the replay state an item holds and may take it
 * only under the key it was issued to. State another provider signed is
 * dropped from the target's request or refuses it; state of no known provider
 * counts as sent.
 */
export function sentKeyedReplayState(slice: CompiledGroupOperation, item: InputItem, request: CanonicalResponseRequest): boolean {
  if (foreignSignedToolCall(slice, item) || foreignSignedReasoningItem(slice, item, encryptedReasoningRequested(request))) return false;
  return !KEYLESS_THINKING_DOMAINS.includes(slice.continuationDomainId) || replayStateKinds(item).length === 0;
}

/**
 * A reasoning item the router minted on one provider's signed lane carries no
 * state another provider can read. A Group that declares the drop loses the
 * item rather than the resumed turn, on a shared wire as much as across
 * dialects; nothing is re-signed or re-interpreted.
 */
export function dropForeignReasoningState(
  group: CompiledPublicGroup,
  slice: CompiledGroupOperation,
  request: CanonicalResponseRequest,
): { readonly request: CanonicalResponseRequest; readonly degradations: readonly FidelityDegradation[] } {
  const decision = slice.fidelityAdmission.degradationDecisions.find((candidate) => (
    candidate.when.canonicalPath === FOREIGN_REASONING_PATH && candidate.when.semanticFeatureId === FOREIGN_REASONING_FEATURE && candidate.action === 'omit'
  ));
  // Strict preserves signed state or refuses the unsupported continuation.
  if (decision === undefined) return { request, degradations: [] };
  if (request.fidelity !== 'best_effort') {
    // A Group that signs its own tool turns admits signed tool state, so
    // another provider's signature on a call would reach a codec that can
    // only refuse its path.
    if (withoutUnreadCallSignatures(group, slice, request) !== request) {
      throw new CompiledGroupError(`Group ${group.group.groupId} does not admit requested behavior continuation.signed-tool-state`, {
        kind: 'UnsupportedRequest', publicReason: 'capability-unadmitted', publicValues: ['continuation.signed-tool-state'],
      });
    }
    return { request, degradations: [] };
  }
  const degradation = (feature: string, source: string, target: string, reason: string): FidelityDegradation => ({
    code: decision.resultContract.reportCode as FidelityDegradation['code'],
    path: FOREIGN_REASONING_PATH, feature, action: decision.action, source, target, reason,
  });
  const degradations: FidelityDegradation[] = [];
  const unsigned = withoutUnreadCallSignatures(group, slice, request);
  let dropped = unsigned;
  const declared = unsigned.input;
  if (Array.isArray(declared)) {
    const includeRequested = encryptedReasoningRequested(request);
    const unread = unreadReasoning(group, slice, unsigned);
    const input = declared.filter((item) => !foreignSignedReasoningItem(slice, item, includeRequested) && !unread(item));
    if (input.length !== declared.length) {
      dropped = omitCompiledAnthropicReasoning(unsigned, input);
      const signed = declared.some((item) => replayStateKinds(item).length > 0 && !input.includes(item));
      degradations.push(signed ? degradation('foreign signed reasoning item', 'reasoning.signed-state', 'provider_history_without_reasoning',
        'The item carries another provider\'s signed reasoning state, which this target cannot read or replay.')
        : degradation('unsigned reasoning', 'reasoning', 'provider_history_without_reasoning', 'This target takes back only reasoning it signed.'));
    }
  }
  if (unsigned !== request) {
    degradations.push(degradation('foreign signed tool call', 'continuation.signed-tool-state', 'provider_history_without_signature',
      'The tool call carries another provider\'s thought signature, which this target cannot read; the call and its output are kept.'));
  }
  return { request: dropped, degradations };
}

/** Whether a reasoning item holds state no binding of this Group admits back, whoever signed it. */
function unreadReasoning(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): (item: InputItem) => boolean {
  const admitted = admittedCapabilities(group, slice);
  const missing = [...CARRIED_REPLAY_CAPABILITIES, 'continuation.signed-tool-state'].filter((capabilityId) => !admitted.has(capabilityId));
  // A signature is replayed for the calls it precedes as well as for itself.
  const calls = (Array.isArray(request.input) ? request.input as readonly InputItem[] : []).filter((item) => item.type === 'function_call');
  return (item) => {
    if (item.type !== 'reasoning') return false;
    // The projection already omits a Chat caller's own echo, and says so.
    if (slice.providerDialectId === 'bedrock.converse' && replayStateKinds(item).length === 0) return request.extensions?.[CHAT_REASONING_ECHO_EXTENSION]?.['unsignedReasoningEcho'] !== true;
    // Only these two take a summary with nothing beside it.
    if (item.content.length === 0 && item.summary.some((part) => part.text !== '') && item.encryptedContent == null && replayStateKinds(item).length === 0
      && slice.providerDialectId !== 'openai.responses' && slice.providerDialectId !== 'cohere.chat') return true;
    const alone = { ...request, input: [item, ...calls] };
    return missing.some((capabilityId) => (capabilityId !== 'continuation.provider-state' || slice.providerDialectId !== 'openai.chat-completions' || chatProviderContinuationStatePath(alone) !== undefined)
      && CANONICAL_REQUEST_CAPABILITIES[capabilityId]?.(alone, slice.providerDialectId) === true);
  };
}

/** A call signed by Google, on a target that reads no Google signature. It is a function call's only replay state. */
function foreignSignedToolCall(slice: CompiledGroupOperation, item: InputItem): boolean {
  const own = NATIVE_REPLAY_STATE_TYPES[slice.continuationDomainId];
  return item.type === 'function_call' && item.providerState?.[0]?.type === 'google.thought_signature'
    && own !== undefined && !own.includes('google.thought_signature');
}

/**
 * Gemini signs the function call itself. A target that can't read that
 * signature is sent the call with its name, arguments and output, and loses
 * only the signature.
 */
function withoutUnreadCallSignatures(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): CanonicalResponseRequest {
  const unread = !admittedCapabilities(group, slice).has('continuation.signed-tool-state');
  let changed = false;
  const strip = (items: readonly InputItem[]): readonly InputItem[] => items.map((item) => {
    if (item.type !== 'function_call' || !(foreignSignedToolCall(slice, item) || (unread && item.providerState?.[0]?.type === 'google.thought_signature'))) return item;
    changed = true;
    const { providerState: _signature, ...call } = item;
    return call;
  });
  const input = Array.isArray(request.input) ? strip(request.input) : undefined;
  const instructions = Array.isArray(request.instructions) ? strip(request.instructions) : undefined;
  if (!changed) return request;
  const unsigned = input === undefined ? request : withoutCompiledAnthropicCallSignatures(request, input);
  return carryRequestAdmission(request, instructions === undefined ? unsigned : { ...unsigned, instructions });
}

/**
 * The one identity every member of a Group serves: its continuation domain and
 * the provider and upstream model of its deployments. A Group whose members
 * differ has none, so it replays no client-held state.
 */
function groupReasoningOrigin(group: CompiledPublicGroup, slice: CompiledGroupOperation): ReasoningOrigin | undefined {
  const deployments = (APPROVED_GROUPS.get(group)?.members ?? []).map((member) => member.binding.deployment);
  const first = deployments[0];
  if (first === undefined || deployments.some((deployment) => deployment.providerId !== first.providerId || deployment.upstreamModelId !== first.upstreamModelId)) return undefined;
  return { provider: first.providerId, continuationDomain: slice.continuationDomainId, model: first.upstreamModelId };
}

// Replay capabilities a client-held reasoning carrier can ask a Group for.
const CARRIED_REPLAY_CAPABILITIES = ['continuation.provider-state', 'reasoning.signed-state', 'reasoning.redacted-state'] as const;

function admittedReplayCapabilities(group: CompiledPublicGroup, slice: CompiledGroupOperation): ReadonlySet<string> {
  const admitted = admittedCapabilities(group, slice);
  return new Set(CARRIED_REPLAY_CAPABILITIES.filter((capabilityId) => admitted.has(capabilityId)));
}

/** Every capability a binding of the Group's slice names. */
export function admittedCapabilities(group: CompiledPublicGroup, slice: CompiledGroupOperation): ReadonlySet<string> {
  const approved = APPROVED_GROUPS.get(group);
  return new Set(slice.effectiveBehaviorBindings.flatMap((binding) => approved?.behaviorContracts.get(binding.behaviorContractId)?.capabilityId ?? []));
}

// Reviewed Claude emits native bytes and MiniMax has its own carrier.
// Neither can be the issuer of a Messages origin label.
function emitsMessagesLabel(domain: string): boolean {
  return domain !== 'anthropic.messages.conversation' && domain !== 'minimax.messages.conversation';
}

// A Chat member sends echoed `reasoning_content` back to its host; a member on another API can only leave it out.
export function chatMemberKeepsEcho(group: CompiledPublicGroup, request: CanonicalResponseRequest): boolean {
  const ingress = request.extensions?.[CHAT_REASONING_ECHO_EXTENSION];
  return ingress?.['unsignedReasoningEcho'] === true && ingress['replayable'] === true
    && group.group.operations.some((slice) => slice.providerDialectId === 'openai.chat-completions');
}

/** The carrier for output a Group served, which it emits only for state its own bindings admit back. */
export function servingResponseCarrier(serving: CompiledPublicGroup, deploymentId: string): ResponseCarrier | undefined {
  const deployment = APPROVED_GROUPS.get(serving)?.members.find((member) => member.deploymentId === deploymentId)?.binding.deployment;
  if (deployment === undefined) return undefined;
  const slice = memberSlice(serving.group, deployment);
  const capabilities = admittedReplayCapabilities(serving, slice);
  if (serving.group.clientDialectId === 'anthropic.messages' && slice.providerDialectId === 'anthropic.messages') {
    const binding = APPROVED_GROUPS.get(serving)?.members.find((member) => member.deploymentId === deploymentId)?.binding;
    const custom = binding && (approvedProviderHosted(binding) || deployment.providerId === 'operator');
    if (custom || emitsMessagesLabel(slice.continuationDomainId)) {
      return { capabilities, messages: true, origin: {
        provider: deployment.providerId,
        continuationDomain: custom ? 'custom.messages' : slice.continuationDomainId,
        model: custom ? deployment.upstreamModelId : serving.group.canonicalModelId,
      } };
    }
    return undefined;
  }
  // State a mixed Group carries back could never replay: its echo has no one identity to match.
  const origin = groupReasoningOrigin(serving, slice);
  if (capabilities.size === 0 || origin === undefined) return undefined;
  const served = { provider: deployment.providerId, continuationDomain: slice.continuationDomainId, model: deployment.upstreamModelId };
  return sameReasoningOrigin(origin, served) ? { origin, capabilities } : undefined;
}

/**
 * A Messages client's router carrier is read only by a Group whose sealed
 * bindings admit every replay capability the carried state needs. To any other
 * Group it is a signature of opaque native bytes. A Chat client's carrier is
 * read by every Group, since no other provider's signature can take its form.
 */
export function adoptCarriedReasoning(
  group: CompiledPublicGroup,
  slice: CompiledGroupOperation,
  request: CanonicalResponseRequest,
): { readonly request: CanonicalResponseRequest; readonly degradations: readonly FidelityDegradation[] } {
  const admitted = admittedReplayCapabilities(group, slice);
  const dialect = slice.providerDialectId;
  const needs = (item: InputItem): boolean => CARRIED_REPLAY_CAPABILITIES.every((capabilityId) => admitted.has(capabilityId)
    || CANONICAL_REQUEST_CAPABILITIES[capabilityId]?.({ ...request, input: [item] }, dialect) !== true);
  if (group.group.clientDialectId === 'anthropic.messages') {
    const carried = compiledAnthropicOpenAiReasoning(request);
    if (carried.size === 0) return { request, degradations: [] };
    // The Anthropic wire would take the router's envelope, well-formed or
    // not, as a native signature, whichever continuation domain it serves;
    // its bytes never reach it.
    if (dialect === 'anthropic.messages') {
      return dropOrRefuseCarried(slice, request, (item) => carried.has(item));
    }
    if (!admitted.has('continuation.provider-state')) return { request, degradations: [] };
    const replacements = new Map<InputItem, Extract<InputItem, { readonly type: 'reasoning' }>>();
    for (const [item, entry] of carried) {
      if ('invalid' in entry) throw requestError(entry.invalid);
      if (item.type !== 'reasoning') continue;
      const { origin, itemId, encryptedContent } = entry.carrier;
      const text = [...item.content, ...item.summary].map((part) => part.text).join('');
      replacements.set(item, withReasoningOrigin({
        type: 'reasoning', id: itemId, assistantMessageId: item.assistantMessageId, content: [],
        summary: text === '' ? [] : [{ type: 'summary_text', text }],
        encryptedContent, providerState: [{ type: 'openai.reasoning', itemId, encryptedContent }],
      }, origin));
    }
    return { request: [...replacements.values()].every(needs) ? withCompiledAnthropicReasoning(request, replacements) : request, degradations: [] };
  }
  return { request: adoptChatReasoningDetails(request), degradations: [] };
}

/** `gateCarriedReasoning` turns what this Group can't replay into the plain echo its visible text already is. */
function adoptChatReasoningDetails(request: CanonicalResponseRequest): CanonicalResponseRequest {
  const ingress = request.extensions?.[CHAT_REASONING_ECHO_EXTENSION];
  const alternative = ingress?.[CHAT_REASONING_DETAILS_KEY];
  if (ingress === undefined || alternative === undefined) return request;
  if (alternative === null || typeof alternative !== 'object' || Array.isArray(alternative)) throw new CompiledGroupError('Chat reasoning_details carrier is not a request');
  const carrier = alternative as JsonObject;
  if (typeof carrier['invalid'] === 'string') throw requestError(carrier['invalid']);
  const decoded: unknown = carrier['input'];
  assertCanonicalInput(decoded, '$.input');
  if (!Array.isArray(decoded)) throw new CompiledGroupError('Chat reasoning_details carrier is not canonical history');
  const input: readonly InputItem[] = decoded;
  const { [CHAT_REASONING_ECHO_EXTENSION]: _ingress, ...extensions } = request.extensions ?? {};
  const carriedIngress = carrier['ingress'];
  const { extensions: _extensions, ...rest } = request;
  const withExtensions = carriedIngress === undefined ? extensions : { ...extensions, [CHAT_REASONING_ECHO_EXTENSION]: carriedIngress as JsonObject };
  return { ...rest, input, ...(Object.keys(withExtensions).length > 0 ? { extensions: withExtensions } : {}) };
}

/**
 * The origin tag has done its work once the request is admitted and
 * projected; no provider codec or stored history sees it.
 */
export function withoutCarriedOrigins(request: CanonicalResponseRequest): CanonicalResponseRequest {
  if (!Array.isArray(request.input)) return request;
  const replacements = new Map<InputItem, Extract<InputItem, { readonly type: 'reasoning' }>>();
  for (const item of request.input) if (item.type === 'reasoning' && reasoningOrigin(item) !== undefined) replacements.set(item, withoutReasoningOrigin(item));
  return replacements.size === 0 ? request : withCompiledAnthropicReasoning(request, replacements);
}

/**
 * Reasoning state a Chat or Messages client carried back replays only to the
 * provider, continuation domain and model that produced it, and only where the
 * Group's sealed bindings admit that replay. Anything else never reaches the
 * target: on Chat it becomes the plain echo its visible text already is, which
 * the projection replays, omits and discloses, or refuses; on Messages it is
 * the foreign signed state the Group drops or refuses.
 */
export function gateCarriedReasoning(
  group: CompiledPublicGroup,
  slice: CompiledGroupOperation,
  request: CanonicalResponseRequest,
): { readonly request: CanonicalResponseRequest; readonly degradations: readonly FidelityDegradation[] } {
  const declared = request.input;
  if (Array.isArray(declared) && hasNativeRequestEnvelope(request) && group.group.clientDialectId === 'anthropic.messages' && slice.providerDialectId === 'anthropic.messages') {
    const members = APPROVED_GROUPS.get(group)?.members ?? [];
    const custom = members.some(({ binding }) => approvedProviderHosted(binding) || binding.deployment.providerId === 'operator');
    const domain = slice.continuationDomainId;
    const foreign = (item: InputItem): boolean => {
      if (item.type !== 'reasoning') return false;
      const origin = reasoningOrigin(item);
      // Unlike OpenAI encrypted items, reviewed Messages state survives a
      // host change within one model and continuation domain.
      if (origin) return custom
        ? origin.continuationDomain !== 'custom.messages' || !members.every(({ binding: { deployment } }) =>
          deployment.providerId === origin.provider && deployment.upstreamModelId === origin.model)
        : !emitsMessagesLabel(domain) || origin.continuationDomain !== domain || origin.model !== group.group.canonicalModelId
          || !members.some(({ binding }) => binding.deployment.providerId === origin.provider);
      const kind = item.providerState?.[0]?.type;
      if (kind === undefined) return domain === 'anthropic.messages.conversation' && !custom;
      if (kind === 'minimax.thinking') return custom || domain !== 'minimax.messages.conversation';
      return (kind === 'anthropic.thinking' || kind === 'anthropic.redacted_thinking') && (custom || domain !== 'anthropic.messages.conversation');
    };
    if (declared.some(foreign)) return dropOrRefuseCarried(slice, request, foreign);
    return { request, degradations: [] };
  }
  if (!Array.isArray(declared) || !declared.some((item) => reasoningOrigin(item) !== undefined)) return { request, degradations: [] };
  const serving = groupReasoningOrigin(group, slice);
  const own = NATIVE_REPLAY_STATE_TYPES[slice.continuationDomainId] ?? [];
  const admitted = admittedReplayCapabilities(group, slice);
  const dialect = slice.providerDialectId;
  const mismatched = (item: InputItem): boolean => {
    const origin = reasoningOrigin(item);
    return origin !== undefined && (serving === undefined || !sameReasoningOrigin(origin, serving)
      || !replayStateKinds(item).every((kind) => own.includes(kind))
      || CARRIED_REPLAY_CAPABILITIES.some((capabilityId) => !admitted.has(capabilityId) && CANONICAL_REQUEST_CAPABILITIES[capabilityId]?.({ ...request, input: [item] }, dialect) === true));
  };
  if (!declared.some(mismatched)) return { request, degradations: [] };
  if (group.group.clientDialectId === 'openai.chat-completions') {
    const ingress = request.extensions?.[CHAT_REASONING_ECHO_EXTENSION];
    const input = declared.map((item): InputItem => item.type !== 'reasoning' || !mismatched(item) ? item : {
      type: 'reasoning', assistantMessageId: item.assistantMessageId, summary: [],
      content: [...item.content, ...(item.content.length > 0 ? [] : item.summary)].map((part) => ({ type: 'reasoning_text' as const, text: part.text })),
      extensions: { [CHAT_REASONING_ECHO_EXTENSION]: { reasoningContentEcho: true } },
    });
    const echo = { ...ingress, unsignedReasoningEcho: true, ...(ingress === undefined || ingress['replayable'] === true ? { replayable: true } : {}) };
    return { request: { ...request, input, extensions: { ...request.extensions, [CHAT_REASONING_ECHO_EXTENSION]: echo } }, degradations: [] };
  }
  return dropOrRefuseCarried(slice, request, mismatched);
}

/** Carried reasoning the target cannot replay: the Group's reviewed foreign-state drop, or a refusal. */
function dropOrRefuseCarried(
  slice: CompiledGroupOperation,
  request: CanonicalResponseRequest,
  foreign: (item: InputItem) => boolean,
): { readonly request: CanonicalResponseRequest; readonly degradations: readonly FidelityDegradation[] } {
  const declared = Array.isArray(request.input) ? request.input : [];
  const unsigned = declared.some((item) => item.type === 'reasoning' && !item.providerState?.length && !item.encryptedContent && foreign(item));
  const decision = slice.fidelityAdmission.degradationDecisions.find((candidate) => (
    candidate.when.canonicalPath === FOREIGN_REASONING_PATH && candidate.when.semanticFeatureId === FOREIGN_REASONING_FEATURE && candidate.action === 'omit'
  ));
  if (decision === undefined) {
    throw new FidelityError([{ path: FOREIGN_REASONING_PATH, feature: unsigned ? 'unsigned thinking' : 'reasoning state from another provider or model', fidelity: 'unsupported' }], 'request');
  }
  return {
    request: omitCompiledAnthropicReasoning(request, declared.filter((item) => !foreign(item))),
    degradations: [{
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: FOREIGN_REASONING_PATH,
      feature: unsigned ? 'unsigned thinking' : 'foreign signed reasoning item',
      action: decision.action,
      source: unsigned ? 'reasoning' : 'reasoning.signed-state',
      target: 'provider_history_without_reasoning',
      reason: unsigned ? 'This target requires a signature on thinking blocks.'
        : 'The item carries reasoning state another provider or model produced, which this target cannot read or replay.',
    }],
  };
}
