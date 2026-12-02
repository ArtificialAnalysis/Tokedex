// OTLP HTTP payload → structured `OtelCallExport[]`.
//
// The ingest API accepts the OTLP/HTTP trace payload the SDK's
// `createOtelHttpDrain` sends (see observability/otel.ts `otelPayloadForCall`),
// so a direct-SDK user only changes the URL. Rather than re-implement the store's allowlist, this maps each OTLP
// span back to the SAME `OtelCallExport` intermediate the in-process recorder
// produces, and the caller runs it through the EXISTING `toStoredCall` allowlist
// (store/ingest.ts). That means one security boundary, one capture gate, one set
// of sentinel tests — the wire path and the in-process path converge.
//
// Attribute reading takes tokedex.* first, then GenAI/OpenInference
// fallbacks, so first-party gateway spans and generic third-party OTLP both
// land. TEXT is NOT gated here — it rides
// through on `traceEvents[].data`, and `toStoredCall` applies the capture gate
// (masterCapture AND the span's `tokedex.capture_text`) at the store boundary,
// exactly as it does for the in-process drain.
//
// Principal attribution (`tokedex.key.id`, `.user.id`, `.workspace.id`,
// `.principal.kind`) is never read: it names the key a gateway authenticated,
// and an OTLP sender holds only the ingest token, so whatever a payload claims,
// an ingested span is unattributed and cannot forge per-user usage.

import type { OtelCallEnd, OtelCallExport, OtelCallStart, OtelExportRecord, OtelTraceEvent } from '../otel.js';
import { isGatewayOutcomeStatusCode } from '@tokedex/ports';

/** The prefix on the request and trace ids of every span received over OTLP. */
export const INGESTED_ID_PREFIX = 'ingest:';

type OtelPrimitive = string | number | boolean;
type OtelValue = OtelPrimitive | ReadonlyArray<OtelPrimitive> | Record<string, unknown>;

export interface OtelIngestParse {
  readonly calls: ReadonlyArray<OtelExportRecord>;
  // Count of spans seen (== calls produced); surfaced in the ingest response.
  readonly spans: number;
}

export function otelCallExportsFromPayload(payload: unknown): OtelIngestParse {
  if (!isRecord(payload)) return { calls: [], spans: 0 };
  const calls: OtelExportRecord[] = [];
  for (const resourceSpan of recordArray(payload['resourceSpans'])) {
    // Resource-level attributes carry project identity for third-party/vendor
    // exporters that set it once per resource rather than per span.
    const resource = isRecord(resourceSpan['resource']) ? resourceSpan['resource'] : undefined;
    const resourceAttributes = attributeMap(resource?.['attributes']);
    for (const scopeSpan of recordArray(resourceSpan['scopeSpans'])) {
      for (const span of recordArray(scopeSpan['spans'])) {
        const call = callFromSpan(span, resourceAttributes);
        if (call !== undefined) calls.push(call);
      }
    }
  }
  return { calls, spans: calls.length };
}

