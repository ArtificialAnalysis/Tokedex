import { type JsonObject, type OutputItem, FidelityError, canonicalJson, type ModelInvocationResult } from '@tokedex/core/ir';
import { normalizeToolCallSignature } from '../../shared/tool-call-signature.js';
import { publicCitation, publicSearchBlocks } from '../web-search.js';
import { reasoningOrigin } from '../../shared/reasoning-origin.js';
import { openAiReasoningSignature, publicRedactedThinkingData, publicThinkingSignature } from '../thinking-origin.js';
import { finiteJson } from './wire-values.js';
import { validateAnthropicFallbackBlock } from '../response-validation.js';
import { ANTHROPIC_NATIVE_TERMINATION_REASONS, anthropicStopReason, stopDetails } from '../terminal-reason.js';
import { namesCaller } from '../../shared/tool-caller.js';

export interface CompiledAnthropicResponseMeta {
  readonly id: string;
  readonly model: string;
}

type NativeResponseBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'thinking'; readonly thinking: string; readonly signature?: string }
  | { readonly type: 'redacted_thinking'; readonly data: string }
  | { readonly type: 'tool_use'; readonly id: string; readonly name: string; readonly input: JsonObject; readonly signature?: string }
  | JsonObject;

function googleToolUseSignature(state: Extract<OutputItem, { readonly type: 'function_call' }>['providerState'], path: string): string | undefined {
  if (state === undefined) return undefined;
  if (state.length !== 1) throw new FidelityError([{ path, feature: 'function-call replay state', fidelity: 'unsupported' }]);
  const entry = state[0];
  if (entry?.type !== 'google.thought_signature' || entry.encoding !== 'base64') {
    throw new FidelityError([{ path, feature: 'non-Google function-call replay state', fidelity: 'unsupported' }]);
  }
  const signature = normalizeToolCallSignature(entry.signature);
  if (signature === undefined) throw new FidelityError([{ path, feature: 'invalid Google function-call thought signature', fidelity: 'unsupported' }]);
  return signature;
}

function responseBlocks(output: readonly OutputItem[], checkedNative = false): NativeResponseBlock[] {
  let assistantMessageId: string | undefined;
  const blocks: NativeResponseBlock[] = [];
  const requireAssistantGroup = (id: string, path: string): void => {
    if (assistantMessageId === undefined) assistantMessageId = id;
    else if (assistantMessageId !== id) throw new FidelityError([{ path, feature: 'multiple Anthropic assistant turns', fidelity: 'unsupported' }]);
  };
  output.forEach((item, index) => {
    const path = `$.responses[0].output[${index}]`;
    if (item.type === 'message') {
      if (item.role !== 'assistant') throw new FidelityError([{ path, feature: 'non-assistant output message', fidelity: 'unsupported' }]);
      requireAssistantGroup(item.assistantMessageId, path);
      const content = typeof item.content === 'string' ? [{ type: 'output_text' as const, text: item.content, annotations: [] }] : item.content;
      content.forEach((part, partIndex) => {
        // A Gemini text-part thought signature is optional replay state: Google
        // requires it back only on the first functionCall part of a step, so
        // omitting it here costs the client nothing it can be asked for.
        // A Messages request cannot ask for logprobs, so any the provider sent go unanswered.
        if (part.type !== 'output_text') {
          throw new FidelityError([{ path: `${path}.content[${partIndex}]`, feature: 'non-native Anthropic assistant content', fidelity: 'unsupported' }]);
        }
        const citations = part.annotations.map((annotation) => publicCitation(annotation, `${path}.content[${partIndex}].annotations`));
        blocks.push({ type: 'text', text: part.text, ...(citations.length === 0 ? {} : { citations }) });
      });
      return;
    }
    if (item.type === 'reasoning') {
      requireAssistantGroup(item.assistantMessageId, path);
      const origin = reasoningOrigin(item);
      if (origin !== undefined && typeof item.encryptedContent === 'string' && item.encryptedContent !== '' && item.id !== undefined) {
        if (item.content.length > 0 && item.summary.length > 0) throw new FidelityError([{ path: `${path}.summary`, feature: 'simultaneous reasoning content and summary', fidelity: 'unsupported' }]);
        blocks.push({
          type: 'thinking', thinking: (item.content.length > 0 ? item.content : item.summary).map((part) => part.text).join(''),
          signature: openAiReasoningSignature({ origin, itemId: item.id, encryptedContent: item.encryptedContent }),
        });
        return;
      }
      // Empty canonical metadata is semantically absent.  Preserve the
      // fail-closed type checks for an actual replay state. Canonical parsing
      // admits at most one entry; an untyped empty array reaches here as none.
      const state = item.providerState?.[0];
      if (state?.type === 'anthropic.redacted_thinking' || state?.type === 'bedrock.redacted_reasoning') {
        if (item.content.length !== 0 || item.summary.length !== 0) throw new FidelityError([{ path, feature: 'redacted thinking with visible content', fidelity: 'unsupported' }]);
        blocks.push({ type: 'redacted_thinking', data: publicRedactedThinkingData(state, origin) });
        return;
      }
      if (state !== undefined && state.type !== 'anthropic.thinking' && state.type !== 'minimax.thinking' && state.type !== 'bedrock.reasoning') throw new FidelityError([{ path: `${path}.providerState`, feature: 'non-Messages replay state', fidelity: 'unsupported' }]);
      // A provider that always summarizes (xAI) reaches a Messages client as
      // unsigned thinking, as Chat egress gives it reasoning_content.
      const summaryOnly = !checkedNative && state === undefined && item.content.length === 0;
      if (item.summary.length > 0 && !summaryOnly) throw new FidelityError([{ path: `${path}.summary`, feature: 'Anthropic reasoning summary', fidelity: 'unsupported' }]);
      const thinking = (summaryOnly ? item.summary : item.content).map((part) => part.text).join('');
      // Messages has no carrier for a reasoning item with neither text nor a signature.
      if (thinking === '' && state === undefined) return;
      blocks.push({
        type: 'thinking', thinking,
        ...(state?.type === 'anthropic.thinking' || state?.type === 'minimax.thinking' || state?.type === 'bedrock.reasoning' ? { signature: publicThinkingSignature(state, origin) } : {}),
      });
      return;
    }
    if (item.type === 'function_call') {
      requireAssistantGroup(item.assistantMessageId, path);
      if (item.namespace !== undefined || namesCaller(item)) throw new FidelityError([{ path, feature: 'function-call metadata', fidelity: 'unsupported' }]);
      const signature = googleToolUseSignature(item.providerState, `${path}.providerState`);
      let input: JsonObject;
      try { input = finiteJson(item.arguments === '' ? {} : JSON.parse(item.arguments), `${path}.arguments`); }
      catch (error) {
        if (error instanceof FidelityError) throw error;
        throw new FidelityError([{ path: `${path}.arguments`, feature: 'malformed function arguments', fidelity: 'unsupported' }]);
      }
      blocks.push({ type: 'tool_use', id: item.callId, name: item.name, input, ...(signature === undefined ? {} : { signature }) });
      return;
    }
    if (!checkedNative && item.type === 'web_search_call') {
      requireAssistantGroup(item.assistantMessageId, path);
      blocks.push(...publicSearchBlocks(item));
      return;
    }
    if (checkedNative && item.type === 'opaque' && item.nativeType === 'fallback' && item.dialect === 'anthropic.messages') {
      validateAnthropicFallbackBlock(item.data);
      blocks.push(canonicalJson(item.data) as JsonObject);
      return;
    }
    throw new FidelityError([{ path, feature: item.type, fidelity: 'unsupported' }]);
  });
  return blocks;
}

