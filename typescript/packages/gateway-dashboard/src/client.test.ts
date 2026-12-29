import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  addVirtualKeyRequest,
  buildCurlCommand,
  conversationRequest,
  describeError,
  extractAssistantMessage,
  extractToolCalls,
  toolResultTurn,
  autoToolResultContent,
  formatToolCalls,
  appendResponsesEvent,
  appendMessagesEvent,
  extractResponsesToolCalls,
  type ResponsesStream,
  extractStreamTextDelta,
  listModelsRequest,
  parseModels,
  playgroundModelCandidates,
  listCompiledGroupsRequest,
  setCompiledGroupEnabledRequest,
  editCompiledTogglesRequest,
  MAX_COMPILED_TOGGLE_CHANGES,
  addAddressChanges,
  addressTargetChoice,
  currentAddressTarget,
  modelGroupBody,
  parseAddressTargetChoice,
  groupReach,
  putCompiledModelGroupRequest,
  addCustomModelRequest,
  replaceCustomModelRequest,
  modelGroupFormMember,
  parseModelGroupPreview,
  previewCompiledModelGroupRequest,
  repointAddressChanges,
  repointRows,
  compiledCapabilitiesRequest,
  compiledCustomModelsRequest,
  customModelProvidersRequest,
  addProviderModelRequest,
  replaceProviderModelRequest,
  parseCustomModelProviders,
  providerModelProtocol,
  customModelStatusRequest,
  deleteCustomModelRequest,
  deleteCustomModelEntryRequest,
  qualifyCustomModelRequest,
  cancelCustomModelQualificationRequest,
  parseCompiledCapabilities,
  parseCustomModels,
  READ_ONLY_CAPABILITIES,
  compiledAddressImpact,
  parseCompiledAddresses,
  pointAddressChange,
  renameAddressChanges,
  parseResponsesText,
  parseMessagesText,
  parseSseFrame,
  parseStatus,
  parseTestCallText,
  parseVirtualKeys,
  parseKeys,
  credentialNotice,
  credentialProviderNames,
  parseCompiledGroups,
  type VirtualKeyForm,
  setKeyRequest,
  statusRequest,
  testCallRequest,
  testCallResponsesRequest,
  testCallMessagesRequest,
  buildPlaygroundRequest,
  playgroundMaxOutputTokens,
  remainingBudgetUsd,
  type PlaygroundEndpoint,
  type PlaygroundOutputLimits,
  effectivePlaygroundParams,
  playgroundChatBody,
  playgroundTraceHeaders,
  pinnedTrajectory,
  withBearer,
  ClientError,
  tracesRequest,
  traceDetailRequest,
  usageRequest,
  storeStatusRequest,
  enableObservabilityRequest,
  timeRangeWindow,
  parseTraceList,
  parseTraceDetail,
  parseUsage,
  parseStoreStatus,
  parseCallList,
  isRefusal,
  isRefusedTrace,
  llmCallCount,
  tallyRefusals,
  readTraceRefusalCalls,
  formatCount,
  formatCost,
  formatInputTokensWithCached,
  formatRelativeDate,
  controlEventsRequest,
  controlEventDetailRequest,
  controlStatusRequest,
  parseControlEvent,
  parseControlEventList,
  parseControlStatus,
  type ChatMessage,
  type RequestSpec,
} from './client.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// The dashboard's PURE client logic: form -> control/data-plane request spec,
// and response/status parsing. No DOM, no fetch — just the seams the thin DOM
// wiring delegates to. This is the bulk of the dashboard's tested code
// (the /control + /v1 APIs it drives are already fully tested elsewhere).

describe('Playground public model choices', () => {
  const ids = (candidates: readonly { readonly id: string }[]) => candidates.map((candidate) => candidate.id);

  it('uses serving discovery and preserves legacy cross-dialect routing, deduplicating aliases', () => {
    assert.deepEqual(listModelsRequest(), { url: '/v1/models', method: 'GET', headers: {} });
    const models = parseModels({ data: [{ id: 'fast' }, { id: 'fast' }, { id: 'other' }] });
    for (const endpoint of ['chat', 'responses', 'messages']) {
      assert.deepEqual(ids(playgroundModelCandidates(models, endpoint)), ['fast', 'other']);
    }
    assert.deepEqual(ids(playgroundModelCandidates(models, 'unknown')), []);
  });

  it('matches the full compiled identity before deduplicating shared public aliases', () => {
    const row = (id: string, dialect: string) => ({ id, client_dialect_id: dialect });
    const models = parseModels({ data: [
      row('shared', 'openai.responses'), row('chat-only', 'openai.chat-completions'),
      row('shared', 'openai.chat-completions'), row('messages-only', 'anthropic.messages'),
      row('google-only', 'google.generate-content'),
      { ...row('wrong-dialect', 'openai.chat-completions'), client_dialect_id: 'other' },
      { ...row('wrong-protocol', 'openai.chat-completions'), client_dialect_id: 'other' },
    ] });
    assert.deepEqual(ids(playgroundModelCandidates(models, 'chat')), ['chat-only', 'shared']);
    assert.deepEqual(ids(playgroundModelCandidates(models, 'responses')), ['shared']);
    assert.deepEqual(ids(playgroundModelCandidates(models, 'messages')), ['messages-only']);
    assert.deepEqual(ids(playgroundModelCandidates(parseModels({ data: [] }), 'chat')), []);
  });


  it('rejects malformed discovery rather than treating a non-string dialect id as legacy', () => {
    for (const value of [null, {}, { data: [{}] }, { data: [{ id: '' }] },
      { data: [{ id: 'malformed', client_dialect_id: 7 }] }]) {
      assert.throws(() => parseModels(value), ClientError);
    }
  });
});

const CHAT = 'openai.chat-completions';
const MESSAGES = 'anthropic.messages';
const ADDRESS_JSON = {
  sources: [
    { groupId: 'sol-chat', publicModelId: 'gpt-5.6-sol', clientDialectId: CHAT, enabled: true, listed: true },
    { groupId: 'terra-chat', publicModelId: 'gpt-5.6-terra', clientDialectId: CHAT, enabled: true, listed: true },
    { groupId: 'sol-messages', publicModelId: 'gpt-5.6-sol', clientDialectId: MESSAGES, enabled: true, listed: true },
    { groupId: 'haiku-messages', publicModelId: 'claude-haiku', clientDialectId: MESSAGES, enabled: true, listed: true },
  ],
  intent: {
    sourceEdits: { 'haiku-messages': { enabled: false, listed: false } },
    addresses: { [CHAT]: { 'gpt-5.6-terra': { target: { sourceGroupId: 'sol-chat' }, replaces: 'terra-chat' } } },
  },
  addresses: [
    { clientDialectId: CHAT, address: 'gpt-5.6-sol', groupId: 'sol-chat', reviewedHolder: 'sol-chat', sourceGroupId: 'sol-chat', origin: 'reviewed' },
    { clientDialectId: CHAT, address: 'gpt-5.6-terra', groupId: 'terra-chat', reviewedHolder: 'terra-chat', sourceGroupId: 'sol-chat', origin: 'repointed' },
    { clientDialectId: MESSAGES, address: 'gpt-5.6-sol', groupId: 'sol-messages', reviewedHolder: 'sol-messages', sourceGroupId: 'sol-messages', origin: 'reviewed' },
    { clientDialectId: MESSAGES, address: 'claude-haiku', groupId: 'haiku-messages', reviewedHolder: 'haiku-messages', sourceGroupId: 'haiku-messages', origin: 'reviewed' },
  ],
  problems: [],
  modelGroups: [],
  serving: { memberOnly: [], unaddressed: [] },
};
const addressView = () => parseCompiledAddresses(structuredClone(ADDRESS_JSON));
const NOTHING_LEFT = { memberOnly: [], unaddressed: [] };

