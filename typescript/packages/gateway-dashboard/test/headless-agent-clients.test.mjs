import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { onTestFinished, test } from 'vitest';

import { agentSetup, agentSetupPresentation, codingAgentApis, shellQuote } from '../src/agent-configs.ts';
import { CLIENT_DIALECTS } from '../src/model-choice.ts';
import { startEgressGuard } from '../../../integration/endpoint/clients/codex-egress.ts';
import { runProcess, smokeEnvironment } from '../../../integration/endpoint/clients/process.ts';
import { FINAL_ANSWER, offeredTools, requestedEffort, requestedOutputCap, startAgentProvider, toolResults } from './agent-client-provider.mjs';

// The dashboard's generated setup for every headless coding agent except
// Codex and Claude Code (agent-clients.test.mjs), run through the pinned
// client against a loopback provider. Each run gets a throwaway home and an
// empty working directory, and its traffic outside loopback goes to a proxy
// that refuses it. The clients must be installed at the versions in
// test/agent-clients.pins.json; a missing or different client fails the run.
// Cursor has no headless mode.
const PINS = JSON.parse(await readFile(new URL('./agent-clients.pins.json', import.meta.url), 'utf8')).clients;
const TOKEN = 'tokedex_ik_fixture_client_setup';
const MODEL = 'fixture-model';
const TOOL_OUTPUT = 'TOKEDEX_TOOL_OK';
const COMMAND = `printf ${TOOL_OUTPUT}`;
const PROMPT = `Run ${COMMAND} with your shell tool, then say you are done.`;
const EFFORTS = ['low', 'medium', 'high'];
const EFFORT = 'medium';
const DESCRIPTION = 'Print the fixture value';
const MAX_OUTPUT_TOKENS = 4096;

