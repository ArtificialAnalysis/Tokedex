import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { test } from 'vitest';
import { createInMemoryAuditJournal } from '@tokedex/ports';

import { workspacesComposition } from '../access/access.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { StateStore } from '../config/store.js';
import type { StoreState } from '../config/store-state.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { createAdminCustomModelManager } from '../compiled/admin-custom-models.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { testEnv } from '../test-env.fixtures.js';
import type { Backends } from './backends.js';
import { startStandaloneServer } from './standalone.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { qualifiedOperatorFixtureState } from '../compiled/operator/qualification.fixtures.js';

const MASTER = 'operator-close-master';
const ENV = testEnv({ TOKEDEX_OBSERVABILITY: '0', TOKEDEX_ALLOW_PRIVATE_NETWORK_ORIGINS: 'true' });
// The master key does not reach `/v1`; a config key does, and a custom model
// only for a key that names it.
const installed = defaultTestAuthority();
const models = createAdminCustomModelManager(installed, { policy: { allowPrivateNetworkOrigins: true }, reservedCredentialNames: new Set() });

/** An operator upstream that keeps connections alive far longer than the test, so an open socket means a pool nobody closed. */
async function upstream() {
  const open = new Set<Socket>();
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    request.on('end', () => {
      const body = JSON.parse(text) as { model: string };
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        id: 'c', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'answer' } }],
        usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
      }));
    });
  });
  server.keepAliveTimeout = 120_000;
  server.on('connection', (socket: Socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    open,
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((done) => {
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}

async function until(check: () => Promise<boolean> | boolean, what: string, deadlineMs = 5_000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('closing a store-mode server closes the operator egress of every gateway it served, across a replacement', async () => {
  const host = await upstream();
  try {
    const declare = (state: StoreState, publicModelId: string) =>
      qualifiedOperatorFixtureState(models.add(state, { publicModelId, baseUrl: `http://127.0.0.1:${host.port}`, upstreamModelId: 'served', protocol: 'openai.chat-completions', price: { free: true } }), installed, ENV);
    const first = declare(initializeAdminState({
      config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } },
      keys: {},
    } as StoreState, installed), 'close-first');
    const second = declare(first, 'close-second');
    let current = first;
    let revision = 'first';
    const store: StateStore = {
      location: '/synthetic/operator-close/config.json',
      async read() { return current; },
      async revision() { return revision; },
      async createIfAbsent() { return false; },
      async write() { assert.fail('operator close needs no store write'); },
    };
    // A shared store, so a revision change replaces the serving gateway.
    const backends = {
      contract: { configShared: true, configPollIntervalMs: 5, continuationTtlMs: 60_000 },
      auditJournal: createInMemoryAuditJournal(),
      journalDir: '/synthetic/operator-close/events',
    } as unknown as Backends;
    const server = await startStandaloneServer({
      store, baseEnv: ENV,  compiled: installed as never, custody: testCredentialCustody(), backends, userManagement: workspacesComposition(),
    });
    // An inference key per declared model, minted once the gateway serving it knows it.
    const tokens = new Map<string, string>();
    const mint = async (model: string) => {
      const minted = await fetch(`http://127.0.0.1:${server.port}/control/v1/inference-keys`, {
        method: 'POST',
        headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name: `operator-close-${model}`, allowedModels: [model] }),
      });
      const body = (await minted.json()) as { token?: string };
      if (minted.status === 201 && body.token !== undefined) tokens.set(model, body.token);
      return minted.status === 201;
    };
    const served = async (model: string) => {
      if (!tokens.has(model) && !(await mint(model))) return false;
      const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tokens.get(model)!}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hi' }] }),
      });
      await response.text();
      return response.status === 200;
    };
    let closed = false;
    try {
      await until(() => served('close-first'), 'the first gateway to serve');
      current = second;
      revision = 'second';
      await until(() => served('close-second'), 'the replacement gateway to serve');
      assert.ok(host.open.size > 0, 'the serving gateway holds an upstream connection');

      await server.close();
      closed = true;
      await until(() => host.open.size === 0, 'every operator upstream connection to close', 1_000);
    } finally {
      if (!closed) await server.close();
    }
  } finally {
    await host.close();
  }
});
