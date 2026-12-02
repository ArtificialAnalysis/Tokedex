import assert from 'node:assert/strict';
import { test } from 'vitest';
import { GatewayError } from '@tokedex/engine';
import { authenticate } from './authenticate.js';
import { computeMasterKeyVerifier } from './master-key.js';
import { computeVerifier } from './credential-verifier.js';
import { requireMasterKey } from '../control-plane/router.js';
import { requireIngestToken } from '../observability/ingest-api/ingest.js';


test('all Node Bearer gates reject malformed grammar before reading verifier configuration', () => {
  const unreadableEnv = new Proxy({}, { get: () => { throw new Error('verifier configuration accessed'); } });
  const config = {  server: { port: 0, masterKeyVerifier: 'hmac1:v1:' + '0'.repeat(64) } };
  for (const header of ['Bearer\tx', 'Bearer x,y', 'Bearer x y', 'Bearer é', `Bearer ${'x'.repeat(513)}`, `Bearer${' '.repeat(1024)}x`]) {
    for (const invoke of [
      () => authenticate(header, config, unreadableEnv),
      () => requireMasterKey(header, config.server.masterKeyVerifier, unreadableEnv),
      () => requireIngestToken(header, 'test-ingest-token'),
    ]) {
      assert.throws(invoke, (error: unknown) => error instanceof GatewayError && error.kind === 'Unauthorized');
    }
  }
});

test('exported verifier creation rejects unusable public credentials before reading the root', () => {
  const unreadableEnv = new Proxy({}, { get: () => { throw new Error('verifier configuration accessed'); } });
  for (const token of ['', 'has space', 'has,comma', 'é', 'x'.repeat(513)]) {
    for (const create of [computeVerifier, computeMasterKeyVerifier]) {
      assert.throws(() => create(token, unreadableEnv), RangeError);
    }
  }
});
