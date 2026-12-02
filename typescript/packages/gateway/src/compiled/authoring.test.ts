import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  fixtureAdapterRegistry,
  fixtureBehaviorContractRegistry,
  fixtureCatalogue,
  fixtureProjectionContractRegistry,
  fixtureRoutingStrategyRegistry,
  fixtureTenant,
} from '../../../provider-configuration/src/provider-configuration.fixtures.js';
import { narrowCompiledGatewayAuthoring, validateStoredAuthoring, type CompiledGatewayAuthoring } from './authoring.js';

function authoring(): CompiledGatewayAuthoring {
  return {
    schemaVersion: 'compiled-gateway-authoring.v1',
    catalogue: fixtureCatalogue(),
    tenantConfiguration: fixtureTenant(),
    adapterRegistry: fixtureAdapterRegistry(),
    behaviorContractRegistry: fixtureBehaviorContractRegistry(),
    projectionContractRegistry: fixtureProjectionContractRegistry(),
    routingStrategyRegistry: fixtureRoutingStrategyRegistry(),
  };
}

describe('compiled gateway authoring closure', () => {

  it('rejects partial and independently augmented source closures before compilation', () => {
    const source = authoring();
    const { routingStrategyRegistry: _missing, ...partial } = source;
    assert.throws(() => narrowCompiledGatewayAuthoring(partial), /requires "routingStrategyRegistry"/);
    assert.throws(
      () => narrowCompiledGatewayAuthoring({ ...source, trustedAdapterOrigin: 'unreviewed' }),
      /unexpected field/,
    );
  });

  it('rejects a nested sealed-document digest mismatch before publication', () => {
    const source = authoring();
    const malformed = {
      ...source,
      catalogue: { ...(source.catalogue as Record<string, unknown>), contentDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' },
    };
    assert.throws(() => validateStoredAuthoring(malformed), /contentDigest|digest/i);
  });
});
