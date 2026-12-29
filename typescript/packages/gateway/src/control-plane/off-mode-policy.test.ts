import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { createControlPlaneApp } from './router.js';
import { CONTROLLER_HOSTS } from './controller-hosts.fixtures.js';
import { AuditDisabledError, createControlCoordinatorFromEnv, createMutationCoordinator } from './mutation-coordinator.js';
import { commitOfflineMutation } from './offline-audit.js';
import type { VerbAudit } from './cli-verbs.js';
import { setObservabilityEnabled } from './operations.js';
import { testCredentialCustody } from './credential-custody.fixtures.js';
import type { StateStore } from '../config/store.js';
import type { StoreState } from '../config/store-state.js';
import { testEnv } from '../test-env.fixtures.js';

// With audit disabled (`mode: off`), the versioned control API is
// READ-ONLY by policy — every mutation entry point (HTTP, CLI, wizard) rejects
// with a stable 403 `audit_disabled`, and nothing is persisted. Only the explicit
// `allowUnauditedMutations` break-glass lets mutations proceed (unaudited).

const MASTER = 'master-secret';
// ONE env for the whole harness: the controller builds the data plane
// from it and the control plane resolves its verifier root under it, so both
// planes agree on one root by construction.
const BASE_ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });
function base(): StoreState {
  return {
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV)} },
  };
}
// The whole-state mutation the cases below attempt.
function authedPut(): RequestInit {
  return authed('PUT', { enabled: true });
}
const ENABLE_AUDIT: VerbAudit = { action: 'observability.enable', resource: { type: 'server_settings', id: 'server.observability' }, changedFields: ['observabilityEnabled'] };
function authed(method: string, body?: unknown): RequestInit {
  return { method, headers: { Authorization: `Bearer ${MASTER}`, 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) };
}
function fakeStore(dir: string): StateStore & { readonly writes: StoreState[] } {
  let current: StoreState | undefined = base();
  const writes: StoreState[] = [];
  return {
    location: join(dir, 'config.json'),
    read: async () => current,
    write: async (s) => void (writes.push(s), (current = s)),
    createIfAbsent: async (s) => (current === undefined ? ((current = s), true) : false),
    revision: async () => (current === undefined ? undefined : JSON.stringify(current)),
    writes,
  };
}

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'aa-offmode-'));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
let counter = 0;
function freshDir(): string {
  counter += 1;
  return join(root, `m${counter}`, 'events');
}

for (const host of CONTROLLER_HOSTS) {
  describe(`QA-F1 HTTP: off mode rejects mutations with 403 audit_disabled (${host.name} controller)`, () => {
    it('PUT /observability → 403 audit_disabled, nothing persisted', async () => {
      const controller = host.create(base(), { baseEnv: BASE_ENV });
      const coordinator = createMutationCoordinator({ journalDir: freshDir(), mode: 'off' });
      const persisted: StoreState[] = [];
      const app = createControlPlaneApp({ controller, env: BASE_ENV, masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV), persist: (s) => void persisted.push(s), coordinator, custody: testCredentialCustody() });
      try {
        const res = await app.request('/observability', authedPut());
        assert.equal(res.status, 403);
        assert.equal((await res.json()).error.code, 'audit_disabled');
        assert.equal(persisted.length, 0, 'no unaudited mutation reached the store');
      } finally {
        await coordinator.close();
      }
    });

    it('reads still work in off mode (GET /keys 200)', async () => {
      const controller = host.create(base(), { baseEnv: BASE_ENV });
      const coordinator = createMutationCoordinator({ journalDir: freshDir(), mode: 'off' });
      const app = createControlPlaneApp({ controller, env: BASE_ENV, masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV), persist: () => {}, coordinator, custody: testCredentialCustody() });
      try {
        assert.equal((await app.request('/keys', { headers: { Authorization: `Bearer ${MASTER}` } })).status, 200);
        assert.equal((await app.request('/v1/status', { headers: { Authorization: `Bearer ${MASTER}` } })).status, 200);
      } finally {
        await coordinator.close();
      }
    });
  });
}

for (const host of CONTROLLER_HOSTS) {
  describe(`QA-F1 HTTP: off mode + break-glass override lets mutations proceed (${host.name} controller)`, () => {
    // The observability toggle exercises the whole-state commit path.
    it('PUT /observability → 200, persisted (unaudited)', async () => {
      const controller = host.create(base(), { baseEnv: BASE_ENV });
      const coordinator = createMutationCoordinator({ journalDir: freshDir(), mode: 'off', allowUnauditedMutations: true, warn: () => {} });
      const persisted: StoreState[] = [];
      const app = createControlPlaneApp({ controller, env: BASE_ENV, masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV), persist: (s) => void persisted.push(s), coordinator, custody: testCredentialCustody() });
      try {
        const res = await app.request('/observability', authedPut());
        assert.equal(res.status, 200);
        assert.equal(persisted.length, 1);
        assert.equal(coordinator.journal, undefined, 'still no journal — the mutation was unaudited');
      } finally {
        await coordinator.close();
      }
    });
  });
}

describe('QA-F1 offline: CLI/wizard obey the same off-mode policy', () => {
  it('off mode → commitOfflineMutation rejects (audit_disabled), store untouched', async () => {
    const dir = freshDir();
    const store = fakeStore(dir);
    const coordinator = createMutationCoordinator({ journalDir: dir, mode: 'off' });
    try {
      await assert.rejects(
        () => commitOfflineMutation({ coordinator, store, nextState: setObservabilityEnabled(base(), true), source: 'control_cli', audit: ENABLE_AUDIT, persistence: { kind: 'snapshot-replace', beforeState: base() } }),
        (err: unknown) => err instanceof AuditDisabledError
      );
      assert.equal(store.writes.length, 0, 'nothing persisted');
    } finally {
      await coordinator.close();
    }
  });

});

describe('QA-F1 env wiring: TOKEDEX_CONTROL_ALLOW_UNAUDITED_MUTATIONS', () => {
  it('off without the env override rejects; with it, proceeds', async () => {
    const path = join(freshDir(), '..', 'config.json');
    const strict = createControlCoordinatorFromEnv({ TOKEDEX_CONTROL_JOURNAL_MODE: 'off', TOKEDEX_CONTROL_JOURNAL_DIR: freshDir() }, path);
    try {
      await assert.rejects(() => strict.runMutation({ action: 'provider.create', source: 'control_cli', actor: { kind: 'operator', authMethod: 'none' } }, { prepare: () => ({}), persist: () => {}, activate: () => {} }), AuditDisabledError);
    } finally {
      await strict.close();
    }
    const loose = createControlCoordinatorFromEnv({ TOKEDEX_CONTROL_JOURNAL_MODE: 'off', TOKEDEX_CONTROL_JOURNAL_DIR: freshDir(), TOKEDEX_CONTROL_ALLOW_UNAUDITED_MUTATIONS: '1' }, path);
    try {
      const order: string[] = [];
      await loose.runMutation({ action: 'provider.create', source: 'control_cli', actor: { kind: 'operator', authMethod: 'none' } }, { prepare: () => order.push('p'), persist: () => void order.push('w'), activate: () => void order.push('a') });
      assert.deepEqual(order, ['p', 'w', 'a']);
    } finally {
      await loose.close();
    }
  });
});
