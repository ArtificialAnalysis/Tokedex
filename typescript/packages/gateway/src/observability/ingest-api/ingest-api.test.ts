import { computeMasterKeyVerifier } from '../../auth/master-key.js';
import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { createEmbeddedObservability, type EmbeddedObservability } from '../store/index.js';
import { otelPayloadForCall, otelPayloadForGatewayRequestOutcome } from '../otel.js';
import type { OtelCallEnd, OtelCallExport } from '../otel.js';
import { otelCallExportsFromPayload } from './otlp-to-call.js';
import { storedCallsFromOtlp } from './ingest.js';
import { toStoredRecord } from '../store/ingest.js';
import { createObservabilityReadApp, type ObservabilityIngestConfig } from '../read-api/router.js';
import { testEnv } from '../../test-env.fixtures.js';

const MASTER = 'master-secret';
// ONE env for the suite, carrying the pinned verifier root: the gate
// resolves the root from `deps.env`, so the verifier and the check must share it.
const ENV = testEnv();
const INGEST = 'ingest-token-xyz';

function app(emb: EmbeddedObservability, ingestOverrides: Partial<ObservabilityIngestConfig> = {}) {
  return createObservabilityReadApp({
    env: ENV,
    masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV),
    readModel: emb.readModel,
    captureText: emb.captureText,
    status: () => emb.status(),
    ingest: { token: INGEST, captureText: emb.captureText, record: (calls) => emb.store.recordBatch(calls), ...ingestOverrides },
  });
}

// Build the SAME OTLP/HTTP payload the SDK's createOtelHttpDrain sends.
function otlp(options: {
  trajectoryId: string;
  provider?: string;
  model?: string;
  captureText?: boolean;
  promptText?: string;
  responseText?: string;
  error?: string;
  projectId?: string;
  projectName?: string;
  toolCallNames?: ReadonlyArray<string>;
  withoutUsage?: boolean;
  usage?: OtelCallEnd['usage'];
}): unknown {
  const provider = options.provider ?? 'openai';
  const model = options.model ?? 'gpt-4o-mini';
  const start: OtelCallExport['start'] = {
    requestId: `${options.trajectoryId}-req`,
    trajectoryId: options.trajectoryId,
    endpoint: 'chat_completions',
    provider,
    model,
    startedAt: '2026-07-01T10:00:00.000Z',
    tags: ['prod'],
    ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
    ...(options.projectName !== undefined ? { projectName: options.projectName } : {}),
    requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false, toolCount: 0 },
    captureText: options.captureText ?? false,
  };
  const traceEvents: OtelCallExport['traceEvents'] = [
    { at: '2026-07-01T10:00:00.100Z', stage: 'pre-submit', provider, model, data: { request: { messages: [{ role: 'user', content: options.promptText ?? 'hi' }] } } },
    {
      at: '2026-07-01T10:00:00.500Z',
      stage: 'completion',
      provider,
      model,
      // Emitted tool-call NAMES ride the completion summary alongside the count —
      // the same capture-independent channel the count uses (no dedicated span
      // attr), so they survive the OTLP wire round-trip via tokedex.event.data_json.
      data: {
        response: { text: options.responseText ?? 'ok' },
        toolCallCount: options.toolCallNames?.length ?? 0,
        ...(options.toolCallNames !== undefined ? { toolCallNames: options.toolCallNames } : {}),
      },
    },
  ];
  const terminal: OtelCallExport['terminal'] =
    options.error !== undefined
      ? { endedAt: '2026-07-01T10:00:00.600Z', error: { message: options.error } }
      : {
          endedAt: '2026-07-01T10:00:00.600Z', durationMs: 600, finishReason: options.withoutUsage ? 'unknown' : 'stop',
          ...(options.withoutUsage ? {} : { usage: options.usage ?? { inputTokens: 100, outputTokens: 50, totalTokens: 150 }, costUsd: 0.002 }),
        };
  return otelPayloadForCall({ start, terminal, traceEvents });
}

type MutableOutcomePayload = {
  resourceSpans: Array<{
    scopeSpans: Array<{
      spans: Array<{
        attributes: Array<{ key: string; value: Record<string, unknown> }>;
        events: unknown[];
        status: { code: number };
      }>;
    }>;
  }>;
};

