import { computeMasterKeyVerifier } from '../../auth/master-key.js';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { parseControlEventList, parseControlStatus } from '@tokedex/gateway-dashboard/client';
import { createMutationCoordinator, type MutationCoordinator, type MutationDescriptor } from '../mutation-coordinator.js';
import { createControlEventsApp, type ControlEventsStreamOptions } from './router.js';
import { encodeCursor } from './cursor.js';
import { filterFingerprint } from '../../observability/read-api/cursor.js';
import { testEnv } from '../../test-env.fixtures.js';
import { masterGated } from '../master-gated.fixtures.js';

const MASTER = 'master-secret';
// ONE env for the whole harness: the controller builds the data plane
// from it and the control plane resolves its verifier root under it, so both
// planes agree on one root by construction.
const BASE_ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });
const NO_FILTER_HASH = filterFingerprint(JSON.stringify(['', '', '', '', '', '', '', '', '', '']));

let root: string;
before(() => {
  root = mkdtempSync(join(tmpdir(), 'aa-events-api-'));
});
after(() => {
  rmSync(root, { recursive: true, force: true });
});
let counter = 0;
function freshDir(): string {
  counter += 1;
  return join(root, `e${counter}`, 'events');
}

// Journal a mutation (intent + terminal) with no real seam work.
async function emit(coord: MutationCoordinator, action: MutationDescriptor['action'], resourceId: string, workspaceId?: string): Promise<void> {
  await coord.runMutation(
    {
      action,
      source: 'control_http',
      actor: { kind: 'master_key', principal: MASTER, authMethod: 'bearer' },
      resource: { type: 'provider_deployment', id: resourceId },
      beforeRevision: `before-${resourceId}`,
      candidateRevision: `cand-${resourceId}`,
      ...(workspaceId === undefined ? {} : { scope: { workspaceId } }),
    },
    { prepare: () => ({}), persist: () => {}, activate: () => {} }
  );
}

function app(coord: MutationCoordinator, stream?: ControlEventsStreamOptions) {
  // Served as the control plane serves it: behind the root's master-key gate.
  return masterGated(createControlEventsApp({ coordinator: coord, ...(stream !== undefined ? { stream } : {}) }), computeMasterKeyVerifier(MASTER, BASE_ENV), BASE_ENV);
}

const AUTH = { headers: { Authorization: `Bearer ${MASTER}` } };

describe('control-events read API: list', () => {
  it('validates page limits even when the journal is disabled', async () => {
    for (const mode of ['local-required', 'off'] as const) {
      const coord = createMutationCoordinator({ journalDir: freshDir(), mode });
      try {
        const api = app(coord);
        for (const raw of ['0', '-1', '1.5', '2junk', 'abc']) {
          const res = await api.request(`/events?limit=${raw}`, AUTH);
          assert.equal(res.status, 400, `${mode}: limit=${raw}`);
          assert.equal((await res.json()).error.message, 'limit must be a positive integer');
        }
        for (const [query, limit] of [['', 50], ['?limit=', 50], ['?limit=1', 1], ['?limit=201', 200]] as const) {
          const res = await api.request(`/events${query}`, AUTH);
          assert.equal(res.status, 200, `${mode}: ${query}`);
          assert.equal((await res.json()).page.limit, limit);
        }
      } finally {
        await coord.close();
      }
    }
  });




  it('paginates with an opaque keyset cursor', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      for (const n of ['a', 'b', 'c']) await emit(coord, 'provider.create', n); // 6 events
      const first = parseControlEventList(await (await app(coord).request('/events?limit=2', AUTH)).json());
      assert.equal(first.data.length, 2);
      assert.equal(first.hasMore, true);
      assert.ok(first.next !== null);
      const second = parseControlEventList(await (await app(coord).request(`/events?limit=2&cursor=${encodeURIComponent(first.next!)}`, AUTH)).json());
      assert.equal(second.data.length, 2);
      // No overlap: the second page is strictly older than the first.
      const firstMin = Math.min(...first.data.map((e) => e.sequence));
      const secondMax = Math.max(...second.data.map((e) => e.sequence));
      assert.ok(secondMax < firstMin);
    } finally {
      await coord.close();
    }
  });

  it('a pruned/foreign cursor → 410 CursorExpired with the earliest cursor', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      await emit(coord, 'provider.create', 'alpha'); // earliest sequence is 1
      const prunedCursor = encodeCursor({ journalId: coord.journal!.journalId, sequence: 0 }, NO_FILTER_HASH);
      const res = await app(coord).request(`/events?cursor=${encodeURIComponent(prunedCursor)}`, AUTH);
      assert.equal(res.status, 410);
      const body = await res.json();
      assert.equal(body.error.code, 'CursorExpired');
      assert.ok(body.earliest !== null, '410 carries the earliest resumable cursor');
    } finally {
      await coord.close();
    }
  });

});

