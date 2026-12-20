// The mutation coordinator (OBS1) — the ONE audited mutation authority.
//
// Every privileged control-plane mutation (HTTP router, wizard, retained CLI
// verbs) routes through `runMutation`, which wraps the controller's prepare →
// persist → activate seam with an audit INTENT and a TERMINAL event joined by a
// single `operationId`:
//
//   1. INTENT  (`control.change.requested`) is journalled and made DURABLE
//      BEFORE the mutation runs. In `local-required` mode, if that append can't
//      be made durable (journal degraded, owned by another writer, or io/
//      validation failure) the mutation is REFUSED with `AuditUnavailableError`
//      (→ 503) and NOTHING changes — no unaudited privileged change.
//   2. the mutation runs on the seam: prepare (validate/build) → persist (durable)
//      → activate (non-throwing swap).
//   3. TERMINAL (`control.change.completed`) records the outcome
//      (committed / rejected / failed) with the revision tuple.
//
// A terminal append that fails AFTER activation is recoverable — the intent has
// no terminal, so the startup reconciler emits `control.change.reconciled`. So a
// terminal failure degrades health but never un-commits a mutation.
//
// Modes: `local-required` (default, fail-closed), `local-best-effort` (audit
// failures warn but don't block), `off` (no journal; the caller must not
// advertise mutation capabilities). The event body uses ONLY the strict typed
// data variants — no body/argv/headers/secret can be attached — and every append
// re-runs the architect's `assertNoForbiddenDataKeys` at the journal boundary.
//
// Security events (a sign-in, a denial, a revoked session) are non-mutation
// appends through `recordSecurityEvent`, under the same modes.

import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  assertNoForbiddenDataKeys,
  CONTROL_KEY_ID_PATTERN,
  CONTROL_SESSION_ID_PATTERN,
  CONTROL_STAGED_CHANGE_ID_PATTERN,
  CONTROL_USER_ID_PATTERN,
  CONTROL_PROVIDER_ID_PATTERN,
  controlActorProblems,
  validateControlEvent,
  type ControlActorKind,
  type ControlAuditAction,
  type ControlAuthMethod,
  type ControlAuthSucceededMethod,
  type ControlChangedField,
  type ControlEventActor,
  type ControlEventNode,
  type ControlEventResource,
  type ControlEventSource,
  type ControlSessionRevokedReason,
  type ControlApprovalRequestedData,
  type ControlApprovalResolvedData,
  type ControlStagedChange,
  type ControlStatus,
  type ControlTerminalOutcome,
  type ControlWriterStatus,
} from '@tokedex/gateway-dashboard/control-events';
import { GatewayError } from '@tokedex/engine';
import { ExclusiveFileLockTimeoutError } from '@tokedex/credential-envelope-file';
import type { GatewayConfig, VirtualKey } from '../config/types.js';
import { INITIAL_STORE_GENERATION, isStorePublicationId, storeRevisionIdentity, type StoreState } from '../config/store-state.js';
import { AccessRecordConflictError, AccessUniqueConflictError, type AuditJournal } from '@tokedex/ports';
import { AUTH_DENIED_REASON_CODES, DENIAL_COALESCE_WINDOW_MS, type AuthDeniedReasonCode, type ChangeReasonCode } from '../access/contract/audit.js';
import { ROUTE_TEMPLATES } from '../access/route-table.js';
import { asAuditJournal, openControlEventJournal, type JournalOptions } from './journal/control-event-journal.js';
import { fingerprintWithInstallKey } from '../fingerprint-key.js';

export type JournalMode = 'local-required' | 'local-best-effort' | 'off';

