import { GatewayError } from '@tokedex/engine';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { createControlPlaneApp } from './router.js';
import { testCredentialCustody } from './credential-custody.fixtures.js';
import { CONTROLLER_HOSTS, type ControllerHost } from './controller-hosts.fixtures.js';
import { openControlEventJournal } from './journal/control-event-journal.js';
import { createMutationCoordinator, type JournalMode } from './mutation-coordinator.js';
import type { StoreState } from '../config/store-state.js';
import { testEnv } from '../test-env.fixtures.js';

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

function authed(method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: { Authorization: `Bearer ${MASTER}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
}

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'tokedex-audit-'));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
let counter = 0;
function freshDir(): string {
  counter += 1;
  return join(root, `r${counter}`, 'events');
}

function harness(host: ControllerHost, mode: JournalMode, dir = freshDir(), initial: StoreState = base()) {
  const controller = host.create(initial, { baseEnv: BASE_ENV });
  const coordinator = createMutationCoordinator({ journalDir: dir, mode });
  const persisted: StoreState[] = [];
  const app = createControlPlaneApp({ controller, env: BASE_ENV, masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV), persist: (s) => void persisted.push(s), coordinator, custody: testCredentialCustody() });
  return { app, controller, coordinator, persisted, dir };
}

for (const host of CONTROLLER_HOSTS) {
  describe(`control-plane audit: every HTTP mutation journals intent + terminal (${host.name} controller)`, () => {
    it('observability.enable emits requested→completed(committed) as a server_settings toggle', async () => {
      const h = harness(host, 'local-required');
      try {
        const res = await h.app.request('/observability', authed('PUT', { enabled: true }));
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { enabled: true });
        assert.equal(h.persisted.length, 1);
        assert.equal(h.persisted[0]!.config.server.observability!.enabled, true, 'config toggle persisted');
        // The running config was activated too (activation on next restart is only
        // about the STORE; the config field itself flips live).
        assert.equal(h.controller.state().config.server.observability!.enabled, true);

        const events = (await h.coordinator.journal!.readAll()).map((e) => e.record as Record<string, any>);
        assert.equal(events.length, 2);
        assert.equal(events[0]!.eventType, 'control.change.requested');
        assert.equal(events[0]!.data.action, 'observability.enable');
        assert.deepEqual(events[0]!.data.changedFields, ['observabilityEnabled']);
        assert.equal(events[0]!.resource.type, 'server_settings');
        assert.equal(events[0]!.resource.id, 'server.observability');
        assert.equal(events[1]!.eventType, 'control.change.completed');
        assert.equal(events[1]!.data.action, 'observability.enable');
        assert.equal(events[1]!.data.outcome, 'committed');
        assert.equal(events[0]!.correlation.operationId, events[1]!.correlation.operationId);
        // Revisions recorded and the candidate differs from before (config changed).
        assert.notEqual(events[0]!.revisions.before, events[0]!.revisions.candidate);
      } finally {
        await h.coordinator.close();
      }
    });

    it('observability.disable emits the disable action + committed terminal', async () => {
      const h = harness(host, 'local-required');
      try {
        await h.app.request('/observability', authed('PUT', { enabled: true }));
        const res = await h.app.request('/observability', authed('PUT', { enabled: false }));
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { enabled: false });
        assert.equal(h.controller.state().config.server.observability!.enabled, false);
        const events = (await h.coordinator.journal!.readAll()).map((e) => e.record as Record<string, any>);
        const disableReq = events.find((e) => e.eventType === 'control.change.requested' && e.data.action === 'observability.disable');
        assert.ok(disableReq, 'a requested event carries observability.disable');
        assert.equal(disableReq.resource.id, 'server.observability');
      } finally {
        await h.coordinator.close();
      }
    });

    it('rejects a non-boolean observability body with a 400 and journals nothing', async () => {
      const h = harness(host, 'local-required');
      try {
        for (const body of [{ enabled: 'yes' }, { enabled: true, other: 1 }]) {
          const res = await h.app.request('/observability', authed('PUT', body));
          assert.equal(res.status, 400, JSON.stringify(body));
        }
        assert.equal(h.persisted.length, 0);
        assert.equal((await h.coordinator.journal!.readAll()).length, 0, 'no intent journalled for a malformed body');
      } finally {
        await h.coordinator.close();
      }
    });

    it('a rejected mutation (fails the prepare gate) emits terminal rejected and is a 4xx', async () => {
      const h = harness(host, 'local-required');
      try {
        // Inject a rejected candidate at the controller preparation seam after intent is durable.
        h.controller.prepare = () => { throw new GatewayError('BadRequest', 'candidate rejected'); };
        const res = await h.app.request('/observability', authed('PUT', { enabled: true }));
        assert.ok(res.status >= 400 && res.status < 500);
        assert.equal(h.persisted.length, 0, 'invalid config not persisted');
        const events = (await h.coordinator.journal!.readAll()).map((e) => e.record as Record<string, any>);
        assert.equal(events[1]!.data.outcome, 'rejected', 'terminal records the rejection');
      } finally {
        await h.coordinator.close();
      }
    });
  });
}

for (const host of CONTROLLER_HOSTS) {
  describe(`control-plane audit: local-required fail-closed (${host.name} controller)`, () => {
    it('returns 503 AuditUnavailable and does NOT mutate when the journal is owned by another writer', async () => {
      const dir = freshDir();
      const holder = openControlEventJournal({ dir }); // hold the exclusive lock
      const h = harness(host, 'local-required', dir);
      try {
        const res = await h.app.request('/observability', authed('PUT', { enabled: true }));
        assert.equal(res.status, 503);
        const body = await res.json();
        assert.equal(body.error.code, 'AuditUnavailable');
        assert.equal(h.persisted.length, 0, 'nothing persisted');
        assert.deepEqual(h.controller.state().config, base().config, 'running config unchanged');
      } finally {
        await h.coordinator.close();
        holder.close();
      }
    });
  });
}
