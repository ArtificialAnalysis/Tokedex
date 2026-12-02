import type { CompiledCredentialCandidate, EnvSource } from '@tokedex/engine';
import { GatewayError } from '@tokedex/engine';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';
import { contentDigest } from '@tokedex/provider-configuration';
import { bindPoolEnvironmentKey, narrowProviderKeyPools, selectKeyPoolCandidates, type CustomEndpointKeyPool, type ProviderKeyPools } from '../../config/provider-key-pools.js';
import { validateOperatorBaseUrl, type OperatorOriginPolicy } from './address-policy.js';
import { OperatorCredentialError } from './credentials.js';
import type { OperatorModelDeclaration } from './declarations.js';

export interface CustomModelPoolChoice {
  readonly id: string;
  readonly baseUrl: string;
  readonly protocol: CustomEndpointKeyPool['protocol'];
  readonly available: boolean;
  readonly unavailableReason?: string;
}

type PoolDeclaration = Pick<OperatorModelDeclaration, 'baseUrl' | 'protocol' | 'credential'>;

export const NO_ENABLED_POOL_KEY = 'No enabled key in this pool is available in the selected workspace.';

/** An ephemeral qualification pin. Its opaque identity never leaves the gateway. */
export interface QualificationPoolCredential {
  readonly workspaceId: string;
  readonly identity: string;
}

export function qualificationPoolKeyIdentity(key: CompiledCredentialCandidate): string {
  return contentDigest('operator-qualification-pool-key.v1', [key.candidateId, key.origin, key.healthGeneration, key.credentialVersion ?? null]);
}

export function createEndpointKeyPools(manifest: ProviderKeyPools | undefined, env: EnvSource,
  policy: OperatorOriginPolicy, reserved: ReadonlySet<string>) {
  const snapshot = manifest?.customPools === undefined ? undefined : narrowProviderKeyPools(manifest);
  const pools = snapshot?.customPools ?? [];
  const workspaces = snapshot?.workspaces ?? [];
  const names = new Set<string>();
  const secrets = new Map<string, ReturnType<typeof bindPoolEnvironmentKey>>();
  const origins = new Map<string, string>();
  for (const pool of pools) {
    try { origins.set(pool.id, validateOperatorBaseUrl(pool.baseUrl, policy).origin); }
    catch { throw new GatewayError('Configuration', `providerKeyPools: custom pool ${pool.id} has an invalid base URL`); }
    for (const { secret: { environment: name } } of pool.entries) {
      if (reserved.has(name)) throw new GatewayError('Configuration', `providerKeyPools: custom pool ${pool.id} references a reviewed credential`);
      const value = env[name];
      if (value === undefined || value === '') throw new GatewayError('Configuration', `providerKeyPools: custom pool ${pool.id} has an unset environment credential`);
      names.add(name);
      secrets.set(name, bindPoolEnvironmentKey(env, name, value, `custom-endpoint-key-pool\0${pool.id}\0${pool.baseUrl}\0${pool.protocol}\0${name}`));
    }
  }
  const lookup = ({ baseUrl, protocol, credential }: PoolDeclaration): CustomEndpointKeyPool => {
    const pool = credential !== undefined && 'pool' in credential ? pools.find((entry) => entry.id === credential.pool) : undefined;
    if (pool === undefined) throw new OperatorCredentialError('Unknown custom model key pool. Configure it before selecting it.');
    if (pool.baseUrl !== baseUrl || pool.protocol !== protocol) throw new OperatorCredentialError('The key pool is bound to a different base URL or protocol.');
    return pool;
  };
  const select = (pool: CustomEndpointKeyPool, workspace: ProviderKeyPools['workspaces'][number]) => selectKeyPoolCandidates(pool, workspace, {
    credentialVersion: (name) => secrets.get(name)!.version,
    authorizer: (name) => () => staticRequestAuthorizer(pool.protocol === 'anthropic.messages'
      ? { type: 'api-key', header: 'x-api-key' } : { type: 'bearer', header: 'authorization' }, secrets.get(name)!.read),
  });
  const eligible = (pool: CustomEndpointKeyPool, workspaceId: string | undefined) => workspaces.some((workspace) =>
    (workspaceId === undefined || workspace.id === workspaceId) && select(pool, workspace).candidates.some((candidate) => candidate.enabled));
  return {
    names,
    lookup,
    eligible,
    candidates: (pool: CustomEndpointKeyPool, workspaceId: string | undefined) => {
      const workspace = workspaces.find(({ id }) => id === workspaceId);
      if (workspace === undefined) throw new GatewayError('Forbidden', 'custom model key pools require an admitted declared workspace');
      return select(pool, workspace);
    },
    choices: (workspaceId?: string): readonly CustomModelPoolChoice[] => pools.map((pool) => {
      const available = eligible(pool, workspaceId);
      return { id: pool.id, baseUrl: origins.get(pool.id)!, protocol: pool.protocol, available,
        ...(available ? {} : { unavailableReason: NO_ENABLED_POOL_KEY }) };
    }),
    binding: (declaration: PoolDeclaration) => {
      const pool = lookup(declaration);
      return `pool:${contentDigest('operator-endpoint-key-pool.v1', { id: pool.id, baseUrl: pool.baseUrl, protocol: pool.protocol })}`;
    },
  };
}

export type EndpointKeyPools = ReturnType<typeof createEndpointKeyPools>;
