import {
  type CanonicalResponseRequest,
  type SensitiveValueResolver,
  type JsonObject,
  nativeRequestPreservation,
  nativeRequestPreservationCapability,
  FidelityError,
  canonicalStringify,
} from '@tokedex/core/ir';
import { type NativeRequestAssociation, bodiesByCapability, fingerprint } from './request-state.js';
import { type AnthropicMessagesWire, withThinkingBudgetField, messagesWireSupport } from '../messages-wire.js';
import { type MessagesThinkingOrigin, publicRedactedThinkingState, publicThinkingState } from '../thinking-origin.js';
import { encodeMcpServers } from '../mcp-servers.js';
import { withManualThinking, withAdaptiveForRefusedPair, withOmittedReasoning, preservedThinkingBudget } from './reasoning.js';
import { resolveAnthropicMaxOutputTokens } from '../max-output-tokens.js';
import type { NativeObject } from './wire-values.js';

export function rehydrateCompiledAnthropicRequest(
  request: CanonicalResponseRequest,
  association: NativeRequestAssociation,
  upstreamModel: string,
  ceiling?: number,
  messagesWire?: AnthropicMessagesWire,
  origin: MessagesThinkingOrigin = 'anthropic',
  secrets?: SensitiveValueResolver,
  purpose: 'generate' | 'count' = 'generate',
): JsonObject {
  const marker = nativeRequestPreservation(request);
  const capability = nativeRequestPreservationCapability(request);
  const body = capability === undefined ? undefined : bodiesByCapability.get(capability);
  if (marker === undefined || body === undefined) throw new FidelityError([{ path: '$', feature: 'native request preservation capability', fidelity: 'unsupported' }]);
  if (canonicalStringify(marker.association) !== canonicalStringify(association) || request.model !== upstreamModel || body.fingerprint !== fingerprint(request)) {
    throw new FidelityError([{ path: '$', feature: 'native request preservation integrity', fidelity: 'unsupported' }]);
  }
  const nativeBody = structuredClone(body.originalBody);
  restoreOriginThinkingSignatures(nativeBody, origin);
  const servers = request.providerOptions?.anthropic?.mcpServers;
  if (servers != null) (nativeBody as Record<string, unknown>).mcp_servers = encodeMcpServers(servers, secrets);
  const preserved = withHoistedInstructions(withManualThinking(withAdaptiveForRefusedPair(withOmittedReasoning(nativeBody, messagesWire), messagesWire), upstreamModel, messagesWire), messagesWire);
  assertFallbackCreditFieldsKept(body.originalBody, preserved);
  const budgeted = purpose === 'count' ? preserved : withThinkingBudgetField(preserved, messagesWire);
  // Preservation replays what the caller sent, but the Messages wire requires a
  // maximum the caller may have omitted, so this lane resolves it the way the
  // canonical encoder does rather than letting the provider 400.
  return {
    ...budgeted,
    model: upstreamModel,
    ...(purpose === 'count' || preserved.max_tokens !== undefined ? {} : {
      max_tokens: preservedMaximum(preserved, upstreamModel, ceiling),
    }),
  };
}

// Each assistant thinking block gets back the native signature its public
// envelope carried; another origin's signed or redacted state is refused.
function restoreOriginThinkingSignatures(nativeBody: JsonObject, origin: MessagesThinkingOrigin): void {
  for (const message of nativeBody.messages as readonly JsonObject[]) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const block of message.content as JsonObject[]) {
      if (block.type === 'redacted_thinking') {
        const state = origin === 'anthropic' && typeof block.data === 'string' ? publicRedactedThinkingState(block.data) : undefined;
        if (state?.type !== 'anthropic.redacted_thinking') throw new FidelityError([{ path: '$.input', feature: 'foreign redacted thinking state', fidelity: 'unsupported' }]);
        (block as Record<string, unknown>).data = state.data;
        continue;
      }
      if (block.type !== 'thinking' || typeof block.signature !== 'string') continue;
      const state = publicThinkingState(block.signature);
      if (state === undefined) continue;
      if (state.type !== `${origin}.thinking`) throw new FidelityError([{ path: '$.input', feature: 'foreign signed reasoning state', fidelity: 'unsupported' }]);
      (block as Record<string, unknown>).signature = state.signature;
    }
  }
}

// Credit matches prompt fields exactly. These native transforms must not
// silently change a credited retry, even when ordinary best effort permits
// them; model substitution and maximum resolution remain independent.
function assertFallbackCreditFieldsKept(original: JsonObject, preserved: JsonObject): void {
  if (original.fallback_credit_token === undefined || original.fallback_credit_token === null) return;
  const changed = ['thinking', 'output_config', 'system', 'messages'].filter((key) => (
    Object.hasOwn(original, key) !== Object.hasOwn(preserved, key)
    || (Object.hasOwn(original, key) && canonicalStringify(original[key]) !== canonicalStringify(preserved[key]))
  ));
  if (changed.length > 0) throw new FidelityError(changed.map((key) => ({
    path: `$.${key}`, feature: 'native rewrite changes a fallback-credit matched field', fidelity: 'unsupported' as const,
  })), 'request');
}

