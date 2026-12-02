import assert from 'node:assert/strict';
import type { LookupAddress } from 'node:dns';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { test } from 'vitest';

import { computeMasterKeyVerifier } from '../../auth/master-key.js';
import type { StoreState } from '../../config/store-state.js';
import { testEnv } from '../../test-env.fixtures.js';
import { createAdminCustomModelManager } from '../admin-custom-models.js';
import { initializeAdminState, resolveAdminState } from '../admin-lifecycle.js';
import { createCompiledGatewayController } from '../controller.js';
import { createCompiledGatewayDepsFromStore } from '../from-store.js';
import { defaultTestAuthority } from '../installed-authority.fixtures.js';
import { qualifiedOperatorFixtureState } from './qualification.fixtures.js';

const ENV = testEnv();
const POLICY = { allowPrivateNetworkOrigins: true };
const toLoopback = (_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => {
  callback(null, [{ address: '127.0.0.1', family: 4 }]);
};

const COMPLETION = JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'qwen', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });

async function reloadHarness() {
  const held: ServerResponse[] = [];
  const sockets = new Set<Socket>();
  const open = new Set<Socket>();
  const upstream = createServer((request, response) => {
    request.resume();
    request.on('end', () => { held.push(response); });
  });
  upstream.keepAliveTimeout = 120_000;
  upstream.on('connection', (socket) => {
    sockets.add(socket);
    open.add(socket);
    socket.on('close', () => open.delete(socket));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = (upstream.address() as AddressInfo).port;
  const installed = defaultTestAuthority();
  const manager = createAdminCustomModelManager(installed, { policy: POLICY, reservedCredentialNames: new Set() });
  const initial = manager.add(initializeAdminState({
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
    keys: {},
  } as StoreState, installed), { publicModelId: 'my-qwen', baseUrl: `http://vllm.test:${port}`, upstreamModelId: 'qwen', protocol: 'openai.chat-completions', price: { free: true } });
  const controller = createCompiledGatewayController(initial, {
    createDeps: (next) => createCompiledGatewayDepsFromStore({
      state: qualifiedOperatorFixtureState(next, installed, ENV), baseEnv: ENV, authority: resolveAdminState(next, installed), installed: installed.authority,
      operatorModels: { policy: POLICY, resolve: toLoopback },
    }),
  });
  const body = JSON.stringify({ model: 'my-qwen', messages: [{ role: 'user', content: 'Hi' }] });
  const headers = { authorization: 'Bearer master', 'content-type': 'application/json' };
  return {
    held,
    open,
    closeGateway: () => controller.close(),
    request: () => controller.fetch(new Request('http://gateway.test/v1/chat/completions', { method: 'POST', headers, body })),
    // The body arrives in two parts, so the request is accepted before a reload and dispatched after it.
    slowUpload: () => {
      let finish!: () => void;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body.slice(0, 10)));
          finish = () => { controller.enqueue(new TextEncoder().encode(body.slice(10))); controller.close(); };
        },
      });
      const response = controller.fetch(new Request('http://gateway.test/v1/chat/completions', { method: 'POST', headers, body: stream, duplex: 'half' } as RequestInit));
      return { response, finish: () => finish() };
    },
    reload: () => controller.apply(manager.add(controller.state(), { publicModelId: 'my-llama', baseUrl: `http://vllm.test:${port}`, upstreamModelId: 'llama', protocol: 'openai.chat-completions', price: { free: true } })),
    answer: async (count: number) => {
      for (let attempt = 0; attempt < 200 && held.length < count; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      const response = held[count - 1];
      assert.ok(response !== undefined, `the upstream never received request ${count}`);
      response.setHeader('content-type', 'application/json');
      response.end(COMPLETION);
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    },
  };
}


