import { z } from 'zod';
import { GatewayError, type CompiledCredentialCandidates, type CompiledCredentialCandidate, type EnvSource } from '@tokedex/engine';
import type { CompiledDeployment } from '@tokedex/provider-configuration';
import { fingerprintWithInstallKey } from '../fingerprint-key.js';
import { credentialSpellings } from './credential-spellings.js';

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);
const environment = z.string().regex(/^[A-Z][A-Z0-9_]{2,127}$/u)
  .refine((name) => !name.startsWith('TOKEDEX_') && !name.startsWith('AA_ROUTER_'));
const availability = z.union([
  z.literal('global'),
  z.array(id).min(1).refine((ids) => new Set(ids).size === ids.length),
]);
const strategy = z.enum(['fill-first', 'rotate']).default('fill-first');
const entries = z.array(z.strictObject({
  id,
  label: z.string().min(1).max(256),
  enabled: z.boolean(),
  availability,
  tags: z.array(id).default([]),
  healthGeneration: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  secret: z.strictObject({ environment }),
})).min(1);

const manifestSchema = z.strictObject({
  slots: z.array(z.strictObject({
    slot: environment,
    strategy,
    entries,
  })),
  customPools: z.array(z.strictObject({
    id,
    baseUrl: z.string().min(1).max(2048),
    protocol: z.enum(['openai.chat-completions', 'openai.responses', 'anthropic.messages']),
    strategy,
    entries,
  })).optional(),
  workspaces: z.array(z.strictObject({
    id,
    providerKeyFallback: z.enum(['none', 'global']).default('none'),
  })).min(1),
});

/** Non-secret, declarative metadata. IDs and generations are operator-maintained across restarts. */
export type ProviderKeyPools = z.infer<typeof manifestSchema>;
export type CustomEndpointKeyPool = NonNullable<ProviderKeyPools['customPools']>[number];
type SlotDeployment = Pick<CompiledDeployment, 'credentialResolverRef' | 'slots' | 'slotResolverRefs'>;

function refuse(detail: string): never {
  throw new GatewayError('Configuration', `providerKeyPools: ${detail}`);
}

/** Parse without echoing invalid values or reading any environment variable. */
export function narrowProviderKeyPools(value: unknown): ProviderKeyPools {
  const parsed = manifestSchema.safeParse(value);
  if (!parsed.success) refuse('invalid manifest shape');
  const manifest = parsed.data;
  const unique = (values: readonly string[]) => new Set(values).size === values.length;
  const customPools = manifest.customPools ?? [];
  const pools = [...manifest.slots, ...customPools];
  if (!unique(manifest.slots.map((slot) => slot.slot))) refuse('duplicate slot');
  if (!unique(customPools.map((pool) => pool.id))) refuse('duplicate custom pool id');
  if (!unique(manifest.workspaces.map((workspace) => workspace.id))) refuse('duplicate workspace');
  if (!unique(pools.flatMap((pool) => pool.entries.map((entry) => entry.id)))) refuse('duplicate entry id');
  const reviewedNames = new Set(manifest.slots.flatMap(({ slot, entries }) => [slot, ...entries.map((entry) => entry.secret.environment)]));
  const customNames = customPools.flatMap((pool) => pool.entries.map((entry) => entry.secret.environment));
  if (customNames.some((name) => !/^AA_OPERATOR_KEY_[A-Z0-9_]+$/u.test(name) || reviewedNames.has(name))) {
    refuse('custom pool entries require dedicated AA_OPERATOR_KEY_ environment names');
  }
  if (!unique(customNames)) refuse('a custom pool environment name may serve only one entry');
  const workspaces = new Set(manifest.workspaces.map((workspace) => workspace.id));
  for (const pool of pools) {
    for (const entry of pool.entries) {
      if (entry.availability !== 'global' && entry.availability.some((workspace) => !workspaces.has(workspace))) {
        refuse('entry names an undeclared workspace');
      }
    }
  }
  return manifest;
}

/** Validate actual credential references and account-binding facts, not provider names or aliases. */
export function validateProviderKeyPools(manifest: ProviderKeyPools, deployments: readonly SlotDeployment[]): void {
  for (const pool of manifest.slots) {
    const bound = deployments.filter((deployment) => deployment.credentialResolverRef.kind === 'environment'
      && deployment.credentialResolverRef.reference === pool.slot);
    if (bound.length === 0) refuse('slot is not a compiled credential reference');
    if (bound.some((deployment) => Object.keys(deployment.slots ?? {}).length > 0 || Object.keys(deployment.slotResolverRefs ?? {}).length > 0)
      && (pool.entries.length !== 1 || pool.entries[0]!.availability !== 'global')) {
      refuse('account-bound slots require exactly one global entry');
    }
  }
}

