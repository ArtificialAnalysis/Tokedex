import assert from 'node:assert/strict';
import { test } from 'vitest';
import * as client from '../../src/client.js';
import { modelToggleKey, stageModelToggle } from './model-toggle-drafts.js';
import type { ModelAvailabilityStatus } from '../../src/user-management/workspaces.js';
import {
  availabilityFilters,
  availabilityMatches,
  modelStatusIn,
  buildModelsInventory,
  providerModelPrice,
  filterModelInventory,
  modelRouteActions,
  modelsTabs,
  type AvailabilityFilter,
  type ModelsInventoryInput,
} from './models-inventory.js';
import { playgroundModelHref } from './models-playground.js';

const CHAT = 'openai.chat-completions';
const MESSAGES = 'anthropic.messages';
const source = (groupId: string, clientDialectId = CHAT): client.CompiledAddressSource => ({
  groupId, publicModelId: `${groupId}-model`, clientDialectId, enabled: true, listed: true,
});
const group = (source: client.CompiledAddressSource, extra: Partial<client.CompiledGroupView> = {}): client.CompiledGroupView => ({
  ...source, addressable: true, available: true, gatewayStatus: 'routeable', ...extra,
});
const address = (source: client.CompiledAddressSource, publicModelId: string): client.CompiledAddressRow => ({
  address: publicModelId, clientDialectId: source.clientDialectId, groupId: `compiled:${source.groupId}:${publicModelId}`,
  sourceGroupId: source.groupId, reviewedHolder: null, origin: 'added',
});
const view = (sources: readonly client.CompiledAddressSource[], addresses: readonly client.CompiledAddressRow[]): client.CompiledAddressesView => ({
  sources, sourceEdits: {}, entries: {}, addresses, problems: [], modelGroups: [], modelGroupBodies: {}, serving: { memberOnly: [], unaddressed: [] },
});
const input = (overrides: Partial<ModelsInventoryInput> = {}): ModelsInventoryInput => ({
  groups: [], modelGroupInventory: [], view: view([], []), customModels: [], ...overrides,
});
const modelGroup = (publicModelId: string, clientDialects: client.CompiledModelGroupInventory['clientDialects']): client.CompiledModelGroupInventory => ({
  modelGroupId: `compiled:${publicModelId}`, publicModelId, enabled: true, listed: true,
  strategy: { id: 'fixture-strategy', version: '1' }, maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: [], clientDialects,
});
const dialect = (clientDialectId: string, available: boolean): client.CompiledModelGroupInventory['clientDialects'][number] => ({
  clientDialectId, available, gatewayStatus: 'routeable', candidates: [],
  ...(available ? {} : { unavailableReason: 'no-qualifying-member' }),
});

test('joins one public ID across API targets, and makes no row of a source without a public ID', () => {
  const first = source('fixture-a');
  const second = source('fixture-b', MESSAGES);
  const member = source('fixture-member');
  const unused = source('fixture-unused');
  const addresses = [address(first, 'team/assistant'), address(second, 'team/assistant'), address(first, 'team/alias')];
  const result = buildModelsInventory(input({
    view: view([first, second, member, unused], addresses),
    groups: [group(first), group(second), group(member, { addressable: false }), group(unused, { addressable: false })],
  }));
  assert.deepEqual(result.models.map((row) => row.publicModelId), ['team/alias', 'team/assistant']);
  const row = result.models.find((row) => row.publicModelId === 'team/assistant')!;
  assert.deepEqual(new Set(row.targets), new Set([first.publicModelId, second.publicModelId]));
  assert.equal(row.routes.length, 2);
  assert.equal(row.typeLabel, 'API-specific routing');
  assert.equal(result.models.find((row) => row.publicModelId === 'team/alias')?.typeLabel, 'Model alias');
  assert.equal(row.status, 'available');
  assert.deepEqual(row.providers, [], 'a provider identity is never guessed from the public ID');
});

test('uses the address compiled instance for readiness and preserves unknown readiness on hosts without evidence', () => {
  const base = source('fixture-source');
  const mapped = address(base, 'team/model');
  const gateway = view([base], [mapped]);
  const checked = buildModelsInventory(input({ view: gateway, groups: [group(base), group(base, { groupId: mapped.groupId, available: false })] }));
  assert.equal(checked.models[0]?.status, 'needs-attention');
  assert.equal(checked.models[0]?.statusLabel, 'Needs setup');
  assert.match(checked.models[0]!.statusDetail, /configuration and provider credentials/);
  const unknown = buildModelsInventory(input({ view: gateway, groups: [{ ...base, addressable: true }] }));
  assert.equal(unknown.models[0]?.status, 'unknown');
  assert.equal(unknown.models[0]?.statusLabel, 'Enabled');
});


