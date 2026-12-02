// The store/prompt/commit half of `master-key rotate`.  Kept outside the CLI
// entry point so its ownership ordering is testable without importing a binary
// that starts `main()` as a module side effect.

import { GatewayError } from '@tokedex/engine';
import type { StateStore } from '../config/store.js';
import type { StoreState } from '../config/store-state.js';
import { assertStoredAuthoringPersistable } from '../compiled/authoring-preflight.js';
import { verifyAdminState } from '../compiled/admin-lifecycle.js';
import { assertInstalledAuthority, createInstalledCompiledGatewayAuthority, type InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { commitOfflineMutation } from './offline-audit.js';
import { AuditUnavailableError, type MutationCoordinator } from './mutation-coordinator.js';
import type { MasterKeyRotateResult } from './master-key-rotate.js';

/** Internal composition boundary: opening this coordinator acquires writer ownership. */
export interface MasterKeyRotateOrchestration {
  readonly store: StateStore;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The authoring the store's admin publication is verified against; the shipped one by default. */
  readonly installed?: Pick<InstalledCompiledGatewayAuthority, 'authoring' | 'memberRoots'>;
  openCoordinator(): MutationCoordinator | Promise<MutationCoordinator>;
  rotate(state: StoreState): Promise<MasterKeyRotateResult>;
  /** Success reporting stays inside the ownership lifetime, as it was in the CLI. */
  committed(rotation: MasterKeyRotateResult): void;
}

/**
 * Rotate an existing store under the coordinator's writer ownership.
 *
 * The first read only prevents a virgin install from acquiring a journal and
 * creating `events/`. The working read is deliberately after `openCoordinator`:
 * it is the snapshot supplied to both the rotation and the whole-state CAS.
 */
export async function runMasterKeyRotateOrchestration(input: MasterKeyRotateOrchestration): Promise<MasterKeyRotateResult> {
  const { store } = input;
  const installed = input.installed === undefined ? createInstalledCompiledGatewayAuthority() : assertInstalledAuthority(input.installed);
  if ((await store.read()) === undefined) throw noStoreRefusal();

  const coordinator = await input.openCoordinator();
  try {
    const state = await store.read();
    if (state === undefined) throw noStoreRefusal();

    await coordinator.reconcile(state);

    // Refuse known failures before resolving or revealing a replacement key,
    // so the operator never saves a key that cannot become active.
    const status = coordinator.controlStatus();
    // Unlike ordinary offline mutations, rotate refuses ownership conflicts even
    // in best-effort mode: the running gateway retains its old verifier until restart.
    if (status.writer.conflict) {
      throw new GatewayError(
        'ServiceUnavailable',
        writerConflictRefusal({ nodeId: status.writer.ownerNodeId, language: status.writer.ownerLanguage })
      );
    }
    if (status.local === 'degraded') throw new GatewayError('ServiceUnavailable', degradedJournalRefusal());
    if (!status.mutationReady) {
      throw new GatewayError('ServiceUnavailable', status.mode === 'off' ? auditDisabledRefusal() : degradedJournalRefusal());
    }

    assertStoredAuthoringPersistable(state, store.location, 'the current master key remains in force', installed.memberRoots);
    verifyAdminState(state, installed);

    const rotation = await input.rotate(state);
    // The durable whole-state CAS now refuses a stale snapshot. The ordering is
    // still required: a successful rotation must use the current state rather
    // than turn a harmless concurrent mutation into a post-prompt refusal.
    await commitOfflineMutation({
      coordinator,
      store,
      nextState: rotation.nextState,
      source: 'control_cli',
      persistence: { kind: 'snapshot-replace', beforeState: state },
      audit: {
        action: 'master_key.rotate',
        resource: { type: 'master_key', id: 'server.masterKeyVerifier' },
        changedFields: ['masterKeyVerifier'],
      },
    });
    input.committed(rotation);
    return rotation;
  } catch (error) {
    if (error instanceof AuditUnavailableError && error.reasonCode === 'writer_conflict') {
      throw new GatewayError('ServiceUnavailable', `${error.message} — ${writerConflictRefusal()}`);
    }
    throw error;
  } finally {
    await coordinator.close();
  }
}

function noStoreRefusal(): GatewayError {
  return new GatewayError(
    'Configuration',
    'no config store found — nothing to rotate. Run `npx @tokedex/gateway` to set one up first ' +
      '(first-run setup is what CREATES a master key; rotate only replaces one). If this install runs ' +
      'from a declarative `--config` file it has no control-plane store at all: that config is ' +
      'ops-owned, so change `server.masterKeyVerifier` in the file itself.'
  );
}

function degradedJournalRefusal(): string {
  return (
    'the audit journal for this store is degraded, and a master-key rotate is never unaudited — repair ' +
    'or move aside the events/ journal next to the config store, then retry. Nothing was changed: the ' +
    'current master key remains in force.'
  );
}

function auditDisabledRefusal(): string {
  return (
    'control-plane audit is off (journal mode: off), and a master-key rotate is never unaudited — unset ' +
    'TOKEDEX_CONTROL_JOURNAL_MODE to restore the journal, or set ' +
    'TOKEDEX_CONTROL_ALLOW_UNAUDITED_MUTATIONS=true to rotate under the break-glass override. Nothing ' +
    'was changed: the current master key remains in force.'
  );
}

function writerConflictRefusal(owner?: { readonly nodeId: string | null; readonly language: string | null }): string {
  const language = owner?.language !== null && owner?.language !== undefined ? `, ${owner.language}` : '';
  const who = owner?.nodeId !== null && owner?.nodeId !== undefined ? ` (node ${owner.nodeId}${language})` : '';
  return (
    `a running gateway owns this store${who}. Stop it, run \`master-key rotate\`, then start it again — ` +
    'the running process keeps honoring the old key until it is restarted. Nothing was changed: the ' +
    'current master key remains in force.'
  );
}
