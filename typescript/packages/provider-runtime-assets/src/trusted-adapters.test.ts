import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { workloadIdentityBindings } from '@tokedex/provider-configuration';
import { anthropic } from '@tokedex/anthropic';
import { test } from 'vitest';
import { FidelityError, type JsonValue } from '@tokedex/core/ir';
import { CompiledBindingError, assertInstalledOperationTuple } from '@tokedex/engine';
import { OPENAI_COMPATIBLE_HOSTS, type OpenAiCompatibleHost } from '@tokedex/openai-compatible';
import type { AuthProfileDefinition, CompiledDeployment } from '@tokedex/provider-configuration/schemas';
import { getAdapterRegistrySnapshot, getCompiledProviderConfiguration } from './compiled-authority.js';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
import { installTrustedAdapters } from './trusted-adapters.js';
import { getInstalledAuthoring } from './installed-authoring.js';
import { REVIEWED_ANTHROPIC_MESSAGES_WIRE } from '../../codecs/src/anthropic/reviewed-anthropic-facts.generated.js';
import { testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { selectGroup, traits } from '../../provider-configuration/src/catalogue-traits.fixtures.js';
import { testCatalogueRegistries } from './trusted-registries.fixtures.js';
import { compiledCustomToolsAsStringFunctions } from '@tokedex/codecs/internal/compiled-request-guard';
import { CLASSIFIED_RESPONSES_CONTROLS } from '@tokedex/provider-configuration/behavior-coverage';
import { createRequestAuthorizerRegistry } from '@tokedex/core/provider-utils';
import { resolveAuthProfile, trustedBinding, workloadIdentityOf } from './trusted-adapters.js';
import { MESSAGES_HOSTS } from '@tokedex/provider-configuration/messages-hosts';
import { RESPONSES_HOSTS, responsesHostAuthProfileId } from '@tokedex/provider-configuration/responses-hosts';
import type { MessagesNativeBlock } from '@tokedex/provider-configuration/native-registry/anthropic-messages';

// A manual-budget Messages deployment: thinking is a budget block, never adaptive or effort.
const MANUAL = selectGroup(testCatalogue(), traits.onProviderApi('anthropic-messages'),
  traits.messagesWire('thinkingBlock', 'accepted'), traits.messagesWire('outputEffort', 'absent')).deployments[0];
const ANTHROPIC = installTrustedAdapters(ADAPTER_REGISTRY_SNAPSHOT, []).get('anthropic.direct');

test('literal trusted bindings retain their installed credential and provider tenant pins', () => {
  const catalogue = testCatalogue();
  const adapter = installTrustedAdapters(ADAPTER_REGISTRY_SNAPSHOT, catalogue.compiled.deployments).get('openai.direct')!;
  const deployment = catalogue.compiled.deployments.find((entry) => entry.trustedImplementationId === 'openai.direct')!;
  const identity = { tenantId: 'production', deployment };
  assert.doesNotThrow(() => adapter.assertBinding(identity));
  for (const reference of ['DATABASE_URL', 'AWS_SECRET_ACCESS_KEY']) {
    assert.throws(() => adapter.assertBinding({ ...identity, deployment: {
      ...deployment, credentialResolverRef: { kind: 'environment', reference },
    } }), /outside this trusted binding/);
  }
  assert.throws(() => adapter.assertBinding({ ...identity, deployment: {
    ...deployment, providerTenantId: 'fixture-unreviewed-account',
  } }), /outside this trusted binding/);
});

test('a tenant can omit a reviewed Batch transport and cannot change its wire binding', () => {
  const catalogue = testCatalogue();
  const deployment = catalogue.compiled.deployments.find((entry) => entry.nativeBatchTransport?.driverId === 'openai-files')!;
  const transport = deployment.nativeBatchTransport!;
  const operation = transport.operations[0]!;
  const adapter = testCatalogueRegistries(catalogue).adapters.get(deployment.trustedImplementationId)!;
  const { nativeBatchTransport: _batch, ...withoutBatch } = deployment;
  const admit = (candidate: CompiledDeployment) => adapter.assertBinding({ tenantId: catalogue.compiled.tenantId, deployment: candidate });
  assert.doesNotThrow(() => admit(withoutBatch));
  for (const change of [
    { driverId: 'xai-files' as const }, { basePath: '/changed' }, { originPolicy: { regionalHostTemplate: 'batch-{region}.fixture.invalid' } },
    { operations: [{ ...operation, fileRequestPath: '/changed' }] },
    { operations: [...transport.operations, { nativeOperationId: 'fixture.new-operation', fileRequestPath: '/fixture' }] },
  ]) {
    assert.throws(() => admit({ ...deployment, nativeBatchTransport: { ...transport, ...change } }), CompiledBindingError);
  }
});

test('a regional Batch binding pins its installed template by value', () => {
  const catalogue = testCatalogue();
  const base = catalogue.compiled.deployments.find((entry) => entry.nativeBatchTransport?.driverId === 'openai-files')!;
  const installed = { ...base, nativeBatchTransport: { ...base.nativeBatchTransport!, driverId: 'xiaomi-files' as const,
    originPolicy: { regionalHostTemplate: 'jobs-{region}.fixture.invalid' } } };
  const adapter = installTrustedAdapters(ADAPTER_REGISTRY_SNAPSHOT, [installed]).get(installed.trustedImplementationId)!;
  const assertBinding = (regionalHostTemplate: string) => adapter.assertBinding({ tenantId: catalogue.compiled.tenantId,
    deployment: { ...installed, nativeBatchTransport: { ...installed.nativeBatchTransport, originPolicy: { regionalHostTemplate } } } });
  assert.doesNotThrow(() => assertBinding(installed.nativeBatchTransport.originPolicy.regionalHostTemplate));
  assert.throws(() => assertBinding('jobs-{region}.other.invalid'), CompiledBindingError);
});

test('trusted semantic execution registration recognizes complete native tuples and rejects installed mismatches', () => {
  const catalogue = testCatalogue();
  const registry = testCatalogueRegistries(catalogue).adapters;
  const recognized = new Set<string>();
  for (const deployment of catalogue.compiled.deployments) {
    const adapter = registry.get(deployment.trustedImplementationId)!;
    for (const operation of deployment.operations) {
      assert.equal(adapter.resolveChatControlApplicability(operation), operation.providerDialectId === 'openai.chat-completions');
      for (const capabilities of [[], ['input.image']]) {
        assert.equal(compiledCustomToolsAsStringFunctions(adapter.resolveRequestGuard({ ...operation, effectiveBehaviorBindings: [] }, capabilities)),
          operation.providerDialectId === 'openai.chat-completions');
      }
      recognized.add(operation.providerDialectId);
      for (const key of ['operationId', 'nativeOperationId', 'requestContractId', 'responseContractId', 'streamContractId', 'replayContractId'] as const) {
        assert.throws(() => adapter.resolveChatControlApplicability({ ...operation, [key]: 'unknown' }), /Unknown semantic execution tuple/);
      }
    }
  }
  assert.deepEqual([...recognized].sort(), ['anthropic.messages', 'google.generate-content', 'openai.chat-completions', 'openai.responses']);
  const snapshot = structuredClone(catalogue.registries.adapter);
  const manifest = snapshot.manifests.find((entry) => entry.trustedImplementationId === 'openai.direct')!;
  const chat = manifest.operations.find((entry) => entry.providerDialectId === 'openai.chat-completions')!;
  chat.providerDialectId = 'openai.responses';
  const deployment = structuredClone(catalogue.compiled.deployments.find((entry) => entry.trustedImplementationId === 'openai.direct'
    && entry.operations.some((operation) => operation.providerDialectId === 'openai.chat-completions'))!);
  const operation = deployment.operations.find((entry) => entry.providerDialectId === 'openai.chat-completions')!;
  operation.providerDialectId = 'openai.responses';
  assert.doesNotThrow(() => assertInstalledOperationTuple(snapshot.manifests, operation));
  assert.throws(() => installTrustedAdapters(snapshot, catalogue.compiled.deployments).get('openai.direct')!.resolveChatControlApplicability(operation), /Unknown semantic execution tuple/);
});

test('a Responses route holds caller controls to its bindings only once it binds a classified Responses control', () => {
  const catalogue = testCatalogue();
  const registry = testCatalogueRegistries(catalogue).adapters;
  const responses = catalogue.compiled.deployments.flatMap((deployment) => deployment.operations
    .filter((operation) => operation.providerDialectId === 'openai.responses').map((operation) => ({ adapter: registry.get(deployment.trustedImplementationId)!, operation })));
  assert.ok(responses.length > 0);
  for (const { adapter, operation } of responses) {
    const bound = { ...operation, effectiveBehaviorBindings: [...operation.effectiveBehaviorBindings,
      { behaviorContractId: CLASSIFIED_RESPONSES_CONTROLS[0]!.behaviorContractId, parameterBindings: [{ parameterId: 'control.honoring', parameterDomainId: 'fixture.control.exact' }] }] };
    assert.equal(adapter.resolveChatControlApplicability(operation), false);
    assert.equal(adapter.resolveChatControlApplicability(bound), true);
    // The Responses encoder carries custom tools natively whatever the route binds.
    assert.equal(compiledCustomToolsAsStringFunctions(adapter.resolveRequestGuard(bound, [])), false);
  }
});

test('compiled Chat raw controls cannot bypass canonical ownership in selected or shadowed bags', () => {
  const catalogue = testCatalogue();
  const installed = testCatalogueRegistries(catalogue).adapters;
  const keys = ['tools', 'tool_choice', 'parallel_tool_calls', 'response_format'];
  const deployments = catalogue.compiled.deployments.filter((deployment) => deployment.operations.some((operation) => operation.providerDialectId === 'openai.chat-completions'));
  assert.ok(deployments.length > 0);
  for (const deployment of deployments) {
    const adapter = installed.get(deployment.trustedImplementationId)!;
    const operation = deployment.operations.find((candidate) => candidate.providerDialectId === 'openai.chat-completions')!;
    for (const capabilities of [[], ['input.image']]) {
      const guard = adapter.resolveRequestGuard(operation, capabilities);
      for (const policy of ['strict', 'best_effort'] as const) {
        for (const value of [null, false, [], {}, 'auto'] as const) {
          const raw = Object.fromEntries(keys.map((key) => [key, value]));
          const other = { [deployment.providerId]: raw, openai: raw };
          const request = {
            model: 'fixture', input: 'text', fidelity: policy,
            toolChoice: 'auto' as const, parallelToolCalls: true,
            text: { format: { type: 'text' as const } },
            extensions: { 'openai.chat': raw }, providerOptions: { other },
          };
          assert.throws(() => guard(request), (error: unknown) => {
            assert.ok(error instanceof FidelityError);
            assert.deepEqual(error.issues.map((issue) => issue.path), [
              ...keys.map((key) => `$.extensions["openai.chat"][${JSON.stringify(key)}]`),
              ...Object.keys(other).flatMap((namespace) => keys.map((key) => `$.providerOptions.other[${JSON.stringify(namespace)}][${JSON.stringify(key)}]`)),
            ].sort());
            return true;
          }, `${deployment.deploymentId}/${policy}/${capabilities.join(',')}`);
        }
      }
      for (const key of keys) {
        assert.throws(() => guard({ model: 'fixture', input: 'text', providerOptions: { other: { [deployment.providerId]: {}, openai: { [key]: null } } } }), FidelityError);
      }
      assert.doesNotThrow(() => guard({ model: 'fixture', input: 'text', providerOptions: { other: { [deployment.providerId]: { unrelated: true } } } }));
    }
  }
});

test('installed compatible custom carrier matches its guard metadata in buffered and streamed egress', async () => {
  const catalogue = testCatalogue();
  const deployment = catalogue.compiled.deployments.find((entry) => entry.trustedImplementationId.endsWith('.openai-compatible'))!;
  assert.ok(deployment);
  const operation = deployment.operations.find((entry) => entry.providerDialectId === 'openai.chat-completions')!;
  const adapter = testCatalogueRegistries(catalogue).adapters.get(deployment.trustedImplementationId)!;
  const guard = adapter.resolveRequestGuard({ ...operation, effectiveBehaviorBindings: [] }, []);
  assert.equal(compiledCustomToolsAsStringFunctions(guard), true);
  const bodies: Record<string, unknown>[] = [];
  const provider = adapter.createProvider({ deployment, operation, capabilityIds: [], requestGuard: guard,
    endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }),
    parameterDomains: catalogue.registries.behaviorContract.parameterDomains, authorize: createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => 'fixture-key' }),
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ error: { message: 'offline refusal' } }, { status: 400 });
    },
  });
  const request = { model: 'fixture', input: 'Call lookup.', fidelity: 'best_effort' as const,
    tools: [{ type: 'custom' as const, name: 'lookup' }], toolChoice: { type: 'custom' as const, name: 'lookup' } };
  const context = { signal: new AbortController().signal, fidelity: { policy: 'best_effort' as const, providerProfileId: provider.profile!.id, fidelity: 'native' as const, degradations: [] } };
  await assert.rejects(() => provider.invoke!(request, context));
  await assert.rejects(async () => {
    for await (const _ of provider.streamEvents!({ ...request, stream: true }, context)) assert.fail('unexpected event');
  });
  assert.equal(bodies.length, 2);
  for (const body of bodies) assert.deepEqual(body['tool_choice'], { type: 'function', function: { name: 'lookup' } });
});

