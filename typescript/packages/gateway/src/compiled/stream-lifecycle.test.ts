// The stream lifecycle scenarios every compiled host passes, run on the
// self-host gateway serving its installed authority. The SDK Router and the
// Worker run the same scenarios; see the engine's stream-lifecycle.fixtures.ts.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { createInMemoryContinuationLeaseStore, type ContinuationLeaseStore } from '@tokedex/core/ir';
import { createHealthTracker, createInMemoryResponseContinuationStore, type ReservableResponseContinuationStore } from '@tokedex/engine';
import { KEY_COOLDOWN_POLICY } from '../../../engine/src/credentials/health/key-cooldown-policy.js';
import { eventually, lifecycleCredentials, lifecycleFixtures, registerLifecycleScenarios, releasesPendingHttpCallOnAbort, releasesHttpStreamBody, seenOverHttp, type LifecycleHost } from '../../../engine/src/serving/stream-lifecycle.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { RequestLogEntry } from '../logging/logger.js';
import { testEnv } from '../test-env.fixtures.js';
import { createCompiledGatewayApp } from './app.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { createInstalledCompiledGatewayAuthority } from './installed-authority.js';
import { narrowProviderKeyPools } from '../config/provider-key-pools.js';
import { DEFAULT_WORKSPACE_ID } from '../auth/access-types.js';

interface GatewayStores {
  readonly responses: ReservableResponseContinuationStore;
  readonly leases: ContinuationLeaseStore;
}

const { authority } = createInstalledCompiledGatewayAuthority();

