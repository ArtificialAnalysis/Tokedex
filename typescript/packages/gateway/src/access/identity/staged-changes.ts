// Staged changes: a person's own access token stages identity-provider binding
// edits, and the person approves them in the dashboard.
//
//   - Staging is a personal access token's alone (`idp_bindings.stage`, which
//     no shared key can hold). It applies nothing: the edits are checked as the
//     dashboard would check them, resolved against each workspace as it is now,
//     and stored with a code the token's terminal shows.
//   - Each person has five slots, the store keys `<userId>.<slot>`. A staged
//     change takes one and is named by its own random id (`stg_…`), never by
//     its slot, so two changes that used one slot are never confused. When it
//     ends, its slot record is replaced by an outcome record under that id,
//     with no parent, kept a day: the slot is free at once, and the token still
//     reads how it ended.
//   - Only the token that staged a change reads it or cancels it; its person's
//     dashboard session previews, approves or denies it. Anything else is
//     "absent".
//   - Approving needs the code, and a sign-in made after the person first
//     previewed the change with it; that sign-in is then spent on this change.
//     The commit runs under a nonce stored on the record first, so a lost reply
//     or a crash settles as `applied` exactly when the commit landed.
//
// Every stage, and every end but an expiry, is journaled install-wide
// (`control.approval.requested` and `.resolved`).

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import type { EphemeralRecord } from '@tokedex/ports';
import { keyUsable } from '../../auth/access-types.js';
import { AuditUnavailableError } from '../../control-plane/mutation-coordinator.js';
import {
  AccessApiError,
  invalid,
  isRecord,
  iso,
  jsonBody,
  onlyFields,
  scopeFilterAdmits,
  send,
  type AccessJson,
  type ControlPrincipal,
} from '../contract/index.js';
import { STEP_UP_WINDOW_MS } from '../contract/principals.js';
import { gateDecision } from '../control-gate.js';
import { managementKeyAuthority, userGrants } from '../principal-grants.js';
import type { AccessModel } from '../snapshot-builder.js';
import { documentOf, findWorkspace } from '../workspaces/document.js';
import { bindingView, canonicalBindings } from '../workspaces/model.js';
import { reviewJson } from '../workspaces/review.js';
import type { BindingsChange, WorkspaceRoutes } from '../workspaces/routes.js';
import { parseStageBody, parseStoredEdit, resolveBatch, storedEdit, type StagedEdit } from '../workspaces/staged-bindings.js';
import { displayUserCode, newUserCode, normalizeUserCode } from './cli-sign-in.js';
import type { IdentityContext } from './context.js';

const NAMESPACE = 'staged_change';
const KIND = 'change';
const COUNT_NAMESPACE = 'stage_count';
const COUNT_KIND = 'hour';
const CLAIM_NAMESPACE = 'step_up_claim';
const CLAIM_KIND = 'sign_in';
/** How long a staged change waits for its person. */
export const STAGED_CHANGE_PENDING_MS = 10 * 60_000;
/** How many staged changes one person may have waiting at once. */
export const STAGED_CHANGE_SLOTS = 5;
/** How many changes one person may stage in an hour; a batch counts as one. */
export const STAGES_PER_HOUR = 20;
/** How many times a change goes back to waiting because something else moved during its approval. */
export const REVIEW_STALE_RETRIES = 3;
const HOUR_MS = 3_600_000;
/** How long an ended change's outcome, and a change being applied, stays readable. */
const OUTCOME_MS = 24 * HOUR_MS;
const STAGED_ID_PATTERN = /^stg_[A-Za-z0-9_-]{22}$/u;

export type StagedChangeState = 'pending' | 'applying' | 'applied' | 'denied' | 'cancelled' | 'stale' | 'refused' | 'expired' | 'unknown';
type FinalState = Exclude<StagedChangeState, 'pending' | 'applying'>;

interface StagedBy {
  readonly userId: string;
  readonly keyId: string;
}

