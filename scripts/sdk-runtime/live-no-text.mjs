// What a provider's reply looked like, for warnings and failure reports.
// The warning goes into logs and the live report. Only emit known labels and
// counts, never provider-supplied names, free text, tool data or opaque state.
import { openAiCompatibleHost } from '@tokedex/openai-compatible';

const finishes = new Set([
  'stop', 'length', 'tool_calls', 'function_call', 'content_filter', 'error',
  'completed', 'incomplete', 'max_output_tokens',
  'end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal', 'model_context_window_exceeded',
  'schema_enforcement_failed',
  'STOP', 'MAX_TOKENS', 'SAFETY', 'RECITATION', 'LANGUAGE', 'OTHER', 'BLOCKLIST', 'PROHIBITED_CONTENT',
  'SPII', 'MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL', 'IMAGE_SAFETY', 'NO_IMAGE',
]);
const finish = (value) => value == null ? '?' : finishes.has(value) ? value : 'other';
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : '?';
const items = (value) => Array.isArray(value) ? value : [];

// Report the provider's actual fields, without inferring missing totals or
// folding separately reported reasoning tokens into the output count.
function tokens(input, output, total, reasoning) {
  const extra = reasoning == null ? '' : ` reasoning=${count(reasoning)}`;
  return `tokens(input=${count(input)} output=${count(output)} total=${count(total)}${extra})`;
}

function chat(frames, streamed) {
  const contentTypes = new Set(), extras = new Set();
  let reason, input, output, total, reasoning;
  for (const frame of frames) {
    // Usage can accompany the finish or arrive separately with no choices.
    const usage = frame?.usage;
    input = usage?.prompt_tokens ?? input;
    output = usage?.completion_tokens ?? output;
    total = usage?.total_tokens ?? total;
    reasoning = usage?.completion_tokens_details?.reasoning_tokens ?? reasoning;
    for (const choice of frame?.choices ?? []) {
      reason ??= choice.finish_reason;
      const message = streamed ? choice.delta : choice.message;
      const content = message?.content;
      if (content === null) contentTypes.add('null');
      if (typeof content === 'string') contentTypes.add('string');
      if (Array.isArray(content)) {
        contentTypes.add('array');
        for (const part of content) contentTypes.add(part.type === 'thinking' ? 'thinking' : 'text');
      }
      for (const key of ['reasoning_content', 'reasoning', 'tool_calls', 'function_call', 'refusal', 'audio']) {
        if (message?.[key] != null) extras.add(key);
      }
    }
  }
  if (!contentTypes.size) contentTypes.add('missing');
  return {
    reason: finish(reason),
    counts: tokens(input, output, total, reasoning),
    shape: `${streamed ? 'delta' : 'message'}.content:${[...contentTypes, ...extras].join('+')}`,
  };
}

function responses(frames, streamed) {
  const terminal = frames.find((frame) => ['response.completed', 'response.incomplete'].includes(frame?.type));
  const response = streamed ? terminal?.response : frames[0];
  const status = response?.status ?? terminal?.type.slice('response.'.length);
  const detail = response?.incomplete_details?.reason;
  const usage = response?.usage;
  const shape = new Set();
  for (const item of items(response?.output)) {
    shape.add(['message', 'reasoning', 'function_call'].includes(item?.type) ? item.type : 'other');
    if (item?.type === 'message') {
      for (const part of items(item.content)) shape.add(['output_text', 'refusal'].includes(part?.type) ? part.type : 'other');
    }
  }
  return {
    reason: status === 'incomplete' && detail != null ? `incomplete/${finish(detail)}` : finish(status),
    counts: tokens(usage?.input_tokens, usage?.output_tokens, usage?.total_tokens, usage?.output_tokens_details?.reasoning_tokens),
    shape: `output:${[...shape].join('+') || 'empty'}`,
  };
}

function messages(frames, streamed) {
  const message = streamed ? frames.find((frame) => frame?.type === 'message_start')?.message : frames[0];
  const delta = frames.findLast((frame) => frame?.type === 'message_delta');
  // Initial streamed output is provisional. Only report a final subtotal.
  const output = streamed ? delta?.usage : message?.usage;
  const blocks = streamed ? frames.filter((frame) => frame?.type === 'content_block_start').map((frame) => frame.content_block) : items(message?.content);
  const types = new Set(blocks.map((block) => ['text', 'thinking', 'redacted_thinking', 'tool_use'].includes(block?.type) ? block.type : 'other'));
  return {
    reason: finish(delta?.delta?.stop_reason ?? message?.stop_reason),
    counts: tokens(delta?.usage?.input_tokens ?? message?.usage?.input_tokens, output?.output_tokens, undefined, output?.output_tokens_details?.thinking_tokens),
    shape: `content:${[...types].join('+') || 'empty'}`,
  };
}

