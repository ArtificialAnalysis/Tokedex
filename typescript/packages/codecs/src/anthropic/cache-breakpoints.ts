import type { ChatRequest, Message, SystemMessage } from '@tokedex/core';
import type {
  CanonicalResponseRequest,
  InputContentPart,
  InputItem,
  PromptCacheBreakpoint,
  ToolDefinition,
} from '@tokedex/core/ir';
import { hasNativeRequestEnvelope } from './compiled-native.js';
import { hasForeignCacheBreakpoints } from '../shared/foreign-cache-breakpoint.js';

// Anthropic 4-breakpoint cache placement strategy.
//
// Lore (ported from AA's Python `providers/anthropic_caching.py`):
// Anthropic allows up to 4 `cache_control: { type: "ephemeral" }`
// breakpoints across a single Messages-API call. The breakpoints stack
// cumulatively — the longest prefix wins — so placing them on the
// stable parts of the request (system prompt, early tool definitions,
// early conversation turns) maximizes cache hit rate.
//
// Allocation strategy (v0.1, deliberately simple):
//   • If a system message exists → 1 breakpoint on the last system msg.
//   • If tools exist → 1 breakpoint on the LAST tool definition (caches
//     the whole tools array prefix).
//   • Remaining 2 breakpoints land on the last two USER messages in
//     the conversation history (skipping the most recent user turn if
//     it'd burn a slot on volatile input).
//
// We emit hints by setting a marker tag on the request — the
// `applyCacheBreakpoints` method on the provider is the one that
// physically inserts `cache_control: { type: "ephemeral" }` into the
// already-translated wire body. But since `applyCacheBreakpoints`'s
// signature in the capability registry takes a `ChatRequest` and
// returns a `ChatRequest`, we encode the per-message cache hint in a
// dedicated `providerOptions.anthropic._cacheBreakpoints` array of
// `{ kind: "system" | "tools" | "messages", index: number }`. The
// translator picks them up downstream.

const CACHE_BREAKPOINT_MAX = 4;

export type CacheBreakpoint =
  | { readonly kind: 'system'; readonly index: number }
  | { readonly kind: 'tools'; readonly index: number }
  | { readonly kind: 'messages'; readonly index: number };

export function applyAnthropicCacheBreakpoints(req: ChatRequest): ChatRequest {
  const breakpoints: CacheBreakpoint[] = [];

  // Slot 1: last system message.
  const systemIndices = collectSystemIndices(req.messages);
  if (systemIndices.length > 0) {
    const lastSystem = systemIndices[systemIndices.length - 1];
    if (lastSystem !== undefined) breakpoints.push({ kind: 'system', index: lastSystem });
  }

  // Slot 2: last tool definition (caches the whole tools array prefix).
  if (req.tools !== undefined && req.tools.length > 0) {
    breakpoints.push({ kind: 'tools', index: req.tools.length - 1 });
  }

  // Slots 3-4: stable conversation turns. Pick the last two user
  // messages, skipping the most recent (volatile) one.
  const userIndices = collectUserIndices(req.messages);
  const stableUsers = userIndices.slice(0, -1).slice(-2);
  for (const idx of stableUsers) {
    if (breakpoints.length >= CACHE_BREAKPOINT_MAX) break;
    breakpoints.push({ kind: 'messages', index: idx });
  }

  if (breakpoints.length === 0) return req;

  const existingAnthropic = req.providerOptions?.['anthropic'] ?? {};
  const providerOptions: Record<string, Readonly<Record<string, unknown>>> = {
    ...(req.providerOptions ?? {}),
    anthropic: { ...existingAnthropic, _cacheBreakpoints: breakpoints },
  };
  return { ...req, providerOptions };
}

function collectSystemIndices(messages: ReadonlyArray<Message>): number[] {
  const out: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m !== undefined && isSystemMessage(m)) out.push(i);
  }
  return out;
}

function collectUserIndices(messages: ReadonlyArray<Message>): number[] {
  const out: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m !== undefined && m.role === 'user') out.push(i);
  }
  return out;
}

function isSystemMessage(m: Message): m is SystemMessage {
  return m.role === 'system';
}

const SYNTHESIZED_BREAKPOINT: PromptCacheBreakpoint = Object.freeze({ type: 'prompt_cache_breakpoint' });

// A raw top-level `cache_control` (provider params or deployment defaults)
// asks Anthropic for automatic caching, which takes a breakpoint slot of its
// own.
function hasTopLevelCacheControl(request: CanonicalResponseRequest): boolean {
  const lanes: ReadonlyArray<Readonly<Record<string, unknown>> | undefined> = [
    request.providerOptions?.other?.['anthropic'],
    request.extensions?.['anthropic.messages'],
  ];
  return lanes.some((lane) => lane !== undefined && ('cache_control' in lane || 'cacheControl' in lane));
}

