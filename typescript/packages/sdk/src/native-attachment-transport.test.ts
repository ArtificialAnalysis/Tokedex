import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { test, vi } from 'vitest';
import { DocumentInputError, Router } from './index.js';

test('native Chat attachment URLs use the public-address transport independently of provider fetch', async (t) => {
  const authority = getCompiledProviderConfiguration();
  const deployments = new Map(authority.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  // The inline-only reader can share its Group with URL-capable fallbacks.
  // Supply only its credential so a different reader cannot serve the URL.
  const deployment = authority.deployments.find((member) =>
    member.enabled && member.credentialResolverRef.kind === 'environment' && Object.keys(member.slotResolverRefs ?? {}).length === 0
    && member.operations.some((operation) => operation.providerDialectId === 'openai.chat-completions'
      && operation.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.chat.inline-image-only.v1')));
  assert.ok(deployment, 'native Chat deployment with an inline-only image reader');
  const group = authority.deploymentGroups.find((candidate) =>
    candidate.enabled && candidate.addressable !== false && candidate.clientDialectId === 'openai.chat-completions'
    && candidate.deploymentIds.includes(deployment.deploymentId)
    && candidate.deploymentIds.every((id) => id === deployment.deploymentId
      || deployments.get(id)!.credentialResolverRef.reference !== deployment.credentialResolverRef.reference));
  assert.ok(group, 'addressable native Chat route with an inline-only image reader');
  const lookup = vi.spyOn(dns, 'lookup').mockImplementation(((_hostname: string, _options: unknown, callback: (error: null, addresses: { address: string; family: number }[]) => void) => {
    callback(null, [{ address: '127.0.0.1', family: 4 }]);
  }) as unknown as typeof dns.lookup);
  t.onTestFinished(() => { lookup.mockRestore(); });
  let providerCalls = 0;
  const router = new Router({
    credentials: { [deployment.credentialResolverRef.reference]: 'fixture-key' },
    fetch: async () => { providerCalls++; throw new Error('unexpected provider dispatch'); },
  });
  await assert.rejects(router.chat.completions.create({
    model: group.publicModelId,
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://images.test/cat.png' } }] }],
  }), (error: unknown) => {
    assert.ok(error instanceof DocumentInputError);
    assert.deepEqual([error.data.attachment, error.data.reason], ['image', 'unreachable']);
    assert.equal((error.data.cause as NodeJS.ErrnoException).code, 'EDOCUMENTDESTINATION');
    return true;
  });
  assert.equal(lookup.mock.calls.length, 1);
  assert.equal(providerCalls, 0);
});
