// The price list and a workspace's availability read prices at the instant of
// the gateway's clock. It is apart from `control-api.test.ts`, whose cases all
// run over the test catalogue as installed, because it installs a catalogue of
// its own, one whose price moves at a known instant: both show the price in
// effect at the clock's instant, and the list still shows the card the
// catalogue lists.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { MASTER_TOKEN, PROJECT_WORKSPACE, T0, accessHarness, bearer, type AccessHarness } from '../access/control-plane.fixtures.js';
import { defaultTestAuthority, testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { scheduledMetadata } from '../pricing/catalogue-prices.fixtures.js';
import { limitsModel } from './limits.fixtures.js';

type Body = Record<string, unknown>;

const MASTER = bearer(MASTER_TOKEN);

async function call(harness: AccessHarness, method: string, path: string, headers: Record<string, string>): Promise<{ readonly status: number; readonly body: Body }> {
  const response = await harness.request(path, { method, headers });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Body) };
}

describe('control API: pricing', () => {
  // $2 a million tokens in and $5 out until the boundary, $3 and $11 from it on.
  const BOUNDARY = T0 + 60_000;
  const AT_BOUNDARY = '2026-09-29T12:01:00.000Z';

  /** The test authority with every Endpoint the limits model is served from on that schedule, and that model's price key. */
  function dated() {
    const base = defaultTestAuthority();
    const { model, provider, upstream } = limitsModel(base);
    const compiled = base.authority.input as CompiledProviderConfiguration;
    const endpointIds = [...new Set(compiled.deployments.filter((deployment) => deployment.providerId === provider && deployment.upstreamModelId === upstream).map((deployment) => deployment.endpointId))];
    assert.ok(endpointIds.length > 0, 'the limits model is served from an Endpoint');
    const metadata = scheduledMetadata(Object.fromEntries(endpointIds.map((endpointId) => [endpointId, [{ input: '2', output: '5' }, { from: BOUNDARY, input: '3', output: '11' }]])), base);
    return { installed: testAuthorityOver(base.authoring, metadata), metadata, model, provider, upstream };
  }

  /** The price list's rows for the model's deployments, and what the project workspace's availability says that model costs. */
  async function modelPrices(harness: AccessHarness, model: string, provider: string, upstream: string): Promise<{ readonly revision: unknown; readonly rows: readonly Body[]; readonly callable: readonly Body[] }> {
    const pricing = await call(harness, 'GET', '/control/v1/pricing', MASTER);
    assert.equal(pricing.status, 200, JSON.stringify(pricing.body));
    const deploymentIds = new Set((pricing.body['models'] as { id: string; deploymentIds: string[] }[]).find((entry) => entry.id === model)?.deploymentIds);
    const rows = (pricing.body['data'] as Body[]).filter((row) => deploymentIds.has(String(row['deploymentId'])));
    assert.ok(rows.length > 0 && rows.every((row) => row['provider'] === provider && row['model'] === upstream), 'the model\'s deployments bill under its one price key');
    const availability = await call(harness, 'GET', `/control/v1/workspaces/${PROJECT_WORKSPACE}/availability`, MASTER);
    assert.equal(availability.status, 200, JSON.stringify(availability.body));
    const callable = ((availability.body['models'] as Body[]).find((entry) => entry['id'] === model)?.['prices'] ?? []) as Body[];
    return { revision: pricing.body['catalogueRevision'], rows, callable };
  }

  it('prices the price list and a workspace\'s availability by the catalogue entry in effect at the instant of its clock, and lists the catalogue\'s card whatever the instant', async () => {
    const { installed, metadata, model, provider, upstream } = dated();
    // The later price is the one in effect on the catalogue's ranking day, so it is the card the catalogue lists.
    assert.ok(Date.parse(metadata.rankingAsOf!) >= BOUNDARY, 'sanity: the ranking day is not before the boundary');
    const harness = await accessHarness({ installed });
    try {
      const read = async () => {
        const { revision, rows, callable } = await modelPrices(harness, model, provider, upstream);
        const distinct = (field: (row: Body) => unknown) => [...new Set(rows.map((row) => JSON.stringify(field(row))))].map((value) => JSON.parse(value) as unknown);
        const rates = (price: unknown) => [(price as Body)['input'], (price as Body)['output']];
        return {
          revision,
          sources: distinct((row) => row['source']),
          versions: distinct((row) => row['version']),
          prices: distinct((row) => row['price']),
          listed: distinct((row) => rates((row['catalogue'] as Body)['price'])),
          callable,
        };
      };
      const version = (start: string) => `catalogue:${metadata.priceLedgerDigest}@${start}`;
      const shown = (start: string, price: { readonly input: string; readonly output: string }) => ({
        revision: metadata.modelMetadataContentDigest,
        sources: ['catalogue'],
        versions: [version(start)],
        prices: [price],
        listed: [['3', '11']],
        callable: [{ provider, model: upstream, price, free: false }],
      });
      harness.now = BOUNDARY - 1;
      assert.deepEqual(await read(), shown('unknown', { input: '2', output: '5' }));
      harness.now = BOUNDARY;
      assert.deepEqual(await read(), shown(AT_BOUNDARY, { input: '3', output: '11' }));
    } finally {
      await harness.close();
    }
  });
});