export function preservedMaximum(wire: JsonObject, model: string, ceiling?: number): number {
  const thinkingBudget = preservedThinkingBudget(wire);
  return resolveAnthropicMaxOutputTokens({
    model,
    ...(ceiling === undefined ? {} : { ceiling }),
    ...(thinkingBudget === undefined ? {} : { thinkingBudget }),
  });
}

// A model with only a manual thinking budget 400s on adaptive thinking and on
// `output_config.effort`, so the preserved body carries the budget the
// canonical encoder sends instead: the stated effort's tier, or Anthropic's
// default for adaptive thinking that names none, capped under a stated
// maximum. The analysis already refused a request no tier fits.
const isToolResultBlock = (block: unknown): boolean => (block as NativeObject | null)?.type === 'tool_result';

const isBlankTextBlock = (block: unknown): boolean => {
  const candidate = block as NativeObject | null;
  return candidate?.type === 'text' && typeof candidate.text === 'string' && candidate.text.trim() === '';
};

// A model without mid-conversation `system` turns 400s on one, so the
// preserved body places it exactly as the canonical encoder does: a leading
// one joins `system`, a later one becomes text in the adjacent user turn after
// any tool results that turn opens with, and a trailing assistant prefill
// sends it back to `system`. The analysis reports the hoist.
function withHoistedInstructions(wire: JsonObject, messagesWire: AnthropicMessagesWire | undefined): JsonObject {
  const messages = wire.messages;
  if (!Array.isArray(messages) || !messages.some((message) => (message as NativeObject).role === 'system')
    || messagesWireSupport(messagesWire, 'midConversationSystem', '$.input') === 'accepted') return wire;
  const systemBlocks = (content: unknown): unknown[] => typeof content === 'string'
    ? (content === '' ? [] : [{ type: 'text', text: content }])
    : [...(content as unknown[])];
  const userBlocks = (content: unknown): unknown[] => typeof content === 'string' ? [{ type: 'text', text: content }] : [...(content as unknown[])];
  const system = wire.system === undefined || wire.system === null ? [] : systemBlocks(wire.system);
  let systemChanged = false;
  const output: NativeObject[] = [];
  let started = false;
  let pending: unknown[] = [];
  const openUserTurn = (): unknown[] | undefined => {
    const last = output.at(-1);
    if (last?.role !== 'user') return undefined;
    if (!Array.isArray(last.content)) last.content = userBlocks(last.content);
    return last.content as unknown[];
  };
  const appendUser = (blocks: unknown[]): void => {
    if (pending.length > 0 && !blocks.every(isToolResultBlock)) {
      blocks = [...pending, ...blocks];
      pending = [];
    }
    const prior = openUserTurn();
    if (prior !== undefined) prior.push(...blocks);
    else output.push({ role: 'user', content: blocks });
  };
  for (const message of messages as NativeObject[]) {
    if (message.role === 'system') {
      const parts = systemBlocks(message.content);
      if (started) pending.push(...parts.filter((part) => !isBlankTextBlock(part)));
      else {
        system.push(...parts);
        systemChanged = true;
      }
      continue;
    }
    started = true;
    if (message.role === 'assistant') {
      const prior = pending.length > 0 ? openUserTurn() : undefined;
      if (prior !== undefined) {
        prior.push(...pending);
        pending = [];
      }
      output.push(message);
      continue;
    }
    if (pending.length === 0 && output.at(-1)?.role !== 'user') {
      output.push({ ...message });
      continue;
    }
    // The canonical encoder takes a user turn as runs of ordinary blocks
    // between its tool results, so a hoist lands after the leading results.
    let run: unknown[] = [];
    for (const block of userBlocks(message.content)) {
      if (!isToolResultBlock(block)) {
        run.push(block);
        continue;
      }
      if (run.length > 0) appendUser(run);
      run = [];
      appendUser([block]);
    }
    if (run.length > 0) appendUser(run);
  }
  if (pending.length > 0) {
    const last = openUserTurn();
    if (last !== undefined) last.push(...pending);
    else {
      system.push(...pending);
      systemChanged = true;
    }
  }
  const entries = Object.entries(wire).flatMap(([key, value]): [string, unknown][] => {
    if (key === 'messages') return [[key, output]];
    if (key === 'system') return systemChanged ? [[key, system]] : [[key, value]];
    return [[key, value]];
  });
  if (systemChanged && !Object.hasOwn(wire, 'system')) entries.unshift(['system', system]);
  return Object.fromEntries(entries) as JsonObject;
}
