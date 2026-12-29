import type { CompiledPublicGroup, CompiledPublicModelGroup } from '../groups/approved-groups.js';
import type { ContinuationLeaseStore } from '@tokedex/core/ir';
import type { CompiledEnginePorts } from '../host/engine-ports.js';
import { CompiledGroupError } from '../groups/compiled-group-errors.js';
import { continuationNamespace } from './replay-state.js';

export function modelGroupNamespace(handle: CompiledPublicModelGroup): string {
  // Disjoint from every DeploymentGroup namespace by its first element.
  return [
    'compiled-model-group', handle.configurationRevision, handle.tenantId,
    handle.clientDialectId, handle.modelGroupId,
  ].join('\0');
}

export const DETACHED_ROUTER_AUTHORITY = new WeakMap<CompiledPublicModelGroup, string>();

export function routerContinuationStore(store: ContinuationLeaseStore, handle: CompiledPublicModelGroup | undefined): ContinuationLeaseStore {
  const authority = handle === undefined ? undefined : DETACHED_ROUTER_AUTHORITY.get(handle);
  if (authority === undefined) return store;
  // Stable ownership lookup: an owned stale hit must not become an unleased call.
  return {
    put: (lease) => store.put({ ...lease, routerAuthority: authority }),
    consume: (lookup) => store.consume(lookup),
    async resolve(lookup) {
      const leases = await store.resolve(lookup);
      if (leases.some((lease) => lease.routerAuthority !== authority)) {
        throw new CompiledGroupError('detached router continuation authority changed', { kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable' });
      }
      return leases;
    },
  };
}

/** Where a turn's continuation leases are kept, under which namespace, and for how long. */
export interface LeaseHome extends Pick<CompiledEnginePorts, 'continuationStore' | 'continuationStorageTtlMs' | 'leaseTtlMs' | 'now' | 'randomUuid'> {
  /** Every lease is written and looked up under this. The store may hold other targets' leases too. */
  readonly namespace: string;
}

function leaseHome(ports: Omit<LeaseHome, 'namespace'>, namespace: string, continuationStore = ports.continuationStore): LeaseHome {
  const { continuationStorageTtlMs, leaseTtlMs, now, randomUuid } = ports;
  return Object.freeze({
    continuationStore, namespace,
    ...(continuationStorageTtlMs === undefined ? {} : { continuationStorageTtlMs }),
    ...(leaseTtlMs === undefined ? {} : { leaseTtlMs }),
    ...(now === undefined ? {} : { now }),
    ...(randomUuid === undefined ? {} : { randomUuid }),
  });
}

export function groupLeaseHome(ports: Omit<LeaseHome, 'namespace'>, group: CompiledPublicGroup): LeaseHome {
  return leaseHome(ports, continuationNamespace(group));
}

export function routerLeaseHome(ports: Omit<LeaseHome, 'namespace'>, handle: CompiledPublicModelGroup): LeaseHome {
  return leaseHome(ports, modelGroupNamespace(handle), routerContinuationStore(ports.continuationStore, handle));
}
