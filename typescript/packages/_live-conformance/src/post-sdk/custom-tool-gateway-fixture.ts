import assert from 'node:assert/strict';

// Independent fixed wire oracle for a two-call custom-tool transport proof.
// This does not qualify a three-turn client session or a compatibility matrix.
export const CUSTOM_TOOL_BEHAVIORS = ['behavior.responses.history.v1', 'behavior.openai.responses.streaming.v1', 'behavior.openai.responses.custom-roundtrip.v1'];
export function createCustomToolGatewayFixture(cell: { readonly model: string; readonly publicModelId: string }) {
  const tool = { type: 'custom', name: 'fixture_custom', format: { type: 'grammar', syntax: 'lark', definition: 'start: "hello"' } };
  const choice = { type: 'custom', name: tool.name };
  const call = { type: 'custom_tool_call', id: 'ct_fixture', call_id: 'call_fixture', name: tool.name, input: 'hello', status: 'completed' };
  const parseEvents = (wire: string): Record<string, unknown>[] => wire.split('\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]').map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
  let nativeCalls = 0;
  let publicCalls = 0;
  let publicCall: Record<string, unknown> | undefined;
  const session = {
    nextRequest: (previous: string | undefined, publicKey: string) => {
      const input = previous === undefined ? 'Use the fixture tool.' : [publicCall, { type: 'custom_tool_call_output', call_id: call.call_id, output: 'fixture result' }];
      return { path: '/v1/responses', headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: cell.publicModelId, input, tools: [tool], tool_choice: choice, stream: true, store: false }) };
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
      } else {
        assert.deepEqual(response.output, [{ type: 'message', id: 'msg_done', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] }]);
      }
      return publicCalls === 2 ? 'passed' : 'continue';
    },
  };
  const rawFetch: typeof fetch = async (input, init) => {
      nativeCalls += 1;
      const request = input instanceof Request ? input : new Request(input, init);
      const body = await request.json() as Record<string, unknown>;
      assert.equal(body.model, cell.model);
      assert.deepEqual(body.tools, [tool]);
      assert.deepEqual(body.tool_choice, choice);
      if (nativeCalls === 1) assert.equal(body.input, 'Use the fixture tool.');
      if (nativeCalls === 2) {
        const history = body.input as Record<string, unknown>[];
        assert.deepEqual(history, [call, { type: 'custom_tool_call_output', call_id: call.call_id, output: 'fixture result' }]);
      }
      const response = { id: `resp_fixture_${nativeCalls}`, object: 'response', model: cell.model, created_at: 1, status: 'completed', output: nativeCalls === 1 ? [call] : [{ type: 'message', id: 'msg_done', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] }], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } };
      const events = [
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        ...(nativeCalls === 1 ? [
          { type: 'response.output_item.added', output_index: 0, item: { ...call, input: '', status: 'in_progress' } },
          { type: 'response.custom_tool_call_input.delta', item_id: call.id, output_index: 0, delta: 'hel' },
          { type: 'response.custom_tool_call_input.delta', item_id: call.id, output_index: 0, delta: 'lo' },
          { type: 'response.custom_tool_call_input.done', item_id: call.id, output_index: 0, input: call.input },
          { type: 'response.output_item.done', output_index: 0, item: call },
        ] : []),
        { type: 'response.completed', response },
      ];
      return new Response(events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  };
  return { session, rawFetch, assertComplete: () => assert.deepEqual([nativeCalls, publicCalls], [2, 2]) };
}
