import { createAdmittedAdminConfiguration, initializeAdminState } from '../compiled/admin-lifecycle.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTestFileStore } from '../config/file-store.fixtures.js';
import type { StateStore } from '../config/store.js';
import { verifyMasterKey } from '../auth/master-key.js';
import { buildCompiledStateFromAnswers, type PromptIo } from '../control-plane/wizard.js';
import { runMasterKeyRotate } from '../control-plane/master-key-rotate.js';
import { commitOfflineMutation } from '../control-plane/offline-audit.js';
import { AuditUnavailableError, createControlCoordinatorFromEnv } from '../control-plane/mutation-coordinator.js';
import { setObservabilityEnabled, setSealedKey } from '../control-plane/operations.js';
import { GatewayError } from '@tokedex/engine';
import { createCredentialCustody } from '../control-plane/credential-custody.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { nextStoreState, type StoreState } from '../config/store-state.js';
import { startStandaloneServer, DEFAULT_BIND_HOST } from './standalone.js';
import { workspacesComposition } from '../access/access.fixtures.js';
import { ROOT_ENV, testEnv } from '../test-env.fixtures.js';
import { testCatalogueInstalledAuthority } from '../compiled/installed-authority.fixtures.js';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { createAdminCustomModelManager } from '../compiled/admin-custom-models.js';
import { narrowOperatorDeclaration } from '../compiled/operator/declarations.js';
import { operatorDeclarationRevision } from '../compiled/operator/qualification-state.js';
import { qualifiedOperatorFixtureState } from '../compiled/operator/qualification.fixtures.js';
import { DEFAULT_WORKSPACE_ID } from '../auth/access-types.js';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';

// ONE env for the stores this suite builds. It carries the pinned
// verifier root, and `kekEnv()` below carries the same one — so a store's
// master-key verifier and the `baseEnv` the server boots under always resolve one
// root. Without it a seeded verifier is uncheckable by the gateway that loads it.
// Not defaultTestAuthority(): this file also reads testCatalogue() directly, so its authority must be that catalogue's.
const installed = testCatalogueInstalledAuthority();
const ENV = testEnv();

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aa-gw-standalone-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

// THE THIRD HERMETICITY GUARD, and the reason it is per-baseEnv
// rather than in `test-setup.fixtures.ts`: `startStandaloneServer` resolves BYOK
// key custody from the `baseEnv` it is HANDED, not from `process.env`. These
// tests hand it a deliberately narrow env, so without `TOKEDEX_KEK_DIR` the
// KEK directory falls back to `<homedir()>/.tokedex/auth` and the suite mints
// a real key file in the operator's home — measured, not theorised. Same rule as
// the sqlite path above: a test must never write to the real `~/.tokedex`.
function kekEnv(): Record<string, string> {
  // The verifier root rides along for the same reason: the env handed
  // to `startStandaloneServer` is the one BOTH planes resolve the auth root from,
  // so an env without it authenticates nothing the fixtures minted.
  return { ...ROOT_ENV, TOKEDEX_KEK_DIR: join(dir, 'kek') };
}

// A wizard-shaped store as it exists on disk after first run: provider
// credentials sealed, never plaintext.
async function sealed(state: StoreState, credentials: Readonly<Record<string, string>>): Promise<StoreState> {
  const custody = createCredentialCustody(kekEnv());
  let next = initializeAdminState(state, installed);
  for (const [name, value] of Object.entries(credentials)) {
    const staged = await custody.seal(next, name, value);
    next = setSealedKey(next, name, staged.stored, staged.credentialVersion);
  }
  return next;
}

const PROVIDER_CREDENTIALS = { OPENAI_API_KEY: 'sk-paste' };

describe('standalone runtime: security defaults', () => {
  it('binds 127.0.0.1 by default (a secret-managing control plane is not world-exposed)', () => {
    assert.equal(DEFAULT_BIND_HOST, '127.0.0.1');
  });
});