// Refusal to mutate because a required audit intent could not be made durable.
// The HTTP layer maps this to 503 AuditUnavailable. Semantics: audit was WANTED
// but is temporarily BROKEN (journal degraded / owned by another writer / io) —
// a transient, retryable condition.
export class AuditUnavailableError extends Error {
  readonly reasonCode: string;
  constructor(reasonCode: string, cause?: unknown) {
    super(`control-plane mutation refused: audit journal unavailable (${reasonCode})`);
    this.name = 'AuditUnavailableError';
    this.reasonCode = reasonCode;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

// Refusal to mutate because auditing is DELIBERATELY OFF (`mode: off`) and the
// operator has NOT set the `allowUnauditedMutations` break-glass override. This
// is DISTINCT from AuditUnavailableError: nothing is broken, the versioned API is
// simply read-only by policy (roadmap §Modes: "off … v1 mutation capabilities
// are not advertised"). The HTTP layer maps this to 403 with the stable code
// `audit_disabled` — a permanent policy state, not a transient 503.
export class AuditDisabledError extends Error {
  readonly reasonCode = 'audit_disabled';
  constructor() {
    super(
      'control-plane mutation refused: audit is disabled (mode: off). ' +
        'The versioned control API is read-only; set allowUnauditedMutations to override (unsafe break-glass).'
    );
    this.name = 'AuditDisabledError';
  }
}

export interface CoordinatorActor {
  readonly kind: ControlActorKind;
  // Raw principal (the master key's verifier, an operator) — FINGERPRINTED
  // here, never stored raw.
  readonly principal?: string;
  // A management key's key id or a user's `usr_` id. Already public, so it is
  // recorded verbatim as `actor.id`, which keeps the journal joinable to names;
  // required for those two kinds and refused for the fingerprinted ones.
  readonly publicId?: string;
  // The session (`ses_…`) or personal token (its key id) the actor came through.
  readonly credentialId?: string;
  readonly authMethod: ControlAuthMethod;
}

export interface MutationDescriptor {
  readonly action: ControlAuditAction;
  readonly source: ControlEventSource;
  readonly actor: CoordinatorActor;
  // The workspace a scoped change belongs to, so a scoped reader's forced
  // `workspaceId` filter finds it. Absent means install scope.
  readonly scope?: { readonly workspaceId: string | null };
  readonly resource?: ControlEventResource;
  readonly changedFields?: ReadonlyArray<ControlChangedField>;
  // Opaque, secret-free whole-store identities. `before` = pre-mutation state;
  // `candidate` = the exact successor state. New values are
  // `store-state.v2:<generation>:<publicationId>`; bare historical config hashes use the
  // explicit compatibility path in reconciliation. An access-store change
  // records `accessBeforeRevision` and `accessCandidateRevision` instead.
  readonly beforeRevision?: string;
  readonly candidateRevision?: string;
  // The incoming request this attempt serves (`correlation.requestId`). A gateway
  // that retries a mutation passes the same value on every attempt, so the
  // attempts group by request while each keeps its own `operationId`. Callers
  // with no incoming request (CLI verbs, the wizard, runtime startup) omit it
  // rather than invent one. Gateway-minted, never caller input, so it cannot carry
  // a secret into the journal.
  readonly requestId?: string;
  // Joins this change to what it applies, such as the digest of a reviewed
  // plan. Gateway-minted or a digest, never caller text.
  readonly correlationId?: string;
  // The installed router plan digest a membership-changing save replaces,
  // beside its candidate plan in `correlationId`. Recorded on the intent.
  readonly previousPlanDigest?: string;
  // Why a change no operator requested was made (a leak report acted on),
  // recorded on its committed terminal. A refused or failed attempt records
  // its failure's reason there instead.
  readonly reasonCode?: ChangeReasonCode;
  // The staged change this commit applies, on its intent and its terminal.
  readonly staged?: ControlStagedChange;
}

// The seam callbacks the coordinator drives (controller.prepare / store.write /
// controller.activate), generic over the prepared handle.
export interface MutationRun<TPrepared> {
  prepare(): TPrepared; // may throw (validation) → outcome 'rejected'
  persist(prepared: TPrepared): void | Promise<void>; // may throw → outcome 'failed'
  activate(prepared: TPrepared): void; // non-throwing swap
}

export interface CoordinatorOptions {
  /**
   * Where the file journal lives. Required unless `journal` supplies an
   * already-open backend (a shared database) or the mode is `off`.
   */
  readonly journalDir?: string;
  /** A pre-opened audit journal from the composition root; replaces the file journal. */
  readonly journal?: AuditJournal;
  readonly mode: JournalMode;
  // UNSAFE break-glass: only meaningful with `mode: off`. When true, mutations
  // are permitted to execute UNAUDITED (no journal) instead of being rejected.
  // Default false → `off` is read-only. A loud stderr warning is emitted at
  // construction when this is engaged.
  readonly allowUnauditedMutations?: boolean;
  readonly now?: () => Date;
  readonly warn?: (message: string, error: unknown) => void;
  readonly nodeId?: string;
  readonly replicaId?: string;
  // Test/overrides forwarded to the journal (retention/rotation/ownership).
  readonly journalOptions?: Omit<JournalOptions, 'dir' | 'now' | 'validate'>;
}

// A security event: not a mutation, so no intent and no terminal, but journaled
// under the same modes (`local-required` refuses with AuditUnavailableError when
// the append cannot be made durable). None of them can carry an email, an IP
// or a raw claim: the shapes below have nowhere to put one.
export type SecurityEvent =
  | {
      readonly eventType: 'control.auth.succeeded';
      readonly source: ControlEventSource;
      readonly actor: CoordinatorActor;
      readonly method: ControlAuthSucceededMethod;
      // The configured sign-in provider's id, for `oidc`.
      readonly providerId?: string;
      readonly requestId?: string;
    }
  | {
      // Coalesced: see `recordSecurityEvent`.
      readonly eventType: 'control.auth.denied';
      readonly source: ControlEventSource;
      // The matched route TEMPLATE from the route table, never the request path.
      readonly routeTemplate: string;
      readonly reasonCode: AuthDeniedReasonCode;
      // Who was refused, once a credential resolved to a principal (a narrow
      // key probing wider routes). Absent for a refusal before that: the
      // caller is unknown, so the event names no actor.
      readonly actor?: CoordinatorActor;
    }
  | {
      readonly eventType: 'control.session.revoked';
      readonly source: ControlEventSource;
      // Who ended the session: its user, an admin, or `system` for a sweep.
      readonly actor: CoordinatorActor;
      readonly sessionId: string;
      readonly reasonCode: ControlSessionRevokedReason;
      readonly requestId?: string;
    }
  | {
      // A token staged a change for its person to approve; install-scoped.
      readonly eventType: 'control.approval.requested';
      readonly source: ControlEventSource;
      readonly actor: CoordinatorActor;
      readonly data: ControlApprovalRequestedData;
      readonly requestId?: string;
    }
  | {
      readonly eventType: 'control.approval.resolved';
      readonly source: ControlEventSource;
      // Who ended it: its approver, its person denying it, or its token cancelling it.
      readonly actor: CoordinatorActor;
      readonly data: ControlApprovalResolvedData;
      readonly requestId?: string;
    };

// What reconciliation can ask the access store. `committed` answers whether a
// commit carrying the nonce landed; it may throw when the store cannot answer.
export interface AccessCommitLog {
  // The store the nonces belong to. An intent recorded against another store
  // (the database was replaced) proves nothing either way.
  readonly storeId: string;
  committed(nonce: string): Promise<boolean>;
}

export interface ReconcileSources {
  // Absent when User Management is off. Its intents are then left open, so a
  // later boot with it on still answers them exactly by their nonce.
  readonly access?: AccessCommitLog;
  // A budget adjustment commits nothing to the access store: the change is
  // its ledger settlement, which the intent names as its correlation id. It
  // landed exactly when the spend store holds that settlement.
  readonly adjustments?: { settled(settlementId: string): Promise<boolean> };
}

export interface MutationCoordinator {
  readonly mode: JournalMode;
  readonly journal: AuditJournal | undefined;
  // Non-reversible fingerprint for a resource id that would otherwise be secret
  // (e.g. a virtual key's raw value) — so a stable id can ride `resource.id`
  // without leaking the secret. HMAC via the journal key when present, else a
  // plain sha256 (off mode emits no events anyway).
  fingerprint(value: string): string;
  runMutation<TPrepared>(descriptor: MutationDescriptor, run: MutationRun<TPrepared>): Promise<void>;
  recordSecurityEvent(event: SecurityEvent): Promise<void>;
  // Reconcile incomplete intents against the loaded durable store state (and,
  // for access-store changes, the access store's commit log); call ONCE at
  // startup before advertising mutation readiness. Returns the count reconciled.
  reconcile(durableState: StoreState | undefined, sources?: ReconcileSources): Promise<{ readonly reconciled: number }>;
  // The pinned `ControlStatus` DTO (GET /control/v1/status): mode, coarse local
  // health, mutation readiness, single-writer ownership, journal retention, queue
  // depths, and exporters. A pure READ — never appends (no recursion).
  controlStatus(): ControlStatus;
  close(): Promise<void>;
}

const SCHEMA_VERSION = 1 as const;

function requireJournalDir(dir: string | undefined): string {
  if (dir === undefined || dir === '') {
    throw new Error('the mutation coordinator needs a journalDir when no audit journal backend is supplied');
  }
  return dir;
}

// OSS default queue bounds (roadmap §Backpressure). The current writer appends
// synchronously (no in-memory queue), so depths are 0; the capacities are still
// surfaced so the dashboard tiles read true and a future queued writer slots in.
const AUDIT_QUEUE_CAPACITY = 1024;
const OPERATIONAL_QUEUE_CAPACITY = 1024;

export function createMutationCoordinator(options: CoordinatorOptions): MutationCoordinator {
  const now = options.now ?? (() => new Date());
  const warn =
    options.warn ??
    ((message: string, error: unknown): void => {
      // eslint-disable-next-line no-console
      console.warn(message, error);
    });

  // The break-glass override only bites in `off` mode; it's ignored otherwise
  // (a journal is open, so mutations are audited normally).
  const allowUnaudited = options.allowUnauditedMutations === true;
  if (options.mode === 'off' && allowUnaudited) {
    // Loud startup warning: this install will execute privileged mutations with
    // NO audit trail. Deliberately prominent so it can't pass unnoticed in logs.
    warn(
      '[tokedex] SECURITY WARNING: control-plane audit is OFF and allowUnauditedMutations is set — ' +
        'privileged mutations will execute UNAUDITED (break-glass override). This is unsafe; unset it to make the control API read-only.',
      'TOKEDEX_CONTROL_ALLOW_UNAUDITED_MUTATIONS'
    );
  }

  // `off` opens no journal at all (the roadmap's break-glass mode); the caller
  // must not advertise mutation capabilities. A composition root may hand in
  // an already-open backend; otherwise the file journal opens beside the store.
  const journal: AuditJournal | undefined =
    options.mode === 'off'
      ? undefined
      : (options.journal ?? asAuditJournal(openControlEventJournal({
          dir: requireJournalDir(options.journalDir),
          now,
          // Every append is re-checked at the JSONL boundary — belt-and-suspenders
          // over the typed builders, using the architect's canonical validator.
          validate: (record) => {
            const result = validateControlEvent(record);
            if (!result.ok) throw new Error(`invalid control event: ${result.errors.join('; ')}`);
            assertNoForbiddenDataKeys((record as { data: unknown }).data);
          },
          ...(options.journalOptions ?? {}),
        })));

  const node: ControlEventNode = {
    // Persisted, repair-stable install id (NOT journalId) — matches the owner
    // marker's ownerNodeId so audit + ownership correlate.
    nodeId: options.nodeId ?? journal?.nodeId ?? 'local',
    replicaId: options.replicaId ?? journal?.replicaId ?? randomUUID(),
    cellId: null,
    region: null,
  };

  function actorOf(actor: CoordinatorActor): ControlEventActor {
    const credential = actor.credentialId === undefined ? {} : { credentialId: actor.credentialId };
    if (actor.publicId !== undefined) return { kind: actor.kind, id: actor.publicId, authMethod: actor.authMethod, ...credential };
    const fingerprinted = actor.principal !== undefined && actor.principal !== '' && journal !== undefined ? journal.fingerprint(actor.principal) : null;
    return { kind: actor.kind, id: fingerprinted, authMethod: actor.authMethod, ...credential };
  }

  function buildEvent(
    eventType: 'control.change.requested' | 'control.change.completed',
    severity: 'info' | 'error',
    descriptor: MutationDescriptor,
    operationId: string,
    data: Record<string, unknown>
  ): Record<string, unknown> {
    const revisions: Record<string, string> = {};
    if (descriptor.beforeRevision !== undefined) revisions.before = descriptor.beforeRevision;
    if (descriptor.candidateRevision !== undefined) revisions.candidate = descriptor.candidateRevision;
    return {
      schemaVersion: SCHEMA_VERSION,
      eventType,
      eventVersion: 1,
      eventId: randomUUID(),
      occurredAt: now().toISOString(),
      category: 'audit',
      severity,
      source: descriptor.source,
      node,
      scope: { tenantId: null, workspaceId: descriptor.scope?.workspaceId ?? null },
      actor: actorOf(descriptor.actor),
      correlation: {
        operationId,
        ...(descriptor.requestId !== undefined ? { requestId: descriptor.requestId } : {}),
        ...(descriptor.correlationId !== undefined ? { correlationId: descriptor.correlationId } : {}),
      },
      ...(descriptor.resource !== undefined ? { resource: descriptor.resource } : {}),
      ...(Object.keys(revisions).length > 0 ? { revisions } : {}),
      data,
    };
  }

  async function emitIntent(descriptor: MutationDescriptor, operationId: string): Promise<void> {
    if (journal === undefined) return; // off mode
    const event = buildEvent('control.change.requested', 'info', descriptor, operationId, {
      action: descriptor.action,
      ...(descriptor.changedFields !== undefined ? { changedFields: [...descriptor.changedFields] } : {}),
      ...(descriptor.previousPlanDigest !== undefined ? { previousPlanDigest: descriptor.previousPlanDigest } : {}),
      ...(descriptor.staged !== undefined ? { staged: descriptor.staged } : {}),
    });
    try {
      await journal.append(event); // durable before we mutate
    } catch (error) {
      if (options.mode === 'local-required') {
        // Fail closed: no unaudited privileged change.
        throw new AuditUnavailableError(reasonCodeFor(error), error);
      }
      warn('[tokedex] control audit intent append failed (best-effort mode) — mutation proceeds unaudited', error);
    }
  }

  async function emitTerminal(descriptor: MutationDescriptor, operationId: string, outcome: ControlTerminalOutcome, reasonCode?: string): Promise<void> {
    if (journal === undefined) return;
    const event = buildEvent('control.change.completed', outcome === 'committed' ? 'info' : 'error', descriptor, operationId, {
      action: descriptor.action,
      outcome,
      ...(descriptor.changedFields !== undefined ? { changedFields: [...descriptor.changedFields] } : {}),
      ...(reasonCode !== undefined ? { reasonCode } : outcome === 'committed' && descriptor.reasonCode !== undefined ? { reasonCode: descriptor.reasonCode } : {}),
      ...(descriptor.staged !== undefined ? { staged: descriptor.staged } : {}),
    });
    try {
      await journal.append(event);
    } catch (error) {
      // The launcher waits for a clean, deliberate process exit. A missing terminal can still prevent the switch.
      if (descriptor.action === 'gateway.upgrade.request' && outcome === 'committed') throw new AuditUnavailableError(reasonCodeFor(error), error);
      // A terminal that can't be recorded after activation is RECOVERABLE — the
      // intent-without-terminal is reconciled on restart. Degrade, never un-commit.
      warn('[tokedex] control audit terminal append failed — will reconcile on restart', error);
    }
  }

  async function runMutation<TPrepared>(descriptor: MutationDescriptor, run: MutationRun<TPrepared>): Promise<void> {
    // POLICY GATE (off mode): with auditing disabled, the versioned API is
    // read-only UNLESS the operator engaged the explicit break-glass override.
    // Rejected BEFORE any prepare/persist, so nothing changes. This is the single
    // choke point for HTTP, CLI, and wizard mutations alike.
    if (options.mode === 'off' && !allowUnaudited) {
      throw new AuditDisabledError();
    }
    assertCoordinatorActor(descriptor.actor);
    const operationId = randomUUID();
    await emitIntent(descriptor, operationId); // throws AuditUnavailableError in local-required if not durable

    let prepared: TPrepared;
    try {
      prepared = run.prepare();
    } catch (error) {
      await emitTerminal(descriptor, operationId, 'rejected', 'validation_failed');
      throw error;
    }
    try {
      await run.persist(prepared);
    } catch (error) {
      await emitTerminal(descriptor, operationId, 'failed', persistFailureReasonCode(error));
      throw error;
    }
    run.activate(prepared);
    await emitTerminal(descriptor, operationId, 'committed');
  }

  // SECURITY EVENTS. A sign-in and a revoked session are journaled one event
  // each. Denials are COALESCED per (actor, routeTemplate, reasonCode) and
  // window. A denial before authentication has no actor and coalesces
  // globally, never per subject: an unauthenticated caller can vary an email
  // or an address on every request, and a per-subject key would turn a flood
  // into one journal event per request, evicting real history from the
  // bounded journal and (in `local-required`) making every sign-in fail
  // closed. A refused principal is named, in windows of its own: only a
  // credential that authenticated can be one, so those windows are bounded by
  // the credentials that exist, not by what a caller sends. The first
  // denial of a window is journaled at once with `count: 1`; the rest are
  // counted and journaled as one event when the window closes (its timer, the
  // next denial after it, or `close()`), with `count`, `firstAt` and `lastAt`.
  // So each (actor, template, reason) costs at most two events per window,
  // and a window's counts sum to its denials.
  interface DenialWindow {
    readonly source: ControlEventSource;
    readonly actor: ControlEventActor;
    readonly routeTemplate: string;
    readonly reasonCode: string;
    readonly openedAtMs: number;
    readonly timer: ReturnType<typeof setTimeout>;
    suppressed: number;
    firstAt?: string;
    lastAt?: string;
  }
  // What a closed window still has to journal.
  interface DenialCount {
    readonly source: ControlEventSource;
    readonly actor: ControlEventActor;
    readonly routeTemplate: string;
    readonly reasonCode: string;
    readonly count: number;
    readonly firstAt: string;
    readonly lastAt: string;
  }
  const denialWindows = new Map<string, DenialWindow>();

  function securityRecord(
    eventType: SecurityEvent['eventType'],
    severity: 'info' | 'warning',
    source: ControlEventSource,
    actor: ControlEventActor,
    occurredAt: string,
    data: Record<string, unknown>,
    extra: { readonly requestId?: string; readonly resource?: ControlEventResource } = {}
  ): Record<string, unknown> {
    return {
      schemaVersion: SCHEMA_VERSION,
      eventType,
      eventVersion: 1,
      eventId: randomUUID(),
      occurredAt,
      category: 'audit',
      severity,
      source,
      node,
      scope: { tenantId: null, workspaceId: null },
      actor,
      correlation: { operationId: randomUUID(), ...(extra.requestId !== undefined ? { requestId: extra.requestId } : {}) },
      ...(extra.resource !== undefined ? { resource: extra.resource } : {}),
      data,
    };
  }

  function deniedRecord(denied: DenialCount): Record<string, unknown> {
    const { source, actor, routeTemplate, reasonCode, count, firstAt, lastAt } = denied;
    return securityRecord('control.auth.denied', 'warning', source, actor, lastAt, { routeTemplate, reasonCode, count, firstAt, lastAt });
  }

  // `local-required` refuses as a mutation intent does, so a caller that must
  // not proceed unaudited (a sign-in) fails closed; `local-best-effort` warns.
  // True when the record was journaled.
  async function appendSecurityRecord(record: Record<string, unknown>): Promise<boolean> {
    if (journal === undefined) return false;
    try {
      await journal.append(record);
      return true;
    } catch (error) {
      if (options.mode === 'local-required') throw new AuditUnavailableError(reasonCodeFor(error), error);
      warn('[tokedex] control security event append failed (best-effort mode)', error);
      return false;
    }
  }

  function openDenialWindow(key: string, like: Pick<DenialCount, 'source' | 'actor' | 'routeTemplate' | 'reasonCode'>, atMs: number): DenialWindow {
    const timer = setTimeout(() => void flushDenialWindow(key, true), DENIAL_COALESCE_WINDOW_MS);
    // A pending window must never hold the process open.
    timer.unref?.();
    const window: DenialWindow = { source: like.source, actor: like.actor, routeTemplate: like.routeTemplate, reasonCode: like.reasonCode, openedAtMs: atMs, timer, suppressed: 0 };
    denialWindows.set(key, window);
    return window;
  }

  // Denials that were counted but not journaled join a window, so its summary
  // still accounts for them and a window's counts keep summing to its denials.
  function carryInto(window: DenialWindow, count: number, firstAt: string, lastAt: string): void {
    window.suppressed += count;
    window.firstAt = window.firstAt === undefined || firstAt < window.firstAt ? firstAt : window.firstAt;
    window.lastAt = window.lastAt === undefined || lastAt > window.lastAt ? lastAt : window.lastAt;
  }

  // A window's counted denials, or nothing when none were counted. Removes
  // the window synchronously, so a denial arriving while the summary is being
  // appended opens the next window instead of joining this one.
  function closeDenialWindow(key: string): DenialCount | undefined {
    const window = denialWindows.get(key);
    if (window === undefined) return undefined;
    denialWindows.delete(key);
    clearTimeout(window.timer);
    if (window.suppressed === 0 || window.firstAt === undefined || window.lastAt === undefined) return undefined;
    return { source: window.source, actor: window.actor, routeTemplate: window.routeTemplate, reasonCode: window.reasonCode, count: window.suppressed, firstAt: window.firstAt, lastAt: window.lastAt };
  }

  // Nobody awaits a timer, so its summary can only warn when the append fails;
  // the count then waits in a fresh window for the next attempt. At shutdown
  // there is no next attempt.
  async function flushDenialWindow(key: string, retry: boolean): Promise<void> {
    const closed = closeDenialWindow(key);
    if (closed === undefined || journal === undefined) return;
    try {
      await journal.append(deniedRecord(closed));
    } catch (error) {
      warn('[tokedex] coalesced control.auth.denied append failed', error);
      if (retry) carryInto(denialWindows.get(key) ?? openDenialWindow(key, closed, now().getTime()), closed.count, closed.firstAt, closed.lastAt);
    }
  }

  async function recordDenial(event: Extract<SecurityEvent, { readonly eventType: 'control.auth.denied' }>): Promise<void> {
    const at = now();
    const atMs = at.getTime();
    const iso = at.toISOString();
    const actor: ControlEventActor = event.actor === undefined ? { kind: 'system', id: null, authMethod: 'none' } : actorOf(event.actor);
    const key = `${JSON.stringify(actor)}\u0000${event.routeTemplate}\u0000${event.reasonCode}`;
    const open = denialWindows.get(key);
    if (open !== undefined && atMs - open.openedAtMs < DENIAL_COALESCE_WINDOW_MS) {
      carryInto(open, 1, iso, iso);
      return;
    }
    const summary = closeDenialWindow(key);
    const window = openDenialWindow(key, { source: event.source, actor, routeTemplate: event.routeTemplate, reasonCode: event.reasonCode }, atMs);
    let summaryJournaled = summary === undefined;
    let journaled = false;
    try {
      if (summary !== undefined) summaryJournaled = await appendSecurityRecord(deniedRecord(summary));
      journaled = await appendSecurityRecord(deniedRecord({ source: event.source, actor, routeTemplate: event.routeTemplate, reasonCode: event.reasonCode, count: 1, firstAt: iso, lastAt: iso }));
    } finally {
      // What did not land is counted into the window just opened: the closed
      // window's summary, and this leading denial.
      if (denialWindows.get(key) === window) {
        if (!summaryJournaled && summary !== undefined) carryInto(window, summary.count, summary.firstAt, summary.lastAt);
        if (!journaled) carryInto(window, 1, iso, iso);
      }
    }
  }

  async function recordSecurityEvent(event: SecurityEvent): Promise<void> {
    if (event.eventType === 'control.auth.denied') assertDenial(event);
    if (event.actor !== undefined) assertCoordinatorActor(event.actor);
    if (event.eventType === 'control.session.revoked' && !CONTROL_SESSION_ID_PATTERN.test(event.sessionId)) {
      throw new TypeError('control.session.revoked needs the ses_ id of the session it ended');
    }
    if ((event.eventType === 'control.approval.requested' || event.eventType === 'control.approval.resolved') && !CONTROL_STAGED_CHANGE_ID_PATTERN.test(event.data.stagedId)) {
      throw new TypeError(`${event.eventType} needs the stg_ id of its staged change`);
    }
    if (journal === undefined) return; // off mode journals nothing
    switch (event.eventType) {
      case 'control.auth.denied':
        await recordDenial(event);
        return;
      case 'control.auth.succeeded':
        await appendSecurityRecord(securityRecord(
          event.eventType, 'info', event.source, actorOf(event.actor), now().toISOString(),
          { method: event.method, ...(event.providerId !== undefined ? { providerId: event.providerId } : {}) },
          event.requestId !== undefined ? { requestId: event.requestId } : {},
        ));
        return;
      case 'control.session.revoked':
        await appendSecurityRecord(securityRecord(
          event.eventType, 'info', event.source, actorOf(event.actor), now().toISOString(),
          { reasonCode: event.reasonCode },
          { resource: { type: 'session', id: event.sessionId }, ...(event.requestId !== undefined ? { requestId: event.requestId } : {}) },
        ));
        return;
      case 'control.approval.requested':
      case 'control.approval.resolved':
        await appendSecurityRecord(securityRecord(
          event.eventType, 'info', event.source, actorOf(event.actor), now().toISOString(),
          { ...event.data },
          { resource: { type: 'staged_change', id: event.data.stagedId }, ...(event.requestId !== undefined ? { requestId: event.requestId } : {}) },
        ));
        return;
    }
  }

  // STARTUP RECONCILIATION. An intent with no terminal is an incomplete operation
  // (the process died between activate and the terminal append, or before persist).
  // Compare the loaded DURABLE config's revision to the intent's recorded
  // revisions and emit `control.change.reconciled` — never guessing from wall
  // clock. MUST run at open, BEFORE mutation readiness is advertised.
  async function reconcile(durableState: StoreState | undefined, sources: ReconcileSources = {}): Promise<{ readonly reconciled: number }> {
    if (journal === undefined || !owned()) return { reconciled: 0 };
    const entries = await journal.readAll();
    const resolved = new Set<string>(); // operationIds already terminal or reconciled
    const intents: Array<{ readonly opId: string; readonly record: Record<string, unknown>; readonly sequence: number }> = [];
    for (const entry of entries) {
      const record = entry.record as Record<string, unknown>;
      const opId = operationIdOf(record);
      if (opId === null) continue;
      const type = record['eventType'];
      if (type === 'control.change.requested') intents.push({ opId, record, sequence: entry.sequence });
      else if (type === 'control.change.completed' || type === 'control.change.reconciled') resolved.add(opId);
    }
    const durableStoreRevision = durableState === undefined ? undefined : storeRevisionIdentity(durableState);
    // Historical intents have bare revisionHash(config) values. They must not
    // be silently treated as generation identities: retain their former exact
    // recovery rule only for this recognized legacy record shape.
    const durableLegacyConfigRevision = durableState === undefined ? undefined : revisionHash(durableState.config);
    let reconciled = 0;
    for (const { opId, record } of intents.sort((a, b) => a.sequence - b.sequence)) {
      if (resolved.has(opId)) continue;
      const revisions = asRecord(record['revisions']);
      const before = typeof revisions?.['before'] === 'string' ? revisions['before'] : undefined;
      const candidate = typeof revisions?.['candidate'] === 'string' ? revisions['candidate'] : undefined;
      const legacyIntent = isLegacyConfigRevision(before) && isLegacyConfigRevision(candidate);
      const legacyStoreBefore = parseLegacyStoreRevision(before);
      const modernBefore = parseStoreRevision(before);
      const modernCandidate = parseStoreRevision(candidate);
      const action = asRecord(record['data'])?.['action'];
      // An access-store change names the commit nonce its candidate carries;
      // the store's commit log answers it exactly, and the config store says
      // nothing about it.
      const accessCandidate = parseAccessCandidateRevision(candidate);
      // With User Management off nothing can answer an access intent, and an
      // `unknown` now would close it for good: a later boot with it on answers it.
      if (accessCandidate !== undefined && sources.access === undefined) continue;
      const durableRevision = accessCandidate !== undefined ? undefined : legacyIntent ? durableLegacyConfigRevision : durableStoreRevision;
      const correlationId = asRecord(record['correlation'])?.['correlationId'];
      let accessResolution: Awaited<ReturnType<typeof reconcileAccessRevision>> | undefined;
      if (accessCandidate !== undefined) {
        try {
          accessResolution = action === 'budget.adjust' && typeof correlationId === 'string' && sources.adjustments !== undefined
            ? await reconcileAdjustment(correlationId, sources.adjustments)
            : await reconcileAccessRevision(before, accessCandidate, sources.access);
        } catch (error) {
          // A store that fails to answer just now (a dropped connection, a
          // timeout) is no answer either, and is left for the next boot to
          // ask again, as an off one is.
          warn(`[tokedex] control audit intent ${opId} (${String(action)}) was left open: its store could not say whether the change landed, so a later boot reconciles it`, error);
          continue;
        }
      }
      const resolution = accessResolution !== undefined
        ? accessResolution
        : legacyIntent
        ? durableLegacyConfigRevision === undefined ? 'unknown' : reconcileLegacyRevision(before, candidate, durableLegacyConfigRevision)
        : durableState !== undefined && modernBefore !== undefined && modernCandidate !== undefined
          ? reconcileStoreRevision(modernBefore, modernCandidate, durableState)
          // A first post-upgrade candidate has a v2 identity, while the
          // historical snapshot it replaces has only legacy generation zero.
          // This is still exact evidence: candidate equality proves commit;
          // the unchanged legacy snapshot proves no write; a same-generation
          // v2 sibling proves the candidate lost CAS.
          : durableState !== undefined && legacyStoreBefore !== undefined && modernCandidate !== undefined
            ? reconcileLegacyBeforeStoreRevision(legacyStoreBefore, modernCandidate, durableState)
          // A rebuild has no readable predecessor. Only its exact durable
          // publication proves commit; absence, siblings and later writes do
          // not prove what happened to the unreadable pair.
          : before === undefined && modernCandidate !== undefined && action === 'catalogue.release.apply'
            && asRecord(record['resource'])?.['type'] === 'config' && asRecord(record['resource'])?.['id'] === 'catalogue.rebuild'
            ? durableStoreRevision === candidate ? 'committed' : 'unknown'
            : modernCandidate !== undefined
              ? reconcileInitialStoreRevision(before, modernCandidate, action, durableState)
          // A generation-only v1 identity never proved which competing
          // candidate won. Preserve the orphan but do not invent an outcome.
          : 'unknown';
      const data = asRecord(record['data']);
      // Keep the orphaned attempt grouped with its request's other attempts.
      const requestId = asRecord(record['correlation'])?.['requestId'];
      // And in its workspace, so a scoped reader sees how its change ended.
      const workspaceId = asRecord(record['scope'])?.['workspaceId'];
      await journal.append({
        schemaVersion: SCHEMA_VERSION,
        eventType: 'control.change.reconciled',
        eventVersion: 1,
        eventId: randomUUID(),
        occurredAt: now().toISOString(),
        category: 'audit',
        severity: 'info',
        source: 'reconciler',
        node,
        scope: { tenantId: null, workspaceId: typeof workspaceId === 'string' ? workspaceId : null },
        actor: { kind: 'system', id: null, authMethod: 'none' },
        correlation: { operationId: opId, ...(typeof requestId === 'string' ? { requestId } : {}) },
        data: {
          action: data?.['action'],
          priorEventId: record['eventId'],
          resolution,
          ...(accessCandidate !== undefined ? {} : { observedDurableRevision: durableRevision }),
        },
      });
      resolved.add(opId);
      reconciled += 1;
    }
    return { reconciled };
  }

  function owned(): boolean {
    return journal !== undefined && journal.ownership().owned;
  }

  // Build the pinned ControlStatus DTO. Pure read — journal.health()/ownership()
  // never append, so serving /control/v1/status can't recurse into new events.
  function controlStatus(): ControlStatus {
    const mode = options.mode;
    // `off`: no journal opened; unsafe operator override; all journal/writer
    // fields null and queue capacities 0 (matches the OBS0 `off` golden).
    if (mode === 'off' || journal === undefined) {
      return {
        object: 'control_status',
        apiVersion: SCHEMA_VERSION,
        mode,
        local: 'off',
        // Mutations are accepted only under the break-glass override; without it
        // `off` is read-only. `unsafeOverride` stays true (audit is disabled).
        mutationReady: allowUnaudited,
        unsafeOverride: true,
        writer: { owned: false, conflict: false, ownerNodeId: null, ownerReplicaId: null, ownerLanguage: null, lastHeartbeatAt: null },
        journal: { journalId: null, generation: null, retainedFromSequence: null, retainedToSequence: null, segments: 0, bytes: 0, oldestEventAgeSeconds: null },
        queues: { auditQueueDepth: 0, auditQueueCapacity: 0, operationalQueueDepth: 0, operationalQueueCapacity: 0, droppedOperational: 0 },
        exporters: [],
      };
    }

    const health = journal.health();
    const ownership = journal.ownership();
    // Writer surface: our own marker when we hold the lock, else the live
    // conflicting owner's marker (possibly a different language), else null.
    const marker = ownership.owned ? ownership.self : ownership.conflict;
    const writer: ControlWriterStatus = {
      owned: ownership.owned,
      conflict: ownership.conflict !== null,
      ownerNodeId: marker?.ownerNodeId ?? null,
      ownerReplicaId: marker?.ownerReplicaId ?? null,
      ownerLanguage: normalizeLanguage(marker?.ownerLanguage),
      lastHeartbeatAt: marker?.heartbeatAt ?? null,
    };
    // Coarse local health: degraded on interior corruption; else on. A writer
    // CONFLICT keeps `local: on` (the journal itself is fine) but blocks mutations.
    const local: ControlStatus['local'] = health.degraded ? 'degraded' : 'on';
    const mutationReady = ownership.owned && !health.degraded;
    const oldestAge =
      health.oldestRecordedAt !== null ? Math.max(0, Math.round((now().getTime() - Date.parse(health.oldestRecordedAt)) / 1000)) : null;
    return {
      object: 'control_status',
      apiVersion: SCHEMA_VERSION,
      mode,
      local,
      mutationReady,
      unsafeOverride: false,
      writer,
      journal: {
        journalId: journal.journalId,
        generation: health.generation,
        retainedFromSequence: health.earliestSequence,
        retainedToSequence: health.lastSequence > 0 ? health.lastSequence : null,
        segments: health.segments,
        bytes: health.totalBytes,
        oldestEventAgeSeconds: oldestAge,
      },
      queues: {
        auditQueueDepth: 0,
        auditQueueCapacity: AUDIT_QUEUE_CAPACITY,
        operationalQueueDepth: 0,
        operationalQueueCapacity: OPERATIONAL_QUEUE_CAPACITY,
        droppedOperational: 0,
      },
      exporters: [],
    };
  }

  // Non-reversible fingerprint of an actor principal / would-be-secret resource id.
  // The journal HMACs under the install-local `fingerprint.key`; with no journal
  // open we HMAC under the SAME install key rather than falling back to a bare
  // sha256 — an unsalted digest of a live key is offline-verifiable, and
  // "off mode emits no events anyway" is not a property this function can rely on
  // (callers like the offline audit reader fingerprint outside the append path).
  function fingerprint(value: string): string {
    if (value === '') return '';
    return journal !== undefined ? journal.fingerprint(value) : fingerprintWithInstallKey(value);
  }

  // A journal handed in by the composition root outlives this coordinator
  // (the first-run wizard's short-lived coordinator and the server share one
  // Postgres journal); only a journal opened here is closed here.
  async function close(): Promise<void> {
    // Counted denials are journaled before the journal goes, never dropped.
    for (const key of [...denialWindows.keys()]) await flushDenialWindow(key, false);
    if (options.journal === undefined) await journal?.close();
  }

  return { mode: options.mode, journal, fingerprint, runMutation, recordSecurityEvent, reconcile, controlStatus, close };
}

function isLegacyConfigRevision(value: string | undefined): value is string {
  return value !== undefined && /^[0-9a-f]{64}$/u.test(value);
}

interface StoreRevision {
  readonly generation: number;
  readonly publicationId: string;
}

interface LegacyStoreRevision {
  readonly generation: number;
}

function parseStoreRevision(value: string | undefined): StoreRevision | undefined {
  if (value === undefined) return undefined;
  const match = /^store-state\.v2:(\d+):(.+)$/u.exec(value);
  if (match === null) return undefined;
  const generation = Number(match[1]);
  const publicationId = match[2];
  if (!Number.isSafeInteger(generation) || generation < 0 || !isStorePublicationId(publicationId)) return undefined;
  return { generation, publicationId };
}

function parseLegacyStoreRevision(value: string | undefined): LegacyStoreRevision | undefined {
  if (value === undefined) return undefined;
  const match = /^store-state\.legacy:(\d+)$/u.exec(value);
  if (match === null) return undefined;
  const generation = Number(match[1]);
  return Number.isSafeInteger(generation) && generation >= 0 ? { generation } : undefined;
}

function reconcileLegacyRevision(
  before: string | undefined,
  candidate: string | undefined,
  durable: string,
): 'committed' | 'not_committed' | 'unknown' {
  if (before === undefined || candidate === undefined || before === candidate) return 'unknown';
  return durable === candidate ? 'committed' : durable === before ? 'not_committed' : 'unknown';
}

function reconcileStoreRevision(
  before: StoreRevision,
  candidate: StoreRevision,
  durable: StoreState,
): 'committed' | 'not_committed' | 'unknown' {
  if (
    candidate.generation !== before.generation + 1
    || candidate.publicationId === before.publicationId
  ) return 'unknown';
  const durableIdentity = parseStoreRevision(storeRevisionIdentity(durable));
  if (durableIdentity === undefined) return 'unknown';
  if (
    durableIdentity.generation === candidate.generation
    && durableIdentity.publicationId === candidate.publicationId
  ) return 'committed';
  if (
    durableIdentity.generation === before.generation
    && durableIdentity.publicationId === before.publicationId
  ) return 'not_committed';
  // A sibling candidate at the exact attempted generation means this candidate
  // lost the backend CAS. A later generation has no retained history proving
  // which candidate published first, so it remains honestly unknown.
  if (durableIdentity.generation === candidate.generation) return 'not_committed';
  return 'unknown';
}

function reconcileInitialStoreRevision(
  before: string | undefined,
  candidate: StoreRevision,
  action: unknown,
  durable: StoreState | undefined,
): 'committed' | 'not_committed' | 'unknown' {
  // A missing `before` is meaningful only for the fixed initialization action
  // and only for its canonical initial generation. A missing field on any
  // other journal record stays unprovable rather than becoming a privilege.
  if (before !== undefined || action !== 'config.initialize' || candidate.generation !== INITIAL_STORE_GENERATION) return 'unknown';
  if (durable === undefined) return 'not_committed';
  const durableModern = parseStoreRevision(storeRevisionIdentity(durable));
  if (
    durableModern?.generation === candidate.generation
    && durableModern.publicationId === candidate.publicationId
  ) return 'committed';
  if (durableModern?.generation === candidate.generation) return 'not_committed';
  return 'unknown';
}

function reconcileLegacyBeforeStoreRevision(
  before: LegacyStoreRevision,
  candidate: StoreRevision,
  durable: StoreState,
): 'committed' | 'not_committed' | 'unknown' {
  // An upgrade candidate must be the direct successor of the legacy snapshot;
  // anything else is an unrecognized hand-authored identity.
  if (candidate.generation !== before.generation + 1) return 'unknown';
  const durableModern = parseStoreRevision(storeRevisionIdentity(durable));
  if (
    durableModern?.generation === candidate.generation
    && durableModern.publicationId === candidate.publicationId
  ) return 'committed';
  const durableLegacy = parseLegacyStoreRevision(storeRevisionIdentity(durable));
  if (durableLegacy?.generation === before.generation) return 'not_committed';
  // As with two v2 candidates, the same successor generation with a distinct
  // durable publication is direct evidence that this candidate lost the CAS.
  if (durableModern?.generation === candidate.generation) return 'not_committed';
  return 'unknown';
}

// ACCESS-STORE REVISIONS. An access-store change is journaled with
// `accessBeforeRevision(storeId, revision)` before it and
// `accessCandidateRevision(storeId, nonce)` as its candidate, where the nonce is
// the one the change commits under. The store id has no colon (a UUID), so the
// nonce is everything after the second one.
const ACCESS_REVISION = /^access\.v1:([^:]+):(.+)$/u;

interface AccessCandidateRevision {
  readonly storeId: string;
  readonly nonce: string;
}

export function accessBeforeRevision(storeId: string, revision: number): string {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new RangeError('an access-store revision is a non-negative integer');
  return `access.v1:${accessStoreIdPart(storeId)}:${revision}`;
}

export function accessCandidateRevision(storeId: string, nonce: string): string {
  if (nonce === '') throw new RangeError('an access-store candidate names its commit nonce');
  return `access.v1:${accessStoreIdPart(storeId)}:${nonce}`;
}

function accessStoreIdPart(storeId: string): string {
  if (storeId === '' || storeId.includes(':')) throw new RangeError('an access store id is non-empty and has no colon');
  return storeId;
}

function parseAccessCandidateRevision(value: string | undefined): AccessCandidateRevision | undefined {
  const match = value === undefined ? null : ACCESS_REVISION.exec(value);
  return match === null ? undefined : { storeId: match[1]!, nonce: match[2]! };
}

// Each rejects when its store cannot be read, which is not an answer: the
// caller leaves the intent open.
async function reconcileAdjustment(settlementId: string, adjustments: NonNullable<ReconcileSources['adjustments']>): Promise<'committed' | 'not_committed'> {
  return (await adjustments.settled(settlementId)) ? 'committed' : 'not_committed';
}

async function reconcileAccessRevision(
  before: string | undefined,
  candidate: AccessCandidateRevision,
  access: AccessCommitLog | undefined,
): Promise<'committed' | 'not_committed' | 'unknown'> {
  // Both halves must name one store; anything else is not a record this
  // coordinator wrote, and a store other than the one the change went to
  // cannot say whether it landed, now or later.
  const beforeMatch = before === undefined ? null : ACCESS_REVISION.exec(before);
  if (beforeMatch === null || beforeMatch[1] !== candidate.storeId || !/^\d+$/u.test(beforeMatch[2]!)) return 'unknown';
  if (access === undefined || access.storeId !== candidate.storeId) return 'unknown';
  return (await access.committed(candidate.nonce)) ? 'committed' : 'not_committed';
}

// A public id is recorded verbatim, so its shape is asserted before anything is
// journaled: a management key by its key id, a user by its `usr_` id, an
// identity provider by its provider id. No other kind takes one. The rest of the actor is held to the journal validator's own
// rule, whatever journal is open: the database journal does not validate its
// appends, so this is the only check an actor meets there.
function assertCoordinatorActor(actor: CoordinatorActor): void {
  const publicIdPattern = actor.kind === 'management_key'
    ? CONTROL_KEY_ID_PATTERN
    : actor.kind === 'user' ? CONTROL_USER_ID_PATTERN : actor.kind === 'identity_provider' ? CONTROL_PROVIDER_ID_PATTERN : undefined;
  if (publicIdPattern === undefined) {
    if (actor.publicId !== undefined) throw new TypeError(`a ${actor.kind} actor takes no publicId`);
  } else if (actor.publicId === undefined || !publicIdPattern.test(actor.publicId) || actor.principal !== undefined) {
    throw new TypeError(`a ${actor.kind} actor is recorded by its public id, and takes no principal`);
  }
  // The shape `actorOf` records; a fingerprint stands in as null, which every
  // kind that takes one also accepts.
  const recorded = { kind: actor.kind, id: actor.publicId ?? null, authMethod: actor.authMethod, ...(actor.credentialId === undefined ? {} : { credentialId: actor.credentialId }) };
  const problems = controlActorProblems(recorded);
  if (problems.length > 0) throw new TypeError(problems.join('; '));
}

// A denial names the route template the gate matched and one of the gate's
// reasons. Anything else, a raw request path above all, is refused: no caller
// input reaches the journal, and the coalescing windows stay bounded by the
// route table.
function assertDenial(event: Extract<SecurityEvent, { readonly eventType: 'control.auth.denied' }>): void {
  if (!ROUTE_TEMPLATES.has(event.routeTemplate)) throw new TypeError('control.auth.denied names a route template from the route table, never a request path');
  if (!(AUTH_DENIED_REASON_CODES as readonly string[]).includes(event.reasonCode)) throw new TypeError('control.auth.denied takes one of the gate\'s reason codes');
}

// The owner marker's language is a free string on disk (a Rust/Python owner
// writes its own); narrow it to the DTO's closed union, mapping anything
// unrecognized to null rather than leaking an unbounded token to the UI.
function normalizeLanguage(value: string | undefined): ControlWriterStatus['ownerLanguage'] {
  return value === 'typescript' || value === 'rust' || value === 'python' ? value : null;
}

function operationIdOf(record: Record<string, unknown>): string | null {
  const correlation = asRecord(record['correlation']);
  const opId = correlation?.['operationId'];
  return typeof opId === 'string' ? opId : null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

// Build the standalone control coordinator from env. Journal lives beside the
// config store (`<configDir>/events`) by default; mode defaults to the fail-closed
// `local-required`. `TOKEDEX_CONTROL_JOURNAL_MODE` / `_DIR` override. The unsafe
// `TOKEDEX_CONTROL_ALLOW_UNAUDITED_MUTATIONS` break-glass is honored ONLY with
// `mode: off` (it lets otherwise-read-only `off` execute unaudited mutations).
export interface CoordinatorBackend {
  /** A pre-opened shared journal (a database); replaces the file journal. */
  readonly journal?: AuditJournal;
  /** Where the file journal lives when no shared journal is supplied. */
  readonly journalDir?: string;
}

export function createControlCoordinatorFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  configStorePath: string,
  backend: CoordinatorBackend = {}
): MutationCoordinator {
  const mode = parseJournalMode(env['TOKEDEX_CONTROL_JOURNAL_MODE']) ?? 'local-required';
  const overrideDir = env['TOKEDEX_CONTROL_JOURNAL_DIR'];
  const journalDir = overrideDir !== undefined && overrideDir !== '' ? overrideDir : (backend.journalDir ?? join(dirname(configStorePath), 'events'));
  return createMutationCoordinator({
    journalDir,
    ...(backend.journal === undefined ? {} : { journal: backend.journal }),
    mode,
    allowUnauditedMutations: parseBool(env['TOKEDEX_CONTROL_ALLOW_UNAUDITED_MUTATIONS']),
  });
}

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
function parseBool(value: string | undefined): boolean {
  return value !== undefined && TRUTHY.has(value.trim().toLowerCase());
}

function parseJournalMode(value: string | undefined): JournalMode | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized === 'local-required' || normalized === 'local-best-effort' || normalized === 'off' ? normalized : undefined;
}

// Secret-free revision hash of a config: sha256 over the canonical config with
// every secret VALUE replaced by a non-secret identity.
//
// The contract this satisfies ("Config revisions"): "canonical, secret-free state hashes. A hash must never
// include secret values; credential bindings contribute stable binding/version
// IDs instead." And, from the ordering rules: "Managed consumers order by causal
// IDs and revisions" — so the hash must ALSO be identical on two installs
// running the same config.
//
// Those two requirements rule out hashing a token, keyed or not, so virtual
// keys contribute their NON-SECRET identity and policy only: a rotation mints
// a new keyId, so the revision still moves.
//
// Provider `apiKey` fields are ENV-VAR REFERENCE names (binding IDs), never
// secrets — the actual secret material lives in the store's `sealedKeys` map, which is
// not part of the config and never hashed here.
export function revisionHash(config: GatewayConfig): string {
  return createHash('sha256').update(canonicalJson(revisionInput(config))).digest('hex');
}

// The exact structure that gets hashed. Separated out so tests can assert on it
// directly: "no secret reaches the digest" is a property of THIS value.
export function revisionInput(config: GatewayConfig): Record<string, unknown> {
  const { virtualKeys, ...rest } = config;
  return {
    ...rest,
    // `masterKeyVerifier` is one-way and install-local, but it is still
    // credential-derived material and the revision hash travels in audit
    // events — so it is elided from the digest exactly as the plaintext was.
    server: { ...config.server, masterKeyVerifier: undefined },
    ...(virtualKeys === undefined ? {} : { virtualKeys: virtualKeys.map(virtualKeyIdentity) }),
  };
}

// A virtual key's contribution: its stable identity and its policy — never the
// token. `keyId` is the public id when the token carries one, else the entry's
// ordinal, which keeps add/remove/reorder visible in the hash.
function virtualKeyIdentity(entry: VirtualKey, index: number): Record<string, unknown> {
  return {
    // Every entry carries its public id outright now — no
    // extraction from a token, and no secret anywhere near the digest. The
    // ordinal fallback survives only as a total-function guard; the schema makes
    // an id-less entry unrepresentable.
    keyId: entry.keyId ?? `#${index}`,
    ...(entry.allowedModels === undefined ? {} : { allowedModels: [...entry.allowedModels] }),
  };
}

// Deterministic JSON with object keys sorted, so the hash is stable regardless of
// property insertion order. Not `canonical-json.ts`: `sortDeep` rebuilds each
// object, so integer-like keys come first and an own `__proto__` is lost, and
// revision hashes already recorded depend on that.
function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortDeep(v);
    }
    return out;
  }
  return value;
}

