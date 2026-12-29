import type { CanonicalResponse, FidelityDecision, FidelityDegradation, FidelityIssue, ModelInvocationResult, ModelStreamEvent, OutputItem } from '@tokedex/core/ir';
import type { CompiledDeploymentGroup } from '@tokedex/provider-configuration';
import { withReasoningOrigin, type ReasoningOrigin } from '@tokedex/codecs/openai-chat';

/** Output omissions selected by a sealed public projection for the actual native wire. */
export function responseProjectionPolicy(root: CompiledDeploymentGroup, servingDialectId: string | undefined) {
  return (root.projectionContract.responseOutputOmissions ?? [])
    .filter((entry) => entry.providerDialectId === servingDialectId);
}

type Policy = ReturnType<typeof responseProjectionPolicy>;

const ciphertextOmission: FidelityDegradation = Object.freeze({
  code: 'provider.degradation.response.encrypted_reasoning_omitted',
  path: '$.output[*].encryptedContent',
  feature: 'encrypted Responses reasoning',
  action: 'omit',
  source: 'reasoning.encryptedContent',
  target: 'public_response_without_encrypted_reasoning',
  reason: 'The public Chat or Messages response omits encrypted Responses reasoning; visible reasoning and summaries are preserved. No lossless replay custody is provided.',
});

const thinkingSignatureOmission: FidelityDegradation = Object.freeze({
  code: 'provider.degradation.anthropic.thinking_signature_omitted',
  path: '$.reasoning',
  feature: 'Anthropic thinking signature',
  action: 'omit',
  source: 'anthropic.thinking',
  reason: 'Chat has no carrier for the signature on Anthropic thinking; visible thinking and summaries are preserved without signed replay state.',
});

const minimaxSignatureOmission: FidelityDegradation = Object.freeze({
  ...thinkingSignatureOmission,
  feature: 'MiniMax thinking signature',
  source: 'minimax.thinking',
  reason: 'Chat has no carrier for the signature on MiniMax thinking; visible thinking and summaries are preserved without signed replay state.',
});

const redactedThinkingOmission: FidelityDegradation = Object.freeze({
  code: 'provider.degradation.anthropic.redacted_thinking_omitted',
  path: '$.reasoning',
  feature: 'Anthropic redacted thinking',
  action: 'omit',
  source: 'anthropic.redacted_thinking',
  reason: 'Chat has no carrier for redacted Anthropic thinking; the answer is returned without it and without its replay state.',
});

const blockOrderChange: FidelityDegradation = Object.freeze({
  code: 'provider.degradation.chat.block_order_changed',
  path: '$.output',
  feature: 'interleaved assistant output',
  action: 'approximate',
  source: 'interleaved_output',
  target: 'reasoning_then_text_then_tool_calls',
  reason: 'A buffered Chat Completions message has one place each for reasoning, text and tool calls, so it cannot show that some text or reasoning came later. All of it is returned, in order within each place.',
});

// The order a buffered Chat message implies. A hosted search has no place of its own.
const CHAT_PLACE: Partial<Record<OutputItem['type'], number>> = { web_search_call: 0, reasoning: 0, message: 1, function_call: 2, custom_tool_call: 2 };

/**
 * A buffered reply's items in the order a Chat message implies, or `undefined`
 * when they are in it already or cannot be moved. Reasoning that still holds
 * state must return to the provider where it was, so it is left for the Chat
 * encoder to refuse.
 */
function chatOrder(output: readonly OutputItem[]): readonly OutputItem[] | undefined {
  let latest = 0;
  let moved = false;
  for (const item of output) {
    const place = CHAT_PLACE[item.type];
    if (place === undefined) return undefined;
    if (place < latest && item.type !== 'web_search_call') {
      if (item.type === 'reasoning' && (item.providerState !== undefined || item.encryptedContent !== undefined)) return undefined;
      moved = true;
    }
    latest = Math.max(latest, place);
  }
  return moved ? [0, 1, 2].flatMap((place) => output.filter((item) => CHAT_PLACE[item.type] === place)) : undefined;
}

