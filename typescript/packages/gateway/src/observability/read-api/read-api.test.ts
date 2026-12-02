import { computeMasterKeyVerifier } from '../../auth/master-key.js';
import { strict as assert } from 'node:assert';
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from 'vitest';
import { createEmbeddedObservability, type EmbeddedObservability } from '../store/index.js';
import type { StoredCall } from '../store/records.js';
import { createDisabledObservabilityReadApp, createObservabilityReadApp } from './router.js';
import { testEnv } from '../../test-env.fixtures.js';

const MASTER = 'master-secret';
// ONE env for the suite, carrying the pinned verifier root: the gate
// resolves the root from `deps.env`, so the verifier and the check must share it.
const ENV = testEnv();

// Build a stored call. `text` (when set) populates the capture-gated channels so
// we can assert they're hidden when the server switch is off.
function call(overrides: Partial<StoredCall> & { requestId: string; trajectoryId: string; startedAt: string }): StoredCall {
  const base: StoredCall = {
    otelTraceId: null,
    title: 'fast',
    endpoint: 'chat_completions',
    agentName: 'fast',
    projectId: null,
    projectName: null,
    provider: 'openai',
    model: 'gpt-4o-mini',
    status: 'ok',
    keyHash: 'key_abc',
    keyLabel: 'vk-prod',
    endedAt: overrides.startedAt,
    durationMs: 1000,
    finishReason: 'stop',
    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, cachedInputTokens: 20, cacheCreationInputTokens: 10, reasoningOutputTokens: 5, costUsd: 0.002 },
    requestShape: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false, toolCount: 0 },
    toolCalls: 0,
    toolCallNames: [],
    tags: ['prod'],
    error: null,
    captureText: false,
    requestJson: null,
    responseJson: null,
    events: [],
    ...overrides,
  };
  return base;
}

function app(emb: EmbeddedObservability) {
  return createObservabilityReadApp({ env: ENV, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV), readModel: emb.readModel, captureText: emb.captureText, status: () => emb.status() });
}

const NO_AUTH = Symbol('no-auth');
async function get(a: ReturnType<typeof app>, path: string, auth: string | typeof NO_AUTH = `Bearer ${MASTER}`): Promise<Response> {
  return a.request(path, { headers: auth === NO_AUTH ? {} : { Authorization: auth } });
}

describe('disabled read app: /v1/status carries the live configEnabled toggle', () => {
  async function status(a: ReturnType<typeof createDisabledObservabilityReadApp>): Promise<Record<string, unknown>> {
    const res = await a.request('/v1/status', { headers: { Authorization: `Bearer ${MASTER}` } });
    assert.equal(res.status, 200);
    return (await res.json()) as Record<string, unknown>;
  }


  it('reflects the config thunk (restart pending): configEnabled true when the toggle is on', async () => {
    const body = await status(createDisabledObservabilityReadApp(computeMasterKeyVerifier(MASTER, ENV), ENV, () => true));
    assert.equal(body.state, 'disabled');
    assert.equal(body.enabled, false, 'still not live this process');
    assert.equal(body.configEnabled, true, 'enabled in config → restart pending');
  });

  it('re-reads the thunk per request, so a mid-session enable flips it without restart', async () => {
    let enabled = false;
    const a = createDisabledObservabilityReadApp(computeMasterKeyVerifier(MASTER, ENV), ENV, () => enabled);
    assert.equal((await status(a)).configEnabled, false);
    enabled = true; // a PUT /control/observability flips the live config
    assert.equal((await status(a)).configEnabled, true, 'next poll sees the new value');
  });


  it('the 404 says how to RE-enable — observability is on by default', async () => {
    const a = createDisabledObservabilityReadApp(computeMasterKeyVerifier(MASTER, ENV), ENV, () => false);
    const res = await a.request('/v1/traces', { headers: { Authorization: `Bearer ${MASTER}` } });
    const message = ((await res.json()) as { error?: { message?: string } }).error?.message ?? '';
    assert.match(message, /remove TOKEDEX_OBSERVABILITY=0/, 'names the env opt-out to remove');
    assert.match(message, /server\.observability\.enabled: true/, 'and the config key to set');
    assert.equal(message.includes('TOKEDEX_OBSERVABILITY_STORE=1'), false, 'no stale "turn it on" wording');
  });
});