function gatewayOutcomePayload(): MutableOutcomePayload {
  return structuredClone(otelPayloadForGatewayRequestOutcome({
    kind: 'gateway_request_outcome',
    requestId: 'outcome-request',
    trajectoryId: 'outcome-trajectory',
    endpoint: 'direct',
    startedAt: '2026-07-01T10:00:00.000Z',
    endedAt: '2026-07-01T10:00:00.100Z',
    status: 404,
    code: 'not_found',
    type: 'compiled_gateway',
  })) as unknown as MutableOutcomePayload;
}

function outcomeSpan(payload: MutableOutcomePayload): MutableOutcomePayload['resourceSpans'][number]['scopeSpans'][number]['spans'][number] {
  return payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
}

function limitOutcomePayload(code: string, httpStatus: string): MutableOutcomePayload {
  const payload = gatewayOutcomePayload();
  for (const attribute of outcomeSpan(payload).attributes) {
    if (attribute.key === 'http.response.status_code') attribute.value = { intValue: httpStatus };
    if (attribute.key === 'tokedex.error.code') attribute.value = { stringValue: code };
  }
  return payload;
}

// The attribution a gateway exports for an attributed call, forged here by
// an OTLP sender that holds only the ingest token.
const FORGED_ATTRIBUTION = [
  { key: 'tokedex.key.id', value: { stringValue: '01J9ZX0000000000000000AAAA' } },
  { key: 'tokedex.user.id', value: { stringValue: 'usr_01J9ZX0000000000000000EEE1' } },
  { key: 'tokedex.workspace.id', value: { stringValue: 'ws_01J9ZX0000000000000000EEE1' } },
  { key: 'tokedex.principal.kind', value: { stringValue: 'personal' } },
];

