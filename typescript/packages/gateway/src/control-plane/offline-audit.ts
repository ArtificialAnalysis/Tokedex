// OFFLINE audited mutations — the CLI verbs and the first-run wizard.
//
// These paths have NO live controller/handler to swap (they run one-shot and
// exit, or hand off to a server that opens its own coordinator afterwards), so
// the coordinator's prepare → persist → activate seam degenerates to
// prepare (validate) → persist (write the store) → activate (a no-op). The audit
// intent + terminal still bracket the write with one `operationId`, and
// `local-required` still fails CLOSED — if the journal can't record intent (e.g.
// a running server already owns the single-writer lock), the mutation is refused
// and the store is left untouched.
//
// PRIVACY: the descriptor is built from typed audit metadata only — argv is
// never passed in, so a provider credential set locally or a pasted wizard key can
// never be serialized. Virtual keys are identified by their public ids.

import { validateConfig } from '../config/validate-config.js';
import { unchangedStoreStateGuard, type StateStore, type StoreWriteGuard } from '../config/store.js';
import { initialStoreState, nextStoreState, storeRevisionIdentity, type StoreState } from '../config/store-state.js';
import { GatewayError } from '@tokedex/engine';
import type { ControlEventSource } from '@tokedex/gateway-dashboard/control-events';
import type { VerbAudit } from './cli-verbs.js';
import { type MutationCoordinator, type MutationDescriptor } from './mutation-coordinator.js';

interface OfflineMutationBase {
  readonly coordinator: MutationCoordinator;
  readonly store: StateStore;
  readonly nextState: StoreState;
  // `control_cli` for the CLI verbs, `wizard` for first-run init, `control_http` for an approval signed in to catalogue recovery.
  readonly source: Extract<ControlEventSource, 'control_cli' | 'wizard' | 'control_http'>;
  /** Who made the change; a local operator running the binary when absent. */
  readonly actor?: MutationDescriptor['actor'];
  readonly audit: VerbAudit;
  /** Optional caller-selected opaque candidate identity for a pre-staged, exact recovery receipt. */
  readonly candidatePublicationId?: string;
}

/**
 * Every offline write declares its durable transition.  An existing snapshot
 * is always a whole-state CAS; a first install is an atomic create, never a
 * write with an omitted guard.  This makes a wizard that read absence unable
 * to overwrite an activation or another initializer that landed during its
 * prompts.
 */
export type OfflineMutationPersistence =
  | {
      readonly kind: 'snapshot-replace';
      readonly beforeState: StoreState;
      // The verb's credential-specific precondition stays composed with the
      // whole-state CAS so its established conflict behavior is retained.
      readonly writeGuard?: StoreWriteGuard;
    }
  | { readonly kind: 'initialize-if-absent' };

export interface OfflineMutationParams extends OfflineMutationBase {
  readonly persistence: OfflineMutationPersistence;
}

// Route an offline store mutation through the audited coordinator. Throws
// `AuditUnavailableError` in `local-required` when intent can't be journalled
// (nothing is written); the caller maps a non-zero exit.
export async function commitOfflineMutation(params: OfflineMutationParams): Promise<StoreState> {
  const { coordinator, store, audit, nextState } = params;
  const candidate = params.persistence.kind === 'snapshot-replace'
    ? nextStoreState(params.persistence.beforeState, nextState, params.candidatePublicationId)
    : initialStoreState(nextState);
  const resource = audit.resource;
  const descriptor: MutationDescriptor = {
    action: audit.action,
    source: params.source,
    // A local operator running the binary (or the wizard) — not a bearer master
    // key; no principal to fingerprint — unless a signed-in person made it.
    actor: params.actor ?? { kind: 'operator', authMethod: 'none' },
    ...(resource !== undefined ? { resource } : {}),
    ...(audit.changedFields !== undefined ? { changedFields: audit.changedFields } : {}),
    ...(params.persistence.kind === 'snapshot-replace' ? { beforeRevision: storeRevisionIdentity(params.persistence.beforeState) } : {}),
    candidateRevision: storeRevisionIdentity(candidate),
  };
  await coordinator.runMutation(descriptor, {
    // Validate the candidate (a bad config → outcome `rejected`, re-thrown).
    prepare: () => {
      validateConfig(candidate.config);
      return candidate;
    },
    persist: async () => {
      if (params.persistence.kind === 'snapshot-replace') {
        const snapshotGuard = unchangedStoreStateGuard(params.persistence.beforeState);
        const guard = composeWriteGuards(params.persistence.writeGuard, snapshotGuard);
        await store.write(candidate, { guard });
        return;
      }
      const created = await store.createIfAbsent(candidate);
      if (!created) {
        throw new GatewayError('Conflict', 'configuration store was initialized concurrently; rerun the command');
      }
    },
    // Offline: no running gateway handler to activate.
    activate: () => {},
  });
  return candidate;
}

/** Keep specialized guards (such as credential versions) in force with the
 * whole-state snapshot CAS.  Run the specialized guard first so its callers
 * retain their established conflict behavior; the snapshot then protects every
 * field that guard does not cover, including compiled authoring.
 */
function composeWriteGuards(
  primary: StoreWriteGuard | undefined,
  snapshot: StoreWriteGuard,
): StoreWriteGuard {
  if (primary === undefined) return snapshot;
  return (durable) => {
    primary(durable);
    snapshot(durable);
  };
}
