import { createUpstreamCapabilityAuthority } from './upstream-capabilities.js';
import * as z from 'zod';

import { assertArtifactDigest } from './artifact-digests.js';
import { canonicalJson, type JsonValue } from './canonical-json.js';
import { validateCompiledProviderConfiguration, type CompiledValidationOptions } from './compiler/validate.js';
import { validateRuntimeCompiledConfiguration } from '#runtime-compiled-validation';
import { readSealedCompiledConfiguration } from './sealed-compiled-configuration.js';
import { reviewedModelGroupStrategyIdentity } from './strategy.js';
import { validateModelMetadataArtifact, type ModelMetadataArtifact } from './model-metadata.js';
import {
  AdapterRegistrySnapshotSchema,
  BehaviorContractRegistrySnapshotSchema,
  CatalogueArtifactSchema,
  CompiledDeploymentSchema,
  CompiledOperationContractSchema,
  CompiledGroupOperationSchema,
  CompiledDeploymentGroupSchema,
  CompiledModelGroupSchema,
  CompiledProviderConfigurationSchema,
  ContentDigestSchema,
  ModelGroupStrategyReferenceSchema,
  CompiledModelGroupStrategySchema,
  ModelGroupStrategyRegistrySnapshotSchema,
  ProjectionContractReferenceSchema,
  ProjectionContractRegistrySnapshotSchema,
  RegistryIdSchema,
  RoutingStrategyReferenceSchema,
  RoutingStrategyRegistrySnapshotSchema,
  TenantConfigurationSchema,
  type AdapterRegistrySnapshot,
  type BehaviorContractRegistrySnapshot,
  type CatalogueArtifact,
  type CompiledProviderConfiguration,
  type CompiledModelGroupStrategy,
  type ModelGroupStrategyRegistrySnapshot,
  type ProjectionContract,
  type ProjectionContractRegistrySnapshot,
  type RoutingStrategy,
  type RoutingStrategyRegistrySnapshot,
  type TenantConfiguration,
} from './schemas.js';
import { assertSecretFreeArtifact } from './secret-safety.js';

export { jsonStringEnd, lineCommentEnd, repeatedJsonKeys } from './json-keys.js';

/**
 * The one committed catalogue file holds every generated document as a named
 * section. Each section except `compiled` is a sealed document stored
 * verbatim. `compiled` is stored with its Group strategies,
 * projection contracts and closure replaced by versioned references into
 * `registries`; its `contentDigest` covers the hydrated document, which is
 * exactly what the compiler emits and every runtime consumer reads.
 */
export const CATALOGUE_FILE_SCHEMA_VERSION = 'compiled-catalogue.v1';
/** The runtime half the package build extracts: no authoring documents, no ledger. */
export const CATALOGUE_RUNTIME_SCHEMA_VERSION = 'compiled-catalogue-runtime.v1';
/** The authoring half the package build extracts for gateway re-authoring. */
export const CATALOGUE_AUTHORING_SCHEMA_VERSION = 'compiled-catalogue-authoring.v1';

const ApprovalRefSchema = z.preprocess((value) => Array.isArray(value)
  && Reflect.ownKeys(value).some((key) => !['0', '1', '2', 'length'].includes(String(key))) ? undefined : value,
z.tuple([RegistryIdSchema, RegistryIdSchema, RegistryIdSchema]));
const approvalFields = { reviewedDegradationApprovalRefs: z.array(ApprovalRefSchema).min(1).optional() };
const encodedFidelityAdmission = CompiledOperationContractSchema.shape.fidelityAdmission
  .omit({ degradationDecisions: true }).extend({ degradationDecisions: z.array(ApprovalRefSchema) });
const encodedApprovalFields = { ...approvalFields, fidelityAdmission: encodedFidelityAdmission };
const EncodedOperationSchema = CompiledOperationContractSchema.omit({ reviewedDegradationApprovals: true }).extend(encodedApprovalFields);
const EncodedGroupOperationSchema = CompiledGroupOperationSchema.omit({ reviewedDegradationApprovals: true }).extend(encodedApprovalFields);
// Operation references are hydrated before the full deployment refinements run.
const EncodedDeploymentSchema = z.strictObject({ ...CompiledDeploymentSchema.shape, operations: z.array(EncodedOperationSchema).min(1) });
const EncodedDeploymentGroupSchema = CompiledDeploymentGroupSchema
  .omit({ projectionContract: true, routingStrategy: true })
  .extend({
    operations: z.array(EncodedGroupOperationSchema).min(1),
    projectionContractRef: ProjectionContractReferenceSchema,
    routingStrategyRef: RoutingStrategyReferenceSchema,
  });