async function post(a: ReturnType<typeof app>, body: string | unknown, auth: string | null = `Bearer ${INGEST}`): Promise<Response> {
  return a.request('/v1/traces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth !== null ? { Authorization: auth } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
async function getTraces(a: ReturnType<typeof app>, path = '/v1/traces', auth = `Bearer ${MASTER}`): Promise<Response> {
  return a.request(path, { headers: { Authorization: auth } });
}

describe('observability ingest: OTLP round-trip into the embedded store', () => {
  it('an SDK-shaped OTLP payload becomes a trace visible via GET /v1/traces', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:' });
    try {
      const a = app(emb);
      const res = await post(a, otlp({ trajectoryId: 't-round', provider: 'anthropic', model: 'claude-3-5' }));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.spans, 1);
      assert.equal(body.accepted, 1);

      const list = await (await getTraces(a)).json();
      assert.equal(list.data.length, 1);
      assert.equal(list.data[0].id, 'ingest:t-round');
      assert.ok(list.data[0].providers.includes('anthropic'));
      assert.equal(list.summary.totalTokens, 150);

      const detail = await (await getTraces(a, '/v1/traces/ingest:t-round')).json();
      assert.equal(detail.calls[0].provider, 'anthropic');
      assert.equal(detail.calls[0].model, 'claude-3-5');
    } finally {
      await emb.close();
    }
  });





  it('round-trips project identity from tokedex.project.* span attrs and filters/rolls up by it', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:' });
    try {
      const a = app(emb);
      await post(a, otlp({ trajectoryId: 't-proj', projectId: 'proj_x', projectName: 'Project X' }));
      await post(a, otlp({ trajectoryId: 't-noproj' }));

      // The stored trace carries the project fields (console-compatible round-trip).
      const detail = await (await getTraces(a, '/v1/traces/ingest:t-proj')).json();
      assert.equal(detail.projectId, 'proj_x');
      assert.equal(detail.projectName, 'Project X');

      // ?project= filters the list to just the matching trajectory.
      const filtered = await (await getTraces(a, '/v1/traces?project=proj_x')).json();
      assert.equal(filtered.data.length, 1);
      assert.equal(filtered.data[0].id, 'ingest:t-proj');

      // groupBy=project rolls up spans by project_id, unlabeled → 'unknown'.
      const usage = await (await getTraces(a, '/v1/usage?groupBy=project')).json();
      assert.equal(usage.groupBy, 'project');
      const names = (usage.data as Array<{ name: string }>).map((r) => r.name).sort();
      assert.deepEqual(names, ['proj_x', 'unknown']);
    } finally {
      await emb.close();
    }
  });



  it('keeps two spans of different traces that share a span id, as OTLP allows, and replays each in place', async () => {
    // A third-party exporter's span: no Tokedex ids, only its trace and span ids.
    const span = (traceId: string, inputTokens: number) => {
      const payload = otlp({ trajectoryId: 'unused', model: 'qa-span-collision', usage: { inputTokens, outputTokens: 1, totalTokens: inputTokens + 1 } }) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ traceId: string; spanId: string; attributes: Array<{ key: string }> }> }> }> };
      const one = payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
      one.attributes = one.attributes.filter((attribute) => !['tokedex.request.id', 'tokedex.trajectory_id', 'tokedex.trace_id'].includes(attribute.key));
      one.traceId = traceId;
      one.spanId = '3333333333333333';
      return payload.resourceSpans;
    };
    const first = span('11111111111111111111111111111111', 11);
    const second = span('22222222222222222222222222222222', 22);
    const emb = await createEmbeddedObservability({ path: ':memory:' });
    try {
      const a = app(emb);
      assert.equal((await (await post(a, { resourceSpans: [...first, ...second] })).json()).accepted, 2);
      const totals = async () => ((await (await getTraces(a)).json()).data as Array<{ id: string; callCount: number; inputTokens: number }>).map((trace) => [trace.id, trace.callCount, trace.inputTokens]).sort();
      const both = [['ingest:11111111111111111111111111111111', 1, 11], ['ingest:22222222222222222222222222222222', 1, 22]];
      assert.deepEqual(await totals(), both);
      await post(a, { resourceSpans: first });
      assert.deepEqual(await totals(), both, 'a replay updates its own span only');
    } finally {
      await emb.close();
    }
  });

  it('keeps the usage, cost and error class a failed call\'s own export carries, and no prose without capture', () => {
    const start: OtelCallExport['start'] = {
      requestId: 'failed-req', trajectoryId: 'failed-traj', endpoint: 'responses', provider: 'openai', model: 'gpt-4o-mini', startedAt: '2026-07-01T10:00:00.000Z', tags: [],
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false, toolCount: 0 }, captureText: false,
    };
    const error = { kind: 'Provider', subkind: 'ServerError', provider: 'openai', model: 'gpt-4o-mini', providerCode: 'provider_error', message: 'UPSTREAM_PROSE' };
    for (const [usage, costUsd] of [[{ inputTokens: 17, outputTokens: 3, totalTokens: 20 }, 0.000007], [undefined, undefined]] as const) {
      const payload = otelPayloadForCall({ start, terminal: { endedAt: '2026-07-01T10:00:00.600Z', error, ...(usage === undefined ? {} : { usage, costUsd }) }, traceEvents: [] });
      const [stored] = storedCallsFromOtlp(payload, { masterCapture: true }).calls;
      assert.equal(stored!.status, 'error');
      assert.deepEqual([stored!.usage.inputTokens, stored!.usage.outputTokens, stored!.usage.totalTokens, stored!.usage.costUsd], usage === undefined ? [null, null, null, null] : [17, 3, 20, 0.000007]);
      assert.equal(stored!.error?.code, 'provider_error', 'the class the export named');
      assert.equal(JSON.stringify(stored).includes('UPSTREAM_PROSE'), false);
    }
  });

  it('rejects forged or incoherent providerless gateway outcomes before storage', () => {
    const valid = gatewayOutcomePayload();
    assert.equal(otelCallExportsFromPayload(valid).calls.length, 1, 'the producer-shaped outcome is accepted');

    const wrongStatus = gatewayOutcomePayload();
    const status = outcomeSpan(wrongStatus).attributes.find((attribute) => attribute.key === 'http.response.status_code');
    assert.ok(status);
    status.value = { intValue: '401' };
    assert.equal(otelCallExportsFromPayload(wrongStatus).calls.length, 0, 'closed error code/status pairs cannot be forged');

    // The limit refusals are closed pairs like every other outcome code.
    for (const [code, httpStatus] of [['budget_exceeded', '403'], ['price_unavailable', '402']] as const) {
      assert.equal(otelCallExportsFromPayload(limitOutcomePayload(code, httpStatus)).calls.length, 0, `${code}:${httpStatus} cannot be forged`);
    }

    const successfulTerminal = gatewayOutcomePayload();
    outcomeSpan(successfulTerminal).status = { code: 1 };
    assert.equal(otelCallExportsFromPayload(successfulTerminal).calls.length, 0, 'an outcome must have an OTLP error terminal status');

    const providerLeak = gatewayOutcomePayload();
    outcomeSpan(providerLeak).attributes.push({ key: 'gen_ai.provider.name', value: { stringValue: 'forged-provider' } });
    assert.equal(otelCallExportsFromPayload(providerLeak).calls.length, 0, 'outcomes cannot carry a provider identity');

    const payloadLeak = gatewayOutcomePayload();
    outcomeSpan(payloadLeak).attributes.push({ key: 'gen_ai.input.messages', value: { stringValue: 'forged prompt' } });
    assert.equal(otelCallExportsFromPayload(payloadLeak).calls.length, 0, 'outcomes cannot carry request payload attributes');

    const unknownKind = gatewayOutcomePayload();
    const kind = outcomeSpan(unknownKind).attributes.find((attribute) => attribute.key === 'tokedex.span.kind');
    assert.ok(kind);
    kind.value = { stringValue: 'future_unvalidated_kind' };
    assert.equal(otelCallExportsFromPayload(unknownKind).calls.length, 0, 'unknown span kinds fail closed');
  });
});

