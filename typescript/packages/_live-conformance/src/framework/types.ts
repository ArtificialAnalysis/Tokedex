import {
  OpaqueIdSchema,
  ProviderIdSchema,
  RegistryIdSchema,
} from '@tokedex/provider-configuration';
import * as z from 'zod';

export const FrameworkIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u);

export const ContentDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);

export const RepositoryIdSchema = z
  .string()
  .min(3)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/u);

const GitSourceRevisionBaseSchema = {
  kind: z.literal('git'),
  repositoryId: RepositoryIdSchema,
  checkoutState: z.literal('clean'),
};

export const SourceRevisionSchema = z.discriminatedUnion('objectFormat', [
  z.strictObject({
    ...GitSourceRevisionBaseSchema,
    objectFormat: z.literal('sha1'),
    commitOid: z.string().regex(/^[0-9a-f]{40}$/u),
    treeOid: z.string().regex(/^[0-9a-f]{40}$/u),
  }),
  z.strictObject({
    ...GitSourceRevisionBaseSchema,
    objectFormat: z.literal('sha256'),
    commitOid: z.string().regex(/^[0-9a-f]{64}$/u),
    treeOid: z.string().regex(/^[0-9a-f]{64}$/u),
  }),
]);

export const EvidencePredicateDefinitionSchema = z.strictObject({
  evidencePredicateId: FrameworkIdSchema,
  requiredEvidencePredicateIds: z.array(FrameworkIdSchema),
});

export const ExecutionContractDefinitionSchema = z.strictObject({
  executorContractId: FrameworkIdSchema,
  executorContractRevision: ContentDigestSchema,
  implementationClosureDigest: ContentDigestSchema,
  supportedEvidencePredicateIds: z.array(FrameworkIdSchema).min(1),
  evidencePredicateDefinitions: z.array(EvidencePredicateDefinitionSchema).min(1),
});

export const ScenarioContractDefinitionBodySchema = z.strictObject({
  scenarioContractId: FrameworkIdSchema,
  scenarioRevision: ContentDigestSchema,
  executorContractId: FrameworkIdSchema,
  executorContractRevision: ContentDigestSchema,
  evidencePredicateIds: z.array(FrameworkIdSchema).min(1),
  requiredScenarioContractIds: z.array(FrameworkIdSchema).optional(),
});

export const ScenarioContractDefinitionSchema = ScenarioContractDefinitionBodySchema.extend({
  contentDigest: ContentDigestSchema,
});

export const ScenarioContractRegistryBodySchema = z.strictObject({
  schemaVersion: z.literal('live-conformance-scenario-contract-registry.v1'),
  registryRevision: ContentDigestSchema,
  executionContracts: z.array(ExecutionContractDefinitionSchema).min(1),
  scenarioContracts: z.array(ScenarioContractDefinitionSchema).min(1),
});

export const ScenarioContractRegistrySnapshotSchema = ScenarioContractRegistryBodySchema.extend({
  contentDigest: ContentDigestSchema,
});

export const RouteContractIdentitySchema = z.strictObject({
  deploymentId: OpaqueIdSchema,
  providerId: ProviderIdSchema,
  providerApiId: OpaqueIdSchema,
  adapterManifestRef: z.strictObject({
    adapterId: RegistryIdSchema,
    adapterVersion: z.string().min(1).max(128),
  }),
  trustedImplementationId: RegistryIdSchema,
  modelId: OpaqueIdSchema,
  endpointId: OpaqueIdSchema,
  upstreamModelId: z.string().min(1).max(512),
  providerTenantId: OpaqueIdSchema,
  operationId: RegistryIdSchema,
  providerDialectId: RegistryIdSchema,
  nativeOperationId: RegistryIdSchema,
  authProfileId: RegistryIdSchema,
  requestContractId: RegistryIdSchema,
  responseContractId: RegistryIdSchema,
  streamContractId: RegistryIdSchema,
  replayContractId: RegistryIdSchema,
  errorContractId: RegistryIdSchema,
  continuationDomainId: RegistryIdSchema,
  continuationPolicyId: RegistryIdSchema,
  maxNativeAttempts: z.number().int().positive().max(16),
  effectiveBehaviorBindingsDigest: ContentDigestSchema,
  fidelityAdmissionDigest: ContentDigestSchema,
});

