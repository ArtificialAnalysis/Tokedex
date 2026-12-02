import { projectUpstreamCapabilities } from './upstream-capabilities.js';
import { contentDigest, sealArtifact } from './artifact-digests.js';
import {
  AdapterRegistrySnapshotSchema,
  BehaviorContractRegistrySnapshotSchema,
  CatalogueArtifactSchema,
  ProjectionContractRegistrySnapshotSchema,
  RoutingStrategyRegistrySnapshotSchema,
  TenantConfigurationSchema,
  type AdapterRegistrySnapshot,
  type BehaviorContractRegistrySnapshot,
  type CatalogueArtifact,
  type ProjectionContractRegistrySnapshot,
  type RoutingStrategyRegistrySnapshot,
  type TenantConfiguration,
} from './schemas.js';

const providers = [
  ['anthropic', 'Anthropic'],
  ['google', 'Google'],
  ['openai', 'OpenAI'],
  ['synthetic-one', 'Synthetic One'],
  ['synthetic-two', 'Synthetic Two'],
] as const;

const providerApis = providers.map(([providerId, displayName]) => ({
  providerApiId: `${providerId}-api`,
  providerId,
  displayName: `${displayName} API`,
  origin: `https://${providerId}.example.test`,
  adapterManifestRef: { adapterId: `${providerId}-adapter`, adapterVersion: '1.0.0' },
}));

const models = providers.map(([providerId, displayName]) => ({
  modelId: `${providerId}-model`,
  displayName: `${displayName} Model`,
  ...(providerId === 'anthropic' ? { maxOutputTokens: 128_000 } : {}),
}));

