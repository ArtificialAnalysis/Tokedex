import type { ZodTypeAny, z } from 'zod';

import {
  ConfigurationError,
  extractRouterErrorData,
  NetworkError,
  type RouterErrorData,
} from './errors.js';
import type { StreamCallOptions } from './stream.js';
import type { TokedexRouter } from './router.js';
import { chatLane, type ChatLane } from './chat-lane.js';
import type { ChatDelta, ChatRequest, ChatResponse, Message, ToolCall } from './types.js';
import type { ToolDef } from './tools.js';
import { parseStructuredText, prepareStructuredOutput } from './internal/structured-output.js';
import { networkErrorSubkind } from './provider-utils/network-error.js';
import {
  addUsage,
  assistantMessage,
  emitStep,
  emptyUsage,
  executePreparedRunTool,
  indexRunTools,
  outputInstructionMessage,
  prepareRunTool,
  toolResultMessage,
  type ExecutedToolCall,
  type PreparedRunToolCall,
  type RunOptions,
  type RunRequestOptions,
  discardTurn,
  type RunResult,
  type RunStep,
} from './run.js';

/** Which model call an event belongs to: a normal agent step, or the final schema-constrained output step. */
export type RunModelPhase = 'agent' | 'output';

/** A model call is about to start streaming. */
export interface RunModelStartedEvent {
  /** Event discriminant. */
  readonly type: 'model.started';
  /** Zero-based step this model call belongs to. */
  readonly stepNumber: number;
  /** Whether this is an agent step or the final output step. */
  readonly phase: RunModelPhase;
}

/** A delta streamed from the model. */
export interface RunModelDeltaEvent {
  /** Event discriminant. */
  readonly type: 'model.delta';
  /** Zero-based step this delta belongs to. */
  readonly stepNumber: number;
  /** Whether this is an agent step or the final output step. */
  readonly phase: RunModelPhase;
  /** The streamed delta. */
  readonly delta: ChatDelta;
}

/** A tool call is about to be executed. */
export interface RunToolStartedEvent {
  /** Event discriminant. */
  readonly type: 'tool.started';
  /** Zero-based step that requested the tool call. */
  readonly stepNumber: number;
  /** Tool call being executed. */
  readonly toolCall: ToolCall;
}

/** A tool call finished successfully. */
export interface RunToolCompletedEvent {
  /** Event discriminant. */
  readonly type: 'tool.completed';
  /** Zero-based step that requested the tool call. */
  readonly stepNumber: number;
  /** Tool call that was executed. */
  readonly toolCall: ToolCall;
  /** Value returned by the tool. */
  readonly result: unknown;
}

/** A tool call could not be run or threw. */
export interface RunToolFailedEvent {
  /** Event discriminant. */
  readonly type: 'tool.failed';
  /** Zero-based step that requested the tool call. */
  readonly stepNumber: number;
  /** Tool call that failed. */
  readonly toolCall: ToolCall;
  /** Normalised error describing the failure. */
  readonly error: RouterErrorData;
}

/** A step finished, after its tool calls ran. */
export interface RunStepCompletedEvent {
  /** Event discriminant. */
  readonly type: 'step.completed';
  /** The completed step. */
  readonly step: RunStep;
}

/** The run finished. This is the last event of a successful run. */
export interface RunCompletedEvent<TOutput = never> {
  /** Event discriminant. */
  readonly type: 'run.completed';
  /** Final result, as `run` would return it. */
  readonly result: RunResult<TOutput>;
}

/** The run ended with an error. No further events follow. */
export interface RunFailedEvent {
  /** Event discriminant. */
  readonly type: 'run.failed';
  /** Normalised error that ended the run. */
  readonly error: RouterErrorData;
}

/** The run ended because the caller cancelled it. No further events follow. */
export interface RunCancelledEvent {
  /** Event discriminant. */
  readonly type: 'run.cancelled';
  /** Normalised cancellation error. */
  readonly error: RouterErrorData;
}

