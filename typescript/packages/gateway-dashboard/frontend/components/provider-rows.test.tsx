import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { KeySource, KeyView } from '../../src/client.js';
import type { ProviderAvailabilityView } from '../../src/user-management/workspaces.js';
import { notUsed, providerOverviewRows, providerTableRows } from './provider-rows.js';

const binding = (name: string, source: KeySource, providers: readonly (readonly [string, string])[]): KeyView => ({
  name,
  source,
  providers: providers.map(([id]) => id),
  providerInfo: providers.map(([id, displayName]) => ({ id, displayName, apiKeyUrl: null })),
});

describe('a workspace reader\'s providers', () => {
  const providers: readonly ProviderAvailabilityView[] = [
    { id: 'fixture-host-d', displayName: 'Delta Fixture', status: 'not_configured', models: 0, callableModels: 0 },
    { id: 'fixture-host-c', displayName: 'Charlie Fixture', status: 'off', models: 2, callableModels: 0 },
    { id: 'fixture-host-b', displayName: 'Bravo Fixture', status: 'connected', models: 1, callableModels: 1 },
    { id: 'fixture-host-a', displayName: 'Alpha Fixture', status: 'not_configured', models: 3, callableModels: 0 },
    { id: 'fixture host/e', displayName: 'Echo Fixture', status: 'connected', models: 4, callableModels: 3 },
  ];


  it('links each count to the Models page filtered to the provider in the workspace, and no count of none', () => {
    const rows = new Map(providerOverviewRows(providers, 'Fixture place', 'ws_fixture').map((row) => [row.id, row]));
    assert.equal(rows.get('fixture-host-b')?.models, 1);
    // What the link lists, and apart from it what the workspace's keys can call: none through a provider off there.
    assert.deepEqual([rows.get('fixture host/e')?.models, rows.get('fixture host/e')?.callable], [4, 3]);
    assert.deepEqual([rows.get('fixture-host-c')?.models, rows.get('fixture-host-c')?.callable], [2, 0]);
    assert.equal(rows.get('fixture-host-b')?.modelsHref, '/models/?provider=fixture-host-b&ws=ws_fixture');
    assert.equal(rows.get('fixture host/e')?.modelsHref, '/models/?provider=fixture+host%2Fe&ws=ws_fixture');
    assert.equal(new URLSearchParams(rows.get('fixture host/e')?.modelsHref?.split('?')[1]).get('provider'), 'fixture host/e');
    assert.equal(rows.get('fixture-host-d')?.modelsHref, null);
  });
});

