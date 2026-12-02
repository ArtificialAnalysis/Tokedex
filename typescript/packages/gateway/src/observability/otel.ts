import type { SpanPrincipalKind } from '@tokedex/ports';
import type { ProviderKeyAttemptRecord } from '../logging/logger.js';
import { sanitizeErrorToken, structuredErrorFields } from './error-fields.js';
import { genAiInput, genAiOutput } from './genai-messages.js';

export type OtelAttributePrimitive = string | number | boolean;
export type OtelAttributeValue = OtelAttributePrimitive | ReadonlyArray<OtelAttributePrimitive>;
export type OtelResourceAttributes = Readonly<Record<string, OtelAttributeValue>>;

export interface OtelDrain {
  readonly name?: string;
  readonly resourceAttributes?: OtelResourceAttributes;
  export(payload: OtelExportPayload, call?: OtelExportRecord): void | Promise<void>;
  /** Local persistence only: client model text must never enter telemetry payloads or records. */
  recordLocalGatewayOutcome?(outcome: OtelGatewayRequestOutcome, requestedModel: string): void | Promise<void>;
}

export interface OtelHttpDrainOptions {
  readonly url: string;
  readonly name?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly resourceAttributes?: OtelResourceAttributes;
  // How long one export may take, response body included. Default 10 s.
  readonly timeoutMs?: number;
  // Exports in flight at once; beyond it a span is dropped. Default 64.
  readonly maxInFlight?: number;
  readonly now?: () => number;
}

export interface BraintrustOtelDrainOptions {
  readonly apiKey: string;
  readonly projectName: string;
  readonly url?: string;
  readonly parent?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly resourceAttributes?: OtelResourceAttributes;
}

export interface ArizeOtelDrainOptions {
  readonly apiKey: string;
  readonly spaceId: string;
  readonly projectName: string;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly resourceAttributes?: OtelResourceAttributes;
}

export interface LangSmithOtelDrainOptions {
  readonly apiKey: string;
  readonly projectName?: string;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly resourceAttributes?: OtelResourceAttributes;
}

export interface LangfuseOtelDrainOptions {
  readonly publicKey: string;
  readonly secretKey: string;
  readonly url?: string;
  readonly baseUrl?: string;
  readonly ingestionVersion?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly resourceAttributes?: OtelResourceAttributes;
}

export interface WeaveOtelDrainOptions {
  readonly apiKey: string;
  readonly entity: string;
  readonly project: string;
  readonly url?: string;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly resourceAttributes?: OtelResourceAttributes;
}

export interface GalileoOtelDrainOptions {
  readonly apiKey: string;
  readonly projectName: string;
  readonly logStream?: string;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly resourceAttributes?: OtelResourceAttributes;
}

export interface DatadogOtelDrainOptions {
  readonly apiKey: string;
  readonly site?: string;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly resourceAttributes?: OtelResourceAttributes;
}

export interface HoneycombOtelDrainOptions {
  readonly apiKey: string;
  readonly dataset?: string;
  readonly region?: 'us' | 'eu';
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly resourceAttributes?: OtelResourceAttributes;
}

export interface NewRelicOtelDrainOptions {
  readonly licenseKey: string;
  readonly region?: 'us' | 'eu' | 'fedramp';
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly resourceAttributes?: OtelResourceAttributes;
}

export interface SignozOtelDrainOptions {
  /** SigNoz Cloud ingestion key. Optional for an unauthenticated self-hosted collector. */
  readonly ingestionKey?: string;
  readonly region?: SignozRegion;
  /** Full OTLP/HTTP traces URL for a self-hosted collector or custom endpoint. */
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly resourceAttributes?: OtelResourceAttributes;
}

export type SignozRegion = 'us' | 'eu' | 'in';

export interface OtelBroadcastOptions {
  readonly apiKey: string;
  readonly headerPrefix: string;
  readonly collectorEndpoint: string;
  readonly referer: string;
  readonly title: string;
  readonly collectorAuthorization?: string;
}

export interface OtelTraceMetadataOptions {
  readonly traceId?: string;
  readonly generationName?: string;
}

/**
 * Usage attribution: the authenticated key's id, its owner, its container and
 * its owner kind. Only user management sets them; absent, nothing is exported.
 */
export interface OtelAttribution {
  readonly keyId?: string;
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly principalKind?: SpanPrincipalKind;
}

/**
 * The session a gateway grouped a call into. The embedded store files the
 * call's trace under `sessionId`; OTLP export keeps the client's own
 * trajectory, so an APM's trace ids do not change with grouping.
 */
export interface OtelSession {
  readonly sessionId?: string;
  readonly sessionSource?: string;
  readonly clientTrajectoryId?: string;
}

export interface OtelCallStart extends OtelAttribution, OtelSession {
  readonly requestId: string;
  readonly trajectoryId: string;
  readonly traceId?: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly endpoint: 'chat_completions' | 'responses' | 'messages' | 'direct';
  readonly agentName?: string;
  readonly provider: string;
  readonly model: string;
  readonly startedAt: string;
  readonly keyHash?: string;
  readonly keyLabel?: string;
  readonly tags: ReadonlyArray<string>;
  readonly requestSummary: {
    readonly messageCount: number;
    readonly hasTools: boolean;
    readonly hasImages: boolean;
    readonly hasReasoning: boolean;
    readonly toolCount?: number;
  };
  readonly captureText: boolean;
}

