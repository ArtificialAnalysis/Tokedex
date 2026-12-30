import {
  type CanonicalResponseRequest,
  type InputItem,
  nativeRequestPreservation,
  FidelityError,
  type JsonObject,
  nativeRequestPreservationCapability,
  type ReasoningEffort,
} from '@tokedex/core/ir';
import {
  hasNativeRequestEnvelope,
  protectedBody,
  headersByCapability,
  bodiesByCapability,
  fingerprint,
  type NativeRequestBodyState,
  hasCompiledAnthropicMessageEffort,
} from './request-state.js';
import { ANTHROPIC_BETA_HEADER } from '../beta-header.js';
import { isOutputEffort } from '../efforts.js';
import { decodeCompiledAnthropicRequest } from './decode-request.js';
import { issueNativeRequestPreservationMarker } from '@tokedex/core/internal/native-request-preservation';
import { type OpenAiReasoningCarrier, publicOpenAiReasoningCarrier } from '../thinking-origin.js';
import { type AnthropicMessagesWire, messagesWireSupport } from '../messages-wire.js';
import type { NativeObject } from './wire-values.js';
import { adaptiveManualBudgetTier, ADAPTIVE_DEFAULT_EFFORT, cappedManualBudget } from '../thinking-support.js';
import { askedNativeBody } from './inert-fields.js';

/** Only a verified removal of entire reasoning items may rebind preservation. */
export function omitCompiledAnthropicReasoning(request: CanonicalResponseRequest, input: readonly InputItem[]): CanonicalResponseRequest {
  if (!hasNativeRequestEnvelope(request)) return { ...request, input };
  const marker = nativeRequestPreservation(request)!;
  const state = protectedBody(request, marker.association)!;
  if (!Array.isArray(request.input)) throw new FidelityError([{ path: '$.input', feature: 'native reasoning rewrite integrity', fidelity: 'unsupported' }]);
  const retained = new Set(input);
  const removed = request.input.filter((item) => !retained.has(item));
  const expected = request.input.filter((item) => retained.has(item));
  if (input.length !== expected.length || input.some((item, index) => item !== expected[index])
    || removed.some((item) => item.type !== 'reasoning')) {
    throw new FidelityError([{ path: '$.input', feature: 'native reasoning rewrite integrity', fidelity: 'unsupported' }]);
  }
  if (state.originalBody.fallback_credit_token != null) throw new FidelityError([{ path: '$.input', feature: 'reasoning omission changes a fallback-credit matched field', fidelity: 'unsupported' }]);
  const removedIds = new Set(removed.map((item) => 'id' in item ? item.id : undefined));
  const slots = state.reasoningSlots.filter((slot) => removedIds.has(slot.id));
  if (slots.length !== removed.length) throw new FidelityError([{ path: '$.input', feature: 'native reasoning rewrite integrity', fidelity: 'unsupported' }]);
  const messages = state.originalBody.messages as readonly JsonObject[];
  const originalBody = {
    ...state.originalBody,
    messages: messages.flatMap((message, messageIndex) => {
      const dropped = slots.filter((slot) => slot.message === messageIndex);
      if (dropped.length === 0) return [message];
      const content = (message.content as readonly JsonObject[]).filter((_block, index) => !dropped.some((slot) => slot.block === index));
      return content.length === 0 ? [] : [{ ...message, content }];
    }),
  };
  // Decode the rewritten body again to obtain fresh slot positions, using
  // the same protocol headers for header-gated controls.
  const headers = headersByCapability.get(nativeRequestPreservationCapability(request)!);
  const wireHeaders = new Headers();
  if (headers?.version !== undefined) wireHeaders.set('anthropic-version', headers.version);
  if (headers?.betas !== undefined) wireHeaders.set(ANTHROPIC_BETA_HEADER, headers.betas.join(','));
  const decoded = decodeCompiledAnthropicRequest(originalBody, marker.association, wireHeaders);
  const decodedState = bodiesByCapability.get(nativeRequestPreservationCapability(decoded)!)!;
  const remaining = state.reasoningSlots.filter((slot) => !removedIds.has(slot.id));
  return rebound(request, { ...request, input }, { originalBody, reasoningSlots: decodedState.reasoningSlots.map((slot, index) => ({ ...slot, id: remaining[index]!.id })) });
}

/** Preservation rebound to `result`, whose body is `state`'s. */
function rebound(request: CanonicalResponseRequest, result: CanonicalResponseRequest, state: Omit<NativeRequestBodyState, 'fingerprint'>): CanonicalResponseRequest {
  const capability = issueNativeRequestPreservationMarker(result, nativeRequestPreservation(request)!);
  bodiesByCapability.set(capability, Object.freeze({ ...state, fingerprint: fingerprint(result) }));
  const headers = headersByCapability.get(nativeRequestPreservationCapability(request)!);
  if (headers !== undefined) headersByCapability.set(capability, headers);
  return result;
}

