import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Independent fixed wire oracle for a three-call namespaced custom-tool transport proof.
// This does not qualify a three-turn client session or a compatibility matrix.
export const NAMESPACED_CUSTOM_TOOL_BEHAVIORS = ['behavior.responses.history.v1', 'behavior.openai.responses.streaming.v1', 'behavior.openai.responses.custom-roundtrip.v1', 'behavior.openai.responses.function-roundtrip.v1', 'behavior.openai.responses.namespaced-custom-roundtrip.v1'];
export const EXPLICIT_CACHE_BEHAVIOR = 'behavior.openai.responses.explicit-cache-breakpoints.v1';
export const ALL_TURNS_REASONING_BEHAVIOR = 'behavior.openai.responses.reasoning-context.v1';
export const ALL_TURNS_REASONING_PARAMETERS = [
  { behaviorContractId: 'behavior.openai.responses.reasoning.v1', parameterId: 'reasoning.effort', value: 'medium' },
  { behaviorContractId: ALL_TURNS_REASONING_BEHAVIOR, parameterId: 'reasoning.context', value: 'all_turns' },
] as const;
export const EXPLICIT_CACHE_PARAMETERS = [
  { behaviorContractId: EXPLICIT_CACHE_BEHAVIOR, parameterId: 'prompt-cache.mode', value: 'explicit' },
  { behaviorContractId: EXPLICIT_CACHE_BEHAVIOR, parameterId: 'prompt-cache.ttl', value: '30m' },
  { behaviorContractId: EXPLICIT_CACHE_BEHAVIOR, parameterId: 'prompt-cache.breakpoint-placement', value: 'message.input_text' },
  { behaviorContractId: EXPLICIT_CACHE_BEHAVIOR, parameterId: 'prompt-cache.breakpoint-count', value: 1 },
] as const;
export const NATIVE_RESPONSES_DEFAULT_GATEWAY_CELL = {
  id: 'openai-responses-default-streamed', groupId: 'openai-gpt-5-6-sol-responses',
  deploymentId: 'openai-responses--gpt-5.6-sol--default', model: 'gpt-5.6-sol', publicModelId: 'openai/gpt-5.6-sol',
  providerDialectId: 'openai.responses', stream: true,
} as const;
export const NATIVE_RESPONSES_DEFAULT_BEHAVIORS = [
  ...NAMESPACED_CUSTOM_TOOL_BEHAVIORS, 'behavior.openai.responses.reasoning.v1',
  'behavior.openai.responses.reasoning-summary.v1', ALL_TURNS_REASONING_BEHAVIOR,
];
export const NATIVE_RESPONSES_DEFAULT_PARAMETERS = [
  ...ALL_TURNS_REASONING_PARAMETERS,
  { behaviorContractId: 'behavior.openai.responses.reasoning-summary.v1', parameterId: 'reasoning.summary', value: 'auto' },
] as const;
export function createNamespacedCustomToolGatewayFixture(cell: { readonly model: string; readonly publicModelId: string }, explicitCache = false, codexDefaults = false, promptCacheScope?: string) {
  const controls = {
    ...(explicitCache ? { prompt_cache_options: { mode: 'explicit', ttl: '30m' } } : {}),
    ...(explicitCache || codexDefaults ? { reasoning: { effort: 'medium', context: 'all_turns', ...(codexDefaults ? { summary: 'auto' } : {}) } } : {}),
    ...(codexDefaults ? { text: { verbosity: 'medium' }, prompt_cache_key: 'fixture-cache', parallel_tool_calls: false } : {}),
  };
  const tool = { type: 'custom', name: 'fixture_custom', format: { type: 'grammar', syntax: 'lark', definition: 'start: "hello"' } };
  const choice = 'auto';
  const declaration = { type: 'additional_tools', id: 'at_tools_fixture', role: 'developer', tools: [{ type: 'namespace', name: 'fixture_namespace', description: 'Synthetic namespace', tools: [tool, { type: 'function', name: 'fixture_wait', description: 'Synthetic function', strict: false, parameters: { type: 'object', properties: {}, additionalProperties: false } }] }] };
  const message = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Use the fixture tool.', ...(explicitCache ? { prompt_cache_breakpoint: { mode: 'explicit' } } : {}) }] };
  const result = { type: 'custom_tool_call_output', id: 'result_fixture', call_id: 'call_fixture', output: [{ type: 'input_text', text: 'first' }, { type: 'input_text', text: 'second' }, { type: 'input_text', text: 'third' }] };
  const call = { type: 'custom_tool_call', id: 'ct_fixture', call_id: 'call_fixture', name: tool.name, namespace: 'fixture_namespace', input: 'hello', status: 'completed' };
  const functionCall = { type: 'function_call', id: 'fc_fixture', call_id: 'function_fixture', name: 'fixture_wait', namespace: 'fixture_namespace', arguments: '{}' };
  const providerFunctionCall = { ...functionCall, status: 'completed' };
  const functionResult = { type: 'function_call_output', call_id: functionCall.call_id, output: 'function result' };
  const parseEvents = (wire: string): Record<string, unknown>[] => wire.split('\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]').map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
  let nativeCalls = 0;
  let publicCalls = 0;
  let publicCall: Record<string, unknown> | undefined;
  let publicFunctionCall: Record<string, unknown> | undefined;
  let callerScope = promptCacheScope;
  const session = {
    nextRequest: (previous: string | undefined, publicKey: string) => {
      if (codexDefaults && callerScope === undefined) {
        // Store-mode gateways authenticate the minted inference key, not the master key.
        const keyId = /^tokedex_ik_([0-9A-HJKMNP-TV-Z]{26})_/u.exec(publicKey)?.[1];
        assert.ok(keyId, 'cache fixture requires an inference key or an explicit authenticated caller scope');
        callerScope = `virtual:${keyId}`;
      }
      const input = previous === undefined ? [declaration, message] : publicCalls === 1 ? [declaration, message, publicCall, result] : [declaration, message, publicCall, result, publicFunctionCall, functionResult];
      return { path: '/v1/responses', headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: cell.publicModelId, input, tool_choice: choice, stream: true, store: false, ...controls }) };
    },
    assertResponse: (wire: string): "passed" | "continue" => {
      publicCalls += 1;
      const events = parseEvents(wire);
      assert.equal(events.some((event) => event.type === 'error' || event.type === 'response.failed'), false);
      const terminal = events.find((event) => event.type === 'response.completed');
      assert.ok(terminal, 'custom-tool stream omitted terminal response');
      const response = terminal.response as { id: string; status: string; output: Record<string, unknown>[] };
      assert.ok(response.id);
      assert.equal(response.status, 'completed');
      if (publicCalls === 1) {
        assert.deepEqual(events.filter((event) => event.type === 'response.custom_tool_call_input.delta').map((event) => event.delta), ['hel', 'lo']);
        assert.equal(events.find((event) => event.type === 'response.custom_tool_call_input.done')?.input, 'hello');
        publicCall = response.output.find((item) => item.type === 'custom_tool_call');
        assert.ok(publicCall);
        assert.deepEqual(response.output, [call]);
      } else if (publicCalls === 2) {
        publicFunctionCall = response.output.find((item) => item.type === 'function_call');
        assert.deepEqual(response.output, [providerFunctionCall]);
      } else {
        assert.deepEqual(response.output, [{ type: 'message', id: 'msg_done', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] }]);
      }
      return publicCalls === 3 ? 'passed' : 'continue';
    },
  };
  const rawFetch: typeof fetch = async (input, init) => {
      nativeCalls += 1;
      const request = input instanceof Request ? input : new Request(input, init);
      const body = await request.json() as Record<string, unknown>;
      assert.equal(body.model, cell.model);
      assert.equal(body.tools, undefined);
      assert.deepEqual(body.prompt_cache_options, explicitCache ? { mode: 'explicit', ttl: '30m' } : undefined);
      assert.deepEqual(body.reasoning, controls.reasoning);
      assert.deepEqual(body.text, controls.text);
      let expectedCacheKey: string | undefined;
      if (controls.prompt_cache_key !== undefined) {
        assert.ok(callerScope, 'cache fixture has no authenticated caller scope');
        const hash = createHash('sha256');
        for (const part of ['prompt-cache-affinity.v1', 'openai', cell.model, callerScope, controls.prompt_cache_key]) {
          const bytes = Buffer.alloc(4 + 2 * part.length);
          bytes.writeUInt32BE(part.length);
          for (let index = 0; index < part.length; index++) bytes.writeUInt16BE(part.charCodeAt(index), 4 + 2 * index);
          hash.update(bytes);
        }
        expectedCacheKey = hash.digest('hex');
      }
      assert.equal(body.prompt_cache_key, expectedCacheKey);
      assert.equal(body.parallel_tool_calls, controls.parallel_tool_calls);
      assert.deepEqual(body.tool_choice, choice);
      if (nativeCalls === 1) assert.deepEqual(body.input, [declaration, message]);
      if (nativeCalls === 2) {
        const history = body.input as Record<string, unknown>[];
        assert.deepEqual(history, [declaration, message, call, result]);
      }
      if (nativeCalls === 3) assert.deepEqual(body.input, [declaration, message, call, result, functionCall, functionResult]);
      const response = { id: `resp_fixture_${nativeCalls}`, object: 'response', model: cell.model, created_at: 1, status: 'completed', output: nativeCalls === 1 ? [call] : nativeCalls === 2 ? [providerFunctionCall] : [{ type: 'message', id: 'msg_done', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] }], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } };
      const events = [
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        ...(nativeCalls === 1 ? [
          { type: 'response.output_item.added', output_index: 0, item: { ...call, input: '', status: 'in_progress' } },
          { type: 'response.custom_tool_call_input.delta', item_id: call.id, output_index: 0, delta: 'hel' },
          { type: 'response.custom_tool_call_input.delta', item_id: call.id, output_index: 0, delta: 'lo' },
          { type: 'response.custom_tool_call_input.done', item_id: call.id, output_index: 0, input: call.input },
          { type: 'response.output_item.done', output_index: 0, item: call },
        ] : nativeCalls === 2 ? [
          { type: 'response.output_item.added', output_index: 0, item: { ...providerFunctionCall, arguments: '' } },
          { type: 'response.function_call_arguments.delta', item_id: functionCall.id, output_index: 0, delta: '{}' },
          { type: 'response.function_call_arguments.done', item_id: functionCall.id, output_index: 0, arguments: '{}' },
          { type: 'response.output_item.done', output_index: 0, item: providerFunctionCall },
        ] : []),
        { type: 'response.completed', response },
      ];
      return new Response(events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  };
  return { session, rawFetch, assertComplete: () => assert.deepEqual([nativeCalls, publicCalls], [3, 3]) };
}