const EncodedStrategyReferenceSchema = ModelGroupStrategyReferenceSchema.extend({ strategyDigest: ContentDigestSchema });
const EncodedModelGroupBaseSchema = CompiledModelGroupSchema.omit({ modelGroupStrategy: true, strategySource: true });
const EncodedModelGroupSchema = z.union([
  EncodedModelGroupBaseSchema.extend({ strategySource: z.literal('reviewed'), modelGroupStrategyRef: EncodedStrategyReferenceSchema }),
  EncodedModelGroupBaseSchema.extend({ strategySource: z.literal('operator'), modelGroupStrategy: CompiledModelGroupStrategySchema }),
]);
const EncodedModelGroupStrategySchema = z.union([EncodedStrategyReferenceSchema, CompiledModelGroupStrategySchema]);

const CompiledClosureSchema = z.strictObject({
  behaviorContractIds: z.array(RegistryIdSchema),
  parameterDomainIds: z.array(RegistryIdSchema),
  projectionContracts: z.array(ProjectionContractReferenceSchema),
  routingStrategies: z.array(RoutingStrategyReferenceSchema),
  modelGroupStrategies: z.array(EncodedModelGroupStrategySchema).min(1).optional(),
});

export const EncodedCompiledSectionSchema = CompiledProviderConfigurationSchema
  .omit({
    behaviorContractDefinitions: true,
    parameterDomainDefinitions: true,
    projectionContracts: true,
    routingStrategies: true,
    modelGroupStrategies: true,
    deploymentGroups: true,
    deployments: true,
    modelGroups: true,
  })
  .extend({
    deployments: z.array(EncodedDeploymentSchema),
    deploymentGroups: z.array(EncodedDeploymentGroupSchema),
    modelGroups: z.array(EncodedModelGroupSchema).min(1).optional(),
    closure: CompiledClosureSchema,
  });

export type EncodedCompiledSection = z.infer<typeof EncodedCompiledSectionSchema>;

const RegistriesSchema = z.strictObject({
  adapter: z.unknown(),
  behaviorContract: z.unknown(),
  projectionContract: z.unknown(),
  routingStrategy: z.unknown(),
  modelGroupStrategy: z.unknown().optional(),
});

const ObjectSchema = z.record(z.string(), z.unknown());

const CatalogueFileEnvelopeSchema = z.strictObject({
  schemaVersion: z.literal(CATALOGUE_FILE_SCHEMA_VERSION),
  compiled: ObjectSchema,
  registries: RegistriesSchema,
  modelMetadata: ObjectSchema.optional(),
  authoring: z.strictObject({ catalogue: ObjectSchema, tenantConfiguration: ObjectSchema }),
});

const CatalogueRuntimeEnvelopeSchema = z.strictObject({
  schemaVersion: z.literal(CATALOGUE_RUNTIME_SCHEMA_VERSION),
  compiled: ObjectSchema,
  registries: RegistriesSchema,
  modelMetadata: ObjectSchema.optional(),
});

const CatalogueAuthoringEnvelopeSchema = z.strictObject({
  schemaVersion: z.literal(CATALOGUE_AUTHORING_SCHEMA_VERSION),
  catalogue: ObjectSchema,
  tenantConfiguration: ObjectSchema,
});

export interface CatalogueRegistries {
  readonly adapter: AdapterRegistrySnapshot;
  readonly behaviorContract: BehaviorContractRegistrySnapshot;
  readonly projectionContract: ProjectionContractRegistrySnapshot;
  readonly routingStrategy: RoutingStrategyRegistrySnapshot;
  readonly modelGroupStrategy?: ModelGroupStrategyRegistrySnapshot;
}

export interface CatalogueRuntime {
  readonly compiled: CompiledProviderConfiguration;
  readonly registries: CatalogueRegistries;
  readonly modelMetadata?: ModelMetadataArtifact;
}

