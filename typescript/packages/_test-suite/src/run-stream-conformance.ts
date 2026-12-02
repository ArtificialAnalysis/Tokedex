import type { ZodTypeAny } from 'zod';
import * as z from 'zod';

import {
  NetworkError,
  createRouter,
  runStream,
  type ChatDelta,
  type ChatRequest,
  type ChatResponse,
  type Message,
  type ProviderClient,
  type ResponseFormat,
  type RouterErrorData,
  type RunEvent,
  type RunResult,
  type RunStreamOptions,
  type RunStep,
} from '../../core/src/index.js';
import type { RunVectorTool } from './run-conformance.js';
import { vectorTool } from './internal/vector-tool.js';
import type { RunOutputSchemaVector } from './run-terminal-output-conformance.js';

export interface RunStreamScript {
  readonly deltas: ReadonlyArray<ChatDelta>;
  readonly errorAfterDeltas?: 'abort';
}

export interface RunStreamVectorInput {
  readonly messages: ChatRequest['messages'];
  readonly tools: ReadonlyArray<RunVectorTool>;
  readonly maxSteps?: number;
  readonly outputSchema?: RunOutputSchemaVector;
  readonly abortBeforeStart?: boolean;
}

export interface RunStreamVectorCase {
  readonly name: string;
  readonly description: string;
  readonly input: RunStreamVectorInput;
  readonly streams: ReadonlyArray<RunStreamScript>;
}

export interface ObservedRunStreamRequest {
  readonly toolNames: ReadonlyArray<string>;
  readonly lastMessage: Message;
  readonly responseFormat?: ResponseFormat;
}

export interface RunStreamVectorExpected {
  readonly events: ReadonlyArray<unknown>;
  readonly modelCallCount: number;
  readonly toolExecutionOrder: ReadonlyArray<string>;
  readonly requests: ReadonlyArray<ObservedRunStreamRequest>;
}

export interface WrittenRunStreamVectorCase extends RunStreamVectorCase {
  readonly expected: RunStreamVectorExpected;
}

const ANSWER_OBJECT_SCHEMA = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
} as const;

const usage = (inputTokens: number, outputTokens: number): ChatResponse['usage'] => ({
  inputTokens,
  outputTokens,
  totalTokens: inputTokens + outputTokens,
});

function completedAssistant(text: string, toolCalls: ChatResponse['toolCalls'] = []) {
  const assistantMessageId = 'assistant_terminal';
  return {
    role: 'assistant' as const,
    content: text,
    toolCalls,
    replay: {
      schemaVersion: 1 as const,
      assistantMessageId,
      items: [
        ...(text === '' ? [] : [{ type: 'message' as const, id: 'message_terminal', assistantMessageId, status: 'completed' as const, role: 'assistant' as const, content: [{ type: 'output_text' as const, text, annotations: [] }]}]),
        ...toolCalls.map((toolCall, index) => ({ type: 'function_call' as const, id: `call_${index}`, assistantMessageId, status: 'completed' as const, callId: toolCall.id, callIdSource: 'provider' as const, name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) })),
      ],
    },
  };
}

const terminal = (text: string, inputTokens: number, outputTokens: number): ReadonlyArray<ChatDelta> => [
  { text },
  { finishReason: 'stop', assistant: completedAssistant(text), usage: usage(inputTokens, outputTokens) },
];

