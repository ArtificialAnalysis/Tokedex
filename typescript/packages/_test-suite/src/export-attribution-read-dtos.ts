// The attributed observability read DTOs (user management on) as
// conformance vectors: `user-management/observability-read-dtos.json`, beside
// no vector the other ports consume, since neither has user management.
//
// Every response here is what the gateway's own read router answers over the
// in-memory reference store, so the golden is the served wire rather than a
// hand-written copy of it: rollups with coverage and names, UTC series with
// the top-N fold, the call list and its cursor, a scoped trace detail, the
// install-scope trace list, both money modes, and the server-side CSV
// exports. A consumer checks it
// parses each response and builds the same CSV from it. The DTOs a gateway
// without user management serves stay in `read-dtos.json`, whose consumers
// this file does not touch.

import { join } from 'node:path';
import { createInMemoryObservabilityStore, type StoredCall } from '../../ports/src/observability.js';
import type {
  AttributedTraceListResponse,
  AttributedUsageRollupResponse,
  CallListResponse,
  TraceDetail,
  UsageSeriesResponse,
} from '../../gateway-dashboard/src/observability-dto.js';
import {
  CALL_LIST_CSV_COLUMNS,
  RESERVED_GROUP_LABELS,
  USAGE_ROLLUP_CSV_COLUMNS,
  USAGE_SERIES_CSV_COLUMNS,
} from '../../gateway-dashboard/src/client.js';
import type { ReadMoney } from '../../gateway/src/observability/read-api/attributed.js';
import type { SpanScopeDecision } from '../../gateway/src/observability/read-api/reach.js';
import { createObservabilityReadApp } from '../../gateway/src/observability/read-api/router.js';

type WriteJson = (absPath: string, data: unknown) => void;

const KEY_A = '01J9ZX0000000000000000KEYA';
const KEY_B = '01J9ZX0000000000000000KEYB';
const USER = 'usr_01J9ZX0000000000000000USR1';
const SERVICE = 'svc_01J9ZX0000000000000000SVC2';
const WS_1 = 'ws_01J9ZX0000000000000000WS01';
const WS_2 = 'ws_01J9ZX0000000000000000WS02';

const NAMES: Readonly<Record<string, string>> = {
  [KEY_A]: 'ci key',
  [KEY_B]: '=SUM(A1)',
  [USER]: 'Ada',
  [SERVICE]: 'Acme Corp',
  [WS_1]: 'Research',
};

function usage(costUsd: number | null, input = 10): StoredCall['usage'] {
  return { inputTokens: input, outputTokens: 4, totalTokens: input + 4, cachedInputTokens: 2, cacheCreationInputTokens: 0, reasoningOutputTokens: 1, costUsd };
}

function call(fields: Partial<StoredCall> & Pick<StoredCall, 'requestId' | 'trajectoryId' | 'startedAt'>): StoredCall {
  return {
    kind: 'provider_call', otelTraceId: null, title: 'researcher', endpoint: 'chat_completions', agentName: 'researcher', projectId: null, projectName: null,
    provider: 'openai', model: 'gpt-4o-mini', status: 'ok', keyHash: null, keyLabel: null, endedAt: fields.startedAt, durationMs: 250, finishReason: 'stop',
    usage: usage(0.5), requestShape: null, toolCalls: 0, toolCallNames: [], tags: [], error: null, captureText: false, requestJson: null, responseJson: null, events: [],
    ...fields,
  };
}

const A = { keyId: KEY_A, userId: USER, workspaceId: WS_1, principalKind: 'personal' as const };
const B = { keyId: KEY_B, userId: SERVICE, workspaceId: WS_2, principalKind: 'service' as const };

