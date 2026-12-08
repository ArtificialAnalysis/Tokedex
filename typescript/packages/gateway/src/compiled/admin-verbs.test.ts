import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { TenantConfigurationSchema, type StrategyTree } from '@tokedex/provider-configuration';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { StoreState } from '../config/store-state.js';
import { dispatchVerb } from '../control-plane/cli-verbs.js';
import { testEnv } from '../test-env.fixtures.js';
import type { AdminIntent } from './admin-configuration.js';
import { initializeAdminState } from './admin-lifecycle.js';
import { defaultTestAuthority, reviewedSourceGroupPair } from './installed-authority.fixtures.js';

const ENV = testEnv();
const installed = defaultTestAuthority();
const TEAM = JSON.stringify({
  strategy: { reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } },
  members: [
    { sourceGroupIds: { 'openai.chat-completions': 'openai-fixture-openai-chat-none-tools-chat' } },
    { sourceGroupIds: { 'openai.chat-completions': 'openai-chat-fixture-anthropic-manual-budget' } },
  ],
  maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['rate-limited'], enabled: true, listed: true,
});

function initial(aliases?: AdminIntent): StoreState {
  return initializeAdminState({
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
  }, installed, aliases);
}

const run = (state: StoreState, ...argv: string[]) => dispatchVerb(state, argv, installed);


describe('CLI verbs: ModelGroups and addresses', () => {

  it('refuses what the routes refuse, with the same messages', async () => {
    const cases: Array<[string[], RegExp]> = [
      [['model-groups', 'put', '--id', 'team', '--json', '{'], /--json must be a JSON ModelGroup object/],
      [['model-groups', 'put', '--id', 'team'], /model-groups put requires --json/],
      [['model-groups', 'put', '--id', 'team', '--json', TEAM.replace('"maxRequestNativeAttempts":2', '"maxRequestNativeAttempts":0')], /maxRequestNativeAttempts/],
      [['model-groups', 'edit', '--id', 'fast-group', '--listed', 'false'], /no reviewed ModelGroup "fast-group"/],
      [['model-groups', 'edit', '--id', 'fast-group', '--listed', 'maybe'], /--listed takes true or false/],
      [['addresses', 'set', '--client-dialect', 'openai.chat-completions', '--address', 'x', '--group', 'a', '--release'], /exactly one of --group, --model-group or --release/],
      [['addresses', 'set', '--client-dialect', 'openai.chat-completions', '--address', 'x', '--model-group', 'missing'], /ModelGroup "missing"/],
      [['addresses', 'set', '--client-dialect', 'openai.chat-completions', '--address', 'x', '--bogus', 'y'], /addresses set: Unknown option '--bogus'/],
    ];
    for (const [argv, message] of cases) await assert.rejects(run(initial(), ...argv), message, argv.join(' '));
  });
});

const compiled = installed.initialAdminConfiguration.compiled;
const providerOf = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment.providerId]));
const providersOf = (group: { readonly deploymentIds: readonly string[] }) => [...new Set(group.deploymentIds.map((id) => providerOf.get(id)!))];
const sourceEdits = (state: StoreState | undefined) => state?.adminConfiguration?.aliases.sourceEdits;