function callFromSpan(span: Record<string, unknown>, resourceAttributes: ReadonlyMap<string, OtelValue>): OtelExportRecord | undefined {
  const attributes = attributeMap(span['attributes']);
  const spanName = stringValue(span['name']);
  const traceIdValue = stringValue(span['traceId']);
  // A span id is unique only within its trace (OTLP), so a span that names no
  // request id is filed by both.
  const spanId = stringValue(span['spanId']);
  const senderRequestId = stringAttr(attributes, 'tokedex.request.id') ?? (spanId === undefined ? fallbackId(spanName, traceIdValue) : traceIdValue === undefined ? spanId : `${traceIdValue}:${spanId}`);
  // A sender names its own ids, and the gateway returns the ids it records under
  // to every client, so an ingested span is filed apart from them: it can neither
  // replace a gateway record nor join a gateway trace.
  const requestId = `${INGESTED_ID_PREFIX}${senderRequestId}`;
  const senderTrajectoryId = stringAttr(attributes, 'tokedex.trajectory_id') ?? traceIdValue ?? senderRequestId;
  const trajectoryId = `${INGESTED_ID_PREFIX}${senderTrajectoryId}`;
  // Its trace is a session grouped by the sender, found by the id it sent.
  const session = { sessionSource: 'otlp', clientTrajectoryId: senderTrajectoryId } as const;
  const provider = providerFromSpan(spanName, attributes);
  const model = modelFromSpan(spanName, attributes);
  const startedAt = isoFromUnixNano(span['startTimeUnixNano']);
  const endedAt = isoFromUnixNano(span['endTimeUnixNano'] ?? span['startTimeUnixNano']);
  const traceId = stringAttr(attributes, 'tokedex.trace_id') ?? traceIdValue;
  const agentName = stringAttr(attributes, 'tokedex.agent.name');
  const keyHash = stringAttr(attributes, 'tokedex.key.hash');
  const keyLabel = stringAttr(attributes, 'tokedex.key.label');
  // Project identity: span attrs first (first-party gateway spans emit
  // `tokedex.project.*`), then resource-level fallbacks for third-party
  // exporters — the exact precedence the console receiver uses.
  const projectId =
    stringAttr(attributes, 'tokedex.project.id') ??
    stringAttr(resourceAttributes, 'tokedex.project.id') ??
    stringAttr(resourceAttributes, 'project.id');
  const projectName =
    stringAttr(attributes, 'tokedex.project.name') ??
    stringAttr(resourceAttributes, 'tokedex.project.name') ??
    stringAttr(resourceAttributes, 'project.name') ??
    stringAttr(resourceAttributes, 'braintrust.project.name') ??
    stringAttr(resourceAttributes, 'arize.project.name');

  const kind = stringAttr(attributes, 'tokedex.span.kind');
  if (kind !== undefined && kind !== 'provider_call' && kind !== 'gateway_request_outcome') return undefined;
  if (kind === 'gateway_request_outcome') {
    // A hostile OTLP sender cannot smuggle a provider-shaped record through the
    // providerless variant. Reject the whole span rather than coercing values.
    if (
      stringAttr(attributes, 'tokedex.provider') !== undefined ||
      stringAttr(attributes, 'tokedex.model') !== undefined ||
      stringAttr(attributes, 'gen_ai.provider.name') !== undefined ||
      stringAttr(attributes, 'gen_ai.request.model') !== undefined ||
      stringAttr(attributes, 'gen_ai.response.model') !== undefined ||
      recordArray(span['events']).length !== 0 ||
      booleanAttr(attributes, 'tokedex.capture_text') === true ||
      OUTCOME_FORBIDDEN_ATTRIBUTES.some((key) => attributes.has(key))
    ) return undefined;
    const terminalStatus = isRecord(span['status']) ? span['status']['code'] : undefined;
    const status = numberAttr(attributes, 'http.response.status_code');
    const code = stringAttr(attributes, 'tokedex.error.code');
    const type = stringAttr(attributes, 'tokedex.error.type');
    const endpoint = endpointOf(attributes);
    if (!isErrorStatus(terminalStatus) || status === undefined || code === undefined || type !== 'compiled_gateway' || !isGatewayOutcomeStatusCode(status, code)) return undefined;
    return { kind, requestId, trajectoryId, ...session, endpoint, startedAt, endedAt, status, code, type };
  }

  const start: OtelCallStart = {
    requestId,
    trajectoryId,
    ...session,
    ...(traceId !== undefined ? { traceId } : {}),
    endpoint: endpointOf(attributes),
    ...(agentName !== undefined ? { agentName } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(projectName !== undefined ? { projectName } : {}),
    provider,
    model,
    startedAt,
    ...(keyHash !== undefined ? { keyHash } : {}),
    ...(keyLabel !== undefined ? { keyLabel } : {}),
    tags: arrayStringAttr(attributes, 'tokedex.tags'),
    requestSummary: {
      messageCount: numberAttr(attributes, 'tokedex.request.message_count') ?? 0,
      hasTools: booleanAttr(attributes, 'tokedex.request.has_tools') ?? false,
      hasImages: booleanAttr(attributes, 'tokedex.request.has_images') ?? false,
      hasReasoning: booleanAttr(attributes, 'tokedex.request.has_reasoning') ?? false,
      toolCount: numberAttr(attributes, 'tokedex.request.tool_count') ?? 0,
    },
    // The per-call opt-in. `toStoredCall` ANDs this with the store's master
    // switch — a payload alone can never force text to be persisted.
    captureText: booleanAttr(attributes, 'tokedex.capture_text') === true,
  };

  const traceEvents = traceEventsFromSpan(span, attributes, provider, model);
  const status = isRecord(span['status']) ? span['status'] : undefined;
  const isError = isErrorStatus(status?.['code']);

  // A failed call can have used tokens too, as a response its provider marked
  // failed does, so usage and cost are read whatever the status.
  const usage = usageFromAttributes(attributes);
  const costUsd = numberAttr(attributes, 'tokedex.cost.usd') ?? numberAttr(attributes, 'gen_ai.usage.cost');
  const spent = { ...(usage === undefined ? {} : { usage }), ...(costUsd === undefined ? {} : { costUsd }) };

  if (isError) {
    const message = stringValue(status?.['message']) ?? stringAttr(attributes, 'error.message') ?? 'OTLP span ended with error status';
    // The wire names the error's class in `error.type`, where the gateway
    // exports the provider's code first; it carries no other structured field,
    // so none is inferred. `toStoredError` sanitizes the class and gates the message.
    const errorClass = stringAttr(attributes, 'error.type');
    const code = errorClass === undefined || errorClass === '_OTHER' ? {} : { code: errorClass };
    return { start, terminal: { endedAt, error: { message, ...code }, ...spent }, traceEvents };
  }

  return {
    start,
    terminal: {
      endedAt,
      durationMs: numberAttr(attributes, 'tokedex.duration_ms') ?? durationMs(span['startTimeUnixNano'], span['endTimeUnixNano']) ?? 0,
      finishReason: finishReasonOf(attributes) ?? 'unknown',
      ...spent,
    },
    traceEvents,
  };
}

const OUTCOME_FORBIDDEN_ATTRIBUTES = [
  'gen_ai.input.messages', 'gen_ai.output.messages', 'gen_ai.usage.input_tokens', 'gen_ai.usage.output_tokens',
  'gen_ai.usage.total_tokens', 'tokedex.usage.input_tokens', 'tokedex.usage.output_tokens',
  'tokedex.usage.total_tokens', 'tokedex.request.message_count', 'tokedex.request.has_tools',
  'tokedex.request.has_images', 'tokedex.request.has_reasoning', 'tokedex.request.tool_count',
  'tokedex.cost.usd', 'error.message',
];

function traceEventsFromSpan(
  span: Record<string, unknown>,
  attributes: ReadonlyMap<string, OtelValue>,
  provider: string,
  model: string
): OtelTraceEvent[] {
  const events: OtelTraceEvent[] = [];
  for (const spanEvent of recordArray(span['events'])) {
    const eventAttributes = attributeMap(spanEvent['attributes']);
    const eventName = stringValue(spanEvent['name']);
    const stage = stringAttr(eventAttributes, 'tokedex.event.stage') ?? eventName?.replace(/^tokedex\./, '') ?? 'event';
    const dataJson = stringAttr(eventAttributes, 'tokedex.event.data_json');
    events.push({
      at: isoFromUnixNano(spanEvent['timeUnixNano'] ?? span['startTimeUnixNano']),
      stage,
      provider: stringAttr(eventAttributes, 'tokedex.provider') ?? provider,
      model: stringAttr(eventAttributes, 'tokedex.model') ?? model,
      // Reconstruct the original structured `data`. It may carry text — that is
      // fine: `toStoredCall` nulls text under capture-off. Absent when the event
      // had no data (a data-free timeline row).
      ...(dataJson !== undefined ? { data: parseJsonMaybe(dataJson) } : {}),
    });
  }
  // Fallback for third-party/OpenInference spans with no explicit Tokedex attributes
  // stage events: synthesize request/response stage events from message
  // attributes so their text still flows through the SAME capture gate.
  if (!events.some((e) => e.stage === 'pre-submit')) {
    const request = payloadFromAttributes(attributes, REQUEST_PAYLOAD_SOURCES);
    if (request !== undefined) events.push({ at: isoFromUnixNano(span['startTimeUnixNano']), stage: 'pre-submit', provider, model, data: { request } });
  }
  if (!events.some((e) => e.stage === 'completion' || e.stage === 'cache-lookup')) {
    const response = payloadFromAttributes(attributes, RESPONSE_PAYLOAD_SOURCES);
    if (response !== undefined) events.push({ at: isoFromUnixNano(span['endTimeUnixNano'] ?? span['startTimeUnixNano']), stage: 'completion', provider, model, data: { response } });
  }
  return events;
}

interface PayloadSource {
  readonly key: string;
  readonly wrap?: string;
}
const REQUEST_PAYLOAD_SOURCES: ReadonlyArray<PayloadSource> = [{ key: 'input.value' }, { key: 'gen_ai.input.messages', wrap: 'messages' }, { key: 'gen_ai.prompt', wrap: 'prompt' }];
const RESPONSE_PAYLOAD_SOURCES: ReadonlyArray<PayloadSource> = [{ key: 'output.value' }, { key: 'gen_ai.output.messages', wrap: 'messages' }, { key: 'gen_ai.completion', wrap: 'text' }];

function payloadFromAttributes(attributes: ReadonlyMap<string, OtelValue>, sources: ReadonlyArray<PayloadSource>): unknown | undefined {
  for (const source of sources) {
    const value = stringAttr(attributes, source.key);
    if (value === undefined) continue;
    const parsed = parseJsonMaybe(value);
    return source.wrap === undefined ? parsed : { [source.wrap]: parsed };
  }
  return undefined;
}

function usageFromAttributes(attributes: ReadonlyMap<string, OtelValue>): OtelCallEnd['usage'] {
  const inputTokens = numberAttr(attributes, 'tokedex.usage.input_tokens') ?? numberAttr(attributes, 'gen_ai.usage.input_tokens');
  const outputTokens = numberAttr(attributes, 'tokedex.usage.output_tokens') ?? numberAttr(attributes, 'gen_ai.usage.output_tokens');
  const totalTokens = numberAttr(attributes, 'tokedex.usage.total_tokens') ?? numberAttr(attributes, 'gen_ai.usage.total_tokens');
  const cachedInputTokens = numberAttr(attributes, 'tokedex.usage.cached_input_tokens') ?? numberAttr(attributes, 'gen_ai.usage.cache_read.input_tokens');
  const cacheCreationInputTokens = numberAttr(attributes, 'tokedex.usage.cache_creation_input_tokens') ?? numberAttr(attributes, 'gen_ai.usage.cache_creation.input_tokens');
  const reasoningOutputTokens = numberAttr(attributes, 'tokedex.usage.reasoning_output_tokens') ?? numberAttr(attributes, 'gen_ai.usage.reasoning.output_tokens');
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined && cachedInputTokens === undefined && cacheCreationInputTokens === undefined && reasoningOutputTokens === undefined) return undefined;
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    totalTokens: totalTokens ?? (inputTokens ?? 0) + (outputTokens ?? 0),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheCreationInputTokens === undefined ? {} : { cacheCreationInputTokens }),
    ...(reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens }),
  };
}