describe('control-plane request builders', () => {
  it('statusRequest -> GET /control/status', () => {
    const spec = statusRequest();
    assert.equal(spec.method, 'GET');
    assert.equal(spec.url, '/control/status');
    assert.equal(spec.body, undefined);
  });

  it('uses the compiled Group inventory and mutation routes without projecting to legacy providers', () => {
    assert.deepEqual(listCompiledGroupsRequest(), { url: '/v1/compiled/groups', method: 'GET', headers: {} });
    assert.deepEqual(setCompiledGroupEnabledRequest('chat/fable', false), {
      url: '/control/compiled/groups/chat%2Ffable', method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"enabled":false}',
    });
  });

  it('saves mixed checkbox rows in one atomic request with their original effective flags', () => {
    const changes = [
      { kind: 'group' as const, id: 'sample/group', enabled: false, expected: { enabled: true, listed: true } },
      { kind: 'modelGroup' as const, id: 'sample-fallback', listed: true, expected: { enabled: true, listed: false } },
    ];
    assert.deepEqual(editCompiledTogglesRequest(changes), {
      url: '/control/compiled/toggles', method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ changes }),
    });
  });

  it('refuses empty, repeated or oversized checkbox batches before sending a request', () => {
    assert.throws(() => editCompiledTogglesRequest([]), /at least one/);
    const row = { kind: 'group' as const, id: 'sample-group', enabled: false, expected: { enabled: true, listed: true } };
    assert.throws(() => editCompiledTogglesRequest([row, row]), /only once/);
    assert.throws(() => editCompiledTogglesRequest([{ kind: 'group', id: 'sample-group', expected: row.expected }]), /change a setting/);
    const rows = Array.from({ length: MAX_COMPILED_TOGGLE_CHANGES }, (_, index) => ({ ...row, id: `sample-group-${index}` }));
    assert.equal(JSON.parse(editCompiledTogglesRequest(rows).body!).changes.length, MAX_COMPILED_TOGGLE_CHANGES);
    assert.throws(() => editCompiledTogglesRequest([...rows, row]), /Save up to 256 rows/);
  });





  it('renames a Group back onto a released reviewed id by naming that id\'s holder, and refuses an id still in use', () => {
    // sol-chat was renamed from gpt-5.6-sol to house-sol: its reviewed id is released and still held by it.
    const renamed = parseCompiledAddresses({
      ...ADDRESS_JSON,
      addresses: [
        { clientDialectId: CHAT, address: 'gpt-5.6-sol', groupId: 'sol-chat', reviewedHolder: 'sol-chat', sourceGroupId: null, origin: 'released' },
        { clientDialectId: CHAT, address: 'house-sol', groupId: 'sol-chat', reviewedHolder: null, sourceGroupId: 'sol-chat', origin: 'added' },
        { clientDialectId: CHAT, address: 'gpt-5.6-terra', groupId: 'terra-chat', reviewedHolder: 'terra-chat', sourceGroupId: null, origin: 'released' },
        { clientDialectId: MESSAGES, address: 'gpt-5.6-sol', groupId: 'sol-messages', reviewedHolder: 'sol-messages', sourceGroupId: 'sol-messages', origin: 'reviewed' },
      ],
    });
    const house = renamed.addresses.find((row) => row.address === 'house-sol')!;
    assert.deepEqual(renameAddressChanges(renamed, house, 'gpt-5.6-sol'), [
      { clientDialectId: CHAT, address: 'house-sol', entry: null },
      { clientDialectId: CHAT, address: 'gpt-5.6-sol', entry: null },
    ], 'back onto its own reviewed id: both saved entries go, restoring the reviewed default');
    assert.deepEqual(renameAddressChanges(renamed, house, 'gpt-5.6-terra'), [
      { clientDialectId: CHAT, address: 'house-sol', entry: null },
      { clientDialectId: CHAT, address: 'gpt-5.6-terra', entry: { target: 'sol-chat', replaces: 'terra-chat' } },
    ], 'onto another Group\'s released id: the entry names that holder');
    const sol = addressView().addresses.find((row) => row.address === 'gpt-5.6-sol' && row.clientDialectId === CHAT)!;
    assert.throws(() => renameAddressChanges(addressView(), sol, 'gpt-5.6-terra'),
      (error: unknown) => error instanceof ClientError && /gpt-5\.6-terra already reaches something on openai\.chat-completions; use Change routing on gpt-5\.6-terra instead/.test(error.message));
  });

  it('re-points an id a ModelGroup holds on every client dialect in one change set', () => {
    const fast = (clientDialectId: string) => ({ clientDialectId, address: 'aa/fast', groupId: 'fast-group', reviewedHolder: 'fast-group', sourceGroupId: null, modelGroupId: 'fast-group', origin: 'reviewed' });
    const view = parseCompiledAddresses({
      ...ADDRESS_JSON,
      addresses: [...ADDRESS_JSON.addresses, fast(CHAT), fast(MESSAGES)],
      modelGroups: [{ modelGroupId: 'fast-group', origin: 'reviewed', enabled: true, listed: true, addresses: [{ clientDialectId: CHAT, address: 'aa/fast' }, { clientDialectId: MESSAGES, address: 'aa/fast' }] }],
    });
    const chat = view.addresses.find((row) => row.address === 'aa/fast' && row.clientDialectId === CHAT)!;
    const rows = repointRows(view, chat);
    assert.deepEqual(rows.map((row) => row.clientDialectId), [MESSAGES, CHAT], 'every client dialect of the id, in dialect order, not only the row clicked');
    assert.deepEqual(repointAddressChanges(rows, { [CHAT]: 'sol-chat', [MESSAGES]: 'sol-messages' }), [
      { clientDialectId: MESSAGES, address: 'aa/fast', entry: { target: 'sol-messages', replaces: 'fast-group' } },
      { clientDialectId: CHAT, address: 'aa/fast', entry: { target: 'sol-chat', replaces: 'fast-group' } },
    ]);
    assert.deepEqual(repointAddressChanges(rows, { [CHAT]: '', [MESSAGES]: addressTargetChoice({ modelGroupId: 'fast-group' }) }), [
      { clientDialectId: CHAT, address: 'aa/fast', entry: { target: null, replaces: 'fast-group' } },
    ], 'a client dialect left as it is sends nothing');
    assert.throws(() => repointAddressChanges(rows, {}), /does not already reach/);
    const haiku = view.addresses.find((row) => row.address === 'claude-haiku')!;
    assert.deepEqual(repointRows(view, haiku), [haiku], 'an id that names only Groups is re-pointed one client dialect at a time');
    assert.deepEqual(repointAddressChanges([haiku], { [MESSAGES]: 'sol-messages' }), [pointAddressChange(haiku, 'sol-messages')]);
  });

  it('confirms a re-point with what loses its address and a cross-dialect warning', () => {
    const view = addressView();
    const haiku = view.addresses.find((row) => row.address === 'claude-haiku')!;
    const repoint = compiledAddressImpact(view, [pointAddressChange(haiku, 'sol-messages')], { memberOnly: [], unaddressed: ['haiku-messages', 'terra-chat'] });
    assert.deepEqual(repoint, {
      lines: [`claude-haiku on ${MESSAGES} stops reaching claude-haiku and reaches gpt-5.6-sol.`],
      unaddressed: ['claude-haiku (haiku-messages)'],
      memberOnly: [],
      crossDialect: [],
    });
    const kept = compiledAddressImpact(view, [pointAddressChange(haiku, null)], {
      memberOnly: [{ groupId: 'haiku-messages', clientDialectId: MESSAGES, usedBy: ['ModelGroup "team"', 'the fallback of "gpt-5.6-sol" on anthropic.messages'] }],
      unaddressed: ['terra-chat'],
    });
    assert.deepEqual([kept.unaddressed, kept.memberOnly],
      [[], ['claude-haiku (haiku-messages) keeps serving only through ModelGroup "team", the fallback of "gpt-5.6-sol" on anthropic.messages.']],
      'the gateway, not the saved bodies, says what still serves');
    assert.deepEqual(compiledAddressImpact(view, [pointAddressChange(haiku, null)], { memberOnly: [], unaddressed: ['haiku-messages'] }).memberOnly, [],
      'a ModelGroup naming it that the gateway would not serve keeps nothing serving');
    const moved = compiledAddressImpact(view, [pointAddressChange(haiku, null), ...addAddressChanges('my-haiku', { [MESSAGES]: 'haiku-messages' })], NOTHING_LEFT);
    assert.deepEqual([moved.unaddressed, moved.memberOnly], [[], []], 'a Group moved to another id is served there: neither not callable nor member only');
    const added = compiledAddressImpact(view, addAddressChanges('claude-haiku', { [CHAT]: 'sol-chat' }), NOTHING_LEFT);
    assert.deepEqual(added.crossDialect, [`claude-haiku will mean different models on different client dialects: claude-haiku on ${MESSAGES}, gpt-5.6-sol on ${CHAT}.`]);
    const sameModel = compiledAddressImpact(view, addAddressChanges('house', { [CHAT]: 'sol-chat', [MESSAGES]: 'sol-messages' }), NOTHING_LEFT);
    assert.deepEqual(sameModel.crossDialect, [], 'one model on every client dialect is not flagged');
    const released = compiledAddressImpact(view, [pointAddressChange(view.addresses.find((row) => row.address === 'gpt-5.6-sol' && row.clientDialectId === CHAT)!, null)], NOTHING_LEFT);
    assert.deepEqual(released.lines, [`gpt-5.6-sol on ${CHAT} stops reaching gpt-5.6-sol and answers nothing.`]);
    assert.deepEqual(released.unaddressed, [], 'sol-chat still answers to gpt-5.6-terra');
  });


  it('reads an operator strategy reference and rejects obsolete flat references', () => {
    const body = { strategy: { operator: 'measured' }, members: [{ sourceGroupIds: { [CHAT]: 'sol-chat' } }],
      maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: [], enabled: true, listed: true };
    const data = { ...ADDRESS_JSON, intent: { ...ADDRESS_JSON.intent, modelGroups: { team: body } } };
    assert.deepEqual(parseCompiledAddresses(data).modelGroupBodies['team']?.strategy, { operator: 'measured' });
    assert.throws(() => parseCompiledAddresses({ ...data, intent: { ...data.intent, modelGroups: { team: { ...body,
      strategy: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } } } } }), ClientError);
  });




  it('builds a ModelGroup body from the editor, refusing what can never be saved', () => {
    const ordered = { reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } };
    const form = {
      strategy: ordered,
      members: [{ groups: { [CHAT]: 'sol-chat', [MESSAGES]: '' } }, { groups: { [CHAT]: 'terra-chat', [MESSAGES]: 'haiku-messages' } }],
      needsRankingVariant: false,
      failureClasses: ['rate-limited', 'timeout'], maxRequestNativeAttempts: 2, enabled: true, listed: true,
    };
    assert.deepEqual(modelGroupBody(form), {
      strategy: ordered,
      members: [{ sourceGroupIds: { [CHAT]: 'sol-chat' } }, { sourceGroupIds: { [CHAT]: 'terra-chat', [MESSAGES]: 'haiku-messages' } }],
      maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['rate-limited', 'timeout'], enabled: true, listed: true,
    });
    assert.deepEqual(modelGroupBody({ ...form, strategy: { operator: 'fixture-strategy' } }).strategy, { operator: 'fixture-strategy' }, 'a custom strategy is sent by its id');
    assert.equal(modelGroupBody({ ...form, enabled: false }).listed, false, 'a disabled ModelGroup is never listed');
    assert.deepEqual(modelGroupBody({ ...form, failureClasses: [] }).fallbackEligibleFailureClasses, [], 'no classes means no cross-model fallback');
    const limited = modelGroupBody({ ...form, providers: ['fixture-alpha'], members: [{ ...form.members[0]!, providers: [] }, { ...form.members[1]!, providers: ['fixture-beta'] }] });
    assert.deepEqual(limited.providers, ['fixture-alpha']);
    assert.deepEqual(limited.members.map((member) => 'providers' in member ? member.providers : undefined), [[], ['fixture-beta']]);
    const savedLimited = parseCompiledAddresses({ ...ADDRESS_JSON, intent: { ...ADDRESS_JSON.intent, modelGroups: { limited } } }).modelGroupBodies['limited']!;
    assert.deepEqual(savedLimited, limited);
    assert.deepEqual(savedLimited.members.map(modelGroupFormMember).map((member) => member.providers), [[], ['fixture-beta']]);
    assert.throws(() => modelGroupBody({ ...form, members: [] }), /add at least one model/);
    assert.throws(() => modelGroupBody({ ...form, members: [{ groups: { [CHAT]: 'sol-chat' } }, { groups: { [CHAT]: '' } }] }), /model 2 names no Group/);
    for (const attempts of [0, 17, 1.5, Number.NaN]) assert.throws(() => modelGroupBody({ ...form, maxRequestNativeAttempts: attempts }), /attempt budget/, String(attempts));
    const withCustom = modelGroupBody({ ...form, members: [form.members[0]!, { groups: {}, customModel: 'fixture-custom' }] });
    assert.deepEqual(withCustom.members[1], { customModel: 'fixture-custom' }, 'a custom member is sent by its custom model only');
    const savedCustom = parseCompiledAddresses({ ...ADDRESS_JSON, intent: { ...ADDRESS_JSON.intent, modelGroups: { withCustom } } }).modelGroupBodies['withCustom']!;
    assert.deepEqual(savedCustom, withCustom);
    assert.deepEqual(modelGroupFormMember(savedCustom.members[1]!), { groups: {}, customModel: 'fixture-custom' });
  });

  it('keeps each member\'s ranking variant from the saved body through the editor and back, in any order', () => {
    const quality = {
      strategy: { reviewed: { modelGroupStrategyId: 'model-group.quality.v1', modelGroupStrategyVersion: '2.0.0' } },
      members: [
        { sourceGroupIds: { [CHAT]: 'sonnet-chat' }, rankingVariantId: 'high' },
        { sourceGroupIds: { [CHAT]: 'gemini-chat' }, rankingVariantId: 'default' },
        { sourceGroupIds: { [CHAT]: 'sol-chat' }, rankingVariantId: 'medium' },
      ],
      maxRequestNativeAttempts: 3, fallbackEligibleFailureClasses: ['rate-limited'], enabled: true, listed: true,
    };
    const saved = parseCompiledAddresses({ ...ADDRESS_JSON, intent: { ...ADDRESS_JSON.intent, modelGroups: { best: quality } } }).modelGroupBodies['best']!;
    assert.deepEqual(saved, quality, 'the parsed body is what a toggle PUTs back');
    assert.deepEqual(JSON.parse(putCompiledModelGroupRequest('best', { ...saved, listed: false }).body ?? '').members, quality.members);
    const form = {
      strategy: quality.strategy,
      members: saved.members.map(modelGroupFormMember),
      needsRankingVariant: true,
      failureClasses: ['rate-limited'], maxRequestNativeAttempts: 3, enabled: true, listed: true,
    };
    assert.deepEqual(modelGroupBody(form), quality);
    const [sonnet, gemini, sol] = form.members;
    assert.deepEqual(modelGroupBody({ ...form, members: [sol!, sonnet!, gemini!] }).members, [quality.members[2], quality.members[0], quality.members[1]],
      'a reordered member keeps its own variant');
    assert.deepEqual(modelGroupBody({ ...form, members: [sonnet!, sol!] }).members, [quality.members[0], quality.members[2]], 'removing one leaves the others theirs');
    assert.deepEqual(modelGroupBody({ ...form, strategy: { reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } }, needsRankingVariant: false }).members,
      quality.members.map(({ sourceGroupIds }) => ({ sourceGroupIds })), 'a strategy that reads no variant is sent none');
    assert.deepEqual(modelGroupBody({ ...form, members: [...form.members, { groups: { [CHAT]: 'fixture-added-chat' }, rankingVariantId: 'fixture-effort' }] }).members.at(-1),
      { sourceGroupIds: { [CHAT]: 'fixture-added-chat' }, rankingVariantId: 'fixture-effort' }, 'a model added in the editor brings the variant chosen for it');
    assert.throws(() => parseCompiledAddresses({ ...ADDRESS_JSON, intent: { ...ADDRESS_JSON.intent, modelGroups: { best: { ...quality, members: [{ sourceGroupIds: {}, rankingVariantId: 7 }] } } } }), ClientError);
  });

  it('previews a router with the body it would save, and reads each model\'s variants and the strategy\'s ranking', () => {
    const body = modelGroupBody({
      strategy: { reviewed: { modelGroupStrategyId: 'model-group.fixture-rank.v1', modelGroupStrategyVersion: '2.0.0' } },
      members: [{ groups: { [CHAT]: 'fixture-a-chat' }, rankingVariantId: 'fixture-high' }, { groups: { [CHAT]: 'fixture-b-chat' } }],
      needsRankingVariant: true, failureClasses: [], maxRequestNativeAttempts: 2, enabled: true, listed: true,
    });
    const request = previewCompiledModelGroupRequest(body);
    assert.deepEqual([request.url, request.method], ['/control/compiled/model-groups/preview', 'POST']);
    assert.equal(request.body, putCompiledModelGroupRequest('fixture', body).body);
    const json = {
      selection: 'intelligence',
      readiness: [{ clientDialectId: CHAT, pick: 'fixture-model-a', candidates: [
        { modelId: 'fixture-model-a', groupId: 'fixture-a-chat', available: true },
        { modelId: 'fixture-model-b', groupId: 'fixture-b-chat', available: false, reason: 'provider-filter' },
      ] }],
      members: [
        { modelId: 'fixture-model-a', displayName: 'Fixture Maker A', publicModelIds: { [CHAT]: 'maker/model-a' }, providerAllowed: true, permittedProviders: ['fixture-provider'], sourceGroupIds: { [CHAT]: 'fixture-a-chat' }, rankingVariants: [{ variantId: 'fixture-high', effort: 'high', reasoning: true, intelligenceIndex: { value: 41.5, estimated: false }, costPerTask: null, timePerTask: null }, { variantId: 'fixture-off', effort: null, reasoning: false, intelligenceIndex: null, costPerTask: null, timePerTask: null }] },
        { modelId: 'fixture-model-b', displayName: 'Fixture Maker B', publicModelIds: {}, providerAllowed: true, permittedProviders: ['fixture-provider'], sourceGroupIds: { [CHAT]: 'fixture-b-chat' }, rankingVariants: [] },
      ],
      explanation: { members: [
        { model: 'fixture-model-a', outcome: 'ranked', position: 1, metrics: { intelligence: 41.5 } },
        { model: 'fixture-model-b', outcome: 'excluded', rule: '/strategy/pipeline/0/sort/0/intelligence', reason: 'missing-fact', fact: 'intelligence', detail: 'no-ranking-variant' },
      ] },
    };
    assert.deepEqual(parseModelGroupPreview(json), json);
    const blocked = { ...json, addressProblem: 'The models do not share one projection contract' };
    assert.deepEqual(parseModelGroupPreview(blocked), blocked);
    assert.throws(() => parseModelGroupPreview({ ...json, addressProblem: true }), ClientError);
    const withCustom = { ...json, customMembers: [{ position: 2, customModel: 'fixture-custom', modelId: 'custom-model/fixture-custom', available: false, reason: 'qualification_required' }] };
    assert.deepEqual(parseModelGroupPreview(withCustom), withCustom);
    assert.throws(() => parseModelGroupPreview({ ...json, customMembers: [{ position: 2, customModel: 'fixture-custom' }] }), ClientError);
    const statuses = [{ position: 1, customModel: 'fixture-custom', available: false, reason: 'operator_compile_failed' }];
    const routed = parseCompiledAddresses({ ...ADDRESS_JSON, modelGroups: [{ modelGroupId: 'team', origin: 'operator', enabled: true, listed: true, addresses: [], customMembers: statuses }] });
    assert.deepEqual(routed.modelGroups[0]!.customMembers, statuses);
    for (const selection of [undefined, ['price'], 'unknown']) assert.throws(() => parseModelGroupPreview({ ...json, selection }), ClientError);
    for (const publicModelIds of [undefined, [], { [CHAT]: 5 }]) assert.throws(() => parseModelGroupPreview({ ...json, members: [{ ...json.members[0], publicModelIds }] }), ClientError);
    for (const bad of [{}, { ...json, members: [{ modelId: 'x' }] }, { ...json, members: [{ modelId: 'x', rankingVariants: [{ variantId: 'v', intelligenceIndex: { value: '1' } }] }] },
      { ...json, explanation: { members: [{ model: 'x', outcome: 'maybe' }] } },
      { ...json, readiness: {} }, { ...json, readiness: [{ clientDialectId: CHAT, candidates: [], pick: 1 }] },
      { ...json, readiness: [{ clientDialectId: CHAT, candidates: [{ modelId: 'x', groupId: 'y', available: 'yes' }] }] }]) {
      assert.throws(() => parseModelGroupPreview(bad), ClientError);
    }
    const perTask = { ...json, members: [{ ...json.members[0], rankingVariants: [
      { variantId: 'fixture-high', effort: 'high', reasoning: true, intelligenceIndex: null, costPerTask: { usd: '0.0425' }, timePerTask: { seconds: 37.5 } },
      { variantId: 'fixture-off', effort: null, reasoning: false, intelligenceIndex: null, costPerTask: null, timePerTask: null },
    ] }] };
    assert.deepEqual(parseModelGroupPreview(perTask), perTask);
    // Both facts are always sent, null when unpublished; a response without one is malformed.
    for (const variant of [{ costPerTask: { usd: 0.04 } }, { costPerTask: { usd: 'cheap' } }, { timePerTask: { seconds: '1' } }, { timePerTask: {} }, { costPerTask: undefined }, { timePerTask: undefined }]) {
      const { costPerTask, timePerTask } = { costPerTask: null, timePerTask: null, ...variant };
      const sent = { variantId: 'v', effort: null, reasoning: false, intelligenceIndex: null, ...(costPerTask === undefined ? {} : { costPerTask }), ...(timePerTask === undefined ? {} : { timePerTask }) };
      assert.throws(() => parseModelGroupPreview({ ...json, members: [{ ...json.members[0], rankingVariants: [sent] }] }), ClientError, JSON.stringify(variant));
    }
    for (const basis of [{ effort: undefined }, { effort: 1 }, { reasoning: undefined }, { reasoning: 'yes' }]) {
      assert.throws(() => parseModelGroupPreview({ ...json, members: [{ ...json.members[0], rankingVariants: [{ ...json.members[0]!.rankingVariants[0], ...basis }] }] }), ClientError);
    }
    assert.throws(() => parseModelGroupPreview({ ...json, members: [{ ...json.members[0], displayName: undefined }] }), ClientError);
  });



  it('points an address at a ModelGroup, and restores a reviewed ModelGroup\'s own address', () => {
    const rows = addressView().addresses;
    const terra = rows.find((row) => row.address === 'gpt-5.6-terra')!;
    assert.deepEqual(parseAddressTargetChoice(addressTargetChoice({ modelGroupId: 'team' })), { modelGroupId: 'team' });
    assert.equal(parseAddressTargetChoice(addressTargetChoice('sol-chat')), 'sol-chat');
    assert.equal(parseAddressTargetChoice(addressTargetChoice(null)), null);
    assert.deepEqual(currentAddressTarget(terra), 'sol-chat');
    assert.deepEqual(pointAddressChange({ ...terra, listed: false }, { modelGroupId: 'team' }),
      { clientDialectId: CHAT, address: 'gpt-5.6-terra', entry: { target: null, modelGroupId: 'team', replaces: 'terra-chat' } }, 'a ModelGroup target takes no listing');
    const fast = { clientDialectId: CHAT, address: 'aa/fast', groupId: 'admin-mg-2', reviewedHolder: 'fast-group', sourceGroupId: null, modelGroupId: 'team', origin: 'repointed' as const };
    assert.deepEqual(currentAddressTarget(fast), { modelGroupId: 'team' });
    assert.deepEqual(pointAddressChange(fast, { modelGroupId: 'fast-group' }), { clientDialectId: CHAT, address: 'aa/fast', entry: null });
    const withFast = parseCompiledAddresses({
      ...ADDRESS_JSON,
      addresses: [...ADDRESS_JSON.addresses, fast],
      modelGroups: [{ modelGroupId: 'fast-group', origin: 'reviewed', enabled: true, listed: true, addresses: [] }],
    });
    assert.deepEqual(compiledAddressImpact(withFast, [pointAddressChange(fast, { modelGroupId: 'fast-group' })], NOTHING_LEFT).lines,
      [`aa/fast on ${CHAT} stops reaching router "team" and reaches router "fast-group".`]);
    assert.deepEqual(addAddressChanges('team-fb', { [CHAT]: addressTargetChoice({ modelGroupId: 'team' }), [MESSAGES]: '' }), [
      { clientDialectId: CHAT, address: 'team-fb', entry: { target: null, modelGroupId: 'team', replaces: null } },
    ]);
    assert.throws(() => addAddressChanges('team-fb', { [CHAT]: '' }), /choose a model or router/);
  });

  it('reads what the saved publication serves, and refuses a view without it', () => {
    const serving = { memberOnly: [{ groupId: 'terra-chat', clientDialectId: CHAT, usedBy: ['the fallback of "gpt-5.6-sol" on openai.chat-completions'] }], unaddressed: ['haiku-messages'] };
    assert.deepEqual(parseCompiledAddresses({ ...ADDRESS_JSON, serving }).serving, serving);
    const { serving: _serving, ...withoutServing } = ADDRESS_JSON;
    assert.throws(() => parseCompiledAddresses(withoutServing), ClientError, 'no serving report must not read as every Group served');
    const { modelGroups: _modelGroups, ...withoutModelGroups } = ADDRESS_JSON;
    assert.throws(() => parseCompiledAddresses(withoutModelGroups), ClientError);
    assert.deepEqual(groupReach(serving, 'terra-chat'), { kind: 'member-only', usedBy: ['the fallback of "gpt-5.6-sol" on openai.chat-completions'] });
    assert.deepEqual(groupReach(serving, 'haiku-messages'), { kind: 'not-callable' });
    assert.deepEqual(groupReach(serving, 'sol-chat'), { kind: 'served' });
    assert.throws(() => parseCompiledAddresses({ ...ADDRESS_JSON, serving: { memberOnly: 'x' } }), ClientError);
  });

  it('reads operator strategy definitions and static exclusions, and refuses malformed explanation shapes', () => {
    const operatorStrategies = { language: 'strategy-tree.v1', fields: [{ name: 'price', type: 'number', minimum: 0, maximum: 1000000 }],
      comparisons: ['>=', '<=', '>', '<'], sortFields: ['price', 'intelligence'], metrics: [],
      definitions: [{ id: 'measured', digest: 'sha256:fixture', tree: {}, errors: [], modelGroups: [{ id: 'team', available: false,
        explanation: { members: [{ model: 'fixture-model', outcome: 'excluded', reason: 'missing-fact', fact: 'price', detail: 'missing-price', rule: '/strategy/pipeline/0/filter/price' }] } }] }] };
    const document = { schema: 'compiled-admin-capabilities.v1', addresses: true, modelGroups: true, customModels: false,
      catalogueUpdatePending: false, modelGroupStrategies: [], failureClasses: [], clientDialects: [], operatorStrategies };
    assert.deepEqual(parseCompiledCapabilities(document).operatorStrategies, operatorStrategies);
    const invalidStored = { id: 'broken', errors: [{ path: '/strategy', code: 'reserved-operator', message: 'Unsupported operator' }], modelGroups: [] };
    const withInvalid = { ...operatorStrategies, definitions: [...operatorStrategies.definitions, invalidStored] };
    assert.deepEqual(parseCompiledCapabilities({ ...document, operatorStrategies: withInvalid }).operatorStrategies, withInvalid);
    for (const invalid of [{ ...operatorStrategies, language: 'unsupported' }, { ...operatorStrategies, fields: [null] },
      { ...operatorStrategies, definitions: [{ ...operatorStrategies.definitions[0], modelGroups: [{ id: 'team', available: true, explanation: { members: [{ model: 'fixture', outcome: 'other' }] } }] }] }]) {
      assert.throws(() => parseCompiledCapabilities({ ...document, operatorStrategies: invalid }), ClientError);
    }
  });

  it('reads the capabilities document, and refuses one that is missing or incomplete', () => {
    assert.deepEqual(compiledCapabilitiesRequest(), { url: '/control/compiled/capabilities', method: 'GET', headers: {} });
    const document = {
      schema: 'compiled-admin-capabilities.v1', addresses: true, modelGroups: false, customModels: true,
      modelGroupStrategies: [
        { id: 'model-group.ordered.v1', version: '2.0.0', needsMetadata: false, needsRankingVariant: false, maximumNativeAttempts: 16 },
        { id: 'model-group.cost.v1', version: '2.0.0', needsMetadata: true, needsRankingVariant: false, maximumNativeAttempts: 16 },
      ],
      failureClasses: ['rate-limited'], clientDialects: [CHAT, MESSAGES],
      customModelPolicy: { allowPrivateNetworkOrigins: false, credentialSources: ['environment', 'custody'], credentialPrefix: 'AA_OPERATOR_KEY_', protocols: [CHAT, 'openai.responses', MESSAGES], messagesApiVersion: '2023-06-01' },
    };
    assert.deepEqual(parseCompiledCapabilities(document), {
      addresses: true, modelGroups: false, customModels: true,
      modelGroupStrategies: document.modelGroupStrategies,
      failureClasses: ['rate-limited'], clientDialects: [CHAT, MESSAGES],
      customModelPolicy: document.customModelPolicy,
    });
    const { credentialPrefix: _prefix, ...unpublished } = document.customModelPolicy;
    assert.throws(() => parseCompiledCapabilities({ ...document, customModelPolicy: unpublished }), ClientError);
    const { customModelPolicy: _policy, ...withoutPolicy } = document;
    assert.equal(parseCompiledCapabilities({ ...withoutPolicy, customModels: false }).customModelPolicy, undefined, 'a gateway without custom models publishes no policy');
    assert.throws(() => parseCompiledCapabilities(withoutPolicy), ClientError, 'custom models without their policy would offer an Add button that cannot open');
    const { modelGroupStrategies: _strategies, ...withoutStrategies } = document;
    assert.throws(() => parseCompiledCapabilities(withoutStrategies), ClientError);
    for (const missing of [undefined, null, {}, { error: { message: 'not found' } }]) assert.throws(() => parseCompiledCapabilities(missing), ClientError);
    assert.throws(() => parseCompiledCapabilities({ ...document, schema: 'compiled-admin-capabilities.v2' }), ClientError);
    assert.throws(() => parseCompiledCapabilities({ ...document, addresses: 'yes' }), ClientError);
    assert.throws(() => parseCompiledCapabilities({ ...document, modelGroupStrategies: [{ id: 'x' }] }), ClientError);
    const { needsRankingVariant: _needsVariant, ...withoutVariantFlag } = document.modelGroupStrategies[0]!;
    assert.throws(() => parseCompiledCapabilities({ ...document, modelGroupStrategies: [withoutVariantFlag] }), ClientError, 'without it the editor would offer a strategy it cannot save');
    const { maximumNativeAttempts: _maximum, ...withoutMaximum } = document.modelGroupStrategies[0]!;
    assert.throws(() => parseCompiledCapabilities({ ...document, modelGroupStrategies: [withoutMaximum] }), ClientError, 'the capacity hint needs every strategy\'s attempt ceiling');
    assert.equal(Object.entries(READ_ONLY_CAPABILITIES).filter(([, value]) => value === true).length, 0, 'a read-only gateway has every flag off');
  });

  it('builds custom model requests, holding the name rule the gateway publishes before sending', () => {
    assert.deepEqual(compiledCustomModelsRequest(), { url: '/control/compiled/custom-models', method: 'GET', headers: {} });
    assert.deepEqual(customModelStatusRequest(), { url: '/v1/compiled/custom-models', method: 'GET', headers: {} });
    const unpriced = { publicModelId: ' local-qwen ', baseUrl: 'http://127.0.0.1:8000', upstreamModelId: 'qwen2.5', protocol: CHAT, credentialSource: 'environment' as const, credentialName: ' AA_OPERATOR_KEY_LOCAL ', listed: true };
    const form = { ...unpriced, price: { free: true as const } };
    assert.throws(() => addCustomModelRequest(unpriced, 'AA_OPERATOR_KEY_'), /choose input and output rates or mark the model free/);
    const spec = addCustomModelRequest(form, 'AA_OPERATOR_KEY_');
    assert.equal(spec.url, '/control/compiled/custom-models');
    assert.equal(spec.method, 'POST');
    assert.deepEqual(JSON.parse(spec.body ?? ''), {
      publicModelId: 'local-qwen', baseUrl: 'http://127.0.0.1:8000', upstreamModelId: 'qwen2.5', protocol: CHAT, price: { free: true }, credential: { environment: 'AA_OPERATOR_KEY_LOCAL' }, listed: true,
    });
    assert.deepEqual(JSON.parse(addCustomModelRequest({ ...form, credentialSource: '', credentialName: '' }, 'AA_OPERATOR_KEY_').body ?? '').credential, undefined);
    assert.equal(JSON.parse(addCustomModelRequest({ ...form, credentialSource: 'custody' }, 'AA_OPERATOR_KEY_').body ?? '').credential.custody, 'AA_OPERATOR_KEY_LOCAL');
    assert.deepEqual(JSON.parse(addCustomModelRequest({ ...form, credentialSource: 'provider', credentialName: 'synthetic-east' }, 'AA_OPERATOR_KEY_').body ?? '').credential, { provider: 'synthetic-east' });
    assert.throws(() => addCustomModelRequest({ ...form, credentialSource: 'provider', credentialName: '' }, 'AA_OPERATOR_KEY_'), /provider/);
    assert.throws(() => addCustomModelRequest({ ...form, credentialName: 'OPENAI_API_KEY' }, 'AA_OPERATOR_KEY_'), /must start with AA_OPERATOR_KEY_/);
    assert.throws(() => addCustomModelRequest({ ...form, credentialName: 'AA_OPERATOR_KEY_LOCAL' }, 'AA_OTHER_'), /must start with AA_OTHER_/, 'the rule follows the gateway');
    assert.deepEqual(deleteCustomModelRequest('team/qwen'), { url: '/control/compiled/custom-models/team%2Fqwen', method: 'DELETE', headers: {} });
    assert.deepEqual(deleteCustomModelEntryRequest(2, 'revision'), { url: '/control/compiled/custom-model-entries/2', method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{"revision":"revision"}' });
    assert.throws(() => deleteCustomModelEntryRequest(-1, 'revision'), ClientError);
    assert.throws(() => deleteCustomModelEntryRequest(2, ''), ClientError);
    for (const protocol of ['', 'unknown.protocol']) assert.throws(() => addCustomModelRequest({ ...form, protocol }, 'AA_OPERATOR_KEY_'), /native protocol/);
    const messages = { ...form, protocol: MESSAGES, messages: { apiVersion: '2023-06-01', maxOutputTokens: '2048' } };
    assert.deepEqual(JSON.parse(addCustomModelRequest(messages, 'AA_OPERATOR_KEY_').body ?? '').messages, { apiVersion: '2023-06-01', maxOutputTokens: 2048 });
    assert.throws(() => addCustomModelRequest({ ...form, protocol: MESSAGES }, 'AA_OPERATOR_KEY_'), /explicit maximum/);
    for (const maxOutputTokens of ['', '0', '-1', '1.5', 'Infinity', '1000001']) {
      assert.throws(() => addCustomModelRequest({ ...messages, messages: { ...messages.messages, maxOutputTokens } }, 'AA_OPERATOR_KEY_'), /explicit maximum/);
    }
    assert.throws(() => addCustomModelRequest({ ...messages, protocol: CHAT }, 'AA_OPERATOR_KEY_'), /Messages profile/);
    const withHeaders = JSON.parse(addCustomModelRequest({ ...form, headers: '\nUser-Agent: example-gateway/1.0\n X-Site : https://example.test ', sessionHeader: ' x-upstream-session ' }, 'AA_OPERATOR_KEY_').body ?? '');
    assert.deepEqual(withHeaders.headers, { 'user-agent': 'example-gateway/1.0', 'x-site': 'https://example.test' });
    assert.equal(withHeaders.sessionHeader, 'x-upstream-session');
    const withoutHeaders = JSON.parse(addCustomModelRequest({ ...form, headers: ' \n', sessionHeader: ' ' }, 'AA_OPERATOR_KEY_').body ?? '');
    assert.equal('headers' in withoutHeaders || 'sessionHeader' in withoutHeaders, false);
    for (const headers of ['no colon', 'x-empty:', ': value']) assert.throws(() => addCustomModelRequest({ ...form, headers }, 'AA_OPERATOR_KEY_'), /Name: value/);
    assert.throws(() => addCustomModelRequest({ ...form, headers: 'X-Team: a\nx-team: b' }, 'AA_OPERATOR_KEY_'), /listed twice/);
    const priced = { ...form, price: { input: '2', output: '9' } };
    assert.deepEqual(JSON.parse(addCustomModelRequest(priced, 'AA_OPERATOR_KEY_').body ?? '').price, { input: '2', output: '9' });
    assert.throws(() => addCustomModelRequest({ ...priced, price: { input: '', output: '9' } }, 'AA_OPERATOR_KEY_'), /input USD/);
    const edit = replaceCustomModelRequest(priced, 'AA_OPERATOR_KEY_', 'semantic-revision');
    assert.equal(edit.method, 'PUT');
    assert.equal(edit.url, '/control/compiled/custom-models/local-qwen');
    assert.deepEqual(JSON.parse(edit.body ?? ''), { revision: 'semantic-revision', declaration: JSON.parse(addCustomModelRequest(priced, 'AA_OPERATOR_KEY_').body ?? '') });
    assert.equal('price' in JSON.parse(replaceCustomModelRequest(unpriced, 'AA_OPERATOR_KEY_', 'semantic-revision').body!).declaration, false);
    assert.throws(() => replaceCustomModelRequest(priced, 'AA_OPERATOR_KEY_', ''), /declaration revision/);
  });

  it('defaults the provider form to Messages when offered and keeps an explicit Chat selection', () => {
    const choice = { providerId: 'synthetic-provider', label: 'Synthetic provider', protocols: [MESSAGES, CHAT], workspaceDependent: false };
    const [withDefault, withoutDefault] = parseCustomModelProviders({ providers: [{ ...choice, defaultProtocol: MESSAGES }, choice] });
    const protocol = providerModelProtocol(withDefault, '');
    assert.equal(protocol, MESSAGES);
    const request = addProviderModelRequest({ protocol, publicModelId: 'team/next', provider: choice.providerId, upstreamModelId: 'next', inputs: [], price: { free: true } });
    assert.equal(JSON.parse(request.body!).protocol, MESSAGES);
    assert.equal(providerModelProtocol(withDefault, CHAT), CHAT);
    assert.equal(providerModelProtocol(withoutDefault, ''), '');
    assert.throws(() => parseCustomModelProviders({ providers: [{ ...choice, protocols: [MESSAGES], defaultProtocol: CHAT }] }), ClientError);
  });

  it('parses provider choices without copying extra credential fields and scopes metadata reads by workspace', () => {
    assert.equal(customModelProvidersRequest('red/blue').url, '/control/compiled/custom-model-providers?workspaceId=red%2Fblue');
    const provider = { providerId: 'synthetic-provider', label: 'Synthetic provider', protocols: [CHAT, MESSAGES], workspaceDependent: true };
    assert.deepEqual(parseCustomModelProviders({ providers: [{ ...provider, secret: 'synthetic-do-not-copy', credentialName: 'SYNTHETIC_SLOT' }] }), [provider]);
    const unavailable = { ...provider, protocols: [], unavailableReason: "A custom model can't use Synthetic provider yet: it needs per-account settings." };
    assert.deepEqual(parseCustomModelProviders({ providers: [unavailable] }), [unavailable]);
    assert.throws(() => parseCustomModelProviders({ providers: [{ ...provider, unavailableReason: 7 }] }), ClientError);
    assert.throws(() => parseCustomModelProviders({ providers: [{ ...provider, protocols: ['other'] }] }), ClientError);
    assert.throws(() => parseCustomModelProviders({ providers: [{ ...provider, workspaceDependent: undefined }] }), ClientError);
    const row = parseCustomModels({ customModels: [{ publicModelId: 'synthetic-custom', baseUrl: 'https://synthetic.example.test', upstreamModelId: 'invented', protocol: CHAT,
      providerApiOrigin: 'https://synthetic.example.test/inference', credential: { provider: provider.providerId }, qualification: { status: 'pending' } }] }, {})[0]!;
    assert.deepEqual(row.credential, { source: 'provider', name: provider.providerId });
    assert.equal(row.providerApiOrigin, 'https://synthetic.example.test/inference');
  });

  it('adds a model from a provider with only what the provider lacks, and reads it back as one', () => {
    const unpriced = { publicModelId: 'team/next', provider: 'synthetic-provider', upstreamModelId: 'accounts/synthetic/models/next', protocol: MESSAGES,
      inputs: ['image'] as const, listed: true };
    const form = { ...unpriced, price: { free: true as const } };
    assert.throws(() => addProviderModelRequest(unpriced), /choose input and output rates or mark the model free/);
    const added = addProviderModelRequest(form);
    assert.equal(added.url, '/control/compiled/custom-models');
    assert.equal(added.method, 'POST');
    assert.deepEqual(JSON.parse(added.body!), { publicModelId: 'team/next', provider: 'synthetic-provider', upstreamModelId: 'accounts/synthetic/models/next',
      protocol: MESSAGES, inputs: ['image'], price: { free: true }, listed: true });
    // A provider with one API needs none named.
    assert.deepEqual(JSON.parse(addProviderModelRequest({ ...form, protocol: '', inputs: [], price: { input: '0.60', output: '2.50' }, listed: false }).body!),
      { publicModelId: 'team/next', provider: 'synthetic-provider', upstreamModelId: 'accounts/synthetic/models/next', price: { input: '0.60', output: '2.50' }, listed: false });
    // Cache rates travel only where entered: a blank one is charged at the rate the price falls back to.
    assert.deepEqual(JSON.parse(addProviderModelRequest({ ...form, protocol: '', inputs: [], price: { input: '3', output: '15', cachedInput: '0.30', cacheWrite: ' ', cacheWriteLong: '6' } }).body!).price,
      { input: '3', output: '15', cachedInput: '0.30', cacheWriteLong: '6' });
    assert.throws(() => addProviderModelRequest({ ...form, price: { input: '1', output: ' ' } }), /output USD/);
    assert.throws(() => addProviderModelRequest({ ...form, provider: ' ' }), ClientError);
    const existing = { revision: 'revision-1', protocol: MESSAGES } as const;
    const replaced = replaceProviderModelRequest(form, existing);
    assert.equal(replaced.method, 'PUT');
    assert.equal(replaced.url, '/control/compiled/custom-models/team%2Fnext?provider=synthetic-provider');
    assert.deepEqual(JSON.parse(replaced.body!).revision, 'revision-1');
    assert.deepEqual(JSON.parse(replaced.body!).declaration, form);
    assert.deepEqual(JSON.parse(replaceProviderModelRequest(unpriced, existing).body!).declaration, unpriced);
    assert.throws(() => replaceProviderModelRequest(unpriced, { ...existing, price: form.price }), /choose input and output rates or mark the model free/);
    const changedPrice = { ...unpriced, price: { input: '2', output: '9' } };
    assert.deepEqual(JSON.parse(replaceProviderModelRequest(changedPrice, { ...existing, price: form.price }).body!).declaration, changedPrice);
    const legacy = { ...existing, messages: { apiVersion: '2023-06-01', maxOutputTokens: 512 } };
    assert.deepEqual(JSON.parse(replaceProviderModelRequest(form, legacy).body!).declaration, { ...form, messages: { maxOutputTokens: 512 } });
    const changedApi = { ...form, protocol: CHAT };
    assert.deepEqual(JSON.parse(replaceProviderModelRequest(changedApi, legacy).body!).declaration, changedApi);
    const [row] = parseCustomModels({ customModels: [{ publicModelId: 'team/next', provider: 'synthetic-provider', baseUrl: 'https://synthetic.example.test',
      upstreamModelId: 'accounts/synthetic/models/next', protocol: CHAT, inputs: ['image', 'audio'], revision: 'revision-1', listed: true }] },
      { customModels: [{ publicModelId: 'team/next', status: 'serving' }] });
    assert.equal(row!.provider, 'synthetic-provider');
    assert.deepEqual(row!.inputs, ['image']);
    assert.equal(row!.status, 'served');
    assert.equal(row!.qualification, undefined);
  });

  it('joins status and member actions by provider when several declarations share an ID', () => {
    const publicModelId = 'team/shared';
    const declarations = ['synthetic-east', 'synthetic-west'].map((provider) => ({ publicModelId, provider,
      baseUrl: 'https://synthetic.example.test', upstreamModelId: `${provider}-model`, protocol: CHAT, listed: false, revision: `revision-${provider}` }));
    const rows = parseCustomModels({ customModels: declarations }, { customModels: [
      { publicModelId, provider: 'synthetic-west', status: 'disabled', problem: { code: 'credential_not_allowed', message: 'No eligible credential' } },
      { publicModelId, provider: 'synthetic-east', status: 'serving' },
    ] });
    assert.deepEqual(rows.map(({ provider, status }) => [provider, status]), [['synthetic-east', 'served'], ['synthetic-west', 'disabled']]);
    assert.equal(deleteCustomModelRequest(publicModelId, rows[1]!.provider, rows[1]!.revision).url,
      '/control/compiled/custom-models/team%2Fshared?provider=synthetic-west&revision=revision-synthetic-west');
    const unscoped = parseCustomModels({ customModels: declarations }, { customModels: [{ publicModelId, status: 'serving' }] });
    assert.deepEqual(unscoped.map(({ status }) => status), ['unknown', 'unknown']);
  });

  it('keeps pending, testing, failed and stale qualification visibly separate from ordinary serving', () => {
    const declaration = { publicModelId: 'custom-invented', baseUrl: 'https://custom.example.test/private-base', upstreamModelId: 'arbitrary-upstream', protocol: 'openai.responses', revision: 'revision', price: { input: '2', output: '9' } };
    const statuses = ['pending', 'testing', 'failed', 'enabled'] as const;
    const rows = parseCustomModels({ customModels: statuses.map((status) => ({ ...declaration, publicModelId: status, qualification: { status, runId: 'run', credentialBinding: 'private-identity' } })) },
      { customModels: [{ publicModelId: 'enabled', status: 'disabled', problem: { code: 'stale_qualification' } }] });
    assert.deepEqual(rows.map((row) => row.status), ['pending', 'testing', 'failed', 'requalification']);
    assert.ok(rows.every((row) => row.revision === 'revision'));
    assert.deepEqual(rows[0]!.price, { input: '2', output: '9' });
    assert.doesNotMatch(JSON.stringify(rows), /private-base|private-identity|credentialBinding/);
    const messages = parseCustomModels({ customModels: [{ ...declaration, protocol: MESSAGES, qualification: { status: 'pending' },
      messages: { apiVersion: '2023-06-01', maxOutputTokens: 900 } }] }, { customModels: [] })[0]!;
    assert.deepEqual(messages.messages, { apiVersion: '2023-06-01', maxOutputTokens: 900 }, 'an edit keeps the declared Messages ceiling, not an inferred model fact');
    const headered = parseCustomModels({ customModels: [{ ...declaration, headers: { 'x-team': 'research' }, sessionHeader: 'x-upstream-session' }] }, { customModels: [] })[0]!;
    assert.deepEqual([headered.headers, headered.sessionHeader], [{ 'x-team': 'research' }, 'x-upstream-session'], 'an edit re-enters both');
    assert.equal(messages.status, 'pending');
    assert.equal(Object.hasOwn(messages, 'baseUrl'), false, 'a complete edit must re-enter the private base rather than silently replace it with its origin');
  });

  it('requires a new explicit bounded approval and names the last run for qualification replay protection', () => {
    const input = { revision: 'semantic-revision', workspaceId: 'synthetic-workspace', capUsd: '0.021', consent: true };
    for (const capUsd of ['', '0', '-0.01', '0.100000001', '0.50', '1', '5', '10', '1234567', '9007199.254740991', '9007199.254740992', '01', '0.0000000001', '1e-3']) assert.throws(() => qualifyCustomModelRequest('invented/model', { ...input, capUsd }), ClientError);
    for (const capUsd of ['0.000000001', '0.10']) assert.equal(JSON.parse(qualifyCustomModelRequest('invented/model', { ...input, capUsd }).body!).capUsd, capUsd);
    assert.throws(() => qualifyCustomModelRequest('invented/model', { ...input, consent: false }), ClientError);
    assert.throws(() => qualifyCustomModelRequest('invented/model', { ...input, workspaceId: '' }), ClientError);
    const request = qualifyCustomModelRequest('invented/model', { ...input, previousRunId: 'last-run' });
    assert.equal(request.url, '/control/compiled/custom-models/invented%2Fmodel/qualification');
    assert.equal(request.method, 'POST');
    assert.deepEqual(JSON.parse(request.body!), { ...input, previousRunId: 'last-run' });
    assert.equal(JSON.parse(qualifyCustomModelRequest('invented/model', input).body!).previousRunId, undefined);
    const cancel = cancelCustomModelQualificationRequest('invented/model', 'exact-run');
    assert.equal(cancel.url, '/control/compiled/custom-models/invented%2Fmodel/qualification/cancel');
    assert.deepEqual(JSON.parse(cancel.body!), { runId: 'exact-run' });
    assert.throws(() => cancelCustomModelQualificationRequest('invented/model', ''), ClientError);
  });

  it('shows each custom model as served, disabled or failed, keeping only its origin and never a credential value', () => {
    const declarations = { customModels: [
      { publicModelId: 'local-qwen', baseUrl: 'http://127.0.0.1:8000/v2', upstreamModelId: 'qwen2.5', protocol: CHAT, credential: { environment: 'AA_OPERATOR_KEY_LOCAL' }, listed: true },
      { publicModelId: 'clash', baseUrl: 'https://models.example.com', upstreamModelId: 'm', protocol: MESSAGES, listed: false },
      { publicModelId: 'broken', baseUrl: 'https://models.example.com', upstreamModelId: 'm', protocol: 'openai.responses', credential: { custody: 'AA_OPERATOR_KEY_STORED' }, listed: true },
      { publicModelId: 'new', baseUrl: 'https://models.example.com', upstreamModelId: 'm', protocol: CHAT, listed: true },
      { publicModelId: 'odd', baseUrl: 'not a url /secret-path', upstreamModelId: 'm', protocol: CHAT, listed: true },
    ] };
    const status = { customModels: [
      { publicModelId: 'local-qwen', status: 'serving' },
      { publicModelId: 'clash', status: 'disabled', problem: { code: 'reviewed_address_collision', message: 'publicModelId clash is served by a reviewed model or alias' } },
      { publicModelId: 'broken', status: 'disabled', problem: { code: 'operator_compile_failed', message: 'the operator models could not be served on this gateway' } },
    ] };
    const rows = parseCustomModels(declarations, status);
    assert.deepEqual(rows.map((row) => [row.publicModelId, row.status, row.origin, row.listed, row.credential?.source ?? null, row.reason ?? null]), [
      ['local-qwen', 'served', 'http://127.0.0.1:8000', true, 'environment', null],
      ['clash', 'disabled', 'https://models.example.com', false, null, 'publicModelId clash is served by a reviewed model or alias'],
      ['broken', 'failed', 'https://models.example.com', true, 'custody', 'the operator models could not be served on this gateway'],
      ['new', 'unknown', 'https://models.example.com', true, null, null],
      ['odd', 'unknown', 'invalid URL', true, null, null],
    ]);
    assert.deepEqual(rows.map((row) => row.shadowed ?? false), [false, true, false, false, false], 'only the id the catalogue serves is marked shadowed');
    assert.equal(Object.hasOwn(rows[0]!.credential!, 'value'), false);
    assert.ok(rows.every((row) => !Object.hasOwn(row, 'baseUrl')), 'no base URL is kept');
    assert.doesNotMatch(JSON.stringify(rows), /\/v2|secret-path/, 'no base URL path enters dashboard state');
    assert.throws(() => parseCustomModels({ customModels: [{ publicModelId: 'x' }] }, status), ClientError);
    assert.deepEqual(rows.map((row) => row.protocol), [CHAT, MESSAGES, 'openai.responses', CHAT, CHAT]);
    const invalid = { publicModelId: 'invalid entry 1', entryIndex: 0, entryRevision: 'revision', problem: { code: 'invalid_declaration', message: 'untrusted raw sentinel' } };
    const isolated = parseCustomModels({ customModels: [invalid, ...declarations.customModels] }, status);
    assert.equal(isolated[1]!.status, 'served');
    assert.deepEqual(isolated[0], { publicModelId: 'invalid entry 1', entryIndex: 0, entryRevision: 'revision', origin: 'Invalid declaration', upstreamModelId: '', listed: false, status: 'disabled', reason: 'Stored declaration is invalid; remove it, then declare it again with a protocol.' });
    assert.doesNotMatch(JSON.stringify(isolated), /untrusted raw sentinel/);
    const declarationReason = 'protocol must name Chat Completions, Responses or Messages';
    const explained = parseCustomModels({ customModels: [{ ...invalid,
      baseUrl: 'https://private.fixture.invalid/private-base-sentinel', credential: { value: 'inline-secret-sentinel' }, 'secret-field-sentinel': true,
      problem: { ...invalid.problem, declarationReason } }, ...declarations.customModels] }, status);
    assert.equal(explained[0]!.reason, `Stored declaration is invalid: ${declarationReason}; remove it, then declare it again with a protocol.`);
    assert.equal(explained[1]!.status, 'served');
    assert.doesNotMatch(JSON.stringify(explained), /untrusted raw sentinel|private\.fixture|private-base-sentinel|inline-secret-sentinel|secret-field-sentinel/);
    assert.equal(parseCustomModels({ customModels: [{ ...invalid, problem: { ...invalid.problem, declarationReason: 7 } }] }, status)[0]!.reason, isolated[0].reason);
  });

  it('parses the flat compiled inventory shape and rejects malformed entries', () => {
    const inventory = { data: [
      { groupId: 'responses/fable', publicModelId: 'fable', clientDialectId: 'openai.responses', enabled: true, listed: false },
      { groupId: 'admin-member-1', publicModelId: 'fable', clientDialectId: 'openai.chat-completions', enabled: true, listed: false, addressable: false },
    ] };
    assert.deepEqual(parseCompiledGroups(inventory), [{ ...inventory.data[0], addressable: true }, inventory.data[1]]);
    assert.throws(() => parseCompiledGroups({ data: [{ groupId: 'bad' }] }), ClientError);
    assert.throws(() => parseCompiledGroups({ groups: [] }), ClientError);
  });






  it('setKeyRequest rejects a blank value', () => {
    assert.throws(
      () => setKeyRequest('K', ''),
      (err: unknown) => err instanceof ClientError
    );
  });

  it('addVirtualKeyRequest -> POST /control/virtual-keys carrying POLICY ONLY', () => {
    // The server answers a body that carries `key` with a 400.
    const open = addVirtualKeyRequest({});
    assert.equal(open.url, '/control/virtual-keys');
    assert.ok(open.body !== undefined);
    assert.deepEqual(JSON.parse(open.body), {});

    const scoped = addVirtualKeyRequest({ allowedModels: ['fast', 'smart'] });
    assert.ok(scoped.body !== undefined);
    assert.deepEqual(JSON.parse(scoped.body), { allowedModels: ['fast', 'smart'] });
  });

  it('never sends `key` or `verifier`, whatever the caller passes', () => {
    // The type forbids it; this guards the RUNTIME, because the dashboard app
    // is untyped JS built from these builders and an object literal there is
    // checked by nothing.
    const sneaky = addVirtualKeyRequest({ key: 'vk-1', verifier: 'hmac1:v1:x' } as VirtualKeyForm);
    assert.ok(sneaky.body !== undefined);
    const body = JSON.parse(sneaky.body) as Record<string, unknown>;
    assert.equal('key' in body, false, 'a caller-supplied key must never reach the wire');
    assert.equal('verifier' in body, false, 'a caller-supplied verifier must never reach the wire');
  });



  it('testCallRequest rejects a blank model or prompt', () => {
    assert.throws(
      () => testCallRequest('', 'hi'),
      (err: unknown) => err instanceof ClientError
    );
    assert.throws(
      () => testCallRequest('fast', ''),
      (err: unknown) => err instanceof ClientError
    );
  });


  it('testCallResponsesRequest rejects a blank model or prompt', () => {
    assert.throws(
      () => testCallResponsesRequest('', 'hi'),
      (err: unknown) => err instanceof ClientError
    );
    assert.throws(
      () => testCallResponsesRequest('fast', ''),
      (err: unknown) => err instanceof ClientError
    );
  });

  // --- extra-param merging: examples carry real body params (response_format,
  // tools, reasoning_effort, stream) that must be merged into the request body.
  it('testCallRequest merges extra params (response_format, stream) into the body', () => {
    const responseFormat = {
      type: 'json_schema',
      json_schema: { name: 'country', strict: true, schema: { type: 'object' } },
    };
    const spec = testCallRequest('fast', 'France?', { response_format: responseFormat, stream: true });
    assert.ok(spec.body !== undefined);
    const body = JSON.parse(spec.body);
    assert.equal(body.model, 'fast');
    assert.deepEqual(body.messages, [{ role: 'user', content: 'France?' }]);
    assert.deepEqual(body.response_format, responseFormat);
    assert.equal(body.stream, true);
  });







});