const gateway: LifecycleHost<GatewayStores> = {
  // The master key owns its stored turns as 'master'.
  ownerKey: 'master',
  createStores: () => ({ responses: createInMemoryResponseContinuationStore(), leases: createInMemoryContinuationLeaseStore() }),
  instance({ fetch, credentials, stores }) {
    const env = testEnv(credentials);
    const logged: RequestLogEntry[] = [];
    const { app } = createCompiledGatewayApp(createCompiledGatewayDepsFromStore({
      state: { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', env) } } },
      baseEnv: env,
      authority,
      installed: authority,
      fetchImpl: fetch,
      continuationStore: stores.leases,
      responseContinuationStore: stores.responses,
      logger: (entry) => logged.push(entry),
      observabilityEnabled: false,
    }));
    return {
      failuresRecorded: () => logged.filter((entry) => entry.error !== undefined).length,
      async *stream(call) {
        const response = await app.request(call.dialect === 'chat' ? '/v1/chat/completions' : '/v1/responses', {
          method: 'POST',
          ...(call.signal === undefined ? {} : { signal: call.signal }),
          headers: { authorization: 'Bearer master', 'content-type': 'application/json' },
          body: JSON.stringify(call.dialect === 'chat'
            ? { model: call.model, stream: true, messages: [{ role: 'user', content: call.input }] }
            : { model: call.model, stream: true, input: call.input, ...(call.previousResponseId === undefined ? {} : { previous_response_id: call.previousResponseId }) }),
        });
        yield* seenOverHttp(response, call.dialect, call.signal);
      },
    };
  },
};

describe('gateway stream lifecycle', () => {
  // The scenarios register through node:test's (name, { skip, todo }, run): a
  // todo still runs under node:test, so here it is a case expected to fail.
  registerLifecycleScenarios(
    (name, { skip, todo }, run) => (skip !== false ? it.skip : todo !== false ? it.fails : it)(name, run),
    gateway, lifecycleFixtures(authority.input as Parameters<typeof lifecycleFixtures>[0]));
  for (const mode of ['buffered-pending', 'stream-pending', 'unread-body', 'after-output'] as const) it(`disconnects a moved-to key through the Node HTTP boundary, mode=${mode}`, async () => {
    const stream = mode !== 'buffered-pending';
    const model = lifecycleFixtures(authority.input as Parameters<typeof lifecycleFixtures>[0]).fallbackChat;
    assert.ok(model);
    const providerKeyPools = narrowProviderKeyPools({
      slots: model.credentials.map((slot, index) => ({ slot, entries: [0, 1].map((key) => ({
        id: `entry-${index}-${key}`, label: 'Synthetic', enabled: true, availability: 'global', healthGeneration: 0,
        secret: { environment: key === 0 ? 'FIXTURE_FIRST_KEY' : 'FIXTURE_NEXT_KEY' },
      })) })), workspaces: [{ id: DEFAULT_WORKSPACE_ID }],
    });
    let now = 1_000_000;
    const health = createHealthTracker({ now: () => now });
    const trialSlots = model.credentials.map((slot, index) => JSON.stringify(['key', authority.tenantId, 'environment', slot, `entry-${index}-1`, 0]));
    for (const slot of trialSlots) {
      health.attemptKey({ slot, route: `seed:${slot}`, claims: false })!({
        error: { kind: 'Provider', provider: 'synthetic', model: 'synthetic', message: 'synthetic refusal', statusCode: 401, subkind: 'Authentication' },
      });
      assert.equal(health.snapshot().get(slot)?.cooledDown, true);
    }
    now += KEY_COOLDOWN_POLICY.refusalStepMs;
    assert.ok(trialSlots.every((slot) => health.snapshot().get(slot)?.cooledDown === false));
    let claimed = false;
    let server: ReturnType<typeof serve> | undefined;
    let gatewayRuntime: ReturnType<typeof createCompiledGatewayApp>['runtime'] | undefined;
    const keys: string[] = [];
    const logs: RequestLogEntry[] = [];
    try {
      const open = async (fetchImpl: typeof fetch, signal?: AbortSignal) => {
        const env = testEnv({ ...lifecycleCredentials(model), FIXTURE_FIRST_KEY: 'synthetic-first', FIXTURE_NEXT_KEY: 'synthetic-next' });
        const gateway = createCompiledGatewayApp(createCompiledGatewayDepsFromStore({
          state: { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', env) } } },
          baseEnv: env, authority, installed: authority, providerKeyPools, observabilityEnabled: false, health, now: () => now,
          logger: (entry) => logs.push(entry),
          fetchImpl: async (input, init) => {
            const key = new Headers(input instanceof Request ? input.headers : init?.headers).get('authorization') ?? '';
            keys.push(key);
            if (key === 'Bearer synthetic-first') return Response.json({ error: { message: 'synthetic invalid key' } }, { status: 401 });
            assert.equal(key, 'Bearer synthetic-next');
            claimed = trialSlots.some((slot) => health.snapshot().get(slot)?.trialHeld === true);
            assert.ok(claimed, 'the moved-to key owns an expired-cooldown recovery trial before upstream I/O');
            return fetchImpl(input, init);
          },
        }));
        gatewayRuntime = gateway.runtime;
        const port = await new Promise<number>((resolve) => { server = serve({ fetch: gateway.app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => resolve(info.port)); });
        return fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', ...(signal === undefined ? {} : { signal }),
          headers: { authorization: 'Bearer master', 'content-type': 'application/json' },
          body: JSON.stringify({ model: model.model, stream, messages: [{ role: 'user', content: 'hi' }] }),
        });
      };
      if (mode === 'buffered-pending' || mode === 'stream-pending') await releasesPendingHttpCallOnAbort(open, () => {
        assert.ok(trialSlots.some((slot) => health.snapshot().get(slot)?.trialHeld === true), 'the pending read still holds its recovery trial before disconnect');
      });
      else await releasesHttpStreamBody(open, mode === 'after-output', () => {
        assert.ok(trialSlots.every((slot) => health.snapshot().get(slot)?.trialHeld !== true), 'first upstream output already released the successful trial before body cancellation');
      });
      assert.deepEqual(keys, ['Bearer synthetic-first', 'Bearer synthetic-next']);
      assert.ok(claimed);
      await eventually(() => trialSlots.every((slot) => health.snapshot().get(slot)?.trialHeld !== true), 'the moved-to key has no held recovery trial after cleanup');
      await eventually(() => logs.length > 0, 'gateway records the cancelled request');
      const status = mode === 'buffered-pending' || mode === 'stream-pending' ? 499 : 200;
      assert.deepEqual(logs.map((entry) => [entry.status, entry.error?.code]), [[status, 'client_cancelled']]);
      assert.deepEqual(logs[0]?.providerKeyAttempts?.map((attempt) => attempt.outcome), ['failed', 'cancelled']);
    } finally {
      if (server !== undefined) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
      await gatewayRuntime?.close();
      health.close();
    }
  });

  for (const stream of [false, true]) it(`disconnects a pending upstream through the Node HTTP boundary, stream=${stream}`, async () => {
    const model = lifecycleFixtures(authority.input as Parameters<typeof lifecycleFixtures>[0]).fallbackChat;
    assert.ok(model);
    let server: ReturnType<typeof serve> | undefined;
    const logs: RequestLogEntry[] = [];
    try {
      await releasesPendingHttpCallOnAbort(async (fetchImpl, signal) => {
        const env = testEnv(lifecycleCredentials(model));
        const { app } = createCompiledGatewayApp(createCompiledGatewayDepsFromStore({
          state: { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', env) } } },
          baseEnv: env, authority, installed: authority, fetchImpl, observabilityEnabled: false,
          logger: (entry) => logs.push(entry),
        }));
        const port = await new Promise<number>((resolve) => {
          server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => resolve(info.port));
        });
        return fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: 'POST', signal,
          headers: { authorization: 'Bearer master', 'content-type': 'application/json' },
          body: JSON.stringify({ model: model.model, stream, messages: [{ role: 'user', content: 'hi' }] }),
        });
      });
      await eventually(() => logs.length > 0, 'gateway records the cancelled request');
      assert.deepEqual(logs.map((entry) => [entry.status, entry.error?.code]), [[499, 'client_cancelled']]);
    } finally {
      if (server !== undefined) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
    }
  });
});
