// OBS0 — control-plane event contract (envelope + strict data variants).
//
// This is a SEPARATE plane from the observability read DTOs: control events are
// the audit/operational journal of privileged control-plane actions
// (`/control/v1/events`), never inference traces. The two must never blur — no
// control event is encoded as a trace, and no `data` variant can carry
// prompt/response/tool text (see the strict allowlists below).
//
// Home rationale (same as observability-dto.ts): these types are PRODUCED by the
// gateway server (the mutation coordinator / event journal) and CONSUMED by the
// browser dashboard's Events tab and by `tokedexctl` over HTTP.
// `@tokedex/gateway-dashboard` is already a `workspace:*` dependency of the
// gateway and hosts the verbatim-served client, so it is the least-coupled
// shared home — no new dependency edge. Type-only, so it is erased by tsc and
// safe to `import type` from the served client.
//
// CONFORMANCE / OWNERSHIP RULING: the source roadmap frames Rust as the first
// producer. Per product-owner ruling this is inverted: **TypeScript is the
// conformance canon and implements first; Rust and Python consume this contract
// and its vectors.** The envelope itself is language-neutral either way.
//
// EVOLUTION: `schemaVersion` versions the envelope/journal semantics;
// `eventVersion` versions one `eventType`'s `data` payload. Within a version,
// only additive OPTIONAL fields; tolerant consumers ignore unknown fields, and a
// single unknown event type/version must not make the whole journal unreadable.
//
// USER MANAGEMENT. Its vocabulary sits between `// user-management` and
// `// end user-management` in the closed unions below, as it does in
// control-events-validate.ts; the vocabulary test holds the two files to the
// same values.

export type ControlSchemaVersion = 1;

// --- enums ------------------------------------------------------------------

export type ControlEventCategory = 'audit' | 'operational';

export type ControlEventSeverity = 'info' | 'warning' | 'error' | 'critical';

// Where the event originated. Bounded — never a free string.
export type ControlEventSource = 'control_http' | 'control_cli' | 'wizard' | 'reconciler' | 'runtime' | 'journal' | 'exporter';

// The EXACT audit-action enum for the current TS standalone control API. Each maps
// 1:1 to a shipped `/control/*` route (+ retained CLI verb). Reserved names for
// not-yet-typed operations (`config.replace`,
// `routing_profile.apply`, `deployment.activate`, `deployment.deactivate`,
// `deployment.delete`) are documented in the OBS0 doc but deliberately NOT part
// of this union until the operation exists.
//
// `observability.enable` / `observability.disable` mirror `provider.enable` /
// `provider.disable`: they audit the one-click server-settings toggle
// (`PUT /control/observability`) that persists `server.observability.enabled`.
//
// `master_key.rotate` is the CLI-only `master-key rotate` verb — it
// left the reserved list when the operation shipped. It has NO HTTP route by
// design: rotating requires possession of the store, which is the property that
// makes a lost master key recoverable locally and not remotely.
export type ControlAuditAction =
  | 'provider.create'
  | 'provider.update'
  | 'provider.enable'
  | 'provider.disable'
  | 'provider.delete'
  | 'compiled_group.create'
  | 'compiled_group.enable'
  | 'compiled_group.disable'
  | 'compiled_group.update'
  | 'compiled_group.delete'
  | 'gateway.upgrade.request'
  | 'catalogue.release.apply'
  | 'catalogue.release.rollback'
  | 'credential.set'
  | 'credential.rotate'
  | 'credential.delete'
  | 'virtual_key.create'
  | 'virtual_key.delete'
  | 'observability.enable'
  | 'observability.disable'
  | 'config.initialize'
  | 'master_key.rotate'
  // user-management
  | 'inference_key.create'
  | 'inference_key.update'
  | 'inference_key.disable'
  | 'inference_key.enable'
  | 'inference_key.rotate'
  | 'inference_key.secret_retire'
  | 'inference_key.revoke'
  | 'inference_key.purge'
  | 'inference_key.pickup'
  | 'management_key.create'
  | 'management_key.update'
  | 'management_key.disable'
  | 'management_key.enable'
  | 'management_key.rotate'
  | 'management_key.secret_retire'
  | 'management_key.revoke'
  | 'management_key.purge'
  | 'user.create'
  | 'user.update'
  | 'user.disable'
  | 'user.enable'
  | 'user.deprovision'
  | 'user.roles_set'
  | 'user.password_set'
  | 'user.password_reset_link'
  | 'user.identity_link'
  | 'user.identity_unlink'
  | 'user.sign_out_all'
  | 'scim_user.create'
  | 'scim_user.update'
  | 'scim_user.delete'
  | 'scim_group.create'
  | 'scim_group.update'
  | 'scim_group.delete'
  | 'invite.create'
  | 'invite.revoke'
  | 'invite.accept'
  | 'session.revoke'
  | 'identity_settings.update'
  | 'identity_settings.sign_out_everyone'
  | 'budget.create'
  | 'budget.update'
  | 'budget.delete'
  | 'budget.adjust'
  | 'price_override.set'
  | 'price_override.delete'
  | 'price_override.reprice'
  | 'alert_channel.create'
  | 'alert_channel.update'
  | 'alert_channel.delete'
  | 'alert_channel.test'
  | 'alert_slack_app.set'
  | 'alert_slack_app.delete'
  | 'workspace.create'
  | 'workspace.update'
  | 'workspace.guardrail_update'
  | 'workspace.pause'
  | 'workspace.resume'
  | 'workspace.archive'
  | 'workspace.restore'
  | 'workspace.idp_bindings_update'
  | 'workspace_rules.update'
  | 'policy.org_update'
  | 'policy.apply'
  // end user-management
  ;

