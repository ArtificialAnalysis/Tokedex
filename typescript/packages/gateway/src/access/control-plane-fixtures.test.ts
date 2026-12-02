import assert from 'node:assert/strict';
import { describe, it, onTestFinished } from 'vitest';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import type { InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { MASTER_TOKEN, accessHarness, accessModels, accessReplica, bearer } from './control-plane.fixtures.js';

const installed = defaultTestAuthority();

describe('access harness fixtures', () => {
  it('selects two distinct models the harness upstream answers, from the authority it is given', () => {
    const { model, otherModel } = accessModels(installed);
    assert.notEqual(model, otherModel);
    const compiled = installed.authority.input as CompiledProviderConfiguration;
    const dialects = new Set(compiled.deploymentGroups.map((group) => group.clientDialectId));
    for (const selected of [model, otherModel]) {
      const own = compiled.deploymentGroups.filter((group) => group.publicModelId === selected && group.addressable !== false);
      assert.deepEqual(new Set(own.map((group) => group.clientDialectId)), dialects, selected);
    }
  });

  it('refuses a catalogue with fewer than two such models', () => {
    const compiled = installed.authority.input as CompiledProviderConfiguration;
    const { otherModel } = accessModels(installed);
    const narrowed = { authority: { input: { ...compiled, deploymentGroups: compiled.deploymentGroups.filter((group) => group.publicModelId !== otherModel) } } } as unknown as InstalledCompiledGatewayAuthority;
    assert.throws(() => accessModels(narrowed), /the access harness needs two/);
  });




  it('serves the injected authority, and a replica inherits it', async (t) => {
    const harness = await accessHarness({ installed });
    onTestFinished(() => harness.close());
    const { model, otherModel } = accessModels(installed);
    const minted = await harness.request('/control/v1/inference-keys', { method: 'POST', headers: bearer(MASTER_TOKEN), body: JSON.stringify({ name: 'ci', allowedModels: [model, otherModel] }) });
    assert.equal(minted.status, 201, await minted.clone().text());
    const { token } = await minted.json() as { token: string };
    const listed = await harness.request('/v1/models', { headers: bearer(token) });
    assert.deepEqual(new Set(((await listed.json()) as { data: { id: string }[] }).data.map((entry) => entry.id)), new Set([model, otherModel]));
    const response = await harness.request('/v1/chat/completions', { method: 'POST', headers: bearer(token), body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(harness.upstream.calls, 1);
    const replica = await accessReplica(harness);
    onTestFinished(() => replica.close());
    // By identity: assert.equal would render two whole authorities into its failure message.
    assert.ok(replica.installed === installed, 'the replica serves the harness\'s authority');
  });
});
