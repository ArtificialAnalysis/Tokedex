import { isUnknownStopReason } from './terminal-reason.js';

const EMPTY_CONTENT_STOP_REASONS = new Set(['refusal', 'stop_sequence', 'end_turn', 'max_tokens', 'schema_enforcement_failed']);
const REFUSAL_CATEGORIES = new Set(['cyber', 'cryptanalysis', 'bio', 'frontier_llm', 'reasoning_extraction', 'general_harms']);
const CREDIT_NOT_APPLIED_REASONS = new Set([
  'body_mismatch', 'continuation_excluded', 'continuation_only', 'expired',
  'invalid_target_model', 'not_enabled', 'reprice_unavailable', 'temporarily_unavailable',
  'variant_fields_present', 'wrong_organization', 'wrong_platform', 'wrong_workspace',
]);

// A turn legitimately ends with no content blocks when it was refused, when a
// stop sequence matched the first tokens, or when end_turn arrives with nothing
// emitted (tool_choice none over a tool-only turn). A small output budget can
// also be exhausted before the provider emits a visible content block, and
// output that never matched the caller's schema is left out. Nobody knows what
// a new stop reason leaves out, so it may come with no content either.
export function allowsEmptyAnthropicContent(stopReason: unknown): boolean {
  return typeof stopReason === 'string' && (EMPTY_CONTENT_STOP_REASONS.has(stopReason) || isUnknownStopReason(stopReason));
}

// These are the response block discriminators published by the stable Messages
// API plus the beta MCP/fallback blocks that the canonical buffered path carries
// as opaque provider state. Reviewed text, thinking, and caller-tool blocks are
// validated field-by-field below; unknown discriminators fail closed.
export const OPAQUE_CONTENT_BLOCK_TYPES: ReadonlySet<string> = new Set([
  'server_tool_use',
  'web_search_tool_result',
  'web_fetch_tool_result',
  'code_execution_tool_result',
  'bash_code_execution_tool_result',
  'text_editor_code_execution_tool_result',
  'tool_search_tool_result',
  'container_upload',
  'mcp_tool_use',
  'mcp_tool_result',
  'fallback',
]);

/**
 * A stop reason nobody has named and an answer with no usage are served: the
 * reader reports the first and leaves the second unknown.
 */
export function validateAnthropicMessageResponse(raw: unknown): void {
  const value = record(raw);
  nonEmptyString(value['id']);
  if ((value['type'] !== undefined && value['type'] !== 'message') || value['role'] !== 'assistant') {
    throw new TypeError('Anthropic response has an invalid message identity');
  }
  nonEmptyString(value['model']);

  const content = value['content'];
  const stopReason = value['stop_reason'];
  if (typeof stopReason !== 'string' || stopReason === '') {
    throw new TypeError('Anthropic buffered response stop reason is missing');
  }
  if (!Array.isArray(content) || (content.length === 0 && !allowsEmptyAnthropicContent(stopReason))) {
    throw new TypeError('Anthropic response content must be a non-empty array except for a terminal turn with no output');
  }
  for (const block of content) validateContentBlock(block);

  const stopSequence = value['stop_sequence'];
  if (stopReason === 'stop_sequence') {
    nonEmptyString(stopSequence);
  } else if (stopSequence !== null && stopSequence !== undefined) {
    throw new TypeError('Anthropic response stop sequence is inconsistent with stop reason');
  }
  validateRefusalStopDetails(value['stop_details'], stopReason);
  // Only the forward implication holds: a tool_use stop needs a tool block, but
  // a truncated turn keeps its partial tool block under max_tokens.
  const hasToolUse = content.some((block) => record(block)['type'] === 'tool_use');
  if (stopReason === 'tool_use' && !hasToolUse) {
    throw new TypeError('Anthropic response tool_use blocks and stop reason are inconsistent');
  }

  if (hasAnthropicUsage(value['usage'])) validateUsage(record(value['usage']));
}

/** Absent, null and empty all say that nothing was reported. Anything else is a report, and must be a whole one. */
export function hasAnthropicUsage(usage: unknown): boolean {
  if (typeof usage === 'object' && usage !== null && !Array.isArray(usage)) return Object.keys(usage).length > 0;
  return usage !== undefined && usage !== null;
}