/** The request's fidelity mode: omitting redacted thinking and changing block order are best effort only, and strict leaves both to refuse. */
export type ResponseProjectionMode = FidelityDecision['policy'];

/**
 * Who produced the served output, and the replay capabilities the serving
 * Group's sealed bindings admit. State is carried to the client only where the
 * same Group would admit it back; otherwise it is omitted and disclosed.
 */
export interface ResponseCarrier {
  readonly origin: ReasoningOrigin;
  readonly messages?: boolean;
  readonly capabilities: ReadonlySet<string>;
}

const carries = (carrier: ResponseCarrier | undefined, capabilityId: string): carrier is ResponseCarrier => carrier?.capabilities.has(capabilityId) === true;

function projectItem(item: OutputItem, policy: Policy, carrier: ResponseCarrier | undefined, mode: ResponseProjectionMode): { item: OutputItem; degradations: readonly FidelityDegradation[] } {
  if (item.type !== 'reasoning') return { item, degradations: [] };
  const degradations: FidelityDegradation[] = [];
  let visible = item;
  let carried = carrier?.messages === true;
  if (policy.some((entry) => entry.kind === 'encrypted-reasoning') && item.encryptedContent !== undefined) {
    const ciphertext = typeof item.encryptedContent === 'string' && item.encryptedContent.length > 0;
    if (ciphertext && item.id !== undefined && carries(carrier, 'continuation.provider-state')) carried = true;
    else {
      if (ciphertext) degradations.push(ciphertextOmission);
      const { encryptedContent: _encrypted, ...rest } = visible;
      visible = rest;
    }
  }
  if (policy.some((entry) => entry.kind === 'anthropic-thinking-signature')
    && (item.providerState?.[0]?.type === 'anthropic.thinking' || item.providerState?.[0]?.type === 'anthropic.redacted_thinking')) {
    const state = item.providerState[0];
    const signed = state.type === 'anthropic.thinking' ? state.signature.length > 0 : state.data.length > 0;
    if (signed && carries(carrier, state.type === 'anthropic.thinking' ? 'reasoning.signed-state' : 'reasoning.redacted-state')) carried = true;
    else if (state.type === 'anthropic.thinking') {
      if (signed) degradations.push(thinkingSignatureOmission);
      const { providerState: _state, ...rest } = visible;
      visible = rest;
    }
  }
  // The state stays: the Chat encoder leaves it out, but refuses a reply whose order would move it.
  if (item.providerState?.[0]?.type === 'minimax.thinking' && item.providerState[0].signature.length > 0
    && policy.some((entry) => entry.kind === 'anthropic-thinking-signature')) degradations.push(minimaxSignatureOmission);
  const head = visible.providerState?.[0];
  if (!carried && mode === 'best_effort' && head?.type === 'anthropic.redacted_thinking'
    && policy.some((entry) => entry.kind === 'anthropic-redacted-thinking')) {
    if (head.data.length > 0) degradations.push(redactedThinkingOmission);
    const { providerState: _state, ...rest } = visible;
    visible = rest;
  }
  return { item: carried && carrier !== undefined ? withReasoningOrigin(visible, carrier.origin) : visible, degradations };
}

function projectResponse(response: CanonicalResponse, policy: Policy, carrier: ResponseCarrier | undefined, mode: ResponseProjectionMode): { response: CanonicalResponse; degradations: readonly FidelityDegradation[] } {
  const views = response.output.map((item) => projectItem(item, policy, carrier, mode));
  return { response: { ...response, output: views.map((view) => view.item) }, degradations: views.flatMap((view) => view.degradations) };
}

