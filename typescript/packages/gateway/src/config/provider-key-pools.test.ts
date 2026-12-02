import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { PROVIDER_DESCRIPTORS } from '@tokedex/engine';
import { seededEntityId } from '../access/contract/ids.js';
import { DEFAULT_WORKSPACE_ID } from '../access/workspaces/model.js';
import { createProviderKeyPoolResolver, narrowProviderKeyPools, providerKeyPoolSealNotices, type ProviderKeyPools } from './provider-key-pools.js';

const red = seededEntityId('ws', 1);
const blue = seededEntityId('ws', 2);
const absent = seededEntityId('ws', 3);
const deployments = [{ credentialResolverRef: { kind: 'environment' as const, reference: 'FIXTURE_SLOT' } }];
const entry = (id: string, availability: 'global' | string[] = 'global', enabled = true) => ({
  id, label: id, availability, enabled, healthGeneration: 2, secret: { environment: 'FIXTURE_SECRET' }, tags: ['reporting'],
});
const manifest = (entries = [entry('global')]) => ({
  slots: [{ slot: 'FIXTURE_SLOT', entries }],
  workspaces: [{ id: DEFAULT_WORKSPACE_ID }, { id: red }, { id: blue, providerKeyFallback: 'global' }],
});
const noRead = () => { throw new Error('credential read during metadata selection'); };
const request = (workspaceId: string | undefined) => ({ slot: 'FIXTURE_SLOT', workspaceId, authorizer: noRead });
const ambient = { candidateId: 'ambient', origin: 'environment' as const, healthGeneration: 0, enabled: true as const, authorizer: noRead };

