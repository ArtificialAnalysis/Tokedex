import type { ZodTypeAny } from 'zod';
import * as z from 'zod';

// As with the buffered behavior exporter, use core source so a one-shot export
// can never capture expectations from stale dist output.
import {
  ConfigurationError,
  RouterError,
  StructuredOutputError,
  ToolExecutionError,
  createRouter,
  run,
  type ChatRequest,
  type ChatResponse,
  type Message,
  type ProviderClient,
  type ResponseFormat,
  type RunResult,
} from '../../core/src/index.js';
import type { RunVectorTool } from './run-conformance.js';
import { vectorTool } from './internal/vector-tool.js';

export interface RunOutputSchemaVector {
  /** JSON-Schema fixture mirrored by a native schema in each language adapter. */
  readonly jsonSchema: Readonly<Record<string, unknown>>;
  readonly name?: string;
  readonly description?: string;
}

export interface RunTerminalOutputInput {
  readonly messages: ChatRequest['messages'];
  readonly tools: ReadonlyArray<RunVectorTool>;
  readonly maxSteps?: number;
  readonly outputSchema: RunOutputSchemaVector;
}

export interface RunTerminalOutputCase {
  readonly name: string;
  readonly description: string;
  readonly input: RunTerminalOutputInput;
  readonly responses: ReadonlyArray<ChatResponse>;
}

export interface ObservedRunRequest {
  readonly toolNames: ReadonlyArray<string>;
  readonly lastMessage: Message;
  readonly responseFormat?: ResponseFormat;
}

export type RunTerminalOutputExpected =
  | {
      readonly ok: true;
      readonly result: RunResult<unknown>;
      readonly modelCallCount: number;
      readonly toolExecutionOrder: ReadonlyArray<string>;
      readonly requests: ReadonlyArray<ObservedRunRequest>;
    }
  | {
      readonly ok: false;
      readonly error: Readonly<Record<string, unknown>>;
      readonly modelCallCount: number;
      readonly toolExecutionOrder: ReadonlyArray<string>;
      readonly requests: ReadonlyArray<ObservedRunRequest>;
    };

export interface WrittenRunTerminalOutputCase extends RunTerminalOutputCase {
  readonly expected: RunTerminalOutputExpected;
}

const ANSWER_OBJECT_SCHEMA = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
} as const;

const STRING_ARRAY_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
} as const;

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

export const RUN_TERMINAL_OUTPUT_CASES: ReadonlyArray<RunTerminalOutputCase> = [
  {
    name: 'tool-loop-then-structured-finalization',
    description:
      'Agent steps retain user tools, while one dedicated tool-free model call produces and validates terminal output.',
    input: {
      messages: [{ role: 'user', content: 'Check Tokyo and return a concise answer.' }],
      tools: [
        {
          name: 'get_weather',
          description: 'Get weather for a city.',
          stringParameters: ['city'],
          outcomes: [{ result: { condition: 'sunny', degreesC: 24 } }],
        },
      ],
      outputSchema: {
        jsonSchema: ANSWER_OBJECT_SCHEMA,
        name: 'weather_answer',
        description: 'The final concise weather answer.',
      },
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
      }),
      response('response_3', 'stop', '{"answer":"Tokyo is sunny and 24°C."}', [], {
        inputTokens: 18,
        outputTokens: 9,
        totalTokens: 27,
        cacheCreationInputTokens: 2,
      }),
    ],
  },
  {
    name: 'candidate-consumes-final-step',
    description:
      'A candidate answer in the last permitted model slot returns max_steps without output or a hidden finalization call.',
    input: {
      messages: [{ role: 'user', content: 'Answer briefly.' }],
      tools: [],
      maxSteps: 1,
      outputSchema: { jsonSchema: ANSWER_OBJECT_SCHEMA },
    },
    responses: [
      response('response_1', 'stop', 'A candidate answer.', [], {
        inputTokens: 3,
        outputTokens: 4,
        totalTokens: 7,
      }),
    ],
  },
  {
    name: 'terminal-output-invalid-json',
    description: 'Finalization text that is not JSON is classified without an automatic repair call.',
    input: {
      messages: [{ role: 'user', content: 'Answer.' }],
      tools: [],
      outputSchema: { jsonSchema: ANSWER_OBJECT_SCHEMA },
    },
    responses: [
      response('response_1', 'stop', 'Candidate.', [], {
        inputTokens: 2,
        outputTokens: 2,
        totalTokens: 4,
      }),
      response('response_2', 'stop', 'not json', [], {
        inputTokens: 5,
        outputTokens: 2,
        totalTokens: 7,
      }),
    ],
  },
  {
    name: 'terminal-output-schema-validation-failed',
    description: 'Valid JSON that violates the native output schema has a distinct classified error and no repair call.',
    input: {
      messages: [{ role: 'user', content: 'Answer.' }],
      tools: [],
      outputSchema: { jsonSchema: ANSWER_OBJECT_SCHEMA },
    },
    responses: [
      response('response_1', 'stop', 'Candidate.', [], {
        inputTokens: 2,
        outputTokens: 2,
        totalTokens: 4,
      }),
      response('response_2', 'stop', '{"answer":42}', [], {
        inputTokens: 5,
        outputTokens: 3,
        totalTokens: 8,
      }),
    ],
  },
  {
    name: 'non-object-output-schema-rejected-before-call',
    description: 'A non-object authoring schema fails provider-portability validation before any model call.',
    input: {
      messages: [{ role: 'user', content: 'List answers.' }],
      tools: [],
      outputSchema: { jsonSchema: STRING_ARRAY_SCHEMA },
    },
    responses: [],
  },
];

