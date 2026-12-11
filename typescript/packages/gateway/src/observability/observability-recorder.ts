import type { LifecycleEvent, LifecycleObserver, RequestSummary, RouterLifecycleEvent, Sink, Usage } from '@tokedex/core';
import { isCandidateModelStreamEvent } from '@tokedex/core/ir';
import { MAX_CREDENTIAL_TOKEN_LENGTH } from '@tokedex/ports/gateway-credentials';
import type { ProviderKeyAttemptRecord } from '../logging/logger.js';
import type { CanonicalResponseRequest, ModelInvocationResult, ModelStreamEvent } from '@tokedex/core/ir';
import {
  createArizeOtelDrain,
  createBraintrustOtelDrain,
  createDatadogOtelDrain,
  createGalileoOtelDrain,
  createHoneycombOtelDrain,
  createLangfuseOtelDrain,
  createLangSmithOtelDrain,
  createNewRelicOtelDrain,
  createOtelHttpDrain,
  createSignozOtelDrain,
  createWeaveOtelDrain,
  otelPayloadForCall,
  otelPayloadForGatewayRequestOutcome,
  otelPayloadForBatchRequestOutcome,
  type OtelAttribution,
  type OtelDrain,
  type OtelGatewayRequestOutcome,
  type OtelBatchRequestOutcome,
  type OtelSession,
  type SignozOtelDrainOptions,
  type SignozRegion,
} from './otel.js';
import { fingerprintWithInstallKey } from '../fingerprint-key.js';
import { structuredErrorFields } from './error-fields.js';
import { serverTextCaptureFromEnv } from './text-capture.js';
import { billedKey, costCall, usdFromNano } from '../pricing/price-usage.js';
import type { PricedUsage } from '@tokedex/provider-configuration/pricing';
import { withCacheTtl } from '../pricing/cache-ttl.js';
import type { BilledAttempt, PriceKey, Pricer } from '../pricing/types.js';
import { consoleOtelIngestHeadersFromEnv, consoleOtlpEndpointFromBase, normalizeOtlpTraceEndpoint, parseOtelHeaders } from './otel-config.js';

export { CONSOLE_OTLP_INGEST_TOKEN_HEADER } from './otel-config.js';

