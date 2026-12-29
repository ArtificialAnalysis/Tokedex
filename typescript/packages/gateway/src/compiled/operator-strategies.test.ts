import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { compiledStrategyTree, type StrategyTree, type ModelMetadataArtifact, TenantConfigurationSchema, sealArtifact} from '@tokedex/provider-configuration';
import { createAdminConfiguration, narrowAdminAliases, narrowAdminModelGroup } from './admin-configuration.js';
import type { AdminIntent, AdminModelGroup } from './admin-intent.js';
import { initializeAdminState, prepareAdminAliasEdit, prepareAdminUpdate } from './admin-lifecycle.js';
import { checkAdminStrategyChanges } from './admin-model-groups.js';
import { compactAdminAuthority } from './admin-authoring.fixtures.js';
import { compileStoredAuthoring } from './authoring.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import type { StoreState } from '../config/store-state.js';
import { testModelId } from '../../../provider-configuration/src/model-group-coverage.fixtures.js';

const installed = compactAdminAuthority(['openai-fixture-openai-chat-none-tools-chat', 'openai-fixture-openai-responses-native-chat']);
const program: StrategyTree = {
  language: 'strategy-tree.v1', strategy: { pipeline: [{ filter: { intelligence: { '>=': 0 } } }, { sort: [{ intelligence: 'desc' }] }] },
  facts: { intelligence: { metric: 'aa-intelligence-index.v5' } },
  maximumNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'],
};
const group: AdminModelGroup = {
  strategy: { operator: 'measured' },
  members: [{ sourceGroupIds: { 'openai.chat-completions': 'openai-fixture-openai-chat-none-tools-chat' }, rankingVariantId: 'high' },
    { sourceGroupIds: { 'openai.chat-completions': 'openai-fixture-openai-responses-native-chat' }, rankingVariantId: 'high' }],
  maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'], enabled: true, listed: true,
};
function intent(tree = program): AdminIntent {
  return { sourceEdits: {}, addresses: { 'openai.chat-completions': { 'team/measured': { target: { modelGroupId: 'team' }, replaces: null } } },
    modelGroups: { team: group }, modelGroupStrategies: { measured: tree } };
}
const blank: StoreState = { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('operator-test-master', testEnv()) } } };

