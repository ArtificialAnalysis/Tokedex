import { strict as assert } from 'node:assert';
import { generateKeyPairSync } from 'node:crypto';
import { it } from 'vitest';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { placeholderSlotResolver } from '@tokedex/provider-configuration/tenant-slots';
import { resolveAuthProfile } from '@tokedex/provider-runtime-assets/trusted-composition';
import { createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { servesOwnId } from '../compiled/served-groups.fixtures.js';
import { perCallNano, tokenNano } from '../pricing/catalogue-prices.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import { limitsHarness } from './limits.fixtures.js';

it('prices hosted search on a direct Messages route even when another host has no key or search fee', async () => {
  const served = createInstalledCompiledGatewayAuthority();
  const compiled = served.authority.input as CompiledProviderConfiguration;
  const metadata = served.authority.modelMetadata!;
  const deployments = new Map(compiled.deployments.map((row) => [row.deploymentId, row]));
  const group = compiled.deploymentGroups.find((row) => row.enabled && row.discovery.listed
    && row.clientDialectId === 'anthropic.messages'
    && row.deploymentIds.some((id) => deployments.get(id)?.providerApiId === 'anthropic-messages')
    && row.deploymentIds.some((id) => {
      const alternate = deployments.get(id)!;
      return alternate.providerApiId !== 'anthropic-messages'
        && metadata.price(alternate.endpointId)?.toolCalls.web_search === undefined
        && alternate.operations.every((operation) => !operation.fidelityAdmission.degradationDecisions
          .some((rule) => rule.degradationId === 'translate-hosted-web-search'));
    }));
  assert.ok(group, 'a multi-host Messages model with an unpriced search alternative');
  const direct = group.deploymentIds.map((id) => deployments.get(id)!).find((row) => row.providerApiId === 'anthropic-messages')!;
  const price = metadata.price(direct.endpointId)!;
  const harness = await limitsHarness({ served, baseEnv: testEnv({ [direct.credentialResolverRef.reference]: 'fixture' }) });
  harness.now = Date.parse(metadata.rankingAsOf!);
  const tool = { type: 'web_search_20250305', name: 'web_search' };
  harness.upstream.answer = () => Response.json({
    id: 'msg_test', type: 'message', role: 'assistant', model: direct.upstreamModelId, stop_reason: 'end_turn', stop_sequence: null,
    content: [
      { type: 'server_tool_use', id: 'srvtoolu_s', name: 'web_search', input: { query: 'reference' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_s', content: [
        { type: 'web_search_result', url: 'https://example.org', title: 'Reference', encrypted_content: 'fixture' },
      ] },
      { type: 'text', text: 'Result.' },
    ],
    usage: { input_tokens: 5, output_tokens: 5, server_tool_use: { web_search_requests: 1 } },
  });
  const body = { model: group.publicModelId, tools: [tool] };
  const { keyId, token } = await harness.key();
  for (const budgeted of [false, true]) {
    if (budgeted) await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: 1_000_000_000 });
    const response = await harness.request('messages', token, body);
    assert.equal(response.status, 200, await response.text());
    assert.equal(response.headers.get('x-tokedex-provider'), direct.providerId);
    const settlements = await harness.settlements();
    assert.equal(settlements.length, budgeted ? 2 : 1);
    const settled = settlements.at(-1)!;
    assert.equal(settled.pricing, 'priced');
    assert.equal(settled.costNanoUsd, tokenNano([5, price.input], [5, price.output]) + 10_000_000);
  }

  // A token-only override on the eligible deployment must still block the request.
  await harness.price('1', { provider: direct.providerId, model: direct.upstreamModelId });
  const refused = await harness.request('messages', token, body);
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /price_unavailable/u);
  assert.equal(harness.upstream.calls, 2);
});

