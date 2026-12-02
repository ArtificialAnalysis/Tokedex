// The ingest allowlist for the embedded store.
//
// This is the security boundary that DASH1 requires and that the sentinel test
// exercises: it maps a finished call (`OtelCallExport` — the same structured
// value the OTLP drains receive) onto a `StoredCall`, and it NEVER lets raw
// prompt / completion / tool / error TEXT reach the row unless text capture is
// effectively enabled for this call.
//
// "Effectively enabled" is `masterCapture AND call.start.captureText`:
//   - masterCapture is the server-side switch on the store itself — a deliberate
//     operator decision, mirroring the console's `TOKEDEX_CONSOLE_TEXT_CAPTURE`
//     master switch (otel-ingest.ts). It defaults OFF.
//   - start.captureText is the per-request opt-in already resolved upstream.
// The gate is applied HERE, at the store boundary — we do not trust that the
// upstream trace-event `data` is already text-free, because a per-request
// capture opt-in can populate it with text even when THIS store is configured
// not to persist any. Operational fields (status, tokens, cost, timing,
// provider, model, agent, key hash/label, attribution, tags, request-shape
// counts) are always allowed.

import type { OtelAttribution, OtelCallEnd, OtelCallError, OtelCallExport, OtelExportRecord, OtelGatewayRequestOutcome, OtelSession } from '../otel.js';
import { errorMessage, structuredErrorFields } from '../error-fields.js';
import type { StoredCall, StoredError, StoredTraceEvent, StoredUsage } from './records.js';

export interface IngestOptions {
  // The store's server-side text-capture master switch (default OFF at the
  // caller). Text is persisted only when this AND the per-call opt-in are true.
  readonly masterCapture: boolean;
}

export function toStoredCall(call: OtelCallExport, options: IngestOptions): StoredCall {
  const { start, terminal, traceEvents } = call;
  const isError = 'error' in terminal;
  const captureText = options.masterCapture && start.captureText === true;

  const usage = toStoredUsage(terminal);
  const events = traceEvents.map((event) => toStoredEvent(event, captureText));

  // Text payloads ride the trace events; extract them only under capture. Even
  // when absent, the timeline rows (data-free) are preserved by `events` above.
  const requestJson = captureText ? payloadJson(traceEvents, REQUEST_STAGES, 'request') : null;
  const responseJson = captureText ? payloadJson(traceEvents, RESPONSE_STAGES, 'response') : null;

  const error: StoredError | null = isError ? toStoredError((terminal as OtelCallError).error, captureText) : null;

  return {
    kind: 'provider_call',
    requestId: start.requestId,
    trajectoryId: start.sessionId ?? start.trajectoryId,
    ...storedSession(start),
    otelTraceId: start.traceId ?? null,
    title: deriveTitle(start),
    endpoint: start.endpoint,
    agentName: start.agentName ?? null,
    // Project identity is non-text metadata — always persisted, never gated.
    projectId: start.projectId ?? null,
    projectName: start.projectName ?? null,
    provider: start.provider,
    model: start.model,
    status: isError ? 'error' : 'ok',
    keyHash: start.keyHash ?? null,
    keyLabel: start.keyLabel ?? null,
    ...storedAttribution(start),
    startedAt: start.startedAt,
    endedAt: terminal.endedAt,
    durationMs: durationMs(start.startedAt, terminal),
    finishReason: isError ? null : (terminal as OtelCallEnd).finishReason ?? null,
    usage,
    requestShape: {
      messageCount: start.requestSummary.messageCount,
      hasTools: start.requestSummary.hasTools,
      hasImages: start.requestSummary.hasImages,
      hasReasoning: start.requestSummary.hasReasoning,
      toolCount: start.requestSummary.toolCount ?? 0,
    },
    toolCalls: toolCallsFromEvents(traceEvents),
    toolCallNames: toolCallNamesFromEvents(traceEvents),
    tags: [...start.tags],
    error,
    captureText,
    requestJson,
    responseJson,
    events,
  };
}

/** Maps either a real provider call or a providerless pre-admission outcome. */
export function toStoredRecord(record: OtelExportRecord, options: IngestOptions): StoredCall {
  return record.kind === 'gateway_request_outcome'
    ? toStoredGatewayRequestOutcome(record)
    : toStoredCall(record, options);
}

