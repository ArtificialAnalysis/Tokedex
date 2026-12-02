/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'vitest';
import type * as client from '../../src/client.js';
import { modelProviderRouting, modelProviders, providerRoutingText } from './model-providers.js';
import { ProviderOrderControls } from './provider-order-controls.js';
import { HeaderNames, ProviderOrderBoard, ProviderOrderFieldset, ProviderOrderView, ProviderOrders, providerMoveAnnouncement,
} from './provider-order-view.js';
import type { ProviderOrderDraft } from './model-providers.js';
import { buildModelsInventory } from './models-inventory.js';

const CHAT = 'openai.chat-completions';
const MESSAGES = 'anthropic.messages';

/** One model on two APIs: Chat Completions in an operator's order, Messages in the catalogue's, each priced by its own members. */
function fixture() {
  const deployments: client.CompiledDeploymentView[] = ['chat', 'messages'].flatMap((api, index) => [['alpha', 'Alpha Fixture'], ['beta', 'Beta Fixture']].map(([provider, providerName]) => ({
    deploymentId: `fixture-${provider!}-${api}`, providerId: provider!, providerName: providerName!, upstreamModelId: `${provider!}/ordered-model`, ready: true,
    groupIds: [`fixture-ordered-${api}`],
    ...(provider === 'beta' && index === 1 ? {} : { price: { input: provider === 'alpha' ? '1' : '2', output: provider === 'alpha' ? '4' : '8' } }),
  })));
  const groups: client.CompiledGroupView[] = [
    { groupId: 'fixture-ordered-chat', publicModelId: 'fixture/ordered-model', clientDialectId: CHAT, enabled: true, listed: true, addressable: true, available: true,
      providerIds: ['alpha', 'beta'], readyProviderIds: ['alpha'], routingStrategyId: 'routing.ordered.v1', routingSetBy: 'operator', defaultProviderOrder: ['alpha', 'beta'],
      deploymentIds: ['fixture-beta-chat', 'fixture-alpha-chat'] },
    { groupId: 'fixture-ordered-messages', publicModelId: 'fixture/ordered-model', clientDialectId: MESSAGES, enabled: true, listed: true, addressable: true, available: true,
      providerIds: ['alpha', 'beta'], readyProviderIds: ['alpha'], routingStrategyId: 'routing.ordered.v1',
      deploymentIds: ['fixture-alpha-messages', 'fixture-beta-messages'] },
  ];
  const [row] = buildModelsInventory({ groups, modelGroupInventory: [], view: null, customModels: null }).models;
  return { row: row!, routing: modelProviderRouting(row!, { deployments }), providers: modelProviders(row!, { deployments }) };
}

/** The API's own part of rendered markup: from its heading to the next API's. */
function part(markup: string, api: string): string {
  const start = markup.indexOf(`aria-label="${api} provider order"`);
  assert.notEqual(start, -1, `${api} is shown`);
  const next = markup.indexOf('provider order"', start + api.length + 30);
  return markup.slice(start, next === -1 ? undefined : next);
}

test('shows each API\'s providers in order with their prices and who set the order', () => {
  const { routing, providers } = fixture();
  const { note } = providerRoutingText(providers, routing, null);
  const markup = renderToStaticMarkup(<>
    <p><HeaderNames text={note ?? ''} /></p>
    {routing.orders.map((group) => <ProviderOrderView key={group.sourceGroupId} group={group} place={null} />)}
    <ProviderOrderControls routing={routing} onChange={() => {}} />
  </>);
  const chat = part(markup, 'Chat Completions');
  assert.match(chat, /Custom · set by an operator/u);
  assert.match(chat, /Beta Fixture[\s\S]*Catalogue list price: \$2\.00 in · \$8\.00 out per 1M tokens[\s\S]*Not configured[\s\S]*Alpha Fixture[\s\S]*Catalogue list price: \$1\.00 in · \$4\.00 out per 1M tokens[\s\S]*Connected/u);
  const messages = part(markup, 'Messages');
  assert.match(messages, /Default: cheapest, then first-party, then A–Z/u);
  assert.match(messages, /Alpha Fixture[\s\S]*Beta Fixture[\s\S]*No catalogue list price/u);
  assert.match(markup, /A follow-up turn retries the same provider before moving to the next\./u);
  assert.match(markup, /<span class="mono">x-tokedex-provider-order<\/span> header puts its providers first and wins over this order\./u);
  assert.doesNotMatch(markup, /stay with the provider that answered/u);
  assert.match(markup, /<button[^>]*>Change provider routing<\/button>/u);
});


