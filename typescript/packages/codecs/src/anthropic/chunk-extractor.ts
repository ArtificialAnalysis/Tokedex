import type { AssistantReplayItem, ChatDelta, ToolCall, Usage } from '@tokedex/core';
import type { ChunkExtractor } from '@tokedex/core/provider-utils';

import { mapStopReason } from './translator.js';
import { OPAQUE_CONTENT_BLOCK_TYPES } from './response-validation.js';
import { canLeaveCallOpen, isSchemaFailure } from './schema-failure.js';

// Anthropic Messages API stream → canonical ChatDelta.
//
// Event types we care about (event name carried separately from data,
// see ./parse-sse.ts):
//   • message_start     → carries initial usage (input_tokens + cache reads)
//   • content_block_start → opens a block (text | tool_use | thinking).
//                           For tool_use blocks, this is where we learn
//                           the `id` + `name` (the deltas only carry
//                           argument fragments).
//   • content_block_delta → text_delta | input_json_delta | thinking_delta
//                           | signature_delta
//   • content_block_stop  → close current block
//   • message_delta     → stop_reason + final usage (output_tokens, etc.)
//   • message_stop      → terminator (no payload of interest)
//   • ping              → keepalive; ignored
//
// Tool-call indexes are by content-block `index`, not a separate
// per-tool index — so `index: 2` in a tool_use block corresponds to the
// third content block in the assistant's response.

interface BlockKind {
  readonly kind: 'text' | 'tool_use' | 'thinking' | 'opaque' | 'fallback';
  signatureSeen?: boolean;
  toolJson?: string;
  text?: string;
  thinking?: string;
  signature?: string;
  toolId?: string;
  toolName?: string;
}

export interface AnthropicExtractorState {
  blocks: Map<number, BlockKind>;
  started: boolean;
  messageDeltaPhase: boolean;
  sawTerminalStopReason: boolean;
  terminalStopReason: string | undefined;
  sawToolUse: boolean;
  nextContentIndex: number;
  stopped: boolean;
  assistantMessageId: string;
  completedBlocks: Map<number, BlockKind>;
  sawOpaqueBlock: boolean;
  // Tracks the most recent usage fields seen from message_start so
  // message_delta can merge in output_tokens without losing input.
  initialUsage:
    | {
        inputTokens: number;
        cacheRead?: number;
        cacheCreation?: number;
        reasoningOutputTokens?: number;
      }
    | undefined;
}

// Each raw chunk arrives as a parsed JSON object plus the SSE event
// name. We package both into the extractor input by wrapping the
// rawChunk type as `{ event, data }`.
export interface AnthropicRawEvent {
  readonly event: string | undefined;
  readonly data: unknown;
}