const googlePart = (part) => part?.thought ? 'thought' : typeof part?.text === 'string' ? 'text'
  : part?.functionCall != null ? 'functionCall' : part?.inlineData != null ? 'inlineData' : 'other';

function google(frames) {
  const candidate = frames.findLast((frame) => frame?.candidates?.[0]?.finishReason != null)?.candidates[0];
  const usage = frames.findLast((frame) => frame?.usageMetadata != null)?.usageMetadata;
  const shape = new Set();
  for (const frame of frames) {
    for (const part of items(frame?.candidates?.[0]?.content?.parts)) {
      shape.add(googlePart(part));
    }
  }
  return {
    reason: finish(candidate?.finishReason),
    counts: tokens(usage?.promptTokenCount, usage?.candidatesTokenCount, usage?.totalTokenCount, usage?.thoughtsTokenCount),
    shape: `parts:${[...shape].join('+') || 'empty'}`,
  };
}

const readers = {
  'openai.chat-completions': chat,
  'openai.responses': responses,
  'anthropic.messages': messages,
  'google.generate-content': google,
};

/** Whether a complete upstream reply stopped at its output limit or its context window, not where the model ended it. */
export function cutOffAtLimit(dialect, reply, providerId) {
  const streamed = Array.isArray(reply);
  if (dialect === 'openai.chat-completions') {
    const frames = streamed ? reply : [reply];
    const reason = frames.find((frame) => frame?.choices?.[0]?.finish_reason != null)?.choices[0].finish_reason;
    return reason === 'length' || openAiCompatibleHost(providerId)?.nativeFinishReasons?.[reason] === 'length';
  }
  return ['max_tokens', 'model_context_window_exceeded', 'incomplete/max_output_tokens', 'MAX_TOKENS']
    .includes(readers[dialect](streamed ? reply : [reply], streamed).reason);
}

const MESSAGE_BLOCKS = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use', 'server_tool_use', 'web_search_tool_result']);
const OUTPUT_ITEMS = new Set(['message', 'reasoning', 'function_call', 'custom_tool_call', 'web_search_call']);
const CHAT_FIELDS = new Set(['reasoning_content', 'reasoning', 'content', 'tool_calls', 'function_call', 'refusal', 'audio']);
const MAX_BLOCKS = 30;

/** The block types of an upstream reply in the order sent, as known labels only. Consecutive fragments of one streamed type count once. */
export function blockTypes(dialect, frames, streamed) {
  const types = [];
  const add = (type, known, fragment = false) => {
    const label = known.has(type) ? type : 'other';
    if (!fragment || types.at(-1) !== label) types.push(label);
  };
  for (const frame of frames) {
    if (dialect === 'anthropic.messages') {
      const blocks = !streamed ? items(frame?.content) : frame?.type === 'content_block_start' ? [frame.content_block] : [];
      for (const block of blocks) add(block?.type, MESSAGE_BLOCKS);
    } else if (dialect === 'openai.responses') {
      const output = !streamed ? items(frame?.output) : frame?.type === 'response.output_item.added' ? [frame.item] : [];
      for (const item of output) add(item?.type, OUTPUT_ITEMS);
    } else if (dialect === 'openai.chat-completions') {
      for (const [field, value] of Object.entries((streamed ? frame?.choices?.[0]?.delta : frame?.choices?.[0]?.message) ?? {})) {
        if (field === 'role' || value == null || value.length === 0) continue;
        if (field === 'content' && Array.isArray(value)) for (const part of value) add(part?.type, MESSAGE_BLOCKS, streamed);
        else if (CHAT_FIELDS.has(field)) add(field, CHAT_FIELDS, streamed);
      }
    } else if (dialect === 'google.generate-content') {
      for (const part of items(frame?.candidates?.[0]?.content?.parts)) {
        const label = googlePart(part);
        add(label, new Set([label]), streamed && label !== 'functionCall');
      }
    }
  }
  return types.length > MAX_BLOCKS ? [...types.slice(0, MAX_BLOCKS), `${types.length - MAX_BLOCKS} more`] : types;
}

/** Safe details of a complete upstream reply after checking the dispatch and caller's result. */
export function replySummary(dialect, reply, limit, text) {
  const streamed = Array.isArray(reply);
  const { reason, counts, shape } = readers[dialect](streamed ? reply : [reply], streamed);
  const visible = text.trim() ? 'present' : text.length === 0 ? 'empty' : `whitespace(${text.length})`;
  return `(finish=${reason} limit=${count(limit)} ${counts} text=${visible} shape=${shape})`;
}
