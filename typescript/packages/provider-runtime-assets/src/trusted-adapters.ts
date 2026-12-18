import { readMessagesWire } from '@tokedex/provider-configuration/native-registry/anthropic-messages';
import { staticAuthProfiles, workloadIdentityBindings } from '@tokedex/provider-configuration';
import { AZURE_MESSAGES_HOST, BEDROCK_MESSAGES_HOST, MESSAGES_HOSTS } from '@tokedex/provider-configuration/messages-hosts';
import { VERTEX_CHAT_HOST, VERTEX_HOSTS, VERTEX_SERVICE_ACCOUNT_PROFILE, VERTEX_SERVICE_ACCOUNT_PROFILE_ID } from '@tokedex/provider-configuration/vertex-hosts';
import { BEDROCK_CONVERSE_HOST, BEDROCK_RUNTIME_CHAT_HOST } from '@tokedex/provider-configuration/bedrock-hosts';
import { RESPONSES_HOSTS, responsesHost, responsesHostAuthProfileId, type ResponsesHost } from '@tokedex/provider-configuration/responses-hosts';
import { readConverseWire } from '@tokedex/provider-configuration/native-registry/bedrock-converse';
import { createCompiledAnthropicClient } from '@tokedex/anthropic';
import { createCompiledBedrockConverseClient } from '@tokedex/bedrock';
import { COHERE_REASONING_CONTRACT } from '@tokedex/codecs/cohere';
import { createCompiledCohereClient } from '@tokedex/cohere';
import type { ProviderClient } from '@tokedex/core';
import { companionReferences, type WorkloadIdentityProfile } from '@tokedex/core/provider-utils';
import { canonicalJson, type JsonValue } from '@tokedex/provider-configuration/strategy';
import { bindsClassifiedResponsesControl } from '@tokedex/provider-configuration/behavior-coverage';
import { createCompiledRequestGuard, type RawCarrierRule } from '@tokedex/codecs/internal/compiled-request-guard';
import type { ResponsesStreamHost } from '@tokedex/codecs/responses';
import { anthropicBlocksHave, geminiContentHas, responsesItemsHave, responsesPromptHas, type InputModality } from '@tokedex/codecs/internal/input-modalities';
import {
  CompiledBindingError,
  NATIVE_CHAT_FILE_INPUT_CONTRACT,
  PROVIDER_DESCRIPTORS,
  assertInstalledOperationTuple,
  type CompiledProviderFactoryInput,
  type ProviderDescriptor,
  type TrustedAdapterImplementation,
  type TrustedAdapterRegistry,
} from '@tokedex/engine';
import { createCompiledGoogleClient } from '@tokedex/google';
import { createCompiledOpenAiResponsesClient, createCompiledOpenAiClient } from '@tokedex/openai';
import { createCompiledOpenAiCompatibleClient, createCompiledXaiResponsesClient, OPENAI_COMPATIBLE_HOSTS, openAiCompatibleHost, type OpenAiCompatibleHost } from '@tokedex/openai-compatible';
import type {
  AdapterManifest,
  AdapterRegistrySnapshot,
  CompiledOperationContract,
  CompiledDeployment,
  ParameterDomainDefinition,
  AuthProfileDefinition,
} from '@tokedex/provider-configuration/schemas';

/** Explicit reviewed definitions, or the existing installed static profile IDs. */
export function resolveAuthProfile(operation: Pick<CompiledOperationContract, 'authProfileId' | 'authProfile'>): AuthProfileDefinition {
  const profile = operation.authProfile ?? (Object.hasOwn(staticAuthProfiles, operation.authProfileId)
    ? staticAuthProfiles[operation.authProfileId as keyof typeof staticAuthProfiles]
    : hostAuthProfile(operation.authProfileId));
  if (profile === undefined) throw new CompiledBindingError('Unsupported reviewed request authorization profile');
  return profile;
}

// The signing profile of Bedrock's InvokeModel Messages host, by its reviewed id.
const BEDROCK_MESSAGES_PROFILE_ID = 'amazon-bedrock.messages.aws-sigv4';
const BEDROCK_MESSAGES_PROFILE: AuthProfileDefinition = BEDROCK_MESSAGES_HOST.authProfiles[BEDROCK_MESSAGES_PROFILE_ID];

// The signing profile of Bedrock's Converse host, by its reviewed id.
const BEDROCK_CONVERSE_PROFILE_ID = 'amazon-bedrock.converse.aws-sigv4';
const BEDROCK_CONVERSE_PROFILE: AuthProfileDefinition = BEDROCK_CONVERSE_HOST.authProfiles[BEDROCK_CONVERSE_PROFILE_ID];
const BEDROCK_RUNTIME_CHAT_PROFILE_ID = 'amazon-bedrock-runtime.chat-completions.aws-sigv4';
const BEDROCK_RUNTIME_CHAT_PROFILE: AuthProfileDefinition = BEDROCK_RUNTIME_CHAT_HOST.authProfiles[BEDROCK_RUNTIME_CHAT_PROFILE_ID];

// The profile a Responses host row declares, by its id; a bearer row declares none.
function responsesHostProfile(authProfileId: string): AuthProfileDefinition | undefined {
  for (const host of RESPONSES_HOSTS) {
    if (host.authProfiles !== undefined && Object.hasOwn(host.authProfiles, authProfileId)) return host.authProfiles[authProfileId] as AuthProfileDefinition;
  }
  return undefined;
}

// A host row's profile id: `<id>.bearer` for a bearer key, `<id>.<type>` for the profile its row declares.
function hostAuthProfile(authProfileId: string): AuthProfileDefinition | undefined {
  if (authProfileId === BEDROCK_MESSAGES_PROFILE_ID) return BEDROCK_MESSAGES_PROFILE;
  if (authProfileId === VERTEX_SERVICE_ACCOUNT_PROFILE_ID) return VERTEX_SERVICE_ACCOUNT_PROFILE;
  if (authProfileId === BEDROCK_CONVERSE_PROFILE_ID) return BEDROCK_CONVERSE_PROFILE;
  const responses = responsesHostProfile(authProfileId);
  if (responses !== undefined) return responses;
  if (authProfileId === BEDROCK_RUNTIME_CHAT_PROFILE_ID) return BEDROCK_RUNTIME_CHAT_PROFILE;
  for (const host of OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]) {
    if (host.authProfile === undefined ? authProfileId === `${host.providerId}.bearer` : authProfileId === `${host.providerId}.${host.authProfile.type}`) {
      return host.authProfile ?? staticAuthProfiles['openai.bearer'];
    }
  }
  return undefined;
}

interface TrustedBinding {
  readonly providerId: string;
  readonly origin: string;
  readonly providerTenantId: string;
  readonly credential: string;
}