export const ScenarioParameterValueSchema = z.strictObject({
  behaviorContractId: FrameworkIdSchema,
  parameterId: FrameworkIdSchema,
  value: z.union([z.string().min(1).max(256), z.number().finite(), z.boolean()]),
});

export const ScenarioCaseSchema = z.strictObject({
  caseId: FrameworkIdSchema,
  scenarioContractId: FrameworkIdSchema,
  scenarioRevision: ContentDigestSchema,
  minCalls: z.number().int().positive().max(16),
  maxCalls: z.number().int().positive().max(16),
  route: RouteContractIdentitySchema,
  behaviorContractIds: z.array(FrameworkIdSchema).min(1),
  parameterValues: z.array(ScenarioParameterValueSchema),
});

export const ScenarioCaseAuthoritySchema = z.strictObject({
  scenario: ScenarioCaseSchema,
  scenarioContractDigest: ContentDigestSchema,
  executorContractId: FrameworkIdSchema,
  executorContractRevision: ContentDigestSchema,
  implementationClosureDigest: ContentDigestSchema,
  evidencePredicateIds: z.array(FrameworkIdSchema).min(1),
});

export const ScenarioManifestBodySchema = z.strictObject({
  schemaVersion: z.literal('live-conformance-scenario-manifest.v1'),
  manifestId: FrameworkIdSchema,
  review: z.strictObject({
    decision: z.literal('approved'),
    reviewId: FrameworkIdSchema,
  }),
  source: z.strictObject({
    reviewedSourceDigest: ContentDigestSchema,
    compiledConfigurationRevision: ContentDigestSchema,
    compiledConfigurationDigest: ContentDigestSchema,
  }),
  scenarioContractRegistry: ScenarioContractRegistrySnapshotSchema,
  cases: z.array(ScenarioCaseSchema).min(1),
});

export const ScenarioManifestSchema = ScenarioManifestBodySchema.extend({
  contentDigest: ContentDigestSchema,
});

export const ConformancePlanSchema = z.strictObject({
  schemaVersion: z.literal('live-conformance-plan.v1'),
  planDigest: ContentDigestSchema,
  manifestId: FrameworkIdSchema,
  manifestDigest: ContentDigestSchema,
  scenarioContractRegistryDigest: ContentDigestSchema,
  source: z.strictObject({
    reviewedSourceDigest: ContentDigestSchema,
    compiledConfigurationRevision: ContentDigestSchema,
    compiledConfigurationDigest: ContentDigestSchema,
  }),
  scenarioContractRegistry: ScenarioContractRegistrySnapshotSchema,
  orderedCases: z.array(ScenarioCaseAuthoritySchema).min(1),
});

export type SourceRevision = z.infer<typeof SourceRevisionSchema>;
export type EvidencePredicateDefinition = z.infer<typeof EvidencePredicateDefinitionSchema>;
export type ExecutionContractDefinition = z.infer<typeof ExecutionContractDefinitionSchema>;
export type ScenarioContractDefinitionBody = z.infer<typeof ScenarioContractDefinitionBodySchema>;
export type ScenarioContractDefinition = z.infer<typeof ScenarioContractDefinitionSchema>;
export type ScenarioContractRegistryBody = z.infer<typeof ScenarioContractRegistryBodySchema>;
export type ScenarioContractRegistrySnapshot = z.infer<typeof ScenarioContractRegistrySnapshotSchema>;
export type RouteContractIdentity = z.infer<typeof RouteContractIdentitySchema>;
export type ScenarioParameterValue = z.infer<typeof ScenarioParameterValueSchema>;
export type ScenarioCase = z.infer<typeof ScenarioCaseSchema>;
export type ScenarioCaseAuthority = z.infer<typeof ScenarioCaseAuthoritySchema>;
export type ScenarioManifestBody = z.infer<typeof ScenarioManifestBodySchema>;
export type ScenarioManifest = z.infer<typeof ScenarioManifestSchema>;
export type ConformancePlan = z.infer<typeof ConformancePlanSchema>;
