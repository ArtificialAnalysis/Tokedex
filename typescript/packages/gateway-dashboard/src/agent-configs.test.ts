import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { parseCatalogueModels, parseKeySetupEfforts, withKeySetupEfforts } from './user-management/shared.js';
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
  it('excludes a text-only model for every agent and still offers a tool-capable dialect', () => {
    const chat = 'openai.chat-completions';
    const messages = 'anthropic.messages';
    const profile = { providerDialectIds: [chat], reasoningEfforts: [], reasoningModes: [], fidelityModes: ['strict'] as const };
    const textOnly = { id: 'fixture-text', clientDialects: [chat], clientProfiles: { [chat]: { ...profile, functionTools: false as const } } };
    for (const agent of CODING_AGENTS) assert.equal(codingAgentSupportsModel(agent, textOnly), false, agent);
    const selected = setup('pi', { catalogue: [textOnly], models: { chat: textOnly.id, messages: null, responses: null } });
    assert.match(method(selected, 'settings').text, /cannot call the tools/);
    assert.equal(codingAgentSupportsModel('copilot', { ...textOnly, clientDialects: [chat, messages], clientProfiles: {
      [chat]: profile, [messages]: { ...profile, functionTools: false },
    } }), true);
  });

  it('guards manual shell setup against an unset key instead of exporting a placeholder', () => {
    for (const id of ['codex', 'claude-code'] as const) {
      const cli = agentSetupPresentation(setup(id), null).tabs.find((tab) => tab.kind === 'cli');
      const command = cli?.methods.find((method) => method.kind === 'command')?.text ?? '';
      assert.ok(command.includes('${TOKEDEX_API_KEY:?'), id);
      assert.ok(!command.includes(KEY_PLACEHOLDER), id);
    }
  });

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

  it('gives Kimi Code the route’s context window and output cap', () => {
    const profile = { providerDialectIds: ['anthropic.messages'], reasoningModes: [], reasoningEfforts: [], fidelityModes: ['strict'] as const, maxOutputTokens: 30000, contextWindowTokens: 32768 };
    const kimi = setup('kimi-code', { models: { chat: null, responses: null, messages: models.messages! }, catalogue: [{ id: models.messages!, clientDialects: ['anthropic.messages'], clientProfiles: { 'anthropic.messages': profile } }] });
    assert.match(method(kimi, 'command').text, /\nexport KIMI_MODEL_MAX_CONTEXT_SIZE=32768\nexport KIMI_MODEL_MAX_OUTPUT_SIZE=16384\n/);
    assert.doesNotMatch(method(setup('kimi-code'), 'command').text, /KIMI_MODEL_MAX_/, 'without a catalogue Kimi Code keeps its own limits');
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


  it('prefers native Codex search within the key and keeps explicit picks', () => {
    const dialect = 'openai.responses';
    const rows = parseCatalogueModels({ data: ['translated', 'native', 'disabled'].map((codexSearch) => ({
      id: `fixture-${codexSearch}`, codexSearch, clientDialects: [dialect],
      clientProfiles: { [dialect]: { providerDialectIds: [dialect], fidelityModes: ['strict'], toolNamespaceModes: ['strict'] } },
    })) });
    assert.equal(agentSetupModels('codex', rows, null).responses, 'fixture-native');
    assert.equal(agentSetupModels('codex', rows, ['fixture-disabled', 'fixture-translated']).responses, 'fixture-translated');
    assert.equal(agentSetupModels('codex', rows, null, { chosen: { responses: 'fixture-disabled' } }).responses, 'fixture-disabled');
    const confined = withKeySetupEfforts(rows, parseKeySetupEfforts({ data: [
      { id: 'fixture-translated', clientDialect: dialect, codexSearch: 'disabled' },
    ] }));
    assert.deepEqual(confined.map((row) => row.codexSearch), ['disabled', 'incompatible', 'incompatible']);
    assert.ok(withKeySetupEfforts(rows, null).every((row) => row.codexSearch === undefined));
  });

  it('applies an explicit Codex search choice to prompt, command and shared desktop config', () => {
    for (const mode of ['cached', 'disabled'] as const) {
      const configured = setup('codex', { codexSearchMode: mode });
      for (const kind of ['prompt', 'config', 'desktop', 'command'] as const) {
        const compact = (agent: AgentSetup) => method(agent, kind).text.replaceAll(' ', '');
        assert.ok(compact(configured).includes(`web_search="${mode}"`));
        assert.ok(!compact(setup('codex')).includes('web_search='));
      }
    }
  });

  it('warns that Codex with full access asks for live search whatever its cached setting says', () => {
    for (const mode of ['cached', undefined] as const) {
      const codex = setup('codex', mode === undefined ? {} : { codexSearchMode: mode });
      for (const text of [method(codex, 'prompt').text, method(codex, 'config').troubleshooting?.join(' ') ?? '']) {
        assert.match(text, /danger-full-access/);
        assert.match(text, /requests live web search even when its search setting is cached/);
        assert.match(text, /read-only or workspace-write sandbox/);
      }
    }
    // Without search there is nothing to keep in the cache.
    assert.doesNotMatch(method(setup('codex', { codexSearchMode: 'disabled' }), 'prompt').text, /danger-full-access/);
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

  it('sets coding agents to an effort every member admits, not one only some members admit', () => {
    const model = 'fixture-shared';
    const clientProfile = {
      providerDialectIds: ['openai.chat-completions'], reasoningModes: [], reasoningEfforts: ['low', 'medium', 'high'], sharedReasoningEfforts: ['high'],
      fidelityModes: ['strict', 'best_effort'],
    };
    // The catalogue reaches the browser through the control API's parser, as the setup page reads it.
    const catalogue = parseCatalogueModels({ data: [{
      object: 'catalogue_model', id: model, kind: 'group', clientDialects: ['openai.chat-completions', 'openai.responses'],
      clientProfiles: { 'openai.chat-completions': clientProfile, 'openai.responses': { ...clientProfile, toolNamespaceModes: ['best_effort'] } },
    }] });
    const context = { models: { chat: model, responses: model, messages: null }, catalogue };
    const copilot = setup('copilot', context);
    assert.match(method(copilot, 'command').text, /copilot --reasoning-effort high/);
    assert.deepEqual(JSON.parse(method(copilot, 'settings').text).supportsReasoningEffort, ['high']);
    assert.match(method(setup('codex', context), 'config').text, /model_reasoning_effort = "high"/);
  });

  it('sets a coding agent\'s default from the members not fixed at max when those leave max as the only shared effort', () => {
    const model = 'fixture-fixed-max';
    const effortOf = (profile: Record<string, unknown>, keySetup?: readonly string[]) => {
      const base = { providerDialectIds: ['anthropic.messages'], reasoningModes: [], fidelityModes: ['strict', 'best_effort'] };
      // The catalogue and the key's setup efforts reach the browser through the control API's parsers, as the setup page reads them.
      const rows = parseCatalogueModels({ data: [{
        object: 'catalogue_model', id: model, kind: 'group', clientDialects: ['anthropic.messages', 'openai.responses'],
        clientProfiles: { 'anthropic.messages': { ...base, ...profile }, 'openai.responses': { ...base, providerDialectIds: ['openai.responses'], toolNamespaceModes: ['best_effort'], ...profile } },
      }] });
      const keyed = parseKeySetupEfforts({ object: 'list', data: keySetup === undefined ? [] : ['anthropic.messages', 'openai.responses'].map((clientDialect) =>
        ({ object: 'setup_efforts', id: model, clientDialect, setupReasoningEfforts: keySetup })) });
      const catalogue = withKeySetupEfforts(rows, keyed);
      const context = { models: { chat: null, responses: model, messages: model }, catalogue };
      const codex = /model_reasoning_effort = "([a-z]+)"/u.exec(method(setup('codex', context), 'config').text)?.[1];
      return [JSON.parse(method(setup('claude-code', context), 'config').text).env.CLAUDE_CODE_EFFORT_LEVEL, codex];
    };
    const union = ['low', 'medium', 'high', 'max'];
    // Members with low, high and max share them, and one member fixed at max narrows the shared efforts to max.
    assert.deepEqual(effortOf({ reasoningEfforts: union, sharedReasoningEfforts: ['max'] }, ['low', 'high', 'max']), ['high', 'high']);
    // Without the key's own view, the setup keeps what every member shares; the catalogue's word for the others is not read.
    assert.deepEqual(effortOf({ reasoningEfforts: union, sharedReasoningEfforts: ['max'], setupReasoningEfforts: ['low', 'high', 'max'] }), ['max', 'max']);
    // Only the member fixed at max is enabled.
    assert.deepEqual(effortOf({ reasoningEfforts: ['max'] }), ['max', 'max']);
    // The other members share nothing Claude Code can send; Codex can send minimal.
    assert.deepEqual(effortOf({ reasoningEfforts: ['minimal', ...union], sharedReasoningEfforts: ['max'] }, ['minimal']), ['max', 'minimal']);
    // A shared effort other than max is not replaced, and no shared effort is not either.
    assert.deepEqual(effortOf({ reasoningEfforts: union, sharedReasoningEfforts: ['medium'] }, ['low', 'medium', 'high']), ['medium', 'medium']);
    assert.deepEqual(effortOf({ reasoningEfforts: union, sharedReasoningEfforts: [] }, ['low', 'medium', 'high']), ['auto', undefined]);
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

  it('explains single-tool routes to Vibe users and keeps other routes selectable', () => {
    const responses = 'openai.responses';
    const profile = { providerDialectIds: [responses], reasoningModes: [], reasoningEfforts: [], fidelityModes: ['strict'] as const };
    const single = { id: 'fixture-single', clientDialects: [responses], clientProfiles: { [responses]: { ...profile, maxToolDefinitions: 1 } } };
    const normal = { id: 'fixture-normal', clientDialects: [responses], clientProfiles: { [responses]: profile } };
    const catalogue = [single, normal];
    assert.equal(codingAgentSupportsModel('mistral-vibe', single), false);
    assert.equal(codingAgentSupportsModel('mistral-vibe', normal), true);
    assert.deepEqual(agentModelCandidates('mistral-vibe', catalogue, null).map((row) => row.id), [normal.id]);
    for (const selected of [single.id, null]) {
      const guide = setup('mistral-vibe', { catalogue, allowedModels: [single.id], models: { chat: null, messages: null, responses: selected } });
      assert.deepEqual(guide.methods.map((item) => item.kind), ['settings']);
      assert.match(method(guide, 'settings').text, /accepts only one tool/);
    }
  });

  it('offers Codex only when its automatic tool choice can be served', () => {
    const responses = 'openai.responses';
    const base = {
      providerDialectIds: [responses], reasoningModes: [], reasoningEfforts: [],
      fidelityModes: ['strict'] as const, toolNamespaceModes: ['strict'] as const,
    };
    for (const limit of [{}, { maxToolDefinitions: 1 }]) {
      const automatic = { id: 'fixture-automatic', clientDialects: [responses], clientProfiles: { [responses]: { ...base, ...limit } } };
      const named = { ...automatic, id: 'fixture-explicit', clientProfiles: { [responses]: { ...base, ...limit, requiresExplicitToolChoice: true as const } } };
      const catalogue = [named, automatic];
      assert.deepEqual(agentModelCandidates('codex', catalogue, null).map((row) => row.id), 'maxToolDefinitions' in limit ? [] : [automatic.id]);
      assert.equal(agentSetupModels('codex', catalogue, [named.id]).responses, null);
      const selected = setup('codex', { catalogue, models: { chat: null, messages: null, responses: named.id } });
      assert.deepEqual(selected.methods.map((item) => item.kind), ['settings']);
      assert.match(method(selected, 'settings').text, /automatic tool selection/u);
    }
  });

  it('preserves Codex search, tools and instructions on native and translated routes', () => {
    for (const [id, provider, mode] of [
      ['openai/fixture-without-search', 'openai.responses', 'strict'],
      ['fixture/translated', 'openai.chat-completions', 'best_effort'],
    ] as const) {
      const profile = { providerDialectIds: [provider], reasoningModes: [], reasoningEfforts: ['medium'], fidelityModes: [mode], toolNamespaceModes: [mode] };
      const catalogue = [{ id, clientDialects: ['openai.responses'], clientProfiles: { 'openai.responses': profile } }];
      const codex = setup('codex', { catalogue, models: { ...models, responses: id } });
      for (const kind of ['config', 'command', 'desktop', 'prompt'] as const) {
        const content = method(codex, kind).text;
        assert.match(content, /model_reasoning_effort/);
        assert.doesNotMatch(content, /web_search|features\.\w|tools\.\w|developer_instructions|unified_exec/u);
      }
      assert.match(method(codex, 'prompt').text, /Live web search requires/);
      const guidance = method(codex, 'config').troubleshooting?.join(' ') ?? '';
      assert.doesNotMatch(guidance, /omit cached search/);
      assert.match(guidance, /rejects the request/);
      assert.match(guidance, /choose a compatible model/i);
    }
  });

  it('keeps the existing setup guides and distinguishes automatic selection from an explicit-only template', () => {
    const chat = 'openai.chat-completions';
    const dialects = [chat, 'anthropic.messages', 'openai.responses'];
    const profiles = Object.fromEntries(dialects.map((dialect) => [dialect, {
      providerDialectIds: [dialect], reasoningModes: [], reasoningEfforts: [], fidelityModes: ['strict'] as const,
      toolNamespaceModes: ['strict'] as const,
    }]));
    const automatic = { id: 'fixture-auto', clientDialects: dialects, clientProfiles: profiles };
    const explicit = { id: 'fixture-named', clientDialects: dialects,
      clientProfiles: Object.fromEntries(dialects.map((dialect) => [dialect, { ...profiles[dialect]!, requiresExplicitToolChoice: true as const }])) };
    const catalogue = [explicit, automatic];
    for (const agent of CODING_AGENTS) {
      const api = CODING_AGENT_APIS[agent];
      assert.equal(codingAgentSupportsModel(agent, explicit), false, agent);
      assert.equal(codingAgentSupportsModel(agent, automatic), true, agent);
      assert.deepEqual(agentModelCandidates(agent, catalogue, null).map((row) => row.id),
        agent === 'codex' ? [automatic.id] : [explicit.id, automatic.id], agent);
      const allowedModels = [explicit.id];
      const restricted = agentSetupModels(agent, catalogue, allowedModels);
      const guide = setup(agent, { models: restricted, catalogue, allowedModels, token });
      if (agent === 'codex') {
        assert.equal(restricted[api], null);
        assert.match(method(guide, 'settings').text, /automatic tool selection/u);
        continue;
      }
      assert.equal(restricted[api], explicit.id, agent);
      const tabs = agentSetupPresentation(guide, token).tabs;
      const prompt = tabs[0]!.methods[0]!.text;
      assert.equal(tabs[0]!.kind, 'prompt', agent);
      assert.match(prompt, /automatic tool selection/u);
      assert.match(prompt, /leave my settings unchanged/u);
      assert.ok(!prompt.includes(token) && !prompt.includes(maskKey(token)), agent);
      assert.ok(!prompt.includes(automatic.id), agent);
      assert.doesNotMatch(prompt, /<model>|%3Cmodel%3E/u, agent);
      for (const tab of tabs.slice(1)) for (const snippet of tab.methods) assert.ok(!snippet.text.includes(explicit.id), agent);
      const selected = agentSetupModels(agent, catalogue, null, { chosen: { [api]: explicit.id } });
      const help = setup(agent, { models: selected, catalogue });
      assert.ok(method(help, 'prompt').text.includes(automatic.id), agent);
      const normal = setup(agent, { models: agentSetupModels(agent, catalogue, [automatic.id]), catalogue });
      assert.deepEqual(tabs.map((tab) => tab.kind), agentSetupPresentation(normal, null).tabs.map((tab) => tab.kind), agent);
      for (const snippet of normal.methods) assert.ok(!snippet.text.includes(explicit.id), agent);
    }
    const mixed = { ...explicit, clientProfiles: { ...explicit.clientProfiles, 'openai.responses': profiles['openai.responses']! } };
    const selected = setup('pi', { catalogue: [mixed], models: agentSetupModels('pi', [mixed], null) });
    assert.equal(selected.api, 'responses');
    assert.equal(codingAgentSupportsModel('copilot', mixed), false);
  });

  it('declines a one-function Codex route even when it accepts namespaces', () => {
    const id = 'fixture/terminal';
    const profile = {
      providerDialectIds: ['openai.chat-completions'], reasoningEfforts: [], reasoningModes: [],
      fidelityModes: ['best_effort'] as const, toolNamespaceModes: ['best_effort'] as const, maxToolDefinitions: 1,
    };
    const row = { id, clientDialects: ['openai.responses'], clientProfiles: { 'openai.responses': profile } };
    assert.equal(codingAgentSupportsModel('codex', row), false);
    assert.deepEqual(agentModelCandidates('codex', [row], null), []);
    for (const responses of [id, null]) {
      const guide = setup('codex', { models: { ...models, responses }, catalogue: [row] });
      assert.deepEqual(guide.methods.map((item) => item.kind), ['settings']);
      assert.match(method(guide, 'settings').text, /Codex sends multiple tools/);
    }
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

  it('sends Mirror no reasoning effort where its route has none, and the route’s output limit and context window', () => {
    const profile = { providerDialectIds: ['openai.responses'], reasoningModes: [], fidelityModes: ['strict'] as const };
    const command = (id: string, efforts: readonly string[], limits: object) => method(setup('mirror', {
      catalogue: [{ id, clientDialects: ['openai.responses'], clientProfiles: { 'openai.responses': { ...profile, reasoningEfforts: efforts, ...limits } } }],
      models: { chat: id, messages: null, responses: id },
    }), 'command').text;
    // Left out, Mirror sends effort max and 64000 output tokens, which such routes refuse.
    const capped = command('fixture-no-effort', [], { maxOutputTokens: 6000, contextWindowTokens: 45000 });
    assert.match(capped, /--reasoning-effort none\b/u);
    assert.match(capped, /--max-tokens 6000\b/u);
    assert.match(capped, /--context-window 45000\b/u);
    const effortful = command('fixture-effort', ['low', 'high'], {});
    assert.match(effortful, /--reasoning-effort (?:low|high)\b/u);
    assert.doesNotMatch(effortful, /--max-tokens|--context-window/u);
  });

  it('leaves half the context window for the prompt in every output cap it writes', () => {
    // Copilot is offered only where the route can think, and Mirror only on the provider's own API.
    const profile = (dialect: string, limits: object) =>
      ({ providerDialectIds: [dialect], reasoningModes: [], reasoningEfforts: ['low', 'high'], fidelityModes: ['strict'] as const, ...limits });
    const caps = (limits: object) => {
      const catalogue = [{
        id: 'fixture-small-window', clientDialects: ['anthropic.messages', 'openai.chat-completions'],
        clientProfiles: { 'anthropic.messages': profile('anthropic.messages', limits), 'openai.chat-completions': profile('openai.chat-completions', limits) },
      }];
      const context = { catalogue, models: { chat: 'fixture-small-window', messages: 'fixture-small-window', responses: null } };
      const text = (id: CodingAgentId, kind: SetupMethodKind) => method(setup(id, context), kind).text;
      return {
        claude: JSON.parse(text('claude-code', 'config')).env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,
        copilot: JSON.parse(text('copilot', 'settings')).maxOutputTokens,
        opencode: JSON.parse(text('opencode', 'config')).providers.tokedex.models['fixture-small-window'].limit?.output,
        pi: JSON.parse(text('pi', 'config')).providers.tokedex.models[0].maxTokens,
        harness: /maxTokens: (\d+)/u.exec(text('deepseek-harness', 'config'))?.[1],
        kimi: /KIMI_MODEL_MAX_OUTPUT_SIZE=(\d+)/u.exec(text('kimi-code', 'command'))?.[1],
        mirror: /--max-tokens (\d+)/u.exec(text('mirror', 'command'))?.[1],
      };
    };
    // A model maximum as large as its window leaves no room for the prompt.
    assert.deepEqual(caps({ contextWindowTokens: 30000, maxOutputTokens: 30000 }),
      { claude: '15000', copilot: 15000, opencode: 15000, pi: 15000, harness: '15000', kimi: '15000', mirror: '15000' });
    // With no stated maximum, only clients that send a large default of their own are capped.
    assert.deepEqual(caps({ contextWindowTokens: 30000 }),
      { claude: undefined, copilot: 15000, opencode: undefined, pi: undefined, harness: '15000', kimi: '15000', mirror: '15000' });
    assert.deepEqual(caps({ contextWindowTokens: 30000, maxOutputTokens: 4000 }),
      { claude: '4000', copilot: 4000, opencode: 4000, pi: 4000, harness: '4000', kimi: '4000', mirror: '4000' });
    assert.deepEqual(caps({}), { claude: undefined, copilot: 128000, opencode: undefined, pi: undefined, harness: undefined, kimi: undefined, mirror: undefined });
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

  it('uses Responses to leave Kimi thinking unset on a model router with no ranked effort', () => {
    const model = 'fixture-kimi-router';
    const found = (reasoningEfforts: readonly string[]) => {
      const profile = { providerDialectIds: ['openai.chat-completions'], reasoningModes: [], reasoningEfforts, fidelityModes: ['strict'] as const };
      return setup('kimi-code', { models: { chat: null, messages: model, responses: model }, catalogue: [{
        id: model, kind: 'model-group', clientDialects: ['anthropic.messages', 'openai.responses'],
        clientProfiles: { 'anthropic.messages': profile, 'openai.responses': profile },
      }] });
    };
    const unranked = found([]);
    assert.equal(unranked.api, 'responses');
    assert.match(method(unranked, 'command').text, /KIMI_MODEL_PROVIDER_TYPE=openai_responses/);
    assert.match(method(unranked, 'config').text, /enabled = false/);
    assert.equal(found(['none']).api, 'messages');
    assert.equal(found(['medium']).api, 'messages');
  });

  it('retains Kimi reasoning over native Chat when every router member takes its cache key', () => {
    const model = 'fixture-cache-router';
    const profile = { providerDialectIds: ['openai.chat-completions'], reasoningModes: [], reasoningEfforts: [], fidelityModes: ['strict'] as const };
    const found = (supportsScopedChatCaching?: true) => setup('kimi-code', { models: { chat: model, responses: model, messages: model }, catalogue: [{
      id: model, kind: 'model-group', clientDialects: ['openai.chat-completions', 'openai.responses', 'anthropic.messages'],
      clientProfiles: { 'openai.chat-completions': { ...profile, ...(supportsScopedChatCaching === undefined ? {} : { supportsScopedChatCaching }) }, 'openai.responses': profile, 'anthropic.messages': profile },
    }] });
    assert.equal(found().api, 'responses');
    const native = found(true);
    assert.equal(native.api, 'chat');
    assert.match(method(native, 'command').text, /KIMI_MODEL_PROVIDER_TYPE=openai\n/);
  });

  it('keeps distinct gateway models selectable when merging agent configurations', () => {
    const ids = ['fixture/model', 'fixture-model', 'fixture%2Fmodel', '模型甲', '模型乙'];
    const keys = { copilot: new Set<string>(), grok: new Set<string>(), opencode: new Set<string>(), vibe: new Set<string>() };
    const messages = 'anthropic.messages';
    const adaptive = { providerDialectIds: [messages], reasoningModes: ['adaptive'], reasoningEfforts: ['max'], fidelityModes: ['strict'] as const };
    for (const id of ids) {
      const models = { chat: id, messages: id, responses: id };
      const copilot = setup('copilot', {
        models: { chat: null, messages: id, responses: null },
        catalogue: [{ id, kind: 'model-group', clientDialects: [messages], clientProfiles: { [messages]: adaptive } }],
      });
      const [entry] = JSON.parse(method(copilot, 'config').text).models;
      assert.equal(entry.wireModel, id);
      assert.doesNotMatch(entry.id, /\//u);
      assert.ok(method(copilot, 'command').text.includes(`export COPILOT_MODEL='tokedex/${entry.id}'`));
      keys.copilot.add(entry.id);

      const grok = method(setup('grok-build', { models }), 'config').text.split('\n');
      const table = /^\[model\."([^"/]+)"\]$/u.exec(grok.find((line) => line.startsWith('[model.')) ?? '')?.[1];
      assert.ok(table, 'Grok has a slash-free model table');
      for (const selector of ['default', 'session_summary', 'image_description']) {
        assert.ok(grok.includes(`${selector} = "${table}"`));
      }
      assert.ok(grok.includes(`model = ${JSON.stringify(id)}`));
      keys.grok.add(table);

      const opencode = JSON.parse(method(setup('opencode', { models }), 'config').text);
      const [provider, key] = opencode.model.split('/');
      assert.equal(opencode.providers[provider].models[key].modelID, id);
      keys.opencode.add(key);

      const vibe = method(setup('mistral-vibe', { models }), 'config').text;
      const alias = /^active_model = "([^"/]+)"$/mu.exec(vibe)?.[1];
      assert.ok(alias);
      assert.ok(vibe.split('\n').includes(`alias = "${alias}"`));
      assert.ok(vibe.split('\n').includes(`name = ${JSON.stringify(id)}`));
      keys.vibe.add(alias);
    }
    for (const [agent, distinct] of Object.entries(keys)) assert.equal(distinct.size, ids.length, agent);
  });

  it('budgets Grok reasoning and tool calls when a Responses router relies on Chat defaults', () => {
    const responses = 'openai.responses';
    const chat = 'openai.chat-completions';
    const config = (limits: { contextWindowTokens?: number; maxOutputTokens?: number }, providerDialectIds = [chat], reasoningEfforts = ['high']) => {
      const profile = { ...limits, providerDialectIds, reasoningEfforts, reasoningModes: [], fidelityModes: ['strict'] as const };
      const row = { id: 'fixture-responses', kind: 'model-group' as const, clientDialects: [responses], clientProfiles: { [responses]: profile } };
      return method(setup('grok-build', { catalogue: [row] }), 'config').text;
    };
    const window = { contextWindowTokens: 32768 };
    assert.match(config(window), /^max_completion_tokens = 8192$/mu);
    assert.match(config({ contextWindowTokens: 8192 }), /^max_completion_tokens = 4096$/mu);
    assert.match(config({ ...window, maxOutputTokens: 2048 }), /^max_completion_tokens = 2048$/mu);
    assert.doesNotMatch(config({}), /max_completion_tokens/u);
    assert.doesNotMatch(config(window, [chat, responses]), /max_completion_tokens/u);
    assert.doesNotMatch(config(window, [responses]), /max_completion_tokens/u);
    assert.doesNotMatch(config(window, [chat], []), /max_completion_tokens/u);
    const declared = { ...window, maxOutputTokens: 2048 };
    assert.match(config(declared, [responses]), /^max_completion_tokens = 2048$/mu);
    assert.match(config(declared, [chat, responses]), /^max_completion_tokens = 2048$/mu);
    assert.match(config(declared, [chat], []), /^max_completion_tokens = 2048$/mu);
  });

  it('routes Kimi Code, Grok Build and Mirror to the API their providers speak, and through a translated route otherwise', () => {
    const row = (providerDialectIds: readonly string[], reasoningSummaries: readonly string[] = ['auto']) => ({
      id: 'fixture-any', clientDialects: ['openai.chat-completions', 'openai.responses', 'anthropic.messages'],
      clientProfiles: Object.fromEntries(['openai.chat-completions', 'openai.responses', 'anthropic.messages'].map((dialect) => [dialect, {
        providerDialectIds, reasoningSummaries, reasoningModes: ['adaptive'], reasoningEfforts: ['medium'], fidelityModes: ['strict'] as const,
      }])),
    });
    const context = (providers: readonly string[]): Partial<AgentSetupContext> => ({ models: { chat: 'fixture-any', messages: 'fixture-any', responses: 'fixture-any' }, catalogue: [row(providers)] });
    for (const id of ['grok-build', 'mirror'] as const) {
      assert.equal(setup(id, context(['openai.chat-completions'])).api, 'chat');
      assert.equal(setup(id, context(['anthropic.messages'])).api, 'responses');
      assert.equal(codingAgentSupportsModel(id, row(['openai.chat-completions', 'anthropic.messages'])), true);
      assert.equal(setup(id, context(['openai.chat-completions', 'anthropic.messages'])).api, 'responses', 'a mixed route has no native API, so the first the agent speaks serves it');
    }
    for (const [dialect, variable] of [['openai.responses', 'OPENAI'], ['openai.chat-completions', 'OPENROUTER']] as const) {
      const selected = context([dialect]);
      const command = method(setup('mirror', selected), 'command').text;
      assert.ok(command.includes(`${variable}_BASE_URL='${origin}v1'`));
      const grok = method(setup('grok-build', selected), 'config').text;
      assert.match(grok, /^name = "fixture-any"$/mu);
    }
    const kimi = setup('kimi-code', context(['anthropic.messages']));
    assert.equal(kimi.api, 'messages');
    assert.match(method(kimi, 'command').text, /KIMI_MODEL_PROVIDER_TYPE=anthropic/);
    assert.match(method(kimi, 'command').text, /^export KIMI_MODEL_BASE_URL=https:\/\/gateway\.example\.test$/m);
    assert.match(method(kimi, 'config').text, /effort = "medium"/);
    assert.equal(setup('kimi-code', context(['openai.responses'])).api, 'responses');
    const withoutAutoSummary = row(['openai.responses'], ['detailed']);
    assert.equal(setup('kimi-code', { ...context(['openai.responses']), catalogue: [withoutAutoSummary] }).api, 'messages');
    assert.equal(setup('kimi-code', { ...context(['openai.responses']), catalogue: [{ ...withoutAutoSummary,
      clientDialects: ['openai.responses'], clientProfiles: { 'openai.responses': withoutAutoSummary.clientProfiles['openai.responses']! },
    }] }).api, 'responses');
    const translated = setup('kimi-code', context(['openai.chat-completions']));
    assert.equal(codingAgentSupportsModel('kimi-code', row(['openai.chat-completions'])), true);
    assert.equal(translated.api, 'messages', 'a Chat provider is served through Messages, whose adapter replays the thinking');
    assert.match(method(translated, 'command').text, /KIMI_MODEL_PROVIDER_TYPE=anthropic/);
  });


  it('keeps authorized Mirror picker entries on the configured gateway and inside the running session limits', () => {
    const dialect = 'openai.responses';
    const route = (id: string, limits: object = {}) => ({
      id, clientDialects: [dialect], clientProfiles: { [dialect]: {
        providerDialectIds: [dialect], reasoningEfforts: ['medium'], reasoningModes: [], fidelityModes: ['strict'] as const,
        contextWindowTokens: 32768, maxOutputTokens: 4096, ...limits,
      } },
    });
    const catalogue = [route('fixture/first'), route('fixture/second'), route('fixture/other-key'),
      route('fixture/one-tool', { maxToolDefinitions: 1 }), route('fixture/small', { maxOutputTokens: 2048 }),
      route('fixture/no-effort', { reasoningEfforts: [] }), { id: 'fixture/chat', clientDialects: ['openai.chat-completions'] }];
    const mirror = setup('mirror', { models: { ...models, responses: 'fixture/first' }, catalogue,
      allowedModels: catalogue.map(({ id }) => id).filter((id) => id !== 'fixture/other-key') });
    const config = method(mirror, 'config');
    assert.ok(config.where.includes('~/.mirror/tokedex-models.json'));
    assert.deepEqual(JSON.parse(config.text), ['fixture/first', 'fixture/second'].map((id) => ({
      id, label: id, api: 'openai-responses', base_url: origin + 'v1',
    })));
    assert.ok(method(mirror, 'command').text.includes('MIRROR_MODELS_CONFIG="$HOME/.mirror/tokedex-models.json"'));
  });

  it('offers Copilot with or without a thinking effort, and passes the effort only when the model has one', () => {
    const model = 'fixture-copilot';
    const row = (reasoningEfforts: readonly string[]) => ({
      id: model, clientDialects: ['openai.chat-completions'], clientProfiles: {
        'openai.chat-completions': { providerDialectIds: ['openai.chat-completions'], reasoningModes: [], reasoningEfforts, fidelityModes: ['strict'] as const },
      },
    });
    const selected = { chat: model, messages: model, responses: model };
    const unknownProfile = { id: model, clientDialects: ['openai.chat-completions'] };
    for (const candidate of [row([]), row(['none']), unknownProfile]) {
      assert.equal(codingAgentSupportsModel('copilot', candidate), true);
      const found = setup('copilot', { models: selected, catalogue: [candidate] });
      assert.match(method(found, 'command').text, /export COPILOT_MODEL='fixture-copilot'/);
      assert.match(method(found, 'command').text, /\ncopilot$/);
      assert.equal(JSON.parse(method(found, 'settings').text).supportsReasoningEffort, undefined);
    }
    const admitted = row(['none', 'low', 'medium']);
    assert.equal(codingAgentSupportsModel('copilot', admitted), true);
    const command = method(setup('copilot', { models: selected, catalogue: [admitted] }), 'command').text;
    assert.match(command, /export COPILOT_MODEL='fixture-copilot'/);
    assert.match(command, /copilot --reasoning-effort medium$/);
  });

  it('selects the local shell for Pi and Copilot when the deployment accepts one tool', () => {
    const id = 'fixture-single-tool';
    for (const maxToolDefinitions of [1, 2, undefined]) {
      const profile = { providerDialectIds: ['openai.chat-completions'], reasoningEfforts: [], reasoningModes: [], fidelityModes: ['strict'] as const,
        ...(maxToolDefinitions === undefined ? {} : { maxToolDefinitions }) };
      const row = { id, clientDialects: ['openai.chat-completions'], clientProfiles: { 'openai.chat-completions': profile } };
      const context = { models: { chat: id, messages: null, responses: null }, catalogue: [row] };
      const copilot = setup('copilot', context);
      assert.equal(method(copilot, 'command').text.includes('--available-tools=bash'), maxToolDefinitions === 1);
      assert.equal(method(copilot, 'settings').where.includes('only the terminal tool'), maxToolDefinitions === 1);
      assert.equal(method(setup('pi', context), 'command').text.includes('--tools bash'), maxToolDefinitions === 1);
    }
  });

  it('isolates Cline’s shell-only tool settings for both client APIs', () => {
    const id = 'fixture-cline-tool-limit';
    for (const api of ['openai.chat-completions', 'openai.responses'] as const) {
      for (const limit of [1, 2, undefined]) {
        const profile = {
          providerDialectIds: ['openai.chat-completions'], reasoningEfforts: [], reasoningModes: [], fidelityModes: ['strict'] as const,
          ...(limit === undefined ? {} : { maxToolDefinitions: limit }),
        };
        const row = { id, kind: 'model-group' as const, clientDialects: [api], clientProfiles: { [api]: profile } };
        const found = setup('cline', { models: { chat: api === 'openai.chat-completions' ? id : null, messages: null, responses: api === 'openai.responses' ? id : null }, catalogue: [row] });
        const command = method(found, 'command').text;
        assert.equal(command.includes('c.disabledTools = ["read_files", "editor", "submit_and_exit"]'), limit === 1);
        if (limit === 1) {
          assert.match(command, /cline auth --data-dir ~\/\.cline\/tokedex-single-tool /);
          assert.match(command.split('\n').at(-1)!, /^cline --data-dir ~\/\.cline\/tokedex-single-tool(?: |$)/);
          assert.match(command, /tokedex-single-tool\/settings\/global-settings\.json/);
          assert.ok(!found.methods.some(entry => entry.kind === 'settings'));
        } else {
          assert.ok(!command.includes('tokedex-single-tool'));
        }
      }
    }
  });

  it('keeps Kimi’s default prompt and OpenCode’s shell permissions on single-tool routes', () => {
    const id = 'fixture-shell-profile';
    for (const limit of [1, 2, undefined]) {
      const profile = { providerDialectIds: ['openai.chat-completions'], reasoningModes: [], reasoningEfforts: [], fidelityModes: ['strict'] as const,
        ...(limit === undefined ? {} : { maxToolDefinitions: limit }) };
      const context = { models: { chat: id, messages: id, responses: null },
        catalogue: [{ id, clientDialects: ['openai.chat-completions', 'anthropic.messages'],
          clientProfiles: { 'openai.chat-completions': profile, 'anthropic.messages': profile } }] };
      const kimi = method(setup('kimi-code', context), 'command').text;
      const openCode = JSON.parse(method(setup('opencode', context), 'config').text);
      const claude = setup('claude-code', context);
      assert.equal(method(claude, 'command').text.endsWith(' --tools Bash'), limit === 1);
      assert.equal(method(claude, 'prompt').text.includes('claude --tools Bash'), limit === 1);
      assert.equal(kimi.includes('--agent-file'), limit === 1);
      assert.equal(kimi.includes("'tools: [Bash]' '---' '${base_prompt}'"), limit === 1);
      assert.equal(openCode.default_agent, limit === 1 ? 'tokedex-shell' : undefined);
      if (limit === 1) {
        const rules: { action: string; effect: string }[] = openCode.agents[openCode.default_agent].permissions;
        assert.ok(rules.some(rule => rule.action === 'execute'));
        assert.ok(rules.every(rule => rule.effect === 'deny' && rule.action !== '*' && rule.action !== 'shell'));
      }
    }
  });

  it('preserves the native DeepSeek Harness executor even when the route limits tool definitions', () => {
    const id = 'fixture-tool-count';
    for (const maxToolDefinitions of [1, 2, undefined]) {
      const profile = { providerDialectIds: ['openai.chat-completions'], reasoningModes: [], reasoningEfforts: [], fidelityModes: ['strict'] as const,
        ...(maxToolDefinitions === undefined ? {} : { maxToolDefinitions }) };
      const row = { id, clientDialects: ['openai.chat-completions'], clientProfiles: { 'openai.chat-completions': profile } };
      const command = setup('deepseek-harness', { models: { chat: id, messages: null, responses: null }, catalogue: [row] });
      const config = method(command, 'config').text;
      assert.doesNotMatch(config, /tool-executor/);
      assert.equal(codingAgentSupportsModel('deepseek-harness', row), maxToolDefinitions !== 1);
    }
  });

  it('connects Copilot CLI to a ranked Messages route and keeps the desktop setup on Chat', () => {
    const id = 'fixture-ranked';
    const profile = { providerDialectIds: ['openai.chat-completions'], reasoningModes: [], reasoningEfforts: ['high'], fidelityModes: ['strict'] as const, maxOutputTokens: 3072 };
    const row = { id, kind: 'model-group' as const, clientDialects: ['anthropic.messages'], clientProfiles: { 'anthropic.messages': profile } };
    assert.equal(codingAgentSupportsModel('copilot', row), true);
    const found = setup('copilot', { models: { chat: id, messages: id, responses: null }, catalogue: [row] });
    assert.equal(found.api, 'messages');
    assert.deepEqual(agentSetupPresentation(found, null).tabs.map((tab) => tab.kind), ['prompt', 'cli']);
    const command = method(found, 'command').text;
    assert.match(command, /COPILOT_PROVIDER_TYPE=anthropic/);
    assert.match(command, /COPILOT_PROVIDER_API_KEY="\$TOKEDEX_API_KEY"/);
    assert.match(command, /COPILOT_PROVIDER_MAX_OUTPUT_TOKENS=3072/);
    assert.doesNotMatch(command, /--reasoning-effort/);
    const both = { ...row, clientDialects: ['anthropic.messages', 'openai.chat-completions'], clientProfiles: { ...row.clientProfiles, 'openai.chat-completions': profile } };
    const chat = setup('copilot', { models: { chat: id, messages: id, responses: null }, catalogue: [both] });
    assert.equal(chat.api, 'chat');
    assert.match(method(chat, 'settings').text, /chat\/completions/);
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
    // The gateway sends store: false on a translated Responses call, so Copilot runs on Chat without thinking.
    assert.equal(codingAgentSupportsModel('copilot', row), true);
    for (const id of ['cline'] as const) {
      assert.equal(codingAgentSupportsModel(id, row), false);
      const found = setup(id, { models: { chat: model, messages: model, responses: model }, catalogue: [row] });
      assert.deepEqual(found.methods.map((entry) => entry.kind), ['settings']);
      assert.match(method(found, 'settings').text, /Pi or OpenCode/);
      assert.doesNotMatch(method(found, 'settings').text, /openai-native|cline auth|COPILOT_PROVIDER/);
    }
  });


  it('configures Cline Responses for a model router that ranks only translated Responses and Messages', () => {
    const id = 'fixture-ranked';
    for (const reasoningEfforts of [[], ['high']]) {
      const profile = { providerDialectIds: ['openai.chat-completions'], reasoningEfforts, reasoningModes: [], fidelityModes: ['strict'] as const };
      const row = { id, kind: 'model-group' as const, clientDialects: ['anthropic.messages', 'openai.responses'], clientProfiles: {
        'anthropic.messages': profile, 'openai.responses': profile,
      } };
      assert.equal(codingAgentSupportsModel('cline', row), true);
      const found = setup('cline', { models: { chat: null, messages: id, responses: id }, catalogue: [row] });
      assert.equal(found.api, 'responses');
      const command = method(found, 'command').text;
      assert.match(command, /openai-responses/);
      assert.match(command, /cline --data-dir ~\/\.cline\/tokedex -P openai-codex$/);
      assert.doesNotMatch(command, /--thinking|openai-native/);
      assert.equal(found.methods.some((entry) => entry.kind === 'settings'), false);
      assert.equal(codingAgentSupportsModel('cline', { ...row, kind: 'group' }), false);
    }
  });

  it('lets a router select an effort Cline cannot request on Chat', () => {
    const id = 'fixture-ranked';
    const chat = 'openai.chat-completions';
    const responses = 'openai.responses';
    const profile = { providerDialectIds: [chat], reasoningEfforts: ['max'], reasoningModes: [], fidelityModes: ['strict'] as const };
    const row = { id, kind: 'model-group' as const, clientDialects: [chat, responses], clientProfiles: { [chat]: profile, [responses]: profile } };
    const models = { chat: id, messages: null, responses: id };

    assert.equal(codingAgentSupportsModel('cline', row), true);
    const found = setup('cline', { models, catalogue: [row] });
    assert.equal(found.api, 'responses');
    assert.match(method(found, 'command').text, /-P openai-codex$/);
    assert.doesNotMatch(method(found, 'command').text, /--thinking/);
    const named = { ...row, kind: 'group' as const };
    const ordinary = setup('cline', { models, catalogue: [named] });
    assert.equal(ordinary.api, 'chat');
    assert.doesNotMatch(method(ordinary, 'command').text, /--thinking|openai-codex/);
    assert.match(method(ordinary, 'settings').text, /Leave reasoning at Default/);
    assert.equal(codingAgentSupportsModel('cline', { ...named, clientProfiles: {
      [chat]: { ...profile, providerDialectIds: [responses] },
    } }), false);

    const supportedChat = { ...row, clientProfiles: { ...row.clientProfiles, [chat]: { ...profile, reasoningEfforts: ['high', 'max'] } } };
    const explicit = setup('cline', { models, catalogue: [supportedChat] });
    assert.equal(explicit.api, 'chat');
    assert.match(method(explicit, 'command').text, /--thinking high/);
  });

  it('lets Cline leave effort unset across native Responses and Chat fallback', () => {
    const id = 'fixture-ranked';
    const profile = { providerDialectIds: ['openai.responses', 'openai.chat-completions'], reasoningEfforts: [], reasoningModes: [], fidelityModes: ['strict'] as const };
    const row = { id, kind: 'model-group' as const, clientDialects: ['openai.responses'], clientProfiles: { 'openai.responses': profile } };
    const found = setup('cline', { models: agentSetupModels('cline', [row], null), catalogue: [row] });
    assert.equal(found.api, 'responses');
    assert.match(method(found, 'command').text, /-P openai-codex$/);
    assert.doesNotMatch(method(found, 'command').text, /--thinking/);
    assert.equal(codingAgentSupportsModel('cline', { ...row, kind: 'group' }), false);
  });

  it('tags Cline CLI requests through the headers saved with its provider settings', () => {
    const found = setup('cline', { token });
    const command = method(found, 'command').text;
    // The CLI has no header option: the step after `cline auth` writes the tag into the provider it saved.
    assert.ok(command.indexOf('cline auth') < command.indexOf('providers.json'));
    assert.match(command, /settings\.headers = \{"x-tokedex-tags":"agent:cline"\}/u);
    assert.match(method(found, 'prompt').text, /x-tokedex-tags/u);
  });

  it('uses the router’s ranked effort and output cap for a translated DeepSeek Harness Responses session', () => {
    const model = 'fixture-ranked-responses';
    const row = { id: model, kind: 'model-group' as const, clientDialects: ['openai.responses'], clientProfiles: {
      'openai.responses': { providerDialectIds: ['openai.chat-completions'], reasoningModes: [], reasoningEfforts: ['high'], fidelityModes: ['strict'] as const, contextWindowTokens: 32768, maxOutputTokens: 32768 },
    } };
    assert.equal(codingAgentSupportsModel('deepseek-harness', row), true);
    const found = setup('deepseek-harness', { models: { chat: null, messages: null, responses: model }, catalogue: [row] });
    const config = method(found, 'config').text;
    assert.equal(found.api, 'responses');
    assert.match(config, /api: openai-responses/);
    assert.match(config, /maxTokens: 16384/);
    assert.match(config, /reasoningEfforts: false/);
    assert.doesNotMatch(config, /reasoningEffort:/);
  });

  it('leaves room for a DeepSeek Harness coding turn on an 8K window', () => {
    const model = 'fixture-small-window';
    const setupFor = (contextWindowTokens?: number) => setup('deepseek-harness', {
      models: { ...models, chat: model },
      catalogue: [{ id: model, clientDialects: ['openai.chat-completions'], clientProfiles: {
        'openai.chat-completions': { ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }), providerDialectIds: ['openai.chat-completions'],
          reasoningModes: [], reasoningEfforts: [], fidelityModes: ['strict'] },
      } }],
    });
    const small = setupFor(8192);
    const config = method(small, 'config').text;
    assert.match(config, /contextWindow: 8192/);
    assert.match(config, /maxTokens: 4096/);
    assert.doesNotMatch(config, /disabled: true|tool-subagent/);
    assert.doesNotMatch(method(small, 'prompt').text, /Minimal preset/);
    assert.match(method(small, 'prompt').text, /full tool list/);
    for (const size of [undefined, 32768]) {
      assert.doesNotMatch(method(setupFor(size), 'config').text, /disabled: true/);
    }
  });

  it('keeps Pi thinking through Messages when a translated router cannot serve Responses summaries', () => {
    const profile = { providerDialectIds: ['openai.chat-completions'], reasoningEfforts: ['high'], reasoningModes: [], fidelityModes: ['strict'] as const };
    const row = { id: 'fixture-ranked', kind: 'model-group' as const, clientDialects: ['anthropic.messages', 'openai.responses'],
      clientProfiles: { 'anthropic.messages': profile, 'openai.responses': profile } };
    const found = setup('pi', { models: agentSetupModels('pi', [row], null), catalogue: [row] });
    assert.equal(found.api, 'messages');
    const provider = JSON.parse(method(found, 'config').text).providers.tokedex;
    assert.equal(provider.api, 'anthropic-messages');
    assert.equal(provider.baseUrl, origin.slice(0, -1));
    assert.equal(provider.compat.forceAdaptiveThinking, true);
    assert.equal(provider.compat.supportsEagerToolInputStreaming, false);
    assert.equal(provider.models[0].reasoning, true);
    assert.match(method(found, 'command').text, /--thinking high$/);
    assert.equal(codingAgentSupportsModel('pi', { ...row, kind: 'group' }), false);
    assert.equal(codingAgentSupportsModel('pi', { ...row, clientProfiles: {
      ...row.clientProfiles, 'anthropic.messages': { ...profile, requiresExplicitToolChoice: true },
    } }), false);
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