const DIRECT_BINDINGS = {
  'anthropic.direct': { providerId: 'anthropic', origin: 'https://api.anthropic.com', providerTenantId: 'anthropic-default', credential: 'ANTHROPIC_API_KEY' },
  'cohere.direct': { providerId: 'cohere', origin: 'https://api.cohere.com', providerTenantId: 'cohere-default', credential: 'COHERE_API_KEY' },
  'google.direct': { providerId: 'google', origin: 'https://generativelanguage.googleapis.com', providerTenantId: 'google-default', credential: 'GEMINI_API_KEY' },
  'openai.direct': { providerId: 'openai', origin: 'https://api.openai.com', providerTenantId: 'openai-default', credential: 'OPENAI_API_KEY' },
} as const;

const OPENAI_COMPATIBLE_BINDINGS: ReadonlyMap<string, TrustedBinding> = new Map(OPENAI_COMPATIBLE_HOSTS.map((host) => [
  `${host.providerId}.openai-compatible`,
  { providerId: host.providerId, origin: host.origin, providerTenantId: `${host.providerId}-default`, credential: host.credential },
]));

// xAI's Responses API is on the same origin and default key as its Chat row.
const XAI_HOST = openAiCompatibleHost('xai')!;
const XAI_RESPONSES_BINDING: TrustedBinding = { providerId: XAI_HOST.providerId, origin: XAI_HOST.origin, providerTenantId: `${XAI_HOST.providerId}-default`, credential: XAI_HOST.credential };

// Azure OpenAI's Responses API is on the Foundry resource, key and Bearer
// profile of its Chat row, at `<origin>/v1/responses`, and is OpenAI's wire.
// It reads OpenAI's state types but refuses OpenAI's encrypted reasoning items
// (and OpenAI Azure's), so it holds a continuation domain of its own.
const AZURE_HOST = openAiCompatibleHost('azure')!;
const AZURE_RESPONSES_IMPLEMENTATION_ID = 'azure.responses';
const AZURE_RESPONSES_BINDING: TrustedBinding = { providerId: AZURE_HOST.providerId, origin: AZURE_HOST.origin, providerTenantId: `${AZURE_HOST.providerId}-default`, credential: AZURE_HOST.credential };

// Snowflake's Chat row: an OpenAI-compatible row whose key pair signs for its own account host only.
const SNOWFLAKE_HOST = openAiCompatibleHost('snowflake')!;
const SNOWFLAKE_IMPLEMENTATION = `${SNOWFLAKE_HOST.providerId}.openai-compatible`;
const SNOWFLAKE_USER_REFERENCE = SNOWFLAKE_HOST.authProfile?.type === 'snowflake-keypair-jwt' ? SNOWFLAKE_HOST.authProfile.userReference : undefined;

interface HostTemplate { readonly origin: string; readonly slots: unknown }

// Every reviewed host row whose origin is a slot template, by implementation
// id, with each address it may serve: the Messages host rows that declare
// slots, Bedrock's Converse row, and Vertex's rows (regional and global).
const TEMPLATED_HOST_ROWS: ReadonlyMap<string, readonly HostTemplate[]> = new Map<string, readonly HostTemplate[]>([
  ...([...MESSAGES_HOSTS, ...RESPONSES_HOSTS, AZURE_MESSAGES_HOST, BEDROCK_MESSAGES_HOST, BEDROCK_CONVERSE_HOST, BEDROCK_RUNTIME_CHAT_HOST] as readonly { readonly implementationId: string; readonly origin: string; readonly slots?: unknown }[])
    .flatMap((host): [string, readonly HostTemplate[]][] => (host.slots === undefined ? [] : [[host.implementationId, [{ origin: host.origin, slots: host.slots }]]])),
  ...VERTEX_HOSTS.map((host): [string, readonly HostTemplate[]] => [host.implementationId, host.templates]),
  // Snowflake's Chat row, named explicitly: its key signs only for its own account host.
  [SNOWFLAKE_IMPLEMENTATION, [{ origin: SNOWFLAKE_HOST.origin, slots: SNOWFLAKE_HOST.slots }]],
  // Azure's Responses row: its key reaches only the resource host of its Chat row.
  [AZURE_RESPONSES_IMPLEMENTATION_ID, [{ origin: AZURE_HOST.origin, slots: AZURE_HOST.slots }]],
]);

// Vertex's rows by implementation id: each is served only on its own dialect,
// transport and token exchange.
const VERTEX_ROWS: ReadonlyMap<string, (typeof VERTEX_HOSTS)[number]> = new Map(VERTEX_HOSTS.map((host) => [host.implementationId, host]));

/** A row that serves one reviewed account: its tenant, credential, slot references, transport and dialect. */
interface AccountRow {
  readonly providerTenantId: string;
  readonly credential: string;
  readonly slotResolverRefs: Readonly<Record<string, unknown>>;
  readonly nativeTransport?: unknown;
  readonly providerDialectId: string;
}

const ACCOUNT_ROWS: ReadonlyMap<string, AccountRow> = new Map<string, AccountRow>([
  ...VERTEX_ROWS,
  [SNOWFLAKE_IMPLEMENTATION, {
    providerTenantId: `${SNOWFLAKE_HOST.providerId}-default`, credential: SNOWFLAKE_HOST.credential,
    slotResolverRefs: SNOWFLAKE_HOST.slotResolverRefs ?? {}, providerDialectId: 'openai.chat-completions',
  }],
]);

// A name only some reviewed implementations may read. Vertex's service-account
// key is exchanged for a token; Snowflake's private key signs a JWT for the user
// its companion names. None is ever a bearer key, a pool entry, a slot, or
// another implementation's credential or companion. Each row's own account pin
// decides which of its names it reads in which place.
const RESERVED_CREDENTIALS: ReadonlyMap<string, ReadonlySet<string>> = new Map<string, ReadonlySet<string>>([
  ...VERTEX_HOSTS.map((host): [string, ReadonlySet<string>] => [host.credential, new Set(VERTEX_HOSTS.filter((other) => other.credential === host.credential).map((other) => other.implementationId))]),
  [SNOWFLAKE_HOST.credential, new Set([SNOWFLAKE_IMPLEMENTATION])],
  ...(SNOWFLAKE_USER_REFERENCE === undefined ? [] : [[SNOWFLAKE_USER_REFERENCE, new Set([SNOWFLAKE_IMPLEMENTATION])] as [string, ReadonlySet<string>]]),
]);

/** Whether an implementation may read a name: an unreserved name, or one reserved to it. */
const mayRead = (name: string, implementationId: string): boolean => RESERVED_CREDENTIALS.get(name)?.has(implementationId) ?? true;

// Hosts serving their own models on the Messages wire come from their reviewed rows.
const MESSAGES_HOST_BINDINGS: ReadonlyMap<string, TrustedBinding> = new Map([...MESSAGES_HOSTS, AZURE_MESSAGES_HOST, BEDROCK_MESSAGES_HOST].map((host) => [
  host.implementationId,
  { providerId: host.providerId, origin: host.origin, providerTenantId: host.providerTenantId, credential: host.credential },
]));

