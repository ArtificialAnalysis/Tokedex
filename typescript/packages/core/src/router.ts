import type { Hooks } from './internal/hooks.js';
import type { LifecycleObserver } from './observers.js';
import type { ProviderClient } from './provider.js';
import type { Sink } from './internal/sinks.js';
import { DEFAULT_RETRY_POLICY, type RetryPolicy } from './internal/retry.js';
import { ConfigurationError } from './errors.js';
import { validateProviderCapabilities } from './internal/validate-provider.js';

/** One provider and model the router can send a request to. */
export interface Route {
  /** Client that performs the call. */
  readonly provider: ProviderClient;
  /** Model sent to the provider for this route. */
  readonly model: string;
  /** Stable deployment identity used for fail-closed continuation affinity. */
  readonly deploymentId?: string;
  /** Operation selected by compiled execution for this route. */
  readonly operationId?: string;
  /** Free-form labels for the route. */
  readonly tags?: ReadonlyArray<string>;
}

/** Configuration accepted by `createRouter`. */
export interface RouterConfig {
  /** Routes in priority order; at least one is required. */
  readonly routes: ReadonlyArray<Route>;
  /** Hooks that rewrite requests and responses or react to failures. */
  readonly hooks?: Hooks;
  /** Sinks that receive privacy-bounded request metadata. */
  readonly sinks?: ReadonlyArray<Sink>;
  /**
   * Read-only lifecycle observers — see {@link LifecycleObserver} +
   * {@link LifecycleEvent}. Observers see the FULL post-hook value at
   * each stage (requests, responses, deltas, errors). Keep them
   * in-process; the privacy-bounded counterpart for cross-boundary
   * shipping is `Sink`.
   */
  readonly observers?: ReadonlyArray<LifecycleObserver>;
  /** Overrides for the default retry policy. */
  readonly retries?: Partial<RetryPolicy>;
}

/**
 * TokedexRouter is plain readonly config — no class, no state. Serialize it,
 * ship it across worker boundaries. Functional, not class-based.
 *
 * AA-hosted intelligence config is owned by the
 * `aaRecovery()` hook factory, not the router. `keepRaw` lives on each
 * provider factory (e.g. `OpenAiOptions.keepRaw`) where the raw payload
 * originates.
 */
export interface TokedexRouter {
  /** Routes in priority order. */
  readonly routes: ReadonlyArray<Route>;
  /** Hooks with every list present, empty when none were configured. */
  readonly hooks: Required<
    Pick<
      Hooks,
      | 'onPreSubmit'
      | 'onCompletion'
      | 'onError'
      | 'onCacheLookup'
      | 'onRouteSelect'
      | 'onStreamStart'
      | 'onStreamTransform'
      | 'onChunk'
      | 'onStreamEnd'
      | 'onRetryAttempt'
    >
  >;
  /** Sinks that receive privacy-bounded request metadata. */
  readonly sinks: ReadonlyArray<Sink>;
  /** Lifecycle observers that see full requests and responses. */
  readonly observers: ReadonlyArray<LifecycleObserver>;
  /** Retry policy with the defaults applied. */
  readonly retries: RetryPolicy;
}

/** Builds a router from its config. Throws `ConfigurationError` when there are no routes or a `deploymentId` is empty or repeated. */
export function createRouter(config: RouterConfig): TokedexRouter {
  if (config.routes.length === 0) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'createRouter: routes must contain at least one Route',
    });
  }
  const deploymentIds = new Set<string>();
  for (const route of config.routes) {
    if (route.deploymentId !== undefined) {
      if (route.deploymentId.trim().length === 0) {
        throw new ConfigurationError({
          kind: 'Configuration',
          subkind: 'InvalidConfig',
          message: 'createRouter: route deploymentId must be non-empty when provided',
        });
      }
      if (deploymentIds.has(route.deploymentId)) {
        throw new ConfigurationError({
          kind: 'Configuration',
          subkind: 'InvalidConfig',
          message: `createRouter: duplicate route deploymentId "${route.deploymentId}"`,
        });
      }
      deploymentIds.add(route.deploymentId);
    }
    validateProviderCapabilities(route.provider);
  }
  const h = config.hooks ?? {};
  const router: TokedexRouter = {
    routes: config.routes,
    hooks: {
      onPreSubmit: h.onPreSubmit ?? [],
      onCompletion: h.onCompletion ?? [],
      onError: h.onError ?? [],
      onCacheLookup: h.onCacheLookup ?? [],
      onRouteSelect: h.onRouteSelect ?? [],
      onStreamStart: h.onStreamStart ?? [],
      onStreamTransform: h.onStreamTransform ?? [],
      onChunk: h.onChunk ?? [],
      onStreamEnd: h.onStreamEnd ?? [],
      onRetryAttempt: h.onRetryAttempt ?? [],
    },
    sinks: config.sinks ?? [],
    observers: config.observers ?? [],
    retries: { ...DEFAULT_RETRY_POLICY, ...(config.retries ?? {}) },
  };
  return router;
}
