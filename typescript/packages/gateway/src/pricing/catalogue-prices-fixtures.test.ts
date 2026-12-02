import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import type { InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { installedMetadataWith } from './catalogue-prices.fixtures.js';

const pricedEndpoints = (installed: InstalledCompiledGatewayAuthority) => [...new Set((installed.authority.input as CompiledProviderConfiguration).deployments
  .map((deployment) => deployment.endpointId))].filter((id) => installed.authority.modelMetadata?.price(id) !== undefined);

describe('catalogue price fixtures', () => {
  it('installedMetadataWith edits the metadata of the authority it is given', () => {
    const installed = defaultTestAuthority();
    const [dropped, ...kept] = pricedEndpoints(installed);
    assert.ok(dropped !== undefined && kept.length > 0);
    const edited = installedMetadataWith((endpoints) => endpoints.filter((entry) => entry.endpointId !== dropped), installed);
    assert.equal(edited.price(dropped), undefined);
    for (const id of kept) assert.deepEqual(edited.price(id), installed.authority.modelMetadata?.price(id), id);
  });

});
