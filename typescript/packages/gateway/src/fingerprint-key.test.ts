// The observability key fingerprint must be KEYED, not a bare digest.
//
// The contract allows telemetry to carry the calling
// key's label and hash but never the raw key, and the redaction contract adds
// "never an unsalted token hash". These tests pin the security-relevant half of
// that: keyed, install-scoped, and secret-free — plus the display shape
// consumers slice.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'vitest';
import {
  FINGERPRINT_KEY_ENV,
  FINGERPRINT_KEY_FILE,
  fingerprintWithInstallKey,
  installFingerprintKey,
  resetInstallFingerprintKeyForTests,
} from './fingerprint-key.js';
import { fingerprintSecret } from './observability/observability-recorder.js';
import { openControlEventJournal } from './control-plane/journal/control-event-journal.js';

const JOURNAL_DIR_ENV = 'TOKEDEX_CONTROL_JOURNAL_DIR';
const SECRET = 'sk-live-super-secret-value';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `aa-fp-${prefix}-`));
}

// Point the resolver at a throwaway "install" so the suite never reads or writes
// the developer's real `~/.tokedex`.
function useInstall(dir: string): void {
  delete process.env[FINGERPRINT_KEY_ENV];
  process.env[JOURNAL_DIR_ENV] = dir;
  resetInstallFingerprintKeyForTests();
}

describe('install-local fingerprint key', () => {
  afterEach(() => {
    delete process.env[JOURNAL_DIR_ENV];
    delete process.env[FINGERPRINT_KEY_ENV];
    resetInstallFingerprintKeyForTests();
  });

  it('keeps the "<label>_<16 hex>" display shape consumers slice', async () => {
    useInstall(tempDir('shape'));
    const fp = await fingerprintSecret(SECRET);
    assert.match(fp, /^key_[a-f0-9]{16}$/);
    // `keyLabel` is built as `virtual key ${keyHash.slice(-6)}` — that slice must
    // still be hex, not a truncated label.
    assert.match(fp.slice(-6), /^[a-f0-9]{6}$/);
    assert.equal((await fingerprintSecret(SECRET, 'openai')).startsWith('openai_'), true);
  });


  it('differs across installs for the same secret (no cross-install correlation)', async () => {
    useInstall(tempDir('install-a'));
    const a = await fingerprintSecret(SECRET);
    useInstall(tempDir('install-b'));
    const b = await fingerprintSecret(SECRET);
    assert.notEqual(a, b, 'two installs must not produce a correlatable fingerprint');
  });

  it('is never the unsalted sha256 of the secret (offline verification is the bug)', async () => {
    useInstall(tempDir('unsalted'));
    const unsalted = createHash('sha256').update(SECRET).digest('hex');
    const fp = await fingerprintSecret(SECRET);
    assert.notEqual(fp, `key_${unsalted.slice(0, 16)}`, 'regressed to a bare sha256 prefix');
    assert.equal(fp.includes(unsalted.slice(0, 16)), false);
    // The full-length variant must not leak the digest either.
    assert.equal(fingerprintWithInstallKey(SECRET).includes(unsalted.slice(0, 16)), false);
  });

  it('never emits the raw secret or the key material', async () => {
    const dir = tempDir('leak');
    useInstall(dir);
    const fp = await fingerprintSecret(SECRET);
    const key = installFingerprintKey();
    assert.equal(fp.includes(SECRET), false);
    assert.equal(fp.includes('secret'), false);
    assert.equal(fp.includes(key), false);
    assert.equal(readFileSync(join(dir, FINGERPRINT_KEY_FILE), 'utf8').includes(SECRET), false);
  });

  it('distinct secrets stay distinct', async () => {
    useInstall(tempDir('distinct'));
    assert.notEqual(await fingerprintSecret(SECRET), await fingerprintSecret(`${SECRET}-other`));
  });



  it('shares one key file with the control-event journal', async () => {
    const dir = tempDir('shared');
    useInstall(dir);
    // Observability fingerprints first; the journal must adopt the same key
    // rather than rotating it out from under live telemetry.
    const before = await fingerprintSecret(SECRET);
    const keyBefore = readFileSync(join(dir, FINGERPRINT_KEY_FILE), 'utf8').trim();

    const journal = openControlEventJournal({ dir, writer: false });
    try {
      assert.equal(readFileSync(join(dir, FINGERPRINT_KEY_FILE), 'utf8').trim(), keyBefore);
      // Same key, same primitive ⇒ the journal's full-length HMAC and the
      // truncated telemetry fingerprint agree on their shared prefix.
      assert.equal(journal.fingerprint(SECRET).slice(0, 16), before.slice('key_'.length));
    } finally {
      journal.close();
    }
    assert.equal(await fingerprintSecret(SECRET), before);
  });
});
