import { createRouter, run, type ProviderClient } from '@tokedex/core';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import * as z from 'zod';
import { Router, runTools, streamTools, tool, type ChatRequest, type ChatResponse, type ToolCall } from './index.js';

function response(model: string, text = 'hello'): ChatResponse {
  return {
    id: 'resp_1', provider: 'fake', model, text, assistant: { role: 'assistant', content: text, toolCalls: [] }, toolCalls: [], finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

function provider(handler: (request: ChatRequest) => Promise<ChatResponse>): ProviderClient {
  return { name: 'fake', capabilities: new Set(), chat: handler };
}


function toolCall(name: string, argumentsValue: unknown, id = 'call_1'): ToolCall {
  return { id, name, arguments: argumentsValue };
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of source) values.push(value);
  return values;
}

describe('SDK structured output and runs on a direct route', () => {

  it('executes the bounded run() tool loop', async () => {
    const weather = tool({
      name: 'get_weather', description: 'Get weather',
      parameters: z.object({ city: z.string() }),
      execute: ({ city }) => `sunny in ${city}`,
    });
    let callCount = 0;
    const router = createRouter({ routes: [{
      provider: provider(async (request) => {
        callCount += 1;
        if (callCount === 1) {
          const toolCalls = [toolCall('get_weather', { city: 'Tokyo' })];
          return { ...response(request.model, ''), assistant: { role: 'assistant', content: '', toolCalls }, finishReason: 'tool_calls', toolCalls };
        }
        const last = request.messages.at(-1);
        assert.equal(last?.role, 'tool');
        assert.equal(last.content, 'sunny in Tokyo');
        return response(request.model, 'It is sunny in Tokyo.');
      }),
      model: 'm1',
    }] });

    const result = await run(router, 'Weather in Tokyo?', { tools: [weather] });
    assert.equal(result.terminationReason, 'completed');
    assert.equal(result.finalResponse.text, 'It is sunny in Tokyo.');
    assert.equal(result.steps.length, 2);
  });

  it('returns schema-typed terminal output from run()', async () => {
    const outputSchema = z.object({ answer: z.string() });
    const requests: ChatRequest[] = [];
    const router = createRouter({ routes: [{
      provider: provider(async (request) => {
        requests.push(request);
        return response(request.model, requests.length === 1 ? 'Candidate.' : '{"answer":"validated"}');
      }),
      model: 'm1',
    }] });

    const result = await run(router, 'Answer carefully.', { tools: [], outputSchema });
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.responseFormat, undefined);
    assert.ok(typeof requests[1]?.responseFormat === 'object');
    assert.equal(result.terminationReason, 'completed');
    if (result.terminationReason === 'completed') assert.deepEqual(result.output, { answer: 'validated' });
  });

});

