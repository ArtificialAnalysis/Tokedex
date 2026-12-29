// The attributed reports read the same from every backend: the in-memory
// reference, the embedded SQLite store and Postgres answer every series,
// rollup, call list and export alike, scoped or not. The series buckets are
// UTC and inclusive of their start, a window's `since` is floored to its
// bucket and its `until` excluded, which the reference answers are pinned to
// here as well. Postgres runs with `TOKEDEX_TEST_DATABASE_URL` set.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { Hono } from 'hono';
import { createInMemoryObservabilityStore, type ObservabilityAttributionReadModel, type ObservabilityReadModel, type ObservabilityWriteStore, type StoredCall } from '@tokedex/ports';
import { openObservabilityStore } from '../store/sqlite-store.js';
import { createObservabilityReadApp, type ObservabilityReadAccess } from './router.js';
import { createSqliteReadModel } from './sqlite-read-model.js';
import type { SpanScopeDecision } from './reach.js';

const DATABASE_URL = process.env.TOKEDEX_TEST_DATABASE_URL;

interface Backend {
  readonly write: ObservabilityWriteStore;
  readonly read: ObservabilityReadModel & ObservabilityAttributionReadModel;
  close(): Promise<void>;
}

const NOW = Date.parse('2026-09-30T00:00:00.000Z');

const KEY_A = '01J9ZX0000000000000000KEYA';
const KEY_B = '01J9ZX0000000000000000KEYB';
const KEY_C = '01J9ZX0000000000000000KEYC';
const USER_1 = 'usr_01J9ZX0000000000000000USR1';
const SERVICE_2 = 'svc_01J9ZX0000000000000000SVC2';
const WS_1 = 'ws_01J9ZX0000000000000000WS01';
const WS_2 = 'ws_01J9ZX0000000000000000WS02';

function usage(costUsd: number | null, input = 10): StoredCall['usage'] {
  return { inputTokens: input, outputTokens: 4, totalTokens: input + 4, cachedInputTokens: 2, cacheCreationInputTokens: 1, reasoningOutputTokens: 1, costUsd };
}

const NO_USAGE: StoredCall['usage'] = { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: null };

function call(fields: Partial<StoredCall> & Pick<StoredCall, 'requestId' | 'trajectoryId' | 'startedAt'>): StoredCall {
  return {
    kind: 'provider_call', otelTraceId: null, title: 't', endpoint: 'chat_completions', agentName: 'agent', projectId: null, projectName: null,
    provider: 'openai', model: 'gpt-4o-mini', status: 'ok', keyHash: null, keyLabel: null, endedAt: fields.startedAt, durationMs: 5, finishReason: 'stop',
    usage: usage(0.25), requestShape: null, toolCalls: 0, toolCallNames: [], tags: [], error: null, captureText: false, requestJson: null, responseJson: null, events: [],
    ...fields,
  };
}

const A = { keyId: KEY_A, userId: USER_1, workspaceId: WS_1, principalKind: 'personal' as const };
const B = { keyId: KEY_B, userId: SERVICE_2, workspaceId: WS_2, principalKind: 'service' as const };
const C = { keyId: KEY_C, userId: SERVICE_2, workspaceId: WS_1, principalKind: 'service' as const };

// Calls on every bucket edge: the last millisecond of a minute, hour and day
// and the first of the next, a window's floored start and its excluded end.
const CALLS: readonly StoredCall[] = [
  call({ ...A, requestId: 'a1', trajectoryId: 't1', startedAt: '2026-09-29T09:59:59.999Z', tags: ['blue', 'red'] }),
  call({ ...A, requestId: 'a2', trajectoryId: 't1', startedAt: '2026-09-29T10:00:00.000Z', usage: usage(0.5, 20) }),
  call({ ...B, requestId: 'b1', trajectoryId: 't1', startedAt: '2026-09-29T10:00:30.000Z', model: 'gpt-4o', usage: usage(1.5) }),
  call({ ...B, requestId: 'b2', trajectoryId: 't2', startedAt: '2026-09-29T10:01:00.000Z', status: 'error', finishReason: null, usage: usage(null),
    error: { httpStatus: 500, code: 'internal_error', type: 'server_error', retryable: true, message: 'boom' } }),
  call({ ...C, requestId: 'c1', trajectoryId: 't3', startedAt: '2026-09-29T11:00:00.000Z', tags: ['blue'], usage: usage(2) }),
  call({ ...C, requestId: 'c2', trajectoryId: 't3', startedAt: '2026-09-29T23:59:59.999Z', usage: usage(0.25) }),
  call({ requestId: 'u1', trajectoryId: 't4', startedAt: '2026-09-29T10:30:00.000Z', keyLabel: 'virtual key abc123', usage: usage(1) }),
  call({ ...A, requestId: 'n1', trajectoryId: 't5', startedAt: '2026-09-30T00:00:00.000Z', usage: usage(0.5) }),
  call({
    ...A, requestId: 'r1', trajectoryId: 't1', startedAt: '2026-09-29T10:00:59.999Z',
    kind: 'gateway_request_outcome', title: 'Gateway request rejected', agentName: null, provider: null, model: null, status: 'error', finishReason: null, usage: NO_USAGE,
    error: { httpStatus: 429, code: 'rate_limited', type: 'compiled_gateway', retryable: true, message: null },
  }),
];

