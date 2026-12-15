import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { agentSetup, agentSetupModels, codingAgentApis } from '../src/agent-configs.ts';
import { CLIENT_DIALECTS } from '../src/model-choice.ts';
import { terminalAnswer } from '../../../integration/endpoint/clients/headless-agent-evidence.ts';
import { startEgressGuard } from '../../../integration/endpoint/clients/codex-egress.ts';
import { makeTreeWritable } from '../../../integration/endpoint/clients/headless-agents.ts';
import { AgentCliSmokeError, runProcess, smokeEnvironment } from '../../../integration/endpoint/clients/process.ts';
import { jsonEvents } from '../../../integration/endpoint/scenarios/agent-events.ts';
import { EPHEMERAL_REMOVE_OPTIONS } from '../../../integration/endpoint/config/paths.ts';
import { HEADLESS_AGENT_ROUTES } from '../../../integration/endpoint/matrix/cells.ts';
import { AgentProviderWire } from '../../../integration/endpoint/run/agent-provider-wire.ts';
import { preservationFailure } from '../../../integration/endpoint/run/search-preservation.ts';
import { openRequestBudget } from '../../../integration/endpoint/run/request-budget.ts';
import { startCompiledGatewayTarget } from '../../../integration/endpoint/targets/gateway-compiled.ts';
import { clients, clientCommand } from './agent-client-launch.mjs';
import { proofHosts as hosts, recordedProofReply } from './agent-client-recording.mjs';
import { startAgentProvider } from './agent-client-provider.mjs';
import { proofAnswer, proofCommand, proofPrompt } from './agent-client-proof.mjs';

// Grok's result event concatenates assistant text from both turns. Remove
// only the exact commentary the fixture sent alongside the tool call. A
// matching UUID anywhere else in the transcript is never sufficient.
export function replayAnswer(agent, stdout, toolReply) {
  const value = terminalAnswer(agent, stdout);
  if (agent !== 'grok-build' || !value || !toolReply) return value;
  const commentary = toolReply.choices?.[0]?.message?.content ?? toolReply.output
    ?.filter(item => item.type === 'message' && item.role === 'assistant' && item.phase === 'commentary')
    .flatMap(item => item.content.filter(part => part.type === 'output_text').map(part => part.text)).join('');
  return typeof commentary === 'string' && value.startsWith(commentary) ? value.slice(commentary.length) : value;
}

// Verify the actionable refusal both on the router and the named target.
// The original request is unchanged apart from its address. Neither the
// router nor the control is allowed to reach the provider double.
async function verifySearchRefusal(error, cell, gateway, requests, admissions) {
  assert.ok(error instanceof AgentCliSmokeError && error.output);
  const last = jsonEvents(error.output).at(-1);
  assert.equal(last?.type, 'turn.failed');
  assert.match(last.error.message, /422|cannot preserve the requested web search/u);
  assert.ok(requests.length > 0);
  assert.equal(admissions.length, requests.length);
  for (const entry of admissions) {
    assert.equal(entry.model, cell.model);
    assert.equal(entry.status, 422);
    assert.equal(entry.error.code, 'unsupported');
    assert.match(entry.error.message, /cannot preserve the requested web search.*Choose a compatible model.*turn off web search/u);
    assert.deepEqual(entry.modelGroupAdmissions.find(candidate => candidate.groupId === cell.groupId),
      { groupId: cell.groupId, admitted: false, code: 'web-search-unsupported' });
  }
  for (const { body, fidelity } of requests) {
    assert.equal(body.model, cell.model);
    assert.equal(fidelity, 'best_effort');
    assert.equal(body.tool_choice ?? 'auto', 'auto');
    assert.ok(body.tools.some(tool => tool.type === 'web_search' && tool.external_web_access === false));
  }
  const { body, fidelity } = requests[0];
  const result = await fetch(gateway.baseUrl + '/v1/responses', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + gateway.bearer, 'content-type': 'application/json', 'x-tokedex-fidelity-policy': fidelity },
    body: JSON.stringify({ ...body, model: cell.refusalModel }),
  });
  assert.equal(result.status, 422);
  const { error: reason } = await result.json();
  assert.equal(reason.code, 'unsupported');
  assert.equal(reason.message, admissions[0].error.message);
}

