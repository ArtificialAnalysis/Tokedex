import {
  type OutputItem,
  type OutputContentPart,
  type ModelStreamEvent,
  type Usage,
  type ProviderIngressContext,
  CanonicalStreamAccumulator,
  createCanonicalIdGenerator,
  ProviderUsageAccumulator,
  canonicalJson,
  type JsonObject,
  type JsonValue,
  type Termination,
  type CanonicalStreamEvent,
} from '@tokedex/core/ir';
import {
  type AnthropicDecoderOptions,
  selectedNativeUsage,
  outputReasoningTokens,
  nativeUsageMetadata,
  block,
  termination,
} from './decode-response.js';
import { type AnthropicStreamHost, isUnknownAnthropicEvent, validateAnthropicStreamEvent } from '../stream-validation.js';
import type { MessagesThinkingOrigin } from '../thinking-origin.js';
import { AnthropicSearches, citationAnnotation } from '../web-search.js';
import { allowsEmptyAnthropicContent, hasAnthropicUsage } from '../response-validation.js';
import { object, finite, string } from '../../shared/wire.js';
import { CUSTOM_TOOL_INPUT, customToolInput } from './custom-tools.js';
import { canLeaveCallOpen } from '../schema-failure.js';
import { responseStatus } from '../../shared/termination.js';
import { MESSAGES_PLACES, UnknownMembers } from '../../shared/unknown-members.js';
import { knownAnthropicErrorType } from '../errors.js';

interface BlockState {
  readonly outputIndex: number;
  readonly contentIndex: number;
  item: OutputItem;
  content?: OutputContentPart;
  reasoningSignature?: string;
  citations?: unknown[];
  /** The input JSON of a custom tool call or of a tool Claude runs itself, held until its block stops. */
  heldInputJson?: string;
}

function heldInput(json: string, name: string): JsonValue {
  try { return JSON.parse(json) as JsonValue; } catch { throw new TypeError(`Anthropic tool ${name} call input is not JSON`); }
}

export interface AnthropicStreamDecoder {
  decode(eventName: string | undefined, raw: unknown): readonly ModelStreamEvent[];
  finish(): readonly ModelStreamEvent[];
}

export interface AnthropicStreamDecoderOptions extends AnthropicDecoderOptions {
  /** Final usage once the stream is ready for `message_stop`. */
  readonly onUsage?: (usage: Usage) => void;
  /** What this host's stream may leave out that Anthropic's always sends. */
  readonly host?: AnthropicStreamHost;
}

