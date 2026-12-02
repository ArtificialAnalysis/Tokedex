// The tier ladder, tested for the property that matters most: EVERY way of
// getting it wrong is a hard error, and NO way of getting it wrong silently
// produces a working-but-different tier. A test that only checked the happy path
// would pass just as well against the exact defect this module exists to prevent.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileKeyWrapper, KEK_FILE_NAME } from '@tokedex/credential-envelope-file';
import {
  createKekKeyWrapper,
  resolveKekCustody,
  DEFAULT_KEK_CUSTODY_TIER,
  KEK_CUSTODY_ENV,
  KEK_CUSTODY_TIERS,
  KEK_DIR_ENV,
  KEK_KMS_KEY_ID_ENV,
  KEK_KMS_VERSION_ENV,
  KekCustodyConfigError,
  type Env,
} from './kek-custody.js';
import { formatKekCustodyLine } from '../cli-output.js';

const AWS_CREDS: Env = { AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
const KEY_ARN = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';

function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `tokedex-kek-custody-${label}-`));
}

describe('resolveKekCustody — the default', () => {
  it('is `file`, with no configuration at all', () => {
    const resolution = resolveKekCustody({});
    assert.equal(resolution.tier, 'file');
    assert.equal(resolution.tier, DEFAULT_KEK_CUSTODY_TIER);
    assert.equal(resolution.source, 'default');
    assert.match(resolution.location, new RegExp(`${KEK_FILE_NAME}$`));
  });

  it('treats an unset and an EMPTY variable the same — an unexpanded ${VAR} is not a misconfiguration', () => {
    for (const raw of ['', '   ']) {
      const resolution = resolveKekCustody({ [KEK_CUSTODY_ENV]: raw });
      assert.equal(resolution.tier, 'file');
      assert.equal(resolution.source, 'default');
    }
  });



  it('does not create anything — resolution is pure', () => {
    const dir = tempDir('pure');
    resolveKekCustody({ [KEK_DIR_ENV]: dir });
    assert.equal(existsSync(join(dir, KEK_FILE_NAME)), false);
  });
});

describe('resolveKekCustody — misconfiguration is ALWAYS fatal', () => {
  it('rejects a tier that is not on the ladder, and names the ladder', () => {
    for (const value of ['aws', 'vault', 'none', 'memory', 'in-memory', 'FILE ']) {
      if (KEK_CUSTODY_TIERS.some((tier) => tier === value.trim().toLowerCase())) continue;
      assert.throws(() => resolveKekCustody({ [KEK_CUSTODY_ENV]: value }), KekCustodyConfigError, `expected ${value} to be refused`);
    }
    assert.throws(
      () => resolveKekCustody({ [KEK_CUSTODY_ENV]: 'vault' }),
      (error: unknown) => {
        assert.match((error as Error).message, /file, passphrase, keychain, kms/);
        return true;
      }
    );
  });

  it('refuses `passphrase` and `keychain` rather than quietly using `file`', () => {
    // THE test for this module. An operator who asked for a key that is not on
    // disk must not silently be handed one that is.
    for (const tier of ['passphrase', 'keychain']) {
      assert.throws(
        () => resolveKekCustody({ [KEK_CUSTODY_ENV]: tier }),
        (error: unknown) => {
          assert.equal(error instanceof KekCustodyConfigError, true);
          assert.match((error as Error).message, /not implemented yet/);
          assert.match((error as Error).message, /will NOT fall back/);
          return true;
        }
      );
      assert.throws(() => createKekKeyWrapper({ [KEK_CUSTODY_ENV]: tier }), KekCustodyConfigError);
    }
  });

  it('refuses `kms` without a key id — the same rule KMS_MODE=aws already enforces', () => {
    for (const env of [{}, { [KEK_KMS_KEY_ID_ENV]: '' }, { [KEK_KMS_KEY_ID_ENV]: '  ' }]) {
      assert.throws(
        () => resolveKekCustody({ [KEK_CUSTODY_ENV]: 'kms', ...env }),
        (error: unknown) => {
          assert.equal(error instanceof KekCustodyConfigError, true);
          assert.match((error as Error).message, new RegExp(KEK_KMS_KEY_ID_ENV));
          return true;
        }
      );
    }
  });

  it('refuses `kms` without AWS credentials, at construction rather than at the first 403', () => {
    const env: Env = { [KEK_CUSTODY_ENV]: 'kms', [KEK_KMS_KEY_ID_ENV]: KEY_ARN };
    // Resolution succeeds — the tier and the key are configured…
    assert.equal(resolveKekCustody(env).tier, 'kms');
    // …but building the wrapper without credentials does not.
    assert.throws(() => createKekKeyWrapper(env), KekCustodyConfigError);
  });

  it('refuses a non-integer KMS rotation generation', () => {
    const base: Env = { [KEK_CUSTODY_ENV]: 'kms', [KEK_KMS_KEY_ID_ENV]: KEY_ARN, ...AWS_CREDS };
    for (const version of ['0', '-1', '1.5', 'two', '']) {
      if (version === '') continue; // empty means "unset" → defaults to 1
      assert.throws(() => createKekKeyWrapper({ ...base, [KEK_KMS_VERSION_ENV]: version }), KekCustodyConfigError, `expected ${version} to be refused`);
    }
  });

  it('every error explains that it is refusing rather than degrading', () => {
    assert.throws(
      () => resolveKekCustody({ [KEK_CUSTODY_ENV]: 'vault' }),
      (error: unknown) => {
        assert.match((error as Error).message, /refusing to start rather than quietly using a different tier/);
        return true;
      }
    );
  });
});

describe('createKekKeyWrapper', () => {

  it('builds an AWS wrapper on the kms tier without contacting anything', () => {
    const wrapper = createKekKeyWrapper({ [KEK_CUSTODY_ENV]: 'kms', [KEK_KMS_KEY_ID_ENV]: KEY_ARN, ...AWS_CREDS });
    assert.equal(wrapper instanceof FileKeyWrapper, false);
    assert.equal(typeof wrapper.generateDataKey, 'function');
  });
});

describe('the startup line', () => {

  it('says where a non-default tier came from', () => {
    const line = formatKekCustodyLine(resolveKekCustody({ [KEK_CUSTODY_ENV]: 'kms', [KEK_KMS_KEY_ID_ENV]: KEY_ARN }));
    assert.match(line, new RegExp(`BYOK key custody: kms \\(from ${KEK_CUSTODY_ENV}\\)`));
    assert.match(line, /key: arn:aws:kms:/);
    assert.match(line, /does NOT defend against: an attacker holding IAM credentials/);
  });

  it('carries no key material — only a tier, a pointer, and two sentences', () => {
    const dir = tempDir('no-secrets');
    const wrapper = createKekKeyWrapper({ [KEK_DIR_ENV]: dir }) as FileKeyWrapper;
    const line = formatKekCustodyLine(resolveKekCustody({ [KEK_DIR_ENV]: dir }));
    // The kekId is a non-secret identity, but the KEK bytes must never appear.
    const material = JSON.parse(readFileSync(wrapper.path, 'utf8')) as { generations: Record<string, string> };
    for (const hex of Object.values(material.generations)) assert.equal(line.includes(hex), false);
  });
});
