import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { defaultTestAuthority } from './installed-authority.fixtures.js';
import type { InstalledCompiledGatewayAuthority } from './installed-authority.js';
import { openAiChatModel } from './test-gateway.fixtures.js';

const installed = defaultTestAuthority();
const compiled = installed.authority.input as CompiledProviderConfiguration;
const BOTH = ['openai.chat-completions', 'openai.responses'];

describe('openAiChatModel', () => {
  it('retains one Chat-wire model for both Chat and Messages client paths in the small authority', () => {
    const dialects = ['openai.chat-completions', 'anthropic.messages'];
    const model = openAiChatModel(installed, dialects);
    const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
    for (const clientDialectId of dialects) {
      assert.ok(compiled.deploymentGroups.some((group) => group.clientDialectId === clientDialectId
        && group.publicModelId === model && group.addressable !== false
        && group.deploymentIds.every((id) => deployments.get(id)!.operations.every((operation) => operation.providerDialectId === 'openai.chat-completions'))), clientDialectId);
    }
  });

  it('picks a model served on the OpenAI Chat wire under its own id on every client dialect asked for', () => {
    const model = openAiChatModel(installed, BOTH);
    const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
    for (const clientDialectId of BOTH) {
      const groups = compiled.deploymentGroups.filter((group) => group.clientDialectId === clientDialectId && group.publicModelId === model && group.addressable !== false);
      assert.ok(groups.some((group) => group.deploymentIds.every((id) => deployments.get(id)!.operations.every((operation) => operation.providerDialectId === 'openai.chat-completions'))), clientDialectId);
    }
  });

  it('passes over a model whose Responses Group leaves the Chat wire', () => {
    const model = openAiChatModel(installed, BOTH);
    // The Responses Group gets its own copy of each deployment, served on the Responses wire instead.
    const isResponses = (group: CompiledProviderConfiguration['deploymentGroups'][number]) => group.publicModelId === model && group.clientDialectId === 'openai.responses';
    const copied = compiled.deployments.filter((deployment) => compiled.deploymentGroups.some((group) => isResponses(group) && group.deploymentIds.includes(deployment.deploymentId)))
      .map((deployment) => ({ ...deployment, deploymentId: `${deployment.deploymentId}--responses-wire`,
        operations: deployment.operations.map((operation) => ({ ...operation, providerDialectId: 'openai.responses' })) }));
    const input = { ...compiled, deployments: [...compiled.deployments, ...copied],
      deploymentGroups: compiled.deploymentGroups.map((group) => isResponses(group) ? { ...group, deploymentIds: group.deploymentIds.map((id) => `${id}--responses-wire`) } : group) };
    const narrowed = { authority: { input } } as unknown as InstalledCompiledGatewayAuthority;
    let picked: string | undefined;
    try {
      picked = openAiChatModel(narrowed, BOTH);
    } catch (error) {
      assert.match((error as Error).message, /no model served on the OpenAI Chat wire/);
    }
    assert.notEqual(picked, model);
    assert.equal(openAiChatModel(narrowed), openAiChatModel(installed), 'Chat alone is unaffected');
  });

  it('passes over a model whose Groups are not addressable', () => {
    const model = openAiChatModel(installed);
    const input = { ...compiled, deploymentGroups: compiled.deploymentGroups.map((group) => group.publicModelId === model ? { ...group, addressable: false } : group) };
    const hidden = { authority: { input } } as unknown as InstalledCompiledGatewayAuthority;
    let picked: string | undefined;
    try {
      picked = openAiChatModel(hidden);
    } catch (error) {
      assert.match((error as Error).message, /no model served on the OpenAI Chat wire/);
    }
    assert.notEqual(picked, model);
  });
});