export interface OtelCallEnd {
  readonly providerKeyAttempts?: readonly ProviderKeyAttemptRecord[];
  readonly endedAt: string;
  readonly durationMs: number;
  readonly finishReason: string;
  readonly usage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
    readonly reasoningOutputTokens?: number;
    readonly cachedInputTokens?: number;
    readonly cacheCreationInputTokens?: number;
    readonly imageInputTokens?: number;
    readonly audioInputTokens?: number;
  };
  readonly costUsd?: number;
  readonly unpricedModels?: ReadonlyArray<string>;
}

export interface OtelCallError {
  readonly providerKeyAttempts?: readonly ProviderKeyAttemptRecord[];
  readonly endedAt: string;
  readonly error: unknown;
  /** What a response the provider then reported as failed had already used. */
  readonly usage?: OtelCallEnd['usage'];
  readonly costUsd?: number;
  readonly unpricedModels?: ReadonlyArray<string>;
}

export interface OtelTraceEvent {
  readonly at: string;
  readonly stage: string;
  readonly provider: string;
  readonly model: string;
  readonly data?: unknown;
}

export interface OtelCallExport {
  readonly kind?: 'provider_call';
  readonly start: OtelCallStart;
  readonly terminal: OtelCallEnd | OtelCallError;
  readonly traceEvents: ReadonlyArray<OtelTraceEvent>;
}

/** A gateway rejection before a provider/model was safely admitted. */
export interface OtelGatewayRequestOutcome extends OtelAttribution, OtelSession {
  readonly kind: 'gateway_request_outcome';
  readonly requestId: string;
  readonly trajectoryId: string;
  readonly endpoint: OtelCallStart['endpoint'];
  readonly startedAt: string;
  readonly endedAt: string;
  readonly status: number;
  readonly code: string;
  readonly type: string;
  /** Set only on an `internal_error`: where it was thrown (see `StoredError`). */
  readonly causeClass?: string;
  readonly check?: string;
  readonly fingerprint?: string;
}

export type OtelExportRecord = OtelCallExport | OtelGatewayRequestOutcome;

/** HTTP Batch metadata; submission is not a completed inference or a billable usage record. */
export interface OtelBatchRequestOutcome extends OtelAttribution, OtelSession {
  readonly kind: 'batch_request_outcome';
  readonly requestId: string;
  readonly trajectoryId: string;
  readonly operation: 'create' | 'retrieve' | 'results' | 'cancel';
  readonly startedAt: string;
  readonly responseStartedAt: string;
  readonly status: number;
  /** Abort state when response headers become available; later download cancellation is outside this observation. */
  readonly cancelled: boolean;
  readonly model?: string;
  readonly provider?: string;
  readonly deploymentId?: string;
  readonly keyHash?: string;
  readonly keyLabel?: string;
}

export interface OtelPayloadOptions {
  readonly serviceName?: string;
  readonly resourceAttributes?: OtelResourceAttributes;
}

export interface OtelExportPayload {
  readonly resourceSpans: ReadonlyArray<{
    readonly resource: {
      readonly attributes: ReadonlyArray<OtelKeyValue>;
    };
    readonly scopeSpans: ReadonlyArray<{
      readonly scope: {
        readonly name: string;
        readonly version: string;
      };
      readonly spans: ReadonlyArray<OtelSpan>;
    }>;
  }>;
}

interface OtelSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly name: string;
  readonly kind: 2 | 3;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: ReadonlyArray<OtelKeyValue>;
  readonly events: ReadonlyArray<OtelSpanEvent>;
  readonly status: {
    readonly code: 1 | 2;
    readonly message?: string;
  };
}

interface OtelSpanEvent {
  readonly name: string;
  readonly timeUnixNano: string;
  readonly attributes: ReadonlyArray<OtelKeyValue>;
}

interface OtelKeyValue {
  readonly key: string;
  readonly value: OtelAnyValue;
}

interface OtelAnyValue {
  readonly stringValue?: string;
  readonly boolValue?: boolean;
  readonly intValue?: string;
  readonly doubleValue?: number;
  readonly arrayValue?: {
    readonly values: ReadonlyArray<OtelAnyValue>;
  };
}