// Terminal outcome of a mutation. `partial` = active and durable revisions
// differ or the final state can't be proven (the apply/persist hazard).
export type ControlTerminalOutcome = 'committed' | 'rejected' | 'failed' | 'partial' | 'cancelled';

// Resolution of an incomplete intent, decided by the startup reconciler.
export type ControlReconcileResolution = 'committed' | 'not_committed' | 'unknown';

// Enumerated changed fields — NEVER a value-bearing diff. `observabilityEnabled`
// is the server-settings toggle flipped by the observability enable/disable route.
//
// `masterKeyVerifier` names the field a `master_key.rotate` replaced —
// the NAME only, never the old or new verifier. It carries more weight than the
// others: the revision hash elides `masterKeyVerifier` by construction, so a
// rotate's before and candidate revisions coincide and this field is the only
// thing in the event that says a change happened at all.
export type ControlChangedField =
  | 'enabled'
  | 'modelId'
  | 'originId'
  | 'credentialBindingId'
  | 'allowedModelIds'
  | 'compiledAuthoring'
  | 'adminConfiguration'
  | 'virtualKeys'
  | 'observabilityEnabled'
  | 'masterKeyVerifier'
  // user-management
  | 'name'
  | 'description'
  | 'status'
  | 'expiresAt'
  | 'secretGeneration'
  | 'owner'
  | 'heldBy'
  | 'grants'
  | 'limits'
  | 'tags'
  | 'displayName'
  | 'roleAssignments'
  | 'password'
  | 'identities'
  | 'breakGlass'
  | 'authEpoch'
  | 'sessionEpoch'
  | 'identitySettings'
  | 'inviteTarget'
  | 'budgetLimit'
  | 'unknownPrice'
  | 'alertThresholds'
  | 'price'
  | 'alertChannelName'
  | 'alertChannelEnabled'
  | 'alertFilter'
  | 'alertRecipients'
  | 'alertDestination'
  | 'alertSlackApp'
  | 'alertSlackAppSecret'
  | 'workspaceName'
  | 'workspaceSlug'
  | 'workspaceStatus'
  | 'guardrail'
  | 'workspaceRules'
  | 'idpBindings'
  | 'orgPolicy'
  | 'provisioning'
  // end user-management
  ;

// `server_settings` is the additive resource type for server-wide toggles that
// are neither a deployment, a credential, nor the whole config document — the
// observability enable/disable mutation rides it with the stable id
// `server.observability`. Future server-scoped toggles reuse the same type.
export type ControlResourceType =
  | 'provider_deployment'
  | 'credential_binding'
  | 'virtual_key'
  | 'config'
  | 'server_settings'
  | 'public_exposure_group'
  | 'model_group_strategy'
  | 'master_key'
  // user-management
  | 'inference_key'
  | 'management_key'
  | 'user'
  | 'scim_user'
  | 'scim_group'
  | 'invite'
  | 'session'
  | 'identity_settings'
  | 'role_assignment'
  | 'budget'
  | 'price_override'
  | 'alert_channel'
  | 'alert_slack_app'
  | 'workspace'
  | 'workspace_rules'
  | 'policy'
  | 'staged_change'
  // end user-management
  ;