it('prices search on the alternate Google transport when no primary host can serve it', async () => {
  const served = createInstalledCompiledGatewayAuthority();
  const compiled = served.authority.input as CompiledProviderConfiguration;
  const metadata = served.authority.modelMetadata!;
  const deployments = new Map(compiled.deployments.map((row) => [row.deploymentId, row]));
  const groups = new Map(compiled.deploymentGroups.map((row) => [row.groupId, row]));
  const routes = compiled.deploymentGroups.flatMap((group) => {
    const alternate = group.routing?.whenUnavailableGroupId;
    if (!group.enabled || !group.discovery.listed || group.clientDialectId !== 'openai.responses' || alternate === undefined) return [];
    if (!group.deploymentIds.every((id) => metadata.price(deployments.get(id)!.endpointId)?.toolCalls.web_search === undefined)) return [];
    return groups.get(alternate)!.deploymentIds.flatMap((id) => {
      const deployment = deployments.get(id)!;
      const price = metadata.price(deployment.endpointId);
      return deployment.providerApiId === 'google-generate-content' && price?.input === '0' && price.output === '0' && price.toolCalls.web_search !== undefined
        ? [{ model: group.publicModelId, deployment }] : [];
    });
  });
  assert.ok(routes.length > 0, 'a Google search transport with free tokens behind unpriced hosts');
  for (const { model, deployment } of routes) {
    const harness = await limitsHarness({ served, baseEnv: testEnv({ [deployment.credentialResolverRef.reference]: 'fixture' }) });
    harness.now = Date.parse(metadata.rankingAsOf!);
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: 1_000_000_000, unknownPrice: 'block' });
    harness.upstream.answer = () => Response.json({
      responseId: 'example', modelVersion: deployment.upstreamModelId,
      candidates: [{ content: { role: 'model', parts: [{ text: 'Example' }] },
        groundingMetadata: { webSearchQueries: ['one', 'two', 'one'] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5, totalTokenCount: 10 },
    });
    const request = () => harness.request('responses', token, { model, tools: [{ type: 'web_search' }] }, { 'x-tokedex-fidelity-policy': 'best_effort' });
    const response = await request();
    assert.equal(response.status, 200, await response.text());
    assert.equal(response.headers.get('x-tokedex-provider'), deployment.providerId);
    const [settled] = await harness.settlements();
    assert.equal(settled?.pricing, 'priced');
    assert.equal(settled.costNanoUsd, 28_000_000);

    await harness.price('0', { provider: deployment.providerId, model: deployment.upstreamModelId });
    const refused = await request();
    assert.equal(refused.status, 403);
    assert.match(await refused.text(), /price_unavailable/u);
    assert.equal(harness.upstream.calls, 1);
  }
});

