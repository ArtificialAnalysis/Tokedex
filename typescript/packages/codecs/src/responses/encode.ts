// Server directions (4): IR ChatResponse → OpenAI Responses wire (non-stream
// `encodeResponse`) and IR ChatDelta stream → Responses typed-event SSE
// (`encodeStream`). Moved from the gateway's `egress/responses.ts`. Responses is
// SERVER-ONLY (no provider inverse) and LANE-LESS (no metadata-lane overlay), so
// this base transformation is the WHOLE egress — the gateway re-exports it
// verbatim, with no overlay (unlike chat/anthropic). `ResponseMeta` aliases
// core's `EncodeMeta`.
import {
  clientSafeErrorMessage,
  RouterError,
  type ChatDelta,
  type ChatResponse,
  type EncodeMeta,
  type FinishReason,
  type ToolCall,
  type Usage,
} from '@tokedex/core';
import {
  normalizeToolCallSignature,
  toolCallSignatureField,
  type ToolCallSignatureExtra,
} from '../shared/tool-call-signature.js';

// ── Wire shapes (OpenAI Responses egress) ────────────────────────────
// The egress meta is the gateway-minted id + public alias + created timestamp.
// Aliased from core's `EncodeMeta` for the Codec contract + existing imports.
export type ResponseMeta = EncodeMeta;

interface OutputTextContent {
  readonly type: 'output_text';
  readonly text: string;
  readonly annotations: ReadonlyArray<unknown>;
}

interface RefusalContent {
  readonly type: 'refusal';
  readonly refusal: string;
}

// One open shape (fields beyond `type`/`id` optional) so callers can read item
// fields without `as` narrowing — the proxy never needs a discriminated union.
export interface ResponseOutputItem {
  readonly type: 'message' | 'reasoning' | 'function_call';
  readonly id: string;
  readonly role?: 'assistant';
  readonly status?: 'completed';
  readonly content?: ReadonlyArray<OutputTextContent | RefusalContent>;
  readonly summary?: ReadonlyArray<{ readonly type: 'summary_text'; readonly text: string }>;
  readonly encrypted_content?: string;
  readonly call_id?: string;
  readonly name?: string;
  readonly arguments?: string;
  // Wire home of the provider-neutral `ToolCall.signature` on function_call
  // items — same spelling as the openai-chat dialect; rationale and the
  // generalization tripwire live in `shared/tool-call-signature.ts`.
  readonly extra_content?: ToolCallSignatureExtra;
}

export interface ResponsesUsageWire {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly total_tokens: number;
  readonly input_tokens_details: { readonly cached_tokens: number };
  readonly output_tokens_details: { readonly reasoning_tokens: number };
}

export type ResponseStatus = 'in_progress' | 'completed' | 'incomplete' | 'failed';

export interface ResponseObjectWire {
  readonly id: string;
  readonly object: 'response';
  readonly created_at: number;
  readonly model: string;
  readonly status: ResponseStatus;
  readonly output: ReadonlyArray<ResponseOutputItem>;
  readonly usage: ResponsesUsageWire;
  readonly incomplete_details?: { readonly reason: string };
}

// Both details objects are always present: OpenAI always sends them and its
// SDKs type them as required, so a client reading `cached_tokens` off a Gemini
// or Anthropic turn must not find the object missing. An unreported count is 0.
function serializeUsage(usage: Usage): ResponsesUsageWire {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    input_tokens_details: { cached_tokens: usage.cachedInputTokens ?? 0 },
    output_tokens_details: { reasoning_tokens: usage.reasoningOutputTokens ?? 0 },
  };
}

// Normalize the engine finish reason into a Responses `status` (+ optional
// `incomplete_details.reason`), keeping the small-enum mapping the matrix
// prescribes (`stop`/`tool_calls`→completed; `length`→incomplete/max_output_tokens).
function deriveStatus(reason: FinishReason): { status: ResponseStatus; incomplete?: { reason: string } } {
  switch (reason) {
    case 'length':
      return { status: 'incomplete', incomplete: { reason: 'max_output_tokens' } };
    case 'content_filter':
      return { status: 'incomplete', incomplete: { reason: 'content_filter' } };
    case 'error':
      return { status: 'failed' };
    case 'stop':
    case 'tool_calls':
      return { status: 'completed' };
  }
}

// Stable, deterministic output-item ids derived from the response id.
const reasoningItemId = (id: string): string => `${id}-rs`;
const messageItemId = (id: string): string => `${id}-msg`;
const functionCallItemId = (id: string, index: number): string => `${id}-fc-${index}`;