// Literal bindings pin their default account and credential. Only installed
// templates admit account-specific references. The OpenAI-compatible
// hosts share one client and come from their reviewed rows.
// Bedrock's Converse host shares InvokeModel's account and key pair.
const BEDROCK_CONVERSE_BINDING: TrustedBinding = {
  providerId: BEDROCK_CONVERSE_HOST.providerId, origin: BEDROCK_CONVERSE_HOST.origin,
  providerTenantId: BEDROCK_CONVERSE_HOST.providerTenantId, credential: BEDROCK_CONVERSE_HOST.credential,
};

// Hosts serving the OpenAI Responses wire through OpenAI's client come from their reviewed rows.
const RESPONSES_HOST_BINDINGS: ReadonlyMap<string, TrustedBinding> = new Map(RESPONSES_HOSTS.map((host) => [
  host.implementationId,
  { providerId: host.providerId, origin: host.origin, providerTenantId: host.providerTenantId, credential: host.credential },
]));

const BEDROCK_RUNTIME_CHAT_BINDING: TrustedBinding = {
  providerId: BEDROCK_RUNTIME_CHAT_HOST.providerId, origin: BEDROCK_RUNTIME_CHAT_HOST.origin,
  providerTenantId: BEDROCK_RUNTIME_CHAT_HOST.providerTenantId, credential: BEDROCK_RUNTIME_CHAT_HOST.credential,
};

const TRUSTED_BINDINGS: ReadonlyMap<string, TrustedBinding> = new Map([
  ...Object.entries(DIRECT_BINDINGS), ...OPENAI_COMPATIBLE_BINDINGS, ['xai.responses', XAI_RESPONSES_BINDING],
  [AZURE_RESPONSES_IMPLEMENTATION_ID, AZURE_RESPONSES_BINDING], ...MESSAGES_HOST_BINDINGS,
  [BEDROCK_CONVERSE_HOST.implementationId, BEDROCK_CONVERSE_BINDING],
  ...RESPONSES_HOST_BINDINGS,
  [BEDROCK_RUNTIME_CHAT_HOST.implementationId, BEDROCK_RUNTIME_CHAT_BINDING],
  // Vertex is always templated, so its nominal origin is never compared; its host pin is TEMPLATED_HOST_ROWS.
  ...VERTEX_HOSTS.map((host) => [host.implementationId, { providerId: host.providerId, origin: host.templates[0].origin, providerTenantId: host.providerTenantId, credential: host.credential }] as const),
]);

// The only concrete SDK choice for the catalogue path. The engine imports none
// of these packages; it receives this registry as a composition dependency.
// An unrecognised implementation deliberately has no fallback factory.

function options(input: CompiledProviderFactoryInput) {
  // Only the Messages client knows how to wrap a body in a Messages envelope.
  if (input.deployment.nativeTransport?.messagesEnvelope !== undefined && input.operation.providerDialectId !== 'anthropic.messages') {
    throw new CompiledBindingError(`Deployment ${input.deployment.deploymentId} binds a Messages envelope to ${input.operation.providerDialectId}`);
  }
  const endpoint = input.endpoint();
  return {
    baseUrl: endpoint.origin,
    headers: endpoint.headers,
    authorize: input.authorize,
    ...(input.deployment.nativeTransport === undefined ? {} : { nativeTransport: input.deployment.nativeTransport }),
    modelPathSegments: input.deployment.modelPathSegments ?? [input.deployment.wireModelId ?? input.deployment.upstreamModelId],
    ...(input.fetchImpl === undefined ? {} : { fetch: input.fetchImpl }),
    ...(input.keepRaw === true ? { keepRaw: true } : {}),
  };
}

function providerDialect(input: CompiledProviderFactoryInput): string {
  return input.operation.providerDialectId;
}

/**
 * How a Chat Completions deployment reads documents, from its reviewed file
 * authority. The Engine fetches each document URL before dispatch; a native
 * reader is also handed the document fetch, so its analysis admits a URL the
 * Engine will send inline.
 */
function chatDocumentInput(input: CompiledProviderFactoryInput): { readonly mode: 'native'; readonly fetchDocument?: typeof fetch } | undefined {
  if (!input.operation.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === NATIVE_CHAT_FILE_INPUT_CONTRACT)) return undefined;
  return { mode: 'native', ...(input.documentFetch === undefined ? {} : { fetchDocument: input.documentFetch }) };
}

const EXPLICIT_CACHE_BREAKPOINTS_CONTRACT = 'behavior.openai.responses.explicit-cache-breakpoints.v1';
const EXPLICIT_CACHE_PARAMETERS = Object.freeze({
  mode: { parameterId: 'prompt-cache.mode', parameterDomainId: 'domain.openai.responses.explicit-cache-mode.v1', value: 'explicit' },
  ttl: { parameterId: 'prompt-cache.ttl', parameterDomainId: 'domain.openai.responses.explicit-cache-ttl.v1', value: '30m' },
  placements: {
    parameterId: 'prompt-cache.breakpoint-placement',
    parameterDomainId: 'domain.openai.responses.explicit-cache-breakpoint-placement.v1',
    values: ['message.input_text', 'message.input_image', 'function_call_output.input_text'],
  },
  count: {
    parameterId: 'prompt-cache.breakpoint-count',
    parameterDomainId: 'domain.openai.responses.explicit-cache-breakpoint-count.v1',
    minimum: 1,
    maximum: 4,
    step: 1,
  },
});

function exactEnumDomain(
  domain: ParameterDomainDefinition | undefined,
  parameterId: string,
  parameterDomainId: string,
  values: readonly string[],
): boolean {
  if (
    domain === undefined
    || domain.parameterId !== parameterId
    || domain.parameterDomainId !== parameterDomainId
    || domain.domain.kind !== 'enum'
  ) return false;
  const enumValues = domain.domain.values;
  return enumValues.length === values.length
    && values.every((value) => enumValues.includes(value));
}