// --- attribute helpers --------------------------------------------------------

function endpointOf(attributes: ReadonlyMap<string, OtelValue>): OtelCallStart['endpoint'] {
  const explicit = stringAttr(attributes, 'tokedex.endpoint');
  if (explicit === 'chat_completions' || explicit === 'responses' || explicit === 'messages' || explicit === 'direct') return explicit;
  const operation = stringAttr(attributes, 'gen_ai.operation.name');
  if (operation === 'responses') return 'responses';
  if (operation === 'messages') return 'messages';
  return 'chat_completions';
}

function providerFromSpan(spanName: string | undefined, attributes: ReadonlyMap<string, OtelValue>): string {
  return (
    stringAttr(attributes, 'tokedex.provider') ??
    stringAttr(attributes, 'gen_ai.provider.name') ??
    stringAttr(attributes, 'gen_ai.system') ??
    stringAttr(attributes, 'llm.provider') ??
    providerModelFromName(spanName).provider ??
    'unknown'
  );
}

function modelFromSpan(spanName: string | undefined, attributes: ReadonlyMap<string, OtelValue>): string {
  return (
    stringAttr(attributes, 'tokedex.model') ??
    stringAttr(attributes, 'gen_ai.response.model') ??
    stringAttr(attributes, 'llm.model_name') ??
    providerModelFromName(spanName).model ??
    stringAttr(attributes, 'gen_ai.request.model') ??
    'unknown'
  );
}

