import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, test } from 'vitest';
import { sql } from 'kysely';
import { createPostgresDatabase } from '@tokedex/adapter-postgres';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { DEFAULT_WORKSPACE_ID } from '../access/workspaces/model.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { accessStoresOf, createBackendsFromEnv } from '../runtime/backends.js';
import { startStandaloneServer, type StandaloneServer } from '../runtime/standalone.js';
import { testEnv } from '../test-env.fixtures.js';
import { initializeAdminState } from './admin-lifecycle.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';
import { narrowOperatorDeclaration } from './operator/declarations.js';
import { nextStoreState } from '../config/store-state.js';

const url = process.env.TOKEDEX_TEST_DATABASE_URL;

// node:test ran this as one test whose body awaited its four cases in turn. Here
// the body up to the first case runs as the suite is collected, with every
// fixture in scope for the cases, which run in order on its shared replicas.
describe('shared public qualification persists four ordinary native settlements before activation', async () => {
  let calls = 0;
  let held: (() => void) | undefined;
  let hold: (() => void) | undefined;
  const upstream = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    request.on('end', () => {
      calls++;
      const body = JSON.parse(text) as Record<string, unknown>;
      const token = /(?:code exactly: |no punctuation: |with token )([a-f0-9]{8})/u.exec(text)?.[1];
      const messages = body['messages'] as Record<string, unknown>[];
      const result = messages.find((item) => item['role'] === 'tool')?.['content'];
      const reply = typeof result === 'string' ? (JSON.parse(result) as { result: string }).result : token;
      const tool = body['tools'] !== undefined && result === undefined;
      const usage = { prompt_tokens: 113, completion_tokens: 17, total_tokens: 130 };
      const common = { id: 'chatcmpl_synthetic', created: 1, model: body['model'] };
      if (body['stream'] === true) {
        response.setHeader('content-type', 'text/event-stream');
        const chunk = (delta: unknown, finish: string | null, counts?: unknown) => `data: ${JSON.stringify({ ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }], usage: counts })}\n\n`;
        const finish = () => response.end(`${chunk({ role: 'assistant', content: reply }, null)}${chunk({}, 'stop', usage)}data: [DONE]\n\n`);
        if (hold !== undefined) { response.flushHeaders(); held = finish; hold(); } else finish();
      } else {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ ...common, object: 'chat.completion', usage, choices: [{ index: 0, finish_reason: tool ? 'tool_calls' : 'stop',
          message: tool ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_synthetic', type: 'function', function: { name: 'qualification_echo', arguments: JSON.stringify({ token }) } }] } : { role: 'assistant', content: reply } }] }));
      }
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const schema = `qualification_${randomUUID().replaceAll('-', '')}`;
  const env = testEnv({ TOKEDEX_DATABASE_URL: url!, TOKEDEX_DATABASE_SCHEMA: schema, TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
    TOKEDEX_OBSERVABILITY: '0', TOKEDEX_ALLOW_PRIVATE_NETWORK_ORIGINS: 'true', TOKEDEX_KEK_DIR: '/synthetic/shared-kek',
    TOKEDEX_SPEND_SYNC_INTERVAL_MS: '600000', TOKEDEX_SPEND_MAX_STALENESS_MS: '600000' });
  const installed = defaultTestAuthority();
  const backends = await createBackendsFromEnv(env, { installed, warn: () => undefined });
  const servers: StandaloneServer[] = [];
  let peerBackends: Awaited<ReturnType<typeof createBackendsFromEnv>> | undefined;
  afterAll(async () => {
    held?.();
    await Promise.all(servers.map((server) => server.close()));
    await peerBackends?.close();
    await backends.close();
    await new Promise<void>((resolve, reject) => { upstream.close((error) => error === undefined ? resolve() : reject(error)); upstream.closeAllConnections(); });
    const database = createPostgresDatabase({ url: url!, schema: 'public' });
    try { await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db); } finally { await database.close(); }
  });
  const master = 'synthetic-qualification-master';
  await backends.configStore.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(master, env) } } }, installed));
  const server = await startStandaloneServer({ store: backends.configStore, baseEnv: env, backends, compiled: installed,
    custody: testCredentialCustody(), userManagement: await accessStoresOf(backends), manualPolls: true,
    dataPlane: { warn: () => undefined, logger: () => undefined } });
  servers.push(server);
  peerBackends = await createBackendsFromEnv(env, { installed, warn: () => undefined });
  const peer = await startStandaloneServer({ store: peerBackends.configStore, baseEnv: env, backends: peerBackends, compiled: installed,
    custody: testCredentialCustody(), userManagement: await accessStoresOf(peerBackends), manualPolls: true,
    dataPlane: { warn: () => undefined, logger: () => undefined } });
  servers.push(peer);
  const origin = `http://127.0.0.1:${server.port}`;
  const signedIn = await fetch(`${origin}/auth/v1/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ credential: master }) });
  assert.equal(signedIn.status, 200, await signedIn.clone().text());
  const session = await signedIn.json() as { csrfToken: string };
  const headers = { 'content-type': 'application/json', origin, cookie: signedIn.headers.get('set-cookie')!.split(';')[0]!, 'x-tokedex-csrf': session.csrfToken };
  const post = (path: string, body: unknown) => fetch(`${origin}/control${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const declarationFor = (name: string, price: unknown = { input: '2', output: '9' }) => ({ publicModelId: name, upstreamModelId: 'invented-upstream', protocol: 'openai.chat-completions',
    baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, price });
  const add = async (name: string, price?: unknown) => {
    const response = await post('/compiled/custom-models', declarationFor(name, price));
    assert.equal(response.status, 201, await response.clone().text());
    return await response.json() as { revision: string };
  };
  const qualify = async (name: string, revision: string, patch: Record<string, unknown> = {}, target = server) => {
    const base = `http://127.0.0.1:${target.port}`;
    return fetch(`${base}/control/compiled/custom-models/${encodeURIComponent(name)}/qualification`, { method: 'POST', headers: { ...headers, origin: base },
      body: JSON.stringify({ revision, workspaceId: DEFAULT_WORKSPACE_ID, capUsd: '0.10', consent: true, ...patch }) });
  };
  const stored = async (name: string) => {
    const state = (await backends.configStore.read())!;
    const model = narrowOperatorDeclaration(state.adminConfiguration?.customModels?.find((raw) => (raw as { publicModelId: string }).publicModelId === name));
    if (typeof model === 'string') throw new Error(model);
    return { state, model };
  };
  const model = 'synthetic-shared-candidate';
  const declaration = await add(model);
  const result = await qualify(model, declaration.revision);
  const text = await result.text();
  console.log(JSON.stringify({ phase: 'shared-public-qualification', status: result.status, nativeCalls: calls }));
  assert.equal(result.status, 200, text);
  assert.equal(calls, 4);
  assert.equal((JSON.parse(text) as { qualification: { status: string } }).qualification.status, 'enabled');
  const entries = await server.userManagement.spend.settlements({ scope: { kind: 'workspace', id: DEFAULT_WORKSPACE_ID }, limit: 10 });
  assert.equal(entries.length, 4);
  assert.ok(entries.every((entry) => entry.kind === 'attempt' && entry.costNanoUsd === 379_000));
  const keyId = entries[0]!.scopes.find((scope) => scope.kind === 'key')!.id;
  assert.equal((await server.userManagement.service.store.getKey(keyId))!.status, 'revoked');
  assert.deepEqual((await backends.configStore.read())!.qualificationClaims ?? [], []);
  assert.equal(entries.reduce((total, entry) => total + entry.costNanoUsd, 0), 1_516_000);
  console.log(JSON.stringify({ phase: 'durable-accounting', exactRows: entries.length, costNanoUsd: entries.reduce((total, entry) => total + entry.costNanoUsd, 0), keyStatus: 'revoked', activeClaims: 0 }));
  test('two replicas serve ordinary inference only after enabled publication refresh', async () => {
    const minted = await post('/v1/inference-keys', { name: 'Synthetic ordinary inference', owner: { kind: 'none', workspaceId: DEFAULT_WORKSPACE_ID, userId: null }, allowedModels: [model] });
    assert.equal(minted.status, 201, await minted.clone().text());
    const key = await minted.json() as { token: string };
    await peer.userManagement.replication?.poll();
    const invoke = () => fetch(`http://127.0.0.1:${peer.port}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Return code exactly: 12345678' }], max_tokens: 16 }) });
    const before = calls;
    assert.notEqual((await invoke()).status, 200);
    assert.equal(calls, before);
    await peer.configReplication?.poll();
    const inference = await invoke();
    assert.equal(inference.status, 200, await inference.clone().text());
    await inference.text();
    assert.equal(calls, before + 1);
  });
  test('exceed-cap refuses all native dispatch', async () => {
    const { revision } = await add('synthetic-expensive', { input: '999', output: '999' });
    const before = calls;
    const result = await qualify('synthetic-expensive', revision);
    assert.equal(result.status, 400);
    const qualification = (await stored('synthetic-expensive')).model.qualification;
    assert.equal(qualification?.status, 'failed');
    assert.equal(qualification?.failure, 'cap_exceeded');
    assert.equal(calls, before);
    console.log(JSON.stringify({ phase: 'exceed-cap', status: result.status, nativeCalls: calls - before }));
  });
  test('two replicas retain canonical ownership across an unfinished body and delete/re-add', async () => {
    const name = 'synthetic-concurrent';
    const { revision } = await add(name);
    let reached!: () => void;
    const barrier = new Promise<void>((resolve) => { reached = resolve; });
    hold = reached;
    const before = calls;
    const running = qualify(name, revision);
    await barrier;
    try {
      assert.equal(calls - before, 2);
      const { state, model } = await stored(name);
      const claim = state.qualificationClaims!.find((claim) => claim.publicModelId === name)!;
      assert.equal(model.qualification?.status, 'testing');
      const losing = await qualify(name, revision, {}, peer);
      assert.equal(losing.status, 400);
      assert.match(await losing.text(), /unresolved qualification claim/);
      const base = `http://127.0.0.1:${peer.port}`;
      const removed = await fetch(`${base}/control/compiled/custom-models/${name}`, { method: 'DELETE', headers: { ...headers, origin: base } });
      assert.equal(removed.status, 200, await removed.clone().text());
      const variant = 'ＳＹＮＴＨＥＴＩＣ-concurrent';
      const replacement = await add(variant);
      const blocked = await qualify(variant, replacement.revision, {}, peer);
      assert.equal(blocked.status, 400);
      assert.match(await blocked.text(), /operator must clear/);
      assert.equal((await backends.configStore.read())!.qualificationClaims!.some((entry) => entry.runId === claim.runId), true);
      assert.equal(calls - before, 2);
    } finally { hold = undefined; held!(); held = undefined; }
    assert.equal((await running).status, 400);
    assert.equal(calls - before, 2, 'stale owner never dispatches a third call');
    console.log(JSON.stringify({ phase: 'two-replicas', nativeCalls: calls - before, secondSuiteCalls: 0, staleOwnerEnabled: false }));
  });
  test('restart retains the unresolved claim and refuses replay with an actionable cause', async () => {
    const restarted = await startStandaloneServer({ store: peerBackends!.configStore, baseEnv: env, backends: peerBackends!, compiled: installed,
      custody: testCredentialCustody(), userManagement: await accessStoresOf(peerBackends!), manualPolls: true, dataPlane: { warn: () => undefined, logger: () => undefined } });
    servers.push(restarted);
    const state = (await backends.configStore.read())!;
    assert.ok(state.qualificationClaims!.some((claim) => claim.publicModelId === 'synthetic-concurrent'));
    const variant = 'ＳＹＮＴＨＥＴＩＣ-concurrent';
    const model = (await stored(variant)).model;
    const blocked = await qualify(variant, model.qualification?.revision ?? declaration.revision, {}, restarted);
    assert.equal(blocked.status, 400);
    assert.match(await blocked.text(), /owner may be live, interrupted or unknown; an operator must clear/);
    await assert.rejects(backends.configStore.write(nextStoreState(state, { ...state, qualificationClaims: [] })), /refusing to drop/);
    console.log(JSON.stringify({ phase: 'restart', status: blocked.status, retainedClaims: state.qualificationClaims!.length, recovery: 'operator must clear interrupted or unknown owner' }));
  });
});