describe('buildPlaygroundRequest (effective request fidelity)', () => {




  it('defaults max output to the least of 16,384, the model\'s maximum and what the budget left buys, unless the person sets it', () => {
    const sent = (endpoint: PlaygroundEndpoint, field: { value: string; chosen: boolean }, limits?: PlaygroundOutputLimits) => {
      const params = { maxOutputTokens: playgroundMaxOutputTokens(field, limits).maxOutputTokens };
      const body = JSON.parse(buildPlaygroundRequest({ endpoint, model: 'fixture-model', prompt: 'question', params }).spec.body!) as Record<string, unknown>;
      return body[{ chat: 'max_completion_tokens', responses: 'max_output_tokens', messages: 'max_tokens' }[endpoint]];
    };
    const untouched = { value: '', chosen: false };
    // $10 per million output tokens: $1 left buys 100,000, 5 cents buys 5,000.
    for (const endpoint of ['chat', 'responses', 'messages'] as const) {
      assert.equal(sent(endpoint, untouched), 16_384, `${endpoint}: the default`);
      assert.equal(sent(endpoint, untouched, { modelMaxOutputTokens: 128_000, outputUsdPerMillion: 10, remainingUsd: 1 }), 16_384, `${endpoint}: the default is the least`);
      assert.equal(sent(endpoint, untouched, { modelMaxOutputTokens: 8_192, outputUsdPerMillion: 10, remainingUsd: 1 }), 8_192, `${endpoint}: the model's maximum is the least`);
      assert.equal(sent(endpoint, untouched, { modelMaxOutputTokens: 128_000, outputUsdPerMillion: 10, remainingUsd: 0.05 }), 5_000, `${endpoint}: the budget left is the least`);
      assert.equal(sent(endpoint, { value: '64000', chosen: true }, { modelMaxOutputTokens: 8_192, outputUsdPerMillion: 10, remainingUsd: 0.05 }), 64_000, `${endpoint}: a typed value wins`);
    }
    // A free model, or one with no price, is not bounded by the budget.
    assert.equal(playgroundMaxOutputTokens(untouched, { outputUsdPerMillion: 0, remainingUsd: 0 }).maxOutputTokens, 16_384);
    assert.equal(playgroundMaxOutputTokens(untouched, { remainingUsd: 0 }).maxOutputTokens, 16_384);
    // Little left still sends a cap, and the page says replies are limited; nothing left sends nothing.
    assert.deepEqual(playgroundMaxOutputTokens(untouched, { outputUsdPerMillion: 10, remainingUsd: 0.002 }), { maxOutputTokens: 200, nearlySpent: true, spent: false });
    assert.deepEqual(playgroundMaxOutputTokens(untouched, { modelMaxOutputTokens: 100, outputUsdPerMillion: 10, remainingUsd: 1 }), { maxOutputTokens: 100, nearlySpent: false, spent: false }, 'a small model maximum is not a spent budget');
    assert.deepEqual(playgroundMaxOutputTokens(untouched, { outputUsdPerMillion: 10, remainingUsd: 0.000_009 }), { maxOutputTokens: undefined, nearlySpent: true, spent: true });
    const cleared = JSON.parse(buildPlaygroundRequest({ endpoint: 'chat', model: 'fixture-model', prompt: 'question',
      params: { maxOutputTokens: playgroundMaxOutputTokens({ value: ' ', chosen: true }, { modelMaxOutputTokens: 8_192 }).maxOutputTokens } }).spec.body!) as Record<string, unknown>;
    assert.equal('max_completion_tokens' in cleared, false, 'a cleared field sends no maximum');
    // The budget left is the tightest the key's limits disclose for this model.
    assert.equal(remainingBudgetUsd({ budgets: [
      { scope: 'key', remaining_usd: '0.75' },
      { scope: 'workspace', remaining_usd: '0.40' },
      { scope: 'key', model: 'other-model', remaining_usd: '0.01' },
      { scope: 'org', exhausted: false },
    ] }, 'fixture-model'), 0.4);
    assert.equal(remainingBudgetUsd({ budgets: [{ scope: 'org', exhausted: false }] }, 'fixture-model'), undefined);
    // An exhausted budget leaves nothing, even one that discloses no amount.
    assert.equal(remainingBudgetUsd({ budgets: [{ scope: 'key', remaining_usd: '0.75' }, { scope: 'org', exhausted: true }] }, 'fixture-model'), 0);
    assert.equal(remainingBudgetUsd({ budgets: [{ scope: 'key', remaining_usd: '0.75' }, { scope: 'key', model: 'other-model', exhausted: true }] }, 'fixture-model'), 0.75);
  });

  it('adds only the gateway origin to curl without changing request bytes or exposing a token', () => {
    const { spec } = buildPlaygroundRequest({ endpoint: 'chat', model: 'fixture-model', prompt: 'question' });
    const original = spec.body;
    const curl = buildCurlCommand(spec, '$TOKEDEX_API_KEY', { tokenDisplay: 'env', origin: 'https://operator:placeholder@gateway.example/dashboard/' });
    assert.ok(curl.includes("'https://gateway.example/v1/chat/completions'"));
    assert.ok(curl.includes(spec.body!));
    assert.ok(!curl.includes('placeholder'));
    assert.equal(spec.url, '/v1/chat/completions');
    assert.equal(spec.body, original);
  });


  it('explains every unavailable Messages knob rather than leaving it active', () => {
    const params = { seed: 7, taskType: 'coding', logprobs: true, topLogprobs: 3, jsonMode: true };
    const effective = effectivePlaygroundParams('messages', params);
    for (const key of ['seed', 'taskType', 'logprobs', 'topLogprobs', 'jsonMode'] as const) {
      assert.ok(effective.disabled[key]);
      assert.equal(effective.params[key], undefined);
    }
    const body = JSON.parse(buildPlaygroundRequest({ endpoint: 'messages', model: 'fixture-model', prompt: 'question', params }).spec.body!);
    assert.deepEqual(body, { model: 'fixture-model', messages: [{ role: 'user', content: 'question' }] });
  });



  it('retains opaque native Responses replay items without reinterpreting them as Chat', () => {
    const responsesInput = [
      { role: 'user', content: 'original prompt' },
      { type: 'reasoning', id: 'reasoning_item', encrypted_content: 'opaque', summary: [] },
      { type: 'function_call', id: 'item_id', call_id: 'original_call_id', name: 'lookup', arguments: '{}', extra_content: { vendor: { signature: 'opaque' } } },
      { type: 'function_call_output', call_id: 'original_call_id', output: 'edited result' },
    ];
    const { spec, messages } = buildPlaygroundRequest({
      endpoint: 'responses', model: 'fixture-model', prompt: '', responsesInput, system: 'Be terse.',
      params: { toolMode: true, maxOutputTokens: 256 }, tracing: { tags: 'replay' },
    });
    const body = JSON.parse(spec.body!);
    assert.deepEqual(body.input, responsesInput);
    assert.equal(body.instructions, 'Be terse.');
    assert.equal(body.max_output_tokens, 256);
    assert.equal(body.tools[0].name, 'get_weather');
    assert.equal(spec.headers['x-tokedex-tags'], 'replay');
    assert.equal(body.previous_response_id, undefined);
    assert.deepEqual(messages, []);
  });

  it('replays signed Messages content and native tool results without Chat conversion', () => {
    const messagesInput = [
      { role: 'user' as const, content: 'question' },
      { role: 'assistant' as const, content: [
        { type: 'thinking', thinking: 'private', signature: 'opaque-signature' },
        { type: 'redacted_thinking', data: 'opaque-data' },
        { type: 'tool_use', id: 'native-call', name: 'get_weather', input: { location: 'Oslo' } },
      ] },
      { role: 'user' as const, content: [{ type: 'tool_result', tool_use_id: 'native-call', content: 'edited result' }] },
    ];
    const { spec, messages } = buildPlaygroundRequest({ endpoint: 'messages', model: 'fixture-model', prompt: '',
      messagesInput, system: 'Instructions', params: { stream: true, toolMode: true } });
    const body = JSON.parse(spec.body!);
    assert.deepEqual(body.messages, messagesInput);
    assert.equal(body.system, 'Instructions');
    assert.equal(body.stream, true);
    assert.equal(body.tools[0].name, 'get_weather');
    assert.deepEqual(messages, []);
    assert.equal(spec.url, '/v1/messages');
  });
});