function reasonCodeFor(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  if (name === 'JournalWriteConflictError') return 'writer_conflict';
  if (name === 'JournalDegradedError') return 'journal_degraded';
  return 'journal_unavailable';
}

function isWriteConflict(error: unknown): boolean {
  // StoreGenerationConflictError and CredentialVersionRegressionError extend
  // GatewayError. This deliberately accepts any gateway conflict from the shared
  // CAS boundary while leaving ordinary persistence and validation failures on
  // their existing audit reason codes. An access-store commit loses its race
  // the same way, to another commit that landed since the revision it was
  // planned on (the access service plans it again) or took a unique key
  // first; each lost attempt is journaled as the conflict it was, not as a
  // storage fault.
  return (error instanceof GatewayError && error.kind === 'Conflict')
    || error instanceof AccessRecordConflictError
    || error instanceof AccessUniqueConflictError;
}

function persistFailureReasonCode(error: unknown): 'lock_timeout' | 'write_conflict' | 'persist_failed' {
  // A lock timeout is neither a stale CAS nor an ordinary disk I/O fault. The
  // typed helper reaches this seam before the gateway's HTTP layer removes its local-path
  // diagnostics, preserving one bounded, machine-readable audit outcome.
  if (error instanceof ExclusiveFileLockTimeoutError) return 'lock_timeout';
  if (isWriteConflict(error)) return 'write_conflict';
  return 'persist_failed';
}
