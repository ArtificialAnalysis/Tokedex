import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { createViteServer } from 'vitest/node';

const generated = fileURLToPath(new URL('../generated/', import.meta.url));
// workerd refuses a larger WebSocket message ("Message is too large", 1009).
const WORKERD_MESSAGE_LIMIT = 32 * 1024 * 1024;
// The pool's frame around the module, measured at 39 bytes; kept generous.
const FRAME_ALLOWANCE = 4096;

test('every generated asset reaches a workerd Vitest pool in one WebSocket message under its 32 MiB limit', async () => {
  // A Worker test that imports an asset receives the module Vite transforms
  // for it in one message, so measure that module, not the file.
  const server = await createViteServer({
    root: generated, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    const assets = readdirSync(generated).filter((name) => name.endsWith('.json')).sort();
    assert.ok(assets.includes('runtime.v1.json'));
    for (const name of assets) {
      const module = await server.environments.ssr.fetchModule(`${generated}${name}`);
      const size = JSON.stringify(module).length + FRAME_ALLOWANCE;
      assert.ok(size < WORKERD_MESSAGE_LIMIT, `${name} reaches workerd as ${size} bytes, over ${WORKERD_MESSAGE_LIMIT}`);
    }
  } finally {
    await server.close();
  }
});