export interface CatalogueAuthoring {
  readonly catalogue: CatalogueArtifact;
  readonly tenantConfiguration: TenantConfiguration;
}

export interface CatalogueContents extends CatalogueRuntime, CatalogueAuthoring {}

type Ref = { readonly id: string; readonly version: string };
const refKey = (ref: Ref) => `${ref.id}\u0000${ref.version}`;
const projectionRef = (contract: ProjectionContract): Ref =>
  ({ id: contract.projectionContractId, version: contract.projectionContractVersion });
const routingRef = (strategy: RoutingStrategy): Ref =>
  ({ id: strategy.routingStrategyId, version: strategy.routingStrategyVersion });
const modelGroupRef = (strategy: Pick<CompiledModelGroupStrategy, 'modelGroupStrategyId' | 'modelGroupStrategyVersion'>): Ref =>
  ({ id: strategy.modelGroupStrategyId, version: strategy.modelGroupStrategyVersion });

function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a as JsonValue) === canonicalJson(b as JsonValue);
}

function indexOnce<T>(values: readonly T[], key: (value: T) => string, label: string): Map<string, T> {
  const index = new Map<string, T>();
  for (const value of values) {
    const id = key(value);
    if (index.has(id)) throw new Error(`catalogue registries repeat ${label} ${id.replace('\u0000', '@')}`);
    index.set(id, value);
  }
  return index;
}

interface RegistryIndex {
  readonly behaviorContracts: Map<string, BehaviorContractRegistrySnapshot['behaviorContracts'][number]>;
  readonly parameterDomains: Map<string, BehaviorContractRegistrySnapshot['parameterDomains'][number]>;
  readonly projectionContracts: Map<string, ProjectionContract>;
  readonly routingStrategies: Map<string, RoutingStrategy>;
  readonly modelGroupStrategies: Map<string, ModelGroupStrategyRegistrySnapshot['strategies'][number]>;
}

function indexRegistries(registries: CatalogueRegistries): RegistryIndex {
  return {
    behaviorContracts: indexOnce(registries.behaviorContract.behaviorContracts, (entry) => entry.behaviorContractId, 'behavior contract'),
    parameterDomains: indexOnce(registries.behaviorContract.parameterDomains, (entry) => entry.parameterDomainId, 'parameter domain'),
    projectionContracts: indexOnce(registries.projectionContract.contracts, (entry) => refKey(projectionRef(entry)), 'projection contract'),
    routingStrategies: indexOnce(registries.routingStrategy.strategies, (entry) => refKey(routingRef(entry)), 'routing strategy'),
    modelGroupStrategies: indexOnce(registries.modelGroupStrategy?.strategies ?? [], (entry) => refKey({ id: entry.id, version: entry.version }), 'ModelGroup strategy'),
  };
}

function lookup<T>(index: Map<string, T>, key: string, label: string): T {
  const value = index.get(key);
  if (value === undefined) throw new Error(`compiled section references ${label} ${key.replace('\u0000', '@')}, which the registries lack`);
  return value;
}

function referenced<T>(index: Map<string, T>, key: string, inline: T, label: string): void {
  if (!sameJson(lookup(index, key, label), inline)) {
    throw new Error(`compiled ${label} ${key.replace('\u0000', '@')} differs from its registry entry`);
  }
}

/** A compiled reference carries its offline digest; hydration never hashes a strategy. */
function referencedModelGroupStrategy(index: RegistryIndex, ref: z.infer<typeof EncodedStrategyReferenceSchema>): CompiledModelGroupStrategy {
  const source = lookup(index.modelGroupStrategies, refKey(modelGroupRef(ref)), 'ModelGroup strategy');
  return reviewedModelGroupStrategyIdentity({ ...source, strategyDigest: ref.strategyDigest });
}

function modelGroupStrategyReference(index: RegistryIndex, strategy: CompiledModelGroupStrategy): z.infer<typeof EncodedStrategyReferenceSchema> {
  const ref = { modelGroupStrategyId: strategy.modelGroupStrategyId, modelGroupStrategyVersion: strategy.modelGroupStrategyVersion, strategyDigest: strategy.strategyDigest };
  if (!sameJson(referencedModelGroupStrategy(index, ref), strategy)) throw new Error('compiled ModelGroup strategy differs from its registry entry');
  return ref;
}

