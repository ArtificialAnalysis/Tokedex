// Playground keys: short-lived inference keys a dashboard session mints for
// its own playground, capped per session and revoked when the session ends.
//
// A key belongs to a session by two tags only the playground route writes,
// `playground` and `ses:<lower-case session ULID>`, and by who created it. The
// tags alone would not do: a session's id is in the audit trail, so anyone
// who could tag a key could fill that session's cap or have its sign-out
// revoke their key. The mint and patch routes refuse both tags, and the cap
// and the revocation also require the session's own principal as creator.
//
// A session ends in two ways, and its keys end with it either way:
//   - at a commit that changes what the session is bound to (a person
//     disabled, deprovisioned, signed out everywhere or given a new password;
//     everyone signed out). The commit itself revokes the keys
//     (`playgroundKeysEndedAt`), so no key outlives the session by even one
//     request, on any replica;
//   - one session at a time (sign-out, a session revoked by its holder or an
//     administrator, the oldest ended by the per-person cap, a session
//     replaced at a step-up, a master-key rotation at boot). The session
//     manager then revokes the session's keys as the system, for policy
//     (`revokeEndedSessionPlaygroundKeys`).
// A timeout needs neither: a key never outlives the idle deadline its session
// had when it was minted.

import { randomUUID } from 'node:crypto';
import {
  PLAYGROUND_TAG,
  auditActorFor,
  isPlaygroundKey,
  keyTransition,
  type AccessKeyRecord,
  type ActorRef,
  type ControlPrincipal,
  type EntityId,
} from './contract/index.js';
import { MAX_ALLOWED_MODELS } from './contract/fields.js';
import type { AccessService } from './service.js';

// The directory hides playground keys unless asked.
export { PLAYGROUND_TAG };

/**
 * What a playground key minted without a list names: every model the gateway
 * knows, served now or not, so a provider connected later is callable without
 * a new key. A key names at most `MAX_ALLOWED_MODELS`, so past that the models
 * served now come first: the cap drops models nobody can call yet before any
 * that someone can, and only a gateway serving more than the cap loses one.
 */
export function playgroundModels(catalogue: { readonly known: readonly string[]; readonly models: readonly { readonly id: string }[] }, cap = MAX_ALLOWED_MODELS): string[] {
  if (catalogue.known.length <= cap) return [...catalogue.known];
  const served = new Set(catalogue.models.map((model) => model.id));
  return [...catalogue.known.filter((id) => served.has(id)), ...catalogue.known.filter((id) => !served.has(id))].slice(0, cap);
}

const SESSION_TAG_PREFIX = 'ses:';

/** Every master session shares one parent: the master key has one session list. */
const MASTER_PARENT = 'master';

/** Whether only the playground route may write `tag`. */
export function isReservedKeyTag(tag: string): boolean {
  return tag === PLAYGROUND_TAG || tag.startsWith(SESSION_TAG_PREFIX);
}

/** Session ids are ULIDs, which read the same in lower case, as tags must be. */
export function playgroundSessionTag(sessionId: EntityId<'ses'>): string {
  return `${SESSION_TAG_PREFIX}${sessionId.slice('ses_'.length).toLowerCase()}`;
}

/** Who minted a key, as its `createdBy` records the principal. */
function creatorOf(principal: ControlPrincipal): ActorRef {
  const audit = auditActorFor(principal);
  return { kind: audit.kind, id: audit.publicId ?? null };
}

/** Whose playground keys a session's are, from the parent its sessions are listed under. */
export function sessionCreator(parentId: string): ActorRef {
  if (parentId === MASTER_PARENT) return { kind: 'master_key', id: null };
  if (parentId.startsWith('usr_')) return { kind: 'user', id: parentId };
  return { kind: 'management_key', id: parentId };
}

function sameCreator(record: AccessKeyRecord, creator: ActorRef): boolean {
  return record.createdBy.kind === creator.kind && record.createdBy.id === creator.id;
}

