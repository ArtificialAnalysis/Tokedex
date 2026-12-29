import type { CompiledCredentialCandidates } from '../bindings/compiled-bindings.js';
import type { CompiledServingKey } from '../contracts/receipts.js';
import type { ContinuationCredentialPin } from './credential-pins.js';
import type { CompiledExecutionContext, CompiledBatchContext } from '../host/execution-context.js';
import { type ProviderConfinementLayer, snapshotProviderConfinement } from '../contracts/provider-confinement.js';
import { providerOrder } from '../groups/provider-pin.js';
import { captureMethod } from '../groups/capture-method.js';

/**
 * A frozen copy of a caller's provider exclusion. A malformed value fails
 * closed rather than reaching a provider the caller meant to exclude; an empty
 * list excludes nothing.
 */
function snapshotExcludedProviders(value: unknown, field = 'excludedProviders', ids = 'provider ids'): readonly string[] | undefined {
  if (value === undefined) return undefined;
  // Copy before validating, so a hole or a getter cannot change what was checked.
  const copy: unknown[] | undefined = Array.isArray(value) ? Array.from(value as unknown[]) : undefined;
  if (copy === undefined || !copy.every((id) => typeof id === 'string' && id.length > 0)) {
    throw new TypeError(`${field} must be a list of ${ids}`);
  }
  return copy.length === 0 ? undefined : Object.freeze([...new Set(copy as string[])]);
}

const snapshotExcludedDeployments = (value: unknown) => snapshotExcludedProviders(value, 'excludedDeployments', 'deployment ids');

// What one call has learned about its provider keys. It rides on the call's
// context under a private symbol, so every copy of that context shares it.
export const REQUEST_CREDENTIALS = Symbol('request credentials');

interface RequestCredentials {
  /** One listing per deployment, so readiness, admission and the walk cannot disagree if the pool is edited mid-call. */
  readonly listings: Map<string, CompiledCredentialCandidates>;
  /** Where the call's `rotate` turn starts in each pool it took one from, so the whole call starts on one key. */
  readonly starts: Map<string, number>;
  /** The order the call's turn gave each pool's keys, so every Group it walks keeps it whatever the keys' health becomes. */
  readonly turns: Map<string, readonly string[]>;
  /** The keys the call has signed with on each pooled deployment, so no Group it walks tries one of them twice. */
  readonly tried: Map<string, Set<string>>;
  /** Last successful signing on each deployment; published only when that deployment serves. */
  readonly signed: Map<string, { readonly key: CompiledServingKey; readonly credentialAffinity?: string }>;
  continuation?: ContinuationCredentialPin;
}

export type RefusalContext = CredentialContext & Pick<CompiledExecutionContext, 'requiredServingReceipt'>;

/** What a call's key listing reads from its context: the exclusion, the scope and the call's memo. */
export interface CredentialContext {
  readonly providerConfinement?: readonly ProviderConfinementLayer[];
  readonly providerOrder?: readonly string[];
  readonly excludedProviders?: readonly string[];
  readonly excludedDeployments?: readonly string[];
  readonly credentialScope?: string;
  readonly [REQUEST_CREDENTIALS]?: RequestCredentials;
}

function snapshotCredentialScope(value: unknown): string | undefined {
  if (value !== undefined && typeof value !== 'string') throw new TypeError('credentialScope must be a string');
  return value;
}

/**
 * A call without an execution snapshot (Batch, Files) reads its exclusion,
 * confinement and key scope once here, into a fresh per-call key memo.
 */
export function snapshotCallCredentials(context: CompiledBatchContext | undefined): CredentialContext {
  const excludedProviders = snapshotExcludedProviders(context?.excludedProviders);
  const providerConfinement = snapshotProviderConfinement(context?.providerConfinement);
  const order = snapshotProviderOrder(context?.providerOrder);
  const credentialScope = snapshotCredentialScope(context?.credentialScope);
  context?.signal?.throwIfAborted();
  return {
    ...(providerConfinement === undefined ? {} : { providerConfinement }),
    ...(order === undefined ? {} : { providerOrder: order }),
    ...(excludedProviders === undefined ? {} : { excludedProviders }),
    ...(credentialScope === undefined ? {} : { credentialScope }),
    [REQUEST_CREDENTIALS]: { listings: new Map(), starts: new Map(), turns: new Map(), tried: new Map(), signed: new Map() },
  };
}

/** A caller's order, read once and checked against the provider id grammar. */
function snapshotProviderOrder(value: readonly string[] | undefined): readonly string[] | undefined {
  return value === undefined ? undefined : providerOrder(value);
}

export function snapshotExecutionContext(context: CompiledExecutionContext): CompiledExecutionContext {
  const { exposureScope: scope, excludedProviders, excludedDeployments, providerConfinement, providerOrder: callerOrder, credentialScope, secrets, ...rest } = context;
  const confinement = snapshotProviderConfinement(providerConfinement);
  const order = snapshotProviderOrder(callerOrder);
  const excluded = snapshotExcludedProviders(excludedProviders);
  const excludedMembers = snapshotExcludedDeployments(excludedDeployments);
  const credentials = snapshotCredentialScope(credentialScope);
  const memo: CredentialContext = { [REQUEST_CREDENTIALS]: { listings: new Map(), starts: new Map(), turns: new Map(), tried: new Map(), signed: new Map() } };
  return {
    ...rest,
    ...memo,
    ...(confinement === undefined ? {} : { providerConfinement: confinement }),
    ...(order === undefined ? {} : { providerOrder: order }),
    ...(credentials === undefined ? {} : { credentialScope: credentials }),
    ...(scope === undefined ? {} : {
      exposureScope: scope.kind === 'unrestricted' ? Object.freeze({ kind: 'unrestricted' }) : Object.freeze({ kind: 'models', publicModelIds: Object.freeze([...scope.publicModelIds]) }),
    }),
    ...(excluded === undefined ? {} : { excludedProviders: excluded }),
    ...(excludedMembers === undefined ? {} : { excludedDeployments: excludedMembers }),
    ...(secrets === undefined ? {} : { secrets: Object.freeze({
      resolve: captureMethod(secrets, secrets.resolve, 'call sensitive value resolver.resolve'),
    }) }),
  };
}