type Approval = NonNullable<CompiledProviderConfiguration['deployments'][number]['operations'][number]['reviewedDegradationApprovals']>[number];
type ApprovalRef = z.infer<typeof ApprovalRefSchema>;
const approvalKey = (ref: Pick<Approval, 'degradationId' | 'clientDialectId' | 'reportCarrierId'>) => `${ref.degradationId}\0${ref.clientDialectId}\0${ref.reportCarrierId}`;
const approvalRef = ({ degradationId, clientDialectId, reportCarrierId }: Approval): ApprovalRef => [degradationId, clientDialectId, reportCarrierId];

function approvalResolver(registries: CatalogueRegistries) {
  const manifests = indexOnce(registries.adapter.manifests, (manifest) => refKey({ id: manifest.adapterId, version: manifest.adapterVersion }), 'adapter manifest');
  const indexed = new Map([...manifests].map(([key, manifest]) => [key, {
    manifest,
    operations: indexOnce(manifest.operations, (operation) => operation.operationId, 'adapter operation'),
  }]));
  return (deployment: CompiledProviderConfiguration['deployments'][number] | z.infer<typeof EncodedDeploymentSchema>, operationId: string, ref: ApprovalRef): Approval => {
    const [degradationId, clientDialectId, reportCarrierId] = ref;
    const { manifest, operations } = lookup(indexed, refKey({ id: deployment.adapterManifestRef.adapterId, version: deployment.adapterManifestRef.adapterVersion }), 'adapter manifest');
    if (manifest.trustedImplementationId !== deployment.trustedImplementationId) throw new Error('Reviewed approval implementation mismatch');
    const operation = lookup(operations, operationId, 'adapter operation');
    const rule = lookup(indexOnce(operation.degradationRules, (rule) => rule.degradationId, 'degradation rule'), degradationId, 'degradation rule');
    if (rule.operationId !== operationId) throw new Error('Reviewed approval operation mismatch');
    lookup(indexOnce(operation.reportCarriers, (carrier) => `${carrier.clientDialectId}\0${carrier.reportCarrierId}`, 'report carrier'), `${clientDialectId}\0${reportCarrierId}`, 'report carrier');
    return { ...rule, clientDialectId, reportCarrierId };
  };
}

function encodeApprovals<T extends { reviewedDegradationApprovals?: Approval[] | undefined; fidelityAdmission: CompiledProviderConfiguration['deployments'][number]['operations'][number]['fidelityAdmission'] }>(operation: T, resolve: (ref: ApprovalRef) => Approval, resolveDecision = resolve) {
  const { reviewedDegradationApprovals, fidelityAdmission, ...rest } = operation;
  const { degradationDecisions, ...admission } = fidelityAdmission;
  const encode = (approval: Approval, contextual = resolve) => {
    const ref = approvalRef(approval);
    if (!sameJson(contextual(ref), approval)) throw new Error('Reviewed approval differs from contextual authority');
    return ref;
  };
  return { ...rest, fidelityAdmission: { ...admission, degradationDecisions: degradationDecisions.map((decision) => encode(decision, resolveDecision)) }, ...(reviewedDegradationApprovals === undefined ? {} : {
    reviewedDegradationApprovalRefs: reviewedDegradationApprovals.map((approval) => encode(approval)),
  }) };
}

function hydrateApprovals<T extends { reviewedDegradationApprovalRefs?: ApprovalRef[] | undefined; fidelityAdmission: z.infer<typeof encodedFidelityAdmission> }>(operation: T, resolve: (ref: ApprovalRef) => Approval, resolveDecision = resolve) {
  const { reviewedDegradationApprovalRefs, fidelityAdmission, ...rest } = operation;
  const { degradationDecisions, ...admission } = fidelityAdmission;
  return { ...rest, fidelityAdmission: { ...admission, degradationDecisions: degradationDecisions.map(resolveDecision) }, ...(reviewedDegradationApprovalRefs === undefined ? {} : { reviewedDegradationApprovals: reviewedDegradationApprovalRefs.map(resolve) }) };
}

