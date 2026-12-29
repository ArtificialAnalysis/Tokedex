import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'vitest';
import { tokedexTelemetry, EventBatchSchema, flushTelemetry } from '@tokedex/telemetry';

for (const status of [301, 302, 303, 307, 308]) for (const automatic of [false, true]) for (const collectorToken of ['synthetic-collector-token', undefined]) {
  test(`telemetry HTTP ${status} automatic=${automatic} token=${collectorToken !== undefined}: delivery drops redirects without forwarding authorization or events`, async () => {
    const requests: { path: string | undefined; method: string | undefined; authorization: string | undefined; body: string }[] = [];
    const server = createServer((request, response) => void (async () => {
      let body = '';
      for await (const chunk of request) body += String(chunk);
      requests.push({ path: request.url, method: request.method, authorization: request.headers.authorization, body });
      if (request.url === '/target') response.writeHead(202).end();
      else response.writeHead(status, { location: '/target' }).end();
    })());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    try {
      let delivery: Promise<Response> | undefined;
      const telemetry = tokedexTelemetry({
        endpoint: `http://127.0.0.1:${address.port}/ingest`, maxBatch: automatic ? 1 : 50,
        ...(collectorToken !== undefined ? { collectorToken } : {}),
        now: () => '2026-01-01T00:00:00.000Z',
        fetch: (input, init) => {
          delivery = globalThis.fetch(input, init);
          return delivery;
        },
      });
      assert.doesNotThrow(() => telemetry.sink.onRequestStart?.({
        requestId: 'synthetic-telemetry-request', provider: 'fixture-provider', model: 'fixture-model', startedAt: '2026-01-01T00:00:00.000Z',
        requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false },
      }));
      await assert.doesNotReject(flushTelemetry(telemetry));
      assert.ok(delivery !== undefined);
      await delivery;
      assert.equal(requests.filter(({ path }) => path === '/target').length, 0, 'same-origin target receives no request');
      assert.equal(requests.length, 1);
      const sent = requests[0]!;
      assert.equal(sent.path, '/ingest');
      assert.equal(sent.method, 'POST');
      assert.equal(sent.authorization, collectorToken !== undefined ? `Bearer ${collectorToken}` : undefined);
      const batch = EventBatchSchema.parse(JSON.parse(sent.body));
      assert.equal(batch.sdk.name, '@tokedex/telemetry');
      assert.equal(batch.events.length, 1);
      assert.equal(batch.events[0]?.requestId, 'synthetic-telemetry-request');
      await assert.doesNotReject(flushTelemetry(telemetry));
      assert.equal(requests.length, 1, 'failed delivery is dropped, not retried or requeued');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    }
  });
}

test('telemetry HTTP 307 to another origin: the other origin receives nothing', async () => {
  const listen = async (handler: Parameters<typeof createServer>[1]) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    return { server, origin: `http://127.0.0.1:${address.port}` };
  };
  const elsewhereRequests: (string | undefined)[] = [];
  const elsewhere = await listen((request, response) => {
    elsewhereRequests.push(request.url);
    response.writeHead(202).end();
  });
  const endpointRequests: (string | undefined)[] = [];
  const endpoint = await listen((request, response) => {
    endpointRequests.push(request.url);
    request.resume();
    response.writeHead(307, { location: `${elsewhere.origin}/target` }).end();
  });
  try {
    let delivery: Promise<Response> | undefined;
    const telemetry = tokedexTelemetry({
      endpoint: `${endpoint.origin}/ingest`, collectorToken: 'synthetic-collector-token',
      fetch: (input, init) => {
        delivery = globalThis.fetch(input, init);
        return delivery;
      },
    });
    void telemetry.sink.onRequestStart?.({
      requestId: 'synthetic-telemetry-request', provider: 'fixture-provider', model: 'fixture-model', startedAt: '2026-01-01T00:00:00.000Z',
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false },
    });
    await flushTelemetry(telemetry);
    assert.ok(delivery !== undefined);
    await delivery;
    assert.deepEqual(endpointRequests, ['/ingest']);
    assert.deepEqual(elsewhereRequests, [], 'the other origin receives no request');
  } finally {
    for (const { server } of [endpoint, elsewhere]) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    }
  }
});