describe('read API: master-key auth (identical to the control plane)', () => {
  let emb: EmbeddedObservability;
  beforeAll(async () => {
    emb = await createEmbeddedObservability({ path: ':memory:' });
  });
  afterAll(async () => {
    await emb.close();
  });

  it('rejects missing / malformed / wrong / virtual keys with 401, accepts the master key', async () => {
    const a = app(emb);
    assert.equal((await get(a, '/v1/status', NO_AUTH)).status, 401, 'missing header');
    assert.equal((await get(a, '/v1/status', 'Token xyz')).status, 401, 'malformed header');
    assert.equal((await get(a, '/v1/status', 'Bearer vk-prod')).status, 401, 'a virtual key is not the master key');
    assert.equal((await get(a, '/v1/status', `Bearer ${MASTER}`)).status, 200, 'master key accepted');
  });
});

describe('read API: empty store', () => {
  it('returns an empty list envelope with a zeroed scope summary', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:' });
    try {
      const res = await get(app(emb), '/v1/traces');
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.object, 'list');
      assert.deepEqual(body.data, []);
      assert.equal(body.page.next, null);
      assert.equal(body.page.hasMore, false);
      assert.equal(body.summary.trajectories, 0);
      assert.equal(body.summary.spans, 0);
      assert.equal(body.summary.totalTokens, 0);
    } finally {
      await emb.close();
    }
  });
});


describe('read API: filters + scope summary', () => {
  let emb: EmbeddedObservability;
  beforeEach(async () => {
    emb = await createEmbeddedObservability({ path: ':memory:' });
    emb.store.recordBatch([
      call({ requestId: 's1', trajectoryId: 't1', startedAt: '2026-07-01T10:00:00.000Z', provider: 'openai', model: 'gpt-4o-mini', agentName: 'alpha', projectId: 'proj_a', projectName: 'Project A', tags: ['prod'], status: 'ok' }),
      call({ requestId: 's2', trajectoryId: 't2', startedAt: '2026-07-01T11:00:00.000Z', provider: 'anthropic', model: 'claude-3', agentName: 'beta', projectId: 'proj_b', projectName: 'Project B', tags: ['staging'], status: 'error', error: { httpStatus: 502, code: 'bad_gateway', type: 'ProviderError', retryable: true, message: 'boom' } }),
      call({ requestId: 's3', trajectoryId: 't3', startedAt: '2026-07-01T12:00:00.000Z', provider: 'openai', model: 'gpt-4o', agentName: 'alpha', projectId: 'proj_a', projectName: 'Project A', tags: ['prod', 'eval'], status: 'ok' }),
    ]);
  });

  async function ids(query: string): Promise<string[]> {
    const body = await (await get(app(emb), `/v1/traces${query}`)).json();
    return body.data.map((t: { id: string }) => t.id);
  }

  it('orders newest-first and reports a whole-scope summary', async () => {
    const body = await (await get(app(emb), '/v1/traces')).json();
    assert.deepEqual(body.data.map((t: { id: string }) => t.id), ['t3', 't2', 't1']);
    assert.equal(body.summary.trajectories, 3);
    assert.equal(body.summary.errorTrajectories, 1);
    assert.equal(body.summary.spans, 3);
    assert.equal(body.summary.totalTokens, 450); // 3 × 150
    assert.equal(body.summary.inputTokens, 300);
    assert.equal(body.summary.nonCachedInputTokens, 210); // 3 × max(100-20-10,0)
    // TraceSummary carries providers + callCount, no text.
    const t3 = body.data.find((t: { id: string }) => t.id === 't3');
    assert.deepEqual(t3.providers, ['openai']);
    assert.equal(t3.callCount, 1);
    // Project identity rides the summary DTO (present, possibly null).
    assert.equal(t3.projectId, 'proj_a');
    assert.equal(t3.projectName, 'Project A');
    assert.equal('request' in t3, false);
  });

  it('applies status / provider / model / agent / tag / search filters (AND-combined)', async () => {
    assert.deepEqual(await ids('?status=error'), ['t2']);
    assert.deepEqual(await ids('?provider=openai'), ['t3', 't1']);
    assert.deepEqual(await ids('?model=claude-3'), ['t2']);
    assert.deepEqual(await ids('?agent=alpha'), ['t3', 't1']);
    assert.deepEqual(await ids('?project=proj_a'), ['t3', 't1']);
    assert.deepEqual(await ids('?project=proj_b'), ['t2']);
    assert.deepEqual(await ids('?tag=eval'), ['t3']);
    assert.deepEqual(await ids('?search=claude'), ['t2']);
    assert.deepEqual(await ids('?provider=openai&agent=alpha&tag=prod'), ['t3', 't1']);
    // Scope summary tracks the filter, not the whole store.
    const filtered = await (await get(app(emb), '/v1/traces?provider=openai')).json();
    assert.equal(filtered.summary.trajectories, 2);
    assert.equal(filtered.summary.errorTrajectories, 0);
  });



  afterEach(async () => {
    await emb.close();
  });
});