describe('compiled SDK run responses', () => {
  it('cancels pending compiled admission without dispatch or a late decision', async () => {
    let dispatches = 0;
    let decisions = 0;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const controller = new AbortController();
    const router = new Router({ credentials: {}, customModels: [{ model: 'fixture-run-alias', baseUrl: 'http://127.0.0.1:9', protocol: 'openai.chat-completions' }], fetch: async () => { dispatches++; throw new Error('unexpected dispatch'); } });
    const options = {
      signal: controller.signal,
      admitFidelity: async () => { entered(); await held; },
      onFidelityDecision: () => { decisions++; },
    };
    const task = router.chat.completions.create({ model: 'fixture-run-alias', messages: [{ role: 'user', content: 'Hi' }] }, options);
    await started;
    controller.abort();
    let releasedByGuard = false;
    const guard = setTimeout(() => { releasedByGuard = true; release(); }, 500);
    try {
      await assert.rejects(task, (error: unknown) => error instanceof Error && 'data' in error && (error.data as { subkind?: string }).subkind === 'Abort');
      assert.equal(releasedByGuard, false, 'cancellation must not wait for admission');
      assert.equal(decisions, 0);
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(decisions, 0, 'late admission cannot publish a decision after cancellation');
      assert.equal(dispatches, 0);
    } finally { clearTimeout(guard); release(); }
  });

  it('never synthesizes a completed step from a truncated committed stream', async () => {
    let dispatches = 0;
    const router = new Router({ credentials: {}, customModels: [{ model: 'fixture-run-alias', upstreamModel: 'fixture-upstream', baseUrl: 'http://127.0.0.1:9', protocol: 'openai.chat-completions' }], fetch: async () => {
      dispatches++;
      return new Response(`data: ${JSON.stringify({ id: 'fixture-partial', model: 'fixture-upstream', choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }] })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    } });
    const events = await collect(streamTools(router, 'Finish the answer.', { model: 'fixture-run-alias', tools: [] }));
    assert.equal(events.filter((event) => event.type === 'step.completed' || event.type === 'run.completed').length, 0);
    assert.equal(events.at(-1)?.type, 'run.failed');
    assert.equal(dispatches, 1, 'a committed stream cannot retry');
  });

  for (const streamed of [false, true]) it(`preserves each terminal upstream response through a ${streamed ? 'streamed' : 'buffered'} tool run`, async () => {
    const requests: Record<string, unknown>[] = [];
    const router = new Router({
      credentials: {},
      customModels: [{ model: 'fixture-run-alias', upstreamModel: 'fixture-upstream', baseUrl: 'http://127.0.0.1:9', protocol: 'openai.chat-completions' }],
      fetch: async (_input, init) => {
        const body = JSON.parse(init?.body as string) as Record<string, unknown>;
        requests.push(body);
        const index = requests.length;
        const native = { id: `fixture-native-${index}`, model: 'fixture-upstream', created: 1 };
        const calls = index === 1 ? [{ index: 0, id: 'fixture-call', type: 'function', function: { name: 'lookup', arguments: '{ "key" : "value" }' } }] : [];
        const message = { role: 'assistant', content: index === 1 ? null : 'finished', ...(calls.length === 0 ? {} : { tool_calls: calls }) };
        const finish = index === 1 ? 'tool_calls' : 'stop';
        const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
        if (!streamed) return Response.json({ ...native, choices: [{ index: 0, message, finish_reason: finish }], usage });
        const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
        return new Response([
          frame({ ...native, choices: [{ index: 0, delta: message, finish_reason: null }] }),
          frame({ ...native, choices: [{ index: 0, delta: {}, finish_reason: finish }] }),
          frame({ ...native, choices: [], usage }),
          'data: [DONE]\n\n',
        ].join(''), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    let executions = 0;
    const lookup = tool({ name: 'lookup', description: 'Look up a key.', parameters: z.object({ key: z.string() }), execute: ({ key }) => { executions++; assert.equal(key, 'value'); return 'found'; } });
    const options = { model: 'fixture-run-alias', tools: [lookup], maxSteps: 2 };
    const events = streamed ? await collect(streamTools(router, 'Look up the value.', options, { fidelity: 'strict' })) : [];
    const completed = events.find((event) => event.type === 'run.completed');
    if (streamed) assert.equal(completed?.type, 'run.completed', JSON.stringify(events));
    const result = completed?.type === 'run.completed' ? completed.result : await runTools(router, 'Look up the value.', options, { fidelity: 'strict' });
    assert.equal(executions, 1);
    assert.equal(requests.length, 2);
    assert.deepEqual(result.steps.map((step) => step.response.id), ['fixture-native-1', 'fixture-native-2']);
    for (const step of result.steps) {
      assert.equal(step.response.model, 'fixture-upstream');
      assert.deepEqual(step.response.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 });
      assert.equal(step.response.fidelity?.policy, 'strict');
      assert.equal(step.response.assistant?.replay?.schemaVersion, 1);
    }
    assert.deepEqual(result.finalResponse, result.steps[1]?.response);
    assert.equal(result.finalResponse.text, 'finished');
    if (streamed) assert.deepEqual(events.filter((event) => event.type === 'step.completed').map((event) => event.step.response), result.steps.map((step) => step.response));
    const replay = result.steps[0]?.response.assistant?.replay?.items.find((item) => item.type === 'function_call');
    assert.equal(replay?.arguments, '{ "key" : "value" }');
    assert.ok(JSON.stringify(requests[1]).includes('found'), 'the executed result is sent on the next turn');
  });
});
