import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import * as z from 'zod';

import {
  ConfigurationError,
  StructuredOutputError,
  ToolExecutionError,
  createRouter,
  NetworkError,
  run,
  tool,
  type ChatRequest,
  type ChatResponse,
  type ProviderClient,
  type ToolCall,
} from './index.js';

function scriptedProvider(responses: ReadonlyArray<ChatResponse>): {
  readonly provider: ProviderClient;
  readonly callCount: { n: number };
  readonly requests: ChatRequest[];
} {
  const callCount = { n: 0 };
  const requests: ChatRequest[] = [];
  const provider: ProviderClient = {
    name: 'fake',
    capabilities: new Set(),
    async chat(request): Promise<ChatResponse> {
      const index = callCount.n;
      callCount.n += 1;
      requests.push(request);
      const response = responses[index];
      if (response === undefined) {
        throw new Error(`script exhausted after ${responses.length} calls; got call ${index + 1}`);
      }
      return response;
    },
  };
  return { provider, callCount, requests };
}

function toolCall(name: string, args: unknown, id = 'call_1'): ToolCall {
  return { id, name, arguments: args };
}

function toolResponse(
  calls: ReadonlyArray<ToolCall>,
  usage: ChatResponse['usage'] = { inputTokens: 3, outputTokens: 1, totalTokens: 4, cachedInputTokens: 2 }
): ChatResponse {
  return {
    id: 'response_tool',
    provider: 'fake',
    model: 'model-1',
    text: '',
    assistant: { role: 'assistant', content: '', toolCalls: calls },
    toolCalls: calls,
    finishReason: 'tool_calls',
    usage,
  };
}

function finalResponse(
  text: string,
  usage: ChatResponse['usage'] = { inputTokens: 2, outputTokens: 2, totalTokens: 4, cacheCreationInputTokens: 1 }
): ChatResponse {
  return {
    id: 'response_final',
    provider: 'fake',
    model: 'model-1',
    text,
    assistant: { role: 'assistant', content: text, toolCalls: [] },
    toolCalls: [],
    finishReason: 'stop',
    usage,
  };
}

