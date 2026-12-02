import type { CatalogueUpgradeReport } from './catalogue-report.js';

/** Invented report shared by UI checks and the offline browser fixture. */
export const syntheticCatalogueReport: CatalogueUpgradeReport = {
  id: '11111111-1111-4111-8111-111111111111', source: `sha256:${'1'.repeat(64)}`, target: `sha256:${'2'.repeat(64)}`,
  timestamp: '2026-11-01T12:00:00.000Z', backup: '/synthetic/catalogue.json.unreadable-1111111111111111', acknowledgedAt: null,
  modelsAdded: ['synthetic-new-model'], modelsRemoved: ['synthetic-retired-model'],
  priceChanges: [{ endpointId: 'synthetic-endpoint', before: { unit: 'usd-per-million-tokens', prices: { input: '0.123456', output: '4.5' }, schedule: [] },
    after: { unit: 'usd-per-million-tokens', prices: { input: '0.234567', output: '5.5' }, schedule: [] } }],
  disabled: [{ kind: 'address', id: 'team-retired', reason: 'The referenced synthetic source group was removed.' }],
};
