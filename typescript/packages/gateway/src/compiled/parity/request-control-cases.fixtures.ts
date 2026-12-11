// Parity cases: the gateway reference driver
// evaluates these against the installed catalogue and writes each entry to
// conformance/parity/cases as language-neutral JSON.
/* eslint-disable @typescript-eslint/no-explicit-any -- cases are built and edited as plain JSON */
import { nativeFixture, nativeResources } from './upstream.fixtures.js';
import type { NativeData } from './authority.fixtures.js';

/** Controls must survive projection or fail admission before the provider is contacted. */
export function nativeRequestPolicyCases({ cells }: NativeData): any[] {
  const responses = 'openai.responses', messages = 'anthropic.messages';
  const schema = { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'], additionalProperties: false };
  const responseTool = { type: 'function', name: 'add', parameters: schema };
  const messageTool = { name: 'add', input_schema: schema };
  const hello = { role: 'user', content: 'Hello' };

  function entry(client: any, upstream: any, name: any, fields: any, issuePath?: any, policy?: string) {
    const cell = cells.find((row: any) => row.clientDialect === client && row.name === upstream);
    const base = client === responses ? { input: 'Hello' } : { messages: [hello], max_tokens: 128 };
    return {
      name: `${client} on ${upstream}: ${name}`, operation: `native.${nativeResources[client]}.create`,
      cell, input: { model: cell.model, ...base, ...fields },
      accepted: !issuePath, fixtures: issuePath ? [] : [nativeFixture(cell, false)],
      ...(issuePath ? { errorStatus: 422, issuePath } : {}),
      ...(policy ? { nativeHeaders: { 'x-tokedex-fidelity-policy': policy } } : {}),
    };
  }

  return [
    ...['chat', 'messages', 'google'].flatMap((upstream: any) => [
      entry(responses, upstream, 'maximum number of tool calls', { max_tool_calls: 2 }, '$.maxToolCalls'),
      entry(responses, upstream, 'stored prompt', { prompt: { id: 'pmpt_fixture', version: '1' } }, '$.prompt'),
      entry(responses, upstream, 'safety identifier', { safety_identifier: 'fixture' },
        upstream === 'google' ? '$.providerOptions' : '$.providerOptions.openai'),
    ]),
    ...['chat', 'messages'].map((upstream: any) => entry(responses, upstream, 'allowed tool subset', {
      tools: [responseTool], tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'add' }] },
    }, '$.toolChoice')),
    entry(responses, 'chat', 'cache key', { prompt_cache_key: 'fixture' }, undefined, 'strict'),
    entry(responses, 'google', 'cache key without a carrier', { prompt_cache_key: 'fixture' }, '$.promptCache', 'strict'),
    entry(responses, 'chat', 'cache retention', { prompt_cache_retention: '24h' }, '$.promptCache', 'strict'),
    entry(responses, 'chat', 'cache key and retention', {
      prompt_cache_retention: 'in-memory', prompt_cache_key: 'fixture',
    }, '$.promptCache', 'strict'),
    entry(responses, 'google', 'stream obfuscation', { stream_options: { include_obfuscation: false } }, '$.streamOptions.includeObfuscation'),
    entry(responses, 'google', 'serial function calls', { tools: [responseTool], parallel_tool_calls: false }, '$.parallelToolCalls'),
    entry(messages, 'google', 'serial named tool', {
      tools: [messageTool], tool_choice: { type: 'tool', name: 'add', disable_parallel_tool_use: true },
    }, '$.parallelToolCalls'),
    entry(responses, 'messages', 'context edits on the Messages wire', { context_management: [
      { type: 'compaction', compact_threshold: 2000 },
      { type: 'clear_tool_uses_20250919', clearAtLeast: { type: 'input_tokens', value: 256 } },
    ] }),
    entry(messages, 'messages', 'native fast mode', { speed: 'fast' }),
    entry(messages, 'chat', 'tool cache breakpoint', {
      tools: [{ ...messageTool, cache_control: { type: 'ephemeral', ttl: '1h' } }],
    }),
    entry(messages, 'responses', 'errored tool result', {
      messages: [hello,
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_fixture', name: 'add', input: { n: 1 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_fixture', content: 'error', is_error: true }] },
      ],
    }),
  ];
}
