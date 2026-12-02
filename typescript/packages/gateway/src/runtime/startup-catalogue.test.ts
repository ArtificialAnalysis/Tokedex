import assert from 'node:assert/strict';
import { test } from 'vitest';
import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import { createCredentialCustody } from '../control-plane/credential-custody.js';
import { createInMemoryAuditJournal } from '@tokedex/ports';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createAdminConfiguration } from '../compiled/admin-configuration.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { compactInstalledAuthority } from '../compiled/admin-authoring.fixtures.js';
import type { StateStore } from '../config/store.js';
import { nextStoreState, type StoreState } from '../config/store-state.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import type { Backends } from './backends.js';
import { startStandaloneServer } from './standalone.js';
import { workspacesComposition } from '../access/access.fixtures.js';
import { sealArtifact } from '@tokedex/provider-configuration';
import { operatorDeclarationRevision, startOperatorQualification } from '../compiled/operator/qualification-state.js';

const env = testEnv({ TOKEDEX_OBSERVABILITY: '0' });

/** An inference key minted through the control plane of a running server. */
async function inferenceKey(port: number): Promise<string> {
  const minted = await fetch(`http://127.0.0.1:${port}/control/v1/inference-keys`, {
    method: 'POST',
    headers: { authorization: 'Bearer synthetic-startup-master', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'startup-catalogue', allowedModels: null }),
  });
  assert.equal(minted.status, 201, await minted.clone().text());
  return ((await minted.json()) as { token: string }).token;
}
const installed = compactInstalledAuthority([
  'openai-fixture-openai-responses-namespace-responses', 'openai-fixture-openai-chat-none-tools-chat', 'openai-fixture-openai-responses-native-chat',
]);

