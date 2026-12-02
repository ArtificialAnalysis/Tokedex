import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CompiledServingReceipt } from '../catalogue/compiled-groups.js';
import { GatewayError } from '../errors.js';
import { disclosureIndex, servedDisclosure } from './disclosure.js';

// Only the fields disclosure reads; the strategy trees are minimal pipelines.
const authority = {
  deployments: [
    { deploymentId: 'deployment-a', providerId: 'provider-a', upstreamModelId: 'upstream-a' },
    { deploymentId: 'deployment-b', providerId: 'provider-b', upstreamModelId: 'upstream-b' },
  ],
  deploymentGroups: [
    { groupId: 'group-a', routingStrategy: { routingStrategyId: 'routing.ordered.v1' } },
  ],
  modelGroups: [
    { modelGroupId: 'ranked', modelGroupStrategy: { modelGroupStrategyId: 'fixture.ranked', strategy: { pipeline: [{ sort: [{ price: 'ascending' }] }] } } },
    { modelGroupId: 'ordered', modelGroupStrategy: { modelGroupStrategyId: 'fixture.ordered', strategy: { pipeline: [] } } },
  ],
};

const receipt = (serving: Record<string, unknown>): CompiledServingReceipt => ({
  authority: { tenantId: 'tenant', configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content' },
  root: { groupId: 'group-a', clientDialectId: 'fixture.chat', publicModelId: 'model' },
  serving: { groupId: 'group-a', deploymentId: 'deployment-a', ...serving },
} as CompiledServingReceipt);

describe('servedDisclosure', () => {
  const index = disclosureIndex(authority);



  it('discloses a provider-managed dispatch by provider and model only, and nothing for an unknown deployment', () => {
    assert.deepEqual(servedDisclosure(index, {
      kind: 'provider-managed', authority: receipt({}).authority, root: receipt({}).root,
      serving: { provider: 'provider-c', model: 'upstream-c' },
    } as unknown as CompiledServingReceipt, undefined), { provider: 'provider-c', model: 'upstream-c' });
    assert.equal(servedDisclosure(index, receipt({ deploymentId: 'unknown' }), undefined), undefined);
    assert.equal(servedDisclosure(index, undefined, undefined), undefined);
  });
});

describe('disclosureIndex', () => {
  it('is built once per authority object and refuses an authority it cannot name', () => {
    assert.equal(disclosureIndex(authority), disclosureIndex(authority));
    assert.notEqual(disclosureIndex(authority), disclosureIndex({ ...authority }));
    const effective = [authority.modelGroups[1]!] as unknown as Parameters<typeof disclosureIndex>[1];
    const other = { ...authority, deployments: [{ deploymentId: 'deployment-c', providerId: 'provider-c', upstreamModelId: 'upstream-c' }] };
    assert.equal(disclosureIndex(authority, effective), disclosureIndex(authority, effective));
    assert.deepEqual([...disclosureIndex(authority, effective).modelGroupStrategies.keys()], ['ordered']);
    assert.deepEqual([...disclosureIndex(other, effective).deployments.keys()], ['deployment-c']);
    assert.throws(() => disclosureIndex(undefined), GatewayError);
    assert.throws(() => disclosureIndex({ ...authority, deployments: [{ deploymentId: '', providerId: 'p', upstreamModelId: 'm' }] }), /unnamed disclosure field/u);
  });
});
