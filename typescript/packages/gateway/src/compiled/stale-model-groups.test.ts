import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { sealArtifact } from '@tokedex/provider-configuration';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { StoreState } from '../config/store-state.js';
import { testEnv } from '../test-env.fixtures.js';
import { createAdminAddressManager } from './admin-addresses.js';
import type { AdminModelGroup } from './admin-configuration.js';
import { initializeAdminState, prepareAdminUpdate } from './admin-lifecycle.js';
import { checkOperatorModelGroup, operatorModelGroupContext } from './admin-model-groups.js';
import { compactInstalledAuthority } from './admin-authoring.fixtures.js';

const ENV = testEnv({ TOKEDEX_OBSERVABILITY: '0' });
const CHAT = 'openai.chat-completions';
const PRIMARY_CHAT = 'openai-fixture-openai-chat-none-tools-chat';
const PRIMARY_RESPONSES = 'openai-fixture-openai-chat-none-tools-responses';
const ANTHROPIC_CHAT = 'openai-chat-fixture-anthropic-fallback-target';
const ANTHROPIC_RESPONSES = 'openai-responses-fixture-anthropic-fallback-target';
const TARGET_CHAT = 'openai-fixture-openai-responses-native-chat';
const ORDERED = { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' };
const installed = compactInstalledAuthority([PRIMARY_CHAT, PRIMARY_RESPONSES, ANTHROPIC_CHAT, ANTHROPIC_RESPONSES, TARGET_CHAT]);

const group = (members: AdminModelGroup['members'], overrides: Partial<AdminModelGroup> = {}): AdminModelGroup => ({
  strategy: { reviewed: ORDERED }, members, maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['rate-limited'], enabled: true, listed: true, ...overrides,
});
const SPARE = group([{ sourceGroupIds: { [CHAT]: PRIMARY_CHAT } }, { sourceGroupIds: { [CHAT]: ANTHROPIC_CHAT } }]);

function initial(): StoreState {
  return initializeAdminState({
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('stale-master', ENV) } },
  }, installed);
}

/** A later catalogue that no longer carries `groupId`. */
function retiring(groupId: string): ReturnType<typeof compactInstalledAuthority> {
  const { revision: _revision, contentDigest: _digest, ...tenant } = installed.authoring.tenantConfiguration as Record<string, unknown>;
  const groups = tenant['deploymentGroups'] as Array<Record<string, unknown>>;
  return {
    ...installed,
    authoring: { ...installed.authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', {
      ...tenant, deploymentGroups: groups.filter((entry) => entry['groupId'] !== groupId),
    } as never) },
  };
}

describe('operator ModelGroups checked at write', () => {


  it('keeps classes within the strategy\'s ceiling', () => {
    const context = operatorModelGroupContext(installed.authoring);
    const narrowed = { ...context, strategies: context.strategies.map((strategy) => ({ ...strategy, fallbackEligibleFailureClasses: ['rate-limited' as const] })) };
    assert.throws(() => checkOperatorModelGroup(narrowed, 'spare', group([{ sourceGroupIds: { [CHAT]: PRIMARY_CHAT } }], { fallbackEligibleFailureClasses: ['timeout'] })),
      /ModelGroup "spare": fallbackEligibleFailureClasses timeout are outside strategy model-group\.ordered\.v1's ceiling/);
  });
});

describe('a catalogue update that retires a member Group', () => {
  const retired = retiring(ANTHROPIC_CHAT);
  const withSpare = () => createAdminAddressManager(installed).putModelGroup(initial(), 'spare', SPARE);
  const applied = () => {
    const update = prepareAdminUpdate(withSpare(), retired);
    return update.candidate;
  };

  it('reports every disabled dependency, activates addressed ModelGroups, and keeps saved intent', () => {
    const update = prepareAdminUpdate(withSpare(), retired);
    assert.ok(update.review.disabled.some((entry) => entry.kind === 'model-group-member' && entry.reference === ANTHROPIC_CHAT));
    assert.ok(update.review.disabled.some((entry) => entry.kind === 'model-group' && entry.id === 'spare'));
    assert.equal('requiresAcknowledgment' in update.review, false);
    assert.deepEqual(applied().adminConfiguration?.aliases.modelGroups, { spare: SPARE });
    const addressed = createAdminAddressManager(installed).editAddresses(withSpare(),
      [{ clientDialectId: CHAT, address: 'spare-fb', entry: { target: { modelGroupId: 'spare' }, replaces: null } }]);
    const activated = prepareAdminUpdate(addressed, retired);
    assert.ok(activated.review.disabled.some((entry) => entry.kind === 'address' && entry.id === `${CHAT}/spare-fb`));
    assert.deepEqual(activated.candidate.adminConfiguration?.aliases, addressed.adminConfiguration?.aliases);
    const repairedState = createAdminAddressManager(retired).editAddresses(activated.candidate, [{ clientDialectId: CHAT, address: 'spare-fb', entry: null }]);
    const repaired = prepareAdminUpdate(repairedState, retired);
    assert.equal(repaired.review.disabled.some((entry) => entry.kind === 'address'), false);
    assert.ok(repaired.review.disabled.some((entry) => entry.kind === 'model-group'));
  });

  it('keeps every other edit working, marks the ModelGroup stale, and refuses to address it until it is fixed', () => {
    const manager = createAdminAddressManager(retired);
    const state = applied();
    assert.match(manager.view(state).modelGroups.find((entry) => entry.modelGroupId === 'spare')!.stale!, /model-group.*spare.*disabled/);
    assert.equal(manager.view(state).modelGroups.find((entry) => entry.modelGroupId === 'spare')?.enabled, false);
    assert.doesNotThrow(() => manager.editSource(state, TARGET_CHAT, { listed: false }));
    assert.doesNotThrow(() => manager.putModelGroup(state, 'other', group([{ sourceGroupIds: { [CHAT]: PRIMARY_CHAT } }])));
    assert.throws(() => manager.editAddresses(state, [{ clientDialectId: CHAT, address: 'spare-fb', entry: { target: { modelGroupId: 'spare' }, replaces: null } }]),
      /ModelGroup "spare".*disabled/);
    assert.throws(() => manager.putModelGroup(state, 'spare', SPARE), /which is no reviewed Group on that client dialect/, 'the stale body cannot be written again');
    const fixed = manager.putModelGroup(state, 'spare', group([{ sourceGroupIds: { [CHAT]: PRIMARY_CHAT } }, { sourceGroupIds: { [CHAT]: TARGET_CHAT } }]));
    assert.equal(manager.view(fixed).modelGroups.find((entry) => entry.modelGroupId === 'spare')?.stale, undefined);
    assert.equal(manager.view(manager.deleteModelGroup(state, 'spare')).modelGroups.some((entry) => entry.modelGroupId === 'spare'), false);
  });

});