test('compiled Chat factories read documents natively when their reviewed file authority says so', () => {
  const catalogue = testCatalogue();
  const installed = testCatalogueRegistries(catalogue).adapters;
  const pdf = { type: 'input_file' as const, filename: 'report.pdf', source: { type: 'base64' as const, mediaType: 'application/pdf', data: 'JVBERi0=' } };
  const url = { type: 'input_file' as const, source: { type: 'url' as const, url: 'https://example.com/paper' } };
  const request = (part: typeof pdf | typeof url) => ({ model: 'fixture', input: [{ type: 'message' as const, role: 'user' as const, content: [part] }] });
  const documentFetch: typeof fetch = async () => new Response('%PDF-1.4');
  const create = (implementation: (id: string) => boolean, contract: string, fetchDocument?: typeof documentFetch) => {
    const deployment = catalogue.compiled.deployments.find((entry) => implementation(entry.trustedImplementationId)
      && entry.operations.some((operation) => operation.providerDialectId === 'openai.chat-completions'))!;
    const found = deployment.operations.find((candidate) => candidate.providerDialectId === 'openai.chat-completions')!;
    const operation = { ...found, effectiveBehaviorBindings: [
      ...found.effectiveBehaviorBindings.filter((binding) => !binding.behaviorContractId.includes('file-input')),
      { behaviorContractId: contract, parameterBindings: [] },
    ] };
    const adapter = installed.get(deployment.trustedImplementationId)!;
    return adapter.createProvider({
      deployment, operation, capabilityIds: ['input.file'], requestGuard: adapter.resolveRequestGuard(operation, ['input.file']),
      endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }), parameterDomains: catalogue.registries.behaviorContract.parameterDomains,
      authorize: createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => 'fixture-key' }), ...(fetchDocument === undefined ? {} : { documentFetch: fetchDocument }),
    });
  };
  const compatible = (id: string) => id.endsWith('.openai-compatible');
  // A native reader takes a PDF without vision, and a URL only when the Engine can fetch it.
  for (const implementation of [compatible, (id: string) => id === 'openai.direct']) {
    assert.equal(create(implementation, 'behavior.chat.file-input.v1').analyzeRequest!(request(pdf), 'strict').fidelity, 'native');
    assert.equal(create(implementation, 'behavior.chat.file-input.v1').analyzeRequest!(request(url), 'strict').fidelity, 'unsupported');
    assert.equal(create(implementation, 'behavior.chat.file-input.v1', documentFetch).analyzeRequest!(request(url), 'strict').fidelity, 'native');
  }
});

test('compiled Chat factories reject raw controls before buffered or streamed egress', async () => {
  const catalogue = testCatalogue();
  const installed = testCatalogueRegistries(catalogue).adapters;
  for (const deployment of catalogue.compiled.deployments) {
    const operation = deployment.operations.find((candidate) => candidate.providerDialectId === 'openai.chat-completions');
    if (operation === undefined) continue;
    const adapter = installed.get(deployment.trustedImplementationId)!;
    const calls = { credentials: 0, transports: 0 };
    const provider = adapter.createProvider({
      deployment, operation, capabilityIds: ['input.image'],
      endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }),
      requestGuard: adapter.resolveRequestGuard(operation, ['input.image']),
      parameterDomains: catalogue.registries.behaviorContract.parameterDomains,
      authorize: createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => { calls.credentials += 1; return 'fixture-key'; } }),
      fetchImpl: async () => { calls.transports += 1; throw new Error('unexpected transport'); },
    });
    for (const policy of ['strict', 'best_effort'] as const) {
      const context = { signal: new AbortController().signal, fidelity: { policy, providerProfileId: provider.profile!.id, fidelity: 'native' as const, degradations: [] } };
      for (const key of ['tools', 'tool_choice', 'parallel_tool_calls', 'response_format']) {
        const request = { model: 'fixture', input: 'text', fidelity: policy, providerOptions: { other: { [deployment.providerId]: {}, openai: { [key]: null } } } };
        await assert.rejects(() => provider.invoke!(request, context), FidelityError);
        await assert.rejects(async () => {
          for await (const _event of provider.streamEvents!({ ...request, stream: true }, context)) assert.fail('unexpected stream event');
        }, FidelityError);
      }
    }
    assert.deepEqual(calls, { credentials: 0, transports: 0 });
  }
});

test('Anthropic instruction image guards follow wire spelling and last-key collision precedence', () => {
  const catalogue = testCatalogue();
  const deployment = selectGroup(catalogue, traits.onProviderApi('anthropic-messages')).deployments[0]!;
  const guard = testCatalogueRegistries(catalogue).adapters.get(deployment.trustedImplementationId)!.resolveRequestGuard(deployment.operations[0]!, []);
  for (const [spelling, rejects] of [
    [{ mediaType: 'image/png' }, true],
    [{ media_type: 'text/plain', mediaType: 'image/png' }, true],
    [{ mediaType: 'text/plain', media_type: 'image/png' }, true],
    [{ media_type: 'image/png', mediaType: 'text/plain' }, false],
    [{ mediaType: 'image/png', media_type: 'text/plain' }, false],
    [{ mediaTYPE: 'image/png' }, true],
  ] as const) {
    const system = [{ type: 'image', source: { type: 'base64', ...spelling, data: 'RkFLRQ==' } }];
    for (const other of [false, true]) {
      const request = { model: 'fixture', input: 'text', ...(other
        ? { providerOptions: { other: { anthropic: { system } } } }
        : { extensions: { 'anthropic.messages': { system } } }) };
      if (!rejects) assert.doesNotThrow(() => guard(request));
      else assert.throws(() => guard(request), (error: unknown) => {
        assert.ok(error instanceof FidelityError);
        assert.deepEqual(error.issues.map((issue) => issue.path), [other
          ? '$.providerOptions.other["anthropic"]["system"]'
          : '$.extensions["anthropic.messages"]["system"]']);
        return true;
      });
    }
  }
});

