import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { createControlPlaneApp } from './router.js';
import { CONTROLLER_HOSTS } from './controller-hosts.fixtures.js';
import { createMutationCoordinator } from './mutation-coordinator.js';
import { commitOfflineMutation } from './offline-audit.js';
import { setProviderCredential } from './cli-verbs.js';
import { testCredentialCustody } from './credential-custody.fixtures.js';
import type { StateStore } from '../config/store.js';
import type { StoreState } from '../config/store-state.js';
import { testEnv } from '../test-env.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { createAdminCustomModelManager } from '../compiled/admin-custom-models.js';

// PRIVACY SENTINEL GATE (roadmap §Test strategy → Contract and privacy). Place a
// DISTINCT secret in every leak-prone channel — HTTP body, HTTP path, master
// key, provider key, secret-shaped DELETE path, CLI value, env, a validation-error path,
// and a persistence-error path — drive real mutations, then assert NONE of the
// sentinels appear in the journal JSONL bytes, the API list/detail/status
// responses, the SSE frames, or the coordinator's stderr warnings.

const MASTER = 'MASTER-KEY-sentinel-Zx1';
// ONE env for the whole harness: the controller builds the data plane
// from it and the control plane resolves its verifier root under it, so both
// planes agree on one root by construction.
const BASE_ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });
const PROVIDER_KEY = 'PROVIDER-KEY-sentinel-Zx2'; // credential value via HTTP body
const PATH_SECRET = 'PATH-sentinel-Zx4'; // a secret-shaped value in a DELETE path
const CLI_VALUE = 'CLI-VALUE-sentinel-Zx5'; // credential value via offline CLI
const ENV_SECRET = 'ENV-sentinel-Zx6'; // a process.env secret
const VALIDATION_SECRET = 'VALIDATION-sentinel-Zx7'; // secret in a rejected body
const PERSIST_SECRET = 'PERSIST-sentinel-Zx8'; // secret in a persist-failing body
const PERSIST_CREDENTIAL = 'PERSIST-CREDENTIAL-sentinel-Zx9'; // credential in a persist-failing set

const SENTINELS = [MASTER, PROVIDER_KEY, PATH_SECRET, CLI_VALUE, ENV_SECRET, VALIDATION_SECRET, PERSIST_SECRET, PERSIST_CREDENTIAL];

const installed = defaultTestAuthority();

function base(): StoreState {
  return initializeAdminState({
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV)} },
  }, installed);
}

function fakeStore(dir: string): StateStore {
  let current: StoreState | undefined = base();
  return {
    location: join(dir, 'config.json'),
    read: async () => current,
    write: async (s) => void (current = s),
    createIfAbsent: async (s) => (current === undefined ? ((current = s), true) : false),
    revision: async () => (current === undefined ? undefined : JSON.stringify(current)),
  };
}