const BRAINTRUST_OTLP_TRACES_URL = 'https://api.braintrust.dev/otel/v1/traces';
const ARIZE_OTLP_TRACES_URL = 'https://otlp.arize.com/v1/traces';
const LANGSMITH_OTLP_TRACES_URL = 'https://api.smith.langchain.com/otel/v1/traces';
const LANGFUSE_OTLP_TRACES_URL = 'https://cloud.langfuse.com/api/public/otel/v1/traces';
const WEAVE_OTLP_TRACES_URL = 'https://trace.wandb.ai/otel/v1/traces';
const GALILEO_OTLP_TRACES_URL = 'https://api.galileo.ai/otel/traces';
const DATADOG_OTLP_TRACES_URL = 'https://otlp.datadoghq.com/v1/traces';
const HONEYCOMB_US_OTLP_TRACES_URL = 'https://api.honeycomb.io/v1/traces';
const HONEYCOMB_EU_OTLP_TRACES_URL = 'https://api.eu1.honeycomb.io/v1/traces';
const NEW_RELIC_US_OTLP_TRACES_URL = 'https://otlp.nr-data.net/v1/traces';
const NEW_RELIC_EU_OTLP_TRACES_URL = 'https://otlp.eu01.nr-data.net/v1/traces';
const NEW_RELIC_FEDRAMP_OTLP_TRACES_URL = 'https://gov-otlp.nr-data.net/v1/traces';
const SIGNOZ_US_OTLP_TRACES_URL = 'https://ingest.us.signoz.cloud:443/v1/traces';
const SIGNOZ_EU_OTLP_TRACES_URL = 'https://ingest.eu.signoz.cloud:443/v1/traces';
const SIGNOZ_IN_OTLP_TRACES_URL = 'https://ingest.in.signoz.cloud:443/v1/traces';
const SIGNOZ_CONTENT_ATTRIBUTE_KEYS = new Set([
  'tokedex.event.data_json',
  'error.message',
  'gen_ai.input.messages',
  'gen_ai.output.messages',
]);
const SCOPE_NAME = '@tokedex/gateway';
const SCOPE_VERSION = '0.0.1';

const OTLP_EXPORT_TIMEOUT_MS = 10_000;
const OTLP_MAX_IN_FLIGHT = 64;
// A drain at its in-flight limit reports its drops at most this often.
const OTLP_DROP_REPORT_INTERVAL_MS = 60_000;

