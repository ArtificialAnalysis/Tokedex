/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'vitest';
import type * as client from '../../src/client.js';
import {
  dormantProviderOrders, liveProviderOrderDrafts, modelProviderRouting, modelProviders, moveProvider, providerOrderChanged, providerOrderEdit, providerOrderReset, providerRoutingText,
  saveProviderOrders, shownProviderOrder, unsavedProviderOrders, type DormantProviderOrder, type ModelProviderEntry, type ModelProviderRouting, type ProviderOrderDraft,
} from './model-providers.js';
import { ProviderOrderControls } from './provider-order-controls.js';
import { buildModelsInventory, type ModelInventoryRow } from './models-inventory.js';

const CHAT = 'openai.chat-completions';
const MESSAGES = 'anthropic.messages';
const MODEL = 'fixture/served-model';

const deployment = (providerId: string, groupIds: readonly string[], extra: Partial<client.CompiledDeploymentView> = {}): client.CompiledDeploymentView => ({
  deploymentId: `fixture-${providerId}-deployment`, providerId, upstreamModelId: `${providerId}/served-model`, ready: true, groupIds, ...extra,
});

/** One model on two APIs, each a reviewed Group on the same three providers. */
function served(strategy = 'routing.ordered.v1', order: readonly string[] = ['alpha', 'beta', 'gamma'], setBy?: 'operator', defaultProviderOrder?: readonly string[]): { row: ModelInventoryRow; deployments: client.CompiledDeploymentView[] } {
  const groupIds = [`fixture-served-chat`, `fixture-served-messages`];
  const deployments = [
    deployment('alpha', groupIds, { providerName: 'Alpha Fixture', price: { input: '0.5', output: '2', cachedInput: '0.05' } }),
    deployment('beta', groupIds, { providerName: 'Beta Fixture', price: { input: '0.4', output: '1.6' } }),
    deployment('gamma', groupIds, { providerName: 'Gamma Fixture' }),
  ];
  const groups: client.CompiledGroupView[] = groupIds.map((groupId, index) => ({
    groupId, publicModelId: MODEL, clientDialectId: index === 0 ? CHAT : MESSAGES, enabled: true, listed: true, addressable: true, available: true,
    providerIds: ['alpha', 'beta', 'gamma'], readyProviderIds: ['beta', 'gamma'], routingStrategyId: strategy, ...(setBy === undefined ? {} : { routingSetBy: setBy }),
    ...(defaultProviderOrder === undefined ? {} : { defaultProviderOrder }),
    deploymentIds: order.map((provider) => `fixture-${provider}-deployment`),
  }));
  const [row] = buildModelsInventory({ groups, modelGroupInventory: [], view: null, customModels: null }).models;
  return { row: row!, deployments };
}



test('a provider-hosted model has one row with independent provider order for each client API', () => {
  const shared = { publicModelId: MODEL, listed: false, available: true, readyProviderIds: ['alpha', 'beta'] };
  const [row] = buildModelsInventory({ groups: [], modelGroupInventory: [], view: null, customModels: [], customRoutes: [
    { ...shared, groupId: 'custom-chat', clientDialectId: CHAT, providerOrder: ['beta', 'alpha'], defaultProviderOrder: ['alpha', 'beta'], routingSetBy: 'operator' },
    { ...shared, groupId: 'custom-messages', clientDialectId: MESSAGES, providerOrder: ['alpha'], defaultProviderOrder: ['alpha'] },
  ] }).models;
  assert.equal(row!.typeLabel, 'From a provider');
  assert.equal(row!.listed, 'unlisted');
  assert.equal(row!.routes.length, 2);
  const context = { deployments: [] };
  const routing = modelProviderRouting(row!, context);
  assert.deepEqual(routing.orders.map((order) => [order.sourceGroupId, order.providers.map(({ id }) => id)]), [['custom-chat', ['beta', 'alpha']]]);
  const note = providerRoutingText(modelProviders(row!, context), routing, null).note;
  assert.match(note!, /stays with the provider and credential/u);
  assert.equal(providerOrderEdit(routing.orders[0]!, ['alpha', 'beta']).url, '/control/compiled/source-edits/custom-chat');
});


