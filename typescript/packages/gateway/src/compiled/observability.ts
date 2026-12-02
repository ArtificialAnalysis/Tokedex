import type { CanonicalResponse, CanonicalStreamEvent, ModelInvocationResult, ModelStreamEvent } from '@tokedex/core/ir';
import { extractRouterErrorData, type LifecycleObserver, type ProviderErrorData, type RouterLifecycleEvent, type Sink, type Usage } from '@tokedex/core';
import { createSettlementClock, isSettlementEvent, type SettlementClock } from '../pricing/price-usage.js';

export interface CompiledRequestObservation {
  readonly observer: LifecycleObserver<RouterLifecycleEvent>;
  complete(result: ModelInvocationResult): void;
  /** A streamed call's terminal, at the packet that ends it. */
  completeResponse(response: CanonicalResponse): void;
  fail(error: unknown): void;
  cancel(): void;
  hasProviderIdentity(): boolean;
  /** The request the latest attempt dispatched, as its pre-submit carried it. */
  dispatchedRequest(): unknown;
  /** When the latest attempt settled; undefined until it ends. */
  settledAt(): number | undefined;
  /** The deployment the latest attempt was dispatched on, as the route-select before its pre-submit named it; undefined when none did. */
  dispatchedDeploymentId(): string | undefined;
}

function invoke(sinks: readonly Sink[], call: (sink: Sink) => void | Promise<void>): void {
  for (const sink of sinks) {
    try {
      const pending = call(sink);
      if (pending !== undefined) void pending.catch(() => undefined);
    } catch { /* observation never changes execution */ }
  }
}

interface StreamCounts {
  chunks: number;
  text: number;
  reasoning: number;
  tool: number;
  firstChunkAt?: number;
}

// The per-chunk sizes the legacy lifecycle bridge reports for the same
// canonical events. Sinks see counts only, never text.
function chunkSizes(event: ModelStreamEvent): { readonly text: number; readonly reasoning: number; readonly tool: number; readonly usage: boolean } | undefined {
  const canonical = event.event as CanonicalStreamEvent | { readonly type: 'invocation.completed' };
  switch (canonical.type) {
    case 'response.output_text.delta':
      return canonical.delta === undefined ? undefined : { text: canonical.delta.length, reasoning: 0, tool: 0, usage: false };
    case 'response.reasoning_text.delta':
    case 'response.reasoning_summary_text.delta':
      return canonical.delta === undefined ? undefined : { text: 0, reasoning: canonical.delta.length, tool: 0, usage: false };
    case 'response.function_call_arguments.delta':
    case 'response.custom_tool_call_input.delta':
      return canonical.delta === undefined ? undefined : { text: 0, reasoning: 0, tool: canonical.delta.length, usage: false };
    case 'response.completed':
    case 'response.incomplete':
      return canonical.response.usage == null ? undefined : { text: 0, reasoning: 0, tool: 0, usage: true };
    default:
      return undefined;
  }
}

/**
 * The Engine supplies real provider/model/attempt data. The gateway holds the
 * successful terminal until its continuation write has committed.
 */