describe('standalone startup credential validation', () => {
  it('loads pool configuration once, emits one retained-seal notice and leaves the real envelope unchanged', async () => {
    const deployment = (installed.authority.input as CompiledProviderConfiguration).deployments.find((candidate) => candidate.credentialResolverRef.kind === 'environment')!;
    assert.ok(deployment);
    const slot = deployment.credentialResolverRef.reference;
    const initial = await sealed({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('pool-master', ENV) } } }, { [slot]: 'synthetic-retained-key' });
    const store = createTestFileStore(join(dir, 'pool-startup-state.json'), ENV, installed);
    await store.write(initial);
    const path = join(dir, 'pool-startup.json');
    await writeFile(path, JSON.stringify({ slots: [{ slot, entries: [{
      id: 'entry', label: 'Entry', enabled: true, availability: 'global', healthGeneration: 0, secret: { environment: 'FIXTURE_POOL_KEY' },
    }] }], workspaces: [{ id: DEFAULT_WORKSPACE_ID }] }));
    const warnings: string[] = [];
    const options = { store, compiled: installed, userManagement: workspacesComposition(),
      baseEnv: { ...ENV, ...kekEnv(), TOKEDEX_OBSERVABILITY: '0', TOKEDEX_PROVIDER_KEY_POOLS_FILE: path, FIXTURE_POOL_KEY: 'synthetic-pool-key' },
      dataPlane: { warn: (line: string) => warnings.push(line) },
    };
    await assert.rejects(startStandaloneServer({ ...options, baseEnv: { ...options.baseEnv, FIXTURE_POOL_KEY: '' } }), /FIXTURE_POOL_KEY is not set/u);
    assert.equal(warnings.length, 0);
    const server = await startStandaloneServer(options);
    try {
      const notices = warnings.filter((line) => line.includes('retained seal unused while configured'));
      assert.equal(notices.length, 1);
      assert.ok(notices[0]!.includes(slot));
      assert.ok(notices[0]!.includes(deployment.providerId));
      assert.doesNotMatch(notices[0]!, /synthetic-retained-key|synthetic-pool-key/u);
      assert.deepEqual((await store.read())!.sealedKeys, initial.sealedKeys);
      await writeFile(path, '{');
      assert.equal((await fetch(`http://127.0.0.1:${server.port}/healthz`)).status, 200);
    } finally { await server.close(); }
    await assert.rejects(startStandaloneServer(options), /cannot be read/u);
    assert.deepEqual((await store.read())!.sealedKeys, initial.sealedKeys);
  });

  it('rejects an invalid observability ingest token before opening durable state', async () => {
    const store: StateStore = {
      location: 'memory://invalid-ingest-token',
      read: async () => { throw new Error('durable state must not be opened'); },
      write: async () => undefined,
      createIfAbsent: async () => false,
      revision: async () => 'unused',
    };
    await assert.rejects(
      () => startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(),
        store,
        baseEnv: { ...ENV, TOKEDEX_OBSERVABILITY_INGEST_TOKEN: 'has space' },
        custody: testCredentialCustody(),
      }),
      /TOKEDEX_OBSERVABILITY_INGEST_TOKEN must be 1\.\.512 visible ASCII characters, excluding comma/,
    );
  });
});