// Every event type from the roadmap's audit + operational tables. User
// Management adds the security events: a sign-in and a session ending join the
// existing (coalesced) denial.
export type ControlAuditEventType =
  | 'control.auth.denied'
  | 'control.read.sensitive'
  | 'control.change.requested'
  | 'control.change.completed'
  | 'control.change.reconciled'
  | 'control.approval.requested'
  | 'control.approval.resolved'
  // user-management
  | 'control.auth.succeeded'
  | 'control.session.revoked'
  // end user-management
  ;

export type ControlOperationalEventType =
  | 'control.runtime.started'
  | 'control.runtime.ready'
  | 'control.runtime.stopping'
  | 'control.runtime.stopped'
  | 'control.config.loaded'
  | 'control.config.rejected'
  | 'control.prepare.started'
  | 'control.prepare.succeeded'
  | 'control.prepare.rejected'
  | 'control.prepare.failed'
  | 'control.persist.started'
  | 'control.persist.succeeded'
  | 'control.persist.failed'
  | 'control.activate.succeeded'
  | 'control.activate.failed'
  | 'control.journal.opened'
  | 'control.journal.closed'
  | 'control.journal.recovered'
  | 'control.journal.rotated'
  | 'control.journal.retention_pruned'
  | 'control.journal.degraded'
  | 'control.journal.recovered_health'
  | 'control.exporter.started'
  | 'control.exporter.stopped'
  | 'control.exporter.delivery_succeeded'
  | 'control.exporter.delivery_failed'
  | 'control.exporter.backpressure'
  | 'control.exporter.recovered'
  | 'control.projection.received'
  | 'control.projection.verified'
  | 'control.projection.applied'
  | 'control.projection.rejected'
  | 'control.cell.ready'
  | 'control.cell.unready';

export type ControlEventType = ControlAuditEventType | ControlOperationalEventType;

// --- envelope sub-objects (all strict allowlists) ---------------------------

// Node identity. `cellId`/`region` are null in OSS local mode (managed cells set
// them). No hostnames/IPs — stable installation IDs only.
export interface ControlEventNode {
  readonly nodeId: string;
  readonly replicaId: string;
  readonly cellId: string | null;
  readonly region: string | null;
}

// Tenant/workspace scope — authorized stable IDs, never display names. Both null
// in single-tenant OSS mode.
export interface ControlEventScope {
  readonly tenantId: string | null;
  readonly workspaceId: string | null;
}

export type ControlActorKind =
  | 'master_key'
  | 'operator'
  | 'system'
  // user-management
  | 'management_key'
  | 'user'
  | 'identity_provider'
  // end user-management
  ;

export type ControlAuthMethod =
  | 'bearer'
  | 'none'
  // user-management
  | 'session'
  // end user-management
  ;

// The actor, never a token, token hash, header, or IP. For `master_key` and
// `operator`, `id` is an HMAC PRINCIPAL fingerprint (installation-local salt)
// or null. A `management_key` or `user` actor is recorded by its public id
// instead (a bare key id, or `usr_<ULID>`): the id is already public, and
// recording it verbatim keeps the journal joinable to names. An
// `identity_provider` actor (a SCIM push) is recorded by its provider id.
export interface ControlEventActor {
  readonly kind: ControlActorKind;
  readonly id: string | null;
  readonly authMethod: ControlAuthMethod;
  // user-management
  // The session (`ses_<ULID>`) or personal token (its bare key id) the actor
  // came through; absent for everything else.
  readonly credentialId?: string;
  // end user-management
}

// IDs that join the stages of one operation. `operationId` spans
// request→prepare→persist→activate→terminal; the rest are optional links.
export interface ControlEventCorrelation {
  readonly operationId: string;
  readonly requestId?: string;
  readonly correlationId?: string;
  readonly causationEventId?: string;
}

// The affected resource, by stable ID only. Absent on a requested event when
// invalid input never yielded a stable ID.
export interface ControlEventResource {
  readonly type: ControlResourceType;
  readonly id: string;
}

