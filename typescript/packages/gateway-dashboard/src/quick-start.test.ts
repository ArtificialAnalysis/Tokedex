import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { KEY_PLACEHOLDER, agentSetup, agentSetupPresentation } from './agent-configs.js';
import { parseKeys } from './client.js';
import {
  QUICK_START_PROMPT,
  QUICK_START_PROVIDERS,
  QUICK_START_TAG,
  anyProviderConfigured,
  callableModelsText,
  quickStartCommand,
  quickStartModel,
  quickStartTarget,
  quickStartSession,
  quickStartAgentReady,
  quickStartGrant,
  quickStartHiddenKey,
  madeBy,
  madeSinceReset,
  ownQuickStartKey,
  providerState,
  quickStartKeyDraft,
  quickStartProviders,
  quickStartResetKey,
  quickStartResetPoint,
} from './quick-start.js';
import { parseKeyPreview, parseWorkspaceAvailability } from './user-management/workspaces.js';
import { controlRequests } from './user-management/shared.js';

const [FIRST, SECOND, THIRD] = QUICK_START_PROVIDERS as [string, string, string];
const info = (id: string, displayName = `Fixture ${id}`) => ({ id, displayName, apiKeyUrl: null });

describe('the provider step', () => {
  const bindings = parseKeys([
    { name: 'FIXTURE_ZETA_KEY', source: 'unset', providers: ['fixture-zeta'], providerInfo: [info('fixture-zeta', 'Zeta Cloud')] },
    { name: 'FIXTURE_SECOND_KEY', source: 'unset', providers: [SECOND], providerInfo: [info(SECOND)] },
    { name: 'FIXTURE_FIRST_KEY', source: 'unset', providers: [FIRST], providerInfo: [info(FIRST)] },
    { name: 'FIXTURE_FIRST_ALIAS', source: 'environment', providers: [FIRST], providerInfo: [info(FIRST)] },
    { name: 'FIXTURE_ALPHA_KEY', source: 'store', providers: ['fixture-alpha'], providerInfo: [info('fixture-alpha', 'Alpha AI')] },
  ]);

  it('offers every provider the gateway serves, the featured ones first in their order, then the rest by name', () => {
    const providers = quickStartProviders(bindings);
    assert.deepEqual(providers.map(({ id, variable, configured, featured }) => [id, variable, configured, featured]), [
      [FIRST, 'FIXTURE_FIRST_ALIAS', true, true],
      [SECOND, 'FIXTURE_SECOND_KEY', false, true],
      ['fixture-alpha', 'FIXTURE_ALPHA_KEY', true, false],
      ['fixture-zeta', 'FIXTURE_ZETA_KEY', false, false],
    ], 'one entry per provider, by its configured binding; a featured provider the gateway does not serve is left out');
    assert.equal(providers.some((provider) => provider.id === THIRD), false);
    assert.equal(anyProviderConfigured(bindings), true);
    assert.equal(anyProviderConfigured(bindings.filter((binding) => binding.source === 'unset')), false);
  });

  it('tells a connected provider from the credentials, else from the models the gateway can call, else not at all', () => {
    const none = bindings.filter((binding) => binding.source === 'unset');
    // A reader of the credentials goes by them.
    assert.equal(providerState({ requestDone: false, bindings, callableModels: undefined }), 'connected');
    assert.equal(providerState({ requestDone: false, bindings: none, callableModels: undefined }), 'none');
    assert.equal(providerState({ requestDone: false, bindings: null, callableModels: undefined }), 'reading');
    // Someone who cannot read them goes by the catalogue, which lists a model only once a provider serves it.
    assert.equal(providerState({ requestDone: false, bindings: undefined, callableModels: 8 }), 'connected');
    assert.equal(providerState({ requestDone: false, bindings: undefined, callableModels: 0 }), 'none');
    assert.equal(providerState({ requestDone: false, bindings: undefined, callableModels: null }), 'reading');
    // Someone who can read neither cannot tell, and a served request proves one whoever reads.
    assert.equal(providerState({ requestDone: false, bindings: undefined, callableModels: undefined }), 'unknown');
    assert.equal(providerState({ requestDone: true, bindings: none, callableModels: undefined }), 'connected');
    assert.equal(callableModelsText(8), 'A provider is connected: 8 models are ready to call.');
    assert.equal(callableModelsText(1), 'A provider is connected: 1 model is ready to call.');
    assert.equal(callableModelsText(undefined), 'A provider is connected.');
  });

  it('checks all required fields of a configuration method before treating its provider as connected', () => {
    const inventory = (configured: boolean) => parseKeys([
      { name: 'FIXTURE_KEY', source: 'unset', providers: ['fixture-provider'], configuration: [{ id: 'fixture', label: 'API key', binding: 'FIXTURE_ALTERNATE', fields: [
        { name: 'FIXTURE_ALTERNATE', label: 'API key', kind: 'secret', required: true, configured },
        { name: 'FIXTURE_REGION', label: 'Region', kind: 'setting', required: true, configured: true },
      ] }] },
      { name: 'FIXTURE_REGION', source: 'store', providers: ['fixture-provider'], fieldOnly: true },
    ]);
    assert.equal(anyProviderConfigured(inventory(false)), false);
    assert.equal(anyProviderConfigured(inventory(true)), true);
    assert.deepEqual(quickStartProviders(inventory(false)).map(({ variable, needsConfiguration }) => ({ variable, needsConfiguration })), [
      { variable: 'FIXTURE_KEY', needsConfiguration: true },
    ]);
  });

  it('still takes a pasted key for a provider whose own key is one way to configure it among others', () => {
    const providers = quickStartProviders(parseKeys([
      { name: 'FIXTURE_KEY', source: 'unset', providers: ['fixture-provider'], configuration: [
        { id: 'fixture:1', label: 'API key', binding: 'FIXTURE_KEY', fields: [{ name: 'FIXTURE_KEY', label: 'API key', kind: 'secret', required: true, configured: false }] },
        { id: 'fixture:2', label: 'Workload identity', binding: 'FIXTURE_IDENTITY', fields: [{ name: 'FIXTURE_IDENTITY', label: 'Principal JSON', kind: 'secret-json', required: true, configured: false }] },
      ] },
    ]));
    assert.deepEqual(providers.map(({ variable, needsConfiguration }) => ({ variable, needsConfiguration })), [{ variable: 'FIXTURE_KEY', needsConfiguration: undefined }]);
  });

});