function explicitCachePolicy(input: CompiledProviderFactoryInput) {
  const binding = input.operation.effectiveBehaviorBindings.find((candidate) => candidate.behaviorContractId === EXPLICIT_CACHE_BREAKPOINTS_CONTRACT);
  if (binding === undefined) return undefined;
  if (
    input.operation.operationId !== 'responses'
    || input.operation.providerDialectId !== 'openai.responses'
    || input.operation.nativeOperationId !== 'openai.responses.create'
    || input.operation.requestContractId !== 'openai.responses.request.v1'
  ) {
    throw new CompiledBindingError(`OpenAI deployment ${input.deployment.deploymentId} binds explicit cache breakpoints to an uninstalled operation`);
  }
  const bound = new Map(binding.parameterBindings.map((parameter) => [parameter.parameterId, parameter.parameterDomainId]));
  if (
    bound.size !== 4
    || bound.get(EXPLICIT_CACHE_PARAMETERS.mode.parameterId) !== EXPLICIT_CACHE_PARAMETERS.mode.parameterDomainId
    || bound.get(EXPLICIT_CACHE_PARAMETERS.ttl.parameterId) !== EXPLICIT_CACHE_PARAMETERS.ttl.parameterDomainId
    || bound.get(EXPLICIT_CACHE_PARAMETERS.placements.parameterId) !== EXPLICIT_CACHE_PARAMETERS.placements.parameterDomainId
    || bound.get(EXPLICIT_CACHE_PARAMETERS.count.parameterId) !== EXPLICIT_CACHE_PARAMETERS.count.parameterDomainId
  ) {
    throw new CompiledBindingError(`OpenAI deployment ${input.deployment.deploymentId} has an unreviewed explicit cache binding`);
  }
  const domains = new Map(input.parameterDomains.map((domain) => [domain.parameterDomainId, domain]));
  const count = domains.get(EXPLICIT_CACHE_PARAMETERS.count.parameterDomainId);
  if (
    !exactEnumDomain(domains.get(EXPLICIT_CACHE_PARAMETERS.mode.parameterDomainId), EXPLICIT_CACHE_PARAMETERS.mode.parameterId, EXPLICIT_CACHE_PARAMETERS.mode.parameterDomainId, [EXPLICIT_CACHE_PARAMETERS.mode.value])
    || !exactEnumDomain(domains.get(EXPLICIT_CACHE_PARAMETERS.ttl.parameterDomainId), EXPLICIT_CACHE_PARAMETERS.ttl.parameterId, EXPLICIT_CACHE_PARAMETERS.ttl.parameterDomainId, [EXPLICIT_CACHE_PARAMETERS.ttl.value])
    || !exactEnumDomain(domains.get(EXPLICIT_CACHE_PARAMETERS.placements.parameterDomainId), EXPLICIT_CACHE_PARAMETERS.placements.parameterId, EXPLICIT_CACHE_PARAMETERS.placements.parameterDomainId, EXPLICIT_CACHE_PARAMETERS.placements.values)
    || count === undefined
    || count.parameterId !== EXPLICIT_CACHE_PARAMETERS.count.parameterId
    || count.parameterDomainId !== EXPLICIT_CACHE_PARAMETERS.count.parameterDomainId
    || count.domain.kind !== 'integer-range'
    || count.domain.minimum !== EXPLICIT_CACHE_PARAMETERS.count.minimum
    || count.domain.maximum !== EXPLICIT_CACHE_PARAMETERS.count.maximum
    || count.domain.step !== EXPLICIT_CACHE_PARAMETERS.count.step
  ) {
    throw new CompiledBindingError(`OpenAI deployment ${input.deployment.deploymentId} has an unreviewed explicit cache domain`);
  }
  return Object.freeze({
    deploymentModel: input.deployment.wireModelId ?? input.deployment.upstreamModelId,
    origin: input.endpoint().origin,
    nativeOperationId: 'openai.responses.create' as const,
    requestContractId: 'openai.responses.request.v1' as const,
    behaviorContractId: EXPLICIT_CACHE_BREAKPOINTS_CONTRACT,
    mode: 'explicit' as const,
    ttl: '30m' as const,
    placements: Object.freeze(['message.input_text', 'message.input_image', 'function_call_output.input_text'] as const),
    maxBreakpoints: 4,
  });
}

function openAiFactory(input: CompiledProviderFactoryInput, streamHost: ResponsesStreamHost = {}): ProviderClient {
  const protocol = providerDialect(input);
  if (protocol !== 'openai.chat-completions' && protocol !== 'openai.responses') {
    throw new CompiledBindingError(`OpenAI implementation cannot execute ${protocol}`);
  }
  const fetchDocument = protocol === 'openai.chat-completions' ? chatDocumentInput(input)?.fetchDocument : undefined;
  // The deployment's Provider owns its errors and its prompt-cache affinity, as in Python and Rust.
  const opts = {
    ...options(input),
    providerId: input.deployment.providerId,
    api: protocol === 'openai.responses' ? 'responses' : 'chat_completions',
    ...(fetchDocument === undefined ? {} : { fetchDocument }),
    streamHost,
  } as const;
  const cachePolicy = protocol === 'openai.responses' ? explicitCachePolicy(input) : undefined;
  if (cachePolicy !== undefined && input.deployment.providerId !== 'openai') {
    throw new CompiledBindingError(`Deployment ${input.deployment.deploymentId} binds OpenAI's explicit cache breakpoints outside OpenAI`);
  }
  return cachePolicy === undefined
    ? createCompiledOpenAiClient(opts, input.requestGuard)
    : createCompiledOpenAiResponsesClient(cachePolicy, options(input), input.requestGuard);
}

function anthropicFactory(input: CompiledProviderFactoryInput): ProviderClient {
  const protocol = providerDialect(input);
  if (protocol !== 'anthropic.messages') throw new CompiledBindingError(`Anthropic implementation cannot execute ${protocol}`);
  const maxOutputTokens = input.deployment.limits.maxOutputTokens;
  const read = readMessagesWire(input.deployment.native);
  if (read.kind === 'unregistered') throw new CompiledBindingError(`Anthropic deployment ${input.deployment.deploymentId} has no reviewed Messages wire record`);
  if (read.kind === 'invalid') throw new CompiledBindingError(`Anthropic deployment ${input.deployment.deploymentId} has an invalid Messages native block`);
  const row = MESSAGES_HOSTS.find((host) => host.implementationId === input.deployment.trustedImplementationId);
  return createCompiledAnthropicClient({
    ...options(input), providerId: input.deployment.providerId, ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }), messagesWire: read.wire,
    thinkingOrigin: input.deployment.trustedImplementationId === 'minimax.messages' ? 'minimax' : 'anthropic',
    ...(row === undefined ? {} : { streamHost: row }),
  }, input.requestGuard);
}

function googleFactory(input: CompiledProviderFactoryInput): ProviderClient {
  const protocol = providerDialect(input);
  if (protocol !== 'google.generate-content') throw new CompiledBindingError(`Google implementation cannot execute ${protocol}`);
  const requestContract = input.operation.requestContractId;
  if (requestContract !== 'google.generate-content.request.v1' && requestContract !== 'google.generate-content.request.v2') {
    throw new CompiledBindingError(`Google deployment ${input.deployment.deploymentId} has an uninstalled request contract`);
  }
  return createCompiledGoogleClient(requestContract, {
    ...options(input),
    providerId: input.deployment.providerId,
    baseUrl: input.deployment.nativeTransport === undefined ? `${input.endpoint().origin}/v1beta` : input.endpoint().origin,
  }, input.requestGuard);
}

