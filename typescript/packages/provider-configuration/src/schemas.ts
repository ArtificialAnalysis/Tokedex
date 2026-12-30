import * as z from 'zod';
import { REASONING_EFFORTS } from '@tokedex/core';
import { parseStrategyTreeValue, type Strategy, type StrategyPredicate, type StrategyTree } from './strategy-tree.js';
import { ModelGroupFailureClassSchema } from './model-group-failure-classes.js';
import { NativeBlockSchema } from './native-registry/registry.js';
import { RegistryIdSchema } from './registry-id.js';
import { assertTenantEndpointTemplate, assertTenantSlotReferences } from './tenant-slots.js';

export { CHAT_REASONING_OUTPUT, CHAT_REASONING_OUTPUT_STATES } from './chat-reasoning-output.js';
export { ModelGroupFailureClassSchema, RegistryIdSchema };

const opaqueIdPattern = /^[^\u0000-\u001f\u007f]+$/u;

export const OpaqueIdSchema = z.string().min(1).max(256).regex(opaqueIdPattern);
export const ProviderIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u);
export const ContentDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);

export const TrustedOriginSchema = z.string().url().superRefine((value, context) => {
  const url = new URL(value);
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    context.addIssue({ code: 'custom', message: 'Origin must use HTTPS, except reviewed loopback HTTP' });
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    context.addIssue({ code: 'custom', message: 'Origin must not contain credentials, query, or fragment' });
  }
  const canonical = `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  if (value !== canonical || url.pathname.includes('//')) {
    context.addIssue({ code: 'custom', message: 'Origin path must use canonical absolute URL spelling' });
  }
});

export const AdapterManifestReferenceSchema = z.strictObject({
  adapterId: RegistryIdSchema,
  adapterVersion: z.string().min(1).max(128),
});

export const BehaviorContractBindingSchema = z.strictObject({
  behaviorContractId: RegistryIdSchema,
  parameterBindings: z.array(z.strictObject({
    parameterId: RegistryIdSchema,
    parameterDomainId: RegistryIdSchema,
  })),
});

export const BehaviorContractBindingsSchema = z.array(BehaviorContractBindingSchema);

export const BehaviorContractDefinitionSchema = z.strictObject({
  behaviorContractId: RegistryIdSchema,
  capabilityId: RegistryIdSchema,
  semanticOperationId: RegistryIdSchema,
  phase: z.enum(['request', 'response', 'stream', 'replay', 'cross-phase']),
  area: z.enum(['conversation', 'reasoning', 'tools', 'structured-output', 'streaming', 'continuation']),
  parameterRequirements: z.array(z.strictObject({
    parameterId: RegistryIdSchema,
    required: z.boolean(),
  })),
  requiredBehaviorContractIds: z.array(RegistryIdSchema),
});

const EnumParameterDomainSchema = z.strictObject({
  kind: z.literal('enum'),
  values: z.array(z.union([z.string().min(1).max(256), z.number().finite(), z.boolean()])).min(1),
});

const IntegerRangeParameterDomainSchema = z.strictObject({
  kind: z.literal('integer-range'),
  minimum: z.number().int(),
  maximum: z.number().int(),
  step: z.number().int().positive(),
});

export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);
export const ReasoningSummarySchema = z.enum(['auto', 'concise', 'detailed']);

/**
 * A route that takes named thinking levels but no token budget, with the
 * budget each level stands for. Best effort sends a budget as the level whose
 * budget is nearest; a tie goes to the lower level, since a budget is a ceiling.
 */
export const ThinkingBudgetLevelsSchema = z.array(z.strictObject({
  effort: ReasoningEffortSchema,
  budgetTokens: z.number().int().nonnegative().safe(),
})).min(1).refine((levels) => levels.every((level, index) => index === 0 || level.budgetTokens > levels[index - 1]!.budgetTokens), 'Thinking budget levels must have strictly increasing budgets')
  .refine((levels) => new Set(levels.map((level) => level.effort)).size === levels.length, 'Thinking budget levels must name each effort once');

export const EndpointRouteFactSchema = z.strictObject({
  operationId: RegistryIdSchema,
  nativeOperationId: RegistryIdSchema,
  hostDefaultReasoningEffort: ReasoningEffortSchema.optional(),
  /** A closed schema may retain optional properties on this provider wire. Absence means unverified. */
  optionalSchemaProperties: z.enum(['with-strict', 'without-strict']).optional(),
  /** The keywords and string formats this provider wire refuses in a strict schema, of those most hosts take. */
  strictSchemaRefuses: z.array(z.string().min(1)).optional(),
  thinkingBudgetLevels: ThinkingBudgetLevelsSchema.optional(),
  /** The upstream answers an error to stop sequences on this route. */
  stopSequencesRefused: z.literal(true).optional(),
  /** The reasoning upstream ends the answer at a stop sequence and never at one in its reasoning on this route. */
  stopSequencesAnswerOnly: z.literal(true).optional(),
  maxToolDefinitions: z.number().int().positive().optional(),
  requiresExplicitToolChoice: z.literal(true).optional(),
  behaviorBindings: BehaviorContractBindingsSchema,
  degradationIds: z.array(RegistryIdSchema),
});

export const UpstreamIdentitySchema = z.strictObject({
  providerApiId: OpaqueIdSchema,
  upstreamModelId: z.string().min(1).max(512),
});

export const ParameterDomainBindingScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('upstreams'), upstreams: z.array(UpstreamIdentitySchema).min(1).refine((values) => new Set(values.map((value) => JSON.stringify([value.providerApiId, value.upstreamModelId]))).size === values.length, 'Duplicate upstream in domain binding scope') }),
  z.strictObject({ kind: z.literal('ceiling-only') }),
  z.strictObject({ kind: z.literal('unscoped') }),
]);

export const UpstreamCapabilityDeclarationSchema = UpstreamIdentitySchema.extend({
  modelId: OpaqueIdSchema,
  endpointId: OpaqueIdSchema,
  adapterManifestRef: AdapterManifestReferenceSchema,
  native: NativeBlockSchema.nullable(),
  routes: z.array(EndpointRouteFactSchema).min(1),
});

export const ParameterDomainDefinitionSchema = z.strictObject({
  parameterDomainId: RegistryIdSchema,
  parameterId: RegistryIdSchema,
  bindingScope: ParameterDomainBindingScopeSchema,
  domain: z.discriminatedUnion('kind', [EnumParameterDomainSchema, IntegerRangeParameterDomainSchema]),
});

export const BehaviorContractRegistrySnapshotSchema = z.strictObject({
  schemaVersion: z.literal('behavior-contract-registry-snapshot.v1'),
  revision: ContentDigestSchema,
  revisionInputs: z.strictObject({
    authorityRevision: z.string().min(1).max(256),
  }),
  contentDigest: ContentDigestSchema,
  behaviorContracts: z.array(BehaviorContractDefinitionSchema),
  parameterDomains: z.array(ParameterDomainDefinitionSchema),
  upstreamCapabilities: z.array(UpstreamCapabilityDeclarationSchema).refine((values) => new Set(values.map((value) => JSON.stringify([value.providerApiId, value.upstreamModelId]))).size === values.length, 'Duplicate upstream capability declaration'),
});

export const ProviderSchema = z.strictObject({
  providerId: ProviderIdSchema,
  displayName: z.string().min(1).max(256),
});

const awsCompanionReference = z.string().regex(/^[A-Z][A-Z0-9_]{2,127}$/u)
  .refine((name) => !name.startsWith('AA_ROUTER_') && !name.startsWith('TOKEDEX_') && !['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK'].includes(name));

export const AuthProfileDefinitionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('bearer'), header: z.literal('authorization') }),
  z.strictObject({ type: z.literal('api-key'), header: z.string().regex(/^[a-z][a-z0-9-]*$/u)
    .refine((name) => !/^(?:host|content-.*|connection|transfer-encoding|cookie|set-cookie|user-agent|x-forwarded-.*|proxy-.*|sec-.*)$/u.test(name)) }),
  z.strictObject({
    type: z.literal('oauth2-jwt-bearer'),
    header: z.literal('authorization'),
    credentialFormat: z.literal('service-account-json.v1'),
    tokenEndpoint: z.string().max(2048).refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && url.href === value && url.username === '' && url.password === '' && url.search === '' && url.hash === '';
      } catch { return false; }
    }, 'Token endpoint must be a canonical HTTPS URL without credentials, query, or fragment'),
    scope: z.string().max(1024).regex(/^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/u),
    assertionLifetimeSeconds: z.number().int().min(60).max(3600),
    refreshSkewSeconds: z.number().int().min(0),
    exchangeTimeoutSeconds: z.number().int().min(1).max(120),
  }).refine((profile) => profile.refreshSkewSeconds < profile.assertionLifetimeSeconds, 'Refresh skew must be shorter than the assertion lifetime'),
  // The deployment's credential reference holds the secret access key; the
  // companions name the access key id, an optional session token and an
  // optional Bedrock API key, sent as a bearer token when the key pair is not
  // set. The ambient AWS_* names belong to the host (AWS SDKs, KMS custody), never a provider.
  z.strictObject({
    type: z.literal('aws-sigv4'),
    service: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u),
    accessKeyIdReference: awsCompanionReference,
    sessionTokenReference: awsCompanionReference.optional(),
    bearerTokenReference: awsCompanionReference.optional(),
  }).refine((profile) => {
    const names = [profile.accessKeyIdReference, profile.sessionTokenReference, profile.bearerTokenReference].filter((name) => name !== undefined);
    return new Set(names).size === names.length;
  }, 'AWS companion references must differ'),
  // Snowflake key-pair auth: a JWT signed with the deployment's PKCS#8 key for
  // the user its companion names; nothing is exchanged.
  z.strictObject({
    type: z.literal('snowflake-keypair-jwt'),
    header: z.literal('authorization'),
    credentialFormat: z.literal('pkcs8-pem.v1'),
    userReference: awsCompanionReference,
    tokenLifetimeSeconds: z.number().int().min(60).max(3600),
    refreshSkewSeconds: z.number().int().min(0),
  }).refine((profile) => profile.refreshSkewSeconds < profile.tokenLifetimeSeconds, 'Refresh skew must be shorter than the token lifetime'),
]);

const nativePath = z.string().max(2048).refine((path) => {
  const rendered = path.replace('{model}', 'model');
  return /^\/[A-Za-z0-9_~!$&'()*+,;=:@/.-]+(?:\?[A-Za-z0-9_~=&.-]+)?$/u.test(rendered)
    && (!path.includes('{model}') || /\/\{model\}(?=[:/?]|$)/u.test(path) && !path.split('?')[1]?.includes('{model}'))
    && !rendered.includes('//') && !rendered.split(/[/?]/u).some((segment) => segment === '.' || segment === '..');
}, 'Invalid reviewed native request path');

export const NativeTransportSchema = z.strictObject({
  basePath: z.union([z.literal(''), nativePath.refine((path) => !/[?{}]/u.test(path) && !path.endsWith('/'))]),
  requestPath: nativePath,
  streamPath: nativePath.optional(),
  // A Messages host that addresses the model by path and reads the API
  // version from the body. Only the Messages client installs it.
  messagesEnvelope: z.strictObject({
    model: z.literal('path'),
    anthropicVersion: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
    stream: z.literal('path').optional(),
    betas: z.literal('body').optional(),
    streamFraming: z.literal('aws-event-stream').optional(),
    // Beta values the host answers with a 400; a request carrying one is unsupported there.
    refusedBetas: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,127}$/u)).min(1)
      .refine((betas) => new Set(betas).size === betas.length, 'Refused betas are listed once').optional(),
  }).optional(),
}).refine((transport) => transport.messagesEnvelope === undefined
  || [transport.requestPath, transport.streamPath ?? transport.requestPath].every((path) => path.includes('{model}')),
'A Messages envelope requires the model in every request path')
  .refine((transport) => transport.messagesEnvelope?.stream !== 'path'
    || (transport.streamPath !== undefined && transport.streamPath !== transport.requestPath),
  'A Messages envelope that streams by path requires its own stream path');

export const ModelPathSegmentsSchema = z.array(z.string().min(1).max(512)
  .refine((segment) => segment !== '.' && segment !== '..' && !/[\u0000-\u001f\u007f]/u.test(segment))).min(1);

export const TenantSlotsSchema = z.record(RegistryIdSchema, z.strictObject({
  kind: z.enum(['host-label', 'path-segment', 'header']),
  pattern: z.string().min(2).max(512),
  headerName: z.string().min(1).optional(),
})).refine((slots) => Object.keys(slots).length > 0);

export const SlotResolverReferencesSchema = z.record(RegistryIdSchema, z.strictObject({
  kind: z.literal('environment'),
  reference: z.string().regex(/^[A-Z][A-Z0-9_]{2,127}$/u).refine((name) => !name.startsWith('AA_ROUTER_') && !name.startsWith('TOKEDEX_')),
}));

// Reviewed availability of the upstream batch API for this exact endpoint.
// Absence means unreviewed. Unverified means the reviewed sources did not settle availability.
export const NativeBatchSchema = z.strictObject({
  status: z.enum(['supported', 'unsupported', 'unverified']),
  sourceUrls: z.array(z.url({ protocol: /^https$/u, abort: true }).refine((value) => {
    const url = new URL(value);
    return url.username === '' && url.password === '';
  }, 'Native Batch source URL must not contain credentials')).min(1)
    .refine((urls) => new Set(urls).size === urls.length, 'Duplicate native Batch source URL'),
});

/** A provider API can retire submissions for every model. Support is reviewed per endpoint. */
export const NativeBatchSubmissionSchema = NativeBatchSchema.extend({ status: z.literal('unsupported') });

// Transport authority belongs to a ProviderAPI. Model-level evidence remains independent.
const batchPath = z.string().max(512).regex(/^(?:\/[a-zA-Z0-9_-]+)+$/u);
export const NativeBatchTransportSchema = z.strictObject({
  driverId: z.enum(['openai-files', 'xiaomi-files', 'xai-files', 'anthropic-messages', 'google-inline', 'fireworks-datasets']),
  basePath: batchPath,
  originPolicy: z.union([
    z.enum(['root', 'fireworks-management']),
    z.strictObject({
      // The region occupies part of the first DNS label. The reviewed suffix is literal.
      regionalHostTemplate: z.string().max(253).regex(/^[a-z0-9-]*\{region\}[a-z0-9-]*(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/u),
    }),
  ]),
  operations: z.array(z.strictObject({
    nativeOperationId: RegistryIdSchema,
    fileRequestPath: batchPath.optional(),
  })).min(1),
}).superRefine(({ driverId, originPolicy, operations }, context) => {
  if (new Set(operations.map((op) => op.nativeOperationId)).size !== operations.length) {
    context.addIssue({ code: 'custom', message: 'Duplicate native Batch operation' });
  }
  if (operations.some((op) => driverId.endsWith('-files') !== (op.fileRequestPath !== undefined))) {
    context.addIssue({ code: 'custom', message: 'Only file-backed Batch operations require a file request path' });
  }
  if ((driverId === 'xiaomi-files') !== (typeof originPolicy === 'object')
      || (driverId === 'fireworks-datasets') !== (originPolicy === 'fireworks-management')) {
    context.addIssue({ code: 'custom', message: 'Invalid origin policy for Batch driver' });
  }
});

export const ProviderApiSchema = z.strictObject({
  providerApiId: OpaqueIdSchema,
  providerId: ProviderIdSchema,
  displayName: z.string().min(1).max(256),
  origin: z.string().min(1),
  slots: TenantSlotsSchema.optional(),
  authProfiles: z.record(RegistryIdSchema, AuthProfileDefinitionSchema).optional(),
  nativeTransport: NativeTransportSchema.optional(),
  nativeBatchTransport: NativeBatchTransportSchema.optional(),
  nativeBatchSubmission: NativeBatchSubmissionSchema.optional(),
  adapterManifestRef: AdapterManifestReferenceSchema,
}).superRefine((api, context) => {
  try {
    if (api.slots === undefined) TrustedOriginSchema.parse(api.origin);
    assertTenantEndpointTemplate(api.origin, api.slots);
  } catch { context.addIssue({ code: 'custom', message: 'Invalid reviewed Origin template' }); }
});

// The reviewed maximum output tokens the upstream model accepts. It supplies
// the value a wire that requires one gets when the caller states none. It is
// not a filter: a stated maximum crosses to the provider verbatim, above this
// value or below it, and the provider decides.
export const MaxOutputTokensSchema = z.number().int().positive().max(1_000_000);

// The reviewed context window the upstream model accepts, as its vendor
// publishes it. Discovery advertises it; execution never enforces it.
export const ContextWindowTokensSchema = z.number().int().positive().max(100_000_000);

// The UTC day a reviewed model was first added to the catalogue. Generation
// sets it on each model an enabled Group or ModelGroup serves; a catalogue
// model nothing serves, and a model built at run time, such as an operator's
// custom model, has none.
export const ModelAddedAtSchema = z.iso.date();

export const ModelSchema = z.strictObject({
  modelId: OpaqueIdSchema,
  displayName: z.string().min(1).max(256),
  maxOutputTokens: MaxOutputTokensSchema.optional(),
  contextWindowTokens: ContextWindowTokensSchema.optional(),
  addedAt: ModelAddedAtSchema.optional(),
});

export const EndpointVariantSchema = z.strictObject({
  variantId: RegistryIdSchema,
  displayName: z.string().min(1).max(256),
  reasoning: z.enum(['enabled', 'disabled']),
  effort: ReasoningEffortSchema.optional(),
});

export const EndpointVariantsSchema = z.array(EndpointVariantSchema).min(1);

export const OutputTokensPerSecondSchema = z.number().finite().positive();

const StreamCancellationTimingSchema = z.strictObject({
  stopBoundMs: z.number().int().nonnegative(),
  // If reviewed, accounts for output buffered before the gateway sees it.
  relayLagBoundMs: z.number().int().nonnegative().optional(),
});

/** Evidence for one fixed-origin endpoint operation on the named tenant's default tier. */
export const EndpointStreamCancellationSchema = StreamCancellationTimingSchema.extend({
  operationId: RegistryIdSchema,
  nativeOperationId: RegistryIdSchema,
  providerDialectId: RegistryIdSchema,
  wireModelId: z.string().min(1).max(512),
  origin: TrustedOriginSchema,
  providerTenantId: OpaqueIdSchema,
  transportDigest: ContentDigestSchema,
  serviceTier: z.literal('default'),
  evidence: z.strictObject({ documentation: z.url(), reviewedAt: z.iso.date(), method: z.string().trim().min(1) }),
});

const DeprecatedAtSchema = z.iso.date();

export const EndpointSchema = z.strictObject({
  endpointId: OpaqueIdSchema,
  providerApiId: OpaqueIdSchema,
  modelId: OpaqueIdSchema,
  upstreamModelId: z.string().min(1).max(512),
  deprecatedAt: DeprecatedAtSchema.optional(),
  modelPathSegments: ModelPathSegmentsSchema.optional(),
  native: NativeBlockSchema.optional(),
  nativeBatch: NativeBatchSchema.optional(),
  maxOutputTokens: MaxOutputTokensSchema.optional(),
  contextWindowTokens: ContextWindowTokensSchema.optional(),
  streamCancellation: z.array(EndpointStreamCancellationSchema).min(1).optional(),
  routes: z.array(EndpointRouteFactSchema).min(1),
  variants: EndpointVariantsSchema.optional(),
});

const SourceCatalogueRevisionInputsSchema = z.strictObject({
  kind: z.literal('source-projection'),
  sourceSnapshotDigest: ContentDigestSchema,
  selectorDigest: ContentDigestSchema,
  generatorContractVersion: z.literal('provider-catalogue-generator.v1'),
});

const SelectedCatalogueRevisionInputsSchema = z.strictObject({
  kind: z.literal('catalogue-selection'),
  sourceSnapshotDigest: ContentDigestSchema,
  sourceCatalogueDigest: ContentDigestSchema,
  selectorDigest: ContentDigestSchema,
  generatorContractVersion: z.literal('provider-catalogue-generator.v1'),
});

export const CatalogueRevisionInputsSchema = z.discriminatedUnion('kind', [
  SourceCatalogueRevisionInputsSchema,
  SelectedCatalogueRevisionInputsSchema,
]);

export const CatalogueSelectorManifestSchema = z.strictObject({
  schemaVersion: z.literal('catalogue-selector.v1'),
  selectionId: RegistryIdSchema,
  providerIds: z.array(ProviderIdSchema).min(1),
  providerApiIds: z.array(OpaqueIdSchema).min(1),
  modelIds: z.array(OpaqueIdSchema).min(1),
  endpoints: z
    .array(
      z.strictObject({
        endpointId: OpaqueIdSchema,
        routes: z.array(z.strictObject({
          operationId: RegistryIdSchema,
          nativeOperationId: RegistryIdSchema,
        })).min(1),
      }),
    )
    .min(1),
  expectedCardinalities: z.strictObject({
    providers: z.number().int().positive(),
    providerApis: z.number().int().positive(),
    models: z.number().int().positive(),
    endpoints: z.number().int().positive(),
    routes: z.number().int().positive(),
  }),
  factDigests: z.strictObject({
    providers: z.array(z.strictObject({ providerId: ProviderIdSchema, digest: ContentDigestSchema })).min(1),
    providerApis: z.array(z.strictObject({ providerApiId: OpaqueIdSchema, digest: ContentDigestSchema })).min(1),
    models: z.array(z.strictObject({ modelId: OpaqueIdSchema, digest: ContentDigestSchema })).min(1),
    endpoints: z.array(z.strictObject({ endpointId: OpaqueIdSchema, digest: ContentDigestSchema })).min(1),
    routes: z.array(z.strictObject({
      endpointId: OpaqueIdSchema,
      operationId: RegistryIdSchema,
      nativeOperationId: RegistryIdSchema,
      digest: ContentDigestSchema,
    })).min(1),
  }),
});

export const CatalogueArtifactSchema = z.strictObject({
  schemaVersion: z.literal('catalogue.v1'),
  revision: ContentDigestSchema,
  revisionInputs: CatalogueRevisionInputsSchema,
  contentDigest: ContentDigestSchema,
  providers: z.array(ProviderSchema),
  providerApis: z.array(ProviderApiSchema),
  models: z.array(ModelSchema),
  endpoints: z.array(EndpointSchema),
});

export const CredentialResolverReferenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('environment'),
    reference: z.string().regex(/^[A-Z][A-Z0-9_]{2,127}$/u),
  }),
  z.strictObject({
    kind: z.literal('resolver'),
    reference: RegistryIdSchema,
  }),
]);

export const ProviderTenantSchema = z.strictObject({
  providerTenantId: OpaqueIdSchema,
  providerId: ProviderIdSchema,
  credentialResolverRef: CredentialResolverReferenceSchema,
  slotResolverRefs: SlotResolverReferencesSchema.optional(),
  modelOverrides: z.record(OpaqueIdSchema, z.string().min(1).max(512).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value))).optional(),
  enabledEndpointIds: z.array(OpaqueIdSchema).min(1),
});

const StrictFidelityAdmissionPolicySchema = z.strictObject({
  policyVersion: z.literal('fidelity-admission-policy.v1'),
  policyId: RegistryIdSchema,
  mode: z.literal('strict'),
});

const BestEffortOperationApprovalSchema = z.strictObject({
  operationId: RegistryIdSchema,
  clientDialectId: RegistryIdSchema,
  reportCarrierId: RegistryIdSchema,
  approvedDegradationIds: z.array(RegistryIdSchema).min(1),
});

const BestEffortFidelityAdmissionPolicySchema = z.strictObject({
  policyVersion: z.literal('fidelity-admission-policy.v1'),
  policyId: RegistryIdSchema,
  mode: z.literal('best_effort'),
  defaultMode: z.enum(['strict', 'best_effort']).optional(),
  operationApprovals: z.array(BestEffortOperationApprovalSchema).min(1),
});

export const FidelityAdmissionPolicySchema = z.discriminatedUnion('mode', [
  StrictFidelityAdmissionPolicySchema,
  BestEffortFidelityAdmissionPolicySchema,
]);

export const DeploymentSchema = z.strictObject({
  deploymentId: OpaqueIdSchema,
  endpointId: OpaqueIdSchema,
  providerTenantId: OpaqueIdSchema,
  operationIds: z.array(RegistryIdSchema).min(1),
  fidelityPolicyId: RegistryIdSchema,
  continuationPolicies: z.array(
    z.strictObject({
      operationId: RegistryIdSchema,
      continuationDomainId: RegistryIdSchema,
      continuationPolicyId: RegistryIdSchema,
    }),
  ).min(1),
  behaviorSelections: z.array(
    z.strictObject({
      operationId: RegistryIdSchema,
      bindings: BehaviorContractBindingsSchema,
    }),
  ).min(1),
  limits: z.strictObject({
    maxNativeAttempts: z.number().int().positive().max(16),
    maxOutputTokens: MaxOutputTokensSchema.optional(),
    contextWindowTokens: ContextWindowTokensSchema.optional(),
  }),
  // A deployment can remain present for administration while being unavailable
  // for public exposure. Credentials deliberately stay on this deployment;
  // Groups never carry a credential reference of their own.
  enabled: z.boolean(),
});

const GroupDiscoverySchema = z.strictObject({
  listed: z.boolean(),
});

export const ProjectionContractSchema = z.strictObject({
  projectionContractId: RegistryIdSchema,
  projectionContractVersion: z.string().min(1).max(128),
  clientDialectId: RegistryIdSchema,
  semanticOperationId: RegistryIdSchema,
  /** Explicit reviewed canonical targets beyond this public operation. */
  targetOperationIds: z.array(RegistryIdSchema).min(1).superRefine((values, context) => {
    if (new Set(values).size !== values.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'targetOperationIds must be unique' });
    }
  }).optional(),
  // The dialect of the installed public codec that encodes this projection.
  // It equals clientDialectId in every reviewed projection today and is never
  // the selected provider target: that is the Group operation's providerDialectId.
  nativeProtocolId: RegistryIdSchema,
  nativeOperationId: RegistryIdSchema,
  requestContractId: RegistryIdSchema,
  responseContractId: RegistryIdSchema,
  streamContractId: RegistryIdSchema,
  replayContractId: RegistryIdSchema,
  errorContractId: RegistryIdSchema,
  continuationDomainId: RegistryIdSchema,
  continuationPolicyId: RegistryIdSchema,
  // The trusted projection implementation is an explicit reviewed identity;
  // it is never reconstructed from a dialect or provider identifier.
  trustedImplementationId: RegistryIdSchema,
  trustedImplementationVersion: z.string().min(1).max(128),
  behaviorCeiling: BehaviorContractBindingsSchema,
  /** Reviewed output-only omissions, independent of request fidelity admission. */
  responseOutputOmissions: z.array(z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('encrypted-reasoning'),
      providerDialectId: z.literal('openai.responses'),
      reportCarrierId: z.literal('fidelity-report-header-and-terminal-metadata'),
    }),
    z.strictObject({
      kind: z.literal('anthropic-thinking-signature'),
      providerDialectId: z.literal('anthropic.messages'),
      reportCarrierId: z.literal('fidelity-report-header-and-terminal-metadata'),
    }),
    // Best effort only: under strict the redacted state stays and the Chat encoder refuses it.
    z.strictObject({
      kind: z.literal('anthropic-redacted-thinking'),
      providerDialectId: z.literal('anthropic.messages'),
      reportCarrierId: z.literal('fidelity-report-header-and-terminal-metadata'),
    }),
    // Best effort only: a buffered Chat message cannot show where text or reasoning followed a call or text.
    z.strictObject({
      kind: z.literal('chat-block-order'),
      providerDialectId: z.enum(['anthropic.messages', 'openai.responses', 'google.generate-content', 'bedrock.converse']),
      reportCarrierId: z.literal('fidelity-report-header-and-terminal-metadata'),
    }),
  ])).max(7).optional(),
  // Projection-owned history omissions are disclosed independently of the
  // provider's request-fidelity admission, including under strict policy.
  requestInputOmissions: z.array(z.literal('chat.unsigned-reasoning-echo')).min(1).max(1).optional(),
  fidelityCeiling: z.strictObject({
    allowedRequestModes: z.array(z.enum(['strict', 'best_effort'])).min(1),
    allowedDegradationIds: z.array(RegistryIdSchema),
    reportCarriers: z.array(z.strictObject({
      clientDialectId: RegistryIdSchema,
      reportCarrierId: RegistryIdSchema,
      contractVersion: z.literal('degradation-report.v1'),
    })),
  }),
}).superRefine((projection, context) => {
  if ((projection.responseOutputOmissions?.length ?? 0) > 0
    && projection.clientDialectId !== 'openai.chat-completions' && projection.clientDialectId !== 'anthropic.messages') {
    context.addIssue({ code: 'custom', path: ['responseOutputOmissions'], message: 'Response output omissions require a Chat or Messages public projection' });
  }
  if (new Set(projection.responseOutputOmissions?.map((entry) => `${entry.kind} ${entry.providerDialectId}`)).size !== (projection.responseOutputOmissions?.length ?? 0)) {
    context.addIssue({ code: 'custom', path: ['responseOutputOmissions'], message: 'Response output omissions must be unique for each provider dialect' });
  }
  if (projection.responseOutputOmissions?.some((entry) => entry.kind !== 'encrypted-reasoning')
    && projection.clientDialectId !== 'openai.chat-completions') {
    context.addIssue({ code: 'custom', path: ['responseOutputOmissions'], message: 'Anthropic thinking signature, redacted thinking and block order omissions require a Chat public projection' });
  }
  if (projection.requestInputOmissions !== undefined && projection.clientDialectId !== 'openai.chat-completions') {
    context.addIssue({ code: 'custom', path: ['requestInputOmissions'], message: 'Unsigned Chat echo omission requires a Chat public projection' });
  }
});

export const ProjectionContractReferenceSchema = z.strictObject({
  projectionContractId: RegistryIdSchema,
  projectionContractVersion: z.string().min(1).max(128),
});

const FailureClassSchema = z.enum(['provider-unavailable', 'rate-limited', 'timeout', 'transport-error']);

/**
 * How a follow-up turn retries the deployment it is on before it moves on
 * (spec/failover.md): at most `attemptsPerDeployment` native calls per visit,
 * with one wait in `backoffMs` before each retry, and a provider
 * `Retry-After` honoured up to `maxRetryAfterMs`.
 */
export const FollowUpRetrySchema = z.strictObject({
  attemptsPerDeployment: z.number().int().min(2).max(8),
  backoffMs: z.array(z.number().int().min(0).max(60_000)),
  maxRetryAfterMs: z.number().int().min(0).max(60_000),
}).refine((policy) => policy.backoffMs.length === policy.attemptsPerDeployment - 1, {
  path: ['backoffMs'],
  message: 'a follow-up retry has one backoff before each retry: attemptsPerDeployment - 1 entries',
});

export const RoutingStrategySchema = z.strictObject({
  routingStrategyId: RegistryIdSchema,
  routingStrategyVersion: z.string().min(1).max(128),
  maximumNativeAttempts: z.number().int().positive().max(16),
  withinGroupRetryableFailureClasses: z.array(FailureClassSchema),
  fallbackEligibleFailureClasses: z.array(FailureClassSchema),
  followUpRetry: FollowUpRetrySchema.optional(),
});

export const RoutingStrategyReferenceSchema = z.strictObject({
  routingStrategyId: RegistryIdSchema,
  routingStrategyVersion: z.string().min(1).max(128),
});

export const ProjectionContractRegistrySnapshotSchema = z.strictObject({
  schemaVersion: z.literal('projection-contract-registry-snapshot.v1'),
  revision: ContentDigestSchema,
  revisionInputs: z.strictObject({ authorityRevision: z.string().min(1).max(256) }),
  contentDigest: ContentDigestSchema,
  contracts: z.array(ProjectionContractSchema),
});

export const RoutingStrategyRegistrySnapshotSchema = z.strictObject({
  schemaVersion: z.literal('routing-strategy-registry-snapshot.v1'),
  revision: ContentDigestSchema,
  revisionInputs: z.strictObject({ authorityRevision: z.string().min(1).max(256) }),
  contentDigest: ContentDigestSchema,
  strategies: z.array(RoutingStrategySchema),
});

/**
 * The Group that serves a request needing an input no member of this Group
 * reads, such as a PDF on a Chat Completions route whose provider reads files
 * only on another API. It answers at no address of its own and shares this
 * Group's dialect, public model, projection and canonical model, so the caller
 * sees the same model on the same interface.
 */
export const CapabilityRouteSchema = z.strictObject({
  capabilityId: z.enum(['input.file', 'input.image']),
  groupId: RegistryIdSchema,
});

const GroupRoutingSchema = z.strictObject({
  // This is tenant policy authoring: it can only narrow a sealed strategy.
  routingStrategyRef: RoutingStrategyReferenceSchema,
  maxTotalNativeAttempts: z.number().int().positive().max(16),
  withinGroupRetryableFailureClasses: z.array(FailureClassSchema),
  fallbackRules: z.array(z.strictObject({
    failureClassId: FailureClassSchema,
    fallbackGroupIds: z.array(RegistryIdSchema).min(1),
  })),
  maxRequestNativeAttempts: z.number().int().positive().max(16).optional(),
  capabilityRoutes: z.array(CapabilityRouteSchema).min(1).optional(),
  /** Same public address on another transport, selected before dispatch if the primary has no ready provider. */
  whenUnavailableGroupId: RegistryIdSchema.optional(),
});

// This is reviewed authoring authority, not a projection of an upstream model
// id. The ordered deployment IDs are an intentional failover order. A Group is
// constrained to one public operation.
export const DeploymentGroupSchema = z.strictObject({
  groupId: RegistryIdSchema,
  clientDialectId: RegistryIdSchema,
  publicModelId: z.string().min(1).max(512),
  /**
   * `false` keeps the Group off the public address map: only a fallback rule
   * or a ModelGroup member reaches it, and `publicModelId` is its display
   * name. Absent means addressable.
   */
  addressable: z.literal(false).optional(),
  projectionContractRef: ProjectionContractReferenceSchema,
  enabled: z.boolean(),
  discovery: GroupDiscoverySchema,
  deploymentIds: z.array(OpaqueIdSchema).min(1),
  /** Explicit sealed target operation when this public projection bridges a different canonical operation. */
  targetOperationId: RegistryIdSchema.optional(),
  operationId: RegistryIdSchema,
  // Explicit public omission semantics, independent of member ordering and domains.
  defaultReasoningEffort: ReasoningEffortSchema.optional(),
  alwaysSendDefaultReasoningEffort: z.literal(true).optional(),
  // Sent to each member whose domain admits it when the caller states no summary.
  defaultReasoningSummary: ReasoningSummarySchema.optional(),
  behaviorSelections: BehaviorContractBindingsSchema,
  routing: GroupRoutingSchema,
});

// Recursive predicates remain owned by the bounded parser, including depth and node limits.
const StrategySchema: z.ZodType<Strategy> = z.strictObject({
  pipeline: z.array(z.union([
    z.strictObject({ filter: z.unknown() as z.ZodType<StrategyPredicate> }),
    z.strictObject({ sort: z.array(z.union([
      z.strictObject({ intelligence: z.enum(['asc', 'desc']) }),
      z.strictObject({ price: z.enum(['asc', 'desc']) }),
      z.strictObject({ 'cost-per-task': z.enum(['asc', 'desc']) }),
      z.strictObject({ 'time-per-task': z.enum(['asc', 'desc']) }),
    ])) }),
  ])),
});

const StrategyTreeFields = {
  language: z.literal('strategy-tree.v1'),
  strategy: StrategySchema,
  facts: z.strictObject({
    intelligence: z.strictObject({ metric: RegistryIdSchema }).optional(),
    'cost-per-task': z.strictObject({ metric: RegistryIdSchema }).optional(),
    'time-per-task': z.strictObject({ metric: RegistryIdSchema }).optional(),
    price: z.strictObject({
      source: z.literal('token-blend'),
      priceBlend: z.strictObject({ inputWeight: z.number().int().min(1).max(100), outputWeight: z.number().int().min(1).max(100) }),
    }).optional(),
  }) as z.ZodType<StrategyTree['facts']>,
  maximumNativeAttempts: z.number().int().positive().max(16),
  fallbackEligibleFailureClasses: z.array(ModelGroupFailureClassSchema),
};

function validateStrategyEntry(tree: StrategyTree, context: z.RefinementCtx): void {
  const parsed = parseStrategyTreeValue(tree, {});
  if (!parsed.success) {
    for (const problem of parsed.errors) context.addIssue({ code: 'custom', path: problem.path.split('/').slice(1).map((part) => part.replace(/~1/gu, '/').replace(/~0/gu, '~')), message: problem.message });
  }
}

export const CompiledModelGroupStrategySchema = z.strictObject({
  modelGroupStrategyId: RegistryIdSchema,
  modelGroupStrategyVersion: z.string().min(1).max(128),
  strategyDigest: ContentDigestSchema,
  ...StrategyTreeFields,
}).superRefine(({ modelGroupStrategyId: _id, modelGroupStrategyVersion: _version, strategyDigest: _digest, ...tree }, context) => validateStrategyEntry(tree, context));

export const ModelGroupStrategySchema = z.strictObject({
  id: RegistryIdSchema,
  version: z.string().min(1).max(128),
  ...StrategyTreeFields,
}).superRefine(({ id: _id, version: _version, ...tree }, context) => validateStrategyEntry(tree, context));

export const ModelGroupStrategyReferenceSchema = z.strictObject({
  modelGroupStrategyId: RegistryIdSchema,
  modelGroupStrategyVersion: z.string().min(1).max(128),
});

export const ModelGroupStrategyRegistrySnapshotSchema = z.strictObject({
  schemaVersion: z.literal('model-group-strategy-registry-snapshot.v1'),
  revision: ContentDigestSchema,
  revisionInputs: z.strictObject({ authorityRevision: z.string().min(1).max(256) }),
  contentDigest: ContentDigestSchema,
  strategies: z.array(ModelGroupStrategySchema),
});

const ModelGroupMemberSchema = z.strictObject({
  modelId: OpaqueIdSchema,
  /** Absent means all providers; an empty selection permits none. */
  providers: z.array(ProviderIdSchema).optional(),
  /** The member model's DeploymentGroup on each client dialect it serves. */
  deploymentGroups: z.array(z.strictObject({ clientDialectId: RegistryIdSchema, groupId: RegistryIdSchema })).min(1),
  /** The reviewed benchmarked variant a quality strategy ranks this member by. */
  rankingVariantId: RegistryIdSchema.optional(),
});

// A public selection over models, each backed by its own sealed DeploymentGroup
// per client dialect. Admission stays with the serving DeploymentGroup; a ModelGroup
// only ranks candidates and owns cross-model fallback and the request budget.
export const ModelGroupSchema = z.strictObject({
  modelGroupId: RegistryIdSchema,
  /** An operator route or a built-in router may select a different set of models on each client API. */
  candidateCoverage: z.literal('per-dialect').optional(),
  providers: z.array(ProviderIdSchema).optional(),
  publicModelId: z.string().min(1).max(512),
  enabled: z.boolean(),
  discovery: GroupDiscoverySchema,
  strategyRef: z.union([ModelGroupStrategyReferenceSchema, z.strictObject({ operator: RegistryIdSchema })]),
  maxRequestNativeAttempts: z.number().int().positive().max(16),
  fallbackEligibleFailureClasses: z.array(ModelGroupFailureClassSchema),
  /**
   * A reviewed cap on the advertised window, so clients that compact at a
   * share of it, such as Codex, keep their compaction point when the
   * members' own windows are larger.
   */
  advertisedContextWindowCeilingTokens: ContextWindowTokensSchema.optional(),
  /** Authored order is the ordered strategy's order and every tie-break. */
  models: z.array(ModelGroupMemberSchema).min(1),
});

export const TenantRevisionInputsSchema = z.strictObject({
  authorityRevision: z.string().min(1).max(256),
});

export const TenantConfigurationSchema = z.strictObject({
  schemaVersion: z.literal('tenant-configuration.v1'),
  revision: ContentDigestSchema,
  revisionInputs: TenantRevisionInputsSchema,
  contentDigest: ContentDigestSchema,
  tenantId: OpaqueIdSchema,
  providerTenants: z.array(ProviderTenantSchema),
  fidelityPolicies: z.array(FidelityAdmissionPolicySchema),
  deployments: z.array(DeploymentSchema),
  // An internal-only tenant may intentionally expose no client dialects. Once
  // a dialect exists, it must be authored here rather than inferred later.
  deploymentGroups: z.array(DeploymentGroupSchema).default([]),
  // Absent rather than empty, so a tenant sealed before ModelGroups keeps its digest.
  modelGroups: z.array(ModelGroupSchema).min(1).optional(),
  modelGroupStrategies: z.object({}).catchall(z.unknown()).superRefine((definitions, context) => {
    for (const id of Object.keys(definitions)) {
      if (!RegistryIdSchema.safeParse(id).success) context.addIssue({ code: 'custom', path: [id], message: 'Invalid operator strategy id' });
    }
  }).meta({ propertyNames: z.toJSONSchema(RegistryIdSchema) }).optional(),
});

export const DegradationRuleSchema = z.strictObject({
  degradationId: RegistryIdSchema,
  operationId: RegistryIdSchema,
  // Retained in the sealed declaration. A reviewed decision has the same
  // effect on explicit best effort and omission, regardless of this marker.
  defaultEligible: z.literal(false).exactOptional(),
  when: z.strictObject({
    semanticFeatureId: z.enum([
      'advisory.provider-hint',
      'operational.provider-preference',
      'advisory.public-dialect-beta',
      'advisory.prompt-cache-breakpoint',
      'advisory.tool-deferral',
      'advisory.request-metadata',
      'advisory.reasoning-control',
      'operational.context-management-edit',
      'operational.instruction-placement',
      'advisory.reasoning-effort',
      'advisory.reasoning-budget',
      'operational.encrypted-reasoning-request',
      'advisory.prompt-cache-hint',
      'advisory.reasoning-summary',
      'operational.tool-namespace',
      'operational.hosted-tool-access',
      'operational.custom-tool',
      'operational.replayed-tool-signature',
      'operational.foreign-reasoning-replay',
      'advisory.reasoning-display',
      'operational.reasoning-signature',
      'operational.named-tool-choice',
      'operational.required-tool-choice',
      'operational.parallel-tool-calls-false',
      'operational.json-object-format',
      'operational.json-schema-format',
      'operational.json-schema-enforcement',
      'operational.thinking-budget',
      'operational.reasoning-effort',
      'operational.stop-sequences',
      'operational.seed',
      'operational.document-citations',
      'operational.image-detail',
      'operational.message-name',
      'operational.strict-tool-schema',
      'operational.unknown-field',
      'operational.conversation-detail',
    ]),
    canonicalPath: z.string().min(1).max(512),
  }),
  action: z.enum(['omit', 'provider_default', 'approximate', 'forward_unhonoured']),
  semanticClass: z.enum(['advisory', 'operational']),
  resultContract: z.strictObject({
    kind: z.literal('reported-degradation'),
    reportCode: RegistryIdSchema,
  }),
});

export const ReportCarrierSchema = z.strictObject({
  clientDialectId: RegistryIdSchema,
  reportCarrierId: RegistryIdSchema,
  contractVersion: z.literal('degradation-report.v1'),
});

export const AdapterOperationContractSchema = z.strictObject({
  operationId: RegistryIdSchema,
  providerDialectId: RegistryIdSchema,
  nativeOperationIds: z.array(RegistryIdSchema).min(1),
  authProfileId: RegistryIdSchema,
  requestContractId: RegistryIdSchema,
  responseContractId: RegistryIdSchema,
  streamContractId: RegistryIdSchema,
  replayContractId: RegistryIdSchema,
  // A replay contract may carry a reviewed absolute retention bound. Hosts
  // can only narrow this with their storage limit.
  replayRetentionMs: z.number().int().positive().safe().optional(),
  errorContractId: RegistryIdSchema,
  continuationDomainIds: z.array(RegistryIdSchema).min(1),
  continuationPolicyIds: z.array(RegistryIdSchema).min(1),
  behaviorCeiling: BehaviorContractBindingsSchema,
  degradationRules: z.array(DegradationRuleSchema),
  reportCarriers: z.array(ReportCarrierSchema),
});

export const AdapterManifestSchema = z.strictObject({
  schemaVersion: z.literal('adapter-manifest.v1'),
  adapterId: RegistryIdSchema,
  adapterVersion: z.string().min(1).max(128),
  trustedImplementationId: RegistryIdSchema,
  operations: z.array(AdapterOperationContractSchema).min(1),
});

export const AdapterRegistryRevisionInputsSchema = z.strictObject({
  authorityRevision: z.string().min(1).max(256),
});

export const AdapterRegistrySnapshotSchema = z.strictObject({
  schemaVersion: z.literal('adapter-registry-snapshot.v1'),
  revision: ContentDigestSchema,
  revisionInputs: AdapterRegistryRevisionInputsSchema,
  contentDigest: ContentDigestSchema,
  manifests: z.array(AdapterManifestSchema),
});

export const CompiledDegradationDecisionSchema = DegradationRuleSchema.extend({
  clientDialectId: RegistryIdSchema,
  reportCarrierId: RegistryIdSchema,
});

export const CompiledFidelityAdmissionSchema = z.strictObject({
  defaultMode: z.enum(['strict', 'best_effort']),
  requestModes: z.array(z.enum(['strict', 'best_effort'])).min(1),
  degradationDecisions: z.array(CompiledDegradationDecisionSchema),
});

const compiledOperationWireFields = {
  requestContractId: RegistryIdSchema,
  responseContractId: RegistryIdSchema,
  streamContractId: RegistryIdSchema,
  replayContractId: RegistryIdSchema,
  replayRetentionMs: z.number().int().positive().safe().optional(),
  errorContractId: RegistryIdSchema,
  continuationDomainId: RegistryIdSchema,
  continuationPolicyId: RegistryIdSchema,
  effectiveBehaviorBindings: BehaviorContractBindingsSchema,
  fidelityAdmission: CompiledFidelityAdmissionSchema,
  reviewedDegradationApprovals: z.array(CompiledDegradationDecisionSchema).min(1).optional(),
};

export const CompiledOperationContractSchema = z.strictObject({
  operationId: RegistryIdSchema,
  providerDialectId: RegistryIdSchema,
  nativeOperationId: RegistryIdSchema,
  hostDefaultReasoningEffort: ReasoningEffortSchema.optional(),
  optionalSchemaProperties: EndpointRouteFactSchema.shape.optionalSchemaProperties,
  strictSchemaRefuses: EndpointRouteFactSchema.shape.strictSchemaRefuses,
  thinkingBudgetLevels: ThinkingBudgetLevelsSchema.optional(),
  stopSequencesRefused: z.literal(true).optional(),
  stopSequencesAnswerOnly: z.literal(true).optional(),
  maxToolDefinitions: z.number().int().positive().optional(),
  requiresExplicitToolChoice: z.literal(true).optional(),
  authProfileId: RegistryIdSchema,
  authProfile: AuthProfileDefinitionSchema.optional(),
  streamCancellation: StreamCancellationTimingSchema.optional(),
  ...compiledOperationWireFields,
});

export const CompiledDeploymentSchema = z.strictObject({
  deploymentId: OpaqueIdSchema,
  providerId: ProviderIdSchema,
  providerApiId: OpaqueIdSchema,
  providerApiOrigin: z.string().min(1),
  slots: TenantSlotsSchema.optional(),
  slotResolverRefs: SlotResolverReferencesSchema.optional(),
  nativeTransport: NativeTransportSchema.optional(),
  nativeBatchTransport: NativeBatchTransportSchema.optional(),
  adapterManifestRef: AdapterManifestReferenceSchema,
  trustedImplementationId: RegistryIdSchema,
  modelId: OpaqueIdSchema,
  endpointId: OpaqueIdSchema,
  upstreamModelId: z.string().min(1).max(512),
  deprecatedAt: DeprecatedAtSchema.optional(),
  /** AA's output tokens per second for the model, the highest of its reachable variants; not a measurement of this deployment's host. */
  outputTokensPerSecond: OutputTokensPerSecondSchema.optional(),
  wireModelId: z.string().min(1).max(512).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value)).optional(),
  modelPathSegments: ModelPathSegmentsSchema.optional(),
  providerTenantId: OpaqueIdSchema,
  credentialResolverRef: CredentialResolverReferenceSchema,
  limits: z.strictObject({
    maxNativeAttempts: z.number().int().positive().max(16),
    // Projected from the selected model's reviewed fact so an executing
    // attempt reads its own deployment's ceiling, never a neighbour's.
    maxOutputTokens: MaxOutputTokensSchema.optional(),
    contextWindowTokens: ContextWindowTokensSchema.optional(),
  }),
  native: NativeBlockSchema.optional(),
  nativeBatch: NativeBatchSchema.optional(),
  enabled: z.boolean(),
  operations: z.array(CompiledOperationContractSchema).min(1),
  variants: EndpointVariantsSchema.optional(),
}).superRefine((deployment, context) => {
  try {
    if (deployment.slots === undefined) TrustedOriginSchema.parse(deployment.providerApiOrigin);
    assertTenantEndpointTemplate(deployment.providerApiOrigin, deployment.slots);
    assertTenantSlotReferences(deployment.slots, deployment.slotResolverRefs);
  } catch { context.addIssue({ code: 'custom', message: 'Invalid reviewed endpoint template or references' }); }
});

const { continuationPolicyId: _continuationPolicyId, ...compiledSliceWireFields } = compiledOperationWireFields;

/**
 * One wire slice of a Group: the native operation shared by all members
 * in Group order, and the behavior, fidelity and approvals derived from them.
 */
export const CompiledGroupOperationSchema = z.strictObject({
  operationId: RegistryIdSchema,
  providerDialectId: RegistryIdSchema,
  nativeOperationId: RegistryIdSchema,
  ...compiledSliceWireFields,
});

export const CompiledDeploymentGroupSchema = z.strictObject({
  groupId: RegistryIdSchema,
  clientDialectId: RegistryIdSchema,
  publicModelId: z.string().min(1).max(512),
  addressable: z.literal(false).optional(),
  enabled: z.boolean(),
  discovery: GroupDiscoverySchema,
  projectionContract: ProjectionContractSchema,
  routingStrategy: RoutingStrategySchema,
  routing: z.strictObject({
    maxTotalNativeAttempts: z.number().int().positive().max(16),
    withinGroupRetryableFailureClasses: z.array(FailureClassSchema),
    fallbackRules: z.array(z.strictObject({
      failureClassId: FailureClassSchema,
      fallbackGroupIds: z.array(RegistryIdSchema).min(1),
    })),
    maxRequestNativeAttempts: z.number().int().positive().max(16).optional(),
    capabilityRoutes: GroupRoutingSchema.shape.capabilityRoutes,
    whenUnavailableGroupId: GroupRoutingSchema.shape.whenUnavailableGroupId,
  }),
  deploymentIds: z.array(OpaqueIdSchema).min(1),
  canonicalModelId: OpaqueIdSchema,
  capabilities: z.array(RegistryIdSchema),
  totalNativeAttemptCeiling: z.number().int().positive().max(16),
  continuationPolicyId: RegistryIdSchema,
  defaultReasoningEffort: ReasoningEffortSchema.optional(),
  alwaysSendDefaultReasoningEffort: z.literal(true).optional(),
  defaultReasoningSummary: ReasoningSummarySchema.optional(),
  operations: z.array(CompiledGroupOperationSchema).min(1),
});

export const CompiledModelGroupSchema = z.strictObject({
  modelGroupId: RegistryIdSchema,
  candidateCoverage: ModelGroupSchema.shape.candidateCoverage,
  providers: z.array(ProviderIdSchema).optional(),
  publicModelId: z.string().min(1).max(512),
  enabled: z.boolean(),
  discovery: GroupDiscoverySchema,
  strategySource: z.enum(['reviewed', 'operator']),
  modelGroupStrategy: CompiledModelGroupStrategySchema,
  maxRequestNativeAttempts: z.number().int().positive().max(16),
  fallbackEligibleFailureClasses: z.array(ModelGroupFailureClassSchema),
  advertisedContextWindowCeilingTokens: ContextWindowTokensSchema.optional(),
  models: z.array(ModelGroupMemberSchema).min(1),
  clientDialects: z.array(z.strictObject({
    clientDialectId: RegistryIdSchema,
    candidates: z.array(z.strictObject({ modelId: OpaqueIdSchema, groupId: RegistryIdSchema })).min(1),
    /**
     * The capabilities every candidate shares, for discovery rows only. It is
     * never an admission gate: each candidate's own group admits a request.
     */
    capabilities: z.array(RegistryIdSchema),
    /**
     * The smallest window across every candidate deployment, capped by the
     * group's advertised ceiling; absent unless every deployment has one.
     */
    contextWindowTokens: ContextWindowTokensSchema.optional(),
    totalNativeAttemptCeiling: z.number().int().positive(),
  })).min(1),
});

export const CompiledRevisionInputsSchema = z.strictObject({
  reviewedSourceDigest: ContentDigestSchema,
  selectorDigest: ContentDigestSchema,
  catalogueDigest: ContentDigestSchema,
  tenantConfigurationDigest: ContentDigestSchema,
  adapterRegistryDigest: ContentDigestSchema,
  behaviorContractRegistry: z.strictObject({
    revision: ContentDigestSchema,
    contentDigest: ContentDigestSchema,
  }),
  projectionContractRegistryDigest: ContentDigestSchema,
  routingStrategyRegistryDigest: ContentDigestSchema,
  /** Present exactly when the artifact carries ModelGroups. */
  modelGroupStrategyRegistryDigest: ContentDigestSchema.optional(),
  compilerContractVersion: z.literal('provider-configuration-compiler.v1'),
  schemaContractVersion: z.literal('provider-configuration-schema.v1'),
});

export const CompiledProviderConfigurationSchema = z.strictObject({
  schemaVersion: z.literal('compiled-provider-configuration.v1'),
  revision: ContentDigestSchema,
  revisionInputs: CompiledRevisionInputsSchema,
  contentDigest: ContentDigestSchema,
  tenantId: OpaqueIdSchema,
  behaviorContractDefinitions: z.array(BehaviorContractDefinitionSchema),
  parameterDomainDefinitions: z.array(ParameterDomainDefinitionSchema),
  deployments: z.array(CompiledDeploymentSchema),
  deploymentGroups: z.array(CompiledDeploymentGroupSchema),
  projectionContracts: z.array(ProjectionContractSchema),
  routingStrategies: z.array(RoutingStrategySchema),
  modelGroups: z.array(CompiledModelGroupSchema).min(1).optional(),
  modelGroupStrategies: z.array(CompiledModelGroupStrategySchema).min(1).optional(),
});

export type Provider = z.infer<typeof ProviderSchema>;
export type AuthProfileDefinition = z.infer<typeof AuthProfileDefinitionSchema>;
export type NativeTransport = z.infer<typeof NativeTransportSchema>;
export type ProviderApi = z.infer<typeof ProviderApiSchema>;
export type Model = z.infer<typeof ModelSchema>;
export type Endpoint = z.infer<typeof EndpointSchema>;
export type NativeBatch = z.infer<typeof NativeBatchSchema>;
export type EndpointVariant = z.infer<typeof EndpointVariantSchema>;
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;
export type CatalogueArtifact = z.infer<typeof CatalogueArtifactSchema>;
export type CatalogueSelectorManifest = z.infer<typeof CatalogueSelectorManifestSchema>;
export type BehaviorContractBinding = z.infer<typeof BehaviorContractBindingSchema>;
export type BehaviorContractDefinition = z.infer<typeof BehaviorContractDefinitionSchema>;
export type ParameterDomainDefinition = z.infer<typeof ParameterDomainDefinitionSchema>;
export type BehaviorContractRegistrySnapshot = z.infer<typeof BehaviorContractRegistrySnapshotSchema>;
export type ProviderTenant = z.infer<typeof ProviderTenantSchema>;
export type FidelityAdmissionPolicy = z.infer<typeof FidelityAdmissionPolicySchema>;
export type Deployment = z.infer<typeof DeploymentSchema>;
export type DeploymentGroup = z.infer<typeof DeploymentGroupSchema>;
export type ProjectionContract = z.infer<typeof ProjectionContractSchema>;
export type RoutingStrategy = z.infer<typeof RoutingStrategySchema>;
export type FollowUpRetry = z.infer<typeof FollowUpRetrySchema>;
export type ProjectionContractRegistrySnapshot = z.infer<typeof ProjectionContractRegistrySnapshotSchema>;
export type RoutingStrategyRegistrySnapshot = z.infer<typeof RoutingStrategyRegistrySnapshotSchema>;
export type TenantConfiguration = z.infer<typeof TenantConfigurationSchema>;
export type ModelGroup = z.infer<typeof ModelGroupSchema>;
export type ModelGroupStrategy = z.infer<typeof ModelGroupStrategySchema>;
export type CompiledModelGroupStrategy = z.infer<typeof CompiledModelGroupStrategySchema>;
export type ModelGroupStrategyRegistrySnapshot = z.infer<typeof ModelGroupStrategyRegistrySnapshotSchema>;
export type CompiledModelGroup = z.infer<typeof CompiledModelGroupSchema>;
export type AdapterManifest = z.infer<typeof AdapterManifestSchema>;
export type AdapterRegistrySnapshot = z.infer<typeof AdapterRegistrySnapshotSchema>;
export type CompiledDeployment = z.infer<typeof CompiledDeploymentSchema>;
export type CompiledOperationContract = z.infer<typeof CompiledOperationContractSchema>;
export type CompiledDegradationDecision = z.infer<typeof CompiledDegradationDecisionSchema>;
export type CompiledDeploymentGroup = z.infer<typeof CompiledDeploymentGroupSchema>;
export type CompiledGroupOperation = z.infer<typeof CompiledGroupOperationSchema>;
export type CompiledProviderConfiguration = z.infer<typeof CompiledProviderConfigurationSchema>;

export type UpstreamCapabilityDeclaration = z.infer<typeof UpstreamCapabilityDeclarationSchema>;
export type ParameterDomainBindingScope = z.infer<typeof ParameterDomainBindingScopeSchema>;