/**
 * The same placement for a canonical request that reaches Anthropic from a
 * dialect with no breakpoint carrier (Chat Completions, Responses): Anthropic
 * caches only at explicit breakpoints, so without these such a client pays
 * full input price on every turn. The marks go on the last system block, the
 * last function tool, and the last block of the two user-role wire messages
 * before the newest one. A tool result is a user-role message on the wire, so
 * an agent loop reads back everything up to its previous tool round.
 *
 * A request that states any caching intent of its own, including a raw
 * top-level `cache_control` bound for the wire body, and a preserved native
 * body are returned unchanged. A bare prompt_cache_key counts as intent: the
 * encoder already turns it into one breakpoint on the last block.
 */
export function synthesizeAnthropicCacheBreakpoints(request: CanonicalResponseRequest): CanonicalResponseRequest {
  if (request.promptCache != null || hasNativeRequestEnvelope(request) || hasForeignCacheBreakpoints(request) || hasTopLevelCacheControl(request)) return request;
  const instructions = typeof request.instructions === 'string'
    ? (request.instructions === '' ? [] : [{ type: 'message', role: 'developer', content: request.instructions } as const])
    : request.instructions ?? [];
  const input: readonly InputItem[] = typeof request.input === 'string'
    ? [{ type: 'message', role: 'user', content: request.input }]
    : Array.isArray(request.input) ? request.input : [];
  const history: InputItem[] = [...instructions, ...input];
  const marked = new Set<number>();

  // Only the leading instructions render as `system`; a later one is text in
  // a user turn, so the system mark goes on the last leading instruction.
  let lastSystem: number | undefined;
  for (const [index, item] of history.entries()) {
    if (systemItem(item)) lastSystem = index;
    else if (item.type !== 'context_compaction') break;
  }
  if (lastSystem !== undefined && markable(history[lastSystem]!, 'input_text')) marked.add(lastSystem);

  // Consecutive user-role items share one wire message; its last item carries
  // the mark. Later instructions join that message and dropped compaction
  // markers vanish, so neither splits a run.
  const userRuns: number[] = [];
  let open = false;
  history.forEach((item, index) => {
    if (systemItem(item) || item.type === 'context_compaction') return;
    if (userItem(item)) {
      if (open) userRuns[userRuns.length - 1] = index;
      else userRuns.push(index);
      open = true;
      return;
    }
    open = false;
  });
  for (const index of userRuns.slice(0, -1).slice(-2)) {
    if (markable(history[index]!)) marked.add(index);
  }

  const tools = request.tools ?? undefined;
  const lastFunction = tools === undefined ? -1 : tools.findLastIndex((tool) => tool.type === 'function');
  if (marked.size === 0 && lastFunction < 0) return request;

  const withMarks = history.map((item, index) => marked.has(index) ? withBreakpoint(item) : item);
  const result: Record<string, unknown> = { ...request };
  const markedIn = (from: number, to: number): boolean => [...marked].some((index) => index >= from && index < to);
  if (markedIn(0, instructions.length)) result['instructions'] = withMarks.slice(0, instructions.length);
  if (markedIn(instructions.length, history.length)) result['input'] = withMarks.slice(instructions.length);
  if (tools !== undefined && lastFunction >= 0) {
    result['tools'] = tools.map((tool, index) => index === lastFunction ? { ...tool, promptCacheBreakpoint: SYNTHESIZED_BREAKPOINT } as ToolDefinition : tool);
  }
  return result as unknown as CanonicalResponseRequest;
}

function systemItem(item: InputItem): boolean {
  return item.type === 'message' && (item.role === 'system' || item.role === 'developer');
}

function userItem(item: InputItem): boolean {
  return (item.type === 'message' && item.role === 'user') || item.type === 'function_call_output';
}

type MarkablePart = Extract<InputContentPart, { readonly promptCacheBreakpoint?: PromptCacheBreakpoint }>;

function markablePart(part: InputContentPart | undefined, only?: 'input_text'): part is MarkablePart {
  if (part === undefined) return false;
  // Anthropic refuses a breakpoint on an empty text block.
  if (part.type === 'input_text' && part.text === '') return false;
  if (only !== undefined) return part.type === only;
  return part.type === 'input_text' || part.type === 'input_image' || part.type === 'input_file';
}

function markable(item: InputItem, only?: 'input_text'): boolean {
  if (item.type === 'function_call_output') return only === undefined && item.output !== '' && item.output.length > 0;
  if (item.type !== 'message' || item.role === 'assistant') return false;
  if (typeof item.content === 'string') return item.content !== '';
  return markablePart(item.content.at(-1), only);
}

function withBreakpoint(item: InputItem): InputItem {
  if (item.type === 'function_call_output') return { ...item, promptCacheBreakpoint: SYNTHESIZED_BREAKPOINT };
  if (item.type !== 'message' || item.role === 'assistant') return item;
  const content: readonly InputContentPart[] = typeof item.content === 'string'
    ? [{ type: 'input_text', text: item.content }]
    : item.content;
  const last = content.length - 1;
  return {
    ...item,
    content: content.map((part, index) => index === last ? { ...part, promptCacheBreakpoint: SYNTHESIZED_BREAKPOINT } : part),
  } as InputItem;
}
