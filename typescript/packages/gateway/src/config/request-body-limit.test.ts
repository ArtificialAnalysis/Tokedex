import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { COMPILED_CONFIG_SCHEMA_VERSION, narrowCompiledConfigFile } from '../compiled/config-file.js';
import { ROOT_ENV } from '../test-env.fixtures.js';
import { narrowConfigShape } from './parse.js';
import { DEFAULT_MAX_REQUEST_BYTES, MAX_REQUEST_BYTES_ENV, resolveMaxRequestBytes } from './request-body-limit.js';
import { validateConfig } from './validate-config.js';

const verifier = computeMasterKeyVerifier('body-limit-master', ROOT_ENV);
const server = (extra: Record<string, unknown>) => ({ port: 0, masterKeyVerifier: verifier, ...extra });
// Each refused as a setting: zero would lift the cap, the rest are not byte counts.
const INVALID = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Infinity, '1048576', null, true];

describe('resolveMaxRequestBytes', () => {
  it('takes the environment over the config, and the config over the 12 MB default', () => {
    // An 8 MiB file inline, 11,184,812 bytes of base64, fits with room to spare.
    assert.equal(DEFAULT_MAX_REQUEST_BYTES, 12_000_000);
    assert.equal(resolveMaxRequestBytes({}, undefined), DEFAULT_MAX_REQUEST_BYTES);
    assert.equal(resolveMaxRequestBytes({}, 2048), 2048);
    assert.equal(resolveMaxRequestBytes({ [MAX_REQUEST_BYTES_ENV]: '4096' }, 2048), 4096);
    assert.equal(resolveMaxRequestBytes({ [MAX_REQUEST_BYTES_ENV]: ' 33554432\n' }, undefined), 32 * 1024 * 1024);
  });

  it('treats a blank variable as unset, as an unexpanded compose ${VAR} is', () => {
    assert.equal(resolveMaxRequestBytes({ [MAX_REQUEST_BYTES_ENV]: '' }, 2048), 2048);
    assert.equal(resolveMaxRequestBytes({ [MAX_REQUEST_BYTES_ENV]: '  ' }, undefined), DEFAULT_MAX_REQUEST_BYTES);
  });

  it('refuses anything but a positive whole number of bytes, so the variable cannot lift the cap', () => {
    for (const raw of ['0', '00', '-1', '1.5', '1e7', '10MiB', '0x400', '9007199254740992', 'unlimited']) {
      assert.throws(() => resolveMaxRequestBytes({ [MAX_REQUEST_BYTES_ENV]: raw }, 2048), (error: Error & { kind?: string }) => {
        assert.equal(error.kind, 'Configuration');
        assert.equal(error.message, 'TOKEDEX_MAX_REQUEST_BYTES must be a positive whole number of bytes');
        return true;
      }, raw);
    }
  });
});

describe('server.maxRequestBytes', () => {
  it('round-trips through the store and the declarative file, and stays absent when unset', () => {
    assert.equal(validateConfig(narrowConfigShape({ server: server({ maxRequestBytes: 2048 }) }, 'store')).server.maxRequestBytes, 2048);
    assert.equal('maxRequestBytes' in narrowConfigShape({ server: server({}) }, 'store').server, false);
    const file = narrowCompiledConfigFile({ schemaVersion: COMPILED_CONFIG_SCHEMA_VERSION, server: server({ maxRequestBytes: 2048 }) }, 'gateway.yaml');
    assert.equal(file.server.maxRequestBytes, 2048);
  });

  it('refuses anything but a positive safe integer in either form', () => {
    for (const value of INVALID) {
      const label = String(value);
      assert.throws(() => narrowConfigShape({ server: server({ maxRequestBytes: value }) }, 'store'),
        /config: server\.maxRequestBytes must be a positive whole number of bytes/, label);
      assert.throws(
        () => narrowCompiledConfigFile({ schemaVersion: COMPILED_CONFIG_SCHEMA_VERSION, server: server({ maxRequestBytes: value }) }, 'gateway.yaml'),
        /config: server\.maxRequestBytes must be a positive whole number of bytes/, label);
    }
  });
});