export const RUN_STREAM_VECTOR_CASES: ReadonlyArray<RunStreamVectorCase> = [
  {
    name: 'terminal-text-event-order',
    description: 'A terminal model stream emits started, visible deltas, one completed step, and one completed run.',
    input: { messages: [{ role: 'user', content: 'Say hello.' }], tools: [] },
    streams: [
      {
        deltas: [
          { text: 'Hel' },
          { text: 'lo.' },
          { finishReason: 'stop', assistant: completedAssistant('Hello.'), usage: usage(4, 2) },
        ],
      },
    ],
  },
  {
    name: 'fragmented-tools-assemble-and-execute-in-index-order',
    description:
      'Interleaved argument fragments remain deltas; complete calls execute sequentially in numeric emitted-index order.',
    input: {
      messages: [{ role: 'user', content: 'Run both.' }],
      tools: [
        {
          name: 'first',
          description: 'First tool.',
          stringParameters: ['value'],
          outcomes: [{ result: 'first-result' }],
        },
        {
          name: 'second',
          description: 'Second tool.',
          stringParameters: ['value'],
          outcomes: [{ result: 'second-result' }],
        },
      ],
    },
    streams: [
      {
        deltas: [
          { toolCallDelta: { index: 1, id: 'call_2', name: 'second', argumentsChunk: '{"value":' } },
          { toolCallDelta: { index: 0, id: 'call_1', name: 'first', argumentsChunk: '{"val' } },
          { toolCallDelta: { index: 0, argumentsChunk: 'ue":"a"}' } },
          { toolCallDelta: { index: 1, argumentsChunk: '"b"}' } },
          { finishReason: 'tool_calls', assistant: completedAssistant('', [
            { id: 'call_1', name: 'first', arguments: { value: 'a' } },
            { id: 'call_2', name: 'second', arguments: { value: 'b' } },
          ]), usage: usage(5, 3) },
        ],
      },
      { deltas: terminal('Both completed.', 7, 3) },
    ],
  },
  {
    name: 'argument-validation-fails-before-tool-start',
    description: 'A complete call with invalid arguments emits tool.failed but never tool.started.',
    input: {
      messages: [{ role: 'user', content: 'Go.' }],
      tools: [
        {
          name: 'typed',
          description: 'Typed tool.',
          stringParameters: ['value'],
          outcomes: [{ result: 'unused' }],
        },
      ],
    },
    streams: [
      {
        deltas: [
          {
            toolCallDelta: {
              index: 0,
              id: 'call_1',
              name: 'typed',
              argumentsChunk: '{"wrong":"x"}',
            },
          },
          { finishReason: 'tool_calls', usage: usage(1, 1) },
        ],
      },
    ],
  },
  {
    name: 'execute-failure-after-tool-start',
    description: 'A callback exception emits tool.started, tool.failed, then the single terminal run.failed event.',
    input: {
      messages: [{ role: 'user', content: 'Go.' }],
      tools: [
        {
          name: 'fails',
          description: 'Failing tool.',
          stringParameters: ['value'],
          outcomes: [{ error: 'tool exploded' }],
        },
      ],
    },
    streams: [
      {
        deltas: [
          {
            toolCallDelta: {
              index: 0,
              id: 'call_1',
              name: 'fails',
              argumentsChunk: '{"value":"x"}',
            },
          },
          { finishReason: 'tool_calls', usage: usage(1, 1) },
        ],
      },
    ],
  },
  {
    name: 'max-steps-remains-a-completed-run-event',
    description: 'The last permitted tool call executes and run.completed carries a max_steps result.',
    input: {
      messages: [{ role: 'user', content: 'Keep going.' }],
      tools: [
        {
          name: 'echo',
          description: 'Echo a value.',
          stringParameters: ['value'],
          outcomes: [{ result: 'one' }],
        },
      ],
      maxSteps: 1,
    },
    streams: [
      {
        deltas: [
          {
            toolCallDelta: {
              index: 0,
              id: 'call_1',
              name: 'echo',
              argumentsChunk: '{"value":"one"}',
            },
          },
          { finishReason: 'tool_calls', assistant: completedAssistant('', [
            { id: 'call_1', name: 'echo', arguments: { value: 'one' } },
          ]), usage: usage(2, 1) },
        ],
      },
    ],
  },
  {
    name: 'abort-before-first-model-call',
    description: 'An already-aborted signal emits only the terminal cancellation event.',
    input: {
      messages: [{ role: 'user', content: 'Never sent.' }],
      tools: [],
      abortBeforeStart: true,
    },
    streams: [],
  },
  {
    name: 'abort-after-visible-delta',
    description: 'A provider abort after visible output preserves prior deltas and terminates without a completed step.',
    input: { messages: [{ role: 'user', content: 'Begin.' }], tools: [] },
    streams: [{ deltas: [{ text: 'partial' }], errorAfterDeltas: 'abort' }],
  },
  {
    name: 'structured-finalization-streams-raw-json-and-validates-terminal-output',
    description:
      'The agent candidate and dedicated output phase stream separately; only run.completed contains typed output.',
    input: {
      messages: [{ role: 'user', content: 'Answer.' }],
      tools: [],
      outputSchema: {
        jsonSchema: ANSWER_OBJECT_SCHEMA,
        name: 'answer',
        description: 'The final answer.',
      },
    },
    streams: [
      { deltas: terminal('Candidate.', 2, 2) },
      {
        deltas: [
          { text: '{"answer":' },
          { text: '"Done."}' },
          { finishReason: 'stop', assistant: completedAssistant('{"answer":"Done."}'), usage: usage(5, 4) },
        ],
      },
    ],
  },
  {
    name: 'structured-candidate-consumes-final-step',
    description:
      'A candidate in the final allowed slot completes the event stream as max_steps without an output-phase call.',
    input: {
      messages: [{ role: 'user', content: 'Answer briefly.' }],
      tools: [],
      maxSteps: 1,
      outputSchema: { jsonSchema: ANSWER_OBJECT_SCHEMA },
    },
    streams: [{ deltas: terminal('A candidate answer.', 3, 4) }],
  },
  {
    name: 'streamed-terminal-output-invalid-json',
    description: 'The output model step completes before invalid JSON produces the single terminal run.failed event.',
    input: {
      messages: [{ role: 'user', content: 'Answer.' }],
      tools: [],
      outputSchema: { jsonSchema: ANSWER_OBJECT_SCHEMA },
    },
    streams: [{ deltas: terminal('Candidate.', 2, 2) }, { deltas: terminal('not json', 5, 2) }],
  },
  {
    name: 'streamed-terminal-output-schema-validation-failed',
    description: 'Schema-invalid JSON has a distinct terminal error after its output step completed.',
    input: {
      messages: [{ role: 'user', content: 'Answer.' }],
      tools: [],
      outputSchema: { jsonSchema: ANSWER_OBJECT_SCHEMA },
    },
    streams: [{ deltas: terminal('Candidate.', 2, 2) }, { deltas: terminal('{"answer":42}', 5, 3) }],
  },
  {
    name: 'incomplete-tool-call-is-provider-author-failure',
    description: 'A naturally closed fragmented call without a name never becomes a synthetic canonical ToolCall.',
    input: { messages: [{ role: 'user', content: 'Go.' }], tools: [] },
    streams: [
      {
        deltas: [
          { toolCallDelta: { index: 0, id: 'call_1', argumentsChunk: '{"value":"x"}' } },
          { finishReason: 'tool_calls', usage: usage(1, 1) },
        ],
      },
    ],
  },
];

