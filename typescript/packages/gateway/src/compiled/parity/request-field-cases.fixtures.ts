// Parity cases: the gateway reference driver
// evaluates these against the installed catalogue and writes each entry to
// conformance/parity/cases as language-neutral JSON.
/* eslint-disable @typescript-eslint/no-explicit-any -- cases are built and edited as plain JSON */
import { nativeFixture, nativeResources } from './upstream.fixtures.js';
import type { NativeData } from './authority.fixtures.js';

/** Admission and upstream field preservation across independently selected client and provider dialects. */
export function nativeRequestFieldCases({ cells }: NativeData): any[] {
  const responses = 'openai.responses', chat = 'openai.chat-completions', messages = 'anthropic.messages';
  const cases: any[] = [
    ...['chat', 'messages', 'google'].flatMap((upstream: any) => [
      [responses, upstream, 'explicit null safety identifier', { safety_identifier: null }, false],
      [responses, upstream, 'explicit null include', { include: null }, true],
    ]),
    // A null top_logprobs asks for no logprobs, so a model that refuses them still serves it.
    ...['chat', 'google'].map((upstream: any) => [responses, upstream, 'null metadata, context management and logprobs',
      { metadata: null, context_management: null, top_logprobs: null }, true]),
    [messages, 'chat', 'cached system text', { system: [
      { type: 'text', text: 'first', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'second' },
    ] }, true],
    [responses, 'chat', 'tool result with image and file attachments', { input: [
      { role: 'user', content: 'Look up these attachments.' }, { type: 'function_call', name: 'lookup', call_id: 'a', arguments: '{}' },
      { type: 'function_call_output', call_id: 'a', output: [{ type: 'input_text', text: 'note' },
        { type: 'input_image', image_url: 'data:image/png;base64,YWJj', detail: 'low' },
        { type: 'input_file', filename: 'fixture.pdf', file_data: 'data:application/pdf;base64,JVBERi0xLjcK' }] },
    ] }, true],
    [responses, 'chat', 'automatic truncation', { truncation: 'auto' }, false, 'strict'],
    [responses, 'chat', 'unapproved metadata omission', { metadata: { tag: 'fixture' } }, false, 'best_effort'],
    [responses, 'chat', 'user with disabled truncation', { user: 'caller', truncation: 'disabled' }, true],
    [responses, 'google', 'user without a carrier', { user: 'caller' }, false, 'strict'],
    [responses, 'google', 'empty tool declarations', { tools: [], tool_choice: 'none' }, true],
    [chat, 'messages', 'seed', { seed: 42 }, false, 'strict'],
    [chat, 'messages', 'token probabilities', { logprobs: true, top_logprobs: 1 }, false],
    [messages, 'responses', 'top-level cache control', { cache_control: { type: 'ephemeral' } }, false, undefined, 400],
    [messages, 'responses', 'eager streaming on a specific tool', {
      tools: [{ name: 'read', input_schema: { type: 'object' } },
        { name: 'write', input_schema: { type: 'object' }, eager_input_streaming: true }],
    }, false, undefined, 422, '$.tools[1].eager_input_streaming'],
    [messages, 'responses', 'empty context edits', { context_management: { edits: [] } }, true],
    [responses, 'messages', 'provider metadata, service tier, verbosity and cache breakpoint', {
      user: 'caller', service_tier: 'default', text: { verbosity: 'low' }, prompt_cache_key: 'stable-prompt',
    }, true],
    [responses, 'messages', 'conflicting user identifiers', { user: 'a', metadata: { user_id: 'b' } }, false],
  ];
  return cases.map(([client, upstream, label, fields, accepted, policy, errorStatus = 422, issuePath]: any) => {
    const cell = cells.find((entry: any) => entry.name === upstream && entry.clientDialect === client);
    const input = client === responses ? { input: 'Hello' }
      : { messages: [{ role: 'user', content: 'Hello' }], ...(client === messages ? { max_tokens: 128 } : {}) };
    return { name: `${client} on ${upstream}: ${label}`, cell, operation: `native.${nativeResources[client]}.create`,
      input: { model: cell.model, ...input, ...fields }, accepted, fixtures: accepted ? [nativeFixture(cell, false)] : [],
      ...(accepted ? {} : { errorStatus }),
      ...(issuePath ? { issuePath } : {}),
      ...(policy ? { nativeHeaders: { 'x-tokedex-fidelity-policy': policy } } : {}) };
  });
}
