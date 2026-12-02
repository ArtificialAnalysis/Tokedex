import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'vitest';
import { mintInferenceKey } from './upstream-auth-gateway-fixture.js';

async function listening(handler: RequestListener): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test('the upstream-auth gateway mints its key with the master key and returns the token', async () => {
  let authorization: string | undefined;
  const { server, baseUrl } = await listening((request, response) => {
    authorization = request.headers.authorization;
    response.writeHead(201).end('{"object":"inference_key","token":"aa-inference-fixture"}');
  });
  try {
    assert.equal(await mintInferenceKey(baseUrl, 'fixture-master', null), 'aa-inference-fixture');
    assert.equal(authorization, 'Bearer fixture-master');
  } finally {
    server.close();
  }
});

test('a refused or tokenless mint fails the upstream-auth gateway before any public request', async () => {
  for (const [status, body, message] of [
    [403, '{"error":{"code":"forbidden"}}', /inference key creation returned 403: .*forbidden/u],
    [201, '{"object":"inference_key"}', /inference key creation returned no token/u],
    [201, '{"token":""}', /inference key creation returned no token/u],
  ] as const) {
    const { server, baseUrl } = await listening((_request, response) => response.writeHead(status).end(body));
    try {
      await assert.rejects(mintInferenceKey(baseUrl, 'fixture-master', null), message);
    } finally {
      server.close();
    }
  }
});
