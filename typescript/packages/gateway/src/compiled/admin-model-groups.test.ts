import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { memberOnlyGroupId, reviewedStrategyTree, sealArtifact, type ModelGroup } from '@tokedex/provider-configuration';
import {
  AdminIntentError,
  AdminModelGroupAddressError,
  AdminReferencedGroupError,
  createAdminConfiguration,
  adminAddressTable,
  operatorModelGroupId,
  previewAdminTransition,
} from './admin-configuration.js';
import type { AdminAddressEntry, AdminIntent, AdminModelGroup } from './admin-intent.js';
import { resolveAdminReferences } from './admin-references.js';
import type { CompiledGatewayAuthoring } from './authoring.js';
import { compactAdminAuthoring } from './admin-authoring.fixtures.js';
import { testCatalogueInstalledAuthority } from './installed-authority.fixtures.js';
import { operatorModelGroupContext, previewOperatorModelGroup } from './admin-model-groups.js';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { price, syntheticModelMetadata, testModelId } from '../../../provider-configuration/src/model-group-coverage.fixtures.js';

const { modelGroupStrategyRegistry: STRATEGY_REGISTRY, modelMetadata: MODEL_METADATA } = testCatalogueInstalledAuthority().authoring;

const CHAT = 'openai.chat-completions';
const RESPONSES = 'openai.responses';
const MESSAGES = 'anthropic.messages';
const PRIMARY_CHAT = 'openai-fixture-openai-chat-none-tools-chat';
const PRIMARY_RESPONSES = 'openai-fixture-openai-chat-none-tools-responses';
const SECOND_CHAT = 'openai-chat-fixture-anthropic-manual-budget';
const SECOND_RESPONSES = 'openai-responses-fixture-anthropic-manual-budget';
const TARGET_CHAT = 'openai-fixture-openai-responses-native-chat';
const SECOND_MODEL = 'fixture/fixture-anthropic-manual-budget';
const ORDERED = { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' };

function modelGroupAuthoring(): CompiledGatewayAuthoring {
  return compactAdminAuthoring([
    PRIMARY_CHAT, PRIMARY_RESPONSES, SECOND_CHAT, SECOND_RESPONSES, TARGET_CHAT,
    'anthropic-fixture-openai-responses-native-messages', 'anthropic-fixture-anthropic-manual-budget-alias-messages',
    'openai-chat-fixture-anthropic-fallback-target',
  ], ['aa-cost', 'aa-fast', 'aa-openai-fast', 'aa-quality']);
}

const installed = modelGroupAuthoring();
const plain = createAdminConfiguration(installed);
const modelOf = (groupId: string) => plain.compiled.deploymentGroups.find((group) => group.groupId === groupId)!.canonicalModelId;

function primaryThenSecond(overrides: Partial<AdminModelGroup> = {}): AdminModelGroup {
  return {
    strategy: { reviewed: ORDERED },
    members: [
      { sourceGroupIds: { [CHAT]: PRIMARY_CHAT, [RESPONSES]: PRIMARY_RESPONSES } },
      { sourceGroupIds: { [CHAT]: SECOND_CHAT, [RESPONSES]: SECOND_RESPONSES } },
    ],
    maxRequestNativeAttempts: 2,
    fallbackEligibleFailureClasses: ['rate-limited', 'provider-unavailable'],
    enabled: true,
    listed: true,
    ...overrides,
  };
}

const at = (modelGroupId: string): AdminAddressEntry => ({ target: { modelGroupId }, replaces: null });

function withTeam(addresses: AdminIntent['addresses'], team: AdminModelGroup = primaryThenSecond(), extra: Partial<AdminIntent> = {}): AdminIntent {
  return { sourceEdits: {}, addresses, modelGroups: { team }, ...extra };
}

/** The installed catalogue with its reviewed ModelGroups replaced by one ordered ModelGroup at `aa/fast`, whose members these tests choose. */
function withReviewedFast(): CompiledGatewayAuthoring {
  const { revision: _revision, contentDigest: _digest, ...tenant } = installed.tenantConfiguration as Record<string, unknown>;
  const fast: ModelGroup = {
    modelGroupId: 'fast-group',
    publicModelId: 'aa/fast',
    enabled: true,
    discovery: { listed: true },
    strategyRef: ORDERED,
    maxRequestNativeAttempts: 2,
    fallbackEligibleFailureClasses: ['rate-limited'],
    models: [
      { modelId: modelOf(PRIMARY_CHAT), deploymentGroups: [{ clientDialectId: CHAT, groupId: PRIMARY_CHAT }, { clientDialectId: RESPONSES, groupId: PRIMARY_RESPONSES }] },
      { modelId: modelOf(SECOND_CHAT), deploymentGroups: [{ clientDialectId: CHAT, groupId: SECOND_CHAT }, { clientDialectId: RESPONSES, groupId: SECOND_RESPONSES }] },
    ],
  };
  return {
    ...installed,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, modelGroups: [fast] } as never),
    modelGroupStrategyRegistry: STRATEGY_REGISTRY,
    modelMetadata: MODEL_METADATA,
  };
}

