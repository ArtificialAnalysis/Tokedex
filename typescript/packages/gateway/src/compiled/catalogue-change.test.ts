import assert from 'node:assert/strict';
import { test } from 'vitest';
import { maskOutput } from '@tokedex/cli/output-mask';
import { catalogueChangeLine } from '@tokedex/gateway-dashboard/client';
import { catalogueReviewSummary } from '../config/split-store.js';
import type { ModelMetadataArtifact } from '@tokedex/provider-configuration/model-metadata';
import { catalogueServingSide, describeCatalogueChange, type CatalogueServingSide } from './catalogue-change.js';

type Priced = CatalogueServingSide['prices'] extends ReadonlyMap<string, infer Entry> ? Entry : never;
const card = (input: string, output: string, cachedInput: string | null = null, cacheWrite: string | null = null): Priced => {
  const prices = { input, output, cachedInput, cacheWrite, cacheWriteLong: null, tiers: [], toolCalls: {} };
  return { prices, schedule: [{ startsAt: null, prices }] };
};
const deployment = (deploymentId: string, providerId: string, contextWindowTokens: number) =>
  ({ deploymentId, providerId, endpointId: `${deploymentId}-endpoint`, upstreamModelId: `${deploymentId}-upstream`, limits: { maxNativeAttempts: 1, contextWindowTokens, maxOutputTokens: 8192 } });
const row = (groupId: string, publicModelId: string, clientDialectId: string, enabled = true) => ({ groupId, publicModelId, clientDialectId, enabled, listed: true });

test('a model change names each host added or removed, each price with its unit, limits and capabilities, per public model', () => {
  // The same model on two protocols, served by one host before. After, that host's endpoint gains a price
  // and a second host newly serves the model, with its own price and a larger window.
  const before: CatalogueServingSide = {
    deployments: [deployment('host-a-widget', 'host-a', 200_000), deployment('host-a-gone', 'host-a', 32_000)],
    deploymentGroups: [
      { groupId: 'widget-chat', deploymentIds: ['host-a-widget'], capabilities: ['tools'] },
      { groupId: 'widget-messages', deploymentIds: ['host-a-widget'], capabilities: ['tools'] },
      { groupId: 'gone-chat', deploymentIds: ['host-a-gone'], capabilities: [] },
    ],
    prices: new Map(),
  };
  const after: CatalogueServingSide = {
    deployments: [deployment('host-a-widget', 'host-a', 200_000), deployment('host-b-widget', 'host-b', 256_000), deployment('host-b-new', 'host-b', 64_000)],
    deploymentGroups: [
      { groupId: 'widget-chat', deploymentIds: ['host-a-widget', 'host-b-widget'], capabilities: ['tools', 'vision'] },
      { groupId: 'widget-messages', deploymentIds: ['host-a-widget', 'host-b-widget'], capabilities: ['tools', 'vision'] },
      { groupId: 'new-chat', deploymentIds: ['host-b-new'], capabilities: [] },
    ],
    prices: new Map([['host-a-widget-endpoint', card('1', '4')], ['host-b-widget-endpoint', card('1.25', '5', '0.125')], ['host-b-new-endpoint', card('0.5', '2')]]),
  };
  const changes = describeCatalogueChange(before, after, {
    added: [row('new-chat', 'acme/new-model', 'openai-chat')],
    removed: [row('gone-chat', 'acme/old-model', 'openai-chat')],
    changed: ['openai-chat', 'anthropic-messages'].map((dialect) => {
      const address = row(dialect === 'openai-chat' ? 'widget-chat' : 'widget-messages', 'acme/widget', dialect);
      return { before: address, after: address };
    }).concat({ before: row('unknown-chat', 'acme/unread', 'openai-chat'), after: row('widget-chat', 'acme/unread', 'openai-chat') }),
  });
  assert.deepEqual(changes.map(catalogueChangeLine), [
    'acme/old-model (openai-chat): removed',
    'acme/new-model (openai-chat): added: served by host-b (input 0.5, output 2 USD per million tokens); context window 64000 tokens; maximum output 8192 tokens',
    'acme/widget (anthropic-messages, openai-chat): changed: now also served by host-b (input 1.25, output 5, cached input 0.125 USD per million tokens); '
      + 'host-a price now listed: input 1, output 4 USD per million tokens; context window 200000 → 256000 tokens; gains vision',
    'acme/unread (openai-chat): changed: hosts, prices and limits could not be compared',
  ]);
});