const CALLS: readonly StoredCall[] = [
  call({ requestId: 'u1', trajectoryId: 'before', startedAt: '2026-06-01T08:30:00.000Z', keyLabel: 'virtual key abc123', usage: usage(1) }),
  call({ ...A, requestId: 'a1', trajectoryId: 'shared', startedAt: '2026-06-01T09:15:00.000Z', tags: ['eval'] }),
  call({ ...B, requestId: 'b1', trajectoryId: 'shared', startedAt: '2026-06-01T09:20:00.000Z', model: 'gpt-4o', usage: usage(2, 40) }),
  call({ ...A, requestId: 'a2', trajectoryId: 'solo', startedAt: '2026-06-01T10:05:00.000Z', usage: usage(null) }),
  call({
    ...B, requestId: 'b2', trajectoryId: 'solo-b', startedAt: '2026-06-01T10:40:00.000Z', status: 'error', finishReason: null, usage: usage(null),
    error: { httpStatus: 529, code: 'overloaded_error', type: 'overloaded_error', retryable: true, message: 'never on the wire' },
  }),
  call({
    ...A, requestId: 'r1', trajectoryId: 'shared', startedAt: '2026-06-01T09:30:00.000Z',
    kind: 'gateway_request_outcome', title: 'Gateway request rejected', agentName: null, provider: null, model: null, status: 'error', finishReason: null,
    usage: { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: null },
    error: { httpStatus: 402, code: 'budget_exceeded', type: 'compiled_gateway', retryable: false, message: null },
  }),
];

interface Request {
  readonly path: string;
  /** The reader's reach, as the gate decided it: every span, or some. */
  readonly reach: SpanScopeDecision;
  /** How the workspaces model's `redactMoney` lets the reader see amounts. */
  readonly money: ReadMoney;
}

const ALL: SpanScopeDecision = { kind: 'all' };
const RAW: ReadMoney = { mode: 'raw' };
const HIDDEN: ReadMoney = { mode: 'hidden' };
const SERVICE_ONLY: SpanScopeDecision = { kind: 'some', filters: [{ userIds: [SERVICE] }] };
const CELLS: SpanScopeDecision = { kind: 'some', filters: [{ workspaceIds: [WS_1, WS_2], userIds: [USER] }] };

const JSON_CASES: readonly (Request & { readonly name: string; readonly dto: string })[] = [
  { name: 'usage-by-user', dto: 'AttributedUsageRollupResponse', path: '/v1/usage?groupBy=user', reach: ALL, money: RAW },
  { name: 'usage-by-key-scoped', dto: 'AttributedUsageRollupResponse', path: '/v1/usage?groupBy=key', reach: SERVICE_ONLY, money: RAW },
  { name: 'usage-by-model-hidden', dto: 'AttributedUsageRollupResponse', path: '/v1/usage?groupBy=model', reach: ALL, money: HIDDEN },
  { name: 'series-hour-by-user-top1', dto: 'UsageSeriesResponse', path: '/v1/usage/series?interval=hour&since=2026-06-01T08:45:00.000Z&until=2026-06-01T11:00:00.000Z&groupBy=user&top=1', reach: ALL, money: RAW },
  { name: 'series-day-all-scoped', dto: 'UsageSeriesResponse', path: '/v1/usage/series?interval=day&since=2026-06-01T00:00:00.000Z&until=2026-06-02T00:00:00.000Z', reach: SERVICE_ONLY, money: RAW },
  { name: 'calls-first-page', dto: 'CallListResponse', path: '/v1/calls?limit=2', reach: ALL, money: RAW },
  { name: 'calls-scoped-cells', dto: 'CallListResponse', path: '/v1/calls', reach: CELLS, money: RAW },
  { name: 'trace-detail-scoped', dto: 'TraceDetail', path: '/v1/traces/shared', reach: SERVICE_ONLY, money: RAW },
  { name: 'trace-list', dto: 'AttributedTraceListResponse', path: '/v1/traces', reach: ALL, money: RAW },
];

const CSV_CASES: readonly (Request & { readonly name: string; readonly json: string })[] = [
  { name: 'usage-by-key-csv', json: 'usage-by-key-scoped', path: '/v1/usage?groupBy=key&format=csv', reach: SERVICE_ONLY, money: RAW },
  { name: 'usage-by-model-hidden-csv', json: 'usage-by-model-hidden', path: '/v1/usage?groupBy=model&format=csv', reach: ALL, money: HIDDEN },
  { name: 'series-hour-by-user-top1-csv', json: 'series-hour-by-user-top1', path: '/v1/usage/series?interval=hour&since=2026-06-01T08:45:00.000Z&until=2026-06-01T11:00:00.000Z&groupBy=user&top=1&format=csv', reach: ALL, money: RAW },
  { name: 'calls-csv', json: 'calls-scoped-cells', path: '/v1/calls?format=csv', reach: CELLS, money: RAW },
];