export function createOtelHttpDrain(options: OtelHttpDrainOptions): OtelDrain {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? OTLP_EXPORT_TIMEOUT_MS;
  const maxInFlight = options.maxInFlight ?? OTLP_MAX_IN_FLIGHT;
  const now = options.now ?? Date.now;
  const name = options.name ?? 'otlp-http';
  // A collector that stops answering must not pile up requests: exports are
  // bounded in time and in number, and a span past the bound is dropped.
  let inFlight = 0;
  let dropped = 0;
  let reportedAt = Number.NEGATIVE_INFINITY;
  return {
    name,
    ...(options.resourceAttributes !== undefined ? { resourceAttributes: options.resourceAttributes } : {}),
    async export(payload) {
      if (inFlight >= maxInFlight) {
        dropped += 1;
        if (now() - reportedAt < OTLP_DROP_REPORT_INTERVAL_MS) return;
        reportedAt = now();
        const count = dropped;
        dropped = 0;
        throw new Error(`OTLP export to ${name} has ${maxInFlight} exports in flight; dropped ${count} span${count === 1 ? '' : 's'}`);
      }
      inFlight += 1;
      try {
        await exportOnce(payload);
      } finally {
        inFlight -= 1;
      }
    },
  };

  async function exportOnce(payload: OtelExportPayload): Promise<void> {
    const response = await fetchImpl(options.url, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers ?? {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    // A resolved `fetch` only means the HTTP round-trip completed — a 4xx/5xx
    // is still a DELIVERY FAILURE. Without this check every OTLP drain
    // (Braintrust/Arize/Langfuse/Datadog/Honeycomb/console/http) would treat a
    // rejected export as success. Throw so the recorder's `exportOtel`
    // try/catch records the failure instead of reporting delivery.
    if (!response.ok) {
      const detail = await readResponseBodySafely(response);
      throw new Error(
        `OTLP export to ${options.name ?? options.url} failed: HTTP ${response.status} ${response.statusText}` +
          (detail !== '' ? ` — ${detail}` : '')
      );
    }
    // Nothing reads an accepted export's body, and a collector that stalls it
    // would hold the exchange open past the in-flight count: cancel it.
    await response.body?.cancel().catch(() => undefined);
  }
}

async function readResponseBodySafely(response: {
  text(): Promise<string>;
}): Promise<string> {
  try {
    const body = await response.text();
    const trimmed = body.trim();
    return trimmed.length > 512 ? `${trimmed.slice(0, 512)}…` : trimmed;
  } catch {
    return '';
  }
}

export function createBraintrustOtelDrain(options: BraintrustOtelDrainOptions): OtelDrain {
  return createOtelHttpDrain({
    name: 'braintrust',
    url: options.url ?? BRAINTRUST_OTLP_TRACES_URL,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      'x-bt-parent': options.parent ?? `project_name:${options.projectName}`,
      ...(options.headers ?? {}),
    },
    resourceAttributes: {
      'braintrust.project.name': options.projectName,
      ...(options.resourceAttributes ?? {}),
    },
  });
}

export function createArizeOtelDrain(options: ArizeOtelDrainOptions): OtelDrain {
  const drain = createOtelHttpDrain({
    name: 'arize',
    url: options.url ?? ARIZE_OTLP_TRACES_URL,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    headers: {
      api_key: options.apiKey,
      space_id: options.spaceId,
      ...(options.headers ?? {}),
    },
    resourceAttributes: {
      'project.name': options.projectName,
      'arize.project.name': options.projectName,
      'arize.space_id': options.spaceId,
      ...(options.resourceAttributes ?? {}),
    },
  });
  return {
    ...drain,
    export(payload, call) {
      return drain.export(withSpanStringAttribute(payload, 'arize.project.name', options.projectName), call);
    },
  };
}

export function createLangSmithOtelDrain(options: LangSmithOtelDrainOptions): OtelDrain {
  return createOtelHttpDrain({
    name: 'langsmith',
    url: options.url ?? LANGSMITH_OTLP_TRACES_URL,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    headers: {
      'x-api-key': options.apiKey,
      ...(options.projectName !== undefined ? { 'Langsmith-Project': options.projectName } : {}),
      ...(options.headers ?? {}),
    },
    resourceAttributes: {
      ...(options.projectName !== undefined ? { 'langsmith.project.name': options.projectName } : {}),
      ...(options.resourceAttributes ?? {}),
    },
  });
}

export function createLangfuseOtelDrain(options: LangfuseOtelDrainOptions): OtelDrain {
  const url = options.url ?? langfuseTraceEndpoint(options.baseUrl);
  return createOtelHttpDrain({
    name: 'langfuse',
    url,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    headers: {
      Authorization: `Basic ${base64(`${options.publicKey}:${options.secretKey}`)}`,
      'x-langfuse-ingestion-version': options.ingestionVersion ?? '4',
      ...(options.headers ?? {}),
    },
    resourceAttributes: {
      ...(options.resourceAttributes ?? {}),
    },
  });
}

export function createWeaveOtelDrain(options: WeaveOtelDrainOptions): OtelDrain {
  return createOtelHttpDrain({
    name: 'weave',
    url: options.url ?? weaveTraceEndpoint(options.baseUrl),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    headers: {
      'wandb-api-key': options.apiKey,
      project_id: `${options.entity}/${options.project}`,
      ...(options.headers ?? {}),
    },
    resourceAttributes: {
      'wandb.entity': options.entity,
      'wandb.project': options.project,
      ...(options.resourceAttributes ?? {}),
    },
  });
}

export function createGalileoOtelDrain(options: GalileoOtelDrainOptions): OtelDrain {
  return createOtelHttpDrain({
    name: 'galileo',
    url: options.url ?? GALILEO_OTLP_TRACES_URL,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    headers: {
      'Galileo-API-Key': options.apiKey,
      project: options.projectName,
      ...(options.logStream !== undefined ? { logstream: options.logStream } : {}),
      ...(options.headers ?? {}),
    },
    resourceAttributes: {
      'galileo.project.name': options.projectName,
      ...(options.logStream !== undefined ? { 'galileo.log_stream': options.logStream } : {}),
      ...(options.resourceAttributes ?? {}),
    },
  });
}

export function createDatadogOtelDrain(options: DatadogOtelDrainOptions): OtelDrain {
  return createOtelHttpDrain({
    name: 'datadog',
    url: options.url ?? datadogTraceEndpoint(options.site),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    headers: {
      'dd-api-key': options.apiKey,
      'dd-otlp-source': 'llmobs',
      ...(options.headers ?? {}),
    },
    resourceAttributes: {
      ...(options.resourceAttributes ?? {}),
    },
  });
}

export function createHoneycombOtelDrain(options: HoneycombOtelDrainOptions): OtelDrain {
  return createOtelHttpDrain({
    name: 'honeycomb',
    url: options.url ?? (options.region === 'eu' ? HONEYCOMB_EU_OTLP_TRACES_URL : HONEYCOMB_US_OTLP_TRACES_URL),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    headers: {
      'x-honeycomb-team': options.apiKey,
      ...(options.dataset !== undefined ? { 'x-honeycomb-dataset': options.dataset } : {}),
      ...(options.headers ?? {}),
    },
    resourceAttributes: {
      ...(options.resourceAttributes ?? {}),
    },
  });
}

export function createNewRelicOtelDrain(options: NewRelicOtelDrainOptions): OtelDrain {
  return createOtelHttpDrain({
    name: 'new-relic',
    url: options.url ?? newRelicTraceEndpoint(options.region),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    headers: {
      'api-key': options.licenseKey,
      ...(options.headers ?? {}),
    },
    resourceAttributes: {
      ...(options.resourceAttributes ?? {}),
    },
  });
}

export function createSignozOtelDrain(options: SignozOtelDrainOptions): OtelDrain {
  const ingestionKey = options.ingestionKey?.trim();
  const configuredUrl = options.url?.trim();
  const url = configuredUrl === '' ? undefined : configuredUrl;
  if (url === undefined && (ingestionKey === undefined || ingestionKey === '')) {
    throw new Error(
      'createSignozOtelDrain requires ingestionKey (SigNoz Cloud) or url (a self-hosted collector).'
    );
  }
  const httpDrain = createOtelHttpDrain({
    name: 'signoz',
    url: url ?? signozCloudTraceEndpoint(options.region),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    headers: {
      ...(ingestionKey !== undefined && ingestionKey !== '' ? { 'signoz-ingestion-key': ingestionKey } : {}),
      ...(options.headers ?? {}),
    },
    resourceAttributes: {
      ...(options.resourceAttributes ?? {}),
    },
  });
  return {
    name: httpDrain.name ?? 'signoz',
    ...(httpDrain.resourceAttributes !== undefined
      ? { resourceAttributes: httpDrain.resourceAttributes }
      : {}),
    export(payload, call) {
      return httpDrain.export(metadataOnlySignozPayload(payload), call);
    },
  };
}

function metadataOnlySignozPayload(payload: OtelExportPayload): OtelExportPayload {
  return {
    resourceSpans: payload.resourceSpans.map((resourceSpan) => ({
      ...resourceSpan,
      scopeSpans: resourceSpan.scopeSpans.map((scopeSpan) => ({
        ...scopeSpan,
        spans: scopeSpan.spans.map((span) => ({
          ...span,
          attributes: span.attributes.filter(
            (attribute) => !SIGNOZ_CONTENT_ATTRIBUTE_KEYS.has(attribute.key)
          ),
          events: span.events.map((event) => ({
            ...event,
            attributes: event.attributes.filter(
              (attribute) => !SIGNOZ_CONTENT_ATTRIBUTE_KEYS.has(attribute.key)
            ),
          })),
          status:
            span.status.message === undefined ? span.status : { code: span.status.code },
        })),
      })),
    })),
  };
}

export function createOtelBroadcastHeaders(
  options: OtelBroadcastOptions
): Record<string, string> {
  return {
    'HTTP-Referer': options.referer,
    Authorization: `Bearer ${options.apiKey}`,
    'X-Title': options.title,
    [`${options.headerPrefix}-Provider`]: 'opentelemetry',
    [`${options.headerPrefix}-Endpoint`]: options.collectorEndpoint,
    ...(options.collectorAuthorization !== undefined
      ? { [`${options.headerPrefix}-Authorization`]: options.collectorAuthorization }
      : {}),
  };
}

export function createOtelTraceMetadata(
  options: OtelTraceMetadataOptions
): { readonly metadata?: { readonly trace_id?: string; readonly generation_name?: string } } {
  if (options.traceId === undefined && options.generationName === undefined) return {};
  return {
    metadata: {
      ...(options.traceId !== undefined ? { trace_id: options.traceId } : {}),
      ...(options.generationName !== undefined ? { generation_name: options.generationName } : {}),
    },
  };
}

export function otelPayloadForCall(call: OtelCallExport, options: OtelPayloadOptions = {}): OtelExportPayload {
  const start = call.start;
  const terminal = call.terminal;
  const { usage, costUsd, unpricedModels } = terminal;
  // Prompt and response text, as the GenAI message attributes hold it. Like
  // every other text field, it is exported only for a call the gateway allows
  // text capture on and whose request asked for it.
  const inputMessages = start.captureText ? capturedInputMessages(call.traceEvents) : undefined;
  const outputMessages = start.captureText ? capturedOutputMessages(call.traceEvents) : undefined;
  // An error's message is upstream prose, so it is exported only with text
  // capture on; its structured class always is.
  const errorType = isCallError(terminal) ? errorClass(terminal.error) : undefined;
  const errorMessage = isCallError(terminal) && start.captureText ? readableError(terminal.error) : undefined;
  const statusMessage = errorMessage ?? errorType;
  const traceKey = start.traceId ?? start.trajectoryId ?? start.requestId;
  // Emit standard OTel GenAI fields for vendor/tool interoperability, then
  // mirror tokedex-owned details under tokedex.*. A count the provider did
  // not report is left out rather than sent as 0, so a reader can tell the two apart.
  const attributes = otelAttributes({
    'gen_ai.operation.name': operationName(start.endpoint),
    'gen_ai.provider.name': start.provider,
    'gen_ai.system': start.provider,
    'gen_ai.request.model': start.agentName ?? start.model,
    'gen_ai.response.model': start.model,
    'gen_ai.input.messages': inputMessages,
    'gen_ai.output.messages': outputMessages,
    ...(usage !== undefined
      ? {
          'gen_ai.usage.input_tokens': usage.inputTokens,
          'gen_ai.usage.output_tokens': usage.outputTokens,
          'gen_ai.usage.cache_read.input_tokens': usage.cachedInputTokens,
          'gen_ai.usage.cache_creation.input_tokens': usage.cacheCreationInputTokens,
          'gen_ai.usage.reasoning.output_tokens': usage.reasoningOutputTokens,
          'gen_ai.usage.total_tokens': usage.totalTokens,
        }
      : {}),
    'tokedex.endpoint': start.endpoint,
    'tokedex.provider': start.provider,
    'tokedex.model': start.model,
    'tokedex.agent.name': start.agentName,
    'tokedex.request.id': start.requestId,
    'tokedex.trajectory_id': start.trajectoryId,
    'tokedex.trace_id': start.traceId,
    'tokedex.project.id': start.projectId,
    'tokedex.project.name': start.projectName,
    'tokedex.key.hash': start.keyHash,
    'tokedex.key.label': start.keyLabel,
    'tokedex.provider_key.attempts': terminal.providerKeyAttempts === undefined || terminal.providerKeyAttempts.length === 0
      ? undefined : JSON.stringify(terminal.providerKeyAttempts.map(({ attempt, outcome, providerKey }) => ({ attempt, outcome,
        ...(providerKey === undefined ? {} : { providerKey: { id: providerKey.id, slot: providerKey.slot, origin: providerKey.origin } }) }))),
    ...attributionAttributes(start),
    'tokedex.tags': start.tags,
    'tokedex.request.message_count': start.requestSummary.messageCount,
    'tokedex.request.has_tools': start.requestSummary.hasTools,
    'tokedex.request.has_images': start.requestSummary.hasImages,
    'tokedex.request.has_reasoning': start.requestSummary.hasReasoning,
    'tokedex.request.tool_count': start.requestSummary.toolCount,
    'tokedex.capture_text': start.captureText,
    ...(usage !== undefined
      ? {
          'tokedex.usage.input_tokens': usage.inputTokens,
          'tokedex.usage.output_tokens': usage.outputTokens,
          'tokedex.usage.non_cached_input_tokens': nonCachedInputTokens(usage),
          'tokedex.usage.cached_input_tokens': usage.cachedInputTokens,
          'tokedex.usage.cache_creation_input_tokens': usage.cacheCreationInputTokens,
          'tokedex.usage.total_tokens': usage.totalTokens,
          'tokedex.usage.image_input_tokens': usage.imageInputTokens,
          'tokedex.usage.audio_input_tokens': usage.audioInputTokens,
        }
      : {}),
    ...(isCallEnd(terminal)
      ? {
          'tokedex.duration_ms': terminal.durationMs,
          'tokedex.finish_reason': terminal.finishReason,
          'gen_ai.response.finish_reasons': [terminal.finishReason],
        }
      : {}),
    'tokedex.cost.usd': costUsd,
    'tokedex.cost.unpriced_models': unpricedModels,
    'error.type': errorType,
    'error.message': errorMessage,
  });

  return {
    resourceSpans: [
      {
        resource: {
          attributes: otelAttributes({
            'service.name': options.serviceName ?? 'tokedex-gateway',
            'telemetry.sdk.name': SCOPE_NAME,
            'telemetry.sdk.language': 'typescript',
            ...(options.resourceAttributes ?? {}),
          }),
        },
        scopeSpans: [
          {
            scope: { name: SCOPE_NAME, version: SCOPE_VERSION },
            spans: [
              {
                traceId: otelTraceId(traceKey),
                spanId: otelSpanId(spanIdSeed(start)),
                name: spanName(start),
                kind: 3,
                startTimeUnixNano: unixNano(start.startedAt),
                endTimeUnixNano: unixNano(terminal.endedAt),
                attributes,
                events: call.traceEvents.map(otelSpanEvent),
                status: isCallError(terminal)
                  ? { code: 2, ...(statusMessage !== undefined ? { message: statusMessage } : {}) }
                  : { code: 1 },
              },
            ],
          },
        ],
      },
    ],
  };
}

/**
 * A deliberately providerless HTTP/server span. Do not add GenAI attributes:
 * no provider/model exists before compiled admission succeeds.
 */
export function otelPayloadForGatewayRequestOutcome(
  outcome: OtelGatewayRequestOutcome,
  options: OtelPayloadOptions = {}
): OtelExportPayload {
  const traceKey = outcome.trajectoryId || outcome.requestId;
  return {
    resourceSpans: [{
      resource: { attributes: otelAttributes({
        'service.name': options.serviceName ?? 'tokedex-gateway',
        'telemetry.sdk.name': SCOPE_NAME,
        'telemetry.sdk.language': 'typescript',
        ...(options.resourceAttributes ?? {}),
      }) },
      scopeSpans: [{
        scope: { name: SCOPE_NAME, version: SCOPE_VERSION },
        spans: [{
          traceId: otelTraceId(traceKey),
          spanId: otelSpanId(`${outcome.requestId}\u0000${outcome.startedAt}`),
          name: 'tokedex.gateway.request',
          kind: 2,
          startTimeUnixNano: unixNano(outcome.startedAt),
          endTimeUnixNano: unixNano(outcome.endedAt),
          attributes: otelAttributes({
            'tokedex.span.kind': outcome.kind,
            'tokedex.request.id': outcome.requestId,
            'tokedex.trajectory_id': outcome.trajectoryId,
            'tokedex.endpoint': outcome.endpoint,
            'http.response.status_code': outcome.status,
            'tokedex.error.code': outcome.code,
            'tokedex.error.type': outcome.type,
            ...attributionAttributes(outcome),
            'tokedex.capture_text': false,
          }),
          events: [],
          status: { code: 2 },
        }],
      }],
    }],
  };
}

// OTLP ingest never reads these back (ingest-api/otlp-to-call.ts), since an
// OTLP sender is not the gateway that authenticated the key.
export function otelPayloadForBatchRequestOutcome(outcome: OtelBatchRequestOutcome, options: OtelPayloadOptions = {}): OtelExportPayload {
  return {
    resourceSpans: [{
      resource: { attributes: otelAttributes({
        'service.name': options.serviceName ?? 'tokedex-gateway',
        'telemetry.sdk.name': SCOPE_NAME,
        'telemetry.sdk.language': 'typescript',
        ...(options.resourceAttributes ?? {}),
      }) },
      scopeSpans: [{ scope: { name: SCOPE_NAME, version: SCOPE_VERSION }, spans: [{
        traceId: otelTraceId(outcome.trajectoryId),
        spanId: otelSpanId(`${outcome.requestId}\u0000${outcome.startedAt}`),
        name: `tokedex.batch.${outcome.operation}`,
        kind: 2,
        startTimeUnixNano: unixNano(outcome.startedAt),
        endTimeUnixNano: unixNano(outcome.responseStartedAt),
        attributes: otelAttributes({
          'tokedex.span.kind': outcome.kind,
          'tokedex.request.id': outcome.requestId,
          'tokedex.trajectory_id': outcome.trajectoryId,
          'tokedex.endpoint': '/v1/batches',
          'tokedex.batch.operation': outcome.operation,
          'tokedex.batch.cancelled': outcome.cancelled,
          'tokedex.batch.timing': 'response_started',
          'http.response.status_code': outcome.status,
          'tokedex.model': outcome.model,
          'tokedex.provider': outcome.provider,
          'tokedex.deployment.id': outcome.deploymentId,
          'tokedex.key.hash': outcome.keyHash,
          'tokedex.key.label': outcome.keyLabel,
          'tokedex.capture_text': false,
          ...attributionAttributes(outcome),
        }),
        events: [],
        status: { code: outcome.status >= 400 || outcome.cancelled ? 2 : 1 },
      }] }],
    }],
  };
}

function attributionAttributes(attribution: OtelAttribution): Readonly<Record<string, string | undefined>> {
  return {
    'tokedex.key.id': attribution.keyId,
    'tokedex.user.id': attribution.userId,
    'tokedex.workspace.id': attribution.workspaceId,
    'tokedex.principal.kind': attribution.principalKind,
  };
}

function isCallEnd(value: OtelCallEnd | OtelCallError): value is OtelCallEnd {
  return !isCallError(value);
}

function isCallError(value: OtelCallEnd | OtelCallError): value is OtelCallError {
  return 'error' in value;
}

function operationName(endpoint: OtelCallStart['endpoint']): string {
  return endpoint === 'responses' ? 'responses' : 'chat';
}

function spanName(start: OtelCallStart): string {
  return `llm ${start.provider}/${start.model}`;
}

// The input not reported as read from or written to the cache, as the read API's `nonCachedInputTokens` counts it.
function nonCachedInputTokens(usage: NonNullable<OtelCallEnd['usage']>): number {
  return Math.max(usage.inputTokens - (usage.cachedInputTokens ?? 0) - (usage.cacheCreationInputTokens ?? 0), 0);
}

function otelSpanEvent(event: OtelTraceEvent): OtelSpanEvent {
  return {
    name: `tokedex.${event.stage}`,
    timeUnixNano: unixNano(event.at),
    attributes: otelAttributes({
      'tokedex.event.stage': event.stage,
      'tokedex.provider': event.provider,
      'tokedex.model': event.model,
      'tokedex.event.data_json': event.data === undefined ? undefined : safeJson(event.data),
    }),
  };
}

// The request the attempt dispatched, as its pre-submit event captured it.
function capturedInputMessages(events: ReadonlyArray<OtelTraceEvent>): string | undefined {
  const event = events.find((item) => item.stage === 'pre-submit');
  const messages = event === undefined || !isRecord(event.data) ? undefined : genAiInput(event.data['request']);
  return messages === undefined ? undefined : safeJson(messages);
}

// The latest response the call produced: its completion, or the cache hit that stood in for one.
function capturedOutputMessages(events: ReadonlyArray<OtelTraceEvent>): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.stage !== 'completion' && event.stage !== 'cache-lookup') continue;
    const messages = genAiOutput(event.data);
    if (messages !== undefined) return safeJson(messages);
  }
  return undefined;
}