it('admits and prices strict native search in both delivery modes on every GenerateContent deployment approved for translated search', async () => {
  const served = createInstalledCompiledGatewayAuthority();
  const compiled = served.authority.input as CompiledProviderConfiguration;
  const metadata = served.authority.modelMetadata!;
  // Translation approvals are independent of native Groups, tool bindings and prices.
  const routes = compiled.deployments.filter((deployment) => deployment.enabled && deployment.operations.some((operation) =>
    operation.providerDialectId === 'google.generate-content' && operation.fidelityAdmission.degradationDecisions.some((rule) =>
      rule.degradationId === 'translate-hosted-web-search' || rule.degradationId === 'translate-hosted-web-search-explicit'
      || rule.degradationId === 'translate-cached-web-search')));
  assert.ok(routes.length > 0, 'GenerateContent deployments approved for translated search');
  const serviceAccount = JSON.stringify({
    type: 'service_account', client_email: 'robot@fixture.invalid', private_key_id: 'fixture-key-id',
    private_key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  const failures: string[] = [];
  for (const deployment of routes) {
    const group = compiled.deploymentGroups.find((candidate) => servesOwnId(candidate, 'google.generate-content')
      && candidate.discovery.listed && candidate.deploymentIds.includes(deployment.deploymentId));
    assert.ok(group, `missing native Group for ${deployment.deploymentId}`);
    const model = group.publicModelId;
    const price = metadata.price(deployment.endpointId);
    assert.ok(price, deployment.deploymentId);
    const searchFee = price.toolCalls.web_search;
    assert.ok(searchFee !== undefined, `missing search price for ${deployment.deploymentId}`);
    const profile = resolveAuthProfile(deployment.operations.find((op) => op.providerDialectId === 'google.generate-content')!);
    const exchange = profile.type === 'oauth2-jwt-bearer';
    // Supply only this host's bindings, even when AI Studio and Vertex share the native Group.
    const resolve = placeholderSlotResolver(deployment.slots, deployment.slotResolverRefs);
    const baseEnv = testEnv({
      ...Object.fromEntries(Object.values(deployment.slotResolverRefs ?? {}).map((ref) => [ref.reference, resolve(ref)!])),
      [deployment.credentialResolverRef.reference]: exchange ? serviceAccount : 'fixture',
    });
    const harness = await limitsHarness({ served, baseEnv });
    harness.now = Date.parse(metadata.rankingAsOf!);
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: 1_000_000_000, unknownPrice: 'block' });
    const request = (tools: readonly unknown[], stream: boolean) => harness.app.request(
      `/v1/models/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`, {
        method: 'POST',
        headers: { 'x-goog-api-key': token, 'content-type': 'application/json', 'x-tokedex-fidelity-policy': 'strict' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Search for examples.' }] }], tools }),
      });
    if (price.input === '0' && price.output === '0') {
      const refused = await request([{ urlContext: {} }], true);
      assert.equal(refused.status, 422);
      assert.match(await refused.text(), /urlContext/u);
      assert.equal(harness.upstream.calls, 0);
    }

    const tools = [{ googleSearch: {} }];
    const groundingMetadata = { webSearchQueries: ['one', 'two', 'one'] };
    const answer = {
      responseId: 'example', modelVersion: deployment.upstreamModelId,
      candidates: [{ content: { role: 'model', parts: [{ text: 'Example' }] }, groundingMetadata, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5, totalTokenCount: 10 },
    };
    for (const stream of [false, true]) {
      harness.upstream.answer = (url, _call, { body, headers }) => {
        if (exchange && url === profile.tokenEndpoint) {
          return Response.json({ access_token: 'fixture-exchanged-token', expires_in: 3600, token_type: 'Bearer' });
        }
        if (exchange) assert.equal(headers.get('authorization'), 'Bearer fixture-exchanged-token');
        assert.ok(url.includes(`/models/${deployment.upstreamModelId}:${stream ? 'streamGenerateContent' : 'generateContent'}`));
        assert.deepEqual((body as { tools: unknown }).tools, tools);
        return stream ? new Response(`data: ${JSON.stringify(answer)}\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(answer);
      };
      const response = await request(tools, stream);
      const text = await response.text();
      if (response.status !== 200) {
        failures.push(`${deployment.deploymentId} (${stream ? 'stream' : 'buffered'}): ${response.status} ${text}`);
        continue;
      }
      assert.equal(response.headers.get('x-tokedex-provider'), deployment.providerId);
      const frames = stream ? text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)) : [text];
      const candidates = frames.flatMap((frame) => (JSON.parse(frame) as { candidates?: { groundingMetadata?: unknown }[] }).candidates ?? []);
      assert.deepEqual(candidates.find((candidate) => candidate.groundingMetadata)?.groundingMetadata, groundingMetadata);
      const settlements = await harness.settlements();
      assert.equal(settlements.length, stream ? 2 : 1);
      const settled = settlements.at(-1)!;
      assert.equal(settled.deploymentId, deployment.deploymentId);
      assert.equal(settled.pricing, 'priced');
      assert.equal(settled.usage?.inputTokens, 5);
      assert.equal(settled.usage?.outputTokens, 5);
      assert.equal(settled.costNanoUsd, tokenNano([5, price.input], [5, price.output]) + 2 * perCallNano(searchFee));
    }
  }
  assert.deepEqual(failures, []);
});
