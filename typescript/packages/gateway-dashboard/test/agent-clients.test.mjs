import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, test } from 'vitest';

import { agentSetup, agentSetupPresentation, shellQuote } from '../src/agent-configs.ts';
import { CODEX_QUIET_ARGS, startEgressGuard } from '../../../integration/endpoint/clients/codex-egress.ts';
import { runProcess, smokeEnvironment } from '../../../integration/endpoint/clients/process.ts';
import { jsonEvents } from '../../../integration/endpoint/scenarios/agent-events.ts';

// Explicit local-client checks. Each run uses generated settings, disposable
// user state and a loopback provider. Missing client binaries fail the run.
const TOKEN = 'tokedex_ik_fixture_client_setup';
const MODEL = 'fixture-model';
const TOOL_OUTPUT = 'TOKEDEX_TOOL_OK';
const PROMPT = `Run printf ${TOOL_OUTPUT} using your shell tool, then reply gateway-ok.`;
const BINARIES = { codex: process.env.CODEX_BIN ?? 'codex', 'claude-code': process.env.CLAUDE_BIN ?? 'claude' };

function event(type, fields) {
  return { type, ...fields };
}

function responsesEvents(body, completed) {
  const response = { id: 'resp_fixture', object: 'response', created_at: 1, model: body.model, status: 'in_progress', output: [], usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } };
  const events = [event('response.created', { response: { ...response } })];
  const shellArguments = {
    exec_command: { cmd: `printf ${TOOL_OUTPUT}`, max_output_tokens: 100 },
    shell_command: { command: `printf ${TOOL_OUTPUT}` },
    shell: { command: ['/bin/sh', '-c', `printf ${TOOL_OUTPUT}`] },
  };
  const shellTool = completed ? undefined : body.tools?.find((tool) => tool.type === 'function' && Object.hasOwn(shellArguments, tool.name));
  assert.ok(completed || shellTool, 'Codex advertises a callable local shell tool');
  const item = completed
    ? { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'in_progress', content: [] }
    : { id: 'fc_fixture', type: 'function_call', name: shellTool.name, call_id: 'call_fixture', status: 'in_progress', arguments: '' };
  events.push(event('response.output_item.added', { output_index: 0, item: { ...item } }));
  if (completed) {
    const fields = { output_index: 0, item_id: item.id, content_index: 0 };
    const part = { type: 'output_text', text: '', annotations: [] };
    events.push(event('response.content_part.added', { ...fields, part: { ...part } }));
    events.push(event('response.output_text.delta', { ...fields, delta: 'gateway-ok' }));
    events.push(event('response.output_text.done', { ...fields, text: 'gateway-ok' }));
    part.text = 'gateway-ok';
    item.content = [part];
    events.push(event('response.content_part.done', { ...fields, part }));
  } else {
    const fields = { output_index: 0, item_id: item.id };
    item.arguments = JSON.stringify(shellArguments[shellTool.name]);
    events.push(event('response.function_call_arguments.delta', { ...fields, delta: item.arguments }));
    events.push(event('response.function_call_arguments.done', { ...fields, arguments: item.arguments }));
  }
  item.status = 'completed';
  events.push(event('response.output_item.done', { output_index: 0, item }));
  events.push(event('response.completed', { response: { ...response, status: 'completed', output: [item] } }));
  return events;
}

function messagesEvents(body, completed) {
  const content = completed
    ? { type: 'text', text: '' }
    : { type: 'tool_use', id: 'toolu_fixture', name: 'Bash', input: {} };
  const delta = completed
    ? { type: 'text_delta', text: 'gateway-ok' }
    : { type: 'input_json_delta', partial_json: JSON.stringify({ command: `printf ${TOOL_OUTPUT}`, description: 'Print the fixture value' }) };
  return [
    event('message_start', { message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } }),
    event('content_block_start', { index: 0, content_block: content }),
    event('content_block_delta', { index: 0, delta }),
    event('content_block_stop', { index: 0 }),
    event('message_delta', { delta: { stop_reason: completed ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } }),
    event('message_stop', {}),
  ];
}

