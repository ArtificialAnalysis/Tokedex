// The executable half of the operator tier: its one trusted adapter and its
// credential ports. The host supplies the transport, so the gateway keeps its
// guarded egress and an in-process host uses its own fetch.

import { deploymentOperation } from '@tokedex/provider-configuration/group-operations';
import type { ProviderClient } from '@tokedex/core';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';
import { createCompiledRequestGuard } from '@tokedex/codecs/internal/compiled-request-guard';
import { assertOperatorAnthropicNativeRequest, compiledAnthropicRequestHeaders } from '@tokedex/codecs/internal/anthropic-native';
import {
  CompiledBindingError,
  assertInstalledOperationTuple,
  type CompiledAuthenticationResolver,
  type CompiledProviderFactoryInput,
  type TrustedAdapterImplementation,
  type TrustedAdapterRegistry,
} from '@tokedex/engine';
import { createCompiledOpenAiCompatibleClient, openAiCompatibleHostAtBase } from '@tokedex/openai-compatible';
import { createCompiledOpenAiClient } from '@tokedex/openai';
import { createCompiledAnthropicClient } from '@tokedex/anthropic';
import { canonicalJson, type JsonValue } from '@tokedex/provider-configuration';
import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import { createTrustedDirectAdapterRegistry } from '@tokedex/provider-runtime-assets/trusted-composition';
import { OPERATOR_CAPABILITY_PROFILES, OPERATOR_MESSAGES_API_VERSION } from './capability-profile.js';
import {
  OPERATOR_PROVIDER_ID,
  OPERATOR_TENANT_ID,
  type OperatorAuthority,
  type OperatorCredentialReference,
  type OperatorDeployment,
  type OperatorModel,
} from './authority.js';

const CHAT_DIALECT = 'openai.chat-completions';