describe('dormant provider key pool manifest', () => {
  it('recognizes an alias-only retained seal but never redirects a custom slot to a default alias', () => {
    const descriptor = Object.values(PROVIDER_DESCRIPTORS).find((provider) => (provider.defaultEnvVarAliases?.length ?? 0) > 0)!;
    assert.ok(descriptor);
    const alias = descriptor.defaultEnvVarAliases![0]!;
    const slot = descriptor.defaultEnvVar;
    const providerId = Object.entries(PROVIDER_DESCRIPTORS).find(([, provider]) => provider === descriptor)![0];
    const input = { ...manifest(), slots: [{ slot, entries: [entry('global')] }] };
    assert.equal(providerKeyPoolSealNotices(input, [{ providerId, credentialResolverRef: { kind: 'environment', reference: slot } }], new Set([alias])).length, 1);
    assert.deepEqual(providerKeyPoolSealNotices(manifest(), [{ providerId, ...deployments[0]! }], new Set([alias])), []);
  });

  it('reports one safe retained-seal notice per configured slot without reading stored values', () => {
    const bound = deployments.map((deployment) => ({ ...deployment, providerId: 'fixture-provider' }));
    const stored = { FIXTURE_SLOT: 'synthetic-sealed-ciphertext', UNPOOLED_SLOT: 'synthetic-unrelated-ciphertext' };
    const before = structuredClone(stored);
    assert.deepEqual(providerKeyPoolSealNotices(manifest(), [...bound, ...bound], new Set(Object.keys(stored))), [
      'Provider key pool slot FIXTURE_SLOT (fixture-provider): retained seal unused while configured.',
    ]);
    assert.deepEqual(stored, before);
    assert.deepEqual(providerKeyPoolSealNotices(manifest(), bound, new Set(['UNPOOLED_SLOT'])), []);
    assert.deepEqual(providerKeyPoolSealNotices({ slots: [], workspaces: [{ id: DEFAULT_WORKSPACE_ID }] }, bound, new Set(Object.keys(stored))), []);
  });


  it('defaults to fill-first and no fallback, preserving generations and declared order without reading credentials', () => {
    const resolve = createProviderKeyPoolResolver(manifest([entry('second'), entry('first')]), deployments);
    const selected = resolve(request(DEFAULT_WORKSPACE_ID));
    assert.equal(selected.strategy, 'fill-first');
    assert.equal(selected.pooled, true);
    assert.deepEqual(selected.candidates.map(({ candidateId, healthGeneration, origin }) => ({ candidateId, healthGeneration, origin })), [
      { candidateId: 'second', healthGeneration: 2, origin: 'global' },
      { candidateId: 'first', healthGeneration: 2, origin: 'global' },
    ]);
    assert.equal(narrowProviderKeyPools(manifest()).workspaces[0]!.providerKeyFallback, 'none');
    assert.equal(createProviderKeyPoolResolver(manifest(), deployments)(request(red)).pooled, false);
  });


  it('suppresses the environment for disabled global entries but not entries naming only another workspace', () => {
    const global = createProviderKeyPoolResolver(manifest([entry('global', 'global', false)]), deployments);
    assert.deepEqual(global({ ...request(DEFAULT_WORKSPACE_ID), environmentCandidate: ambient }).candidates.map((key) => key.candidateId), ['global']);
    assert.equal(global({ ...request(DEFAULT_WORKSPACE_ID), environmentCandidate: ambient }).pooled, false);
    const own = createProviderKeyPoolResolver(manifest([entry('own', [red, blue], false)]), deployments);
    assert.deepEqual(own({ ...request(DEFAULT_WORKSPACE_ID), environmentCandidate: ambient }).candidates.map((key) => key.origin), ['environment']);
    assert.deepEqual(own({ ...request(red), environmentCandidate: ambient }).candidates.map((key) => key.candidateId), ['own']);
    assert.deepEqual(own({ ...request(blue), environmentCandidate: ambient }).candidates.map((key) => key.candidateId), ['own', 'ambient']);
    assert.equal(own({ ...request(DEFAULT_WORKSPACE_ID), environmentCandidate: ambient }).pooled, true);
    assert.deepEqual(own(request(DEFAULT_WORKSPACE_ID)).candidates, []);
  });

  it('refuses invalid fallback identities rather than silently choosing a source', () => {
    const resolve = createProviderKeyPoolResolver(manifest([entry('own', [red])]), deployments);
    assert.throws(() => resolve({ ...request(DEFAULT_WORKSPACE_ID), environmentCandidate: { ...ambient, candidateId: 'own' } }), /environment candidate identity/u);
    assert.throws(() => resolve({ ...request(DEFAULT_WORKSPACE_ID), environmentCandidate: { ...ambient, healthGeneration: 1 } }), /environment candidate identity/u);
    assert.throws(() => resolve({ ...request(red), slot: 'UNKNOWN_SLOT' }), /no explicit pool/u);
  });

  it('reads account binding only from compiled slot facts, including another deployment sharing the slot', () => {
    const accountBound = [...deployments, {
      ...deployments[0]!,
      slots: { resource: { kind: 'host-label' as const, pattern: '^[a-z]+$' } },
      slotResolverRefs: { resource: { kind: 'environment' as const, reference: 'FIXTURE_RESOURCE' } },
    }];
    assert.doesNotThrow(() => createProviderKeyPoolResolver(manifest(), accountBound));
    assert.throws(() => createProviderKeyPoolResolver(manifest([entry('one'), entry('two', 'global', false)]), accountBound), /account-bound/u);
    assert.throws(() => createProviderKeyPoolResolver(manifest([entry('own', [red])]), accountBound), /account-bound/u);
    assert.throws(() => createProviderKeyPoolResolver(manifest(), []), /compiled credential reference/u);
  });

  it('rejects malformed, ambiguous and secret-bearing metadata without echoing it', () => {
    const edits: ((value: ProviderKeyPools) => unknown)[] = [
      (value) => ({ ...value, inlineSecret: 'synthetic-private-value' }),
      (value) => ({ ...value, slots: [{ ...value.slots[0]!, strategy: 'random' }] }),
      (value) => ({ ...value, slots: [{ ...value.slots[0]!, entries: [] }] }),
      (value) => ({ ...value, slots: [...value.slots, value.slots[0]!] }),
      (value) => ({ ...value, workspaces: [...value.workspaces, value.workspaces[0]!] }),
      (value) => ({ ...value, slots: [{ ...value.slots[0]!, entries: [entry('duplicate'), entry('duplicate')] }] }),
      ...[
        { id: '' }, { id: 'bad/id' }, { enabled: 'true' }, { healthGeneration: -1 }, { healthGeneration: 0.5 },
        { healthGeneration: Number.MAX_SAFE_INTEGER + 1 }, { availability: [] }, { availability: [absent] },
        { availability: [red, red] }, { secret: { value: 'synthetic-private-value' } },
        { secret: { environment: 'TOKEDEX_MASTER_KEY' } }, { secret: { file: '/not-supported' } },
      ].map((edit) => (value: ProviderKeyPools) => ({ ...value, slots: [{ ...value.slots[0]!, entries: [{ ...entry('one'), ...edit }] }] })),
    ];
    for (const edit of edits) assert.throws(() => narrowProviderKeyPools(edit(narrowProviderKeyPools(manifest()))), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes('synthetic-private-value'));
      return true;
    });
  });

  it('snapshots input metadata and retains rotate without reading or constructing an authorizer', () => {
    const input = narrowProviderKeyPools(manifest());
    input.slots[0]!.strategy = 'rotate';
    const resolve = createProviderKeyPoolResolver(input, deployments);
    input.slots[0]!.entries[0]!.id = 'changed-after-validation';
    const selected = resolve(request(DEFAULT_WORKSPACE_ID));
    assert.equal(selected.strategy, 'rotate');
    assert.equal(selected.candidates[0]!.candidateId, 'global');
  });

  it('accepts dedicated pool references only in their own environment namespace', () => {
    const pool = { id: 'self-hosted', baseUrl: 'https://fixture.invalid/private-path', protocol: 'openai.chat-completions', entries: [
      { ...entry('custom-first'), secret: { environment: 'AA_OPERATOR_KEY_FIXTURE' } },
    ] };
    const input = { ...manifest(), customPools: [pool] };
    const admitted = narrowProviderKeyPools(input);
    assert.equal(admitted.customPools?.[0]?.strategy, 'fill-first');
    const shared = { ...entry('reviewed'), secret: pool.entries[0]!.secret };
    assert.throws(() => narrowProviderKeyPools({ ...manifest([shared]), customPools: [pool] }), /require dedicated/u);
    assert.throws(() => narrowProviderKeyPools({ ...input, customPools: [{ ...pool, entries: [entry('custom-first')] }] }), /require dedicated/u);
    assert.throws(() => narrowProviderKeyPools({ ...input, customPools: [pool, pool] }), /duplicate custom pool id/u);
    assert.throws(() => narrowProviderKeyPools({ ...input, customPools: [{ ...pool, entries: [{ ...pool.entries[0], secret: { custody: 'AA_OPERATOR_KEY_FIXTURE' } }] }] }), /invalid manifest shape/u);
  });
});
