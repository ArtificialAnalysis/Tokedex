import type { ZodTypeAny, z } from 'zod';

import type { TokedexRouter } from './router.js';
import { chatLane, type ChatLane } from './chat-lane.js';
import type { ChatCallOptions } from './chat.js';
import type { ChatRequest, ChatResponse, Message, ToolCall, Usage } from './types.js';
import type { ToolDef } from './tools.js';
import type { ToolExecutionErrorData } from './errors.js';
import type { MaybeAsync } from './internal/hooks.js';
import { cancelledRequest } from './internal/cancellation.js';
import { networkErrorSubkind } from './provider-utils/network-error.js';
import { ConfigurationError, ToolExecutionError } from './errors.js';
import {
  parseStructuredText,
  prepareStructuredOutput,
} from './internal/structured-output.js';

// A run is the bounded, non-streaming orchestration entry point. Unlike chat(),
// which represents one logical model turn, run() may make several model calls
// and execute user-supplied tool callbacks before returning.

/** Why a run stopped: the model finished without more tool calls, or the step budget ran out. */
export type RunTerminationReason = 'completed' | 'max_steps';

/** A tool call the run executed, with what the tool returned. */
export interface ExecutedToolCall {
  /** Tool call the model requested. */
  readonly toolCall: ToolCall;
  /** Value returned by the tool's `execute` callback. */
  readonly result: unknown;
}

/** One model call in a run and the tools it triggered. */
export interface RunStep {
  /** Zero-based position of this model call in the run. */
  readonly stepNumber: number;
  /** Response the model produced for this step. */
  readonly response: ChatResponse;
  /** Tool calls run after this response. Empty on a step that requested no tools. */
  readonly toolCallsExecuted: ReadonlyArray<ExecutedToolCall>;
}

interface RunResultFields {
  /** The last model response produced by the run. */
  readonly finalResponse: ChatResponse;
  /** Every completed model step, in call order. */
  readonly steps: ReadonlyArray<RunStep>;
  /**
   * Replayable conversation after the run. It includes assistant responses and
   * tool-result messages produced by the run, including the terminal assistant
   * response when the run completed normally.
   */
  readonly messages: ReadonlyArray<Message>;
  /** Sum of provider-reported usage across all model steps. */
  readonly usage: Usage;
}

type CompletedRunResult<TOutput> = RunResultFields &
  {
    readonly terminationReason: 'completed';
  } & ([TOutput] extends [never] ? object : { readonly output: TOutput });

type MaxStepsRunResult = RunResultFields & {
  readonly terminationReason: 'max_steps';
};

/**
 * A completed schema run carries validated `output`. Schema-less runs retain
 * their original runtime and type shape, and any max-steps result omits it.
 */
export type RunResult<TOutput = never> = CompletedRunResult<TOutput> | MaxStepsRunResult | (RunResultFields & { readonly terminationReason: 'incomplete' });

/** A failed schema can leave valid-looking JSON that must never be parsed or replayed. */
export function discardTurn(response: ChatResponse): boolean {
  return response.fidelity?.degradations.some((loss) => loss.code === 'provider.degradation.anthropic.schema_enforcement_failed_as_length') === true;
}

/** Per-request options a run forwards on every model call; the fields the run itself controls are excluded. */
export type RunRequestOptions = Omit<
  ChatRequest,
  'model' | 'messages' | 'tools' | 'toolChoice' | 'stream' | 'responseFormat'
>;

/** Options for `run`. */
export interface RunOptions<TSchema extends ZodTypeAny = never> extends RunRequestOptions {
  /** Supply messages here for the object form OR use the prompt-string overload. */
  readonly messages?: ReadonlyArray<Message>;
  /** Tools the model may call. Each needs an `execute` callback for the run to execute it. */
  readonly tools: ReadonlyArray<ToolDef>;
  /** Maximum number of model calls, not maximum number of individual tools. */
  readonly maxSteps?: number;
  /**
   * Validate a dedicated, tool-free terminal model step against this schema.
   * The extra finalization call counts toward `maxSteps`.
   */
  readonly outputSchema?: TSchema;
  /** Optional provider-facing name for `outputSchema`. */
  readonly outputSchemaName?: string;
  /** Optional provider-facing description for `outputSchema`. */
  readonly outputSchemaDescription?: string;
  /**
   * Observation-only callback after each completed step. Callback errors are
   * logged and suppressed; they never abort the run.
   */
  readonly onStep?: (step: RunStep) => MaybeAsync<void>;
}

const DEFAULT_MAX_STEPS = 10;

