import type { ChatRequest, Message, Usage } from '../types.js';
import type { RouterErrorData } from '../errors.js';
import type { Route } from '../router.js';

// Privacy invariant: sinks never see prompts, tool arguments, or response
// text. Anything observable from a sink is metadata about the shape of
// the request, not its content.
/** Content-free description of a request's shape, safe to hand to sinks. */
export interface RequestSummary {
  /** Number of messages in the request. */
  readonly messageCount: number;
  /** True when the request declares at least one tool. */
  readonly hasTools: boolean;
  /** True when any message carries an image part. */
  readonly hasImages: boolean;
  /** True when the request sets reasoning options. */
  readonly hasReasoning: boolean;
  /** Number of declared tools. Absent when there are none. */
  readonly toolCount?: number;
}

/** Sent to sinks when a request is about to be sent to a provider. Not sent for cache hits. */
export interface RequestStartEvent {
  /** Id of the request, shared by every event for it. */
  readonly requestId: string;
  /** Name of the provider of the selected route. */
  readonly provider: string;
  /** Model in the request as sent, after the route's model and any pre-submit hooks are applied. */
  readonly model: string;
  /** Time the request started, as an ISO 8601 string. */
  readonly startedAt: string;
  /** Tags configured on the selected route. Absent when it has none. */
  readonly routeTags?: ReadonlyArray<string>;
  /** Shape of the request, with no prompt content. */
  readonly requestSummary: RequestSummary;
}

/** Reduces a request to a `RequestSummary`, dropping all content. */
export function summarizeRequest(req: ChatRequest): RequestSummary {
  const toolCount = req.tools?.length ?? 0;
  return {
    messageCount: req.messages.length,
    hasTools: toolCount > 0,
    hasImages: anyMessageHasImage(req.messages),
    hasReasoning: req.reasoning !== undefined,
    ...(toolCount > 0 ? { toolCount } : {}),
  };
}

function anyMessageHasImage(messages: ReadonlyArray<Message>): boolean {
  for (const m of messages) {
    if (m.role === 'tool') continue;
    const content = m.content;
    if (typeof content === 'string') continue;
    for (const part of content) {
      if (part.type === 'image') return true;
    }
  }
  return false;
}

/** Sent to sinks when a chat call succeeds, including when an `onCacheLookup` hook supplied the response. Not sent when an `onError` hook responded. */
export interface ResponseEvent {
  /** Id of the request. */
  readonly requestId: string;
  /** Name of the provider that produced the response. */
  readonly provider: string;
  /** Model reported on the response. */
  readonly model: string;
  /** Milliseconds from the start of the attempt to the response (for streams, until the stream completes). 0 when a cache hook supplied the response. */
  readonly durationMs: number;
  /** Absent means the upstream did not report usage; it is not a zero estimate. */
  readonly usage?: Usage;
  /** Native terminal semantics may be explicitly unknown. */
  readonly finishReason: string;
}

/** Sent to sinks when a route attempt fails. */
export interface ErrorEvent {
  /** Id of the request. */
  readonly requestId: string;
  /** Name of the provider that failed. */
  readonly provider: string;
  /** Model in the request as sent. */
  readonly model: string;
  /** Normalised error. Its message comes from the provider and is passed on unchanged. */
  readonly data: RouterErrorData;
  /** What a response the provider then reported as failed had already used. */
  readonly usage?: Usage;
}

/** Sent to sinks when the default handling retries a failed attempt on the same route. Not sent for an `onError` hook's `retry` decision. */
export interface RetryAttemptSinkEvent {
  /** Id of the request. */
  readonly requestId: string;
  /** Route that failed and will be retried. */
  readonly route: Route;
  /** Number of the upcoming attempt, counting from 1 for the first retry. */
  readonly attempt: number;
  /** Error that made the previous attempt fail. */
  readonly error: RouterErrorData;
  /** Delay in milliseconds before the next attempt starts. */
  readonly backoffMs: number;
}

/** Sent to sinks when a streaming call has been set up and is about to read from the provider. */
export interface StreamStartEvent {
  /** Id of the request. */
  readonly requestId: string;
  /** Name of the provider of the selected route. */
  readonly provider: string;
  /** Model in the request as sent. */
  readonly model: string;
  /** Time the stream started, as an ISO 8601 string. */
  readonly startedAt: string;
}

