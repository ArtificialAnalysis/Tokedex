// Use core source directly: this module is also called by the one-shot vector
// exporter, which must never record expectations from stale dist output.
import {
  ConfigurationError,
  ToolExecutionError,
  createRouter,
  run,
  type ChatRequest,
  type ChatResponse,
  type ProviderClient,
  type RunResult,
} from '../../core/src/index.js';
import { vectorTool } from './internal/vector-tool.js';

export interface RunVectorTool {
  readonly name: string;
  readonly description: string;
  readonly stringParameters: ReadonlyArray<string>;
  /** Absence means the tool deliberately has no execute callback. */
  readonly outcomes?: ReadonlyArray<
    | { readonly result: unknown }
    | { readonly error: string }
  >;
}

export interface RunVectorInput {
  readonly messages: ChatRequest['messages'];
  readonly tools: ReadonlyArray<RunVectorTool>;
  readonly maxSteps?: number;
}

export interface RunVectorCase {
  readonly name: string;
  readonly description: string;
  readonly input: RunVectorInput;
  readonly responses: ReadonlyArray<ChatResponse>;
}

export type RunVectorExpected =
  | {
      readonly ok: true;
      readonly result: RunResult;
      readonly modelCallCount: number;
      readonly toolExecutionOrder: ReadonlyArray<string>;
    }
  | {
      readonly ok: false;
      readonly error: Readonly<Record<string, unknown>>;
      readonly modelCallCount: number;
      readonly toolExecutionOrder: ReadonlyArray<string>;
    };

export interface WrittenRunVectorCase extends RunVectorCase {
  readonly expected: RunVectorExpected;
}

function response(
  id: string,
  finishReason: ChatResponse['finishReason'],
  text: string,
  toolCalls: ChatResponse['toolCalls'],
  usage: ChatResponse['usage']
): ChatResponse {
  return {
    id, provider: 'scripted', model: 'model-1', text, toolCalls, finishReason, usage,
    assistant: finishReason === 'stop' || finishReason === 'tool_calls'
      ? { role: 'assistant', content: text, toolCalls }
      : null,
  };
}