/** A change waiting in a slot, or being applied. */
interface StagedBody {
  readonly id: string;
  readonly state: 'pending' | 'applying';
  readonly op: 'idp_bindings';
  readonly edits: readonly StagedEdit[];
  readonly editCount: number;
  readonly userCode: string;
  readonly stagedBy: StagedBy;
  readonly stagedAt: number;
  readonly expiresAt: number;
  readonly startedFrom: string | null;
  /** When the person first previewed it with the right code: only a sign-in after it approves. */
  readonly codeAcceptedAt: number | null;
  readonly reviewStale: number;
  /** While applying: the commit's nonce, and the store it commits to. */
  readonly nonce: string | null;
  readonly storeId: string | null;
}

/** How a change ended, under its staged id. */
interface OutcomeBody {
  readonly id: string;
  readonly state: FinalState;
  readonly errorCode?: string;
  readonly stagedBy: StagedBy;
  readonly nonce?: string;
  readonly storeId?: string;
}

interface Slot {
  readonly record: EphemeralRecord;
  readonly body: StagedBody;
}

const optionalString = (value: unknown): value is string | null => value === null || typeof value === 'string';

function parseStagedBy(raw: unknown): StagedBy | undefined {
  if (!isRecord(raw) || typeof raw['userId'] !== 'string' || typeof raw['keyId'] !== 'string') return undefined;
  return { userId: raw['userId'], keyId: raw['keyId'] };
}

function parseStaged(raw: Readonly<Record<string, unknown>>): StagedBody | undefined {
  const { id, state, op, edits, editCount, userCode, stagedAt, expiresAt, startedFrom, codeAcceptedAt, reviewStale, nonce, storeId } = raw;
  const stagedBy = parseStagedBy(raw['stagedBy']);
  if (typeof id !== 'string' || (state !== 'pending' && state !== 'applying') || op !== 'idp_bindings' || !Array.isArray(edits) || stagedBy === undefined) return undefined;
  if (typeof editCount !== 'number' || typeof userCode !== 'string' || typeof stagedAt !== 'number' || typeof expiresAt !== 'number' || typeof reviewStale !== 'number') return undefined;
  if (!optionalString(startedFrom) || !optionalString(nonce) || !optionalString(storeId) || (codeAcceptedAt !== null && typeof codeAcceptedAt !== 'number')) return undefined;
  const parsed = edits.map(parseStoredEdit);
  if (parsed.some((edit) => edit === undefined)) return undefined;
  return { id, state, op, edits: parsed as StagedEdit[], editCount, userCode, stagedBy, stagedAt, expiresAt, startedFrom, codeAcceptedAt, reviewStale, nonce, storeId };
}

const FINAL_STATES: readonly FinalState[] = ['applied', 'denied', 'cancelled', 'stale', 'refused', 'expired', 'unknown'];

function parseOutcome(raw: Readonly<Record<string, unknown>>): OutcomeBody | undefined {
  const { id, state, errorCode, nonce, storeId } = raw;
  const stagedBy = parseStagedBy(raw['stagedBy']);
  if (typeof id !== 'string' || !FINAL_STATES.includes(state as FinalState) || stagedBy === undefined) return undefined;
  if ((errorCode !== undefined && typeof errorCode !== 'string') || (nonce !== undefined && typeof nonce !== 'string') || (storeId !== undefined && typeof storeId !== 'string')) return undefined;
  return { id, state: state as FinalState, ...(errorCode === undefined ? {} : { errorCode }), stagedBy, ...(nonce === undefined ? {} : { nonce }), ...(storeId === undefined ? {} : { storeId }) };
}

function stagedJson(body: StagedBody): Record<string, AccessJson> {
  return {
    id: body.id, state: body.state, op: body.op, edits: body.edits.map(storedEdit), editCount: body.editCount, userCode: body.userCode,
    stagedBy: { ...body.stagedBy }, stagedAt: body.stagedAt, expiresAt: body.expiresAt, startedFrom: body.startedFrom,
    codeAcceptedAt: body.codeAcceptedAt, reviewStale: body.reviewStale, nonce: body.nonce, storeId: body.storeId,
  };
}