/** One model whose chat and messages Groups each list their own members, every provider connected. */
function split(chat: readonly string[], messages: readonly string[]): { row: ModelInventoryRow; deployments: client.CompiledDeploymentView[]; providers: readonly ModelProviderEntry[] } {
  const members = { 'fixture-split-chat': chat, 'fixture-split-messages': messages };
  const providerIds = [...new Set([...chat, ...messages])];
  const deployments = providerIds.map((provider) => deployment(provider, Object.entries(members).flatMap(([groupId, ids]) => ids.includes(provider) ? [groupId] : []),
    { providerName: `${provider[0]!.toUpperCase()}${provider.slice(1)} Fixture` }));
  const groups: client.CompiledGroupView[] = Object.entries(members).map(([groupId, ids]) => ({
    groupId, publicModelId: 'fixture/split-model', clientDialectId: groupId.endsWith('chat') ? CHAT : MESSAGES, enabled: true, listed: true, addressable: true, available: true,
    providerIds: [...ids], readyProviderIds: [...ids], routingStrategyId: ids.length === 1 ? 'routing.single.v1' : 'routing.ordered.v1',
    deploymentIds: ids.map((provider) => `fixture-${provider}-deployment`),
  }));
  const [row] = buildModelsInventory({ groups, modelGroupInventory: [], view: null, customModels: null }).models;
  return { row: row!, deployments, providers: modelProviders(row!, { deployments }) };
}

const edits = (specs: readonly client.RequestSpec[]) => specs.map((spec) => [spec.url, JSON.parse(spec.body ?? '{}') as unknown]);

test('orders only the providers that share a Group of more than one member, and offers no order when every Group has one', () => {
  // One API on two providers, another on a third alone: only the first two take each other's requests.
  const mixed = split(['delta', 'epsilon'], ['zeta']);
  const mixedRouting = modelProviderRouting(mixed.row, { deployments: mixed.deployments });
  assert.equal(mixedRouting.strategy, 'ordered');
  assert.deepEqual(mixedRouting.orders.map((group) => [group.sourceGroupId, group.providers.map((provider) => provider.id)]), [['fixture-split-chat', ['delta', 'epsilon']]]);
  assert.equal(providerRoutingText(mixed.providers, mixedRouting, null).text, 'A request goes to the first provider in the order below. The next provider takes it when one fails.');
  assert.match(renderToStaticMarkup(<ProviderOrderControls routing={mixedRouting} onChange={() => {}} />), /Change provider routing/u);
  // The gateway refuses an order for a Group of one, so the editor only ever sends one to the Group that has two.
  assert.deepEqual(edits([providerOrderEdit(mixedRouting.orders[0]!, ['epsilon', 'delta'])]), [
    ['/control/compiled/source-edits/fixture-split-chat', { routing: { providerOrder: ['epsilon', 'delta'] } }],
  ]);
  // Each API on its own provider: no provider takes another's request, so there is no order to read or set.
  const alone = split(['delta'], ['zeta']);
  const aloneRouting = modelProviderRouting(alone.row, { deployments: alone.deployments });
  assert.deepEqual(aloneRouting, { strategy: 'single', orders: [] });
  assert.equal(providerRoutingText(alone.providers, aloneRouting, null).text, 'Each API format of this model goes to a single provider, so no other provider takes a request when it fails.');
  assert.doesNotMatch(renderToStaticMarkup(<ProviderOrderControls routing={aloneRouting} onChange={() => {}} />), /Change provider routing/u);
  assert.deepEqual(dormantProviderOrders(alone.row, aloneRouting, {}), []);
});



