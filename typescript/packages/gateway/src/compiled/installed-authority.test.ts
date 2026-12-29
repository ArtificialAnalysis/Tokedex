import { changedEndpointAuthoring } from './endpoint-authority.fixtures.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, it } from 'vitest';
import { installedAsBuilt } from '../../../provider-runtime-assets/src/build-validated.fixtures.js';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { getInstalledComposition, validateCompiledAuthority } from '@tokedex/provider-runtime-assets/trusted-composition';
import { sealArtifact } from '@tokedex/provider-configuration/artifact-digests';
import { provenInFull } from '../../../provider-configuration/src/proof-cache.js';
import { compileStoredAuthoring } from './authoring.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import { createInstalledCompiledGatewayAuthority } from './installed-authority.js';
import { defaultTestAuthority, composeInstalledCompiledGatewayAuthority, testCatalogueInstalledSources } from './installed-authority.fixtures.js';
import { createAdminGroupManager } from './admin-groups.js';
import { initializeAdminState } from './admin-lifecycle.js';

const execFileAsync = promisify(execFile);
const proofsUrl = new URL('../../../provider-configuration/dist/proof-cache.js', import.meta.url).href;
const installedAuthorityUrl = new URL('../../dist/compiled/installed-authority.js', import.meta.url).href;
const authoringUrl = new URL('../../dist/compiled/authoring.js', import.meta.url).href;
const groupsUrl = new URL('../../../engine/dist/internal/build-validated-groups.js', import.meta.url).href;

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
    const state = { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-installed', testEnv()) } }, keys: {}, compiledAuthoring: structuredClone(initial.compiledAuthoring) };
    assert.equal(installed.resolve(state), installed.authority);
    // Every reader shares the installed result, so none may alter it.
    assert.throws(() => { (initial.compiledAuthoring.catalogue as Record<string, unknown>)['contentDigest'] = `sha256:${'0'.repeat(64)}`; }, TypeError);
    (state.compiledAuthoring.catalogue as Record<string, unknown>)['contentDigest'] = `sha256:${'0'.repeat(64)}`;
    assert.throws(() => installed.resolve(state), /digest/);
    assert.equal(installed.resolve({ ...state, compiledAuthoring: installed.initialAdminConfiguration.compiledAuthoring }), installed.authority);
  });

  it('takes the proof the installed document has once the process has loaded it, and proves it no second time', () => {
    const installed = createInstalledCompiledGatewayAuthority();
    const admitted = installed.authority;
    const { behaviors } = getInstalledComposition();
    const proofs = provenInFull();
    // The loaded object carries its proof, the package build's or the first read's, to the shipped validator and through the gateway's.
    assert.ok(Object.isFrozen(COMPILED_PROVIDER_CONFIGURATION));
    assert.equal(validateCompiledAuthority(COMPILED_PROVIDER_CONFIGURATION), COMPILED_PROVIDER_CONFIGURATION);
    assert.equal(admitted.composition.validator.validate(COMPILED_PROVIDER_CONFIGURATION, behaviors), COMPILED_PROVIDER_CONFIGURATION);
    assert.equal(installed.admit(COMPILED_PROVIDER_CONFIGURATION).input, admitted.input);
    installed.validate();
    assert.equal(provenInFull(), proofs, 'admitting the installed document ran no full proof');
    // Only under the installed capability authority: any other gets a full proof of its own, and this one is refused.
    const foreign = Object.freeze({ ...behaviors, getBehaviorContract: () => undefined });
    assert.throws(() => admitted.composition.validator.validate(COMPILED_PROVIDER_CONFIGURATION, foreign), /does not own/);
    assert.equal(provenInFull(), proofs + 1);
  });

  it('validates an edited closure once: its admission takes the proof its compile made', () => {
    const installed = createInstalledCompiledGatewayAuthority();
    const initial = initializeAdminState({
      config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-installed', testEnv()) } },
    }, installed);
    const proofs = provenInFull();
    createAdminGroupManager(installed).mutate(initial, { kind: 'disable', groupId: COMPILED_PROVIDER_CONFIGURATION.deploymentGroups[1]!.groupId });
    assert.equal(provenInFull() - proofs, 2, 'one compile, and one validation of its output');
  });

  it('starts from a full build without admitting the installed Groups at runtime', async () => {
    await execFileAsync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { compiledGroupAdmissions } from ${JSON.stringify(groupsUrl)};
      ${await installedAsBuilt('built')}
      const { createInstalledCompiledGatewayAuthority } = await import(${JSON.stringify(installedAuthorityUrl)});
      void createInstalledCompiledGatewayAuthority().authority;
      assert.equal(compiledGroupAdmissions(), 0, 'the package build admitted them');
    `], { timeout: 120_000 });
  });

  it('starts from a full build with no complete validation and no compile, and from a build that proved nothing by compiling its authoring', async () => {
    const start = async (record: 'built' | 'placeholder', assertions: string) => execFileAsync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { provenInFull } from ${JSON.stringify(proofsUrl)};
      ${await installedAsBuilt(record)}
      const { compileStoredAuthoring } = await import(${JSON.stringify(authoringUrl)});
      const { createInstalledCompiledGatewayAuthority } = await import(${JSON.stringify(installedAuthorityUrl)});
      const installed = createInstalledCompiledGatewayAuthority();
      const admitted = installed.authority;
      installed.validate();
      assert.equal(installed.initialAdminConfiguration.compiled, admitted.input);
      const started = provenInFull();
      // A stored closure with the installed authoring's whole content takes the proof already made, and no reader can alter it for the next.
      const compileStored = () => compileStoredAuthoring(structuredClone(installed.authoring), installed.memberRoots);
      const stored = compileStored();
      assert.deepEqual(stored, admitted.input);
      Reflect.set(stored.deploymentGroups, 'length', 0);
      assert.deepEqual(compileStored(), admitted.input);
      assert.equal(provenInFull(), started);
      // One that differs is compiled, and its output validated, here.
      const { revision, contentDigest, ...tenant } = structuredClone(installed.authoring.tenantConfiguration);
      tenant.deploymentGroups[0].discovery.listed = !tenant.deploymentGroups[0].discovery.listed;
      const edited = compileStoredAuthoring({ ...installed.authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', tenant) }, installed.memberRoots);
      assert.notEqual(edited.contentDigest, admitted.input.contentDigest);
      assert.equal(provenInFull(), started + 2);
      ${assertions}
    `], { timeout: 120_000 });
    await start('built', `assert.equal(started, 0);`);
    // One complete validation at load, then the compile of the authoring and the validation of its output.
    await start('placeholder', `assert.equal(started, 3);`);
  });

  it('proves in full a supplied document and a stored catalogue that differ from the installed one', () => {
    const installed = createInstalledCompiledGatewayAuthority();
    void installed.authority;
    const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(COMPILED_PROVIDER_CONFIGURATION);
    const relisted = body.deploymentGroups.map((group, index) => index === 0 ? { ...group, discovery: { ...group.discovery, listed: !group.discovery.listed } } : group);
    const supplied = sealArtifact('compiled-provider-configuration.v1', { ...body, deploymentGroups: relisted });
    let proofs = provenInFull();
    assert.equal((installed.admit(supplied).input as { contentDigest: string }).contentDigest, supplied.contentDigest);
    assert.equal(provenInFull() - proofs, 1, 'the supplied document is validated in full');

    const initial = initializeAdminState({
      config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-installed', testEnv()) } },
    }, installed);
    // The closure is compiled, and its output validated, when it is first derived; reading it back takes that proof by content.
    proofs = provenInFull();
    const stored = createAdminGroupManager(installed).mutate(initial, { kind: 'disable', groupId: COMPILED_PROVIDER_CONFIGURATION.deploymentGroups.at(-1)!.groupId });
    const { adminConfiguration: _intent, ...closure } = stored;
    assert.notEqual(installed.resolve(closure), installed.authority);
    assert.ok(provenInFull() - proofs >= 2, 'the stored closure is compiled and its output validated');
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