test('installed operation guards require selected image authority for raw image carriers', () => {
  const catalogue = testCatalogue();
  const installed = testCatalogueRegistries(catalogue).adapters;
  const cases: readonly [string, string, string, string | undefined, JsonValue, JsonValue][] = [
    ['google.direct', 'google.gemini', 'systemInstruction', 'google', { parts: [{ inlineData: { mimeType: 'image/png', data: 'RkFLRQ==' } }] }, { parts: [{ text: 'ordinary' }] }],
    ['anthropic.direct', 'anthropic.messages', 'system', 'anthropic', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'RkFLRQ==' } }], [{ type: 'text', text: 'ordinary' }]],
    ['openai.direct', 'openai.responses', 'instructions', undefined, [{ role: 'system', content: [{ type: 'input_image', image_url: 'data:image/png;base64,RkFLRQ==' }] }], 'ordinary'],
    ['xai.responses', 'openai.responses', 'instructions', undefined, [{ role: 'system', content: [{ type: 'input_image', image_url: 'data:image/png;base64,RkFLRQ==' }] }], 'ordinary'],
  ];
  for (const [id, namespace, key, other, image, text] of cases) {
    const adapter = installed.get(id)!;
    const deployment = selectGroup(catalogue, traits.onProvider(id === 'xai.responses' ? 'xai' : id.split('.')[0]!), traits.onClientDialect(namespace === 'google.gemini' ? 'google.generate-content' : namespace)).deployments[0]!;
    const operation = deployment.operations.find((candidate) => candidate.providerDialectId === (namespace === 'google.gemini' ? 'google.generate-content' : namespace))!;
    const guard = adapter.resolveRequestGuard({ ...operation, effectiveBehaviorBindings: [] }, []);
    const request = { model: 'fixture', input: 'text', instructions: 'canonical shadows raw', extensions: { [namespace]: { [key]: image } }, ...(other === undefined ? {} : { providerOptions: { other: { [other]: { [key]: image } } } }) };
    assert.throws(() => guard(request), (error: unknown) => {
      assert.ok(error instanceof FidelityError);
      assert.deepEqual(error.issues.map((issue) => issue.path), [
        `$.extensions[${JSON.stringify(namespace)}][${JSON.stringify(key)}]`,
        ...(other === undefined ? [] : [`$.providerOptions.other[${JSON.stringify(other)}][${JSON.stringify(key)}]`]),
      ]);
      return true;
    });
    assert.doesNotThrow(() => guard({ model: 'fixture', input: 'text', extensions: { [namespace]: { [key]: text, unrelated: image } } }));
    if (other !== undefined) assert.doesNotThrow(() => guard({ model: 'fixture', input: 'text', providerOptions: { other: { [other]: { [key]: text, unrelated: image } } } }));
    assert.doesNotThrow(() => guard({ model: 'fixture', input: 'text', extensions: { [namespace]: { [key]: [{ type: 'function_call_output', output: image }] } } }));
    assert.doesNotThrow(() => guard({ model: 'fixture', input: 'text', extensions: { [namespace]: { functionResponse: { response: image } } } }));
    assert.doesNotThrow(() => adapter.resolveRequestGuard(operation, ['input.image'])(request));
    for (const capabilities of [[], ['input.image']]) {
      assert.throws(() => adapter.resolveRequestGuard({ ...operation, responseContractId: 'uninstalled' }, capabilities), CompiledBindingError);
      assert.throws(() => adapter.resolveRequestGuard({ ...operation, nativeOperationId: 'uninstalled' }, capabilities), CompiledBindingError);
      assert.throws(() => adapter.resolveRequestGuard({ ...operation, requestContractId: 'uninstalled' }, capabilities), CompiledBindingError);
      assert.throws(() => adapter.resolveRequestGuard({ ...operation, streamContractId: 'uninstalled' }, capabilities), CompiledBindingError);
      assert.throws(() => adapter.resolveRequestGuard({ ...operation, replayContractId: 'uninstalled' }, capabilities), CompiledBindingError);
    }
  }
  const chat = selectGroup(catalogue, traits.onProvider('openai'), traits.onClientDialect('openai.chat-completions')).deployments[0]!;
  const chatOperation = chat.operations.find((operation) => operation.providerDialectId === 'openai.chat-completions')!;
  assert.doesNotThrow(() => installed.get('openai.direct')!.resolveRequestGuard(chatOperation, [])({ model: 'fixture', input: 'text', extensions: { 'openai.responses': { instructions: cases[2]![4] } } }));
});

test('installed operation guards require selected file authority for raw document carriers, independently of image authority', () => {
  const catalogue = testCatalogue();
  const installed = testCatalogueRegistries(catalogue).adapters;
  const pdf = 'data:application/pdf;base64,JVBERi0=';
  const cases: readonly [string, string, string, JsonValue][] = [
    ['google.direct', 'google.gemini', 'systemInstruction', { parts: [{ inlineData: { mimeType: 'application/pdf', data: 'JVBERi0=' } }] }],
    ['anthropic.direct', 'anthropic.messages', 'system', [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } }]],
    ['anthropic.direct', 'anthropic.messages', 'system', [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'ordinary' } }]],
    ['openai.direct', 'openai.responses', 'instructions', [{ role: 'system', content: [{ type: 'input_file', file_data: pdf }] }]],
    ['openai.direct', 'openai.responses', 'prompt', { id: 'pmpt_offline', variables: { report: { type: 'input_file', file_data: pdf } } }],
  ];
  for (const [id, namespace, key, file] of cases) {
    const dialect = namespace === 'google.gemini' ? 'google.generate-content' : namespace;
    const deployment = selectGroup(catalogue, traits.onProvider(id.split('.')[0]!), traits.onClientDialect(dialect)).deployments[0]!;
    const operation = deployment.operations.find((candidate) => candidate.providerDialectId === dialect)!;
    const request = { model: 'fixture', input: 'text', extensions: { [namespace]: { [key]: file } } };
    for (const capabilities of [[], ['input.image']]) {
      assert.throws(() => installed.get(id)!.resolveRequestGuard({ ...operation, effectiveBehaviorBindings: [] }, capabilities)(request), FidelityError, `${id}/${key}/${capabilities}`);
    }
    for (const capabilities of [['input.file'], ['input.file', 'input.image']]) {
      assert.doesNotThrow(() => installed.get(id)!.resolveRequestGuard(operation, capabilities)(request), `${id}/${key}/${capabilities}`);
    }
  }
  // An audio or image part declaring a document MIME carries a file; genuine audio and images do not.
  const responses = selectGroup(catalogue, traits.onProvider('openai'), traits.onClientDialect('openai.responses')).deployments[0]!
    .operations.find((candidate) => candidate.providerDialectId === 'openai.responses')!;
  const guard = (key: string, value: JsonValue, capabilities: readonly string[]) => () => installed.get('openai.direct')!
    .resolveRequestGuard({ ...responses, effectiveBehaviorBindings: [] }, capabilities)({ model: 'fixture', input: 'text', extensions: { 'openai.responses': { [key]: value } } });
  const instructions = (part: JsonValue): JsonValue => [{ role: 'user', content: [part] }];
  const variable = (part: JsonValue): JsonValue => ({ id: 'pmpt_offline', variables: { report: part } });
  for (const [key, value] of [
    ['instructions', instructions({ type: 'input_audio', input_audio: { data: 'JVBERi0=', format: 'application/pdf' } })],
    ['prompt', variable({ type: 'input_image', image_url: pdf })],
    ['prompt', variable({ type: 'input_image', file_data: 'JVBERi0=', media_type: 'application/pdf' })],
  ] as const) {
    assert.throws(guard(key, value, ['input.image']), FidelityError, `${key} ${JSON.stringify(value)}`);
    assert.doesNotThrow(guard(key, value, ['input.file', 'input.image']), `${key} ${JSON.stringify(value)}`);
  }
  assert.doesNotThrow(guard('instructions', instructions({ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }), ['input.audio']));
  assert.doesNotThrow(guard('prompt', variable({ type: 'input_image', image_url: 'data:image/png;base64,iVBORw==' }), ['input.image']));
});

test('installed operation guards require selected audio and video authority for raw media carriers', () => {
  const catalogue = testCatalogue();
  const installed = testCatalogueRegistries(catalogue).adapters;
  const cases: readonly [string, string, string, 'audio' | 'video', JsonValue][] = [
    ['google.direct', 'google.gemini', 'systemInstruction', 'audio', { parts: [{ inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } }] }],
    ['google.direct', 'google.gemini', 'system_instruction', 'video', { parts: [{ file_data: { mime_type: 'video/mp4', file_uri: 'https://files.test/clip.mp4' } }] }],
    ['anthropic.direct', 'anthropic.messages', 'system', 'audio', [{ type: 'document', source: { type: 'base64', media_type: 'audio/mpeg', data: 'SUQz' } }]],
    ['anthropic.direct', 'anthropic.messages', 'system', 'video', [{ type: 'image', source: { type: 'base64', mediaType: 'video/mp4', data: 'AAAA' } }]],
    ['openai.direct', 'openai.responses', 'instructions', 'audio', [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }] }]],
    ['openai.direct', 'openai.responses', 'instructions', 'video', [{ role: 'user', content: [{ type: 'input_file', file_data: 'data:video/mp4;base64,AAAA' }] }]],
    ['openai.direct', 'openai.responses', 'prompt', 'audio', { id: 'pmpt_offline', variables: { clip: { type: 'input_file', file_url: 'https://files.test/clip', media_type: 'audio/ogg' } } }],
    ['xai.responses', 'openai.responses', 'instructions', 'audio', [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'mp3' } }] }]],
    // xAI's native inline file: bare base64 beside `mime_type`.
    ['xai.responses', 'openai.responses', 'instructions', 'audio', [{ role: 'user', content: [{ type: 'input_file', file_data: 'UklGRg==', mime_type: 'audio/wav' }] }]],
    ['xai.responses', 'openai.responses', 'instructions', 'video', [{ role: 'user', content: [{ type: 'input_file', file_data: 'AAAA', mime_type: 'video/mp4' }] }]],
  ];
  for (const [id, namespace, key, modality, media] of cases) {
    const dialect = namespace === 'google.gemini' ? 'google.generate-content' : namespace;
    const deployment = selectGroup(catalogue, traits.onProvider(id === 'xai.responses' ? 'xai' : id.split('.')[0]!), traits.onClientDialect(dialect)).deployments[0]!;
    const operation = deployment.operations.find((candidate) => candidate.providerDialectId === dialect)!;
    const request = { model: 'fixture', input: 'text', extensions: { [namespace]: { [key]: media } } };
    const other = modality === 'audio' ? 'input.video' : 'input.audio';
    // Image and file authority, or the other medium's, do not admit it.
    for (const capabilities of [[], ['input.file', 'input.image'], ['input.file', 'input.image', other]]) {
      assert.throws(() => installed.get(id)!.resolveRequestGuard({ ...operation, effectiveBehaviorBindings: [] }, capabilities)(request), FidelityError, `${id}/${key}/${capabilities}`);
    }
    for (const capabilities of [[`input.${modality}`, 'input.file', 'input.image'], ['input.audio', 'input.file', 'input.image', 'input.video']]) {
      assert.doesNotThrow(() => installed.get(id)!.resolveRequestGuard(operation, capabilities)(request), `${id}/${key}/${capabilities}`);
    }
  }
  // A Gemini part that names no type is of unknown type: image and file authority admit it, and audio and video authority are not needed.
  const gemini = selectGroup(catalogue, traits.onProvider('google'), traits.onClientDialect('google.generate-content')).deployments[0]!
    .operations.find((candidate) => candidate.providerDialectId === 'google.generate-content')!;
  for (const part of [{ fileData: { fileUri: 'https://files.test/unknown' } }, { file_data: { file_uri: 'https://files.test/unknown' } }, { inlineData: { data: 'AAAA' } }]) {
    const request = { model: 'fixture', input: 'text', extensions: { 'google.gemini': { systemInstruction: { parts: [part] } } } };
    assert.doesNotThrow(() => installed.get('google.direct')!.resolveRequestGuard(gemini, ['input.file', 'input.image'])(request), JSON.stringify(part));
    assert.throws(() => installed.get('google.direct')!.resolveRequestGuard(gemini, ['input.audio', 'input.file', 'input.video'])(request), FidelityError, JSON.stringify(part));
  }
});

