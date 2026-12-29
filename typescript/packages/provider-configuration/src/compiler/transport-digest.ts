import type { ProviderApi, Endpoint, ProviderTenant, CompiledOperationContract } from '../schemas.js';
import { contentDigest } from '../artifact-digests.js';
import type { JsonValue } from '../canonical-json.js';

/** Pin the transport and default-tier credential binding a cancellation review observed. */
export function streamCancellationTransportDigest(
  api: Pick<ProviderApi, 'providerApiId' | 'adapterManifestRef' | 'nativeTransport' | 'authProfiles'>,
  endpoint: Pick<Endpoint, 'endpointId' | 'native' | 'modelPathSegments'>,
  tenant: Pick<ProviderTenant, 'credentialResolverRef'>,
  operation: Pick<CompiledOperationContract, 'requestContractId' | 'streamContractId' | 'authProfileId'>,
): string {
  return contentDigest('stream-cancellation-transport.v1', {
    providerApiId: api.providerApiId,
    endpointId: endpoint.endpointId,
    adapter: api.adapterManifestRef,
    transport: api.nativeTransport ?? null,
    native: endpoint.native ?? null,
    modelPathSegments: endpoint.modelPathSegments ?? null,
    credentialResolver: tenant.credentialResolverRef,
    requestContractId: operation.requestContractId,
    streamContractId: operation.streamContractId,
    authProfileId: operation.authProfileId,
    authProfile: api.authProfiles?.[operation.authProfileId] ?? null,
  } as JsonValue);
}