function storedSession(session: OtelSession): Pick<StoredCall, 'sessionSource' | 'clientTrajectoryId'> {
  return {
    ...(session.sessionSource === undefined ? {} : { sessionSource: session.sessionSource }),
    ...(session.clientTrajectoryId === undefined ? {} : { clientTrajectoryId: session.clientTrajectoryId }),
  };
}

function toStoredGatewayRequestOutcome(outcome: OtelGatewayRequestOutcome): StoredCall {
  return {
    kind: 'gateway_request_outcome',
    requestId: outcome.requestId,
    trajectoryId: outcome.sessionId ?? outcome.trajectoryId,
    ...storedSession(outcome),
    otelTraceId: null,
    title: 'Gateway request rejected',
    endpoint: outcome.endpoint,
    agentName: null,
    projectId: null,
    projectName: null,
    provider: null,
    model: null,
    status: 'error',
    keyHash: null,
    keyLabel: null,
    ...storedAttribution(outcome),
    startedAt: outcome.startedAt,
    endedAt: outcome.endedAt,
    durationMs: computedDurationMs(outcome.startedAt, outcome.endedAt),
    finishReason: null,
    usage: { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: null },
    requestShape: null,
    toolCalls: 0,
    toolCallNames: [],
    tags: [],
    error: {
      httpStatus: outcome.status, code: outcome.code, type: outcome.type, retryable: outcome.status === 429 || outcome.status >= 500, message: null,
      ...(outcome.causeClass === undefined ? {} : { causeClass: outcome.causeClass }),
      ...(outcome.check === undefined ? {} : { check: outcome.check }),
      ...(outcome.fingerprint === undefined ? {} : { fingerprint: outcome.fingerprint }),
    },
    captureText: false,
    requestJson: null,
    responseJson: null,
    events: [],
  };
}

// Copied only when present, so an unattributed call is the same record it was
// before attribution existed.
function storedAttribution(attribution: OtelAttribution): Pick<StoredCall, 'keyId' | 'userId' | 'workspaceId' | 'principalKind'> {
  return {
    ...(attribution.keyId !== undefined ? { keyId: attribution.keyId } : {}),
    ...(attribution.userId !== undefined ? { userId: attribution.userId } : {}),
    ...(attribution.workspaceId !== undefined ? { workspaceId: attribution.workspaceId } : {}),
    ...(attribution.principalKind !== undefined ? { principalKind: attribution.principalKind } : {}),
  };
}

const REQUEST_STAGES = new Set(['pre-submit']);
const RESPONSE_STAGES = new Set(['completion', 'cache-lookup']);

function toStoredEvent(
  event: OtelCallExport['traceEvents'][number],
  captureText: boolean
): StoredTraceEvent {
  return {
    at: event.at,
    stage: event.stage,
    provider: event.provider,
    model: event.model,
    // The whole `data` blob is capture-gated: upstream may have populated it with
    // text under a per-request opt-in, so we drop it entirely unless THIS store
    // is allowed to persist text.
    dataJson: captureText && event.data !== undefined ? safeJson(event.data) : null,
  };
}

// A failed call carries usage only when its provider reported some before it
// failed, as a response marked failed can.
function toStoredUsage(terminal: OtelCallEnd | OtelCallError): StoredUsage {
  const u = terminal.usage;
  if (u === undefined) {
    return { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: terminal.costUsd ?? null };
  }
  const inputTokens = u.inputTokens;
  const outputTokens = u.outputTokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens: u.totalTokens,
    cachedInputTokens: u.cachedInputTokens ?? null,
    cacheCreationInputTokens: u.cacheCreationInputTokens ?? null,
    reasoningOutputTokens: u.reasoningOutputTokens ?? null,
    costUsd: terminal.costUsd ?? null,
  };
}

// Pull a text payload out of the first matching stage event. The recorder wraps
// captured text as `{ request: … }` / `{ response: … }`; fall back to the whole
// `data` blob if a sender used a different envelope.
function payloadJson(
  traceEvents: OtelCallExport['traceEvents'],
  stages: ReadonlySet<string>,
  key: 'request' | 'response'
): string | null {
  for (const event of traceEvents) {
    if (!stages.has(event.stage) || event.data === undefined) continue;
    const data = event.data;
    if (typeof data === 'object' && data !== null && key in (data as Record<string, unknown>)) {
      return safeJson((data as Record<string, unknown>)[key]);
    }
    return safeJson(data);
  }
  return null;
}