export const anthropicChunkExtractor: ChunkExtractor<AnthropicRawEvent, AnthropicExtractorState> = {
  newState(): AnthropicExtractorState {
    return {
      blocks: new Map(),
      started: false,
      messageDeltaPhase: false,
      sawTerminalStopReason: false,
      terminalStopReason: undefined,
      sawToolUse: false,
      nextContentIndex: 0,
      stopped: false,
      assistantMessageId: 'assistant_stream',
      completedBlocks: new Map(),
      sawOpaqueBlock: false,
      initialUsage: undefined,
    };
  },

  extract(rawEvent, state): ReadonlyArray<ChatDelta> {
    const { event, data } = rawEvent;
    if (!isObject(data)) return [];

    // Prefer SSE event name when present; fall back to data.type
    // (Anthropic includes both — the data payload always carries
    // `type` matching the event name).
    const eventType = event ?? (typeof data['type'] === 'string' ? data['type'] : undefined);
    if (eventType === undefined) return [];
    if (state.stopped) throw new TypeError('Anthropic stream event arrived after message_stop');
    if (eventType === 'ping') return [];
    if (eventType === 'error') return handleErrorEvent(data);
    if (eventType === 'message_start') {
      if (state.started) throw new TypeError('Anthropic stream repeated message_start');
      state.started = true;
      return handleMessageStart(data, state);
    }
    if (!state.started) throw new TypeError('Anthropic stream event arrived before message_start');

    switch (eventType) {
      case 'content_block_start': {
        if (state.messageDeltaPhase) throw new TypeError('Anthropic content block arrived after message_delta');
        const index = data['index'];
        if (typeof index !== 'number' || index !== state.nextContentIndex || state.blocks.size !== 0) {
          throw new TypeError('Anthropic stream opened an invalid or duplicate content block');
        }
        state.nextContentIndex += 1;
        return handleContentBlockStart(data, state);
      }
      case 'content_block_delta': {
        if (state.messageDeltaPhase) throw new TypeError('Anthropic content delta arrived after message_delta');
        validateDeltaBlock(data, state);
        return handleContentBlockDelta(data, state);
      }
      case 'content_block_stop': {
        if (state.messageDeltaPhase) throw new TypeError('Anthropic content block stop arrived after message_delta');
        const index = data['index'];
        const block = typeof index === 'number' ? state.blocks.get(index) : undefined;
        if (block === undefined) {
          throw new TypeError('Anthropic stream stopped a content block that was not active');
        }
        if (typeof index !== 'number') throw new TypeError('Anthropic stream content block index is malformed');
        const completedToolJson = block.kind === 'tool_use' ? block.toolJson ?? '' : undefined;
        if (completedToolJson !== undefined) validateCompleteToolInput(completedToolJson);
        state.blocks.delete(index);
        state.completedBlocks.set(index, block);
        return completedToolJson === ''
          ? [{ toolCallDelta: { index, argumentsChunk: '{}' } }]
          : [];
      }
      case 'message_delta':
        if (state.blocks.size > 0) {
          const open = state.blocks.get(state.nextContentIndex - 1);
          if (open?.kind !== 'tool_use' || !isObject(data['delta']) || !canLeaveCallOpen(data['delta']['stop_reason'])) {
            throw new TypeError('Anthropic message_delta arrived before content blocks stopped');
          }
          state.blocks.clear();
        }
        if (state.sawTerminalStopReason) throw new TypeError('Anthropic stream repeated terminal message_delta');
        state.messageDeltaPhase = true;
        if (isObject(data['delta']) && typeof data['delta']['stop_reason'] === 'string') {
          const stopReason = data['delta']['stop_reason'];
          if (stopReason === 'tool_use' && !state.sawToolUse) {
            throw new TypeError('Anthropic stream tool_use blocks and stop reason are inconsistent');
          }
          state.sawTerminalStopReason = true;
        }
        return handleMessageDelta(data, state);
      case 'message_stop':
        if (state.blocks.size > 0 || (state.nextContentIndex === 0 && state.terminalStopReason !== 'refusal' && state.terminalStopReason !== 'max_tokens' && !isSchemaFailure(state.terminalStopReason)) || !state.sawTerminalStopReason) {
          throw new TypeError('Anthropic message_stop arrived before terminal message_delta');
        }
        state.stopped = true;
        return [];
      default:
        return [];
    }
  },

  finalize(_state): ReadonlyArray<ChatDelta> {
    // All Anthropic stream state (stop_reason, usage) arrives via
    // message_delta / message_stop. Nothing to drain on natural close.
    return [];
  },
};