function construct(deployment: CompiledDeployment, fetchImpl?: typeof fetch, credential = () => 'k') {
  assert.ok(ANTHROPIC !== undefined);
  const [operation] = deployment.operations;
  assert.ok(operation !== undefined);
  return ANTHROPIC.createProvider({ deployment, endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }), operation, capabilityIds: [], requestGuard: ANTHROPIC.resolveRequestGuard(operation, []), parameterDomains: [], authorize: createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: credential }), ...(fetchImpl === undefined ? {} : { fetchImpl }) });
}

test('the compiled Anthropic factory refuses a deployment with no reviewed Messages wire record', () => {
  assert.ok(MANUAL !== undefined);
  const { native: _wire, ...unreviewed } = MANUAL;
  assert.throws(
    () => construct(unreviewed),
    (error: unknown) => error instanceof CompiledBindingError && /has no reviewed Messages wire record/u.test(error.message),
  );
});

test('the compiled Anthropic factory encodes a renamed deployment from its reviewed record', async () => {
  assert.ok(MANUAL !== undefined);
  const bodies: Record<string, unknown>[] = [];
  const provider = construct({ ...MANUAL, upstreamModelId: 'private-renamed-deployment' }, async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({
      id: 'msg_renamed', type: 'message', role: 'assistant', model: 'private-renamed-deployment',
      content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    });
  });
  await provider.invoke!(
    { model: 'private-renamed-deployment', input: 'Reason.', maxOutputTokens: 8192, reasoning: { effort: 'medium' } },
    {
      signal: new AbortController().signal,
      fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
    },
  );
  assert.deepEqual(bodies[0]?.['thinking'], { type: 'enabled', budget_tokens: 4096 });
  assert.equal(bodies[0]?.['output_config'], undefined);
});

test('the compiled Messages factory refuses another native adapter discriminant', () => {
  assert.ok(MANUAL !== undefined);
  const forged = structuredClone(MANUAL); Object.assign(forged.native!, { adapterId: 'openai.responses' });
  assert.throws(() => construct(forged), (error: unknown) => error instanceof CompiledBindingError && /has no reviewed Messages wire record/.test(error.message));
});