test('keeps released IDs visible as unconfigured without treating them as disabled routes', () => {
  const base = source('fixture-source');
  const mapped = { ...address(base, 'fixture-public'), sourceGroupId: null, origin: 'released' as const };
  const result = buildModelsInventory(input({ view: view([base], [mapped]) }));
  assert.equal(result.models[0]?.status, 'needs-attention');
  assert.equal(result.models[0]?.routes[0]?.kind, 'unconfigured');
});


test('shows installed router inventory without inventing an editable address', () => {
  const router = modelGroup('fixture-route', [dialect(CHAT, true)]);
  const result = buildModelsInventory(input({ view: view([], []), modelGroupInventory: [router] }));
  assert.equal(result.models[0]?.publicModelId, router.publicModelId);
  assert.equal(result.models[0]?.routes[0]?.modelGroupInventory, router);
  assert.equal(result.models[0]?.routes[0]?.address, undefined);
});


test('custom endpoints retain server identity, failure reasons, and unknown availability', () => {
  const custom: client.CustomModelRow = { publicModelId: 'custom/research', upstreamModelId: 'fixture-upstream', protocol: 'anthropic.messages', origin: 'https://example.invalid', status: 'unknown', listed: true };
  const unknown = buildModelsInventory(input({ customModels: [custom] })).models[0]!;
  assert.deepEqual(unknown.routes.map((route) => route.clientDialectId), ['anthropic.messages']);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.enabled, false);
  assert.equal(unknown.routes[0]?.enabled, null);
  assert.deepEqual(unknown.targets, [custom.origin]);
  const failure = buildModelsInventory(input({ customModels: [{ ...custom, status: 'disabled', reason: 'This ID collides with a reviewed model.' }] })).models[0]!;
  assert.equal(failure.status, 'needs-attention');
  assert.match(failure.statusDetail, /collides/);
  const enabled = buildModelsInventory(input({ customModels: [{ ...custom, status: 'served' }] })).models[0]!;
  assert.equal(enabled.status, 'available');
  assert.equal(enabled.typeLabel, 'Custom endpoint');
  for (const [status, label] of [['pending', 'Pending qualification'], ['testing', 'Testing'], ['requalification', 'Requalification required']] as const) {
    const row = buildModelsInventory(input({ customModels: [{ ...custom, status }] })).models[0]!;
    assert.equal(row.statusLabel, label);
    assert.equal(row.enabled, false);
    assert.equal(modelRouteActions(row.publicModelId, row.routes[0]!, false).playground, null, 'unqualified revisions never advertise a Playground');
  }
});


test('a model from a provider offers Set price only without a price of its own or an override', () => {
  assert.deepEqual(providerModelPrice({ input: '0.6', output: '2.5' }, undefined), { text: 'USD 0.6 input / 2.5 output per million tokens', settable: false });
  assert.deepEqual(providerModelPrice({ free: true }, undefined), { text: 'Free', settable: false });
  const override = { provider: 'fixture-provider', model: 'fixture-upstream', price: { input: '1', output: '3' }, free: false } as const;
  const charged = providerModelPrice(undefined, override);
  assert.equal(charged.settable, false);
  assert.match(charged.text, /, from a price override for its provider model ID$/);
  assert.deepEqual(providerModelPrice(undefined, { ...override, price: null }).settable, true, 'an override row without a price prices nothing');
  assert.match(providerModelPrice(undefined, undefined).text, /^None of its own\. Unless a price override covers/);
});

test('read-only inventory excludes member-only names from public models', () => {
  const direct = group(source('fixture-direct'));
  const member = group(source('fixture-member'), { addressable: false });
  const result = buildModelsInventory(input({ view: null, groups: [direct, member] }));
  assert.deepEqual(result.models.map((row) => row.publicModelId), [direct.publicModelId]);
});

test('staged toggles affect enabled filters without claiming the new configuration is already available', () => {
  const base = { ...source('fixture-source'), enabled: false, listed: false };
  const mapped = address(base, 'fixture-public');
  const drafts = stageModelToggle(new Map(), { kind: 'group', id: base.groupId, enabled: false, listed: false, listedOnEnable: true }, 'enabled', true);
  assert(drafts.has(modelToggleKey('group', base.groupId)));
  const result = buildModelsInventory(input({ view: view([base], [mapped]), groups: [group(base, { available: false, gatewayStatus: 'disabled' })], drafts }));
  const row = result.models[0]!;
  assert.equal(row.enabled, true);
  assert.equal(row.pending, true);
  assert.equal(row.status, 'unknown');
  assert.equal(row.statusLabel, 'Pending changes');
  assert.equal(row.listed, 'listed');
  assert.deepEqual(filterModelInventory(result.models, { status: 'enabled' }), [row]);
  assert.deepEqual(filterModelInventory(result.models, { status: 'available' }), []);
});