test('an address the review lists as unchanged still gets a line for a price, and a Group turned off is not described as request handling', () => {
  // One host serves a model through two endpoints: one is repriced, the other drops its cache write price, which
  // then bills at the input rate. A second model turns off on one protocol, loses a capability on another and leaves
  // a third, while its host adds a dated entry with off-peak prices and keeps its current card.
  const offPeak = card('0.5', '2');
  const scheduled: Priced = { ...card('1', '4'), schedule: [...card('1', '4').schedule,
    { startsAt: '2026-12-04T00:00:00.000Z', prices: card('1', '4').prices, offPeak: { prices: offPeak.prices, windows: [{ day: 6, fromMinute: 0, toMinute: 1440 }], dates: [] } }] };
  const side = (prices: CatalogueServingSide['prices'], otherCapabilities: string[]): CatalogueServingSide => ({
    deployments: [deployment('host-a-small', 'host-a', 100_000), deployment('host-a-large', 'host-a', 100_000), deployment('host-a-other', 'host-a', 100_000)],
    deploymentGroups: [
      { groupId: 'widget-chat', deploymentIds: ['host-a-small', 'host-a-large'], capabilities: [] },
      { groupId: 'other-chat', deploymentIds: ['host-a-other'], capabilities: [] },
      { groupId: 'other-messages', deploymentIds: ['host-a-other'], capabilities: otherCapabilities },
    ],
    prices,
  });
  const before = side(new Map([['host-a-small-endpoint', card('1', '4', null, '0.375')], ['host-a-large-endpoint', card('2', '8', null, '1.25')], ['host-a-other-endpoint', card('1', '4')]]), ['tools']);
  const after = side(new Map([['host-a-small-endpoint', card('1', '4')], ['host-a-large-endpoint', card('50', '8', null, '9')], ['host-a-other-endpoint', scheduled]]), []);
  const widget = row('widget-chat', 'acme/widget', 'openai-chat');
  const changes = describeCatalogueChange(before, after, {
    added: [],
    removed: [row('gone-messages', 'acme/other', 'openai-responses')],
    changed: [{ before: row('other-chat', 'acme/other', 'openai-chat'), after: row('other-chat', 'acme/other', 'openai-chat', false) },
      { before: row('other-messages', 'acme/other', 'anthropic-messages'), after: row('other-messages', 'acme/other', 'anthropic-messages') }],
    unchanged: [{ before: widget, after: widget }],
  });
  const lines = changes.map(catalogueChangeLine);
  for (const line of lines) assert.equal(maskOutput(line), line, 'the admin CLI prints the line: one it reads as a credential withholds the whole check message');
  assert.deepEqual(lines, [
    'acme/other (anthropic-messages): changed: host-a off-peak price from 2026-12-04: input 0.5, output 2 USD per million tokens; loses tools',
    'acme/other (openai-chat): changed: turned off: requests for it are refused; host-a off-peak price from 2026-12-04: input 0.5, output 2 USD per million tokens',
    'acme/other (openai-responses): changed: no longer served on this protocol',
    'acme/widget (openai-chat): changed: host-a host-a-large-upstream price (USD per million tokens): input 2 → 50, cache write 1.25 → 9; '
      + 'host-a host-a-small-upstream price (USD per million tokens): cache write 0.375 → billed as input',
  ]);
});

