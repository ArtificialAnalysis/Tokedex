import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createEngine, isCompiledGroupError, openAiChatDialectBinding, openAiResponsesDialectBinding, anthropicMessagesDialectBinding, googleGenerateContentDialectBinding } from '@tokedex/engine';
import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { OPENAI_COMPATIBLE_HOSTS } from '@tokedex/openai-compatible';
import { isOpaqueGoogleToolContinuation, validateCompiledProviderConfiguration, type CompiledDeployment } from '@tokedex/provider-configuration';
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
import { createTrustedGatewayRoutingStrategyRegistry } from '@tokedex/provider-runtime-assets/trusted-composition';
import {
  compileOperatorAuthority,
  createOperatorAdapterRegistry,
  createOperatorProjectionRegistry,
  OPERATOR_TENANT_ID,
  operatorCredentialPorts,
  providerHostedDegradations,
  providerHostedProtocols,
  providerHostedTemplate,
  providerHostedUnavailableReason,
  type OperatorModel,
} from './index.js';

const REGISTRIES = {
  reviewedAdapterRegistry: ADAPTER_REGISTRY_SNAPSHOT,
  projectionContractRegistry: PROJECTION_CONTRACT_REGISTRY_SNAPSHOT,
  routingStrategyRegistry: ROUTING_STRATEGY_REGISTRY_SNAPSHOT,
  behaviorContractRegistry: BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT,
};

// A host's own model shape: the declaration plus whatever the host keeps beside it.
interface HostModel extends OperatorModel {
  readonly baseUrl: string;
}

const models: readonly HostModel[] = [
  { declaration: { publicModelId: 'local-chat', upstreamModelId: 'fixture-upstream', protocol: 'openai.chat-completions', listed: true }, baseUrl: 'http://127.0.0.1:9' },
  { declaration: { publicModelId: 'keyed-chat', upstreamModelId: 'fixture-keyed', protocol: 'openai.chat-completions', listed: false, credential: { environment: 'AA_OPERATOR_KEY_FIXTURE' } }, baseUrl: 'http://127.0.0.1:9' },
];