test('a staged member change marks affected router APIs pending without disabling the whole group', () => {
  const member = source('fixture-member');
  const inventory = modelGroup('fixture-pool', [dialect(CHAT, true), dialect(MESSAGES, true)]);
  const saved: client.CompiledModelGroupView = { modelGroupId: 'saved-pool', origin: 'operator', enabled: true, listed: true, addresses: [] };
  const gateway: client.CompiledAddressesView = {
    ...view([member], inventory.clientDialects.map((route) => ({ address: inventory.publicModelId, clientDialectId: route.clientDialectId, groupId: inventory.modelGroupId, modelGroupId: saved.modelGroupId, sourceGroupId: null, reviewedHolder: null, origin: 'added' }))),
    modelGroups: [saved], modelGroupBodies: {
      [saved.modelGroupId]: { strategy: { operator: 'fixture-strategy' }, members: [{ sourceGroupIds: { [CHAT]: member.groupId } }], enabled: true, listed: true, maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: [] },
    },
  };
  const drafts = stageModelToggle(new Map(), { kind: 'group', id: member.groupId, enabled: true, listed: true, listedOnEnable: true }, 'enabled', false);
  const result = buildModelsInventory(input({ view: gateway, modelGroupInventory: [inventory], drafts })).models[0]!;
  assert.equal(result.statusLabel, 'Pending changes');
  assert.equal(result.enabled, true);
  assert.equal(result.routes.find((route) => route.clientDialectId === CHAT)?.pending, true);
  assert.equal(result.routes.find((route) => route.clientDialectId === MESSAGES)?.pending, false);
});




test('keeps models whose providers are turned off in a workspace apart from those restricted to other workspaces', () => {
  const statuses: Readonly<Record<string, ModelAvailabilityStatus>> = {
    'fixture-on-model': 'available', 'fixture-elsewhere-model': 'restricted', 'fixture-unlisted-model': 'not_listed', 'fixture-off-model': 'provider_off', 'fixture-keyless-model': 'needs_provider_key',
  };
  const groups = Object.keys(statuses).map((id) => group(source(id.slice(0, -'-model'.length))));
  const rows = buildModelsInventory(input({ view: null, groups })).models;
  const reader = { place: 'Fixture place', statusOf: (id: string) => statuses[id], restricted: (id: string) => id === 'fixture-elsewhere-model' };
  assert.deepEqual(availabilityFilters('Fixture place'), [
    ['all', 'Any availability'], ['available', 'Available in Fixture place'], ['restricted', 'Restricted in Fixture place'], ['provider-off', 'Provider turned off'], ['needs-key', 'Needs a provider key'],
  ]);
  const matching = (filter: AvailabilityFilter) => rows.filter((row) => availabilityMatches(row, reader, filter)).map((row) => row.publicModelId);
  assert.deepEqual(matching('provider-off'), ['fixture-off-model']);
  assert.deepEqual(matching('restricted'), ['fixture-elsewhere-model', 'fixture-unlisted-model']);
  assert.deepEqual(matching('available'), ['fixture-on-model']);
  assert.deepEqual(matching('needs-key'), ['fixture-keyless-model']);
  assert.equal(matching('all').length, rows.length);
  // With every workspace selected no one workspace's providers are read.
  assert.deepEqual(availabilityFilters(null).map(([id]) => id), ['all', 'everywhere', 'some', 'needs-key']);
});

test('offers a reader who changes nothing the models alone, and on each route only the Playground', () => {
  assert.deepEqual(modelsTabs({ readOnly: true, routing: true }), ['Models']);
  assert.deepEqual(modelsTabs({ readOnly: false, routing: true }), ['Models', 'Routing']);
  assert.deepEqual(modelsTabs({ readOnly: false, routing: false }), ['Models']);
  const first = source('fixture-a');
  const inventory = modelGroup('team/pool', [dialect(CHAT, true)]);
  const saved: client.CompiledModelGroupView = { modelGroupId: 'saved-pool', origin: 'operator', enabled: true, listed: true, addresses: [] };
  const pool: client.CompiledAddressRow = { address: inventory.publicModelId, clientDialectId: CHAT, groupId: inventory.modelGroupId, sourceGroupId: null, modelGroupId: saved.modelGroupId, reviewedHolder: null, origin: 'added' };
  const gateway = { ...view([first], [address(first, 'team/alias'), pool]), modelGroups: [saved] };
  const rows = buildModelsInventory(input({ view: gateway, groups: [group(first)], modelGroupInventory: [inventory] })).models;
  assert.deepEqual(rows.map((row) => row.publicModelId), ['team/alias', 'team/pool']);
  const actions = (readOnly: boolean) => rows.map((row) => modelRouteActions(row.publicModelId, row.routes[0]!, readOnly));
  const playground = rows.map((row) => playgroundModelHref(row.publicModelId, CHAT));
  assert.ok(playground.every((href) => href !== null));
  assert.deepEqual(actions(false), [
    { playground: playground[0], routing: true, rename: true, editGroup: false },
    { playground: playground[1], routing: true, rename: false, editGroup: true },
  ]);
  assert.deepEqual(actions(true), playground.map((href) => ({ playground: href, routing: false, rename: false, editGroup: false })));
});