export interface ConsoleOtelEnvConfig {
  readonly name: 'tokedex-console';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * A span's cost comes from the pricing function the budget ledger uses
 * (operator overrides over the compiled catalogue), so the two always agree.
 */
export interface ObservabilityPricing {
  readonly pricer: Pricer;
  /**
   * The gateway's captured settlement instant, in epoch milliseconds, shared
   * with the ledger. A call without one carries no cost.
   */
  readonly settledAt: () => number | undefined;
  /** What the call that ended is priced by, read when it ends; the span's provider and model when absent or undefined. */
  readonly key?: () => PriceKey | undefined;
  /**
   * The attempts a provider billed within the call, read when it ends;
   * undefined when the call is its own one billed attempt. Each is priced at
   * its own model on the call's ProviderApi, as the ledger charges them.
   */
  readonly billedAttempts?: () => readonly BilledAttempt[] | undefined;
  /**
   * What the call was dispatched on, with its deployment, read when it ends:
   * the call at `key`'s model and each billed attempt at its own are priced
   * from it, the deployment's own price only at the model that deployment
   * serves. `key` when absent or undefined.
   */
  readonly dispatchedKey?: () => PriceKey | undefined;
  /** The hosted tool calls the call made, read when it ends; charged on its last billed attempt, as the ledger charges them. */
  readonly hostedCalls?: () => PricedUsage['toolCalls'];
  /** The longest cache TTL the request that ended dispatched, read when it ends; a write no report attributes to a TTL is priced at it, on every billed attempt. */
  readonly cacheTtlSeconds?: () => number | undefined;
}

export interface RequestSession {
  readonly id: string;
  readonly source: 'header' | 'claude-code' | 'codex' | 'opencode' | 'grok-build' | 'mistral-vibe' | 'mirror' | 'kimi-code' | 'goose' | 'litellm' | 'helicone' | 'session-header' | 'fingerprint';
  readonly clientTrajectoryId: string;
}

/** A call's session fields, for the records a drain receives. */
export function sessionFields(session: RequestSession | undefined): OtelSession {
  return session === undefined ? {} : { sessionId: session.id, sessionSource: session.source, clientTrajectoryId: session.clientTrajectoryId };
}

export interface ObservabilityRequestContext {
  /** Exported span attributes only; not an embedded trace storage field. */
  readonly providerKeyAttempts?: () => readonly ProviderKeyAttemptRecord[];
  readonly endpoint: 'chat_completions' | 'responses' | 'messages' | 'direct';
  readonly agentName?: string;
  readonly trajectoryId?: string;
  readonly traceId?: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly traceEnabled?: boolean;
  readonly captureText?: boolean;
  /** Request-local redaction capability. Only sanitized values enter a drain. */
  readonly redactCredential?: (value: unknown) => unknown;
  readonly tags?: ReadonlyArray<string>;
  readonly keyHash?: string;
  readonly keyLabel?: string;
  /**
   * The key the request was attributed to, with user management on: set only
   * from the principal `authenticate` resolved, never from a header, and
   * absent with user management off, so such a span carries no new attribute.
   */
  readonly attribution?: OtelAttribution;
  /**
   * The session the request was grouped into: the client's own session id,
   * namespaced by the key that authenticated the request. The embedded store
   * files the trace under `id`; OTLP keeps the client's trajectory.
   */
  readonly session?: RequestSession;
  /** Without it a span carries no cost. */
  readonly pricing?: ObservabilityPricing;
}

export interface GatewayObservability {
  sinkFor(context: ObservabilityRequestContext): Sink | undefined;
  observerFor?(context: ObservabilityRequestContext): LifecycleObserver<RouterLifecycleEvent> | undefined;
  /** Records a providerless admission outcome when the existing trace decision permits it. */
  recordGatewayRequestOutcome?(context: ObservabilityRequestContext, outcome: OtelGatewayRequestOutcome, requestedModel?: string): void | Promise<void>;
  /** Metadata only; raw Batch bodies and result streams never enter canonical inference sinks. */
  recordBatchRequestOutcome?(context: ObservabilityRequestContext, outcome: OtelBatchRequestOutcome): void | Promise<void>;
}

export interface ObservabilityRecorderOptions {
  readonly now?: () => Date;
  readonly serviceName?: string;
  readonly otelDrains?: ReadonlyArray<OtelDrain>;
  readonly otelResourceAttributes?: Readonly<Record<string, string | number | boolean | ReadonlyArray<string | number | boolean>>>;
  // Best-effort sink for OTLP delivery failures. A drain throwing (e.g. a
  // non-2xx OTLP response) must never affect gateway traffic, but it must NOT be
  // silent either — operators need a signal that spans are being dropped.
  // Defaults to `console.warn`; tests inject a capturing logger.
  readonly warn?: (message: string, error: unknown) => void;
  // The server-side text-capture switch (`TOKEDEX_OBSERVABILITY_TEXT_CAPTURE`).
  // A request's `x-tokedex-trace-text` opt-in captures text only when this is on, for
  // every drain alike. Defaults off.
  readonly serverTextCapture?: boolean;
}

type ObservabilityIngestEvent =
  | (OtelAttribution & {
      readonly type: 'call_start';
      readonly requestId: string;
      readonly trajectoryId: string;
      readonly traceId?: string;
      readonly projectId?: string;
      readonly projectName?: string;
      readonly endpoint: ObservabilityRequestContext['endpoint'];
      readonly agentName?: string;
      readonly provider: string;
      readonly model: string;
      readonly startedAt: string;
      readonly keyHash?: string;
      readonly keyLabel?: string;
      readonly tags: ReadonlyArray<string>;
      readonly requestSummary: RequestSummary;
      readonly captureText: boolean;
    })
  | {
      readonly type: 'call_end';
      readonly providerKeyAttempts?: readonly ProviderKeyAttemptRecord[];
      readonly requestId: string;
      readonly endedAt: string;
      readonly durationMs: number;
      readonly finishReason: string;
      readonly usage?: Usage;
      readonly costUsd?: number;
      readonly unpricedModels?: ReadonlyArray<string>;
    }
  | {
      readonly type: 'call_error';
      readonly providerKeyAttempts?: readonly ProviderKeyAttemptRecord[];
      readonly requestId: string;
      readonly endedAt: string;
      readonly error: unknown;
      readonly usage?: Usage;
      readonly costUsd?: number;
      readonly unpricedModels?: ReadonlyArray<string>;
    }
  | {
      readonly type: 'trace_event';
      readonly requestId: string;
      readonly trajectoryId: string;
      readonly at: string;
      readonly stage: LifecycleEvent['stage'];
      readonly provider: string;
      readonly model: string;
      readonly data?: unknown;
    };

interface ActiveCall {
  // Optional because the core fires the `pre-submit` / `route-select` OBSERVER
  // events BEFORE the sink's `onRequestStart` (run-call.ts / run-stream-call.ts).
  // The observer lazily creates the entry to capture those early trace events;
  // `start` is filled in once `onRequestStart` fires (always before any terminal
  // export). `exportOtel` guards on it.
  start?: Extract<ObservabilityIngestEvent, { readonly type: 'call_start' }>;
  readonly traceEvents: Array<Extract<ObservabilityIngestEvent, { readonly type: 'trace_event' }>>;
  redactedContent?: boolean;
  streamTails?: Map<string, string>;
}

function sanitizeTraceValue(context: ObservabilityRequestContext, value: unknown): unknown {
  try {
    return context.redactCredential === undefined ? value : context.redactCredential(value);
  } catch {
    // An uninspectable value must not reach either storage or an exporter.
    return undefined;
  }
}

function sanitizeTraceRecord<Value extends object>(context: ObservabilityRequestContext, value: Value): Value | undefined {
  const sanitized = sanitizeTraceValue(context, value);
  return typeof sanitized === 'object' && sanitized !== null ? sanitized as Value : undefined;
}

function checkStreamFragment(context: ObservabilityRequestContext, call: ActiveCall, event: RouterLifecycleEvent): void {
  if (context.redactCredential === undefined || call.redactedContent === true || event.stage !== 'chunk' || !('protocol' in event) || event.protocol !== 'responses') return;
  const packet = event.event;
  const chunk = packet.event;
  if (!isCandidateModelStreamEvent(packet) || !('delta' in chunk) || typeof chunk.delta !== 'string') return;
  const channel = JSON.stringify([packet.responseIndex, chunk.type, 'outputIndex' in chunk ? chunk.outputIndex : null,
    'contentIndex' in chunk ? chunk.contentIndex : null, 'summaryIndex' in chunk ? chunk.summaryIndex : null]);
  const tails = call.streamTails ??= new Map<string, string>();
  const adjacent = { text: (tails.get(channel) ?? '') + chunk.delta };
  if (sanitizeTraceValue(context, adjacent) !== adjacent) {
    call.redactedContent = true;
    tails.clear();
  } else {
    // A token and its JSON-escaped spelling both fit within this look-behind.
    tails.set(channel, adjacent.text.slice(-(MAX_CREDENTIAL_TOKEN_LENGTH * 2 - 1)));
  }
}

export function createObservabilityRecorder(options: ObservabilityRecorderOptions): GatewayObservability {
  const now = options.now ?? (() => new Date());
  const serverTextCapture = options.serverTextCapture === true;
  const active = new Map<string, ActiveCall>();
  const warn =
    options.warn ??
    ((message: string, error: unknown): void => {
      // eslint-disable-next-line no-console
      console.warn(message, error);
    });

  // Get-or-create the per-request entry. The pre-submit observer can run before
  // `onRequestStart`, so either side may be the first to touch a requestId; both
  // funnel through here so neither clobbers the other's accumulated state.
  function ensureActive(requestId: string): ActiveCall {
    const existing = active.get(requestId);
    if (existing !== undefined) return existing;
    const created: ActiveCall = { traceEvents: [] };
    active.set(requestId, created);
    return created;
  }

  async function exportOtel(
    context: ObservabilityRequestContext,
    activeCall: ActiveCall | undefined,
    terminal: Extract<ObservabilityIngestEvent, { readonly type: 'call_end' | 'call_error' }>
  ): Promise<void> {
    const drains = options.otelDrains ?? [];
    if (activeCall === undefined || activeCall.start === undefined || drains.length === 0) return;
    const start = activeCall.start;
    const call = sanitizeTraceRecord(context, {
      start,
      terminal: terminal.type === 'call_error' ? {
        ...terminal,
        error: sanitizeTraceValue(context, inspectableError(terminal.error)),
      } : terminal,
      // A model may echo a captured credential across multiple stream deltas.
      // Keep the event timeline and the scrubbed final text, but withhold those
      // interim payloads when captured content needed redaction.
      traceEvents: activeCall.redactedContent === true ? activeCall.traceEvents.map((event) => {
        if (event.stage !== 'chunk') return event;
        const { data: _data, ...metadata } = event;
        return metadata;
      }) : activeCall.traceEvents,
    });
    if (call === undefined) return;
    await Promise.all(
      drains.map(async (drain) => {
        try {
          await drain.export(
            otelPayloadForCall(
              call,
              {
                ...(options.serviceName !== undefined ? { serviceName: options.serviceName } : {}),
                resourceAttributes: {
                  ...(options.otelResourceAttributes ?? {}),
                  ...(drain.resourceAttributes ?? {}),
                },
              }
            ),
            call
          );
        } catch (error) {
          // Recorder delivery must never affect gateway traffic — swallow so the
          // request is unaffected — but surface a warning so a dropped export
          // (e.g. a non-2xx OTLP response) isn't observably silent.
          warn(`[tokedex] OTLP drain "${drain.name ?? 'otlp'}" export failed — span dropped`, error);
        }
      })
    );
  }

  return {
    recordBatchRequestOutcome(context, outcome) {
      if (context.traceEnabled === false) return;
      const call = sanitizeTraceRecord(context, outcome);
      if (call === undefined) return;
      for (const drain of options.otelDrains ?? []) {
        try {
          // Embedded inference storage has no Batch job/usage contract. Export metadata via OTLP only.
          const pending = drain.export(otelPayloadForBatchRequestOutcome(call, {
            ...(options.serviceName === undefined ? {} : { serviceName: options.serviceName }),
            resourceAttributes: { ...options.otelResourceAttributes, ...drain.resourceAttributes },
          }));
          if (pending !== undefined) void pending.catch((error) => warn(`[tokedex] OTLP drain "${drain.name ?? 'otlp'}" export failed — span dropped`, error));
        } catch (error) {
          warn(`[tokedex] OTLP drain "${drain.name ?? 'otlp'}" export failed — span dropped`, error);
        }
      }
    },
    recordGatewayRequestOutcome(context, outcome, requestedModel) {
      // Preserve the enablement contract: explicit opt-out records nothing.
      if (context.traceEnabled === false) return;
      const safe = sanitizeTraceRecord(context, { outcome, requestedModel });
      if (safe === undefined) return;
      const call = safe.outcome;
      const drains = options.otelDrains ?? [];
      for (const drain of drains) {
        try {
          if (safe.requestedModel !== undefined && drain.recordLocalGatewayOutcome !== undefined) {
            const pending = drain.recordLocalGatewayOutcome(call, safe.requestedModel);
            if (pending !== undefined) void pending.catch((error) => warn('[tokedex] local outcome recording failed', error));
            continue;
          }
          const pending = drain.export(
            otelPayloadForGatewayRequestOutcome(call, {
              ...(options.serviceName !== undefined ? { serviceName: options.serviceName } : {}),
              resourceAttributes: {
                ...(options.otelResourceAttributes ?? {}),
                ...(drain.resourceAttributes ?? {}),
              },
            }),
            call
          );
          if (pending !== undefined) void pending.catch((error) => warn(`[tokedex] OTLP drain "${drain.name ?? 'otlp'}" export failed — span dropped`, error));
        } catch (error) {
          warn(`[tokedex] OTLP drain "${drain.name ?? 'otlp'}" export failed — span dropped`, error);
        }
      }
    },
    sinkFor(context) {
      // An EXPLICIT per-request opt-out (`x-tokedex-trace: false`) means opt out of
      // recording entirely — no metadata span either. The gate is
      // on an explicit `false`, not on "not true", so the library/direct lane
      // (which never sets `traceEnabled`) keeps its metadata-only behavior.
      if (context.traceEnabled === false) return undefined;
      const tags = normalizeTags(context.tags);
      return {
        async onRequestStart(event) {
          const start = {
            type: 'call_start',
            requestId: event.requestId,
            trajectoryId: context.trajectoryId ?? event.requestId,
            ...(context.traceId !== undefined ? { traceId: context.traceId } : {}),
            ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
            ...(context.projectName !== undefined ? { projectName: context.projectName } : {}),
            endpoint: context.endpoint,
            ...(context.agentName !== undefined ? { agentName: context.agentName } : {}),
            provider: event.provider,
            model: event.model,
            startedAt: event.startedAt,
            ...(context.keyHash !== undefined ? { keyHash: context.keyHash } : {}),
            ...(context.keyLabel !== undefined ? { keyLabel: context.keyLabel } : {}),
            ...context.attribution,
            ...sessionFields(context.session),
            tags: normalizeTags([...(event.routeTags ?? []), ...tags]),
            requestSummary: event.requestSummary,
            captureText: serverTextCapture && context.captureText === true,
          } satisfies Extract<ObservabilityIngestEvent, { readonly type: 'call_start' }>;
          // Merge into any entry the observer already created for pre-submit /
          // route-select trace events — overwriting would drop the captured input
          // messages (`gen_ai.input.messages`).
          const entry = ensureActive(event.requestId);
          entry.start = start;
        },
        async onResponse(event) {
          const activeCall = active.get(event.requestId);
          active.delete(event.requestId);
          const terminal = {
            type: 'call_end',
            ...(context.providerKeyAttempts === undefined ? {} : { providerKeyAttempts: context.providerKeyAttempts() }),
            requestId: event.requestId,
            endedAt: new Date(context.pricing?.settledAt() ?? now()).toISOString(),
            durationMs: event.durationMs,
            finishReason: event.finishReason,
            ...usageFields(event.usage, activeCall, context.pricing),
          } satisfies Extract<ObservabilityIngestEvent, { readonly type: 'call_end' }>;
          await exportOtel(context, activeCall, terminal);
        },
        async onError(event) {
          const activeCall = active.get(event.requestId);
          active.delete(event.requestId);
          const terminal = {
            type: 'call_error',
            requestId: event.requestId,
            endedAt: new Date(context.pricing?.settledAt() ?? now()).toISOString(),
            ...(context.providerKeyAttempts === undefined ? {} : { providerKeyAttempts: context.providerKeyAttempts() }),
            error: event.data,
            ...usageFields(event.usage, activeCall, context.pricing),
          } satisfies Extract<ObservabilityIngestEvent, { readonly type: 'call_error' }>;
          await exportOtel(context, activeCall, terminal);
        },
        async onStreamEnd(event) {
          if (event.error === undefined) return;
          const activeCall = active.get(event.requestId);
          active.delete(event.requestId);
          const terminal = {
            type: 'call_error',
            requestId: event.requestId,
            endedAt: now().toISOString(),
            ...(context.providerKeyAttempts === undefined ? {} : { providerKeyAttempts: context.providerKeyAttempts() }),
            error: event.error,
          } satisfies Extract<ObservabilityIngestEvent, { readonly type: 'call_error' }>;
          await exportOtel(context, activeCall, terminal);
        },
      };
    },
    observerFor(context) {
      if (context.traceEnabled !== true) return undefined;
      const captureText = serverTextCapture && context.captureText === true;
      return (event) => {
        // The `pre-submit` (and `route-select`) observer events fire BEFORE the
        // sink's `onRequestStart` in the core runner, so the entry may not exist
        // yet. Lazily create it here; otherwise the captured input text
        // (`gen_ai.input.messages`, derived from the pre-submit trace event) is
        // silently dropped.
        const entry = ensureActive(event.requestId);
        const projected = traceData(event, captureText).data;
        const data = sanitizeTraceValue(context, projected);
        if (captureText) {
          if (data !== projected) entry.redactedContent = true;
          checkStreamFragment(context, entry, event);
        }
        const traceEvent = {
          type: 'trace_event',
          requestId: event.requestId,
          trajectoryId: context.trajectoryId ?? event.requestId,
          at: event.at,
          stage: event.stage,
          provider: event.providerName,
          model: event.model,
          ...(data === undefined ? {} : { data }),
        } satisfies Extract<ObservabilityIngestEvent, { readonly type: 'trace_event' }>;
        entry.traceEvents.push(traceEvent);
      };
    },
  };
}

export function createObservabilityRecorderFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  // Additional drains composed ALONGSIDE the env-configured OTLP drains (e.g. the
  // embedded observability store's in-process drain). They ride the same
  // per-drain isolation as the rest.
  extraDrains: ReadonlyArray<OtelDrain> = []
): GatewayObservability | undefined {
  const otelDrains = [
    ...consoleOtelDrainsFromEnv(env),
    ...otelDrainsFromEnv(env),
    ...extraDrains,
  ];
  if (otelDrains.length === 0) return undefined;
  return createObservabilityRecorder({
    serviceName: env['TOKEDEX_OTEL_SERVICE_NAME'] ?? 'tokedex-gateway',
    otelDrains,
    serverTextCapture: serverTextCaptureFromEnv(env),
  });
}