test('the details offer to reset a saved provider order where no order can be offered', () => {
  const section = (routing: ModelProviderRouting, dormant: readonly DormantProviderOrder[], onReset?: (order: DormantProviderOrder) => Promise<void>) => renderToStaticMarkup(
    <ProviderOrderControls routing={routing} dormant={dormant} onChange={() => {}} onReset={onReset} />);
  const reset = async () => {};
  // Each API on its own provider, with an order kept from when the messages Group had a second member.
  const alone = split(['delta'], ['zeta']);
  const aloneRouting = modelProviderRouting(alone.row, { deployments: alone.deployments });
  const sourceEdits: Readonly<Record<string, client.CompiledSourceEdit>> = { 'fixture-split-messages': { routing: { providerOrder: ['zeta', 'eta'] } } };
  const dormant = dormantProviderOrders(alone.row, aloneRouting, sourceEdits);
  assert.deepEqual(dormant, [{ sourceGroupId: 'fixture-split-messages', clientDialectId: MESSAGES }]);
  assert.deepEqual(dormantProviderOrders(alone.row, aloneRouting, {}), []);
  assert.deepEqual(dormantProviderOrders(alone.row, aloneRouting, { 'fixture-split-messages': { listed: false } }), [], 'only a saved order counts');
  const stale = section(aloneRouting, dormant, reset);
  assert.match(stale, /<button[^>]*aria-label="Reset Messages to default"[^>]*>Reset to default<\/button>/u);
  assert.doesNotMatch(stale, /Change provider routing|Reset Chat Completions/u);
  assert.deepEqual(edits(dormant.map(providerOrderReset)), [['/control/compiled/source-edits/fixture-split-messages', { routing: null }]]);
  // Two providers in a Group but only one connected: the order is still offered, keys or not, since a key added later follows it.
  const { row, deployments } = served('routing.ordered.v1', ['alpha', 'beta', 'gamma'], 'operator');
  const oneConnected = modelProviderRouting(row, { deployments, statusOf: (id) => (id === 'beta' ? 'connected' : 'not_configured') });
  assert.match(section(oneConnected, [], reset), /Change provider routing/u);
  // Without a saved order, or for a reader who changes nothing, there is nothing to reset.
  assert.doesNotMatch(section(aloneRouting, [], reset), /Reset/u);
  assert.doesNotMatch(section(aloneRouting, dormant), /Reset/u);
  // An order the editor lists is reset there, with its own Reset to default.
  const mixed = split(['delta', 'epsilon'], ['zeta']);
  const mixedRouting = modelProviderRouting(mixed.row, { deployments: mixed.deployments });
  const listed = dormantProviderOrders(mixed.row, mixedRouting, { 'fixture-split-chat': { routing: { providerOrder: ['epsilon', 'delta'] } } });
  assert.deepEqual(listed, []);
  const offered = section(mixedRouting, listed, reset);
  assert.match(offered, /Change provider routing/u);
  assert.doesNotMatch(offered, /Reset/u);
});

test('saves a provider order under the Group a repointed address serves, not the Group that held the address', () => {
  // The held address keeps the holder's compiled id but serves the source Group's two providers.
  const holder = 'fixture-holder-chat';
  const source = 'fixture-source-chat';
  const address = 'fixture/held-model';
  const groups: client.CompiledGroupView[] = [{
    groupId: holder, publicModelId: address, clientDialectId: CHAT, enabled: true, listed: true, addressable: true, available: true,
    providerIds: ['alpha', 'beta'], readyProviderIds: ['alpha', 'beta'], routingStrategyId: 'routing.ordered.v1',
    deploymentIds: ['fixture-alpha-deployment', 'fixture-beta-deployment'],
  }];
  const view: client.CompiledAddressesView = {
    sources: [
      { groupId: holder, publicModelId: address, clientDialectId: CHAT, enabled: true, listed: true },
      { groupId: source, publicModelId: 'fixture/source-model', clientDialectId: CHAT, enabled: true, listed: true },
    ],
    sourceEdits: {}, entries: {}, problems: [], modelGroups: [], modelGroupBodies: {}, serving: { memberOnly: [], unaddressed: [] },
    addresses: [{ clientDialectId: CHAT, address, groupId: holder, reviewedHolder: holder, sourceGroupId: source, origin: 'repointed' }],
  };
  const row = buildModelsInventory({ groups, modelGroupInventory: [], view, customModels: null }).models.find((model) => model.publicModelId === address)!;
  const deployments = ['alpha', 'beta'].map((provider) => deployment(provider, [holder]));
  const [order] = modelProviderRouting(row, { deployments }).orders;
  assert.equal(order?.sourceGroupId, source);
  assert.deepEqual(edits([providerOrderEdit(order!, ['beta', 'alpha'])]), [
    [`/control/compiled/source-edits/${source}`, { routing: { providerOrder: ['beta', 'alpha'] } }],
  ]);
  // Once the served Group is down to one provider, the order kept for it is the served Group's, never the holder's.
  const none: ModelProviderRouting = { strategy: 'single', orders: [] };
  const kept = dormantProviderOrders(row, none, { [source]: { routing: { providerOrder: ['beta', 'alpha'] } } });
  assert.deepEqual(edits(kept.map(providerOrderReset)).map(([url]) => url), [`/control/compiled/source-edits/${source}`]);
  assert.deepEqual(dormantProviderOrders(row, none, { [holder]: { routing: { providerOrder: ['beta', 'alpha'] } } }), [], 'an order saved on the holder does not order this address');
  // While it has two, the editor lists that order, so it is not offered on its own.
  assert.deepEqual(dormantProviderOrders(row, modelProviderRouting(row, { deployments }), { [source]: { routing: { providerOrder: ['beta', 'alpha'] } } }), []);
});