function groupApprovalResolver(deployments: CompiledProviderConfiguration['deployments'], resolve: ReturnType<typeof approvalResolver>) {
  const index = indexOnce(deployments, (deployment) => deployment.deploymentId, 'deployment');
  return (memberIds: readonly string[], slice: { operationId: string; providerDialectId: string }, ref: ApprovalRef, active = false): Approval => {
    // A wire slice's decisions and approvals are the union of its members',
    // so each reference resolves against the members that declare it. Where
    // they differ only in default eligibility, the eligible one is the
    // slice's, as the compiler merges them.
    const key = ref.join('\0');
    const declaring = memberIds.flatMap((memberId) => {
      const member = lookup(index, memberId, 'static member');
      const operation = lookup(indexOnce(member.operations, (operation) => operation.operationId, 'member operation'), slice.operationId, 'member operation');
      if (operation.providerDialectId !== slice.providerDialectId) return [];
      const declared = active ? operation.fidelityAdmission.degradationDecisions : operation.reviewedDegradationApprovals ?? [];
      const decision = declared.find((candidate) => approvalKey(candidate) === key);
      return decision === undefined ? [] : [{ member, decision }];
    });
    const chosen = declaring.find(({ decision }) => decision.defaultEligible !== false) ?? declaring[0];
    if (active) return resolve(chosen?.member ?? lookup(index, memberIds[0]!, 'static member'), slice.operationId, ref);
    return chosen?.decision ?? lookup(new Map<string, Approval>(), key, 'member approval');
  };
}

/** Replace every inlined registry entry in a compiled document with its versioned reference. */
export function encodeCompiledSection(
  compiled: CompiledProviderConfiguration,
  registries: CatalogueRegistries,
): EncodedCompiledSection {
  CompiledProviderConfigurationSchema.parse(compiled);
  const index = indexRegistries(registries);
  const resolveApproval = approvalResolver(registries);
  const resolveGroupApproval = groupApprovalResolver(compiled.deployments, resolveApproval);
  const {
    behaviorContractDefinitions,
    parameterDomainDefinitions,
    projectionContracts,
    routingStrategies,
    modelGroupStrategies,
    deploymentGroups,
    modelGroups,
    ...rest
  } = compiled;
  for (const contract of behaviorContractDefinitions) referenced(index.behaviorContracts, contract.behaviorContractId, contract, 'behavior contract');
  for (const domain of parameterDomainDefinitions) referenced(index.parameterDomains, domain.parameterDomainId, domain, 'parameter domain');
  for (const contract of projectionContracts) referenced(index.projectionContracts, refKey(projectionRef(contract)), contract, 'projection contract');
  for (const strategy of routingStrategies) referenced(index.routingStrategies, refKey(routingRef(strategy)), strategy, 'routing strategy');
  // Operator definitions belong to the compiled plan, never to the reviewed registry.
  const operatorStrategies = new Set((modelGroups ?? []).filter((group) => group.strategySource === 'operator').map((group) => refKey(modelGroupRef(group.modelGroupStrategy))));
  const encoded = {
    ...rest,
    deployments: compiled.deployments.map((deployment) => ({ ...deployment, operations: deployment.operations.map((operation) => encodeApprovals(operation, (ref) => resolveApproval(deployment, operation.operationId, ref))) })),
    deploymentGroups: deploymentGroups.map(({ projectionContract, routingStrategy, ...group }) => {
      referenced(index.projectionContracts, refKey(projectionRef(projectionContract)), projectionContract, 'projection contract');
      referenced(index.routingStrategies, refKey(routingRef(routingStrategy)), routingStrategy, 'routing strategy');
      return {
        ...group,
        operations: group.operations.map((operation) => encodeApprovals(operation, (ref) => resolveGroupApproval(group.deploymentIds, operation, ref), (ref) => resolveGroupApproval(group.deploymentIds, operation, ref, true))),
        projectionContractRef: {
          projectionContractId: projectionContract.projectionContractId,
          projectionContractVersion: projectionContract.projectionContractVersion,
        },
        routingStrategyRef: {
          routingStrategyId: routingStrategy.routingStrategyId,
          routingStrategyVersion: routingStrategy.routingStrategyVersion,
        },
      };
    }),
    ...(modelGroups === undefined ? {} : {
      modelGroups: modelGroups.map(({ modelGroupStrategy, ...group }) => {
        if (group.strategySource === 'operator') return { ...group, modelGroupStrategy };
        return {
          ...group,
          modelGroupStrategyRef: modelGroupStrategyReference(index, modelGroupStrategy),
        };
      }),
    }),
    closure: {
      behaviorContractIds: behaviorContractDefinitions.map((contract) => contract.behaviorContractId),
      parameterDomainIds: parameterDomainDefinitions.map((domain) => domain.parameterDomainId),
      projectionContracts: projectionContracts.map((contract) => ({
        projectionContractId: contract.projectionContractId,
        projectionContractVersion: contract.projectionContractVersion,
      })),
      routingStrategies: routingStrategies.map((strategy) => ({
        routingStrategyId: strategy.routingStrategyId,
        routingStrategyVersion: strategy.routingStrategyVersion,
      })),
      ...(modelGroupStrategies === undefined ? {} : {
        modelGroupStrategies: modelGroupStrategies.map((strategy) => operatorStrategies.has(refKey(modelGroupRef(strategy))) ? strategy : modelGroupStrategyReference(index, strategy)),
      }),
    },
  };
  return EncodedCompiledSectionSchema.parse(encoded);
}