function withSpanStringAttribute(payload: OtelExportPayload, key: string, value: string): OtelExportPayload {
  if (value === '') return payload;
  return {
    resourceSpans: payload.resourceSpans.map((resourceSpan) => ({
      ...resourceSpan,
      scopeSpans: resourceSpan.scopeSpans.map((scopeSpan) => ({
        ...scopeSpan,
        spans: scopeSpan.spans.map((span) => ({
          ...span,
          attributes: span.attributes.some((attribute) => attribute.key === key)
            ? span.attributes
            : [...span.attributes, { key, value: { stringValue: value } }],
        })),
      })),
    })),
  };
}

function langfuseTraceEndpoint(baseUrl: string | undefined): string {
  if (baseUrl === undefined || baseUrl === '') return LANGFUSE_OTLP_TRACES_URL;
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (trimmed.endsWith('/v1/traces')) return trimmed;
  if (trimmed.endsWith('/api/public/otel')) return `${trimmed}/v1/traces`;
  return `${trimmed}/api/public/otel/v1/traces`;
}

function weaveTraceEndpoint(baseUrl: string | undefined): string {
  if (baseUrl === undefined || baseUrl === '') return WEAVE_OTLP_TRACES_URL;
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (trimmed.endsWith('/v1/traces')) return trimmed;
  if (trimmed.endsWith('/otel')) return `${trimmed}/v1/traces`;
  return `${trimmed}/otel/v1/traces`;
}

