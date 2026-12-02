import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import * as z from 'zod';

import {
  AuthenticationError,
  createRouter,
  runStream,
  tool,
  type ChatDelta,
  type ChatLane,
  type ChatRequest,
  type ChatResponse,
  type ProviderClient,
  type RunEvent,
} from './index.js';

function scriptedStreamingProvider(
  steps: ReadonlyArray<ReadonlyArray<ChatDelta> | ((request: ChatRequest) => AsyncIterable<ChatDelta>)>
): {
  readonly provider: ProviderClient;
  readonly requests: ChatRequest[];
  readonly callCount: { n: number };
} {
  const requests: ChatRequest[] = [];
  const callCount = { n: 0 };
  const provider: ProviderClient = {
    name: 'stream-script',
    capabilities: new Set(['streaming']),
    async chat(): Promise<never> {
      throw new Error('runStream must not call provider.chat');
    },
    stream(request): AsyncIterable<ChatDelta> {
      const index = callCount.n;
      callCount.n += 1;
      requests.push(request);
      const step = steps[index];
      if (step === undefined) throw new Error(`stream script exhausted at call ${index + 1}`);
      if (typeof step === 'function') return step(request);
      return (async function* () {
        for (const delta of step) yield delta;
      })();
    },
  };
  return { provider, requests, callCount };
}

function terminal(text: string): ReadonlyArray<ChatDelta> {
  return [
    { text },
    { finishReason: 'stop', assistant: { role: 'assistant', content: text, toolCalls: [], replay: { schemaVersion: 1, assistantMessageId: 'assistant_terminal', items: [{ type: 'message', id: 'message_0', assistantMessageId: 'assistant_terminal', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }] } } },
    { usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } },
  ];
}

function toolStep(name: string, argsJson: string, id = 'call_1'): ReadonlyArray<ChatDelta> {
  const split = Math.max(1, Math.floor(argsJson.length / 2));
  return [
    { toolCallDelta: { index: 0, id, name, argumentsChunk: argsJson.slice(0, split) } },
    { toolCallDelta: { index: 0, argumentsChunk: argsJson.slice(split) } },
    { finishReason: 'tool_calls', assistant: { role: 'assistant', content: '', toolCalls: [{ id, name, arguments: JSON.parse(argsJson) }], replay: { schemaVersion: 1, assistantMessageId: 'assistant_tool', items: [{ type: 'function_call', id: 'call_0', assistantMessageId: 'assistant_tool', status: 'completed', callId: id, callIdSource: 'provider', name, arguments: argsJson }] } } },
    { usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
  ];
}

// Anthropic sends an empty tool input as a tool-use block with no
// input_json_delta. Its extractor represents that faithful empty object as one
// completed "{}" argument chunk before the terminal replay carrier.
function emptyObjectToolStep(name: string, id = 'call_empty'): ReadonlyArray<ChatDelta> {
  return [
    { toolCallDelta: { index: 0, id, name } },
    { toolCallDelta: { index: 0, argumentsChunk: '{}' } },
    { finishReason: 'tool_calls', assistant: { role: 'assistant', content: '', toolCalls: [{ id, name, arguments: {} }], replay: { schemaVersion: 1, assistantMessageId: 'assistant_empty_tool', items: [{ type: 'function_call', id: 'call_empty', assistantMessageId: 'assistant_empty_tool', status: 'completed', callId: id, callIdSource: 'provider', name, arguments: '{}' }] } } },
  ];
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of source) values.push(value);
  return values;
}

function eventTypes(events: ReadonlyArray<RunEvent<unknown>>): string[] {
  return events.map((event) => event.type);
}

function chatResponse(text: string): ChatResponse {
  return {
    id: 'lane-response', provider: 'lane', model: 'model-1', text, toolCalls: [], finishReason: 'stop',
    assistant: { role: 'assistant', content: text, toolCalls: [] },
    usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
  };
}

