import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { GatewayError } from '@tokedex/engine';
import { AccessStoreUnavailableError, createInMemoryAccessStore, type AccessStore } from '@tokedex/ports';
import { InferenceKeyDeniedError, type AccessAuthority } from '../auth/access-types.js';
import { authenticate } from '../auth/authenticate.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { GatewayConfig } from '../config/types.js';
import { ROOT_ENV } from '../test-env.fixtures.js';
import { MASTER, mintInferenceKey, workspacesComposition, workspacesService } from './access.fixtures.js';
import { AccessApiError } from './contract/index.js';
import type { AccessService } from './service.js';
import { startAccessReplication } from './replication.js';
import { bootAccessAuthority, closeAccess, startAccessRuntime } from './runtime.js';

const CONFIG: GatewayConfig = { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('replication-master', ROOT_ENV) } };

/** What `/v1` answers a token on a replica: served, or the status and code it is refused with. */
function answer(authority: AccessAuthority, token: string): string {
  try {
    authenticate(`Bearer ${token}`, CONFIG, ROOT_ENV, { authority, now: Date.now });
    return 'served';
  } catch (error) {
    if (error instanceof InferenceKeyDeniedError) return `403 ${error.code}`;
    if (error instanceof GatewayError) return String(error.status);
    throw error;
  }
}

function keyAction(service: AccessService, keyId: string, action: 'disable' | 'revoke') {
  return service.mutate(MASTER, {
    action: `inference_key.${action}`,
    resource: { type: 'inference_key', id: keyId },
    plan: (tx) => (action === 'disable' ? tx.keys.disable(keyId) : tx.keys.revoke(keyId, 'operator')),
  });
}