/**
 * The request with `input`, whose calls lost their signatures, and with the
 * signatures off its preserved body too. Messages has one signature on a call:
 * Gemini's, which no target of a preserved body reads.
 */
export function withoutCompiledAnthropicCallSignatures(request: CanonicalResponseRequest, input: readonly InputItem[]): CanonicalResponseRequest {
  if (!hasNativeRequestEnvelope(request)) return { ...request, input };
  const state = protectedBody(request, nativeRequestPreservation(request)!.association)!;
  if (state.originalBody.fallback_credit_token != null) throw new FidelityError([{ path: '$.input', feature: 'signature omission changes a fallback-credit matched field', fidelity: 'unsupported' }]);
  const messages = (state.originalBody.messages as readonly JsonObject[]).map((message) => !Array.isArray(message.content) ? message : {
    ...message, content: (message.content as readonly JsonObject[]).map((block) => {
      if (block.type !== 'tool_use') return block;
      const { signature: _signature, ...call } = block;
      return call;
    }),
  });
  return rebound(request, { ...request, input }, { ...state, originalBody: { ...state.originalBody, messages } });
}

/**
 * The encrypted Responses reasoning a Messages client carried in thinking
 * signatures, by the reasoning item each block decoded to. The item itself
 * decodes as any thinking block does; only a Group whose bindings admit
 * provider continuation state reads this, through
 * `withCompiledAnthropicReasoning`.
 */
export function compiledAnthropicOpenAiReasoning(request: CanonicalResponseRequest): ReadonlyMap<InputItem, { readonly carrier: OpenAiReasoningCarrier } | { readonly invalid: string }> {
  const capability = nativeRequestPreservationCapability(request);
  const state = capability === undefined ? undefined : bodiesByCapability.get(capability);
  const found = new Map<InputItem, { readonly carrier: OpenAiReasoningCarrier } | { readonly invalid: string }>();
  if (state === undefined || state.fingerprint !== fingerprint(request) || !Array.isArray(request.input)) return found;
  const messages = state.originalBody.messages as readonly JsonObject[];
  for (const slot of state.reasoningSlots) {
    const block = (messages[slot.message]?.content as readonly JsonObject[] | undefined)?.[slot.block];
    const carried = block?.type === 'thinking' && typeof block.signature === 'string' ? publicOpenAiReasoningCarrier(block.signature) : undefined;
    const item = request.input.find((entry) => entry.type === 'reasoning' && entry.id === slot.id);
    if (carried !== undefined && item !== undefined) found.set(item, carried);
  }
  return found;
}

/** Replaces reasoning items one-for-one and rebinds native preservation to the result. */
export function withCompiledAnthropicReasoning(request: CanonicalResponseRequest, replacements: ReadonlyMap<InputItem, Extract<InputItem, { readonly type: 'reasoning' }>>): CanonicalResponseRequest {
  if (!Array.isArray(request.input)) throw new FidelityError([{ path: '$.input', feature: 'native reasoning rewrite integrity', fidelity: 'unsupported' }]);
  const input = request.input.map((item) => replacements.get(item) ?? item);
  if (!hasNativeRequestEnvelope(request)) return { ...request, input };
  const marker = nativeRequestPreservation(request)!;
  const state = protectedBody(request, marker.association)!;
  const ids = new Map([...replacements].map(([from, to]) => [from.type === 'reasoning' ? from.id : undefined, to.id]));
  if (ids.has(undefined) || [...ids.values()].some((id) => id === undefined)) throw new FidelityError([{ path: '$.input', feature: 'native reasoning rewrite integrity', fidelity: 'unsupported' }]);
  return rebound(request, { ...request, input }, { ...state, reasoningSlots: state.reasoningSlots.map((slot) => ({ ...slot, id: ids.get(slot.id) ?? slot.id })) });
}

/**
 * States a Group's default effort on a preserved request whose caller named no
 * reasoning: the effort joins the original body as `output_config.effort` and
 * the canonical request as `reasoning.effort`, which is what decoding that body
 * gives, and preservation is rebound to the result; any other output control,
 * such as a format, stays beside it. A body that states thinking or an effort,
 * a server-side fallback or a fallback credit is refused: the default fills only
 * an omission, and a fallback inherits or matches the body's controls.
 */