describe('operator ModelGroups in admin configuration', () => {
  it('labels only recognized single sorts, never arbitrary compound metric orders', () => {
    const context = operatorModelGroupContext(installed);
    const cost = context.strategies.find((strategy) => strategy.id === 'model-group.cost.v1')!;
    const tree = reviewedStrategyTree(cost);
    const quality = reviewedStrategyTree(context.strategies.find((strategy) => strategy.id === 'model-group.quality.v1')!);
    const compound = { ...tree, facts: { ...tree.facts, ...quality.facts }, strategy: { pipeline: [{ sort: [{ price: 'asc' as const }, { intelligence: 'desc' as const }] }] } };
    const reversed = { ...tree, strategy: { pipeline: [{ sort: [{ price: 'desc' as const }] }] } };
    const configured = { ...context, operatorStrategies: { compound, reversed } };
    assert.equal(previewOperatorModelGroup(context, primaryThenSecond()).selection, 'ordered');
    assert.equal(previewOperatorModelGroup(context, primaryThenSecond({ strategy: { reviewed: { modelGroupStrategyId: cost.id, modelGroupStrategyVersion: cost.version } } })).selection, 'price');
    for (const operator of ['compound', 'reversed'] as const) {
      const preview = previewOperatorModelGroup(configured, primaryThenSecond({ strategy: { operator } }));
      assert.equal(preview.selection, 'custom');
      assert.deepEqual(preview.strategyTree.strategy, configured.operatorStrategies[operator].strategy);
      assert.deepEqual(preview.strategyTree.facts.price, tree.facts.price);
    }
  });

  it('previews and saves price rankings using only authored providers', () => {
    const baseline = compactAdminAuthoring(['fixture-multi-host-chat', PRIMARY_CHAT]);
    const deployments = testCatalogue().compiled.deployments.filter((deployment) => [testModelId('fixture/fixture-multi-host'), modelOf(PRIMARY_CHAT)].includes(deployment.modelId));
    for (const selection of ['router', 'member'] as const) for (const forbiddenPrice of [undefined, price(10, 10)]) {
      const authoring = { ...baseline, modelMetadata: syntheticModelMetadata(Object.fromEntries(deployments.flatMap((deployment) => {
        const value = deployment.providerId === 'deepinfra' ? price(1, 1) : deployment.providerId === 'fireworks' ? forbiddenPrice : price(5, 5);
        return value === undefined ? [] : [[deployment.endpointId, value]];
      }))) };
      const team = primaryThenSecond({ strategy: { reviewed: { ...ORDERED, modelGroupStrategyId: 'model-group.cost.v1' } },
        ...(selection === 'router' ? { providers: ['deepinfra', 'openai'] } : {}), members: [
          { sourceGroupIds: { [CHAT]: 'fixture-multi-host-chat' }, ...(selection === 'member' ? { providers: ['deepinfra'] } : {}) },
          { sourceGroupIds: { [CHAT]: PRIMARY_CHAT } },
        ],
      });
      const preview = previewOperatorModelGroup(operatorModelGroupContext(authoring), team);
      assert.deepEqual(preview.members.map((member) => member.rankingPrice), [1, 5]);
      assert.deepEqual(preview.explanation.members.map((member) => member.outcome), ['ranked', 'ranked']);
      assert.equal(preview.explanation.members[0]!.model, testModelId('fixture/fixture-multi-host'));
      assert.doesNotThrow(() => createAdminConfiguration(authoring, withTeam({ [CHAT]: { 'team-priced': at('team') } }, team)));
    }
  });

  it('saves and previews provider-empty cost intent without misleading missing-price diagnostics', () => {
    const baseline = { ...compactAdminAuthoring([PRIMARY_CHAT, TARGET_CHAT]), modelMetadata: syntheticModelMetadata({}, {}, false) };
    const members = [{ sourceGroupIds: { [CHAT]: PRIMARY_CHAT } }, { sourceGroupIds: { [CHAT]: TARGET_CHAT } }];
    for (const limit of [{ providers: [] }, { members: members.map((member) => ({ ...member, providers: [] })) },
      { providers: ['openai'], members: members.map((member) => ({ ...member, providers: ['anthropic'] })) }]) {
      const team = primaryThenSecond({ members, strategy: { reviewed: { ...ORDERED, modelGroupStrategyId: 'model-group.cost.v1' } }, ...limit });
      assert.deepEqual(previewOperatorModelGroup(operatorModelGroupContext(baseline), team).explanation.members, []);
      assert.doesNotThrow(() => createAdminConfiguration(baseline, withTeam({ [CHAT]: { 'team-denied': at('team') } }, team)));
    }
  });



  it('compiles one ModelGroup per address, over the dialects that address targets', () => {
    const created = createAdminConfiguration(installed, withTeam({
      [CHAT]: { 'team-fb': at('team'), 'team-chat': at('team') },
      [RESPONSES]: { 'team-fb': at('team') },
    }));
    const groups = created.compiled.modelGroups ?? [];
    assert.deepEqual(groups.map((group) => [group.publicModelId, group.modelGroupId, group.clientDialects.map((dialect) => dialect.clientDialectId)]).sort(), [
      ['aa/cost', 'aa-cost', [MESSAGES, CHAT, RESPONSES]],
      ['aa/fast', 'aa-fast', [MESSAGES, CHAT, RESPONSES]],
      ['aa/openai-fast', 'aa-openai-fast', [MESSAGES, CHAT, RESPONSES]],
      ['aa/quality', 'aa-quality', [MESSAGES, CHAT, RESPONSES]],
      ['team-chat', operatorModelGroupId('team', 'team-chat'), [CHAT]],
      ['team-fb', operatorModelGroupId('team', 'team-fb'), [CHAT, RESPONSES]],
    ], 'the reviewed ModelGroups compile beside the operator\'s');
    const fb = groups.find((group) => group.publicModelId === 'team-fb')!;
    assert.deepEqual(fb.clientDialects.find((dialect) => dialect.clientDialectId === CHAT)!.candidates.map((candidate) => candidate.groupId), [PRIMARY_CHAT, SECOND_CHAT]);
    assert.deepEqual(fb.fallbackEligibleFailureClasses, ['rate-limited', 'provider-unavailable']);
    assert.equal(fb.maxRequestNativeAttempts, 2);
    assert.deepEqual(created.compiledAuthoring.modelGroupStrategyRegistry, STRATEGY_REGISTRY);
    assert.match(operatorModelGroupId('team', 'team-fb'), /^admin-mg-[0-9a-f]{21}$/u);
  });

  it('reports broken references and names structural ModelGroup refusals', () => {
    const cases: Array<[string, AdminIntent, RegExp]> = [
      ['a member names no Group on a targeted dialect', withTeam({ [CHAT]: { 'team-fb': at('team') }, [MESSAGES]: { 'team-fb': at('team') } }),
        /ModelGroup "team": member 1 names no Group on anthropic\.messages, which address "team-fb" targets/],
      ['one member mixes models', withTeam({ [CHAT]: { 'team-fb': at('team') }, [RESPONSES]: { 'team-fb': at('team') } }, primaryThenSecond({
        members: [{ sourceGroupIds: { [CHAT]: PRIMARY_CHAT, [RESPONSES]: SECOND_RESPONSES } }, { sourceGroupIds: { [CHAT]: SECOND_CHAT, [RESPONSES]: PRIMARY_RESPONSES } }],
      })), /ModelGroup "team": at "team-fb": member 1 names Groups of different models/],
      ['a member names a Group from another dialect', withTeam({ [CHAT]: { 'team-fb': at('team') } }, primaryThenSecond({
        members: [{ sourceGroupIds: { [CHAT]: PRIMARY_RESPONSES } }, { sourceGroupIds: { [CHAT]: SECOND_CHAT } }],
      })), /ModelGroup "team": at "team-fb": member 1 names "openai-fixture-openai-chat-none-tools-responses" on openai\.chat-completions, which is no reviewed Group on that client dialect/],
      ['a member names a ModelGroup', withTeam({ [CHAT]: { 'team-fb': at('team') } }, primaryThenSecond({
        members: [{ sourceGroupIds: { [CHAT]: 'team' } }, { sourceGroupIds: { [CHAT]: SECOND_CHAT } }],
      })), /member 1 names "team" on openai\.chat-completions, which is no reviewed Group on that client dialect/],
      ['the same model twice', withTeam({ [CHAT]: { 'team-fb': at('team') } }, primaryThenSecond({
        members: [{ sourceGroupIds: { [CHAT]: PRIMARY_CHAT } }, { sourceGroupIds: { [CHAT]: PRIMARY_CHAT } }],
      })), /ModelGroup "team": at "team-fb": .*member/],
      ['an unknown strategy', withTeam({ [CHAT]: { 'team-fb': at('team') } }, primaryThenSecond({ strategy: { reviewed: { modelGroupStrategyId: 'model-group.fastest.v1', modelGroupStrategyVersion: '2.0.0' } } })),
        /ModelGroup "team": at "team-fb": references unknown ModelGroup strategy/],
      ['a budget above capacity', withTeam({ [CHAT]: { 'team-fb': at('team') } }, primaryThenSecond({ maxRequestNativeAttempts: 5 })),
        /ModelGroup "team": at "team-fb": request attempt budget exceeds its strategy or candidate capacity on client dialect openai\.chat-completions/],
      ['an id naming the ModelGroup on one dialect and a Group on another', withTeam({ [CHAT]: { 'team-fb': at('team') }, [MESSAGES]: { 'team-fb': { target: { sourceGroupId: 'anthropic-fixture-openai-responses-native-messages' }, replaces: null } } }),
        /public model id "team-fb" names ModelGroup "team" on openai\.chat-completions but Group "anthropic-fixture-openai-responses-native-messages" on anthropic\.messages/],
      ['two ModelGroups sharing an id', withTeam({ [CHAT]: { 'team-fb': at('team') }, [RESPONSES]: { 'team-fb': at('other') } }, primaryThenSecond(), { modelGroups: { team: primaryThenSecond(), other: primaryThenSecond() } }),
        /names ModelGroup "team" on openai\.chat-completions but ModelGroup "other" on openai\.responses/],
      ['a target that is no operator ModelGroup', { sourceEdits: {}, addresses: { [CHAT]: { 'team-fb': at('missing') } } }, /ModelGroup "missing": is not an operator ModelGroup/],
      ['a listing set on a ModelGroup address', withTeam({ [CHAT]: { 'team-fb': { ...at('team'), listed: false } } }), /takes its listing from the ModelGroup/],
      ['an operator id that is a reviewed Group id', { sourceEdits: {}, addresses: {}, modelGroups: { [TARGET_CHAT]: primaryThenSecond() } }, /uses a reviewed id/],
      ['edits for a ModelGroup the catalogue does not have', { sourceEdits: {}, addresses: {}, modelGroupEdits: { 'fast-group': { enabled: false } } }, /ModelGroup "fast-group": is not a reviewed ModelGroup/],
    ];
    const disabledReferences = new Set(['a member names no Group on a targeted dialect', 'one member mixes models', 'a member names a Group from another dialect',
      'a member names a ModelGroup', 'the same model twice', 'an unknown strategy', 'a target that is no operator ModelGroup',
      'an operator id that is a reviewed Group id', 'edits for a ModelGroup the catalogue does not have']);
    for (const [label, intent, message] of cases) {
      if (disabledReferences.has(label)) {
        const created = createAdminConfiguration(installed, intent);
        assert.deepEqual(created.adminConfiguration.aliases, intent);
        assert.ok(adminAddressTable(installed, intent).problems.length > 0, label);
        for (const problem of resolveAdminReferences(installed, intent).disabled.filter((entry) => entry.kind === 'address')) {
          const slash = problem.id.indexOf('/');
          const dialect = problem.id.slice(0, slash);
          const address = problem.id.slice(slash + 1);
          assert.equal(created.compiled.modelGroups?.some((group) => group.publicModelId === address && group.clientDialects.some((entry) => entry.clientDialectId === dialect)) ?? false, false, label);
        }
      } else assert.throws(() => createAdminConfiguration(installed, intent), (error: unknown) => error instanceof AdminIntentError && message.test(error.message), label);
    }
    assert.ok(new AdminModelGroupAddressError('x', 'y') instanceof AdminIntentError);
  });


  it('keeps a re-pointed or released member reachable through its member-only instance', () => {
    for (const target of [{ sourceGroupId: TARGET_CHAT }, null]) {
      const created = createAdminConfiguration(installed, withTeam({
        [CHAT]: { 'team-fb': at('team'), [SECOND_MODEL]: { target, replaces: SECOND_CHAT } },
      }));
      const instance = memberOnlyGroupId(SECOND_CHAT);
      const memberOnly = created.compiled.deploymentGroups.find((group) => group.groupId === instance);
      assert.equal(memberOnly?.addressable, false, 'the displaced member keeps serving, never at an address');
      assert.equal(memberOnly?.discovery.listed, false);
      assert.deepEqual(memberOnly?.deploymentIds, plain.compiled.deploymentGroups.find((group) => group.groupId === SECOND_CHAT)!.deploymentIds);
      const team = created.compiled.modelGroups!.find((group) => group.publicModelId === 'team-fb')!;
      assert.deepEqual(team.clientDialects[0]!.candidates.map((candidate) => candidate.groupId), [PRIMARY_CHAT, instance]);
      const atSecond = created.compiled.deploymentGroups.filter((group) => group.publicModelId === SECOND_MODEL && group.clientDialectId === CHAT && group.addressable !== false);
      assert.deepEqual(atSecond.map((group) => group.canonicalModelId), target === null ? [] : [modelOf(TARGET_CHAT)], 'the id itself follows its entry');
    }
  });

  it('refuses to disable a Group a ModelGroup uses, naming the ModelGroup', () => {
    assert.throws(
      () => createAdminConfiguration(installed, { ...withTeam({ [CHAT]: { 'team-fb': at('team') } }), sourceEdits: { [SECOND_CHAT]: { enabled: false } } }),
      (error: unknown) => error instanceof AdminReferencedGroupError &&
        /Group "openai-chat-fixture-anthropic-manual-budget" cannot be disabled while ModelGroup "team" uses it/.test(error.message),
    );
    const released = withTeam({ [CHAT]: { 'team-fb': at('team'), [SECOND_MODEL]: { target: null, replaces: SECOND_CHAT } } });
    assert.throws(
      () => createAdminConfiguration(installed, { ...released, sourceEdits: { [SECOND_CHAT]: { enabled: false } } }),
      /Group "openai-chat-fixture-anthropic-manual-budget" cannot be disabled while ModelGroup "team" uses it/,
      'the reviewed id is named even when the member is served by its member-only instance',
    );
  });

  it('shows a re-point as the address changing, never as its member-only instance taking it', () => {
    const before = createAdminConfiguration(installed, withTeam({ [CHAT]: { 'team-fb': at('team') } }));
    const after = createAdminConfiguration(installed, withTeam({ [CHAT]: { 'team-fb': at('team'), [SECOND_MODEL]: { target: { sourceGroupId: TARGET_CHAT }, replaces: SECOND_CHAT } } }));
    const preview = previewAdminTransition({ baseline: before.compiledAuthoring, candidate: after.compiledAuthoring, virtualKeys: [], storeRevision: 'store-state.v2:0:opaque' });
    assert.deepEqual(preview.changed.map((change) => [change.after.publicModelId, change.after.clientDialectId, change.after.groupId]), [[SECOND_MODEL, CHAT, SECOND_CHAT]]);
    assert.deepEqual(preview.added, [], 'the member-only instance is no new exposure');

    const released = createAdminConfiguration(installed, withTeam({ [CHAT]: { 'team-fb': at('team'), [SECOND_MODEL]: { target: null, replaces: SECOND_CHAT } } }));
    const release = previewAdminTransition({ baseline: before.compiledAuthoring, candidate: released.compiledAuthoring, virtualKeys: [], storeRevision: 'store-state.v2:0:opaque' });
    assert.deepEqual(release.removed.map((exposure) => [exposure.publicModelId, exposure.clientDialectId]), [[SECOND_MODEL, CHAT]], 'a released member\'s address is gone, though the member still serves');
    assert.deepEqual(release.changed, []);
  });

});