export function consoleOtelConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>
): ConsoleOtelEnvConfig | undefined {
  const url = consoleOtlpEndpointFromBase(env['TOKEDEX_CONSOLE_OTLP_ENDPOINT'] ?? env['TOKEDEX_CONSOLE_URL']);
  if (url === undefined) return undefined;
  const headers = consoleOtelIngestHeadersFromEnv(env);
  return {
    name: 'tokedex-console',
    url,
    headers,
  };
}

function consoleOtelDrainsFromEnv(env: Readonly<Record<string, string | undefined>>): ReadonlyArray<OtelDrain> {
  const config = consoleOtelConfigFromEnv(env);
  if (config === undefined) return [];
  return [
    createOtelHttpDrain({
      name: config.name,
      url: config.url,
      ...(Object.keys(config.headers).length > 0 ? { headers: config.headers } : {}),
    }),
  ];
}

function otelDrainsFromEnv(env: Readonly<Record<string, string | undefined>>): ReadonlyArray<OtelDrain> {
  const drains: OtelDrain[] = [];
  const genericEndpoint =
    env['TOKEDEX_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] ??
    env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] ??
    env['TOKEDEX_OTEL_EXPORTER_OTLP_ENDPOINT'] ??
    env['OTEL_EXPORTER_OTLP_ENDPOINT'];
  if (genericEndpoint !== undefined && genericEndpoint !== '') {
    drains.push(
      createOtelHttpDrain({
        name: 'otlp-http',
        url: normalizeOtlpTraceEndpoint(genericEndpoint),
        headers: parseOtelHeaders(
          env['TOKEDEX_OTEL_EXPORTER_OTLP_HEADERS'] ?? env['OTEL_EXPORTER_OTLP_HEADERS']
        ),
      })
    );
  }

  const enabled = new Set(
    (env['TOKEDEX_OTEL_DRAINS'] ?? '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item !== '')
  );
  if (enabled.has('braintrust')) {
    const apiKey = env['BRAINTRUST_API_KEY'];
    if (apiKey !== undefined && apiKey !== '') {
      drains.push(
        createBraintrustOtelDrain({
          apiKey,
          projectName: env['TOKEDEX_BRAINTRUST_PROJECT_NAME'] ?? env['BRAINTRUST_PROJECT_NAME'] ?? 'tokedex',
        })
      );
    }
  }
  if (enabled.has('arize')) {
    const apiKey = env['ARIZE_API_KEY'];
    const spaceId = env['TOKEDEX_ARIZE_SPACE_ID'] ?? env['ARIZE_SPACE_ID'];
    if (apiKey !== undefined && apiKey !== '' && spaceId !== undefined && spaceId !== '') {
      drains.push(
        createArizeOtelDrain({
          apiKey,
          spaceId,
          projectName: env['TOKEDEX_ARIZE_PROJECT_NAME'] ?? env['ARIZE_PROJECT_NAME'] ?? 'tokedex',
        })
      );
    }
  }
  if (enabled.has('langsmith')) {
    const apiKey = env['LANGSMITH_API_KEY'];
    const projectName = env['TOKEDEX_LANGSMITH_PROJECT_NAME'] ?? env['LANGSMITH_PROJECT_NAME'] ?? env['LANGSMITH_PROJECT'];
    if (apiKey !== undefined && apiKey !== '') {
      drains.push(
        createLangSmithOtelDrain({
          apiKey,
          ...(projectName !== undefined && projectName !== '' ? { projectName } : {}),
          ...(env['TOKEDEX_LANGSMITH_OTLP_ENDPOINT'] !== undefined ? { url: env['TOKEDEX_LANGSMITH_OTLP_ENDPOINT'] } : {}),
        })
      );
    }
  }
  if (enabled.has('langfuse')) {
    const publicKey = env['LANGFUSE_PUBLIC_KEY'];
    const secretKey = env['LANGFUSE_SECRET_KEY'];
    if (publicKey !== undefined && publicKey !== '' && secretKey !== undefined && secretKey !== '') {
      drains.push(
        createLangfuseOtelDrain({
          publicKey,
          secretKey,
          ...(env['TOKEDEX_LANGFUSE_OTLP_ENDPOINT'] !== undefined ? { url: env['TOKEDEX_LANGFUSE_OTLP_ENDPOINT'] } : {}),
          ...(env['LANGFUSE_BASE_URL'] !== undefined ? { baseUrl: env['LANGFUSE_BASE_URL'] } : {}),
        })
      );
    }
  }
  if (enabled.has('weave') || enabled.has('wandb')) {
    const apiKey = env['WANDB_API_KEY'] ?? env['WEAVE_API_KEY'];
    const entity = env['TOKEDEX_WEAVE_ENTITY'] ?? env['WANDB_ENTITY'];
    const project = env['TOKEDEX_WEAVE_PROJECT'] ?? env['WANDB_PROJECT'];
    if (apiKey !== undefined && apiKey !== '' && entity !== undefined && entity !== '' && project !== undefined && project !== '') {
      drains.push(
        createWeaveOtelDrain({
          apiKey,
          entity,
          project,
          ...(env['TOKEDEX_WEAVE_OTLP_ENDPOINT'] !== undefined ? { url: env['TOKEDEX_WEAVE_OTLP_ENDPOINT'] } : {}),
          ...(env['WEAVE_BASE_URL'] !== undefined ? { baseUrl: env['WEAVE_BASE_URL'] } : {}),
        })
      );
    }
  }
  if (enabled.has('galileo')) {
    const apiKey = env['GALILEO_API_KEY'];
    const projectName = env['TOKEDEX_GALILEO_PROJECT_NAME'] ?? env['GALILEO_PROJECT_NAME'] ?? env['GALILEO_PROJECT'];
    if (apiKey !== undefined && apiKey !== '' && projectName !== undefined && projectName !== '') {
      drains.push(
        createGalileoOtelDrain({
          apiKey,
          projectName,
          logStream: env['TOKEDEX_GALILEO_LOG_STREAM'] ?? env['GALILEO_LOG_STREAM'] ?? 'default',
          ...(env['TOKEDEX_GALILEO_OTLP_ENDPOINT'] !== undefined ? { url: env['TOKEDEX_GALILEO_OTLP_ENDPOINT'] } : {}),
        })
      );
    }
  }
  if (enabled.has('datadog')) {
    const apiKey = env['DD_API_KEY'] ?? env['DATADOG_API_KEY'];
    if (apiKey !== undefined && apiKey !== '') {
      drains.push(
        createDatadogOtelDrain({
          apiKey,
          ...(env['DD_SITE'] !== undefined ? { site: env['DD_SITE'] } : {}),
          ...(env['TOKEDEX_DATADOG_OTLP_ENDPOINT'] !== undefined ? { url: env['TOKEDEX_DATADOG_OTLP_ENDPOINT'] } : {}),
        })
      );
    }
  }
  if (enabled.has('honeycomb')) {
    const apiKey = env['HONEYCOMB_API_KEY'];
    const region = env['TOKEDEX_HONEYCOMB_REGION'] ?? env['HONEYCOMB_REGION'];
    if (apiKey !== undefined && apiKey !== '') {
      drains.push(
        createHoneycombOtelDrain({
          apiKey,
          ...(env['HONEYCOMB_DATASET'] !== undefined ? { dataset: env['HONEYCOMB_DATASET'] } : {}),
          ...(region === 'eu' ? { region: 'eu' } : {}),
          ...(env['TOKEDEX_HONEYCOMB_OTLP_ENDPOINT'] !== undefined ? { url: env['TOKEDEX_HONEYCOMB_OTLP_ENDPOINT'] } : {}),
        })
      );
    }
  }
  if (enabled.has('newrelic') || enabled.has('new-relic') || enabled.has('new_relic')) {
    const licenseKey = env['NEW_RELIC_LICENSE_KEY'] ?? env['NEW_RELIC_API_KEY'];
    const region = env['TOKEDEX_NEW_RELIC_REGION'] ?? env['NEW_RELIC_REGION'];
    if (licenseKey !== undefined && licenseKey !== '') {
      drains.push(
        createNewRelicOtelDrain({
          licenseKey,
          ...(region === 'eu' || region === 'fedramp' ? { region } : {}),
          ...(env['TOKEDEX_NEW_RELIC_OTLP_ENDPOINT'] !== undefined ? { url: env['TOKEDEX_NEW_RELIC_OTLP_ENDPOINT'] } : {}),
        })
      );
    }
  }
  if (enabled.has('signoz')) {
    const ingestionKey = env['SIGNOZ_INGESTION_KEY']?.trim();
    const endpoint = env['TOKEDEX_SIGNOZ_OTLP_ENDPOINT']?.trim();
    const region = (env['TOKEDEX_SIGNOZ_REGION'] ?? env['SIGNOZ_REGION'])?.trim();
    const options: SignozOtelDrainOptions = {
      ...(ingestionKey !== undefined && ingestionKey !== '' ? { ingestionKey } : {}),
      ...(isSignozRegion(region) ? { region } : {}),
      ...(endpoint !== undefined && endpoint !== '' ? { url: endpoint } : {}),
    };
    // Self-hosted collectors do not have an ingestion key. Require either the
    // key or an explicit endpoint so a named-but-empty drain is a no-op rather
    // than an accidental request to a guessed address.
    if (options.ingestionKey !== undefined || options.url !== undefined) {
      drains.push(createSignozOtelDrain(options));
    }
  }
  return drains;
}

function isSignozRegion(value: string | undefined): value is SignozRegion {
  return value === 'us' || value === 'eu' || value === 'in';
}

/**
 * A stable, secret-free fingerprint of a key for telemetry: `"<label>_" + 16 hex
 * chars`.
 *
 * The digest is HMAC-SHA256 under the install-local `fingerprint.key`, NOT a bare
 * `sha256(secret)`. An unsalted short hash still satisfies "never the
 * raw key" but is offline-verifiable — a holder of a telemetry export can confirm
 * a candidate key against it, and exports from separate installs correlate. See
 * `../fingerprint-key.ts`.
 *
 * The `<label>_<16 hex>` display shape is unchanged: `keyLabel` slices its last 6
 * characters and dashboards group on the opaque string.
 *
 * Async purely for backwards compatibility with the previous WebCrypto
 * implementation; the keyed digest itself is synchronous.
 */
export async function fingerprintSecret(secret: string, label = 'key'): Promise<string> {
  return `${label}_${fingerprintWithInstallKey(secret, 8)}`;
}

// A terminal's usage and what it cost, when the provider reported any.
function usageFields(usage: Usage | undefined, activeCall: ActiveCall | undefined, pricing: ObservabilityPricing | undefined): { readonly usage?: Usage; readonly costUsd?: number; readonly unpricedModels?: ReadonlyArray<string> } {
  if (usage === undefined) return {};
  return { usage, ...(pricing === undefined ? {} : pricedCostFields(usage, activeCall, pricing)) };
}

function pricedCostFields(usage: Usage, activeCall: ActiveCall | undefined, pricing: ObservabilityPricing): { readonly costUsd?: number; readonly unpricedModels?: ReadonlyArray<string> } {
  const start = activeCall?.start;
  const at = pricing.settledAt();
  if (start === undefined || at === undefined) return {};
  const served = pricing.key?.() ?? { provider: start.provider, model: start.model };
  const dispatched = pricing.dispatchedKey?.() ?? served;
  const billed = pricing.billedAttempts?.();
  const toolCalls = pricing.hostedCalls?.();
  const wrote = (usage.cacheCreationInputTokens ?? 0) > 0 || billed?.some((attempt) => (attempt.usage.cacheCreationInputTokens ?? 0) > 0) === true;
  const ttl = wrote ? pricing.cacheTtlSeconds?.() : undefined;
  if (billed !== undefined && billed.length > 0) return billedCostFields(billed, dispatched, at, pricing.pricer, toolCalls, ttl);
  const cost = costCall({
    key: billedKey(dispatched, served.model),
    at,
    usage: withCacheTtl({
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(usage.cachedInputTokens === undefined ? {} : { cachedInputTokens: usage.cachedInputTokens }),
      ...(usage.cacheCreationInputTokens === undefined ? {} : { cacheCreationInputTokens: usage.cacheCreationInputTokens }),
      ...(usage.reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens: usage.reasoningOutputTokens }),
      ...(toolCalls === undefined ? {} : { toolCalls }),
    }, ttl),
  }, pricing.pricer);
  // An unpriced call has no cost to report, which is not the same as costing nothing.
  return cost.pricing === 'unpriced' || cost.pricing === 'none' ? {} : { costUsd: usdFromNano(cost.costNanoUsd) };
}

