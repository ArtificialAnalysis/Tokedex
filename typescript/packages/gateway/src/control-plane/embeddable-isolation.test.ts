import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { createTestCompiledApp } from '../compiled/test-gateway.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import type { GatewayConfig } from '../config/types.js';
import { testEnv } from '../test-env.fixtures.js';

// The embeddable data-plane handler (`createCompiledGatewayApp`) must stay
// control-plane-free: embedders own their own config/secrets, so the
// mutable control plane is a STANDALONE-mode feature only.
const ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });
const CONFIG: GatewayConfig = {

  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master-secret', ENV)},
};

describe('embeddable data plane: no control-plane routes by default', () => {
  const app = createTestCompiledApp({ config: CONFIG, env: ENV, installed: defaultTestAuthority() });
  const authed = { headers: { Authorization: 'Bearer master-secret' } };

  it('does not expose GET /control/status', async () => {
    const res = await app.request('/control/status', authed);
    assert.equal(res.status, 404);
  });

  it('does not expose PUT /control/keys/:name', async () => {
    const res = await app.request('/control/keys/OPENAI_API_KEY', {
      method: 'PUT',
      headers: { Authorization: 'Bearer master-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: 'sk-replaced' }),
    });
    assert.equal(res.status, 404);
  });

  it('still serves the data plane (/v1/models)', async () => {
    const res = await app.request('/v1/models', authed);
    assert.equal(res.status, 200);
  });


  it('does not serve the dashboard client module (GET /client.js)', async () => {
    const res = await app.request('/client.js');
    assert.equal(res.status, 404);
  });
});