describe('custom model authority', () => {

  it('serves a turn through the host transport, with only the credential its declaration names', async () => {
    const authority = compileOperatorAuthority(models, REGISTRIES, openAiChatDialectBinding());
    const sent: { url: string; authorization: string | null }[] = [];
    const transport = {
      baseUrl: (deployment: { readonly model: HostModel }) => deployment.model.baseUrl,
      fetch: () => async (request: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        sent.push({ url: String(request instanceof Request ? request.url : request), authorization: headers.get('authorization') });
        return Response.json({
          id: 'chatcmpl_fixture', object: 'chat.completion', created: 1, model: 'fixture-keyed',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hello' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    };
    const engine = createEngine({
      mode: 'compiled',
      compiled: {
        input: authority.compiled,
        composition: {
          adapters: createOperatorAdapterRegistry(authority, transport),
          projections: createOperatorProjectionRegistry(PROJECTION_CONTRACT_REGISTRY_SNAPSHOT, openAiChatDialectBinding()),
          routingStrategies: createTrustedGatewayRoutingStrategyRegistry(ROUTING_STRATEGY_REGISTRY_SNAPSHOT),
          behaviors: authority.capabilityAuthority,
          validator: { validate: validateCompiledProviderConfiguration },
        },
        ports: {
          ...operatorCredentialPorts(authority, {
            resolve: () => () => 'fixture-key',
            isReady: () => true,
          }),
          continuationStore: createInMemoryContinuationLeaseStore(),
        },
      },
    });
    const result = await engine.respond(
      { tenantId: OPERATOR_TENANT_ID, clientDialectId: 'openai.chat-completions', publicModelId: 'keyed-chat' },
      { model: 'keyed-chat', input: 'hi' },
      { ownerKey: 'owner' },
    );
    assert.equal(result.responses[0]?.status, 'completed');
    assert.deepEqual(sent, [{ url: 'http://127.0.0.1:9/v1/chat/completions', authorization: 'Bearer fixture-key' }]);
  });

  it('serves each explicit native protocol, rejects all six wrong dialects without dispatch, and keeps Responses stateless', async () => {
    const bindings = [openAiChatDialectBinding(), openAiResponsesDialectBinding(), anthropicMessagesDialectBinding()];
    const nativeModels: HostModel[] = bindings.map((binding, index) => ({
      baseUrl: 'https://synthetic.invalid',
      declaration: { publicModelId: `native-${index}`, upstreamModelId: 'independent-upstream',
        protocol: binding.clientDialectId as HostModel['declaration']['protocol'], listed: true,
        credential: { environment: 'AA_OPERATOR_KEY_FIXTURE' },
        ...(binding.clientDialectId === 'anthropic.messages' ? { messages: { apiVersion: '2023-06-01', maxOutputTokens: 127 } } : {}),
      },
    }));
    const authority = compileOperatorAuthority(nativeModels, REGISTRIES, bindings);
    const sent: { path: string; body: Record<string, unknown>; headers: Headers }[] = [];
    const engine = createEngine({ mode: 'compiled', compiled: {
      input: authority.compiled,
      composition: {
        adapters: createOperatorAdapterRegistry(authority, {
          baseUrl: () => 'https://synthetic.invalid',
          fetch: () => async (request, init) => {
            const path = new URL(String(request)).pathname;
            const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
            sent.push({ path, body, headers: new Headers(init?.headers) });
            if (path === '/v1/responses') return Response.json({ id: 'resp_synthetic', object: 'response', model: body['model'], status: 'completed',
              output: [{ id: 'msg_synthetic', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'native reply', annotations: [] }] }],
              usage: { input_tokens: 113, output_tokens: 17, total_tokens: 130 },
            });
            if (path === '/v1/messages') return Response.json({ id: 'msg_synthetic', type: 'message', role: 'assistant', model: body['model'],
              content: [{ type: 'text', text: 'native reply' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 113, output_tokens: 17 },
            });
            return Response.json({ id: 'chatcmpl_synthetic', object: 'chat.completion', created: 1, model: body['model'],
              choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'native reply' } }], usage: { prompt_tokens: 113, completion_tokens: 17, total_tokens: 130 },
            });
          },
        }),
        projections: createOperatorProjectionRegistry(PROJECTION_CONTRACT_REGISTRY_SNAPSHOT, bindings),
        routingStrategies: createTrustedGatewayRoutingStrategyRegistry(ROUTING_STRATEGY_REGISTRY_SNAPSHOT),
        behaviors: authority.capabilityAuthority, validator: { validate: validateCompiledProviderConfiguration },
      },
      ports: { ...operatorCredentialPorts(authority, { resolve: () => () => 'synthetic-key', isReady: () => true }), continuationStore: createInMemoryContinuationLeaseStore() },
    } });
    for (const model of nativeModels) {
      const address = { tenantId: OPERATOR_TENANT_ID, clientDialectId: model.declaration.protocol, publicModelId: model.declaration.publicModelId };
      const result = await engine.respond(address, { model: address.publicModelId, input: 'native input' }, { ownerKey: 'owner' });
      assert.equal(result.responses[0]?.status, 'completed');
      assert.equal(result.responses[0]?.provider, 'operator');
      for (const binding of bindings.filter((binding) => binding.clientDialectId !== address.clientDialectId)) {
        await assert.rejects(async () => engine.respond({ ...address, clientDialectId: binding.clientDialectId }, { model: address.publicModelId, input: 'wrong dialect' }, { ownerKey: 'owner' }));
      }
    }
    assert.deepEqual(sent.map(({ path }) => path), ['/v1/chat/completions', '/v1/responses', '/v1/messages']);
    assert.equal(sent[1]!.body['store'], false);
    assert.equal(sent[2]!.headers.get('x-api-key'), 'synthetic-key');
    assert.equal(sent[2]!.headers.get('authorization'), null);
    assert.equal(sent[2]!.headers.get('anthropic-version'), '2023-06-01');
    assert.equal(sent[2]!.body['max_tokens'], 127);
    assert.doesNotMatch(JSON.stringify(sent[2]!.body), /cache_control|thinking|output_config/);
    const responsesAddress = { tenantId: OPERATOR_TENANT_ID, clientDialectId: 'openai.responses', publicModelId: 'native-1' };
    for (const controls of [{ store: true }, { previousResponseId: 'resp_hidden' }, { background: true }, { conversation: 'conv_hidden' }]) {
      // An unsupported request, not a configuration fault: a router walk passes the member over.
      await assert.rejects(async () => engine.respond(responsesAddress, { model: 'native-1', input: 'no dispatch', ...controls }, { ownerKey: 'owner' }),
        (error: unknown) => isCompiledGroupError(error) && error.kind === 'UnsupportedRequest');
    }
    assert.equal(sent.length, 3);
    const messagesAddress = { tenantId: OPERATOR_TENANT_ID, clientDialectId: 'anthropic.messages', publicModelId: 'native-2' };
    for (const controls of [
      { providerOptions: { anthropic: { betas: ['synthetic-beta'] } } },
      { providerOptions: { other: { anthropic: { service_tier: 'priority' } } } },
      { extensions: { 'anthropic.messages': { service_tier: 'priority' } } },
    ]) {
      await assert.rejects(async () => engine.respond(messagesAddress, { model: 'native-2', input: 'no dispatch', ...controls }, { ownerKey: 'owner' }));
      assert.equal(sent.length, 3, 'canonical provider controls never reach the operator endpoint');
    }
  });
});

