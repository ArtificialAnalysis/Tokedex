import type { ChatCallOptions, ChatDelta, ChatRequest, ChatResponse, LifecycleObserver, RouterLifecycleEvent } from '@tokedex/core';
import type { CanonicalResponse, CanonicalResponseRequest, CanonicalStreamEvent, ContinuationLeaseStore, FidelityDecision, SensitiveValueResolver } from '@tokedex/core/ir';
import type { ReservableResponseContinuationStore, PublicToolReplayStore } from '@tokedex/engine';

export interface EngineClientOptions {
  readonly authority?: unknown;
  readonly credentials?: Readonly<Record<string, string | undefined>> | ((name: string) => string | undefined);
  readonly fetch?: typeof fetch;
  readonly documentFetch?: typeof fetch;
  readonly now?: () => number;
  readonly observer?: LifecycleObserver<RouterLifecycleEvent>;
  readonly continuation?: { readonly store?: ReservableResponseContinuationStore; readonly leaseStore?: ContinuationLeaseStore; readonly toolStore?: PublicToolReplayStore; readonly ownerKey?: string; readonly ttlMs?: number };
  readonly customModels?: readonly { readonly model: string; readonly baseUrl: string; readonly protocol: 'openai.chat-completions' | 'openai.responses' | 'anthropic.messages'; readonly upstreamModel?: string; readonly listed?: boolean; readonly apiKey?: string | (() => string); readonly messages?: { readonly apiVersion: string; readonly maxOutputTokens: number } }[];
}
export interface EngineCallOptions extends ChatCallOptions {
  readonly secrets?: SensitiveValueResolver;
  readonly onFidelityDecision?: (decision: FidelityDecision) => void;
}
export interface EngineClient {
  respond(request: CanonicalResponseRequest, options?: EngineCallOptions): Promise<CanonicalResponse>;
  streamResponse(request: CanonicalResponseRequest, options?: EngineCallOptions): AsyncIterable<CanonicalStreamEvent>;
  chat(request: ChatRequest, options?: EngineCallOptions): Promise<ChatResponse>;
  streamChat(request: ChatRequest, options?: EngineCallOptions): AsyncIterable<ChatDelta>;
}
export function createEngineClient(options?: EngineClientOptions): EngineClient;
