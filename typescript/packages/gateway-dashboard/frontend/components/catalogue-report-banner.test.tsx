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
  assert.equal(render({ reports: [] }), '');
  assert.equal(render({ reports: [{ ...syntheticCatalogueReport, acknowledgedAt: '2026-11-02T12:00:00.000Z' }] }), '');
  assert.match(render({ busy: true }), /disabled/);
  assert.match(render({ error: 'Synthetic acknowledgement failed' }), /role="alert"[^>]*>Synthetic acknowledgement failed/);
  assert.ok(!render({ canManage: false }).includes('Acknowledge changes'));
  assert.match(render({ canManage: false }), /administrator can acknowledge/);
  assert.deepEqual(parseCatalogueReports([syntheticCatalogueReport]), [syntheticCatalogueReport]);
  assert.throws(() => parseCatalogueReports([{ ...syntheticCatalogueReport, modelsRemoved: 'not-a-list' }]), /invalid catalogue report/);
});
