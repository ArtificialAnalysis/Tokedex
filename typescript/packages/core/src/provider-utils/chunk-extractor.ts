import type { ChatDelta, ToolCall } from '../types.js';

// Per-provider streaming-shape normalizer. Each provider package
// implements one. Stateful within a single stream — accumulates fragmented
// tool-call argument chunks, last-seen finish_reason, the final usage
// block — but the state object is the provider's concern. The runner
// just feeds `extract()` each raw chunk and yields whatever it returns.

/** Turns one provider's raw stream chunks into canonical deltas, keeping per-stream state of type `TState`. */
export interface ChunkExtractor<TRaw, TState> {
  /** Fresh state for a new stream. Called once per stream open. */
  newState(): TState;

  /**
   * Convert one provider-native chunk into 0..N canonical `ChatDelta`s.
   * Implementations may update `state` in place (extractor state is
   * stream-private, not a Hook-side `StreamState`). Returning an empty
   * array is legal — many streams have ping / keepalive / role-only
   * chunks that contribute no canonical content.
   */
  extract(rawChunk: TRaw, state: TState): ReadonlyArray<ChatDelta>;

  /**
   * Drain any state that was buffered but not yet emitted (e.g. an open
   * tool-call whose arguments completed in the last chunk). Called once
   * after the provider's stream closes naturally. Returning an empty
   * array is the common case.
   */
  finalize(state: TState): ReadonlyArray<ChatDelta>;
}

// Helpers shared across provider extractors. Provider-specific extractors
// will define their own state shape, but these helpers cover the
// universal accumulators (text, reasoning, tool-call fragments).

/** A tool call whose fragments are still arriving in a stream. */
export interface AccumulatingToolCall {
  /** Call id, or undefined until a fragment supplies one. */
  id: string | undefined;
  /** Tool name, or undefined until a fragment supplies one. */
  name: string | undefined;
  /** Argument text received so far, concatenated in arrival order. */
  argumentsBuffer: string;
  /** Provider signature for the call, or undefined when none has arrived. */
  signature: string | undefined;
}

/** Creates an empty accumulating tool call with no id, name or signature. */
export function newAccumulatingToolCall(): AccumulatingToolCall {
  return { id: undefined, name: undefined, argumentsBuffer: '', signature: undefined };
}

/**
 * Materialize an accumulating tool-call into a canonical `ToolCall`, or
 * `undefined` if the call never received an id or a name (incomplete fragment).
 * Tries to `JSON.parse` the arguments buffer; falls back to the raw
 * string if it's not valid JSON (nested-JSON re-parser is per AA lore
 * but is provider-specific and lives in the provider's extractor).
 */
export function materializeToolCall(acc: AccumulatingToolCall): ToolCall | undefined {
  if (acc.id === undefined || acc.name === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = acc.argumentsBuffer === '' ? {} : JSON.parse(acc.argumentsBuffer);
  } catch {
    parsed = acc.argumentsBuffer;
  }
  return {
    id: acc.id,
    name: acc.name,
    arguments: parsed,
    ...(acc.signature !== undefined ? { signature: acc.signature } : {}),
  };
}
