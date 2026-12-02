import assert from 'node:assert/strict';
import { test } from 'vitest';
import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import { createInMemoryAccessStore, createInMemoryAuditJournal } from '@tokedex/ports';
import { workspacesComposition } from '../access/access.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import type { StateStore } from '../config/store.js';
import type { StoreState } from '../config/store-state.js';
import { createCredentialCustody } from '../control-plane/credential-custody.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import { openAiContractFixtures } from '../../../providers/openai/src/contract.fixtures.js';
import type { Backends } from './backends.js';
import { startStandaloneServer, type StandaloneServer } from './standalone.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

const ENV = testEnv({ TOKEDEX_OBSERVABILITY: '0' });
const MASTER = 'authority-reuse-master';
// The master key does not reach `/v1`; a config key in the shared store does, on either replica.
const installed = defaultTestAuthority();

// A writing replica and a polling replica over one shared store, each counting
// how often it recompiles and admits the compiled authority.
async function replicas(options: { fetchImpl?: typeof fetch; openAiKey?: string } = {}) {
  const { fetchImpl, openAiKey } = options;
  const wrapper = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-authority-reuse' });
  let durable = initializeAdminState({
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } },
    keys: {},
  } as unknown as StoreState, installed);
  if (openAiKey !== undefined) {
    const staged = await createCredentialCustody({}, { keyWrapper: () => wrapper }).seal(durable, 'OPENAI_API_KEY', openAiKey);
    durable = {
      ...durable,
      sealedKeys: { OPENAI_API_KEY: staged.stored },
      credentialVersions: { OPENAI_API_KEY: staged.credentialVersion },
    };
  }
  let revision = 0;
  let failWrites = false;
  const store: StateStore = {
    location: 'memory://authority-reuse',
    async read() { return durable; },
    async revision() { return String(revision); },
    async createIfAbsent() { return false; },
    async write(candidate, options) {
      options?.guard?.(durable);
      if (failWrites) throw new Error('synthetic persistence failure');
      durable = candidate;
      revision += 1;
    },
  };
  const backends = {
    contract: { configShared: true, configPollIntervalMs: 5, continuationTtlMs: 60_000 },
    auditJournal: createInMemoryAuditJournal(),
    journalDir: '/synthetic/authority-reuse/events',
  } as unknown as Backends;
  const resolves = { writer: 0, poller: 0 };
  const admissions = { writer: 0, poller: 0 };
  const access = createInMemoryAccessStore();
  const primes = { writer: 0, poller: 0 };
  const start = (role: keyof typeof resolves) => startStandaloneServer({
    store,
    baseEnv: ENV,
    userManagement: workspacesComposition(access),

    compiled: {
      ...installed,
      resolve: (state) => {
        resolves[role] += 1;
        return installed.resolve(state);
      },
      admit: (input) => {
        admissions[role] += 1;
        return installed.admit(input);
      },
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    },
    custody: (() => {
      const custody = createCredentialCustody({}, { keyWrapper: () => wrapper });
      return { ...custody, prime: async (state: StoreState) => {
        primes[role] += 1;
        await custody.prime(state);
      } };
    })(),
    backends,
  });
  const writer = await start('writer');
  const poller = await start('poller');
  return { writer, poller, resolves, admissions, primes, setWriteFailure: (fail: boolean) => { failWrites = fail; },
    close: () => Promise.all([writer.close(), poller.close()]) };
}

function call(server: StandaloneServer, method: string, path: string, body?: unknown, token = MASTER): Promise<Response> {
  return fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('the first standalone Models read reuses the installed initial compilation for reviewed hints', async () => {
  const initial = installed.initialAdminConfiguration;
  let compilationReads = 0;
  const state = initializeAdminState({
    config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } }, 
  }, installed);
  const store: StateStore = {
    location: 'memory://models-initial-compilation',
    read: async () => state,
    revision: async () => '0',
    createIfAbsent: async () => false,
    write: async () => undefined,
  };
  const server = await startStandaloneServer({
    store,
    baseEnv: ENV,
    userManagement: workspacesComposition(),
    custody: testCredentialCustody(),
    backends: {
      contract: { configShared: false, continuationTtlMs: 60_000 },
      auditJournal: createInMemoryAuditJournal(),
      journalDir: '/synthetic/models-initial-compilation/events',
    } as unknown as Backends,
    compiled: {
      ...installed,
      authoring: structuredClone(installed.authoring),
      initialAdminConfiguration: {
        ...initial,
        get compiled() { compilationReads++; return initial.compiled; },
      },
    },
  });
  try {
    assert.equal(compilationReads, 0);
    const response = await call(server, 'GET', '/control/compiled/addresses');
    assert.equal(response.status, 200);
    const view = await response.json() as { sources: Array<{ groupId: string; totalNativeAttemptCeiling?: number }> };
    assert.equal(compilationReads, 1, 'the HTTP view consumes the compilation supplied at startup');
    assert.deepEqual(new Map(view.sources.map((source) => [source.groupId, source.totalNativeAttemptCeiling])),
      new Map(initial.compiled.deploymentGroups.map((group) => [group.groupId, group.totalNativeAttemptCeiling])));
  } finally {
    await server.close();
  }
});