describe('the first command', () => {
  it('makes a key for every model that expires in 30 days, tagged so the next visit finds it', () => {
    const owner = { kind: 'personal' as const, userId: 'usr_fixture', workspaceId: 'ws_fixture' };
    const spec = controlRequests.createInferenceKey(quickStartKeyDraft(owner));
    assert.deepEqual(JSON.parse(spec.body!), { name: 'Quick start', allowedModels: null, expiresIn: '30d', tags: [QUICK_START_TAG], owner: { kind: 'personal', userId: 'usr_fixture', workspaceId: 'ws_fixture' } });
    assert.equal('owner' in JSON.parse(controlRequests.createInferenceKey(quickStartKeyDraft()).body!), false, 'the master key makes one nobody holds');
    assert.equal(controlRequests.keys('inference', { tag: QUICK_START_TAG, limit: 1 }).url, `/control/v1/inference-keys?tag=${QUICK_START_TAG}&limit=1`);
  });

  it('ends Quick start on expiry while keeping the page alive for same-person reentry', () => {
    const page = new AbortController();
    const first = quickStartSession(page.signal);
    first.expire();
    assert.equal(first.signal.aborted, true);
    assert.equal(page.signal.aborted, false);
    const next = quickStartSession(page.signal);
    first.expire();
    assert.equal(next.signal.aborted, false);
    page.abort();
    assert.equal(next.signal.aborted, true);
  });

  it('keeps a selected read-only workspace even when first-key defaults suggest a different one', () => {
    const defaults = { owner: { kind: 'personal' as const, userId: 'fixture-user', workspaceId: 'fixture-developer' } };
    assert.deepEqual(quickStartTarget('fixture-viewer', defaults), { workspace: 'fixture-viewer', defaults: undefined });
    assert.deepEqual(quickStartTarget('fixture-developer', defaults), { workspace: 'fixture-developer', defaults });
    assert.deepEqual(quickStartTarget('all', defaults), { workspace: 'fixture-developer', defaults });
    assert.equal(quickStartTarget('fixture-viewer', { choose: ['fixture-developer'] }).defaults, undefined);
  });

  it('requires a permitted chat route in the selected workspace before issuance', () => {
    const rows = [
      { id: 'fixture-other', clientDialects: ['openai.responses'] },
      ...['fixture-one', 'fixture-two'].map((id) => ({ id, clientDialects: ['openai.chat-completions'] })),
    ];
    const availability = parseWorkspaceAvailability({
      workspaceId: 'fixture', workspaceStatus: 'active', modelAccess: { mode: 'all' },
      models: rows.map(({ id }) => ({ id, status: 'available', providers: ['ready'], providersOff: [], restricted: false })),
      providers: [{ id: 'ready', status: 'connected', models: 3, callableModels: 3 }],
    });
    const preview = parseKeyPreview({ allowed: true, draft: { allowedModels: ['fixture-two'] } });
    const grant = quickStartGrant(preview)!;
    assert.equal(quickStartModel(rows, availability, grant), 'fixture-two');
    assert.equal(quickStartGrant({ ...preview, allowed: false }), null);
    assert.equal(quickStartGrant({ ...preview, draft: null }), null);
    const other = { ...grant, allowedModels: ['fixture-other'] };
    assert.equal(quickStartModel(rows, availability, other), null);
    assert.equal(quickStartModel(rows, availability, other, 'responses'), 'fixture-other');
    const profile = { providerDialectIds: ['openai.responses'], reasoningEfforts: [], reasoningModes: [], fidelityModes: [], toolNamespaceModes: ['strict' as const] };
    const group = { id: 'fixture-other', kind: 'model-group' as const, clientDialects: ['openai.responses'], clientProfiles: { 'openai.responses': profile } };
    assert.equal(quickStartModel([group], availability, other, 'responses'), null);
    assert.equal(quickStartAgentReady('codex', [group], availability, other), true);
    assert.equal(quickStartAgentReady('codex', [group], availability, grant), false);
    assert.equal(quickStartAgentReady('codex', [group], availability, { ...other, allowedProviders: [] }), false);
    const incompatible = { ...group, clientProfiles: { 'openai.responses': { ...profile, functionTools: false as const } } };
    assert.equal(quickStartAgentReady('codex', [incompatible], availability, other), false);
    assert.equal(quickStartModel(rows, availability, { ...grant, allowedProviders: ['different'] }), null);
    assert.equal(quickStartModel(rows, { ...availability, workspaceStatus: 'paused' }, grant), null);
    assert.equal(quickStartModel([], availability, grant), null);
  });

  it('is ready to paste: the address, a model, and the key while the page holds it', () => {
    const token = 'tokedex_ik_fixture-token-0123456789';
    const command = quickStartCommand({ origin: 'https://gateway.example.test/', model: 'fixture-model', token });
    assert.match(command.text, /^curl https:\/\/gateway\.example\.test\/v1\/chat\/completions \\\n/);
    assert.ok(command.text.includes(`-H "Authorization: Bearer ${token}"`));
    assert.ok(command.text.includes('"model":"fixture-model"'));
    assert.ok(command.text.includes(QUICK_START_PROMPT));
    assert.equal(command.containsSecret, true);
    assert.equal(command.masked.includes(token), false, 'the page shows the key masked until asked');
    // After a reload the key is gone from the page: the command reads it from the shell.
    const later = quickStartCommand({ origin: 'https://gateway.example.test', model: 'fixture-model', token: null });
    assert.ok(later.text.includes('Bearer ${TOKEDEX_API_KEY:?'));
    assert.ok(later.text.includes('"model":"fixture-model"'));
    assert.equal(command.masked, later.text);
    assert.equal(command.masked.includes('…'), false);
    assert.equal(later.containsSecret, false);
    assert.equal(later.masked, later.text);
  });

  it('guards manual shell setup against an unset key instead of exporting a placeholder', () => {
    const models = { chat: 'fixture-chat', messages: 'fixture/messages', responses: 'fixture-responses' };
    for (const id of ['codex', 'claude-code'] as const) {
      const setup = agentSetup(id, { origin: 'https://gateway.example.test/', models, token: null });
      const cli = agentSetupPresentation(setup, null).tabs.find((tab) => tab.kind === 'cli');
      const command = cli?.methods.find((method) => method.kind === 'command')?.text ?? '';
      assert.ok(command.includes('${TOKEDEX_API_KEY:?'), id);
      assert.ok(!command.includes(KEY_PLACEHOLDER), id);
    }
  });

});