function validateDeltaBlock(data: Record<string, unknown>, state: AnthropicExtractorState): void {
  const index = data['index'];
  const delta = data['delta'];
  if (typeof index !== 'number' || !isObject(delta)) {
    throw new TypeError('Anthropic stream delta is malformed');
  }
  const block = state.blocks.get(index);
  if (block === undefined) throw new TypeError('Anthropic stream delta addressed an inactive content block');
  const deltaType = delta['type'];
  const matches =
    (deltaType === 'text_delta' && block.kind === 'text')
    || ((deltaType === 'thinking_delta' || deltaType === 'signature_delta') && block.kind === 'thinking')
    || (deltaType === 'input_json_delta' && block.kind === 'tool_use')
    || block.kind === 'opaque';
  if (!matches) throw new TypeError('Anthropic stream delta does not match its active content block');
  if (block.kind === 'thinking') {
    if (deltaType === 'signature_delta') {
      if (block.signatureSeen === true) throw new TypeError('Anthropic thinking block repeated its signature');
      block.signatureSeen = true;
    } else if (block.signatureSeen === true) {
      throw new TypeError('Anthropic thinking delta arrived after its signature');
    }
  }
  if (block.kind === 'tool_use' && deltaType === 'input_json_delta') {
    block.toolJson = (block.toolJson ?? '') + String(delta['partial_json']);
  }
}

function handleMessageStart(data: Record<string, unknown>, state: AnthropicExtractorState): ReadonlyArray<ChatDelta> {
  const message = data['message'];
  if (!isObject(message)) return [];
  if (typeof message['id'] === 'string' && message['id'] !== '') {
    state.assistantMessageId = `assistant_${message['id']}`;
  }
  const usage = message['usage'];
  if (!isObject(usage)) return [];
  const inputTokens = numberAt(usage, 'input_tokens') ?? 0;
  const cacheRead = numberAt(usage, 'cache_read_input_tokens');
  const cacheCreation = numberAt(usage, 'cache_creation_input_tokens');
  const reasoningOutputTokens = outputReasoningTokens(usage);
  state.initialUsage = {
    inputTokens,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheCreation !== undefined ? { cacheCreation } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
  };
  return [];
}

function handleContentBlockStart(
  data: Record<string, unknown>,
  state: AnthropicExtractorState
): ReadonlyArray<ChatDelta> {
  const indexRaw = data['index'];
  const blockRaw = data['content_block'];
  if (typeof indexRaw !== 'number' || !isObject(blockRaw)) return [];
  const blockType = blockRaw['type'];
  if (blockType === 'text') {
    state.blocks.set(indexRaw, { kind: 'text', text: '' });
    return [];
  }
  if (blockType === 'thinking') {
    state.blocks.set(indexRaw, { kind: 'thinking', signatureSeen: false, thinking: '' });
    return [];
  }
  if (blockType === 'tool_use') {
    const toolId = typeof blockRaw['id'] === 'string' ? blockRaw['id'] : undefined;
    const toolName = typeof blockRaw['name'] === 'string' ? blockRaw['name'] : undefined;
    state.blocks.set(indexRaw, {
      kind: 'tool_use', toolJson: '',
      ...(toolId === undefined ? {} : { toolId }),
      ...(toolName === undefined ? {} : { toolName }),
    });
    state.sawToolUse = true;
    const id = blockRaw['id'];
    const name = blockRaw['name'];
    if (typeof id === 'string' && typeof name === 'string') {
      // Emit the id+name announcement up-front. Later input_json_delta
      // chunks contribute argumentsChunk content.
      return [{ toolCallDelta: { index: indexRaw, id, name } }];
    }
    return [];
  }
  // The legacy ChatDelta shape cannot carry a server-owned block, but the block
  // still has to open and close so the stream stays balanced.
  if (typeof blockType === 'string' && OPAQUE_CONTENT_BLOCK_TYPES.has(blockType)) {
    // Fallback markers are whole start/stop blocks and never have deltas.
    state.blocks.set(indexRaw, { kind: blockType === 'fallback' ? 'fallback' : 'opaque' });
    state.sawOpaqueBlock = true;
  }
  return [];
}

function validateCompleteToolInput(value: string): void {
  if (value === '') return;
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { throw new TypeError('Anthropic tool input JSON is incomplete'); }
  if (!isObject(parsed)) throw new TypeError('Anthropic tool input JSON must be an object');
}