export function validateRefusalStopDetails(details: unknown, stopReason: unknown): void {
  if (details === undefined || details === null) return;
  // The details of a reason nobody has named are its own. They are kept as sent.
  if (isUnknownStopReason(stopReason)) {
    record(details, 'Anthropic stop_details');
    return;
  }
  if (stopReason !== 'refusal') throw new TypeError('Anthropic response stop details require a refusal');
  const value = record(details, 'Anthropic stop_details');
  if (value['type'] !== 'refusal') throw new TypeError('Anthropic refusal stop details have an invalid type');
  supportedFields(value, ['type', 'category', 'explanation', 'fallback_credit_token', 'fallback_has_prefill_claim', 'recommended_model'], 'Anthropic stop_details');
  if (value['category'] !== undefined) validateRefusalCategory(value['category'], 'Anthropic stop_details.category');
  for (const key of ['explanation', 'fallback_credit_token', 'recommended_model'] as const) {
    if (value[key] !== undefined && value[key] !== null && typeof value[key] !== 'string') {
      throw new TypeError(`Anthropic refusal stop details ${key} must be a string or null`);
    }
  }
  const prefill = value['fallback_has_prefill_claim'];
  if (prefill !== undefined && prefill !== null && typeof prefill !== 'boolean') {
    throw new TypeError('Anthropic stop_details.fallback_has_prefill_claim must be a boolean or null');
  }
  if (typeof prefill === 'boolean' && typeof value['fallback_credit_token'] !== 'string') {
    throw new TypeError('Anthropic stop_details.fallback_has_prefill_claim requires fallback_credit_token');
  }
}

// The upstream response trigger is required and typed. Assistant-replay request
// parameters deliberately have a different, optional opaque trigger contract.
export function validateAnthropicFallbackBlock(value: Record<string, unknown>): void {
  supportedFields(value, ['type', 'from', 'to', 'trigger'], 'Anthropic fallback');
  for (const key of ['from', 'to']) {
    const path = `Anthropic fallback.${key}`;
    const info = record(value[key], path);
    supportedFields(info, ['model'], path);
    nonEmptyString(info['model'], `${path}.model`);
  }
  const trigger = record(value['trigger'], 'Anthropic fallback.trigger');
  supportedFields(trigger, ['type', 'category'], 'Anthropic fallback.trigger');
  if (trigger['type'] !== 'refusal') throw new TypeError('Anthropic fallback.trigger.type is unsupported');
  validateRefusalCategory(trigger['category'], 'Anthropic fallback.trigger.category');
}

// Shared by buffered usage, message_start and terminal message_delta. Iteration
// counts describe independent attempts; they need not match top-level totals.
export function validateAnthropicFallbackUsage(value: Record<string, unknown>): void {
  const iterations = value['iterations'];
  if (iterations !== undefined && iterations !== null) {
    if (!Array.isArray(iterations)) throw new TypeError('Anthropic usage.iterations must be an array or null');
    for (const [index, raw] of iterations.entries()) {
      const path = `Anthropic usage.iterations[${index}]`;
      const iteration = record(raw, path);
      const type = iteration['type'];
      if (type !== 'message' && type !== 'compaction' && type !== 'advisor_message' && type !== 'fallback_message') {
        throw new TypeError(`${path}.type is unsupported`);
      }
      supportedFields(iteration, [
        'type', 'input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'cache_creation',
        ...(type === 'compaction' ? [] : ['model']),
      ], path);
      if (type !== 'compaction' && !(type === 'message' && iteration['model'] === null)) {
        nonEmptyString(iteration['model'], `${path}.model`);
      }
      for (const key of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
        requiredCount(iteration[key], `${path}.${key}`);
      }
      const cacheCreation = iteration['cache_creation'];
      if (cacheCreation !== undefined && cacheCreation !== null) {
        const cachePath = `${path}.cache_creation`;
        const cache = record(cacheCreation, cachePath);
        supportedFields(cache, ['ephemeral_1h_input_tokens', 'ephemeral_5m_input_tokens'], cachePath);
        requiredCount(cache['ephemeral_1h_input_tokens'], `${cachePath}.ephemeral_1h_input_tokens`);
        requiredCount(cache['ephemeral_5m_input_tokens'], `${cachePath}.ephemeral_5m_input_tokens`);
      }
    }
  }
  const credit = value['fallback_credit'];
  if (credit === undefined || credit === null) return;
  const usage = record(credit, 'Anthropic usage.fallback_credit');
  supportedFields(usage, ['status'], 'Anthropic usage.fallback_credit');
  const path = 'Anthropic usage.fallback_credit.status';
  const status = record(usage['status'], path);
  if (status['type'] === 'redeemed') {
    supportedFields(status, ['type'], path);
    return;
  }
  if (status['type'] !== 'not_applied') throw new TypeError(`${path}.type is unsupported`);
  supportedFields(status, ['type', 'reason', 'remove_to_redeem'], path);
  if (typeof status['reason'] !== 'string' || !CREDIT_NOT_APPLIED_REASONS.has(status['reason'])) {
    throw new TypeError(`${path}.reason is unsupported`);
  }
  const removals = status['remove_to_redeem'];
  if (status['reason'] === 'variant_fields_present') {
    if (!Array.isArray(removals) || removals.length === 0) {
      throw new TypeError(`${path}.remove_to_redeem must be a non-empty array for variant_fields_present`);
    }
    removals.forEach((field, index) => requiredString(field, `${path}.remove_to_redeem[${index}]`));
  } else if (Object.prototype.hasOwnProperty.call(status, 'remove_to_redeem')) {
    throw new TypeError(`${path}.remove_to_redeem requires variant_fields_present`);
  }
}

