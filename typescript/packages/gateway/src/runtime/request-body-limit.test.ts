// Both self-host runtimes serve `/v1` with the body cap an operator set:
// `server.maxRequestBytes` in the store or the declarative file, overridden by
// `TOKEDEX_MAX_REQUEST_BYTES`, refused at startup when it is not a positive
// whole number of bytes.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import type { TestContext } from 'vitest';
import { createInMemoryAccessStore } from '@tokedex/ports';
import { mintInferenceKey, workspacesComposition } from '../access/access.fixtures.js';
import { workspaceEntity } from '../access/control-plane.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { COMPILED_CONFIG_SCHEMA_VERSION, narrowCompiledConfigFile } from '../compiled/config-file.js';
import { startCompiledConfigServer } from '../compiled/config-server.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import type { StateStore } from '../config/store.js';
import type { StoreState } from '../config/store-state.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import { startStandaloneServer } from './standalone.js';

const ENV = testEnv({ OPENAI_API_KEY: 'body-limit-openai-placeholder', TOKEDEX_OBSERVABILITY: '0' });
const MASTER = 'body-limit-master';
const WORKSPACE = 'ws_01J9ZX0000000000000000CAB7';
const MODEL = 'fixture/fixture-openai-responses-native';
const RAISED = String(16 * 1024 * 1024);
const chat = JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'ping' }] });
// The same request behind JSON whitespace that crosses the 12 MB default.
const padded = `${' '.repeat(12_000_000 + 1)}${chat}`;

interface Served {
  readonly port: number;
  readonly token: string;
  readonly upstreamCalls: () => number;
  close(): Promise<void>;
}

type Boot = (t: TestContext, server: Record<string, unknown>, env: Record<string, string>) => Promise<Served>;

function upstream() {
  let calls = 0;
  const fetchImpl: typeof fetch = async (_input, init) => {
    calls += 1;
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    return Response.json({
      id: 'chatcmpl-body-limit', object: 'chat.completion', created: 1, model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    });
  };
  return { fetchImpl, calls: () => calls };
}

const serverConfig = (extra: Record<string, unknown>) => ({ port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV), ...extra });

const bootStore: Boot = async (t, server, env) => {
  let durable: StoreState = { config: { server: serverConfig(server) as StoreState['config']['server'] } };
  // The control journal is kept beside the store's location.
  const dir = mkdtempSync(join(tmpdir(), 'aa-body-limit-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const store: StateStore = {
    location: join(dir, 'config.json'),
    async read() { return durable; },
    async revision() { return '0'; },
    async createIfAbsent() { return false; },
    async write(candidate) { durable = candidate; },
  };
  const access = createInMemoryAccessStore();
  await access.commit(randomUUID(), [{ op: 'put_entity', entity: workspaceEntity(WORKSPACE, 'Project'), expectedRevision: null }]);
  const installed = defaultTestAuthority();
  const provider = upstream();
  const started = await startStandaloneServer({
    store,
    baseEnv: { ...ENV, ...env },
    custody: testCredentialCustody(),
    userManagement: workspacesComposition(access),
    compiled: { authority: installed.authority, validate: () => installed.validate(), fetchImpl: provider.fetchImpl },
    dataPlane: { warn: () => undefined, logger: () => undefined },
  });
  try {
    // Store mode serves `/v1` to inference keys only.
    const { token } = await mintInferenceKey(started.userManagement.service, {
      type: 'inference', name: 'body-limit', owner: { kind: 'service', userId: null, workspaceId: WORKSPACE }, expiresAt: null, allowedModels: null,
    });
    return { port: started.port, token, upstreamCalls: provider.calls, close: () => started.close() };
  } catch (error) {
    await started.close();
    throw error;
  }
};

const bootFile: Boot = async (_t, server, env) => {
  const file = narrowCompiledConfigFile({ schemaVersion: COMPILED_CONFIG_SCHEMA_VERSION, server: serverConfig(server) }, 'gateway.yaml');
  const provider = upstream();
  const started = await startCompiledConfigServer(file, {
    installed: defaultTestAuthority(), baseEnv: { ...ENV, ...env }, fetchImpl: provider.fetchImpl, logger: () => undefined, warn: () => undefined,
  });
  return { port: started.port, token: MASTER, upstreamCalls: provider.calls, close: () => started.close() };
};

async function post(served: Served, body: string): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${served.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${served.token}`, 'content-type': 'application/json' },
    body,
  });
  await response.arrayBuffer();
  return response.status;
}

for (const [mode, boot] of [['store mode', bootStore], ['declarative --config mode', bootFile]] as const) {
  describe(`request body limit: ${mode}`, () => {
    it('refuses a body over the 12 MB default unread', async (t) => {
      const served = await boot(t, {}, {});
      try {
        assert.equal(await post(served, padded), 413);
        assert.equal(served.upstreamCalls(), 0);
        assert.equal(await post(served, chat), 200, 'sanity: the unpadded request is served');
      } finally {
        await served.close();
      }
    });

    it('serves that body when server.maxRequestBytes raises the cap', async (t) => {
      const served = await boot(t, { maxRequestBytes: Number(RAISED) }, {});
      try {
        assert.equal(await post(served, padded), 200);
        assert.equal(served.upstreamCalls(), 1);
      } finally {
        await served.close();
      }
    });

    it('serves that body when TOKEDEX_MAX_REQUEST_BYTES raises the cap', async (t) => {
      const served = await boot(t, {}, { TOKEDEX_MAX_REQUEST_BYTES: RAISED });
      try {
        assert.equal(await post(served, padded), 200);
        assert.equal(served.upstreamCalls(), 1);
      } finally {
        await served.close();
      }
    });

    it('lets TOKEDEX_MAX_REQUEST_BYTES lower a configured cap', async (t) => {
      const served = await boot(t, { maxRequestBytes: Number(RAISED) }, { TOKEDEX_MAX_REQUEST_BYTES: '64' });
      try {
        assert.ok(chat.length > 64, 'sanity: the request is over the lowered cap');
        assert.equal(await post(served, chat), 413);
        assert.equal(served.upstreamCalls(), 0);
      } finally {
        await served.close();
      }
    });

    it('refuses to start when TOKEDEX_MAX_REQUEST_BYTES cannot be a cap', async (t) => {
      for (const raw of ['0', '-1', '10MiB']) {
        await assert.rejects(boot(t, {}, { TOKEDEX_MAX_REQUEST_BYTES: raw }), (error: Error & { kind?: string }) => {
          assert.equal(error.kind, 'Configuration');
          assert.match(error.message, /TOKEDEX_MAX_REQUEST_BYTES must be a positive whole number of bytes/);
          return true;
        }, raw);
      }
    });
  });
}
