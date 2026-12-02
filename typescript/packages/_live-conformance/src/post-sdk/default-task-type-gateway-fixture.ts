import assert from 'node:assert/strict';

export const DEFAULT_TASK_TYPE_GATEWAY_CELLS = [
  { id: 'sonnet-chat-default-task', groupId: 'openai-chat-claude-sonnet-5', clientDialectId: 'openai.chat-completions', path: '/v1/chat/completions' },
  { id: 'sonnet-responses-default-task', groupId: 'openai-responses-claude-sonnet-5', clientDialectId: 'openai.responses', path: '/v1/responses' },
  { id: 'sonnet-messages-default-task', groupId: 'anthropic-claude-sonnet-5-messages', clientDialectId: 'anthropic.messages', path: '/v1/messages' },
].map((cell) => ({ ...cell, model: 'anthropic/claude-sonnet-5', nativeModel: 'claude-sonnet-5', deploymentId: 'anthropic-messages--claude-sonnet-5--default', providerDialectId: 'anthropic.messages', stream: false } as const));

/** Two independent hello requests: omitted routing metadata, then explicit default. */
export function createDefaultTaskTypeGatewayFixture(cell: (typeof DEFAULT_TASK_TYPE_GATEWAY_CELLS)[number]) {
  let nativeCalls = 0;
  let publicCalls = 0;
  let firstNativeBody: unknown;
  const session = {
    nextRequest: (_previous: string | undefined, publicKey: string) => ({
      path: cell.path,
      headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: cell.model,
        ...(cell.clientDialectId === 'openai.responses' ? { input: 'hello' } : { messages: [{ role: 'user', content: 'hello' }] }),
        ...(cell.clientDialectId === 'anthropic.messages' ? { max_tokens: 512 } : {}),
        ...(publicCalls === 1 ? { task_type: 'general' } : {}),
      }),
    }),
    assertResponse: (wire: string): 'passed' | 'continue' => {
      const response = JSON.parse(wire) as Record<string, unknown>;
      assert.equal(response.model, cell.model);
      assert.equal(response.error, undefined);
      if (cell.clientDialectId === 'openai.chat-completions') {
        assert.equal((response.choices as { message: { content: string } }[])[0]?.message.content, 'Hello!');
      } else if (cell.clientDialectId === 'openai.responses') {
        assert.equal(response.status, 'completed');
        assert.equal((response.output as { content: { text: string }[] }[])[0]?.content[0]?.text, 'Hello!');
      } else {
        assert.equal((response.content as { text: string }[])[0]?.text, 'Hello!');
      }
      publicCalls += 1;
      return publicCalls === 2 ? 'passed' : 'continue';
    },
  };
  const rawFetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    assert.equal(request.url, 'https://api.anthropic.com/v1/messages');
    const body = await request.json() as Record<string, unknown>;
    assert.equal(body.model, cell.nativeModel);
    assert.equal(Object.hasOwn(body, 'task_type'), false);
    const messages = body.messages as { role: string; content: unknown }[];
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.role, 'user');
    assert.deepEqual(messages[0]?.content, typeof messages[0]?.content === 'string' ? 'hello' : [{ type: 'text', text: 'hello' }]);
    if (nativeCalls === 0) firstNativeBody = body;
    else assert.deepEqual(body, firstNativeBody, 'explicit general must preserve the native request');
    nativeCalls += 1;
    return Response.json({ id: 'msg_default_task', type: 'message', role: 'assistant', model: cell.nativeModel, content: [{ type: 'text', text: 'Hello!' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
  };
  return { session, rawFetch, assertComplete: () => assert.deepEqual([nativeCalls, publicCalls], [2, 2]) };
}