test('carries a public release only when every API agrees and no local alias is involved', () => {
  const first = source('fixture-group');
  const other = { ...source('fixture-other', MESSAGES), publicModelId: first.publicModelId };
  const compiled = group(first, { releaseSlug: 'fixture-release' });
  const row = (second: client.CompiledGroupView) => buildModelsInventory(input({
    view: null, groups: client.parseCompiledGroups({ data: [compiled, second] }),
  })).models[0]!;
  assert.equal(row(group(other, { releaseSlug: 'fixture-release' })).releaseSlug, 'fixture-release');
  assert.equal(row(group(other, { releaseSlug: 'fixture-another' })).releaseSlug, undefined);
  assert.equal(row(group(other)).releaseSlug, undefined);
  const alias = address(first, 'fixture-local-alias');
  assert.equal(buildModelsInventory(input({
    view: view([first], [alias]), groups: [compiled],
  })).models[0]!.releaseSlug, undefined);
});

test('parses a Group\'s catalogue day only as a real YYYY-MM-DD day', () => {
  const dated = group(source('fixture-source'), { addedAt: '2032-02-29' });
  assert.deepEqual(client.parseCompiledGroups({ data: [dated] }), [dated]);
  assert.equal('addedAt' in client.parseCompiledGroups({ data: [group(source('fixture-source'))] })[0]!, false);
  for (const addedAt of ['2031-02-29', '2031-13-01', '2031-1-5', '20310105', '2031-01-05T00:00:00Z', '', 20310105, null]) {
    assert.throws(() => client.parseCompiledGroups({ data: [{ ...dated, addedAt }] }), client.ClientError, String(addedAt));
  }
});




test('parses router gateway admission and unbound members without guessing readiness', () => {
  const evidence = modelGroup('fixture-pool', [{ ...dialect(CHAT, true), gatewayStatus: 'unsupported_by_gateway', unboundCandidateGroupIds: ['fixture-unbound'] }]);
  assert.deepEqual(client.parseCompiledModelGroupInventory({ model_groups: [evidence] }), [evidence]);
  const malformed = (patch: object) => ({ model_groups: [{ ...evidence, clientDialects: [{ ...evidence.clientDialects[0], ...patch }] }] });
  assert.throws(() => client.parseCompiledModelGroupInventory(malformed({ gatewayStatus: 'guessed' })), client.ClientError);
  assert.throws(() => client.parseCompiledModelGroupInventory(malformed({ unboundCandidateGroupIds: [7] })), client.ClientError);
});

test('a model the availability reply leaves out is restricted where its workspace access names other workspaces only', () => {
  const elsewhere = { workspaces: [{ id: 'ws_beta' }] };
  assert.equal(modelStatusIn('ws_atlas', 'available', elsewhere), 'available', 'the reply wins');
  assert.equal(modelStatusIn('ws_atlas', undefined, elsewhere), 'restricted', 'hidden from the reply, restricted to another workspace');
  assert.equal(modelStatusIn('ws_beta', undefined, elsewhere), undefined, 'hidden, but this workspace may call it');
  assert.equal(modelStatusIn('ws_atlas', undefined, undefined), undefined, 'hidden and unrestricted: unknown');
  assert.equal(modelStatusIn(null, undefined, elsewhere), undefined, 'every workspace: no one workspace applies');
});

test('a custom model the catalogue now serves instead is named on its model row', () => {
  const served = source('fixture-shadowing');
  const custom: client.CustomModelRow = { publicModelId: served.publicModelId, upstreamModelId: 'fixture-upstream', protocol: CHAT, origin: 'https://example.invalid',
    status: 'disabled', reason: `publicModelId ${served.publicModelId} is served by a reviewed model or alias`, shadowed: true, listed: true };
  const row = buildModelsInventory(input({ groups: [group(served)], view: view([served], []), customModels: [custom] })).models
    .find((model) => model.publicModelId === served.publicModelId)!;
  assert.equal(row.status, 'needs-attention');
  assert.equal(row.statusLabel, 'Replaced by the catalogue');
  assert.match(row.statusDetail, /requests reach the catalogue model, and this custom model is off/u);
});