// Canonical, SECRET-FREE config state hashes (sha256 of the canonical config
// with secret values excluded — credential bindings contribute stable
// binding/version IDs, never key material). All optional; which are present
// depends on how far the operation progressed.
export interface ControlEventRevisions {
  readonly before?: string;
  readonly candidate?: string;
  readonly active?: string;
  readonly durable?: string;
}

// --- data variants (strict allowlists — the privacy guarantee) --------------
//
// Every variant is a closed shape: producers pick an event type and fill its
// typed fields. There is NO way to attach a request body, argv, headers,
// prompt/response, config diff, exception, or attributes bag.

export interface ControlChangeRequestedData {
  readonly action: ControlAuditAction;
  readonly changedFields?: ReadonlyArray<ControlChangedField>;
  // HMAC of an idempotency key if the client supplied one — never the key.
  readonly idempotencyKeyHash?: string;
  // The installed router plan a membership-changing save replaces; its
  // candidate plan is `correlation.correlationId`.
  readonly previousPlanDigest?: string;
  readonly staged?: ControlStagedChange;
}

export interface ControlChangeCompletedData {
  readonly action: ControlAuditAction;
  readonly outcome: ControlTerminalOutcome;
  readonly changedFields?: ReadonlyArray<ControlChangedField>;
  // Bounded enum code, never a freeform message.
  readonly reasonCode?: string;
  readonly staged?: ControlStagedChange;
}

// A staged change its person approved: the change's id, the token that staged
// it, and every binding edit it makes. The resource is the staged change; the
// actor is the approver. Bindings are not secret, so nothing is redacted.
export interface ControlStagedChange {
  readonly id: string;
  readonly by: { readonly keyId: string };
  readonly workspaceIds: readonly string[];
  readonly edits: readonly ControlStagedBindingEdit[];
}

export type ControlStagedEditKind = 'added' | 'changed' | 'removed';

// One binding added, changed (in role or budget) or removed. A change names its
// role and budget after the edit, and before it in `before`; a removal names
// what it removed.
export interface ControlStagedBindingEdit {
  readonly workspaceId: string;
  readonly change: ControlStagedEditKind;
  readonly providerId: string;
  readonly group: string;
  readonly role: 'admin' | 'developer' | 'viewer';
  readonly budget?: ControlStagedBudget;
  readonly before?: { readonly role: 'admin' | 'developer' | 'viewer'; readonly budget?: ControlStagedBudget };
}

export interface ControlStagedBudget {
  readonly window: 'day' | 'week' | 'month';
  readonly limitNanoUsd: number;
}

export interface ControlChangeReconciledData {
  readonly action: ControlAuditAction;
  readonly priorEventId: string;
  readonly resolution: ControlReconcileResolution;
  readonly observedDurableRevision?: string;
}

export interface ControlAuthDeniedData {
  // Route TEMPLATE (e.g. "/control/keys/:name"), never the concrete path.
  readonly routeTemplate: string;
  readonly reasonCode: string;
  // Coalescing counters: denials are coalesced per (routeTemplate, reasonCode)
  // and window, and the counts of one window's events sum to its denials.
  readonly count?: number;
  readonly firstAt?: string;
  readonly lastAt?: string;
}

// user-management
export type ControlAuthSucceededMethod = 'password' | 'oidc' | 'master_key' | 'management_key' | 'invite' | 'reset' | 'bootstrap';

// A sign-in. The actor says who; never an email, an IP or a raw claim.
export interface ControlAuthSucceededData {
  readonly method: ControlAuthSucceededMethod;
  // The configured sign-in provider's id for `oidc`.
  readonly providerId?: string;
}

export type ControlSessionRevokedReason = 'self' | 'admin' | 'sign_out_all' | 'sign_out_everyone' | 'user_disabled' | 'credential_rotated';

// A session ended before it expired. The resource is the session
// (`{type: 'session', id: 'ses_<ULID>'}`); the actor is who ended it.
export interface ControlSessionRevokedData {
  readonly reasonCode: ControlSessionRevokedReason;
}
// end user-management

export interface ControlReadSensitiveData {
  readonly resourceType: ControlResourceType;
  readonly outcome: 'succeeded' | 'rejected';
}

// user-management
// What a staged change does: binding identity-provider groups to workspace roles.
export type ControlApprovalOperation = 'idp_bindings';

// How a staged change ended. One that waits past its deadline leaves the store
// and has no resolution: a requested event with none expired unapproved.
export type ControlApprovalOutcome = 'applied' | 'denied' | 'cancelled' | 'stale' | 'refused' | 'expired';

