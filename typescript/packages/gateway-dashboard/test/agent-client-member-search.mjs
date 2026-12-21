import { singleWireOperation } from '../../provider-configuration/dist/group-operations.js';
import assert from 'node:assert/strict';
import { createInMemoryContinuationLeaseStore } from '../../core/dist/ir/index.js';
import { CompiledGroupEngine, CompiledGroupError } from '../../engine/dist/catalogue/compiled-groups.js';
import { openAiResponsesDialectBinding } from '../../engine/dist/serving/standard-bindings.js';
import { getInstalledRouterPlan } from '../../provider-runtime-assets/dist/trusted-composition.js';
import { rankedToolGroups } from '../../../integration/endpoint/matrix/ranked-tool-groups.ts';
import { replayProviderBindings } from '../../../integration/endpoint/mock/replay-bindings.ts';
import { providerSearch } from '../../../integration/endpoint/run/agent-provider-wire.ts';
import { CLIENT_DIALECTS } from '../src/model-choice.ts';
import { agentProviderReply } from './agent-client-provider.mjs';

const dialect = CLIENT_DIALECTS.responses;

// Read members' reviewed facts, without asking the engine under test which
// members it would select. A Group capability can come from just one host.
function searchMode(operation) {
  if (operation.providerDialectId === dialect && operation.effectiveBehaviorBindings.some(binding =>
    binding.behaviorContractId === 'behavior.openai.responses.web-search.v1'
    || binding.behaviorContractId === 'behavior.openai.responses.cached-web-search.v1')) return 'cached';
  return operation.fidelityAdmission.degradationDecisions.some(decision =>
    decision.degradationId === 'translate-cached-web-search' && decision.action === 'approximate'
    && decision.clientDialectId === dialect && decision.when.semanticFeatureId === 'operational.hosted-tool-access')
    ? 'live' : 'unsupported';
}

export function* mixedSearchMembers(shard, workers) {
  const plan = getInstalledRouterPlan();
  const deployments = new Map(plan.input.deployments.map(deployment => [deployment.deploymentId, deployment]));
  const cells = [];
  for (const { router, dialect: client, group } of rankedToolGroups(plan)) {
    if (client !== dialect) continue;
    const members = group.deploymentIds.map(id => {
      const deployment = deployments.get(id);
      const operation = deployment.operations.find(candidate => candidate.operationId === singleWireOperation(group).operationId);
      assert.ok(operation, id);
      const mode = searchMode(operation);
      return { router, group, deployment, operation, mode,
        id: ['Codex member search', router.publicModelId, group.groupId, id, mode].join(' / ') };
    });
    if (new Set(members.map(member => member.mode)).size > 1) cells.push(...members);
  }
  assert.equal(new Set(cells.map(cell => cell.id)).size, cells.length);
  // Discover each isolated deployment once per worker. A Group can have
  // only one member at the measured effort. Keep every other member in the
  // inventory and prove the router's refusal as well as its named route.
  const selected = cells.filter((_, index) => index % workers === shard);
  for (const members of Map.groupBy(selected, cell => cell.deployment).values()) {
    const engine = isolatedEngine(members[0].deployment, async () => { throw new Error('inventory cannot dispatch'); });
    const available = new Set(engine.modelGroups().filter(entry =>
      entry.clientDialectId === dialect && entry.enabled && entry.available).map(entry => entry.modelGroupId));
    for (const cell of members) {
      const eligible = available.has(cell.router.modelGroupId);
      yield { ...cell, eligible, id: eligible ? cell.id : cell.id + ' [ineligible router, named control]' };
    }
  }
}

function isolatedEngine(deployment, fetchImpl) {
  const plan = getInstalledRouterPlan();
  const { deploymentId } = deployment;
  const { environment } = replayProviderBindings([deployment], undefined, new Set([deploymentId]));
  return new CompiledGroupEngine(plan.input, plan.createComposition(), {
    authentication: {
      isReady: ({ deployment: member }) => member.deploymentId === deploymentId,
      resolve: () => async request => request.headers,
    },
    continuationStore: createInMemoryContinuationLeaseStore(),
    slotResolver: { resolve: (_identity, ref) => environment[ref.reference] },
    fetchImpl,
  });
}

// This is a declaration and dispatch test, separate from the real client
// proof and from a live test of search execution. Nothing leaves the process.
export async function verifyMemberSearch({ router, group, deployment, operation, mode, eligible }) {
  const { deploymentId } = deployment;
  const { tenantId } = getInstalledRouterPlan().input;
  const sent = [];
  const engine = isolatedEngine(deployment, async (_, init) => {
    sent.push(init.body);
    const api = Object.keys(CLIENT_DIALECTS).find(name => CLIENT_DIALECTS[name] === operation.providerDialectId);
    assert.ok(api, operation.providerDialectId);
    return Response.json(agentProviderReply(api, deployment.upstreamModelId, { text: 'ok' }).body);
  });
  for (const routed of [true, false]) {
    const publicModelId = routed ? router.publicModelId : group.publicModelId;
    const address = { tenantId, clientDialectId: dialect, publicModelId };
    const input = openAiResponsesDialectBinding().codec.decode({
      model: publicModelId, input: 'Check tools', store: false, tool_choice: 'auto',
      tools: [
        { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } },
        { type: 'custom', name: 'apply_patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: "patch"' } },
        { type: 'namespace', name: 'multi_agent_v1', description: 'Agents',
          tools: [{ type: 'function', name: 'send_input', parameters: { type: 'object', properties: {} } }] },
        { type: 'web_search', external_web_access: false },
      ],
    });
    sent.length = 0;
    const reports = [];
    let serving;
    const invoke = () => engine.respond(address, { ...input, fidelity: 'best_effort' }, {
      ownerKey: 'offline',
      onServingReceipt: receipt => { serving = receipt.serving; },
      onFidelityDecision: decision => reports.push(...decision.degradations.map(loss => loss.code)),
    });
    if (routed && !eligible) {
      await assert.rejects(invoke, error => {
        assert.ok(error instanceof CompiledGroupError, String(error));
        assert.equal(error.kind, 'NotFound');
        assert.match(error.message, /no credential-ready candidate/u);
        return true;
      });
      assert.deepEqual(sent, []);
      continue;
    }
    if (mode === 'unsupported') {
      await assert.rejects(invoke, error => {
        assert.ok(error instanceof CompiledGroupError, String(error));
        assert.equal(error.kind, 'UnsupportedRequest');
        assert.equal(error.publicReason, 'web-search-unsupported', String(error));
        return true;
      });
      assert.deepEqual(sent, []);
      continue;
    }
    await invoke();
    assert.equal(serving?.deploymentId, deploymentId);
    assert.equal(serving?.groupId, group.groupId);
    assert.equal(serving?.modelGroupId, routed ? router.modelGroupId : undefined);
    assert.equal(sent.length, 1);
    const body = JSON.parse(sent[0]);
    assert.equal(providerSearch(body), mode);
    const names = body.tools.flatMap(tool => [tool.name ?? tool.function?.name, ...(tool.tools ?? []).map(child => child.name)]);
    assert.ok(names.includes('exec_command') && names.includes('apply_patch'), JSON.stringify(names));
    assert.ok(names.some(name => name?.endsWith('send_input')), JSON.stringify(names));
    assert.equal(reports.includes('provider.degradation.responses.cached_search_as_live_search'), mode === 'live');
  }
}
