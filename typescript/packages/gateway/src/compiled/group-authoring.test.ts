import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { compileStoredAuthoring, type CompiledGatewayAuthoring } from './authoring.js';
import { prepareDeploymentGroupMutation } from './group-authoring.js';
import { defaultTestAuthority, reviewedSourceGroup } from './installed-authority.fixtures.js';

function testAuthoring(): CompiledGatewayAuthoring {
  return structuredClone(defaultTestAuthority().authoring) as CompiledGatewayAuthoring;
}

describe('compiled Deployment Group authoring', () => {
  it('disables then enables a Group by resealing only the tenant document', () => {
    const source = testAuthoring();
    const compiled = compileStoredAuthoring(source);
    const sourceGroup = reviewedSourceGroup({ authoring: source }, 'openai.chat-completions');
    const group = compiled.deploymentGroups.find((candidate) => candidate.groupId === sourceGroup.groupId);
    assert.ok(group, 'the reviewed source Group is present in the compiled authority');
    const disabled = prepareDeploymentGroupMutation(source, { kind: 'disable', groupId: group.groupId });
    const disabledGroup = disabled.compiled.deploymentGroups.find((candidate) => candidate.groupId === group.groupId)!;
    assert.equal(disabledGroup.enabled, false);
    assert.equal(disabledGroup.discovery.listed, false);
    assert.equal(disabled.authoring.catalogue, source.catalogue);
    assert.equal(disabled.authoring.adapterRegistry, source.adapterRegistry);

    const enabled = prepareDeploymentGroupMutation(disabled.authoring, { kind: 'enable', groupId: group.groupId });
    const enabledGroup = enabled.compiled.deploymentGroups.find((candidate) => candidate.groupId === group.groupId)!;
    assert.equal(enabledGroup.enabled, true);
    assert.equal(enabledGroup.discovery.listed, true);
  });
});