/** Sent to sinks for each delta delivered to the consumer, after chunk hooks. Carries sizes only, never text. */
export interface StreamChunkEvent {
  /** Id of the request. */
  readonly requestId: string;
  /** Name of the provider streaming the reply. */
  readonly provider: string;
  /** Model in the request as sent. */
  readonly model: string;
  /** Zero-based position of this delta in the stream. */
  readonly chunkIndex: number;
  /** Milliseconds since the stream started. */
  readonly elapsedMs: number;
  /** Characters of text in this delta. */
  readonly textDeltaChars: number;
  /** Characters of reasoning text in this delta. */
  readonly reasoningDeltaChars: number;
  /** Characters of tool-call arguments in this delta. */
  readonly toolArgumentDeltaChars: number;
  /** True when this delta carries a finish reason. */
  readonly hasFinishReason: boolean;
  /** True when this delta carries usage. */
  readonly hasUsage: boolean;
}

/** Sent to sinks when a stream closes, whether it finished, failed or was cancelled. */
export interface StreamEndEvent {
  /** Id of the request. */
  readonly requestId: string;
  /** Name of the provider that streamed the reply. */
  readonly provider: string;
  /** Model in the request as sent. */
  readonly model: string;
  /** Time from stream start to close, in milliseconds. */
  readonly durationMs: number;
  /** Number of deltas delivered to the consumer. */
  readonly chunkCount: number;
  /** Total characters of text delivered. */
  readonly textChars: number;
  /** Total characters of reasoning text delivered. */
  readonly reasoningChars: number;
  /** Total characters of tool-call arguments delivered. */
  readonly toolArgumentChars: number;
  /** Milliseconds until the first delta. Absent when none arrived. */
  readonly timeToFirstChunkMs?: number;
  /** Milliseconds until the first delta with text, reasoning or tool arguments. Absent when none arrived. */
  readonly timeToFirstTokenMs?: number;
  /** Error that ended the stream. Absent when it finished normally. */
  readonly error?: RouterErrorData;
}

/**
 * Observer of request activity. Every method is optional and may be async.
 * Sinks only observe: events carry request metadata rather than prompts or response text (error
 * messages come from the provider as given), they run concurrently, and anything they throw is
 * caught and logged, never reaching the caller.
 */
export interface Sink {
  /** Called when a request is about to be sent to a provider. Not called for cache hits. */
  onRequestStart?(event: RequestStartEvent): void | Promise<void>;
  /** Called when a chat call succeeds, or a stream completes with a response. */
  onResponse?(event: ResponseEvent): void | Promise<void>;
  /** Called when a route attempt fails, once per failed attempt. */
  onError?(event: ErrorEvent): void | Promise<void>;
  /** Called when the default handling retries a failed attempt on the same route. Not called for an `onError` hook's `retry` decision. */
  onRetryAttempt?(event: RetryAttemptSinkEvent): void | Promise<void>;
  /** Called when a stream starts, after the stream-start hooks have run. */
  onStreamStart?(event: StreamStartEvent): void | Promise<void>;
  /** Called for each delta delivered to the stream consumer. */
  onStreamChunk?(event: StreamChunkEvent): void | Promise<void>;
  /** Called once when a stream closes, including on error and cancellation. */
  onStreamEnd?(event: StreamEndEvent): void | Promise<void>;
}

// Test/observability seam for the suppressed-warning logger. Defaults to
// `console.warn`. Tests that exercise sink-throw or observer-throw paths
// swap this for a capturing function so `pnpm test` output isn't polluted
// by intentional suppressed-stack noise. Returns a restorer for hygiene.
//
// Used by both `safeSinkInvoke` (below) and `fanoutObservers`
// (`internal/runner-shared.ts`) — the "sink" name predates observers but
// the seam is shared because both swallow third-party-callback errors
// with the same shape (`[tokedex] <kind> threw — suppressed:`).
/** Receives the message and error of a suppressed sink or observer failure. */
export type SinkWarnLogger = (message: string, error: unknown) => void;
let _sinkWarnLogger: SinkWarnLogger = (message, error) => {
  // eslint-disable-next-line no-console
  console.warn(message, error);
};
// Invoker — always calls the CURRENT logger. Exported as a function (not
// a `let` binding) so consumers don't have to know about the module
// internals; `setSinkWarnLogger` still swaps the underlying ref.
/** Reports a suppressed callback error through the current warn logger. */
export function sinkWarn(message: string, error: unknown): void {
  _sinkWarnLogger(message, error);
}
/** Replaces the logger for suppressed sink and observer errors (default `console.warn`). Returns a function that restores the previous logger. */
export function setSinkWarnLogger(fn: SinkWarnLogger): () => void {
  const previous = _sinkWarnLogger;
  _sinkWarnLogger = fn;
  return () => {
    _sinkWarnLogger = previous;
  };
}

