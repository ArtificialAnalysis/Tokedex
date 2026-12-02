import type {
  ChatDelta,
  ChatResponse,
  EncodeMeta,
  FinishReason,
  ResponseLogprobs,
  ToolCall,
  Usage,
} from '@tokedex/core';
import { toolCallSignatureField, type ToolCallSignatureExtra } from '../shared/tool-call-signature.js';

// Server directions (4): IR ChatResponse → OpenAI Chat Completions wire
// (non-stream `encodeResponse`) and IR ChatDelta stream → `chat.completion.chunk`
// SSE (`encodeStream`). Moved from the gateway's `egress/chat-completions.ts`.
//
// The base encoder is route-blind. Hosts can layer route-specific response
// extras onto this wire format.

// ── Wire shapes (OpenAI Chat Completions egress) ──────────────────────
export interface WireToolCall {
  readonly id: string;
  readonly type: 'function';
  readonly function: { readonly name: string; readonly arguments: string };
  // Wire home of the provider-neutral `ToolCall.signature` — spelling, shape
  // rationale, and the generalization tripwire live in
  // `shared/tool-call-signature.ts`.
  readonly extra_content?: ToolCallSignatureExtra;
}

export interface WireMessage {
  readonly role: 'assistant';
  readonly content: string | null;
  readonly refusal?: string;
  readonly reasoning_content?: string;
  readonly tool_calls?: ReadonlyArray<WireToolCall>;
}

export interface WireUsage {
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly total_tokens: number;
  // Each count is present only when the provider reported it; an unreported
  // count is never sent as 0.
  readonly prompt_tokens_details?: { readonly cached_tokens?: number; readonly cache_write_tokens?: number };
  readonly completion_tokens_details?: { readonly reasoning_tokens: number };
}

export interface ChatCompletionWire {
  readonly id: string;
  readonly object: 'chat.completion';
  readonly created: number;
  readonly model: string;
  readonly choices: ReadonlyArray<{
    readonly index: number;
    readonly message: WireMessage;
    readonly finish_reason: string;
    // Verbatim passthrough of the upstream per-choice logprobs, or `null` (the
    // OpenAI wire default) when the IR carries none — preserving the prior
    // always-present `logprobs` key on every choice.
    readonly logprobs: ResponseLogprobs | null;
  }>;
  readonly usage: WireUsage;
}

// The engine's `error` finish reason has no OpenAI equivalent; on the
// success egress path it cannot occur (errors throw before serialization),
// but we map it to `stop` defensively so the field is always a valid
// OpenAI value rather than leaking an engine-internal token.
function mapFinishReason(reason: FinishReason): string {
  return reason === 'error' ? 'stop' : reason;
}

function serializeToolCalls(toolCalls: ReadonlyArray<ToolCall>): ReadonlyArray<WireToolCall> {
  return toolCalls.map((tc) => ({
    id: tc.id,
    type: 'function',
    function: {
      name: tc.name,
      arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments),
    },
    ...toolCallSignatureField(tc.signature),
  }));
}

// Shared by the buffered response, the legacy stream and the public stream's
// usage frame, so every Chat egress reports the same counts.
export function serializeUsage(usage: Usage): WireUsage {
  const promptDetails = {
    ...(usage.cachedInputTokens !== undefined ? { cached_tokens: usage.cachedInputTokens } : {}),
    ...(usage.cacheCreationInputTokens !== undefined ? { cache_write_tokens: usage.cacheCreationInputTokens } : {}),
  };
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    ...(Object.keys(promptDetails).length > 0 ? { prompt_tokens_details: promptDetails } : {}),
    ...(usage.reasoningOutputTokens !== undefined
      ? { completion_tokens_details: { reasoning_tokens: usage.reasoningOutputTokens } }
      : {}),
  };
}

// `meta.model` is the public model name the client requested (gateway aliasing
// stays invisible). `meta.created` is the unix-seconds timestamp. The wire `id`
// passes through the upstream response id — the OpenAI-Chat dialect's existing
// behavior (gateway-minted ids are used on the stream path + by other dialects).
export function encodeResponse(response: ChatResponse, meta: EncodeMeta): ChatCompletionWire {
  const hasToolCalls = response.toolCalls.length > 0;
  const message: WireMessage = {
    role: 'assistant',
    // OpenAI sends `content: null` (not "") when the turn is purely tool calls.
    content: response.text === '' && (hasToolCalls || response.refusal !== undefined) ? null : response.text,
    ...(response.refusal !== undefined ? { refusal: response.refusal } : {}),
    ...(response.reasoning !== undefined ? { reasoning_content: response.reasoning } : {}),
    ...(hasToolCalls ? { tool_calls: serializeToolCalls(response.toolCalls) } : {}),
  };
  return {
    id: response.id,
    object: 'chat.completion',
    created: meta.created,
    model: meta.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapFinishReason(response.finishReason),
        // Emit the carried logprobs verbatim; fall back to the wire's `null`
        // default when the IR has none (absent-stays-null).
        logprobs: response.logprobs ?? null,
      },
    ],
    usage: serializeUsage(response.usage),
  };
}