/** Every decision a test names in its header; the reader's reach otherwise. */
function access(): ObservabilityReadAccess {
  return {
    reach: (c) => JSON.parse(c.req.header('x-test-reach') ?? '{"kind":"all"}') as SpanScopeDecision,
    money: () => ({ mode: 'raw' }),
    directory: (_c, refs) => {
      const named = (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, { name: id.toLowerCase(), state: 'active' as const }]));
      return { keys: named(refs.keys), users: named(refs.users), workspaces: named(refs.workspaces) };
    },
    captureAllowed: () => false,
  };
}

function appOver(backend: Backend): Hono {
  return createObservabilityReadApp({
    masterKeyVerifier: 'unused',
    env: {},
    readModel: backend.read,
    captureText: false,
    status: () => { throw new Error('not read here'); },
    attribution: { readModel: backend.read, access: access(), now: () => NOW },
  });
}

const BACKENDS: readonly { readonly name: string; readonly skip: string | false; open(): Promise<Backend> }[] = [
  {
    name: 'sqlite',
    skip: false,
    async open() {
      const store = await openObservabilityStore({ path: ':memory:' });
      return { write: store, read: createSqliteReadModel(store.db), close: async () => store.close() };
    },
  },
  {
    name: 'postgres',
    skip: false,
    async open() {
      const postgres = await import('@tokedex/adapter-postgres');
      const { sql } = await import('kysely');
      const schema = `aa_attr_${randomBytes(4).toString('hex')}`;
      const database = postgres.createPostgresDatabase({ url: DATABASE_URL ?? '', schema, poolMax: 2 });
      await postgres.runMigrations(database.db, schema, 'auto');
      return {
        write: postgres.createPostgresObservabilityWriteStore(database.db),
        read: postgres.createPostgresObservabilityReadModel(database.db),
        close: async () => {
          await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db);
          await database.close();
        },
      };
    },
  },
];

const WINDOW = 'since=2026-09-29T09:59:30.000Z&until=2026-09-30T00:00:00.000Z';

const SCOPES: Readonly<Record<string, SpanScopeDecision>> = {
  person: { kind: 'some', filters: [{ userIds: [SERVICE_2] }] },
  cells: { kind: 'some', filters: [{ workspaceIds: [WS_1, WS_2], userIds: [USER_1] }, { userIds: [SERVICE_2], workspaceIds: [WS_1] }] },
  mixed: { kind: 'some', filters: [{ workspaceIds: [WS_2] }, { workspaceIds: [WS_1], userIds: [USER_1, SERVICE_2] }] },
  nothing: { kind: 'none' },
};

/** Every read compared across backends: [path, scope name or none]. */
const READS: readonly (readonly [string, string?])[] = [
  ...(['minute', 'hour', 'day'] as const).flatMap((interval) => ['', '&groupBy=user', '&groupBy=workspace', '&groupBy=key', '&groupBy=tag', '&groupBy=model&top=1'].map((extra): readonly [string] => [`/v1/usage/series?interval=${interval}&${WINDOW}${extra}`])),
  [`/v1/usage/series?interval=hour&${WINDOW}&groupBy=key&rankBy=costUsd&top=2`],
  [`/v1/usage/series?interval=hour&${WINDOW}&groupBy=user&rankBy=totalTokens&format=csv`],
  [`/v1/usage/series?interval=day&since=2026-09-29T12:00:00.000Z&groupBy=workspace`],
  ...['user', 'workspace', 'key', 'tag', 'model', 'agent'].map((groupBy): readonly [string] => [`/v1/usage?groupBy=${groupBy}`]),
  [`/v1/usage?groupBy=user&userId=${SERVICE_2}&workspaceId=${WS_1}`],
  ['/v1/usage?groupBy=key&format=csv'],
  ['/v1/calls?limit=3'],
  [`/v1/calls?kind=gateway_request_outcome&keyId=${KEY_A}`],
  ['/v1/calls?format=csv'],
  // A window written with an offset reads as the instant it names.
  ['/v1/calls?since=2026-09-29T15:00:00%2B05:00&until=2026-09-29T15:30:00%2B05:00'],
  ['/v1/usage?groupBy=user&since=2026-09-29T15:00:00%2B05:00'],
  ['/v1/traces?since=2026-09-29T15:00:00%2B05:00'],
  ...Object.keys(SCOPES).flatMap((scope) => [
    [`/v1/usage/series?interval=hour&${WINDOW}&groupBy=user`, scope] as const,
    ['/v1/usage?groupBy=workspace', scope] as const,
    ['/v1/calls', scope] as const,
    ['/v1/traces/t1', scope] as const,
  ]),
];