export function createCompiledRequestObservation(sinks: readonly Sink[], trace: LifecycleObserver<RouterLifecycleEvent> | undefined, settlementClock: SettlementClock = createSettlementClock(Date.now)): CompiledRequestObservation {
  let identity: { requestId: string; provider: string; model: string } | undefined;
  let attempt: Omit<Extract<RouterLifecycleEvent, { readonly protocol: 'responses'; readonly stage: 'pre-submit' }>, 'request' | 'stage' | 'at'> | undefined;
  let dispatched: unknown;
  let settlementTime: (() => number) | undefined;
  let settledAt: number | undefined;
  let selectedDeploymentId: string | undefined;
  let dispatchedDeploymentId: string | undefined;
  let closed = false;
  let startedAt: number | undefined;
  let stream: StreamCounts | undefined;
  const observer: LifecycleObserver<RouterLifecycleEvent> = (event) => {
    if (!('protocol' in event) || event.protocol !== 'responses') return;
    if (isSettlementEvent(event)) settledAt ??= settlementTime?.();
    // The gateway may have already terminally recorded a client cancellation or
    // persistence failure. Core then observes the aborted attempt; do not
    // create a second terminal span from that trailing lifecycle error.
    if (event.stage === 'error' && closed) return;
    // Nor do core's trailing events after the terminal reach the trace
    // observer, which would otherwise open an entry for the finished request
    // that nothing closes. A retry's and the next attempt's events do.
    if (!closed || !TRAILING_STAGES.has(event.stage)) invokeObserver(trace, event);
    if (event.stage === 'route-select') {
      selectedDeploymentId = event.route.deploymentId;
    } else if (event.stage === 'pre-submit') {
      const { request: _request, stage: _stage, at: _at, ...base } = event;
      attempt = base;
      identity = { requestId: event.requestId, provider: event.providerName, model: event.model };
      dispatched = event.request;
      settlementTime = settlementClock(event);
      settledAt = undefined;
      // A route-select names only the attempt that follows it, as the spend meter reads it.
      dispatchedDeploymentId = selectedDeploymentId;
      selectedDeploymentId = undefined;
      closed = false;
      startedAt = Date.now();
      const input = Array.isArray(event.request.input) ? event.request.input : [event.request.input];
      invoke(sinks, (value) => value.onRequestStart?.({ requestId: event.requestId, provider: event.providerName, model: event.model, startedAt: event.at, requestSummary: { messageCount: input.length, hasTools: (event.request.tools?.length ?? 0) > 0, hasImages: input.some((item) => typeof item === 'object' && item !== null && 'type' in item && item.type === 'message' && 'content' in item && Array.isArray(item.content) && item.content.some((part: { readonly type?: unknown }) => part.type === 'input_image')), hasReasoning: event.request.reasoning !== undefined } }));
    } else if (event.stage === 'error') {
      settledAt ??= settlementTime?.();
      closed = true;
      invoke(sinks, (value) => value.onError?.({ requestId: event.requestId, provider: event.providerName, model: event.model, data: event.error }));
    } else if (event.stage === 'completion') {
      settledAt ??= settlementTime?.();
    } else if (event.stage === 'stream-start' && identity !== undefined) {
      stream = { chunks: 0, text: 0, reasoning: 0, tool: 0 };
      invoke(sinks, (value) => value.onStreamStart?.({ requestId: event.requestId, provider: event.providerName, model: event.model, startedAt: new Date(startedAt ?? Date.now()).toISOString() }));
    } else if (event.stage === 'chunk' && stream !== undefined) {
      const sizes = chunkSizes(event.event);
      if (sizes === undefined) return;
      const counts = stream;
      const now = Date.now();
      counts.firstChunkAt ??= now;
      counts.chunks += 1;
      counts.text += sizes.text;
      counts.reasoning += sizes.reasoning;
      counts.tool += sizes.tool;
      invoke(sinks, (value) => value.onStreamChunk?.({
        requestId: event.requestId, provider: event.providerName, model: event.model, chunkIndex: counts.chunks - 1,
        elapsedMs: now - (startedAt ?? now), textDeltaChars: sizes.text, reasoningDeltaChars: sizes.reasoning, toolArgumentDeltaChars: sizes.tool,
        hasFinishReason: false, hasUsage: sizes.usage,
      }));
    } else if (event.stage === 'stream-end' && stream !== undefined) {
      const counts = stream;
      stream = undefined;
      invoke(sinks, (value) => value.onStreamEnd?.({
        requestId: event.requestId, provider: event.providerName, model: event.model,
        durationMs: startedAt === undefined ? 0 : Math.max(Date.now() - startedAt, 0),
        chunkCount: counts.chunks, textChars: counts.text, reasoningChars: counts.reasoning, toolArgumentChars: counts.tool,
        ...(counts.firstChunkAt === undefined || startedAt === undefined ? {} : { timeToFirstChunkMs: counts.firstChunkAt - startedAt }),
      }));
    }
  };
  const terminal = (response: CanonicalResponse | undefined, usage: CanonicalResponse['usage']): void => {
    if (closed || identity === undefined) return;
    settledAt ??= settlementTime?.();
    closed = true;
    const recorded = sinkUsage(usage);
    // A response its provider reports as failed is a failed call, whatever
    // HTTP status carried it to the client. What it used still counts.
    if (response?.status === 'failed') {
      const data = failedResponseError(response, identity);
      invoke(sinks, (value) => value.onError?.({ requestId: identity!.requestId, provider: identity!.provider, model: identity!.model, data, ...(recorded === undefined ? {} : { usage: recorded }) }));
      return;
    }
    invoke(sinks, (value) => value.onResponse?.({ requestId: identity!.requestId, provider: identity!.provider, model: identity!.model, durationMs: startedAt === undefined ? 0 : Math.max(Date.now() - startedAt, 0), finishReason: response?.termination?.reason ?? 'unknown', ...(recorded === undefined ? {} : { usage: recorded }) }));
  };
  return {
    observer,
    complete(result) { terminal(result.responses[0], result.invocation?.usage ?? result.responses[0]?.usage); },
    completeResponse(response) {
      // Core reports a stream's completion only after its terminal packet, when
      // the record is already closed, so the trace takes it from the response
      // the client got: its tool calls and, under capture, its text.
      if (!closed && attempt !== undefined) {
        invokeObserver(trace, { ...attempt, at: new Date().toISOString(), stage: 'completion', result: { responses: [response], coordinates: [] }, durationMs: startedAt === undefined ? 0 : Math.max(Date.now() - startedAt, 0) });
      }
      terminal(response, response.usage);
    },
    fail(error) {
      if (closed || identity === undefined) return;
      settledAt ??= settlementTime?.();
      closed = true;
      const data = extractRouterErrorData(error) ?? { kind: 'Configuration', subkind: 'Other', message: 'gateway terminal commit failed' } as const;
      invoke(sinks, (value) => value.onError?.({ requestId: identity!.requestId, provider: identity!.provider, model: identity!.model, data }));
    },
    cancel() {
      if (closed || identity === undefined) return;
      settledAt ??= settlementTime?.();
      closed = true;
      invoke(sinks, (value) => value.onError?.({ requestId: identity!.requestId, provider: identity!.provider, model: identity!.model, data: { kind: 'Network', subkind: 'Abort', provider: identity!.provider, model: identity!.model, message: 'client cancelled compiled stream' } }));
    },
    hasProviderIdentity() { return identity !== undefined; },
    dispatchedRequest: () => dispatched,
    settledAt: () => settledAt,
    dispatchedDeploymentId: () => dispatchedDeploymentId,
  };
}

