// The gateway's operator adapters: the shared operator adapter, posting
// through the guarded egress. A provider-hosted model posts to its provider's
// reviewed origin, so it goes the way reviewed serving does. The Worker bundle
// never contains it.

import { createOperatorAdapterRegistry as createSharedOperatorAdapterRegistry, type OperatorAuthority, type OperatorDeployment } from '@tokedex/custom-models';
import type { TrustedAdapterRegistry } from '@tokedex/engine';
import type { OperatorOriginPolicy } from './address-policy.js';
import type { AdmittedOperatorModel } from './declarations.js';
import { createOperatorFetch, type OperatorEgressLimits, type OperatorFetch, type OperatorFetchOptions } from './egress.js';

export interface OperatorAdapterOptions {
  readonly policy: OperatorOriginPolicy;
  readonly selfPorts?: readonly number[];
  readonly limits?: OperatorEgressLimits;
  /** Test seam for DNS; production uses the system resolver. */
  readonly resolve?: OperatorFetchOptions['resolve'];
  /** The fetch reviewed serving uses, for provider-hosted models; absent, the global one. */
  readonly reviewedFetch?: typeof fetch;
}

export interface OperatorAdapterRegistry extends TrustedAdapterRegistry {
  /** Close every connection pool this registry opened. */
  close(): Promise<void>;
}

/** The operator adapter registry, each model posting through its own guarded egress pool. */
export function createOperatorAdapterRegistry(authority: OperatorAuthority<AdmittedOperatorModel>, options: OperatorAdapterOptions): OperatorAdapterRegistry {
  const egress = new Map<string, OperatorFetch>();
  const fetchFor = (entry: OperatorDeployment<AdmittedOperatorModel>): OperatorFetch => {
    const { origin, declaration } = entry.model;
    if (origin === undefined) throw new Error('operator egress requires an admitted server URL');
    let fetch = egress.get(entry.deploymentId);
    if (fetch === undefined) {
      fetch = createOperatorFetch({
        origin,
        policy: options.policy,
        ...(options.selfPorts === undefined ? {} : { selfPorts: options.selfPorts }),
        ...(options.limits === undefined ? {} : { limits: options.limits }),
        ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
        ...(declaration.headers === undefined ? {} : { headers: declaration.headers }),
        ...(declaration.sessionHeader === undefined ? {} : { sessionHeader: declaration.sessionHeader }),
      });
      egress.set(entry.deploymentId, fetch);
    }
    return fetch;
  };
  const registry = createSharedOperatorAdapterRegistry(authority, {
    baseUrl: (entry) => entry.model.declaration.baseUrl,
    fetch: (entry) => entry.template !== undefined
      ? (request, init) => (options.reviewedFetch ?? globalThis.fetch)(request, init)
      : (request, init) => fetchFor(entry).fetch(request, init),
  });
  return {
    adapterRegistryContentDigest: registry.adapterRegistryContentDigest,
    get: (implementationId) => registry.get(implementationId),
    // A closing pool refuses new dispatches, so detach the pools before closing
    // them: a request accepted before a reload then dispatches on a fresh pool.
    close: async () => {
      const closing = [...egress.values()];
      egress.clear();
      await Promise.all(closing.map((fetch) => fetch.close()));
    },
  };
}