for (const testing of [false, true]) test(`startup retains admitted saved authority when the new catalogue leaves a reviewed ModelGroup referencing a missing Group, interrupted=${testing}`, async () => {
  const groupId = 'openai-fixture-openai-responses-native-responses';
  const installed = compactInstalledAuthority([groupId], ['aa-quality']);
  const declaration = { publicModelId: 'interrupted-candidate', baseUrl: 'https://synthetic.invalid', upstreamModelId: 'invented', protocol: 'openai.chat-completions' as const, listed: true, price: { free: true as const } };
  const claim = startOperatorQualification(declaration, { revision: operatorDeclarationRevision(declaration), credentialBinding: 'none', runId: '00000000-0000-0000-0000-000000000001', capNanoUsd: 1_000_000 });
  const customized = createAdminConfiguration(installed.authoring, { sourceEdits: {}, addresses: { 'openai.responses': { 'team-target': { target: { sourceGroupId: groupId }, replaces: null } } } }, testing ? [claim] : []);
  let state: StoreState = { ...baseline(), catalogueAuthoring: installed.authoring, adminConfiguration: customized.adminConfiguration, compiledAuthoring: customized.compiledAuthoring };
  const savedIntent = state.adminConfiguration!.aliases;
  const savedPublication = state.adminConfiguration!.publication;
  const savedAuthoring = state.compiledAuthoring;
  let writes = 0;
  const { revision: _revision, contentDigest: _digest, ...tenant } = installed.authoring.tenantConfiguration as Record<string, unknown>;
  const groups = tenant['deploymentGroups'] as Array<Record<string, unknown>>;
  const authoring = { ...installed.authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', {
    ...tenant, deploymentGroups: groups.filter((group) => group['groupId'] !== groupId),
  } as unknown as Parameters<typeof sealArtifact>[1]) };
  const warnings: string[] = [];
  const store: StateStore = { location: '/synthetic/startup/missing-source.json',
    async read() { return state; }, async revision() { return 'unchanged'; }, async createIfAbsent() { return false; },
    async write(candidate, options) { options?.guard?.(state); state = candidate; writes++; },
  };
  const server = await startStandaloneServer({ store, baseEnv: { ...env, OPENAI_API_KEY: 'obvious-placeholder' }, userManagement: workspacesComposition(), compiled: { ...installed, authoring },
    custody: testCredentialCustody(), manualPolls: true, backends: { ...backend(), contract: { ...backend().contract, configShared: false } }, dataPlane: { warn: (warning) => warnings.push(warning) },
  });
  try {
    assert.ok(warnings.some((warning) => warning.includes(groupId) && warning.includes('catalogue preview')));
    assert.equal(writes, testing ? 1 : 0);
    assert.deepEqual(state.adminConfiguration!.aliases, savedIntent);
    assert.deepEqual(state.compiledAuthoring, savedAuthoring, 'evidence recovery cannot install the rejected catalogue');
    assert.deepEqual(state.catalogueAuthoring, installed.authoring, 'the saved baseline is retained too');
    const { bindingDigest: _binding, ...publication } = state.adminConfiguration!.publication;
    const { bindingDigest: _oldBinding, ...oldPublication } = savedPublication;
    assert.deepEqual(publication, oldPublication, 'saved admitted baseline and generated authority are unchanged');
    if (testing) assert.equal((state.adminConfiguration!.customModels![0] as typeof claim).qualification?.failure, 'interrupted');
    const token = await inferenceKey(server.port);
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/models`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    const inventory = await response.json() as { data: { id: string }[] };
    assert.ok(inventory.data.some((entry) => entry.id === 'team-target'), 'the retained reviewed address is still discoverable');
    assert.ok(inventory.data.every((entry) => entry.id !== declaration.publicModelId));
  }
  finally { await server.close(); }
});
let baselineState: StoreState | undefined;
function baseline(): StoreState {
  if (baselineState === undefined) {
    const disabled = createAdminConfiguration(installed.authoring, { sourceEdits: { 'openai-fixture-openai-responses-namespace-responses': { enabled: false } }, addresses: {} });
    baselineState = initializeAdminState({ config: {
      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-startup-master', env) },
    } }, { authoring: disabled.compiledAuthoring, admit: installed.admit });
  }
  // Only the initial admitted publication is shared; replicas, credentials,
  // stores, journals and every mutable state remain fresh in each scenario.
  return structuredClone(baselineState);
}
/** User management's boot notice (an unset public URL) is not this file's subject. */
function withoutAccessNotices(warnings: readonly string[]): string[] {
  return warnings.filter((warning) => !/TOKEDEX_PUBLIC_URL is unset/.test(warning));
}
function backend(journal = createInMemoryAuditJournal()): Backends {
  return { contract: { configShared: true, configPollIntervalMs: 2_000, continuationTtlMs: 60_000 }, auditJournal: journal, journalDir: '/synthetic/startup/events' } as unknown as Backends;
}

async function exerciseStartupRace(advanceDuringRecovery: boolean): Promise<void> {
  let durable = baseline();
  const wrapper = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-startup-race' });
  const custodies = [0, 1].map(() => createCredentialCustody({}, { keyWrapper: () => wrapper }));
  const staged = await custodies[0]!.seal(durable, 'OPENAI_API_KEY', 'synthetic-concurrent-value');
  let arrivals = 0;
  let committed = 0;
  let release!: () => void;
  const both = new Promise<void>((resolve) => { release = resolve; });
  const store: StateStore = {
    location: '/synthetic/startup/config.json',
    async read() { return durable; },
    async revision() { return String(durable.storeGeneration ?? 0); },
    async createIfAbsent() { return false; },
    async write(candidate, options) {
      arrivals++;
      if (arrivals === 1) await both;
      else release();
      options?.guard?.(durable);
      durable = candidate;
      committed++;
      // A distinct credential/setting transaction wins before the other replica's CAS.
      durable = nextStoreState(durable, { ...durable,
        sealedKeys: { OPENAI_API_KEY: staged.stored }, credentialVersions: { OPENAI_API_KEY: staged.credentialVersion },
        config: { ...candidate.config, upstreamErrorMessages: false },
      });
    },
  };
  const primes: StoreState[][] = [[], []];
  let recoveryAdvanced = false;
  let recoveryReplica = -1;
  const launch = (index: number) => startStandaloneServer({ store: { ...store, async write(next, options) {
    try { await store.write(next, options); } catch (error) { recoveryReplica = index; throw error; }
  } }, baseEnv: env, userManagement: workspacesComposition(), compiled: installed,
    custody: { ...custodies[index]!, async prime(state) {
      primes[index]!.push(state);
      if (index === recoveryReplica && primes[index]!.length === 2 && state === durable) {
        recoveryReplica = index;
        if (advanceDuringRecovery && !recoveryAdvanced) {
          recoveryAdvanced = true;
          durable = nextStoreState(durable, { ...durable, config: { ...durable.config, upstreamErrorMessages: true } });
        }
      }
      await custodies[index]!.prime(state);
    } }, ...(advanceDuringRecovery ? { backends: { ...backend(), contract: { ...backend().contract, configPollIntervalMs: 5 } } } : { backends: backend(), manualPolls: true }),
  });
  const servers = await Promise.all([launch(0), launch(1)]);
  try {
    assert.equal(arrivals, 2);
    assert.equal(committed, 1);
    const loser = recoveryReplica;
    assert.notEqual(loser, -1, 'loser primes the exact complete durable winner');
    assert.equal(durable.config.upstreamErrorMessages, advanceDuringRecovery);
    if (advanceDuringRecovery) {
      const deadline = Date.now() + 2_000;
      while (!primes[loser]!.includes(durable) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(primes[loser]!.includes(durable), 'first poll catches publication made during recovery prime');
    }
    assert.equal(custodies[loser]!.resolveBinding(durable, 'OPENAI_API_KEY'), 'synthetic-concurrent-value');
    const token = await inferenceKey(servers[loser]!.port);
    const response = await fetch(`http://127.0.0.1:${servers[loser]!.port}/v1/models`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    const inventory = await response.json() as { data: Array<{ id: string }> };
    assert.ok(inventory.data.length > 0, 'winner credential is ready for discovery');
  } finally { await Promise.all(servers.map((server) => server.close())); staged.discard(); }
}