test('an edited price schedule entry on the same date reads as one change, and a citation alone changes nothing', () => {
  // Each host keeps its dated entry and edits it: off-peak dates, the off-peak price, or the off-peak card withdrawn.
  // The last host changes only the citations, the documentation link of its start among them.
  const rates = (input: string) => ({ input, output: '4', cachedInput: null, cacheWrite: null, cacheWriteLong: null, tiers: [], toolCalls: {} });
  const hosts = ['host-cited', 'host-dates', 'host-gone', 'host-price'];
  const side = (edit: (host: string) => { readonly offPeak?: object; readonly cited?: string }) => catalogueServingSide(
    { deployments: hosts.map((host) => deployment(`${host}-widget`, host, 100_000)), deploymentGroups: [{ groupId: 'widget-chat', deploymentIds: hosts.map((host) => `${host}-widget`), capabilities: [] }] },
    { endpoints: hosts.map((host) => {
      const { offPeak, cited = 'https://first.invalid/' } = edit(host);
      return { endpointId: `${host}-widget-endpoint`, prices: rates('1'), schedule: [
        { start: { kind: 'unknown' }, prices: rates('1'), sources: [cited] },
        { start: { kind: 'documented', at: '2026-12-04T00:00:00.000Z', documentation: cited }, prices: rates('1'), sources: [cited], ...(offPeak === undefined ? {} : { offPeak }) }] };
    }) } as unknown as ModelMetadataArtifact);
  const offPeak = (input: string, dates: string[], source = 'https://first.invalid/') => ({ prices: rates(input), windows: [{ day: 6, fromMinute: 0, toMinute: 1440 }], dates, source: { documentation: source } });
  const before = side(() => ({ offPeak: offPeak('0.5', ['2027-01-01']) }));
  const after = side((host) => host === 'host-dates' ? { offPeak: offPeak('0.5', ['2027-01-01', '2027-01-02']) }
    : host === 'host-price' ? { offPeak: offPeak('0.25', ['2027-01-01']) } : host === 'host-gone' ? {}
      : { offPeak: offPeak('0.5', ['2027-01-01'], 'https://second.invalid/'), cited: 'https://second.invalid/' });
  const widget = row('widget-chat', 'acme/widget', 'openai-chat');
  const lines = describeCatalogueChange(before, after, { added: [], removed: [], changed: [], unchanged: [{ before: widget, after: widget }] }).map(catalogueChangeLine);
  for (const line of lines) assert.equal(maskOutput(line), line);
  assert.deepEqual(lines, ['acme/widget (openai-chat): changed: host-dates off-peak hours or dates from 2026-12-04 changed; host-gone off-peak price from 2026-12-04 withdrawn; '
    + 'host-price off-peak price from 2026-12-04 (USD per million tokens): input 0.5 → 0.25']);
});

test('the stop message lists every removal before its limit, counts the rest by kind, and folds request-handling-only changes into one line', () => {
  const removals = Array.from({ length: 30 }, (_, index) => ({ publicModelId: `acme/gone-${String(index).padStart(2, '0')}`, clientDialectIds: ['openai-chat'], change: 'removed' as const, details: [] }));
  // A model repriced on one protocol and changed only in request handling on another is not counted as the latter.
  const mixed = [{ publicModelId: 'acme/mixed', clientDialectIds: ['openai-chat'], change: 'changed' as const, details: ['host-a price (USD per million tokens): input 1 → 2'] },
    { publicModelId: 'acme/mixed', clientDialectIds: ['anthropic-messages'], change: 'changed' as const, details: ['request handling only'] }];
  const routingOnly = ['acme/quiet-a', 'acme/quiet-b'].map((publicModelId) => ({ publicModelId, clientDialectIds: ['openai-chat'], change: 'changed' as const, details: ['request handling only'] }));
  const review = { added: [], removed: [], changed: [], customModelsShadowed: [], customModelsUnavailable: [], customRouterMembersLost: [], disabled: [] } as unknown as Parameters<typeof catalogueReviewSummary>[0];
  const lines = catalogueReviewSummary(review, [...removals, ...mixed, ...routingOnly]);
  // The first line gives the counts the adoption log and the dashboard banner give; the folded lines add up to them.
  assert.equal(lines[0], 'Models added: 0; changed: 3; removed: 30');
  assert.deepEqual(catalogueReviewSummary(review, []), ['No public model changes; the catalogue\'s reviewed dependencies changed.'], 'no counts line when no model changed');
  assert.deepEqual(lines.slice(20), [
    'acme/gone-19 (openai-chat): removed',
    '11 more models: 10 removed, 0 added, 1 changed; catalogue preview lists them all',
    '2 models changed only in request handling, not in hosts, prices, limits or capabilities; catalogue preview lists them',
  ]);
});