/** Native block comparison for a checked, request-bound projection. This is not target admission. */
export function compiledAnthropicNativeResponseBlocks(output: readonly OutputItem[]): readonly JsonObject[] {
  return canonicalJson(responseBlocks(output, true)) as readonly JsonObject[];
}

function terminalWire(response: ModelInvocationResult['responses'][number]): { readonly stop_reason: string | null; readonly stop_sequence: string | null } {
  const termination = response.termination;
  const native = termination?.nativeReason;
  if (native !== undefined && native !== null && (ANTHROPIC_NATIVE_TERMINATION_REASONS.get(native) ?? 'unknown') !== termination?.reason) {
    throw new FidelityError([{ path: '$.responses[0].termination', feature: `Anthropic native terminal reason ${native}`, fidelity: 'unsupported' }]);
  }
  const sequence = response.termination?.stopSequence
    ?? (typeof response.extensions?.['anthropic.messages']?.['stopSequence'] === 'string'
      ? response.extensions['anthropic.messages']['stopSequence']
      : undefined);
  if (sequence !== undefined && sequence !== null) {
    if (termination?.reason !== 'stop' || (native !== undefined && native !== null && native !== 'stop_sequence')) {
      throw new FidelityError([{ path: '$.responses[0].termination.stopSequence', feature: 'incoherent Anthropic stop sequence', fidelity: 'unsupported' }]);
    }
    return { stop_reason: 'stop_sequence', stop_sequence: sequence };
  }
  if (native !== undefined && native !== null) {
    if (native === 'stop_sequence') {
      throw new FidelityError([{ path: '$.responses[0].termination.stopSequence', feature: 'Anthropic stop_sequence without sequence', fidelity: 'unsupported' }]);
    }
    return { stop_reason: native, stop_sequence: null };
  }
  return anthropicStopReason(response);
}

/** Buffered native Messages egress preserving canonical item order and state. */
export function encodeCompiledAnthropicResponse(result: ModelInvocationResult, meta: CompiledAnthropicResponseMeta): Readonly<Record<string, unknown>> {
  if (result.responses.length !== 1 || result.responses[0] === undefined) throw new FidelityError([{ path: '$.responses', feature: 'multiple or missing candidates', fidelity: 'unsupported' }]);
  const response = result.responses[0];
  const content = responseBlocks(response.output);
  const terminal = terminalWire(response);
  const usage = response.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const cached = usage.inputTokensDetails?.cachedTokens;
  const written = usage.inputTokensDetails?.cacheWriteTokens;
  const thinking = usage.outputTokensDetails?.reasoningTokens;
  const inputTokens = usage.inputTokens - (cached ?? 0) - (written ?? 0);
  if (inputTokens < 0) throw new FidelityError([{ path: '$.responses[0].usage', feature: 'invalid Anthropic cache usage', fidelity: 'unsupported' }]);
  return {
    id: meta.id, type: 'message', role: 'assistant', model: meta.model, content,
    stop_reason: terminal.stop_reason,
    stop_sequence: terminal.stop_sequence,
    ...stopDetails(response.termination),
    usage: {
      input_tokens: inputTokens, output_tokens: usage.outputTokens,
      ...(cached === undefined ? {} : { cache_read_input_tokens: cached }),
      ...(written === undefined ? {} : { cache_creation_input_tokens: written }),
      ...(thinking === undefined ? {} : { output_tokens_details: { thinking_tokens: thinking } }),
    },
  };
}