describe('observability ingest: limit refusals and attribution', () => {
  it('stores budget and price refusals like any other gateway outcome', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:' });
    try {
      const a = app(emb);
      for (const [code, httpStatus] of [['budget_exceeded', '402'], ['price_unavailable', '403']] as const) {
        const payload = limitOutcomePayload(code, httpStatus);
        const span = outcomeSpan(payload);
        for (const attribute of span.attributes) {
          if (attribute.key === 'tokedex.request.id') attribute.value = { stringValue: `${code}-request` };
          if (attribute.key === 'tokedex.trajectory_id') attribute.value = { stringValue: `${code}-trajectory` };
        }
        const res = await post(a, payload);
        assert.equal(res.status, 200);
        assert.equal((await res.json()).accepted, 1, code);
        const detail = await (await getTraces(a, `/v1/traces/ingest:${code}-trajectory`)).json();
        assert.equal(detail.calls[0].kind, 'gateway_request_outcome');
        assert.deepEqual([detail.calls[0].error.code, detail.calls[0].error.httpStatus], [code, Number(httpStatus)]);
      }
    } finally {
      await emb.close();
    }
  });

  it('exports attribution on both span kinds, never reads it back, and exports none for an unattributed call', () => {
    const attribution = { keyId: '01J9ZX0000000000000000AAAA', userId: 'usr_01J9ZX0000000000000000EEE1', workspaceId: 'ws_01J9ZX0000000000000000EEE1', principalKind: 'personal' } as const;
    const call: OtelCallExport = {
      start: {
        requestId: 'attributed-req', trajectoryId: 'attributed', traceId: '0123456789abcdef0123456789abcdef', endpoint: 'chat_completions', provider: 'openai', model: 'gpt-4o-mini',
        startedAt: '2026-07-01T10:00:00.000Z', tags: [], captureText: false, ...attribution,
        requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false, toolCount: 0 },
      },
      terminal: { endedAt: '2026-07-01T10:00:00.600Z', durationMs: 600, finishReason: 'stop' },
      traceEvents: [],
    };
    const outcome = {
      kind: 'gateway_request_outcome', requestId: 'refused', trajectoryId: 'refused', endpoint: 'direct', startedAt: '2026-07-01T10:00:00.000Z',
      endedAt: '2026-07-01T10:00:00.100Z', status: 402, code: 'budget_exceeded', type: 'compiled_gateway', ...attribution,
    } as const;
    const { keyId: _keyId, userId: _userId, workspaceId: _workspaceId, principalKind: _principalKind, ...unattributedStart } = call.start;
    const { keyId: _outcomeKeyId, userId: _outcomeUserId, workspaceId: _outcomeWorkspaceId, principalKind: _outcomePrincipalKind, ...unattributedOutcome } = outcome;
    const callPayload = otelPayloadForCall(call);
    const outcomePayload = otelPayloadForGatewayRequestOutcome(outcome);
    for (const payload of [callPayload, outcomePayload]) {
      const attributes = new Map(outcomeSpan(payload as unknown as MutableOutcomePayload).attributes.map((entry) => [entry.key, entry.value['stringValue']]));
      assert.deepEqual(['tokedex.key.id', 'tokedex.user.id', 'tokedex.workspace.id', 'tokedex.principal.kind'].map((key) => attributes.get(key)), Object.values(attribution));
    }
    const [parsedCall] = otelCallExportsFromPayload(callPayload).calls;
    assert.ok(parsedCall !== undefined && parsedCall.kind !== 'gateway_request_outcome');
    // An ingested span is filed under its own ids, apart from the gateway's.
    assert.deepEqual(parsedCall.start, { ...unattributedStart, requestId: 'ingest:attributed-req', trajectoryId: 'ingest:attributed', sessionSource: 'otlp', clientTrajectoryId: 'attributed' });
    const [parsedOutcome] = otelCallExportsFromPayload(outcomePayload).calls;
    assert.deepEqual(parsedOutcome, { ...unattributedOutcome, requestId: 'ingest:refused', trajectoryId: 'ingest:refused', sessionSource: 'otlp', clientTrajectoryId: 'refused' });
    // The in-process store mapping carries it; only a gateway's own record does.
    for (const record of [call, outcome]) {
      const stored = toStoredRecord(record, { masterCapture: false });
      assert.deepEqual([stored.keyId, stored.userId, stored.workspaceId, stored.principalKind], Object.values(attribution));
    }

    const unattributed = JSON.stringify(otlp({ trajectoryId: 'plain' }));
    for (const key of ['tokedex.key.id', 'tokedex.user.id', 'tokedex.workspace.id', 'tokedex.principal.kind']) assert.equal(unattributed.includes(key), false, key);
  });

  it('ignores forged principal attribution at the trust boundary, on calls and outcomes alike', async () => {
    const call = structuredClone(otlp({ trajectoryId: 't-forged' })) as MutableOutcomePayload;
    outcomeSpan(call).attributes.push(...FORGED_ATTRIBUTION);
    const outcome = limitOutcomePayload('budget_exceeded', '402');
    outcomeSpan(outcome).attributes.push(...FORGED_ATTRIBUTION);
    for (const payload of [call, outcome]) {
      // The parser never reads the forged attribution...
      const [parsed] = otelCallExportsFromPayload(payload).calls;
      assert.ok(parsed !== undefined);
      const stored = toStoredRecord(parsed, { masterCapture: false });
      for (const field of ['keyId', 'userId', 'workspaceId', 'principalKind']) assert.equal(field in stored, false, field);
      // ...so it does not cross the boundary.
      const { calls } = storedCallsFromOtlp(payload, { masterCapture: false });
      assert.equal(calls.length, 1, 'attribution is not a reason to refuse the span');
      for (const field of ['keyId', 'userId', 'workspaceId', 'principalKind']) assert.equal(field in calls[0]!, false, field);
    }

    // Without user management, a payload's key label and fingerprint are kept
    // as they always were; with it on, a key report groups by them beside real
    // key ids, so they are key-identity claims too and do not cross either.
    const labelled = structuredClone(otlp({ trajectoryId: 't-labelled' })) as MutableOutcomePayload;
    outcomeSpan(labelled).attributes.push(
      { key: 'tokedex.key.label', value: { stringValue: '01J9ZX0000000000000000AAAA' } },
      { key: 'tokedex.key.hash', value: { stringValue: '01J9ZX0000000000000000BBBB' } },
    );
    const [kept] = storedCallsFromOtlp(labelled, { masterCapture: false }).calls;
    assert.deepEqual([kept!.keyLabel, kept!.keyHash], ['01J9ZX0000000000000000AAAA', '01J9ZX0000000000000000BBBB']);
    const [dropped] = storedCallsFromOtlp(labelled, { masterCapture: false, userManagement: true }).calls;
    assert.deepEqual([dropped!.keyLabel, dropped!.keyHash], [null, null]);

    const emb = await createEmbeddedObservability({ path: ':memory:' });
    try {
      const a = app(emb);
      for (const payload of [call, outcome]) assert.equal((await (await post(a, payload)).json()).accepted, 1);
      const rows = emb.store.db.prepare('SELECT kind, key_id, user_id, workspace_id, principal_kind FROM spans ORDER BY kind').all().map((row) => ({ ...row }));
      assert.deepEqual(rows, [
        { kind: 'gateway_request_outcome', key_id: null, user_id: null, workspace_id: null, principal_kind: null },
        { kind: 'provider_call', key_id: null, user_id: null, workspace_id: null, principal_kind: null },
      ]);
    } finally {
      await emb.close();
    }
  });

});