test('two startup replicas recover the full concurrent credential and setting winner without rewriting it', () => exerciseStartupRace(false));

test('a corrupt concurrent winner fails before credential prime', async () => {
  let durable = baseline();
  const custody = testCredentialCustody();
  let primes = 0;
  let writes = 0;
  const store: StateStore = { location: '/synthetic/startup/corrupt.json', async read() { return durable; },
    async revision() { return String(durable.storeGeneration ?? 0); }, async createIfAbsent() { return false; },
    async write(next, options) {
      writes++;
      const { adminConfiguration: _discarded, ...invalid } = next;
      durable = nextStoreState(durable, invalid);
      options?.guard?.(durable);
    },
  };
  await assert.rejects(startStandaloneServer({ store, baseEnv: env, userManagement: workspacesComposition(), compiled: installed,
    manualPolls: true, backends: backend(), custody: { ...custody,
      async prime(state) { primes++; await custody.prime(state); },
    },
  }), /no admin configuration or compiled authoring/);
  assert.equal(primes, 1, 'invalid winner never reaches credential opening');
  assert.equal(writes, 1, 'recovery never retries a write');
});

for (const failure of ['once', 'repeated', 'audit', 'write'] as const) {
  test(`startup handles ${failure} publication failure with complete durable credentials and settings`, async () => {
    let durable = baseline();
    const custody = testCredentialCustody();
    const staged = await custody.seal(durable, 'OPENAI_API_KEY', 'synthetic-retry-value');
    const warnings: string[] = [];
    const primes: StoreState[] = [];
    let writes = 0;
    let appends = 0;
    const advance = () => {
      durable = nextStoreState(durable, { ...durable,
        sealedKeys: { OPENAI_API_KEY: staged.stored }, credentialVersions: { OPENAI_API_KEY: staged.credentialVersion },
        config: { ...durable.config, upstreamErrorMessages: true },
      });
    };
    const store: StateStore = { location: '/synthetic/startup/retry.json', async read() { return durable; },
      async revision() { return String(durable.storeGeneration ?? 0); }, async createIfAbsent() { return false; },
      async write(next, options) {
        writes++;
        if (failure === 'audit') assert.fail('pre-persist refusal must not write');
        if (failure === 'once' && writes === 1 || failure === 'repeated') advance();
        options?.guard?.(durable);
        durable = next;
        if (failure === 'write') throw new Error('synthetic uncertain commit');
      },
    };
    const journal = createInMemoryAuditJournal();
    const starting = startStandaloneServer({ store, baseEnv: env, userManagement: workspacesComposition(), compiled: installed,
      custody: { ...custody, async prime(state) { primes.push(state); await custody.prime(state); } },
      manualPolls: true, backends: backend(failure === 'audit' ? { ...journal, async append() {
        appends++; advance(); throw new Error('synthetic journal refusal');
      } } : journal), dataPlane: { warn: (warning) => warnings.push(warning) },
    });
    if (failure === 'write') {
      await assert.rejects(starting, /synthetic uncertain commit/);
      assert.equal(primes.length, 1);
      assert.equal(writes, 1);
      staged.discard();
      return;
    }
    const server = await starting;
    try {
      assert.equal(writes, failure === 'audit' ? 0 : 2);
      assert.equal(primes.length, failure === 'repeated' ? 3 : 2);
      assert.equal(custody.resolveBinding(durable, 'OPENAI_API_KEY'), 'synthetic-retry-value');
      assert.equal(durable.config.upstreamErrorMessages, true, 'the concurrent setting survives publication');
      // The refusing journal refuses minting a key too, so only the others serve discovery here.
      if (failure !== 'audit') {
        const token = await inferenceKey(server.port);
        const response = await fetch(`http://127.0.0.1:${server.port}/v1/models`, { headers: { authorization: `Bearer ${token}` } });
        assert.equal(response.status, 200);
        const inventory = await response.json() as { data: Array<{ id: string }> };
        assert.ok(inventory.data.length > 0);
      }
      if (failure === 'once') {
        assert.deepEqual(withoutAccessNotices(warnings), []);
        assert.notEqual(durable.adminConfiguration!.publication.inputsDigest, baseline().adminConfiguration!.publication.inputsDigest);
      } else {
        assert.equal(primes.at(-1), durable);
        assert.ok(warnings.some((warning) => warning.includes('Publication retries on the next boot.')));
        assert.ok(warnings.some((warning) => warning.includes(failure === 'audit' ? 'refused before persistence' : 'both compare-and-swap')));
        if (failure === 'audit') assert.equal(appends, 1);
      }
    } finally { await server.close(); staged.discard(); }
  });
}