test('an order equal to the default saves as no order, and only changed Groups are sent', () => {
  const [catalogue] = modelProviderRouting(served().row, { deployments: served().deployments }).orders;
  // The catalogue's order: untouched, or moved back to the default, sends nothing; a new order is sent as the operator's.
  assert.equal(providerOrderChanged(catalogue!, ['alpha', 'beta', 'gamma']), false);
  assert.equal(providerOrderChanged(catalogue!, null), false);
  assert.equal(providerOrderChanged(catalogue!, ['beta', 'alpha', 'gamma']), true);
  assert.deepEqual(edits([providerOrderEdit(catalogue!, ['beta', 'alpha', 'gamma'])]), [
    ['/control/compiled/source-edits/fixture-served-messages', { routing: { providerOrder: ['beta', 'alpha', 'gamma'] } }],
  ]);
  // An operator's order: reset, or moved back to the default, saves as no order; moving it elsewhere sends the new order.
  const operator = served('routing.ordered.v1', ['beta', 'gamma', 'alpha'], 'operator', ['alpha', 'beta', 'gamma']);
  const [set] = modelProviderRouting(operator.row, { deployments: operator.deployments }).orders;
  assert.equal(providerOrderChanged(set!, ['beta', 'gamma', 'alpha']), false, 'the order it already has');
  assert.equal(providerOrderChanged(set!, ['alpha', 'beta', 'gamma']), true);
  assert.deepEqual(edits([providerOrderEdit(set!, ['alpha', 'beta', 'gamma']), providerOrderEdit(set!, null), providerOrderEdit(set!, ['gamma', 'beta', 'alpha'])]), [
    ['/control/compiled/source-edits/fixture-served-messages', { routing: null }],
    ['/control/compiled/source-edits/fixture-served-messages', { routing: null }],
    ['/control/compiled/source-edits/fixture-served-messages', { routing: { providerOrder: ['gamma', 'beta', 'alpha'] } }],
  ]);
  // Where the gateway does not say the default, only Reset to default saves as no order.
  const unsaid = served('routing.ordered.v1', ['beta', 'gamma', 'alpha'], 'operator');
  const [hidden] = modelProviderRouting(unsaid.row, { deployments: unsaid.deployments }).orders;
  assert.deepEqual(edits([providerOrderEdit(hidden!, ['alpha', 'beta', 'gamma']), providerOrderEdit(hidden!, null)]).map(([, body]) => body), [
    { routing: { providerOrder: ['alpha', 'beta', 'gamma'] } }, { routing: null },
  ]);
});

test('moves a dragged provider up, down and to either end, and keeps the order for the same or no position', () => {
  const order = ['alpha', 'beta', 'gamma', 'delta'];
  assert.deepEqual(moveProvider(order, 2, 1), ['alpha', 'gamma', 'beta', 'delta'], 'up one');
  assert.deepEqual(moveProvider(order, 1, 2), ['alpha', 'gamma', 'beta', 'delta'], 'down one');
  assert.deepEqual(moveProvider(order, 3, 0), ['delta', 'alpha', 'beta', 'gamma'], 'the last to the top');
  assert.deepEqual(moveProvider(order, 0, 3), ['beta', 'gamma', 'delta', 'alpha'], 'the first to the bottom');
  assert.equal(moveProvider(order, 2, 2), order, 'dropped where it was');
  assert.equal(moveProvider(order, 0, -1), order, 'above the top');
  assert.equal(moveProvider(order, 3, 4), order, 'below the bottom');
  assert.deepEqual(order, ['alpha', 'beta', 'gamma', 'delta'], 'the order moved from is left as it was');
});

