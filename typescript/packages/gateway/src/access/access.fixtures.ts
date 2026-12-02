// A User Management service over a given store, for foundation tests that
// exercise the service, the snapshot and replication without booting a
// gateway.

import { createInMemoryAccessStore, createInMemorySpendAlertStore, createInMemorySpendStore, type AccessStore, type SpendScope } from '@tokedex/ports';
import { generateKeyId } from '../auth/key-id.js';
import type { MutationCoordinator } from '../control-plane/mutation-coordinator.js';
import type { MutationSerialiser } from '../control-plane/mutation-serialiser.js';
import type { WorkspacesState } from './workspaces/state.js';
import { ROOT_ENV } from '../test-env.fixtures.js';
import { createAccessAuthorityHolder } from './authority-holder.js';
import type { AccessAuthorityHolder, ControlPrincipal, KeyDraft } from './contract/index.js';
import type { AccessStores } from './runtime.js';
import { createAccessService, loadAccessModel, type AccessService } from './service.js';
import { createCoarseUsageRecorder } from './usage-recorder.js';

export const MASTER: ControlPrincipal = { kind: 'master', breakGlass: false, credentialFingerprint: 'hmac1:v1:fixture', via: { method: 'bearer' } };

/** The stores the runtime opens, in memory. */
export function workspacesComposition(store: AccessStore = createInMemoryAccessStore()): AccessStores {
  return { store, spend: createInMemorySpendStore(), alerts: createInMemorySpendAlertStore() };
}

export interface ServiceHarness {
  readonly service: AccessService;
  readonly store: AccessStore;
  /** What a gateway is handed: the request path reads the service's snapshots through it. */
  readonly holder: AccessAuthorityHolder<WorkspacesState>;
}

export async function workspacesService(
  options: {
    readonly store?: AccessStore;
    readonly coordinator?: MutationCoordinator;
    readonly serialiser?: MutationSerialiser;
    /** Other replicas write the store: each mutation reads it before it plans. */
    readonly shared?: boolean;
    readonly now?: () => number;
    readonly warn?: (message: string) => void;
    /** The ledger's lifetime counter, which a new `total` budget counts from. */
    readonly spendBaseline?: (scope: SpendScope) => number;
    readonly writeConflictRetryMs?: number;
  } = {},
): Promise<ServiceHarness> {
  const store = options.store ?? createInMemoryAccessStore();
  const now = options.now ?? Date.now;
  const initial = await loadAccessModel(store, now());
  const holder = createAccessAuthorityHolder(initial.snapshot, createCoarseUsageRecorder());
  const service = createAccessService({
    store,
    holder,
    initial,
    env: ROOT_ENV,
    ...(options.coordinator === undefined ? {} : { coordinator: options.coordinator }),
    ...(options.serialiser === undefined ? {} : { serialiser: options.serialiser }),
    ...(options.shared === undefined ? {} : { shared: options.shared }),
    now,
    ...(options.warn === undefined ? {} : { warn: options.warn }),
    ...(options.spendBaseline === undefined ? {} : { spendBaseline: options.spendBaseline }),
    ...(options.writeConflictRetryMs === undefined ? {} : { writeConflictRetryMs: options.writeConflictRetryMs }),
  });
  return { service, store, holder };
}

export const INFERENCE_DRAFT: KeyDraft = {
  type: 'inference',
  name: 'ci',
  owner: { kind: 'none', userId: null, workspaceId: null },
  expiresAt: null,
  allowedModels: ['fast'],
};

/** Mint an inference key as the master key and hand back its id and token. */
export async function mintInferenceKey(service: AccessService, draft: KeyDraft = INFERENCE_DRAFT): Promise<{ readonly keyId: string; readonly token: string }> {
  const keyId = generateKeyId();
  const minted = await service.mutate(MASTER, {
    action: 'inference_key.create',
    resource: { type: 'inference_key', id: keyId },
    plan: (tx) => tx.keys.create(draft, { keyId }),
  });
  if (minted.token === null) throw new Error('expected a token');
  return { keyId: minted.keyId, token: minted.token };
}

/** A store whose revision reads are counted, and whose next read can be held once it has read. */
export function holdingStore(shared: AccessStore) {
  let reads = 0;
  let held: { readonly reached: () => void; readonly released: Promise<void> } | undefined;
  const store = new Proxy(shared, {
    get: (target, name) => {
      if (name !== 'revision') return Reflect.get(target, name);
      return async () => {
        reads += 1;
        const read = await target.revision();
        const hold = held;
        held = undefined;
        if (hold !== undefined) {
          hold.reached();
          await hold.released;
        }
        return read;
      };
    },
  });
  return {
    store,
    reads: () => reads,
    /** `read` settles once the next revision read has read the store; it returns once released. */
    holdNextRead(): { readonly read: Promise<void>; release(): void } {
      let reached!: () => void;
      let release!: () => void;
      const read = new Promise<void>((resolve) => {
        reached = resolve;
      });
      held = { reached, released: new Promise<void>((resolve) => (release = resolve)) };
      return { read, release };
    },
  };
}