export async function evaluateRunTerminalOutputVector(
  testCase: RunTerminalOutputCase
): Promise<RunTerminalOutputExpected> {
  let modelCallCount = 0;
  const toolExecutionOrder: string[] = [];
  const requests: ObservedRunRequest[] = [];
  const provider: ProviderClient = {
    name: 'scripted',
    capabilities: new Set(['structuredOutput']),
    async chat(request): Promise<ChatResponse> {
      const lastMessage = request.messages[request.messages.length - 1];
      if (lastMessage === undefined) throw new Error('run terminal-output vector request has no messages');
      requests.push({
        toolNames: request.tools?.map((runTool) => runTool.name) ?? [],
        lastMessage,
        ...(request.responseFormat !== undefined ? { responseFormat: request.responseFormat } : {}),
      });
      const index = modelCallCount;
      modelCallCount += 1;
      const scripted = testCase.responses[index];
      if (scripted === undefined) {
        throw new Error(`run terminal-output vector script exhausted at call ${index + 1}`);
      }
      return scripted;
    },
  };
  const router = createRouter({ routes: [{ provider, model: 'model-1' }] });
  const tools = testCase.input.tools.map((toolSpec) => vectorTool(toolSpec, toolExecutionOrder));
  const schema = nativeSchema(testCase.input.outputSchema.jsonSchema);

  try {
    const result = await run(router, {
      messages: testCase.input.messages,
      tools,
      outputSchema: schema,
      ...(testCase.input.maxSteps !== undefined ? { maxSteps: testCase.input.maxSteps } : {}),
      ...(testCase.input.outputSchema.name !== undefined
        ? { outputSchemaName: testCase.input.outputSchema.name }
        : {}),
      ...(testCase.input.outputSchema.description !== undefined
        ? { outputSchemaDescription: testCase.input.outputSchema.description }
        : {}),
    });
    return { ok: true, result, modelCallCount, toolExecutionOrder, requests };
  } catch (error) {
    return {
      ok: false,
      error: classifyRunError(error),
      modelCallCount,
      toolExecutionOrder,
      requests,
    };
  }
}

function nativeSchema(jsonSchema: Readonly<Record<string, unknown>>): ZodTypeAny {
  if (jsonSchema['type'] === 'array') return z.array(z.string());
  if (jsonSchema['type'] === 'object') return z.object({ answer: z.string() }).strict();
  throw new Error(`unsupported terminal-output vector schema: ${JSON.stringify(jsonSchema)}`);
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
  if (error instanceof StructuredOutputError) {
    return {
      kind: error.data.kind,
      subkind: error.data.subkind,
    };
  }
  if (error instanceof ConfigurationError) {
    return {
      kind: error.data.kind,
      subkind: error.data.subkind,
      message: error.message,
    };
  }
  if (error instanceof RouterError) {
    return { kind: error.data.kind, message: error.message };
  }
  throw error;
}