test('every reviewed Messages deployment encodes the same bytes as the direct SDK wire table', async () => {
  const deployments = [...new Map(COMPILED_PROVIDER_CONFIGURATION.deployments.filter((entry) => entry.native?.adapterId === 'anthropic.messages').map((entry) => [entry.upstreamModelId, entry])).values()];
  assert.deepEqual(deployments.map((entry) => entry.upstreamModelId).sort(), [...REVIEWED_ANTHROPIC_MESSAGES_WIRE.keys()].sort());
  for (const deployment of deployments) {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      bodies.push(String(init?.body));
      return Response.json({ id: 'msg_fixture', type: 'message', role: 'assistant', model: deployment.upstreamModelId, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
    };
    const compiled = construct(deployment, fetchImpl);
    assert.ok(deployment.limits.maxOutputTokens !== undefined);
    const direct = anthropic({ apiKey: 'k', baseUrl: deployment.providerApiOrigin, maxOutputTokens: deployment.limits.maxOutputTokens, fetch: fetchImpl });
    const request = { model: deployment.upstreamModelId, input: [{ type: 'message' as const, role: 'user' as const, content: 'One.' }, { type: 'message' as const, role: 'system' as const, content: 'Rule.' }, { type: 'message' as const, role: 'user' as const, content: 'Two.' }], maxOutputTokens: 8192, reasoning: { effort: 'medium' as const } };
    for (const provider of [direct, compiled]) await provider.invoke!(request, { signal: new AbortController().signal, fidelity: { policy: 'best_effort', providerProfileId: provider.profile!.id, fidelity: 'native', degradations: [] } });
    assert.equal(bodies.length, 2, deployment.upstreamModelId);
    assert.equal(bodies[1], bodies[0], deployment.upstreamModelId);
    const body = JSON.parse(bodies[1]!) as Record<string, unknown>;
    if ((deployment.native as MessagesNativeBlock).messagesWire.outputEffort === 'absent') assert.deepEqual(body['thinking'], { type: 'enabled', budget_tokens: 4096 });
    else assert.deepEqual(body['output_config'], { effort: 'medium' });
    if ((deployment.native as MessagesNativeBlock).messagesWire.disabledThinking === 'refused') {
      bodies.length = 0;
      for (const provider of [direct, compiled]) await assert.rejects(() => provider.invoke!({ ...request, reasoning: { effort: 'none' } }, { signal: new AbortController().signal, fidelity: { policy: 'best_effort', providerProfileId: provider.profile!.id, fidelity: 'native', degradations: [] } }), /turning thinking off/);
      assert.equal(bodies.length, 0);
    }
  }
});

test('the trusted Messages factory refuses malformed registered native blocks before credentials or transport', () => {
  assert.ok(MANUAL !== undefined);
  for (const kind of ['native-extra', 'wire-extra', 'bad-enum', 'wire-missing', 'field-missing'] as const) {
    const deployment = structuredClone(MANUAL), native = deployment.native as MessagesNativeBlock;
    if (kind === 'native-extra') Object.assign(native, { unreviewed: true });
    if (kind === 'wire-extra') Object.assign(native.messagesWire, { unreviewed: true });
    if (kind === 'bad-enum') Object.assign(native.messagesWire, { disabledThinking: 'nonsense' });
    if (kind === 'wire-missing') Reflect.deleteProperty(native, 'messagesWire');
    if (kind === 'field-missing') Reflect.deleteProperty(native.messagesWire, 'disabledThinking');
    const calls = { credentials: 0, transports: 0 };
    assert.throws(() => construct(deployment, async () => { calls.transports += 1; throw new Error('transport reached'); }, () => { calls.credentials += 1; return 'fixture-key'; }), (error: unknown) => error instanceof CompiledBindingError && /invalid Messages native block/.test(error.message), kind);
    assert.deepEqual(calls, { credentials: 0, transports: 0 }, kind);
  }
});

test('installs an OpenAI-compatible implementation only for a host with a reviewed row, bound to that row', () => {
  const installed = installTrustedAdapters(ADAPTER_REGISTRY_SNAPSHOT, COMPILED_PROVIDER_CONFIGURATION.deployments);
  const compatible = ADAPTER_REGISTRY_SNAPSHOT.manifests.filter((manifest) => manifest.trustedImplementationId.endsWith('.openai-compatible'));
  const rowIds = OPENAI_COMPATIBLE_HOSTS.map((host) => `${host.providerId}.openai-compatible`);
  assert.ok(compatible.length > 0);
  for (const { trustedImplementationId } of compatible) {
    assert.ok(rowIds.includes(trustedImplementationId), trustedImplementationId);
    assert.notEqual(installed.get(trustedImplementationId), undefined, trustedImplementationId);
  }
  for (const host of OPENAI_COMPATIBLE_HOSTS) {
    const trustedImplementationId = `${host.providerId}.openai-compatible`;
    const implementation = installed.get(trustedImplementationId);
    if (!compatible.some((manifest) => manifest.trustedImplementationId === trustedImplementationId)) {
      assert.equal(implementation, undefined, host.providerId);
      continue;
    }
    assert.equal(host.catalogueAdmission, true, `transport-only ${host.providerId} has a shipped manifest`);
    assert.ok(implementation !== undefined, host.providerId);
    assert.equal(implementation.providerId, host.providerId);
    // An admitted host ships its manifest before the catalogue holds an offering on it, and
    // keeps it once its provider serves only through another API; its binding is checked once a deployment uses it.
    const deployment = COMPILED_PROVIDER_CONFIGURATION.deployments.find((candidate) => candidate.trustedImplementationId === trustedImplementationId);
    if (deployment === undefined) continue;
    assert.doesNotThrow(() => implementation.assertBinding({ tenantId: 'production', deployment }));
    assert.throws(() => implementation.assertBinding({ tenantId: 'production', deployment: { ...deployment, providerApiOrigin: `${host.origin}/other` } }), CompiledBindingError);
  }
  // A transport-only host reaches no shipped deployment, so no Group or ModelGroup either. Its
  // deployments would be its own implementation's, at its own origin; its provider may still ship
  // through another reviewed ProviderAPI (Bedrock's Mantle row, beside InvokeModel Messages).
  const transportOnly = OPENAI_COMPATIBLE_HOSTS.filter((host) => !host.catalogueAdmission);
  const deployments = new Map(COMPILED_PROVIDER_CONFIGURATION.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  assert.deepEqual([...deployments.values()].filter((deployment) => transportOnly.some((host) =>
    deployment.trustedImplementationId === `${host.providerId}.openai-compatible` || deployment.providerApiOrigin === host.origin))
    .map((deployment) => deployment.deploymentId), []);
  const groupIds = new Set(COMPILED_PROVIDER_CONFIGURATION.deploymentGroups.map((group) => group.groupId));
  for (const group of COMPILED_PROVIDER_CONFIGURATION.deploymentGroups) for (const id of group.deploymentIds) assert.ok(deployments.has(id), `${group.groupId}: ${id}`);
  for (const modelGroup of COMPILED_PROVIDER_CONFIGURATION.modelGroups ?? []) {
    for (const dialect of modelGroup.clientDialects) for (const candidate of dialect.candidates) assert.ok(groupIds.has(candidate.groupId), candidate.groupId);
  }
  const [manifest] = compatible;
  assert.ok(manifest !== undefined);
  const unreviewed = installTrustedAdapters({ ...ADAPTER_REGISTRY_SNAPSHOT, manifests: [{ ...manifest, trustedImplementationId: 'unreviewed.openai-compatible' }] }, []);
  assert.equal(unreviewed.get('unreviewed.openai-compatible'), undefined);
});

test('a transport-only host reaches no shipped provider, ProviderApi, account, deployment or adapter manifest', () => {
  const { catalogue, tenantConfiguration } = getInstalledAuthoring();
  for (const host of OPENAI_COMPATIBLE_HOSTS.filter((row) => !row.catalogueAdmission)) {
    // A provider that ships through another reviewed ProviderAPI (Bedrock's InvokeModel Messages
    // beside its transport-only Mantle row) keeps its provider, account and credential; the row's
    // own origin and implementation still reach nothing.
    const elsewhere = catalogue.providerApis.some((api) => api.providerId === host.providerId && api.origin !== host.origin);
    const ours = (entry: { readonly providerId: string }) => !elsewhere && entry.providerId === host.providerId;
    const credential = (reference: string) => !elsewhere && reference === host.credential;
    assert.deepEqual(catalogue.providers.filter(ours), [], host.providerId);
    assert.deepEqual(catalogue.providerApis.filter((api) => ours(api) || api.origin === host.origin), [], host.providerId);
    assert.deepEqual(tenantConfiguration.providerTenants.filter((tenant) => ours(tenant) || credential(tenant.credentialResolverRef.reference)), [], host.providerId);
    assert.deepEqual(COMPILED_PROVIDER_CONFIGURATION.deployments.filter((deployment) => ours(deployment)
      || deployment.trustedImplementationId === `${host.providerId}.openai-compatible`
      || deployment.providerApiOrigin === host.origin
      || credential(deployment.credentialResolverRef.reference)).map((deployment) => deployment.deploymentId), [], host.providerId);
    assert.deepEqual(ADAPTER_REGISTRY_SNAPSHOT.manifests.filter((manifest) => manifest.trustedImplementationId === `${host.providerId}.openai-compatible`), [], host.providerId);
  }
});

test('every reviewed host binds a synthetic deployment without requiring shipped offerings', () => {
  const catalogue = testCatalogue();
  const template = selectGroup(catalogue, traits.onProvider('deepinfra')).deployments[0];
  assert.ok(template !== undefined);
  const manifest = catalogue.registries.adapter.manifests.find((entry) => entry.trustedImplementationId === template.trustedImplementationId);
  assert.ok(manifest !== undefined);
  for (const host of OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]) {
    const implementationId = `${host.providerId}.openai-compatible`;
    const adapterId = `${host.providerId}.chat-completions`;
    // A signing row's profile id names its kind; every other row's is its bearer profile.
    const authProfileId = host.authProfile === undefined ? `${host.providerId}.bearer` : `${host.providerId}.${host.authProfile.type}`;
    const { nativeBatchTransport: _batch, ...realtime } = template;
    const deployment: CompiledDeployment = {
      ...realtime,
      deploymentId: `${host.providerId}-fixture-deployment`,
      endpointId: `${host.providerId}-fixture-endpoint`,
      providerId: host.providerId,
      providerApiId: adapterId,
      providerApiOrigin: host.origin,
      adapterManifestRef: { ...template.adapterManifestRef, adapterId },
      trustedImplementationId: implementationId,
      providerTenantId: `${host.providerId}-default`,
      credentialResolverRef: { kind: 'environment' as const, reference: host.credential },
      operations: template.operations.map((operation) => ({ ...operation, authProfileId })),
      // A templated row serves only its own template, with its own slot references.
      ...(host.slots === undefined ? {} : { slots: host.slots, slotResolverRefs: host.slotResolverRefs }),
    };
    // A templated row's deployment is its reviewed template, so it is installed as one.
    const implementation = installTrustedAdapters({
      ...catalogue.registries.adapter,
      manifests: [{ ...manifest, adapterId, trustedImplementationId: implementationId, operations: manifest.operations.map((operation) => ({ ...operation, authProfileId })) }],
    }, host.slots === undefined ? [] : [deployment]).get(implementationId);
    assert.ok(implementation !== undefined, host.providerId);
    assert.equal(implementation.providerId, host.providerId);
    assert.doesNotThrow(() => implementation.assertBinding({ tenantId: 'production', deployment }), host.providerId);
    assert.throws(() => implementation.assertBinding({ tenantId: 'production', deployment: { ...deployment, providerApiOrigin: `${host.origin}/other` } }), CompiledBindingError);
    if (host.authProfile !== undefined) {
      const bearer = { ...deployment, operations: deployment.operations.map((operation) => ({ ...operation, authProfileId: `${host.providerId}.bearer` })) };
      assert.throws(() => implementation.assertBinding({ tenantId: 'production', deployment: bearer }), CompiledBindingError, `${host.providerId}: never a bearer key`);
    }
  }
});

test("no other host reads Snowflake's key or user as a slot or a signing companion", () => {
  const catalogue = testCatalogue();
  const template = selectGroup(catalogue, traits.onProvider('deepinfra')).deployments[0];
  assert.ok(template !== undefined);
  const manifest = catalogue.registries.adapter.manifests.find((entry) => entry.trustedImplementationId === template.trustedImplementationId);
  assert.ok(manifest !== undefined);
  // A slotted bearer row, whose slots and companions no row profile pins.
  const host = (OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]).find((row) => row.slots !== undefined && row.authProfile === undefined)!;
  const implementationId = `${host.providerId}.openai-compatible`;
  const adapterId = `${host.providerId}.chat-completions`;
  const { nativeBatchTransport: _batch, ...realtime } = template;
  const base: CompiledDeployment = {
    ...realtime, deploymentId: `${host.providerId}-fixture-deployment`, endpointId: `${host.providerId}-fixture-endpoint`, providerId: host.providerId,
    providerApiId: adapterId, providerApiOrigin: host.origin, adapterManifestRef: { ...template.adapterManifestRef, adapterId }, trustedImplementationId: implementationId,
    providerTenantId: `${host.providerId}-default`, credentialResolverRef: { kind: 'environment' as const, reference: host.credential },
    operations: template.operations.map((operation) => ({ ...operation, authProfileId: `${host.providerId}.bearer` })),
    slots: host.slots, slotResolverRefs: host.slotResolverRefs,
  };
  const slot = Object.keys(host.slots!)[0]!;
  const sigv4 = (reference: string): AuthProfileDefinition => ({ type: 'aws-sigv4', service: 'fixture-service', accessKeyIdReference: reference });
  for (const name of ['SNOWFLAKE_PRIVATE_KEY', 'SNOWFLAKE_USER']) {
    for (const [label, deployment] of [
      ['a slot', { ...base, slotResolverRefs: { ...host.slotResolverRefs, [slot]: { kind: 'environment' as const, reference: name } } }],
      ['a SigV4 companion', { ...base, operations: base.operations.map((operation) => ({ ...operation, authProfile: sigv4(name) })) }],
    ] as const) {
      // Installed as its own reviewed template, so only the reservation refuses it.
      const implementation = installTrustedAdapters({
        ...catalogue.registries.adapter,
        manifests: [{ ...manifest, adapterId, trustedImplementationId: implementationId, operations: manifest.operations.map((operation) => ({ ...operation, authProfileId: `${host.providerId}.bearer` })) }],
      }, [deployment]).get(implementationId)!;
      assert.throws(() => implementation.assertBinding({ tenantId: 'production', deployment }), CompiledBindingError, `${name} as ${label}`);
    }
  }
});

test('each Messages host binding is its reviewed host row, field for field', () => {
  assert.ok(MESSAGES_HOSTS.length > 0);
  for (const host of MESSAGES_HOSTS) {
    assert.deepEqual(trustedBinding(host.implementationId), {
      providerId: host.providerId, origin: host.origin, providerTenantId: host.providerTenantId, credential: host.credential,
    }, host.implementationId);
  }
});

