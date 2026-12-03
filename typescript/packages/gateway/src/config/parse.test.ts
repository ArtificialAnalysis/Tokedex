import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { narrowConfigShape } from './parse.js';
import { validateAuthConfiguration } from './validate-auth.js';
import { validateConfig } from './validate-config.js';
import { isGatewayError } from '@tokedex/engine';
import { ROOT_ENV } from '../test-env.fixtures.js';

function expectConfigurationError(fn: () => unknown): void {
  try {
    fn();
    assert.fail('expected a GatewayError to be thrown');
  } catch (err) {
    assert.ok(isGatewayError(err), 'thrown value is a GatewayError');
    assert.equal(err.kind, 'Configuration');
  }
}

describe('narrowConfigShape: a missing masterKeyVerifier names the mint path', () => {
  const declarativeShape = (server: Record<string, unknown>): Record<string, unknown> => ({

    server,
  });

  function refusalMessage(server: Record<string, unknown>): string {
    try {
      narrowConfigShape(declarativeShape(server), 'declarative-yaml');
    } catch (err) {
      assert.ok(isGatewayError(err), 'thrown value is a GatewayError');
      assert.equal(err.kind, 'Configuration');
      return err.message;
    }
    assert.fail('expected the narrow to refuse');
  }

  it('a missing verifier is refused with the field, the stored form, and both mint paths', () => {
    const message = refusalMessage({ port: 0 });
    assert.match(message, /server\.masterKeyVerifier is required/);
    assert.match(message, /hmac1:v1:/);
    assert.match(message, /never the key itself/);
    assert.match(message, /wizard/);
    assert.match(message, /computeMasterKeyVerifier/);
    assert.match(message, /@tokedex\/gateway/);
  });


  it('a valid verifier still narrows through unchanged', () => {
    const verifier = computeMasterKeyVerifier('k', ROOT_ENV);
    const cfg = narrowConfigShape(declarativeShape({ port: 0, masterKeyVerifier: verifier }), 'declarative-yaml');
    assert.equal(cfg.server.masterKeyVerifier, verifier);
  });

});

describe('upstreamErrorMessages', () => {
  const shape = (extra: Record<string, unknown>): Record<string, unknown> => ({

    server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('k', ROOT_ENV) },
    ...extra,
  });

  it('narrows a boolean and leaves an absent value absent (the app defaults it on)', () => {
    assert.equal(narrowConfigShape(shape({ upstreamErrorMessages: false }), 'test').upstreamErrorMessages, false);
    assert.equal('upstreamErrorMessages' in narrowConfigShape(shape({}), 'test'), false);
  });

  it('refuses a non-boolean on both the declarative and the typed path', () => {
    assert.throws(() => narrowConfigShape(shape({ upstreamErrorMessages: 'yes' }), 'test'), /upstreamErrorMessages/);
    const typed = narrowConfigShape(shape({}), 'test');
    assert.throws(() => validateConfig({ ...typed, upstreamErrorMessages: 'yes' as never }), /upstreamErrorMessages must be a boolean/);
  });

  it('refuses a near-miss spelling rather than leaving pass-through on', () => {
    for (const key of ['upstream_error_messages', 'upstreamErrorMessage', 'UpstreamErrorMessages', 'upstream-error-message']) {
      assert.throws(
        () => narrowConfigShape(shape({ [key]: false }), 'test'),
        (err: unknown) => err instanceof Error && err.message.includes(`unknown key "${key}"`) && err.message.includes('did you mean "upstreamErrorMessages"'),
        key,
      );
    }
  });

});

describe('virtual key model scopes', () => {
  const server = { port: 0, masterKeyVerifier: computeMasterKeyVerifier('fixture-master', ROOT_ENV) };
  const key = { keyId: 'fixture-id', verifier: 'fixture-verifier' };

  it('rejects malformed scopes in declarative configuration and embedding', () => {
    for (const allowedModels of [null, false, 'fixture/model', { model: 'fixture/model' }, [null]]) {
      const config = { server, virtualKeys: [{ ...key, allowedModels }] };
      assert.throws(() => narrowConfigShape(config, 'fixture'), /virtualKeys\[\]\.allowedModels/u);
      assert.throws(() => validateAuthConfiguration({ ...config, virtualKeys: [{ ...key, allowedModels: allowedModels as never }] }), /virtualKeys\[\]\.allowedModels/u);
    }
  });

  it('preserves an omitted scope, an empty scope, and an explicit allow-list', () => {
    const virtualKeys = [key, { ...key, allowedModels: [] }, { ...key, allowedModels: ['fixture/model'] }];
    assert.deepEqual(narrowConfigShape({ server, virtualKeys }, 'fixture').virtualKeys, virtualKeys);
  });
});