// A token staged a change for its person to approve in the dashboard. The
// resource is the staged change (`{type: 'staged_change', id: 'stg_…'}`); the
// actor is the token's person. Ids and a count only, never the bindings.
export interface ControlApprovalRequestedData {
  readonly stagedId: string;
  readonly operation: ControlApprovalOperation;
  readonly workspaceIds: readonly string[];
  readonly editCount: number;
  // The personal access token that staged it.
  readonly keyId: string;
}

// A staged change ended; the actor is who ended it (its approver, or its token).
export interface ControlApprovalResolvedData {
  readonly stagedId: string;
  readonly operation: ControlApprovalOperation;
  readonly outcome: ControlApprovalOutcome;
  readonly keyId: string;
}
// end user-management

// Operational data — one strict, bounded allowlist covering every operational
// event type. Only enumerated, secret-free, machine fields; a `reasonCode` is a
// bounded enum, never a freeform message. No paths beyond a configured safe
// path ID, no URLs beyond a sanitized origin.
export interface ControlOperationalData {
  readonly stage?: 'prepare' | 'persist' | 'activate';
  readonly reasonCode?: string;
  readonly durationMs?: number;
  readonly revision?: string;
  readonly build?: string;
  readonly mode?: 'local-required' | 'local-best-effort' | 'off';
  readonly generation?: number;
  // Journal cursor range / accounting (sequence numbers + counts only).
  readonly fromSequence?: number;
  readonly toSequence?: number;
  readonly byteCount?: number;
  readonly droppedCount?: number;
  readonly truncatedBytes?: number;
  readonly incompleteIntents?: number;
  // Coalesced-health counters.
  readonly count?: number;
  readonly firstAt?: string;
  readonly lastAt?: string;
  // Exporter fields — sanitized origin/ID only, never headers or full URL.
  readonly exporterId?: string;
  readonly origin?: string;
  readonly queueDepth?: number;
  readonly lagSeconds?: number;
  // Managed projection fields.
  readonly projectionId?: string;
  readonly projectionVersion?: string;
  readonly checksum?: string;
}

export type ControlEventData =
  | ControlChangeRequestedData
  | ControlChangeCompletedData
  | ControlChangeReconciledData
  | ControlAuthDeniedData
  | ControlReadSensitiveData
  | ControlApprovalRequestedData
  | ControlApprovalResolvedData
  | ControlOperationalData
  // user-management
  | ControlAuthSucceededData
  | ControlSessionRevokedData
  // end user-management
  ;

// --- the event envelope -----------------------------------------------------

export interface ControlEvent {
  readonly schemaVersion: ControlSchemaVersion;
  readonly eventType: ControlEventType;
  readonly eventVersion: number;
  // Random UUID; globally unique but NOT an ordering key.
  readonly eventId: string;
  readonly journalId: string;
  // `(journalId, sequence)` is the ONLY local total order; gaps are legal after
  // a reserved-but-crashed append.
  readonly sequence: number;
  // occurredAt = when the transition happened; recordedAt = when the journal
  // accepted it. Both UTC RFC-3339.
  readonly occurredAt: string;
  readonly recordedAt: string;
  readonly category: ControlEventCategory;
  readonly severity: ControlEventSeverity;
  readonly source: ControlEventSource;
  readonly node: ControlEventNode;
  readonly scope: ControlEventScope;
  readonly actor: ControlEventActor;
  readonly correlation: ControlEventCorrelation;
  readonly resource?: ControlEventResource;
  readonly revisions?: ControlEventRevisions;
  readonly data: ControlEventData;
}

// --- list / read envelope (future GET /control/v1/events) -------------------
//
// Follows the DASH0 list conventions: `{ object: "list", data, page }` with an
// opaque KEYSET cursor. The control cursor is based on `(journalId, sequence)`
// (not startedAt/id) so it stays stable across segment rotation and pruning; a
// pruned cursor yields 410 CursorExpired with the earliest available cursor.
export interface ControlEventList {
  readonly object: 'list';
  readonly data: ReadonlyArray<ControlEvent>;
  readonly page: ControlEventPage;
}

export interface ControlEventPage {
  readonly next: string | null;
  readonly hasMore: boolean;
  readonly limit: number;
  // The earliest retained cursor, so a consumer can detect a retention gap.
  readonly earliest: string | null;
}

