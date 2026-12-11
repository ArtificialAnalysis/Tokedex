// Enumerate before launching any client. A failed run cannot remove its cell from the inventory.
import assert from 'node:assert/strict';
import { CompiledGroupEngine, inspectAdmittedRouterRankings } from '../../engine/dist/catalogue/compiled-groups.js';
import { getInstalledRouterPlan } from '../../provider-runtime-assets/dist/trusted-composition.js';
import { getCompiledProviderConfiguration } from '../../provider-runtime-assets/dist/compiled-runtime-authority.js';
import { createInMemoryContinuationLeaseStore } from '../../core/dist/ir/index.js';
import { codingAgentApis, codingAgentSupportsModel } from '../src/agent-configs.ts';
import { CLIENT_DIALECTS } from '../src/model-choice.ts';
import { CODING_AGENTS } from '../../../integration/endpoint/matrix/coding-agent-pairs.ts';

export function isolatedAgentCells() {
  const plan = getInstalledRouterPlan();
  const authority = getCompiledProviderConfiguration();
  const engine = new CompiledGroupEngine(plan.input, plan.createComposition(), {
    authentication: { isReady: () => true, resolve: () => { throw new Error('inventory cannot dispatch'); } },
    continuationStore: createInMemoryContinuationLeaseStore(), slotResolver: { resolve: () => 'fixture' },
  });
  const profiles = new Map(engine.all().map(group => [group.groupId, group.clientProfile]));
  const groups = new Map(authority.deploymentGroups.map(group => [group.groupId, group]));
  const ranked = inspectAdmittedRouterRankings(plan);
  const cells = [];
  for (const router of plan.modelGroups.filter(row => row.enabled)) {
    for (const route of router.clientDialects) {
      const dialect = route.clientDialectId;
      const api = Object.keys(CLIENT_DIALECTS).find(key => CLIENT_DIALECTS[key] === dialect);
      assert.ok(api, dialect);
      const { ranking, efforts } = ranked.find(row => row.modelGroupId === router.modelGroupId && row.id === dialect);
      for (const { groupId, modelId } of route.candidates) {
        const group = groups.get(groupId);
        if (!group.capabilities.includes('tools.function-roundtrip')) continue;
        const levels = (efforts?.byEffort ?? []).filter(level => level.ranking.order.includes(modelId)).map(level => level.effort);
        if (efforts?.disabled.order.includes(modelId)) levels.push('none');
        if (!ranking.order.includes(modelId) && levels.length === 0) continue;
        const declared = profiles.get(groupId);
        assert.ok(declared, groupId);
        const profile = { ...declared, reasoningEfforts: declared.reasoningEfforts.filter(level => levels.includes(level)) };
        const row = { id: router.publicModelId, kind: 'model-group', clientDialects: [dialect], clientProfiles: { [dialect]: profile } };
        for (const agent of Object.keys(CODING_AGENTS)) {
          if (!codingAgentApis(agent).includes(api) || !codingAgentSupportsModel(agent, row)) continue;
          cells.push({ agent, api, model: row.id, routerId: router.modelGroupId, groupId, row, deploymentIds: group.deploymentIds,
            id: [agent, row.id, groupId].join(' / ') });
        }
      }
    }
  }
  assert.equal(new Set(cells.map(cell => cell.id)).size, cells.length);
  return cells;
}
