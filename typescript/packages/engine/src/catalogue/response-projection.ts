import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import type { CanonicalResponse, FidelityDecision, FidelityDegradation, ModelInvocationResult, ModelStreamEvent, OutputItem } from '@tokedex/core/ir';
import type { CompiledDeploymentGroup } from '@tokedex/provider-configuration';
import { withReasoningOrigin, type ReasoningOrigin } from '@tokedex/codecs/openai-chat';

/** Output omissions selected by a sealed public projection for the actual native wire. */
export function responseProjectionPolicy(root: CompiledDeploymentGroup, serving: CompiledDeploymentGroup) {
  return (root.projectionContract.responseOutputOmissions ?? [])
    .filter((entry) => entry.providerDialectId === singleWireOperation(serving).providerDialectId);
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

const redactedThinkingOmission: FidelityDegradation = Object.freeze({
  code: 'provider.degradation.anthropic.redacted_thinking_omitted',
  path: '$.reasoning',
  feature: 'Anthropic redacted thinking',
  action: 'omit',
  source: 'anthropic.redacted_thinking',
  reason: 'Chat has no carrier for redacted Anthropic thinking; the answer is returned without it and without its replay state.',
});

/** The request's fidelity mode: a redacted-thinking omission is best effort only, and strict leaves the state to refuse. */
export type ResponseProjectionMode = FidelityDecision['policy'];

/**
 * Who produced the served output, and the replay capabilities the serving
 * Group's sealed bindings admit. State is carried to the client only where the
 * same Group would admit it back; otherwise it is omitted and disclosed.
 */
export interface ResponseCarrier {
  readonly origin: ReasoningOrigin;
  readonly capabilities: ReadonlySet<string>;
}

const carries = (carrier: ResponseCarrier | undefined, capabilityId: string): carrier is ResponseCarrier => carrier?.capabilities.has(capabilityId) === true;

function projectItem(item: OutputItem, policy: Policy, carrier: ResponseCarrier | undefined, mode: ResponseProjectionMode): { item: OutputItem; degradations: readonly FidelityDegradation[] } {
  if (item.type !== 'reasoning') return { item, degradations: [] };
  const degradations: FidelityDegradation[] = [];
  let visible = item;
  let carried = false;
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
  if (policy.length === 0) return { publicResult: result, degradations: [] };
  const views = result.responses.map((response) => projectResponse(response, policy, carrier, mode));
  return {
    publicResult: { ...result, responses: views.map((view) => view.response) },
    degradations: views.flatMap((view) => view.degradations),
  };
}

/** Removes output-only state from every public lifecycle snapshot without changing native events. */
export function projectResponseEvent(wrapped: ModelStreamEvent, policy: Policy, carrier?: ResponseCarrier, mode: ResponseProjectionMode = 'strict'): { publicEvent: ModelStreamEvent | undefined; degradations: readonly FidelityDegradation[] } {
  if (policy.length === 0) return { publicEvent: wrapped, degradations: [] };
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
  if (event.type === 'response.provider_replay_state.added' && event.state.type === 'anthropic.redacted_thinking' && mode === 'best_effort'
    && !carries(carrier, 'reasoning.redacted-state') && policy.some((entry) => entry.kind === 'anthropic-redacted-thinking')) {
    return { publicEvent: undefined, degradations: event.state.data.length > 0 ? [redactedThinkingOmission] : [] };
  }
  return { publicEvent: wrapped, degradations: [] };
}

/** Observed output loss is not a new request admission or a relaxation of strict input policy. */
export function mergeResponseProjectionReport(admitted: FidelityDecision, losses: readonly FidelityDegradation[]): FidelityDecision {
  if (losses.length === 0) return admitted;
  const degradations = [...admitted.degradations, ...losses].filter((entry, index, all) =>
    all.findIndex((candidate) => candidate.code === entry.code && candidate.path === entry.path) === index);
  return { ...admitted, fidelity: 'lossy_transform', degradations };
}
