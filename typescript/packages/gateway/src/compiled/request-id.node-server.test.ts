// The request id over a real listener. `@hono/node-server` swaps in a Response
// of its own that keeps an in-place header edit only until something rebuilds
// the response, as a parent app's middleware or Hono's answer to HEAD does, so
// `app.request()` alone cannot show the id reaching the wire. `serve()` swaps
// the global Response for the whole process, which is why this file stands apart.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, it } from 'vitest';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { openAiContractFixtures } from '../../../providers/openai/src/contract.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { GatewayConfig } from '../config/types.js';
import { testEnv } from '../test-env.fixtures.js';
import { createCompiledGatewayApp } from './app.js';
import { REQUEST_ID_HEADERS } from './app/response-headers.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';
import { openAiChatModel, testProviderEnv } from './test-gateway.fixtures.js';

const installed = defaultTestAuthority();
const ENV = { ...testEnv({ OPENAI_API_KEY: 'sk-test' }), ...testProviderEnv(installed) };
const CONFIG: GatewayConfig = { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } };
const MODEL = openAiChatModel(installed, ['openai.chat-completions']);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const masterHeaders = { authorization: 'Bearer master', 'content-type': 'application/json' };
const chat = (stream: boolean) => JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'Hi' }], stream });

const upstream: typeof fetch = async (_input, init) => {
  const { stream } = JSON.parse(String(init?.body)) as { readonly stream?: boolean };
  if (stream !== true) return Response.json(openAiContractFixtures.base.basicNativeResponse);
  return new Response(openAiContractFixtures.streaming!.basicStreamingSseBody, { headers: { 'content-type': 'text/event-stream' } });
};

function gateway(): Hono {
  return createCompiledGatewayApp({
    ...createCompiledGatewayDepsFromStore({ state: { config: CONFIG }, baseEnv: ENV, authority: installed.authority, installed: installed.authority, fetchImpl: upstream }),
    logger: () => undefined,
  }).app;
}

/** The parent app `docs/embedding-gateway.md` shows: its middleware rewraps every response after the gateway answers. */
function parent(mount: (app: Hono) => void): Hono {
  const app = new Hono();
  app.use('*', async (context, next) => {
    await next();
    context.header('x-application', 'example');
  });
  mount(app);
  return app;
}

const SERVINGS: ReadonlyArray<{ readonly label: string; readonly app: () => Hono }> = [
  { label: 'served directly', app: gateway },
  { label: 'a parent app delegating to its fetch', app: () => { const compiled = gateway(); return parent((app) => app.all('*', (context) => compiled.fetch(context.req.raw))); } },
  { label: 'a parent app mounting it with route()', app: () => parent((app) => app.route('/', gateway())) },
];

const REQUESTS: ReadonlyArray<{ readonly label: string; readonly path: string; readonly init: RequestInit; readonly status: number }> = [
  { label: 'a buffered completion', path: '/v1/chat/completions', init: { method: 'POST', headers: masterHeaders, body: chat(false) }, status: 200 },
  { label: 'a streamed completion', path: '/v1/chat/completions', init: { method: 'POST', headers: masterHeaders, body: chat(true) }, status: 200 },
  { label: 'a refusal', path: '/v1/chat/completions', init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: chat(false) }, status: 401 },
  { label: 'GET /v1/models', path: '/v1/models', init: { headers: masterHeaders }, status: 200 },
  { label: 'HEAD /v1/models', path: '/v1/models', init: { method: 'HEAD', headers: masterHeaders }, status: 200 },
  { label: 'HEAD /healthz', path: '/healthz', init: { method: 'HEAD' }, status: 200 },
  { label: 'an unknown GET path', path: '/nowhere', init: {}, status: 404 },
  { label: 'HEAD of an unknown path', path: '/nowhere', init: { method: 'HEAD' }, status: 404 },
];

const servers: Array<ReturnType<typeof serve>> = [];
afterAll(async () => { await Promise.all(servers.map((server) => new Promise((done) => server.close(done)))); });

async function listen(app: Hono): Promise<string> {
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const listening = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(listening));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('compiled gateway request id over @hono/node-server', () => {
  for (const serving of SERVINGS) {
    it(`reaches the wire on every response, ${serving.label}`, async () => {
      const origin = await listen(serving.app());
      const ids = new Set<string>();
      for (const request of REQUESTS) {
        const response = await fetch(`${origin}${request.path}`, request.init);
        await response.arrayBuffer();
        assert.equal(response.status, request.status, request.label);
        const [first, ...rest] = REQUEST_ID_HEADERS.map((name) => response.headers.get(name));
        assert.match(first ?? '', UUID_V4, `${request.label}: ${REQUEST_ID_HEADERS[0]}`);
        rest.forEach((value, index) => assert.equal(value, first, `${request.label}: ${REQUEST_ID_HEADERS[index + 1]}`));
        ids.add(first!);
      }
      assert.equal(ids.size, REQUESTS.length, 'each request has an id of its own');
    });
  }
});