export async function evaluateRunStreamVector(testCase: RunStreamVectorCase): Promise<RunStreamVectorExpected> {
  let modelCallCount = 0;
  const toolExecutionOrder: string[] = [];
  const requests: ObservedRunStreamRequest[] = [];
  const provider: ProviderClient = {
    name: 'scripted',
    capabilities: new Set(['streaming', 'toolCalling', 'structuredOutput']),
    async chat(): Promise<ChatResponse> {
      throw new Error('run stream vectors must not call buffered provider.chat');
    },
    stream(request): AsyncIterable<ChatDelta> {
      const index = modelCallCount;
      modelCallCount += 1;
      const lastMessage = request.messages[request.messages.length - 1];
      if (lastMessage === undefined) throw new Error('run stream vector request has no messages');
      requests.push({
        toolNames: request.tools?.map((runTool) => runTool.name) ?? [],
        lastMessage,
        ...(request.responseFormat !== undefined ? { responseFormat: request.responseFormat } : {}),
      });
      const script = testCase.streams[index];
      if (script === undefined) throw new Error(`run stream vector script exhausted at call ${index + 1}`);
      return scriptedStream(script);
    },
  };
  const router = createRouter({ routes: [{ provider, model: 'model-1' }] });
  const tools = testCase.input.tools.map((toolSpec) => vectorTool(toolSpec, toolExecutionOrder));
  const controller = new AbortController();
  if (testCase.input.abortBeforeStart === true) controller.abort('vector abort before start');

  const common = {
    messages: testCase.input.messages,
    tools,
    ...(testCase.input.maxSteps !== undefined ? { maxSteps: testCase.input.maxSteps } : {}),
  };
  const events: unknown[] = [];
  if (testCase.input.outputSchema === undefined) {
    const iterable = runStream(router, common, {
      signal: controller.signal,
      requestIdOverride: 'run-stream-vector',
    });
    for await (const event of iterable) events.push(projectRunEvent(event));
  } else {
    const schema = nativeSchema(testCase.input.outputSchema.jsonSchema);
    const iterable = runStream(
      router,
      {
        ...common,
        outputSchema: schema,
        ...(testCase.input.outputSchema.name !== undefined
          ? { outputSchemaName: testCase.input.outputSchema.name }
          : {}),
        ...(testCase.input.outputSchema.description !== undefined
          ? { outputSchemaDescription: testCase.input.outputSchema.description }
          : {}),
      },
      { signal: controller.signal, requestIdOverride: 'run-stream-vector' }
    );
    for await (const event of iterable) events.push(projectRunEvent(event));
  }

  return { events, modelCallCount, toolExecutionOrder, requests };
}