/**
 * Resolve every reference back into the document the compiler emitted. The
 * result is unvalidated; callers pass it to `validateCompiledProviderConfiguration`,
 * which checks its digest.
 */
export function hydrateCompiledSection(section: unknown, registries: CatalogueRegistries): unknown {
  const encoded = EncodedCompiledSectionSchema.parse(section);
  const index = indexRegistries(registries);
  const resolveApproval = approvalResolver(registries);
  const deployments = encoded.deployments.map((deployment) => ({ ...deployment, operations: deployment.operations.map((operation) => hydrateApprovals(operation, (ref) => resolveApproval(deployment, operation.operationId, ref))) }));
  const resolveGroupApproval = groupApprovalResolver(deployments, resolveApproval);
  const { closure, deploymentGroups, modelGroups, ...rest } = encoded;
  const projection = (ref: z.infer<typeof ProjectionContractReferenceSchema>) =>
    lookup(index.projectionContracts, refKey({ id: ref.projectionContractId, version: ref.projectionContractVersion }), 'projection contract');
  const routing = (ref: z.infer<typeof RoutingStrategyReferenceSchema>) =>
    lookup(index.routingStrategies, refKey({ id: ref.routingStrategyId, version: ref.routingStrategyVersion }), 'routing strategy');
  const modelGroupStrategy = (ref: z.infer<typeof EncodedStrategyReferenceSchema>) => referencedModelGroupStrategy(index, ref);
  return {
    ...rest,
    deployments,
    behaviorContractDefinitions: closure.behaviorContractIds.map((id) => lookup(index.behaviorContracts, id, 'behavior contract')),
    parameterDomainDefinitions: closure.parameterDomainIds.map((id) => lookup(index.parameterDomains, id, 'parameter domain')),
    projectionContracts: closure.projectionContracts.map(projection),
    routingStrategies: closure.routingStrategies.map(routing),
    ...(closure.modelGroupStrategies === undefined ? {} : { modelGroupStrategies: closure.modelGroupStrategies.map((strategy) => 'language' in strategy ? strategy : modelGroupStrategy(strategy)) }),
    deploymentGroups: deploymentGroups.map(({ projectionContractRef, routingStrategyRef, ...group }) => ({
      ...group,
      operations: group.operations.map((operation) => hydrateApprovals(operation, (ref) => resolveGroupApproval(group.deploymentIds, operation, ref), (ref) => resolveGroupApproval(group.deploymentIds, operation, ref, true))),
      projectionContract: projection(projectionContractRef),
      routingStrategy: routing(routingStrategyRef),
    })),
    ...(modelGroups === undefined ? {} : {
      modelGroups: modelGroups.map((group) => {
        if (group.strategySource === 'operator') return group;
        const { modelGroupStrategyRef, ...rest } = group;
        return { ...rest, modelGroupStrategy: modelGroupStrategy(modelGroupStrategyRef) };
      }),
    }),
  };
}