test('source toggles reuse current admission and a failed persistence never activates the candidate', async () => {
  const { writer, admissions, setWriteFailure, close } = await replicas();
  try {
    const tenant = installed.authoring.tenantConfiguration as { deploymentGroups: Array<{ groupId: string }> };
    const groupId = tenant.deploymentGroups[0]!.groupId;
    for (const listed of [false, true]) {
      const before = admissions.writer;
      const response = await call(writer, 'PATCH', `/control/compiled/source-edits/${groupId}`, { listed });
      assert.equal(response.status, 200, await response.text());
      assert.equal(admissions.writer, before + 1, 'only the newly derived candidate needs manager admission');
    }
    const before = await (await call(writer, 'GET', '/control/compiled/addresses')).json();
    setWriteFailure(true);
    assert.equal((await call(writer, 'PATCH', `/control/compiled/source-edits/${groupId}`, { listed: false })).status, 500);
    assert.deepEqual(await (await call(writer, 'GET', '/control/compiled/addresses')).json(), before);
    setWriteFailure(false);
    assert.equal((await call(writer, 'PATCH', `/control/compiled/source-edits/${groupId}`, { listed: false })).status, 200);
  } finally {
    await close();
  }
});

test('after a credential-only change, the next request on either replica sends the new credential', async () => {
  const sent: Array<string | null> = [];
  const provider: typeof fetch = async (input, init) => {
    assert.equal(String(input instanceof Request ? input.url : input), 'https://api.openai.com/v1/chat/completions');
    sent.push(new Headers(init?.headers).get('authorization'));
    return Response.json(openAiContractFixtures.base.basicNativeResponse);
  };
  const { writer, poller, resolves, close } = await replicas({ fetchImpl: provider, openAiKey: 'first-key' });
  try {
    const minted = await call(writer, 'POST', '/control/v1/inference-keys', { name: 'authority-reuse', allowedModels: null });
    assert.equal(minted.status, 201, await minted.clone().text());
    const { token } = (await minted.json()) as { token: string };
    await until(async () => (await call(poller, 'GET', '/v1/models', undefined, token)).status === 200, 'the polling replica to accept the minted key');
    const put = async (name: string, value: string) => {
      assert.ok((await call(writer, 'PUT', `/control/keys/${name}`, { value })).ok);
    };
    const upstreamCredential = async (server: StandaloneServer) => {
      const response = await call(server, 'POST', '/v1/chat/completions', {
        model: 'fixture/fixture-openai-responses-native',
        messages: [{ role: 'user', content: 'Hi' }],
      }, token);
      assert.equal(response.status, 200, await response.text());
      return sent.at(-1);
    };

    assert.equal(await upstreamCredential(writer), 'Bearer first-key');
    assert.equal(await upstreamCredential(poller), 'Bearer first-key');
    const before = { ...resolves };
    await put('OPENAI_API_KEY', 'second-key');
    assert.equal(await upstreamCredential(writer), 'Bearer second-key');
    // Written after the key, so once the polling replica lists it, it holds
    // the new key too.
    await put('REUSE_MARKER', 'marker');
    await until(
      async () => JSON.stringify(await (await call(poller, 'GET', '/control/keys')).json()).includes('REUSE_MARKER'),
      'the polling replica to adopt the change',
    );
    assert.equal(await upstreamCredential(poller), 'Bearer second-key');
    assert.deepEqual(resolves, before, 'credential-only changes recompile nothing');
  } finally {
    await close();
  }
});