type EnabledCandidate = Extract<CompiledCredentialCandidate, { enabled: true }>;

/** A snapshot's credential version authorizes only the environment value it identified. */
export function bindPoolEnvironmentKey(env: EnvSource, name: string, value: string, versionScope: string) {
  return {
    version: fingerprintWithInstallKey(`${versionScope}\0${value}`),
    read: () => {
      const current = env[name];
      if (current !== value) throw new GatewayError('Configuration', 'configured pool environment credential is unavailable');
      return current;
    },
  };
}

interface PoolSelection {
  readonly environmentCandidate?: EnabledCandidate;
  readonly credentialVersion?: (environmentReference: string) => string | undefined;
  readonly authorizer: (environmentReference: string, entryId: string) => EnabledCandidate['authorizer'];
}

/**
 * Startup notices for the pool composition root, once per explicit slot.
 * Only stored names are inspected; ciphertext and plaintext are never inputs.
 * This does not replace the existing custody startup validation.
 */
export function providerKeyPoolSealNotices(
  input: unknown,
  deployments: readonly (SlotDeployment & Pick<CompiledDeployment, 'providerId'>)[],
  sealedNames: ReadonlySet<string>,
): readonly string[] {
  const manifest = narrowProviderKeyPools(input);
  validateProviderKeyPools(manifest, deployments);
  return manifest.slots.flatMap((pool) => {
    const bound = deployments.filter((deployment) => deployment.credentialResolverRef.kind === 'environment'
      && deployment.credentialResolverRef.reference === pool.slot);
    if (!bound.some((deployment) => credentialSpellings(deployment.providerId, pool.slot).some((name) => sealedNames.has(name)))) return [];
    const providers = [...new Set(bound.map((deployment) => deployment.providerId))].sort();
    return [`Provider key pool slot ${pool.slot} (${providers.join(', ')}): retained seal unused while configured.`];
  });
}

/**
 * Request-scoped metadata projection; admission belongs to the gateway.
 * The caller supplies an already scoped environment candidate, never a secret value.
 * Explicit configuration owns the whole slot. Retained seals cannot sign or
 * rescue it; only removing the explicit configuration restores legacy precedence.
 */
export function createProviderKeyPoolResolver(input: unknown, deployments: readonly SlotDeployment[]) {
  const manifest = narrowProviderKeyPools(input);
  validateProviderKeyPools(manifest, deployments);
  return (request: {
    readonly slot: string;
    readonly workspaceId: string | undefined;
  } & PoolSelection): CompiledCredentialCandidates => {
    const pool = manifest.slots.find((entry) => entry.slot === request.slot);
    if (pool === undefined) refuse('slot has no explicit pool');
    const workspace = manifest.workspaces.find((entry) => entry.id === request.workspaceId);
    if (workspace === undefined) refuse('an explicit declared workspace is required');
    return selectKeyPoolCandidates(pool, workspace, request);
  };
}

export function selectKeyPoolCandidates(
  pool: Pick<CustomEndpointKeyPool, 'entries' | 'strategy'>,
  workspace: ProviderKeyPools['workspaces'][number],
  request: PoolSelection,
): CompiledCredentialCandidates {
  const globals = pool.entries.filter((entry) => entry.availability === 'global');
  const own = pool.entries.filter((entry) => entry.availability !== 'global' && entry.availability.includes(workspace.id));
  const fallback = globals.length === 0 ? request.environmentCandidate : undefined;
  if (fallback !== undefined && (fallback.origin !== 'environment' || fallback.healthGeneration !== 0
    || pool.entries.some((entry) => entry.id === fallback.candidateId))) refuse('invalid environment candidate identity');
  const globalAllowed = own.length === 0 || workspace.providerKeyFallback === 'global';
  const entries = [...own, ...(globalAllowed ? globals : [])];
  return {
    strategy: pool.strategy,
    pooled: pool.entries.length + (fallback === undefined ? 0 : 1) > 1,
    candidates: [
      ...entries.map((entry): CompiledCredentialCandidate => {
        const version = request.credentialVersion?.(entry.secret.environment);
        const identity = {
          candidateId: entry.id, healthGeneration: entry.healthGeneration,
          origin: entry.availability === 'global' ? 'global' as const : 'workspace' as const,
          ...(version === undefined ? {} : { credentialVersion: version }),
        };
        if (!entry.enabled) return { ...identity, enabled: false };
        return {
          ...identity, enabled: true,
          authorizer: (operation) => (requestInput, context) => request.authorizer(entry.secret.environment, entry.id)(operation)(requestInput, context),
        };
      }),
      ...(globalAllowed && fallback !== undefined ? [fallback] : []),
    ],
  };
}