/** Prompt-string form with typed terminal output. */
export function run<TSchema extends ZodTypeAny>(
  router: TokedexRouter | ChatLane,
  prompt: string,
  opts: RunOptions<TSchema> & { readonly outputSchema: TSchema },
  callOptions?: ChatCallOptions
): Promise<RunResult<z.infer<TSchema>>>;
// Options-only form with typed terminal output.
export function run<TSchema extends ZodTypeAny>(
  router: TokedexRouter | ChatLane,
  opts: RunOptions<TSchema> & { readonly messages: ReadonlyArray<Message>; readonly outputSchema: TSchema },
  callOptions?: ChatCallOptions
): Promise<RunResult<z.infer<TSchema>>>;
// Prompt-string form: run(router, "prompt", { tools })
export function run(
  router: TokedexRouter | ChatLane,
  prompt: string,
  opts: RunOptions,
  callOptions?: ChatCallOptions
): Promise<RunResult>;
// Options-only form: run(router, { messages, tools })
export function run(router: TokedexRouter | ChatLane, opts: RunOptions, callOptions?: ChatCallOptions): Promise<RunResult>;
export async function run(
  router: TokedexRouter | ChatLane,
  arg2: string | RunOptions<ZodTypeAny>,
  arg3?: RunOptions<ZodTypeAny> | ChatCallOptions,
  arg4?: ChatCallOptions
): Promise<RunResult | RunResult<unknown>> {
  const normalized = normalizeRunArgs(arg2, arg3, arg4);
  const maxSteps = normalized.maxSteps;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: `run: maxSteps must be a positive integer, got ${maxSteps}`,
    });
  }

  if (
    normalized.outputSchema === undefined &&
    (normalized.outputSchemaName !== undefined || normalized.outputSchemaDescription !== undefined)
  ) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'run: outputSchemaName and outputSchemaDescription require outputSchema',
    });
  }
  const preparedOutput =
    normalized.outputSchema === undefined
      ? undefined
      : prepareStructuredOutput(normalized.outputSchema, {
          entryPoint: 'run',
          ...(normalized.outputSchemaName !== undefined ? { name: normalized.outputSchemaName } : {}),
          ...(normalized.outputSchemaDescription !== undefined
            ? { description: normalized.outputSchemaDescription }
            : {}),
        });

  const lane = chatLane(router);
  const model = lane.model;
  if (model === undefined) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'run: router has no routes',
    });
  }

  const toolsByName = indexRunTools(normalized.tools);

  let messages = normalized.messages;
  let usage = emptyUsage();
  const steps: RunStep[] = [];
  let lastResponse: ChatResponse | undefined;

  for (let stepNumber = 0; stepNumber < maxSteps; stepNumber += 1) {
    const request: ChatRequest = {
      ...normalized.requestOptions,
      model,
      messages,
      tools: normalized.tools,
    };

    const response = await lane.chat(request, normalized.callOptions);
    lastResponse = response;
    usage = addUsage(usage, response.usage);

    if (response.finishReason !== 'tool_calls') {
      const step: RunStep = { stepNumber, response, toolCallsExecuted: [] };
      steps.push(step);
      await emitStep(normalized.onStep, step);
      if (discardTurn(response)) return { finalResponse: response, steps, messages, usage, terminationReason: 'incomplete' };
      messages = [...messages, assistantMessage(response)];

      if (preparedOutput === undefined) {
        return {
          finalResponse: response,
          steps,
          messages,
          usage,
          terminationReason: 'completed',
        };
      }

      const outputStepNumber = stepNumber + 1;
      if (outputStepNumber >= maxSteps) {
        return {
          finalResponse: response,
          steps,
          messages,
          usage,
          terminationReason: 'max_steps',
        };
      }

      messages = [...messages, outputInstructionMessage()];
      const outputRequest: ChatRequest = {
        ...normalized.requestOptions,
        model,
        messages,
        responseFormat: preparedOutput.responseFormat,
      };
      const outputResponse = await lane.chat(outputRequest, normalized.callOptions);
      usage = addUsage(usage, outputResponse.usage);
      const outputStep: RunStep = {
        stepNumber: outputStepNumber,
        response: outputResponse,
        toolCallsExecuted: [],
      };
      steps.push(outputStep);
      await emitStep(normalized.onStep, outputStep);
      if (discardTurn(outputResponse)) return { finalResponse: outputResponse, steps, messages, usage, terminationReason: 'incomplete' };
      messages = [...messages, assistantMessage(outputResponse)];
      const output: unknown = parseStructuredText(preparedOutput, outputResponse.text, 'run');
      return {
        finalResponse: outputResponse,
        steps,
        messages,
        usage,
        terminationReason: 'completed',
        output,
      };
    }

    const executed: ExecutedToolCall[] = [];
    const toolMessages: Message[] = [];

    for (const toolCall of response.toolCalls) {
      assertWithinTimeout(lane, normalized.callOptions.signal);
      const completed = await executeRunTool(toolCall, toolsByName);
      assertWithinTimeout(lane, normalized.callOptions.signal);
      executed.push(completed);
      toolMessages.push(toolResultMessage(completed));
    }

    const step: RunStep = { stepNumber, response, toolCallsExecuted: executed };
    steps.push(step);
    await emitStep(normalized.onStep, step);
    messages = [...messages, assistantMessage(response), ...toolMessages];
  }

  if (lastResponse === undefined) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'Other',
      message: 'run: invariant violation — run exited without recording a response',
    });
  }

  return {
    finalResponse: lastResponse,
    steps,
    messages,
    usage,
    terminationReason: 'max_steps',
  };
}

