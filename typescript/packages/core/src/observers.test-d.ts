// Type-only test: LifecycleEvent's discriminated union narrows per stage.
// If the discriminant breaks (e.g. stage made optional, payload fields
// shuffled between stages), this file stops compiling.

import type { ChatDelta, ChatRequest, ChatResponse } from './types.js';
import type { CanonicalResponseRequest, ModelInvocationResult, ModelStreamEvent } from './ir/types.js';
import type { Route } from './router.js';
import type { RouterErrorData } from './errors.js';
import type { LifecycleEvent, LifecycleObserver, RouterLifecycleEvent } from './observers.js';

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _narrowing: LifecycleObserver = (event) => {
  switch (event.stage) {
    case 'route-select': {
      // Should narrow to { stage: 'route-select'; route: Route; ...base }
      const route: Route = event.route;
      void route;
      return;
    }
    case 'cache-lookup': {
      const response: ChatResponse = event.response;
      void response;
      return;
    }
    case 'pre-submit': {
      const request: ChatRequest = event.request;
      void request;
      return;
    }
    case 'stream-start': {
      // No extra payload beyond base.
      return;
    }
    case 'chunk': {
      const delta: ChatDelta = event.delta;
      void delta;
      return;
    }
    case 'stream-end': {
      return;
    }
    case 'completion': {
      const response: ChatResponse = event.response;
      const durationMs: number = event.durationMs;
      void response;
      void durationMs;
      return;
    }
    case 'error': {
      const error: RouterErrorData = event.error;
      const durationMs: number = event.durationMs;
      void error;
      void durationMs;
      return;
    }
    case 'retry-attempt': {
      const error: RouterErrorData = event.error;
      const backoffMs: number = event.backoffMs;
      void error;
      void backoffMs;
      return;
    }
  }
};

// Base fields are present on every variant — pulled out before the switch
// without needing to narrow first. Load-bearing test for the
// "pre-flattened base" design call.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _baseAccess: LifecycleObserver = (event) => {
  const providerName: string = event.providerName;
  const model: string = event.model;
  const attempt: number = event.attempt;
  const requestId: string = event.requestId;
  const at: string = event.at;
  void providerName;
  void model;
  void attempt;
  void requestId;
  void at;
};

// Bad payload access — uncommenting these lines SHOULD break the build,
// proving the discriminated-union narrowing is load-bearing.
//
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _wrongPayload: LifecycleObserver = (event) => {
  if (event.stage === 'route-select') {
    // @ts-expect-error — `request` does not exist on the route-select variant
    const _x: ChatRequest = event.request;
    void _x;
  }
  if (event.stage === 'stream-end') {
    // @ts-expect-error — stream-end has no `delta` field
    const _y: ChatDelta = event.delta;
    void _y;
  }
};

// Stage strings are typed as the union literal — typos caught at compile.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _stageLiteralCheck: LifecycleEvent['stage'] = 'route-select';

// Canonical-aware observers opt into both protocol variants explicitly. A
// broad observer remains assignable to RouterConfig's legacy-default slot.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _canonicalNarrowing: LifecycleObserver<RouterLifecycleEvent> = (event) => {
  if (!('protocol' in event)) return;
  if (event.stage === 'pre-submit') {
    const request: CanonicalResponseRequest = event.request;
    void request;
  }
  if (event.stage === 'chunk') {
    const streamEvent: ModelStreamEvent = event.event;
    void streamEvent;
  }
  if (event.stage === 'completion') {
    const result: ModelInvocationResult = event.result;
    void result;
  }
};

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _canonicalObserverInLegacyDefaultSlot: LifecycleObserver = _canonicalNarrowing;
