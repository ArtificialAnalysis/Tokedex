import assert from 'node:assert/strict';

/** Every native tool call ID, from either a buffered response or protocol stream, in order. */
export function nativeCallIds(operation, result) {
  let ids = [];
  if (operation.includes('responses')) {
    const items = operation.endsWith('.stream')
      ? result.flatMap((event) => event.item ? [event.item] : event.response?.output ?? [])
      : result.output ?? [];
    ids = items.filter((item) => item.type === 'function_call' || item.type === 'custom_tool_call').map((item) => item.call_id);
  } else if (operation.includes('chat.completions')) ids = operation.endsWith('.stream')
    ? result.flatMap((event) => event.choices ?? []).flatMap((choice) => choice.delta?.tool_calls ?? []).map((call) => call.id)
    : (result.choices?.[0]?.message?.tool_calls ?? []).map((call) => call.id);
  else if (operation.includes('messages')) ids = operation.endsWith('.stream')
    ? result.filter((event) => event.type === 'content_block_start' && event.content_block?.type === 'tool_use').map((event) => event.content_block.id)
    : (result.content ?? []).filter((block) => block.type === 'tool_use').map((block) => block.id);
  return [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))];
}

/** The first native tool call ID, from either a buffered response or protocol stream. */
export function nativeCallId(operation, result) {
  return nativeCallIds(operation, result)[0];
}

/**
 * Resolve only the explicit fixture ID markers: `$nativeCallId`, and
 * `$nativeCallId:N` for the previous step's N-th call (from 0); all authored
 * history remains caller-owned. `ids` is the previous step's IDs, or its first.
 */
export function substituteNativeCallId(value, ids) {
  const list = Array.isArray(ids) ? ids : ids === undefined ? [] : [ids];
  if (value === '$nativeCallId') { assert.equal(typeof list[0], 'string', 'native call ID marker needs a preceding tool call'); return list[0]; }
  const indexed = typeof value === 'string' ? /^\$nativeCallId:(\d+)$/u.exec(value) : null;
  if (indexed !== null) { assert.equal(typeof list[Number(indexed[1])], 'string', `${value} needs that many preceding tool calls`); return list[Number(indexed[1])]; }
  if (Array.isArray(value)) return value.map((entry) => substituteNativeCallId(entry, list));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, substituteNativeCallId(entry, list)]));
  return value;
}