test('every Responses host row serves OpenAI\'s Responses client on its own account, refusing any other, and a bearer row sends its key to <origin>/v1/responses', async () => {
  const catalogue = testCatalogue();
  const template = selectGroup(catalogue, traits.onProviderApi('openai-responses')).deployments[0];
  assert.ok(template !== undefined);
  const manifest = catalogue.registries.adapter.manifests.find((entry) => entry.adapterId === template.adapterManifestRef.adapterId);
  assert.ok(manifest !== undefined);
  assert.ok(RESPONSES_HOSTS.some((host) => host.authProfiles === undefined), 'a bearer row is exercised');
  for (const host of RESPONSES_HOSTS) {
    assert.deepEqual(trustedBinding(host.implementationId), {
      providerId: host.providerId, origin: host.origin, providerTenantId: host.providerTenantId, credential: host.credential,
    }, host.implementationId);
    const authProfileId = responsesHostAuthProfileId(host);
    const { nativeBatchTransport: _batch, ...realtime } = template;
    const deployment: CompiledDeployment = {
      ...realtime,
      deploymentId: `${host.providerId}-responses-fixture-deployment`,
      endpointId: `${host.providerId}-responses-fixture-endpoint`,
      providerId: host.providerId,
      providerApiId: host.providerApiId,
      providerApiOrigin: host.origin,
      adapterManifestRef: { ...template.adapterManifestRef, adapterId: host.implementationId },
      trustedImplementationId: host.implementationId,
      providerTenantId: host.providerTenantId,
      credentialResolverRef: { kind: 'environment' as const, reference: host.credential },
      operations: template.operations.map((operation) => ({ ...operation, authProfileId, effectiveBehaviorBindings: operation.effectiveBehaviorBindings.filter((binding) => !binding.behaviorContractId.includes('explicit-cache')) })),
      ...(host.slots === undefined ? {} : { slots: host.slots, slotResolverRefs: host.slotResolverRefs }),
    };
    const implementation = installTrustedAdapters({
      ...catalogue.registries.adapter,
      manifests: [{ ...manifest, adapterId: host.implementationId, trustedImplementationId: host.implementationId, operations: manifest.operations.map((operation) => ({ ...operation, authProfileId })) }],
    }, host.slots === undefined ? [] : [deployment]).get(host.implementationId);
    assert.ok(implementation !== undefined, host.implementationId);
    assert.equal(implementation.providerId, host.providerId);
    assert.doesNotThrow(() => implementation.assertBinding({ tenantId: 'production', deployment }), host.implementationId);
    for (const forged of [
      { providerApiOrigin: 'https://api.openai.com' },
      { credentialResolverRef: { kind: 'environment' as const, reference: 'OPENAI_API_KEY' } },
      // An installed template admits its account's own tenant; an untemplated row admits only its row's.
      ...(host.slots === undefined ? [{ providerTenantId: 'openai-default' }] : []),
    ]) {
      assert.throws(() => implementation.assertBinding({ tenantId: 'production', deployment: { ...deployment, ...forged } }), CompiledBindingError, `${host.implementationId} ${JSON.stringify(forged)}`);
    }
    if (host.authProfiles !== undefined) continue;
    const [operation] = deployment.operations;
    assert.ok(operation !== undefined);
    const sent: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const provider = implementation.createProvider({
      deployment, operation, capabilityIds: [], parameterDomains: [],
      endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }),
      requestGuard: implementation.resolveRequestGuard(operation, []),
      authorize: createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => 'fixture-host-key' }),
      fetchImpl: async (input, init) => {
        sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return Response.json({
          id: 'resp_fixture', object: 'response', created_at: 1, model: deployment.upstreamModelId, status: 'completed',
          output: [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        });
      },
    });
    await provider.invoke!(
      { model: deployment.upstreamModelId, input: 'Hello.', maxOutputTokens: 64 },
      { signal: new AbortController().signal, fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] } },
    );
    assert.deepEqual(sent.map((request) => request.url), [`${host.origin}/v1/responses`], host.implementationId);
    assert.equal(sent[0]!.headers.get('authorization'), 'Bearer fixture-host-key', host.implementationId);
    assert.equal(sent[0]!.body.previous_response_id, undefined, host.implementationId);
  }
});

test('only a Responses host row that streams text without logprobs gets a decoder that reads them as none', async () => {
  const catalogue = testCatalogue();
  const template = selectGroup(catalogue, traits.onProviderApi('openai-responses')).deployments[0];
  assert.ok(template !== undefined);
  const manifest = catalogue.registries.adapter.manifests.find((entry) => entry.adapterId === template.adapterManifestRef.adapterId);
  assert.ok(manifest !== undefined);
  const bearerHosts = RESPONSES_HOSTS.filter((host) => host.authProfiles === undefined && host.slots === undefined);
  assert.ok(bearerHosts.some((host) => host.streamsTextWithoutLogprobs === true), 'a row with the fact is exercised');
  assert.ok(bearerHosts.some((host) => host.streamsTextWithoutLogprobs !== true), 'a row without the fact is exercised');
  // A text answer whose delta and done events carry no logprobs, as Upstage streams it.
  const frames = [
    { type: 'response.created', response: { object: 'response', id: 'resp_fixture', created_at: 1, model: 'fixture', status: 'in_progress', output: [], usage: null } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', output_index: 0, item_id: 'msg_fixture', content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_fixture', content_index: 0, delta: 'ok' },
    { type: 'response.output_text.done', output_index: 0, item_id: 'msg_fixture', content_index: 0, text: 'ok' },
    { type: 'response.content_part.done', output_index: 0, item_id: 'msg_fixture', content_index: 0, part: { type: 'output_text', text: 'ok', annotations: [] } },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] } },
    { type: 'response.completed', response: { object: 'response', id: 'resp_fixture', created_at: 1, model: 'fixture', status: 'completed', output: [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  const sse = frames.map((frame, index) => `event: ${frame.type}\ndata: ${JSON.stringify({ ...frame, sequence_number: index })}\n\n`).join('');
  for (const host of bearerHosts) {
    const authProfileId = responsesHostAuthProfileId(host);
    const { nativeBatchTransport: _batch, ...realtime } = template;
    const deployment: CompiledDeployment = {
      ...realtime,
      deploymentId: `${host.providerId}-responses-fixture-deployment`,
      endpointId: `${host.providerId}-responses-fixture-endpoint`,
      providerId: host.providerId,
      providerApiId: host.providerApiId,
      providerApiOrigin: host.origin,
      adapterManifestRef: { ...template.adapterManifestRef, adapterId: host.implementationId },
      trustedImplementationId: host.implementationId,
      providerTenantId: host.providerTenantId,
      credentialResolverRef: { kind: 'environment' as const, reference: host.credential },
      operations: template.operations.map((operation) => ({ ...operation, authProfileId, effectiveBehaviorBindings: operation.effectiveBehaviorBindings.filter((binding) => !binding.behaviorContractId.includes('explicit-cache')) })),
    };
    const implementation = installTrustedAdapters({
      ...catalogue.registries.adapter,
      manifests: [{ ...manifest, adapterId: host.implementationId, trustedImplementationId: host.implementationId, operations: manifest.operations.map((operation) => ({ ...operation, authProfileId })) }],
    }, []).get(host.implementationId);
    assert.ok(implementation !== undefined, host.implementationId);
    const [operation] = deployment.operations;
    assert.ok(operation !== undefined);
    const provider = implementation.createProvider({
      deployment, operation, capabilityIds: [], parameterDomains: [],
      endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }),
      requestGuard: implementation.resolveRequestGuard(operation, []),
      authorize: createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => 'fixture-host-key' }),
      fetchImpl: async () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } }),
    });
    const drain = async () => {
      const types: string[] = [];
      for await (const event of provider.streamEvents!(
        { model: deployment.upstreamModelId, input: 'Hello.', maxOutputTokens: 64, stream: true },
        { signal: new AbortController().signal, fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] } },
      )) types.push(event.event.type);
      return types;
    };
    if (host.streamsTextWithoutLogprobs === true) assert.ok((await drain()).includes('response.completed'), host.implementationId);
    else await assert.rejects(drain(), Error, host.implementationId);
  }
});

test('the MiniMax Messages binding serves the Anthropic client at its own origin, account and key', async () => {
  const catalogue = testCatalogue();
  const template = selectGroup(catalogue, traits.onProviderApi('anthropic-messages')).deployments[0];
  assert.ok(template !== undefined);
  const manifest = catalogue.registries.adapter.manifests.find((entry) => entry.trustedImplementationId === template.trustedImplementationId);
  assert.ok(manifest !== undefined);
  const implementation = installTrustedAdapters({
    ...catalogue.registries.adapter,
    manifests: [{ ...manifest, adapterId: 'minimax.messages', trustedImplementationId: 'minimax.messages' }],
  }, []).get('minimax.messages');
  assert.ok(implementation !== undefined);
  assert.equal(implementation.providerId, 'minimax');
  const { nativeBatchTransport: _batch, ...realtime } = template;
  const deployment: CompiledDeployment = {
    ...realtime,
    deploymentId: 'minimax-fixture-deployment',
    endpointId: 'minimax-fixture-endpoint',
    providerId: 'minimax',
    providerApiId: 'minimax-messages',
    providerApiOrigin: 'https://api.minimax.io/anthropic',
    adapterManifestRef: { ...template.adapterManifestRef, adapterId: 'minimax.messages' },
    trustedImplementationId: 'minimax.messages',
    providerTenantId: 'minimax-default',
    credentialResolverRef: { kind: 'environment', reference: 'MINIMAX_API_KEY' },
  };
  assert.doesNotThrow(() => implementation.assertBinding({ tenantId: 'production', deployment }));
  for (const forged of [
    { providerApiOrigin: 'https://api.anthropic.com' },
    { providerTenantId: 'anthropic-default' },
    { credentialResolverRef: { kind: 'environment' as const, reference: 'ANTHROPIC_API_KEY' } },
  ]) {
    assert.throws(() => implementation.assertBinding({ tenantId: 'production', deployment: { ...deployment, ...forged } }), CompiledBindingError, JSON.stringify(forged));
  }
  const [operation] = deployment.operations;
  assert.ok(operation !== undefined);
  const sent: { url: string; headers: Headers }[] = [];
  const provider = implementation.createProvider({
    deployment, operation, capabilityIds: [], parameterDomains: [],
    endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }),
    requestGuard: implementation.resolveRequestGuard(operation, []),
    authorize: createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => 'fixture-minimax-key' }),
    fetchImpl: async (input, init) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers) });
      return Response.json({ id: 'msg_minimax', type: 'message', role: 'assistant', model: deployment.upstreamModelId, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
    },
  });
  await provider.invoke!(
    { model: deployment.upstreamModelId, input: 'Hello.', maxOutputTokens: 64 },
    { signal: new AbortController().signal, fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] } },
  );
  assert.deepEqual(sent.map((request) => request.url), ['https://api.minimax.io/anthropic/v1/messages']);
  assert.equal(sent[0]!.headers.get('x-api-key'), 'fixture-minimax-key');
  assert.equal(sent[0]!.headers.get('anthropic-version'), '2023-06-01');
});