/** How a host reaches one admitted model: its base URL and the only fetch its requests go through. */
export interface OperatorTransport<M extends OperatorModel> {
  readonly baseUrl: (deployment: OperatorDeployment<M>) => string;
  readonly fetch: (deployment: OperatorDeployment<M>) => (request: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

export interface OperatorCredentialResolver {
  resolve(reference: OperatorCredentialReference): () => string;
  isReady(reference: OperatorCredentialReference): boolean;
}

function entryFor<M extends OperatorModel>(authority: OperatorAuthority<M>, deploymentId: string): OperatorDeployment<M> {
  const entry = authority.deployments.get(deploymentId);
  if (entry === undefined) throw new CompiledBindingError(`operator deployment ${deploymentId} is not an admitted operator model`);
  return entry;
}

/**
 * The one trusted implementation for operator models. Its binding check pins
 * the operator tenant and provider, the recorded origin and credential name of
 * that exact admitted model, and Chat Completions; its provider always posts
 * through the host's transport, never an Engine fetch port.
 */
export function createOperatorAdapterRegistry<M extends OperatorModel>(authority: OperatorAuthority<M>, transport: OperatorTransport<M>): TrustedAdapterRegistry {
  const implementations = OPERATOR_CAPABILITY_PROFILES.map((profile): TrustedAdapterImplementation => {
  const manifests = authority.adapterRegistry.manifests.filter((manifest) => manifest.trustedImplementationId === profile.trustedImplementationId);
  return {
    implementationId: profile.trustedImplementationId,
    providerId: OPERATOR_PROVIDER_ID,
    manifests,
    resolveChatControlApplicability: (operation) => {
      assertInstalledOperationTuple(manifests, operation);
      return operation.providerDialectId === CHAT_DIALECT;
    },
    resolveRequestGuard: (operation) => {
      assertInstalledOperationTuple(manifests, operation);
      const guard = createCompiledRequestGuard([]);
      return (request) => {
        guard(request);
        if (operation.providerDialectId === 'anthropic.messages') {
          assertOperatorAnthropicNativeRequest(request);
          const { anthropic, ...other } = request.providerOptions ?? {};
          const onlyOutputEffort = request.reasoning?.effort === 'none' && anthropic?.outputConfig?.effort !== undefined
            && Object.keys(anthropic).length === 1 && Object.keys(anthropic.outputConfig).length === 1;
          if ((anthropic !== undefined && !onlyOutputEffort) || Object.values(other).some((value) => value !== undefined)
            || Object.keys(request.extensions?.['anthropic.messages'] ?? {}).length > 0) {
            throw new CompiledBindingError('operator Messages accepts no unqualified provider transport controls');
          }
          const headers = compiledAnthropicRequestHeaders(request);
          if ((headers?.betas?.length ?? 0) > 0 || (headers?.version !== undefined && headers.version !== OPERATOR_MESSAGES_API_VERSION)) {
            throw new CompiledBindingError('operator Messages accepts only its installed version without beta controls');
          }
        }
      };
    },
    assertBinding: ({ tenantId, deployment }) => {
      const entry = authority.deployments.get(deployment.deploymentId);
      if (
        tenantId !== OPERATOR_TENANT_ID
        || entry === undefined
        || deployment.providerId !== OPERATOR_PROVIDER_ID
        || deployment.providerApiOrigin !== entry.recordedOrigin
        || deployment.credentialResolverRef.kind !== 'environment'
        || deployment.credentialResolverRef.reference !== entry.credentialName
        || deployment.trustedImplementationId !== profile.trustedImplementationId
        || deployment.operations.some((operation) => operation.providerDialectId !== entry.model.declaration.protocol)
      ) throw new CompiledBindingError('compiled identity is outside this operator binding');
    },
    createProvider: (input: CompiledProviderFactoryInput): ProviderClient => {
      assertInstalledOperationTuple(manifests, input.operation);
      // An Engine fetch port would bypass the host's transport.
      if (input.fetchImpl !== undefined) throw new CompiledBindingError('operator models accept no gateway fetch port; they post only through the guarded egress');
      const entry = entryFor(authority, input.deployment.deploymentId);
      const common = {
        providerId: OPERATOR_PROVIDER_ID,
        baseUrl: transport.baseUrl(entry),
        authorize: input.authorize,
        fetch: (request: RequestInfo | URL, init?: RequestInit) => transport.fetch(entry)(request, init),
      };
      if (entry.model.declaration.protocol === 'openai.responses') {
        return createCompiledOpenAiClient({ ...common, api: 'responses', statelessResponses: true }, input.requestGuard);
      }
      if (entry.model.declaration.protocol === 'anthropic.messages') {
        const messages = entry.model.declaration.messages;
        const native = profile.native;
        if (messages === undefined || native?.adapterId !== 'operator.messages') throw new CompiledBindingError('Messages requires the admitted operator wire profile');
        return createCompiledAnthropicClient({ ...common,
          maxOutputTokens: messages.maxOutputTokens, anthropicVersion: messages.apiVersion,
          messagesWire: () => native.messagesWire, promptCachePlacement: 'caller',
        }, input.requestGuard);
      }
      // A model declared on a reviewed host's server sends its cap in the field that host documents.
      const maxTokensField = openAiCompatibleHostAtBase(common.baseUrl)?.maxTokensField;
      return createCompiledOpenAiCompatibleClient({
        ...common,
        ...(maxTokensField === undefined ? {} : { maxTokensField }),
        requestGuard: input.requestGuard,
        operation: input.operation,
        imageInput: input.capabilityIds.includes('input.image'),
      });
    },
  };
  });
  const hosted = providerHostedImplementations(authority, transport);
  return {
    adapterRegistryContentDigest: authority.adapterRegistry.contentDigest,
    get: (implementationId) => implementations.find((implementation) => implementation.implementationId === implementationId && implementation.manifests.length > 0)
      ?? hosted.get(implementationId),
  };
}

const REVIEWED_TENANT_ID = 'production';

/**
 * The provider's own reviewed implementation, for each provider that hosts a
 * custom model. Its binding check runs unchanged against the template the
 * model borrows its API from, so the origin, auth profile and credential are
 * exactly the reviewed ones; its client then sends the model's own id, through
 * the host's transport.
 */
function providerHostedImplementations<M extends OperatorModel>(authority: OperatorAuthority<M>, transport: OperatorTransport<M>): ReadonlyMap<string, TrustedAdapterImplementation> {
  const entries = [...authority.deployments.values()].filter((entry) => entry.template !== undefined);
  if (entries.length === 0) return new Map();
  const reviewed = createTrustedDirectAdapterRegistry(getInstalledRuntime().registries.adapter);
  const implementations = new Map<string, TrustedAdapterImplementation>();
  for (const implementationId of new Set(entries.map((entry) => entry.template!.deployment.trustedImplementationId))) {
    const base = reviewed.get(implementationId);
    if (base === undefined) throw new CompiledBindingError(`the installed registry has no ${implementationId} implementation`);
    implementations.set(implementationId, {
      implementationId,
      providerId: base.providerId,
      manifests: base.manifests,
      resolveChatControlApplicability: (operation) => base.resolveChatControlApplicability(operation),
      resolveRequestGuard: (operation, capabilityIds) => base.resolveRequestGuard(operation, capabilityIds),
      ...(authority.scope === 'declared' ? { declaredProviderModel: true as const } : {}),
      hasOutputTokenDefault: (deploymentId) => entryFor(authority, deploymentId).model.messagesOutputDefault !== undefined,
      assertBinding: ({ tenantId, deployment }) => {
        const entry = authority.deployments.get(deployment.deploymentId);
        const template = entry?.template?.deployment;
        const same = (left: unknown, right: unknown) => canonicalJson((left ?? null) as JsonValue) === canonicalJson((right ?? null) as JsonValue);
        if (
          tenantId !== OPERATOR_TENANT_ID
          || entry === undefined || template === undefined
          || deployment.providerApiId !== entry.deploymentId
          || deployment.providerId !== template.providerId
          || deployment.providerApiOrigin !== template.providerApiOrigin
          || deployment.trustedImplementationId !== template.trustedImplementationId
          || !same(deployment.slots, template.slots)
          || !same(deployment.slotResolverRefs, template.slotResolverRefs)
          || !same(deployment.nativeTransport, template.nativeTransport)
          || deployment.nativeBatchTransport !== undefined || deployment.nativeBatch !== undefined || deployment.wireModelId !== undefined
          || deployment.modelPathSegments !== undefined
          || deployment.upstreamModelId !== entry.model.declaration.upstreamModelId
          || deployment.operations.length !== 1
          || deploymentOperation(deployment).nativeOperationId !== entry.template?.operation.nativeOperationId
          || deploymentOperation(deployment).authProfileId !== entry.template?.operation.authProfileId
          || !same(deploymentOperation(deployment).authProfile, entry.template?.operation.authProfile)
          || deployment.credentialResolverRef.kind !== 'environment'
          || deployment.credentialResolverRef.reference !== entry.credentialName
        ) throw new CompiledBindingError('compiled identity is outside this provider-hosted binding');
        base.assertBinding({ tenantId: REVIEWED_TENANT_ID, deployment: template });
      },
      createProvider: (input: CompiledProviderFactoryInput): ProviderClient => {
        // An Engine fetch port would bypass the host's transport.
        if (input.fetchImpl !== undefined) throw new CompiledBindingError('operator models accept no gateway fetch port; they post only through the guarded egress');
        const entry = entryFor(authority, input.deployment.deploymentId);
        if (entry.template === undefined) throw new CompiledBindingError(`operator deployment ${entry.deploymentId} is not provider-hosted`);
        const fetchImpl = ((request: RequestInfo | URL, init?: RequestInit) => transport.fetch(entry)(request, init)) as typeof fetch;
        // The Messages encoder uses this value when the caller omits max_tokens.
        // Keep it out of the admitted deployment, where it would cap explicit requests.
        const defaultMaximum = entry.model.messagesOutputDefault;
        const deployment = defaultMaximum === undefined ? input.deployment : {
          ...input.deployment, limits: { ...input.deployment.limits, maxOutputTokens: defaultMaximum },
        };
        return base.createProvider({ ...input, deployment, fetchImpl });
      },
    });
  }
  return implementations;
}

/** Credential ports for the operator engine: each deployment reads only what its declaration names. */
export function operatorCredentialPorts<M extends OperatorModel>(authority: OperatorAuthority<M>, resolver: OperatorCredentialResolver, provider?: CompiledAuthenticationResolver): {
  readonly authentication: CompiledAuthenticationResolver;
} {
  return {
    authentication: {
      credentialAffinity: (identity) => {
        if (identity.tenantId !== OPERATOR_TENANT_ID) return false;
        if (authority.deployments.get(identity.deployment.deploymentId)?.template !== undefined) return true;
        return provider?.credentialAffinity?.(identity) ?? false;
      },
      resolve: ({ tenantId, deployment }) => {
        if (tenantId !== OPERATOR_TENANT_ID) throw new CompiledBindingError('operator credentials serve the operator tenant only');
        const { credential, protocol } = entryFor(authority, deployment.deploymentId).model.declaration;
        if (credential === undefined) return async (request) => Object.fromEntries(Object.entries(request.headers)
          .filter(([name]) => name.toLowerCase() !== 'authorization' && name.toLowerCase() !== 'x-api-key'));
        if ('provider' in credential || 'pool' in credential) {
          if (provider === undefined) throw new CompiledBindingError('provider credential ownership is not installed');
          return provider.resolve({ tenantId, deployment }, deploymentOperation(deployment));
        }
        return staticRequestAuthorizer(protocol === 'anthropic.messages' ? { type: 'api-key', header: 'x-api-key' } : { type: 'bearer', header: 'authorization' }, resolver.resolve(credential));
      },
      isReady: ({ tenantId, deployment }) => {
        const entry = authority.deployments.get(deployment.deploymentId);
        if (tenantId !== OPERATOR_TENANT_ID || entry === undefined) return false;
        const credential = entry.model.declaration.credential;
        if (credential !== undefined && ('provider' in credential || 'pool' in credential)) return provider?.isReady({ tenantId, deployment }) ?? false;
        return credential === undefined || resolver.isReady(credential);
      },
      ...(provider?.candidates === undefined ? {} : { candidates: (identity, workspaceId) => {
        const entry = entryFor(authority, identity.deployment.deploymentId);
        const credential = entry.model.declaration.credential;
        if (credential !== undefined && ('provider' in credential || 'pool' in credential)) return provider.candidates!(identity, workspaceId);
        const authentication = operatorCredentialPorts(authority, resolver).authentication;
        return { strategy: 'fill-first' as const, pooled: false, candidates: authentication.isReady(identity) ? [{
          candidateId: entry.credentialName, healthGeneration: 0, origin: credential !== undefined && 'custody' in credential ? 'global' as const : 'environment' as const,
          enabled: true as const, authorizer: (operation) => authentication.resolve(identity, operation),
        }] : [] };
      } } satisfies Pick<CompiledAuthenticationResolver, 'candidates'>),
    },
  };
}