describe('conversationRequest (multi-turn chat)', () => {


  it('rejects a blank model', () => {
    assert.throws(
      () => conversationRequest('', [{ role: 'user', content: 'hi' }]),
      (err: unknown) => err instanceof ClientError
    );
  });

  it('rejects an empty messages thread', () => {
    assert.throws(
      () => conversationRequest('fast', []),
      (err: unknown) => err instanceof ClientError
    );
  });





  it('serializes a structured tool-call round-trip verbatim (assistant tool_calls + tool result)', () => {
    // The full loop as it lands on the wire: user → assistant(tool_calls) →
    // tool(result) → follow-up. The assistant turn's empty content becomes
    // content:null (canonical OpenAI shape); tool_calls + tool_call_id ride through.
    const thread: ReadonlyArray<ChatMessage> = [
      { role: 'user', content: 'weather in SF?' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SF"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'sunny, 72F' },
    ];
    const spec = conversationRequest('fast', thread);
    assert.deepEqual(JSON.parse(spec.body!), {
      model: 'fast',
      messages: [
        { role: 'user', content: 'weather in SF?' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SF"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'sunny, 72F' },
      ],
    });
  });

  it('keeps a text-only thread byte-identical (no tool fields leak in)', () => {
    const thread: ReadonlyArray<ChatMessage> = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ];
    const body = JSON.parse(conversationRequest('fast', thread).body!);
    assert.deepEqual(body.messages, [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ]);
    // No stray null content, tool_calls, or tool_call_id keys.
    for (const m of body.messages) {
      assert.deepEqual(Object.keys(m).sort(), ['content', 'role']);
    }
  });
});

describe('extractToolCalls (structured tool_calls off a chat response)', () => {
  it('narrows the tool_calls array to the strict ToolCall shape', () => {
    const calls = extractToolCalls({
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_9', type: 'function', function: { name: 'get_weather', arguments: '{"location":"Paris"}' } },
            ],
          },
        },
      ],
    });
    assert.deepEqual(calls, [
      { id: 'call_9', type: 'function', function: { name: 'get_weather', arguments: '{"location":"Paris"}' } },
    ]);
  });



  it('preserves the Gemini thought-signature extra_content through the narrowing', () => {
    // Without this the narrowing would drop extra_content and the tool-loop
    // follow-up would 400 upstream ("missing a thought_signature").
    const calls = extractToolCalls({
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_0',
                type: 'function',
                function: { name: 'get_weather', arguments: '{"location":"Paris"}' },
                extra_content: { google: { thought_signature: 'SIG==' } },
              },
            ],
          },
        },
      ],
    });
    assert.deepEqual(calls[0]!.extra_content, { google: { thought_signature: 'SIG==' } });
  });

});

