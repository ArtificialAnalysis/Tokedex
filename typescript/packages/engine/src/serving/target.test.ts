import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import type { CompiledGroupInventory, CompiledModelGroupInventory } from '../catalogue/compiled-groups.js';
import type { CompiledEngine } from '../engine.js';
import { DialectRoutePlan, type DialectBinding } from './dialect-bindings.js';
import { routeableGroup, routeTarget, withRequestedFidelity } from './target.js';

const group = (overrides: Partial<CompiledGroupInventory> = {}): CompiledGroupInventory => ({
  configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content', tenantId: 'tenant',
  groupId: 'group', clientDialectId: 'fixture.chat',
  publicModelId: 'model', addressable: true, semanticOperationId: 'chat.completions', nativeOperationId: 'fixture.create', continuationDomainId: 'fixture.conversation', continuationPolicyId: 'canonical-history', requestContractId: 'fixture.request.v1', enabled: true, listed: true, available: true,
  deploymentIds: ['deployment'],
  projectionContractId: 'projection.fixture', projectionContractVersion: '1.0.0',
  trustedProjectionImplementationId: 'projection.fixture', trustedProjectionImplementationVersion: '1.0.0',
  ...overrides,
});
const modelGroup = (overrides: Partial<CompiledModelGroupInventory> = {}): CompiledModelGroupInventory => ({
  configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content', tenantId: 'tenant',
  modelGroupId: 'routed', clientDialectId: 'fixture.chat', publicModelId: 'routed', enabled: true, listed: true, available: true,
  strategySource: 'reviewed', modelGroupStrategyId: 'fixture.ordered', modelGroupStrategyVersion: '1.0.0',
  maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: [],
  candidateGroupIds: ['first', 'second'], candidates: [{ modelId: 'first', groupId: 'first' }, { modelId: 'second', groupId: 'second' }],
  readiness: { candidates: [] },
  capabilities: [],
  ...overrides,
});
const binding: DialectBinding = {
  clientDialectId: 'fixture.chat',
  projectionContractId: 'projection.fixture', projectionContractVersion: '1.0.0',
  trustedProjectionImplementationId: 'projection.fixture', trustedProjectionImplementationVersion: '1.0.0',
  method: 'POST', path: '/v1/chat',
  codec: { decode: () => ({ model: 'model', input: 'test' }), encode: () => ({}) },
};
const address = (publicModelId: string) => ({ tenantId: 'tenant', clientDialectId: 'fixture.chat', publicModelId });

function plan(groups: readonly CompiledGroupInventory[], modelGroups: readonly CompiledModelGroupInventory[] = [], unavailableRouter: CompiledEngine['unavailableRouter'] = () => undefined): DialectRoutePlan {
  const engine: CompiledEngine = {
    mode: 'compiled', configurationIdentity: () => ({ tenantId: 'tenant', configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content' }),
    routes: () => ({ groups: groups.map(({ available: _available, nativeBatch: _batch, ...row }) => row), modelGroups: modelGroups }),
    unavailableRouter, unplacedForeignMembers: () => [],
    inspectModelGroup: () => ({ candidates: [] }),
    all: () => groups, modelGroups: () => modelGroups, listed: () => [], readyDeploymentIds: () => [], deploymentProfiles: () => [], resolve: () => { throw new Error('not used'); }, inspectToolRequest: () => { throw new Error('not used'); }, admittingDeploymentIds: () => { throw new Error('not used'); }, respond: async () => { throw new Error('not used'); }, respondProjected: async () => { throw new Error('not used'); }, countTokens: async () => { throw new Error('not used'); }, submitBatch: async () => { throw new Error('not used'); }, reopenBatch: async () => { throw new Error('not used'); }, providerFileAccount: () => { throw new Error('not used'); }, stream: async function* () {}, streamProjected: async function* () {}, replace: () => {},
  };
  return new DialectRoutePlan(engine, [binding]);
}

describe('routeableGroup', () => {
  it('serves an addressable, routeable Group on the operation a URL route names', () => {
    const served = plan([group(), group({ groupId: 'hidden', publicModelId: 'hidden', addressable: false }), group({ groupId: 'off', publicModelId: 'off', enabled: false })]);
    assert.equal(routeableGroup(served, address('model'))?.groupId, 'group');
    assert.equal(routeableGroup(served, address('model'), { semanticOperationId: 'chat.completions', nativeOperationId: 'fixture.create' })?.groupId, 'group');
    assert.equal(routeableGroup(served, address('model'), { semanticOperationId: 'chat.completions', nativeOperationId: 'fixture.other' }), undefined);
    assert.equal(routeableGroup(served, address('hidden')), undefined);
    assert.equal(routeableGroup(served, address('off')), undefined);
    assert.equal(routeableGroup(served, { ...address('model'), tenantId: 'other' }), undefined);
  });
});

describe('routeTarget', () => {
  const candidates = [group({ groupId: 'first', publicModelId: 'first' }), group({ groupId: 'second', publicModelId: 'second' })];

  it('refuses a known unavailable router without adding it to discovery', () => {
    const routes = plan(candidates, [], (input) => input.publicModelId === 'routed' ? 'no-candidates' : undefined);
    assert.throws(() => routeTarget(routes, address('routed')), { code: 'router_unavailable' });
    assert.equal(routes.modelGroupInventory().length, 0);
    assert.equal(routeTarget(routes, address('unknown')), undefined);
  });

  it('routes a Group address to its Group and a ModelGroup address to every candidate', () => {
    const served = plan(candidates, [modelGroup()]);
    const direct = routeTarget(served, address('first'));
    assert.equal(direct?.kind === 'group' ? direct.group.groupId : undefined, 'first');
    const routed = routeTarget(served, address('routed'));
    assert.deepEqual(routed?.kind === 'model-group' ? routed.candidates.map((candidate) => candidate.groupId) : undefined, ['first', 'second']);
    assert.equal(routeTarget(served, address('unknown')), undefined);
  });

  it('serves a ModelGroup only whole, never through a Group at the same address', () => {
    const sameAddress = group({ groupId: 'same', publicModelId: 'routed' });
    const missing = plan([...candidates, sameAddress], [modelGroup({ candidateGroupIds: ['first', 'absent'] })]);
    assert.equal(routeTarget(missing, address('routed')), undefined, 'a missing candidate refuses the address');
    const disabled = plan([...candidates, sameAddress], [modelGroup({ enabled: false })]);
    assert.equal(routeTarget(disabled, address('routed')), undefined, 'a ModelGroup the plan does not serve refuses the address');
    assert.equal(routeTarget(plan(candidates, [modelGroup()]), address('routed'), { semanticOperationId: 'chat.completions', nativeOperationId: 'fixture.create' }), undefined, 'a URL route never names a ModelGroup');
  });
});

describe('withRequestedFidelity', () => {
  it('replaces the codec-parsed policy with the caller\'s, or drops it', () => {
    const request = { model: 'model', input: 'Hi', fidelity: 'best_effort' } as CanonicalResponseRequest;
    assert.equal(withRequestedFidelity(request, 'strict').fidelity, 'strict');
    assert.equal('fidelity' in withRequestedFidelity(request, undefined), false);
  });
});