export async function runAgentProof(agent, { onTestFinished }, cell) {
  const client = clients[agent];
  const root = await mkdtemp(join(tmpdir(), 'tokedex-proof-'));
  const work = join(root, 'work');
  await mkdir(work);
  onTestFinished(async () => {
    await makeTreeWritable(root);
    // Mirror can finish writing its state during cleanup. Only retry removal.
    await rm(root, EPHEMERAL_REMOVE_OPTIONS);
  });
  const api = cell?.api ?? codingAgentApis(agent)[0];
  const protocol = api === 'chat' ? 'chat-completions' : api;
  const model = cell?.model ?? HEADLESS_AGENT_ROUTES[protocol];
  const dialect = CLIENT_DIALECTS[api];
  let answer;
  let toolReply;
  const provider = await startAgentProvider({
    command: proofCommand, budget: 30,
    recordedReply: async (wire, request, call, text, headers) => {
      const reply = await recordedProofReply(wire, request, call, text, headers);
      if (call && !answer) toolReply = reply.body;
      return reply;
    },
    shellCall: (command, tools) => client.shell(command, tools),
    finishCall: value => client.finish && { ...client.finish, arguments: { summary: value, verified: true } },
    answerFromResults: async results => {
      const value = await proofAnswer(work, results);
      if (value !== undefined) answer = value;
      return value;
    },
  });
  onTestFinished(() => provider.close());
  const serving = [];
  const requests = [];
  const admissions = [];
  const deploymentIds = new Set(cell?.deploymentIds);
  const agentWire = new AgentProviderWire();
  const gateway = await startCompiledGatewayTarget({
    agentWire,
    providerProxyOrigin: provider.origin, environment: {},
    ...(cell?.refusalModel && {
      admissionLogPath: join(root, 'admissions.jsonl'),
      captureRequest: async (request, next) => {
        if (request.url.endsWith('/v1/responses')) {
          const body = await request.clone().json();
          if (body.model === model) requests.push({ body, fidelity: request.headers.get('x-tokedex-fidelity-policy') });
        }
        return next();
      },
    }),
    ...(cell ? { replayOnly: true, isolatedReplayDeployments: deploymentIds, replayReady: deploymentIds,
      onRequest: entry => {
        if (entry.deploymentId && entry.status < 300) serving.push(entry);
        if (entry.modelGroupAdmissions) admissions.push(entry);
      } }
      : { credentialHosts: [hosts[api]] }),
  });
  onTestFinished(() => gateway.stop());
  const advertised = gateway.clientProfile(model, dialect);
  assert.ok(advertised);
  let row = cell?.row ?? { id: model, clientDialects: [dialect], clientProfiles: { [dialect]: advertised } };
  if (cell?.coverage === 'Group controls') {
    // Diagnostic only. The narrower Group controls still obey the router's output limit.
    const profile = { ...row.clientProfiles[dialect], maxOutputTokens: advertised.maxOutputTokens };
    row = { ...row, clientProfiles: { [dialect]: profile } };
  } else {
    assert.deepEqual(row.clientProfiles[dialect], advertised, 'the isolated gateway and replay inventory must agree');
  }
  const budget = await openRequestBudget(gateway.baseUrl, 12, undefined, cell ? undefined : [hosts[api]], true);
  onTestFinished(() => budget.close());
  const guard = await startEgressGuard(budget.baseUrl);
  onTestFinished(() => guard.stop());
  const setup = agentSetup(agent, {
    origin: budget.baseUrl, token: null, models: agentSetupModels(agent, [row], null), catalogue: [row],
  });
  assert.equal(setup.api, api);
  const command = await clientCommand(agent, client, setup, root, work, proofPrompt);
  const errorOffset = provider.errors.length;
  const env = {
    ...smokeEnvironment(), ...guard.environment, HOME: root, USERPROFILE: root, CODEX_HOME: join(root, '.codex'),
    CLAUDE_CONFIG_DIR: join(root, '.claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    TOKEDEX_API_KEY: gateway.bearer, NODE_USE_ENV_PROXY: '1',
    GROK_DISABLE_AUTOUPDATER: '1', GROK_TELEMETRY_ENABLED: '0',
  };
  let stdout = '';
  try {
    await runProcess('/bin/sh', ['-c', command], {
      cwd: work, env, secrets: [gateway.bearer], signal: budget.signal,
      captureOutput: (output) => { stdout = output.stdout; },
    });
  } catch (cause) {
    if (cell?.refusalModel) {
      await verifySearchRefusal(cause, cell, gateway, requests, admissions);
      assert.deepEqual(serving, []);
      assert.deepEqual(provider.requests, []);
      assert.deepEqual(provider.errors, []);
      return;
    }
    throw new Error(`${agent}: ${cause.message}; fixture: ${provider.errors.slice(errorOffset).join(', ')}; gateway: ${JSON.stringify(budget.lastError())}`, { cause });
  }
  assert.ok(!cell?.refusalModel, 'the client must reject a route without cached search support');
  assert.deepEqual(provider.errors.slice(errorOffset), []);
  assert.ok(budget.deploymentAnswered(), JSON.stringify(budget.lastError()));
  const turns = budget.answers().flatMap(({ agentRequest }) => agentRequest
    ? [{ ...agentRequest, outgoingSearch: agentWire.forRequest(agentRequest.requestId) }] : []);
  assert.equal(preservationFailure(turns), undefined);
  // Named models may use code mode without a separate search declaration.
  // The pinned client declares cached search on ordinary router addresses.
  if (cell && agent === 'codex') assert.ok(turns.some(turn => turn.search === 'cached'), 'missing ordinary cached search declaration');
  assert.ok(answer, 'the provider received a UUID matching the execution receipt');
  assert.equal(replayAnswer(agent, stdout, toolReply), answer, 'the final visible reply must contain exactly the recorded answer');

  if (cell) {
    assert.ok(serving.length >= 2, 'missing gateway receipts for the tool call and final turn');
    for (const entry of serving) {
      assert.equal(entry.model, model);
      assert.equal(entry.modelGroupId, cell.routerId);
      assert.equal(entry.groupId, cell.groupId);
      assert.ok(deploymentIds.has(entry.deploymentId), entry.deploymentId);
    }
    for (const request of provider.requests) assert.ok(deploymentIds.has(request.headers['x-replay-deployment']));
  }
}