/** A Chat lane over one scripted stream, as a compiled host serves `runs`. */
function streamLane(stream: () => AsyncGenerator<ChatDelta, ChatResponse | void, void>): ChatLane {
  return {
    provider: 'lane',
    model: 'model-1',
    chat: async () => { throw new Error('runStream must not call chat'); },
    stream: () => {
      const inner = stream();
      return (async function* () {
        const result = yield* inner;
        return result ?? chatResponse('');
      })();
    },
  };
}

describe('runStream()', () => {

  it('executes a streamed native empty-object tool call with its terminal replay carrier', async () => {
    let executions = 0;
    const noop = tool({
      name: 'noop',
      description: 'Accept an empty object.',
      parameters: z.object({}),
      execute: () => {
        executions += 1;
        return 'done';
      },
    });
    const { provider, callCount } = scriptedStreamingProvider([
      emptyObjectToolStep('noop'),
      terminal('complete'),
    ]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    const events = await collect(runStream(router, 'Go.', { tools: [noop] }));

    assert.equal(callCount.n, 2);
    assert.equal(executions, 1);
    assert.equal(events.at(-1)?.type, 'run.completed');
  });


  it('returns max_steps without starting an output phase when the budget is exhausted', async () => {
    const { provider, callCount } = scriptedStreamingProvider([terminal('Candidate.')]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    const events = await collect(
      runStream(router, 'Answer.', {
        tools: [],
        maxSteps: 1,
        outputSchema: z.object({ answer: z.string() }),
      })
    );

    assert.equal(callCount.n, 1);
    assert.equal(events.filter((event) => event.type === 'model.started').length, 1);
    const terminalEvent = events.at(-1);
    assert.equal(terminalEvent?.type, 'run.completed');
    if (terminalEvent?.type === 'run.completed') {
      assert.equal(terminalEvent.result.terminationReason, 'max_steps');
      assert.equal(Object.hasOwn(terminalEvent.result, 'output'), false);
    }
  });

  it('emits tool.failed then run.failed and does not complete the failed step', async () => {
    const fails = tool({
      name: 'fails',
      description: 'Fail.',
      parameters: z.object({ value: z.string() }),
      execute: () => {
        throw new Error('boom');
      },
    });
    const { provider } = scriptedStreamingProvider([toolStep('fails', '{"value":"x"}')]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    const events = await collect(runStream(router, 'Go.', { tools: [fails] }));

    assert.deepEqual(eventTypes(events).slice(-3), ['tool.started', 'tool.failed', 'run.failed']);
    assert.equal(events.some((event) => event.type === 'step.completed'), false);
    const failed = events.at(-1);
    assert.equal(failed?.type, 'run.failed');
    if (failed?.type === 'run.failed') {
      assert.equal(failed.error.kind, 'ToolExecution');
      if (failed.error.kind === 'ToolExecution') assert.equal(failed.error.subkind, 'ExecuteFailed');
    }
  });

  it('does not emit tool.started when lookup, callback, or argument preflight fails', async () => {
    const noExecute = tool({
      name: 'manual',
      description: 'Manual only.',
      parameters: z.object({ value: z.string() }),
    });
    const validates = tool({
      name: 'validates',
      description: 'Validate.',
      parameters: z.object({ value: z.string() }),
      execute: ({ value }) => value,
    });
    const cases = [
      { name: 'missing', args: '{}', tools: [] },
      { name: 'manual', args: '{"value":"x"}', tools: [noExecute] },
      { name: 'validates', args: '{"wrong":"x"}', tools: [validates] },
    ] as const;

    for (const testCase of cases) {
      const { provider } = scriptedStreamingProvider([toolStep(testCase.name, testCase.args)]);
      const router = createRouter({ routes: [{ provider, model: 'model-1' }] });
      const events = await collect(runStream(router, 'Go.', { tools: testCase.tools }));
      assert.equal(events.some((event) => event.type === 'tool.started'), false);
      assert.deepEqual(eventTypes(events).slice(-2), ['tool.failed', 'run.failed']);
    }
  });

  it('never executes malformed or partial streamed tool arguments', async () => {
    let executions = 0;
    const acceptsAnything = tool({
      name: 'unsafe_if_partial',
      description: 'Must not see partial args.',
      parameters: z.any(),
      execute: () => {
        executions += 1;
        return 'should not run';
      },
    });
    const { provider } = scriptedStreamingProvider([
      [
        {
          toolCallDelta: {
            index: 0,
            id: 'call_partial',
            name: 'unsafe_if_partial',
            argumentsChunk: '{"value":',
          },
        },
        { finishReason: 'tool_calls' },
      ],
    ]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    const events = await collect(runStream(router, 'Go.', { tools: [acceptsAnything] }));

    assert.equal(executions, 0);
    assert.equal(events.some((event) => event.type === 'tool.started'), false);
    assert.equal(events.some((event) => event.type === 'tool.failed'), false);
    assert.equal(eventTypes(events).at(-1), 'run.failed');
    const failed = events.at(-1);
    if (failed?.type === 'run.failed') {
      assert.equal(failed.error.kind, 'Configuration');
      if (failed.error.kind === 'Configuration') assert.equal(failed.error.subkind, 'ProviderAuthorBug');
    }
  });

  it('turns expected provider failure into one terminal run.failed event without throwing', async () => {
    const { provider } = scriptedStreamingProvider([
      () => {
        throw new AuthenticationError({
          kind: 'Provider',
          subkind: 'Authentication',
          provider: 'stream-script',
          model: 'model-1',
          message: 'bad key',
        });
      },
    ]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    const events = await collect(runStream(router, 'Go.', { tools: [] }));

    assert.deepEqual(eventTypes(events), ['model.started', 'run.failed']);
    assert.equal(events.at(-1)?.type, 'run.failed');
  });

  it('emits only run.cancelled when already aborted', async () => {
    const controller = new AbortController();
    controller.abort('stop now');
    const { provider, callCount } = scriptedStreamingProvider([terminal('Unused.')]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    const events = await collect(runStream(router, 'Go.', { tools: [] }, { signal: controller.signal }));

    assert.deepEqual(eventTypes(events), ['run.cancelled']);
    assert.equal(callCount.n, 0);
    const cancelled = events[0];
    assert.equal(cancelled?.type, 'run.cancelled');
    if (cancelled?.type === 'run.cancelled') {
      assert.equal(cancelled.error.kind, 'Network');
      if (cancelled.error.kind === 'Network') assert.equal(cancelled.error.subkind, 'Abort');
    }
  });

  it('emits run.failed with the timeout when a deadline signal ends the model call', async () => {
    const controller = new AbortController();
    const { provider } = scriptedStreamingProvider([
      async function* () {
        yield { text: 'partial' };
        const reason = new DOMException('fixture deadline', 'TimeoutError');
        controller.abort(reason);
        throw reason;
      },
    ]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    const events = await collect(runStream(router, 'Go.', { tools: [] }, { signal: controller.signal }));

    assert.deepEqual(eventTypes(events), ['model.started', 'model.delta', 'run.failed']);
    const terminal = events.at(-1);
    assert.ok(terminal?.type === 'run.failed');
    assert.ok(terminal.error.kind === 'Network');
    assert.equal(terminal.error.subkind, 'Timeout');
  });

  it('keeps a tool that finished when its deadline signal fires, and fails the run', async () => {
    const controller = new AbortController();
    const { provider } = scriptedStreamingProvider([toolStep('lookup', '{}')]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });
    const lookup = tool({
      name: 'lookup',
      description: 'Look up one fixture key.',
      parameters: z.object({}),
      execute: () => {
        controller.abort(new DOMException('fixture deadline', 'TimeoutError'));
        return 'found';
      },
    });

    const events = await collect(runStream(router, 'Go.', { tools: [lookup] }, { signal: controller.signal }));

    assert.equal(events.at(-1)?.type, 'run.failed');
    assert.equal(events.some((event) => event.type === 'tool.failed'), false);
  });

  it('emits run.cancelled after visible deltas when a provider stream is aborted', async () => {
    const controller = new AbortController();
    const { provider } = scriptedStreamingProvider([
      async function* () {
        yield { text: 'partial' };
        controller.abort('cancel after partial');
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      },
    ]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    const events = await collect(runStream(router, 'Go.', { tools: [] }, { signal: controller.signal }));

    assert.deepEqual(eventTypes(events), ['model.started', 'model.delta', 'run.cancelled']);
    assert.equal(events.some((event) => event.type === 'step.completed'), false);
  });


  it('keeps a failed model stream\'s own error when closing it fails too, thrown or rejected', async () => {
    for (const cleanup of ['thrown', 'rejected'] as const) {
      let returns = 0;
      const failure = new AuthenticationError({ kind: 'Provider', subkind: 'Authentication', provider: 'lane', model: 'model-1', message: 'bad key' });
      const fail = () => {
        returns += 1;
        throw new Error('cleanup failed');
      };
      const lane: ChatLane = {
        ...streamLane(async function* () { yield { text: 'unused' }; }),
        stream: () => ({
          next: async () => { throw failure; },
          // A hand-written lane's return() may throw before any promise exists.
          return: cleanup === 'thrown' ? fail : async () => fail(),
          throw: async (error: unknown) => { throw error; },
          [Symbol.asyncIterator]() { return this; },
        }) as unknown as AsyncGenerator<ChatDelta, ChatResponse, void>,
      };

      const events = await collect(runStream(lane, 'Go.', { tools: [] }));

      assert.equal(returns, 1, `the failed stream is closed (${cleanup})`);
      assert.deepEqual(eventTypes(events), ['model.started', 'run.failed']);
      const failed = events.at(-1);
      assert.ok(failed?.type === 'run.failed' && failed.error.kind === 'Provider' && failed.error.message === 'bad key', `${cleanup}: ${JSON.stringify(failed)}`);
    }
  });

  it('does not return a model stream that finished with its response', async () => {
    let returns = 0;
    const inner = streamLane(async function* () {
      yield* terminal('Done.');
      return chatResponse('Done.');
    });
    const lane: ChatLane = {
      ...inner,
      stream: (request, options) => {
        const iterator = inner.stream(request, options);
        const original = iterator.return.bind(iterator);
        iterator.return = (value) => { returns += 1; return original(value); };
        return iterator;
      },
    };

    const events = await collect(runStream(lane, 'Go.', { tools: [] }));

    assert.equal(events.at(-1)?.type, 'run.completed');
    const completed = events.at(-1);
    assert.ok(completed?.type === 'run.completed' && completed.result.finalResponse.id === 'lane-response');
    assert.equal(returns, 0);
  });

  it('emits tool.started then run.cancelled when cancellation occurs during a tool callback', async () => {
    const controller = new AbortController();
    const cancellingTool = tool({
      name: 'cancel',
      description: 'Cancel this run.',
      parameters: z.object({}),
      execute: () => {
        controller.abort('cancelled by caller during tool work');
        return 'ignored';
      },
    });
    const { provider } = scriptedStreamingProvider([toolStep('cancel', '{}')]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    const events = await collect(
      runStream(router, 'Go.', { tools: [cancellingTool] }, { signal: controller.signal })
    );

    assert.deepEqual(eventTypes(events).slice(-2), ['tool.started', 'run.cancelled']);
    assert.equal(events.some((event) => event.type === 'tool.completed'), false);
    assert.equal(events.some((event) => event.type === 'step.completed'), false);
  });

  it('emits step.completed then run.failed when full structured output is invalid', async () => {
    const { provider } = scriptedStreamingProvider([terminal('Candidate.'), terminal('not-json')]);
    const router = createRouter({ routes: [{ provider, model: 'model-1' }] });

    const events = await collect(
      runStream(router, 'Answer.', {
        tools: [],
        outputSchema: z.object({ answer: z.string() }),
      })
    );

    assert.deepEqual(eventTypes(events).slice(-2), ['step.completed', 'run.failed']);
    const failed = events.at(-1);
    assert.equal(failed?.type, 'run.failed');
    if (failed?.type === 'run.failed') {
      assert.equal(failed.error.kind, 'StructuredOutput');
      if (failed.error.kind === 'StructuredOutput') assert.equal(failed.error.subkind, 'InvalidJson');
    }
  });
});
