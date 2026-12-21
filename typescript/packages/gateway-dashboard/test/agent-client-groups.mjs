import { singleWireOperation } from '../../provider-configuration/dist/group-operations.js';
// Enumerate before launching any client. A failed run cannot remove its cell from the inventory.
import assert from 'node:assert/strict';
import { CompiledGroupEngine } from '../../engine/dist/catalogue/compiled-groups.js';
import { getInstalledRouterPlan } from '../../provider-runtime-assets/dist/trusted-composition.js';
import { createInMemoryContinuationLeaseStore } from '../../core/dist/ir/index.js';
import { agentConnection, agentSetupModels, codingAgentApis, codingAgentSupportsModel } from '../src/agent-configs.ts';
import { CLIENT_DIALECTS } from '../src/model-choice.ts';
import { CODING_AGENTS } from '../../../integration/endpoint/matrix/coding-agent-pairs.ts';
import { rankedToolGroups } from '../../../integration/endpoint/matrix/ranked-tool-groups.ts';
import { replayProviderBindings } from '../../../integration/endpoint/mock/replay-bindings.ts';

const singleApi = (id, dialect, profile) => ({
  id, kind: 'model-group', clientDialects: [dialect], clientProfiles: { [dialect]: profile },
});

// Codex declares cached search even on a shell task. A Responses
// Group needs either that capability or a reviewed search projection.
function refusesCachedSearch(agent, dialect, group) {
  return agent === 'codex' && dialect === CLIENT_DIALECTS.responses
    && !group.capabilities.some(capability => capability === 'tools.web-search' || capability === 'tools.cached-web-search')
    && !singleWireOperation(group).fidelityAdmission.degradationDecisions.some(decision =>
      decision.degradationId === 'translate-cached-web-search' && decision.action === 'approximate'
      && decision.clientDialectId === dialect && decision.when.semanticFeatureId === 'operational.hosted-tool-access');
}

// A Group is API-specific. Connect sees the whole router, including sibling
// APIs that share its deployments. Select the ordinary API before narrowing
// to an individual wire for additional protocol diagnostics.
export function replayCases(agent, row, groups, profiles) {
  const preferred = codingAgentSupportsModel(agent, row)
    ? agentConnection(agent, { models: agentSetupModels(agent, [row], null), catalogue: [row] }).api
    : undefined;
  const cases = [];
  for (const { router, dialect, group, levels } of groups) {
    const { groupId, deploymentIds } = group;
    const api = codingAgentApis(agent).find(key => CLIENT_DIALECTS[key] === dialect);
    if (!api) continue;
    let setupRow = row;
    let coverage = 'ordinary';
    if (api !== preferred) {
      coverage = 'alternate API';
      setupRow = singleApi(row.id, dialect, row.clientProfiles[dialect]);
      if (!codingAgentSupportsModel(agent, setupRow)) {
        // Retain the narrower Group-level replay as a diagnostic only. It
        // cannot stand in for a user setup on this router.
        const declared = profiles.get(groupId);
        assert.ok(declared, groupId);
        // Setups read a Group's shared efforts first, so narrow those to the router's levels.
        const { sharedReasoningEfforts, setupReasoningEfforts, ...rest } = declared;
        const ranked = efforts => efforts.filter(level => levels.includes(level));
        setupRow = singleApi(row.id, dialect, { ...rest, reasoningEfforts: ranked(sharedReasoningEfforts ?? declared.reasoningEfforts),
          ...(setupReasoningEfforts === undefined ? {} : { setupReasoningEfforts: ranked(setupReasoningEfforts) }) });
        if (!codingAgentSupportsModel(agent, setupRow)) continue;
        coverage = 'Group controls';
      }
    }
    const id = [agent, row.id, groupId].join(' / ');
    const refusalModel = refusesCachedSearch(agent, dialect, group) ? group.publicModelId : undefined;
    const label = refusalModel ? 'unsupported cached search' : coverage;
    cases.push({ agent, api, model: row.id, routerId: router.modelGroupId, groupId, row: setupRow, deploymentIds,
      coverage, refusalModel, id: label === 'ordinary' ? id : `${id} [${label}]` });
  }
  assert.equal(cases.filter(cell => cell.coverage === 'ordinary').length, preferred === undefined ? 0 : 1,
    `Missing or ambiguous ordinary replay for ${agent} / ${row.id} on ${preferred}`);
  return cases;
}

export function isolatedAgentCells() {
  const plan = getInstalledRouterPlan();
  const groups = [...rankedToolGroups(plan)];
  let ready = new Set(groups.flatMap(({ group }) => group.deploymentIds));
  // Use the replay gateway's slot bindings, including valid synthetic regions
  // for signed hosts. Inventory never reads real credentials or dispatches.
  const deployments = plan.input.deployments.filter(deployment => ready.has(deployment.deploymentId));
  const { environment } = replayProviderBindings(deployments, undefined, ready);
  const engine = new CompiledGroupEngine(plan.input, plan.createComposition(), {
    authentication: { isReady: ({ deployment }) => ready.has(deployment.deploymentId), resolve: () => { throw new Error('inventory cannot dispatch'); } },
    continuationStore: createInMemoryContinuationLeaseStore(), slotResolver: { resolve: (_identity, ref) => environment[ref.reference] },
  });
  const profiles = new Map(engine.all().map(group => [group.groupId, group.clientProfile]));
  const cells = [];
  // Compute the gateway's actual discovery once for each distinct set of
  // enabled deployments, including the router's ranked reasoning efforts.
  for (const isolated of Map.groupBy(groups, ({ group }) => JSON.stringify([...group.deploymentIds].sort())).values()) {
    ready = new Set(isolated[0].group.deploymentIds);
    const inventory = engine.modelGroups().filter(entry => entry.available && entry.enabled && entry.listed);
    for (const [routerId, members] of Map.groupBy(isolated, ({ router }) => router.modelGroupId)) {
      const entries = inventory.filter(entry => entry.modelGroupId === routerId);
      const clientProfiles = Object.fromEntries(entries.map(entry => [entry.clientDialectId, entry.clientProfile]));
      for (const { dialect, group } of members) assert.ok(clientProfiles[dialect], `Router ${routerId} lost eligible Group ${group.groupId}`);
      const row = { id: members[0].router.publicModelId, kind: 'model-group', clientDialects: Object.keys(clientProfiles), clientProfiles };
      for (const agent of Object.keys(CODING_AGENTS)) cells.push(...replayCases(agent, row, members, profiles));
    }
  }
  assert.equal(new Set(cells.map(cell => cell.id)).size, cells.length);
  return cells;
}