async function* scriptedStream(script: RunStreamScript): AsyncIterable<ChatDelta> {
  for (const delta of script.deltas) yield delta;
  if (script.errorAfterDeltas === 'abort') {
    throw new NetworkError({
      kind: 'Network',
      subkind: 'Abort',
      provider: 'scripted',
      model: 'model-1',
      message: 'scripted provider aborted',
    });
  }
}

function nativeSchema(jsonSchema: Readonly<Record<string, unknown>>): ZodTypeAny {
  if (jsonSchema['type'] === 'object') return z.object({ answer: z.string() }).strict();
  throw new Error(`unsupported run stream vector schema: ${JSON.stringify(jsonSchema)}`);
}

function projectRunEvent(event: RunEvent | RunEvent<unknown>): unknown {
  switch (event.type) {
    case 'tool.failed':
      return { ...event, error: projectError(event.error) };
    case 'run.failed':
    case 'run.cancelled':
      return { ...event, error: projectError(event.error) };
    case 'step.completed':
      return { ...event, step: normalizeStep(event.step) };
    case 'run.completed':
      return { ...event, result: normalizeResult(event.result) };
    default:
      return event;
  }
}

function projectError(error: RouterErrorData): Readonly<Record<string, unknown>> {
  switch (error.kind) {
    case 'ToolExecution':
      return {
        kind: error.kind,
        subkind: error.subkind,
        toolName: error.toolName,
        toolCallId: error.toolCallId,
      };
    case 'Network':
      return {
        kind: error.kind,
        subkind: error.subkind,
        provider: error.provider,
        model: error.model,
      };
    case 'Provider':
      return {
        kind: error.kind,
        subkind: error.subkind,
        provider: error.provider,
        model: error.model,
      };
    case 'Configuration':
    case 'StructuredOutput':
    case 'DocumentInput':
      return { kind: error.kind, subkind: error.subkind };
    case 'AllRoutesFailed':
      return { kind: error.kind };
  }
}

function normalizeStep(step: RunStep): RunStep {
  return { ...step, response: { ...step.response, id: `response_${step.stepNumber + 1}` } };
}

function normalizeResult(result: RunResult | RunResult<unknown>): unknown {
  const steps = result.steps.map(normalizeStep);
  const finalStep = steps[steps.length - 1];
  return {
    ...result,
    finalResponse: {
      ...result.finalResponse,
      id: finalStep?.response.id ?? result.finalResponse.id,
    },
    steps,
  };
}