/** The sum of every billed attempt's cost, or, when any has no price, the models that have none: never a partial sum. */
function billedCostFields(billed: readonly BilledAttempt[], dispatched: PriceKey, at: number, pricer: Pricer, toolCalls: PricedUsage['toolCalls'], ttl: number | undefined): { readonly costUsd?: number; readonly unpricedModels?: ReadonlyArray<string> } {
  let costNanoUsd = 0;
  const unpriced = new Set<string>();
  for (const [index, attempt] of billed.entries()) {
    const written = withCacheTtl(attempt.usage, ttl);
    const usage = index === billed.length - 1 && toolCalls !== undefined ? { ...written, toolCalls } : written;
    const cost = attempt.model === undefined ? undefined : costCall({ key: billedKey(dispatched, attempt.model), at, usage }, pricer);
    if (cost === undefined || cost.pricing === 'unpriced' || cost.pricing === 'none') unpriced.add(attempt.model ?? 'unknown');
    else costNanoUsd += cost.costNanoUsd;
  }
  return unpriced.size > 0 ? { unpricedModels: [...unpriced] } : { costUsd: usdFromNano(costNanoUsd) };
}

// An upstream error carries provider prose (its message and up to 2 KiB of its
// body), so without text capture only its structured fields are exported.
function exportedError(error: unknown, captureText: boolean): unknown {
  return captureText ? inspectableError(error) : structuredErrorFields(error);
}

