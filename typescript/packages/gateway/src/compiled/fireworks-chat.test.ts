import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { BehaviorContractRegistrySnapshotSchema, TenantConfigurationSchema, sealArtifact } from '@tokedex/provider-configuration';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { selectGroup, traits } from '../../../provider-configuration/src/catalogue-traits.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import { testAuthorityOver, testCatalogueInstalledAuthority as defaultTestAuthority } from './installed-authority.fixtures.js';
import { createTestCompiledApp } from './test-gateway.fixtures.js';

const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

for (const offSwitch of [true, false]) {
  test(`Fireworks Chat preserves a reasoning/tool turn with a model domain ${offSwitch ? 'including' : 'excluding'} none`, async () => {
    const catalogue = testCatalogue();
    const selected = selectGroup(catalogue, traits.onProvider('fireworks'), traits.onClientDialect('openai.chat-completions'));
    const domainId = singleWireOperation(selected.group).effectiveBehaviorBindings
      .flatMap((binding) => binding.parameterBindings).find((binding) => binding.parameterId === 'reasoning.effort')!.parameterDomainId;
    const allowed = offSwitch ? EFFORTS : EFFORTS.filter((effort) => effort !== 'none');
    const original = defaultTestAuthority().authoring;
    const { revision: _revision, contentDigest: _digest, ...registry } = BehaviorContractRegistrySnapshotSchema.parse(original.behaviorContractRegistry);
    // The shared Group retains its reviewed intersection; this test widens only
    // the Fireworks model, not the DeepInfra member's upstream authority.
    const sharedDomainId = 'domain.fixture.shared-chat.reasoning-effort.v1';
    const sharedDomain = registry.parameterDomains.find((domain) => domain.parameterDomainId === domainId)!;
    const { revision: _tenantRevision, contentDigest: _tenantDigest, ...tenant } = TenantConfigurationSchema.parse(original.tenantConfiguration);
    const authoring = {
      ...original,
      tenantConfiguration: sealArtifact('tenant-configuration.v1', {
        ...tenant,
        deploymentGroups: tenant.deploymentGroups.map((group) => new Set(group.deploymentIds.map((id) =>
          catalogue.compiled.deployments.find((deployment) => deployment.deploymentId === id)!.providerId)).size > 1
          ? { ...group, behaviorSelections: group.behaviorSelections.map((binding) => ({ ...binding,
            parameterBindings: binding.parameterBindings.map((parameter) => parameter.parameterDomainId === domainId
              ? { ...parameter, parameterDomainId: sharedDomainId } : parameter),
          })) } : group),
      }),
      behaviorContractRegistry: sealArtifact('behavior-contract-registry-snapshot.v1', {
        ...registry,
        parameterDomains: [...registry.parameterDomains.map((domain) => domain.parameterDomainId === domainId
          ? { ...domain, domain: { kind: 'enum' as const, values: allowed } }
          : domain.parameterDomainId.includes('fireworks') && domain.parameterId === 'reasoning.effort'
            ? { ...domain, domain: { kind: 'enum' as const, values: EFFORTS } } : domain),
          { ...sharedDomain, parameterDomainId: sharedDomainId }],
      }),
    };
    const installed = testAuthorityOver(authoring);
    const env = testEnv({ FIREWORKS_API_KEY: 'synthetic-fireworks-key' });
    const calls: Record<string, unknown>[] = [];
    const urls: string[] = [];
    const app = createTestCompiledApp({
      installed, env,
      config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } },
      fetchImpl: async (input, init) => {
        urls.push(String(input));
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push(body);
        return new Response(JSON.stringify({
          id: 'synthetic-completion', object: 'chat.completion', created: 1, model: body.model,
          choices: [{ index: 0, finish_reason: 'tool_calls', message: {
            role: 'assistant', content: null, reasoning_content: 'check the tool',
            tool_calls: [{ id: 'call_lookup', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
          } }],
          usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
        }), { headers: { 'content-type': 'application/json' } });
      },
    });
    const send = (effort: string, messages: unknown[] = [{ role: 'user', content: 'Look it up' }]) => app.request('/v1/chat/completions', {
      method: 'POST', headers: { authorization: 'Bearer synthetic-master', 'content-type': 'application/json' },
      body: JSON.stringify({ model: selected.group.publicModelId, messages, max_completion_tokens: 128,
        reasoning_effort: effort, tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }], parallel_tool_calls: false }),
    });
    const first = await send('max');
    assert.equal(first.status, 200, await first.clone().text());
    const result = await first.json() as { choices: { message: Record<string, unknown> }[] };
    const assistant = result.choices[0]!.message;
    assert.equal(assistant.reasoning_content, 'check the tool');
    const second = await send('max', [{ role: 'user', content: 'Look it up' }, assistant, { role: 'tool', tool_call_id: 'call_lookup', content: 'found' }]);
    assert.equal(second.status, 200, await second.clone().text());
    assert.deepEqual((calls[1]!.messages as unknown[]).slice(1), [
      { role: 'assistant', content: null, reasoning_content: 'check the tool', tool_calls: [{ id: 'call_lookup', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_lookup', content: 'found' },
    ]);
    for (const effort of allowed) {
      const response = await send(effort);
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(calls.at(-1)!.reasoning_effort, effort);
    }
    const before = calls.length;
    for (const effort of ['adaptive', 'minimal', ...(!offSwitch ? ['none'] : [])]) {
      const response = await send(effort);
      assert.equal(response.status, effort === 'adaptive' ? 400 : 422, await response.clone().text());
    }
    assert.equal(calls.length, before, 'out-of-domain effort is refused before dispatch');
    for (const url of urls) assert.equal(url, 'https://api.fireworks.ai/inference/v1/chat/completions');
    for (const body of calls) {
      assert.deepEqual(Object.keys(body).sort(), ['max_completion_tokens', 'messages', 'model', 'parallel_tool_calls', 'reasoning_effort', 'stream', 'tools'].sort());
      assert.equal(body.model, selected.deployments[0]!.upstreamModelId);
      assert.equal(body.max_completion_tokens, 128);
      assert.equal(body.stream, false);
      assert.equal(body.parallel_tool_calls, false);
      assert.deepEqual(body.tools, [{ type: 'function', function: { name: 'lookup', description: '', parameters: { type: 'object', properties: {} }, strict: false } }]);
    }
  });
}
