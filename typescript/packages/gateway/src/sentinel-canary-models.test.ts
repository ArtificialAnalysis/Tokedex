import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { defaultTestAuthority } from './compiled/installed-authority.fixtures.js';
import type { InstalledCompiledGatewayAuthority } from './compiled/installed-authority.js';
import { canaryModels } from './sentinel-canary.fixtures.js';

const installed = defaultTestAuthority();
const compiled = installed.authority.input as CompiledProviderConfiguration;
const select = (input: CompiledProviderConfiguration) => canaryModels({ authority: { input } } as unknown as InstalledCompiledGatewayAuthority);
type Deployment = CompiledProviderConfiguration['deployments'][number];

// Each case breaks one precondition for the first selected model only; it must then not be picked.
function withoutFirst(change: (deployment: Deployment) => Deployment): void {
  const { model } = canaryModels(installed);
  const own = new Set(compiled.deploymentGroups.filter((group) => group.publicModelId === model).flatMap((group) => group.deploymentIds));
  const input = { ...compiled, deployments: compiled.deployments.map((deployment) => own.has(deployment.deploymentId) ? change(deployment) : deployment) };
  let picked: readonly string[] = [];
  try {
    picked = Object.values(select(input));
  } catch (error) {
    // Only the selection's own refusal means "not picked"; any other throw is a failure.
    assert.match((error as Error).message, /it needs two/);
    return;
  }
  assert.ok(!picked.includes(model), `${model} is still picked`);
}

describe('canary models', () => {
  it('picks two distinct public models and their separate native wire ids', () => {
    const { model, failing, wireModel, failingWireModel } = canaryModels(installed);
    assert.notEqual(model, failing);
    for (const [publicId, nativeId] of [[model, wireModel], [failing, failingWireModel]]) {
      const group = compiled.deploymentGroups.find((candidate) => candidate.publicModelId === publicId && candidate.clientDialectId === 'openai.chat-completions')!;
      assert.ok(group.deploymentIds.every((id) => compiled.deployments.find((deployment) => deployment.deploymentId === id)!.upstreamModelId === nativeId));
    }
  });

  it('passes over a model served from another origin, which the egress preload refuses', () => {
    withoutFirst((deployment) => ({ ...deployment, providerApiOrigin: 'https://elsewhere.example' }));
  });

  it('keeps selecting a namespaced public address without renaming the mock upstream model', () => {
    const before = canaryModels(installed);
    const model = 'fixture/renamed-canary';
    const selected = select({ ...compiled, deploymentGroups: compiled.deploymentGroups
      .filter((group) => [before.model, before.failing].includes(group.publicModelId))
      .map((group) => group.publicModelId === before.model ? { ...group, publicModelId: model } : group) });
    assert.ok([selected.model, selected.failing].includes(model));
    assert.equal(selected.model === model ? selected.wireModel : selected.failingWireModel, before.wireModel);
    assert.notEqual(model, before.wireModel);
  });

  it('passes over a model not served on the OpenAI Chat wire', () => {
    // The mock answers OpenAI Chat and Responses, so the model moves to a wire it does not speak.
    withoutFirst((deployment) => ({ ...deployment, operations: deployment.operations.map((operation) => ({ ...operation, providerDialectId: 'anthropic.messages' })) }));
  });

});
