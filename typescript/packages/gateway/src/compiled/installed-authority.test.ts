import { changedEndpointAuthoring } from './endpoint-authority.fixtures.js';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { sealArtifact } from '@tokedex/provider-configuration/artifact-digests';
import { compileStoredAuthoring } from './authoring.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import { createInstalledCompiledGatewayAuthority } from './installed-authority.js';
import { defaultTestAuthority, composeInstalledCompiledGatewayAuthority, testCatalogueInstalledSources } from './installed-authority.fixtures.js';
import { createAdminGroupManager } from './admin-groups.js';
import { initializeAdminState } from './admin-lifecycle.js';

describe('installed compiled authority admission', () => {
  it('admits the installed sealed candidate without resolving credentials', () => {
    const installed = createInstalledCompiledGatewayAuthority();
    const admitted = installed.admit(COMPILED_PROVIDER_CONFIGURATION);
    assert.equal(admitted.tenantId, 'production');
    assert.equal((admitted.input as { contentDigest: string }).contentDigest, COMPILED_PROVIDER_CONFIGURATION.contentDigest);
  });

  it('recompiles its reviewed authoring, ModelGroups included, to exactly the sealed plan', () => {
    const installed = createInstalledCompiledGatewayAuthority();
    assert.equal(compileStoredAuthoring(installed.authoring).contentDigest, COMPILED_PROVIDER_CONFIGURATION.contentDigest);
    // Built-in routers ship outside the compiled document, so the test catalogue carries the inline ModelGroups.
    const sources = testCatalogueInstalledSources();
    assert.ok(sources.compiled.modelGroups !== undefined);
    assert.equal(compileStoredAuthoring(sources.authoring).contentDigest, sources.compiled.contentDigest);
  });

  it('refuses authoring that does not recompile to the installed compiled document', () => {
    const sources = testCatalogueInstalledSources();
    const { revision: _revision, contentDigest: _digest, ...tenant } = structuredClone(sources.authoring.tenantConfiguration) as { revision: unknown; contentDigest: unknown; deploymentGroups: Array<{ discovery: { listed: boolean } }> };
    tenant.deploymentGroups[0]!.discovery.listed = !tenant.deploymentGroups[0]!.discovery.listed;
    const authoring = { ...sources.authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', tenant as never) };
    assert.notEqual(compileStoredAuthoring(authoring).contentDigest, sources.compiled.contentDigest);
    const installed = composeInstalledCompiledGatewayAuthority({ ...sources, authoring });
    assert.throws(() => installed.authority, /installed authoring does not match compiled authority/);
    assert.doesNotThrow(() => composeInstalledCompiledGatewayAuthority(sources).authority);
  });

  it('rejects a coherently resealed alternate executable-registry digest', () => {
    const installed = createInstalledCompiledGatewayAuthority();
    const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(COMPILED_PROVIDER_CONFIGURATION);
    const candidate = sealArtifact('compiled-provider-configuration.v1', {
      ...body,
      revisionInputs: { ...body.revisionInputs, adapterRegistryDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' },
    });
    assert.throws(() => installed.admit(candidate), /compiled deployment bindings are not admitted/);
  });

  it('admits a stored closure recompiled against the installed registries, and refuses one carrying an honestly resealed foreign registry', () => {
    const installed = createInstalledCompiledGatewayAuthority();
    const initial = initializeAdminState({
      config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-installed', testEnv()) } },
    }, installed);
    const groupId = COMPILED_PROVIDER_CONFIGURATION.deploymentGroups[0]!.groupId;
    const edited = createAdminGroupManager(installed).mutate(initial, { kind: 'disable', groupId });
    const admitted = installed.resolve(edited);
    assert.notEqual(admitted, installed.authority, 'the edited closure is recompiled, not the installed short cut');
    assert.notEqual((admitted.input as { contentDigest: string }).contentDigest, COMPILED_PROVIDER_CONFIGURATION.contentDigest);

    const closure = structuredClone(edited.compiledAuthoring) as Record<string, any>;
    const { revision: _revision, contentDigest: _digest, ...routing } = closure['routingStrategyRegistry'];
    routing.strategies[1].maximumNativeAttempts += 1;
    closure['routingStrategyRegistry'] = sealArtifact('routing-strategy-registry-snapshot.v1', routing);
    const compiled = compileStoredAuthoring(closure);
    assert.equal(compiled.revisionInputs.routingStrategyRegistryDigest, closure['routingStrategyRegistry'].contentDigest, 'the foreign closure compiles on its own');
    assert.throws(() => installed.resolve({ ...edited, compiledAuthoring: closure } as typeof edited), /routing-strategy registry digest does not match installed/u);
  });

  it('reuses the admitted installed result without accepting changed generated source', () => {
    const installed = createInstalledCompiledGatewayAuthority();
    assert.equal(createInstalledCompiledGatewayAuthority(), installed);
    const initial = installed.initialAdminConfiguration;
    const state = { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-installed', testEnv()) } }, keys: {}, compiledAuthoring: initial.compiledAuthoring };
    assert.equal(installed.resolve(state), installed.authority);
    (initial.compiledAuthoring.catalogue as Record<string, unknown>)['contentDigest'] = `sha256:${'0'.repeat(64)}`;
    assert.throws(() => installed.resolve(state), /digest/);
    assert.equal(installed.resolve({ ...state, compiledAuthoring: installed.initialAdminConfiguration.compiledAuthoring }), installed.authority);
  });


  it('refuses self-consistent upstream, wire and unused source capability changes until their package is installed', () => {
    const installed = defaultTestAuthority();
    assert.doesNotThrow(() => installed.admit(compileStoredAuthoring(installed.authoring), installed.authoring));
    for (const kind of ['upstream', 'native', 'unused-contract', 'added', 'modelId', 'endpointId'] as const) {
      const source = changedEndpointAuthoring(installed.authoring, kind);
      const compiled = compileStoredAuthoring(source);
      assert.throws(() => installed.admit(compiled, source), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /upstream \(anthropic-messages, /);
        assert.match(error.message, /native|contract|domain|modelId|endpointId/);
        assert.match(error.message, /; install a package that declares it$/);
        return true;
      }, kind);
    }
  });
});