describe('standalone custom model qualification recovery', () => {
  it('durably interrupts an abandoned suite without probing, changing qualified peers, or erasing malformed entries', async () => {
    const path = join(dir, 'custom-recovery.json');
    const env = { ...kekEnv(), TOKEDEX_OBSERVABILITY: '0' };
    const editor = createAdminCustomModelManager(installed, { policy: { allowPrivateNetworkOrigins: false }, reservedCredentialNames: new Set() });
    let state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('recovery-master', ENV) } } }, installed);
    const peer = { publicModelId: 'qualified-peer', upstreamModelId: 'invented-peer', baseUrl: 'https://custom.example.net', protocol: 'openai.responses', price: { free: true } };
    state = qualifiedOperatorFixtureState(editor.add(state, peer), installed, env);
    state = editor.add(state, { ...peer, publicModelId: 'interrupted-candidate', price: { input: '2', output: '9' } });
    const candidate = narrowOperatorDeclaration(state.adminConfiguration!.customModels![1]);
    assert.ok(typeof candidate !== 'string');
    state = editor.startQualification(state, 'interrupted-candidate', { revision: operatorDeclarationRevision(candidate), credentialBinding: 'none',
      runId: '00000000-0000-4000-8000-000000000001', capNanoUsd: 2_000_000 });
    const peerEvidence = state.adminConfiguration!.customModels![0];
    const malformed = { secret: 'synthetic-recovery-redaction-sentinel' };
    const generated = createAdmittedAdminConfiguration(installed, state.adminConfiguration!.aliases, [...state.adminConfiguration!.customModels!, malformed]);
    state = { ...state, adminConfiguration: generated.adminConfiguration, compiledAuthoring: generated.compiledAuthoring };
    const stored = createTestFileStore(path, ENV, installed);
    await stored.write(state);
    let writes = 0;
    let upstreamCalls = 0;
    const store: StateStore = { ...stored, write: async (next, options) => { writes++; await stored.write(next, options); } };
    const options = { store, baseEnv: env, custody: testCredentialCustody(), compiled: { ...installed,
      fetchImpl: async () => { upstreamCalls++; throw new Error('recovery must never dispatch'); } } };
    const server = await startStandaloneServer({ ...options, userManagement: workspacesComposition() });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/control/compiled/custom-models`, { headers: { authorization: 'Bearer recovery-master' } });
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.doesNotMatch(text, /synthetic-recovery-redaction-sentinel|credentialBinding/);
      const body = JSON.parse(text) as { customModels: Array<{ qualification?: { status: string; failure?: string } }> };
      assert.equal(body.customModels[0]!.qualification?.status, 'enabled');
      assert.equal(body.customModels[1]!.qualification?.status, 'failed');
      assert.equal(body.customModels[1]!.qualification?.failure, 'interrupted');
      const recovered = (await stored.read())!;
      assert.deepEqual(recovered.adminConfiguration!.customModels![0], peerEvidence);
      assert.deepEqual(recovered.adminConfiguration!.customModels![2], malformed);
      assert.equal(writes, 1, 'recovery publishes one audited prepare/persist/activate update');
      assert.equal(upstreamCalls, 0);
    } finally { await server.close(); }
    const restarted = await startStandaloneServer({ ...options, userManagement: workspacesComposition() });
    try {
      assert.equal(writes, 1, 'an already interrupted suite is not rewritten or resumed on the next restart');
      assert.equal(upstreamCalls, 0);
    } finally { await restarted.close(); }
  });
});

describe('standalone startup migration', () => {
  it('leaves obsolete configuration and authentication unchanged when startup is refused', async () => {
    const plaintextMaster = { port: 0, masterKey: 'synthetic-old-master' };
    const verifiedMaster = { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-old-master', ENV) };
    const plaintextKeys = [{ key: 'synthetic-old-virtual', allowedModels: ['aa/fast'] }];
    for (const runtimeMode of ['compiled', 'legacy', undefined]) {
      for (const [name, server, virtualKeys] of [
        ['plaintext-master', plaintextMaster, []],
        ['plaintext-virtual', verifiedMaster, plaintextKeys],
        ['plaintext-both', plaintextMaster, plaintextKeys],
        ['verifier-only', verifiedMaster, []],
      ] as const) {
        const path = join(dir, `obsolete-${runtimeMode ?? 'unmarked'}-${name}.json`);
        const original = JSON.stringify({
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
          config: { server, virtualKeys, model_list: [{ model_name: 'obsolete-address', litellm_params: { model: 'openai/obsolete-model' } }] },
          keys: { OPENAI_API_KEY: 'synthetic-retained-provider-key' },
        }, null, 2);
        await writeFile(path, original);
        const store = createTestFileStore(path, ENV, testCatalogueInstalledAuthority());
        await assert.rejects(
          () => startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(), store, baseEnv: ENV, custody: testCredentialCustody() }),
          /operator configuration must use gateway-operator-config\.v1/,
        );
        assert.equal(await readFile(path, 'utf8'), original, `${runtimeMode ?? 'unmarked'}/${name}: refused startup must not rewrite configuration or revoke authentication`);
      }
    }
  });
});

describe('no-config onboarding, end-to-end (the headline exit criterion)', () => {
  it('wizard answers → store write → boot standalone from the persisted state → GET /v1/models 200', async () => {
    const path = join(dir, 'config.json');
    const store = createTestFileStore(path, ENV, testCatalogueInstalledAuthority());
    assert.equal(await store.read(), undefined, 'starts with no config');

    // Wizard core: answers → StoreState (no interactive I/O here).
    const state = buildCompiledStateFromAnswers({
      port: 0,
      masterKey: 'mk-e2e',
    }, ENV);
    await store.write(await sealed(state, PROVIDER_CREDENTIALS));

    // Boot the standalone server purely from the persisted store. Observability
    // is ON by default now, so pin its sqlite path into the temp dir — a test
    // must never write to the real `~/.tokedex`.
    const server = await startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(),
      store,
      baseEnv: { ...kekEnv(), TOKEDEX_OBSERVABILITY_STORE_PATH: join(dir, 'e2e-obs.sqlite') },
    });
    try {
      assert.equal(server.host, DEFAULT_BIND_HOST, 'bound to localhost by default');
      // The master key manages the gateway but does not reach `/v1`: the
      // operator mints an inference key with it, and calls with that.
      const url = `http://127.0.0.1:${server.port}`;
      assert.equal((await fetch(`${url}/v1/models`, { headers: { Authorization: 'Bearer mk-e2e' } })).status, 401);
      const minted = await fetch(`${url}/control/v1/inference-keys`, {
        method: 'POST',
        headers: { Authorization: 'Bearer mk-e2e', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'onboarding', allowedModels: null }),
      });
      assert.equal(minted.status, 201);
      const { token } = (await minted.json()) as { token: string };
      const res = await fetch(`${url}/v1/models`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.data.some((row: { id: string }) => row.id === 'fixture/fixture-openai-chat-none-tools'), 'the onboarded OpenAI credential enables its compiled models');
      const { deployments, deploymentGroups } = testCatalogue().compiled;
      const unconfigured = new Set(deployments.filter((deployment) => deployment.providerId !== 'openai').map((deployment) => deployment.deploymentId));
      const unconfiguredModels = new Set(deploymentGroups
        .filter((group) => group.deploymentIds.every((id) => unconfigured.has(id))).map((group) => group.publicModelId));
      assert.ok(unconfiguredModels.size > 0);
      assert.ok(body.data.every((row: { id: string }) => !unconfiguredModels.has(row.id)), 'unconfigured provider models remain unavailable');
    } finally {
      await server.close();
    }
  });



  it('serves a disabled status (not a 404 plane) when the store is opted OUT', async () => {
    const path = join(dir, 'noobs.json');
    const store = createTestFileStore(path, ENV, testCatalogueInstalledAuthority());
    await store.write(
      await sealed(
        buildCompiledStateFromAnswers({
          port: 0,
          masterKey: 'mk-noobs',
        }, ENV), PROVIDER_CREDENTIALS
      )
    );
    // Observability is ON by default, so this state needs an explicit
    // opt-out to reach.
    const server = await startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(), store, baseEnv: { ...kekEnv(), TOKEDEX_OBSERVABILITY: '0' } });
    try {
      // The read plane is always mounted: /v1/status reports the contract's
      // `disabled` shape (master-gated) so the dashboard renders its disabled
      // state, while the data routes 404 with a clear message.
      const unauth = await fetch(`http://127.0.0.1:${server.port}/observability/v1/status`);
      assert.equal(unauth.status, 401);
      const res = await fetch(`http://127.0.0.1:${server.port}/observability/v1/status`, {
        headers: { Authorization: 'Bearer mk-noobs' },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { state?: string; enabled?: boolean };
      assert.equal(body.state, 'disabled');
      assert.equal(body.enabled, false);
      const traces = await fetch(`http://127.0.0.1:${server.port}/observability/v1/traces`, {
        headers: { Authorization: 'Bearer mk-noobs' },
      });
      assert.equal(traces.status, 404);
    } finally {
      await server.close();
    }
  });


  it('one-click enable end-to-end: PUT /control/observability persists the toggle → status shows restart-pending', async () => {
    const path = join(dir, 'oneclick.json');
    const store = createTestFileStore(path, ENV, testCatalogueInstalledAuthority());
    await store.write(
      await sealed(
        buildCompiledStateFromAnswers({
          port: 0,
          masterKey: 'mk-1click',
        }, ENV), PROVIDER_CREDENTIALS
      )
    );
    // Boot with the store OFF via the CONFIG toggle (not env — an env opt-out
    // would outrank the PUT below, since env beats config).
    const current = (await store.read())!;
    await store.write(nextStoreState(current, setObservabilityEnabled(current, false)));
    const server = await startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(),
      store,
      baseEnv: { ...kekEnv(), TOKEDEX_OBSERVABILITY_STORE_PATH: join(dir, 'oneclick-obs.sqlite') },
    });
    const auth = { Authorization: 'Bearer mk-1click' };
    try {
      // Initial state: disabled, config off → the dashboard shows the Enable button.
      let body = (await (await fetch(`http://127.0.0.1:${server.port}/observability/v1/status`, { headers: auth })).json()) as {
        state?: string; enabled?: boolean; configEnabled?: boolean;
      };
      assert.equal(body.state, 'disabled');
      assert.equal(body.configEnabled, false, 'off, not restart-pending');

      // Click "Enable observability" → the audited config mutation.
      const put = await fetch(`http://127.0.0.1:${server.port}/control/observability`, {
        method: 'PUT',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(put.status, 200);
      assert.deepEqual(await put.json(), { enabled: true });

      // Re-fetch status: the store is STILL off this process (activation is on the
      // next restart), but configEnabled is now true → the "restart pending" state.
      body = (await (await fetch(`http://127.0.0.1:${server.port}/observability/v1/status`, { headers: auth })).json()) as {
        state?: string; enabled?: boolean; configEnabled?: boolean;
      };
      assert.equal(body.state, 'disabled');
      assert.equal(body.enabled, false, 'not live until restart');
      assert.equal(body.configEnabled, true, 'enabled in config → restart pending');

      // The toggle is durable on disk (a restart would pick it up).
      const reread = await store.read();
      assert.equal(reread!.config.server.observability!.enabled, true, 'persisted through the audited seam');
    } finally {
      await server.close();
    }
  });

});