export function withCompiledAnthropicDefaultEffort(request: CanonicalResponseRequest, effort: ReasoningEffort): CanonicalResponseRequest {
  const marker = nativeRequestPreservation(request);
  const state = marker === undefined ? undefined : protectedBody(request, marker.association);
  const refused = (path: string): never => { throw new FidelityError([{ path, feature: 'a Group default effort on a native request that carries reasoning or fallback controls', fidelity: 'unsupported' }], 'request'); };
  if (marker === undefined || state === undefined) throw new FidelityError([{ path: '$', feature: 'native default effort preservation integrity', fidelity: 'unsupported' }]);
  if (!isOutputEffort(effort)) refused('$.reasoning.effort');
  const body = state.originalBody;
  const asked = askedNativeBody(body);
  for (const key of ['thinking', 'fallbacks', 'fallback_credit_token']) if (Object.hasOwn(asked, key)) refused(`$.${key}`);
  const config = body.output_config;
  if (config !== undefined && (typeof config !== 'object' || config === null || Array.isArray(config) || Object.hasOwn(config, 'effort'))) refused('$.output_config');
  if (hasCompiledAnthropicMessageEffort(request)) refused('$.messages');
  return rebound(request, { ...request, reasoning: { ...request.reasoning, effort } }, { ...state, originalBody: { ...body, output_config: { ...(config as JsonObject | undefined), effort } } });
}

export function withOmittedReasoning(wire: JsonObject, messagesWire: AnthropicMessagesWire | undefined): JsonObject {
  if (messagesWire?.omittedReasoning !== 'adaptive' || Object.hasOwn(wire, 'thinking')) return wire;
  return { ...wire, thinking: { type: 'adaptive' } };
}

// A host that refuses a thinking budget beside an output effort gets adaptive
// thinking at that effort; the analysis reports the dropped budget.
export function withAdaptiveForRefusedPair(wire: JsonObject, messagesWire: AnthropicMessagesWire | undefined): JsonObject {
  const thinking = wire.thinking as NativeObject | undefined;
  const effort = (wire.output_config as NativeObject | undefined)?.effort;
  if (messagesWire?.budgetWithEffort !== 'refused' || thinking?.type !== 'enabled' || effort === undefined || effort === null) return wire;
  const { budget_tokens: _budget, ...rest } = thinking;
  return { ...wire, thinking: { ...rest, type: 'adaptive' } };
}

export function withManualThinking(wire: JsonObject, model: string, messagesWire: AnthropicMessagesWire | undefined): JsonObject {
  const thinking = wire.thinking as NativeObject | undefined;
  const outputConfig = wire.output_config as NativeObject | undefined;
  const effort = outputConfig?.effort;
  const adaptiveRequested = thinking?.type === 'adaptive';
  const effortOnlyRequested = thinking === undefined && typeof effort === 'string';
  if (!adaptiveRequested && !effortOnlyRequested) return wire;
  if (messagesWireSupport(messagesWire, 'thinkingBlock', '$.reasoning') === 'absent') return wire;
  const adaptive = adaptiveRequested && messagesWireSupport(messagesWire, 'adaptiveThinking', '$.reasoning') === 'absent';
  const effortOnly = effortOnlyRequested && messagesWireSupport(messagesWire, 'outputEffort', '$.reasoning') === 'absent';
  if (!adaptive && !effortOnly) return wire;
  const tier = adaptiveManualBudgetTier(String(effort ?? ADAPTIVE_DEFAULT_EFFORT), adaptive && typeof effort === 'string' && messagesWireSupport(messagesWire, 'outputEffort', '$.reasoning') === 'accepted');
  const budget = tier === undefined ? undefined : cappedManualBudget(tier, typeof wire.max_tokens === 'number' ? wire.max_tokens : undefined);
  if (budget === undefined) throw new FidelityError([{ path: '$.reasoning', feature: `manual thinking budget on "${model}"`, fidelity: 'unsupported' }]);
  const manual = { type: 'enabled', budget_tokens: budget, ...(thinking !== undefined && 'display' in thinking ? { display: thinking.display } : {}) } as JsonObject;
  const { effort: _effort, ...config } = outputConfig ?? {};
  const keptConfig = messagesWireSupport(messagesWire, 'outputEffort', '$.reasoning') === 'accepted' ? outputConfig : config;
  const entries = Object.entries(wire).flatMap(([key, value]): [string, unknown][] => {
    if (key === 'thinking') return [[key, manual]];
    if (key === 'output_config') return keptConfig !== undefined && Object.keys(keptConfig).length > 0 ? [[key, keptConfig]] : [];
    return [[key, value]];
  });
  if (thinking === undefined) entries.push(['thinking', manual]);
  return Object.fromEntries(entries) as JsonObject;
}

export function preservedThinkingBudget(wire: JsonObject): number | undefined {
  const thinking = wire.thinking;
  if (typeof thinking !== 'object' || thinking === null || Array.isArray(thinking)) return undefined;
  const budget = (thinking as NativeObject).budget_tokens;
  return (thinking as NativeObject).type === 'enabled' && typeof budget === 'number' ? budget : undefined;
}
