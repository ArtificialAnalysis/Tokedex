import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { stringify } from 'yaml';
import { DEFAULT_WORKSPACE_ID } from '../access/workspaces/model.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { ROOT_ENV } from '../test-env.fixtures.js';
import { loadDeclarativeConfig, loadProviderKeyPools } from './load.js';

const VERIFIER = computeMasterKeyVerifier('declarative-master', ROOT_ENV);
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aa-gw-declarative-load-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function file(name: string, contents: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, contents);
  return path;
}

describe('loadDeclarativeConfig: one file, one mode', () => {
  it('loads startup-only pools from JSON and YAML, refusing unreadable files and missing referenced secrets', async () => {
    const manifest = { slots: [{ slot: 'FIXTURE_SLOT', entries: [{
      id: 'one', label: 'One', enabled: true, availability: 'global', healthGeneration: 1,
      secret: { environment: 'FIXTURE_KEY' },
    }] }], workspaces: [{ id: DEFAULT_WORKSPACE_ID }] };
    assert.equal(await loadProviderKeyPools({}), undefined);
    const jsonPath = await file('startup-pools.json', JSON.stringify(manifest));
    const yamlPath = await file('startup-pools.yaml', stringify(manifest));
    const loaded = await loadProviderKeyPools({ TOKEDEX_PROVIDER_KEY_POOLS_FILE: jsonPath, FIXTURE_KEY: 'synthetic-value' });
    assert.deepEqual(loaded, await loadProviderKeyPools({ TOKEDEX_PROVIDER_KEY_POOLS_FILE: yamlPath, FIXTURE_KEY: 'synthetic-value' }));
    await assert.rejects(loadProviderKeyPools({ TOKEDEX_PROVIDER_KEY_POOLS_FILE: jsonPath }), /FIXTURE_KEY is not set/u);
    await assert.rejects(loadProviderKeyPools({ TOKEDEX_PROVIDER_KEY_POOLS_FILE: join(dir, 'missing.yaml') }), /cannot be read/u);
    await assert.rejects(loadProviderKeyPools({ TOKEDEX_PROVIDER_KEY_POOLS_FILE: await file('invalid-pools.json', '{') }), /cannot be read/u);
    await assert.rejects(loadProviderKeyPools({ TOKEDEX_PROVIDER_KEY_POOLS_FILE: await file('wrong-pools.json', '{}') }), /invalid manifest shape/u);
  });

  it('loads identical non-secret pool manifests from YAML and JSON without resolving references', async () => {
    const document = {
      schemaVersion: 'compiled-gateway-config.v2',
      server: { port: 0, masterKeyVerifier: VERIFIER },
      providerKeyPools: {
        slots: [{ slot: 'FIXTURE_SLOT', entries: [{
          id: 'entry-one', label: 'Fixture', enabled: false, availability: [DEFAULT_WORKSPACE_ID], healthGeneration: 0,
          secret: { environment: 'FIXTURE_UNSET_KEY' },
        }] }],
        workspaces: [{ id: DEFAULT_WORKSPACE_ID }],
      },
    };
    const json = await loadDeclarativeConfig(await file('pool.json', JSON.stringify(document)));
    const yaml = await loadDeclarativeConfig(await file('pool.yaml', stringify(document)));
    assert.deepEqual(json, yaml);
    assert.deepEqual(json.file.providerKeyPools, {
      slots: [{ ...document.providerKeyPools.slots[0], strategy: 'fill-first', entries: [{ ...document.providerKeyPools.slots[0]!.entries[0], tags: [] }] }],
      workspaces: [{ id: DEFAULT_WORKSPACE_ID, providerKeyFallback: 'none' }],
    });
  });



  it('reads a compiled file only from YAML or JSON', async () => {
    const path = await file('compiled.mjs', `export default ${JSON.stringify({
      schemaVersion: 'compiled-gateway-config.v2',
      server: { port: 0, masterKeyVerifier: VERIFIER },
    })};\n`);
    await assert.rejects(loadDeclarativeConfig(path), /use \.yaml or \.json/);
  });
});