function failedResponseError(response: CanonicalResponse, identity: { readonly provider: string; readonly model: string }): ProviderErrorData {
  return {
    kind: 'Provider',
    subkind: 'ServerError',
    provider: identity.provider,
    model: identity.model,
    message: response.error?.message ?? 'the provider reported the response failed',
    ...(response.error?.code === undefined ? {} : { providerCode: response.error.code }),
  };
}

// The two usage shapes agree on the three required scalars, so a canonical
// Usage is assignable to the sink's without the detail buckets ever arriving.
function sinkUsage(usage: CanonicalResponse['usage']): Usage | undefined {
  if (usage === undefined || usage === null) return undefined;
  const cachedInputTokens = usage.inputTokensDetails?.cachedTokens;
  const cacheCreationInputTokens = usage.inputTokensDetails?.cacheWriteTokens;
  const reasoningOutputTokens = usage.outputTokensDetails?.reasoningTokens;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheCreationInputTokens === undefined ? {} : { cacheCreationInputTokens }),
    ...(reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens }),
  };
}

// What core emits after an attempt's terminal: its stream end and completion.
const TRAILING_STAGES: ReadonlySet<string> = new Set(['stream-end', 'completion']);

function invokeObserver(observer: LifecycleObserver<RouterLifecycleEvent> | undefined, event: RouterLifecycleEvent): void {
  try { observer?.(event); } catch { /* observation never changes execution */ }
}