// Cohere's v2 Chat API; the client appends /v2/chat to the reviewed origin.
function cohereFactory(input: CompiledProviderFactoryInput): ProviderClient {
  const protocol = providerDialect(input);
  if (protocol !== 'cohere.chat') throw new CompiledBindingError(`Cohere implementation cannot execute ${protocol}`);
  const { baseUrl, headers, authorize, fetch, keepRaw } = { fetch: undefined, keepRaw: undefined, ...options(input) };
  return createCompiledCohereClient({
    baseUrl, headers, authorize,
    ...(fetch === undefined ? {} : { fetch }), ...(keepRaw === undefined ? {} : { keepRaw }),
  }, input.requestGuard, {
    reasoningAsToolPlan: !input.operation.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === COHERE_REASONING_CONTRACT),
  });
}

// Bedrock's Converse API at the reviewed paths, with the deployment's reviewed wire facts.
function bedrockConverseFactory(input: CompiledProviderFactoryInput): ProviderClient {
  const protocol = providerDialect(input);
  if (protocol !== 'bedrock.converse') throw new CompiledBindingError(`Bedrock Converse implementation cannot execute ${protocol}`);
  // The client owns the Converse paths; a deployment may only restate the reviewed ones.
  if (canonicalJson((input.deployment.nativeTransport ?? null) as JsonValue) !== canonicalJson(BEDROCK_CONVERSE_HOST.nativeTransport as unknown as JsonValue)) {
    throw new CompiledBindingError(`Bedrock Converse deployment ${input.deployment.deploymentId} has an unreviewed transport`);
  }
  const read = readConverseWire(input.deployment.native);
  if (read.kind === 'unregistered') throw new CompiledBindingError(`Bedrock Converse deployment ${input.deployment.deploymentId} has no reviewed Converse wire record`);
  if (read.kind === 'invalid') throw new CompiledBindingError(`Bedrock Converse deployment ${input.deployment.deploymentId} has an invalid Converse native block`);
  const { baseUrl, headers, authorize, modelPathSegments, fetch, keepRaw } = { fetch: undefined, keepRaw: undefined, ...options(input) };
  return createCompiledBedrockConverseClient({
    baseUrl, headers, authorize, modelPathSegments, providerId: input.deployment.providerId, converseWire: read.wire,
    ...(fetch === undefined ? {} : { fetch }), ...(keepRaw === undefined ? {} : { keepRaw }),
  }, input.requestGuard);
}

function openAiCompatibleFactory(input: CompiledProviderFactoryInput): ProviderClient {
  const protocol = providerDialect(input);
  if (protocol !== 'openai.chat-completions') throw new CompiledBindingError(`OpenAI-compatible implementation cannot execute ${protocol}`);
  const documentInput = chatDocumentInput(input);
  return createCompiledOpenAiCompatibleClient({
    providerId: input.deployment.providerId, operation: input.operation, imageInput: input.capabilityIds.includes('input.image'), ...options(input), reviewedHost: true, requestGuard: input.requestGuard,
    ...(documentInput === undefined ? {} : { documentInput }),
  });
}

function xaiResponsesFactory(input: CompiledProviderFactoryInput): ProviderClient {
  const protocol = providerDialect(input);
  if (protocol !== 'openai.responses') throw new CompiledBindingError(`xAI Responses implementation cannot execute ${protocol}`);
  return createCompiledXaiResponsesClient({ ...options(input), requestGuard: input.requestGuard });
}

function azureResponsesFactory(input: CompiledProviderFactoryInput): ProviderClient {
  const protocol = providerDialect(input);
  if (protocol !== 'openai.responses') throw new CompiledBindingError(`Azure Responses implementation cannot execute ${protocol}`);
  return openAiFactory(input);
}

// A Responses host row: OpenAI's client on the row's account, for the Responses wire only.
function responsesHostFactory(input: CompiledProviderFactoryInput): ProviderClient {
  const protocol = providerDialect(input);
  if (protocol !== 'openai.responses') throw new CompiledBindingError(`${input.deployment.trustedImplementationId} Responses implementation cannot execute ${protocol}`);
  const row = responsesHost(input.deployment.trustedImplementationId);
  return openAiFactory(input, { streamsTextWithoutLogprobs: row?.streamsTextWithoutLogprobs === true });
}

// OpenAI's own client, not the OpenAI-compatible one: that client resolves its
// host row by provider id, and Bedrock's row there is Mantle's `/v1` Chat
// route, whose conventions are not this surface's.
function bedrockRuntimeChatFactory(input: CompiledProviderFactoryInput): ProviderClient {
  const protocol = providerDialect(input);
  if (protocol !== 'openai.chat-completions') throw new CompiledBindingError(`Amazon Bedrock Runtime Chat Completions implementation cannot execute ${protocol}`);
  return openAiFactory(input);
}