/** Any event a streaming run can emit. */
export type RunEvent<TOutput = never> =
  | RunModelStartedEvent
  | RunModelDeltaEvent
  | RunToolStartedEvent
  | RunToolCompletedEvent
  | RunToolFailedEvent
  | RunStepCompletedEvent
  | RunCompletedEvent<TOutput>
  | RunFailedEvent
  | RunCancelledEvent;

/** Options for `runStream`; the same as for `run`. */
export type RunStreamOptions<TSchema extends ZodTypeAny = never> = RunOptions<TSchema>;

/** Streaming form of `run`. Yields events as the run progresses and ends after a `run.completed`, `run.failed` or `run.cancelled` event. An error that is not a typed router error is thrown instead of yielded. */
export function runStream<TSchema extends ZodTypeAny>(
  router: TokedexRouter | ChatLane,
  prompt: string,
  opts: RunStreamOptions<TSchema> & { readonly outputSchema: TSchema },
  callOptions?: StreamCallOptions
): AsyncIterable<RunEvent<z.infer<TSchema>>>;
export function runStream<TSchema extends ZodTypeAny>(
  router: TokedexRouter | ChatLane,
  opts: RunStreamOptions<TSchema> & {
    readonly messages: ReadonlyArray<Message>;
    readonly outputSchema: TSchema;
  },
  callOptions?: StreamCallOptions
): AsyncIterable<RunEvent<z.infer<TSchema>>>;
export function runStream(
  router: TokedexRouter | ChatLane,
  prompt: string,
  opts: RunStreamOptions,
  callOptions?: StreamCallOptions
): AsyncIterable<RunEvent>;
export function runStream(
  router: TokedexRouter | ChatLane,
  opts: RunStreamOptions,
  callOptions?: StreamCallOptions
): AsyncIterable<RunEvent>;
export function runStream(
  router: TokedexRouter | ChatLane,
  arg2: string | RunStreamOptions<ZodTypeAny>,
  arg3?: RunStreamOptions<ZodTypeAny> | StreamCallOptions,
  arg4?: StreamCallOptions
): AsyncIterable<RunEvent | RunEvent<unknown>> {
  return runStreamGenerator(chatLane(router), arg2, arg3, arg4);
}

