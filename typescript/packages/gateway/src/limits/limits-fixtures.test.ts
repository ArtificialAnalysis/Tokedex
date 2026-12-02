import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { accessModels } from '../access/control-plane.fixtures.js';
import { defaultTestAuthority, resealedTestAuthority } from '../compiled/installed-authority.fixtures.js';
import type { InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import type { ModelMetadataPrices } from '@tokedex/provider-configuration/model-metadata';
import { WIRES, cacheTtlModel, largestOutputCeiling, limitsHarness, limitsModel, outputCeilingModels, paidPriceKey, pricedModelOn, tieredPriceModels } from './limits.fixtures.js';

const installed = defaultTestAuthority();

/** The test authority with every price card rewritten; only the metadata view changes. */
function withPrices(edit: (prices: ModelMetadataPrices) => ModelMetadataPrices): InstalledCompiledGatewayAuthority {
  const metadata = installed.authority.modelMetadata!;
  return { authority: { input: installed.authority.input, modelMetadata: { ...metadata, price: (endpointId: string) => {
    const prices = metadata.price(endpointId);
    return prices === undefined ? undefined : edit(prices);
  } } } } as unknown as InstalledCompiledGatewayAuthority;
}

describe('limits harness fixtures', () => {
  it('takes the provider and upstream model from the deployments of the access model', () => {
    const selected = limitsModel(installed);
    assert.equal(selected.model, accessModels(installed).model);
    const compiled = installed.authority.input as CompiledProviderConfiguration;
    const ids = new Set(compiled.deploymentGroups.filter((group) => group.publicModelId === selected.model).flatMap((group) => group.deploymentIds));
    assert.ok(ids.size > 0);
    for (const deployment of compiled.deployments.filter((candidate) => ids.has(candidate.deploymentId))) {
      assert.deepEqual([deployment.providerId, deployment.upstreamModelId], [selected.provider, selected.upstream]);
    }
  });

  it('serves defaultTestAuthority()\'s limits model when given no authority', async () => {
    const harness = await limitsHarness();
    assert.deepEqual(harness.model, limitsModel(defaultTestAuthority()));
  });

  it('picks Chat models on the Anthropic wire with one ceiling below the default, and on the Google wire with none', () => {
    const { declared, undeclared } = outputCeilingModels(installed);
    const compiled = installed.authority.input as CompiledProviderConfiguration;
    const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
    const chatDeployments = (model: string) => compiled.deploymentGroups
      .filter((group) => group.publicModelId === model && group.clientDialectId === 'openai.chat-completions' && group.addressable !== false)
      .flatMap((group) => group.deploymentIds.map((id) => deployments.get(id)!));
    assert.ok(declared.ceiling < largestOutputCeiling(installed));
    for (const [model, wire, ceiling] of [[declared.model, 'anthropic.messages', declared.ceiling], [undeclared, 'google.generate-content', undefined]] as const) {
      const served = chatDeployments(model);
      assert.ok(served.length > 0, model);
      for (const deployment of served) {
        assert.deepEqual([deployment.operations.map((operation) => operation.providerDialectId), deployment.limits?.maxOutputTokens], [deployment.operations.map(() => wire), ceiling], model);
      }
    }
  });

  it('picks a model on the Chat and Responses wires at one tiered price card, and refuses when no card is tiered', () => {
    const [selected] = tieredPriceModels(installed);
    assert.ok(selected !== undefined && selected.prices.tiers.length > 0);
    const compiled = installed.authority.input as CompiledProviderConfiguration;
    const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
    for (const [clientDialectId, wire] of [['openai.chat-completions', 'openai.chat-completions'], ['openai.responses', 'openai.responses'], ['anthropic.messages', 'openai.responses']] as const) {
      const groups = compiled.deploymentGroups.filter((group) => group.publicModelId === selected.model && group.clientDialectId === clientDialectId);
      assert.ok(groups.some((group) => group.deploymentIds.every((id) => {
        const deployment = deployments.get(id)!;
        return deployment.operations.every((operation) => operation.providerDialectId === wire)
          && [deployment.providerId, deployment.upstreamModelId].join('/') === `${selected.provider}/${selected.upstream}`
          && JSON.stringify({ ...installed.authority.modelMetadata?.price(deployment.endpointId), toolCalls: undefined }) === JSON.stringify(selected.prices)
          && selected.origins[clientDialectId].includes(deployment.providerApiOrigin);
      })), clientDialectId);
    }
    assert.throws(() => tieredPriceModels(withPrices((prices) => ({ ...prices, tiers: [] }))), /no model served on the Chat and Responses wires at one tiered price card/);
  });

  for (const clientDialectId of ['openai.chat-completions', 'openai.responses', 'anthropic.messages']) {
    it(`refuses a tiered model whose ${clientDialectId} Group is disabled`, () => {
      const [selected] = tieredPriceModels(installed);
      const disabled = resealedTestAuthority((tenant) => ({
        ...tenant,
        deploymentGroups: tenant.deploymentGroups.map((group) => group.publicModelId === selected!.model && group.clientDialectId === clientDialectId
          ? { ...group, enabled: false, discovery: { ...group.discovery, listed: false } } : group),
        modelGroups: tenant.modelGroups?.filter((modelGroup) => modelGroup.models.every((member) => !(installed.authority.input as CompiledProviderConfiguration).deploymentGroups.some((group) => group.publicModelId === selected!.model && group.canonicalModelId === member.modelId))),
      }));
      const compiled = disabled.authority.input as CompiledProviderConfiguration;
      assert.ok(compiled.deploymentGroups.some((group) => group.publicModelId === selected!.model && group.clientDialectId === clientDialectId && group.enabled === false));
      assert.throws(() => tieredPriceModels(disabled), /no model served on the Chat and Responses wires at one tiered price card/);
    });
  }

  it('picks a price key every deployment of which the catalogue prices, and refuses when every card is free', () => {
    const key = paidPriceKey(installed);
    const compiled = installed.authority.input as CompiledProviderConfiguration;
    const keyed = compiled.deployments.filter((deployment) => deployment.providerId === key.provider && deployment.upstreamModelId === key.model);
    assert.ok(keyed.length > 0);
    for (const deployment of keyed) {
      const prices = installed.authority.modelMetadata?.price(deployment.endpointId);
      assert.ok(prices !== undefined && Number(prices.input) + Number(prices.output) > 0, deployment.deploymentId);
    }
    assert.throws(() => paidPriceKey(withPrices((prices) => ({ ...prices, input: '0', output: '0', cachedInput: null, cacheWrite: null, cacheWriteLong: null, tiers: [], toolCalls: {} }))),
      /prices no provider and upstream model above zero/);
  });

  it('picks a priced model by the card shape a case needs, and refuses naming that shape when none has it', () => {
    const searchFee = { label: 'a web search fee above zero', test: (prices: ModelMetadataPrices) => Number(prices.toolCalls.web_search ?? '0') > 0 };
    const found = pricedModelOn('openai.responses', 'openai.responses', searchFee, installed);
    assert.ok(Number(found.prices.toolCalls.web_search) > 0);
    const free = withPrices((prices) => (prices.toolCalls.web_search === undefined ? prices : { ...prices, toolCalls: { ...prices.toolCalls, web_search: '0' } }));
    assert.throws(() => pricedModelOn('openai.responses', 'openai.responses', searchFee, free), /at one price card with a web search fee above zero/);
  });

  it('picks a Messages model on the Anthropic wire whose card tells the two cache writes apart, never one whose Messages Group is disabled', () => {
    const { model, prices } = cacheTtlModel(1_015, installed);
    assert.ok(prices.cacheWrite !== null && prices.cacheWriteLong !== null && prices.cacheWrite !== prices.cacheWriteLong);
    const compiled = installed.authority.input as CompiledProviderConfiguration;
    const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
    const groups = compiled.deploymentGroups.filter((group) => group.publicModelId === model && group.clientDialectId === 'anthropic.messages');
    assert.ok(groups.length > 0 && groups.every((group) => group.enabled !== false && group.deploymentIds.every((id) => deployments.get(id)?.operations.every((operation) => operation.providerDialectId === 'anthropic.messages'))));
    assert.throws(() => cacheTtlModel(1_015, withPrices((card) => ({ ...card, cacheWriteLong: card.cacheWrite }))), /tells a five-minute cache write from an hour's/);
    const disabled = resealedTestAuthority((tenant) => ({
      ...tenant,
      deploymentGroups: tenant.deploymentGroups.map((group) => group.publicModelId === model && group.clientDialectId === 'anthropic.messages'
        ? { ...group, enabled: false, discovery: { ...group.discovery, listed: false } } : group),
      modelGroups: tenant.modelGroups?.filter((modelGroup) => modelGroup.models.every((member) => !compiled.deploymentGroups.some((group) => group.publicModelId === model && group.canonicalModelId === member.modelId))),
    }));
    let next: string | undefined;
    try {
      next = cacheTtlModel(1_015, disabled).model;
    } catch (error) {
      assert.match(String(error), /tells a five-minute cache write from an hour's/);
    }
    assert.notEqual(next, model);
  });

  it('serves the injected authority on every wire and settles under its price key', async () => {
    const harness = await limitsHarness({ installed });
    assert.deepEqual(harness.model, limitsModel(installed));
    await harness.price('1');
    const { token } = await harness.key();
    for (const wire of WIRES) {
      const response = await harness.request(wire, token);
      assert.equal(response.status, 200, `${wire}: ${await response.clone().text()}`);
    }
    const settled = await harness.settlements();
    assert.equal(settled.length, WIRES.length);
    for (const settlement of settled) {
      assert.deepEqual([settlement.provider, settlement.model], [harness.model.provider, harness.model.upstream]);
      assert.ok(settlement.costNanoUsd > 0);
    }
  });
});