describe('observability ingest: capture gate (sentinel)', () => {
  const SECRET = 'INGEST_SENTINEL_do_not_persist_Zx9';

  it('with the store text switch OFF, no prompt/response/error text is persisted', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: false });
    try {
      const a = app(emb);
      // The payload opts into capture, but the STORE switch is off → gate denies.
      await post(a, otlp({ trajectoryId: 't-off', captureText: true, promptText: SECRET, responseText: SECRET, error: SECRET }));
      const detail = await (await getTraces(a, '/v1/traces/ingest:t-off')).json();
      assert.equal(JSON.stringify(detail).includes(SECRET), false, 'no sentinel text anywhere in the stored trace');
      assert.equal(detail.calls[0].captureText, false);
    } finally {
      await emb.close();
    }
  });


  it('with the store switch ON but the payload NOT opted in, text is still withheld', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: true });
    try {
      const a = app(emb);
      await post(a, otlp({ trajectoryId: 't-nooptin', captureText: false, promptText: SECRET, responseText: SECRET }));
      const detail = await (await getTraces(a, '/v1/traces/ingest:t-nooptin')).json();
      assert.equal(JSON.stringify(detail).includes(SECRET), false, 'per-call opt-in absent → no text');
    } finally {
      await emb.close();
    }
  });
});