function outcomeJson(body: OutcomeBody): Record<string, AccessJson> {
  return { ...body, stagedBy: { ...body.stagedBy } };
}

const absent = () => new AccessApiError('not_found', 'not found');

/** `stg_` and 22 random characters: no `.`, so a staged id never has a store key's shape. */
function newStagedId(): string {
  return `stg_${randomBytes(16).toString('base64url')}`;
}

/** Every staged route reads only its path and body. */
function refuseQuery(c: Context): void {
  if (new URL(c.req.url).search !== '') throw invalid('query', 'this route takes no query string');
}

function sameCode(stored: string, raw: unknown): boolean {
  const typed = normalizeUserCode(raw);
  return typed !== undefined && typed.length === stored.length && timingSafeEqual(Buffer.from(typed), Buffer.from(stored));
}

/** The error's code as a reply carries it. */
function errorCodeOf(error: unknown): string {
  if (error instanceof AccessApiError) return error.code;
  if (error instanceof AuditUnavailableError) return 'AuditUnavailable';
  return 'internal_error';
}

/** Errors raised before the commit that a retry may get past: the change goes back to waiting. */
const RETRYABLE = new Set(['reauthentication_required', 'write_conflict', 'AuditUnavailable', 'access_store_unavailable']);

type SessionUser = Extract<ControlPrincipal, { kind: 'user' }> & { readonly via: { readonly method: 'session'; readonly authenticatedAt: number } };
type TokenUser = Extract<ControlPrincipal, { kind: 'user' }> & { readonly via: { readonly method: 'pat'; readonly keyId: string } };

export interface StagedChangesOptions {
  /** Whether a person's personal access tokens still act: their authoritative identity providers signed them in recently. */
  readonly personalTokenFresh: (userId: string, model: AccessModel) => Promise<boolean>;
  /** The client's network as the session list shows it (a /24 or /48), never the address. */
  readonly clientNetwork: (c: Context) => string | null;
  /** The bindings function the dashboard's PUT runs, which previews and commits a batch. */
  readonly workspaces: WorkspaceRoutes;
}