function providerModelFromName(name: string | undefined): { readonly provider?: string; readonly model?: string } {
  const match = /^llm\s+([^/]+)\/(.+)$/.exec(name ?? '');
  const provider = match?.[1];
  const model = match?.[2];
  return provider === undefined || model === undefined ? {} : { provider, model };
}

function finishReasonOf(attributes: ReadonlyMap<string, OtelValue>): string | undefined {
  return stringAttr(attributes, 'tokedex.finish_reason') ?? arrayStringAttr(attributes, 'gen_ai.response.finish_reasons')[0];
}

function isErrorStatus(code: unknown): boolean {
  if (typeof code === 'number') return code === 2;
  const normalized = typeof code === 'string' ? code.trim().toUpperCase() : '';
  return normalized === '2' || normalized === 'ERROR' || normalized === 'STATUS_CODE_ERROR';
}

function attributeMap(attributes: unknown): Map<string, OtelValue> {
  const output = new Map<string, OtelValue>();
  for (const attribute of recordArray(attributes)) {
    if (typeof attribute['key'] !== 'string' || attribute['value'] === undefined) continue;
    const value = valueFromOtelAny(attribute['value']);
    if (value !== undefined) output.set(attribute['key'], value);
  }
  return output;
}

function valueFromOtelAny(value: unknown): OtelValue | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value['stringValue'] === 'string') return value['stringValue'];
  if (typeof value['boolValue'] === 'boolean') return value['boolValue'];
  if (typeof value['intValue'] === 'number') return value['intValue'];
  if (typeof value['intValue'] === 'string') return Number(value['intValue']);
  if (typeof value['doubleValue'] === 'number') return value['doubleValue'];
  const arrayValue = value['arrayValue'];
  if (isRecord(arrayValue) && Array.isArray(arrayValue['values'])) {
    return arrayValue['values'].map(valueFromOtelAny).filter((item): item is OtelPrimitive => isPrimitive(item));
  }
  return undefined;
}

