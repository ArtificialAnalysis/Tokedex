import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  CODING_AGENTS,
  CODING_AGENT_APIS,
  KEY_PLACEHOLDER,
  PRIMARY_CODING_AGENTS,
  agentModelCandidates,
  agentSetup,
  agentSetupModels,
  agentSetupPresentation,
  CODING_AGENT_DOCS,
  agentSetups,
  codingAgentSupportsModel,
  maskKey,
  privateOrigin,
  type AgentSetup,
  type AgentSetupContext,
  type CodingAgentId,
  type SetupMethodKind,
} from './agent-configs.js';

const models: AgentSetupContext['models'] = { chat: 'fixture-chat', messages: 'fixture/messages', responses: 'fixture-responses' };
const token = 'tokedex_ik_fixture-token-0123456789';
const origin = 'https://gateway.example.test/';
const setup = (id: CodingAgentId, context: Partial<AgentSetupContext> = {}): AgentSetup => agentSetup(id, { origin, models, token: null, ...context });
const method = (found: AgentSetup, kind: SetupMethodKind) => {
  const match = found.methods.find((candidate) => candidate.kind === kind);
  assert.ok(match !== undefined, `${found.id} has a ${kind}`);
  return match;
};

describe('coding agent setups', () => {
  it('groups every setup into at most three client tabs with official references and secret-free prompts', () => {
    for (const id of CODING_AGENTS) {
      const presentation = agentSetupPresentation(setup(id, { token }), token);
      assert.ok(presentation.tabs.length <= 3, id);
      assert.equal(presentation.tabs[0]!.kind, 'prompt');
      assert.ok(presentation.tabs.every((tab) => ['Prompt', 'CLI', 'Desktop app'].includes(tab.label)), id);
      const prompt = presentation.tabs[0]!.methods[0]!.text;
      assert.ok(!prompt.includes(token), id);
      assert.ok(!prompt.includes(maskKey(token)), id);
      for (const reference of CODING_AGENT_DOCS[id]) assert.ok(prompt.includes(reference.url), id);
      for (const tab of presentation.tabs) {
        for (const snippet of tab.methods) {
          assert.ok(!snippet.masked.includes(token), id);
          assert.doesNotMatch(snippet.text, /Config file tab|Command tab|Settings tab/, id);
        }
      }
    }
  });



  it('offers every harness once, the primary ones first, each with a way in', () => {
    const all = agentSetups({ origin, models, token: null });
    assert.deepEqual(all.map((found) => found.id), [...CODING_AGENTS]);
    assert.deepEqual(CODING_AGENTS.slice(0, PRIMARY_CODING_AGENTS.length), [...PRIMARY_CODING_AGENTS]);
    for (const found of all) {
      assert.ok(found.methods.length > 0, found.id);
      assert.equal(found.api, CODING_AGENT_APIS[found.id]);
      // The prompt, where there is one, comes first: it is the quickest way in.
      if (found.methods.some((candidate) => candidate.kind === 'prompt')) assert.equal(found.methods[0]!.kind, 'prompt', found.id);
    }
  });

  it('points Claude Code at the gateway origin on Messages, tagged, reading the key from TOKEDEX_API_KEY', () => {
    const claude = setup('claude-code');
    const command = method(claude, 'command').text;

    assert.match(command, /^export ANTHROPIC_AUTH_TOKEN="\$TOKEDEX_API_KEY"$/m);

    assert.match(command, /claude --settings '\{\s*"env": \{/m);
    assert.ok(command.includes('"ANTHROPIC_AUTH_TOKEN": "\'"$ANTHROPIC_AUTH_TOKEN"\'"'));
    assert.match(command, /"ANTHROPIC_API_KEY":\s*""/);
    assert.match(command, /"alwaysThinkingEnabled":\s*false\s*\}'$/m);
    const config = JSON.parse(method(claude, 'config').text) as { env: Record<string, string> };
    assert.deepEqual(config.env, {
      ANTHROPIC_BASE_URL: 'https://gateway.example.test',
      ANTHROPIC_AUTH_TOKEN: KEY_PLACEHOLDER,
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_MODEL: 'fixture/messages',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'fixture/messages',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'fixture/messages',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'fixture/messages',
      ANTHROPIC_CUSTOM_HEADERS: 'x-tokedex-tags: agent:claude-code',
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
      CLAUDE_CODE_EFFORT_LEVEL: 'auto',
    });
  });

  it('keeps setup notes limited to prerequisites and required user actions', () => {
    for (const id of ['claude-code', 'codex', 'pi', 'grok-build', 'kimi-code', 'mirror', 'cline'] as const) {
      assert.equal(setup(id).note, null, id);
    }
    for (const found of agentSetups({ origin, models, token: null })) {
      assert.ok((found.note?.length ?? 0) <= 120, found.id);
      assert.doesNotMatch(found.note ?? '', /Thinking starts|Supported efforts|store: false|translated route|ANTHROPIC_API_KEY/);
    }
  });

  it('suppresses Claude default effort and caps requests to the catalogue output limit', () => {
    const catalogue = [{ id: models.messages!, clientDialects: ['anthropic.messages'], clientProfiles: {
      'anthropic.messages': { providerDialectIds: ['anthropic.messages'], reasoningModes: [], reasoningEfforts: [], fidelityModes: ['strict'] as const, maxOutputTokens: 4096 },
    } }];
    const claude = setup('claude-code', { catalogue });
    const config = JSON.parse(method(claude, 'config').text);
    assert.equal(config.alwaysThinkingEnabled, false);
    assert.equal(config.env.CLAUDE_CODE_EFFORT_LEVEL, 'auto');
    assert.equal(config.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '4096');
    assert.match(method(claude, 'command').text,  /"CLAUDE_CODE_EFFORT_LEVEL":\s*"auto"/);
    assert.match(method(claude, 'command').text, /"CLAUDE_CODE_MAX_OUTPUT_TOKENS":\s*"4096"/);
  });

  it('gives Claude desktop its own gateway profile and an explicit model list', () => {
    const claude = setup('claude-code', { token });
    const desktop = method(claude, 'desktop');
    assert.deepEqual(JSON.parse(desktop.text), {
      inferenceProvider: 'gateway',
      inferenceGatewayBaseUrl: 'https://gateway.example.test',
      inferenceCredentialKind: 'static',
      inferenceGatewayApiKey: token,
      inferenceGatewayAuthScheme: 'bearer',
      inferenceCustomHeaders: { 'x-tokedex-tags': 'agent:claude-code' },
      inferenceModels: [{ name: 'fixture/messages' }],
    });
    assert.match(desktop.where, /Configure Third-Party Inference/);
    assert.match(desktop.steps?.join(' ') ?? '', /settings below.*local Code/);
    assert.match(desktop.steps?.join(' ') ?? '', /local session in the Code tab/);
    assert.match(desktop.troubleshooting?.join(' ') ?? '', /Claude rejects the model ID/);
  });


  it('clears inherited Codex effort and credential settings before a no-effort setup', () => {
    const codex = setup('codex');
    for (const kind of ['command', 'config'] as const) {
      assert.match(method(codex, kind).troubleshooting?.join(' ') ?? '', /Remove model_reasoning_effort and plan_mode_reasoning_effort/);
      assert.match(method(codex, kind).troubleshooting?.join(' ') ?? '', /active profile/);
      assert.match(method(codex, kind).troubleshooting?.join(' ') ?? '', /remove any existing auth, aws or experimental_bearer_token/i);
    }
    assert.match(method(codex, 'prompt').text, /Remove model_reasoning_effort and plan_mode_reasoning_effort/);
    assert.match(method(codex, 'desktop').troubleshooting?.join(' ') ?? '', /Remove model_reasoning_effort and plan_mode_reasoning_effort/);
    assert.doesNotMatch(method(codex, 'config').text, /model_reasoning_effort/);
    assert.doesNotMatch(method(codex, 'prompt').text, /Change model_reasoning_effort in this file/);
  });

  it('has the Codex CLI restart its background server before the first run on a new provider', () => {
    const codex = setup('codex');
    assert.match(method(codex, 'prompt').text, /quit Codex, run codex app-server daemon restart, then start Codex from a shell where TOKEDEX_API_KEY is set/);
    const cli = agentSetupPresentation(codex, null).tabs.find((tab) => tab.kind === 'cli');
    assert.match(cli?.methods.at(-1)?.text ?? '', /\ncodex app-server daemon restart\ncodex$/);
  });

  it('configures coding agents with effort for a provider-hosted model', () => {
    const model = 'fixture-hosted';
    const clientProfile = {
      providerDialectIds: ['openai.chat-completions'], reasoningModes: [], reasoningEfforts: ['low', 'medium', 'high'],
      fidelityModes: ['strict', 'best_effort'] as const,
    };
    const row = {
      id: model, kind: 'custom' as const, clientDialects: ['openai.chat-completions', 'openai.responses'],
      clientProfiles: { 'openai.chat-completions': clientProfile, 'openai.responses': { ...clientProfile, toolNamespaceModes: ['best_effort'] as const } },
    };
    const context = { models: { chat: model, responses: model, messages: null }, catalogue: [row] };
    assert.ok(codingAgentSupportsModel('copilot', row));
    const copilot = setup('copilot', context);
    assert.match(method(copilot, 'command').text, /copilot --reasoning-effort medium/);
    assert.deepEqual(JSON.parse(method(copilot, 'settings').text).supportsReasoningEffort, ['low', 'medium', 'high']);
    const codex = setup('codex', context);
    assert.match(method(codex, 'config').text, /model_reasoning_effort = "medium"/);
    assert.match(method(codex, 'config').text, /model_reasoning_summary = "none"/);
    assert.match(method(codex, 'prompt').text, /The gateway can send low, medium, high. The provider model may reject some levels./);
  });

  it('uses bundled Codex instructions and applies the gateway context limit without a catalogue', () => {
    const catalogue = [{ id: models.responses!, clientDialects: ['openai.responses'], clientProfiles: {
      'openai.responses': { providerDialectIds: ['openai.responses'], reasoningModes: [], reasoningEfforts: ['medium'], fidelityModes: ['strict'] as const, toolNamespaceModes: ['strict'] as const, contextWindowTokens: 32768 },
    } }];
    const codex = setup('codex', { catalogue });
    assert.deepEqual(codex.methods.map(({ kind }) => kind), ['prompt', 'command', 'config', 'desktop']);
    for (const kind of ['command', 'config'] as const) {
      assert.match(method(codex, kind).troubleshooting?.join(' ') ?? '', /Remove any model_catalog_json and model_instructions_file/);
      assert.doesNotMatch(method(codex, kind).text, /model_catalog_json|model_instructions_file|python/i);
      assert.match(method(codex, kind).text, /model_context_window\s*=\s*32768/);
      assert.match(method(codex, kind).text, /plan_mode_reasoning_effort\s*=\s*"medium"/);
    }
    assert.match(method(codex, 'prompt').text, /Remove any model_catalog_json and model_instructions_file/);
  });

  it('offers Codex only routes admitting namespaces in the fidelity mode its setup sends', () => {
    const responses = 'openai.responses';
    const native = { providerDialectIds: [responses], reasoningModes: [], reasoningEfforts: [], fidelityModes: ['strict'] as const };
    const translated = { ...native, providerDialectIds: ['google.generate-content'], fidelityModes: ['strict', 'best_effort'] as const };
    const compatible = [
      { id: 'fixture-native-namespaces', clientDialects: [responses], clientProfiles: { [responses]: { ...native, toolNamespaceModes: ['strict'] as const } } },
      { id: 'fixture-translated-namespaces', clientDialects: [responses], clientProfiles: { [responses]: { ...translated, toolNamespaceModes: ['best_effort'] as const } } },
    ];
    const unsupported = { id: 'fixture-native-no-namespaces', clientDialects: [responses], clientProfiles: { [responses]: native } };
    const wrongFidelity = { id: 'fixture-namespace-wrong-fidelity', clientDialects: [responses], clientProfiles: { [responses]: { ...translated, toolNamespaceModes: ['strict'] as const } } };
    const unknown = { id: 'fixture-missing-profile', clientDialects: [responses] };
    const catalogue = [unsupported, ...compatible, wrongFidelity, unknown];
    assert.deepEqual(agentModelCandidates('codex', catalogue, null).map(({ id }) => id), compatible.map(({ id }) => id));
    assert.equal(agentSetupModels('codex', catalogue, [unsupported.id]).responses, null);
    assert.equal(codingAgentSupportsModel('pi', unsupported), true);
    assert.deepEqual(setup('codex', { catalogue, models: { chat: null, messages: null, responses: unsupported.id } }).methods.map(({ kind }) => kind), ['settings']);
    const translatedSetup = setup('codex', { catalogue, models: { chat: null, messages: null, responses: compatible[1]!.id } });
    assert.match(method(translatedSetup, 'config').text, /"x-tokedex-fidelity-policy" = "best_effort"/u);
  });

  it('enables Codex reasoning summaries only when the route advertises a supported value', () => {
    for (const [reasoningSummaries, summary] of [
      [['auto', 'detailed'], 'auto'],
      [['concise'], 'concise'],
      [['detailed'], 'detailed'],
      [[], 'none'],
      [['future-value'], 'none'],
    ] as const) {
      const catalogue = [{ id: models.responses!, clientDialects: ['openai.responses'], clientProfiles: {
        'openai.responses': { providerDialectIds: ['openai.responses'], reasoningModes: [], reasoningEfforts: ['medium'], reasoningSummaries, fidelityModes: ['strict'] as const, toolNamespaceModes: ['strict'] as const },
      } }];
      const codex = setup('codex', { catalogue });
      assert.ok(method(codex, 'config').text.includes(`model_reasoning_summary = "${summary}"`));
      assert.ok(method(codex, 'command').text.includes(`model_reasoning_summary="${summary}"`));
    }
  });


  it('enables only catalogue-admitted thinking and switches flexible clients to Responses when Chat cannot think', () => {
    const catalogue = [{
      id: 'fixture-chat', clientDialects: ['openai.chat-completions', 'openai.responses'],
      clientProfiles: {
        'openai.chat-completions': { providerDialectIds: [], reasoningModes: [], reasoningEfforts: ['none'], fidelityModes: ['strict'] as const },
        'openai.responses': { providerDialectIds: [], reasoningModes: [], reasoningEfforts: ['low', 'high'], fidelityModes: ['strict'] as const, contextWindowTokens: 45000, maxOutputTokens: 6000 },
      },
    }];
    const pi = setup('pi', { catalogue });
    assert.equal(pi.api, 'responses');
    const config = JSON.parse(method(pi, 'config').text).providers.tokedex;
    assert.equal(config.api, 'openai-responses');
    assert.equal(config.models[0].id, 'fixture-chat', 'changing dialect keeps the selected model');
    assert.equal(config.models[0].reasoning, true);
    assert.deepEqual(config.models[0].thinkingLevelMap, { minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null });
    assert.equal(config.models[0].contextWindow, 45000);
    assert.equal(config.models[0].maxTokens, 6000);
    assert.match(method(pi, 'command').text, /--thinking high$/);
    assert.match(method(pi, 'prompt').text, /\/thinking/);
    const opencode = setup('opencode', { catalogue });
    assert.equal(opencode.api, 'responses');
    const provider = JSON.parse(method(opencode, 'config').text).providers.tokedex;
    assert.equal(provider.package, '@opencode/ai/providers/openai-compatible/responses');
    assert.deepEqual(provider.body, { store: false });
    assert.equal(provider.models['fixture-chat'].settings.reasoningEffort, 'high');
    assert.deepEqual(provider.models['fixture-chat'].capabilities.reasoning.effort, ['low', 'high']);
  });

  it('keeps Chat thinking on its admitted route and disables Pi storage without guessing from a model name', () => {
    const catalogue = [{ id: 'fixture-chat', clientDialects: ['openai.chat-completions'], clientProfiles: {
      'openai.chat-completions': { providerDialectIds: [], reasoningModes: [], reasoningEfforts: ['low', 'medium'], fidelityModes: ['strict'] as const },
    } }];
    const pi = setup('pi', { catalogue });
    assert.equal(pi.api, 'chat');
    const provider = JSON.parse(method(pi, 'config').text).providers.tokedex;
    assert.equal(provider.compat.supportsStore, false);
    assert.equal(provider.models[0].reasoning, true);
    assert.match(method(pi, 'command').text, /--thinking medium$/);
    const unknown = JSON.parse(method(setup('pi'), 'config').text).providers.tokedex;
    assert.equal(unknown.models[0].reasoning, false, 'unreviewed models do not get invented capability facts');
  });

  it('selects Codex compatibility only where the catalogue permits it', () => {
    const catalogue = [{ id: 'fixture-responses', clientDialects: ['openai.responses'], clientProfiles: {
      'openai.responses': { providerDialectIds: [], reasoningModes: [], reasoningEfforts: ['medium'], fidelityModes: ['strict', 'best_effort'] as const, toolNamespaceModes: ['best_effort'] as const },
    } }];
    const codex = setup('codex', { catalogue });
    assert.match(method(codex, 'config').text, /model_reasoning_effort = "medium"/);
    assert.match(method(codex, 'config').text, /"x-tokedex-fidelity-policy" = "best_effort"/);
    assert.doesNotMatch(method(setup('codex'), 'config').text, /x-tokedex-fidelity-policy/);
  });

  it('enables Claude adaptive thinking only where the model admits that mode, retaining effort-only thinking elsewhere', () => {
    const catalogue = (reasoningModes: readonly string[]) => [{ id: 'fixture/messages', clientDialects: ['anthropic.messages'], clientProfiles: {
      'anthropic.messages': { providerDialectIds: [], reasoningModes, reasoningEfforts: ['high'], fidelityModes: ['strict'] as const },
    } }];
    for (const [modes, enabled] of [[['adaptive'], true], [[], false]] as const) {
      const claude = setup('claude-code', { catalogue: catalogue(modes) });
      const config = JSON.parse(method(claude, 'config').text);
      assert.equal(config.alwaysThinkingEnabled, enabled);
      assert.equal(config.env.CLAUDE_CODE_EFFORT_LEVEL, 'high');
      assert.match(method(claude, 'command').text, /"CLAUDE_CODE_EFFORT_LEVEL":\s*"high"/);
    }
  });

  it('routes clients around mandatory cache and history fields, and refuses incompatible Kimi or mixed routes', () => {
    const row = (providerDialectIds: readonly string[]) => ({
      id: 'fixture-any', clientDialects: ['openai.chat-completions', 'openai.responses', 'anthropic.messages'],
      clientProfiles: Object.fromEntries(['openai.chat-completions', 'openai.responses', 'anthropic.messages'].map((dialect) => [dialect, {
        providerDialectIds, reasoningModes: ['adaptive'], reasoningEfforts: ['medium'], fidelityModes: ['strict'] as const,
      }])),
    });
    const context = (providers: readonly string[]): Partial<AgentSetupContext> => ({ models: { chat: 'fixture-any', messages: 'fixture-any', responses: 'fixture-any' }, catalogue: [row(providers)] });
    for (const id of ['grok-build', 'mirror'] as const) {
      assert.equal(setup(id, context(['openai.chat-completions'])).api, 'chat');
      assert.equal(setup(id, context(['anthropic.messages'])).api, 'responses');
      assert.equal(codingAgentSupportsModel(id, row(['openai.chat-completions', 'anthropic.messages'])), false);
    }
    const kimi = setup('kimi-code', context(['anthropic.messages']));
    assert.equal(kimi.api, 'messages');
    assert.match(method(kimi, 'command').text, /KIMI_MODEL_PROVIDER_TYPE=anthropic/);
    assert.match(method(kimi, 'command').text, /^export KIMI_MODEL_BASE_URL=https:\/\/gateway\.example\.test$/m);
    assert.match(method(kimi, 'config').text, /effort = "medium"/);
    const unsupported = setup('kimi-code', context(['openai.chat-completions']));
    assert.deepEqual(unsupported.methods.map((entry) => entry.kind), ['settings']);
    assert.match(method(unsupported, 'settings').text, /Pi or OpenCode/);
    assert.equal(codingAgentSupportsModel('kimi-code', row(['openai.chat-completions'])), false);
  });


  it('offers Copilot only when the generated command can omit unsupported penalty fields', () => {
    const model = 'fixture-copilot';
    const row = (reasoningEfforts: readonly string[]) => ({
      id: model, clientDialects: ['openai.chat-completions'], clientProfiles: {
        'openai.chat-completions': { providerDialectIds: ['openai.chat-completions'], reasoningModes: [], reasoningEfforts, fidelityModes: ['strict'] as const },
      },
    });
    const selected = { chat: model, messages: model, responses: model };
    const unknownProfile = { id: model, clientDialects: ['openai.chat-completions'] };
    for (const candidate of [row([]), row(['none']), unknownProfile]) {
      assert.equal(codingAgentSupportsModel('copilot', candidate), false);
      const found = setup('copilot', { models: selected, catalogue: [candidate] });
      assert.deepEqual(found.methods.map((entry) => entry.kind), ['settings']);
      assert.match(method(found, 'settings').text, /frequency_penalty and presence_penalty/);
      assert.match(method(found, 'settings').text, /Choose another listed model, or use Pi or OpenCode/);
      assert.doesNotMatch(method(found, 'settings').text, /COPILOT_PROVIDER|"url"/);
      assert.equal(codingAgentSupportsModel('opencode', candidate), true, 'other clients do not require Copilot’s penalty workaround');
    }
    const admitted = row(['none', 'low', 'medium']);
    assert.equal(codingAgentSupportsModel('copilot', admitted), true);
    const command = method(setup('copilot', { models: selected, catalogue: [admitted] }), 'command').text;
    assert.match(command, /export COPILOT_MODEL='fixture-copilot'/);
    assert.match(command, /copilot --reasoning-effort medium$/);
  });

  it('intersects model effort support with the client parser instead of emitting an invalid command', () => {
    const model = 'fixture-client-efforts';
    const context = (reasoningEfforts: readonly string[]) => ({
      models: { chat: model, messages: model, responses: model },
      catalogue: [{ id: model, clientDialects: ['openai.chat-completions', 'anthropic.messages'], clientProfiles: {
        'openai.chat-completions': { providerDialectIds: ['openai.chat-completions'], reasoningModes: [], reasoningEfforts, fidelityModes: ['strict'] as const },
        'anthropic.messages': { providerDialectIds: ['openai.chat-completions'], reasoningModes: [], reasoningEfforts, fidelityModes: ['strict'] as const },
      } }],
    });
    const onlyMax = context(['none', 'max']);
    assert.equal(codingAgentSupportsModel('cline', onlyMax.catalogue[0]!), false);
    assert.deepEqual(setup('cline', onlyMax).methods.map((entry) => entry.kind), ['settings']);
    assert.match(method(setup('cline', onlyMax), 'settings').text, /Pi or OpenCode/);
    const shared = setup('cline', context(['none', 'minimal', 'low', 'max']));
    assert.match(method(shared, 'command').text, /cline --thinking low$/);
    for (const id of ['claude-code', 'mirror'] as const) {
      const onlyMinimal = context(['minimal']);
      assert.equal(codingAgentSupportsModel(id, onlyMinimal.catalogue[0]!), false);
      assert.deepEqual(setup(id, onlyMinimal).methods.map((entry) => entry.kind), ['settings']);
    }
    assert.match(method(setup('pi', onlyMax), 'command').text, /--thinking max$/);
    const pi = JSON.parse(method(setup('pi', onlyMax), 'config').text);
    assert.equal(pi.providers.tokedex.models[0].thinkingLevelMap.max, 'max');
    assert.match(method(setup('deepseek-harness', onlyMax), 'config').text, /reasoningEffort: max$/);
    assert.match(method(setup('mirror', onlyMax), 'command').text, /--reasoning-effort max/);
  });

  it('hands off models whose thinking requires a Responses setup these clients cannot use statelessly', () => {
    const model = 'fixture-needs-responses';
    const common = { providerDialectIds: ['openai.responses'], reasoningModes: [], fidelityModes: ['strict'] as const };
    const row = { id: model, clientDialects: ['openai.chat-completions', 'openai.responses'], clientProfiles: {
      'openai.chat-completions': { ...common, reasoningEfforts: ['none'] },
      'openai.responses': { ...common, reasoningEfforts: ['medium'] },
    } };
    for (const id of ['copilot', 'cline'] as const) {
      assert.equal(codingAgentSupportsModel(id, row), false);
      const found = setup(id, { models: { chat: model, messages: model, responses: model }, catalogue: [row] });
      assert.deepEqual(found.methods.map((entry) => entry.kind), ['settings']);
      assert.match(method(found, 'settings').text, /Pi or OpenCode/);
      assert.doesNotMatch(method(found, 'settings').text, /openai-native|cline auth|COPILOT_PROVIDER/);
    }
  });


  it('does not offer Pi-based automatic summaries on Responses-only translated thinking routes', () => {
    const row = { id: 'fixture-translated-summary', clientDialects: ['openai.responses'], clientProfiles: {
      'openai.responses': { providerDialectIds: ['anthropic.messages'], reasoningModes: [], reasoningEfforts: ['medium'], fidelityModes: ['strict'] as const },
    } };
    for (const id of ['pi', 'deepseek-harness'] as const) assert.equal(codingAgentSupportsModel(id, row), false);
    assert.equal(codingAgentSupportsModel('opencode', row), true);
  });




  it('exposes admitted GUI thinking choices and the model\'s own Copilot response budget', () => {
    const catalogue = [{ id: 'fixture-chat', clientDialects: ['openai.chat-completions'], clientProfiles: {
      'openai.chat-completions': { providerDialectIds: [], reasoningModes: [], reasoningEfforts: ['low', 'medium'], fidelityModes: ['strict'] as const, contextWindowTokens: 32000, maxOutputTokens: 2000 },
    } }];
    const copilot = setup('copilot', { catalogue });
    const config = JSON.parse(method(copilot, 'settings').text);
    assert.equal(config.contextWindow, 32000);
    assert.equal(config.maxOutputTokens, 2000);
    const large = [{ ...catalogue[0]!, clientProfiles: { 'openai.chat-completions': { ...catalogue[0]!.clientProfiles['openai.chat-completions'], contextWindowTokens: 400000, maxOutputTokens: 96000 } } }];
    assert.equal(JSON.parse(method(setup('copilot', { catalogue: large }), 'settings').text).maxOutputTokens, 96000, 'a large model maximum is not capped');
    assert.equal(config.vision, false);
    assert.equal(config.thinking, true);
    assert.deepEqual(config.supportsReasoningEffort, ['low', 'medium']);
    assert.equal(config.reasoningEffortFormat, 'chat-completions');
    assert.equal(copilot.note, null);
    assert.match(method(setup('cline', { catalogue }), 'settings').text, /Reasoning Effort: medium/);
    assert.match(setup('cursor', { catalogue }).note ?? '', /public HTTPS/);
  });







  it('carries a key the page holds only in what Copy copies, never in what it shows, and never in a prompt', () => {
    for (const found of agentSetups({ origin, models, token })) {
      for (const candidate of found.methods) {
        assert.equal(candidate.text.includes(token), candidate.containsSecret, `${found.id} ${candidate.kind}`);
        assert.ok(!candidate.masked.includes(token), `${found.id} ${candidate.kind} shows it masked`);
        if (candidate.containsSecret) assert.ok(candidate.masked.includes(maskKey(token)), `${found.id} ${candidate.kind}`);
        if (candidate.kind === 'prompt') assert.equal(candidate.containsSecret, false, found.id);
      }
    }
    assert.match(method(setup('claude-code', { token }), 'command').text, new RegExp(`^export ANTHROPIC_AUTH_TOKEN='${token}'$`, 'm'));
    assert.match(method(setup('codex', { token }), 'command').text, new RegExp(`^export TOKEDEX_API_KEY='${token}'\\n`));
    assert.equal(JSON.parse(method(setup('claude-code', { token }), 'config').text).env.ANTHROPIC_AUTH_TOKEN, token);
  });




  it('warns that Cursor cannot reach an address only this machine or network can', () => {
    assert.match(setup('cursor', { origin: 'http://127.0.0.1:4000' }).note ?? '', /cannot reach this address/);
    assert.match(setup('cursor').note ?? '', /public HTTPS/);
    for (const candidate of ['http://localhost:4000', 'http://10.0.0.5', 'http://192.168.1.2:4000', 'http://172.20.0.1', 'http://gateway.local', 'http://[::1]:4000']) assert.equal(privateOrigin(candidate), true, candidate);
    for (const candidate of ['https://gateway.example.test', 'http://172.32.0.1', 'not a url']) assert.equal(privateOrigin(candidate), false, candidate);
  });

  it('offers Cursor gateway settings only for the editor', () => {
    const presentation = agentSetupPresentation(setup('cursor'), null);
    assert.deepEqual(presentation.tabs.map((tab) => tab.kind), ['prompt', 'desktop']);
    const prompt = presentation.tabs[0]!.methods[0]!.text;
    assert.match(prompt, /In the Cursor editor/);
    assert.doesNotMatch(prompt, /ask whether to configure the CLI/);
    assert.match(prompt, /Use OpenAI API Key: on/);
  });

});
