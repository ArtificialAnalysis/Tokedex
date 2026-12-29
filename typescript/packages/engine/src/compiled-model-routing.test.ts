import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { compiledModelDetail, compiledModelRouting } from './admission/client-profiles.js';
import type { CompiledDeploymentProfile } from './host/inventory-types.js';

// Invented deployments: two on one provider and one on another, all serving one public model.
const profile = (deploymentId: string, providerId: string): CompiledDeploymentProfile => ({
  deploymentId, providerId, providerApiId: `${providerId}-api`, endpointId: `${deploymentId}-endpoint`, upstreamModelId: `${providerId}-upstream`,
  ready: true, reasoningEfforts: [], nativeBatch: false,
  groups: [{ groupId: 'fixture-group', clientDialectId: 'fixture.chat', publicModelId: 'fixture/model', addressable: true }],
});
const PROFILES = [profile('fixture-second-a', 'provider-b'), profile('fixture-first', 'provider-a'), profile('fixture-second-b', 'provider-b')];
const MEMBERS = ['fixture-second-a', 'fixture-first', 'fixture-second-b'];

describe('compiledModelRouting', () => {
  it('says the catalogue set an ordered Group unless the host names an operator edit, and lists its providers in member order either way', () => {
    assert.deepEqual(compiledModelRouting('routing.ordered.v1', MEMBERS, PROFILES), { strategy: 'routing.ordered.v1', setBy: 'catalogue', order: ['provider-b', 'provider-a'] });
    assert.deepEqual(compiledModelRouting('routing.ordered.v1', MEMBERS, PROFILES, 'operator'), { strategy: 'routing.ordered.v1', setBy: 'operator', order: ['provider-b', 'provider-a'] });
    // A member the caller cannot see adds no provider.
    assert.deepEqual(compiledModelRouting('routing.ordered.v1', ['fixture-hidden', ...MEMBERS], PROFILES).order, ['provider-b', 'provider-a']);
  });

  it('lists no order for a strategy other than In order, and carries who set it into the model detail', () => {
    assert.deepEqual(compiledModelRouting('routing.single.v1', ['fixture-first'], PROFILES), { strategy: 'routing.single.v1', setBy: 'catalogue' });
    assert.deepEqual(compiledModelDetail('fixture/model', PROFILES, compiledModelRouting('routing.ordered.v1', MEMBERS, PROFILES)).routing,
      { strategy: 'routing.ordered.v1', set_by: 'catalogue', order: ['provider-b', 'provider-a'] });
    assert.deepEqual(compiledModelDetail('fixture/model', PROFILES, compiledModelRouting('routing.ordered.v1', MEMBERS, PROFILES, 'operator')).routing?.set_by, 'operator');
  });
});