describe('toolResultTurn (tool-result turn builder)', () => {

  it('a built tool turn serializes back onto the wire unchanged', () => {
    const content = '{"fixture":"explicit tool result"}';
    const spec = conversationRequest('fast', [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c', type: 'function', function: { name: 'n', arguments: '{}' } }] },
      toolResultTurn('c', content),
    ]);
    const last = JSON.parse(spec.body!).messages.at(-1);
    assert.deepEqual(last, { role: 'tool', tool_call_id: 'c', content });
  });
});

describe('autoToolResultContent (deterministic auto-run canned result)', () => {

  it('falls back to an "unknown" location when arguments are not JSON (no throw)', () => {
    const content = autoToolResultContent({
      id: 'c1',
      type: 'function',
      function: { name: 'get_weather', arguments: 'not json' },
    });
    assert.deepEqual(JSON.parse(content), {
      location: 'unknown',
      temp_c: 22,
      condition: 'sunny',
      source: 'demo stub',
    });
  });


  it('produces a valid tool-result turn end to end (extract → auto-answer → serialize)', () => {
    const resp = {
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c9', type: 'function', function: { name: 'get_weather', arguments: '{"location":"Paris"}' } }] } }],
    };
    const thread: ChatMessage[] = [{ role: 'user', content: 'go' }, extractAssistantMessage(resp)];
    for (const call of extractToolCalls(resp)) thread.push(toolResultTurn(call.id, autoToolResultContent(call)));
    const last = JSON.parse(conversationRequest('fast', thread).body!).messages.at(-1);
    assert.equal(last.role, 'tool');
    assert.equal(last.tool_call_id, 'c9');
    assert.deepEqual(JSON.parse(last.content), {
      location: 'Paris',
      temp_c: 22,
      condition: 'sunny',
      source: 'demo stub',
    });
  });
});

describe('formatToolCalls (thread display of a tool_calls turn)', () => {

  it('joins multiple calls (parallel tool calls) with a blank line', () => {
    const text = formatToolCalls([
      { id: 'a', type: 'function', function: { name: 'f', arguments: '{}' } },
      { id: 'b', type: 'function', function: { name: 'g', arguments: '{}' } },
    ]);
    assert.match(text, /tool_call: f[\s\S]*\n\ntool_call: g/);
  });
});


describe('testCallMessagesRequest (Anthropic Messages endpoint)', () => {


  it('keeps stream/temperature/top_p and maps max_completion_tokens → max_tokens', () => {
    const extra = {
      stream: true,
      temperature: 0.4,
      top_p: 0.9,
      max_completion_tokens: 256,
    };
    const body = JSON.parse(testCallMessagesRequest('claude', 'hi', extra).body!);
    assert.equal(body.stream, true);
    assert.equal(body.temperature, 0.4);
    assert.equal(body.top_p, 0.9);
    assert.equal(body.max_tokens, 256);
    assert.equal(body.model, 'claude');
  });

  it('omits unsupported chat knobs without dropping native tools or reasoning', () => {
    const extra = {
      seed: 7,
      reasoning_effort: 'high',
      response_format: { type: 'json_object' },
      tools: [{ type: 'function', function: { name: 'x' } }],
      tool_choice: 'auto',
      parallel_tool_calls: true,
      logprobs: true,
      top_logprobs: 3,
      task_type: 'coding',
    };
    const body = JSON.parse(testCallMessagesRequest('claude', 'hi', extra).body!);
    for (const dropped of ['seed', 'reasoning_effort', 'response_format', 'parallel_tool_calls', 'logprobs', 'top_logprobs', 'task_type', 'reasoning']) {
      assert.equal(body[dropped], undefined, `${dropped} must be dropped`);
    }
    assert.deepEqual(body.tools, [{ name: 'x' }]);
    assert.deepEqual(body.tool_choice, { type: 'auto', disable_parallel_tool_use: false });
    assert.deepEqual(body.output_config, { effort: 'high' });
    assert.equal('max_tokens' in body, false);
  });


  it('maps required, named, none and parallel tool choices into native Messages forms', () => {
    for (const [tool_choice, parallel_tool_calls, expected] of [
      ['required', false, { type: 'any', disable_parallel_tool_use: true }],
      [{ type: 'function', function: { name: 'lookup' } }, true, { type: 'tool', name: 'lookup', disable_parallel_tool_use: false }],
      ['none', false, { type: 'none' }],
    ]) {
      const body = JSON.parse(testCallMessagesRequest('fixture-model', 'question', { tool_choice, parallel_tool_calls }).body!);
      assert.deepEqual(body.tool_choice, expected);
    }
    assert.equal(JSON.parse(testCallMessagesRequest('fixture-model', 'question', { parallel_tool_calls: false }).body!).tool_choice, undefined);
  });

  it('rejects a blank model or prompt', () => {
    assert.throws(() => testCallMessagesRequest('', 'hi'), (e: unknown) => e instanceof ClientError);
    assert.throws(() => testCallMessagesRequest('claude', ''), (e: unknown) => e instanceof ClientError);
  });
});

describe('parseMessagesText (Anthropic Messages response)', () => {


  it('renders mixed text and parallel tool input incrementally by content-block index', () => {
    let content: Readonly<Record<number, unknown>> = {};
    for (const event of [
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private reasoning' } },
    ]) content = appendMessagesEvent(content, event);
    assert.deepEqual(content, { 0: { type: 'thinking', thinking: 'private reasoning' } }, 'reasoning is retained natively, not displayed as text');
    for (const event of [
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'Checking ' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'now' } },
      { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'call-b', name: 'second', input: {} } },
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call-a', name: 'first', input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"place":' } },
      { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"count":2}' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"Oslo"}' } },
      { type: 'message_stop' },
    ]) content = appendMessagesEvent(content, event);
    const expected = 'Checking now\n\ntool_call: first\n```json\n{\n  "place": "Oslo"\n}\n```\n\ntool_call: second\n```json\n{\n  "count": 2\n}\n```';
    assert.equal(parseMessagesText({ content: Object.values(content) }), expected);
    assert.equal(parseMessagesText({ content: [
      { type: 'text', text: 'Checking now' },
      { type: 'tool_use', name: 'first', input: { place: 'Oslo' } },
      { type: 'tool_use', name: 'second', input: { count: 2 } },
    ] }), expected);
  });

  it('rejects missing or empty assistant content', () => {
    assert.throws(() => parseMessagesText({ content: [] }), (e: unknown) => e instanceof ClientError);
    assert.throws(() => parseMessagesText({}), (e: unknown) => e instanceof ClientError);
  });

  it('renders valid hidden-only Messages output explicitly without exposing its native content', () => {
    for (const content of [
      [{ type: 'thinking', thinking: 'Private reasoning', signature: 'opaque-signature' }],
      [{ type: 'thinking', thinking: '', signature: 'opaque-signature' }],
      [{ type: 'redacted_thinking', data: 'opaque-redacted' }],
    ]) assert.equal(parseMessagesText({ content }), 'No text or tool calls returned.');
    for (const content of [[{ type: 'thinking' }], [{ type: 'redacted_thinking' }], [null], [{ type: 'unknown' }]])
      assert.throws(() => parseMessagesText({ content }), (e: unknown) => e instanceof ClientError);
  });

  it('appends native citation deltas in order to their owning text block without changing citations', () => {
    const first = { type: 'char_location', cited_text: 'First quote', document_index: 0, document_title: 'First source', start_char_index: 1, end_char_index: 12 };
    const second = { type: 'page_location', cited_text: 'Second quote', document_index: 1, document_title: 'Second source', start_page_number: 2, end_page_number: 3 };
    let content: Readonly<Record<number, unknown>> = {};
    for (const event of [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Unrelated text' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'Cited text', citations: [] } },
      { type: 'content_block_delta', index: 1, delta: { type: 'citations_delta', citation: first } },
      { type: 'content_block_delta', index: 1, delta: { type: 'citations_delta', citation: second } },
      { type: 'content_block_stop', index: 1 },
    ]) content = appendMessagesEvent(content, event);
    assert.deepEqual(content, { 0: { type: 'text', text: 'Unrelated text' }, 1: { type: 'text', text: 'Cited text', citations: [first, second] } });
    const citations = (content[1] as { citations: unknown[] }).citations;
    assert.equal(citations[0], first);
    assert.equal(citations[1], second);
    assert.equal(parseMessagesText({ content: Object.values(content) }), 'Unrelated textCited text');
  });

  it('assembles native JSON and signature deltas while preserving redacted blocks verbatim', () => {
    let content: Readonly<Record<number, unknown>> = {};
    const redacted = { type: 'redacted_thinking', data: 'opaque-redacted' };
    for (const event of [
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'signed-' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'thought' } },
      { type: 'content_block_start', index: 1, content_block: redacted },
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call', name: 'lookup', input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"nested":' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"value":2}}' } },
      { type: 'content_block_stop', index: 2 },
    ]) content = appendMessagesEvent(content, event);
    assert.deepEqual(Object.values(content), [
      { type: 'thinking', thinking: 'private', signature: 'signed-thought' }, redacted,
      { type: 'tool_use', id: 'call', name: 'lookup', input: { nested: { value: 2 } } },
    ]);
    assert.equal(content[1], redacted);
    assert.throws(() => appendMessagesEvent({ 2: { type: 'tool_use', input: '{' } }, { type: 'content_block_stop', index: 2 }), /not valid JSON/);
  });
});