function datadogTraceEndpoint(site: string | undefined): string {
  const normalized = site?.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (normalized === undefined || normalized === '' || normalized === 'datadoghq.com') return DATADOG_OTLP_TRACES_URL;
  return `https://otlp.${normalized}/v1/traces`;
}

function newRelicTraceEndpoint(region: NewRelicOtelDrainOptions['region']): string {
  if (region === 'eu') return NEW_RELIC_EU_OTLP_TRACES_URL;
  if (region === 'fedramp') return NEW_RELIC_FEDRAMP_OTLP_TRACES_URL;
  return NEW_RELIC_US_OTLP_TRACES_URL;
}

function signozCloudTraceEndpoint(region: SignozRegion | undefined): string {
  if (region === 'eu') return SIGNOZ_EU_OTLP_TRACES_URL;
  if (region === 'in') return SIGNOZ_IN_OTLP_TRACES_URL;
  return SIGNOZ_US_OTLP_TRACES_URL;
}

function base64(value: string): string {
  if (typeof globalThis.btoa === 'function') return globalThis.btoa(value);
  const buffer = (globalThis as unknown as { readonly Buffer?: { from(input: string): { toString(encoding: 'base64'): string } } }).Buffer;
  if (buffer !== undefined) return buffer.from(value).toString('base64');
  throw new Error('Base64 encoding is not available in this runtime.');
}