describe('read API: per-trace toolCalls + errors aggregates', () => {
  it('sums tool-call metrics and counts error spans across a trace, capture-independent', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: false });
    try {
      // One trajectory, three spans: two with tool calls, one errored.
      emb.store.recordBatch([
        call({ requestId: 's1', trajectoryId: 't1', startedAt: '2026-07-01T10:00:00.000Z', toolCalls: 2, status: 'ok' }),
        call({ requestId: 's2', trajectoryId: 't1', startedAt: '2026-07-01T10:00:01.000Z', toolCalls: 1, status: 'ok' }),
        call({ requestId: 's3', trajectoryId: 't1', startedAt: '2026-07-01T10:00:02.000Z', toolCalls: 0, status: 'error', error: { httpStatus: 500, code: null, type: 'E', retryable: true, message: 'x' } }),
      ]);
      const body = await (await get(app(emb), '/v1/traces')).json();
      const t1 = body.data[0];
      assert.equal(t1.callCount, 3);
      assert.equal(t1.toolCalls, 3, 'tool-call metric survives with capture off');
      assert.equal(t1.errors, 1, 'one error span');
    } finally {
      await emb.close();
    }
  });

});

describe('read API: cursor pagination is stable across pruning', () => {
  it('pages by keyset; pruning an already-served row never dupes or skips', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', retention: { maxAgeSeconds: null, maxBytes: null, maxTraces: null } });
    try {
      // Five traces, newest → oldest t5..t1.
      for (let i = 1; i <= 5; i += 1) {
        emb.store.recordBatch([call({ requestId: `s${i}`, trajectoryId: `t${i}`, startedAt: `2026-07-01T1${i}:00:00.000Z` })]);
      }
      const a = app(emb);
      const page1 = await (await get(a, '/v1/traces?limit=2')).json();
      assert.deepEqual(page1.data.map((t: { id: string }) => t.id), ['t5', 't4']);
      assert.equal(page1.page.hasMore, true);
      assert.ok(typeof page1.page.next === 'string');

      // Prune the EXACT row the cursor names (t4) before fetching page 2 — the
      // strict `<` keyset seek must still return the correct next page, stepping
      // over the gap where t4 was (DASH0 cursor contract).
      emb.store.db.exec("DELETE FROM spans WHERE trace_id = 't4'");
      emb.store.db.exec("DELETE FROM traces WHERE id = 't4'");

      const page2 = await (await get(a, `/v1/traces?limit=2&cursor=${encodeURIComponent(page1.page.next)}`)).json();
      assert.deepEqual(page2.data.map((t: { id: string }) => t.id), ['t3', 't2'], 'seek steps past the pruned t4, no dupe/skip');
      assert.equal(page2.page.hasMore, true);

      const page3 = await (await get(a, `/v1/traces?limit=2&cursor=${encodeURIComponent(page2.page.next)}`)).json();
      assert.deepEqual(page3.data.map((t: { id: string }) => t.id), ['t1'], 'the final remaining trace');
      assert.equal(page3.page.hasMore, false);
      assert.equal(page3.page.next, null);
    } finally {
      await emb.close();
    }
  });

  it('rejects a cursor presented with a different filter set (400 invalid_cursor)', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:' });
    try {
      for (let i = 1; i <= 3; i += 1) emb.store.recordBatch([call({ requestId: `s${i}`, trajectoryId: `t${i}`, startedAt: `2026-07-01T1${i}:00:00.000Z` })]);
      const a = app(emb);
      const page1 = await (await get(a, '/v1/traces?limit=1&provider=openai')).json();
      const res = await get(a, `/v1/traces?limit=1&cursor=${encodeURIComponent(page1.page.next)}`); // dropped the filter
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.match(body.error.message, /invalid_cursor/);
    } finally {
      await emb.close();
    }
  });

  it('rejects a malformed cursor and a bad limit with 400', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:' });
    try {
      const a = app(emb);
      assert.equal((await get(a, '/v1/traces?cursor=not-a-real-cursor')).status, 400);
      for (const limit of ['0', '-1', '1.5', '2junk', 'abc']) {
        const res = await get(a, `/v1/traces?limit=${limit}`);
        assert.equal(res.status, 400, `limit=${limit}`);
        assert.equal((await res.json()).error.message, 'limit must be a positive integer');
      }
    } finally {
      await emb.close();
    }
  });
});