export function createStagedChanges(identity: IdentityContext, options: StagedChangesOptions) {
  const { service, now } = identity;
  const store = service.store.ephemeral;

  /** Whether the token that staged a change still acts for its person; a revoked or expired one voids every change it staged. */
  async function stagerUsable(stagedBy: StagedBy, model: AccessModel): Promise<boolean> {
    const key = model.snapshot.keys.get(stagedBy.keyId);
    if (key === undefined || !keyUsable(key, now())) return false;
    if (managementKeyAuthority(key, model, now())?.holder?.id !== stagedBy.userId) return false;
    return options.personalTokenFresh(stagedBy.userId, model);
  }

  const slotDraft = (id: string, body: StagedBody, expiresAt: number) => ({ namespace: NAMESPACE, kind: KIND, id, parentId: body.stagedBy.userId, body: stagedJson(body), expiresAt: iso(expiresAt) });

  /** Writes a slot's next body over the version read; the record as written, or undefined when it moved meanwhile. */
  async function rewrite(slot: Slot, body: StagedBody, expiresAt: number): Promise<Slot | undefined> {
    if (!await store.compareAndSet(NAMESPACE, KIND, slot.record.id, slot.record.version, slotDraft(slot.record.id, body, expiresAt))) return undefined;
    const record = await store.get(NAMESPACE, KIND, slot.record.id, iso(now()));
    const reread = record === undefined ? undefined : parseStaged(record.body);
    return record === undefined || reread === undefined || reread.id !== body.id ? undefined : { record, body: reread };
  }

  /** Ends a change: its slot record becomes its outcome record, under its staged id, in one step. */
  async function finish(slot: Slot, state: FinalState, errorCode?: string): Promise<boolean> {
    const { body } = slot;
    const outcome: OutcomeBody = {
      id: body.id, state, ...(errorCode === undefined ? {} : { errorCode }), stagedBy: body.stagedBy,
      ...(body.nonce === null ? {} : { nonce: body.nonce }), ...(body.storeId === null ? {} : { storeId: body.storeId }),
    };
    return store.replace(NAMESPACE, KIND, slot.record.id, slot.record.version, { namespace: NAMESPACE, kind: KIND, id: body.id, parentId: null, body: outcomeJson(outcome), expiresAt: iso(now() + OUTCOME_MS) });
  }

  /** Ends a change and journals how, when this caller is the one that ended it. */
  async function end(slot: Slot, state: Exclude<FinalState, 'unknown'>, principal: ControlPrincipal, errorCode?: string): Promise<boolean> {
    if (!await finish(slot, state, errorCode)) return false;
    await identity.approvalResolved(principal, { stagedId: slot.body.id, operation: 'idp_bindings', outcome: state, keyId: slot.body.stagedBy.keyId });
    return true;
  }

  /**
   * A change found applying, after a crash or a lost reply: `applied` when its
   * commit landed; `unknown` once its deadline passed without one. A change is
   * never run again on its own.
   */
  async function settleApplying(slot: Slot, principal: ControlPrincipal): Promise<void> {
    if (slot.body.state !== 'applying' || slot.body.nonce === null) return;
    if (await service.store.committed(slot.body.nonce)) await end(slot, 'applied', principal);
    else if (now() >= slot.body.expiresAt) await finish(slot, 'unknown');
  }

  /**
   * A person's slots that still hold a live change. A voided one is cleared,
   * which frees its slot; one found applying is settled when it can be.
   */
  async function slots(userId: string, model: AccessModel, principal: ControlPrincipal): Promise<readonly Slot[]> {
    const live: Slot[] = [];
    for (const record of await store.listByParent(NAMESPACE, KIND, userId, iso(now()), STAGED_CHANGE_SLOTS * 2)) {
      const body = parseStaged(record.body);
      if (body === undefined) continue;
      if (body.state === 'pending' && !(await stagerUsable(body.stagedBy, model))) {
        await store.compareAndSet(NAMESPACE, KIND, record.id, record.version, null);
        continue;
      }
      if (body.state === 'applying') {
        await settleApplying({ record, body }, principal);
        const after = await store.get(NAMESPACE, KIND, record.id, iso(now()));
        const reread = after === undefined ? undefined : parseStaged(after.body);
        if (after !== undefined && reread !== undefined) live.push({ record: after, body: reread });
        continue;
      }
      live.push({ record, body });
    }
    return live;
  }

  /** A change by its staged id: in one of its person's slots, or as how it ended. */
  async function find(userId: string, stagedId: string, model: AccessModel, principal: ControlPrincipal) {
    if (!STAGED_ID_PATTERN.test(stagedId)) return undefined;
    const slot = (await slots(userId, model, principal)).find((entry) => entry.body.id === stagedId);
    if (slot !== undefined) return { kind: 'slot' as const, ...slot };
    const record = await store.get(NAMESPACE, KIND, stagedId, iso(now()));
    const body = record === undefined ? undefined : parseOutcome(record.body);
    if (record === undefined || body === undefined || body.stagedBy.userId !== userId) return undefined;
    // An unknown outcome is asked again: the commit may have landed since.
    if (body.state === 'unknown' && body.nonce !== undefined && await service.store.committed(body.nonce)) {
      const applied: OutcomeBody = { ...body, state: 'applied' };
      if (await store.compareAndSet(NAMESPACE, KIND, stagedId, record.version, { namespace: NAMESPACE, kind: KIND, id: stagedId, parentId: null, body: outcomeJson(applied), expiresAt: record.expiresAt })) {
        await identity.approvalResolved(principal, { stagedId, operation: 'idp_bindings', outcome: 'applied', keyId: body.stagedBy.keyId });
        return { kind: 'outcome' as const, record, body: applied };
      }
    }
    return { kind: 'outcome' as const, record, body };
  }

  /** The person's waiting change by its id and code; "absent" for every miss, so nothing tells a wrong code from someone else's change. */
  async function waiting(principal: SessionUser, stagedId: string, userCode: unknown, model: AccessModel): Promise<Slot> {
    const found = await find(principal.userId, stagedId, model, principal);
    if (found === undefined || found.kind !== 'slot' || found.body.state !== 'pending' || now() >= found.body.expiresAt || !sameCode(found.body.userCode, userCode)) throw absent();
    return found;
  }

  /** Counts a stage against its person's hour, refusing the twenty-first. A store error refuses the stage. */
  async function countStage(userId: string): Promise<void> {
    const at = now();
    const id = `${userId}.${Math.floor(at / HOUR_MS)}`;
    const expiresAt = iso(at + HOUR_MS);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const record = await store.get(COUNT_NAMESPACE, COUNT_KIND, id, iso(at));
      if (record === undefined) {
        if (await store.putIfAbsent({ namespace: COUNT_NAMESPACE, kind: COUNT_KIND, id, parentId: null, body: { count: 1 }, expiresAt }) !== undefined) return;
        continue;
      }
      const count = typeof record.body['count'] === 'number' ? record.body['count'] : STAGES_PER_HOUR;
      if (count >= STAGES_PER_HOUR) throw new AccessApiError('rate_limited', `you staged ${STAGES_PER_HOUR} changes in the last hour, the most a person may; wait and stage again`);
      if (await store.compareAndSet(COUNT_NAMESPACE, COUNT_KIND, id, record.version, { ...record, body: { count: count + 1 } })) return;
    }
    throw new AccessApiError('access_store_unavailable', 'could not count the stage; try again');
  }

  /**
   * Spends a sign-in on one change: only one made after the person first read
   * this change with its code counts, and it approves no other. A retry of the
   * same change on the same sign-in goes on.
   */
  async function claimSignIn(principal: SessionUser, slot: Slot): Promise<void> {
    const { authenticatedAt } = principal.via;
    const acceptedAt = slot.body.codeAcceptedAt;
    const confirm = () => new AccessApiError('reauthentication_required', 'confirm it is you, after reading this change, to approve it');
    if (acceptedAt === null || !(authenticatedAt > acceptedAt)) throw confirm();
    // One provider login is one sign-in, however many stamps a clock ahead of ours gave it.
    const id = `${principal.userId}.${principal.via.login ?? authenticatedAt}`;
    // Twice the step-up window: an approve the gate let through at the window's end still finds the claim.
    const claim = { namespace: CLAIM_NAMESPACE, kind: CLAIM_KIND, id, parentId: null, body: { stagedId: slot.body.id }, expiresAt: iso(authenticatedAt + 2 * STEP_UP_WINDOW_MS) };
    if (await store.putIfAbsent(claim) !== undefined) return;
    const held = await store.get(CLAIM_NAMESPACE, CLAIM_KIND, id, iso(now()));
    if (held?.body['stagedId'] !== slot.body.id) throw confirm();
  }

  function changeOf(body: StagedBody, extra: Pick<BindingsChange, 'acknowledge'> & Partial<Pick<BindingsChange, 'nonce'>>): BindingsChange {
    return {
      edits: body.edits.map((edit) => ({ workspaceId: edit.workspaceId, bindings: edit.bindings.map(bindingView), expectedBase: edit.base })),
      staged: { id: body.id, stagedBy: body.stagedBy, stagedAt: body.stagedAt },
      ...extra,
    };
  }

  /**
   * After a failed commit: `applied` if it landed anyway, else what the error
   * means for the change. True when it landed. If the store cannot say, the
   * change stays applying, for the next read to settle.
   */
  async function settleFailure(slot: Slot, error: unknown, principal: SessionUser): Promise<boolean> {
    if (await service.store.committed(slot.body.nonce!)) {
      await end(slot, 'applied', principal);
      return true;
    }
    const code = errorCodeOf(error);
    if (code === 'staged_change_stale') await end(slot, 'stale', principal);
    else if (code === 'review_stale' && slot.body.reviewStale + 1 > REVIEW_STALE_RETRIES) await end(slot, 'stale', principal);
    else if (code === 'review_stale' || RETRYABLE.has(code)) await backToWaiting(slot, principal, code === 'review_stale' ? 1 : 0);
    else await end(slot, 'refused', principal, code);
    return false;
  }

  async function backToWaiting(slot: Slot, principal: ControlPrincipal, stale: number): Promise<void> {
    if (now() >= slot.body.expiresAt) {
      await end(slot, 'expired', principal);
      return;
    }
    await rewrite(slot, { ...slot.body, state: 'pending', nonce: null, storeId: null, reviewStale: slot.body.reviewStale + stale }, slot.body.expiresAt);
  }

  function stagingToken(principal: ControlPrincipal): TokenUser {
    if (principal.kind !== 'user' || principal.via.method !== 'pat') throw new AccessApiError('permission_denied', 'a change is staged with your own access token (tdx login), and approved in the dashboard');
    return principal as TokenUser;
  }

  function sessionUser(principal: ControlPrincipal): SessionUser {
    if (principal.kind !== 'user' || principal.via.method !== 'session') throw absent();
    return principal as SessionUser;
  }

  function register(app: Hono) {
    app.post('/staged-changes', async (c) => {
      refuseQuery(c);
      const decision = gateDecision(c);
      const principal = stagingToken(decision.principal);
      const inputs = parseStageBody(await jsonBody(c));
      await identity.catchUp();
      const model = service.model();
      const vs = model.snapshot.workspaces;
      // One 404 for an unknown workspace and one out of the token's reach, for the whole batch.
      const filter = decision.listFilter ?? { kind: 'none' };
      if (inputs.some((edit) => !vs.workspaces.has(edit.workspaceId) || !scopeFilterAdmits(filter, { workspaceId: edit.workspaceId }))) throw absent();
      const owner = model.identity.users.get(principal.userId);
      if (owner === undefined || owner.status !== 'active') throw absent();
      const document = documentOf(vs, model.snapshot.limits);
      const batch = resolveBatch({
        edits: inputs,
        workspace: (workspaceId) => findWorkspace(document, workspaceId)!,
        vs,
        configured: identity.providers.map((provider) => provider.id),
        ownerGrants: userGrants(owner, model, now()),
        ownerId: principal.userId,
        now: now(),
      });

      const held = await slots(principal.userId, model, principal);
      if (held.length >= STAGED_CHANGE_SLOTS) {
        throw new AccessApiError('too_many_staged_changes', `you have ${STAGED_CHANGE_SLOTS} changes waiting for approval, the most a person may; approve, deny or cancel one first`);
      }
      await countStage(principal.userId);

      const stagedAt = now();
      const body: StagedBody = {
        id: newStagedId(), state: 'pending', op: 'idp_bindings', edits: batch.edits, editCount: batch.editCount, userCode: newUserCode(),
        stagedBy: { userId: principal.userId, keyId: principal.via.keyId }, stagedAt, expiresAt: stagedAt + STAGED_CHANGE_PENDING_MS, startedFrom: options.clientNetwork(c),
        codeAcceptedAt: null, reviewStale: 0, nonce: null, storeId: null,
      };
      const audit = { stagedId: body.id, operation: 'idp_bindings' as const, keyId: body.stagedBy.keyId };
      // Journaled before anything is stored: a stage the journal cannot record is refused, and leaves nothing to approve.
      await identity.approvalRequested(principal, { ...audit, workspaceIds: batch.edits.map((edit) => edit.workspaceId), editCount: batch.editCount });
      const used = new Set(held.map((entry) => entry.record.id));
      for (let slot = 1; slot <= STAGED_CHANGE_SLOTS; slot += 1) {
        const id = `${principal.userId}.${slot}`;
        if (used.has(id)) continue;
        if (await store.putIfAbsent(slotDraft(id, body, body.expiresAt)) === undefined) continue;
        // expiresIn as well as expiresAt: the CLI times its wait on its own clock. The page is on the public URL.
        return send(c, {
          object: 'staged_change' as const, id: body.id, userCode: displayUserCode(body.userCode), approvalUrl: `${identity.origin(c)}/approve`,
          expiresAt: iso(body.expiresAt), expiresIn: STAGED_CHANGE_PENDING_MS / 1000,
        }, 201);
      }
      // Another stage took the last slot meanwhile.
      await identity.approvalResolved(principal, { ...audit, outcome: 'refused' });
      throw new AccessApiError('too_many_staged_changes', `you have ${STAGED_CHANGE_SLOTS} changes waiting for approval, the most a person may; approve, deny or cancel one first`);
    });

    // The person's own waiting changes, never their codes.
    app.get('/staged-changes', async (c) => {
      refuseQuery(c);
      const principal = sessionUser(gateDecision(c).principal);
      await identity.catchUp();
      const model = service.model();
      const vs = model.snapshot.workspaces;
      const network = options.clientNetwork(c);
      const data = (await slots(principal.userId, model, principal)).filter((slot) => slot.body.state === 'pending' && now() < slot.body.expiresAt).map(({ body }) => ({
        object: 'staged_change' as const,
        id: body.id,
        op: body.op,
        editCount: body.editCount,
        workspaces: body.edits.map((edit) => ({ id: edit.workspaceId, name: vs.workspaces.get(edit.workspaceId)?.name ?? edit.workspaceId })),
        token: { id: body.stagedBy.keyId, name: model.records.get(body.stagedBy.keyId)?.name ?? null },
        stagedAt: iso(body.stagedAt),
        startedFrom: body.startedFrom,
        sameNetwork: body.startedFrom === null || network === null ? null : body.startedFrom === network,
        expiresAt: iso(body.expiresAt),
      }));
      return send(c, { object: 'list' as const, data });
    });

    // What approving would do, for the code from the person's terminal. The
    // first right-code preview marks when the person read it.
    app.post('/staged-changes/:stagedId/preview', async (c) => {
      refuseQuery(c);
      const decision = gateDecision(c);
      const principal = sessionUser(decision.principal);
      const input = await jsonBody(c);
      onlyFields(input, ['userCode']);
      await identity.catchUp();
      const model = service.model();
      let slot = await waiting(principal, c.req.param('stagedId'), input['userCode'], model);
      if (slot.body.codeAcceptedAt === null) slot = await rewrite(slot, { ...slot.body, codeAcceptedAt: now() }, slot.body.expiresAt) ?? await waiting(principal, slot.body.id, input['userCode'], model);
      const vs = model.snapshot.workspaces;
      const filter = decision.listFilter ?? { kind: 'none' };
      const admitted = (workspaceId: string) => scopeFilterAdmits(filter, { workspaceId });
      const document = documentOf(vs, model.snapshot.limits);
      const { shownBinding } = options.workspaces;
      const shown = {
        object: 'staged_change_preview' as const,
        id: slot.body.id,
        editCount: slot.body.editCount,
        // `before` is what the workspace holds now, which only a person who manages it reads.
        edits: slot.body.edits.map((edit) => {
          const workspace = findWorkspace(document, edit.workspaceId);
          return {
            workspaceId: edit.workspaceId,
            name: workspace?.name ?? edit.workspaceId,
            slug: workspace?.slug ?? null,
            before: workspace === undefined || !admitted(edit.workspaceId) ? null : canonicalBindings(workspace.idpBindings).map(shownBinding),
            bindings: edit.bindings.map(shownBinding),
          };
        }),
        token: { id: slot.body.stagedBy.keyId, name: model.records.get(slot.body.stagedBy.keyId)?.name ?? null },
        stagedAt: iso(slot.body.stagedAt),
        expiresAt: iso(slot.body.expiresAt),
      };
      // A workspace the person no longer manages: their own edits, and no review, which would name its keys.
      const outside = slot.body.edits.filter((edit) => !admitted(edit.workspaceId)).map((edit) => edit.workspaceId);
      if (outside.length > 0) {
        return send(c, { ...shown, review: null, refusal: { code: 'permission_denied', message: 'you no longer manage the identity-provider bindings of every workspace this change edits', workspaces: outside } });
      }
      try {
        const review = await options.workspaces.bindings(c, 'preview', changeOf(slot.body, { acknowledge: undefined }));
        return send(c, { ...shown, review: review === undefined ? null : reviewJson(review), refusal: null });
      } catch (error) {
        if (!(error instanceof AccessApiError)) throw error;
        return send(c, { ...shown, review: null, refusal: { code: error.code, message: error.message } });
      }
    });

    app.post('/staged-changes/:stagedId/approve', async (c) => {
      refuseQuery(c);
      const decision = gateDecision(c);
      const principal = sessionUser(decision.principal);
      const input = await jsonBody(c);
      onlyFields(input, ['userCode', 'reviewDigest']);
      const reviewDigest = input['reviewDigest'];
      if (typeof reviewDigest !== 'string' || reviewDigest.length === 0) throw invalid('reviewDigest', 'approve carries the digest of the review you read');
      await identity.catchUp();
      const model = service.model();
      const found = await waiting(principal, c.req.param('stagedId'), input['userCode'], model);
      const filter = decision.listFilter ?? { kind: 'none' };
      if (found.body.edits.some((edit) => !scopeFilterAdmits(filter, { workspaceId: edit.workspaceId }))) {
        throw new AccessApiError('permission_denied', 'you no longer manage the identity-provider bindings of every workspace this change edits');
      }
      await claimSignIn(principal, found);
      // Single use: a fresh nonce each time, stored before the commit, so the
      // outcome is settled by whether that commit landed.
      const nonce = randomUUID();
      const slot = await rewrite(found, { ...found.body, state: 'applying', nonce, storeId: model.storeId }, now() + OUTCOME_MS);
      if (slot === undefined) throw absent();
      let review;
      try {
        review = await options.workspaces.bindings(c, 'commit', changeOf(slot.body, { acknowledge: reviewDigest, nonce }));
      } catch (error) {
        if (!await settleFailure(slot, error, principal)) throw error;
        return send(c, { object: 'staged_change' as const, id: slot.body.id, state: 'applied' as const, review: null });
      }
      await end(slot, 'applied', principal);
      return send(c, { object: 'staged_change' as const, id: slot.body.id, state: 'applied' as const, review: review === undefined ? null : reviewJson(review) });
    });

    app.get('/staged-changes/:stagedId', async (c) => {
      refuseQuery(c);
      const principal = stagingToken(gateDecision(c).principal);
      // A replica that has not seen a sibling token would judge it unusable, and void its change. The gate
      // catches up only for unsafe methods.
      await identity.catchUp();
      const found = await find(principal.userId, c.req.param('stagedId'), service.model(), principal);
      if (found === undefined || found.body.stagedBy.keyId !== principal.via.keyId) throw absent();
      const errorCode = found.kind === 'outcome' ? found.body.errorCode : undefined;
      return send(c, { object: 'staged_change' as const, id: found.body.id, state: found.body.state as StagedChangeState, ...(errorCode === undefined ? {} : { errorCode }) });
    });

    // Cancel, by the token that staged it, or deny, by its person's session. Neither needs the code.
    app.delete('/staged-changes/:stagedId', async (c) => {
      refuseQuery(c);
      const principal = gateDecision(c).principal;
      if (principal.kind !== 'user') throw absent();
      const found = await find(principal.userId, c.req.param('stagedId'), service.model(), principal);
      if (found === undefined) throw absent();
      if (principal.via.method === 'pat' && found.body.stagedBy.keyId !== principal.via.keyId) throw absent();
      if (found.kind === 'outcome' || found.body.state !== 'pending') throw new AccessApiError('invalid_transition', `this change is ${found.body.state}; only a waiting change is cancelled or denied`);
      const state = principal.via.method === 'pat' ? 'cancelled' : 'denied';
      if (!await end(found, state, principal)) throw new AccessApiError('invalid_transition', 'this change moved on meanwhile; read it again');
      return send(c, { object: 'staged_change' as const, id: found.body.id, state });
    });
  }

  return { register };
}