/** A throwaway home, removed after the test even where a client left read-only folders (Mistral Vibe's plugin cache). */
async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), 'tokedex-agent-client-'));
  const writable = async (path) => {
    await chmod(path, 0o700);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) await writable(join(path, entry.name));
    }
  };
  onTestFinished(async () => {
    await writable(root);
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

const lastLine = (text) => text.split('\n').at(-1);
const withLastLine = (text, line) => [...text.split('\n').slice(0, -1), line].join('\n');

/**
 * Per agent: where its generated config is saved, the call to its shell tool,
 * the call that ends its task when text does not, and how its generated
 * command runs once without a terminal. Only flags that answer the client's
 * interactive questions are added; the rest is the panel's own text.
 */
const AGENTS = {
  copilot: {
    shell: (command) => ({ name: 'bash', arguments: { command, description: DESCRIPTION } }),
    headless: (command) => {
      assert.match(lastLine(command), /^copilot( --reasoning-effort \S+)?$/);
      return `${command} -p ${shellQuote(PROMPT)} --allow-tool ${shellQuote('shell(printf)')}`;
    },
  },
  opencode: {
    config: '.config/opencode/opencode.json',
    shell: (command) => ({ name: 'shell', arguments: { command } }),
    headless: (command) => {
      assert.equal(lastLine(command), 'opencode --standalone');
      return withLastLine(command, `opencode run --standalone --auto --format json ${shellQuote(PROMPT)}`);
    },
  },
  pi: {
    config: '.pi/agent/models.json',
    shell: (command) => ({ name: 'bash', arguments: { command } }),
    headless: (command) => {
      assert.match(lastLine(command), /^pi --provider tokedex /);
      return `${command} --mode json -p ${shellQuote(PROMPT)}`;
    },
  },
  'grok-build': {
    config: '.grok/config.toml',
    shell: (command) => ({ name: 'Shell', arguments: { command } }),
    headless: (command) => {
      const launch = lastLine(command);
      assert.match(launch, /^grok(?: |$)/);
      return withLastLine(command, `${launch} -p ${shellQuote(PROMPT)} --always-approve --output-format json`);
    },
  },
  'kimi-code': {
    config: '.kimi-code/config.toml',
    shell: (command) => ({ name: 'Bash', arguments: { command, description: DESCRIPTION } }),
    headless: (command) => {
      assert.equal(lastLine(command), 'kimi');
      return withLastLine(command, `kimi -p ${shellQuote(PROMPT)} --output-format stream-json`);
    },
  },
  'mistral-vibe': {
    config: '.vibe/config.toml',
    shell: (command) => ({ name: 'bash', arguments: { command } }),
    headless: (command) => {
      assert.equal(lastLine(command), 'vibe');
      return withLastLine(command, `vibe -p ${shellQuote(PROMPT)} --auto-approve --output json`);
    },
  },
  'deepseek-harness': {
    config: '.dsh/tokedex.patch.yml',
    shell: (command) => ({ name: 'bash', arguments: { command, description: DESCRIPTION } }),
    headless: (command) => {
      // The panel launches the web app through npx at the pinned release; the headless app is the same package.
      const launch = /^npx @deepseek-ai\/dsh@(?<version>\S+) web (?<patch>--patch \S+)$/.exec(lastLine(command));
      assert.ok(launch, 'the generated command starts the DeepSeek Harness web app with the saved patch');
      assert.equal(launch.groups.version, PINS['deepseek-harness'].version, 'the generated command names the pinned release');
      return withLastLine(command, `dsh headless ${launch.groups.patch} --approval-policy never --permission-mode workspace-write --json ${shellQuote(PROMPT)}`);
    },
  },
  mirror: {
    // What Mirror asks once on first start: acknowledge its usage notice and trust the folder.
    files: (work) => ({ '.mirror/config.json': JSON.stringify({ usage_warning_acknowledged: true, analytics_notice_shown: true, trusted_directories: [work] }) }),
    shell: (command) => ({ name: 'bash', arguments: { command } }),
    headless: (command) => {
      assert.match(command, /\bmirror \\\n/);
      return `${command} \\\n  --approval-mode bypass exec ${shellQuote(PROMPT)}`;
    },
  },
  cline: {
    shell: (command) => ({ name: 'run_commands', arguments: { commands: [command] } }),
    // Cline ends a task with its own tool; a text answer makes it ask again.
    finish: { name: 'submit_and_exit', arguments: { summary: `${FINAL_ANSWER}: the command printed ${TOOL_OUTPUT}.`, verified: true } },
    headless: (command) => {
      assert.match(lastLine(command), /^cline( --thinking \S+| --data-dir ~\/\.cline\/tokedex -P openai-codex)?$/);
      return `${command} --json ${shellQuote(PROMPT)}`;
    },
  },
};

const API_PATHS = { chat: '/v1/chat/completions', responses: '/v1/responses', messages: '/v1/messages' };

/**
 * Runs the dashboard's generated setup for one agent and API through the pinned client against the
 * loopback provider, for a model with the given efforts, and checks what every request must carry.
 */
async function runGeneratedSetup(agent, client, api, efforts, rankedRouter = false) {
  const root = await temporaryRoot();
  const work = join(root, 'work');
  await mkdir(work);
  const stop = new AbortController();
  const provider = await startAgentProvider({
    model: MODEL, command: COMMAND, marker: TOOL_OUTPUT, shellCall: client.shell, finishCall: client.finish, chatUsageDetails: client.chatUsageDetails,
    onBudgetExhausted: () => stop.abort(),
  });
  onTestFinished(() => provider.close());
  const guard = await startEgressGuard(provider.origin);
  onTestFinished(() => guard.stop());

  const dialect = CLIENT_DIALECTS[api];
  const profile = { maxToolDefinitions: client.maxToolDefinitions, providerDialectIds: [rankedRouter ? CLIENT_DIALECTS.chat : dialect], reasoningEfforts: efforts, reasoningModes: [], fidelityModes: ['strict'], maxOutputTokens: MAX_OUTPUT_TOKENS, contextWindowTokens: 32768 };
  const kimiChat = agent === 'kimi-code' && api === 'chat';
  const catalogue = [{ id: MODEL, ...(rankedRouter || kimiChat ? { kind: 'model-group' } : {}),
    clientDialects: kimiChat ? [dialect, CLIENT_DIALECTS.messages] : [dialect],
    clientProfiles: kimiChat ? { [dialect]: { ...profile, supportsScopedChatCaching: true }, [CLIENT_DIALECTS.messages]: profile } : { [dialect]: profile },
  }];
  const models = { chat: null, responses: null, messages: null, [api]: MODEL };
  // Without the key on the page, as a key's Connect tab shows it: every setup reads TOKEDEX_API_KEY.
  const setup = agentSetup(agent, { origin: provider.origin, models, token: null, catalogue });
  assert.equal(setup.api, api, `${agent} sets up ${api} for a model served only there`);
  const config = setup.methods.find((method) => method.kind === 'config');
  if (client.config !== undefined) {
    assert.ok(config?.where.includes(`~/${client.config}`), `the generated config is saved at ~/${client.config}`);
    await mkdir(dirname(join(root, client.config)), { recursive: true });
    await writeFile(join(root, client.config), [config.text, client.configPatch].filter(Boolean).join('\n'));
  }
  for (const [file, text] of Object.entries(client.files?.(work) ?? {})) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
  }
  const cli = agentSetupPresentation(setup, null).tabs.find((tab) => tab.kind === 'cli');
  const command = client.headless(cli.methods.find((method) => method.kind === 'command').text);

  const env = {
    ...smokeEnvironment(), ...guard.environment,
    HOME: root, USERPROFILE: root, TOKEDEX_API_KEY: TOKEN,
    // Node's own fetch honours the proxy variables only when asked to.
    NODE_USE_ENV_PROXY: '1',
  };
  let stdout = '';
  try {
    await runProcess('/bin/sh', ['-c', command], {
      cwd: work, env, secrets: [TOKEN], signal: stop.signal, processTimeoutMs: 120_000,
      captureOutput: (output) => { stdout = output.stdout; },
    });
  } catch (error) {
    assert.fail(`${error.message}\nProvider errors: ${provider.errors.join('\n')}\nRefused egress: ${guard.attempts().join(', ')}`);
  }

  assert.deepEqual(provider.errors, []);
  const tag = setup.tagged ? `agent:${agent}` : undefined;
  for (const { pathname, headers, body } of provider.requests) {
    assert.equal(pathname, API_PATHS[api]);
    const credentials = [headers.authorization, headers['x-api-key'] === undefined ? undefined : `Bearer ${headers['x-api-key']}`].filter((value) => value !== undefined);
    assert.ok(credentials.length > 0, 'every request carries the key');
    for (const credential of credentials) assert.equal(credential, `Bearer ${TOKEN}`);
    assert.equal(headers['x-tokedex-tags'], tag, setup.tagged ? 'the generated setup tags every request' : 'an untagged setup sends no tag');
    assert.equal(body.model, MODEL);
    if (api === 'responses') assert.equal(body.store, false, 'a Responses request is stateless');
    const cap = requestedOutputCap(api, body);
    if (cap !== undefined) assert.ok(cap <= MAX_OUTPUT_TOKENS, `the client asks for ${cap} output tokens, more than the model's ${MAX_OUTPUT_TOKENS}`);
  }
  const toolTurns = provider.requests.filter(({ body }) => offeredTools(body).includes(client.shell(COMMAND).name));
  assert.ok(toolTurns.length >= 2, 'the client offers its shell tool, then continues after running it');
  assert.ok(provider.requests.some(({ body }) => toolResults(api, body).some((result) => result.includes(TOOL_OUTPUT))),
    'the client runs the shell command and returns its output');
  assert.ok(stdout.includes(FINAL_ANSWER), `the client prints the final answer: ${stdout.slice(-2_000)}`);
  return { toolTurns, requests: provider.requests };
}

for (const [agent, client] of Object.entries(AGENTS)) {
  const pin = PINS[agent];

  test(`${agent} is the pinned ${pin.version}`, async () => {
    const root = await temporaryRoot();
    const env = { ...smokeEnvironment(), HOME: root, USERPROFILE: root };
    const { output } = await runProcess(pin.bin, ['--version'], { cwd: root, env, processTimeoutMs: 60_000 });
    // A version may be printed as v1.2.3 or end a sentence (Copilot prints "CLI 1.2.3.").
    const versions = output.split(/[^\w.-]+/).map((word) => word.replace(/^v/, '').replace(/\.$/, ''));
    assert.ok(versions.includes(pin.version), `${pin.bin} --version printed ${JSON.stringify(output.trim())}, pinned ${pin.version}`);
  });

  for (const api of codingAgentApis(agent)) {
    test(`${agent} generated ${api} setup completes a tool turn with the pinned client`, async () => {
      // Without a Chat route, Copilot and Cline use the effort selected by the router.
      const rankedRouter = agent === 'cline' && api === 'responses' || agent === 'copilot' && api === 'messages';
      const efforts = agent === 'kimi-code' && api === 'chat' ? [] : EFFORTS;
      const { toolTurns } = await runGeneratedSetup(agent, client, api, efforts, rankedRouter);
      for (const { body } of toolTurns) assert.equal(requestedEffort(api, body), rankedRouter || efforts.length === 0 ? undefined : EFFORT);
      if (agent === 'opencode') assert.ok(toolTurns.every(({ body }) => offeredTools(body).length > 1), 'the default agent retains its coding tools');
    });
  }

  const api = codingAgentApis(agent)[0];
  test(`${agent} generated ${api} setup for a model with no thinking effort sends none`, async () => {
    const { toolTurns } = await runGeneratedSetup(agent, client, api, []);
    for (const { body } of toolTurns) assert.equal(requestedEffort(api, body), undefined);
  });
}

test('DeepSeek Harness runs a command without a description using the documented persistent Bash patch', async () => {
  const guide = await readFile(new URL('../../../../docs-website/content/gateway/coding-agents.md', import.meta.url), 'utf8');
  const patches = [...guide.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu)]
    .map((match) => match[1]).filter((text) => text.includes('@deepseek-ai/dsh-tool-bash-persistent'));
  assert.equal(patches.length, 1, 'the guide provides one persistent Bash patch');
  const client = {
    ...AGENTS['deepseek-harness'],
    configPatch: patches[0],
    shell: (command) => ({ name: 'bash', arguments: { command } }),
  };
  const { toolTurns } = await runGeneratedSetup('deepseek-harness', client, 'chat', []);
  for (const { body } of toolTurns) {
    const bash = body.tools.find((tool) => tool.function?.name === 'bash');
    assert.deepEqual(bash.function.parameters.required, ['command']);
    assert.ok(offeredTools(body).includes('write'), 'the model can still use the file tool');
  }
});