describe('read API: text is never exposed when capture is off', () => {
  const SECRET = 'READ_API_SENTINEL_do_not_expose';
  function textCall(): StoredCall {
    return call({
      requestId: 's1',
      trajectoryId: 't1',
      startedAt: '2026-07-01T10:00:00.000Z',
      captureText: true,
      requestJson: JSON.stringify({ messages: [{ content: SECRET }] }),
      responseJson: JSON.stringify({ text: SECRET }),
      // The freeform provider message carries the sentinel; the STRUCTURED signal
      // is secret-free and always safe to return (F2 bounded error).
      status: 'error',
      error: { httpStatus: 429, code: 'rate_limited', type: 'RateLimitError', retryable: true, message: `boom ${SECRET}` },
      events: [{ at: '2026-07-01T10:00:00.500Z', stage: 'completion', provider: 'openai', model: 'gpt-4o-mini', dataJson: JSON.stringify({ response: SECRET }) }],
    });
  }

  it('redacts the freeform error message when the switch is OFF, but always returns the structured signal', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: false });
    try {
      emb.store.recordBatch([textCall()]);
      const detail = await (await get(app(emb), '/v1/traces/t1')).json();
      const span = detail.calls[0];
      assert.equal('request' in span, false);
      assert.equal('response' in span, false);
      // Structured error signal is ALWAYS present and secret-free.
      assert.equal(span.error.httpStatus, 429);
      assert.equal(span.error.code, 'rate_limited');
      assert.equal(span.error.type, 'RateLimitError');
      assert.equal(span.error.retryable, true);
      // Freeform message (which holds the sentinel) is redacted with capture off.
      assert.equal('message' in span.error, false);
      assert.equal('data' in detail.events[0], false);
      assert.equal(JSON.stringify(detail).includes(SECRET), false, 'no sentinel anywhere in the response');
      // requestSummary (non-text) is always present.
      assert.deepEqual(span.requestSummary, { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false, toolCount: 0 });
    } finally {
      await emb.close();
    }
  });

  it('exposes the text (incl. the freeform error message) only when the server switch is ON', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: true });
    try {
      emb.store.recordBatch([textCall()]);
      const detail = await (await get(app(emb), '/v1/traces/t1')).json();
      assert.ok(JSON.stringify(detail.calls[0].request).includes(SECRET));
      assert.ok(JSON.stringify(detail.calls[0].response).includes(SECRET));
      assert.ok(String(detail.calls[0].error.message).includes(SECRET), 'freeform message present under capture');
      assert.ok(JSON.stringify(detail.events[0].data).includes(SECRET));
    } finally {
      await emb.close();
    }
  });

});

