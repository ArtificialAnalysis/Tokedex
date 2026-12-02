import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { CatalogueArtifactSchema, sealArtifact, type CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { GatewayConfig } from '../config/types.js';
import { testEnv } from '../test-env.fixtures.js';
import { type CompiledGatewayAuthoring } from './authoring.js';
import { testAuthorityOver, testCatalogueInstalledSources } from './installed-authority.fixtures.js';
import { groupAddedAt, modelAddedAtIndex } from './model-added-at.js';
import { createTestCompiledApp, testProviderEnv } from './test-gateway.fixtures.js';

const ENV = testEnv({});
const CONFIG: GatewayConfig = { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } };

/**
 * The test catalogue with invented added days, one per Model in order from
 * `firstDay`, except the canonical Model of its first Group, which stays undated.
 */
function datedAuthoring(firstDay: number): { readonly authoring: CompiledGatewayAuthoring; readonly days: ReadonlyMap<string, string>; readonly undated: string } {
  const sources = testCatalogueInstalledSources();
  const undated = (sources.compiled as CompiledProviderConfiguration).deploymentGroups[0]!.canonicalModelId;
  const { revision: _revision, contentDigest: _digest, ...body } = CatalogueArtifactSchema.parse(sources.authoring.catalogue);
  const days = new Map<string, string>();
  const models = body.models.map(({ addedAt: _addedAt, ...model }, index) => {
    if (model.modelId === undated) return model;
    const day = new Date(Date.UTC(2020, 0, firstDay + index)).toISOString().slice(0, 10);
    days.set(model.modelId, day);
    return { ...model, addedAt: day };
  });
  return { authoring: { ...sources.authoring, catalogue: sealArtifact('catalogue.v1', { ...body, models }) }, days, undated };
}

describe('catalogue added days', () => {
  it('dates each reviewed Group in the groups inventory by its canonical Model, and nothing else', async () => {
    const { authoring, days, undated } = datedAuthoring(1);
    const installed = testAuthorityOver(authoring);
    const canonical = new Map((installed.authority.input as CompiledProviderConfiguration).deploymentGroups.map((group) => [group.groupId, group.canonicalModelId]));
    const app = createTestCompiledApp({ installed, config: CONFIG, env: { ...ENV, ...testProviderEnv(installed) } });
    const response = await app.request('/v1/compiled/groups', { headers: { authorization: 'Bearer master' } });
    assert.equal(response.status, 200);
    const inventory = await response.json() as { data: { groupId: string; addedAt?: string }[]; model_groups: unknown[] };
    // A day is a field on each row, never a new section of the inventory.
    assert.deepEqual(Object.keys(inventory).sort(), ['data', 'deployments', 'dialect_bindings_digest', 'model_groups', 'unreviewed', 'unreviewed_routes']);
    for (const row of inventory.data) assert.equal(row.addedAt, days.get(canonical.get(row.groupId)!), row.groupId);
    assert.ok(inventory.data.some((row) => row.addedAt !== undefined), 'some Groups are dated');
    assert.ok(inventory.data.some((row) => canonical.get(row.groupId) === undated && !('addedAt' in row)), 'an undated Model leaves its Groups undated');
    // A ModelGroup has several member Models and so no single day.
    assert.ok(inventory.model_groups.length > 0);
    assert.doesNotMatch(JSON.stringify(inventory.model_groups), /"addedAt"/u);
  });


  it('maps Groups to days only through a dated canonical Model', () => {
    const index = modelAddedAtIndex({ models: [
      { modelId: 'fixture-dated', displayName: 'Dated', addedAt: '2020-02-03' },
      { modelId: 'fixture-undated', displayName: 'Undated' },
    ] });
    assert.deepEqual({ ...index }, { 'fixture-dated': '2020-02-03' });
    const input = { deploymentGroups: [
      { groupId: 'fixture-group-dated', canonicalModelId: 'fixture-dated' },
      { groupId: 'fixture-group-undated', canonicalModelId: 'fixture-undated' },
      { groupId: 'fixture-group-unknown', canonicalModelId: 'fixture-unknown' },
    ] };
    assert.deepEqual([...groupAddedAt(input, index)], [['fixture-group-dated', '2020-02-03']]);
    assert.deepEqual([...groupAddedAt(input, undefined)], []);
    assert.deepEqual([...groupAddedAt(null, index)], []);
  });
});
