import { publicStreamRecord, encodePublicStreamRecord, type PublicStreamRecord } from '../shared/public-wire.js';
import { clientSafeErrorMessage } from "@tokedex/core";
import {
  assertModelStreamEvent,
  isCandidateModelStreamEvent,
  FidelityError,
  type AnthropicRedactedThinkingReplayState,
  type BedrockRedactedReasoningReplayState,
  type FidelityDecision,
  type ModelStreamEvent,
  type Usage,
} from "@tokedex/core/ir";
import { normalizeToolCallSignature } from "../shared/tool-call-signature.js";
import { anthropicErrorTypeOf } from "./error-types.js";
import { publicCitation, publicSearchBlocks } from './web-search.js';
import { canLeaveCallOpen } from './schema-failure.js';
import { ANTHROPIC_NATIVE_TERMINATION_REASONS, anthropicStopReason, stopDetails } from './terminal-reason.js';
import { openAiReasoningSignature, publicRedactedThinkingData, publicThinkingSignature } from './thinking-origin.js';
import { reasoningOrigin } from '../shared/reasoning-origin.js';
import { namesCaller } from '../shared/tool-caller.js';
import { endedUnexplained } from '../shared/termination.js';
import { leaveOutEvent } from '../shared/unknown-event.js';

/**
 * Request-local public egress for the Anthropic Messages streaming protocol.
 *
 * This deliberately consumes canonical stream events directly.  In particular,
 * it does not route through the flat ChatDelta shape: Anthropic block identity,
 * thinking signatures, citations, tool JSON, and terminal usage all have native
 * representations which the canonical event stream retains.
 */
export interface AnthropicPublicStreamMeta {
  /** Public model name selected by the trusted group, when it differs from the canonical response model. */
  readonly model?: string;
  /** Full served decision after actual response-only loss; absent when no such loss was observed. */
  readonly responseProjectionReport?: () => FidelityDecision | undefined;
}

export interface AnthropicPublicStreamProjector {
  project(event: ModelStreamEvent): readonly string[];
}

type BlockKind = "text" | "thinking" | "redacted_thinking" | "tool_use";

interface BlockState {
  readonly index: number;
  readonly kind: BlockKind;
  signatureSent?: boolean;
  // The public data a redacted_thinking block started with.
  redactedData?: string;
  text: string;
  toolJson: string;
}

function frame(type: string, fields: Record<string, unknown>): PublicStreamRecord {
  return publicStreamRecord({ type, ...fields }, type);
}

function unsupported(feature: string): never {
  throw new FidelityError([{
    path: '$.stream',
    feature,
    fidelity: 'unsupported',
    reason: `Anthropic public stream projection cannot represent ${feature}.`,
  }]);
}