describe('control-events read API: detail', () => {
  it('GET /events/:id returns the event; unknown id → 404', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      await emit(coord, 'provider.create', 'alpha');
      const list = parseControlEventList(await (await app(coord).request('/events', AUTH)).json());
      const id = list.data[0]!.eventId;
      const res = await app(coord).request(`/events/${id}`, AUTH);
      assert.equal(res.status, 200);
      assert.equal((await res.json()).eventId, id);
      assert.equal((await app(coord).request('/events/nope', AUTH)).status, 404);
    } finally {
      await coord.close();
    }
  });
});

describe('control-events read API: status', () => {
  it('GET /status serves the pinned ControlStatus DTO (local-required, owned)', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      await emit(coord, 'provider.create', 'alpha');
      const res = await app(coord).request('/status', AUTH);
      assert.equal(res.status, 200);
      const status = parseControlStatus(await res.json()); // frontend parser must accept it
      assert.equal(status.mode, 'local-required');
      assert.equal(status.local, 'on');
      assert.equal(status.mutationReady, true);
      assert.equal(status.unsafeOverride, false);
      assert.equal(status.writer.owned, true);
      assert.equal(status.writer.conflict, false);
      assert.equal(status.writer.ownerLanguage, 'typescript');
      assert.ok(status.writer.lastHeartbeatAt !== null);
      assert.equal(status.journal.retainedFromSequence, 1);
      assert.equal(status.journal.retainedToSequence, 2);
      assert.equal(status.queues.auditQueueCapacity, 1024);
    } finally {
      await coord.close();
    }
  });



  it('off mode → local off, unsafeOverride true, mutationReady false, nulled journal', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'off' });
    try {
      const status = parseControlStatus(await (await app(coord).request('/status', AUTH)).json());
      assert.equal(status.mode, 'off');
      assert.equal(status.local, 'off');
      assert.equal(status.unsafeOverride, true);
      assert.equal(status.mutationReady, false);
      assert.equal(status.journal.journalId, null);
      assert.equal(status.queues.auditQueueCapacity, 0);
      // off mode still serves an (empty) event list.
      const list = parseControlEventList(await (await app(coord).request('/events', AUTH)).json());
      assert.equal(list.data.length, 0);
    } finally {
      await coord.close();
    }
  });
});

describe('control-events read API: auth + non-recursion', () => {
  it('rejects a missing/non-master token with 401', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      assert.equal((await app(coord).request('/events')).status, 401);
      assert.equal((await app(coord).request('/status', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    } finally {
      await coord.close();
    }
  });

  it('reading the event stream does NOT append events (no recursion)', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      await emit(coord, 'provider.create', 'alpha');
      const before = (await coord.journal!.readAll()).length;
      await app(coord).request('/events', AUTH);
      await app(coord).request('/status', AUTH);
      await app(coord).request(`/events/${((await coord.journal!.readAll())[0]!.record as { eventId: string }).eventId}`, AUTH);
      assert.equal((await coord.journal!.readAll()).length, before, 'reads never grew the journal');
    } finally {
      await coord.close();
    }
  });
});

describe('control-events read API: SSE stream', () => {
  it('backfills existing events, follows a new one, then heartbeats', { tags: 'manual' }, async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      await emit(coord, 'provider.create', 'alpha');
      const res = await app(coord, { pollMs: 15, heartbeatMs: 40, backfillWindow: 50 }).request('/events/stream', AUTH);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);

      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let text = '';
      const readFor = async (ms: number): Promise<void> => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          const chunk = await Promise.race([
            reader.read(),
            new Promise<{ timeout: true }>((r) => setTimeout(() => r({ timeout: true }), deadline - Date.now())),
          ]);
          if ('timeout' in chunk) break;
          if (chunk.done) break;
          text += dec.decode(chunk.value, { stream: true });
        }
      };

      await readFor(60); // backfill
      assert.match(text, /id: /, 'SSE frame carries an id (cursor)');
      assert.match(text, /"eventType":"control\.change\.requested"/, 'backfilled the existing event');

      const marker = text.length;
      await emit(coord, 'provider.delete', 'alpha'); // a new event to follow
      await readFor(80);
      assert.match(text.slice(marker), /"action":"provider\.delete"/, 'followed the new event');
      assert.match(text, /: heartbeat/, 'emitted a heartbeat during idle');
      await reader.cancel();
    } finally {
      await coord.close();
    }
  });

  it('ends a gated stream once its caller may no longer read it', { tags: 'manual' }, async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      await emit(coord, 'provider.create', 'alpha');
      let allowed = true;
      let checks = 0;
      const gated = createControlEventsApp({
        coordinator: coord,
        stillAuthorized: async () => {
          checks += 1;
          return allowed;
        },
        stream: { pollMs: 10, heartbeatMs: 1000, revalidateMs: 20 },
      });
      const res = await gated.request('/events/stream');
      assert.equal(res.status, 200);
      const reader = res.body!.getReader();
      assert.equal((await reader.read()).done, false, 'the backfill arrives while the caller is allowed');
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.ok(checks > 0, 'the stream re-checked its caller');
      allowed = false;
      for (;;) {
        const chunk = await Promise.race([reader.read(), new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 500))]);
        assert.notEqual(chunk, 'timeout', 'the stream ended within a re-check');
        if (chunk !== 'timeout' && chunk.done) break;
      }
    } finally {
      await coord.close();
    }
  });

});