function authed(method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: { Authorization: `Bearer ${MASTER}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
}

function allJsonlBytes(dir: string): string {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join('\n');
}

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'aa-privacy-'));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

for (const host of CONTROLLER_HOSTS) {
  describe(`control-events privacy sentinels: no secret reaches the journal, API, SSE, or stderr (${host.name} controller)`, () => {
    it('holds across HTTP mutations, a validation error, a persistence error, and an offline CLI value', { tags: 'manual' }, async () => {
      process.env.AA_SENTINEL_ENV = ENV_SECRET;
      const dir = join(root, 'events');
      const controller = host.create(base(), { baseEnv: testEnv({ OPENAI_API_KEY: 'sk-test', AA_SENTINEL_ENV: ENV_SECRET }), installed });
      const stderr: string[] = [];
      const coordinator = createMutationCoordinator({ journalDir: dir, mode: 'local-required', warn: (m, e) => stderr.push(`${m} ${String(e)}`) });
      let failPersist = false;
      const app = createControlPlaneApp({
        controller,
        env: BASE_ENV,
        masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV),
        persist: () => {
          if (failPersist) throw new Error('simulated disk-full during persist');
        },
        coordinator,
        custody: testCredentialCustody(),
        customModels: createAdminCustomModelManager(installed, { policy: { allowPrivateNetworkOrigins: false }, reservedCredentialNames: new Set() }),
      });

      try {
        const beforeRead = controller.state();
        const models = await (await app.request('/compiled/custom-models', authed('GET'))).json() as { customModels: unknown[]; qualificationUnavailableReason: string };
        assert.deepEqual(models.customModels, []);
        assert.match(models.qualificationUnavailableReason, /cannot safely account.*single-writer.*Postgres.*administrator session/);
        assert.strictEqual(controller.state(), beforeRead, 'qualification availability is a read-only projection');
        // 1) credential.set — provider key value in the HTTP body.
        assert.equal((await app.request('/keys/OPENAI_API_KEY', authed('PUT', { value: PROVIDER_KEY }))).status, 200);

        // 2) A secret-shaped value in a DELETE path, so a handler that echoed
        //    its input would be caught.
        assert.ok((await app.request(`/keys/${encodeURIComponent(PATH_SECRET)}`, authed('DELETE'))).status >= 400);

        // 3) A live custom-model route refuses an inline credential before publication.
        const beforeValidation = controller.state();
        const invalid = await app.request('/compiled/custom-models', authed('POST', {
          publicModelId: 'invalid-custom-model', baseUrl: 'https://example.com/v1', upstreamModelId: 'custom-model', protocol: 'openai.chat-completions',
          credential: { value: VALIDATION_SECRET },
        }));
        assert.equal(invalid.status, 400);
        const validationResponse = await invalid.text();
        assert.equal(JSON.parse(validationResponse).error.code, 'invalid_custom_models');
        assert.strictEqual(controller.state(), beforeValidation, 'validation failure must not activate a publication');

        // 4) Persistence failures carry both a custom-model declaration and a sealed credential.
        failPersist = true;
        const persistFail = await app.request('/compiled/custom-models', authed('POST', {
          publicModelId: 'persist-custom-model', baseUrl: 'https://example.com', upstreamModelId: PERSIST_SECRET, protocol: 'openai.chat-completions', price: { free: true },
        }));
        assert.equal(persistFail.status, 500);
        const persistFailResponses = [await persistFail.text()];
        const credentialFail = await app.request('/keys/ANTHROPIC_API_KEY', authed('PUT', { value: PERSIST_CREDENTIAL }));
        assert.equal(credentialFail.status, 500);
        persistFailResponses.push(await credentialFail.text());
        failPersist = false;

        // 5) offline CLI value — `local providers keys set` through the SAME coordinator.
        const verb = await setProviderCredential(base(), 'OPENAI_API_KEY', CLI_VALUE, testCredentialCustody());
        await commitOfflineMutation({ coordinator, store: fakeStore(dir), nextState: verb.nextState!, source: 'control_cli', audit: verb.audit!, persistence: { kind: 'snapshot-replace', beforeState: base() } });

        // --- collect every serialized surface -----------------------------------
        const jsonl = allJsonlBytes(dir);
        const listRes = await app.request('/v1/events?limit=200', { headers: { Authorization: `Bearer ${MASTER}` } });
        const listText = await listRes.text();
        const statusText = await (await app.request('/v1/status', { headers: { Authorization: `Bearer ${MASTER}` } })).text();

        // SSE frames (backfill).
        const streamRes = await app.request('/v1/events/stream', { headers: { Authorization: `Bearer ${MASTER}` } });
        const reader = streamRes.body!.getReader();
        const dec = new TextDecoder();
        let sse = '';
        const deadline = Date.now() + 80;
        while (Date.now() < deadline) {
          const chunk = await Promise.race([reader.read(), new Promise<{ timeout: true }>((r) => setTimeout(() => r({ timeout: true }), deadline - Date.now()))]);
          if ('timeout' in chunk || chunk.done) break;
          sse += dec.decode(chunk.value, { stream: true });
        }
        await reader.cancel();

        // Sanity: the journal actually captured audit events (so absence isn't vacuous).
        assert.ok(jsonl.includes('control.change.requested'), 'journal recorded audit intents');
        assert.ok(sse.includes('id: '), 'SSE produced frames');

        const surfaces: Record<string, string> = { validationResponse, jsonl, listText, statusText, sse, stderr: stderr.join('\n'), persistFailResponses: persistFailResponses.join('\n') };
        for (const [name, text] of Object.entries(surfaces)) {
          for (const secret of SENTINELS) {
            assert.equal(text.includes(secret), false, `sentinel ${secret} leaked into ${name}`);
          }
        }
      } finally {
        await coordinator.close();
        delete process.env.AA_SENTINEL_ENV;
      }
    });
  });
}