function reasoningItem(
  id: string,
  reasoning: string,
  signature: string | undefined,
  includeSummary: boolean
): ResponseOutputItem {
  return {
    type: 'reasoning',
    id: reasoningItemId(id),
    summary: includeSummary && reasoning !== '' ? [{ type: 'summary_text', text: reasoning }] : [],
    ...(signature !== undefined ? { encrypted_content: signature } : {}),
  };
}

type MessageContentKind = 'text' | 'refusal';

function messageItem(
  id: string,
  text: string,
  refusal: string,
  order: ReadonlyArray<MessageContentKind> = ['text', 'refusal']
): ResponseOutputItem {
  const content: Array<OutputTextContent | RefusalContent> = [];
  for (const kind of order) {
    if (kind === 'text' && text !== '') content.push({ type: 'output_text', text, annotations: [] });
    if (kind === 'refusal' && refusal !== '') content.push({ type: 'refusal', refusal });
  }
  return {
    type: 'message',
    id: messageItemId(id),
    role: 'assistant',
    status: 'completed',
    content,
  };
}

function functionCallItem(id: string, index: number, call: ToolCall): ResponseOutputItem {
  return {
    type: 'function_call',
    id: functionCallItemId(id, index),
    call_id: call.id,
    name: call.name,
    arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
    status: 'completed',
    ...toolCallSignatureField(call.signature),
  };
}

// Assemble the `output[]` array: reasoning item (if any) → message item (if
// there is visible text) → one function_call item per tool call. Shared by the
// non-stream serializer and the stream's terminal `response.completed`.
function buildOutputItems(
  response: ChatResponse,
  id: string,
  includeReasoningSignature: boolean,
  includeReasoningSummary: boolean,
  messageContentOrder?: ReadonlyArray<MessageContentKind>
): ResponseOutputItem[] {
  const items: ResponseOutputItem[] = [];
  const reasoning = response.reasoning ?? '';
  const signature = includeReasoningSignature ? response.reasoningSignature : undefined;
  if ((includeReasoningSummary && reasoning !== '') || signature !== undefined) {
    items.push(reasoningItem(id, reasoning, signature, includeReasoningSummary));
  }
  if (response.text !== '' || response.refusal !== undefined) {
    items.push(messageItem(id, response.text, response.refusal ?? '', messageContentOrder));
  }
  response.toolCalls.forEach((call, index) => items.push(functionCallItem(id, index, call)));
  return items;
}

// The terminal `response.failed` frame is CLIENT-FACING and fires post-first-byte,
// so there is no HTTP status left to fall back on. Two rules meet here and neither
// yields:
//
//   * CLASSIFICATION is published in OUR OWN vocabulary only — `code` and `type`
//     are drawn from a closed set this function owns, never lifted from the
//     upstream body. `data.providerCode`/`data.providerType` are raw strings the
//     provider put in its JSON error envelope; republishing them puts
//     upstream-controlled text on a client surface, which is the same trust class
//     as the message policy below. Classification uses router-owned vocabulary
//     rather than upstream text on every client-facing seam.
//     The invalid-response distinction
//     (`provider_invalid_response` vs `provider_error`) stays: that marker is one
//     WE set. `provider`, `model`, `provider_status` and `provider_request_id` are
//     fields we already publish elsewhere and are unchanged.
//   * PROSE never crosses. `data.message` on a `Provider`/`Network` error is (or
//     embeds) upstream-controlled bytes — real providers quote the credential they
//     rejected, and V8 quotes raw input into `SyntaxError.message`. It is replaced
//     by `clientSafeErrorMessage`, the single core-owned rule the gateway's HTTP
//     seam uses too. See its doc comment in `@tokedex/core` for why this drops
//     rather than redacts.
//
// Do not "simplify" this back to `message: data.message`; that is the P1. Do not
// "enrich" `code`/`type` back to `data.providerCode`/`data.providerType` either.
function streamErrorWire(error: unknown): Record<string, unknown> {
  const message = clientSafeErrorMessage(error);
  if (!(error instanceof RouterError)) {
    return { code: 'stream_error', message, type: 'api_error' };
  }
  const data = error.data;
  if (data.kind === 'Provider') {
    const providerConfiguration =
      data.subkind === 'Authentication' ||
      data.subkind === 'PermissionDenied' ||
      data.statusCode === 401 ||
      data.statusCode === 403;
    if (providerConfiguration) {
      return {
        code: 'provider_configuration_error',
        message: 'upstream provider credentials are not accepted',
        type: 'api_error',
      };
    }
    return {
      code: data.invalidResponse === true ? 'provider_invalid_response' : 'provider_error',
      message,
      type: 'api_error',
      provider: data.provider,
      model: data.model,
      ...(data.statusCode !== undefined ? { provider_status: data.statusCode } : {}),
      ...(data.requestId !== undefined ? { provider_request_id: data.requestId } : {}),
    };
  }
  if (data.kind === 'Network') {
    return {
      code: data.subkind === 'Abort' ? 'request_aborted' : 'provider_unavailable',
      message,
      type: 'api_error',
      provider: data.provider,
      model: data.model,
    };
  }
  return { code: 'stream_error', message, type: 'api_error' };
}