async function fixture(agent) {
  const requests = [];
  const errors = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      if (request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}');
        return;
      }
      assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
      assert.ok(!request.headers['x-api-key'], 'an existing Anthropic key must not conflict with the gateway bearer');
      assert.equal(body.model, MODEL);
      const pathname = new URL(request.url, 'http://fixture.invalid').pathname;
      if (pathname.endsWith('count_tokens')) {
        assert.equal(pathname, '/v1/messages/count_tokens');
        response.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":10}');
        return;
      }
      assert.equal(pathname, agent === 'codex' ? '/v1/responses' : '/v1/messages');
      assert.equal(request.headers['x-tokedex-tags'], `agent:${agent}`);
      assert.equal(body.stream, true);
      const serialized = JSON.stringify(body);
      // Claude Code marks its cache breakpoints only while prompt caching is on; Responses has no such marker.
      if (agent === 'codex') assert.ok(!serialized.includes('cache_control'), 'a Responses request carries no cache_control');
      else assert.ok(serialized.includes('"cache_control"'), 'generated request keeps prompt caching on');
      let completed;
      let events;
      if (agent === 'codex') {
        assert.equal(body.store, false);
        const search = body.tools.find((tool) => tool.type === 'web_search');
        assert.equal(search?.external_web_access, false, 'ordinary sandboxed Codex requests cached search');
        const instructions = [
          body.instructions,
          ...body.input.filter((item) => item.type === 'message' && item.role === 'developer')
            .flatMap((item) => item.content.map((content) => content.text)),
        ].join('\n');
        assert.ok(/\bCodex\b/.test(instructions), 'generated setup sends the installed Codex instructions');
        assert.ok(/\b(?:progress|preamble|commentary)\b/i.test(instructions), 'installed instructions include progress guidance');
        assert.ok(!instructions.includes('Help the user with coding tasks.'), 'generated setup sends no replacement prompt');
        assert.ok(!body.reasoning?.summary, 'generated request disables reasoning summaries');
        assert.ok(!body.reasoning?.effort, 'setup removes the previous model\'s unsupported effort');
        completed = body.input.some((item) => item.type === 'function_call_output' && JSON.stringify(item.output).includes(TOOL_OUTPUT));
        events = responsesEvents(body, completed);
      } else {
        assert.equal(body.max_tokens, 4096, 'generated output budget fits the advertised route');
        assert.ok(!body.output_config?.effort, 'a route without efforts must not inherit the client default');
        completed = body.messages.some((message) => Array.isArray(message.content) && message.content.some((item) => item.type === 'tool_result' && JSON.stringify(item.content).includes(TOOL_OUTPUT)));
        events = messagesEvents(body, completed);
      }
      requests.push({ body, completed });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(events.map((entry) => `event: ${entry.type}\ndata: ${JSON.stringify(entry)}\n\n`).join(''));
    } catch (error) {
      errors.push(error.message);
      response.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { type: 'invalid_request_error', message: error.message } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  onTestFinished(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests, errors };
}