// A tool can outlast a timeout signal with no model call left to notice.
function assertWithinTimeout(lane: ChatLane, signal: AbortSignal | undefined): void {
  if (signal?.aborted === true && networkErrorSubkind(signal.reason, signal) === 'Timeout') {
    throw cancelledRequest(lane.provider, lane.model ?? 'unknown', signal);
  }
}

interface NormalizedRunOptions {
  readonly messages: ReadonlyArray<Message>;
  readonly tools: ReadonlyArray<ToolDef>;
  readonly maxSteps: number;
  readonly outputSchema: ZodTypeAny | undefined;
  readonly outputSchemaName: string | undefined;
  readonly outputSchemaDescription: string | undefined;
  readonly onStep: RunOptions<ZodTypeAny>['onStep'];
  readonly requestOptions: RunRequestOptions;
  readonly callOptions: ChatCallOptions;
}

function normalizeRunArgs(
  arg2: string | RunOptions<ZodTypeAny>,
  arg3: RunOptions<ZodTypeAny> | ChatCallOptions | undefined,
  arg4: ChatCallOptions | undefined
): NormalizedRunOptions {
  if (typeof arg2 === 'string') {
    if (arg3 === undefined || !('tools' in arg3)) {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message: 'run: prompt-string form requires run options with tools as the third argument',
      });
    }
    if (arg3.messages !== undefined) {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message: 'run: cannot supply both a prompt string and messages in options',
      });
    }
    return normalizedOptions(arg3, [{ role: 'user', content: arg2 }], arg4 ?? {});
  }

  if (arg3 !== undefined && 'tools' in arg3) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'run: options-object form takes call options as the third argument',
    });
  }
  if (arg2.messages === undefined) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'run: options-object form requires messages, or use the prompt-string overload',
    });
  }
  return normalizedOptions(arg2, arg2.messages, arg3 ?? {});
}

function normalizedOptions(
  opts: RunOptions<ZodTypeAny>,
  messages: ReadonlyArray<Message>,
  callOptions: ChatCallOptions
): NormalizedRunOptions {
  const {
    tools,
    maxSteps = DEFAULT_MAX_STEPS,
    outputSchema,
    outputSchemaName,
    outputSchemaDescription,
    onStep,
    messages: _messages,
    ...requestOptions
  } = opts;
  return {
    messages,
    tools,
    maxSteps,
    outputSchema,
    outputSchemaName,
    outputSchemaDescription,
    onStep,
    requestOptions,
    callOptions,
  };
}

/** Returns the message to append to the conversation for a model response, preferring the provider's own replay form. */
export function assistantMessage(response: ChatResponse): Message {
  // A turn the provider did not complete (truncation, a safety stop, a
  // provider failure) has no replay ledger, but its partial content still
  // belongs in the caller's history.
  if (response.assistant !== null) return response.assistant;
  return {
    role: 'assistant',
    content: response.text,
    ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
    ...(response.reasoning !== undefined ? { reasoning: response.reasoning } : {}),
    ...(response.reasoningSignature !== undefined ? { reasoningSignature: response.reasoningSignature } : {}),
  };
}

/** Message asking the model for its final answer as JSON for the requested schema. */
export function outputInstructionMessage(): Message {
  return {
    role: 'user',
    content: 'Return the final answer as JSON matching the requested schema.',
  };
}

/** Indexes tools by name. A later tool with the same name replaces an earlier one. */
export function indexRunTools(tools: ReadonlyArray<ToolDef>): ReadonlyMap<string, ToolDef> {
  const byName = new Map<string, ToolDef>();
  for (const runTool of tools) byName.set(runTool.name, runTool);
  return byName;
}

/** A tool call that has been matched to its tool and had its arguments validated. */
export interface PreparedRunToolCall {
  /** Tool call the model requested. */
  readonly toolCall: ToolCall;
  /** Tool definition the call resolved to. */
  readonly tool: ToolDef;
  /** Arguments after parsing with the tool's parameter schema. */
  readonly validatedArgs: unknown;
}

