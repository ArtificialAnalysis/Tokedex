import { registerFixtureBehaviorAuthority, validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'vitest';

import { getAdapterRegistrySnapshot, getBehaviorContractRegistrySnapshot, getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
import { trustedChatPathPrefix } from '@tokedex/provider-runtime-assets/trusted-composition';
import { placeholderSlotResolver, resolveTenantEndpoint } from '@tokedex/provider-configuration/tenant-slots';
import { nativeRequestPredicateForGroupV2, POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2, syntheticCredentialDigestForPredicateV2 } from './gateway-cell-fixtures-v2.js';
import { nativeRequestPredicateFromCompiledV2 } from './external-gateway-contract-v2.js';
import { postSdkReachableDeploymentsV2 } from './binding-v2.js';
import { createPostSdkOfflinePublicTextStreamInventoryV2, postSdkWithoutStaticKeyV2 } from './offline-public-text-stream-inventory-v2.js';
import { DEFAULT_TASK_TYPE_GATEWAY_CELLS, createDefaultTaskTypeGatewayFixture } from './default-task-type-gateway-fixture.js';
import { POST_SDK_OFFLINE_GATEWAY_CELLS_V2 } from './cohort-v2.js';
import { publicRequestForGatewayCellV2 } from './gateway-cell-fixtures-v2.js';
import { createCustomToolGatewayFixture } from './custom-tool-gateway-fixture.js';
import { createNamespacedCustomToolGatewayFixture, NATIVE_RESPONSES_DEFAULT_GATEWAY_CELL } from './namespaced-custom-tool-gateway-fixture.js';
import { CHAT_TO_ANTHROPIC_TOOL_CELL_V2, RESPONSES_TO_ANTHROPIC_TOOL_CELL_V2, RESPONSES_TO_GOOGLE_TOOL_CELL_V2, CHAT_TO_GOOGLE_TOOL_CELL_V2, MESSAGES_TO_GOOGLE_TOOL_CELL_V2, chatToAnthropicToolFirstRequestV2, chatToAnthropicToolNativeResponseV2, responsesToAnthropicToolRequestV2, responsesToAnthropicToolNativeResponseV2, responsesToGoogleToolRequestV2, responsesToGoogleToolNativeResponseV2, crossGoogleToolFirstRequestV2, crossGoogleToolNativeResponseV2 } from './gateway-cell-fixtures-v2.js';

registerFixtureBehaviorAuthority(BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT, ADAPTER_REGISTRY_SNAPSHOT);
const compiled = validateCompiledProviderConfiguration(COMPILED_PROVIDER_CONFIGURATION);

test('offline cohort public requests use Group addresses without changing native coordinates', () => {
  for (const cell of [...POST_SDK_OFFLINE_GATEWAY_CELLS_V2, NATIVE_RESPONSES_DEFAULT_GATEWAY_CELL]) {
    const group = compiled.deploymentGroups.find(group => group.groupId === cell.groupId)!;
    const deployment = compiled.deployments.find(deployment => deployment.deploymentId === cell.deploymentId)!;
    assert.equal(cell.publicModelId, group.publicModelId);
    assert.equal(cell.model, deployment.upstreamModelId);
    const request = publicRequestForGatewayCellV2(cell, 'synthetic-key');
    if (cell.providerDialectId === 'google.generate-content') assert.ok(request.path.startsWith(`/v1/models/${cell.publicModelId}:`));
    else assert.equal(JSON.parse(request.body).model, group.publicModelId);
    if (cell.providerDialectId === 'openai.responses') {
      for (const fixture of [createCustomToolGatewayFixture(cell), createNamespacedCustomToolGatewayFixture(cell)]) {
        assert.equal(JSON.parse(fixture.session.nextRequest(undefined, 'synthetic-key').body).model, group.publicModelId);
      }
    }
  }
});

test('tool roundtrip fixtures distinguish public addresses from native reply models', async () => {
  const cases = [
    { cell: CHAT_TO_ANTHROPIC_TOOL_CELL_V2, request: chatToAnthropicToolFirstRequestV2('synthetic-key'), response: chatToAnthropicToolNativeResponseV2(1), field: 'model' },
    { cell: RESPONSES_TO_ANTHROPIC_TOOL_CELL_V2, request: responsesToAnthropicToolRequestV2(undefined, 'synthetic-key'), response: responsesToAnthropicToolNativeResponseV2(1), field: 'model' },
    { cell: RESPONSES_TO_GOOGLE_TOOL_CELL_V2, request: responsesToGoogleToolRequestV2(undefined, 'synthetic-key'), response: responsesToGoogleToolNativeResponseV2(1), field: 'modelVersion' },
    ...[CHAT_TO_GOOGLE_TOOL_CELL_V2, MESSAGES_TO_GOOGLE_TOOL_CELL_V2].map(cell => ({ cell, request: crossGoogleToolFirstRequestV2(cell, 'synthetic-key'), response: crossGoogleToolNativeResponseV2(cell, 1), field: 'modelVersion' })),
  ];
  for (const { cell, request, response, field } of cases) {
    const group = compiled.deploymentGroups.find(group => group.groupId === cell.groupId)!;
    const deployment = compiled.deployments.find(deployment => deployment.deploymentId === cell.deploymentId)!;
    assert.equal(JSON.parse(request.body).model, group.publicModelId);
    const wire = await response.text();
    const native = JSON.parse(response.headers.get('content-type') === 'text/event-stream' ? wire.slice('data: '.length).trim() : wire) as Record<string, unknown>;
    assert.equal(native[field], deployment.upstreamModelId);
    assert.notEqual(cell.model, cell.nativeModel);
  }
});

test('default task fixtures send public addresses but enforce native provider models', async () => {
  for (const cell of DEFAULT_TASK_TYPE_GATEWAY_CELLS) {
    const fixture = createDefaultTaskTypeGatewayFixture(cell);
    assert.equal(JSON.parse(fixture.session.nextRequest(undefined, 'synthetic-key').body).model, 'anthropic/claude-sonnet-5');
    const invoke = (model: string) => fixture.rawFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }] }),
    });
    await assert.rejects(invoke(cell.model), assert.AssertionError);
    assert.equal((await (await invoke(cell.nativeModel)).json() as { model: string }).model, 'claude-sonnet-5');
  }
});