// Sinks are fire-and-forget. Errors are caught and routed through
// `sinkWarnLogger` (defaults to console.warn) — they never propagate
// into the user's request. onRetryAttempt and onStreamEnd observation
// errors are swallowed.
/** Calls every sink concurrently and awaits them all, logging and swallowing any error a sink throws. */
export async function safeSinkInvoke(
  sinks: ReadonlyArray<Sink>,
  invoke: (sink: Sink) => void | Promise<void>
): Promise<void> {
  await Promise.all(
    sinks.map(async (sink) => {
      try {
        await invoke(sink);
      } catch (e) {
        sinkWarn('[tokedex] sink threw — suppressed:', e);
      }
    })
  );
}

// Default sink: structured JSON to stdout. Consumes the `requestSummary`
// metadata, never the raw request — privacy is enforced at the event
// type, not at the sink.
/** Sink that writes one JSON line per event, using `opts.logger` or `console.log`. Logs request shape rather than prompts or response text, but provider error messages are logged as given. */
export function LoggingSink(
  opts: {
    readonly logger?: (line: string) => void;
  } = {}
): Sink {
  // `console.log` is universally available across Node/Deno/Bun/Workers
  // and adds the line terminator itself. Avoids depending on `process`
  // (not present in some Edge/Worker runtimes).
  const log = opts.logger ?? ((line: string) => console.log(line));
  return {
    onRequestStart(event) {
      log(
        JSON.stringify({
          event: 'request_start',
          requestId: event.requestId,
          provider: event.provider,
          model: event.model,
          startedAt: event.startedAt,
          routeTags: event.routeTags,
          requestSummary: event.requestSummary,
        })
      );
    },
    onResponse(event) {
      log(
        JSON.stringify({
          event: 'response',
          requestId: event.requestId,
          provider: event.provider,
          model: event.model,
          durationMs: event.durationMs,
          finishReason: event.finishReason,
          usage: event.usage,
        })
      );
    },
    onError(event) {
      log(
        JSON.stringify({
          event: 'error',
          requestId: event.requestId,
          provider: event.provider,
          model: event.model,
          error: event.data,
        })
      );
    },
    onRetryAttempt(event) {
      log(
        JSON.stringify({
          event: 'retry_attempt',
          requestId: event.requestId,
          attempt: event.attempt,
          backoffMs: event.backoffMs,
          error: event.error,
        })
      );
    },
    onStreamStart(event) {
      log(
        JSON.stringify({
          event: 'stream_start',
          requestId: event.requestId,
          provider: event.provider,
          model: event.model,
          startedAt: event.startedAt,
        })
      );
    },
    onStreamChunk(event) {
      log(
        JSON.stringify({
          event: 'stream_chunk',
          requestId: event.requestId,
          provider: event.provider,
          model: event.model,
          chunkIndex: event.chunkIndex,
          elapsedMs: event.elapsedMs,
          textDeltaChars: event.textDeltaChars,
          reasoningDeltaChars: event.reasoningDeltaChars,
          toolArgumentDeltaChars: event.toolArgumentDeltaChars,
          hasFinishReason: event.hasFinishReason,
          hasUsage: event.hasUsage,
        })
      );
    },
    onStreamEnd(event) {
      log(
        JSON.stringify({
          event: 'stream_end',
          requestId: event.requestId,
          provider: event.provider,
          model: event.model,
          durationMs: event.durationMs,
          chunkCount: event.chunkCount,
          textChars: event.textChars,
          reasoningChars: event.reasoningChars,
          toolArgumentChars: event.toolArgumentChars,
          timeToFirstChunkMs: event.timeToFirstChunkMs,
          timeToFirstTokenMs: event.timeToFirstTokenMs,
          error: event.error,
        })
      );
    },
  };
}