export const RUN_VECTOR_CASES: ReadonlyArray<RunVectorCase> = [
  {
    name: 'terminal-text-one-step',
    description: 'A non-tool response completes after one model call and is appended to the transcript.',
    input: {
      messages: [{ role: 'user', content: 'Say hello.' }],
      tools: [],
    },
    responses: [
      response('response_1', 'stop', 'Hello.', [], {
        inputTokens: 4,
        outputTokens: 2,
        totalTokens: 6,
      }),
    ],
  },
  {
    name: 'tool-then-terminal-with-usage',
    description: 'A tool result is appended before the terminal step and usage is summed with optional dimensions.',
    input: {
      messages: [{ role: 'user', content: 'Check Tokyo.' }],
      tools: [
        {
          name: 'get_weather',
          description: 'Get weather for a city.',
          stringParameters: ['city'],
          outcomes: [{ result: { condition: 'sunny', degreesC: 24 } }],
        },
      ],
    },
    responses: [
      response(
        'response_1',
        'tool_calls',
        '',
        [{ id: 'call_1', name: 'get_weather', arguments: { city: 'Tokyo' } }],
        { inputTokens: 8, outputTokens: 2, totalTokens: 10, cachedInputTokens: 3 }
      ),
      response('response_2', 'stop', 'Tokyo is sunny and 24°C.', [], {
        inputTokens: 12,
        outputTokens: 6,
        totalTokens: 18,
        cacheCreationInputTokens: 2,
      }),
    ],
  },
  {
    name: 'parallel-tools-preserve-order',
    description: 'Several tool calls in one response execute sequentially in emitted order.',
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
    responses: [
      response(
        'response_1',
        'tool_calls',
        '',
        [
          { id: 'call_1', name: 'first', arguments: { value: 'a' } },
          { id: 'call_2', name: 'second', arguments: { value: 'b' } },
        ],
        { inputTokens: 5, outputTokens: 3, totalTokens: 8 }
      ),
      response('response_2', 'stop', 'Both completed.', [], {
        inputTokens: 7,
        outputTokens: 3,
        totalTokens: 10,
      }),
    ],
  },
  {
    name: 'max-steps-is-a-result',
    description: 'The final permitted tool call executes and the run returns max_steps instead of throwing.',
    input: {
      messages: [{ role: 'user', content: 'Keep going.' }],
      tools: [
        {
          name: 'echo',
          description: 'Echo a value.',
          stringParameters: ['value'],
          outcomes: [{ result: 'one' }, { result: 'two' }],
        },
      ],
      maxSteps: 2,
    },
    responses: [
      response(
        'response_1',
        'tool_calls',
        '',
        [{ id: 'call_1', name: 'echo', arguments: { value: 'one' } }],
        { inputTokens: 2, outputTokens: 1, totalTokens: 3 }
      ),
      response(
        'response_2',
        'tool_calls',
        '',
        [{ id: 'call_2', name: 'echo', arguments: { value: 'two' } }],
        { inputTokens: 4, outputTokens: 1, totalTokens: 5 }
      ),
    ],
  },
  {
    name: 'unknown-tool-error',
    description: 'A model-emitted name absent from the run tool set is ToolNotFound.',
    input: { messages: [{ role: 'user', content: 'Go.' }], tools: [] },
    responses: [
      response(
        'response_1',
        'tool_calls',
        '',
        [{ id: 'call_1', name: 'missing', arguments: {} }],
        { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
      ),
    ],
  },
  {
    name: 'missing-execute-error',
    description: 'A definition-only tool cannot be driven through automatic execution.',
    input: {
      messages: [{ role: 'user', content: 'Go.' }],
      tools: [{ name: 'manual', description: 'Manual tool.', stringParameters: ['value'] }],
    },
    responses: [
      response(
        'response_1',
        'tool_calls',
        '',
        [{ id: 'call_1', name: 'manual', arguments: { value: 'x' } }],
        { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
      ),
    ],
  },
  {
    name: 'invalid-arguments-error',
    description: 'Arguments are validated before callback execution.',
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
    responses: [
      response(
        'response_1',
        'tool_calls',
        '',
        [{ id: 'call_1', name: 'typed', arguments: { wrong: 'x' } }],
        { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
      ),
    ],
  },
  {
    name: 'execute-failed-error',
    description: 'Callback failures are classified separately from argument validation.',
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
    responses: [
      response(
        'response_1',
        'tool_calls',
        '',
        [{ id: 'call_1', name: 'fails', arguments: { value: 'x' } }],
        { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
      ),
    ],
  },
  {
    name: 'invalid-max-steps-error',
    description: 'A maxSteps value below one fails before a provider call.',
    input: { messages: [{ role: 'user', content: 'Go.' }], tools: [], maxSteps: 0 },
    responses: [],
  },
  {
    name: 'fractional-max-steps-error',
    description: 'A fractional maxSteps value fails before a provider call.',
    input: { messages: [{ role: 'user', content: 'Go.' }], tools: [], maxSteps: 1.5 },
    responses: [],
  },
];

export async function evaluateRunVector(testCase: RunVectorCase): Promise<RunVectorExpected> {
  let modelCallCount = 0;
  const toolExecutionOrder: string[] = [];
  const provider: ProviderClient = {
    name: 'scripted',
    capabilities: new Set(),
    async chat(): Promise<ChatResponse> {
      const index = modelCallCount;
      modelCallCount += 1;
      const scripted = testCase.responses[index];
      if (scripted === undefined) throw new Error(`run vector script exhausted at call ${index + 1}`);
      return scripted;
    },
  };
  const router = createRouter({ routes: [{ provider, model: 'model-1' }] });
  const tools = testCase.input.tools.map((toolSpec) => vectorTool(toolSpec, toolExecutionOrder));

  try {
    const result = await run(router, {
      messages: testCase.input.messages,
      tools,
      ...(testCase.input.maxSteps !== undefined ? { maxSteps: testCase.input.maxSteps } : {}),
    });
    return { ok: true, result, modelCallCount, toolExecutionOrder };
  } catch (error) {
    return { ok: false, error: classifyRunError(error), modelCallCount, toolExecutionOrder };
  }
}

function classifyRunError(error: unknown): Readonly<Record<string, unknown>> {
  if (error instanceof ToolExecutionError) {
    return {
      kind: error.data.kind,
      subkind: error.data.subkind,
      toolName: error.data.toolName,
      toolCallId: error.data.toolCallId,
    };
  }
  if (error instanceof ConfigurationError) {
    return {
      kind: error.data.kind,
      subkind: error.data.subkind,
      message: error.message,
    };
  }
  throw error;
}