function implementation(manifests: readonly AdapterManifest[], reviewedEndpoints: readonly CompiledDeployment[]): TrustedAdapterImplementation | undefined {
  const [manifest] = manifests;
  if (manifest === undefined) return undefined;
  const nativeEndpoint = reviewedEndpoints.find((endpoint) => endpoint.trustedImplementationId === manifest.trustedImplementationId && endpoint.slots !== undefined);
  const expected = TRUSTED_BINDINGS.get(manifest.trustedImplementationId) ?? (nativeEndpoint === undefined ? undefined : {
    providerId: nativeEndpoint.providerId, origin: nativeEndpoint.providerApiOrigin,
    providerTenantId: nativeEndpoint.providerTenantId, credential: nativeEndpoint.credentialResolverRef.reference,
  });
  if (expected === undefined) return undefined;
  const installedDialect = (operation: CompiledOperationContract): string => {
    for (const [semantic, dialect, version] of [
      ['chat.completions', 'openai.chat-completions', 'v1'],
      ['responses', 'openai.responses', 'v1'],
      ['chat.completions', 'anthropic.messages', 'v2'],
      ['chat.completions', 'google.generate-content', 'v2'],
      ['chat.completions', 'cohere.chat', 'v1'],
      ['chat.completions', 'bedrock.converse', 'v1'],
    ] as const) {
      if (operation.operationId === semantic && operation.providerDialectId === dialect
        && operation.nativeOperationId === `${dialect}.create`
        && operation.requestContractId === `${dialect}.request.${version}`
        && operation.responseContractId === `${dialect}.response.v1`
        && operation.streamContractId === `${dialect}.stream.v1`
        && operation.replayContractId === `${dialect}.replay.v1`) return dialect;
    }
    throw new CompiledBindingError('Unknown semantic execution tuple');
  };
  const resolveChatControlApplicability = (operation: CompiledOperationContract): boolean => {
    const dialect = installedDialect(operation);
    return dialect === 'openai.chat-completions'
      || (dialect === 'openai.responses' && bindsClassifiedResponsesControl(operation.effectiveBehaviorBindings));
  };
  const resolveRequestGuard: TrustedAdapterImplementation['resolveRequestGuard'] = (operation, capabilityIds) => {
    // Registration is independent of behavior narrowing. Even an empty rule
    // set is available only for an exact installed native/request/response tuple.
    assertInstalledOperationTuple(manifests, operation);
    const rules: RawCarrierRule[] = [];
    const own = (namespace: string, key: string, rejects: RawCarrierRule['rejects'], other?: string) => {
      rules.push({ location: 'extensions', namespace, key, rejects });
      if (other !== undefined) rules.push({ location: 'provider-options-other', namespace: other, key, rejects });
    };
    if (operation.providerDialectId === 'openai.chat-completions') {
      for (const key of ['tools', 'tool_choice', 'parallel_tool_calls', 'response_format']) {
        own('openai.chat', key, () => true, expected.providerId);
        rules.push({ location: 'provider-options-other', namespace: 'openai', key, rejects: () => true });
      }
    }
    // Every installed Chat factory uses the string-function custom carrier;
    // behavior narrowing cannot turn that encoder into a native custom lane.
    const execution = { customToolsAsStringFunctions: installedDialect(operation) === 'openai.chat-completions' };
    const selected = { image: 'input.image', file: 'input.file', audio: 'input.audio', video: 'input.video' } as const;
    const missing = (Object.keys(selected) as InputModality[]).filter((kind) => !capabilityIds.includes(selected[kind]));
    if (missing.length === 0) return createCompiledRequestGuard(rules, execution);
    const unselected = (has: (value: unknown, kind: InputModality) => boolean) => (value: unknown) => missing.some((kind) => has(value, kind));
    if (operation.providerDialectId === 'google.generate-content') {
      const instruction = unselected(geminiContentHas);
      own('google.gemini', 'systemInstruction', instruction, 'google');
      own('google.gemini', 'system_instruction', instruction, 'google');
    } else if (operation.providerDialectId === 'anthropic.messages') {
      own('anthropic.messages', 'system', unselected(anthropicBlocksHave), 'anthropic');
    } else if (operation.providerDialectId === 'openai.responses') {
      own('openai.responses', 'instructions', unselected(responsesItemsHave));
      own('openai.responses', 'prompt', unselected(responsesPromptHas));
    }
    return createCompiledRequestGuard(rules, execution);
  };
  const vertex = VERTEX_ROWS.get(manifest.trustedImplementationId);
  const accountRow = ACCOUNT_ROWS.get(manifest.trustedImplementationId);
  const implementationId = manifest.trustedImplementationId;
  const responsesRow: ResponsesHost | undefined = responsesHost(manifest.trustedImplementationId);
  const signingProfile = manifest.trustedImplementationId === BEDROCK_MESSAGES_HOST.implementationId ? BEDROCK_MESSAGES_PROFILE
    : manifest.trustedImplementationId === BEDROCK_CONVERSE_HOST.implementationId ? BEDROCK_CONVERSE_PROFILE
    : responsesRow?.authProfiles !== undefined ? responsesHostProfile(responsesHostAuthProfileId(responsesRow))
    : manifest.trustedImplementationId === BEDROCK_RUNTIME_CHAT_HOST.implementationId ? BEDROCK_RUNTIME_CHAT_PROFILE
    : vertex !== undefined ? VERTEX_SERVICE_ACCOUNT_PROFILE
    : OPENAI_COMPATIBLE_BINDINGS.has(manifest.trustedImplementationId) ? openAiCompatibleHost(expected.providerId)?.authProfile : undefined;
  // A host row with its own template is its own pin: an installed endpoint
  // with another origin or slot grammar is outside the row, however it was
  // reviewed, so its signed request or key never reaches a host the row doesn't name.
  const hostPin = TEMPLATED_HOST_ROWS.get(manifest.trustedImplementationId);
  const assertBinding: TrustedAdapterImplementation['assertBinding'] = ({ tenantId, deployment }) => {
    const installedTemplate = reviewedEndpoints.some((candidate) => candidate.providerApiId === deployment.providerApiId && candidate.slots !== undefined);
    const template = reviewedEndpoints.find((candidate) => candidate.slots !== undefined
      && candidate.providerApiId === deployment.providerApiId
      && candidate.providerId === deployment.providerId
      && candidate.trustedImplementationId === deployment.trustedImplementationId
      && candidate.providerApiOrigin === deployment.providerApiOrigin
      && canonicalJson(candidate.slots as JsonValue) === canonicalJson((deployment.slots ?? null) as JsonValue));
    const installed = reviewedEndpoints.find((candidate) => candidate.providerApiId === deployment.providerApiId
      && candidate.endpointId === deployment.endpointId && candidate.upstreamModelId === deployment.upstreamModelId);
    const batch = deployment.nativeBatchTransport;
    const installedBatch = installed?.providerId === expected.providerId && installed.trustedImplementationId === manifest.trustedImplementationId
      ? installed.nativeBatchTransport : undefined;
    const same = (left: unknown, right: unknown) => canonicalJson((left ?? null) as JsonValue) === canonicalJson((right ?? null) as JsonValue);
    if (
      tenantId !== 'production'
      || deployment.providerId !== expected.providerId
      || (batch !== undefined && (installedBatch?.driverId !== batch.driverId
        || !same(installedBatch.originPolicy, batch.originPolicy) || installedBatch.basePath !== batch.basePath
        || !batch.operations.every((op) => installedBatch.operations.some((reviewed) => same(op, reviewed)))))
      || !same(deployment.nativeTransport, installed?.nativeTransport)
      || !same(deployment.modelPathSegments, installed?.modelPathSegments)
      || deployment.operations.some((operation) => !same(operation.authProfile, installed?.operations.find((candidate) => candidate.operationId === operation.operationId)?.authProfile))
      // A signing or exchanging row is served only with its own profile, so its secret is never sent as a bearer key.
      // An account row (Vertex, Snowflake) is also served only on its own dialect and transport.
      || (accountRow !== undefined && (!same(deployment.nativeTransport, accountRow.nativeTransport)
        || deployment.operations.some((operation) => operation.providerDialectId !== accountRow.providerDialectId)))
      // A reserved name is read only by its own rows, and never as a slot.
      || !mayRead(deployment.credentialResolverRef.reference, implementationId)
      || deployment.operations.some((operation) => {
        try {
          const { required, optional } = companionReferences(resolveAuthProfile(operation));
          return [...required, ...optional].some((name) => !mayRead(name, implementationId));
        } catch { return true; }
      })
      || Object.values(deployment.slotResolverRefs ?? {}).some((ref) => RESERVED_CREDENTIALS.has(ref.reference))
      // An account row serves its own account: its tenant, its credential, and the
      // slot references of exactly the template it matched.
      || (accountRow !== undefined && (deployment.providerTenantId !== accountRow.providerTenantId
        || deployment.credentialResolverRef.reference !== accountRow.credential
        || !same(deployment.slotResolverRefs, Object.fromEntries(Object.keys((deployment.slots ?? {}) as object)
          .map((name) => [name, accountRow.slotResolverRefs[name]])))))
      || (signingProfile !== undefined && deployment.operations.some((operation) => {
        try { return !same(resolveAuthProfile(operation), signingProfile); } catch { return true; }
      }))
      || (installedTemplate ? template === undefined : deployment.slots !== undefined || deployment.providerApiOrigin !== expected.origin)
      || (!installedTemplate && (deployment.providerTenantId !== expected.providerTenantId
        || deployment.credentialResolverRef.reference !== expected.credential))
      || (hostPin !== undefined && !hostPin.some((pin) => deployment.providerApiOrigin === pin.origin && same(deployment.slots, pin.slots)))
      || deployment.credentialResolverRef.kind !== 'environment'
      || trustedBindingCredentials().some((binding) => binding.providerId !== expected.providerId && binding.credential === deployment.credentialResolverRef.reference)
      || !/^[A-Z][A-Z0-9_]{2,127}$/u.test(deployment.credentialResolverRef.reference)
      || (deployment.credentialResolverRef.reference.startsWith('AA_ROUTER_') || deployment.credentialResolverRef.reference.startsWith('TOKEDEX_'))
    ) throw new CompiledBindingError('compiled identity is outside this trusted binding');
  };
  // Partner models on Vertex share the reviewed OpenAI-compatible client, at their row's transport.
  if (OPENAI_COMPATIBLE_BINDINGS.has(manifest.trustedImplementationId) || manifest.trustedImplementationId === VERTEX_CHAT_HOST.implementationId) {
    const host = openAiCompatibleHost(expected.providerId);
    return { implementationId: manifest.trustedImplementationId, providerId: expected.providerId, manifests, assertBinding, resolveRequestGuard, resolveChatControlApplicability,
      ...(host?.promptCacheKeyBody === true || host?.promptCacheKeyHeader !== undefined ? { supportsScopedChatCaching: true as const } : {}), createProvider: openAiCompatibleFactory };
  }
  // A Responses host row takes OpenAI's client on its row's account.
  if (responsesRow !== undefined) {
    return { implementationId: responsesRow.implementationId, providerId: expected.providerId, manifests, assertBinding, resolveRequestGuard, resolveChatControlApplicability, createProvider: responsesHostFactory };
  }
  // A host serving its own models on the Messages wire takes the Anthropic client on its row's account.
  if (MESSAGES_HOSTS.some((host) => host.implementationId === manifest.trustedImplementationId)) {
    return { implementationId: manifest.trustedImplementationId, providerId: expected.providerId, manifests, assertBinding, resolveRequestGuard, resolveChatControlApplicability, createProvider: anthropicFactory };
  }
  switch (manifest.trustedImplementationId) {
    case 'openai.direct':
      return { implementationId: 'openai.direct', providerId: 'openai', supportsScopedChatCaching: true, manifests, assertBinding, resolveRequestGuard, resolveChatControlApplicability, createProvider: openAiFactory };
    case 'anthropic.direct':
      return { implementationId: 'anthropic.direct', providerId: 'anthropic', manifests, assertBinding, resolveRequestGuard, resolveChatControlApplicability, createProvider: anthropicFactory };
    case 'cohere.direct':
      return { implementationId: 'cohere.direct', providerId: 'cohere', manifests, assertBinding, resolveRequestGuard, resolveChatControlApplicability, createProvider: cohereFactory };
    case 'google.direct':
      return { implementationId: 'google.direct', providerId: 'google', manifests, assertBinding, resolveRequestGuard, resolveChatControlApplicability, createProvider: googleFactory };
    case 'xai.responses':
      return { implementationId: 'xai.responses', providerId: 'xai', manifests, assertBinding, resolveRequestGuard, resolveChatControlApplicability, createProvider: xaiResponsesFactory };
    case AZURE_RESPONSES_IMPLEMENTATION_ID:
      return { implementationId: AZURE_RESPONSES_IMPLEMENTATION_ID, providerId: AZURE_HOST.providerId, manifests, assertBinding, resolveRequestGuard, resolveChatControlApplicability, createProvider: azureResponsesFactory };
    case 'amazon-bedrock.converse':
      return { implementationId: 'amazon-bedrock.converse', providerId: 'amazon-bedrock', manifests, assertBinding, resolveRequestGuard, resolveChatControlApplicability, createProvider: bedrockConverseFactory };
    case 'amazon-bedrock-runtime.chat-completions':
      return { implementationId: 'amazon-bedrock-runtime.chat-completions', providerId: BEDROCK_RUNTIME_CHAT_HOST.providerId, manifests, assertBinding, resolveRequestGuard, resolveChatControlApplicability, createProvider: bedrockRuntimeChatFactory };
    default:
      if (nativeEndpoint === undefined) return undefined;
      return { implementationId: manifest.trustedImplementationId, providerId: expected.providerId, manifests, assertBinding, resolveRequestGuard, resolveChatControlApplicability,
        createProvider: (input) => {
          switch (input.operation.providerDialectId) {
            case 'anthropic.messages': return anthropicFactory(input);
            case 'openai.chat-completions':
            case 'openai.responses': return openAiFactory(input);
            case 'google.generate-content': return googleFactory(input);
            default: throw new CompiledBindingError('Uninstalled native request grammar');
          }
        } };
  }
}