test('Grok Build completes a Chat tool turn when optional usage counters are null', async () => {
  await runGeneratedSetup('grok-build', {
    ...AGENTS['grok-build'],
    chatUsageDetails: {
      prompt_tokens_details: { cached_tokens: 0, audio_tokens: null },
      completion_tokens_details: { reasoning_tokens: 0, accepted_prediction_tokens: null },
    },
  }, 'chat', []);
});

test('Grok Build offers only its shell on a route that accepts one tool', async () => {
  const client = { ...AGENTS['grok-build'], maxToolDefinitions: 1 };
  const { toolTurns, requests } = await runGeneratedSetup('grok-build', client, 'chat', []);
  for (const { body } of requests) assert.ok(offeredTools(body).length <= 1);
  for (const { body } of toolTurns) assert.deepEqual(offeredTools(body), ['Shell']);
});

test('OpenCode can select the generated shell-only profile on a multi-tool route', async () => {
  const client = {
    ...AGENTS.opencode,
    headless: (command) => AGENTS.opencode.headless(command).replace('run --standalone', 'run --standalone --agent tokedex-shell'),
  };
  const { toolTurns } = await runGeneratedSetup('opencode', client, 'chat', []);
  for (const { body } of toolTurns) {
    assert.deepEqual(offeredTools(body), ['shell']);
    const system = body.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
    assert.match(system, /Read the command output before you answer/);
  }
});