function sealed<T extends { contentDigest: string; revision: string; revisionInputs: object }>(
  domain: string,
  schema: z.ZodType<T>,
  value: unknown,
  label: string,
): T {
  if (value === undefined) throw new Error(`catalogue file lacks the ${label} section`);
  const document = schema.parse(value);
  assertArtifactDigest(domain, document as never);
  assertSecretFreeArtifact(document as unknown as JsonValue);
  return document;
}

function readRegistries(value: z.infer<typeof RegistriesSchema>): CatalogueRegistries {
  return {
    adapter: sealed('adapter-registry-snapshot.v1', AdapterRegistrySnapshotSchema, value.adapter, 'adapter registry'),
    behaviorContract: sealed('behavior-contract-registry-snapshot.v1', BehaviorContractRegistrySnapshotSchema, value.behaviorContract, 'behavior contract registry'),
    projectionContract: sealed('projection-contract-registry-snapshot.v1', ProjectionContractRegistrySnapshotSchema, value.projectionContract, 'projection contract registry'),
    routingStrategy: sealed('routing-strategy-registry-snapshot.v1', RoutingStrategyRegistrySnapshotSchema, value.routingStrategy, 'routing strategy registry'),
    ...(value.modelGroupStrategy === undefined ? {} : {
      modelGroupStrategy: sealed('model-group-strategy-registry-snapshot.v1', ModelGroupStrategyRegistrySnapshotSchema, value.modelGroupStrategy, 'ModelGroup strategy registry'),
    }),
  };
}

function mustEqual(actual: string | undefined, expected: string | undefined, what: string): void {
  if (actual !== expected) throw new Error(`catalogue file ${what} does not match its sibling section`);
}

function assertCompiledNamesRegistries(compiled: CompiledProviderConfiguration, registries: CatalogueRegistries): void {
  const inputs = compiled.revisionInputs;
  mustEqual(inputs.adapterRegistryDigest, registries.adapter.contentDigest, 'compiled adapter registry digest');
  mustEqual(inputs.behaviorContractRegistry.contentDigest, registries.behaviorContract.contentDigest, 'compiled behavior registry digest');
  mustEqual(inputs.behaviorContractRegistry.revision, registries.behaviorContract.revision, 'compiled behavior registry revision');
  mustEqual(inputs.projectionContractRegistryDigest, registries.projectionContract.contentDigest, 'compiled projection registry digest');
  mustEqual(inputs.routingStrategyRegistryDigest, registries.routingStrategy.contentDigest, 'compiled routing registry digest');
  if (inputs.modelGroupStrategyRegistryDigest !== undefined || registries.modelGroupStrategy !== undefined) {
    mustEqual(inputs.modelGroupStrategyRegistryDigest, registries.modelGroupStrategy?.contentDigest, 'compiled ModelGroup strategy registry digest');
  }
}

const capabilityAuthority = (registries: CatalogueRegistries) =>
  createUpstreamCapabilityAuthority(registries.behaviorContract, { adapterRegistry: registries.adapter });

function readRuntimeSections(
  compiledSection: unknown,
  registrySections: z.infer<typeof RegistriesSchema>,
  metadataSection: unknown,
  readCompiled: (hydrated: unknown, registries: CatalogueRegistries) => CompiledProviderConfiguration,
): CatalogueRuntime {
  const registries = readRegistries(registrySections);
  const compiled = readCompiled(hydrateCompiledSection(compiledSection, registries), registries);
  assertCompiledNamesRegistries(compiled, registries);
  if (metadataSection === undefined) return { compiled, registries };
  const modelMetadata = validateModelMetadataArtifact(metadataSection);
  mustEqual(modelMetadata.revisionInputs.projectionDigest, compiled.revisionInputs.selectorDigest, 'model metadata projection digest');
  return { compiled, registries, modelMetadata };
}

export interface CatalogueRuntimeOptions {
  /**
   * The content digest of the compiled document a package build validated in
   * full against the registries it names. Validation is a pure function of
   * those bytes, so a document that carries this digest is read on its
   * verified seal alone. Any other document takes the host's own validation.
   */
  readonly buildValidatedCompiledDigest?: string;
}

/**
 * The runtime boundary: the sections the package build extracts for hosts.
 * Every sealed section is parsed and digest-checked, the compiled section is
 * hydrated and validated (Workers, and a host reading the document its build
 * validated, check its seal and omit the semantic rebuild), its revision inputs
 * must name the registries it ships with, and any model metadata must name its
 * selector.
 */
