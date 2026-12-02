import { createStoreDocumentCodec } from './store-document.js';
// TypeScript gateway store fixed point. The prior Python/Rust vectors
// remain frozen; their old authentication document is refused without rewrite.

import { afterAll, beforeAll, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GatewayError } from '@tokedex/engine';
import { narrowConfigShape } from './parse.js';
import { validateConfig } from './validate-config.js';

// Repo root: config → src → gateway → packages → typescript → <repo>.
const GOLDEN_URL = new URL('../../../../../conformance/vectors/ts-compiled/config-store/store-v2.json', import.meta.url);
// The FROZEN pre-verifier document: plaintext `server.masterKey`, `server.basicAuth`.
// It is no longer regenerated; TypeScript refuses this shape while Python and
// Rust retain it as migration input.
const LEGACY_URL = new URL('../../../../../conformance/vectors/config-store/store.json', import.meta.url);

interface Golden {
  readonly stored: { readonly config: Record<string, unknown> };
  readonly expected: {
    readonly virtualKeys: unknown;
    readonly upstreamErrorMessages: boolean;
    readonly serverPort: number;
    readonly serverMasterKeyVerifier: string;
  };
}

let golden: Golden;
let legacy: { stored: { config: Record<string, unknown>; keys: Record<string, string> } };
let dir: string;

beforeAll(async () => {
  golden = JSON.parse(await readFile(fileURLToPath(GOLDEN_URL), 'utf8')) as Golden;
  legacy = JSON.parse(await readFile(fileURLToPath(LEGACY_URL), 'utf8')) as typeof legacy;
  dir = await mkdtemp(join(tmpdir(), 'aa-gw-store-conformance-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});


describe('config store: TypeScript compiled conformance golden', () => {
  it('narrows + validates the canonical camelCase stored config', () => {
    const config = validateConfig(narrowConfigShape(golden.stored.config, 'config-store-golden'));
    const exp = golden.expected;
    assert.equal(config.server.port, exp.serverPort);
    assert.deepEqual(config.virtualKeys, exp.virtualKeys);
    assert.equal(config.upstreamErrorMessages, exp.upstreamErrorMessages);
    assert.equal(config.server.masterKeyVerifier, exp.serverMasterKeyVerifier);
  });


  // ── The retired shapes are REJECTED, not tolerated ──────────
  it('refuses the frozen legacy document, which has no master key verifier', () => {
    assert.throws(
      () => validateConfig(narrowConfigShape(legacy.stored.config, 'config-store-legacy')),
      /server\.masterKeyVerifier is required/
    );
  });

  it('default reads refuse the entire frozen legacy document without changing its bytes', async () => {
    const path = join(dir, 'legacy.json');
    const original = JSON.stringify(legacy.stored, null, 2);
    await writeFile(path, original);
    await assert.rejects(async () => createStoreDocumentCodec().parse(await readFile(path, 'utf8'), path), /server\.masterKeyVerifier is required/);
    assert.equal(await readFile(path, 'utf8'), original);
  });
});