/**
 * The reviewed workload identity of a deployment: only a first-party trusted
 * implementation's own Provider at its reviewed origin has one.
 */
export function workloadIdentityOf(deployment: { readonly trustedImplementationId: string; readonly providerId: string; readonly providerApiOrigin?: string }): WorkloadIdentityProfile | undefined {
  if (!Object.hasOwn(workloadIdentityBindings, deployment.trustedImplementationId)) return undefined;
  const binding = workloadIdentityBindings[deployment.trustedImplementationId as keyof typeof workloadIdentityBindings];
  if (binding.providerId !== deployment.providerId || deployment.providerApiOrigin === undefined
    || (binding.origin !== deployment.providerApiOrigin && binding.globalOrigin !== deployment.providerApiOrigin)) return undefined;
  const { providerId: _providerId, origin: _origin, globalOrigin: _globalOrigin, ...profile } = binding;
  return Object.freeze(profile);
}

// Reject an unreviewed binding before the host can read a principal or
// interpret a missing federation as permission to use the static key.
export function assertCloudCredentialBinding(deployment: Parameters<typeof workloadIdentityOf>[0], profile: AuthProfileDefinition, reference: string): void {
  const id = deployment.trustedImplementationId;
  const vertex = VERTEX_ROWS.get(id);
  if (deployment.providerId === VERTEX_CHAT_HOST.providerId || vertex !== undefined) {
    if (vertex === undefined || workloadIdentityOf(deployment)?.exchange !== 'google-sts' || reference !== vertex.credential
      || canonicalJson(profile as JsonValue) !== canonicalJson(VERTEX_SERVICE_ACCOUNT_PROFILE)) {
      throw new CompiledBindingError('compiled identity is outside the reviewed Vertex binding');
    }
    return;
  }
  if (deployment.providerId !== BEDROCK_CONVERSE_HOST.providerId && !id.startsWith('amazon-bedrock')) return;
  const expected = id === 'amazon-bedrock.openai-compatible' ? hostAuthProfile('amazon-bedrock.aws-sigv4') : BEDROCK_CONVERSE_PROFILE;
  if (workloadIdentityOf(deployment)?.exchange !== 'aws-web-identity' || reference !== BEDROCK_CONVERSE_HOST.credential
    || expected === undefined || canonicalJson(profile as JsonValue) !== canonicalJson(expected as JsonValue)) {
    throw new CompiledBindingError('compiled identity is outside the reviewed Bedrock binding');
  }
}