test('a dragged order is unsaved while it differs from the saved order it was dragged from, and lapses once that order changes', () => {
  const [catalogue] = modelProviderRouting(served().row, { deployments: served().deployments }).orders;
  const group = catalogue!;
  const draft = (order: readonly string[], base: readonly string[] = ['alpha', 'beta', 'gamma'], saved = false): Readonly<Record<string, ProviderOrderDraft>> =>
    ({ [group.sourceGroupId]: { base, order, saved } });
  assert.deepEqual(unsavedProviderOrders([group], {}), [], 'nothing dragged');
  // Dragged into a new order: shown, and Save sends it.
  const moved = draft(['beta', 'alpha', 'gamma']);
  assert.deepEqual(shownProviderOrder(group, moved[group.sourceGroupId]), ['beta', 'alpha', 'gamma']);
  assert.deepEqual(unsavedProviderOrders([group], moved), [{ group, order: ['beta', 'alpha', 'gamma'] }]);
  // Dragged back to where it was saved: nothing to save.
  assert.deepEqual(unsavedProviderOrders([group], draft(['alpha', 'beta', 'gamma'])), []);
  // Saved, and waiting for the page to read it: shown, with nothing left to save.
  const saved = draft(['beta', 'alpha', 'gamma'], undefined, true);
  assert.deepEqual(shownProviderOrder(group, saved[group.sourceGroupId]), ['beta', 'alpha', 'gamma']);
  assert.deepEqual(unsavedProviderOrders([group], saved), []);
  assert.equal(liveProviderOrderDrafts([group], saved), saved, 'still dragged from the saved order');
  // Dragged from an order that is no longer saved: the saved order shows, and the draft lapses.
  const stale = draft(['gamma', 'alpha', 'beta'], ['beta', 'alpha', 'gamma']);
  assert.deepEqual(shownProviderOrder(group, stale[group.sourceGroupId]), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(unsavedProviderOrders([group], stale), []);
  assert.deepEqual(liveProviderOrderDrafts([group], stale), {});
});


test('saves one edit per dragged API format in turn, and reads what was saved when a save fails part way', async () => {
  const { row, deployments } = served();
  const { orders } = modelProviderRouting(row, { deployments });
  const chat = orders.find((group) => group.clientDialectId === CHAT);
  const messages = orders.find((group) => group.clientDialectId === MESSAGES);
  const changes = [{ group: chat!, order: ['beta', 'alpha', 'gamma'] }, { group: messages!, order: ['alpha', 'beta', 'gamma'] }];
  const sent: client.RequestSpec[] = [];
  let partial = 0;
  await saveProviderOrders({ changes }, async (spec) => { sent.push(spec); }, () => partial++);
  assert.deepEqual(edits(sent), [
    ['/control/compiled/source-edits/fixture-served-chat', { routing: { providerOrder: ['beta', 'alpha', 'gamma'] } }],
    ['/control/compiled/source-edits/fixture-served-messages', { routing: null }],
  ]);
  assert.equal(partial, 0);
  // The second edit fails: the first was saved, so the page reads it, and the failure is passed on.
  await assert.rejects(saveProviderOrders({ changes }, async (spec) => { if (spec.url.endsWith('messages')) throw new Error('refused'); }, () => partial++), /refused/u);
  assert.equal(partial, 1);
  // The first fails: nothing was saved, and nothing is read again.
  await assert.rejects(saveProviderOrders({ changes }, async () => { throw new Error('refused'); }, () => partial++), /refused/u);
  assert.equal(partial, 1);
});

test('the editor saves a dragged order and the reset of an order it does not list in one Save, the reset last, and reads what was saved when the reset fails', async () => {
  // Chat Completions on two providers, dragged in the editor; Messages down to one, keeping the order saved when it had two.
  const { row, deployments } = split(['delta', 'epsilon'], ['zeta']);
  const routing = modelProviderRouting(row, { deployments });
  const [chat] = routing.orders;
  const resets = dormantProviderOrders(row, routing, { 'fixture-split-messages': { routing: { providerOrder: ['zeta', 'eta'] } } });
  assert.deepEqual(resets, [{ sourceGroupId: 'fixture-split-messages', clientDialectId: MESSAGES }]);
  const changes = [{ group: chat!, order: moveProvider(['delta', 'epsilon'], 1, 0) }];
  const sent: client.RequestSpec[] = [];
  let partial = 0;
  await saveProviderOrders({ changes, resets }, async (spec) => { sent.push(spec); }, () => partial++);
  assert.deepEqual(edits(sent), [
    ['/control/compiled/source-edits/fixture-split-chat', { routing: { providerOrder: ['epsilon', 'delta'] } }],
    ['/control/compiled/source-edits/fixture-split-messages', { routing: null }],
  ]);
  assert.equal(partial, 0);
  // The reset fails after the dragged order was saved: the page reads the order, and the failure is passed on.
  await assert.rejects(saveProviderOrders({ changes, resets }, async (spec) => { if (spec.url.endsWith('messages')) throw new Error('refused'); }, () => partial++), /refused/u);
  assert.equal(partial, 1);
});