async function* runStreamGenerator(
  router: ChatLane,
  arg2: string | RunStreamOptions<ZodTypeAny>,
  arg3: RunStreamOptions<ZodTypeAny> | StreamCallOptions | undefined,
  arg4: StreamCallOptions | undefined
): AsyncGenerator<RunEvent | RunEvent<unknown>, void, void> {
  let callOptions: StreamCallOptions = {};
  try {
    const normalized = normalizeRunStreamArgs(arg2, arg3, arg4);
    callOptions = normalized.callOptions;
    assertNotCancelled(router, callOptions.signal);

    if (!Number.isInteger(normalized.maxSteps) || normalized.maxSteps < 1) {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message: `runStream: maxSteps must be a positive integer, got ${normalized.maxSteps}`,
      });
    }
    if (
      normalized.outputSchema === undefined &&
      (normalized.outputSchemaName !== undefined || normalized.outputSchemaDescription !== undefined)
    ) {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message: 'runStream: outputSchemaName and outputSchemaDescription require outputSchema',
      });
    }

    const model = router.model;
    if (model === undefined) {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message: 'runStream: router has no routes',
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
    const toolsByName = indexRunTools(normalized.tools);
    let messages = normalized.messages;
    let usage = emptyUsage();
    const steps: RunStep[] = [];
    let lastResponse: ChatResponse | undefined;

    for (let stepNumber = 0; stepNumber < normalized.maxSteps; stepNumber += 1) {
      assertNotCancelled(router, callOptions.signal);
      const request: ChatRequest = {
        ...normalized.requestOptions,
        model,
        messages,
        tools: normalized.tools,
      };
      const streamed = yield* streamModelStep(router, request, callOptions, stepNumber, 'agent');
      const response = streamed.response;
      lastResponse = response;
      usage = addUsage(usage, response.usage);

      const malformedTool = streamed.malformedToolCalls[0];
      if (malformedTool !== undefined) {
        const error = malformedToolError(malformedTool);
        yield { type: 'run.failed', error: error.data };
        return;
      }

      if (response.finishReason === 'tool_calls') {
        const executed: ExecutedToolCall[] = [];
        const toolMessages: Message[] = [];
        for (const toolCall of response.toolCalls) {
          assertNotCancelled(router, callOptions.signal);
          let prepared: PreparedRunToolCall;
          try {
            prepared = prepareRunTool(toolCall, toolsByName);
          } catch (error) {
            if (isCancellation(error, callOptions.signal)) throw cancellationError(router, callOptions.signal, error);
            const typed = extractRouterErrorData(error);
            if (typed !== undefined) {
              yield { type: 'tool.failed', stepNumber, toolCall, error: typed };
              yield { type: 'run.failed', error: typed };
              return;
            }
            throw error;
          }
          assertNotCancelled(router, callOptions.signal);
          yield { type: 'tool.started', stepNumber, toolCall };
          let completed: ExecutedToolCall;
          try {
            completed = await executePreparedRunTool(prepared);
            assertNotCancelled(router, callOptions.signal);
          } catch (error) {
            if (isCancellation(error, callOptions.signal)) throw cancellationError(router, callOptions.signal, error);
            const typed = extractRouterErrorData(error);
            if (typed !== undefined) {
              yield { type: 'tool.failed', stepNumber, toolCall, error: typed };
              yield { type: 'run.failed', error: typed };
              return;
            }
            throw error;
          }
          executed.push(completed);
          toolMessages.push(toolResultMessage(completed));
          yield { type: 'tool.completed', stepNumber, toolCall, result: completed.result };
        }

        const step: RunStep = { stepNumber, response, toolCallsExecuted: executed };
        steps.push(step);
        messages = [...messages, assistantMessage(response), ...toolMessages];
        await emitStep(normalized.onStep, step);
        yield { type: 'step.completed', step };
        continue;
      }

      const step: RunStep = { stepNumber, response, toolCallsExecuted: [] };
      steps.push(step);
      if (discardTurn(response)) {
        await emitStep(normalized.onStep, step);
        yield { type: 'step.completed', step };
        yield { type: 'run.completed', result: { finalResponse: response, steps, messages, usage, terminationReason: 'incomplete' } };
        return;
      }
      messages = [...messages, assistantMessage(response)];
      await emitStep(normalized.onStep, step);
      yield { type: 'step.completed', step };

      if (preparedOutput === undefined) {
        const result: RunResult = {
          finalResponse: response,
          steps,
          messages,
          usage,
          terminationReason: 'completed',
        };
        yield { type: 'run.completed', result };
        return;
      }

      const outputStepNumber = stepNumber + 1;
      if (outputStepNumber >= normalized.maxSteps) {
        const result: RunResult<unknown> = {
          finalResponse: response,
          steps,
          messages,
          usage,
          terminationReason: 'max_steps',
        };
        yield { type: 'run.completed', result };
        return;
      }

      messages = [...messages, outputInstructionMessage()];
      const outputRequest: ChatRequest = {
        ...normalized.requestOptions,
        model,
        messages,
        responseFormat: preparedOutput.responseFormat,
      };
      const streamedOutput = yield* streamModelStep(
        router,
        outputRequest,
        callOptions,
        outputStepNumber,
        'output'
      );
      const outputResponse = streamedOutput.response;
      usage = addUsage(usage, outputResponse.usage);
      const malformedOutputTool = streamedOutput.malformedToolCalls[0];
      if (malformedOutputTool !== undefined) {
        const error = malformedToolError(malformedOutputTool);
        yield { type: 'run.failed', error: error.data };
        return;
      }
      const outputStep: RunStep = {
        stepNumber: outputStepNumber,
        response: outputResponse,
        toolCallsExecuted: [],
      };
      steps.push(outputStep);
      if (discardTurn(outputResponse)) {
        await emitStep(normalized.onStep, outputStep);
        yield { type: 'step.completed', step: outputStep };
        yield { type: 'run.completed', result: { finalResponse: outputResponse, steps, messages, usage, terminationReason: 'incomplete' } };
        return;
      }
      messages = [...messages, assistantMessage(outputResponse)];
      await emitStep(normalized.onStep, outputStep);
      yield { type: 'step.completed', step: outputStep };
      const output: unknown = parseStructuredText(preparedOutput, outputResponse.text, 'run');
      const result: RunResult<unknown> = {
        finalResponse: outputResponse,
        steps,
        messages,
        usage,
        terminationReason: 'completed',
        output,
      };
      yield { type: 'run.completed', result };
      return;
    }

    if (lastResponse === undefined) {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'Other',
        message: 'runStream: invariant violation — run exited without recording a response',
      });
    }
    const result: RunResult<unknown> = {
      finalResponse: lastResponse,
      steps,
      messages,
      usage,
      terminationReason: 'max_steps',
    };
    yield { type: 'run.completed', result };
  } catch (error) {
    if (isCancellation(error, callOptions.signal)) {
      const { data } = cancellationError(router, callOptions.signal, error);
      // Running out of time fails the run; only a cancellation cancels it.
      yield data.subkind === 'Timeout' ? { type: 'run.failed', error: data } : { type: 'run.cancelled', error: data };
      return;
    }
    const typed = extractRouterErrorData(error);
    if (typed !== undefined) {
      yield { type: 'run.failed', error: typed };
      return;
    }
    throw error;
  }
}

