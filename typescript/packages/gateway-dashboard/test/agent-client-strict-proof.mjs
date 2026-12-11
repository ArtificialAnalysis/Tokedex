import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { agentSetup, codingAgentApis, shellQuote } from '../src/agent-configs.ts';
import { CLIENT_DIALECTS } from '../src/model-choice.ts';
import { CODEX_QUIET_ARGS, startEgressGuard } from '../../../integration/endpoint/clients/codex-egress.ts';
import { runProcess, smokeEnvironment } from '../../../integration/endpoint/clients/process.ts';
import { HEADLESS_AGENT_ROUTES } from '../../../integration/endpoint/matrix/cells.ts';
import { openRequestBudget } from '../../../integration/endpoint/run/request-budget.ts';
import { startCompiledGatewayTarget } from '../../../integration/endpoint/targets/gateway-compiled.ts';
import { AGENTS, clientCommand, withLastLine } from './agent-client-launch.mjs';
import { proofHosts as hosts, recordedProofReply } from './agent-client-recording.mjs';
import { startAgentProvider } from './agent-client-provider.mjs';
import { proofAnswer, proofCommand, proofPrompt } from './agent-client-proof.mjs';

export const clients = {
  ...AGENTS,
  'grok-build': {
    ...AGENTS['grok-build'],
    // Grok's tool inventory depends on the configured model.
    shell: (command, tools) => tools.includes('run_terminal_command')
      ? { name: 'run_terminal_command', arguments: { command, description: 'Run the proof program' } }
      : AGENTS['grok-build'].shell(command),
  },
  codex: {
    config: '.codex/config.toml',
    shell: (command) => ({ name: 'exec_command', arguments: { cmd: command } }),
    headless: (command, prompt) => withLastLine(command, [
      shellQuote(process.env.CODEX_BIN ?? 'codex'), '-a never -s workspace-write', ...CODEX_QUIET_ARGS.map(shellQuote),
      'exec --json --skip-git-repo-check', shellQuote(prompt),
    ].join(' ')),
  },
  'claude-code': {
    config: '.claude/settings.json',
    files: () => ({ '.claude/.claude.json': '{"hasCompletedOnboarding":true}' }),
    shell: (command) => ({ name: 'Bash', arguments: { command } }),
    headless: (command, prompt) => command.replace(/^claude\b/m, shellQuote(process.env.CLAUDE_BIN ?? 'claude')) +
      ` --print ${shellQuote(prompt)} --output-format json --tools Bash --allowedTools 'Bash(python3 *)' --permission-mode dontAsk --no-session-persistence`,
  },
};

export async function runAgentProof(agent, { onTestFinished }, cell) {
  const client = clients[agent];
  const root = await mkdtemp(join(tmpdir(), 'tokedex-proof-'));
  const work = join(root, 'work');
  await mkdir(work);
  onTestFinished(async () => {
    // Vibe's plugin cache includes read-only directories.
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true }))
      if (entry.isDirectory()) await chmod(join(entry.parentPath, entry.name), 0o700);
    await rm(root, { recursive: true, force: true });
  });
  const api = cell?.api ?? codingAgentApis(agent)[0];
  const protocol = api === 'chat' ? 'chat-completions' : api;
  const model = cell?.model ?? HEADLESS_AGENT_ROUTES[protocol];
  const dialect = CLIENT_DIALECTS[api];
  let answer;
  const provider = await startAgentProvider({
    command: proofCommand, budget: 30, recordedReply: recordedProofReply,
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
  const deploymentIds = new Set(cell?.deploymentIds);
  const gateway = await startCompiledGatewayTarget({
    providerProxyOrigin: provider.origin, environment: {},
    ...(cell ? { replayOnly: true, isolatedReplayDeployments: deploymentIds, replayReady: deploymentIds,
      onRequest: entry => { if (entry.deploymentId && entry.status < 300) serving.push(entry); } }
      : { credentialHosts: [hosts[api]] }),
  });
  onTestFinished(() => gateway.stop());
  const profile = cell?.row.clientProfiles[dialect] ?? gateway.clientProfile(model, dialect);
  assert.ok(profile);
  const budget = await openRequestBudget(gateway.baseUrl, 12, undefined, cell ? undefined : [hosts[api]]);
  onTestFinished(() => budget.close());
  const guard = await startEgressGuard(budget.baseUrl);
  onTestFinished(() => guard.stop());
  const setup = agentSetup(agent, {
    origin: budget.baseUrl, token: null, models: { chat: null, responses: null, messages: null, [api]: model },
    catalogue: [cell?.row ?? { id: model, clientDialects: [dialect], clientProfiles: { [dialect]: profile } }],
  });
  assert.equal(setup.api, api);
  const command = await clientCommand(agent, client, setup, root, work, proofPrompt);
  const errorOffset = provider.errors.length;
  const env = {
    ...smokeEnvironment(), ...guard.environment, HOME: root, USERPROFILE: root, CODEX_HOME: join(root, '.codex'),
    CLAUDE_CONFIG_DIR: join(root, '.claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    TOKEDEX_API_KEY: gateway.bearer, NODE_USE_ENV_PROXY: '1',
    GROK_DISABLE_AUTOUPDATER: '1', GROK_TELEMETRY_ENABLED: '0', GROK_TITLE_REFRESH: '0', GROK_TURN_SUMMARY: '0',
  };
  let stdout = '';
  try {
    await runProcess('/bin/sh', ['-c', command], {
      cwd: work, env, secrets: [gateway.bearer], signal: budget.signal,
      captureOutput: (output) => { stdout = output.stdout; },
    });
  } catch (cause) {
    throw new Error(`${agent}: ${cause.message}; fixture: ${provider.errors.slice(errorOffset).join(', ')}; gateway: ${JSON.stringify(budget.lastError())}`, { cause });
  }
  assert.deepEqual(provider.errors.slice(errorOffset), []);
  assert.ok(budget.deploymentAnswered(), JSON.stringify(budget.lastError()));
  assert.ok(answer, 'the provider received a UUID matching the execution receipt');
  assert.ok(stdout.includes(answer), 'the client delivered the final reply with that UUID');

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