function readApp() {
  const store = createInMemoryObservabilityStore();
  store.recordBatch(CALLS);
  return createObservabilityReadApp({
    masterKeyVerifier: 'unused',
    env: {},
    readModel: store,
    captureText: false,
    status: () => {
      throw new Error('not exported');
    },
    attribution: {
      readModel: store,
      now: () => Date.parse('2026-06-02T00:00:00.000Z'),
      access: {
        reach: (c) => JSON.parse(c.req.header('x-vector-reach') ?? '') as SpanScopeDecision,
        money: (c) => JSON.parse(c.req.header('x-vector-money') ?? '') as ReadMoney,
        directory: (_c, refs) => {
          const named = (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, NAMES[id] === undefined ? { name: null, state: 'deleted' as const } : { name: NAMES[id]!, state: 'active' as const }]));
          return { keys: named(refs.keys), users: named(refs.users), workspaces: named(refs.workspaces) };
        },
        captureAllowed: () => false,
      },
    },
  });
}

async function serve(app: ReturnType<typeof readApp>, request: Request): Promise<Response> {
  const response = await app.request(request.path, { headers: { 'x-vector-reach': JSON.stringify(request.reach), 'x-vector-money': JSON.stringify(request.money) } });
  if (response.status !== 200) throw new Error(`${request.path}: ${response.status} ${await response.text()}`);
  return response;
}

/** Writes the golden and returns how many cases it holds. */
export async function exportObservabilityAttributionReadDtos(vectorsDir: string, writeJson: WriteJson): Promise<number> {
  const app = readApp();
  const cases: { name: string; dto: string; request: Request; response: unknown }[] = [];
  for (const entry of JSON_CASES) {
    const { name, dto, ...request } = entry;
    const response = (await (await serve(app, request)).json()) as AttributedUsageRollupResponse | UsageSeriesResponse | CallListResponse | TraceDetail | AttributedTraceListResponse;
    cases.push({ name, dto, request, response });
  }
  const csv: { name: string; json: string; request: Request; contentType: string | null; contentDisposition: string | null; body: string }[] = [];
  for (const entry of CSV_CASES) {
    const { name, json, ...request } = entry;
    const response = await serve(app, request);
    csv.push({ name, json, request, contentType: response.headers.get('content-type'), contentDisposition: response.headers.get('content-disposition'), body: await response.text() });
  }
  const invalid: readonly { name: string; reason: string; value: unknown }[] = [
    { name: 'hidden-money-with-a-cost', reason: 'under money "hidden" every costUsd is absent', value: { money: 'hidden', data: [{ name: 'gpt-4o', calls: 1, costUsd: 0.5 }] } },
    { name: 'call-with-error-message', reason: 'a call row carries the structured error only, never its message', value: { error: { httpStatus: 500, code: 'internal_error', type: 'server_error', retryable: true, message: 'boom' } } },
    { name: 'series-unknown-interval', reason: 'interval is minute, hour or day', value: { object: 'usage_series', interval: 'week' } },
    { name: 'directory-names-a-reserved-group', reason: 'reserved group names are never ids, so the directory never names one', value: { users: { __unassigned__: { name: 'x', state: 'active' } } } },
  ];
  writeJson(join(vectorsDir, 'user-management', 'observability-read-dtos.json'), {
    note:
      'Observability read-API DTOs the TypeScript gateway serves with user management. Each response is what the ' +
      "gateway's read router answers over the in-memory reference store for the recorded calls, the reader's reach and its money " +
      'mode; each CSV is its server-side export, which a consumer rebuilds from the named JSON case. Generated by ' +
      'packages/_test-suite/src/export-attribution-read-dtos.ts (typed against packages/gateway-dashboard/src/observability-dto.ts).',
    apiVersion: 'v1',
    csvColumns: { usageRollup: USAGE_ROLLUP_CSV_COLUMNS, usageSeries: USAGE_SERIES_CSV_COLUMNS, callList: CALL_LIST_CSV_COLUMNS },
    reservedGroups: RESERVED_GROUP_LABELS,
    moneyModes: ['raw', 'hidden'],
    calls: CALLS,
    cases,
    csv,
    invalid,
  });
  return cases.length + csv.length;
}