/** Copies only the public view; the native result remains available to its existing owner. */
export function projectResponseOutput(result: ModelInvocationResult, policy: Policy, carrier?: ResponseCarrier, mode: ResponseProjectionMode = 'strict') {
  if (policy.length === 0 && !carrier?.messages) return { publicResult: result, degradations: [] };
  const reorders = mode === 'best_effort' && policy.some((entry) => entry.kind === 'chat-block-order');
  const views = result.responses.map((response) => {
    const view = projectResponse(response, policy, carrier, mode);
    // A stream's chunks keep the order they arrived in, so only a buffered reply needs this.
    const output = reorders ? chatOrder(view.response.output) : undefined;
    return output === undefined ? view : { response: { ...view.response, output }, degradations: [...view.degradations, blockOrderChange] };
  });
  return {
    publicResult: { ...result, responses: views.map((view) => view.response) },
    degradations: views.flatMap((view) => view.degradations),
  };
}

/** Removes output-only state from every public lifecycle snapshot without changing native events. */
export function projectResponseEvent(wrapped: ModelStreamEvent, policy: Policy, carrier?: ResponseCarrier, mode: ResponseProjectionMode = 'strict'): { publicEvent: ModelStreamEvent | undefined; degradations: readonly FidelityDegradation[] } {
  if (policy.length === 0 && !carrier?.messages) return { publicEvent: wrapped, degradations: [] };
  const event = wrapped.event;
  if ('response' in event) {
    const view = projectResponse(event.response, policy, carrier, mode);
    return { publicEvent: { ...wrapped, event: { ...event, response: view.response } } as ModelStreamEvent, degradations: view.degradations };
  }
  if ((event.type === 'response.output_item.added' || event.type === 'response.output_item.done') && event.item.type === 'reasoning') {
    const view = projectItem(event.item, policy, carrier, mode);
    return {
      publicEvent: { ...wrapped, event: { ...event, item: view.item } } as ModelStreamEvent,
      degradations: view.degradations,
    };
  }
  if (event.type === 'response.provider_replay_state.added' && event.state.type === 'anthropic.thinking'
    && policy.some((entry) => entry.kind === 'anthropic-thinking-signature')) {
    // The completed item carries the same state, tagged, when its Group admits it back.
    return { publicEvent: undefined, degradations: !carries(carrier, 'reasoning.signed-state') && (event.state.signature?.length ?? 0) > 0 ? [thinkingSignatureOmission] : [] };
  }
  if (event.type === 'response.provider_replay_state.added' && event.state.type === 'minimax.thinking'
    && policy.some((entry) => entry.kind === 'anthropic-thinking-signature')) {
    return { publicEvent: wrapped, degradations: event.state.signature.length > 0 ? [minimaxSignatureOmission] : [] };
  }
  if (event.type === 'response.provider_replay_state.added' && event.state.type === 'anthropic.redacted_thinking' && mode === 'best_effort'
    && !carries(carrier, 'reasoning.redacted-state') && policy.some((entry) => entry.kind === 'anthropic-redacted-thinking')) {
    return { publicEvent: undefined, degradations: event.state.data.length > 0 ? [redactedThinkingOmission] : [] };
  }
  return { publicEvent: wrapped, degradations: [] };
}

/** Observed output loss is not a new request admission or a relaxation of strict input policy. A note loses nothing, so it leaves the fidelity as it was. */
export function mergeResponseProjectionReport(admitted: FidelityDecision, losses: readonly FidelityDegradation[], notes: readonly FidelityIssue[] = []): FidelityDecision {
  if (notes.length > 0) return { ...mergeResponseProjectionReport(admitted, losses), issues: [...admitted.issues ?? [], ...notes] };
  if (losses.length === 0) return admitted;
  const degradations = [...admitted.degradations, ...losses].filter((entry, index, all) =>
    all.findIndex((candidate) => candidate.code === entry.code && candidate.path === entry.path) === index);
  return { ...admitted, fidelity: 'lossy_transform', degradations };
}