test('gateway children get one obvious placeholder for each credential the compiled authority names', () => {
  // A member that signs each request has no offline cell, so no placeholder.
  const named = [...new Set(compiled.deployments.filter((deployment) => !postSdkWithoutStaticKeyV2(deployment)).map((deployment) => {
    const reference = deployment.credentialResolverRef;
    if (reference.kind !== 'environment') throw new Error(`${deployment.deploymentId} names no environment credential`);
    return reference.reference;
  }))].sort();
  assert.deepEqual(Object.keys(POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2).sort(), named);
  for (const [name, value] of Object.entries(POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2)) assert.match(value, /^post-sdk-synthetic-[a-z]+-key$/u, name);
  for (const cell of createPostSdkOfflinePublicTextStreamInventoryV2(compiled)) {
    const deployment = compiled.deployments.find((entry) => entry.deploymentId === cell.deploymentId)!;
    const key = POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2[deployment.credentialResolverRef.reference as keyof typeof POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2];
    const predicate = nativeRequestPredicateFromCompiledV2({ deployment, operation: deployment.operations[0]!, stream: cell.stream });
    assert.equal(syntheticCredentialDigestForPredicateV2(predicate), createHash('sha256').update(key).digest('hex'), cell.id);
    // The runners seal a one-host Group's request through its Group predicate,
    // and only a Group with a member they can reach has one to seal: a Group
    // whose every member needs a tenant slot has no sealed deployment, and the
    // runners never bind it.
    const group = compiled.deploymentGroups.find((entry) => entry.groupId === cell.groupId)!;
    if (new Set(group.deploymentIds.map((id) => compiled.deployments.find((entry) => entry.deploymentId === id)!.endpointId)).size === 1
      && postSdkReachableDeploymentsV2(compiled, group).length > 0) {
      assert.deepEqual(nativeRequestPredicateForGroupV2(compiled, cell.groupId, cell.stream), predicate, cell.id);
    }
  }
});

test('inventory native URLs retain provider origins and path prefixes', () => {
  const chat = createPostSdkOfflinePublicTextStreamInventoryV2(compiled).filter((cell) => cell.providerDialectId === 'openai.chat-completions');
  assert.ok(chat.length > 0);
  for (const cell of chat) {
    const deployment = compiled.deployments.find((entry) => entry.deploymentId === cell.deploymentId)!;
    // The origin, path and all (such as /inference), then the host's declared Chat prefix, else OpenAI's /v1.
    // The prefix is the code-owned host contract the builder also reads, so this check does not test that table.
    const prefix = trustedChatPathPrefix(deployment.providerId) ?? '/v1';
    // A templated host's origin resolves with the invented placeholder that fits each slot's pattern.
    const origin = resolveTenantEndpoint(deployment.providerApiOrigin, deployment.slots, deployment.slotResolverRefs,
      placeholderSlotResolver(deployment.slots, deployment.slotResolverRefs)).origin;
    assert.equal(cell.nativeUrl, `${origin.replace(/\/+$/u, '')}${prefix}/chat/completions`, cell.id);
    assert.equal(cell.nativeAuthorizationHeader, 'authorization', cell.id);
  }
});