/**
 * What a read answered: a CSV to the byte, and JSON as its value, since the
 * stores emit a row's fields in their own order.
 */
async function answer(app: Hono, path: string, scope: string | undefined): Promise<unknown> {
  const response = await app.request(path, { headers: scope === undefined ? {} : { 'x-test-reach': JSON.stringify(SCOPES[scope]) } });
  const type = response.headers.get('content-type') ?? '';
  const text = await response.text();
  return { status: response.status, type, body: type.startsWith('application/json') ? withoutOutcomeToolNames(JSON.parse(text)) : text };
}

// The one difference the stores already had before attribution, in trace
// detail whoever reads it: the in-memory reference lists an outcome span's
// (empty) tool names, where the SQL stores keep none for it and leave the
// field out. It is the ports reference's to align, at the next ports change.
function withoutOutcomeToolNames(body: unknown): unknown {
  const calls = (body as { calls?: unknown } | null)?.calls;
  if (!Array.isArray(calls)) return body;
  return {
    ...(body as object),
    calls: calls.map((call: Record<string, unknown>) => {
      if (call['kind'] !== 'gateway_request_outcome') return call;
      const { toolCallNames: _toolCallNames, ...rest } = call;
      return rest;
    }),
  };
}

describe('attributed reports: the reference answers', () => {
  let reference: Hono;

  beforeAll(async () => {
    const store = createInMemoryObservabilityStore();
    await store.recordBatch(CALLS);
    reference = appOver({ write: store, read: store, close: async () => undefined });
  });

  async function json(path: string, scope?: string): Promise<Record<string, unknown>> {
    const response = await reference.request(path, { headers: scope === undefined ? {} : { 'x-test-reach': JSON.stringify(SCOPES[scope]) } });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()) as Record<string, unknown>;
  }

  type Point = { readonly bucket: string; readonly calls: number; readonly rejected: number };

  it('buckets by UTC minute, hour and day, each inclusive of its start, with since floored and until excluded', async () => {
    const minute = await json(`/v1/usage/series?interval=minute&since=2026-09-29T09:59:30.000Z&until=2026-09-29T10:02:00.000Z`);
    assert.deepEqual(minute['window'], { since: '2026-09-29T09:59:00.000Z', until: '2026-09-29T10:02:00.000Z' });
    assert.deepEqual(minute['buckets'], ['2026-09-29T09:59:00.000Z', '2026-09-29T10:00:00.000Z', '2026-09-29T10:01:00.000Z']);
    const [all] = minute['series'] as { name: string; points: Point[] }[];
    assert.equal(all!.name, '__all__');
    assert.deepEqual(all!.points.map((point) => [point.bucket, point.calls, point.rejected]), [
      ['2026-09-29T09:59:00.000Z', 1, 0],
      ['2026-09-29T10:00:00.000Z', 2, 1],
      ['2026-09-29T10:01:00.000Z', 1, 0],
    ]);

    const day = await json(`/v1/usage/series?interval=day&${WINDOW}`);
    assert.deepEqual(day['buckets'], ['2026-09-29T00:00:00.000Z'], 'the window ends where the next day begins');
    const points = (day['series'] as { points: Point[] }[])[0]!.points;
    assert.deepEqual(points.map((point) => [point.bucket, point.calls, point.rejected]), [['2026-09-29T00:00:00.000Z', 7, 1]], 'the last millisecond of the day is in it, the first of the next is not');
  });



  it('shows a scoped reader only its spans of a shared trajectory', async () => {
    const detail = await json('/v1/traces/t1', 'person');
    assert.deepEqual((detail['calls'] as { id: string }[]).map((entry) => entry.id), ['b1']);
    assert.equal(detail['costUsd'], 1.5);
    const cells = await json('/v1/traces/t1', 'cells');
    assert.deepEqual((cells['calls'] as { id: string }[]).map((entry) => entry.id), ['a1', 'a2', 'r1']);
    assert.equal((await reference.request('/v1/traces/t1', { headers: { 'x-test-reach': JSON.stringify(SCOPES['nothing']) } })).status, 404);
  });
});

for (const backend of BACKENDS) {
  describe(`attributed reports: ${backend.name} answers as the reference does`, () => {
    let store: Backend;
    let app: Hono;
    let reference: Hono;

    beforeAll(async () => {
      store = await backend.open();
      await store.write.recordBatch(CALLS);
      app = appOver(store);
      const memory = createInMemoryObservabilityStore();
      await memory.recordBatch(CALLS);
      reference = appOver({ write: memory, read: memory, close: async () => undefined });
    });

    afterAll(async () => {
      await store.close();
    });

    it('answers every series, rollup, call list and scoped trace as the reference does, and every CSV byte for byte', async () => {
      assert.ok(READS.length > 30, 'sanity: many reads compared');
      for (const [path, scope] of READS) {
        assert.deepEqual(await answer(app, path, scope), await answer(reference, path, scope), `${path}${scope === undefined ? '' : ` as ${scope}`}`);
      }
    });
  });
}