/** Resolves a tool call and validates its arguments. Throws a tool execution error if the tool is unknown, has no `execute` callback or rejects the arguments. */
export function prepareRunTool(
  toolCall: ToolCall,
  toolsByName: ReadonlyMap<string, ToolDef>
): PreparedRunToolCall {
  const runTool = toolsByName.get(toolCall.name);
  if (runTool === undefined) {
    throw new ToolExecutionError({
      kind: 'ToolExecution',
      subkind: 'ToolNotFound',
      toolName: toolCall.name,
      toolCallId: toolCall.id,
      message: `run: model called tool "${toolCall.name}" but it was not provided in tools`,
    });
  }
  if (runTool.execute === undefined) {
    throw new ToolExecutionError({
      kind: 'ToolExecution',
      subkind: 'NoExecuteCallback',
      toolName: toolCall.name,
      toolCallId: toolCall.id,
      message: `run: tool "${toolCall.name}" has no execute() callback; cannot execute the run automatically`,
    });
  }

  let validatedArgs: unknown;
  try {
    validatedArgs = runTool.parameters.parse(toolCall.arguments);
  } catch (error) {
    throw new ToolExecutionError({
      kind: 'ToolExecution',
      subkind: 'ArgValidationFailed',
      toolName: toolCall.name,
      toolCallId: toolCall.id,
      message: `run: tool "${toolCall.name}" rejected model arguments: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }

  return { toolCall, tool: runTool, validatedArgs };
}

/** Runs a prepared tool call. An error thrown by the tool is wrapped as a tool execution error. */
export async function executePreparedRunTool(prepared: PreparedRunToolCall): Promise<ExecutedToolCall> {
  try {
    // prepareRunTool already proved this callback exists. Keep the guard so a
    // hand-mutated ToolDef still fails through the typed run error family.
    const execute = prepared.tool.execute;
    if (execute === undefined) {
      throw new ToolExecutionError({
        kind: 'ToolExecution',
        subkind: 'NoExecuteCallback',
        toolName: prepared.toolCall.name,
        toolCallId: prepared.toolCall.id,
        message: `run: tool "${prepared.toolCall.name}" has no execute() callback; cannot execute the run automatically`,
      });
    }
    return { toolCall: prepared.toolCall, result: await execute(prepared.validatedArgs) };
  } catch (error) {
    if (error instanceof ToolExecutionError) throw error;
    const data: ToolExecutionErrorData = {
      kind: 'ToolExecution',
      subkind: 'ExecuteFailed',
      toolName: prepared.toolCall.name,
      toolCallId: prepared.toolCall.id,
      message: `run: tool "${prepared.toolCall.name}" threw: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    };
    throw new ToolExecutionError(data);
  }
}

/** Prepares and runs a tool call in one step. */
export async function executeRunTool(
  toolCall: ToolCall,
  toolsByName: ReadonlyMap<string, ToolDef>
): Promise<ExecutedToolCall> {
  return executePreparedRunTool(prepareRunTool(toolCall, toolsByName));
}

/** Builds the tool message carrying a tool result. Strings pass through, undefined and null become empty, anything else is JSON encoded. */
export function toolResultMessage(completed: ExecutedToolCall): Message {
  return {
    role: 'tool',
    toolCallId: completed.toolCall.id,
    content: toolResultText(completed.result),
  };
}

function toolResultText(result: unknown): string {
  if (result === undefined || result === null) return '';
  return typeof result === 'string' ? result : JSON.stringify(result);
}

/** Returns a usage record with every count at zero. */
export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

/** Adds two usage records. Optional counts appear in the result only when either side reports them. */
export function addUsage(total: Usage, next: Usage): Usage {
  return {
    inputTokens: total.inputTokens + next.inputTokens,
    outputTokens: total.outputTokens + next.outputTokens,
    totalTokens: total.totalTokens + next.totalTokens,
    ...optionalUsage('reasoningOutputTokens', total, next),
    ...optionalUsage('cachedInputTokens', total, next),
    ...optionalUsage('cacheCreationInputTokens', total, next),
    ...optionalUsage('imageInputTokens', total, next),
    ...optionalUsage('audioInputTokens', total, next),
  };
}

type OptionalUsageKey = Exclude<keyof Usage, 'inputTokens' | 'outputTokens' | 'totalTokens'>;

function optionalUsage(
  key: OptionalUsageKey,
  total: Usage,
  next: Usage
): Partial<Readonly<Record<OptionalUsageKey, number>>> {
  const previousValue = total[key];
  const nextValue = next[key];
  if (previousValue === undefined && nextValue === undefined) return {};
  return { [key]: (previousValue ?? 0) + (nextValue ?? 0) };
}

/** Calls the `onStep` callback if given. Errors it throws are logged and suppressed. */
export async function emitStep(onStep: RunOptions<ZodTypeAny>['onStep'], step: RunStep): Promise<void> {
  if (onStep === undefined) return;
  try {
    await onStep(step);
  } catch (error) {
    console.warn('[tokedex] run onStep callback threw — suppressed:', error);
  }
}