describe('run()', () => {
  it('executes tools, returns every step, a replayable transcript, and aggregate usage', async () => {
    const weather = tool({
      name: 'get_weather',
      description: 'Get weather for a city.',
      parameters: z.object({ city: z.string() }),
      execute: ({ city }) => ({ summary: `sunny in ${city}` }),
    });
    const { provider, callCount, requests } = scriptedProvider([
      toolResponse([toolCall('get_weather', { city: 'Tokyo' })]),
      finalResponse('It is sunny in Tokyo.'),
    ]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    const result = await run(router, {
      messages: [{ role: 'user', content: 'Weather in Tokyo?' }],
      tools: [weather],
    });

    assert.equal(callCount.n, 2);
    assert.equal(result.terminationReason, 'completed');
    assert.equal(result.finalResponse.text, 'It is sunny in Tokyo.');
    assert.equal(result.steps.length, 2);
    assert.deepEqual(result.steps[0]?.toolCallsExecuted[0]?.result, { summary: 'sunny in Tokyo' });
    assert.deepEqual(result.steps[1]?.toolCallsExecuted, []);
    assert.deepEqual(result.usage, {
      inputTokens: 5,
      outputTokens: 3,
      totalTokens: 8,
      cachedInputTokens: 2,
      cacheCreationInputTokens: 1,
    });

    assert.equal(requests[1]?.messages.length, 3);
    assert.equal(requests[1]?.messages[1]?.role, 'assistant');
    assert.equal(requests[1]?.messages[2]?.role, 'tool');
    assert.equal(result.messages.length, 4);
    assert.equal(result.messages.at(-1)?.role, 'assistant');
    if (result.messages[2]?.role === 'tool') {
      assert.equal(result.messages[2].content, '{"summary":"sunny in Tokyo"}');
    }
  });


  for (const [name, calls] of [
    ['fails when the last permitted tool outlives a deadline signal', [toolCall('lookup', {})]],
    ['starts no further tool once a deadline signal has fired', [toolCall('lookup', {}), toolCall('lookup', {}, 'call_2')]],
  ] as const) {
    it(name, async () => {
      const controller = new AbortController();
      let started = 0;
      const { provider, callCount } = scriptedProvider([toolResponse(calls)]);
      const router = createRouter({ routes: [{ provider, model: 'model-1' }] });
      const lookup = tool({
        name: 'lookup',
        description: 'Look up one fixture key.',
        parameters: z.object({}),
        execute: () => {
          started += 1;
          controller.abort(new DOMException('fixture deadline', 'TimeoutError'));
          return 'found';
        },
      });
      await assert.rejects(
        run(router, 'Go.', { tools: [lookup], maxSteps: 1 }, { signal: controller.signal }),
        (error: unknown) => error instanceof NetworkError && error.data.subkind === 'Timeout',
      );
      assert.equal(started, 1);
      assert.equal(callCount.n, 1);
    });
  }




  it('classifies invalid JSON and schema mismatch while preserving native causes', async () => {
    const schema = z.object({ answer: z.string() });
    const cases = [
      { text: 'not-json', subkind: 'InvalidJson', causeName: 'SyntaxError' },
      { text: '{"answer":42}', subkind: 'SchemaValidationFailed', causeName: 'ZodError' },
    ] as const;

    for (const testCase of cases) {
      const { provider } = scriptedProvider([finalResponse('Candidate.'), finalResponse(testCase.text)]);
      const router = createRouter({ routes: [{ provider, model: 'model-1' }] });
      const observedSteps: number[] = [];
      await assert.rejects(
        run(router, 'Answer.', {
          tools: [],
          outputSchema: schema,
          onStep: (step) => {
            observedSteps.push(step.stepNumber);
          },
        }),
        (error: unknown) => {
          assert.ok(error instanceof StructuredOutputError);
          assert.equal(error.data.subkind, testCase.subkind);
          assert.equal((error.data.cause as Error | undefined)?.name, testCase.causeName);
          return true;
        }
      );
      assert.deepEqual(observedSteps, [0, 1]);
    }
  });

  it('rejects non-object output schemas before making an agent call', async () => {
    const { provider, callCount } = scriptedProvider([finalResponse('Unused.')]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    await assert.rejects(
      run(router, 'Answer.', { tools: [], outputSchema: z.string() }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigurationError);
        assert.equal(error.data.subkind, 'InvalidConfig');
        assert.match(error.message, /outputSchema requires an object schema/);
        return true;
      }
    );
    assert.equal(callCount.n, 0);
  });

  it('executes parallel tool calls sequentially and preserves model order', async () => {
    const executionOrder: string[] = [];
    const first = tool({
      name: 'first',
      description: 'First tool.',
      parameters: z.object({ value: z.string() }),
      execute: async ({ value }) => {
        executionOrder.push(`first:${value}`);
        return 'first-result';
      },
    });
    const second = tool({
      name: 'second',
      description: 'Second tool.',
      parameters: z.object({ value: z.string() }),
      execute: async ({ value }) => {
        executionOrder.push(`second:${value}`);
        return 'second-result';
      },
    });
    const { provider } = scriptedProvider([
      toolResponse([
        toolCall('first', { value: 'a' }, 'call_a'),
        toolCall('second', { value: 'b' }, 'call_b'),
      ]),
      finalResponse('Done.'),
    ]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    const result = await run(router, 'Go.', { tools: [first, second] });

    assert.deepEqual(executionOrder, ['first:a', 'second:b']);
    assert.deepEqual(
      result.steps[0]?.toolCallsExecuted.map((executed) => executed.toolCall.id),
      ['call_a', 'call_b']
    );
  });



  it('emits onStep for tool and terminal steps', async () => {
    const echo = tool({
      name: 'echo',
      description: 'Echo.',
      parameters: z.object({ value: z.string() }),
      execute: ({ value }) => value,
    });
    const { provider } = scriptedProvider([
      toolResponse([toolCall('echo', { value: 'hello' })]),
      finalResponse('Done.'),
    ]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });
    const observed: number[] = [];

    await run(router, 'Go.', {
      tools: [echo],
      onStep: (step) => {
        observed.push(step.stepNumber);
      },
    });

    assert.deepEqual(observed, [0, 1]);
  });

  it('suppresses onStep callback failures without aborting later steps', async () => {
    const echo = tool({
      name: 'echo',
      description: 'Echo.',
      parameters: z.object({ value: z.string() }),
      execute: ({ value }) => value,
    });
    const { provider } = scriptedProvider([
      toolResponse([toolCall('echo', { value: 'hello' })]),
      finalResponse('Done.'),
    ]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });
    const observed: number[] = [];
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
      const result = await run(router, 'Go.', {
        tools: [echo],
        onStep: (step) => {
          observed.push(step.stepNumber);
          if (step.stepNumber === 0) throw new Error('observer failed');
        },
      });
      assert.equal(result.finalResponse.text, 'Done.');
      assert.deepEqual(observed, [0, 1]);
    } finally {
      console.warn = originalWarn;
    }
  });

  it('encodes null and undefined tool results as empty tool-message content', async () => {
    let invocation = 0;
    const empty = tool({
      name: 'empty',
      description: 'Return no value.',
      parameters: z.object({}),
      execute: () => (invocation++ === 0 ? null : undefined),
    });
    const { provider, requests } = scriptedProvider([
      toolResponse([toolCall('empty', {}, 'call_null')]),
      toolResponse([toolCall('empty', {}, 'call_undefined')]),
      finalResponse('Done.'),
    ]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    const result = await run(router, 'Go.', { tools: [empty] });

    const secondRequestLastMessage = requests[1]?.messages.at(-1);
    const thirdRequestLastMessage = requests[2]?.messages.at(-1);
    assert.equal(secondRequestLastMessage?.role, 'tool');
    assert.equal(thirdRequestLastMessage?.role, 'tool');
    if (secondRequestLastMessage?.role === 'tool') assert.equal(secondRequestLastMessage.content, '');
    if (thirdRequestLastMessage?.role === 'tool') assert.equal(thirdRequestLastMessage.content, '');
    assert.equal(result.finalResponse.text, 'Done.');
  });

  it('classifies unknown, non-executable, invalid-argument, and failed tools', async () => {
    const noExecute = tool({
      name: 'no_execute',
      description: 'No callback.',
      parameters: z.object({ value: z.string() }),
    });
    const validates = tool({
      name: 'validates',
      description: 'Validates.',
      parameters: z.object({ value: z.string() }),
      execute: ({ value }) => value,
    });
    const fails = tool({
      name: 'fails',
      description: 'Fails.',
      parameters: z.object({ value: z.string() }),
      execute: () => {
        throw new Error('boom');
      },
    });

    const cases = [
      { name: 'missing', args: {}, tools: [], subkind: 'ToolNotFound' },
      { name: 'no_execute', args: { value: 'x' }, tools: [noExecute], subkind: 'NoExecuteCallback' },
      { name: 'validates', args: { wrong: 'x' }, tools: [validates], subkind: 'ArgValidationFailed' },
      { name: 'fails', args: { value: 'x' }, tools: [fails], subkind: 'ExecuteFailed' },
    ] as const;

    for (const testCase of cases) {
      const { provider } = scriptedProvider([toolResponse([toolCall(testCase.name, testCase.args)])]);
      const router = createRouter({ routes: [{ provider, model: 'model-1' }] });
      await assert.rejects(run(router, 'Go.', { tools: testCase.tools }), (error: unknown) => {
        assert.ok(error instanceof ToolExecutionError);
        assert.equal(error.data.subkind, testCase.subkind);
        return true;
      });
    }
  });


  it('rejects invalid call shapes before invoking a provider', async () => {
    const { provider } = scriptedProvider([finalResponse('Unused.')]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    await assert.rejects(
      run(router, { messages: [{ role: 'user', content: 'Go.' }], tools: [], maxSteps: 0 }),
      ConfigurationError
    );
    await assert.rejects(
      run(router, 'Prompt.', { messages: [{ role: 'user', content: 'Conflict.' }], tools: [] }),
      ConfigurationError
    );

    const dynamicRun = run as (...args: ReadonlyArray<unknown>) => Promise<unknown>;
    await assert.rejects(dynamicRun(router, 'Prompt.'), ConfigurationError);
    await assert.rejects(dynamicRun(router, { tools: [] }), ConfigurationError);
  });
});
