import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_TRACE_FILTERS,
  GROUP_ALL,
  GROUP_UNASSIGNED,
  GROUP_UNATTRIBUTED,
  createInMemoryObservabilityStore,
  type ObservabilityAttributionReadModel,
  type ObservabilityReadModel,
  type ObservabilityWriteStore,
  type StoredCall,
  type TraceFilters,
} from '../observability.js';

export interface ObservabilityConformanceFactory {
  (): Promise<{ readonly write: ObservabilityWriteStore; readonly read: ObservabilityReadModel; close(): Promise<void> }>;
}

function call(overrides: Partial<StoredCall> & { readonly requestId: string; readonly trajectoryId: string; readonly startedAt: string }): StoredCall {
  return {
    otelTraceId: null,
    title: `trace ${overrides.trajectoryId}`,
    endpoint: '/v1/chat/completions',
    agentName: 'agent-a',
    projectId: null,
    projectName: null,
    provider: 'openai',
    model: 'gpt-4o-mini',
    status: 'ok',
    keyHash: 'kh1',
    keyLabel: null,
    endedAt: null,
    durationMs: 10,
    finishReason: 'stop',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedInputTokens: 2, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, costUsd: 0.01 },
    requestShape: null,
    toolCalls: 0,
    toolCallNames: [],
    tags: [],
    error: null,
    captureText: false,
    requestJson: null,
    responseJson: null,
    events: [],
    ...overrides,
  };
}