describe('reviewed ModelGroups in admin configuration', () => {
  const reviewed = withReviewedFast();
  const fastOn = (clientDialectId: string, entry: AdminAddressEntry) => ({ [clientDialectId]: { 'aa/fast': entry } });


  it('refuses to disable a member of reviewed aa/fast, saying to move its address first', () => {
    assert.throws(() => createAdminConfiguration(reviewed, { sourceEdits: { [PRIMARY_CHAT]: { enabled: false } }, addresses: {} }),
      /Group "openai-fixture-openai-chat-none-tools-chat" cannot be disabled while ModelGroup "fast-group" uses it; release or re-point its address first$/);
    const released = createAdminConfiguration(reviewed, { sourceEdits: { [PRIMARY_CHAT]: { enabled: false } }, addresses: {
      ...fastOn(CHAT, { target: null, replaces: 'fast-group' }),
    } });
    assert.equal(released.compiled.modelGroups?.[0]?.clientDialects.map((dialect) => dialect.clientDialectId).join(), RESPONSES, 'released on chat, it answers on responses only');
  });

  it('takes only enabled and listed edits', () => {
    const disabled = createAdminConfiguration(reviewed, { sourceEdits: {}, addresses: {}, modelGroupEdits: { 'fast-group': { enabled: false } } });
    const fast = disabled.compiled.modelGroups!.find((group) => group.modelGroupId === 'fast-group')!;
    assert.deepEqual([fast.enabled, fast.discovery.listed], [false, false]);
    const unlisted = createAdminConfiguration(reviewed, { sourceEdits: {}, addresses: {}, modelGroupEdits: { 'fast-group': { listed: false } } });
    assert.deepEqual([unlisted.compiled.modelGroups![0]!.enabled, unlisted.compiled.modelGroups![0]!.discovery.listed], [true, false]);
  });


});