// `master-key rotate`, end to end against a REAL server. The unit tests
// prove the transform and the CLI tests prove the process; only this layer can
// prove the two claims an operator actually cares about — that the old key stops
// working and the new one starts — and the one claim the output has to make
// honestly: WHEN.
describe('master-key rotate: what a rotated store means to a running gateway', () => {
  const OLD_KEY = 'mk-rotate-old-0123456789abcdef-0123';
  const NEW_KEY = 'mk-rotate-new-0123456789abcdef-0123';

  const neverAsk: PromptIo = {
    ask: async (question: string) => assert.fail(`a non-interactive rotate prompted: ${question}`),
    askHidden: async (question: string) => assert.fail(`a non-interactive rotate prompted: ${question}`),
  };

  /** A sealed, wizard-shaped store on disk under `OLD_KEY`, plus its own journal. */
  async function seed(name: string): Promise<{ store: ReturnType<typeof createTestFileStore>; baseEnv: Record<string, string> }> {
    const store = createTestFileStore(join(dir, `${name}.json`), ENV, testCatalogueInstalledAuthority());
    await store.write(
      await sealed(
        buildCompiledStateFromAnswers({ port: 0, masterKey: OLD_KEY }, ENV), PROVIDER_CREDENTIALS
      )
    );
    return {
      store,
      baseEnv: {
        ...kekEnv(),
        // Per-case journal: these cases deliberately contend for the
        // single-writer lock, so they must not contend with each other's.
        TOKEDEX_CONTROL_JOURNAL_DIR: join(dir, `${name}-events`),
        TOKEDEX_OBSERVABILITY: '0',
      },
    };
  }

  /**
   * The offline rotate in exactly the ORDER `runMasterKeyRotateOrchestration` performs it:
   * existence read → coordinator open → WORKING read → reconcile → PREFLIGHT →
   * prompt → commit.
   *
   * The order is the point of the helper, in two places.
   *
   * THE PREFLIGHT PRECEDES THE PROMPT, because a rotate that refuses AFTER the
   * operator has generated a key, re-entered it and saved it to a password
   * manager leaves them holding a credential that authenticates nothing. All
   * three of its arms are mirrored, not just the writer check — the contract is
   * that nothing reaches the prompt which the commit would have refused.
   *
   * THE WORKING READ FOLLOWS THE COORDINATOR OPEN, because opening as a writer
   * acquires the store's single-writer ownership, and `commitOfflineMutation`
   * persists a WHOLE `StoreState`: a snapshot taken before ownership could be
   * overwritten by a concurrent writer and then written back over their commit,
   * invisibly, since a rotate's before and candidate revisions coincide. The
   * first read exists ONLY to answer "is there a store?" and its value is
   * deliberately discarded.
   *
   * The refusal copy itself is asserted against the SHIPPED binary in
   * `master-key-rotate-cli.test.ts` — `cli.ts` is a `#!` entry that runs
   * `main()` on import, so it cannot be imported here.
   */
  async function rotateOffline(
    store: ReturnType<typeof createTestFileStore>,
    baseEnv: Record<string, string>,
    io: PromptIo = neverAsk
  ): Promise<void> {
    assert.ok((await store.read()) !== undefined, 'seeded store must exist');
    const coordinator = createControlCoordinatorFromEnv(baseEnv, store.path);
    try {
      const state = await store.read();
      assert.ok(state !== undefined, 'seeded store must exist');
      await coordinator.reconcile(state);
      const status = coordinator.controlStatus();
      if (status.writer.conflict) {
        throw new GatewayError('ServiceUnavailable', 'a running gateway owns this store');
      }
      if (status.local === 'degraded') {
        throw new GatewayError('ServiceUnavailable', 'the audit journal for this store is degraded');
      }
      if (!status.mutationReady) {
        throw new GatewayError('ServiceUnavailable', 'the control plane is not ready to mutate');
      }
      const { nextState } = await runMasterKeyRotate(io, state, {
        env: { ...baseEnv, TOKEDEX_MASTER_KEY: NEW_KEY },
        interactive: false,
        generate: () => assert.fail('a supplied key must not be regenerated'),
        print: () => {},
      });
      await commitOfflineMutation({
        coordinator,
        store,
        nextState,
        source: 'control_cli',
        persistence: { kind: 'snapshot-replace', beforeState: state },
        audit: {
          action: 'master_key.rotate',
          resource: { type: 'master_key', id: 'server.masterKeyVerifier' },
          changedFields: ['masterKeyVerifier'],
        },
      });
    } finally {
      await coordinator.close();
    }
  }

  it('a gateway booted AFTER the rotate takes the new key and refuses the old one, on both planes', async () => {
    const { store, baseEnv } = await seed('rotate-boot');
    await rotateOffline(store, baseEnv);

    // Booted from the rotated store — the "effective from next boot" claim.
    const server = await startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(), store, baseEnv });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      const bearer = (key: string): RequestInit => ({ headers: { Authorization: `Bearer ${key}` } });

      // The observability API. The master key does not reach `/v1`, so these
      // are the two planes it opens.
      assert.equal((await fetch(`${url}/observability/v1/status`, bearer(OLD_KEY))).status, 401, 'the replaced key still authenticated');
      assert.equal((await fetch(`${url}/observability/v1/status`, bearer(NEW_KEY))).status, 200, 'the new key was refused');
      // Control plane — the one that matters for recovery: an operator who lost
      // the master key rotates to get their control plane back.
      assert.equal((await fetch(`${url}/control/status`, bearer(OLD_KEY))).status, 401);
      assert.equal((await fetch(`${url}/control/status`, bearer(NEW_KEY))).status, 200);
    } finally {
      await server.close();
    }
  });

  it('FAILS FAST while a gateway is running — before a key is generated, let alone shown', async () => {
    const { store, baseEnv } = await seed('rotate-conflict');
    const before = await readFile(store.path, 'utf8');

    // A REAL running server as the lock holder, not a bare coordinator: this is
    // the configuration an operator is actually in when they try to rotate.
    const server = await startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(), store, baseEnv });
    try {
      let asked = 0;
      // BOTH readers counted. The re-entry goes through `askHidden`, so a fake
      // that only guarded `ask` would let the very prompt this asserts about slip
      // past unnoticed.
      const refuse = async (question: string): Promise<string> => {
        asked += 1;
        return assert.fail(`the rotate prompted before it knew it could commit: ${question}`);
      };
      const countingIo: PromptIo = { ask: refuse, askHidden: refuse };

      await assert.rejects(() => rotateOffline(store, baseEnv, countingIo), /a running gateway owns this store/);

      // THE POINT OF THE PREFLIGHT. Refusing at commit time would also be safe —
      // nothing is written either way — but by then the operator has generated a
      // key, re-entered it and put it in their password manager, and now holds a
      // credential that authenticates nothing.
      assert.equal(asked, 0, 'the operator was prompted for a key that could never have been committed');
      assert.equal(await readFile(store.path, 'utf8'), before, 'a refused rotate rewrote the store');
      // And the running gateway is untouched by the attempt.
      const still = await fetch(`http://127.0.0.1:${server.port}/control/status`, { headers: { Authorization: `Bearer ${OLD_KEY}` } });
      assert.equal(still.status, 200, 'the failed rotate disturbed the running gateway');
    } finally {
      await server.close();
    }
  });

  // The preflight closes the common case, not the race: a gateway can boot
  // between the preflight and the commit. `commitOfflineMutation` still refuses
  // there — proven here with a bare coordinator as the holder, which is exactly
  // the "someone else took the lock while we were prompting" shape.
  it('still refuses at COMMIT time if a writer appears after the preflight (the backstop)', async () => {
    const { store, baseEnv } = await seed('rotate-backstop');
    const before = await readFile(store.path, 'utf8');
    const state = await store.read();
    assert.ok(state !== undefined);

    const { nextState } = await runMasterKeyRotate(neverAsk, state, {
      env: { ...baseEnv, TOKEDEX_MASTER_KEY: NEW_KEY },
      interactive: false,
      generate: () => assert.fail('unused'),
      print: () => {},
    });
    // The holder arrives only now — after the key exists, as in the race.
    const holder = createControlCoordinatorFromEnv(baseEnv, store.path);
    const cli = createControlCoordinatorFromEnv(baseEnv, store.path);
    try {
      await assert.rejects(
        () =>
          commitOfflineMutation({
            coordinator: cli, store, nextState, source: 'control_cli',
            audit: { action: 'master_key.rotate', resource: { type: 'master_key', id: 'server.masterKeyVerifier' }, changedFields: ['masterKeyVerifier'] },
            persistence: { kind: 'snapshot-replace', beforeState: state },
          }),
        (err: unknown) => err instanceof AuditUnavailableError && err.reasonCode === 'writer_conflict'
      );
      assert.equal(await readFile(store.path, 'utf8'), before, 'the backstop let a write through');
    } finally {
      await cli.close();
      await holder.close();
    }
  });

  // ROTATE-SPECIFIC POLICY, and the one place rotate deliberately diverges from
  // every other offline verb. Under `local-best-effort` the others proceed when
  // the journal is unavailable — that is what best-effort means. A rotate must
  // not, because proceeding is a LOCKOUT: the running gateway keeps its
  // boot-time key, and its next control-plane mutation persists its in-memory
  // state and silently reverts the rotation — leaving an operator who has just
  // recorded a new master key holding the only key that does not work.
  //
  // The preflight is what makes this policy expressible: it reads
  // `writer.conflict`, which is mode-independent, rather than waiting for the
  // append failure that best-effort is defined to swallow.
  it('is refused in local-best-effort TOO — where every other offline verb would proceed', async () => {
    const { store, baseEnv } = await seed('rotate-best-effort');
    const env = { ...baseEnv, TOKEDEX_CONTROL_JOURNAL_MODE: 'local-best-effort' };
    const before = await readFile(store.path, 'utf8');

    const server = await startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(), store, baseEnv: env });
    try {
      await assert.rejects(() => rotateOffline(store, env), /a running gateway owns this store/);
      assert.equal(await readFile(store.path, 'utf8'), before, 'a best-effort rotate wrote under a running gateway');
      // The running gateway still holds the only key anyone has.
      const still = await fetch(`http://127.0.0.1:${server.port}/control/status`, { headers: { Authorization: `Bearer ${OLD_KEY}` } });
      assert.equal(still.status, 200);
    } finally {
      await server.close();
    }
  });

  it('a store rotated underneath a running gateway does not reach it — why the output says "restart it"', async () => {
    const { store, baseEnv } = await seed('rotate-underneath');
    const server = await startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(), store, baseEnv });
    try {
      // Deliberately BYPASSES the coordinator: the CLI now refuses this
      // (preflight above), so the only way to reach the state is an external
      // write — a restored backup, a config-management tool, a second install
      // sharing a volume. The property being pinned is the runtime's, not the
      // CLI's: the verifier is captured at boot in the data-plane app, the
      // control-plane app and both observability read apps, nothing re-reads the
      // store per request, and an offline write never triggers `activate()`.
      const state = await store.read();
      assert.ok(state !== undefined);
      const { nextState } = await runMasterKeyRotate(neverAsk, state, {
        env: { ...baseEnv, TOKEDEX_MASTER_KEY: NEW_KEY },
        interactive: false,
        generate: () => assert.fail('unused'),
        print: () => {},
      });
      await store.write(nextStoreState(state, nextState));

      const persisted = await store.read();
      assert.equal(verifyMasterKey(NEW_KEY, persisted?.config.server.masterKeyVerifier, ENV), true, 'the new verifier is on disk');

      const url = `http://127.0.0.1:${server.port}`;
      const old = await fetch(`${url}/control/status`, { headers: { Authorization: `Bearer ${OLD_KEY}` } });
      assert.equal(old.status, 200, 'a running gateway is expected to keep its boot-time key');
      const fresh = await fetch(`${url}/control/status`, { headers: { Authorization: `Bearer ${NEW_KEY}` } });
      assert.equal(fresh.status, 401, 'a running gateway must not silently pick up an offline rotate');
    } finally {
      await server.close();
    }
  });
});