// `includeOutputDetails` is false for `message_start`, which reports no output yet:
// a thinking count above its zeroed `output_tokens` fails the stream validator.
function anthropicUsage(usage: Usage | undefined, includeOutputDetails = true): Record<string, unknown> {
  if (usage === undefined) return { input_tokens: 0, output_tokens: 0 };
  const cacheRead = usage.inputTokensDetails?.cachedTokens ?? 0;
  const cacheCreation = usage.inputTokensDetails?.cacheWriteTokens ?? 0;
  const input = usage.inputTokens - cacheRead - cacheCreation;
  if (input < 0)
    throw new TypeError(
      "Anthropic usage cache details exceed inclusive input tokens",
    );
  const reasoningTokens = includeOutputDetails ? usage.outputTokensDetails?.reasoningTokens : undefined;
  return {
    input_tokens: input,
    output_tokens: usage.outputTokens,
    ...(usage.inputTokensDetails?.cachedTokens !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
    ...(usage.inputTokensDetails?.cacheWriteTokens !== undefined
      ? { cache_creation_input_tokens: cacheCreation }
      : {}),
    ...(reasoningTokens !== undefined
      ? { output_tokens_details: { thinking_tokens: reasoningTokens } }
      : {}),
  };
}

function stopReason(
  event: Extract<ModelStreamEvent["event"], { readonly response: unknown }>,
): {
  readonly stop_reason: string | null;
  readonly stop_sequence: string | null;
  readonly stop_details?: Record<string, unknown>;
} {
  const termination = event.response.termination;
  const native = termination?.nativeReason;
  if (native !== undefined && native !== null && (ANTHROPIC_NATIVE_TERMINATION_REASONS.get(native) ?? 'unknown') !== termination?.reason) {
    return unsupported(`incoherent native terminal reason ${native}`);
  }
  const extensions = event.response.extensions?.["anthropic.messages"];
  const extensionSequence = typeof extensions === "object" && extensions !== null && !Array.isArray(extensions)
    && typeof extensions["stopSequence"] === "string"
    ? extensions["stopSequence"]
    : undefined;
  const sequence = termination?.stopSequence ?? extensionSequence;
  if (sequence !== undefined && sequence !== null) {
    if (termination?.reason !== "stop" || (native !== undefined && native !== null && native !== "stop_sequence")) {
      return unsupported("incoherent native stop sequence");
    }
    return { stop_reason: "stop_sequence", stop_sequence: sequence };
  }
  if (native !== undefined && native !== null) {
    if (native === "stop_sequence") return unsupported("Anthropic stop_sequence without sequence");
    return { stop_reason: native, stop_sequence: null, ...stopDetails(termination) };
  }
  return anthropicStopReason(event.response);
}

/**
 * Builds one mutable session per public request.  The session accepts every
 * canonical event exactly once in its original order; callers must discard it
 * on pre-commit retry/reset rather than sharing it between attempts.
 */
export function createAnthropicPublicEventProjector(
  meta: AnthropicPublicStreamMeta = {},
): { project(event: ModelStreamEvent): readonly PublicStreamRecord[] } {
  let started = false;
  let terminal = false;
  let responseId: string | undefined;
  let nextBlockIndex = 0;
  const blocks = new Map<string, BlockState>();
  const searches = new Map<string, number>();
  const finishedSearches: ReturnType<typeof publicSearchBlocks>[] = [];

  const itemKey = (itemId: string) => `item:${itemId}`;
  const partKey = (itemId: string, contentIndex: number) => `part:${itemId}:${contentIndex}`;

  const requireStarted = (): void => {
    if (!started) unsupported('a non-lifecycle event before response.created');
    if (terminal) unsupported('an event after an Anthropic terminal frame');
  };
  const open = (key: string, kind: BlockKind): BlockState => {
    if (blocks.has(key)) unsupported(`duplicate active block ${key}`);
    const state: BlockState = { index: nextBlockIndex, kind, text: '', toolJson: '' };
    nextBlockIndex += 1;
    blocks.set(key, state);
    return state;
  };
  const active = (key: string, kind?: BlockKind): BlockState => {
    const state = blocks.get(key);
    if (state === undefined || (kind !== undefined && state.kind !== kind)) unsupported(`inactive or incompatible block ${key}`);
    return state;
  };
  // Chat providers may deliver the hosted search summary while a client
  // function is still streaming its JSON. Never interrupt its block.
  const flushSearches = (): PublicStreamRecord[] => {
    if (blocks.size !== 0 || finishedSearches.length === 0) return [];
    return finishedSearches.splice(0).flatMap(([call, result]) => {
      const index = nextBlockIndex;
      nextBlockIndex += 2;
      return [
        frame('content_block_start', { index, content_block: { ...call, input: {} } }),
        frame('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } }),
        frame('content_block_stop', { index }),
        frame('content_block_start', { index: index + 1, content_block: result }),
        frame('content_block_stop', { index: index + 1 }),
      ];
    });
  };
  const close = (key: string): PublicStreamRecord[] => {
    const state = active(key);
    blocks.delete(key);
    return [frame('content_block_stop', { index: state.index }), ...flushSearches()];
  };
  // Held until the item proves it carries text or a signature: opening a
  // thinking block on a `signature: ""` placeholder would hand the client a
  // signed state its origin family cannot bind on the next request.
  const pendingThinking = new Set<string>();
  const origins = new Map<string, ReturnType<typeof reasoningOrigin>>();
  // Redacted reasoning is a whole block: it may come with the item, in a late
  // item-level replay-state event, or only on the done item, but always on a
  // reasoning item that has shown no text, summary or signature yet.
  const openRedacted = (key: string, state: AnthropicRedactedThinkingReplayState | BedrockRedactedReasoningReplayState): readonly PublicStreamRecord[] => {
    if (!pendingThinking.delete(key)) unsupported('redacted reasoning beside thinking content');
    const block = open(key, 'redacted_thinking');
    block.redactedData = publicRedactedThinkingData(state, origins.get(key));
    return [frame('content_block_start', {
      index: block.index,
      content_block: { type: 'redacted_thinking', data: block.redactedData },
    })];
  };
  const openThinking = (key: string, carried: boolean): readonly PublicStreamRecord[] => {
    if (!carried || !pendingThinking.delete(key)) return [];
    const block = open(key, 'thinking');
    return [frame('content_block_start', {
      index: block.index,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    })];
  };
  // A reasoning summary streams into the same unsigned thinking block, each
  // part's text kept to check its done event against.
  const summaries = new Map<string, Map<number, string>>();
  const summaryDelta = (itemId: string, summaryIndex: number | undefined, text: string): readonly PublicStreamRecord[] => {
    if (summaryIndex === undefined) unsupported('a reasoning summary without its index');
    const key = itemKey(itemId);
    const opened = openThinking(key, text !== '');
    if (pendingThinking.has(key)) return [];
    const block = active(key, 'thinking');
    if (block.text !== '') unsupported('simultaneous reasoning content and summary');
    if (block.signatureSent === true) unsupported('a reasoning summary beside an Anthropic thinking signature');
    const parts = summaries.get(key) ?? new Map<number, string>();
    summaries.set(key, parts);
    parts.set(summaryIndex, (parts.get(summaryIndex) ?? '') + text);
    return [...opened, frame('content_block_delta', { index: block.index, delta: { type: 'thinking_delta', thinking: text } })];
  };

  return {
    project(wrapped): readonly PublicStreamRecord[] {
      assertModelStreamEvent(wrapped);
      if (!isCandidateModelStreamEvent(wrapped)) unsupported('invocation-level terminal');
      if (wrapped.responseIndex !== 0 || wrapped.inputIndex !== 0 || wrapped.candidateIndex !== 0) {
        unsupported('multiple response coordinates');
      }
      const event = wrapped.event;
      if (event.type === 'response.created') {
        if (started || terminal) unsupported('a repeated response.created lifecycle');
        if (event.response.id !== event.responseId) unsupported('a response.created ID mismatch');
        started = true;
        responseId = event.response.id;
        const initialUsage = anthropicUsage(event.response.usage ?? undefined, false);
        return [frame('message_start', {
          message: {
            id: event.response.id,
            type: 'message',
            role: 'assistant',
            model: meta.model ?? event.response.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { ...initialUsage, output_tokens: 0 },
          },
        })];
      }
      requireStarted();
      if (event.responseId !== responseId) unsupported('multiple response identities');

      if (event.type === 'response.queued' || event.type === 'response.in_progress') return [];
      if (event.type === 'opaque') return leaveOutEvent(event);
      if (event.type === 'response.hosted_tool.progress' && event.family === 'web_search_call') {
        if (searches.get(event.itemId) !== event.outputIndex) unsupported('unpaired search progress');
        return [];
      }
      if (event.type === 'response.output_item.added') {
        if (event.item.type === 'web_search_call' || (event.item.type === 'opaque'
          && event.item.dialect === 'openai.responses' && event.item.nativeType === 'web_search_call')) {
          // Responses can supply the action only on item.done. Never turn
          // progress or opaque data into evidence of a completed call.
          if (searches.has(event.item.id)) unsupported('a repeated web search');
          searches.set(event.item.id, event.outputIndex);
          return [];
        }
        if (event.item.type === 'reasoning') {
          const state = event.item.providerState?.[0];
          pendingThinking.add(itemKey(event.item.id));
          origins.set(itemKey(event.item.id), reasoningOrigin(event.item));
          if (state?.type === 'anthropic.redacted_thinking' || state?.type === 'bedrock.redacted_reasoning') return openRedacted(itemKey(event.item.id), state);
          return [];
        }
        if (event.item.type === 'function_call') {
          if (event.item.namespace !== undefined || namesCaller(event.item)) unsupported('function-call metadata outside Anthropic tool_use');
          const block = open(itemKey(event.item.id), 'tool_use');
          const signature = normalizeToolCallSignature(event.item.providerState?.[0]?.type === 'google.thought_signature'
            ? event.item.providerState[0].signature
            : undefined);
          const frames = [frame('content_block_start', {
            index: block.index,
            content_block: {
              type: 'tool_use', id: event.item.callId, name: event.item.name, input: {},
              ...(signature !== undefined ? { signature } : {}),
            },
          })];
          if (event.item.arguments !== '') {
            block.toolJson = event.item.arguments;
            frames.push(frame('content_block_delta', {
              index: block.index,
              delta: { type: 'input_json_delta', partial_json: event.item.arguments },
            }));
          }
          return frames;
        }
        if (event.item.type === 'message' && event.item.role === 'assistant') return [];
        unsupported(`output item ${event.item.type}`);
      }
      if (event.type === 'response.output_item.done') {
        if (event.item.type === 'web_search_call') {
          if (searches.get(event.item.id) !== event.outputIndex) unsupported('an unpaired web search');
          searches.delete(event.item.id);
          finishedSearches.push(publicSearchBlocks(event.item));
          return flushSearches();
        }
        if (event.item.type === 'reasoning') {
          const key = itemKey(event.item.id);
          const origin = reasoningOrigin(event.item);
          if (origin !== undefined && typeof event.item.encryptedContent === 'string' && event.item.encryptedContent !== '') {
            // The router's envelope binds no text, so it may sign a summary.
            const opened = pendingThinking.has(key) ? openThinking(key, true) : [];
            const block = active(key, 'thinking');
            summaries.delete(key);
            return [...opened, frame('content_block_delta', {
              index: block.index,
              delta: { type: 'signature_delta', signature: openAiReasoningSignature({ origin, itemId: event.item.id, encryptedContent: event.item.encryptedContent }) },
            }), ...close(key)];
          }
          // As buffered egress: a summary reaches the client only from an
          // item that has nothing else, so no state is dropped unseen.
          const summarized = event.item.summary.length > 0 || summaries.has(itemKey(event.item.id));
          if (summarized && (event.item.content.length > 0 || event.item.providerState?.[0] !== undefined)) {
            unsupported('a reasoning summary beside reasoning content or replay state');
          }
          summaries.delete(itemKey(event.item.id));
          const doneState = event.item.providerState?.[0];
          if (doneState?.type === 'anthropic.redacted_thinking' || doneState?.type === 'bedrock.redacted_reasoning') {
            // Pending: the block opens now. Already redacted: it closes only if
            // the done item carries the data it started with. A thinking block
            // has no place for it, so the payload is refused, never dropped.
            if (pendingThinking.has(key)) return [...openRedacted(key, doneState), ...close(key)];
            const block = active(key);
            if (block.kind !== 'redacted_thinking') unsupported('redacted reasoning beside thinking content');
            if (block.redactedData !== publicRedactedThinkingData(doneState, origins.get(key))) unsupported('a done item whose redacted reasoning differs from its block');
            return close(key);
          }
          return pendingThinking.delete(key) ? [] : close(key);
        }
        if (event.item.type === 'function_call') return close(itemKey(event.item.id));
        if (event.item.type === 'message' && event.item.role === 'assistant') return [];
        unsupported(`output item ${event.item.type}`);
      }
      if (event.type === 'response.content_part.added') {
        // The native decoder emits reasoning content-part lifecycle events
        // between the reasoning item add/done events.  The Anthropic block was
        // opened from the item (which owns its signature), so these carry no
        // independent wire boundary and must not create a second block.
        if (event.part.type === 'reasoning_text') {
          if (!pendingThinking.has(itemKey(event.itemId))) active(itemKey(event.itemId), 'thinking');
          return [];
        }
        if (event.part.type !== 'output_text') unsupported(`content part ${event.part.type}`);
        const block = open(partKey(event.itemId, event.contentIndex), 'text');
        const frames = [frame('content_block_start', {
          index: block.index,
          content_block: { type: 'text', text: '', citations: [] },
        })];
        if (event.part.text !== '') {
          block.text = event.part.text;
          frames.push(frame('content_block_delta', { index: block.index, delta: { type: 'text_delta', text: event.part.text } }));
        }
        for (const annotation of event.part.annotations) {
          frames.push(frame('content_block_delta', { index: block.index, delta: { type: 'citations_delta', citation: publicCitation(annotation, '$.stream') } }));
        }
        return frames;
      }
      if (event.type === 'response.content_part.done') {
        if (event.part.type === 'reasoning_text') {
          if (!pendingThinking.has(itemKey(event.itemId))) active(itemKey(event.itemId), 'thinking');
          return [];
        }
        return close(partKey(event.itemId, event.contentIndex));
      }
      if (event.type === 'response.output_text.delta') {
        if (event.delta === undefined) return [];
        const block = active(partKey(event.itemId, event.contentIndex), 'text');
        block.text += event.delta;
        return [frame('content_block_delta', { index: block.index, delta: { type: 'text_delta', text: event.delta } })];
      }
      if (event.type === 'response.output_text.done') {
        if (event.text === undefined) return [];
        const block = active(partKey(event.itemId, event.contentIndex), 'text');
        if (block.text === event.text) return [];
        if (block.text !== '') unsupported('output_text.done that does not match prior deltas');
        block.text = event.text;
        return [frame('content_block_delta', { index: block.index, delta: { type: 'text_delta', text: event.text } })];
      }
      if (event.type === 'response.output_text.annotation.added') {
        const citation = publicCitation(event.annotation, '$.stream');
        const block = active(partKey(event.itemId, event.contentIndex), 'text');
        return [frame('content_block_delta', { index: block.index, delta: { type: 'citations_delta', citation } })];
      }
      if (event.type === 'response.reasoning_summary_part.added' || event.type === 'response.reasoning_summary_part.done') {
        if (!pendingThinking.has(itemKey(event.itemId))) active(itemKey(event.itemId), 'thinking');
        return [];
      }
      if (event.type === 'response.reasoning_summary_text.delta') {
        if (event.delta === undefined) return [];
        return summaryDelta(event.itemId, event.summaryIndex, event.delta);
      }
      if (event.type === 'response.reasoning_summary_text.done') {
        if (event.text === undefined) return [];
        const sent = summaries.get(itemKey(event.itemId))?.get(event.summaryIndex ?? -1) ?? '';
        if (sent === event.text) return [];
        if (sent !== '') unsupported('reasoning_summary_text.done that does not match prior deltas');
        return summaryDelta(event.itemId, event.summaryIndex, event.text);
      }
      if (event.type === 'response.reasoning_text.delta') {
        if (event.delta === undefined) return [];
        if (event.delta !== '' && summaries.has(itemKey(event.itemId))) unsupported('simultaneous reasoning content and summary');
        const opened = openThinking(itemKey(event.itemId), event.delta !== '');
        if (pendingThinking.has(itemKey(event.itemId))) return [];
        const block = active(itemKey(event.itemId), 'thinking');
        block.text += event.delta;
        return [...opened, frame('content_block_delta', { index: block.index, delta: { type: 'thinking_delta', thinking: event.delta } })];
      }
      if (event.type === 'response.reasoning_text.done') {
        if (event.text === undefined) return [];
        if (event.text !== '' && summaries.has(itemKey(event.itemId))) unsupported('simultaneous reasoning content and summary');
        const opened = openThinking(itemKey(event.itemId), event.text !== '');
        if (pendingThinking.has(itemKey(event.itemId))) return [];
        const block = active(itemKey(event.itemId), 'thinking');
        if (block.text === event.text) return [...opened];
        if (block.text !== '') unsupported('reasoning_text.done that does not match prior deltas');
        block.text = event.text;
        return [...opened, frame('content_block_delta', { index: block.index, delta: { type: 'thinking_delta', thinking: event.text } })];
      }
      if (event.type === 'response.function_call_arguments.delta') {
        if (event.delta === undefined) return [];
        const block = active(itemKey(event.itemId), 'tool_use');
        block.toolJson += event.delta;
        return [frame('content_block_delta', { index: block.index, delta: { type: 'input_json_delta', partial_json: event.delta } })];
      }
      if (event.type === 'response.function_call_arguments.done') {
        if (event.value === undefined) return [];
        const block = active(itemKey(event.itemId), 'tool_use');
        if (block.toolJson === event.value) return [];
        if (block.toolJson !== '') unsupported('function_call_arguments.done that does not match prior deltas');
        block.toolJson = event.value;
        return [frame('content_block_delta', { index: block.index, delta: { type: 'input_json_delta', partial_json: event.value } })];
      }
      if (event.type === 'response.provider_replay_state.added') {
        // A Gemini thought signature on a text or thought content part is
        // optional replay state; Google enforces its return only on the first
        // functionCall part of a step, whose signature rides the tool_use
        // block instead. Item-level carriers keep their existing rules.
        if (event.state.type === 'google.thought_signature' && event.contentIndex !== undefined) return [];
        if ((event.state.type === 'anthropic.redacted_thinking' || event.state.type === 'bedrock.redacted_reasoning') && event.contentIndex === undefined) {
          return openRedacted(itemKey(event.itemId), event.state);
        }
        if (event.state.type !== 'anthropic.thinking' && event.state.type !== 'minimax.thinking' && event.state.type !== 'bedrock.reasoning') unsupported(`provider replay state ${event.state.type}`);
        if (summaries.has(itemKey(event.itemId))) unsupported('a reasoning summary beside an Anthropic thinking signature');
        const opened = openThinking(itemKey(event.itemId), true);
        const block = active(itemKey(event.itemId), 'thinking');
        if (block.signatureSent === true) unsupported('a repeated Anthropic thinking signature');
        block.signatureSent = true;
        return [...opened, frame('content_block_delta', { index: block.index, delta: { type: 'signature_delta', signature: publicThinkingSignature(event.state, origins.get(itemKey(event.itemId))) } })];
      }
      if (event.type === 'error') {
        terminal = true;
        const report = meta.responseProjectionReport?.();
        return [frame('error', {
          error: { type: anthropicErrorTypeOf(event.error) ?? 'api_error', message: clientSafeErrorMessage(event.error) },
          ...(report === undefined ? {} : { 'x-tokedex-fidelity-v1': report }),
        })];
      }
      if (event.type === 'response.failed') {
        terminal = true;
        const report = meta.responseProjectionReport?.();
        return [frame('error', {
          error: { type: 'api_error', message: clientSafeErrorMessage(event.response.error ?? event.response) },
          ...(report === undefined ? {} : { 'x-tokedex-fidelity-v1': report }),
        })];
      }
      if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        // An interrupted call reaches the caller as Anthropic sent it: open, with no content_block_stop.
        const interruptedCall = blocks.size === 1 && [...blocks.values()][0]!.kind === 'tool_use' && canLeaveCallOpen(event.response.termination?.nativeReason);
        if (blocks.size !== 0 && !interruptedCall) unsupported('a terminal response with unclosed Anthropic content blocks');
        if (searches.size !== 0) unsupported('an unfinished web search');
        terminal = true;
        const reason = event.response.termination?.reason;
        if (
          reason === 'error' ||
          reason === 'cancelled' ||
          (event.type === 'response.incomplete' && endedUnexplained(event.response))
        ) {
          const report = meta.responseProjectionReport?.();
          return [frame('error', {
            error: {
              type: 'api_error',
              message: clientSafeErrorMessage(event.response.error ?? event.response),
            },
            ...(report === undefined ? {} : { 'x-tokedex-fidelity-v1': report }),
          })];
        }
        const report = meta.responseProjectionReport?.();
        return [
          frame('message_delta', {
            delta: stopReason(event), usage: anthropicUsage(event.response.usage ?? undefined),
            ...(report === undefined ? {} : { 'x-tokedex-fidelity-v1': report }),
          }),
          frame('message_stop', {}),
        ];
      }
      unsupported(`canonical event ${event.type}`);
    },
  };
}

/** HTTP convenience framing over the shared structured event projection. */
export function createAnthropicPublicStreamProjector(meta: AnthropicPublicStreamMeta = {}): AnthropicPublicStreamProjector {
  const projector = createAnthropicPublicEventProjector(meta);
  return Object.freeze({ project: (event: ModelStreamEvent) => projector.project(event).map(encodePublicStreamRecord) });
}