// ── Streaming egress: ChatDelta → chat.completion.chunk SSE ───────────
interface WireChunkDelta {
  readonly role?: 'assistant';
  readonly content?: string;
  readonly refusal?: string;
  readonly reasoning_content?: string;
  readonly tool_calls?: ReadonlyArray<{
    readonly index: number;
    readonly id?: string;
    readonly type?: 'function';
    readonly function: { readonly name?: string; readonly arguments?: string };
    readonly extra_content?: ToolCallSignatureExtra;
  }>;
}

function frame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function chunk(
  meta: EncodeMeta,
  delta: WireChunkDelta,
  finishReason: string | null,
  logprobs?: ResponseLogprobs
): unknown {
  // `logprobs` is a sibling of `delta` on the wire choice (NOT inside delta).
  // Emitted only on the dedicated logprobs-passthrough chunk; other chunks omit
  // the key entirely (they never carried it before this change).
  const choice =
    logprobs === undefined
      ? { index: 0, delta, finish_reason: finishReason }
      : { index: 0, delta, logprobs, finish_reason: finishReason };
  return {
    id: meta.id,
    object: 'chat.completion.chunk',
    created: meta.created,
    model: meta.model,
    choices: [choice],
  };
}

function contentDelta(delta: ChatDelta): WireChunkDelta | undefined {
  const tcd = delta.toolCallDelta;
  const out: WireChunkDelta = {
    ...(delta.text !== undefined ? { content: delta.text } : {}),
    ...(delta.refusal !== undefined ? { refusal: delta.refusal } : {}),
    ...(delta.reasoning !== undefined ? { reasoning_content: delta.reasoning } : {}),
    ...(tcd !== undefined
      ? {
          tool_calls: [
            {
              index: tcd.index,
              ...(tcd.id !== undefined ? { id: tcd.id, type: 'function' as const } : {}),
              function: {
                ...(tcd.name !== undefined ? { name: tcd.name } : {}),
                ...(tcd.argumentsChunk !== undefined ? { arguments: tcd.argumentsChunk } : {}),
              },
              ...toolCallSignatureField(tcd.signature),
            },
          ],
        }
      : {}),
  };
  return out.content === undefined &&
    out.refusal === undefined &&
    out.reasoning_content === undefined &&
    out.tool_calls === undefined
    ? undefined
    : out;
}

// Emit the OpenAI chunk sequence: a leading role chunk, then per-delta
// content/tool-call chunks, a finish chunk carrying `finish_reason`, an
// optional trailing usage chunk (empty choices), and the `[DONE]`
// terminator. Failover policy (pre-first-byte only) is enforced by the
// engine's `stream()`; once we yield the role chunk the status is committed.
export async function* encodeStream(deltas: AsyncIterable<ChatDelta>, meta: EncodeMeta): AsyncGenerator<string> {
  yield frame(chunk(meta, { role: 'assistant' }, null));

  let finalUsage: Usage | undefined;
  for await (const delta of deltas) {
    const content = contentDelta(delta);
    if (content !== undefined) yield frame(chunk(meta, content, null));
    // Per-chunk logprobs fragment: its own chunk, logprobs at the choice level
    // (empty delta), passed through verbatim.
    if (delta.logprobs !== undefined) yield frame(chunk(meta, {}, null, delta.logprobs));
    if (delta.finishReason !== undefined) yield frame(chunk(meta, {}, mapFinishReason(delta.finishReason)));
    if (delta.usage !== undefined) finalUsage = delta.usage;
  }

  if (finalUsage !== undefined) {
    yield frame({
      id: meta.id,
      object: 'chat.completion.chunk',
      created: meta.created,
      model: meta.model,
      choices: [],
      usage: serializeUsage(finalUsage),
    });
  }
  yield 'data: [DONE]\n\n';
}