async function* streamModelStep(
  router: ChatLane,
  request: ChatRequest,
  callOptions: StreamCallOptions,
  stepNumber: number,
  phase: RunModelPhase
): AsyncGenerator<RunEvent, StreamedModelStep, void> {
  yield { type: 'model.started', stepNumber, phase };
  const iterator = router.stream(request, callOptions);
  const toolFragments = new Map<number, ToolFragments>();
  let exhausted = false;
  let failed = false;
  try {
    while (true) {
      const next = await iterator.next();
      if (next.done) {
        exhausted = true;
        const malformedToolCalls = malformedToolCallsFrom(toolFragments);
        if (next.value.finishReason === 'tool_calls' && toolFragments.size === 0 && next.value.toolCalls.length === 0) {
          malformedToolCalls.push({
            index: 0,
            reason: 'finishReason was tool_calls but no complete indexed tool call was emitted',
          });
        }
        return { response: next.value, malformedToolCalls };
      }
      accumulateToolFragment(toolFragments, next.value);
      yield { type: 'model.delta', stepNumber, phase, delta: next.value };
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // A caller that stops the run early, or a failure, leaves the model stream
    // open until it is returned, and with it whatever the call holds. A failed
    // cleanup, thrown or rejected, must not replace the step's own failure.
    if (!exhausted) {
      const closing = (async () => {
        await iterator.return?.(undefined as never);
      })();
      await (failed ? closing.catch(() => undefined) : closing);
    }
  }
}

interface StreamedModelStep {
  readonly response: ChatResponse;
  readonly malformedToolCalls: ReadonlyArray<MalformedToolCall>;
}

interface ToolFragments {
  id: string | undefined;
  name: string | undefined;
  argumentsBuffer: string;
}

interface MalformedToolCall {
  readonly index: number;
  readonly reason: string;
}

function accumulateToolFragment(target: Map<number, ToolFragments>, delta: ChatDelta): void {
  const fragment = delta.toolCallDelta;
  if (fragment === undefined) return;
  let current = target.get(fragment.index);
  if (current === undefined) {
    current = { id: undefined, name: undefined, argumentsBuffer: '' };
    target.set(fragment.index, current);
  }
  if (fragment.id !== undefined) current.id = fragment.id;
  if (fragment.name !== undefined) current.name = fragment.name;
  if (fragment.argumentsChunk !== undefined) current.argumentsBuffer += fragment.argumentsChunk;
}

function malformedToolCallsFrom(fragments: ReadonlyMap<number, ToolFragments>): MalformedToolCall[] {
  const malformed: MalformedToolCall[] = [];
  for (const [index, fragment] of [...fragments.entries()].sort(([a], [b]) => a - b)) {
    let argumentsValid = true;
    if (fragment.argumentsBuffer !== '') {
      try {
        JSON.parse(fragment.argumentsBuffer);
      } catch {
        argumentsValid = false;
      }
    }
    const missing: string[] = [];
    if (fragment.id === undefined) missing.push('id');
    if (fragment.name === undefined) missing.push('name');
    if (!argumentsValid) missing.push('valid JSON arguments');
    if (missing.length === 0) continue;
    malformed.push({
      index,
      reason: `indexed tool call ${index} is missing ${missing.join(', ')}`,
    });
  }
  return malformed;
}

function malformedToolError(malformed: MalformedToolCall): ConfigurationError {
  return new ConfigurationError({
    kind: 'Configuration',
    subkind: 'ProviderAuthorBug',
    message: `runStream: provider stream ended without a complete canonical tool call: ${malformed.reason}`,
  });
}

interface NormalizedRunStreamOptions {
  readonly messages: ReadonlyArray<Message>;
  readonly tools: ReadonlyArray<ToolDef>;
  readonly maxSteps: number;
  readonly outputSchema: ZodTypeAny | undefined;
  readonly outputSchemaName: string | undefined;
  readonly outputSchemaDescription: string | undefined;
  readonly onStep: RunOptions<ZodTypeAny>['onStep'];
  readonly requestOptions: RunRequestOptions;
  readonly callOptions: StreamCallOptions;
}

function normalizeRunStreamArgs(
  arg2: string | RunStreamOptions<ZodTypeAny>,
  arg3: RunStreamOptions<ZodTypeAny> | StreamCallOptions | undefined,
  arg4: StreamCallOptions | undefined
): NormalizedRunStreamOptions {
  if (typeof arg2 === 'string') {
    if (arg3 === undefined || !('tools' in arg3)) {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message: 'runStream: prompt-string form requires run options with tools as the third argument',
      });
    }
    if (arg3.messages !== undefined) {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message: 'runStream: cannot supply both a prompt string and messages in options',
      });
    }
    return normalizedOptions(arg3, [{ role: 'user', content: arg2 }], arg4 ?? {});
  }

  if (arg3 !== undefined && 'tools' in arg3) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'runStream: options-object form takes call options as the third argument',
    });
  }
  if (arg2.messages === undefined) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'runStream: options-object form requires messages, or use the prompt-string overload',
    });
  }
  return normalizedOptions(arg2, arg2.messages, arg3 ?? {});
}

function normalizedOptions(
  opts: RunStreamOptions<ZodTypeAny>,
  messages: ReadonlyArray<Message>,
  callOptions: StreamCallOptions
): NormalizedRunStreamOptions {
  const {
    tools,
    maxSteps = 10,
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

function assertNotCancelled(router: ChatLane, signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw cancellationError(router, signal);
}

function isCancellation(error: unknown, signal: AbortSignal | undefined): boolean {
  const typed = extractRouterErrorData(error);
  return (
    signal?.aborted === true ||
    (typed?.kind === 'Network' && typed.subkind === 'Abort')
  );
}

function cancellationError(router: ChatLane, signal?: AbortSignal, cause?: unknown): NetworkError {
  const subkind = signal?.aborted === true ? networkErrorSubkind(signal.reason, signal) : 'Abort';
  return new NetworkError({
    kind: 'Network',
    subkind,
    provider: router.provider,
    model: router.model ?? 'unknown',
    message: subkind === 'Timeout' ? 'runStream: timed out' : 'runStream: cancelled',
    ...(cause !== undefined || signal?.reason !== undefined ? { cause: cause ?? signal?.reason } : {}),
  });
}