// An invented provider with two reviewed APIs, for the pure template rules.
function inventedDeployment(overrides: Record<string, unknown>, dialect: string, authProfileId: string): CompiledDeployment {
  return {
    deploymentId: `invented-${dialect}`, providerId: 'invented', providerApiId: `invented-${dialect}`, providerApiOrigin: 'https://invented.example',
    adapterManifestRef: { adapterId: `invented.${dialect}`, adapterVersion: '1.0.0' }, trustedImplementationId: 'invented.direct',
    modelId: 'invented-model', endpointId: `invented-${dialect}--invented-upstream`, upstreamModelId: 'invented-upstream', providerTenantId: 'invented-default',
    credentialResolverRef: { kind: 'environment', reference: 'INVENTED_API_KEY' }, limits: { maxNativeAttempts: 1 }, enabled: true,
    operations: [{ operationId: dialect === 'openai.responses' ? 'responses' : 'chat.completions', providerDialectId: dialect, nativeOperationId: `${dialect}.create`, authProfileId }],
    ...overrides,
  } as unknown as CompiledDeployment;
}

describe('provider-hosted custom model templates', () => {
  const chat = inventedDeployment({}, 'openai.chat-completions', 'openai.bearer');
  const responses = inventedDeployment({}, 'openai.responses', 'openai.bearer');


  it('refuses a provider API with invalid slots, an invalid transport, a reserved key or two credentials for one protocol', () => {
    for (const overrides of [
      { slots: { region: { kind: 'host-label', pattern: '^[a-z]+$' } } },
      { nativeTransport: { basePath: '' } },
      { credentialResolverRef: { kind: 'environment', reference: 'TOKEDEX_INVENTED_KEY' } },
      { enabled: false },
    ]) {
      assert.deepEqual(providerHostedProtocols([inventedDeployment(overrides, 'openai.chat-completions', 'openai.bearer')], 'invented'), []);
    }
    const second = inventedDeployment({ deploymentId: 'invented-second', providerTenantId: 'invented-other', credentialResolverRef: { kind: 'environment', reference: 'INVENTED_OTHER_KEY' } }, 'openai.chat-completions', 'openai.bearer');
    assert.deepEqual(providerHostedProtocols([chat, second], 'invented'), []);
    assert.throws(() => providerHostedTemplate([], 'invented'), /no API that can serve a custom model/u);
  });


  it('says why a provider can host no custom model, in the words a person choosing one reads', () => {
    assert.equal(providerHostedUnavailableReason([chat], 'invented'), undefined);
    for (const [overrides, reason] of [
      [{ slots: { region: { kind: 'host-label', pattern: '^[a-z]+$' } } }, /per-account settings/u],
      [{ nativeTransport: { basePath: '' } }, /reviewed request format/u],
      [{ credentialResolverRef: { kind: 'environment', reference: 'TOKEDEX_INVENTED_KEY' } }, /managed by the gateway/u],
    ] as const) {
      assert.match(providerHostedUnavailableReason([inventedDeployment(overrides, 'openai.chat-completions', 'openai.bearer')], 'invented')!, reason);
    }
    assert.match(providerHostedUnavailableReason([inventedDeployment({}, 'google.generate-content', 'openai.bearer')], 'invented')!, /unsupported credential profile/u);
    const second = inventedDeployment({ deploymentId: 'invented-second', providerTenantId: 'invented-other', credentialResolverRef: { kind: 'environment', reference: 'INVENTED_OTHER_KEY' } }, 'openai.chat-completions', 'openai.bearer');
    assert.match(providerHostedUnavailableReason([chat, second], 'invented')!, /more than one address or key/u);
  });


  it("hosts a custom model on a provider's OpenAI wires only at its OpenAI-compatible host origin", () => {
    // Any row with a fixed origin: the rule is the row's, not one provider's.
    const host = OPENAI_COMPATIBLE_HOSTS.find(({ origin }) => !origin.includes('{'))!;
    const at = (providerApiOrigin: string, deploymentId: string) =>
      inventedDeployment({ deploymentId, providerId: host.providerId, providerApiOrigin }, 'openai.chat-completions', 'openai.bearer');
    const own = at(host.origin, 'invented-own');
    const other = at('https://elsewhere.example', 'invented-elsewhere');
    // Another reviewed API of the same provider serves its own reviewed models, never a custom one.
    assert.deepEqual(providerHostedProtocols([own, other], host.providerId), ['openai.chat-completions']);
    assert.equal(providerHostedTemplate([own, other], host.providerId, 'openai.chat-completions').deployment.deploymentId, 'invented-own');
    assert.deepEqual(providerHostedProtocols([other], host.providerId), []);
    // A provider with no such row hosts at its reviewed origin, whatever it is.
    assert.deepEqual(providerHostedProtocols([chat], 'invented'), ['openai.chat-completions']);
  });

});