function handleContentBlockDelta(
  data: Record<string, unknown>,
  state: AnthropicExtractorState
): ReadonlyArray<ChatDelta> {
  const indexRaw = data['index'];
  const deltaRaw = data['delta'];
  if (typeof indexRaw !== 'number' || !isObject(deltaRaw)) return [];
  const deltaType = deltaRaw['type'];
  switch (deltaType) {
    case 'text_delta': {
      const text = deltaRaw['text'];
      const block = state.blocks.get(indexRaw);
      if (block?.kind === 'text' && typeof text === 'string') block.text = (block.text ?? '') + text;
      if (typeof text === 'string' && text !== '') return [{ text }];
      return [];
    }
    case 'thinking_delta': {
      const thinking = deltaRaw['thinking'];
      const block = state.blocks.get(indexRaw);
      if (block?.kind === 'thinking' && typeof thinking === 'string') block.thinking = (block.thinking ?? '') + thinking;
      if (typeof thinking === 'string' && thinking !== '') return [{ reasoning: thinking }];
      return [];
    }
    case 'signature_delta': {
      const signature = deltaRaw['signature'];
      const block = state.blocks.get(indexRaw);
      if (block?.kind === 'thinking' && typeof signature === 'string') block.signature = signature;
      if (typeof signature === 'string' && signature !== '') return [{ reasoningSignature: signature }];
      return [];
    }
    case 'input_json_delta': {
      const partialJson = deltaRaw['partial_json'];
      const block = state.blocks.get(indexRaw);
      if (typeof partialJson !== 'string' || partialJson === '' || block?.kind !== 'tool_use') return [];
      return [{ toolCallDelta: { index: indexRaw, argumentsChunk: partialJson } }];
    }
    default:
      return [];
  }
}

function handleMessageDelta(data: Record<string, unknown>, state: AnthropicExtractorState): ReadonlyArray<ChatDelta> {
  const deltas: ChatDelta[] = [];
  let terminal: ChatDelta | undefined;
  const delta = data['delta'];
  if (isObject(delta)) {
      const stopReason = delta['stop_reason'];
      if (typeof stopReason === 'string') {
        state.terminalStopReason = stopReason;
        const finishReason = mapStopReason(stopReason);
        const assistant = completeAssistant(state, finishReason);
        terminal = {
          finishReason,
          ...(assistant === null ? {} : { assistant }),
        };
    }
    // Metadata lane (stream mirror of the non-stream `extractProviderMetadata`):
    // surface the RAW `stop_reason` (the value the FinishReason collapse loses) +
    // the real matched `stop_sequence` into the lane. Same semantics as
    // non-stream: raw `stop_reason` always; `stop_sequence` only when a non-null
    // string. Emitted under the FIXED provider-native 'anthropic' key — the
    // `ChunkExtractor` interface carries no namespace, so the codec names its own
    // dialect here (exactly as it hardcodes the field names); the provider client
    // re-keys to the configured `metadataNamespace` (Mechanism A, route-blind).
    const bag: Record<string, unknown> = {};
    if (typeof stopReason === 'string') bag['stop_reason'] = stopReason;
    const stopSequence = delta['stop_sequence'];
    if (typeof stopSequence === 'string') bag['stop_sequence'] = stopSequence;
    if (isObject(delta['stop_details'])) bag['stop_details'] = delta['stop_details'];
    if (Object.keys(bag).length > 0) deltas.push({ providerMetadata: { anthropic: bag } });
  }
  // Final usage arrives here. Merge with the initial usage captured
  // from message_start so we report a coherent total.
  const usageRaw = data['usage'];
  if (isObject(usageRaw)) {
    const outputTokens = numberAt(usageRaw, 'output_tokens') ?? 0;
    const initial = state.initialUsage;
    const rawInputTokens = numberAt(usageRaw, 'input_tokens') ?? initial?.inputTokens ?? 0;
    const cacheRead = numberAt(usageRaw, 'cache_read_input_tokens') ?? initial?.cacheRead;
    const cacheCreation = numberAt(usageRaw, 'cache_creation_input_tokens') ?? initial?.cacheCreation;
    const reasoningOutputTokens = outputReasoningTokens(usageRaw) ?? initial?.reasoningOutputTokens;
    const inputTokens = rawInputTokens + (cacheRead ?? 0) + (cacheCreation ?? 0);
    const totalTokens = inputTokens + outputTokens;
    const usage: Usage = {
      inputTokens,
      outputTokens,
      totalTokens,
      ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
      ...(cacheCreation !== undefined ? { cacheCreationInputTokens: cacheCreation } : {}),
      ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    };
    if (terminal === undefined) deltas.push({ usage });
    else terminal = { ...terminal, usage };
  }
  // The provider holds this complete snapshot until message_stop. Keep the
  // optional metadata lane separate so opting out cannot remove the answer.
  return terminal === undefined ? deltas : [terminal, ...deltas];
}

