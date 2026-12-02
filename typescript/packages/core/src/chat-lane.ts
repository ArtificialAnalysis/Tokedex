import type { TokedexRouter } from './router.js';
import type { ChatCallOptions } from './chat.js';
import type { StreamCallOptions } from './stream.js';
import type { ChatDelta, ChatRequest, ChatResponse } from './types.js';
import { chat } from './chat.js';
import { runStreamCall } from './internal/run-stream-call.js';

/**
 * The chat calls `structured`, `run` and `runStream` drive: one model, a
 * buffered call, and a stream whose return value is the final response. A
 * core router supplies one from its first route; a host serving compiled
 * authority supplies its own.
 */
export interface ChatLane {
  /** Names the provider in a cancellation error. */
  readonly provider: string;
  /** Model the lane calls; undefined when there is none. */
  readonly model: string | undefined;
  /** Runs a buffered chat call. */
  chat(request: ChatRequest, options?: ChatCallOptions): Promise<ChatResponse>;
  /** Streams a chat call; the generator's return value is the final response. */
  stream(request: ChatRequest, options?: StreamCallOptions): AsyncGenerator<ChatDelta, ChatResponse, void>;
}

/** Returns the chat lane for a core router, using its first route, or returns a lane unchanged. */
export function chatLane(source: TokedexRouter | ChatLane): ChatLane {
  if (!('routes' in source)) return source;
  const route = source.routes[0];
  return {
    provider: route?.provider.name ?? 'unknown',
    model: route?.model,
    chat: (request, options) => chat(source, request, options),
    stream: (request, options) => runStreamCall(source, request, options),
  };
}