for (const agent of ['codex', 'claude-code']) {
  const modes = agent === 'codex' ? ['command', 'cli'] : ['config', 'cli'];
  for (const mode of modes) {
    test(`${agent} generated ${mode} completes a tool turn with the installed client`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'tokedex-agent-client-'));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const configDir = join(root, agent === 'codex' ? 'custom-codex-home' : '.claude');
      await mkdir(configDir);
      const provider = await fixture(agent);
      const guard = await startEgressGuard(provider.origin);
      onTestFinished(() => guard.stop());
      const dialect = agent === 'codex' ? 'openai.responses' : 'anthropic.messages';
      const profile = { providerDialectIds: [dialect], reasoningModes: [], reasoningEfforts: [], fidelityModes: ['best_effort'], ...(agent === 'codex' ? { toolNamespaceModes: ['best_effort'] } : {}), maxOutputTokens: 4096, contextWindowTokens: 32768 };
      const setup = agentSetup(agent, {
        origin: provider.origin,
        models: { chat: null, responses: MODEL, messages: MODEL },
        token: TOKEN,
        catalogue: [{ id: MODEL, clientDialects: [dialect], clientProfiles: { [dialect]: profile } }],
      });
      const method = (kind) => setup.methods.find((entry) => entry.kind === kind).text;
      const cliCommand = agentSetupPresentation(setup, TOKEN).tabs.find((tab) => tab.kind === 'cli').methods.find((entry) => entry.kind === 'command').text;
      const env = {
        ...smokeEnvironment(), ...guard.environment,
        HOME: root, USERPROFILE: root, CODEX_HOME: configDir, CLAUDE_CONFIG_DIR: configDir,
        TOKEDEX_API_KEY: TOKEN, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ANTHROPIC_API_KEY: 'stale-api-key',
      };
      let command;
      if (agent === 'codex') {
        const existingConfig = [
          'model_reasoning_effort = "xhigh"',
          'plan_mode_reasoning_effort = "xhigh"',
          'model_catalog_json = "stale-catalogue.json"',
          'model_instructions_file = "stale-instructions.md"',
          'hide_agent_reasoning = true',
          '',
        ].join('\n');
        // Apply the generated prerequisite before launching either setup path.
        const setupInstructions = setup.methods.find((entry) => entry.kind === (mode === 'command' ? 'command' : 'config')).troubleshooting.join(' ');
        assert.match(setupInstructions, /Remove model_reasoning_effort and plan_mode_reasoning_effort/);
        assert.match(setupInstructions, /Remove any model_catalog_json and model_instructions_file overrides/);
        const cleanedConfig = existingConfig.replace(/^(?:model_reasoning_effort|plan_mode_reasoning_effort|model_catalog_json|model_instructions_file) = .*\n/gm, '');
        assert.doesNotMatch(mode === 'cli' ? cliCommand : method(mode), /model_catalog_json|model_instructions_file|TOKEDEX_CODEX_BIN|python3/);
        if (mode !== 'command') {
          await writeFile(join(configDir, 'config.toml'), cleanedConfig + method('config'));
        } else {
          await writeFile(join(configDir, 'config.toml'), cleanedConfig + '\n[model_providers.tokedex]\nrequires_openai_auth = true\nexperimental_bearer_token = "stale-token"\n');
        }
        const safety = ['-a', 'never', '-s', 'read-only', ...CODEX_QUIET_ARGS].map(shellQuote).join(' ');
        const invocation = `${shellQuote(BINARIES[agent])} ${safety}`;
        const execute = ` exec --json --skip-git-repo-check ${shellQuote(PROMPT)}`;
        command = mode === 'command' ? method('command').replace(/^codex -m /m, `${invocation} -m `) + execute : cliCommand.replace(/^codex$/m, invocation) + execute;
      } else {
        const savedSettings = {
          env: {
            ANTHROPIC_API_KEY: 'stale-api-key',
            ANTHROPIC_AUTH_TOKEN: 'stale-bearer',
            ANTHROPIC_BASE_URL: `${provider.origin}/stale`,
            ANTHROPIC_MODEL: 'stale-model',
            CLAUDE_CODE_EFFORT_LEVEL: 'high',
            CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000',
            TOKEDEX_UNRELATED_SETTING: 'preserved',
          },
          alwaysThinkingEnabled: true,
        };
        const generatedSettings = mode === 'config' ? JSON.parse(method('config')) : {};
        const settings = { ...savedSettings, ...generatedSettings, env: { ...savedSettings.env, ...generatedSettings.env } };
        assert.equal(settings.env.TOKEDEX_UNRELATED_SETTING, 'preserved');
        await writeFile(join(configDir, 'settings.json'), JSON.stringify(settings));
        await writeFile(join(configDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
        const invocation = shellQuote(BINARIES[agent]);
        const execute = ` --print ${shellQuote(PROMPT)} --output-format json --tools Bash --allowedTools 'Bash(printf *)' --permission-mode dontAsk --no-session-persistence`;
        command = mode === 'config' ? invocation + execute : cliCommand.replace(/^claude /m, `${invocation} `) + execute;
      }
      let result;
      try {
        result = await runProcess('/bin/sh', ['-c', command], { cwd: root, env, secrets: [TOKEN], processTimeoutMs: 45_000 });
      } catch (error) {
        assert.fail(`${error.message}\nFixture errors: ${provider.errors.join('\n')}`);
      }
      assert.deepEqual(provider.errors, []);
      assert.ok(provider.requests.length >= 2, 'client sends a tool request and follow-up');
      assert.ok(provider.requests.some((request) => request.completed), 'client executes the shell tool and returns its output');
      const events = jsonEvents(result.output);
      if (agent === 'codex') {
        assert.ok(events.some((entry) => entry.type === 'turn.completed'));
        assert.ok(events.some((entry) => entry.type === 'item.completed' && entry.item?.type === 'agent_message' && entry.item.text === 'gateway-ok'));
      } else {
        assert.ok(events.some((entry) => entry.type === 'result' && entry.is_error === false && entry.result === 'gateway-ok'));
      }
    });
  }
}
