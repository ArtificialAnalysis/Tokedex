/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CatalogueReportBannerView } from './catalogue-report-banner.js';
import { syntheticCatalogueReport } from '../../src/catalogue-report.fixtures.js';
import { parseCatalogueReports } from '../../src/catalogue-report.js';

test('catalogue banner shows durable details, precise prices and admin acknowledgement; acknowledged reports disappear', () => {
  const render = (overrides: Partial<Parameters<typeof CatalogueReportBannerView>[0]> = {}) => renderToStaticMarkup(
    <CatalogueReportBannerView reports={[syntheticCatalogueReport]} error="" busy={false} canManage={true} onAcknowledge={() => {}} {...overrides} />);
  const html = render();
  assert.match(html, /catalogue-report-banner/);
  assert.match(html, /Models added: 1; removed: 1; endpoint price changes: 1;/);
  assert.match(html, /disabled admin entries: 1/);
  for (const detail of ['Catalogue updated', 'Review catalogue changes', 'synthetic-new-model', 'synthetic-retired-model', '0.123456', '0.234567',
    'usd-per-million-tokens', 'team-retired', 'Acknowledge changes', syntheticCatalogueReport.id, syntheticCatalogueReport.backup]) assert.ok(html.includes(detail), detail);
  const next = { ...syntheticCatalogueReport, id: 'next-report', source: syntheticCatalogueReport.target, target: 'next-target' };
  const history = render({ reports: [syntheticCatalogueReport, next] });
  assert.equal(history.match(/This change was adopted/g)?.length, 2);
  assert.doesNotMatch(history, /catalogue is already active/);
  assert.doesNotMatch(html, /Keys and settings retained/);
  assert.equal(render({ reports: [] }), '');
  assert.equal(render({ reports: [{ ...syntheticCatalogueReport, acknowledgedAt: '2026-11-02T12:00:00.000Z' }] }), '');
  assert.match(render({ busy: true }), /disabled/);
  assert.match(render({ error: 'Synthetic acknowledgement failed' }), /role="alert"[^>]*>Synthetic acknowledgement failed/);
  assert.ok(!render({ canManage: false }).includes('Acknowledge changes'));
  assert.match(render({ canManage: false }), /administrator can acknowledge/);
  assert.deepEqual(parseCatalogueReports([syntheticCatalogueReport]), [syntheticCatalogueReport]);
  assert.throws(() => parseCatalogueReports([{ ...syntheticCatalogueReport, modelsRemoved: 'not-a-list' }]), /invalid catalogue report/);
});

test('catalogue banner counts and lists each model change, with request-handling-only models folded into one list', () => {
  const modelChanges = [
    { publicModelId: 'acme/widget', clientDialectIds: ['openai-chat'], change: 'changed' as const, details: ['host-a price: input 2 → 50 USD per million tokens'] },
    { publicModelId: 'acme/quiet-a', clientDialectIds: ['openai-chat'], change: 'changed' as const, details: ['request handling only'] },
    { publicModelId: 'acme/quiet-b', clientDialectIds: ['openai-chat'], change: 'changed' as const, details: ['request handling only'] },
  ];
  const html = renderToStaticMarkup(<CatalogueReportBannerView reports={[{ ...syntheticCatalogueReport, modelChanges }]} error="" busy={false} canManage={true} onAcknowledge={() => {}} />)
    .replaceAll('<!-- -->', '');
  for (const text of ['Models added: 0; changed: 3; removed: 0;', 'endpoint price changes: 1;', 'What changes for each model',
    '<li>acme/widget (openai-chat): changed: host-a price: input 2 → 50 USD per million tokens</li>',
    '2 models changed only in request handling, not in hosts, prices, limits or capabilities', 'acme/quiet-a, acme/quiet-b']) assert.ok(html.includes(text), text);
  assert.ok(!html.includes('<li>acme/quiet-a'), 'request-handling-only models are not listed one by one');
});

test('an unavailable comparison leaves the backup and disabled entries visible without claiming zero changes', () => {
  const report = { ...syntheticCatalogueReport, comparisonUnavailable: true as const, modelsAdded: [], modelsRemoved: [], priceChanges: [] };
  const html = renderToStaticMarkup(<CatalogueReportBannerView reports={[report]} error="" busy={false} canManage onAcknowledge={() => {}} />);
  assert.match(html, /Model comparison unavailable/);
  assert.match(html, /Price comparison unavailable/);
  assert.doesNotMatch(html, /Models added: 0|endpoint price changes: 0/);
  assert.ok(html.includes(report.backup) && html.includes('team-retired'));
});

test('an adopted change shows the recorded conflict even when no admin entries were disabled', () => {
  const report = {
    ...syntheticCatalogueReport, disabled: [], verdict: 'review' as const,
    reasons: ['Custom model "acme/widget" would be disabled: the new catalogue serves a model or alias with the same id.'],
  };
  const html = renderToStaticMarkup(<CatalogueReportBannerView reports={[report]} error="" busy={false} canManage onAcknowledge={() => {}} />);
  assert.match(html, /Why this change required review/);
  assert.match(html, /acme\/widget.*would be disabled/u);
  assert.doesNotMatch(html, /disabled admin entries: 0|Disabled admin entries<\/h3><p>None|Approve and start/u);
  assert.match(html, /Acknowledge changes/);
});

test('recorded review reasons are shown only to catalogue managers', () => {
  const report = { ...syntheticCatalogueReport, verdict: 'review' as const, reasons: ['Key alpha loses access.'] };
  const render = (canManage: boolean) => renderToStaticMarkup(
    <CatalogueReportBannerView reports={[report]} error="" busy={false} canManage={canManage} onAcknowledge={() => {}} />);
  assert.match(render(true), /Key alpha loses access/);
  const reader = render(false);
  assert.match(reader, /This change required review/);
  assert.doesNotMatch(reader, /Why this change required review|Key alpha loses access|Acknowledge changes/);
});