// ── deliverable 2: non-stream egress ─────────────────────────────────
export function encodeResponse(response: ChatResponse, meta: ResponseMeta): ResponseObjectWire {
  const { status, incomplete } = deriveStatus(response.finishReason);
  return {
    id: meta.id,
    object: 'response',
    created_at: meta.created,
    model: meta.model,
    status,
    output: buildOutputItems(
      response,
      meta.id,
      meta.includeReasoningSignature === true,
      meta.includeReasoningSummary === true
    ),
    usage: serializeUsage(response.usage),
    ...(incomplete !== undefined ? { incomplete_details: incomplete } : {}),
  };
}

// ── deliverable 3: streaming egress — the typed-event state machine ───
//
// Emits the documented OpenAI Responses wire lifecycle, synthesized from the
// engine's flat `ChatDelta` stream. Items open lazily (reasoning → message →
// function_call) and close in order; the terminal `response.completed` carries
// a fully-assembled `response`. A mid-stream throw becomes a terminal
// `response.failed` (the HTTP status is already committed by the caller).

const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

interface ToolState {
  readonly itemId: string;
  readonly outputIndex: number;
  callId: string;
  name: string;
  args: string;
  signature: string | undefined;
}

export async function* encodeStream(deltas: AsyncIterable<ChatDelta>, meta: ResponseMeta): AsyncGenerator<string> {
  // Fixed for the whole stream: hoisted so the per-delta loop below reads
  // locals rather than re-deriving them on every token.
  const includeSummary = meta.includeReasoningSummary === true;
  const includeSignature = meta.includeReasoningSignature === true;
  const messageId = messageItemId(meta.id);
  const reasoningId = reasoningItemId(meta.id);
  let seq = 0;
  const frame = (type: string, fields: Record<string, unknown>): string => {
    const payload = { type, sequence_number: seq, ...fields };
    seq += 1;
    return `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  };
  const responseObject = (
    status: ResponseStatus,
    output: ReadonlyArray<ResponseOutputItem>,
    usage: Usage | undefined,
    incomplete?: { readonly reason: string }
  ): Record<string, unknown> => ({
    id: meta.id,
    object: 'response',
    created_at: meta.created,
    model: meta.model,
    status,
    output,
    usage: usage !== undefined ? serializeUsage(usage) : null,
    ...(incomplete !== undefined ? { incomplete_details: incomplete } : {}),
  });

  // Accumulators for the assembled final response.
  let text = '';
  let refusal = '';
  let reasoning = '';
  let reasoningSignature: string | undefined;
  const toolStates = new Map<number, ToolState>();
  let finishReason: FinishReason = 'stop';
  let usage: Usage | undefined;

  // Open-item tracking.
  let nextOutputIndex = 0;
  let reasoningOpen = false;
  let reasoningClosed = false;
  let reasoningOutputIndex = -1;
  let messageOpen = false;
  let messageOutputIndex = -1;
  let textContentIndex = -1;
  let refusalContentIndex = -1;
  const messageContentOrder: MessageContentKind[] = [];

  function* openReasoning(): Generator<string> {
    reasoningOutputIndex = nextOutputIndex;
    nextOutputIndex += 1;
    reasoningOpen = true;
    yield frame('response.output_item.added', {
      output_index: reasoningOutputIndex,
      item_id: reasoningId,
      item: { type: 'reasoning', id: reasoningId, summary: [] },
    });
    if (includeSummary) {
      yield frame('response.reasoning_summary_part.added', {
        output_index: reasoningOutputIndex,
        item_id: reasoningId,
        summary_index: 0,
        part: { type: 'summary_text', text: '' },
      });
    }
  }
  function* closeReasoning(): Generator<string> {
    if (!reasoningOpen) return;
    if (includeSummary) {
      yield frame('response.reasoning_summary_text.done', {
        output_index: reasoningOutputIndex,
        item_id: reasoningId,
        summary_index: 0,
        text: reasoning,
      });
      yield frame('response.reasoning_summary_part.done', {
        output_index: reasoningOutputIndex,
        item_id: reasoningId,
        summary_index: 0,
        part: { type: 'summary_text', text: reasoning },
      });
    }
    yield frame('response.output_item.done', {
      output_index: reasoningOutputIndex,
      item_id: reasoningId,
      item: reasoningItem(
        meta.id,
        reasoning,
        includeSignature ? reasoningSignature : undefined,
        includeSummary
      ),
    });
    reasoningOpen = false;
    reasoningClosed = true;
  }
  function* openMessage(): Generator<string> {
    messageOutputIndex = nextOutputIndex;
    nextOutputIndex += 1;
    messageOpen = true;
    yield frame('response.output_item.added', {
      output_index: messageOutputIndex,
      item_id: messageId,
      item: { type: 'message', id: messageId, role: 'assistant', status: 'in_progress', content: [] },
    });
  }
  function* openTextPart(): Generator<string> {
    if (textContentIndex >= 0) return;
    textContentIndex = messageContentOrder.length;
    messageContentOrder.push('text');
    yield frame('response.content_part.added', {
      output_index: messageOutputIndex,
      item_id: messageId,
      content_index: textContentIndex,
      part: { type: 'output_text', text: '', annotations: [] },
    });
  }
  function* openRefusalPart(): Generator<string> {
    if (refusalContentIndex >= 0) return;
    refusalContentIndex = messageContentOrder.length;
    messageContentOrder.push('refusal');
    yield frame('response.content_part.added', {
      output_index: messageOutputIndex,
      item_id: messageId,
      content_index: refusalContentIndex,
      part: { type: 'refusal', refusal: '' },
    });
  }
  function* closeMessage(): Generator<string> {
    if (!messageOpen) return;
    for (const contentKind of messageContentOrder) {
      if (contentKind === 'text') {
        yield frame('response.output_text.done', {
          output_index: messageOutputIndex,
          item_id: messageId,
          content_index: textContentIndex,
          text,
        });
        yield frame('response.content_part.done', {
          output_index: messageOutputIndex,
          item_id: messageId,
          content_index: textContentIndex,
          part: { type: 'output_text', text, annotations: [] },
        });
      } else {
        yield frame('response.refusal.done', {
          output_index: messageOutputIndex,
          item_id: messageId,
          content_index: refusalContentIndex,
          refusal,
        });
        yield frame('response.content_part.done', {
          output_index: messageOutputIndex,
          item_id: messageId,
          content_index: refusalContentIndex,
          part: { type: 'refusal', refusal },
        });
      }
    }
    yield frame('response.output_item.done', {
      output_index: messageOutputIndex,
      item_id: messageId,
      item: messageItem(meta.id, text, refusal, messageContentOrder),
    });
    messageOpen = false;
  }
  function* closeTools(): Generator<string> {
    for (const [index, state] of toolStates) {
      yield frame('response.function_call_arguments.done', {
        output_index: state.outputIndex,
        item_id: state.itemId,
        arguments: state.args,
      });
      yield frame('response.output_item.done', {
        output_index: state.outputIndex,
        item_id: state.itemId,
        item: functionCallItem(meta.id, index, {
          id: state.callId,
          name: state.name,
          arguments: state.args,
          ...(state.signature !== undefined ? { signature: state.signature } : {}),
        }),
      });
    }
  }

  try {
    // The created snapshot is an in-progress placeholder; the SDK overwrites
    // its assembled view from `response.completed`.
    yield frame('response.created', { response: responseObject('in_progress', [], undefined) });

    for await (const delta of deltas) {
      if (delta.reasoning !== undefined && !reasoningClosed) {
        reasoning += delta.reasoning;
        if (includeSummary) {
          if (!reasoningOpen) yield* openReasoning();
          yield frame('response.reasoning_summary_text.delta', {
            output_index: reasoningOutputIndex,
            item_id: reasoningId,
            summary_index: 0,
            delta: delta.reasoning,
          });
        }
      }
      if (delta.reasoningSignature !== undefined) {
        reasoningSignature = delta.reasoningSignature;
        if (includeSignature && !reasoningOpen && !reasoningClosed) yield* openReasoning();
      }

      if (delta.text !== undefined) {
        yield* closeReasoning();
        if (!messageOpen) yield* openMessage();
        yield* openTextPart();
        text += delta.text;
        yield frame('response.output_text.delta', {
          output_index: messageOutputIndex,
          item_id: messageId,
          content_index: textContentIndex,
          delta: delta.text,
        });
      }

      if (delta.refusal !== undefined) {
        yield* closeReasoning();
        if (!messageOpen) yield* openMessage();
        yield* openRefusalPart();
        refusal += delta.refusal;
        yield frame('response.refusal.delta', {
          output_index: messageOutputIndex,
          item_id: messageId,
          content_index: refusalContentIndex,
          delta: delta.refusal,
        });
      }

      const tcd = delta.toolCallDelta;
      if (tcd !== undefined) {
        yield* closeReasoning();
        let state = toolStates.get(tcd.index);
        if (state === undefined) {
          yield* closeMessage();
          const outputIndex = nextOutputIndex;
          nextOutputIndex += 1;
          const itemId = functionCallItemId(meta.id, tcd.index);
          // Normalize on the way IN so the presence rule is applied once: an
          // empty-string signature never enters the state and so can never be
          // re-emitted on `output_item.added`/`done` or the assembled response.
          state = {
            itemId,
            outputIndex,
            callId: tcd.id ?? itemId,
            name: tcd.name ?? '',
            args: '',
            signature: normalizeToolCallSignature(tcd.signature),
          };
          toolStates.set(tcd.index, state);
          yield frame('response.output_item.added', {
            output_index: outputIndex,
            item_id: itemId,
            item: {
              type: 'function_call',
              id: itemId,
              call_id: state.callId,
              name: state.name,
              arguments: '',
              ...toolCallSignatureField(state.signature),
            },
          });
        }
        if (tcd.id !== undefined) state.callId = tcd.id;
        if (tcd.name !== undefined) state.name = tcd.name;
        {
          const sig = normalizeToolCallSignature(tcd.signature);
          if (sig !== undefined) state.signature = sig;
        }
        if (tcd.argumentsChunk !== undefined) {
          state.args += tcd.argumentsChunk;
          yield frame('response.function_call_arguments.delta', {
            output_index: state.outputIndex,
            item_id: state.itemId,
            delta: tcd.argumentsChunk,
          });
        }
      }

      if (delta.finishReason !== undefined) finishReason = delta.finishReason;
      if (delta.usage !== undefined) usage = delta.usage;
    }
  } catch (err) {
    // This terminal frame is CLIENT-FACING. The status is already
    // committed (200), so it is the only channel left — and a mid-stream failure
    // can be a `Provider` error whose message carries upstream-controlled bytes.
    // `streamErrorWire` keeps the structured classification (code/type/provider/
    // model) and routes the PROSE through `clientSafeErrorMessage`.
    yield frame('response.failed', {
      response: responseObject('failed', [], usage),
      error: streamErrorWire(err),
    });
    return;
  }

  yield* closeReasoning();
  yield* closeMessage();
  yield* closeTools();

  const assembled: ChatResponse = {
    id: meta.id,
    provider: '',
    model: meta.model,
    text,
    assistant: null,
    ...(refusal !== '' ? { refusal } : {}),
    ...(reasoning !== '' ? { reasoning } : {}),
    ...(reasoningSignature !== undefined ? { reasoningSignature } : {}),
    toolCalls: [...toolStates].map(([, s]) => ({
      id: s.callId,
      name: s.name,
      arguments: s.args,
      ...(s.signature !== undefined ? { signature: s.signature } : {}),
    })),
    finishReason,
    usage: usage ?? ZERO_USAGE,
  };
  const { status, incomplete } = deriveStatus(finishReason);
  const terminalEvent =
    status === 'failed'
      ? 'response.failed'
      : status === 'incomplete'
        ? 'response.incomplete'
        : 'response.completed';
  yield frame(terminalEvent, {
    response: responseObject(
      status,
      buildOutputItems(assembled, meta.id, includeSignature, includeSummary, messageContentOrder),
      usage ?? ZERO_USAGE,
      incomplete
    ),
    ...(status === 'failed'
      ? {
          error: {
            code: 'stream_error',
            message: 'The provider stream ended with an error.',
            type: 'api_error',
          },
        }
      : {}),
  });
}