describe('access replication', () => {
  it('follows another writer through the change log, and reloads a replaced store', async () => {
    let now = 1_000;
    const shared = createInMemoryAccessStore();
    const writer = await workspacesService({ store: shared });
    let current: AccessStore = shared;
    const follower = await workspacesService({ store: new Proxy(shared, { get: (_target, name) => Reflect.get(current, name) }), now: () => now });
    const replication = startAccessReplication({ service: follower.service, intervalMs: 0, now: () => now });

    const { keyId } = await mintInferenceKey(writer.service);
    const before = follower.service.snapshot();
    now += 500;
    assert.equal(replication.snapshotAgeMs(), 500);
    await replication.poll();
    assert.ok(follower.service.snapshot().keys.has(keyId));
    assert.equal(follower.service.snapshot().revision, 1);
    assert.equal(replication.snapshotAgeMs(), 0);
    assert.notEqual(follower.service.snapshot(), before);

    const unchanged = follower.service.snapshot();
    await replication.poll();
    assert.equal(follower.service.snapshot(), unchanged, 'a poll that finds nothing new swaps nothing');

    // The database was replaced: another store id, so the model reloads whole.
    current = createInMemoryAccessStore();
    await replication.poll();
    assert.equal(follower.service.snapshot().keys.size, 0);
    assert.equal(follower.service.snapshot().storeId, (await current.revision()).storeId);
    replication.stop();
  });

  it('keeps serving the last snapshot when a poll fails, warning once and once on recovery', async () => {
    const store = createInMemoryAccessStore();
    let down = false;
    const flaky: AccessStore = {
      ...store,
      revision: async () => {
        if (down) throw new AccessStoreUnavailableError('database unreachable');
        return store.revision();
      },
    };
    const warnings: string[] = [];
    const { service } = await workspacesService({ store: flaky });
    const { keyId } = await mintInferenceKey(service);
    const replication = startAccessReplication({ service, intervalMs: 0, warn: (message) => warnings.push(message) });
    down = true;
    await replication.poll();
    await replication.poll();
    assert.ok(service.snapshot().keys.has(keyId), 'revocations elsewhere wait; nothing already known is dropped');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? '', /serving the last access snapshot/);
    down = false;
    await replication.poll();
    assert.deepEqual(warnings.slice(1), ['[tokedex] access store replication resumed']);
    replication.stop();
  });

  it('carries a disable and then a revoke to a replica already serving the key', async () => {
    const shared = createInMemoryAccessStore();
    const writer = await workspacesService({ store: shared });
    const follower = await workspacesService({ store: shared });
    const replication = startAccessReplication({ service: follower.service, intervalMs: 0 });
    const { keyId, token } = await mintInferenceKey(writer.service);
    await replication.poll();
    assert.equal(answer(follower.holder, token), 'served');

    await keyAction(writer.service, keyId, 'disable');
    assert.equal(answer(writer.holder, token), '403 key_disabled', 'at once where it was written');
    assert.equal(answer(follower.holder, token), 'served', 'until the next poll');
    await replication.poll();
    assert.equal(answer(follower.holder, token), '403 key_disabled');

    await keyAction(writer.service, keyId, 'revoke');
    await replication.poll();
    assert.equal(answer(follower.holder, token), '401');
    replication.stop();
  });



  it('writes nothing over a revocation it cannot read, and keeps counting the snapshot age until it can', async () => {
    let now = 1_000;
    const shared = createInMemoryAccessStore();
    let logDown = false;
    const flaky: AccessStore = {
      ...shared,
      changesSince: async (revision, options) => {
        if (logDown) throw new AccessStoreUnavailableError('change log unreachable');
        return shared.changesSince(revision, options);
      },
    };
    const writer = await workspacesService({ store: shared });
    const follower = await workspacesService({ store: flaky, now: () => now });
    const replication = startAccessReplication({ service: follower.service, intervalMs: 0, now: () => now, warn: () => undefined });
    const revoked = await mintInferenceKey(writer.service);
    await replication.poll();
    assert.equal(answer(follower.holder, revoked.token), 'served');

    await keyAction(writer.service, revoked.keyId, 'revoke');
    logDown = true;
    now += 600_000;
    // Its commit, planned before the revoke, is refused, and the refresh it
    // would plan again on cannot read the change log.
    await assert.rejects(mintInferenceKey(follower.service), (error: unknown) => error instanceof AccessApiError && error.code === 'access_store_unavailable');
    assert.equal((await shared.revision()).revision, 2, 'nothing was written over the revoke');
    assert.equal(answer(follower.holder, revoked.token), 'served', 'the revoke has not reached this replica');
    assert.equal(replication.snapshotAgeMs(), 600_000, 'and its age says so');

    logDown = false;
    await replication.poll();
    assert.equal(answer(follower.holder, revoked.token), '401');
    assert.equal(replication.snapshotAgeMs(), 0);
    await mintInferenceKey(follower.service);
    assert.equal(follower.service.snapshot().revision, 3);
    replication.stop();
  });


  it('refuses to start on a shared store it would never poll, which would never see a revocation made elsewhere', async () => {
    const boot = await bootAccessAuthority(workspacesComposition(), Date.now());
    try {
      await assert.rejects(startAccessRuntime(boot, { env: ROOT_ENV, shared: true, pollIntervalMs: 0, warn: () => undefined }), {
        name: 'GatewayError',
        kind: 'Configuration',
        message: /the access store is shared with other replicas, so TOKEDEX_CONFIG_POLL_INTERVAL_MS must be positive/,
      });
    } finally {
      await closeAccess(boot, undefined);
    }
  });

  it('polls a shared store on its interval: a revocation reaches a replica already serving the key within a poll', async () => {
    const store = createInMemoryAccessStore();
    const start = async () =>
      startAccessRuntime(await bootAccessAuthority(workspacesComposition(store), Date.now()), { env: ROOT_ENV, shared: true, pollIntervalMs: 10, warn: () => undefined });
    const writer = await start();
    const minted = await mintInferenceKey(writer.service);
    const follower = await start();
    try {
      assert.equal(answer(follower.holder, minted.token), 'served');
      await keyAction(writer.service, minted.keyId, 'revoke');
      assert.equal(answer(writer.holder, minted.token), '401');
      for (let waited = 0; answer(follower.holder, minted.token) === 'served' && waited < 5_000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(answer(follower.holder, minted.token), '401', 'refused on the follower once its timer has polled');
    } finally {
      await follower.close();
      await writer.close();
    }
  });
});