export function readCatalogueRuntime(input: unknown, options: CatalogueRuntimeOptions = {}): CatalogueRuntime {
  const envelope = CatalogueRuntimeEnvelopeSchema.parse(input);
  const buildValidated = options.buildValidatedCompiledDigest;
  return readRuntimeSections(envelope.compiled, envelope.registries, envelope.modelMetadata, (hydrated, registries) => {
    // The declared digest only chooses the reader: the sealed read recomputes it from the content.
    const declared = typeof hydrated === 'object' && hydrated !== null ? (hydrated as { readonly contentDigest?: unknown }).contentDigest : undefined;
    return buildValidated !== undefined && declared === buildValidated
      ? readSealedCompiledConfiguration(hydrated)
      : validateRuntimeCompiledConfiguration(hydrated, capabilityAuthority(registries));
  });
}

/** The authoring half the package build extracts: the two sealed source documents. */
export function readCatalogueAuthoring(input: unknown): CatalogueAuthoring {
  const envelope = CatalogueAuthoringEnvelopeSchema.parse(input);
  return {
    catalogue: sealed('catalogue.v1', CatalogueArtifactSchema, envelope.catalogue, 'catalogue'),
    tenantConfiguration: sealed('tenant-configuration.v1', TenantConfigurationSchema, envelope.tenantConfiguration, 'tenant configuration'),
  };
}

/**
 * The full-file boundary, used at generation and on the committed file: the
 * runtime checks, plus the authoring documents, each bound to the compiled
 * document that names them.
 */
export function validateCatalogueFile(input: unknown, options: CompiledValidationOptions = {}): CatalogueContents {
  const envelope = CatalogueFileEnvelopeSchema.parse(input);
  const runtime = readRuntimeSections(envelope.compiled, envelope.registries, envelope.modelMetadata,
    (compiled, registries) => validateCompiledProviderConfiguration(compiled, capabilityAuthority(registries), undefined, options));
  const authoring = readCatalogueAuthoring({ schemaVersion: CATALOGUE_AUTHORING_SCHEMA_VERSION, ...envelope.authoring });
  const { compiled } = runtime;
  mustEqual(compiled.revisionInputs.catalogueDigest, authoring.catalogue.contentDigest, 'compiled catalogue digest');
  mustEqual(compiled.revisionInputs.tenantConfigurationDigest, authoring.tenantConfiguration.contentDigest, 'compiled tenant digest');
  mustEqual(compiled.revisionInputs.selectorDigest, authoring.catalogue.revisionInputs.selectorDigest, 'compiled selector digest');
  return { ...runtime, ...authoring };
}

/** Assemble the one catalogue file, refusing anything the full-file boundary would refuse. */
export function composeCatalogueFile(contents: CatalogueContents): JsonValue {
  const file = {
    schemaVersion: CATALOGUE_FILE_SCHEMA_VERSION,
    compiled: encodeCompiledSection(contents.compiled, contents.registries),
    registries: contents.registries,
    ...(contents.modelMetadata === undefined ? {} : { modelMetadata: contents.modelMetadata }),
    authoring: { catalogue: contents.catalogue, tenantConfiguration: contents.tenantConfiguration },
  } as unknown as JsonValue;
  const read = validateCatalogueFile(file);
  if (!sameJson(read.compiled, contents.compiled)) {
    throw new Error('catalogue file does not hydrate to the compiled document it was composed from');
  }
  return file;
}

/** The two halves the package build writes, for a test to compare with the build step's output. */
export function splitCatalogueFile(input: unknown): { readonly runtime: JsonValue; readonly authoring: JsonValue } {
  const envelope = CatalogueFileEnvelopeSchema.parse(input);
  return {
    runtime: {
      schemaVersion: CATALOGUE_RUNTIME_SCHEMA_VERSION,
      compiled: envelope.compiled,
      registries: envelope.registries,
      ...(envelope.modelMetadata === undefined ? {} : { modelMetadata: envelope.modelMetadata }),
    } as JsonValue,
    authoring: {
      schemaVersion: CATALOGUE_AUTHORING_SCHEMA_VERSION,
      ...envelope.authoring,
    } as JsonValue,
  };
}