/** Whether `record` is a playground key `principal` minted from session `sessionId`. */
export function isSessionPlaygroundKey(record: AccessKeyRecord, principal: ControlPrincipal, sessionId: EntityId<'ses'>): boolean {
  return isPlaygroundKey(record) && record.tags.includes(playgroundSessionTag(sessionId)) && sameCreator(record, creatorOf(principal));
}

/** A session that ended, by the parent its principal's sessions are listed under. */
export interface EndedSession {
  readonly parentId: string;
  readonly sessionId: EntityId<'ses'>;
}

/** The live playground keys minted in any of `ended`: what a revocation still has to end. */
export function endedSessionPlaygroundKeys(records: Iterable<AccessKeyRecord>, ended: readonly EndedSession[], now: number): readonly AccessKeyRecord[] {
  if (ended.length === 0) return [];
  const found: AccessKeyRecord[] = [];
  for (const record of records) {
    if (!isPlaygroundKey(record) || keyTransition(record, 'revoke', now).kind !== 'apply') continue;
    if (ended.some((session) => record.tags.includes(playgroundSessionTag(session.sessionId)) && sameCreator(record, sessionCreator(session.parentId)))) found.push(record);
  }
  return found;
}

/** What one commit changes that ends sessions, in the terms a session is bound to. */
export interface SessionEndingChanges {
  /** People whose status or `authEpoch` the commit moves: every session of theirs ends. */
  readonly users: readonly string[];
  /** Whether the install's session epoch moves: every session ends. */
  readonly everyone: boolean;
}

/**
 * The live playground keys a commit must revoke because it ends the sessions
 * they were minted in. Only a person's or the master key's own session mints
 * one (the route is session-only, which a management key exchanged for a
 * session never is), so a person's standing and the install's session epoch
 * are all a commit can end them by. Pure: the service stages the revocations
 * beside the change, so the keys end exactly when their sessions do.
 */
export function playgroundKeysEndedAt(records: Iterable<AccessKeyRecord>, changes: SessionEndingChanges, now: number): readonly AccessKeyRecord[] {
  if (!changes.everyone && changes.users.length === 0) return [];
  const people = new Set(changes.users);
  const found: AccessKeyRecord[] = [];
  for (const record of records) {
    if (!isPlaygroundKey(record) || keyTransition(record, 'revoke', now).kind !== 'apply') continue;
    if (changes.everyone || (record.createdBy.kind === 'user' && record.createdBy.id !== null && people.has(record.createdBy.id))) found.push(record);
  }
  return found;
}

/**
 * Revoke the playground keys minted in sessions that just ended one at a
 * time, as the system, for policy: whoever ended the session (its holder, an
 * administrator, the per-person cap) may hold no authority over the key. The
 * store is read before the keys are picked, so they include any minted on
 * another replica since this one's last poll, which nothing else would
 * revoke. A key that cannot be revoked, or is missed because the store cannot
 * be read, is warned about and ends at its expiry, which never passes the
 * idle deadline of the session it was minted in.
 */
export async function revokeEndedSessionPlaygroundKeys(
  service: AccessService,
  ended: readonly EndedSession[],
  now: number,
  warn: (message: string) => void,
): Promise<void> {
  if (ended.length === 0) return;
  try {
    await service.serialiser.run(() => service.refreshUnserialized());
  } catch (error) {
    warn(`[tokedex] the access store could not be read before an ended session's playground keys were revoked, so one minted on another replica since this one last read it ends at its expiry: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const record of endedSessionPlaygroundKeys(service.model().records.values(), ended, now)) {
    try {
      await service.mutate({ kind: 'system' }, {
        action: 'inference_key.revoke',
        resource: { type: 'inference_key', id: record.keyId },
        scope: { workspaceId: record.owner.workspaceId },
        changedFields: ['status', 'secretGeneration'],
        plan: (tx) => tx.keys.revoke(record.keyId, 'policy'),
      }, { requestId: randomUUID() });
    } catch (error) {
      warn(`[tokedex] an ended session's playground key ${record.keyId} could not be revoked; it ends at its expiry: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