/** The fixed dataset every backend is compared against the in-memory reference on. */
export function conformanceCalls(): StoredCall[] {
  return [
    call({ requestId: 'r1', trajectoryId: 't1', startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:01.000Z', tags: ['blue'] }),
    call({ requestId: 'r2', trajectoryId: 't1', startedAt: '2026-01-01T00:00:02.000Z', endedAt: '2026-01-01T00:00:03.000Z', provider: 'anthropic', model: 'claude', toolCalls: 2, toolCallNames: ['lookup', 'lookup'], tags: ['blue'] }),
    call({
      requestId: 'r3',
      trajectoryId: 't2',
      startedAt: '2026-01-02T00:00:00.000Z',
      status: 'error',
      agentName: 'agent-b',
      projectId: 'proj-1',
      projectName: 'Project One',
      error: { httpStatus: 429, code: 'rate_limited', type: 'rate_limit_error', retryable: true, message: 'slow down' },
      captureText: true,
      requestJson: '{"messages":[]}',
      responseJson: null,
      events: [{ at: '2026-01-02T00:00:00.500Z', stage: 'request', provider: 'openai', model: 'gpt-4o-mini', dataJson: '{"n":1}' }],
      tags: ['red'],
    }),
    // Usage with no cost: an unpriced call makes the scope's cost total partial.
    call({
      requestId: 'r4', trajectoryId: 't3', startedAt: '2026-01-03T00:00:00.000Z', agentName: null, keyHash: null, keyLabel: 'label-x', model: 'gemini', provider: 'google',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedInputTokens: 2, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, costUsd: null },
    }),
  ];
}

async function loaded(factory: ObservabilityConformanceFactory) {
  const backend = await factory();
  await backend.write.recordBatch(conformanceCalls());
  return backend;
}

export function describeObservabilityConformance(label: string, factory: ObservabilityConformanceFactory): void {
  describe(`observability conformance: ${label}`, () => {
    it('persists provider credential faults only as provider_configuration_error paired with 502', async () => {
      const backend = await factory();
      const outcome = call({
        requestId: 'provider-auth', trajectoryId: 'provider-auth-trace', startedAt: '2026-01-01T00:00:00.000Z',
        kind: 'gateway_request_outcome', provider: null, model: null, status: 'error', finishReason: null,
        usage: { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: null },
        error: { httpStatus: 502, code: 'provider_configuration_error', type: 'compiled_gateway', retryable: false, message: null },
      });
      try {
        await backend.write.recordBatch([outcome]);
        const detail = await backend.read.getTraceDetail(outcome.trajectoryId, false);
        assert.ok(detail);
        assert.equal(detail.calls[0]?.error?.code, 'provider_configuration_error');
        assert.equal(detail.calls[0]?.error?.httpStatus, 502);
        for (const httpStatus of [401, 403, 500, 503]) {
          await assert.rejects(async () => backend.write.recordBatch([{
            ...outcome, requestId: `invalid-${httpStatus}`,
            error: { ...outcome.error!, httpStatus },
          }]), /gateway_request_outcome/);
        }
        assert.equal((await backend.write.stats()).spans, 1);
      } finally {
        await backend.close();
      }
    });

    it('fills the cost of a provider call priced later, only where its usage was reported and its cost unknown', async () => {
      // Calls without events: an event's id comes from a sequence a truncation leaves where it was, which the next test's reference read would see.
      const backend = await factory();
      await backend.write.recordBatch(conformanceCalls().filter((stored) => stored.events.length === 0));
      try {
        const noUsage = call({ requestId: 'r5', trajectoryId: 't4', startedAt: '2026-01-04T00:00:00.000Z',
          usage: { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: null } });
        await backend.write.recordBatch([noUsage]);
        assert.equal(await backend.write.fillCosts([{ requestId: 'r4', costUsd: 0.5 }, { requestId: 'r1', costUsd: 9 }, { requestId: 'r5', costUsd: 2 }, { requestId: 'missing', costUsd: 1 }]), 1);
        assert.equal((await backend.read.getTraceDetail('t3', false))?.calls[0]?.reportedUsage?.costUsd, 0.5);
        assert.equal((await backend.read.getTraceDetail('t1', false))?.calls[0]?.reportedUsage?.costUsd, 0.01, 'a call that had a cost keeps it');
        assert.equal((await backend.read.getTraceDetail('t4', false))?.calls[0]?.reportedUsage?.costUsd, null, 'a call with no reported usage gets none');
        assert.equal((await backend.read.usageRollup('model', EMPTY_TRACE_FILTERS)).summary.unpricedCalls, 0);
        assert.equal(await backend.write.fillCosts([{ requestId: 'r4', costUsd: 7 }]), 0, 'a filled cost is never replaced');
        await assert.rejects(async () => backend.write.fillCosts([{ requestId: 'r4', costUsd: -1 }]), TypeError);
      } finally {
        await backend.close();
      }
    });

    it('matches the reference read model on the fixed dataset', async () => {
      const reference = createInMemoryObservabilityStore();
      await reference.recordBatch(conformanceCalls());
      const backend = await loaded(factory);
      try {
        // Errored r3 recorded usage too, so it counts; only r4 lacks a cost.
        assert.equal((await reference.usageRollup('model', EMPTY_TRACE_FILTERS)).summary.unpricedCalls, 1);
        assert.deepEqual((await reference.usageRollup('model', EMPTY_TRACE_FILTERS)).data.map((row) => [row.name, row.unpricedCalls]), [['gpt-4o-mini', 0], ['claude', 0], ['gemini', 1]]);
        assert.equal((await reference.listTraces({ filters: EMPTY_TRACE_FILTERS, after: null, limit: 10 })).summary.unpricedCalls, 1);
        const queries = [
          { filters: EMPTY_TRACE_FILTERS, after: null, limit: 10 },
          { filters: EMPTY_TRACE_FILTERS, after: null, limit: 2 },
          { filters: { ...EMPTY_TRACE_FILTERS, status: 'error' }, after: null, limit: 10 },
          { filters: { ...EMPTY_TRACE_FILTERS, provider: 'anthropic' }, after: null, limit: 10 },
          { filters: { ...EMPTY_TRACE_FILTERS, tag: 'blue' }, after: null, limit: 10 },
          { filters: { ...EMPTY_TRACE_FILTERS, search: 'project one' }, after: null, limit: 10 },
          { filters: { ...EMPTY_TRACE_FILTERS, since: '2026-01-02T00:00:00.000Z' }, after: null, limit: 10 },
          { filters: EMPTY_TRACE_FILTERS, after: { startedAt: '2026-01-03T00:00:00.000Z', id: 't3' }, limit: 10 },
        ];
        for (const query of queries) {
          assert.deepEqual(await backend.read.listTraces(query), await reference.listTraces(query), JSON.stringify(query));
        }
        for (const id of ['t1', 't2', 'missing']) {
          for (const capture of [true, false]) {
            assert.deepEqual(await backend.read.getTraceDetail(id, capture), await reference.getTraceDetail(id, capture), `${id} capture=${capture}`);
          }
        }
        for (const groupBy of ['agent', 'model', 'provider', 'key', 'tag', 'project'] as const) {
          assert.deepEqual(await backend.read.usageRollup(groupBy, EMPTY_TRACE_FILTERS), await reference.usageRollup(groupBy, EMPTY_TRACE_FILTERS), groupBy);
        }
        assert.deepEqual(
          await backend.read.usageRollup('model', { ...EMPTY_TRACE_FILTERS, status: 'ok' }),
          await reference.usageRollup('model', { ...EMPTY_TRACE_FILTERS, status: 'ok' })
        );
      } finally {
        await backend.close();
      }
    });

    it('replaces a re-recorded span whole, and its trace status follows the spans it holds', async () => {
      const backend = await factory();
      // A failover: the first attempt fails, the next one under the same id is served.
      const failed = call({
        requestId: 'failover', trajectoryId: 'failover-trace', startedAt: '2026-01-01T00:00:00.000Z', status: 'error',
        error: { httpStatus: 429, code: 'rate_limited', type: 'rate_limit_error', retryable: true, message: null },
        events: [{ at: '2026-01-01T00:00:00.100Z', stage: 'error', provider: 'openai', model: 'gpt-4o-mini', dataJson: null }],
      });
      const served = call({
        requestId: 'failover', trajectoryId: 'failover-trace', startedAt: '2026-01-01T00:00:00.200Z', provider: 'anthropic', model: 'claude',
        events: [{ at: '2026-01-01T00:00:00.300Z', stage: 'completion', provider: 'anthropic', model: 'claude', dataJson: null }],
      });
      // A refusal in the same trace keeps it failed whatever else recovers.
      const refused = call({ requestId: 'refused', trajectoryId: 'refused-trace', startedAt: '2026-01-01T00:00:01.000Z', status: 'error' });
      try {
        await backend.write.recordBatch([failed]);
        assert.equal((await backend.read.getTraceDetail('failover-trace', false))?.status, 'error');
        await backend.write.recordBatch([served]);
        const detail = await backend.read.getTraceDetail('failover-trace', false);
        assert.equal(detail?.status, 'ok');
        assert.deepEqual(detail?.calls.map((span) => [span.id, span.status, span.provider]), [['failover', 'ok', 'anthropic']]);
        assert.deepEqual(detail?.events.map((event) => event.stage), ['completion']);
        await backend.write.recordBatch([refused, { ...served, requestId: 'served-after', startedAt: '2026-01-01T00:00:02.000Z', trajectoryId: 'refused-trace' }]);
        assert.equal((await backend.read.getTraceDetail('refused-trace', false))?.status, 'error');
        const reference = createInMemoryObservabilityStore();
        await reference.recordBatch([failed]);
        await reference.recordBatch([served]);
        // Event ids are each store's own sequence, so they are left out.
        const withoutEventIds = (trace: Awaited<ReturnType<typeof reference.getTraceDetail>>) => trace === undefined ? trace : { ...trace, events: trace.events.map(({ id: _id, ...event }) => event) };
        assert.deepEqual(withoutEventIds(await backend.read.getTraceDetail('failover-trace', false)), withoutEventIds(await reference.getTraceDetail('failover-trace', false)));
      } finally {
        await backend.close();
      }
    });

    it('keeps a session\'s source and client id, and filters by session and by request id as the reference does', async () => {
      const calls = [
        ...conformanceCalls(),
        call({ requestId: 's1', trajectoryId: 'ses_a', startedAt: '2026-01-04T00:00:00.000Z', sessionSource: 'claude-code', clientTrajectoryId: 'cc-client-1' }),
        // A later call of the session keeps the first values written.
        call({ requestId: 's2', trajectoryId: 'ses_a', startedAt: '2026-01-04T00:00:01.000Z', sessionSource: 'codex', clientTrajectoryId: 'other' }),
      ];
      const reference = createInMemoryObservabilityStore();
      await reference.recordBatch(calls);
      const backend = await factory();
      try {
        await backend.write.recordBatch(calls);
        const detail = await backend.read.getTraceDetail('ses_a', false);
        assert.deepEqual([detail?.sessionSource, detail?.clientTrajectoryId, detail?.callCount], ['claude-code', 'cc-client-1', 2]);
        assert.equal('sessionSource' in (await backend.read.getTraceDetail('t3', false))!, false, 'an ungrouped trace carries no session fields');
        const queries = [
          { ...EMPTY_TRACE_FILTERS, sessions: 'sourced' as const },
          // t1 holds two calls, so it reads as a session too.
          { ...EMPTY_TRACE_FILTERS, sessions: 'grouped' as const },
          { ...EMPTY_TRACE_FILTERS, requestId: 'r2' },
          { ...EMPTY_TRACE_FILTERS, requestId: 'r' },
          { ...EMPTY_TRACE_FILTERS, search: 'cc-client' },
        ];
        for (const filters of queries) {
          const query = { filters, after: null, limit: 10 };
          assert.deepEqual(await backend.read.listTraces(query), await reference.listTraces(query), JSON.stringify(filters));
        }
        assert.deepEqual((await backend.read.listTraces({ filters: queries[1]!, after: null, limit: 10 })).data.map((trace) => trace.id), ['ses_a', 't1']);
        assert.deepEqual((await backend.read.usageRollup('model', { ...EMPTY_TRACE_FILTERS, requestId: 'r2' })).data.map((row) => [row.name, row.calls]), [['claude', 1]]);
      } finally {
        await backend.close();
      }
    });

    it('never makes a trace recorded without a session into one when a session\'s call lands in it', async () => {
      // A trace from before sessions can hold another principal's calls; a
      // session's source is what lets a scoped reader list a trace.
      const calls = [
        call({ requestId: 'legacy', trajectoryId: 'ses_b', startedAt: '2026-01-05T00:00:00.000Z' }),
        call({ requestId: 'joined', trajectoryId: 'ses_b', startedAt: '2026-01-05T00:00:01.000Z', sessionSource: 'claude-code', clientTrajectoryId: 'cc-client-2' }),
      ];
      const reference = createInMemoryObservabilityStore();
      for (const one of calls) await reference.recordBatch([one]);
      const backend = await factory();
      try {
        for (const one of calls) await backend.write.recordBatch([one]);
        const detail = await backend.read.getTraceDetail('ses_b', false);
        assert.equal(detail?.callCount, 2);
        assert.equal('sessionSource' in detail, false);
        const query = { filters: { ...EMPTY_TRACE_FILTERS, sessions: 'sourced' as const }, after: null, limit: 10 };
        assert.deepEqual((await backend.read.listTraces(query)).data, []);
        assert.deepEqual(await backend.read.listTraces(query), await reference.listTraces(query));
      } finally {
        await backend.close();
      }
    });

    it('keeps a session holding another principal\'s call out of the sourced sessions, whichever arrived first', async () => {
      // An older gateway still running takes a raw trajectory id, so another
      // principal's call can land in a session the gateway grouped.
      const calls = [
        call({ requestId: 'own', trajectoryId: 'ses_c', startedAt: '2026-01-06T00:00:00.000Z', keyId: 'key_a', userId: 'usr_a', workspaceId: 'ws_a', principalKind: 'personal', sessionSource: 'claude-code', clientTrajectoryId: 'cc-client-3' }),
        call({ requestId: 'foreign', trajectoryId: 'ses_c', startedAt: '2026-01-06T00:00:01.000Z', keyId: 'key_b', userId: 'usr_b', workspaceId: 'ws_a', principalKind: 'personal' }),
        call({ requestId: 'own-again', trajectoryId: 'ses_d', startedAt: '2026-01-06T00:00:02.000Z', keyId: 'key_a', userId: 'usr_a', workspaceId: 'ws_a', principalKind: 'personal', sessionSource: 'claude-code', clientTrajectoryId: 'cc-client-4' }),
        call({ requestId: 'own-later', trajectoryId: 'ses_d', startedAt: '2026-01-06T00:00:03.000Z', keyId: 'key_a', userId: 'usr_a', workspaceId: 'ws_a', principalKind: 'personal', sessionSource: 'claude-code', clientTrajectoryId: 'cc-client-4' }),
      ];
      const reference = createInMemoryObservabilityStore();
      for (const one of calls) await reference.recordBatch([one]);
      const backend = await factory();
      try {
        for (const one of calls) await backend.write.recordBatch([one]);
        const query = { filters: { ...EMPTY_TRACE_FILTERS, sessions: 'sourced' as const }, after: null, limit: 10 };
        assert.deepEqual((await backend.read.listTraces(query)).data.map((trace) => trace.id), ['ses_d']);
        assert.deepEqual(await backend.read.listTraces(query), await reference.listTraces(query));
      } finally {
        await backend.close();
      }
    });

    it('takes a trace\'s times, project and status from the calls it holds, so a call that moves out leaves none of its own behind', async () => {
      const own = call({ requestId: 'own-e', trajectoryId: 'ses_e', startedAt: '2026-01-07T00:00:00.000Z', endedAt: '2026-01-07T00:00:01.000Z', keyId: 'key_a', userId: 'usr_a', workspaceId: 'ws_a', principalKind: 'personal', sessionSource: 'claude-code', clientTrajectoryId: 'cc-client-5' });
      // Another principal's call an older gateway filed in the session, later
      // re-recorded under its own trace.
      const foreign = call({ requestId: 'foreign-e', trajectoryId: 'ses_e', startedAt: '2026-01-07T00:00:10.000Z', endedAt: '2026-01-07T00:00:20.000Z', status: 'error', keyId: 'key_b', userId: 'usr_b', workspaceId: 'ws_a', principalKind: 'personal', projectId: 'bob-project', projectName: 'BOB_PRIVATE' });
      const calls = [own, foreign, { ...foreign, trajectoryId: 'bob-trace' }];
      const reference = createInMemoryObservabilityStore();
      for (const one of calls) await reference.recordBatch([one]);
      const backend = await factory();
      try {
        for (const one of calls) await backend.write.recordBatch([one]);
        const query = { filters: { ...EMPTY_TRACE_FILTERS, sessions: 'sourced' as const }, after: null, limit: 10 };
        const listed = (await backend.read.listTraces(query)).data;
        assert.deepEqual(listed.map((trace) => [trace.id, trace.projectId, trace.projectName, trace.startedAt, trace.endedAt, trace.status]), [['ses_e', null, null, own.startedAt, own.endedAt, 'ok']]);
        assert.deepEqual(await backend.read.listTraces(query), await reference.listTraces(query));
      } finally {
        await backend.close();
      }
    });

    it('keeps a session out of the sourced sessions once the call that started it moves out, leaving another principal\'s', async () => {
      // The session's client id, tags and key label are its creator's, so the
      // principal whose call is left must not be listed them.
      const creator = call({ requestId: 'creator-f', trajectoryId: 'ses_f', startedAt: '2026-01-08T00:00:00.000Z', keyId: 'key_a', userId: 'usr_a', workspaceId: 'ws_a', principalKind: 'personal', sessionSource: 'claude-code', clientTrajectoryId: 'ALICE_PRIVATE_SESSION', tags: ['ALICE_PRIVATE_TAG'], keyLabel: 'alice key' });
      const foreign = call({ requestId: 'foreign-f', trajectoryId: 'ses_f', startedAt: '2026-01-08T00:00:10.000Z', keyId: 'key_b', userId: 'usr_b', workspaceId: 'ws_a', principalKind: 'personal' });
      const calls = [creator, foreign, { ...creator, trajectoryId: 'ses_g', clientTrajectoryId: 'ALICE_OTHER_SESSION' }];
      const reference = createInMemoryObservabilityStore();
      for (const one of calls) await reference.recordBatch([one]);
      const backend = await factory();
      try {
        for (const one of calls) await backend.write.recordBatch([one]);
        const query = { filters: { ...EMPTY_TRACE_FILTERS, sessions: 'sourced' as const }, after: null, limit: 10 };
        assert.deepEqual((await backend.read.listTraces(query)).data.map((trace) => trace.id), ['ses_g']);
        assert.deepEqual(await backend.read.listTraces(query), await reference.listTraces(query));
      } finally {
        await backend.close();
      }
    });

    it('reports stats and prunes by age, count and bytes', async () => {
      const backend = await loaded(factory);
      try {
        const stats = await backend.write.stats();
        assert.equal(stats.traces, 3);
        assert.equal(stats.spans, 4);
        assert.equal(stats.oldestStartedAt, '2026-01-01T00:00:00.000Z');
        assert.equal(stats.newestStartedAt, '2026-01-03T00:00:00.000Z');
        assert.equal(stats.lastPrunedAt, null);
        const byAge = await backend.write.prune(new Date('2026-01-02T12:00:00.000Z'), { maxAgeSeconds: 24 * 3600, maxBytes: null, maxTraces: null });
        assert.equal(byAge, 1, 'the trace started two days earlier is gone');
        assert.equal((await backend.write.stats()).traces, 2);
        const byCount = await backend.write.prune(new Date('2026-01-03T00:00:00.000Z'), { maxAgeSeconds: null, maxBytes: null, maxTraces: 1 });
        assert.equal(byCount, 1);
        const remaining = await backend.read.listTraces({ filters: EMPTY_TRACE_FILTERS, after: null, limit: 10 });
        assert.deepEqual(remaining.data.map((trace) => trace.id), ['t3'], 'the newest trace survives');
        assert.equal(typeof (await backend.write.stats()).lastPrunedAt, 'string');
      } finally {
        await backend.close();
      }
    });
  });
}

// ── Attribution (user management) ────────────────────────────────────────────

export interface ObservabilityAttributionConformanceFactory {
  (): Promise<{ readonly write: ObservabilityWriteStore; readonly read: ObservabilityReadModel & ObservabilityAttributionReadModel; close(): Promise<void> }>;
}

const KEY_A = '01J9ZX0000000000000000AAAA';
const KEY_B = '01J9ZX0000000000000000BBBB';
const KEY_C = '01J9ZX0000000000000000CCCC';
const USER_1 = 'usr_01J9ZX0000000000000000EEE1';
const SERVICE_1 = 'svc_01J9ZX0000000000000000EEE2';
const WORKSPACE_1 = 'ws_01J9ZX0000000000000000EEE1';
const NO_USAGE = { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: null };

/** Two attributed keys, an unowned key, an unattributed call and an attributed budget refusal. */
export function attributionConformanceCalls(): StoredCall[] {
  return [
    call({ requestId: 'a1', trajectoryId: 'ta', startedAt: '2026-01-01T00:00:00.000Z', keyId: KEY_A, userId: USER_1, workspaceId: WORKSPACE_1, principalKind: 'personal' }),
    call({ requestId: 'a2', trajectoryId: 'ta', startedAt: '2026-01-01T00:30:00.000Z', keyId: KEY_A, userId: USER_1, workspaceId: WORKSPACE_1, principalKind: 'personal', status: 'error', error: { httpStatus: 500, code: 'internal_error', type: 'server_error', retryable: false, message: 'boom' } }),
    call({ requestId: 'b1', trajectoryId: 'tb', startedAt: '2026-01-01T01:00:00.000Z', keyId: KEY_B, userId: null, workspaceId: null, principalKind: 'none', usage: { ...NO_USAGE, inputTokens: 1 } }),
    call({ requestId: 'u1', trajectoryId: 'tu', startedAt: '2026-01-02T00:00:00.000Z' }),
    call({
      requestId: 'r1', trajectoryId: 'tr', startedAt: '2026-01-01T00:45:00.000Z',
      kind: 'gateway_request_outcome', provider: null, model: null, status: 'error', finishReason: null, usage: NO_USAGE,
      error: { httpStatus: 402, code: 'budget_exceeded', type: 'compiled_gateway', retryable: false, message: null },
      keyId: KEY_A, userId: USER_1, workspaceId: WORKSPACE_1, principalKind: 'personal',
    }),
  ];
}

// A write may pair an error status with no error, or an ok status with one.
function statusErrorMismatchCalls(): StoredCall[] {
  return [
    call({ requestId: 'error-without-error', trajectoryId: 'te', startedAt: '2026-01-01T02:00:00.000Z', status: 'error', finishReason: null, error: null }),
    call({
      requestId: 'ok-with-error', trajectoryId: 'te', startedAt: '2026-01-01T02:30:00.000Z',
      error: { httpStatus: 499, code: 'client_closed', type: 'client_error', retryable: true, message: 'closed' },
    }),
  ];
}

export function describeObservabilityAttributionConformance(label: string, factory: ObservabilityAttributionConformanceFactory): void {
  describe(`observability attribution conformance: ${label}`, () => {
    it('keeps sanitised requested models local to missing-model refusals and filters requests by them', async () => {
      const backend = await factory();
      const expected = `synthetic-missing-${'😀'.repeat(110)}`;
      const refusal = call({
        requestId: 'missing', trajectoryId: 'missing-trace', startedAt: '2026-01-01T00:00:00.000Z',
        kind: 'gateway_request_outcome', provider: null, model: null, status: 'error', finishReason: null, usage: NO_USAGE,
        requestedModel: `synthetic-\u0000\n\u001b\u007f\u0085\u202emissing-${'😀'.repeat(200)}`,
        error: { httpStatus: 404, code: 'model_not_found', type: 'compiled_gateway', retryable: false, message: null },
      });
      const served = call({ requestId: 'served', trajectoryId: 'served-trace', startedAt: refusal.startedAt, provider: 'invented-provider', model: 'invented-served' });
      try {
        await backend.write.recordBatch([refusal, served, { ...refusal, requestId: 'empty', trajectoryId: 'empty-trace', requestedModel: '\u0000\n' }]);
        const detail = await backend.read.getTraceDetail(refusal.trajectoryId, false);
        assert.equal(detail?.calls[0]?.requestedModel, expected);
        assert.equal(detail?.calls[0]?.model, null);
        assert.equal(detail?.calls[0]?.provider, null);
        const filters = { ...EMPTY_TRACE_FILTERS, model: expected };
        const traces = await backend.read.listTraces({ filters, after: null, limit: 10 });
        assert.deepEqual(traces.data.map((trace) => trace.id), ['missing-trace']);
        const calls = await backend.read.listCalls({ filters, kind: 'gateway_request_outcome', after: null, limit: 10 });
        assert.deepEqual(calls.data.map((row) => [row.id, row.requestedModel]), [['missing', expected]]);
        assert.equal(calls.summary.refused, 1);
        assert.equal(calls.summary.calls, 0);
        assert.equal((await backend.read.usageRollup('model', EMPTY_TRACE_FILTERS)).data.some((row) => row.name === expected), false);
        const servedDetail = (await backend.read.getTraceDetail(served.trajectoryId, false))?.calls[0];
        assert.equal(servedDetail?.model, 'invented-served');
        assert.equal(Object.hasOwn(servedDetail, 'requestedModel'), false);
        assert.equal(Object.hasOwn((await backend.read.getTraceDetail('empty-trace', false))!.calls[0]!, 'requestedModel'), false);
        await assert.rejects(async () => backend.write.recordBatch([{ ...served, requestedModel: 'invented-extra' }]), /requestedModel/);
      } finally { await backend.close(); }
    });

    async function loadedAttribution() {
      const backend = await factory();
      await backend.write.recordBatch(attributionConformanceCalls());
      return backend;
    }

    it('holds attribution to a key at the write boundary, and admits limit refusals', async () => {
      const backend = await factory();
      try {
        const base = call({ requestId: 'x', trajectoryId: 'tx', startedAt: '2026-01-01T00:00:00.000Z' });
        await assert.rejects(async () => backend.write.recordBatch([{ ...base, userId: USER_1 }]), /attribution without a key id/);
        await assert.rejects(async () => backend.write.recordBatch([{ ...base, keyId: KEY_A }]), /principal kind/);
        await assert.rejects(async () => backend.write.recordBatch([{ ...base, keyId: KEY_A, principalKind: 'robot' as never }]), /principal kind/);
        await backend.write.recordBatch(attributionConformanceCalls());
        assert.equal((await backend.write.stats()).spans, 5);
      } finally {
        await backend.close();
      }
    });

    it('filters by key, user and workspace, and a scope matches any of its lists', async () => {
      const backend = await loadedAttribution();
      try {
        const traces = async (filters: Partial<TraceFilters>) =>
          (await backend.read.listTraces({ filters: { ...EMPTY_TRACE_FILTERS, ...filters }, after: null, limit: 10 })).data.map((trace) => trace.id).sort();
        assert.deepEqual(await traces({ keyId: KEY_A }), ['ta', 'tr']);
        assert.deepEqual(await traces({ userId: USER_1 }), ['ta', 'tr']);
        assert.deepEqual(await traces({ scope: { keyIds: [KEY_B], userIds: [], workspaceIds: [WORKSPACE_1] } }), ['ta', 'tb', 'tr']);
        assert.deepEqual(await traces({ scope: { keyIds: [], userIds: [], workspaceIds: [] } }), [], 'an empty scope reaches nothing');
        const rollup = await backend.read.usageRollup('model', { ...EMPTY_TRACE_FILTERS, workspaceId: WORKSPACE_1 });
        assert.equal(rollup.summary.calls, 2, 'refusals never count as usage');
      } finally {
        await backend.close();
      }
    });

    it('groups usage by user and workspace, naming unassigned and unattributed calls', async () => {
      const backend = await loadedAttribution();
      try {
        const names = async (groupBy: 'user' | 'workspace' | 'key') => (await backend.read.usageRollup(groupBy, EMPTY_TRACE_FILTERS)).data.map((row) => [row.name, row.calls]);
        assert.deepEqual(await names('user'), [[USER_1, 2], [GROUP_UNASSIGNED, 1], [GROUP_UNATTRIBUTED, 1]]);
        assert.deepEqual(await names('workspace'), [[WORKSPACE_1, 2], [GROUP_UNASSIGNED, 1], [GROUP_UNATTRIBUTED, 1]]);
        assert.deepEqual(await names('key'), [[KEY_A, 2], [KEY_B, 1], ['kh1', 1]], 'the key id first, then the legacy label or hash');
      } finally {
        await backend.close();
      }
    });

    it('buckets a series in UTC with refusals counted apart from usage', async () => {
      const backend = await loadedAttribution();
      try {
        const rows = await backend.read.usageSeries({ filters: { ...EMPTY_TRACE_FILTERS, until: '2026-01-01T23:59:59.999Z' }, interval: 'hour', groupBy: null });
        assert.deepEqual(rows.map((row) => [row.bucket, row.name, row.calls, row.rejected, row.errored, row.usageReported]), [
          ['2026-01-01T00:00:00.000Z', GROUP_ALL, 2, 1, 1, 2],
          ['2026-01-01T01:00:00.000Z', GROUP_ALL, 1, 0, 0, 0],
        ]);
        const byUser = await backend.read.usageSeries({ filters: EMPTY_TRACE_FILTERS, interval: 'day', groupBy: 'user' });
        assert.deepEqual(byUser.map((row) => [row.bucket, row.name]), [
          ['2026-01-01T00:00:00.000Z', GROUP_UNASSIGNED],
          ['2026-01-01T00:00:00.000Z', USER_1],
          ['2026-01-02T00:00:00.000Z', GROUP_UNATTRIBUTED],
        ]);
      } finally {
        await backend.close();
      }
    });

    it('lists calls newest first with keyset pages, never an error message', async () => {
      const backend = await loadedAttribution();
      try {
        const first = await backend.read.listCalls({ filters: EMPTY_TRACE_FILTERS, kind: null, after: null, limit: 2 });
        assert.deepEqual(first.data.map((row) => row.id), ['u1', 'b1']);
        assert.equal(first.hasMore, true);
        const last = first.data.at(-1)!;
        const second = await backend.read.listCalls({ filters: EMPTY_TRACE_FILTERS, kind: null, after: { startedAt: last.startedAt, id: last.id }, limit: 10 });
        assert.deepEqual(second.data.map((row) => row.id), ['r1', 'a2', 'a1']);
        assert.equal(second.hasMore, false);
        const errored = second.data.find((row) => row.id === 'a2');
        assert.deepEqual(errored?.error, { httpStatus: 500, code: 'internal_error', type: 'server_error', retryable: false });
        assert.deepEqual(first.summary.coverage, { calls: 4, usageReported: 3, costReported: 3, errored: 1 });
        const refusals = await backend.read.listCalls({ filters: { ...EMPTY_TRACE_FILTERS, keyId: KEY_A }, kind: 'gateway_request_outcome', after: null, limit: 10 });
        assert.deepEqual(refusals.data.map((row) => [row.id, row.keyId, row.principalKind]), [['r1', KEY_A, 'personal']]);
      } finally {
        await backend.close();
      }
    });

    it('gives a call an error exactly when its status is error', async () => {
      const backend = await factory();
      try {
        await backend.write.recordBatch(statusErrorMismatchCalls());
        const page = await backend.read.listCalls({ filters: EMPTY_TRACE_FILTERS, kind: null, after: null, limit: 10 });
        assert.deepEqual(page.data.map((row) => [row.id, row.error]), [
          ['ok-with-error', null],
          ['error-without-error', { httpStatus: null, code: null, type: null, retryable: null }],
        ]);
      } finally {
        await backend.close();
      }
    });

    it('returns a gateway 500 outcome\'s recorded cause on the call list and the trace detail', async () => {
      const backend = await factory();
      try {
        const cause = { causeClass: 'TypeError', check: 'public-tool-replay:assertVisibleTurn', fingerprint: '0123456789abcdef' };
        await backend.write.recordBatch([call({
          requestId: 'crashed', trajectoryId: 'tc', startedAt: '2026-01-03T00:00:00.000Z',
          kind: 'gateway_request_outcome', provider: null, model: null, status: 'error', finishReason: null, usage: NO_USAGE,
          error: { httpStatus: 500, code: 'internal_error', type: 'compiled_gateway', retryable: true, message: null, ...cause },
        }), call({
          requestId: 'uncaused', trajectoryId: 'tn', startedAt: '2026-01-02T00:00:00.000Z',
          kind: 'gateway_request_outcome', provider: null, model: null, status: 'error', finishReason: null, usage: NO_USAGE,
          error: { httpStatus: 500, code: 'internal_error', type: 'compiled_gateway', retryable: true, message: null },
        })]);
        const uncaused = { httpStatus: 500, code: 'internal_error', type: 'compiled_gateway', retryable: true };
        const expected = { ...uncaused, ...cause };
        const page = await backend.read.listCalls({ filters: EMPTY_TRACE_FILTERS, kind: 'gateway_request_outcome', after: null, limit: 10 });
        assert.deepEqual(page.data.map((row) => [row.id, row.error]), [['crashed', expected], ['uncaused', uncaused]]);
        assert.deepEqual((await backend.read.getTraceDetail('tc', true))?.calls.map((span) => span.error), [expected]);
      } finally {
        await backend.close();
      }
    });

    it('matches the reference on every attributed read', async () => {
      // The dataset plus a service principal sharing trajectory `ta`, tagged
      // and unpriced on a bucket edge, an unattributed tagged refusal, and
      // calls whose status and error disagree.
      const calls = [
        ...attributionConformanceCalls(),
        ...statusErrorMismatchCalls(),
        call({
          requestId: 's1', trajectoryId: 'ta', startedAt: '2026-01-01T00:59:59.999Z', provider: 'anthropic', model: 'claude', tags: ['blue', 'red'],
          usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: null },
          keyId: KEY_C, userId: SERVICE_1, workspaceId: null, principalKind: 'service',
        }),
        call({
          requestId: 'o2', trajectoryId: 'tu', startedAt: '2026-01-02T00:00:30.000Z', tags: ['blue'],
          kind: 'gateway_request_outcome', provider: null, model: null, status: 'error', finishReason: null, usage: NO_USAGE,
          error: { httpStatus: 401, code: 'invalid_api_key', type: 'compiled_gateway', retryable: false, message: null },
        }),
      ];
      const reference = createInMemoryObservabilityStore();
      await reference.recordBatch(calls);
      const backend = await factory();
      try {
        await backend.write.recordBatch(calls);
        const filterSets: TraceFilters[] = [
          EMPTY_TRACE_FILTERS,
          { ...EMPTY_TRACE_FILTERS, keyId: KEY_B },
          { ...EMPTY_TRACE_FILTERS, userId: SERVICE_1, tag: 'red' },
          { ...EMPTY_TRACE_FILTERS, userId: USER_1, status: 'error' },
          { ...EMPTY_TRACE_FILTERS, workspaceId: WORKSPACE_1, since: '2026-01-01T00:15:00.000Z' },
          { ...EMPTY_TRACE_FILTERS, scope: { keyIds: [KEY_B], userIds: [SERVICE_1], workspaceIds: [WORKSPACE_1] } },
          { ...EMPTY_TRACE_FILTERS, scope: { keyIds: [], userIds: [USER_1], workspaceIds: [] }, keyId: KEY_B },
          { ...EMPTY_TRACE_FILTERS, scope: { keyIds: [], userIds: [], workspaceIds: [] } },
        ];
        const groupBys = ['agent', 'model', 'provider', 'key', 'tag', 'project', 'user', 'workspace'] as const;
        for (const filters of filterSets) {
          const label = JSON.stringify(filters);
          const traces = { filters, after: null, limit: 10 };
          assert.deepEqual(await backend.read.listTraces(traces), await reference.listTraces(traces), label);
          for (const groupBy of groupBys) {
            assert.deepEqual(await backend.read.usageRollup(groupBy, filters), await reference.usageRollup(groupBy, filters), `${label} ${groupBy}`);
          }
          for (const interval of ['minute', 'hour', 'day'] as const) {
            for (const groupBy of [null, ...groupBys]) {
              const series = { filters, interval, groupBy };
              assert.deepEqual(await backend.read.usageSeries(series), await reference.usageSeries(series), `${label} ${interval} ${groupBy}`);
            }
          }
          for (const kind of [null, 'provider_call', 'gateway_request_outcome'] as const) {
            for (const [after, limit] of [[null, 10], [{ startedAt: '2026-01-01T00:45:00.000Z', id: 'r1' }, 2]] as const) {
              const page = { filters, kind, after, limit };
              assert.deepEqual(await backend.read.listCalls(page), await reference.listCalls(page), `${label} ${kind} ${JSON.stringify(after)}`);
            }
          }
        }
      } finally {
        await backend.close();
      }
    });
  });
}