describe('an administrator\'s Providers table', () => {
  it('shows a companion, Bedrock API key or setting once it is set, and leaves an unset one to its provider\'s key form', () => {
    const bedrock = [['amazon-bedrock', 'Amazon Bedrock']] as const;
    const keys: KeyView[] = [
      binding('AWS_BEDROCK_SECRET_ACCESS_KEY', 'unset', bedrock),
      { ...binding('AWS_BEDROCK_ACCESS_KEY_ID', 'unset', bedrock), fieldOnly: true },
      { ...binding('AWS_BEDROCK_API_KEY', 'store', bedrock), fieldOnly: true },
      { ...binding('AWS_BEDROCK_REGION', 'environment', bedrock), fieldOnly: true },
    ];
    assert.deepEqual(providerTableRows(keys, []).map((row) => row.key).sort(),
      ['AWS_BEDROCK_API_KEY', 'AWS_BEDROCK_REGION', 'AWS_BEDROCK_SECRET_ACCESS_KEY']);
  });

  it('puts the configured first, a key no provider claims after those one does, then by the providers they feed', () => {
    const keys = [
      binding('FIXTURE_UNSET_B', 'unset', [['fixture-host-b', 'Bravo Fixture']]),
      binding('FIXTURE_SPARE', 'store', []),
      binding('FIXTURE_ENV_C', 'environment', [['fixture-host-c', 'Charlie Fixture']]),
      binding('FIXTURE_UNSET_A', 'unset', [['fixture-host-a', 'Alpha Fixture']]),
      binding('FIXTURE_STORED_A', 'store', [['fixture-host-a', 'Alpha Fixture']]),
    ];
    const rows = providerTableRows(keys, []);
    assert.deepEqual(rows.map((row) => [row.key, row.name, row.configured]), [
      ['FIXTURE_STORED_A', 'Alpha Fixture', true],
      ['FIXTURE_ENV_C', 'Charlie Fixture', true],
      ['FIXTURE_SPARE', 'Unmapped', true],
      ['FIXTURE_UNSET_A', 'Alpha Fixture', false],
      ['FIXTURE_UNSET_B', 'Bravo Fixture', false],
    ]);
    assert.equal(rows[0]?.binding, keys[4], 'each row carries its binding');
    assert.equal(keys[0]?.name, 'FIXTURE_UNSET_B', 'the bindings read are left as they came');
  });


  it('keeps a row for a provider turned off somewhere that no binding names, by the name the gateway gives it', () => {
    const keys = [
      binding('FIXTURE_STORED_B', 'store', [['fixture-host-b', 'Bravo Fixture']]),
      binding('FIXTURE_UNSET_Z', 'unset', [['fixture-host-z', 'Zulu Fixture']]),
    ];
    const names = new Map([['fixture-host-gone', 'Golf Fixture']]);
    const rows = providerTableRows(keys, ['fixture-host-b', 'fixture-host-gone', 'fixture-host-unnamed'], (id) => names.get(id));
    assert.deepEqual(rows.map((row) => [row.key, row.name, row.binding?.name ?? null, row.configured, row.providers]), [
      ['FIXTURE_STORED_B', 'Bravo Fixture', 'FIXTURE_STORED_B', true, [{ id: 'fixture-host-b', name: 'Bravo Fixture', access: true }]],
      ['provider:fixture-host-unnamed', 'fixture-host-unnamed', null, false, [{ id: 'fixture-host-unnamed', name: 'fixture-host-unnamed', access: true }]],
      ['provider:fixture-host-gone', 'Golf Fixture', null, false, [{ id: 'fixture-host-gone', name: 'Golf Fixture', access: true }]],
      ['FIXTURE_UNSET_Z', 'Zulu Fixture', 'FIXTURE_UNSET_Z', false, [{ id: 'fixture-host-z', name: 'Zulu Fixture', access: true }]],
    ]);
    assert.deepEqual(providerTableRows([], []), []);
  });

  it('keeps a row for a provider the selected workspace names that no binding does, such as Custom endpoints, configured when it is connected', () => {
    const keys = [binding('FIXTURE_STORED_B', 'store', [['fixture-host-b', 'Bravo Fixture']])];
    const unbound: readonly ProviderAvailabilityView[] = [
      { id: 'fixture-host-b', displayName: 'Bravo Fixture', status: 'connected', models: 2, callableModels: 2 },
      { id: 'operator', displayName: 'Custom endpoints', status: 'connected', models: 1, callableModels: 1 },
      { id: 'fixture-host-gone', displayName: 'Golf Fixture', status: 'not_configured', models: 0, callableModels: 0 },
    ];
    const names = new Map(unbound.map((provider) => [provider.id, provider.displayName]));
    const rows = providerTableRows(keys, ['fixture-host-gone'], (id) => names.get(id), unbound);
    assert.deepEqual(rows.map((row) => [row.key, row.name, row.binding?.name ?? null, row.configured, row.providers]), [
      ['FIXTURE_STORED_B', 'Bravo Fixture', 'FIXTURE_STORED_B', true, [{ id: 'fixture-host-b', name: 'Bravo Fixture', access: true }]],
      ['provider:operator', 'Custom endpoints', null, true, [{ id: 'operator', name: 'Custom endpoints', access: true }]],
      ['provider:fixture-host-gone', 'Golf Fixture', null, false, [{ id: 'fixture-host-gone', name: 'Golf Fixture', access: true }]],
    ]);
    const off = providerTableRows(keys, ['operator'], (id) => names.get(id), [{ ...unbound[1]!, status: 'off', callableModels: 0 }]);
    assert.deepEqual(off.map((row) => [row.key, row.configured]), [['FIXTURE_STORED_B', true], ['provider:operator', false]], 'one row, whichever names it');
  });
});

describe('a provider that is not ready in a workspace', () => {
  const muted = { text: 'Not configured', tone: 'muted' } as const;
  const key = binding('OPENAI_API_KEY', 'environment', [['openai', 'OpenAI']]);
  const ignored: KeyView = { ...key, warning: 'Not used: OPENAI_WORKLOAD_IDENTITY is set and takes precedence. Remove this key.', ignored: { by: 'OPENAI_WORKLOAD_IDENTITY', what: 'key' } };
  const unusable: KeyView = { ...key, warning: 'OPENAI_WORKLOAD_IDENTITY is not a valid workload identity principal.' };

  it('reads Not used when its credential carries a notice of either tone, and not otherwise', () => {
    // An ignored key's notice is a warning, an unusable principal's an error: both say what to do instead of adding a key.
    assert.equal(notUsed(muted, ignored), true);
    assert.equal(notUsed(muted, unusable), true);
    assert.equal(notUsed(muted, key), false);
    assert.equal(notUsed(muted, null), false);
    assert.equal(notUsed({ text: 'Connected', tone: 'ok' }, ignored), false);
    assert.equal(notUsed(undefined, ignored), false);
  });
});
