// The store-mode runtime charges an abandoned call that names no output limit
// at least the installed authority's largest ceiling, even when what it serves
// declares less: the floor is the installed authority, not the served one.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { createInMemoryAccessStore } from '@tokedex/ports';
import { mintInferenceKey, workspacesComposition } from '../access/access.fixtures.js';
import { workspaceEntity } from '../access/control-plane.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { StateStore } from '../config/store.js';
import type { StoreState } from '../config/store-state.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { ENV, OWNER, largestOutputCeiling, outputCeilingModels, raisedOutputCeilingAuthority } from '../limits/limits.fixtures.js';
import { startStandaloneServer } from './standalone.js';

const env = { ...ENV, TOKEDEX_OBSERVABILITY: '0' };

test('store mode bounds an undeclared abandoned call by the installed authority\'s largest ceiling, above what it serves', async (t) => {
  const { raised } = raisedOutputCeilingAuthority();
  const served = defaultTestAuthority();
  assert.ok(largestOutputCeiling(served) < largestOutputCeiling(raised), 'sanity: the served authority declares less than the installed one');
  const { undeclared } = outputCeilingModels(served);
  let durable: StoreState = { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('output-floor-master', env) } } };
  // The control journal is kept beside the store's location.
  const dir = mkdtempSync(join(tmpdir(), 'aa-output-floor-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const store: StateStore = {
    location: join(dir, 'config.json'),
    async read() { return durable; },
    async revision() { return '0'; },
    async createIfAbsent() { return false; },
    async write(candidate) { durable = candidate; },
  };
  const access = createInMemoryAccessStore();
  await access.commit(randomUUID(), [{ op: 'put_entity', entity: workspaceEntity(OWNER, 'Project'), expectedRevision: null }]);
  let calls = 0;
  const server = await startStandaloneServer({
    store,
    baseEnv: env,
    custody: testCredentialCustody(),
    userManagement: workspacesComposition(access),
    compiled: {
      authority: raised.authority,
      validate: () => raised.validate(),
      // What the state resolves to: the served authority, narrower than the installed one.
      resolve: () => served.authority,
      fetchImpl: (_input, init) => {
        calls += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
      },
    },
    dataPlane: { warn: () => undefined, logger: () => undefined },
  });
  try {
    const { token } = await mintInferenceKey(server.userManagement.service, {
      type: 'inference', name: 'output-floor', owner: { kind: 'service', userId: null, workspaceId: OWNER }, expiresAt: null, allowedModels: null,
    });
    const client = new AbortController();
    const pending = fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: undeclared, messages: [{ role: 'user', content: 'hi' }] }),
      signal: client.signal,
    }).then((response) => response.arrayBuffer(), () => undefined);
    for (let waited = 0; calls === 0 && waited < 2_000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(calls, 1, 'sanity: the upstream was called');
    client.abort();
    await pending;
    let settled: readonly { readonly pricing: string; readonly usage?: { readonly outputTokens?: number } }[] = [];
    for (let waited = 0; settled.length === 0 && waited < 2_000; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      settled = await server.userManagement.spend.settlements({ limit: 10 });
    }
    assert.deepEqual(settled.map((entry) => entry.usage?.outputTokens), [largestOutputCeiling(raised)]);
  } finally {
    await server.close();
  }
});