test('the xAI Messages binding serves the Anthropic client at xAI\'s origin with its bearer key, not Anthropic\'s x-api-key', async () => {
  const catalogue = testCatalogue();
  const template = selectGroup(catalogue, traits.onProviderApi('anthropic-messages')).deployments[0];
  assert.ok(template !== undefined);
  const manifest = catalogue.registries.adapter.manifests.find((entry) => entry.trustedImplementationId === template.trustedImplementationId);
  assert.ok(manifest !== undefined);
  const implementation = installTrustedAdapters({
    ...catalogue.registries.adapter,
    manifests: [{ ...manifest, adapterId: 'xai.messages', trustedImplementationId: 'xai.messages' }],
  }, []).get('xai.messages');
  assert.ok(implementation !== undefined);
  assert.equal(implementation.providerId, 'xai');
  const { nativeBatchTransport: _batch, ...realtime } = template;
  const deployment: CompiledDeployment = {
    ...realtime,
    deploymentId: 'xai-fixture-deployment',
    endpointId: 'xai-fixture-endpoint',
    providerId: 'xai',
    providerApiId: 'xai-messages',
    providerApiOrigin: 'https://api.x.ai',
    adapterManifestRef: { ...template.adapterManifestRef, adapterId: 'xai.messages' },
    trustedImplementationId: 'xai.messages',
    providerTenantId: 'xai-default',
    credentialResolverRef: { kind: 'environment', reference: 'XAI_API_KEY' },
  };
  assert.doesNotThrow(() => implementation.assertBinding({ tenantId: 'production', deployment }));
  // The binding is xAI's account, not Anthropic's and not another xAI wire's tenant.
  for (const forged of [
    { providerApiOrigin: 'https://api.anthropic.com' },
    { providerTenantId: 'anthropic-default' },
    { credentialResolverRef: { kind: 'environment' as const, reference: 'ANTHROPIC_API_KEY' } },
  ]) {
    assert.throws(() => implementation.assertBinding({ tenantId: 'production', deployment: { ...deployment, ...forged } }), CompiledBindingError, JSON.stringify(forged));
  }
  const [inherited] = deployment.operations;
  assert.ok(inherited !== undefined);
  // xAI authenticates its Messages API with a bearer key, as its Chat and Responses APIs do.
  const operation = { ...inherited, authProfileId: 'xai.bearer' };
  assert.deepEqual(resolveAuthProfile(operation), { type: 'bearer', header: 'authorization' });
  const sent: { url: string; headers: Headers }[] = [];
  const provider = implementation.createProvider({
    deployment, operation, capabilityIds: [], parameterDomains: [],
    endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }),
    requestGuard: implementation.resolveRequestGuard(operation, []),
    authorize: createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => 'fixture-xai-key' }),
    fetchImpl: async (input, init) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers) });
      return Response.json({ id: 'msg_xai', type: 'message', role: 'assistant', model: deployment.upstreamModelId, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
    },
  });
  await provider.invoke!(
    { model: deployment.upstreamModelId, input: 'Hello.', maxOutputTokens: 64 },
    { signal: new AbortController().signal, fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] } },
  );
  assert.deepEqual(sent.map((request) => request.url), ['https://api.x.ai/v1/messages']);
  assert.equal(sent[0]!.headers.get('authorization'), 'Bearer fixture-xai-key');
  assert.equal(sent[0]!.headers.get('x-api-key'), null);
  assert.equal(sent[0]!.headers.get('anthropic-version'), '2023-06-01');
});

test('only a Messages host row that streams message_start without stop fields gets a decoder that reads them as null', async () => {
  const catalogue = testCatalogue();
  const template = selectGroup(catalogue, traits.onProviderApi('anthropic-messages')).deployments[0];
  assert.ok(template !== undefined);
  const manifest = catalogue.registries.adapter.manifests.find((entry) => entry.trustedImplementationId === template.trustedImplementationId);
  assert.ok(manifest !== undefined);
  assert.ok(MESSAGES_HOSTS.some((host) => host.streamsMessageStartWithoutStopFields === true), 'a row with the fact is exercised');
  assert.ok(MESSAGES_HOSTS.some((host) => host.streamsMessageStartWithoutStopFields !== true), 'a row without the fact is exercised');
  // Novita omits both opening stop fields and sends unsigned thinking before the answer.
  const sse = [
    { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture', content: [], usage: { input_tokens: 18, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'fixture' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 20, output_tokens: 72, output_tokens_details: { thinking_tokens: 55 } } },
    { type: 'message_stop' },
  ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  for (const host of MESSAGES_HOSTS) {
    const implementation = installTrustedAdapters({
      ...catalogue.registries.adapter,
      manifests: [{ ...manifest, adapterId: host.implementationId, trustedImplementationId: host.implementationId }],
    }, []).get(host.implementationId);
    assert.ok(implementation !== undefined, host.implementationId);
    const { nativeBatchTransport: _batch, ...realtime } = template;
    const deployment: CompiledDeployment = {
      ...realtime,
      deploymentId: `${host.providerId}-messages-fixture-deployment`,
      endpointId: `${host.providerId}-messages-fixture-endpoint`,
      providerId: host.providerId,
      providerApiId: host.providerApiId,
      providerApiOrigin: host.origin,
      adapterManifestRef: { ...template.adapterManifestRef, adapterId: host.implementationId },
      trustedImplementationId: host.implementationId,
      providerTenantId: host.providerTenantId,
      credentialResolverRef: { kind: 'environment', reference: host.credential },
    };
    const [operation] = deployment.operations;
    assert.ok(operation !== undefined);
    const provider = implementation.createProvider({
      deployment, operation, capabilityIds: [], parameterDomains: [],
      endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }),
      requestGuard: implementation.resolveRequestGuard(operation, []),
      authorize: createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => 'fixture-host-key' }),
      fetchImpl: async () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } }),
    });
    const drain = async () => {
      const types: string[] = [];
      for await (const event of provider.streamEvents!(
        { model: deployment.upstreamModelId, input: 'Hello.', maxOutputTokens: 64, stream: true },
        { signal: new AbortController().signal, fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] } },
      )) types.push(event.event.type);
      return types;
    };
    if (host.streamsMessageStartWithoutStopFields === true) {
      const types = await drain();
      assert.deepEqual(types.filter((type) => ['response.reasoning_text.delta', 'response.output_text.delta', 'response.completed'].includes(type)),
        ['response.reasoning_text.delta', 'response.output_text.delta', 'response.completed'], host.implementationId);
    }
    else await assert.rejects(drain(), Error, host.implementationId);
  }
});

// Each row is literal on purpose: a host row is the trust root for where its
// key is sent, so a wrong origin, tenant, credential or auth profile must fail here.
for (const host of [
  { implementationId: 'meta.messages', providerId: 'meta', providerApiId: 'meta-messages', origin: 'https://api.meta.ai', url: 'https://api.meta.ai/v1/messages', tenant: 'meta-default', credential: 'META_API_KEY', authProfileId: 'meta.bearer' },
  { implementationId: 'zai.messages', providerId: 'zai', providerApiId: 'zai-messages', origin: 'https://api.z.ai/api/anthropic', url: 'https://api.z.ai/api/anthropic/v1/messages', tenant: 'zai-default', credential: 'ZAI_API_KEY', authProfileId: 'zai.bearer' },
] as const) {
  test(`the ${host.providerId} Messages binding serves the Anthropic client at its own origin with its bearer key, not Anthropic's x-api-key`, async () => {
    const catalogue = testCatalogue();
    const template = selectGroup(catalogue, traits.onProviderApi('anthropic-messages')).deployments[0];
    assert.ok(template !== undefined);
    const manifest = catalogue.registries.adapter.manifests.find((entry) => entry.trustedImplementationId === template.trustedImplementationId);
    assert.ok(manifest !== undefined);
    const implementation = installTrustedAdapters({
      ...catalogue.registries.adapter,
      manifests: [{ ...manifest, adapterId: host.implementationId, trustedImplementationId: host.implementationId }],
    }, []).get(host.implementationId);
    assert.ok(implementation !== undefined);
    assert.equal(implementation.providerId, host.providerId);
    const { nativeBatchTransport: _batch, ...realtime } = template;
    const deployment: CompiledDeployment = {
      ...realtime,
      deploymentId: `${host.providerId}-fixture-deployment`,
      endpointId: `${host.providerId}-fixture-endpoint`,
      providerId: host.providerId,
      providerApiId: host.providerApiId,
      providerApiOrigin: host.origin,
      adapterManifestRef: { ...template.adapterManifestRef, adapterId: host.implementationId },
      trustedImplementationId: host.implementationId,
      providerTenantId: host.tenant,
      credentialResolverRef: { kind: 'environment', reference: host.credential },
    };
    assert.doesNotThrow(() => implementation.assertBinding({ tenantId: 'production', deployment }));
    for (const forged of [
      { providerApiOrigin: 'https://api.anthropic.com' },
      { providerTenantId: 'anthropic-default' },
      { credentialResolverRef: { kind: 'environment' as const, reference: 'ANTHROPIC_API_KEY' } },
    ]) {
      assert.throws(() => implementation.assertBinding({ tenantId: 'production', deployment: { ...deployment, ...forged } }), CompiledBindingError, JSON.stringify(forged));
    }
    const [inherited] = deployment.operations;
    assert.ok(inherited !== undefined);
    const operation = { ...inherited, authProfileId: host.authProfileId };
    assert.deepEqual(resolveAuthProfile(operation), { type: 'bearer', header: 'authorization' });
    const sent: { url: string; headers: Headers }[] = [];
    const provider = implementation.createProvider({
      deployment, operation, capabilityIds: [], parameterDomains: [],
      endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }),
      requestGuard: implementation.resolveRequestGuard(operation, []),
      authorize: createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => 'fixture-host-key' }),
      fetchImpl: async (input, init) => {
        sent.push({ url: String(input), headers: new Headers(init?.headers) });
        return Response.json({ id: 'msg_host', type: 'message', role: 'assistant', model: deployment.upstreamModelId, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
      },
    });
    await provider.invoke!(
      { model: deployment.upstreamModelId, input: 'Hello.', maxOutputTokens: 64 },
      { signal: new AbortController().signal, fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] } },
    );
    assert.deepEqual(sent.map((request) => request.url), [host.url]);
    assert.equal(sent[0]!.headers.get('authorization'), 'Bearer fixture-host-key');
    assert.equal(sent[0]!.headers.get('x-api-key'), null);
    assert.equal(sent[0]!.headers.get('anthropic-version'), '2023-06-01');
  });
}

