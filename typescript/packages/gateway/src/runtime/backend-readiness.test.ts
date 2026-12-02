import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { it } from 'vitest';
import { createBackendReadiness } from './backend-readiness.js';
import { createRequiredBackendReadiness } from './backends.js';

it('checks only configured dependencies, sharing concurrent work without caching completed results', async () => {
  let release!: () => void;
  let calls = 0;
  const ready = createBackendReadiness([{ name: 'postgres', check: () => {
    calls++;
    return new Promise<void>((resolve) => { release = resolve; });
  } }]);
  const requests = Array.from({ length: 40 }, () => ready());
  await Promise.resolve();
  assert.equal(calls, 1);
  release();
  assert.deepEqual(await Promise.all(requests), Array.from({ length: 40 }, () => []));
  const fresh = ready();
  await Promise.resolve();
  assert.equal(calls, 2);
  release();
  assert.deepEqual(await fresh, []);
  assert.deepEqual(await createBackendReadiness([])(), []);
});

it('bounds parallel failures, aborts hanging work and recovers on the next fresh check', async () => {
  let outage = true;
  let aborted = 0;
  let active = 0;
  const ready = createBackendReadiness([
    { name: 'postgres', check: async () => { if (outage) throw new Error('private connection details'); } },
    { name: 'redis', check: (signal) => {
      if (!outage) return Promise.resolve();
      active++;
      return new Promise<void>((_, reject) => signal.addEventListener('abort', () => {
        active--;
        aborted++;
        reject(new Error('cancelled'));
      }, { once: true }));
    } },
  ], 10);
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.deepEqual(await ready(), ['postgres', 'redis']);
    assert.equal(active, 0, 'timed-out work does not accumulate across probes');
    assert.equal(aborted, attempt);
  }
  outage = false;
  assert.deepEqual(await ready(), []);
});

for (const backend of ['postgres', 'redis'] as const) {
  it(`bounds a silent ${backend} dependency and closes the probe socket`, async () => {
    const sockets = new Set<Socket>();
    let closed!: () => void;
    const connectionClosed = new Promise<void>((resolve) => { closed = resolve; });
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('data', () => undefined);
      socket.on('close', () => { sockets.delete(socket); closed(); });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      assert.ok(address !== null && typeof address !== 'string');
      const url = `${backend === 'postgres' ? 'postgres' : 'redis'}://127.0.0.1:${address.port}`;
      const ready = await createRequiredBackendReadiness({ databaseUrl: backend === 'postgres' ? url : undefined, redisUrl: backend === 'redis' ? url : undefined });
      assert.deepEqual(await ready(), [backend]);
      await connectionClosed;
      assert.equal(sockets.size, 0);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
}