describe('read API: usage rollups', () => {
  let emb: EmbeddedObservability;
  beforeAll(async () => {
    emb = await createEmbeddedObservability({ path: ':memory:' });
    emb.store.recordBatch([
      call({ requestId: 's1', trajectoryId: 't1', startedAt: '2026-07-01T10:00:00.000Z', provider: 'openai', model: 'gpt-4o-mini', agentName: 'alpha', keyLabel: 'vk-a', projectId: 'proj_a', tags: ['prod'] }),
      call({ requestId: 's2', trajectoryId: 't2', startedAt: '2026-07-01T11:00:00.000Z', provider: 'openai', model: 'gpt-4o', agentName: 'alpha', keyLabel: 'vk-a', projectId: 'proj_a', tags: ['prod', 'eval'] }),
      call({ requestId: 's3', trajectoryId: 't3', startedAt: '2026-07-01T12:00:00.000Z', provider: 'anthropic', model: 'claude-3', agentName: 'beta', keyLabel: 'vk-b', projectId: null, tags: ['staging'] }),
    ]);
  });
  afterAll(async () => {
    await emb.close();
  });


  it('groups by provider with a whole-window summary', async () => {
    const body = await (await get(app(emb), '/v1/usage?groupBy=provider')).json();
    assert.equal(body.object, 'list');
    assert.equal(body.groupBy, 'provider');
    const byName = Object.fromEntries(body.data.map((r: { name: string; calls: number }) => [r.name, r.calls]));
    assert.deepEqual(byName, { openai: 2, anthropic: 1 });
    assert.equal(body.summary.calls, 3);
    assert.equal(body.summary.totalTokens, 450);
    assert.deepEqual(body.window, { since: null, until: null });
  });

  it('groups by agent / model / key / tag (tag explodes per-tag)', async () => {
    const agent = await (await get(app(emb), '/v1/usage?groupBy=agent')).json();
    assert.deepEqual(Object.fromEntries(agent.data.map((r: { name: string; calls: number }) => [r.name, r.calls])), { alpha: 2, beta: 1 });
    const key = await (await get(app(emb), '/v1/usage?groupBy=key')).json();
    assert.deepEqual(Object.fromEntries(key.data.map((r: { name: string; calls: number }) => [r.name, r.calls])), { 'vk-a': 2, 'vk-b': 1 });
    const tag = await (await get(app(emb), '/v1/usage?groupBy=tag')).json();
    assert.deepEqual(Object.fromEntries(tag.data.map((r: { name: string; calls: number }) => [r.name, r.calls])), { prod: 2, eval: 1, staging: 1 });
    assert.equal(tag.summary.calls, 3, 'summary is span-scoped, not sum-of-tags');
  });


  it('search narrows the rollup by span project id (consistent with /traces search)', async () => {
    const body = await (await get(app(emb), '/v1/usage?groupBy=provider&search=proj_a')).json();
    // Only the two proj_a spans (both openai) are in scope.
    assert.deepEqual(Object.fromEntries(body.data.map((r: { name: string; calls: number }) => [r.name, r.calls])), { openai: 2 });
    assert.equal(body.summary.calls, 2);
  });

});

describe('read API: attribution stays off the wire without user management', () => {
  it('refuses the attribution group-bys and ignores attribution filters, though the store serves both', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:' });
    try {
      emb.store.recordBatch([
        call({ requestId: 'a1', trajectoryId: 'ta', startedAt: '2026-07-01T10:00:00.000Z', keyId: '01J9ZX0000000000000000AAAA', userId: 'usr_01J9ZX0000000000000000EEE1', workspaceId: 'ws_01J9ZX0000000000000000EEE1', principalKind: 'personal' }),
        call({ requestId: 'u1', trajectoryId: 'tu', startedAt: '2026-07-01T11:00:00.000Z' }),
      ]);
      for (const groupBy of ['user', 'workspace']) {
        const res = await get(app(emb), `/v1/usage?groupBy=${groupBy}`);
        assert.equal(res.status, 400);
        assert.deepEqual(await res.json(), { error: { message: 'groupBy must be one of: agent, model, provider, key, tag, project', type: 'invalid_request_error', code: 'BadRequest' } });
      }
      const usage = await (await get(app(emb), '/v1/usage?groupBy=model')).json();
      const traces = await (await get(app(emb), '/v1/traces')).json();
      assert.equal(traces.data.length, 2);
      for (const filter of ['keyId=01J9ZX0000000000000000BBBB', 'userId=usr_01J9ZX0000000000000000EEE2', 'workspaceId=ws_01J9ZX0000000000000000EEE2']) {
        assert.deepEqual(await (await get(app(emb), `/v1/usage?groupBy=model&${filter}`)).json(), usage, filter);
        assert.deepEqual(await (await get(app(emb), `/v1/traces?${filter}`)).json(), traces, filter);
      }
    } finally {
      await emb.close();
    }
  });
});