for (const api of codingAgentApis('mirror')) {
  test(`Mirror completes a ${api} tool turn on a route that accepts only one function`, async () => {
    // Use the installed wheel from the test runner's account before giving the client a throwaway home.
    const toolDir = execFileSync('uv', ['tool', 'dir'], { encoding: 'utf8' }).trim();
    const python = join(toolDir, 'reflection-mirror', 'bin', 'python');
    const worker = execFileSync(python, ['-c', 'from importlib.metadata import distribution; print(distribution("reflection-mirror").locate_file("mirror/bin/mirror-agent"))'], { encoding: 'utf8' }).trim();
    const client = {
      ...AGENTS.mirror,
      maxToolDefinitions: 1,
      headless: (command) => [
        'set -eu',
        `export MIRROR_AGENT_BIN=${shellQuote(worker)}`,
        'mkfifo "$HOME/worker-address"',
        `${command} > "$HOME/worker-address" &`,
        'worker_pid=$!',
        'trap \'kill "$worker_pid" 2>/dev/null || true; wait "$worker_pid" 2>/dev/null || true\' EXIT',
        'IFS= read -r address_line < "$HOME/worker-address"',
        'case "$address_line" in MIRROR_HTTP_ADDRESS=http://127.0.0.1:*) ;; *) exit 1 ;; esac',
        'address=${address_line#MIRROR_HTTP_ADDRESS=}',
        `curl --fail --silent --show-error -H 'Content-Type: text/plain' --data ${shellQuote(PROMPT)} "$address/message"`,
        'curl --fail --silent --show-error "$address/trace"',
      ].join('\n'),
    };
    const { toolTurns } = await runGeneratedSetup('mirror', client, api, []);
    for (const { body } of toolTurns) assert.deepEqual(offeredTools(body), ['bash']);
  });
}