test('a late dispatch is served even while the replaced egress still drains another request', { tags: 'manual' }, async () => {
  const harness = await reloadHarness();
  try {
    const draining = harness.request();
    for (let attempt = 0; attempt < 200 && harness.held.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    const late = harness.slowUpload();
    await new Promise((resolve) => setTimeout(resolve, 20));
    harness.reload();
    await new Promise((resolve) => setTimeout(resolve, 20));
    late.finish();
    await harness.answer(2);
    const lateResponse = await late.response;
    assert.equal(lateResponse.status, 200, await lateResponse.clone().text());
    await harness.answer(1);
    assert.equal((await draining).status, 200);
  } finally {
    await harness.close();
  }
});

test('a hot reload closes the replaced operator egress after its in-flight request completes', async () => {
  const held: ServerResponse[] = [];
  const sockets = new Set<Socket>();
  const closed: Socket[] = [];
  const upstream = createServer((request, response) => {
    request.resume();
    request.on('end', () => { held.push(response); });
  });
  upstream.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => closed.push(socket));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = (upstream.address() as AddressInfo).port;
  const installed = defaultTestAuthority();
  const manager = createAdminCustomModelManager(installed, { policy: POLICY, reservedCredentialNames: new Set() });
  const initial = manager.add(initializeAdminState({
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
    keys: {},
  } as StoreState, installed), { publicModelId: 'my-qwen', baseUrl: `http://vllm.test:${port}`, upstreamModelId: 'qwen', protocol: 'openai.chat-completions', price: { free: true } });
  const controller = createCompiledGatewayController(initial, {
    createDeps: (next) => createCompiledGatewayDepsFromStore({
      state: qualifiedOperatorFixtureState(next, installed, ENV), baseEnv: ENV, authority: resolveAdminState(next, installed), installed: installed.authority,
      operatorModels: { policy: POLICY, resolve: toLoopback },
    }),
  });
  try {
    const inFlight = controller.fetch(new Request('http://gateway.test/v1/chat/completions', {
      method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'my-qwen', messages: [{ role: 'user', content: 'Hi' }] }),
    }));
    while (held.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.apply(manager.add(controller.state(), { publicModelId: 'my-llama', baseUrl: `http://vllm.test:${port}`, upstreamModelId: 'llama', protocol: 'openai.chat-completions', price: { free: true } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(closed.length, 0, 'the replaced pool waits for its in-flight request');
    held[0]!.setHeader('content-type', 'application/json');
    held[0]!.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'qwen', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    const response = await inFlight;
    assert.equal(response.status, 200, await response.clone().text());
    for (let attempt = 0; attempt < 100 && closed.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(closed.length, 1, 'the replaced pool closed its connection once the request finished');
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('closing the controller waits for the gateway a reload replaced to finish its request, then every egress is closed', async () => {
  const harness = await reloadHarness();
  try {
    const inFlight = harness.request();
    for (let attempt = 0; attempt < 200 && harness.held.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    harness.reload();
    let closed = false;
    const closing = harness.closeGateway().then(() => { closed = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(closed, false, 'close waits for the replaced gateway, whose request is still in flight');
    await harness.answer(1);
    assert.equal((await inFlight).status, 200);
    await closing;
    for (let attempt = 0; attempt < 100 && harness.open.size > 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(harness.open.size, 0, 'no operator egress is left open');
  } finally {
    await harness.close();
  }
});


test('an activation that lands after the controller closed closes its gateway straight away', async () => {
  const installed = defaultTestAuthority();
  const manager = createAdminCustomModelManager(installed, { policy: POLICY, reservedCredentialNames: new Set() });
  const initial = manager.add(initializeAdminState({
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
    keys: {},
  } as StoreState, installed), { publicModelId: 'my-qwen', baseUrl: 'http://vllm.test:9', upstreamModelId: 'qwen', protocol: 'openai.chat-completions', price: { free: true } });
  const built: string[] = [];
  const closed = new Set<string>();
  const controller = createCompiledGatewayController(initial, {
    createDeps: (next) => {
      const deps = createCompiledGatewayDepsFromStore({
        state: qualifiedOperatorFixtureState(next, installed, ENV), baseEnv: ENV, authority: resolveAdminState(next, installed), installed: installed.authority,
        operatorModels: { policy: POLICY, resolve: toLoopback },
      });
      const tier = `tier-${built.length + 1}`;
      built.push(tier);
      const close = deps.operator!.close!;
      return { ...deps, operator: { ...deps.operator!, close: async () => { await close(); closed.add(tier); } } };
    },
  });
  await controller.close();
  // A config refresh already in flight when the gateway closed.
  controller.apply(manager.add(controller.state(), { publicModelId: 'my-llama', baseUrl: 'http://vllm.test:9', upstreamModelId: 'llama', protocol: 'openai.chat-completions', price: { free: true } }));
  assert.equal(built.length, 2);
  for (let attempt = 0; attempt < 100 && closed.size < built.length; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual([...closed].sort(), built, 'no operator tier is left open');
});