export function createAnthropicStreamDecoder(context: ProviderIngressContext, origin: MessagesThinkingOrigin = 'anthropic', options: AnthropicStreamDecoderOptions = {}): AnthropicStreamDecoder {
  const accumulator = new CanonicalStreamAccumulator();
  const blocks = new Map<number, BlockState>();
  const searches = options.translateWebSearch ? new AnthropicSearches() : undefined;
  let searchInput: { block: Record<string, unknown>; json: string } | undefined;
  const activeBlocks = new Set<number>();
  let sequenceNumber = 0;
  let responseId = '';
  let providerResponseId = '';
  let model = '';
  const assistantMessageId = createCanonicalIdGenerator().next('message');
  const usageAccumulator = new ProviderUsageAccumulator(context.profile);
  // Unknown until the provider reports it.
  let currentUsage: Usage | undefined;
  let usageIsFinal = false;
  let inputCounted = false;
  // Events nobody has named that came before message_start, which a client reads first.
  const early: Record<string, unknown>[] = [];
  const unknown = new UnknownMembers();
  let initialNativeUsage: JsonObject = {};
  let latestNativeUsageDelta: JsonObject | undefined;
  let effectiveNativeUsage: JsonObject = {};
  let sawNativeUsage = false;
  let currentTermination: Termination = { reason: 'unknown' };
  let currentStopSequence: string | undefined;
  let started = false;
  let messageDeltaPhase = false;
  let sawTerminalStopReason = false;
  let terminal = false;
  let nextContentIndex = 0;
  let nextOutputIndex = 0;
  let answer: { outputIndex: number; contentIndex: number; item: OutputItem } | undefined;
  let interruptedCall: number | undefined;
  const canStop = () => sawTerminalStopReason && activeBlocks.size === 0
    && (nextContentIndex > 0 || allowsEmptyAnthropicContent(currentTermination.nativeReason));
  const emit = (event: CanonicalStreamEvent): ModelStreamEvent => { accumulator.apply(event); return { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event }; };
  const common = () => ({ sequenceNumber: sequenceNumber++, responseId });
  const unknownEvent = (value: Record<string, unknown>) => emit({
    type: 'opaque', ...common(), dialect: 'anthropic.messages', nativeType: string(value['type'], '$.type'), data: canonicalJson(value) as JsonObject,
  });
  const closeAnswer = (out: ModelStreamEvent[]) => {
    if (!answer) return;
    out.push(emit({ type: 'response.output_item.done', ...common(), outputIndex: answer.outputIndex, item: answer.item }));
    answer = undefined;
  };
  const emitCitation = (state: BlockState, citation: unknown) => {
    const { outputIndex, contentIndex } = state;
    const current = accumulator.current()?.output[outputIndex];
    if (current?.type !== 'message' || !Array.isArray(current.content) || current.content[contentIndex]?.type !== 'output_text') throw new TypeError('Anthropic citation delta does not address output text');
    const part = current.content[contentIndex];
    return emit({
      type: 'response.output_text.annotation.added', ...common(), itemId: current.id, outputIndex, contentIndex,
      annotationIndex: part.annotations.length, annotation: citationAnnotation(citation, part.text, searches !== undefined),
    });
  };
  return {
    decode(eventName, raw) {
      validateAnthropicStreamEvent(eventName, raw, options.host);
      const value = object(raw, '$');
      const type = eventName ?? (typeof value['type'] === 'string' ? value['type'] : '');
      const out: ModelStreamEvent[] = [];
      if (terminal) throw new TypeError('Anthropic stream event arrived after a terminal event');
      if (isUnknownAnthropicEvent(type)) {
        if (started) return [unknownEvent(value)];
        early.push(value);
        return [];
      }
      if (type !== 'message_start' && type !== 'ping' && type !== 'error' && !started) {
        throw new TypeError('Anthropic stream event arrived before message_start');
      }
      if (type === 'content_block_start' || type === 'content_block_delta') unknown.note(value, MESSAGES_PLACES);
      if (type === 'message_start') {
        if (started) throw new TypeError('Anthropic stream repeated message_start');
        started = true;
        const message = object(value['message'], '$.message');
        providerResponseId = typeof message['id'] === 'string' ? message['id'] : '';
        responseId = context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }, providerResponseId || undefined);
        model = typeof message['model'] === 'string' ? message['model'] : '';
        if (hasAnthropicUsage(message['usage'])) {
          const rawUsage = object(message['usage'], '$.message.usage');
          initialNativeUsage = selectedNativeUsage(rawUsage);
          effectiveNativeUsage = { ...initialNativeUsage };
          sawNativeUsage = Object.keys(initialNativeUsage).length > 0;
          const opening = usageAccumulator.apply({
            inputTokens: finite(rawUsage['input_tokens']),
            outputTokens: finite(rawUsage['output_tokens']),
            cachedTokens: finite(rawUsage['cache_read_input_tokens']),
            cacheWriteTokens: finite(rawUsage['cache_creation_input_tokens']),
            reasoningTokens: outputReasoningTokens(rawUsage, options.host),
          });
          inputCounted = finite(rawUsage['input_tokens']) !== undefined;
          if (inputCounted) currentUsage = opening;
        }
        out.push(emit({ type: 'response.created', ...common(), response: { id: responseId, ...(providerResponseId !== '' ? { providerResponseId } : {}), object: 'response', provider: context.profile.provider, model, createdAt: Math.floor(Date.now() / 1000), status: 'in_progress', output: [], ...(currentUsage === undefined ? {} : { usage: currentUsage }), ...(sawNativeUsage ? { extensions: { 'anthropic.messages': { usage: nativeUsageMetadata(effectiveNativeUsage, initialNativeUsage) } } } : {}) } }), ...early.splice(0).map(unknownEvent));
      } else if (type === 'content_block_start') {
        if (messageDeltaPhase) throw new TypeError('Anthropic content block arrived after message_delta');
        const nativeIndex = finite(value['index']) ?? nextContentIndex;
        if (nativeIndex !== nextContentIndex || activeBlocks.size !== 0 || activeBlocks.has(nativeIndex) || blocks.has(nativeIndex)) {
          throw new TypeError('Anthropic stream content block index is out of order');
        }
        nextContentIndex += 1;
        const rawBlock = object(value['content_block'], '$.content_block');
        activeBlocks.add(nativeIndex);
        if (rawBlock['type'] !== 'text') closeAnswer(out);
        if (searches && rawBlock['type'] === 'server_tool_use' && rawBlock['name'] === 'web_search') {
          searchInput = { block: rawBlock, json: '' };
          return out;
        }
        // Only a new item advances the public index. Adjacent search answer
        // blocks stream as successive content parts on the same message.
        const outputIndex = answer?.outputIndex ?? nextOutputIndex++;
        const contentIndex = answer ? answer.contentIndex + 1 : 0;
        const custom = rawBlock['type'] === 'tool_use' && typeof rawBlock['name'] === 'string' && context.customToolNames?.has(rawBlock['name']) === true;
        const decoded = block({ ...rawBlock, ...(rawBlock['type'] === 'text' ? { text: '' } : {}), ...(rawBlock['type'] === 'thinking' ? { thinking: '' } : {}), ...(rawBlock['type'] === 'tool_use' ? { input: custom ? { [CUSTOM_TOOL_INPUT]: '' } : {} } : {}) }, nativeIndex, assistantMessageId, context.customToolNames, origin, searches);
        const item = answer ? { ...decoded, id: answer.item.id } : decoded;
        let inProgress = {
          ...item,
          ...(item.type === 'function_call' ? { arguments: '' } : {}),
          // An opaque item is carried whole and has no lifecycle status field.
          ...(item.type === 'opaque' ? {} : { status: 'in_progress' as const }),
        } as OutputItem;
        let openingSignature: string | undefined;
        if (inProgress.type === 'reasoning' && (inProgress.providerState?.[0]?.type === 'anthropic.thinking' || inProgress.providerState?.[0]?.type === 'minimax.thinking')) {
          openingSignature = inProgress.providerState[0].signature;
          const { providerState: _providerState, ...withoutProviderState } = inProgress;
          inProgress = withoutProviderState;
        }
        const state: BlockState = {
          outputIndex,
          contentIndex,
          item,
          ...(openingSignature !== undefined ? { reasoningSignature: openingSignature } : {}),
          ...(custom || item.type === 'opaque' ? { heldInputJson: '' } : {}),
        };
        if (inProgress.type === 'message' && inProgress.role === 'assistant' && Array.isArray(inProgress.content) && inProgress.content[0] !== undefined) state.content = inProgress.content[0];
        if (inProgress.type === 'reasoning' && inProgress.content[0] !== undefined) state.content = inProgress.content[0];
        blocks.set(nativeIndex, state);
        if (!answer) out.push(emit({ type: 'response.output_item.added', ...common(), outputIndex, item: inProgress }));
        answer = undefined;
        if (state.content !== undefined) out.push(emit({ type: 'response.content_part.added', ...common(), itemId: inProgress.id, outputIndex, contentIndex, part: state.content }));
      } else if (type === 'content_block_delta') {
        if (messageDeltaPhase) throw new TypeError('Anthropic content delta arrived after message_delta');
        const nativeIndex = finite(value['index']) ?? 0;
        const state = blocks.get(nativeIndex);
        const delta = object(value['delta'], '$.delta');
        if (searchInput && activeBlocks.has(nativeIndex)) {
          if (delta['type'] !== 'input_json_delta' || typeof delta['partial_json'] !== 'string') throw new TypeError('Invalid Anthropic web search input delta');
          searchInput.json += delta['partial_json'];
          return [];
        }
        if (state === undefined || !activeBlocks.has(nativeIndex)) throw new TypeError('Anthropic delta outside an active content block');
        if (state.item.type === 'web_search_call') throw new TypeError('Unexpected Anthropic web search result delta');
        if (state.item.type === 'opaque' && state.item.nativeType === 'fallback') {
          throw new TypeError('Anthropic fallback content block must not contain deltas');
        }
        // Partial JSON cannot be cut into string deltas safely, escapes
        // included, so a custom tool's input is decoded once its block stops.
        // A server tool's call goes back to Claude as it came, so its input is
        // held the same way.
        if (state.heldInputJson !== undefined) {
          if (delta['type'] === 'input_json_delta' && typeof delta['partial_json'] === 'string') state.heldInputJson += delta['partial_json'];
          else if (state.item.type !== 'opaque') throw new TypeError('Anthropic custom tool call delta is not tool input');
        }
        else if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string') out.push(emit({ type: 'response.output_text.delta', ...common(), itemId: state.item.id, outputIndex: state.outputIndex, contentIndex: state.contentIndex, delta: delta['text'] }));
        else if (delta['type'] === 'thinking_delta' && typeof delta['thinking'] === 'string') out.push(emit({ type: 'response.reasoning_text.delta', ...common(), itemId: state.item.id, outputIndex: state.outputIndex, contentIndex: 0, delta: delta['thinking'] }));
        else if (delta['type'] === 'input_json_delta' && typeof delta['partial_json'] === 'string') out.push(emit({ type: 'response.function_call_arguments.delta', ...common(), itemId: state.item.id, outputIndex: state.outputIndex, delta: delta['partial_json'] }));
        else if (delta['type'] === 'signature_delta' && typeof delta['signature'] === 'string') state.reasoningSignature = (state.reasoningSignature ?? '') + delta['signature'];
        else if (delta['type'] === 'citations_delta' && delta['citation'] !== undefined) {
          // Search citations can precede the text they cover. Wait for
          // the block's final length before publishing their URL ranges.
          if (searches) (state.citations ??= []).push(delta['citation']);
          else out.push(emitCitation(state, delta['citation']));
        }
      } else if (type === 'content_block_stop') {
        if (messageDeltaPhase) throw new TypeError('Anthropic content block stop arrived after message_delta');
        const nativeIndex = finite(value['index']) ?? 0;
        const state = blocks.get(nativeIndex);
        if (searches && searchInput && activeBlocks.delete(nativeIndex)) {
          searches.capture(searchInput.block, searchInput.json);
          searchInput = undefined;
          return [];
        }
        if (state === undefined || !activeBlocks.delete(nativeIndex)) throw new TypeError('Anthropic block stop before start');
        const { outputIndex, contentIndex } = state;
        for (const citation of state.citations ?? []) out.push(emitCitation(state, citation));
        if (state.item.type === 'reasoning' && state.reasoningSignature !== undefined && state.reasoningSignature !== '') {
          out.push(emit({ type: 'response.provider_replay_state.added', ...common(), itemId: state.item.id, outputIndex: state.outputIndex, state: { type: origin === 'minimax' ? 'minimax.thinking' : 'anthropic.thinking', signature: state.reasoningSignature } }));
        }
        const current = accumulator.current()?.output[outputIndex];
        if (current === undefined) throw new TypeError('Anthropic accumulator lost output block');
        let completedItem = current;
        if (current.type === 'opaque' && state.heldInputJson) completedItem = { ...current, data: { ...current.data, input: heldInput(state.heldInputJson, current.nativeType) } };
        if (current.type === 'custom_tool_call' && state.heldInputJson !== undefined) {
          const input = customToolInput(heldInput(state.heldInputJson || '{}', current.name), current.name);
          if (input !== '') out.push(emit({ type: 'response.custom_tool_call_input.delta', ...common(), itemId: current.id, outputIndex, delta: input }));
          out.push(emit({ type: 'response.custom_tool_call_input.done', ...common(), itemId: current.id, outputIndex, value: input }));
          const updated = accumulator.current()?.output[outputIndex];
          if (updated?.type !== 'custom_tool_call') throw new TypeError('Anthropic accumulator lost completed custom tool input');
          completedItem = updated;
        }
        if (current.type === 'function_call') {
          const completeArguments = current.arguments === '' ? '{}' : current.arguments;
          validateCanonicalToolArguments(completeArguments);
          out.push(emit({ type: 'response.function_call_arguments.done', ...common(), itemId: current.id, outputIndex, name: current.name, value: completeArguments }));
          const updated = accumulator.current()?.output[outputIndex];
          if (updated?.type !== 'function_call') throw new TypeError('Anthropic accumulator lost completed tool input');
          completedItem = updated;
        }
        if (completedItem.type === 'message' && completedItem.role === 'assistant' && Array.isArray(completedItem.content) && completedItem.content[contentIndex] !== undefined) out.push(emit({ type: 'response.content_part.done', ...common(), itemId: completedItem.id, outputIndex, contentIndex, part: completedItem.content[contentIndex] }));
        if (completedItem.type === 'reasoning' && completedItem.content[0] !== undefined) out.push(emit({ type: 'response.content_part.done', ...common(), itemId: completedItem.id, outputIndex, contentIndex: 0, part: completedItem.content[0] }));
        const done: OutputItem = state.item.type === 'web_search_call' ? state.item
          : 'status' in completedItem ? { ...completedItem, status: 'completed' } : completedItem;
        if (searches?.hasCompletedSearch && done.type === 'message') answer = { outputIndex, contentIndex, item: done };
        else out.push(emit({ type: 'response.output_item.done', ...common(), outputIndex, item: done }));
      } else if (type === 'message_delta') {
        const delta = typeof value['delta'] === 'object' && value['delta'] !== null ? value['delta'] as Record<string, unknown> : {};
        if (activeBlocks.size > 0) {
          const open = blocks.get(nextContentIndex - 1);
          if ((open?.item.type !== 'function_call' && open?.item.type !== 'custom_tool_call') || !canLeaveCallOpen(delta['stop_reason'])) {
            throw new TypeError('Anthropic message_delta arrived before content blocks stopped');
          }
          interruptedCall = open.outputIndex;
          activeBlocks.clear();
        }
        searches?.finish();
        closeAnswer(out);
        if (sawTerminalStopReason) throw new TypeError('Anthropic stream repeated terminal message_delta');
        messageDeltaPhase = true;
        if (typeof delta['stop_reason'] === 'string') {
          const hasToolUse = [...blocks.values()].some((entry) => entry.item.type === 'function_call' || entry.item.type === 'custom_tool_call');
          if (delta['stop_reason'] === 'tool_use' && !hasToolUse) {
            throw new TypeError('Anthropic stream tool_use blocks and stop reason are inconsistent');
          }
          sawTerminalStopReason = true;
        }
        currentStopSequence = typeof delta['stop_sequence'] === 'string' ? delta['stop_sequence'] : undefined;
        currentTermination = termination(delta['stop_reason'], [...blocks.values()].some((entry) => entry.item.type === 'function_call' || entry.item.type === 'custom_tool_call'), delta['stop_details']);
        if (typeof delta['stop_sequence'] === 'string') currentStopSequence = delta['stop_sequence'];
        if (hasAnthropicUsage(value['usage'])) {
          const update = object(value['usage'], '$.usage');
          latestNativeUsageDelta = selectedNativeUsage(update);
          sawNativeUsage ||= Object.keys(latestNativeUsageDelta).length > 0;
          // Match the provider SDK's final snapshot: a non-null delta replaces a
          // field (including an empty iterations list), while null/omission keeps
          // its prior value. The separate raw delta preserves that distinction.
          for (const [key, incoming] of Object.entries(latestNativeUsageDelta)) {
            if (incoming !== null) effectiveNativeUsage = { ...effectiveNativeUsage, [key]: incoming };
          }
          currentUsage = usageAccumulator.apply({
            inputTokens: finite(update['input_tokens']),
            outputTokens: finite(update['output_tokens']),
            cachedTokens: finite(update['cache_read_input_tokens']),
            cacheWriteTokens: finite(update['cache_creation_input_tokens']),
            reasoningTokens: outputReasoningTokens(update, options.host),
          });
          usageIsFinal = true;
          inputCounted ||= finite(update['input_tokens']) !== undefined;
        }
        // No more counts can come. Those in message_start are only what the turn had used by then.
        if (sawTerminalStopReason && !usageIsFinal) currentUsage = undefined;
        else if (sawTerminalStopReason && !inputCounted) throw new TypeError('Anthropic stream usage has no input count');
        if (currentUsage !== undefined && canStop()) options.onUsage?.(currentUsage);
      } else if (type === 'message_stop') {
        if (!canStop()) {
          throw new TypeError('Anthropic message_stop arrived before terminal message_delta');
        }
        // Anthropic leaves an interrupted call out of a buffered reply, so the final response does too.
        const output = (accumulator.current()?.output ?? []).filter((_item, index) => index !== interruptedCall);
        const status = responseStatus(currentTermination);
        const response = unknown.on({ id: responseId, ...(providerResponseId !== '' ? { providerResponseId } : {}), object: 'response', provider: context.profile.provider, model, createdAt: accumulator.current()?.createdAt ?? Math.floor(Date.now() / 1000), completedAt: Math.floor(Date.now() / 1000), status, output, ...(currentUsage === undefined ? {} : { usage: currentUsage }), termination: currentTermination, extensions: { 'anthropic.messages': { ...(currentStopSequence !== undefined ? { stopSequence: currentStopSequence } : {}), ...(sawNativeUsage ? { usage: nativeUsageMetadata(effectiveNativeUsage, initialNativeUsage, latestNativeUsageDelta) } : {}) } } });
        const lifecycle = status === 'failed' ? 'response.failed' : status === 'incomplete' ? 'response.incomplete' : 'response.completed';
        out.push(emit({ type: lifecycle, ...common(), response }));
        terminal = true;
      } else if (type === 'error') {
        // An error before `message_start` has no response yet; the failure is
        // still addressed by a public response id, minted as `message_start`
        // would have minted it, so the event is a valid canonical event.
        if (responseId === '') responseId = context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }, undefined);
        const error = object(value['error'], '$.error');
        const nativeType = string(error['type'], '$.error.type');
        string(error['message'], '$.error.message');
        out.push(emit({
          type: 'error',
          ...common(),
          error: {
            code: knownAnthropicErrorType(nativeType) ?? 'provider_error',
            message: 'anthropic: provider response failed',
          },
        }));
        terminal = true;
      }
      return out;
    },
    finish() {
      if (responseId !== '' && !terminal) throw new TypeError('Anthropic stream ended before message_stop');
      return [];
    },
  };
}

function validateCanonicalToolArguments(value: string): void {
  if (value === '') return;
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { throw new TypeError('Anthropic tool input JSON is incomplete'); }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TypeError('Anthropic tool input JSON must be an object');
  }
}
