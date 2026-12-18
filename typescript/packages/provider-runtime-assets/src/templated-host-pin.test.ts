import { validateFixtureCompiled as validateCompiledProviderConfiguration, compileFixtureProviderConfiguration as compileProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { createUpstreamCapabilityAuthority, CatalogueArtifactSchema, projectUpstreamCapabilities } from '@tokedex/provider-configuration';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { createRequestAuthorizerRegistry, staticRequestAuthorizer } from '@tokedex/core/provider-utils';
import { createEngine, type CompiledAuthenticationResolver } from '@tokedex/engine';
import { contentDigest, sealArtifact } from '@tokedex/provider-configuration/artifact-digests';
import { BEDROCK_CONVERSE_HOST } from '@tokedex/provider-configuration/bedrock-hosts';
import { AZURE_MESSAGES_HOST, BEDROCK_MESSAGES_HOST, MESSAGES_HOSTS, messagesHost, type MessagesHost } from '@tokedex/provider-configuration/messages-hosts';
import { VERTEX_HOSTS } from '@tokedex/provider-configuration/vertex-hosts';
import { AdapterRegistrySnapshotSchema, type AdapterManifest } from '@tokedex/provider-configuration/schemas';
import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from './compiled-authority.js';
import { installTrustedAdapters, resolveAuthProfile } from './trusted-adapters.js';
import { createTrustedGatewayProjectionRegistry, createTrustedGatewayRoutingStrategyRegistry } from './trusted-composition.js';

// Every reviewed host row whose origin is a slot template is its own pin. An
// invented authority reviews each Messages row's endpoint at the row's own
// template, then at another one, through the real trusted composition and
// the real auth profile resolver. The right template signs and sends; the
// wrong one is refused before any credential is read or request sent.
// (Bedrock Converse's row is covered by bedrock-converse-composition.test.ts.)

const MODEL = 'fixture-templated-model';
const UPSTREAM = 'fixture-templated-upstream';
const BEHAVIORS = [{ behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] }];

interface HostCase {
  readonly name: string;
  readonly host: typeof AZURE_MESSAGES_HOST | typeof BEDROCK_MESSAGES_HOST | MessagesHost;
  readonly adapterId: string;
  readonly authProfileId: string;
  readonly wrongOrigin: string;
  readonly slotValue: string;
  readonly expectedUrl: string;
}

const CASES: readonly HostCase[] = [
  {
    name: 'Azure Messages', host: AZURE_MESSAGES_HOST, adapterId: 'azure.messages', authProfileId: 'azure.messages.key',
    wrongOrigin: 'https://{resource}.services.example.invalid/anthropic', slotValue: 'fixture-resource',
    expectedUrl: 'https://fixture-resource.services.ai.azure.com/anthropic/v1/messages',
  },
  {
    name: 'Bedrock InvokeModel Messages', host: BEDROCK_MESSAGES_HOST, adapterId: 'amazon-bedrock.messages', authProfileId: 'amazon-bedrock.messages.aws-sigv4',
    wrongOrigin: 'https://bedrock-runtime.{region}.example.invalid', slotValue: 'eu-west-3',
    expectedUrl: `https://bedrock-runtime.eu-west-3.amazonaws.com/model/${UPSTREAM}/invoke`,
  },
  {
    name: 'Databricks Messages', host: messagesHost('databricks.messages')!, adapterId: 'databricks.messages', authProfileId: 'databricks.bearer',
    wrongOrigin: 'https://{instance}.databricks.example.invalid/ai-gateway/anthropic', slotValue: 'fixture-workspace',
    expectedUrl: 'https://fixture-workspace.cloud.databricks.com/ai-gateway/anthropic/v1/messages',
  },
];

// The installed Messages operation, restated for the host's adapter and signing profile.
function manifest(entry: HostCase): AdapterManifest {
  const installed = getAdapterRegistrySnapshot().manifests.find((candidate) => candidate.adapterId === entry.adapterId)
    ?? getAdapterRegistrySnapshot().manifests.find((candidate) => candidate.adapterId === 'anthropic.messages')!;
  const operation = installed.operations.find((candidate) => candidate.operationId === 'chat.completions')!;
  return {
    ...installed, adapterId: entry.adapterId, trustedImplementationId: entry.host.implementationId,
    operations: [{ ...operation, authProfileId: entry.authProfileId, behaviorCeiling: BEHAVIORS }],
  } as AdapterManifest;
}