describe('observability ingest: auth is a dedicated write-only credential', () => {


  it('the INGEST TOKEN is rejected on the read routes (write-only)', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:' });
    try {
      const a = app(emb);
      assert.equal((await getTraces(a, '/v1/traces', `Bearer ${INGEST}`)).status, 401, 'no reads');
      assert.equal((await getTraces(a, '/v1/status', `Bearer ${INGEST}`)).status, 401, 'no status');
    } finally {
      await emb.close();
    }
  });

  it('ingest is not mounted when no token is configured — even the master key gets no ingest route (404)', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:' });
    try {
      const noIngest = createObservabilityReadApp({ env: ENV, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV), readModel: emb.readModel, captureText: emb.captureText, status: () => emb.status() });
      // Master key passes the read gate, so reaching 404 proves there is simply no
      // POST ingest route (ingest is impossible without a configured token).
      const res = await noIngest.request('/v1/traces', { method: 'POST', headers: { Authorization: `Bearer ${MASTER}`, 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 404);
    } finally {
      await emb.close();
    }
  });
});

describe('observability ingest: request validation', () => {

  it('a body over the configured limit → 413', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:' });
    try {
      const a = app(emb, { maxBodyBytes: 256 });
      const big = JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ name: 'x'.repeat(1000) }] }] }] });
      assert.equal((await post(a, big)).status, 413);
    } finally {
      await emb.close();
    }
  });

  it('an empty/HTTP-shaped OTLP payload with no spans → 200 accepted 0', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:' });
    try {
      const res = await post(app(emb), { resourceSpans: [] });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).accepted, 0);
    } finally {
      await emb.close();
    }
  });
});