/** Every binding that holds a workload identity principal, once, with its Provider; several implementations may share one. */
export function workloadIdentityBindingCredentials(): readonly { readonly providerId: string; readonly credential: string; readonly exchange: WorkloadIdentityProfile['exchange'] }[] {
  const byCredential = new Map<string, { readonly providerId: string; readonly credential: string; readonly exchange: WorkloadIdentityProfile['exchange'] }>();
  for (const { providerId, reference, exchange } of Object.values(workloadIdentityBindings)) {
    if (!byCredential.has(reference)) byCredential.set(reference, Object.freeze({ providerId, credential: reference, exchange }));
  }
  return [...byCredential.values()];
}

/** The Provider and credential name of every trusted binding, for hosts that must never hand those names to anything else. */
export function trustedBindingCredentials(): readonly { readonly providerId: string; readonly credential: string }[] {
  const bindings = [...TRUSTED_BINDINGS.values()].flatMap(({ providerId, credential }) => {
    const descriptor: ProviderDescriptor | undefined = Object.hasOwn(PROVIDER_DESCRIPTORS, providerId) ? PROVIDER_DESCRIPTORS[providerId as keyof typeof PROVIDER_DESCRIPTORS] : undefined;
    const aliases = descriptor?.defaultEnvVar === credential ? descriptor.defaultEnvVarAliases ?? [] : [];
    return [credential, ...aliases].map((name) => Object.freeze({ providerId, credential: name }));
  });
  // A signing row's companions (an access key id, a session token, a Snowflake user) are its credentials too.
  const companions = signingRows().flatMap((row) => companionNames(row.profile)
    .map((name) => Object.freeze({ providerId: row.providerId, credential: name })));
  // The Bedrock rows (Mantle, InvokeModel and Converse) share one key pair; list each name once.
  const seen = new Set<string>();
  return [...bindings, ...companions, ...workloadIdentityBindingCredentials().map(({ providerId, credential }) => ({ providerId, credential }))].filter(({ providerId, credential }) => {
    const key = `${providerId}\u0000${credential}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Every reviewed row that signs: the OpenAI-compatible rows with a profile, Bedrock's Messages and Converse hosts, and the Responses host rows that declare a profile.
function companionNames(profile: { readonly type: string }): readonly string[] {
  const { required, optional } = companionReferences(profile);
  return [...required, ...optional];
}

function signingRows(): readonly { readonly providerId: string; readonly credential: string; readonly profile: { readonly type: string } }[] {
  return [
    ...(OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]).flatMap((host) => host.authProfile === undefined ? [] : [{ providerId: host.providerId, credential: host.credential, profile: host.authProfile }]),
    { providerId: BEDROCK_MESSAGES_HOST.providerId, credential: BEDROCK_MESSAGES_HOST.credential, profile: BEDROCK_MESSAGES_HOST.authProfiles[BEDROCK_MESSAGES_PROFILE_ID] },
    { providerId: BEDROCK_CONVERSE_HOST.providerId, credential: BEDROCK_CONVERSE_HOST.credential, profile: BEDROCK_CONVERSE_HOST.authProfiles[BEDROCK_CONVERSE_PROFILE_ID] },
    ...RESPONSES_HOSTS.flatMap((host) => host.authProfiles === undefined ? [] : [{ providerId: host.providerId, credential: host.credential, profile: responsesHostProfile(responsesHostAuthProfileId(host))! }]),
  ];
}

/** Every credential a reviewed row exchanges for a token. None is ever a bearer key or a pool entry. */
export function exchangeBindingCredentials(): readonly string[] {
  // Snowflake's key signs rather than exchanges; signingBindingCredentials names it. A workload identity principal is exchanged.
  return [...new Set([...VERTEX_HOSTS.map((host) => host.credential), ...workloadIdentityBindingCredentials().map(({ credential }) => credential)])];
}

/** Every name a reviewed signing row reads: its secret and its companions. None is ever a bearer key. */
export function signingBindingCredentials(): readonly string[] {
  return [...new Set(signingRows().flatMap((row) => [row.credential, ...companionNames(row.profile)]))];
}

/** The reviewed account binding a trusted implementation is installed with, so generation copies it rather than restating it. */
export function trustedBinding(implementationId: string): Readonly<TrustedBinding> | undefined {
  const binding = TRUSTED_BINDINGS.get(implementationId);
  return binding === undefined ? undefined : Object.freeze({ ...binding });
}

/** What a reviewed OpenAI-compatible host puts between its origin and `/chat/completions`. */
export function trustedChatPathPrefix(providerId: string): string | undefined {
  return OPENAI_COMPATIBLE_HOSTS.find((host) => host.providerId === providerId)?.pathPrefix;
}

/**
 * Install the trusted implementation of each manifest in a verified adapter
 * registry. Hosts reach it only through the digest-pinned
 * `createTrustedDirectAdapterRegistry`; the package exports map keeps this
 * module private, so only this package's own fixture-authority tests call it.
 */
export function installTrustedAdapters(reviewed: AdapterRegistrySnapshot, endpoints: readonly CompiledDeployment[]): TrustedAdapterRegistry {
  // Only the private fixture builder can replace the installed catalogue ceiling.
  const reviewedEndpoints = structuredClone(endpoints);
  const manifestsByImplementation = new Map<string, AdapterManifest[]>();
  for (const manifest of reviewed.manifests) {
    const manifests = manifestsByImplementation.get(manifest.trustedImplementationId) ?? [];
    manifests.push(manifest);
    manifestsByImplementation.set(manifest.trustedImplementationId, manifests);
  }
  const implementations = new Map<string, TrustedAdapterImplementation>();
  for (const [implementationId, manifests] of manifestsByImplementation) {
    const installed = implementation(manifests, reviewedEndpoints);
    if (installed !== undefined) implementations.set(implementationId, installed);
  }
  return {
    adapterRegistryContentDigest: reviewed.contentDigest,
    get: (implementationId) => implementations.get(implementationId),
  };
}