function completeAssistant(state: AnthropicExtractorState, finishReason: ReturnType<typeof mapStopReason>) {
  if ((finishReason !== 'stop' && finishReason !== 'tool_calls') || state.sawOpaqueBlock) return null;
  const replayItems: AssistantReplayItem[] = [];
  const toolCalls: ToolCall[] = [];
  let content = '';
  let reasoning: string | undefined;
  let reasoningSignature: string | undefined;
  for (const [, block] of [...state.completedBlocks.entries()].sort(([left], [right]) => left - right)) {
    if (block.kind === 'text') {
      const text = block.text ?? '';
      content += text;
      replayItems.push({ type: 'message', id: `message_${replayItems.length}`, idSource: 'router', assistantMessageId: state.assistantMessageId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] });
    } else if (block.kind === 'thinking') {
      const text = block.thinking ?? '';
      reasoning = (reasoning ?? '') + text;
      if (block.signature !== undefined) reasoningSignature = block.signature;
      replayItems.push({ type: 'reasoning', id: `reasoning_${replayItems.length}`, idSource: 'router', assistantMessageId: state.assistantMessageId, status: 'completed', content: [{ type: 'reasoning_text', text }], summary: [], ...(block.signature === undefined ? {} : { providerState: [{ type: 'anthropic.thinking', signature: block.signature }] }) });
    } else if (block.kind === 'tool_use' && block.toolId !== undefined && block.toolName !== undefined) {
      const argumentsJson = block.toolJson === '' ? '{}' : block.toolJson ?? '{}';
      let argumentsValue: unknown;
      try { argumentsValue = JSON.parse(argumentsJson); } catch { return null; }
      toolCalls.push({ id: block.toolId, name: block.toolName, arguments: argumentsValue });
      replayItems.push({ type: 'function_call', id: `call_${replayItems.length}`, idSource: 'router', assistantMessageId: state.assistantMessageId, status: 'completed', callId: block.toolId, callIdSource: 'provider', name: block.toolName, arguments: argumentsJson });
    }
  }
  return { role: 'assistant' as const, content, toolCalls, ...(reasoning === undefined ? {} : { reasoning }), ...(reasoningSignature === undefined ? {} : { reasoningSignature }), replay: { schemaVersion: 1 as const, assistantMessageId: state.assistantMessageId, items: replayItems } };
}

function handleErrorEvent(data: Record<string, unknown>): ReadonlyArray<ChatDelta> {
  // Anthropic sends `event: error` with a JSON error envelope when a
  // mid-stream failure happens. We surface this by throwing — the
  // chunk extractor returning a delta isn't expressive enough. The
  // stream runner reads this and tears the iterator down.
  void data;
  throw new Error('Anthropic stream: provider emitted an error event');
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function numberAt(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  return typeof v === 'number' ? v : undefined;
}

function outputReasoningTokens(usage: Record<string, unknown>): number | undefined {
  const details = usage['output_tokens_details'];
  if (!isObject(details)) return undefined;
  return numberAt(details, 'thinking_tokens');
}