describe('CLI verbs: source-edits order', () => {
  const group = compiled.deploymentGroups.find((candidate) => candidate.enabled && providersOf(candidate).length >= 2);
  assert.ok(group, 'a Group several providers serve');
  const providers = providersOf(group);
  const [first, last] = [providers[0]!, providers.at(-1)!];
  const audit = { action: 'compiled_group.update', resource: { type: 'public_exposure_group', id: group.groupId }, changedFields: ['adminConfiguration'] };

  it('saves a provider order, prints the order the Group then tries, and --default-order clears it', async () => {
    const ordered = await run(initial(), 'source-edits', 'order', '--id', group.groupId, '--provider-order', last);
    assert.deepEqual(ordered.data, { sourceEdit: { id: group.groupId, providerOrder: [last], order: [last, ...providers.slice(0, -1)] } });
    assert.deepEqual(sourceEdits(ordered.nextState), { [group.groupId]: { routing: { providerOrder: [last] } } });
    assert.deepEqual(ordered.audit, audit);

    const restored = await run(ordered.nextState!, 'source-edits', 'order', '--id', group.groupId, '--default-order');
    assert.deepEqual(restored.data, { sourceEdit: { id: group.groupId, providerOrder: null, order: providers } });
    assert.deepEqual(sourceEdits(restored.nextState), {});
    assert.deepEqual(restored.audit, audit);
  });

  it('reads --provider-order as a comma-separated list, first tried first', async () => {
    const ordered = await run(initial(), 'source-edits', 'order', '--id', group.groupId, '--provider-order', `${last}, ${first}`);
    const rest = providers.filter((provider) => provider !== last && provider !== first);
    assert.deepEqual(ordered.data, { sourceEdit: { id: group.groupId, providerOrder: [last, first], order: [last, first, ...rest] } });
    assert.deepEqual(sourceEdits(ordered.nextState), { [group.groupId]: { routing: { providerOrder: [last, first] } } });
  });

  it('takes exactly one of --provider-order and --default-order, and only a list of providers that serve the Group', async () => {
    const stranger = compiled.deployments.map((deployment) => deployment.providerId).find((provider) => !providers.includes(provider));
    assert.ok(stranger, 'a provider that does not serve the Group');
    const id = ['source-edits', 'order', '--id', group.groupId];
    const cases: Array<[string[], RegExp]> = [
      [id, /source-edits order takes exactly one of --provider-order or --default-order/],
      [[...id, '--provider-order', last, '--default-order'], /source-edits order takes exactly one of --provider-order or --default-order/],
      [['source-edits', 'order', '--default-order'], /source-edits order requires --id/],
      [[...id, '--provider-order', `${last},${stranger}`], new RegExp(`provider "${stranger}" does not serve reviewed source Group "${group.groupId}"`, 'u')],
      [[...id, '--provider-order', `${last},${last}`], /--provider-order takes one to 256 distinct catalogue provider ids, comma-separated/],
      [[...id, '--provider-order', `${last},,${first}`], /--provider-order takes one to 256 distinct catalogue provider ids, comma-separated/],
    ];
    for (const [argv, message] of cases) await assert.rejects(run(initial(), ...argv), message, argv.join(' '));
  });
});

describe('CLI verbs: stale edit removal', () => {
  it('source-edits remove and model-group-edits remove each remove their own stale edit and keep the live ones', async () => {
    const tenant = TenantConfigurationSchema.parse(installed.authoring.tenantConfiguration);
    const liveSource = tenant.deploymentGroups[0]!.groupId;
    const liveReviewed = tenant.modelGroups![0]!.modelGroupId;
    // One id names a stale edit of each kind, so each verb has to pick its own.
    const stale = 'retired-fixture';
    const state = initial({
      sourceEdits: { [stale]: { listed: false }, [liveSource]: { listed: false } },
      modelGroupEdits: { [stale]: { listed: false }, [liveReviewed]: { listed: false } },
      addresses: {},
    });
    const audit = { action: 'compiled_group.delete', resource: { type: 'public_exposure_group', id: stale }, changedFields: ['adminConfiguration'] };

    const withoutSource = await run(state, 'source-edits', 'remove', '--id', stale);
    assert.deepEqual(withoutSource.data, { removed: stale });
    assert.deepEqual(withoutSource.audit, audit);
    assert.deepEqual(sourceEdits(withoutSource.nextState), { [liveSource]: { listed: false } });
    assert.deepEqual(withoutSource.nextState!.adminConfiguration!.aliases.modelGroupEdits, { [stale]: { listed: false }, [liveReviewed]: { listed: false } });
    await assert.rejects(run(withoutSource.nextState!, 'source-edits', 'remove', '--id', stale), /no saved source edit "retired-fixture"/);

    const withoutBoth = await run(withoutSource.nextState!, 'model-group-edits', 'remove', '--id', stale);
    assert.deepEqual(withoutBoth.data, { removed: stale });
    assert.deepEqual(withoutBoth.audit, audit);
    assert.deepEqual(withoutBoth.nextState!.adminConfiguration!.aliases.modelGroupEdits, { [liveReviewed]: { listed: false } });
    assert.deepEqual(sourceEdits(withoutBoth.nextState), { [liveSource]: { listed: false } });
    await assert.rejects(run(withoutBoth.nextState!, 'model-group-edits', 'remove', '--id', stale), /no saved reviewed ModelGroup edit "retired-fixture"/);

    await assert.rejects(run(state, 'source-edits', 'remove', '--id', liveSource), /reviewed source Group .* still exists; edit its toggles instead/);
    await assert.rejects(run(state, 'model-group-edits', 'remove', '--id', liveReviewed), /reviewed ModelGroup .* still exists; edit its toggles instead/);
    await assert.rejects(run(state, 'source-edits', 'remove'), /source-edits remove requires --id/);
    await assert.rejects(run(state, 'model-group-edits', 'remove'), /model-group-edits remove requires --id/);
  });
});