describe('the card', () => {

  it('starts over from the later of its key and its request, by the gateway\'s clock, per person', () => {
    assert.notEqual(quickStartResetKey({ kind: 'user', id: 'usr_a' }), quickStartResetKey({ kind: 'user', id: 'usr_b' }));
    assert.equal(quickStartResetKey({ kind: 'master', id: null }), 'tokedex-quick-start-reset:master:master');
    assert.notEqual(quickStartResetKey({ kind: 'master', id: null }), quickStartHiddenKey({ kind: 'master', id: null }));
    const made = '2026-11-09T10:00:00.000Z';
    const served = '2026-11-09T10:05:00.000Z';
    assert.equal(quickStartResetPoint({ createdAt: made }, { startedAt: served }), served);
    assert.equal(quickStartResetPoint({ createdAt: served }, { startedAt: made }), served, 'a request served through another key before this one was made');
    assert.equal(quickStartResetPoint(null, { startedAt: served }), served, 'finished by a request on another key, with no key of its own');
    assert.equal(quickStartResetPoint({ createdAt: null }, { startedAt: served }), served);
  });

  it('follows only the key this principal made: a person by their id, the master key as itself', () => {
    const person = { kind: 'user', id: 'usr_a' };
    const master = { kind: 'master', id: null };
    assert.equal(madeBy({ kind: 'user', id: 'usr_a' }, person), true);
    assert.equal(madeBy({ kind: 'user', id: 'usr_b' }, person), false, 'another person');
    assert.equal(madeBy({ kind: 'master_key', id: null }, person), false, "the master key's key is not the person's");
    assert.equal(madeBy({ kind: 'master_key', id: null }, master), true);
    assert.equal(madeBy({ kind: 'user', id: 'usr_a' }, master), false, "a person's key is not the master key's");
    assert.equal(madeBy({ kind: 'management_key', id: 'key_x' }, { kind: 'management_key', id: 'key_x' }), true);
    assert.equal(madeBy(null, master), false, 'an unknown maker is nobody\'s');
    // Newest first, as the key list answers: the newest of this principal's own, since their reset.
    const keys = [
      { id: 'k3', createdBy: { kind: 'master_key', id: null }, createdAt: '2026-11-09T12:00:00.000Z' },
      { id: 'k2', createdBy: { kind: 'user', id: 'usr_a' }, createdAt: '2026-11-09T11:00:00.000Z' },
      { id: 'k1', createdBy: { kind: 'user', id: 'usr_a' }, createdAt: '2026-11-09T10:00:00.000Z' },
    ];
    assert.equal(ownQuickStartKey(keys, person, null)?.id, 'k2');
    assert.equal(ownQuickStartKey(keys, master, null)?.id, 'k3');
    assert.equal(ownQuickStartKey(keys, { kind: 'user', id: 'usr_b' }, null), null, 'a new person starts afresh');
    assert.equal(ownQuickStartKey(keys, person, '2026-11-09T11:30:00.000Z'), null, 'reset after their newest');
  });

  it('takes only a key made after the reset as this run\'s, and any key before there was one', () => {
    const reset = '2026-11-09T10:05:00.000Z';
    assert.equal(madeSinceReset('2026-11-09T10:00:00.000Z', null), true);
    assert.equal(madeSinceReset('2026-11-09T10:00:00.000Z', reset), false, 'the key the reset left behind');
    assert.equal(madeSinceReset(reset, reset), false);
    assert.equal(madeSinceReset('2026-11-09T10:05:00.001Z', reset), true);
    assert.equal(madeSinceReset(null, reset), false, 'a key of unknown age is taken as an earlier one');
  });

});