const endpoints = providers.map(([providerId]) => ({
  endpointId: `${providerId}-endpoint`,
  providerApiId: `${providerId}-api`,
  modelId: `${providerId}-model`,
  upstreamModelId: `${providerId}-upstream-model`,
  routes: [
    {
      operationId: 'chat.completions',
      nativeOperationId: `${providerId}.chat.create`,
      behaviorBindings: [
        { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
        { behaviorContractId: 'behavior.chat.streaming.v1', parameterBindings: [] },
        { behaviorContractId: 'behavior.chat.tools.v1', parameterBindings: [] },
      ],
      degradationIds: providerId === 'openai' ? ['omit-advisory-hint'] : [],
    },
  ],
}));

export function fixtureCatalogue(): CatalogueArtifact {
  return CatalogueArtifactSchema.parse(
    sealArtifact('catalogue.v1', {
      schemaVersion: 'catalogue.v1' as const,
      revisionInputs: {
        kind: 'source-projection' as const,
        sourceSnapshotDigest: contentDigest('test-source', { records: providers }),
        selectorDigest: contentDigest('test-selector', { providerIds: providers.map(([id]) => id) }),
        generatorContractVersion: 'provider-catalogue-generator.v1' as const,
      },
      providers: providers.map(([providerId, displayName]) => ({ providerId, displayName })),
      providerApis,
      models,
      endpoints,
    }),
  );
}

export function fixtureTenant(): TenantConfiguration {
  return TenantConfigurationSchema.parse(
    sealArtifact('tenant-configuration.v1', {
      schemaVersion: 'tenant-configuration.v1' as const,
      revisionInputs: { authorityRevision: 'test-tenant-v1' },
      tenantId: 'tenant-test',
      providerTenants: [
        {
          providerTenantId: 'openai-test',
          providerId: 'openai',
          credentialResolverRef: { kind: 'environment' as const, reference: 'OPENAI_API_KEY' },
          enabledEndpointIds: ['openai-endpoint'],
        },
      ],
      fidelityPolicies: [
        {
          policyVersion: 'fidelity-admission-policy.v1' as const,
          policyId: 'reviewed-best-effort',
          mode: 'best_effort' as const,
          defaultMode: 'best_effort' as const,
          operationApprovals: [
            {
              operationId: 'chat.completions',
              clientDialectId: 'openai.chat-completions',
              reportCarrierId: 'response-metadata',
              approvedDegradationIds: ['omit-advisory-hint'],
            },
          ],
        },
      ],
      deployments: [
        {
          deploymentId: 'openai-test-deployment',
          endpointId: 'openai-endpoint',
          providerTenantId: 'openai-test',
          operationIds: ['chat.completions'],
          fidelityPolicyId: 'reviewed-best-effort',
          continuationPolicies: [
            {
              operationId: 'chat.completions',
              continuationDomainId: 'canonical-history',
              continuationPolicyId: 'caller-replay',
            },
          ],
          behaviorSelections: [
            {
              operationId: 'chat.completions',
              bindings: [
                { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
                { behaviorContractId: 'behavior.chat.streaming.v1', parameterBindings: [] },
                { behaviorContractId: 'behavior.chat.tools.v1', parameterBindings: [] },
              ],
            },
          ],
          limits: { maxNativeAttempts: 1 as const },
          enabled: true,
        },
      ],
      deploymentGroups: [],
    }),
  );
}

// Tests without a public Group still supply sealed empty authorities. This
// keeps the compiler contract strict: absence is not a hidden fallback.
export function fixtureProjectionContractRegistry(): ProjectionContractRegistrySnapshot {
  return ProjectionContractRegistrySnapshotSchema.parse(sealArtifact('projection-contract-registry-snapshot.v1', {
    schemaVersion: 'projection-contract-registry-snapshot.v1' as const,
    revisionInputs: { authorityRevision: 'test-projection-registry-v1' },
    contracts: [],
  }));
}

export function fixtureRoutingStrategyRegistry(): RoutingStrategyRegistrySnapshot {
  return RoutingStrategyRegistrySnapshotSchema.parse(sealArtifact('routing-strategy-registry-snapshot.v1', {
    schemaVersion: 'routing-strategy-registry-snapshot.v1' as const,
    revisionInputs: { authorityRevision: 'test-routing-strategy-registry-v1' },
    strategies: [],
  }));
}

export function fixtureAdapterRegistry(): AdapterRegistrySnapshot {
  const manifests = providers.map(([providerId]) => ({
    schemaVersion: 'adapter-manifest.v1' as const,
    adapterId: `${providerId}-adapter`,
    adapterVersion: '1.0.0',
    trustedImplementationId: `${providerId}-adapter-implementation`,
    operations: [
      {
        operationId: 'chat.completions',
        providerDialectId: `${providerId}.chat`,
        nativeOperationIds: [`${providerId}.chat.create`],
        authProfileId: `${providerId}.auth`,
        requestContractId: `${providerId}.request.v1`,
        responseContractId: `${providerId}.response.v1`,
        streamContractId: `${providerId}.stream.v1`,
        replayContractId: `${providerId}.replay.v1`,
        errorContractId: `${providerId}.error.v1`,
        continuationDomainIds: ['canonical-history'],
        continuationPolicyIds: ['caller-replay'],
        behaviorCeiling: [
          { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
          ...(providerId !== 'synthetic-two'
            ? [{ behaviorContractId: 'behavior.chat.streaming.v1', parameterBindings: [] }]
            : []),
          ...(providerId === 'openai'
            ? [{ behaviorContractId: 'behavior.chat.tools.v1', parameterBindings: [] }]
            : []),
        ],
        degradationRules:
          providerId === 'openai'
            ? [
                {
                  degradationId: 'omit-advisory-hint',
                  operationId: 'chat.completions',
                  when: { semanticFeatureId: 'advisory.provider-hint' as const, canonicalPath: '$.request.advisoryHint' },
                  action: 'omit' as const,
                  semanticClass: 'advisory' as const,
                  resultContract: {
                    kind: 'reported-degradation' as const,
                    reportCode: 'provider.degradation.omit-advisory-hint',
                  },
                },
              ]
            : [],
        reportCarriers:
          providerId === 'openai'
            ? [
                {
                  clientDialectId: 'openai.chat-completions',
                  reportCarrierId: 'response-metadata',
                  contractVersion: 'degradation-report.v1' as const,
                },
              ]
            : [],
      },
    ],
  }));
  return AdapterRegistrySnapshotSchema.parse(
    sealArtifact('adapter-registry-snapshot.v1', {
      schemaVersion: 'adapter-registry-snapshot.v1' as const,
      revisionInputs: { authorityRevision: 'test-registry-v1' },
      manifests,
    }),
  );
}

export function fixtureBehaviorContractRegistry(): BehaviorContractRegistrySnapshot {
  return BehaviorContractRegistrySnapshotSchema.parse(
    sealArtifact('behavior-contract-registry-snapshot.v1', {
      schemaVersion: 'behavior-contract-registry-snapshot.v1' as const,
      revisionInputs: { authorityRevision: 'test-behavior-contracts-v1' },
      behaviorContracts: [
        {
          behaviorContractId: 'behavior.chat.history.v1',
          capabilityId: 'conversation.history',
          semanticOperationId: 'chat.completions',
          phase: 'replay' as const,
          area: 'conversation' as const,
          parameterRequirements: [],
          requiredBehaviorContractIds: [],
        },
        {
          behaviorContractId: 'behavior.chat.streaming.v1',
          capabilityId: 'streaming.lifecycle',
          semanticOperationId: 'chat.completions',
          phase: 'stream' as const,
          area: 'streaming' as const,
          parameterRequirements: [],
          requiredBehaviorContractIds: [],
        },
        {
          behaviorContractId: 'behavior.chat.tools.v1',
          capabilityId: 'tools.function-roundtrip',
          semanticOperationId: 'chat.completions',
          phase: 'cross-phase' as const,
          area: 'tools' as const,
          parameterRequirements: [],
          requiredBehaviorContractIds: ['behavior.chat.history.v1'],
        },
      ],
      ...projectUpstreamCapabilities(fixtureCatalogue(), []),
    }),
  );
}