describe('CLI verbs: model-group-strategies explain', () => {
  const CHAT = 'openai.chat-completions';
  const tree: StrategyTree = { language: 'strategy-tree.v1', strategy: { pipeline: [] }, facts: {}, maximumNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'] };
  const members = reviewedSourceGroupPair(installed, CHAT);
  const canonicalModel = (member: typeof members[number]) => compiled.deploymentGroups.find((group) => group.groupId === member.groupId)!.canonicalModelId;
  const modelGroup = (member: typeof members[number]) => ({ strategy: { operator: 'authored' }, members: [{ sourceGroupIds: { [CHAT]: member.groupId } }],
    maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: ['provider-unavailable'], enabled: true, listed: true });
  type Explained = { readonly id: string; readonly explanation: { readonly members: readonly { readonly model: string; readonly position: number }[] } };
  const explanations = (result: Awaited<ReturnType<typeof run>>) => result.data['explanations'] as readonly Explained[];

  it('explains every ModelGroup that uses the strategy, or only the one --model-group names, and writes nothing', async () => {
    const state = initial({ sourceEdits: {}, addresses: {}, modelGroupStrategies: { authored: tree },
      modelGroups: { first: modelGroup(members[0]), second: modelGroup(members[1]) } });
    assert.notEqual(canonicalModel(members[0]), canonicalModel(members[1]));
    const every = await run(state, 'model-group-strategies', 'explain', '--id', 'authored');
    assert.deepEqual(explanations(every).map((entry) => [entry.id, entry.explanation.members.map(({ model, position }) => [model, position])]), [
      ['first', [[canonicalModel(members[0]), 1]]],
      ['second', [[canonicalModel(members[1]), 1]]],
    ]);
    assert.equal(every.nextState, undefined);
    assert.equal(every.audit, undefined);

    const one = await run(state, 'model-group-strategies', 'explain', '--id', 'authored', '--model-group', 'second');
    assert.deepEqual(explanations(one), [explanations(every)[1]]);
    assert.equal(one.nextState, undefined);
    assert.equal(one.audit, undefined);
  });

  it('refuses a strategy that is not saved, a ModelGroup that does not use it, and a missing --id', async () => {
    const state = initial({ sourceEdits: {}, addresses: {}, modelGroupStrategies: { authored: tree }, modelGroups: { first: modelGroup(members[0]) } });
    const cases: Array<[string[], RegExp]> = [
      [['--id', 'unsaved'], /no operator strategy "unsaved"/],
      [['--id', 'authored', '--model-group', 'unrelated'], /ModelGroup "unrelated" does not use operator strategy "authored"/],
      [['--model-group', 'first'], /model-group-strategies explain requires --id/],
    ];
    for (const [flags, message] of cases) await assert.rejects(run(state, 'model-group-strategies', 'explain', ...flags), message, flags.join(' '));
  });
});
