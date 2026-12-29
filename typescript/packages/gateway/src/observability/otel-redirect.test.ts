import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'vitest';
import { createOtelHttpDrain } from './otel.js';

for (const status of [301, 302, 303, 307, 308]) {
  test(`OTLP HTTP ${status} fails without forwarding credentials or trace body to a same-origin target`, async () => {
    const requests: { path: string | undefined; method: string | undefined; authorization: string | undefined; body: string }[] = [];
    const server = createServer((request, response) => void (async () => {
      let body = '';
      for await (const chunk of request) body += String(chunk);
      requests.push({ path: request.url, method: request.method, authorization: request.headers.authorization, body });
      if (request.url === '/target') response.writeHead(200).end('{}');
      else response.writeHead(status, { location: '/target' }).end('redirect refused');
    })());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    const payload = { resourceSpans: [] };
    try {
      const drain = createOtelHttpDrain({
        url: `http://127.0.0.1:${address.port}/export`,
        headers: { authorization: 'Bearer synthetic-otlp-credential' },
      });
      const result: unknown = await Promise.resolve(drain.export(payload)).then(() => undefined, (error: unknown) => error);
      assert.deepEqual(requests.filter(({ path }) => path === '/target'), [], 'redirect target receives no request at all');
      assert.deepEqual(requests, [{ path: '/export', method: 'POST', authorization: 'Bearer synthetic-otlp-credential', body: JSON.stringify(payload) }]);
      assert.ok(result instanceof Error);
      assert.match(result.message, new RegExp(`HTTP ${status}\\b`));
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    }
  });
}
