import type { ChatResponse, EncodeMeta, FinishReason, ToolCall, Usage } from '@tokedex/core';
import { normalizeToolCallSignature } from '../shared/tool-call-signature.js';

// Buffered ChatResponse compatibility for direct SDK and conformance consumers.
// The gateway variants' Messages paths use compiled-native.ts and public-canonical.ts.

export type AnthropicContentBlockWire =
  | { readonly type: 'text'; readonly text: string }
  // `signature` is this dialect's home for the provider-neutral
  // `ToolCall.signature` (a signing provider — Google today — requires it back
  // on replay). It reuses the dialect's own `thinking.signature` precedent
  // rather than the OpenAI dialects' `extra_content` spelling; see
  // `shared/tool-call-signature.ts` for the cross-dialect note + tripwire.
  | {
      readonly type: 'tool_use';
      readonly id: string;
      readonly name: string;
      readonly input: unknown;
      readonly signature?: string;
    }
  | { readonly type: 'thinking'; readonly thinking: string; readonly signature?: string };

export interface AnthropicOutputTokensDetailsWire {
  readonly thinking_tokens: number;
}

export interface AnthropicUsageWire {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_input_tokens?: number;
  readonly cache_creation_input_tokens?: number;
  readonly output_tokens_details?: AnthropicOutputTokensDetailsWire;
}

export interface AnthropicMessageWire {
  readonly id: string;
  readonly type: 'message';
  readonly role: 'assistant';
  readonly model: string;
  readonly content: ReadonlyArray<AnthropicContentBlockWire>;
  readonly stop_reason: string | null;
  readonly stop_sequence: string | null;
  readonly stop_details?: Readonly<Record<string, unknown>>;
  readonly usage: AnthropicUsageWire;
}

// engine FinishReason → Anthropic stop_reason. `error` has no clean Anthropic
// equivalent, so it surfaces as a null stop_reason (a valid Anthropic value).
function mapStopReason(reason: FinishReason): string | null {
  switch (reason) {
    case 'stop':
      return 'end_turn';
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
      return 'tool_use';
    case 'content_filter':
      return 'refusal';
    case 'error':
      return null;
  }
}

function safeParseJson(s: string): unknown {
  if (s === '') return {};
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function toolUseBlock(call: ToolCall): AnthropicContentBlockWire {
  // Anthropic `tool_use.input` is a structured object; the engine may carry
  // arguments as a JSON string (proxy passthrough) — parse back to an object.
  const input = typeof call.arguments === 'string' ? safeParseJson(call.arguments) : call.arguments;
  // Shared presence rule: an empty signature is ABSENT, so `signature: ""` is
  // never emitted (`shared/tool-call-signature.ts`).
  const signature = normalizeToolCallSignature(call.signature);
  return {
    type: 'tool_use',
    id: call.id,
    name: call.name,
    input,
    ...(signature !== undefined ? { signature } : {}),
  };
}

function serializeUsage(usage: Usage): AnthropicUsageWire {
  const inputTokens = usage.inputTokens
    - (usage.cachedInputTokens ?? 0)
    - (usage.cacheCreationInputTokens ?? 0);
  if (inputTokens < 0) throw new TypeError('Anthropic usage cache details exceed inclusive input tokens');
  return {
    input_tokens: inputTokens,
    output_tokens: usage.outputTokens,
    ...(usage.cachedInputTokens !== undefined ? { cache_read_input_tokens: usage.cachedInputTokens } : {}),
    ...(usage.cacheCreationInputTokens !== undefined
      ? { cache_creation_input_tokens: usage.cacheCreationInputTokens }
      : {}),
    ...(usage.reasoningOutputTokens !== undefined
      ? { output_tokens_details: { thinking_tokens: usage.reasoningOutputTokens } }
      : {}),
  };
}

// Block order mirrors a real Anthropic assistant turn: thinking → text → tool_use.
function buildContent(response: ChatResponse): AnthropicContentBlockWire[] {
  const blocks: AnthropicContentBlockWire[] = [];
  if (response.reasoning !== undefined && response.reasoning !== '') {
    blocks.push({
      type: 'thinking',
      thinking: response.reasoning,
      ...(response.reasoningSignature !== undefined ? { signature: response.reasoningSignature } : {}),
    });
  }
  if (response.text !== '') blocks.push({ type: 'text', text: response.text });
  for (const call of response.toolCalls) blocks.push(toolUseBlock(call));
  return blocks;
}

// ── non-stream egress (BASE) ──────────────────────────────────────────
// `meta.id` is the gateway-minted `msg_…` id; `meta.model` is the public alias.
// `meta.created` is ignored (the Anthropic wire has no created field). The base
// always emits `stop_sequence: null` + the canonical `stop_reason`; the gateway
// overlay refines these from the metadata lane when an Anthropic provider served.
export function encodeResponse(response: ChatResponse, meta: EncodeMeta): AnthropicMessageWire {
  return {
    id: meta.id,
    type: 'message',
    role: 'assistant',
    model: meta.model,
    content: buildContent(response),
    stop_reason: mapStopReason(response.finishReason),
    stop_sequence: null,
    usage: serializeUsage(response.usage),
  };
}