describe('playgroundChatBody (Parameters panel → chat body, omit-when-default)', () => {

  it('omits number knobs left blank (undefined) — only finite numbers ride', () => {
    assert.deepEqual(playgroundChatBody({ temperature: undefined, topP: undefined, seed: undefined }), {});
    // NaN / non-finite are treated as blank too.
    assert.deepEqual(playgroundChatBody({ temperature: Number.NaN }), {});
  });


  it('boolean toggles ride only when true (default false is omitted)', () => {
    assert.deepEqual(
      playgroundChatBody({ stream: false, jsonMode: false, toolMode: false, parallelTools: false, logprobs: false }),
      {}
    );
    const body = playgroundChatBody({ stream: true, jsonMode: true, parallelTools: true });
    assert.equal(body['stream'], true);
    assert.deepEqual(body['response_format'], { type: 'json_object' });
    assert.equal(body['parallel_tool_calls'], true);
  });


  it('reasoning_effort rides only for a known level; blank/unknown omit', () => {
    assert.deepEqual(playgroundChatBody({ reasoningEffort: '' }), {});
    assert.deepEqual(playgroundChatBody({ reasoningEffort: 'default' }), {});
    assert.deepEqual(playgroundChatBody({ reasoningEffort: 'high' }), { reasoning_effort: 'high' });
  });

  it('top_logprobs rides only when logprobs is on', () => {
    // topLogprobs alone (logprobs off) → nothing.
    assert.deepEqual(playgroundChatBody({ topLogprobs: 5 }), {});
    assert.deepEqual(playgroundChatBody({ logprobs: true, topLogprobs: 5 }), { logprobs: true, top_logprobs: 5 });
    assert.deepEqual(playgroundChatBody({ logprobs: true }), { logprobs: true });
  });

  it('task_type rides trimmed only when non-blank', () => {
    assert.deepEqual(playgroundChatBody({ taskType: '   ' }), {});
    assert.deepEqual(playgroundChatBody({ taskType: ' coding ' }), { task_type: 'coding' });
  });
});

describe('playgroundTraceHeaders (Tracing panel → x-tokedex-* headers, omit-when-blank)', () => {
  it('an empty/undefined bag yields NO headers', () => {
    assert.deepEqual(playgroundTraceHeaders(), {});
    assert.deepEqual(playgroundTraceHeaders({}), {});
  });


  it('text capture rides only when true', () => {
    assert.equal(playgroundTraceHeaders({ captureText: true })['x-tokedex-trace-text'], '1');
    assert.equal('x-tokedex-trace-text' in playgroundTraceHeaders({ captureText: false }), false);
  });


});

describe('pinnedTrajectory (conversation mode shares one trajectory per thread)', () => {

  it('reuses the pin verbatim on later sends (suffix ignored once pinned)', () => {
    const first = pinnedTrajectory('traj_playground', '', '', 'abc123');
    const second = pinnedTrajectory('traj_playground', first.pinned, first.base, 'zzz999');
    assert.equal(second.trajectoryId, 'traj_playground-abc123');
    assert.equal(second.pinned, 'traj_playground-abc123');
    // A third send still rides the same trajectory.
    const third = pinnedTrajectory('traj_playground', second.pinned, second.base, 'qqq000');
    assert.equal(third.trajectoryId, 'traj_playground-abc123');
  });



  it('a blank field pins no trajectory (and stays blank on reuse)', () => {
    const first = pinnedTrajectory('   ', '', '', 'abc123');
    assert.deepEqual(first, { trajectoryId: '', pinned: '', base: '' });
  });

  it('trims the field before minting or overriding', () => {
    const first = pinnedTrajectory('  traj_playground  ', '', '', 'abc123');
    assert.equal(first.trajectoryId, 'traj_playground-abc123');
    // Same value with different surrounding whitespace is NOT a manual edit.
    const reuse = pinnedTrajectory('traj_playground', first.pinned, first.base, 'zzz999');
    assert.equal(reuse.trajectoryId, 'traj_playground-abc123');
  });
});

describe('builders thread the Playground options bag (body + headers)', () => {

  it('with no options a testCallRequest is byte-identical to the minimal call', () => {
    const minimal = testCallRequest('fast', 'hi');
    const withEmpty = testCallRequest('fast', 'hi', playgroundChatBody({}), {});
    assert.deepEqual(minimal.headers, { 'Content-Type': 'application/json' });
    assert.deepEqual(JSON.parse(withEmpty.body!), JSON.parse(minimal.body!));
    assert.deepEqual(withEmpty.headers, { 'Content-Type': 'application/json' });
  });

  it('testCallResponsesRequest maps output limits and native Responses seed and logprobs fields', () => {
    const spec = testCallResponsesRequest(
      'fast',
      'hi',
      playgroundChatBody({ maxOutputTokens: 256, seed: 9, logprobs: true, topLogprobs: 4, reasoningEffort: 'medium' }),
      { trace: true }
    );
    const body = JSON.parse(spec.body!);
    assert.equal(body.max_output_tokens, 256);
    assert.deepEqual(body.reasoning, { effort: 'medium' });
    assert.equal('max_completion_tokens' in body, false);
    assert.equal(body.seed, 9);
    assert.equal('logprobs' in body, false);
    assert.equal(body.top_logprobs, 4);
    assert.deepEqual(body.include, ['message.output_text.logprobs']);
    assert.equal(spec.headers['x-tokedex-trace'], '1');
  });

});

describe('extractAssistantMessage', () => {


  it('stores tool_calls STRUCTURALLY (verbatim) with empty content when content is null', () => {
    // The tool-call loop needs the real tool_calls array (not just rendered text)
    // so the follow-up request round-trips a valid assistant turn.
    const msg = extractAssistantMessage({
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
            ],
          },
        },
      ],
    });
    assert.equal(msg.role, 'assistant');
    assert.equal(msg.content, '');
    assert.deepEqual(msg.tool_calls, [
      { id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
    ]);
  });

  it('throws a typed error when no assistant message is present', () => {
    assert.throws(
      () => extractAssistantMessage({ choices: [] }),
      (err: unknown) => err instanceof ClientError
    );
  });

  // A streamed SSE reply to a buffered send parses to `null`: SSE frames are not
  // one JSON object. `bufferedExtra` strips `stream` so that never happens, and
  // this keeps the parser's rejection typed if it does.
  it('rejects a null body (SSE-parsed-to-null) with the typed error', () => {
    assert.throws(
      () => extractAssistantMessage(null),
      (err: unknown) => err instanceof ClientError && /did not contain an assistant message/.test(err.message)
    );
  });
});

describe('withBearer', () => {
  it('attaches the master key as a bearer token without mutating the input spec', () => {
    const base: RequestSpec = statusRequest();
    const authed = withBearer(base, 'mk-123');
    assert.equal(authed.headers['Authorization'], 'Bearer mk-123');
    assert.equal(base.headers['Authorization'], undefined, 'input spec is not mutated');
  });

});

describe('parseStatus', () => {
  it('narrows the /control/status payload into a typed view', () => {
    const view = parseStatus({
      deploymentGroups: [
        { groupId: 'g', clientDialectId: 'openai.responses', publicModelId: 'model', enabled: true, listed: false },
      ],
      modelGroups: [{ modelGroupId: 'balanced', publicModelId: 'balanced' }],
      keyNames: ['OPENAI_API_KEY'],
    });
    assert.deepEqual(view.deploymentGroups, [{ groupId: 'g', clientDialectId: 'openai.responses', publicModelId: 'model', enabled: true, listed: false }]);
    assert.deepEqual(view.modelGroups, [{ modelGroupId: 'balanced', publicModelId: 'balanced' }]);
    assert.deepEqual(view.keyNames, ['OPENAI_API_KEY']);
  });

  it('throws a typed error on an unexpected shape', () => {
    assert.throws(
      () => parseStatus({ providerCount: 'nope' }),
      (err: unknown) => err instanceof ClientError
    );
  });
});

describe('parseKeys', () => {

  it('names each provider as the gateway does, and links only an https key page', () => {
    const [view] = parseKeys([{
      name: 'FIXTURE_KEY',
      source: 'unset',
      providers: ['fixture-a', 'fixture-b', 'fixture-c'],
      providerInfo: [
        { id: 'fixture-a', displayName: 'Fixture A', apiKeyUrl: 'https://keys.example.test/a' },
        { id: 'fixture-b', displayName: '', apiKeyUrl: 'javascript:alert(1)' },
      ],
    }]);
    assert.deepEqual(view!.providerInfo, [
      { id: 'fixture-a', displayName: 'Fixture A', apiKeyUrl: 'https://keys.example.test/a' },
      { id: 'fixture-b', displayName: 'fixture-b', apiKeyUrl: null },
      { id: 'fixture-c', displayName: 'fixture-c', apiKeyUrl: null },
    ]);
    assert.equal(credentialProviderNames(view!), 'Fixture A, fixture-b, fixture-c');
    assert.equal(credentialProviderNames({ providerInfo: [] }), null);
  });


  it('treats absent or malformed providers as no authority answer, not a failure', () => {
    // The row then falls back to the dashboard's own mapping. Failing the parse
    // would blank the whole Providers page over a field it can do without.
    assert.deepEqual(parseKeys([{ name: 'K', source: 'store' }]), [{ name: 'K', source: 'store', providers: [], providerInfo: [] }]);
    assert.deepEqual(
      parseKeys([{ name: 'K', source: 'store', providers: ['openai', 7, ''] }]),
      [{ name: 'K', source: 'store', providers: ['openai'], providerInfo: [{ id: 'openai', displayName: 'openai', apiKeyUrl: null }] }],
    );
  });

  it('tips an ignored key as a warning and a credential the gateway cannot use as a problem, in the gateway\'s words', () => {
    const [key, principal, plain] = parseKeys([
      { name: 'OPENAI_API_KEY', source: 'environment', warning: 'Not used: OPENAI_WORKLOAD_IDENTITY is set and takes precedence. Remove this key.', ignored: { by: 'OPENAI_WORKLOAD_IDENTITY', what: 'key' } },
      { name: 'OPENAI_WORKLOAD_IDENTITY', source: 'environment', warning: 'OPENAI_WORKLOAD_IDENTITY names an identity source that TOKEDEX_IDENTITY_SOURCES does not bind to it.' },
      { name: 'GROQ_API_KEY', source: 'environment', ignored: { by: 'X', what: 'everything' } },
    ]);
    assert.deepEqual(credentialNotice(key!), { tone: 'warn', text: 'Not used: OPENAI_WORKLOAD_IDENTITY is set and takes precedence. Remove this key.' });
    assert.deepEqual(credentialNotice(principal!), { tone: 'err', text: 'OPENAI_WORKLOAD_IDENTITY names an identity source that TOKEDEX_IDENTITY_SOURCES does not bind to it.' });
    assert.equal(credentialNotice(plain!), null, 'no warning is no notice');
  });

  it('throws on a non-array payload, a nameless entry, or a source it does not know', () => {
    // An unknown source must NOT fall back to 'store': that would put a Remove
    // button on a credential this gateway cannot delete.
    for (const payload of [{ nope: true }, [{ source: 'store' }], [{ name: 'K' }], [{ name: 'K', source: 'wherever' }]]) {
      assert.throws(() => parseKeys(payload), (err: unknown) => err instanceof ClientError);
    }
  });
});

describe('parseVirtualKeys', () => {
  it('narrows the listing into identity + policy views — and there is no bearer to narrow', () => {
    const views = parseVirtualKeys([
      { keyId: '01J8A', preview: 'tokedex_vk_01J8A_\u2026', legacy: false, allowedModels: ['fast', 'smart'] },
      { keyId: '01J8B', preview: 'tokedex_vk_01J8B_\u2026', legacy: false },
    ]);
    assert.equal(views.length, 2);
    assert.deepEqual(views[0], {
      keyId: '01J8A',
      preview: 'tokedex_vk_01J8A_\u2026',
      legacy: false,
      allowedModels: ['fast', 'smart'],
    });
    // A missing allowedModels means "all models" → empty list in the view.
    assert.deepEqual(views[1], { keyId: '01J8B', preview: 'tokedex_vk_01J8B_\u2026', legacy: false, allowedModels: [] });
  });

  it('carries the legacy flag through, because a legacy row is a plaintext credential', () => {
    const views = parseVirtualKeys([{ keyId: 'fp-9', preview: 'legacy:fp-9 (migrate)', legacy: true }]);
    assert.equal(views[0]?.legacy, true);
  });


  it('throws a typed error on a non-array payload or an entry missing identity', () => {
    assert.throws(
      () => parseVirtualKeys({ nope: true }),
      (err: unknown) => err instanceof ClientError
    );
    assert.throws(
      () => parseVirtualKeys([{ allowedModels: ['x'] }]),
      (err: unknown) => err instanceof ClientError
    );
    // A reply that carries the bearer must not parse. Were it tolerated, a server
    // that returned bearers would have them rendered without complaint.
    assert.throws(
      () => parseVirtualKeys([{ key: 'vk-a', allowedModels: [] }]),
      (err: unknown) => err instanceof ClientError
    );
  });
});

describe('parseTestCallText', () => {
  it('extracts the assistant message content from a chat-completions response', () => {
    const text = parseTestCallText({
      choices: [{ message: { role: 'assistant', content: 'hi from the model' } }],
    });
    assert.equal(text, 'hi from the model');
  });

  it('throws a typed error when no content is present', () => {
    assert.throws(
      () => parseTestCallText({ choices: [] }),
      (err: unknown) => err instanceof ClientError
    );
  });



  it('does NOT pretty-print a bare JSON scalar (e.g. a number) — only objects/arrays', () => {
    // "42" is valid JSON but a scalar; treating it as text avoids mangling
    // plain numeric answers.
    const text = parseTestCallText({ choices: [{ message: { content: '42' } }] });
    assert.equal(text, '42');
  });

});

describe('Responses incremental output', () => {
  it('replays dense native output after skipped indexes and text deltas without terminal snapshots', () => {
    const message = { type: 'message', id: 'message-sparse', role: 'assistant', content: [] };
    const call = { type: 'function_call', id: 'call-sparse', call_id: 'native-call', name: 'lookup', arguments: '' };
    let state: ResponsesStream = { events: [], droppedEvents: 0, output: [], text: '' };
    for (const event of [
      { type: 'response.output_item.added', output_index: 4, item: call },
      { type: 'response.output_item.added', output_index: 2, item: message },
      { type: 'response.output_text.delta', output_index: 2, content_index: 3, delta: 'Hello ' },
      { type: 'response.output_text.delta', item_id: message.id, content_index: 3, delta: 'world' },
      { type: 'response.function_call_arguments.delta', output_index: 4, delta: '{"place":"Oslo"}' },
    ]) state = appendResponsesEvent(state, event);
    const expected = [
      { ...message, content: [{ type: 'output_text', text: 'Hello world' }] },
      { ...call, arguments: '{"place":"Oslo"}' },
    ];
    assert.deepEqual(state.output, expected);
    assert.equal(state.text, 'Hello world');
    const replay = buildPlaygroundRequest({ endpoint: 'responses', model: 'fixture-model', prompt: 'question', responsesInput: state.output }).spec;
    assert.deepEqual(JSON.parse(replay.body!).input, expected, 'replay contains neither holes nor lost message text');
    state = appendResponsesEvent(state, { type: 'response.output_item.done', output_index: 2, item: { ...message, content: [{ type: 'output_text', text: 'Final text' }] } });
    assert.equal(parseResponsesText({ output: state.output }), 'Final text\n\ntool_call: lookup\n```json\n{\n  "place": "Oslo"\n}\n```');
  });

  it('retains terminal error frames in bounded Raw history and extracts their native messages', () => {
    const message = 'Synthetic provider stream failure';
    for (const event of [
      { type: 'response.failed', response: { status: 'failed', output: [] }, error: { message, code: 'stream_error' } },
      { type: 'error', message, code: 'server_error' },
      { type: 'response.failed', response: { status: 'failed', error: { message }, output: [] } },
    ]) {
      const state: ResponsesStream = { events: Array.from({ length: 200 }, (_, sequence_number) => ({ type: 'response.created', sequence_number })), droppedEvents: 0, output: [], text: 'Partial text' };
      const next = appendResponsesEvent(state, event);
      assert.equal(next.error, message);
      assert.equal(next.events.length, 200);
      assert.equal(next.droppedEvents, 1);
      assert.deepEqual(next.events.at(-1), event);
      assert.equal(next.text, 'Partial text');
      assert.deepEqual(next.output, []);
    }
  });

  it('accumulates split arguments by native identity and replaces late snapshots without dropping opaque content', () => {
    const call = { type: 'function_call', id: 'native-item', call_id: 'original-call', name: 'weather', arguments: '{"location":"Oslo"}', extra_content: { opaque: 'signed' } };
    let state: ResponsesStream = { events: [], droppedEvents: 0, output: [], text: '' };
    for (const event of [
      { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: call.id, delta: '{"location":' },
      { type: 'response.function_call_arguments.delta', item_id: call.id, delta: '"Oslo"}' },
    ]) state = appendResponsesEvent(state, event);
    assert.deepEqual(state.output, [call], 'no completed event is needed');
    assert.equal(extractResponsesToolCalls(state.output)[0]?.id, 'original-call');
    for (const event of [
      { type: 'response.function_call_arguments.done', item_id: call.id, arguments: call.arguments },
      { type: 'response.output_item.done', output_index: 0, item: call },
      { type: 'response.completed', response: { output: [call] } },
    ]) state = appendResponsesEvent(state, event);
    assert.deepEqual(state.output, [call]);
    assert.equal(extractResponsesToolCalls(state.output).length, 1);
  });
});

describe('parseSseFrame', () => {


  it('returns null for the [DONE] sentinel', () => {
    assert.equal(parseSseFrame('data: [DONE]'), null);
  });

  it('returns null for a frame with no parseable data line', () => {
    assert.equal(parseSseFrame('event: ping'), null);
    assert.equal(parseSseFrame(': comment'), null);
    assert.equal(parseSseFrame('data: not json {'), null);
  });
});