function inspectableError(error: unknown): unknown {
  // Error.message is non-enumerable, but the tracing serializers read it. Make
  // it part of the inspectable data before applying request credential redaction.
  return error instanceof Error ? { ...error, name: error.name, message: error.message } : error;
}

function traceData(event: RouterLifecycleEvent, captureText: boolean): { readonly data?: unknown } {
  if ('protocol' in event && event.protocol === 'responses') {
    return canonicalTraceData(event as Extract<RouterLifecycleEvent, { readonly protocol: 'responses' }>, captureText);
  }
  return chatTraceData(event as LifecycleEvent, captureText);
}

function chatTraceData(event: LifecycleEvent, captureText: boolean): { readonly data?: unknown } {
  switch (event.stage) {
    case 'route-select':
      return {
        data: {
          route: { provider: event.route.provider.name, model: event.route.model, tags: event.route.tags ?? [] },
        },
      };
    case 'pre-submit':
      return {
        data: captureText
          ? { request: event.request }
          : {
              requestSummary: {
                messageCount: event.request.messages.length,
                hasTools: (event.request.tools?.length ?? 0) > 0,
                hasReasoning: event.request.reasoning !== undefined,
              },
            },
      };
    case 'completion':
    case 'cache-lookup':
      return {
        data: captureText
          ? { response: event.response }
          : {
              usage: event.response.usage,
              finishReason: event.response.finishReason,
              textChars: event.response.text.length,
              toolCallCount: event.response.toolCalls.length,
              // Emitted tool-call NAMES are developer-defined identifiers (same
              // class as agentName/model and OTel GenAI's gen_ai.tool.name), so
              // they ride the capture-off summary alongside `toolCallCount` —
              // capture-independent. ARGUMENTS are content and never appear here;
              // they live only under the capture-gated `{ response }` branch.
              toolCallNames: event.response.toolCalls.map((call) => call.name),
            },
      };
    case 'error':
      return { data: { error: exportedError(event.error, captureText), durationMs: event.durationMs } };
    case 'retry-attempt':
      return { data: { error: exportedError(event.error, captureText), backoffMs: event.backoffMs } };
    case 'stream-start':
    case 'stream-end':
      return {};
    case 'chunk':
      return captureText
        ? { data: { text: event.delta.text, reasoning: event.delta.reasoning, finishReason: event.delta.finishReason } }
        : { data: { hasText: event.delta.text !== undefined, hasUsage: event.delta.usage !== undefined } };
  }
}

