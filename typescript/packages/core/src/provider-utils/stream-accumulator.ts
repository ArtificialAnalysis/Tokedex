import type { AssistantMessage, ChatDelta, ChatResponse, FinishReason, ToolCall, Usage } from '../types.js';
import type { FidelityDecision } from '../ir/fidelity-types.js';
import { type AccumulatingToolCall, materializeToolCall, newAccumulatingToolCall } from './chunk-extractor.js';

// Per-delta state machine that folds `ChatDelta` values into a
// `ChatResponse`-shaped accumulated state. The runner calls
// `accumulate(delta)` for each delta the consumer sees (POST-onChunk)
// so the snapshot reflects what was visible, not the raw upstream.
// On natural close the runner calls `snapshot()` to synthesize a
// ChatResponse for the `onCompletion` hook + `sink.onResponse` event.
//
// State lives on the returned object so the caller can inspect it
// at any point (e.g. for partial-state inclusion in an onError event
// when the stream errors mid-flight).

/** Folds stream deltas into a running state that can be read at any point. */
export interface StreamAccumulator {
  /** Fold one delta into the accumulating state. */
  readonly accumulate: (delta: ChatDelta) => void;
  /** Snapshot of what's been accumulated so far. */
  readonly snapshot: () => AccumulatedState;
}

/** What a stream has delivered so far. */
export interface AccumulatedState {
  /** Text received so far. */
  readonly text: string;
  /** Refusal text received so far, or undefined if none. */
  readonly refusal: string | undefined;
  /** Reasoning text received so far, or undefined if none. */
  readonly reasoning: string | undefined;
  /** Signature for the reasoning, or undefined if none was sent. */
  readonly reasoningSignature: string | undefined;
  /** Tool calls assembled so far. */
  readonly toolCalls: ReadonlyArray<ToolCall>;
  /** Finish reason, or undefined until the provider reports one. */
  readonly finishReason: FinishReason | undefined;
  /** Usage, or undefined until the provider reports it. */
  readonly usage: Usage | undefined;
  /** Provider-specific metadata, keyed by provider, or undefined if none was sent. */
  readonly providerMetadata: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined;
  /** Only a provider/canonical projector may attest a completed replay turn. */
  readonly assistant: AssistantMessage | undefined;
  /** Fidelity decision for the exchange, or undefined if none was attested. */
  readonly fidelity: FidelityDecision | undefined;
}

/** Creates an empty stream accumulator. */
export function newStreamAccumulator(): StreamAccumulator {
  let text = '';
  let refusal = '';
  let reasoning = '';
  let reasoningSignature: string | undefined;
  let finishReason: FinishReason | undefined;
  let usage: Usage | undefined;
  let providerMetadata: Record<string, Record<string, unknown>> | undefined;
  let assistant: AssistantMessage | undefined;
  let fidelity: FidelityDecision | undefined;
  const toolCallAccs = new Map<number, AccumulatingToolCall>();

  function snapshot(): AccumulatedState {
    const toolCalls: ToolCall[] = [];
    // Stable order: walk numeric indices in ascending order.
    const indices = Array.from(toolCallAccs.keys()).sort((a, b) => a - b);
    for (const idx of indices) {
      const acc = toolCallAccs.get(idx);
      if (acc === undefined) continue;
      const materialized = materializeToolCall(acc);
      if (materialized !== undefined) toolCalls.push(materialized);
    }
    return {
      text,
      refusal: refusal === '' ? undefined : refusal,
      // An empty reasoning part can still carry opaque provider replay state.
      // Preserve the empty value when a signature exists so the next request
      // can faithfully replay the signed part.
      reasoning: reasoning === '' && reasoningSignature === undefined ? undefined : reasoning,
      reasoningSignature,
      toolCalls,
      finishReason,
      usage,
      providerMetadata,
      assistant,
      fidelity,
    };
  }

  function accumulate(delta: ChatDelta): void {
    if (delta.text !== undefined) text += delta.text;
    if (delta.refusal !== undefined) refusal += delta.refusal;
    if (delta.reasoning !== undefined) reasoning += delta.reasoning;
    if (delta.reasoningSignature !== undefined) reasoningSignature = delta.reasoningSignature;
    if (delta.finishReason !== undefined) finishReason = delta.finishReason;
    if (delta.usage !== undefined) usage = delta.usage;
    if (delta.providerMetadata !== undefined) {
      // Shallow per-namespace merge, last-write-wins per inner key (mirrors the
      // `usage` accumulation above — values are complete, so inner arrays/objects
      // replace whole rather than deep-patch). Distinct namespaces accumulate.
      if (providerMetadata === undefined) providerMetadata = {};
      for (const [ns, bag] of Object.entries(delta.providerMetadata)) {
        providerMetadata[ns] = { ...providerMetadata[ns], ...bag };
      }
    }
    if (delta.assistant !== undefined) assistant = delta.assistant;
    if (delta.fidelity !== undefined) fidelity = delta.fidelity;
    if (delta.toolCallDelta !== undefined) {
      const td = delta.toolCallDelta;
      let acc = toolCallAccs.get(td.index);
      if (acc === undefined) {
        acc = newAccumulatingToolCall();
        toolCallAccs.set(td.index, acc);
      }
      if (td.id !== undefined) acc.id = td.id;
      if (td.name !== undefined) acc.name = td.name;
      if (td.argumentsChunk !== undefined) acc.argumentsBuffer += td.argumentsChunk;
      if (td.signature !== undefined) acc.signature = td.signature;
    }
  }

  return { accumulate, snapshot };
}

/**
 * Synthesize a `ChatResponse` from an accumulated stream snapshot.
 * Used by the runner to feed `onCompletion` hooks + emit the sink
 * `onResponse` event with real usage / finishReason instead of zeros.
 */
export function snapshotToChatResponse(
  snapshot: AccumulatedState,
  meta: {
    readonly id: string;
    readonly provider: string;
    readonly model: string;
  }
): ChatResponse {
  const finishReason = snapshot.finishReason ?? 'stop';
  // A transport close is not an authoritative replay boundary.  Only a
  // validated terminal emitted by a provider/canonical projector may attach it.
  const assistant = snapshot.finishReason === undefined ? null : snapshot.assistant ?? null;
  return {
    id: meta.id,
    provider: meta.provider,
    model: meta.model,
    text: snapshot.text,
    assistant,
    ...(snapshot.refusal !== undefined ? { refusal: snapshot.refusal } : {}),
    toolCalls: snapshot.toolCalls,
    finishReason,
    usage: snapshot.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    ...(snapshot.reasoning !== undefined ? { reasoning: snapshot.reasoning } : {}),
    ...(snapshot.reasoningSignature !== undefined ? { reasoningSignature: snapshot.reasoningSignature } : {}),
    ...(snapshot.providerMetadata !== undefined ? { providerMetadata: snapshot.providerMetadata } : {}),
    ...(snapshot.fidelity !== undefined ? { fidelity: snapshot.fidelity } : {}),
  };
}