describe('extractStreamTextDelta', () => {
  it('extracts choices[0].delta.content from a chat chunk', () => {
    assert.equal(
      extractStreamTextDelta({ choices: [{ index: 0, delta: { content: 'Hel' }, finish_reason: null }] }),
      'Hel'
    );
  });


  it('extracts delta.text from an Anthropic content_block_delta text_delta event', () => {
    assert.equal(
      extractStreamTextDelta({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } }),
      'Hi'
    );
  });

  it('returns "" for Anthropic thinking/signature deltas (no user-visible text)', () => {
    assert.equal(extractStreamTextDelta({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'x' } }), '');
    assert.equal(extractStreamTextDelta({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 's' } }), '');
  });




});

describe('parseResponsesText', () => {
  // Mirrors the gateway's Responses egress shape (see egress/responses.ts
  // messageItem): output[] holds a `message` item whose `content[]` has an
  // `output_text` block carrying the assistant text.
  it('extracts the assistant text from the Responses egress output shape', () => {
    const text = parseResponsesText({
      id: 'resp-1',
      object: 'response',
      status: 'completed',
      output: [
        {
          type: 'message',
          id: 'resp-1-msg',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'hi from responses', annotations: [] }],
        },
      ],
    });
    assert.equal(text, 'hi from responses');
  });


  it('renders a genuine empty or reasoning-only completion explicitly but rejects a malformed envelope', () => {
    assert.equal(parseResponsesText({ output: [] }), 'No text or tool calls returned.');
    assert.equal(parseResponsesText({ output: [{ type: 'reasoning', id: 'x' }] }), 'No text or tool calls returned.');
    assert.throws(
      () => parseResponsesText({ nope: true }),
      (err: unknown) => err instanceof ClientError
    );
  });


});

describe('describeError', () => {
  it('extracts an OpenAI-shaped error.message', () => {
    assert.equal(
      describeError({ error: { message: 'no provider named "x"', type: 'invalid_request_error' } }),
      'no provider named "x"'
    );
  });

});