function canonicalTraceData(event: Extract<RouterLifecycleEvent, { readonly protocol: 'responses' }>, captureText: boolean): { readonly data?: unknown } {
  switch (event.stage) {
    case 'route-select':
      return { data: { route: { provider: event.route.provider.name, model: event.route.model, tags: event.route.tags ?? [] } } };
    case 'pre-submit':
      return { data: captureText ? { request: event.request } : { requestSummary: canonicalRequestSummary(event.request) } };
    case 'completion':
      return { data: captureText ? { result: event.result } : canonicalResultSummary(event.result) };
    case 'error':
      return { data: { error: exportedError(event.error, captureText), durationMs: event.durationMs } };
    case 'retry-attempt':
      return { data: { error: exportedError(event.error, captureText), backoffMs: event.backoffMs } };
    case 'chunk':
      return captureText
        ? { data: { event: event.event } }
        : { data: canonicalChunkSummary(event.event) };
    case 'stream-start':
    case 'stream-end':
      return {};
  }
}

function canonicalRequestSummary(request: CanonicalResponseRequest): unknown {
  const items = Array.isArray(request.input) ? request.input : [];
  return {
    inputItemCount: items.length,
    hasTools: (request.tools?.length ?? 0) > 0,
    hasReasoning: request.reasoning !== undefined,
    hasImages: items.some((item) => item.type === 'message' && Array.isArray(item.content) && item.content.some((part: { readonly type?: unknown }) => part.type === 'input_image')),
  };
}

function canonicalResultSummary(result: ModelInvocationResult): unknown {
  const response = result.responses[0];
  const toolCalls = response?.output.filter((item) => item.type === 'function_call') ?? [];
  return {
    usage: result.invocation?.usage ?? response?.usage,
    responseCount: result.responses.length,
    termination: response?.termination?.reason,
    toolCallCount: toolCalls.length,
    toolCallNames: toolCalls.map((item) => item.name),
  };
}

function canonicalChunkSummary(event: ModelStreamEvent): unknown {
  return {
    type: event.event.type,
    hasUsage: 'response' in event.event && event.event.response.usage !== undefined,
  };
}

function normalizeTags(tags: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  if (tags === undefined) return [];
  return [...new Set(tags.map((tag) => tag.trim()).filter((tag) => tag !== ''))];
}