test('Bedrock InvokeModel Messages host: its signing profile resolves by id, and its secret and companions are signing-only credentials', async () => {
  const { BEDROCK_MESSAGES_HOST: host } = await import('@tokedex/provider-configuration/messages-hosts');
  const { signingBindingCredentials, trustedBindingCredentials } = await import('./trusted-adapters.js');
  const profile = host.authProfiles['amazon-bedrock.messages.aws-sigv4'];
  assert.deepEqual(resolveAuthProfile({ authProfileId: 'amazon-bedrock.messages.aws-sigv4' }), profile);
  assert.equal(profile.service, 'bedrock');
  assert.deepEqual(trustedBinding(host.implementationId), { providerId: host.providerId, origin: host.origin, providerTenantId: host.providerTenantId, credential: host.credential });
  for (const name of [host.credential, profile.accessKeyIdReference, profile.sessionTokenReference]) {
    assert.ok(signingBindingCredentials().includes(name), name);
    assert.ok(trustedBindingCredentials().some((binding) => binding.providerId === host.providerId && binding.credential === name), name);
  }
  assert.equal(new Set(signingBindingCredentials()).size, signingBindingCredentials().length, 'each name once');
});

test('Bedrock Converse host: its signing profile resolves by id, and its secret and companions are signing-only credentials shared with InvokeModel', async () => {
  const { BEDROCK_CONVERSE_HOST: host } = await import('@tokedex/provider-configuration/bedrock-hosts');
  const { BEDROCK_MESSAGES_HOST: invoke } = await import('@tokedex/provider-configuration/messages-hosts');
  const { signingBindingCredentials, trustedBindingCredentials } = await import('./trusted-adapters.js');
  const profile = host.authProfiles['amazon-bedrock.converse.aws-sigv4'];
  assert.deepEqual(resolveAuthProfile({ authProfileId: 'amazon-bedrock.converse.aws-sigv4' }), profile);
  assert.deepEqual(profile, invoke.authProfiles['amazon-bedrock.messages.aws-sigv4']);
  assert.deepEqual(trustedBinding(host.implementationId), { providerId: host.providerId, origin: host.origin, providerTenantId: host.providerTenantId, credential: host.credential });
  for (const name of [host.credential, profile.accessKeyIdReference, profile.sessionTokenReference]) {
    assert.ok(signingBindingCredentials().includes(name), name);
    assert.ok(trustedBindingCredentials().some((binding) => binding.providerId === host.providerId && binding.credential === name), name);
  }
  assert.equal(new Set(signingBindingCredentials()).size, signingBindingCredentials().length, 'each name once');
});

test('Bedrock Runtime Responses host: Bedrock\'s own account and signing profile, on the one address its row names', async () => {
  const { BEDROCK_CONVERSE_HOST: converse } = await import('@tokedex/provider-configuration/bedrock-hosts');
  const { BEDROCK_RUNTIME_RESPONSES_HOST: host } = await import('@tokedex/provider-configuration/responses-hosts');
  const { BEDROCK_MESSAGES_HOST: invoke } = await import('@tokedex/provider-configuration/messages-hosts');
  const { signingBindingCredentials, trustedBindingCredentials } = await import('./trusted-adapters.js');
  const profile = host.authProfiles['amazon-bedrock-runtime.responses.aws-sigv4'];
  assert.deepEqual(resolveAuthProfile({ authProfileId: 'amazon-bedrock-runtime.responses.aws-sigv4' }), profile);
  // Bedrock Runtime's OpenAI API signs for the Runtime service, as Converse and
  // InvokeModel do; Mantle's rows sign for `bedrock-mantle` and stay separate.
  assert.equal(profile.service, 'bedrock');
  assert.deepEqual(profile, converse.authProfiles['amazon-bedrock.converse.aws-sigv4']);
  assert.deepEqual(trustedBinding(host.implementationId), { providerId: host.providerId, origin: host.origin, providerTenantId: host.providerTenantId, credential: host.credential });

  // One credential, one provider: the row shares Bedrock's account rather than
  // taking a provider id of its own, so the custody rule that a credential has a
  // single owner still holds across all three Bedrock ProviderAPIs.
  assert.equal(host.providerId, converse.providerId);
  assert.equal(host.providerId, invoke.providerId);
  assert.equal(host.credential, converse.credential);
  assert.equal(host.providerTenantId, converse.providerTenantId);
  assert.deepEqual([...new Set(trustedBindingCredentials().filter((binding) => binding.credential === host.credential).map((binding) => binding.providerId))], [host.providerId]);
  for (const name of [host.credential, profile.accessKeyIdReference, profile.sessionTokenReference]) {
    assert.ok(signingBindingCredentials().includes(name), name);
    assert.ok(trustedBindingCredentials().some((binding) => binding.providerId === host.providerId && binding.credential === name), name);
  }

  // The `/openai` segment is in the origin, so the OpenAI client's own
  // `/v1/responses` path lands on the URL AWS documents for this API.
  assert.equal(`${host.origin.replace('{region}', 'us-east-1')}/v1/responses`, 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses');
  // Its own address, never Mantle's and never the bare Runtime host.
  assert.notEqual(host.origin, converse.origin);
  assert.ok(!host.origin.includes('bedrock-mantle'));
});

test('only a first-party implementation at its own origin has a workload identity; a host sharing its key profile never does', () => {
  const openai = { trustedImplementationId: 'openai.direct', providerId: 'openai', providerApiOrigin: 'https://api.openai.com' };
  assert.deepEqual(workloadIdentityOf(openai), { exchange: 'openai-token-exchange', tokenEndpoint: 'https://auth.openai.com/oauth/token', reference: 'OPENAI_WORKLOAD_IDENTITY' });
  assert.deepEqual(workloadIdentityOf({ trustedImplementationId: 'anthropic.direct', providerId: 'anthropic', providerApiOrigin: 'https://api.anthropic.com' }), {
    exchange: 'anthropic-jwt-bearer', tokenEndpoint: 'https://api.anthropic.com/v1/oauth/token', reference: 'ANTHROPIC_WORKLOAD_IDENTITY', anthropicBeta: 'oauth-2025-04-20',
  });
  assert.equal(workloadIdentityOf({ ...openai, providerApiOrigin: 'https://other.fixture.invalid' }), undefined);
  assert.equal(workloadIdentityOf({ ...openai, providerId: 'azure' }), undefined);
  // Azure's three routes share one Entra federation, each at its own templated origin only.
  const entra = { exchange: 'entra-client-assertion', tokenEndpoint: 'https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token', scope: 'https://ai.azure.com/.default', reference: 'AZURE_WORKLOAD_IDENTITY' };
  const foundry = 'https://{resource}.services.ai.azure.com';
  for (const [trustedImplementationId, path] of [['azure.openai-compatible', '/openai'], ['azure.responses', '/openai'], ['azure.messages', '/anthropic']] as const) {
    assert.deepEqual(workloadIdentityOf({ trustedImplementationId, providerId: 'azure', providerApiOrigin: `${foundry}${path}` }), entra);
    assert.equal(workloadIdentityOf({ trustedImplementationId, providerId: 'azure', providerApiOrigin: `${foundry}${path === '/openai' ? '/anthropic' : '/openai'}` }), undefined);
  }
  // Runtime Chat is a template fixture only.
  const chat = { trustedImplementationId: 'amazon-bedrock-runtime.chat-completions', providerId: 'amazon-bedrock', providerApiOrigin: 'https://bedrock-runtime.{region}.amazonaws.com/openai' };
  assert.equal(workloadIdentityOf(chat)?.exchange, 'aws-web-identity');
  assert.equal(workloadIdentityOf({ ...chat, providerApiOrigin: 'https://bedrock-runtime.{region}.amazonaws.com' }), undefined);
  for (const host of [...OPENAI_COMPATIBLE_HOSTS, ...MESSAGES_HOSTS] as readonly { readonly providerId: string; readonly origin: string }[]) {
    if (host.providerId === 'amazon-bedrock') {
      const trustedImplementationId = host.origin.includes('mantle') ? 'amazon-bedrock.openai-compatible' : 'amazon-bedrock.messages';
      assert.equal(workloadIdentityOf({ trustedImplementationId, providerId: host.providerId, providerApiOrigin: host.origin })?.exchange, 'aws-web-identity');
      continue;
    }
    if (host.providerId === 'azure') continue;
    assert.equal(workloadIdentityOf({ trustedImplementationId: `${host.providerId}.openai-compatible`, providerId: host.providerId, providerApiOrigin: host.origin }), undefined);
    assert.equal(workloadIdentityOf({ trustedImplementationId: `${host.providerId}.messages`, providerId: host.providerId, providerApiOrigin: host.origin }), undefined);
  }
  // Claude on another cloud never mints, even at Anthropic's own origin.
  for (const trustedImplementationId of ['azure.messages', 'amazon-bedrock.messages', 'anthropic.vertex']) {
    assert.equal(workloadIdentityOf({ trustedImplementationId, providerId: 'anthropic', providerApiOrigin: 'https://api.anthropic.com' }), undefined);
  }
});

test('the reviewed workload identity table is the one the shared minting vector gives every SDK', () => {
  const vector = JSON.parse(readFileSync(new URL('../../../../conformance/vectors/workload-identity/minting.json', import.meta.url), 'utf8')) as { readonly bindings: unknown };
  assert.deepEqual(vector.bindings, workloadIdentityBindings);
});
