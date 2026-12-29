// Parity cases: the gateway reference driver
// evaluates these against the installed catalogue and writes each entry to
// conformance/parity/cases as language-neutral JSON.
import { nativeFixture, nativeResources } from './upstream.fixtures.js';
import type { NativeData } from './authority.fixtures.js';

/** Admission and upstream field preservation across independently selected client and provider dialects. */
export function nativeRequestFieldCases({ cells }: NativeData): any[] {
  const responses = 'openai.responses', chat = 'openai.chat-completions', messages = 'anthropic.messages';
  const cases: any[] = [
    ...['chat', 'messages', 'google'].flatMap((upstream: any) => [
      [responses, upstream, 'explicit null safety identifier', { safety_identifier: null }, true],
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
    ...['strict', 'best_effort'].map((policy) => [chat, 'messages', `token probabilities turned off under ${policy}`, { logprobs: false }, true, policy]),
    [messages, 'responses', 'top-level cache control', { cache_control: { type: 'ephemeral' } }, false, undefined, 400],
    [messages, 'responses', 'eager streaming on a specific tool', {
      tools: [{ name: 'read', input_schema: { type: 'object' } },
        { name: 'write', input_schema: { type: 'object' }, eager_input_streaming: true }],
    }, false, undefined, 422, '$.tools[1].eager_input_streaming'],
    ...(['best_effort', 'strict'] as const).map((policy) => [messages, 'responses', `deferred tool loading under ${policy}`, {
      tools: [{ name: 'read', input_schema: { type: 'object' } },
        { name: 'search', input_schema: { type: 'object' }, defer_loading: true }],
    }, policy === 'best_effort', policy, 422, policy === 'strict' ? '$.tools[1].defer_loading' : undefined]),
    [messages, 'responses', 'empty context edits', { context_management: { edits: [] } }, true],
    // A client that switched from Gemini echoes its signed call: dropping the
    // signature requires a reviewed best-effort approximation.
    ...(['strict', 'best_effort'] as const).map((policy) => [responses, 'messages', `Gemini-signed tool call under ${policy}`, {
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }],
      input: [{ role: 'user', content: 'Look it up.' },
        { type: 'function_call', call_id: 'call_gemini', name: 'lookup', arguments: '{}', extra_content: { google: { thought_signature: 'U0lHLUZJWFRVUkU=' } } },
        { type: 'function_call_output', call_id: 'call_gemini', output: 'found' }],
    }, policy === 'best_effort', policy]),
    // A raw Responses client keeps the signature in extra_content, and OpenAI
    // reads none but its own.
    ...(['strict', 'best_effort'] as const).map((policy) => [responses, 'responses', `Gemini-signed tool call under ${policy}`, {
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }],
      input: [{ role: 'user', content: 'Look it up.' },
        { type: 'function_call', call_id: 'call_gemini', name: 'lookup', arguments: '{}', extra_content: { google: { thought_signature: 'U0lHLUZJWFRVUkU=' } } },
        { type: 'function_call_output', call_id: 'call_gemini', output: 'found' }],
    }, policy === 'best_effort', policy]),
    ...(['strict', 'best_effort'] as const).map((policy) => [responses, 'responses', `Claude-signed reasoning under ${policy}`, {
      input: [{ role: 'user', content: 'Hello' },
        { type: 'reasoning', id: 'rs_claude', summary: [{ type: 'summary_text', text: 'a thought' }], encrypted_content: 'tokedex.anthropic-thinking.v1:U0lHLUZJWFRVUkU=' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hi.' }] },
        { role: 'user', content: 'Go on.' }],
    }, policy === 'best_effort', policy]),
    // A client that switched from Claude echoes its signed thinking: dropping
    // it is forbidden in strict mode.
    ...(['strict', 'best_effort'] as const).map((policy) => [messages, 'chat', `Claude-signed thinking under ${policy}`, {
      messages: [{ role: 'user', content: 'Hello' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'a thought', signature: 'U0lHLUZJWFRVUkU=' }, { type: 'text', text: 'Hi.' }] },
        { role: 'user', content: 'Go on.' }],
    }, policy === 'best_effort', policy]),
    // A client that switched from Claude echoes the item ids the router minted
    // for it: OpenAI refuses ids it did not issue, so only its own reach it.
    [responses, 'responses', 'item ids the router minted for another provider', {
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }],
      input: [{ role: 'user', content: 'Look it up.' },
        { type: 'message', role: 'assistant', id: 'msg_0123456789abcdef0123456789abcdef', content: [{ type: 'output_text', text: 'Looking.' }] },
        { type: 'function_call', id: 'call_0123456789abcdef0123456789abcdef', call_id: 'call_0123456789abcdef0123456789abcdef', name: 'lookup', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_0123456789abcdef0123456789abcdef', output: 'found' },
        { type: 'function_call', id: 'fc_fixture', call_id: 'call_openai', name: 'lookup', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_openai', output: 'found' }],
    }, true],
    // A client that switched from Gemini echoes its public tool handle to a
    // Group that holds no custody, which reads it as a plain call id.
    [messages, 'messages', "tool result for another Group's custody handle", {
      tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: 'Look it up.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tokedex_public_tool_00000000-0000-4000-8000-000000000000_0', name: 'lookup', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tokedex_public_tool_00000000-0000-4000-8000-000000000000_0', content: 'found' }] }],
    }, true],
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