function stringAttr(attributes: ReadonlyMap<string, OtelValue>, key: string): string | undefined {
  const value = attributes.get(key);
  return typeof value === 'string' && value !== '' ? value : undefined;
}
function numberAttr(attributes: ReadonlyMap<string, OtelValue>, key: string): number | undefined {
  const value = attributes.get(key);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function booleanAttr(attributes: ReadonlyMap<string, OtelValue>, key: string): boolean | undefined {
  const value = attributes.get(key);
  return typeof value === 'boolean' ? value : undefined;
}
function arrayStringAttr(attributes: ReadonlyMap<string, OtelValue>, key: string): ReadonlyArray<string> {
  const value = attributes.get(key);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : [];
}
function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function isoFromUnixNano(value: unknown): string {
  const now = new Date().toISOString();
  if (value === undefined || value === '' || value === null) return now;
  try {
    const millis = Number(BigInt(String(value)) / 1_000_000n);
    return Number.isFinite(millis) ? new Date(millis).toISOString() : now;
  } catch {
    return now;
  }
}
function durationMs(start: unknown, end: unknown): number | undefined {
  if (start === undefined || end === undefined || start === null || end === null) return undefined;
  try {
    return Math.max(Number((BigInt(String(end)) - BigInt(String(start))) / 1_000_000n), 0);
  } catch {
    return undefined;
  }
}
function parseJsonMaybe(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
function fallbackId(spanName: string | undefined, traceId: string | undefined): string {
  return `otlp_${(spanName ?? traceId ?? 'span').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 48) || 'span'}_${Math.random().toString(16).slice(2, 10)}`;
}

function isPrimitive(value: unknown): value is OtelPrimitive {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function recordArray(value: unknown): ReadonlyArray<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}