/** The drag handles a piece of markup offers, by accessible name. */
const handles = (markup: string): string[] => [...markup.matchAll(/<button[^>]*aria-label="(Drag [^"]*)"/gu)].map((match) => match[1]!);



test('while the page is busy the drag handles show but move nothing', () => {
  const { routing } = fixture();
  const markup = renderToStaticMarkup(<ProviderOrders routing={routing} place={null} locked onSave={async () => {}} />);
  assert.equal(handles(markup).length, 4);
  assert.equal(markup.match(/<button[^>]*aria-label="Drag [^"]*"[^>]*disabled=""/gu)?.length, 4);
  assert.doesNotMatch(markup, /draggable/u);
});

test('the details offer Save and Cancel in place of the editor only while a dragged order is unsaved', () => {
  const { routing } = fixture();
  const [messages] = routing.orders;
  const board = (drafts: Readonly<Record<string, ProviderOrderDraft>>, extra: { saving?: boolean; error?: string } = {}) => renderToStaticMarkup(<ProviderOrderBoard routing={routing} place={null} drafts={drafts}
    locked={false} saving={extra.saving ?? false} error={extra.error ?? ''} onDraft={() => {}} onSave={() => {}} onCancel={() => {}} onChange={() => {}} />);
  const draft = (order: readonly string[], saved = false) => ({ [messages!.sourceGroupId]: { base: ['alpha', 'beta'], order, saved } });
  const unsaved = /aria-label="Unsaved provider order"/u;
  // Nothing dragged: the editor, and no Save.
  assert.doesNotMatch(board({}), unsaved);
  // Dragged into a new order: the list shows it, labelled as it would save, with Save and Cancel instead of the editor.
  const dragged = board(draft(['beta', 'alpha']));
  assert.match(dragged, /role="group" aria-label="Unsaved provider order"[\s\S]*<button[^>]*>Save<\/button>[\s\S]*<button[^>]*>Cancel<\/button>/u);
  assert.doesNotMatch(dragged, /Change provider routing/u);
  assert.match(part(dragged, 'Messages'), /Custom · set by an operator[\s\S]*Beta Fixture[\s\S]*Alpha Fixture/u);
  assert.match(part(dragged, 'Chat Completions'), /Custom · set by an operator/u, 'the other API keeps its saved order');
  // Dragged back where it was saved: nothing to save, and the editor is back.
  const back = board(draft(['alpha', 'beta']));
  assert.doesNotMatch(back, unsaved);
  assert.match(back, /Change provider routing/u);
  assert.match(part(back, 'Messages'), /Default: cheapest/u);
  // Saved and waiting for the page to read it: the new order, with nothing left to save.
  const saved = board(draft(['beta', 'alpha'], true));
  assert.doesNotMatch(saved, unsaved);
  assert.match(part(saved, 'Messages'), /Beta Fixture[\s\S]*Alpha Fixture/u);
  // Saving: both buttons wait; a failed save says why.
  assert.match(board(draft(['beta', 'alpha']), { saving: true }), /<button[^>]*disabled=""[^>]*>Saving…<\/button>[\s\S]*<button[^>]*disabled=""[^>]*>Cancel<\/button>/u);
  assert.match(board(draft(['beta', 'alpha']), { error: 'The gateway refused the order.' }), /role="alert">The gateway refused the order\.</u);
});

test('the details offer the reset of an order the editor does not list beside the editor, and Save and Cancel in place of both while a dragged order is unsaved', () => {
  // Chat Completions in an operator's order; Messages down to one provider, keeping the order saved when it had two.
  const { routing } = fixture();
  const chatOnly = { ...routing, orders: routing.orders.filter((group) => group.clientDialectId === CHAT) };
  const chat = chatOnly.orders[0]!.sourceGroupId;
  const dormant = [{ sourceGroupId: 'fixture-ordered-messages', clientDialectId: MESSAGES }];
  const board = (drafts: Readonly<Record<string, ProviderOrderDraft>>) => renderToStaticMarkup(<ProviderOrderBoard routing={chatOnly} dormant={dormant} place={null} drafts={drafts}
    locked={false} saving={false} error="" onDraft={() => {}} onSave={() => {}} onCancel={() => {}} onChange={() => {}} onReset={async () => {}} />);
  const note = /Messages has a provider order saved from when it had more providers\./u;
  const reset = /aria-label="Reset Messages to default"/u;
  // Nothing dragged: the editor, and the Messages order's own reset beside it.
  const idle = board({});
  assert.match(idle, /<button[^>]*>Change provider routing<\/button>[\s\S]*Messages has a provider order saved/u);
  assert.match(idle, reset);
  assert.doesNotMatch(idle, /aria-label="Unsaved provider order"/u);
  // Chat Completions dragged: Save and Cancel only, so the reset waits until the drag is saved or cancelled.
  const dragged = board({ [chat]: { base: ['beta', 'alpha'], order: ['alpha', 'beta'], saved: false } });
  assert.match(dragged, /aria-label="Unsaved provider order"[\s\S]*>Save<\/button>[\s\S]*>Cancel<\/button>/u);
  assert.doesNotMatch(dragged, /Change provider routing/u);
  assert.doesNotMatch(dragged, note);
  assert.doesNotMatch(dragged, reset);
  // Saved and waiting for the page to read it: the reset is back.
  assert.match(board({ [chat]: { base: ['beta', 'alpha'], order: ['alpha', 'beta'], saved: true } }), reset);
});

test('the editor\'s lists have a drag handle beside each provider\'s arrows', () => {
  const { routing } = fixture();
  const [, chat] = routing.orders;
  const markup = renderToStaticMarkup(<ProviderOrderFieldset group={chat!} draft={undefined} onDraft={() => {}} />);
  assert.deepEqual(handles(markup), ['Drag Beta Fixture on Chat Completions', 'Drag Alpha Fixture on Chat Completions']);
  assert.match(markup, /<li[^>]*draggable="true"[^>]*><button[^>]*aria-label="Drag Beta Fixture on Chat Completions"[\s\S]*Move Beta Fixture up on Chat Completions[\s\S]*Move Beta Fixture down on Chat Completions/u);
  assert.match(markup, /<span class="sr-only" aria-live="polite"><\/span>/u);
});

test('a move is announced with the provider\'s new position on its API', () => {
  assert.equal(providerMoveAnnouncement('picked', 'Beta Fixture', 0, 2, 'Chat Completions'), 'Picked up Beta Fixture at position 1 of 2 on Chat Completions.');
  assert.equal(providerMoveAnnouncement('moved', 'Beta Fixture', 1, 2, 'Chat Completions'), 'Beta Fixture moved to position 2 of 2 on Chat Completions.');
  assert.equal(providerMoveAnnouncement('dropped', 'Beta Fixture', 1, 2, 'Chat Completions'), 'Beta Fixture dropped at position 2 of 2 on Chat Completions.');
  assert.equal(providerMoveAnnouncement('cancelled', 'Beta Fixture', 0, 3, 'Messages'), 'Move cancelled. Beta Fixture is back at position 1 of 3 on Messages.');
});