const ENV: Readonly<Record<string, string>> = {
  AZURE_API_KEY: 'fixture-azure-key-value', DATABRICKS_API_KEY: 'fixture-databricks-key-value',
  AWS_BEDROCK_SECRET_ACCESS_KEY: 'fixture-secret-access-value', AWS_BEDROCK_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_BEDROCK_SESSION_TOKEN: 'fixture-session-token-value',
};

function serve(entry: HostCase, origin: string) {
  const adapters = AdapterRegistrySnapshotSchema.parse(sealArtifact('adapter-registry-snapshot.v1', {
    schemaVersion: 'adapter-registry-snapshot.v1' as const, revisionInputs: { authorityRevision: 'fixture-templated-v1' }, manifests: [manifest(entry)],
  }));
  const endpointId = `${entry.adapterId}--${MODEL}`;
  const deploymentId = `${endpointId}--default`;
  const operation = adapters.manifests[0]!.operations[0]!;
  const catalogue = sealArtifact('catalogue.v1', {
    schemaVersion: 'catalogue.v1' as const,
    revisionInputs: {
      kind: 'source-projection' as const,
      sourceSnapshotDigest: contentDigest('fixture-templated-source', { model: MODEL }), selectorDigest: contentDigest('fixture-templated-selector', { model: MODEL }),
      generatorContractVersion: 'provider-catalogue-generator.v1' as const,
    },
    providers: [{ providerId: entry.host.providerId, displayName: entry.name }],
    providerApis: [{
      providerApiId: entry.host.providerApiId, providerId: entry.host.providerId, displayName: entry.name, origin, slots: entry.host.slots,
      ...('nativeTransport' in entry.host ? { nativeTransport: entry.host.nativeTransport } : {}),
      // The row's own profile, as a production ProviderAPI states it.
      ...(entry.host === AZURE_MESSAGES_HOST ? { authProfiles: entry.host.authProfiles } : {}),
      adapterManifestRef: { adapterId: entry.adapterId, adapterVersion: adapters.manifests[0]!.adapterVersion },
    }],
    models: [{ modelId: MODEL, displayName: MODEL }],
    endpoints: [{
      endpointId, providerApiId: entry.host.providerApiId, modelId: MODEL, upstreamModelId: UPSTREAM, maxOutputTokens: 1024,
      native: { adapterId: entry.adapterId, messagesWire: { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' } },
      routes: [{ operationId: 'chat.completions', nativeOperationId: operation.nativeOperationIds[0], behaviorBindings: BEHAVIORS, degradationIds: [] }],
    }],
  });
  const tenantConfiguration = sealArtifact('tenant-configuration.v1', {
    schemaVersion: 'tenant-configuration.v1' as const, revisionInputs: { authorityRevision: 'fixture-templated-v1' }, tenantId: 'production',
    providerTenants: [{
      providerTenantId: entry.host.providerTenantId, providerId: entry.host.providerId,
      credentialResolverRef: { kind: 'environment' as const, reference: entry.host.credential },
      slotResolverRefs: entry.host.slotResolverRefs, enabledEndpointIds: [endpointId],
    }],
    fidelityPolicies: [{ policyVersion: 'fidelity-admission-policy.v1' as const, policyId: 'fixture-strict', mode: 'strict' as const }],
    deployments: [{
      deploymentId, endpointId, providerTenantId: entry.host.providerTenantId, operationIds: ['chat.completions'], fidelityPolicyId: 'fixture-strict',
      continuationPolicies: [{ operationId: 'chat.completions', continuationDomainId: operation.continuationDomainIds[0]!, continuationPolicyId: operation.continuationPolicyIds[0]! }],
      behaviorSelections: [{ operationId: 'chat.completions', bindings: BEHAVIORS }], limits: { maxNativeAttempts: 1 }, enabled: true,
    }],
    deploymentGroups: [{
      groupId: `${MODEL}-responses`, clientDialectId: 'openai.responses', publicModelId: MODEL,
      projectionContractRef: { projectionContractId: 'gateway.openai-responses.v2', projectionContractVersion: '2.0.0' },
      enabled: true, discovery: { listed: true }, deploymentIds: [deploymentId], operationId: 'responses', targetOperationId: 'chat.completions', behaviorSelections: BEHAVIORS,
      routing: {
        routingStrategyRef: { routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0' }, maxTotalNativeAttempts: 1,
        withinGroupRetryableFailureClasses: ['provider-unavailable' as const, 'rate-limited' as const, 'timeout' as const, 'transport-error' as const], fallbackRules: [],
      },
    }],
  });
  const { revision: _revision, contentDigest: _digest, ...behavior } = getBehaviorContractRegistrySnapshot();
  const behaviorRegistry = sealArtifact('behavior-contract-registry-snapshot.v1', { ...behavior, ...projectUpstreamCapabilities(CatalogueArtifactSchema.parse(catalogue), behavior.parameterDomains) });
  const authority = createUpstreamCapabilityAuthority(behaviorRegistry);
  const reads = { count: 0 };
  const sent: { url: string; headers: Headers }[] = [];
  const authentication: CompiledAuthenticationResolver = {
    resolve: (identity, op) => {
      const profile = resolveAuthProfile(op);
      const read = () => { reads.count += 1; return ENV[identity.deployment.credentialResolverRef.reference]!; };
      if (profile.type !== 'aws-sigv4') return staticRequestAuthorizer(profile as never, read);
      const registry = createRequestAuthorizerRegistry({ kinds: ['aws-sigv4'], now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
      return registry.authorizer(profile, { tenantId: 'production', providerTenantId: identity.deployment.providerTenantId, reference: identity.deployment.credentialResolverRef.reference },
        { candidateId: 'fixture', read, readCompanion: (name) => { reads.count += 1; return ENV[name]; } });
    },
    isReady: () => true,
  };
  const run = async () => {
    const input = compileProviderConfiguration({
      catalogue, tenantConfiguration, adapterRegistry: adapters, behaviorContractRegistry: behaviorRegistry,
      projectionContractRegistry: getProjectionContractRegistrySnapshot(), routingStrategyRegistry: getRoutingStrategyRegistrySnapshot(),
    } as unknown as Parameters<typeof compileProviderConfiguration>[0]);
    const engine = createEngine({
      mode: 'compiled',
      compiled: {
        input,
        composition: {
          adapters: installTrustedAdapters(adapters, input.deployments),
          projections: createTrustedGatewayProjectionRegistry(getProjectionContractRegistrySnapshot()),
          routingStrategies: createTrustedGatewayRoutingStrategyRegistry(getRoutingStrategyRegistrySnapshot()),
          behaviors: authority,
          validator: { validate: (value) => validateCompiledProviderConfiguration(value, authority) },
        },
        ports: {
          authentication,
          slotResolver: { resolve: (_identity, reference) => (reference.kind === 'environment' && Object.values(entry.host.slotResolverRefs ?? {}).some((ref) => ref.reference === reference.reference) ? entry.slotValue : undefined) },
          continuationStore: createInMemoryContinuationLeaseStore(),
          fetchImpl: async (request, init) => {
            sent.push({ url: typeof request === 'string' ? request : request instanceof URL ? request.href : request.url, headers: new Headers(init?.headers) });
            return Response.json({ id: 'fixture', type: 'message', role: 'assistant', model: UPSTREAM, content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
          },
        },
      },
    });
    const request: CanonicalResponseRequest = { model: MODEL, input: 'Hi', maxOutputTokens: 64 };
    return engine.respond({ tenantId: 'production', clientDialectId: 'openai.responses', publicModelId: MODEL }, request, { ownerKey: 'owner' });
  };
  return { run, reads, sent };
}

for (const entry of CASES) {
  test(`${entry.name}: the row's own origin template signs and sends`, async () => {
    const { run, reads, sent } = serve(entry, entry.host.origin);
    const result = await run();
    assert.equal(result.responses[0]?.status, 'completed');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.url, entry.expectedUrl);
    assert.ok(reads.count > 0, 'the credential was read for the reviewed host');
  });

  test(`${entry.name}: a reviewed endpoint at another origin template is refused before any key is read or request sent`, async () => {
    const { run, reads, sent } = serve(entry, entry.wrongOrigin);
    await assert.rejects(run(), /outside this trusted binding|bindings are not admitted/u);
    assert.equal(sent.length, 0, 'nothing sent');
    assert.equal(reads.count, 0, 'no credential read');
  });
}

test('every templated host row is covered here or by the Converse composition test', () => {
  // Every row source, so a slotted row added to any of them fails this until covered.
  // Vertex's rows carry a list of templates and are covered by vertex-hosts.test.ts.
  const rows: readonly { readonly implementationId: string; readonly slots?: unknown }[] = [
    ...MESSAGES_HOSTS, AZURE_MESSAGES_HOST, BEDROCK_MESSAGES_HOST, BEDROCK_CONVERSE_HOST,
    ...VERTEX_HOSTS.map((host) => ({ implementationId: host.implementationId, slots: host.templates })),
  ];
  assert.deepEqual([...CASES.map((entry) => entry.host.implementationId), BEDROCK_CONVERSE_HOST.implementationId, ...VERTEX_HOSTS.map((host) => host.implementationId)].sort(),
    rows.filter((row) => row.slots !== undefined).map((row) => row.implementationId).sort());
});