function otelAttributes(values: Readonly<Record<string, unknown>>): ReadonlyArray<OtelKeyValue> {
  const attributes: OtelKeyValue[] = [];
  for (const [key, value] of Object.entries(values)) {
    const otelValue = otelAnyValue(value);
    if (otelValue !== undefined) attributes.push({ key, value: otelValue });
  }
  return attributes;
}

function otelAnyValue(value: unknown): OtelAnyValue | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value === '' ? undefined : { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) {
    const values = value.map(otelAnyValue).filter((item): item is OtelAnyValue => item !== undefined);
    return values.length === 0 ? undefined : { arrayValue: { values } };
  }
  return { stringValue: safeJson(value) };
}

function unixNano(value: string): string {
  const millis = Date.parse(value);
  const safeMillis = Number.isFinite(millis) ? millis : Date.now();
  return (BigInt(safeMillis) * 1_000_000n).toString();
}

function otelTraceId(value: string): string {
  const normalized = normalizedHex(value, 32);
  return normalized ?? stableHex(value, 32);
}

function otelSpanId(value: string): string {
  const normalized = normalizedHex(value, 16);
  return normalized ?? stableHex(value, 16);
}

// The span id seed. `requestId` is STABLE across every attempt of a request:
// the core reuses one requestId for each retry and failover route (run-call.ts),
// and the gateway's minted request id reaches every ModelGroup member the Engine
// tries. Yet a span is exported PER attempt (an onError per failed try plus the
// final onResponse). If the span id derived from `requestId` alone, every
// attempt would emit an identical span id and collide. The core mints a fresh
// `startedAt` each route iteration, so mixing it in gives each attempt a
// distinct span id while the trace id (from traceId/trajectoryId/requestId)
// stays shared.
function spanIdSeed(start: OtelCallStart): string {
  return `${start.requestId}\u0000${start.startedAt}`;
}

