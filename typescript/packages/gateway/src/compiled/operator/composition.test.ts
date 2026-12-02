import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'vitest';
import { type CompiledProviderFactoryInput } from '@tokedex/engine';
import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from '@tokedex/provider-runtime-assets/compiled-authority';
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
const PROJECTION_CONTRACT_REGISTRY_SNAPSHOT = getProjectionContractRegistrySnapshot();
const ROUTING_STRATEGY_REGISTRY_SNAPSHOT = getRoutingStrategyRegistrySnapshot();

import { compiledOpenAiChatBinding } from '../standard-bindings.js';
import { OPERATOR_IMPLEMENTATION_ID, compileOperatorAuthority } from '@tokedex/custom-models';
import { createOperatorAdapterRegistry } from './composition.js';
import { narrowOperatorDeclarations } from './declarations.js';


test('a provider built before a reload binds its pool when it dispatches, not when it was built', async () => {
  let served = 0;
  const upstream = createServer((request, response) => {
    served += 1;
    request.resume();
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'qwen', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = (upstream.address() as AddressInfo).port;
  const policy = { allowPrivateNetworkOrigins: true };
  const authority = compileOperatorAuthority(
    narrowOperatorDeclarations([{ publicModelId: 'my-qwen', baseUrl: `http://vllm.test:${port}`, upstreamModelId: 'qwen', protocol: 'openai.chat-completions' }], {
      policy, reservedCredentialNames: new Set(), custody: false,
    }),
    { reviewedAdapterRegistry: ADAPTER_REGISTRY_SNAPSHOT, projectionContractRegistry: PROJECTION_CONTRACT_REGISTRY_SNAPSHOT, routingStrategyRegistry: ROUTING_STRATEGY_REGISTRY_SNAPSHOT, behaviorContractRegistry: BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT },
    compiledOpenAiChatBinding(),
  );
  const adapters = createOperatorAdapterRegistry(authority, {
    policy,
    resolve: (_hostname, _options, callback) => { callback(null, [{ address: '127.0.0.1', family: 4 }]); },
  });
  try {
    const deployment = authority.compiled.deployments[0]!;
    const implementation = adapters.get(OPERATOR_IMPLEMENTATION_ID)!;
    const operation = deployment.operations[0]!;
    const input: CompiledProviderFactoryInput = { deployment, endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }), operation, capabilityIds: [], requestGuard: implementation.resolveRequestGuard(operation, []), parameterDomains: [], authorize: async (request) => request.headers };
    const provider = implementation.createProvider(input);
    assert.equal(provider.capabilities.has('vision'), false);
    assert.equal(provider.profile?.capabilities.multimodal, 'unsupported');
    assert.equal(served, 0, 'inspecting the actual operator provider profile does not dispatch');
    await provider.chat({ model: 'qwen', messages: [{ role: 'user', content: 'Hi' }] }, { signal: new AbortController().signal });
    // The reload closes the idle pool the provider has already used.
    await adapters.close();
    await provider.chat({ model: 'qwen', messages: [{ role: 'user', content: 'Hi' }] }, { signal: new AbortController().signal });
    assert.equal(served, 2);
  } finally {
    await adapters.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
