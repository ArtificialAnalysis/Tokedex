import assert from 'node:assert/strict';
import { it } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import { observabilityContextForRequest } from './request-context.js';

async function masterTraceContext(credential: string) {
  const env = testEnv();
  const config = { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(credential, env) } };
  return observabilityContextForRequest({ header: () => undefined }, config, env, 'responses', true, true, `Bearer ${credential}`);
}

it('withholds trace metadata containing a short credential substring', async () => {
  const marker = 'Q!7';
  const { redactCredential } = await masterTraceContext(marker);
  assert.ok(redactCredential);
  const clean = { projectName: 'daily forecast', tags: ['production'] };
  const affected = { ...clean, projectName: `synthetic label ${marker} suffix` };

  assert.equal(redactCredential(clean), clean);
  assert.ok(redactCredential(affected) === undefined, 'affected metadata must be withheld');
});

it('keeps unrelated trace metadata when a generated key label contains a short credential', async () => {
  const marker = 'master';
  const { redactCredential, keyLabel, keyHash } = await masterTraceContext(marker);
  assert.ok(redactCredential && keyHash);
  const clean = { keyLabel, keyHash, projectName: 'daily forecast' };

  assert.ok(!keyLabel?.includes(marker), 'the optional display label must not contain the credential');
  assert.equal(redactCredential(clean), clean);
});