describe('operator strategy persistence boundary', () => {
  it('round-trips the clean reference union, stored definition and compiled strategy source', () => {
    const aliases = narrowAdminAliases(JSON.parse(JSON.stringify(intent())));
    assert.deepEqual(aliases, intent());
    const state = initializeAdminState(blank, installed, aliases);
    assert.deepEqual(state.adminConfiguration?.aliases.modelGroupStrategies, { measured: program });
    assert.deepEqual(state.adminConfiguration?.aliases.modelGroups?.['team']?.strategy, { operator: 'measured' });
    const compiled = validateCompiledProviderConfiguration(compileStoredAuthoring(state.compiledAuthoring));
    const served = compiled.modelGroups!.find((entry) => entry.publicModelId === 'team/measured')!;
    assert.equal(served.strategySource, 'operator');
    assert.equal(served.modelGroupStrategy.language, 'strategy-tree.v1');
    assert.deepEqual(compiledStrategyTree(served.modelGroupStrategy), program);
    assert.deepEqual(createAdminConfiguration(installed.authoring, aliases).compiled, compiled);
    assert.throws(() => narrowAdminModelGroup({ ...group, strategy: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } }));
    assert.throws(() => narrowAdminModelGroup({ ...group, strategy: { ...group.strategy, reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } } }));
  });

  it('refuses writes with no qualifying member, unknown metrics, widened policy or a reviewed namespace', () => {
    const empty: AdminIntent = { sourceEdits: {}, addresses: {} };
    const noMembers: StrategyTree = { ...program, strategy: { pipeline: [{ filter: { intelligence: { '>': 100 } } }] } };
    assert.throws(() => checkAdminStrategyChanges(installed.authoring, empty, intent(noMembers)), /no qualifying member/);
    assert.throws(() => checkAdminStrategyChanges(installed.authoring, empty, intent({ ...program, facts: { intelligence: { metric: 'unpublished.v1' } } })), /unknown-metric/);
    assert.throws(() => checkAdminStrategyChanges(installed.authoring, empty, { ...intent(), modelGroups: { team: { ...group, maxRequestNativeAttempts: 3 } } }), /attempt budget exceeds/);
    assert.throws(() => checkAdminStrategyChanges(installed.authoring, empty, { ...intent(), modelGroups: { team: { ...group, fallbackEligibleFailureClasses: ['rate-limited'] } } }), /outside strategy/);
    assert.throws(() => checkAdminStrategyChanges(installed.authoring, empty, { ...intent(), modelGroupStrategies: { 'model-group.ordered.v1': program } }), /reviewed namespace/);
  });


  it('refuses deletion of an in-use definition, including an unaddressed ModelGroup', () => {
    for (const addressed of [false, true]) {
      const aliases = { ...intent(), ...(addressed ? {} : { addresses: {} }) };
      const state = initializeAdminState(blank, installed, aliases);
      const { modelGroupStrategies: _removed, ...removed } = aliases;
      assert.throws(() => prepareAdminAliasEdit(state, installed, removed), /unknown operator strategy/);
      assert.deepEqual(state.adminConfiguration?.aliases.modelGroupStrategies, { measured: program });
    }
  });


  it('permits an unrelated edit without revalidating an unchanged strategy after its metric is withdrawn', () => {
    const { revision: _revision, contentDigest: _digest, modelGroups: _groups, ...tenant } = TenantConfigurationSchema.parse(installed.authoring.tenantConfiguration);
    const initial = { ...installed, authoring: { ...installed.authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', tenant) } };
    const aliases: AdminIntent = { sourceEdits: {}, addresses: {}, modelGroupStrategies: { spare: program } };
    const state = initializeAdminState(blank, initial, aliases);
    const { modelMetadata: _metadata, ...authoring } = initial.authoring;
    const withdrawn = { ...initial, authoring };
    const updated = prepareAdminUpdate(state, withdrawn).candidate;
    const edit = { ...aliases, sourceEdits: { 'openai-fixture-openai-chat-none-tools-chat': { listed: false } } };
    const candidate = prepareAdminAliasEdit(updated, withdrawn, edit);
    assert.deepEqual(candidate.adminConfiguration!.aliases, edit);
    assert.deepEqual(candidate.adminConfiguration!.aliases.modelGroupStrategies, { spare: program });
    assert.throws(() => prepareAdminAliasEdit(candidate, withdrawn, { ...edit,
      modelGroupStrategies: { spare: { ...program, facts: { intelligence: { metric: 'another-unpublished.v1' } } } },
    }), /unknown-metric/);
  });

  it('preserves operator intent across catalogue metadata loss, warns, and permits unrelated edits', () => {
    const state = initializeAdminState(blank, installed, intent());
    const { revision: _revision, contentDigest: _digest, ...metadata } = installed.authoring.modelMetadata as ModelMetadataArtifact;
    const withdrawn = sealArtifact('model-metadata.v3', { ...metadata, models: metadata.models.map((entry) =>
      ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native'].map(testModelId).includes(entry.modelId) ? { ...entry, variants: entry.variants.filter((variant) => variant.variantId !== 'high') } : entry) });
    const changed = { ...installed, authoring: { ...installed.authoring, modelMetadata: withdrawn } };
    const preview = prepareAdminUpdate(state, changed);
    assert.ok(preview.review.disabled.some((entry) => entry.id.startsWith('team') && entry.kind === 'model-group'));
    assert.deepEqual(preview.candidate.adminConfiguration?.aliases.modelGroupStrategies, { measured: program });
    checkAdminStrategyChanges(changed.authoring, intent(), { ...intent(), sourceEdits: { 'openai-fixture-openai-chat-none-tools-chat': { listed: false } } });
  });
});