describe('buildCurlCommand', () => {
  it('produces a curl command with URL, auth header, content-type, and JSON body', () => {
    const spec = testCallRequest('fast', 'hello');
    const curl = buildCurlCommand(spec, 'mk-abcdef123456');
    assert.match(curl, /^curl\s/);
    assert.match(curl, /\/v1\/chat\/completions/);
    assert.match(curl, /-H\s+["']Authorization:\s*Bearer\s/);
    assert.match(curl, /-H\s+["']Content-Type:\s*application\/json["']/);
    assert.match(curl, /-d\s/);
    // The body should contain the model and message
    assert.ok(curl.includes('"fast"'), 'curl body should contain the model name');
    assert.ok(curl.includes('hello'), 'curl body should contain the prompt');
  });

  it('masks the bearer token in the returned string', () => {
    const spec = testCallRequest('fast', 'hi');
    const curl = buildCurlCommand(spec, 'f4b0xxxxxxxxxxxx3cea');
    // The full token must NOT appear in the output
    assert.ok(!curl.includes('f4b0xxxxxxxxxxxx3cea'), 'full token must not appear in display string');
    // A masked version (first 4 + … + last 4) should appear
    assert.match(curl, /f4b0…3cea/);
  });




  it('properly escapes single quotes in the JSON body', () => {
    const spec = testCallRequest('fast', "it's a test");
    const curl = buildCurlCommand(spec, 'tok');
    // The curl command should be valid — single quotes in body must be escaped.
    // POSIX shell escaping uses '\'' (end quote, escaped literal, reopen) which
    // produces an odd count of visible ' chars — so a naive balanced-count check
    // doesn't work. Instead verify the escape pattern is present.
    assert.ok(curl.includes("it"), 'body content should be present');
    assert.ok(curl.includes("s a test"), 'content after the escaped quote is present');
    // The standard POSIX '\'' escape must appear where the original ' was.
    assert.ok(curl.includes("'\\''"), 'single quote is escaped with POSIX \\x27\\\\\\x27\\x27 pattern');
  });

});

// ---------------------------------------------------------------------------
// OBSERVABILITY — request builders (/observability/v1/*)
// ---------------------------------------------------------------------------

describe('observability request builders', () => {




  it('tracesRequest names the selected workspace, url-encoded, and none for every workspace', () => {
    assert.equal(tracesRequest({ workspaceId: 'ws_a/b', limit: 50 }).url, '/observability/v1/traces?workspaceId=ws_a%2Fb&limit=50');
    assert.equal(tracesRequest({ sessions: 'grouped', workspaceId: 'ws_a', cursor: 'c' }).url, '/observability/v1/traces?sessions=grouped&workspaceId=ws_a&cursor=c');
    assert.equal(tracesRequest({ workspaceId: undefined }).url, '/observability/v1/traces');
  });


  it('traceDetailRequest rejects a blank id', () => {
    assert.throws(() => traceDetailRequest(''), (e: unknown) => e instanceof ClientError);
  });

  it('usageRequest requires groupBy and rides the shared list envelope params', () => {
    const spec = usageRequest('model', {
      since: '2026-07-10T00:00:00.000Z',
      until: '2026-07-17T00:00:00.000Z',
      search: 'hello world',
      cursor: 'c1',
      limit: 100,
    });
    assert.equal(spec.method, 'GET');
    assert.ok(spec.url.startsWith('/observability/v1/usage?'));
    assert.match(spec.url, /groupBy=model/);
    assert.match(spec.url, /since=2026-07-10T00%3A00%3A00.000Z/);
    assert.match(spec.url, /search=hello%20world/);
    assert.match(spec.url, /cursor=c1/);
    assert.match(spec.url, /limit=100/);
  });




  it('storeStatusRequest -> GET /observability/v1/status', () => {
    assert.deepEqual(storeStatusRequest(), { url: '/observability/v1/status', method: 'GET', headers: {} });
  });

  it('enableObservabilityRequest(true) -> PUT /control/observability { enabled: true }', () => {
    const spec = enableObservabilityRequest(true);
    assert.equal(spec.url, '/control/observability');
    assert.equal(spec.method, 'PUT');
    assert.equal(spec.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(spec.body!), { enabled: true });
  });

});

// ---------------------------------------------------------------------------
// OBSERVABILITY — time-range presets (pure, injectable clock)
// ---------------------------------------------------------------------------

describe('timeRangeWindow — client-computed since/until', () => {
  // Fixed clock: 2026-07-17T12:00:00.000Z
  const NOW = Date.parse('2026-07-17T12:00:00.000Z');

  it('"all" omits both bounds (whole history)', () => {
    assert.deepEqual(timeRangeWindow('all', NOW), {});
  });

  it('"1h" -> since = now-1h, until = now', () => {
    const w = timeRangeWindow('1h', NOW);
    assert.equal(w.until, '2026-07-17T12:00:00.000Z');
    assert.equal(w.since, '2026-07-17T11:00:00.000Z');
  });




  it('an unknown preset falls back to all-time (no bounds)', () => {
    assert.deepEqual(timeRangeWindow('nonsense' as never, NOW), {});
  });
});

// ---------------------------------------------------------------------------
// OBSERVABILITY — parsers (fixture-driven, malformed-tolerant)
// ---------------------------------------------------------------------------

// A minimal, valid trace-list envelope fixture (as the frozen DASH0 API ships).
const TRACE_LIST_FIXTURE = {
  object: 'list',
  data: [
    {
      id: 'trc_1',
      traceId: 'otel-abc',
      title: 'Summarize document',
      status: 'ok',
      agentName: 'writer',
      projectId: 'proj_7',
      projectName: 'Docs',
      endpoint: '/v1/chat/completions',
      providers: ['openai', 'anthropic'],
      keyHash: 'kh_9',
      keyLabel: 'team-a',
      tags: ['prod', 'batch'],
      startedAt: '2026-07-17T11:58:00.000Z',
      endedAt: '2026-07-17T11:58:02.000Z',
      responseTimeMs: 1820,
      callCount: 3,
      toolCalls: 5,
      errors: 1,
      inputTokens: 12300,
      outputTokens: 800,
      nonCachedInputTokens: 8200,
      cachedInputTokens: 4100,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 13100,
      costUsd: 0.42,
    },
  ],
  summary: {
    trajectories: 128,
    errorTrajectories: 4,
    spans: 512,
    inputTokens: 1000000,
    outputTokens: 90000,
    nonCachedInputTokens: 820000,
    cachedInputTokens: 180000,
    cacheCreationInputTokens: 5000,
    reasoningOutputTokens: 1200,
    totalTokens: 1090000,
    costUsd: 12.34,
  },
  page: { next: 'cursor-2', hasMore: true, limit: 50 },
};

describe('parseTraceList', () => {
  it('narrows a valid envelope: data rows, scope summary, cursor', () => {
    const view = parseTraceList(TRACE_LIST_FIXTURE);
    assert.equal(view.data.length, 1);
    const row = view.data[0]!;
    assert.equal(row.id, 'trc_1');
    assert.equal(row.traceId, 'otel-abc');
    assert.deepEqual(row.providers, ['openai', 'anthropic']);
    assert.deepEqual(row.tags, ['prod', 'batch']);
    assert.equal(row.responseTimeMs, 1820);
    assert.equal(row.callCount, 3);
    // toolCalls (tools EMITTED, capture-independent) and errors (error-span
    // count) are required numeric fields on the patched contract.
    assert.equal(row.toolCalls, 5);
    assert.equal(row.errors, 1);
    assert.equal(row.cachedInputTokens, 4100);
    // Project identity is additive-optional: carried through when present.
    assert.equal(row.projectId, 'proj_7');
    assert.equal(row.projectName, 'Docs');
    assert.equal(view.summary.trajectories, 128);
    assert.equal(view.summary.spans, 512);
    assert.equal(view.summary.costUsd, 12.34);
    assert.equal(view.next, 'cursor-2');
    assert.equal(view.hasMore, true);
  });




  it('tolerates malformed rows: missing/typed fields coerce to defaults', () => {
    const view = parseTraceList({
      data: [{ id: 'x' }, 42, null, { title: 'only-title', tags: ['a', 7, 'b'] }],
    });
    assert.equal(view.data.length, 4);
    assert.equal(view.data[0]!.id, 'x');
    assert.equal(view.data[0]!.title, '');
    assert.equal(view.data[0]!.responseTimeMs, null);
    assert.equal(view.data[0]!.inputTokens, 0);
    // Absent toolCalls/errors coerce to 0 (required fields, tolerant parse).
    assert.equal(view.data[0]!.toolCalls, 0);
    assert.equal(view.data[0]!.errors, 0);
    assert.deepEqual(view.data[1]!.providers, []);
    // non-string tag entries are dropped, not fatal.
    assert.deepEqual(view.data[3]!.tags, ['a', 'b']);
  });


  it('throws a typed error on a non-object top level', () => {
    assert.throws(() => parseTraceList(null), (e: unknown) => e instanceof ClientError);
    assert.throws(() => parseTraceList('nope'), (e: unknown) => e instanceof ClientError);
  });
});

// A trace-detail fixture with a captured span, an errored+capture-off span, and
// a timeline event.
const TRACE_DETAIL_FIXTURE = {
  ...TRACE_LIST_FIXTURE.data[0],
  captureText: true,
  calls: [
    {
      id: 'span_1',
      trajectoryId: 'trc_1',
      provider: 'openai',
      model: 'gpt-4o-mini',
      agentName: 'writer',
      endpoint: '/v1/chat/completions',
      status: 'ok',
      startedAt: '2026-07-17T11:58:00.000Z',
      endedAt: '2026-07-17T11:58:01.000Z',
      durationMs: 900,
      finishReason: 'stop',
      tags: ['prod'],
      requestSummary: { messageCount: 4, hasTools: true, hasImages: false, hasReasoning: false, toolCount: 2 },
      error: null,
      captureText: true,
      // Emitted tool-call names — identifiers, present even under capture off.
      toolCallNames: ['get_weather', 'get_time'],
      inputTokens: 100,
      outputTokens: 20,
      nonCachedInputTokens: 100,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 120,
      costUsd: 0.01,
      request: { messages: [{ role: 'user', content: 'hi' }] },
      response: { choices: [{ message: { content: 'hello' } }] },
    },
    {
      id: 'span_2',
      trajectoryId: 'trc_1',
      provider: 'anthropic',
      model: 'claude',
      status: 'error',
      startedAt: '2026-07-17T11:58:01.000Z',
      endedAt: null,
      durationMs: null,
      finishReason: null,
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false, toolCount: 0 },
      // Bounded error under capture-off: structured fields only, freeform message redacted.
      error: { httpStatus: 503, code: 'upstream_unavailable', type: 'provider_error', retryable: true },
      captureText: false,
    },
  ],
  events: [
    { id: 1, requestId: 'span_1', at: '2026-07-17T11:58:00.100Z', stage: 'request', provider: 'openai', model: 'gpt-4o-mini', data: { foo: 1 } },
    { id: 2, requestId: 'span_2', at: '2026-07-17T11:58:01.100Z', stage: 'error', provider: 'anthropic', model: 'claude' },
  ],
};

describe('parseTraceDetail', () => {


  it('capture-off errored span: bounded error keeps structured fields, redacts freeform message', () => {
    const span = parseTraceDetail(TRACE_DETAIL_FIXTURE).calls[1]!;
    assert.equal(span.captureText, false);
    assert.equal(span.durationMs, null);
    assert.equal(span.endedAt, null);
    assert.ok(span.requestSummary !== null, 'requestSummary always present');
    // Structured error signal is secret-free and always present.
    assert.equal(span.error?.httpStatus, 503);
    assert.equal(span.error?.code, 'upstream_unavailable');
    assert.equal(span.error?.type, 'provider_error');
    assert.equal(span.error?.retryable, true);
    // Freeform provider text is capture-gated — absent when capture is off.
    assert.equal(span.error?.message, undefined, 'no freeform error message when capture off');
    assert.equal(span.request, undefined, 'no text request when capture off');
    assert.equal(span.response, undefined, 'no text response when capture off');
  });



  it('carries timeline event data through only when present', () => {
    const events = parseTraceDetail(TRACE_DETAIL_FIXTURE).events;
    assert.deepEqual(events[0]!.data, { foo: 1 });
    assert.equal(events[1]!.data, undefined, 'capture-off event has no data');
    assert.equal(events[0]!.requestId, 'span_1');
    assert.equal(events[1]!.stage, 'error');
  });


  it('throws a typed error on a non-object top level', () => {
    assert.throws(() => parseTraceDetail(7), (e: unknown) => e instanceof ClientError);
  });

  it('keeps a refusal as a refusal: its kind, and no provider or model', () => {
    const d = parseTraceDetail({
      id: 't',
      captureText: false,
      calls: [
        {
          id: 'refused',
          kind: 'gateway_request_outcome',
          provider: null,
          model: null,
          endpoint: 'chat_completions',
          status: 'error',
          error: { httpStatus: 404, code: 'not_found', type: 'compiled_gateway', retryable: false },
        },
        { id: 'served', provider: 'openai', model: 'gpt-x', endpoint: 'responses', status: 'ok' },
      ],
    });
    const [refused, served] = d.calls;
    assert.equal(refused!.kind, 'gateway_request_outcome');
    assert.equal(refused!.provider, null);
    assert.equal(refused!.model, null);
    assert.equal(isRefusal(refused!), true);
    // A row from before refusals were recorded sends no kind: a provider call.
    assert.equal(served!.kind, undefined);
    assert.equal(served!.provider, 'openai');
    assert.equal(isRefusal(served!), false);
  });
});

describe('gateway refusals', () => {
  const trace = (id: string, startedAt: string, providers: readonly string[], callCount = 1, errors = 1, endedAt: string | null = startedAt) =>
    parseTraceList({ data: [{ id, startedAt, endedAt, providers, callCount, errors, status: errors > 0 ? 'error' : 'ok', title: 'Gateway request rejected' }] }).data[0]!;
  const refusal = (id: string, trajectoryId: string, startedAt: string) =>
    ({ id, trajectoryId, startedAt, kind: 'gateway_request_outcome', status: 'error', error: { httpStatus: 404, code: 'not_found' } });

  it('a trace with spans and no provider is refused, and made no LLM call', () => {
    const refused = trace('a', '2026-10-01T00:00:00.000Z', []);
    assert.equal(isRefusedTrace(refused), true);
    assert.equal(llmCallCount(refused), 0);
    const served = trace('b', '2026-10-01T00:00:00.000Z', ['openai'], 3, 0);
    assert.equal(isRefusedTrace(served), false);
    assert.equal(llmCallCount(served), 3);
    // An empty trace is not a refusal.
    assert.equal(isRefusedTrace(trace('c', '2026-10-01T00:00:00.000Z', [], 0)), false);
  });



  it('tallies refusals by trace, keeping the newest, and skips provider calls', () => {
    const tally = tallyRefusals(parseCallList({
      data: [
        { ...refusal('s3', 't1', '2026-10-01T00:00:03.000Z'), error: { httpStatus: 401, code: 'authentication_failed' } },
        { id: 's2', trajectoryId: 't2', kind: 'provider_call', status: 'error', startedAt: '2026-10-01T00:00:02.000Z' },
        refusal('s1', 't1', '2026-10-01T00:00:01.000Z'),
      ],
    }));
    assert.deepEqual([...tally.newest.keys()], ['t1']);
    assert.equal(tally.newest.get('t1')!.id, 's3');
    assert.deepEqual([...tally.counts], [['t1', 2]]);
    assert.equal(tally.partialThrough, null);
  });


  it('reads a trace\'s refusal rows at their own instants, page by page, until it holds them all', async () => {
    const spans = parseTraceDetail({
      id: 'run',
      calls: [
        { id: 'o1', trajectoryId: 'run', kind: 'gateway_request_outcome', startedAt: '2026-10-01T09:00:00.000Z', status: 'error' },
        { id: 'p1', trajectoryId: 'run', provider: 'openai', model: 'm', startedAt: '2026-10-01T09:00:30.000Z', status: 'ok' },
        { id: 'o2', trajectoryId: 'run', kind: 'gateway_request_outcome', startedAt: '2026-10-01T09:01:00.000Z', status: 'error' },
      ],
    }).calls.filter(isRefusal);
    const pages: Record<string, unknown> = {
      // `run` is a substring of other traces' ids: their refusals come first.
      first: {
        data: [refusal('x1', 'rerun', '2026-10-01T09:01:00.000Z'), { ...refusal('o2', 'run', '2026-10-01T09:01:00.000Z'), keyId: 'k2' }],
        directory: { keys: { k2: { name: 'second', state: 'active' } } },
        page: { next: 'p2', hasMore: true },
      },
      p2: {
        data: [{ ...refusal('o1', 'run', '2026-10-01T09:00:00.000Z'), keyId: 'k1' }],
        directory: { keys: { k1: { name: 'first', state: 'revoked' } } },
        page: { next: 'p3', hasMore: true },
      },
    };
    const urls: string[] = [];
    const read = async (spec: RequestSpec) => {
      urls.push(spec.url);
      return pages[new URL(spec.url, 'http://x').searchParams.get('cursor') ?? 'first'];
    };
    const found = await readTraceRefusalCalls('run', spans, read);
    assert.deepEqual([...found.calls.keys()].sort(), ['o1', 'o2']);
    assert.deepEqual(Object.keys(found.directory.keys).sort(), ['k1', 'k2']);
    // Bounded to the refusals' own instants; it stops once it holds them, before page three.
    assert.equal(urls.length, 2);
    const first = new URL(urls[0]!, 'http://x').searchParams;
    assert.equal(first.get('search'), 'run');
    assert.equal(first.get('since'), '2026-10-01T09:00:00.000Z');
    assert.equal(first.get('until'), '2026-10-01T09:01:00.000Z');
    assert.equal(first.get('kind'), 'gateway_request_outcome');
    // A list that ends without one of them ends the reading.
    const short = await readTraceRefusalCalls('run', spans, async () => ({ data: [refusal('o2', 'run', '2026-10-01T09:01:00.000Z')], page: { hasMore: false } }));
    assert.deepEqual([...short.calls.keys()], ['o2']);
  });

  it('counts a mixed trace\'s provider calls only when the tally holds all its refusals', () => {
    // Three spans, one of them a refusal, as a trajectory that kept going after one was turned away.
    const mixed = trace('m', '2026-10-01T00:00:05.000Z', ['openai'], 3, 1, '2026-10-01T00:00:09.000Z');
    const complete = tallyRefusals(parseCallList({ data: [refusal('o1', 'm', '2026-10-01T00:00:07.000Z')], page: { hasMore: false } }));
    assert.equal(llmCallCount(mixed, complete), 2);
    // A later page may hold more of its refusals: every span counts.
    const partial = tallyRefusals(parseCallList({ data: [refusal('o1', 'm', '2026-10-01T00:00:07.000Z')], page: { hasMore: true, next: 'c' } }));
    assert.equal(partial.partialThrough, '2026-10-01T00:00:07.000Z');
    assert.equal(llmCallCount(mixed, partial), 3);
    // A trace that began after anything left out is complete: it has none.
    const later = trace('n', '2026-10-01T00:00:08.000Z', ['openai'], 2, 1, '2026-10-01T00:00:09.000Z');
    assert.equal(llmCallCount(later, partial), 2);
    // Without a tally, every span counts; a refused trace still made none.
    assert.equal(llmCallCount(mixed), 3);
    assert.equal(llmCallCount(trace('r', '2026-10-01T00:00:01.000Z', []), partial), 0);
  });
});


describe('parseUsage', () => {


  it('throws a typed error on a non-object top level', () => {
    assert.throws(() => parseUsage(null), (e: unknown) => e instanceof ClientError);
    assert.throws(() => parseUsage('nope'), (e: unknown) => e instanceof ClientError);
  });

  it('keeps an unpriced-call count when the server sends one, and adds none when it does not', () => {
    const view = parseUsage({ data: [{ name: 'm', calls: 2, costUsd: 0.5, unpricedCalls: 1 }], summary: { calls: 2, costUsd: 0.5, unpricedCalls: 1 } });
    assert.equal(view.summary.unpricedCalls, 1);
    assert.equal(view.data[0]?.unpricedCalls, 1);
    const older = parseUsage({ data: [{ name: 'm', calls: 2, costUsd: 0.5 }], summary: { calls: 2, costUsd: 0.5 } });
    assert.equal('unpricedCalls' in older.summary, false);
    assert.equal('unpricedCalls' in older.data[0]!, false);
  });
});

describe('parseStoreStatus', () => {
  it('narrows a healthy status', () => {
    const s = parseStoreStatus({
      object: 'observability_status',
      apiVersion: 'v1',
      state: 'ok',
      enabled: true,
      captureText: false,
      traces: 128,
      spans: 512,
      oldestStartedAt: '2026-07-01T00:00:00.000Z',
      newestStartedAt: '2026-07-17T00:00:00.000Z',
      storageBytes: 1048576,
      retention: { maxAgeSeconds: 604800, maxBytes: null, maxTraces: 10000, lastPrunedAt: '2026-07-16T00:00:00.000Z' },
      ingest: { queueDepth: 0, queueCapacity: 1000, droppedEvents: 0, degraded: false, lastErrorAt: null },
    });
    assert.equal(s.state, 'ok');
    assert.equal(s.enabled, true);
    assert.equal(s.traces, 128);
    assert.equal(s.retention.maxAgeSeconds, 604800);
    assert.equal(s.ingest.queueCapacity, 1000);
  });



  it('carries configEnabled through only when the server sends a boolean', () => {
    // Present + true → restart-pending signal.
    assert.equal(parseStoreStatus({ state: 'disabled', enabled: false, configEnabled: true }).configEnabled, true);
    // Present + false → off (show the Enable button).
    assert.equal(parseStoreStatus({ state: 'disabled', enabled: false, configEnabled: false }).configEnabled, false);
    // Absent (older server) → the field is omitted, distinct from an explicit false.
    assert.equal('configEnabled' in parseStoreStatus({ state: 'disabled', enabled: false }), false);
    // A non-boolean is ignored (not carried through).
    assert.equal('configEnabled' in parseStoreStatus({ state: 'disabled', configEnabled: 'yes' }), false);
  });

  it('tolerates a totally empty/garbage payload (defaults to ok, enabled, zeros)', () => {
    const s = parseStoreStatus(null);
    assert.equal(s.state, 'ok');
    assert.equal(s.enabled, true);
    assert.equal(s.traces, 0);
    assert.equal(s.ingest.droppedEvents, 0);
    assert.equal(s.retention.maxAgeSeconds, null);
  });

  it('rejects an out-of-contract state value, falling back to ok', () => {
    assert.equal(parseStoreStatus({ state: 'weird' }).state, 'ok');
  });
});

// ---------------------------------------------------------------------------
// OBSERVABILITY — display formatters
// ---------------------------------------------------------------------------

describe('display formatters', () => {




  it('formatCost shows sub-cent precision instead of a flat $0.00', () => {
    // Single calls on cheap models cost fractions of a cent — 2dp hid them all.
    assert.equal(formatCost(0.0004), '$0.0004');
    assert.equal(formatCost(0.0025), '$0.0025');
    assert.equal(formatCost(0.009), '$0.0090');
    assert.equal(formatCost(0.00001), '<$0.0001');
    assert.equal(formatCost(0.025), '$0.03');
  });


  it('formatInputTokensWithCached appends the cached note only when cached>0', () => {
    assert.equal(formatInputTokensWithCached(12300, 0), '12.3k');
    assert.equal(formatInputTokensWithCached(12300, 4100), '12.3k (4.1k cached)');
  });

  it('formatCount pairs a count with its noun', () => {
    assert.equal(formatCount(0, 'trace', 'traces'), '0 traces');
    assert.equal(formatCount(1, 'trace', 'traces'), '1 trace');
    assert.equal(formatCount(2, 'call', 'calls'), '2 calls');
    assert.equal(formatCount(1204, 'trace', 'traces'), '1,204 traces');
    assert.equal(formatCount(1, 'dropped event', 'dropped events'), '1 dropped event');
  });

  it('formatRelativeDate uses an injected clock', () => {
    const now = Date.parse('2026-07-17T12:00:00.000Z');
    assert.equal(formatRelativeDate('2026-07-17T11:59:50.000Z', now), 'just now');
    // Under a minute is never "0m ago".
    assert.equal(formatRelativeDate('2026-07-17T11:59:01.000Z', now), 'just now');
    assert.equal(formatRelativeDate('2026-07-17T11:59:00.000Z', now), '1m ago');
    assert.equal(formatRelativeDate('2026-07-17T11:58:01.000Z', now), '1m ago');
    assert.equal(formatRelativeDate('2026-07-17T11:55:00.000Z', now), '5m ago');
    assert.equal(formatRelativeDate('2026-07-17T09:00:00.000Z', now), '3h ago');
    assert.equal(formatRelativeDate('2026-07-15T12:00:00.000Z', now), '2d ago');
    assert.equal(formatRelativeDate(null, now), '—');
    assert.equal(formatRelativeDate('not-a-date', now), '—');
  });


});

// ---------------------------------------------------------------------------
// CONTROL EVENTS (/control/v1/*) — request builders + parsers, golden-driven
// ---------------------------------------------------------------------------

// The control-event golden vectors are the conformance canon; the Events tab parses the
// exact wire shape a conformant producer emits. Load them from the repo-root
// conformance directory so the dashboard parser is pinned to the same fixtures
// as the schema/validator.
interface ControlGoldens {
  valid: ReadonlyArray<{ name: string; event: Record<string, unknown> }>;
  invalid: ReadonlyArray<{ name: string; reason: string; event: Record<string, unknown> }>;
  status: Record<string, Record<string, unknown>>;
}
const CONTROL_GOLDENS = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../../../conformance/vectors/ts-compiled/control-events/events.json'),
    'utf8',
  ),
) as ControlGoldens;

function goldenEvent(name: string): Record<string, unknown> {
  const hit = CONTROL_GOLDENS.valid.find((v) => v.name === name);
  assert.ok(hit, `golden vector "${name}" exists`);
  return hit.event;
}

describe('control-event request builders', () => {



  it('controlEventsRequest names the selected workspace, url-encoded, and none for every workspace', () => {
    assert.equal(controlEventsRequest({ category: 'audit', workspaceId: 'ws_a/b', limit: 25 }).url, '/control/v1/events?category=audit&workspaceId=ws_a%2Fb&limit=25');
    assert.equal(controlEventsRequest({ workspaceId: 'ws_a', cursor: 'c' }).url, '/control/v1/events?workspaceId=ws_a&cursor=c');
    assert.equal(controlEventsRequest({ workspaceId: '' }).url, '/control/v1/events');
  });

  it('controlEventDetailRequest -> GET /control/v1/events/:eventId (url-encoded); rejects blank', () => {
    assert.equal(controlEventDetailRequest('evt_1').url, '/control/v1/events/evt_1');
    assert.throws(() => controlEventDetailRequest(''), (e: unknown) => e instanceof ClientError);
  });

  it('controlStatusRequest -> GET /control/v1/status', () => {
    assert.deepEqual(controlStatusRequest(), { url: '/control/v1/status', method: 'GET', headers: {} });
  });
});

describe('parseControlEvent — golden vectors', () => {
  it('every valid golden parses with its envelope faithfully narrowed', () => {
    for (const vec of CONTROL_GOLDENS.valid) {
      const ev = parseControlEvent(vec.event);
      assert.equal(ev.eventId, vec.event.eventId, `${vec.name}: eventId`);
      assert.equal(ev.eventType, vec.event.eventType, `${vec.name}: eventType`);
      assert.equal(ev.category, vec.event.category, `${vec.name}: category`);
      assert.equal(ev.severity, vec.event.severity, `${vec.name}: severity`);
      assert.equal(ev.sequence, vec.event.sequence, `${vec.name}: sequence`);
      const corr = vec.event.correlation as { operationId: string };
      assert.equal(ev.correlation.operationId, corr.operationId, `${vec.name}: operationId`);
    }
  });

  it('narrows the audit change-completed variant (action/outcome/changedFields + revisions)', () => {
    const ev = parseControlEvent(goldenEvent('change-completed-committed-provider-disable'));
    assert.equal(ev.category, 'audit');
    const data = ev.data as { action: string; outcome: string; changedFields: string[] };
    assert.equal(data.action, 'provider.disable');
    assert.equal(data.outcome, 'committed');
    assert.deepEqual(data.changedFields, ['enabled']);
    assert.equal(ev.resource?.type, 'provider_deployment');
    assert.equal(ev.revisions?.durable, 'cfg_sha256_after');
    assert.match(ev.actor.id ?? '', /^[0-9a-f]{64}$/, 'a master-key actor is its fingerprint');
    assert.equal('credentialId' in ev.actor, false, 'no credential is invented for a bearer');
  });


  it('preserves the partial-outcome apply/persist hazard (active !== durable)', () => {
    const ev = parseControlEvent(goldenEvent('change-completed-partial-apply-persist-hazard'));
    const data = ev.data as { outcome: string; reasonCode: string };
    assert.equal(data.outcome, 'partial');
    assert.equal(data.reasonCode, 'persist_failed_after_activate');
    assert.notEqual(ev.revisions?.active, ev.revisions?.durable);
  });


  it('narrows an operational event faithfully (no audit-only fields invented)', () => {
    const ev = parseControlEvent(goldenEvent('operational-journal-rotated'));
    assert.equal(ev.category, 'operational');
    assert.equal(ev.resource, undefined, 'no resource on this operational event');
    const data = ev.data as { generation: number; toSequence: number };
    assert.equal(data.generation, 2);
    assert.equal(data.toSequence, 192);
  });

  it('is tolerant: coerces a garbage/partial payload without throwing (unknown event stays readable)', () => {
    const ev = parseControlEvent({ eventType: 'control.future.unknown', sequence: 'nope', data: { foo: 1 } });
    assert.equal(ev.eventType, 'control.future.unknown', 'unknown type carried through, not rejected');
    assert.equal(ev.sequence, 0, 'bad sequence coerced');
    assert.equal(ev.eventId, '');
    assert.equal(ev.actor.kind, 'system');
    assert.deepEqual(ev.data, { foo: 1 }, 'data passed through verbatim for the Raw tab');
  });
});

describe('parseControlEventList', () => {
  it('narrows a list envelope: events, opaque cursor, earliest (gap detection)', () => {
    const view = parseControlEventList({
      object: 'list',
      data: [goldenEvent('change-completed-committed-provider-disable'), goldenEvent('auth-denied-coalesced')],
      page: { next: 'jnl:190', hasMore: true, limit: 50, earliest: 'jnl:1' },
    });
    assert.equal(view.data.length, 2);
    assert.equal(view.data[0]!.eventType, 'control.change.completed');
    assert.equal(view.next, 'jnl:190');
    assert.equal(view.hasMore, true);
    assert.equal(view.earliest, 'jnl:1');
  });

  it('tolerates a missing data/page (empty journal)', () => {
    const view = parseControlEventList({ object: 'list' });
    assert.deepEqual(view.data, []);
    assert.equal(view.next, null);
    assert.equal(view.hasMore, false);
    assert.equal(view.earliest, null);
  });

  it('throws a typed error on a non-object top level', () => {
    assert.throws(() => parseControlEventList(null), (e: unknown) => e instanceof ClientError);
  });
});

describe('parseControlStatus — golden status cases', () => {
  it('local_required_ok: healthy, mutation-ready, retained range + queues', () => {
    const s = parseControlStatus(CONTROL_GOLDENS.status.local_required_ok);
    assert.equal(s.mode, 'local-required');
    assert.equal(s.local, 'on');
    assert.equal(s.mutationReady, true);
    assert.equal(s.unsafeOverride, false);
    assert.equal(s.writer.owned, true);
    assert.equal(s.writer.conflict, false);
    assert.equal(s.journal.retainedFromSequence, 1);
    assert.equal(s.journal.retainedToSequence, 192);
    assert.equal(s.journal.segments, 3);
    assert.equal(s.queues.auditQueueCapacity, 1024);
  });

  it('degraded: local-required but local=degraded, not mutation-ready, no unsafe override', () => {
    const s = parseControlStatus(CONTROL_GOLDENS.status.degraded);
    assert.equal(s.local, 'degraded');
    assert.equal(s.mutationReady, false);
    assert.equal(s.unsafeOverride, false);
    assert.equal(s.queues.auditQueueDepth, 1024);
  });

  it('off: unsafe override, no journal, empty exporters', () => {
    const s = parseControlStatus(CONTROL_GOLDENS.status.off);
    assert.equal(s.mode, 'off');
    assert.equal(s.unsafeOverride, true);
    assert.equal(s.mutationReady, false);
    assert.equal(s.journal.journalId, null);
    assert.equal(s.journal.retainedFromSequence, null);
    assert.deepEqual(s.exporters, []);
  });


});