function validateRefusalCategory(value: unknown, path: string): void {
  if (value !== null && (typeof value !== 'string' || !REFUSAL_CATEGORIES.has(value))) {
    throw new TypeError(`${path} is unsupported`);
  }
}

function supportedFields(value: Record<string, unknown>, allowed: ReadonlyArray<string>, path: string): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new TypeError(`${path} contains an unsupported field`);
  }
}

function validateContentBlock(raw: unknown): void {
  const value = record(raw);
  const type = nonEmptyString(value['type']);
  if (type === 'text') {
    validateExclusiveBlockPayload(value, ['text', 'citations']);
    requiredString(value['text']);
    const citations = value['citations'];
    if (citations !== undefined && citations !== null && !Array.isArray(citations)) {
      throw new TypeError('Anthropic text citations are malformed');
    }
    if (Array.isArray(citations)) citations.forEach((citation) => record(citation));
    return;
  }
  if (type === 'thinking') {
    validateExclusiveBlockPayload(value, ['thinking', 'signature']);
    requiredString(value['thinking']);
    // Hosts serving open models on this wire return thinking unsigned (no
    // signature, or an empty one): it decodes as reasoning with no replay state.
    if (value['signature'] !== undefined && value['signature'] !== null) requiredString(value['signature']);
    return;
  }
  if (type === 'redacted_thinking') {
    validateExclusiveBlockPayload(value, ['data']);
    nonEmptyString(value['data']);
    return;
  }
  if (type === 'tool_use') {
    validateExclusiveBlockPayload(value, ['id', 'name', 'input']);
    nonEmptyString(value['id']);
    nonEmptyString(value['name']);
    record(value['input']);
    return;
  }
  if (type === 'fallback') {
    validateAnthropicFallbackBlock(value);
    return;
  }
  if (!OPAQUE_CONTENT_BLOCK_TYPES.has(type)) {
    throw new TypeError('Anthropic response content block type is unsupported');
  }
}

const BLOCK_PAYLOAD_KEYS = ['text', 'citations', 'thinking', 'signature', 'data', 'id', 'name', 'input'] as const;

function validateExclusiveBlockPayload(
  value: Record<string, unknown>,
  allowed: ReadonlyArray<(typeof BLOCK_PAYLOAD_KEYS)[number]>,
): void {
  for (const key of BLOCK_PAYLOAD_KEYS) {
    if (!allowed.includes(key) && Object.prototype.hasOwnProperty.call(value, key)) {
      throw new TypeError('Anthropic response content block mixes incompatible payload fields');
    }
  }
}

function validateUsage(value: Record<string, unknown>): void {
  requiredCount(value['input_tokens']);
  requiredCount(value['output_tokens']);
  for (const key of ['cache_creation_input_tokens', 'cache_read_input_tokens']) {
    if (key in value && value[key] !== null) requiredCount(value[key]);
  }
  validateOutputTokenDetails(value['output_tokens_details'], value['output_tokens'] as number);
  validateAnthropicFallbackUsage(value);
}

function validateOutputTokenDetails(value: unknown, outputTokens: number): void {
  if (value === undefined || value === null) return;
  const details = record(value);
  requiredCount(details['thinking_tokens']);
  if ((details['thinking_tokens'] as number) > outputTokens) {
    throw new TypeError('Anthropic reasoning token count exceeds output tokens');
  }
}

function record(value: unknown, path = 'Anthropic response value'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, path = 'Anthropic response field'): string {
  if (typeof value !== 'string') throw new TypeError(`${path} must be a string`);
  return value;
}

function nonEmptyString(value: unknown, path = 'Anthropic response field'): string {
  const text = requiredString(value, path);
  if (text.length === 0) throw new TypeError(`${path} must be non-empty`);
  return text;
}

function requiredCount(value: unknown, path = 'Anthropic response usage count'): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`${path} must be a non-negative integer`);
  }
}