describe('provider-hosted custom models', () => {
  const installed = getInstalledRuntime().compiled.deployments;
  const providers = [...new Set(installed.map((deployment) => deployment.providerId))].sort();
  const hosts = providers.flatMap((providerId) => providerHostedProtocols(installed, providerId).map((protocol) => ({ providerId, protocol })));
  const bindings = [openAiChatDialectBinding(), openAiResponsesDialectBinding(), anthropicMessagesDialectBinding(), googleGenerateContentDialectBinding()];

  it('serves a provider-hosted model on every client API, translating with only the losses every reviewed model on its provider\'s API shares', () => {
    const hostedModels: HostModel[] = hosts.map(({ providerId, protocol }, index) => ({
      baseUrl: providerHostedTemplate(installed, providerId, protocol).deployment.providerApiOrigin,
      declaration: { publicModelId: `hosted/${index}`, upstreamModelId: 'unlisted-upstream-model', protocol, provider: providerId,
        credential: { provider: providerId }, listed: true,
        ...(protocol === 'anthropic.messages' ? { messages: { apiVersion: '2023-06-01', maxOutputTokens: 64 } } : {}) },
    }));
    const authority = compileOperatorAuthority(hostedModels, REGISTRIES, bindings);
    const reasoningParameters: Readonly<Record<string, readonly string[]>> = {
      'openai.chat-completions': ['reasoning.effort'],
      'openai.responses': ['reasoning.effort', 'reasoning.summary', 'reasoning.context'],
      'anthropic.messages': ['reasoning.effort', 'reasoning.mode', 'reasoning.thinking-budget-tokens'],
      'google.generate-content': ['reasoning.thinking-budget-tokens', 'reasoning.include-thoughts'],
    };
    for (const deployment of authority.compiled.deployments) {
      const operation = deployment.operations[0]!;
      const ceiling = ADAPTER_REGISTRY_SNAPSHOT.manifests.find(({ adapterId, adapterVersion }) => (
        adapterId === deployment.adapterManifestRef.adapterId && adapterVersion === deployment.adapterManifestRef.adapterVersion
      ))!.operations.find(({ operationId }) => operationId === operation.operationId)!.behaviorCeiling;
      for (const binding of operation.effectiveBehaviorBindings) {
        if (isOpaqueGoogleToolContinuation(binding)) continue;
        for (const parameter of binding.parameterBindings) {
          assert.ok(reasoningParameters[operation.providerDialectId]?.includes(parameter.parameterId), `${operation.providerDialectId} ${parameter.parameterId}`);
          assert.ok(ceiling.find(({ behaviorContractId }) => behaviorContractId === binding.behaviorContractId)
            ?.parameterBindings.some(({ parameterId, parameterDomainId }) => parameterId === parameter.parameterId && parameterDomainId === parameter.parameterDomainId));
        }
      }
    }
    const key = (decision: { degradationId: string; clientDialectId: string }) => `${decision.clientDialectId} ${decision.degradationId}`;
    for (const [index, { providerId, protocol }] of hosts.entries()) {
      const groups = authority.compiled.deploymentGroups.filter((group) => group.publicModelId === `hosted/${index}`);
      const clients = protocol === 'bedrock.converse' ? ['openai.responses'] : bindings.map((binding) => binding.clientDialectId)
        .filter((client) => client !== 'google.generate-content' || protocol === 'google.generate-content');
      assert.deepEqual(groups.map((group) => group.clientDialectId).sort(), clients.sort(), `${providerId} ${protocol}`);
      const template = providerHostedTemplate(installed, providerId, protocol);
      // Every reviewed model on this API is approved for each loss taken; a loss approved for only some is never taken.
      const siblings = installed.filter((deployment) => deployment.providerId === providerId && deployment.providerApiId === template.deployment.providerApiId)
        .flatMap((deployment) => deployment.operations.filter((operation) => operation.providerDialectId === protocol));
      const shared = providerHostedDegradations(installed, template).map(key);
      for (const operation of siblings) {
        const approved = new Set(operation.fidelityAdmission.degradationDecisions.map(key));
        assert.ok(shared.every((decision) => approved.has(decision)), `${providerId} ${protocol}`);
      }
      for (const group of groups) {
        assert.equal(singleWireOperation(group).providerDialectId, protocol);
        assert.ok(singleWireOperation(group).fidelityAdmission.requestModes.includes('strict'));
        for (const decision of singleWireOperation(group).fidelityAdmission.degradationDecisions) {
          assert.equal(decision.clientDialectId, group.clientDialectId);
          assert.ok(shared.includes(key(decision)), `${providerId} ${protocol}: ${key(decision)}`);
        }
      }
    }
    // A server-URL model stays on its own API.
    const server = compileOperatorAuthority([models[0]!], REGISTRIES, bindings);
    assert.deepEqual(server.compiled.deploymentGroups.map((group) => group.clientDialectId), ['openai.chat-completions']);
    // Some provider model translates with at least one loss, so best effort is reachable.
    assert.ok(authority.compiled.deploymentGroups.some((group) => singleWireOperation(group).fidelityAdmission.requestModes.includes('best_effort')));

    const onChatWithEffort = authority.compiled.deploymentGroups.filter((group) => group.clientDialectId === 'openai.chat-completions'
      && singleWireOperation(group).effectiveBehaviorBindings.some(({ parameterBindings }) => parameterBindings.some(({ parameterId }) => parameterId === 'reasoning.effort')));
    const responses = onChatWithEffort.find((group) => singleWireOperation(group).providerDialectId === 'openai.responses');
    assert.ok(responses);
    const providerOf = (group: (typeof onChatWithEffort)[number]) => authority.deployments.get(group.deploymentIds[0]!)!;
    const implicitCandidate = onChatWithEffort.map(providerOf).find(({ providerId, model }) =>
      providerHostedProtocols(installed, providerId, 'passthrough').includes(model.declaration.protocol));
    assert.ok(implicitCandidate, 'an API with reviewed effort also supports passthrough');
    const { model: implicitModel } = implicitCandidate;
    const implicit = compileOperatorAuthority([implicitModel], REGISTRIES, bindings, { passthrough: {} });
    const implicitOperations = [...implicit.compiled.deployments.flatMap(({ operations }) => operations),
      ...implicit.compiled.deploymentGroups.flatMap(({ operations }) => operations)];
    assert.ok(implicitOperations.every(({ effectiveBehaviorBindings }) =>
      effectiveBehaviorBindings.every(({ parameterBindings }) => parameterBindings.length === 0)));
    const chat = onChatWithEffort.find((group) => singleWireOperation(group).providerDialectId === 'openai.chat-completions'
      && providerOf(group).providerId !== providerOf(responses).providerId)!;
    assert.ok(chat);
    // The default Chat projection carries a Responses target's effort, so both use it.
    assert.equal(responses.projectionContract.projectionContractId, openAiChatDialectBinding().projectionContractId);
    assert.equal(chat.projectionContract.projectionContractId, openAiChatDialectBinding().projectionContractId);
    const publicModelId = 'hosted/combined-effort';
    const combined = compileOperatorAuthority([chat, responses].map((group) => {
      const model = providerOf(group).model;
      return { ...model, declaration: { ...model.declaration, publicModelId } };
    }), REGISTRIES, bindings, { groupHostedProviders: true });
    validateCompiledProviderConfiguration(combined.compiled, combined.capabilityAuthority);
    const alternatives = combined.compiled.deploymentGroups.filter((group) => group.clientDialectId === 'openai.chat-completions');
    assert.equal(alternatives.length, 2);
    for (const alternative of alternatives) {
      assert.equal(alternative.projectionContract.projectionContractId, responses.projectionContract.projectionContractId);
      const original: (typeof alternatives)[number] = singleWireOperation(alternative).providerDialectId === 'openai.responses' ? responses : chat;
      assert.deepEqual(singleWireOperation(alternative).effectiveBehaviorBindings, singleWireOperation(original).effectiveBehaviorBindings);
      assert.deepEqual(singleWireOperation(alternative).fidelityAdmission, singleWireOperation(original).fidelityAdmission);
    }
    const group = combined.compiled.modelGroups?.find((modelGroup) => modelGroup.publicModelId === publicModelId);
    assert.equal(group?.clientDialects.find((dialect) => dialect.clientDialectId === 'openai.chat-completions')?.candidates.length, 2);
  });

  it('refuses a provider-hosted model whose provider already serves that model id, or that borrows another provider\'s key', () => {
    const { providerId, protocol } = hosts[0]!;
    const served = providerHostedTemplate(installed, providerId, protocol).deployment.upstreamModelId;
    const declaration = { publicModelId: 'hosted/refused', protocol, provider: providerId, credential: { provider: providerId }, listed: true,
      ...(protocol === 'anthropic.messages' ? { messages: { apiVersion: '2023-06-01', maxOutputTokens: 64 } } : {}) };
    assert.throws(() => compileOperatorAuthority([{ declaration: { ...declaration, upstreamModelId: served } }], REGISTRIES, bindings), /already serves/u);
    assert.throws(() => compileOperatorAuthority([{ declaration: { ...declaration, upstreamModelId: 'unlisted-upstream-model', credential: { environment: 'AA_OPERATOR_KEY_FIXTURE' } } }], REGISTRIES, bindings),
      /borrows its own provider's key/u);
  });

  it('lets a provider-hosted model opt into image input, and nothing else', () => {
    const { providerId, protocol } = hosts.find((host) => host.protocol === 'openai.chat-completions') ?? hosts[0]!;
    const declaration = { publicModelId: 'hosted/images', upstreamModelId: 'unlisted-upstream-model', protocol, provider: providerId,
      credential: { provider: providerId }, listed: true, inputs: ['image' as const],
      ...(protocol === 'anthropic.messages' ? { messages: { apiVersion: '2023-06-01', maxOutputTokens: 64 } } : {}) };
    const authority = compileOperatorAuthority([{ declaration }], REGISTRIES, bindings);
    const contracts = authority.compiled.deployments[0]!.operations[0]!.effectiveBehaviorBindings.map(({ behaviorContractId }) => behaviorContractId);
    assert.ok(contracts.some((id) => /image-input/u.test(id)), contracts.join(', '));
    assert.ok(!contracts.some((id) => /file-input/u.test(id)), contracts.join(', '));
  });
});