// Per-span tool-call METRIC, derived from the completion trace event. The
// recorder emits the count both ways: as `toolCallCount` in the capture-off
// summary, and as `response.toolCalls[]` under capture — so this survives with
// text capture OFF (it's a number, never persisted text). `requestShape.toolCount`
// is a DIFFERENT quantity (tools OFFERED in the request).
function toolCallsFromEvents(traceEvents: OtelCallExport['traceEvents']): number {
  for (const event of traceEvents) {
    if (event.stage !== 'completion' && event.stage !== 'cache-lookup') continue;
    const data = event.data;
    if (typeof data !== 'object' || data === null) continue;
    const record = data as Record<string, unknown>;
    if (typeof record['toolCallCount'] === 'number') return record['toolCallCount'];
    const response = record['response'];
    if (typeof response === 'object' && response !== null && Array.isArray((response as { toolCalls?: unknown }).toolCalls)) {
      return (response as { toolCalls: ReadonlyArray<unknown> }).toolCalls.length;
    }
    const result = record['result'];
    if (isRecord(result) && Array.isArray(result['responses'])) {
      return result['responses'].flatMap((value) => isRecord(value) && Array.isArray(value['output']) ? value['output'] : [])
        .filter((item) => isRecord(item) && item['type'] === 'function_call').length;
    }
  }
  return 0;
}

// Per-span tool-call NAME metric, derived from the completion trace event —
// the identifier companion to `toolCallsFromEvents`. The recorder emits names
// both ways: as `toolCallNames` in the capture-off summary (names only, never
// arguments), and derivable from `response.toolCalls[].name` under capture — so
// this survives with text capture OFF (names are identifiers, not persisted
// text). Order and multiplicity are preserved, so `length` matches the count.
function toolCallNamesFromEvents(traceEvents: OtelCallExport['traceEvents']): ReadonlyArray<string> {
  for (const event of traceEvents) {
    if (event.stage !== 'completion' && event.stage !== 'cache-lookup') continue;
    const data = event.data;
    if (typeof data !== 'object' || data === null) continue;
    const record = data as Record<string, unknown>;
    const summaryNames = record['toolCallNames'];
    if (Array.isArray(summaryNames)) {
      return summaryNames.filter((name): name is string => typeof name === 'string');
    }
    const response = record['response'];
    if (typeof response === 'object' && response !== null && Array.isArray((response as { toolCalls?: unknown }).toolCalls)) {
      return (response as { toolCalls: ReadonlyArray<unknown> }).toolCalls
        .map((call) => (isRecord(call) && typeof call['name'] === 'string' ? call['name'] : undefined))
        .filter((name): name is string => name !== undefined);
    }
    const result = record['result'];
    if (isRecord(result) && Array.isArray(result['responses'])) {
      return result['responses'].flatMap((value) => isRecord(value) && Array.isArray(value['output']) ? value['output'] : [])
        .map((item) => isRecord(item) && item['type'] === 'function_call' && typeof item['name'] === 'string' ? item['name'] : undefined)
        .filter((name): name is string => name !== undefined);
    }
  }
  return [];
}

function deriveTitle(start: OtelCallExport['start']): string {
  const agent = start.agentName?.trim();
  if (agent !== undefined && agent !== '') return agent;
  return `${start.provider}/${start.model}`;
}

function durationMs(startedAt: string, terminal: OtelCallEnd | OtelCallError): number | null {
  if (!('error' in terminal)) return terminal.durationMs ?? computedDurationMs(startedAt, terminal.endedAt);
  return computedDurationMs(startedAt, terminal.endedAt);
}

function computedDurationMs(startedAt: string, endedAt: string): number | null {
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(end - start, 0);
}

// Bounded-error mapping (F2 / F2-a). Structured signal (httpStatus/code/type/
// retryable) is always extracted; the freeform `message` is captured ONLY under
// capture. `code`/`type` pass through the bounded-token sanitizer so an echoing
// provider can't smuggle user text through the structured fields.
function toStoredError(error: unknown, captureText: boolean): StoredError {
  return { ...structuredErrorFields(error), message: captureText ? errorMessage(error) : null };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    // Circular / non-serializable payloads must not blow up ingest; drop to a
    // marker rather than throw into the drain.
    return '"[unserializable]"';
  }
}