// The EXACT filter set for `GET /control/v1/events` (roadmap "Server read APIs"
// table). All optional; `cursor` is the opaque `page.next` token echoed back.
// Kept exact so the client query builder and server parser agree field-for-field.
export interface ControlEventFilters {
  readonly cursor?: string;
  readonly limit?: number;
  readonly since?: string;
  readonly until?: string;
  readonly category?: ControlEventCategory;
  readonly eventType?: ControlEventType;
  readonly action?: ControlAuditAction;
  readonly outcome?: ControlTerminalOutcome;
  readonly resourceType?: ControlResourceType;
  readonly resourceId?: string;
  readonly operationId?: string;
  /** Events whose `scope.workspaceId` is this workspace. */
  readonly workspaceId?: string;
}

// --- control status (GET /control/v1/status) --------------------------------
//
// The control PLANE's status — DISTINCT from the observability `StoreStatus`
// (DASH0). Drives the Events tab's tiles and the off/degraded/unsafe-override
// banners. `mode: off` is an unsafe operator override (`unsafeOverride` true):
// the versioned API advertises no mutation capabilities and the UI shows the
// "audit disabled by an unsafe operator override" banner.

export type ControlJournalMode = 'local-required' | 'local-best-effort' | 'off';

// Coarse local-journal health for the banner: healthy / disabled / degraded.
export type ControlLocalHealth = 'on' | 'off' | 'degraded';

// Retained journal range is expressed in `(journalId, sequence)` terms — the
// same cursor basis as the list API — plus size/age for the tiles.
export interface ControlJournalStatus {
  readonly journalId: string | null;
  readonly generation: number | null;
  readonly retainedFromSequence: number | null;
  readonly retainedToSequence: number | null;
  readonly segments: number;
  readonly bytes: number;
  readonly oldestEventAgeSeconds: number | null;
}

// Bounded-queue health. Audit and operational queues are separate (audit is
// never sampled; operational may coalesce/drop). `droppedOperational` is the
// `tokedex_control_events_dropped_total` counter.
export interface ControlQueueStatus {
  readonly auditQueueDepth: number;
  readonly auditQueueCapacity: number;
  readonly operationalQueueDepth: number;
  readonly operationalQueueCapacity: number;
  readonly droppedOperational: number;
}

// One configured exporter's health. `origin` is a SANITIZED origin (scheme/host)
// or an approved-origin ID — never headers, full URL, or credentials.
export interface ControlExporterStatus {
  readonly id: string;
  readonly origin: string | null;
  readonly state: 'ok' | 'backpressure' | 'failed' | 'stopped';
  readonly lagSeconds: number | null;
  readonly queueDepth: number;
}

// Single-writer-per-store ownership (the invariant pinned in the OBS roadmap).
// A store has exactly one live coordinator; a process that does not hold the
// lock serves inference + control reads but refuses mutations and surfaces the
// CONFLICT here. Owner identity is stable IDs only — no hostnames/PIDs-as-text.
export interface ControlWriterStatus {
  // Does THIS process hold the single-writer lock for the store?
  readonly owned: boolean;
  // True when another LIVE process holds the lock (a cross-process/cross-language
  // conflict): this process is read-only for mutations until the owner releases.
  readonly conflict: boolean;
  readonly ownerNodeId: string | null;
  readonly ownerReplicaId: string | null;
  readonly ownerLanguage: 'typescript' | 'rust' | 'python' | null;
  readonly lastHeartbeatAt: string | null;
}

export interface ControlStatus {
  readonly object: 'control_status';
  readonly apiVersion: ControlSchemaVersion;
  readonly mode: ControlJournalMode;
  readonly local: ControlLocalHealth;
  // Whether privileged mutations are currently accepted. False when audit is
  // unavailable (503 AuditUnavailable), `mode: off`, or another process owns the
  // single-writer lock (`writer.conflict`).
  readonly mutationReady: boolean;
  // True iff `mode: off` — i.e. audit is disabled by an explicit unsafe operator
  // override. Drives the unsafe-override banner.
  readonly unsafeOverride: boolean;
  readonly writer: ControlWriterStatus;
  readonly journal: ControlJournalStatus;
  readonly queues: ControlQueueStatus;
  readonly exporters: ReadonlyArray<ControlExporterStatus>;
}