function normalizedHex(value: string, length: 16 | 32): string | undefined {
  const cleaned = value.replace(/-/g, '').toLowerCase();
  if (!new RegExp(`^[a-f0-9]{${length}}$`).test(cleaned)) return undefined;
  if (/^0+$/.test(cleaned)) return undefined;
  return cleaned;
}

function stableHex(value: string, length: number): string {
  let output = '';
  let seed = 0x811c9dc5;
  while (output.length < length) {
    seed = fnv1a(`${seed}:${value}`);
    output += seed.toString(16).padStart(8, '0');
  }
  const hex = output.slice(0, length);
  return /^0+$/.test(hex) ? `1${hex.slice(1)}` : hex;
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// A low-cardinality class for `error.type`: the provider's code or type token,
// else the router's own error kind.
function errorClass(error: unknown): string {
  const fields = structuredErrorFields(error);
  return fields.code ?? fields.type ?? (isRecord(error) ? sanitizeErrorToken(error['kind']) : null) ?? '_OTHER';
}

function readableError(error: unknown): string | undefined {
  if (typeof error === 'string') return error;
  if (!isRecord(error)) return undefined;
  const message = error['message'];
  if (typeof message === 'string') return message;
  const kind = error['kind'];
  return typeof kind === 'string' ? kind : safeJson(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
