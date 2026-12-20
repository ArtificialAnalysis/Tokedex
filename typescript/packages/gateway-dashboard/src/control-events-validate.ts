// OBS0 — runtime validator + privacy guard for control-plane events.
//
// Hand-written (no zod dependency added to gateway-dashboard, matching the
// observability-serialize.ts precedent). Two jobs:
//   1. `validateControlEvent` — structural + strict-allowlist + enum validation
//      of one event envelope. Rejects unknown top-level keys and unknown `data`
//      keys, so a producer physically cannot attach a body/argv/headers/prompt.
//   2. `assertNoForbiddenDataKeys` — the privacy sentinel: the closed set of
//      field names that must NEVER appear anywhere in an event's `data`.
//
// The exported const enum arrays are the single source of truth cross-checked
// against the JSON Schema (`conformance/schemas/ts-compiled/control-events/`)
// and the golden vectors, so the schema and the TS contract can never silently
// drift.

import { ACCESS_TOKEN_KEY_ID } from './access-token-grammar.js';
import type {
  ControlActorKind,
  ControlAuditAction,
  ControlAuditEventType,
  ControlAuthMethod,
  ControlAuthSucceededMethod,
  ControlChangedField,
  ControlEventCategory,
  ControlEventSeverity,
  ControlEventSource,
  ControlEventType,
  ControlJournalMode,
  ControlLocalHealth,
  ControlReconcileResolution,
  ControlResourceType,
  ControlSessionRevokedReason,
  ControlApprovalOperation,
  ControlApprovalOutcome,
  ControlStagedEditKind,
  ControlTerminalOutcome,
} from './control-events-dto.js';

export const CONTROL_SCHEMA_VERSION = 1 as const;

// Value-level enums for the Events-tab status chips/banners (kept in lockstep
// with the ControlStatus DTO).
export const CONTROL_JOURNAL_MODES: readonly ControlJournalMode[] = ['local-required', 'local-best-effort', 'off'];
export const CONTROL_LOCAL_HEALTH: readonly ControlLocalHealth[] = ['on', 'off', 'degraded'];

export const CONTROL_EVENT_CATEGORIES: readonly ControlEventCategory[] = ['audit', 'operational'];

export const CONTROL_EVENT_SEVERITIES: readonly ControlEventSeverity[] = ['info', 'warning', 'error', 'critical'];

export const CONTROL_EVENT_SOURCES: readonly ControlEventSource[] = [
  'control_http',
  'control_cli',
  'wizard',
  'reconciler',
  'runtime',
  'journal',
  'exporter',
];

export const CONTROL_TERMINAL_OUTCOMES: readonly ControlTerminalOutcome[] = [
  'committed',
  'rejected',
  'failed',
  'partial',
  'cancelled',
];

export const CONTROL_RECONCILE_RESOLUTIONS: readonly ControlReconcileResolution[] = ['committed', 'not_committed', 'unknown'];

// --- vocabulary blocks ------------------------------------------------------
//
// The audit vocabulary is kept in two blocks, and the closed enums further down
// are built from them. The core block is the vocabulary before User
// Management, the lists `ts-compiled/control-events/events.json` publishes;
// the Rust and Python ports read the frozen `control-events/events.json`
// instead, which still carries `runtimeMode`. User Management's block is
// marked here and in the DTO unions, and its actions are namespaced by the
// resource types it declares; the vocabulary test holds both blocks equal to
// the DTO unions.

export interface ControlVocabularyBlock {
  readonly resourceTypes: readonly ControlResourceType[];
  /** `<resource_type>.<verb>`; the core block predates the namespacing rule. */
  readonly actions: readonly ControlAuditAction[];
  readonly changedFields: readonly ControlChangedField[];
}

/** Who can act, how, and the audit event types, beside a vocabulary block. */
export interface ControlActorVocabulary {
  readonly actorKinds: readonly ControlActorKind[];
  readonly authMethods: readonly ControlAuthMethod[];
  readonly auditEventTypes: readonly ControlAuditEventType[];
}

export const CONTROL_CORE_VOCABULARY = {
  actorKinds: ['master_key', 'operator', 'system'],
  authMethods: ['bearer', 'none'],
  auditEventTypes: [
    'control.auth.denied',
    'control.read.sensitive',
    'control.change.requested',
    'control.change.completed',
    'control.change.reconciled',
    'control.approval.requested',
    'control.approval.resolved',
  ],
  resourceTypes: [
    'provider_deployment',
    'credential_binding',
    'virtual_key',
    'config',
    'server_settings',
    'public_exposure_group',
    'model_group_strategy',
    'master_key',
  ],
  actions: [
    'provider.create',
    'provider.update',
    'provider.enable',
    'provider.disable',
    'provider.delete',
    'compiled_group.create',
    'compiled_group.enable',
    'compiled_group.disable',
    'compiled_group.update',
    'compiled_group.delete',
    'gateway.upgrade.request',
    'catalogue.release.apply',
    'catalogue.release.rollback',
    'credential.set',
    'credential.rotate',
    'credential.delete',
    'virtual_key.create',
    'virtual_key.delete',
    'observability.enable',
    'observability.disable',
    'config.initialize',
    'master_key.rotate',
  ],
  changedFields: [
    'enabled',
    'modelId',
    'originId',
    'credentialBindingId',
    'allowedModelIds',
    'compiledAuthoring',
    'adminConfiguration',
    'virtualKeys',
    'observabilityEnabled',
    'masterKeyVerifier',
  ],
} as const satisfies ControlVocabularyBlock & ControlActorVocabulary;

// user-management
export const USER_MANAGEMENT_VOCABULARY = {
  actorKinds: ['management_key', 'user', 'identity_provider'],
  authMethods: ['session'],
  auditEventTypes: ['control.auth.succeeded', 'control.session.revoked'],
  resourceTypes: [
    'inference_key',
    'management_key',
    'user',
    'scim_user',
    'scim_group',
    'invite',
    'session',
    'identity_settings',
    'role_assignment',
    'budget',
    'price_override',
    'alert_channel',
    'alert_slack_app',
    'workspace',
    'workspace_rules',
    'policy',
    'staged_change',
  ],
  actions: [
    'inference_key.create',
    'inference_key.update',
    'inference_key.disable',
    'inference_key.enable',
    'inference_key.rotate',
    'inference_key.secret_retire',
    'inference_key.revoke',
    'inference_key.purge',
    'inference_key.pickup',
    'management_key.create',
    'management_key.update',
    'management_key.disable',
    'management_key.enable',
    'management_key.rotate',
    'management_key.secret_retire',
    'management_key.revoke',
    'management_key.purge',
    'user.create',
    'user.update',
    'user.disable',
    'user.enable',
    'user.deprovision',
    'user.roles_set',
    'user.password_set',
    'user.password_reset_link',
    'user.identity_link',
    'user.identity_unlink',
    'user.sign_out_all',
    // What an identity provider pushed over SCIM about one of its people.
    'scim_user.create',
    'scim_user.update',
    'scim_user.delete',
    'scim_group.create',
    'scim_group.update',
    'scim_group.delete',
    // Regenerating an invite is a revoke plus a create by the current actor,
    // so it needs no action of its own and cannot inherit the old inviter.
    'invite.create',
    'invite.revoke',
    'invite.accept',
    'session.revoke',
    'identity_settings.update',
    'identity_settings.sign_out_everyone',
    'budget.create',
    'budget.update',
    'budget.delete',
    'budget.adjust',
    'price_override.set',
    'price_override.delete',
    // Prices calls already recorded with no price: the ledger write is the change, nothing is staged.
    'price_override.reprice',
    'alert_channel.create',
    'alert_channel.update',
    'alert_channel.delete',
    // Journaled before a test message leaves the gateway, with nothing staged:
    // sending to a channel is outward data an administrator answers for.
    'alert_channel.test',
    'alert_slack_app.set',
    'alert_slack_app.delete',
    'workspace.create',
    'workspace.update',
    'workspace.guardrail_update',
    'workspace.pause',
    'workspace.resume',
    'workspace.archive',
    'workspace.restore',
    'workspace.idp_bindings_update',
    'workspace_rules.update',
    'policy.org_update',
    'policy.apply',
  ],
  changedFields: [
    'name',
    'description',
    'status',
    'expiresAt',
    'secretGeneration',
    'owner',
    'heldBy',
    'grants',
    'limits',
    'tags',
    'displayName',
    'roleAssignments',
    'password',
    'identities',
    'breakGlass',
    'authEpoch',
    'sessionEpoch',
    'identitySettings',
    'inviteTarget',
    'budgetLimit',
    'unknownPrice',
    'alertThresholds',
    'price',
    'alertChannelName',
    'alertChannelEnabled',
    'alertFilter',
    'alertRecipients',
    'alertDestination',
    'alertSlackApp',
    'alertSlackAppSecret',
    'workspaceName',
    'workspaceSlug',
    'workspaceStatus',
    'guardrail',
    'workspaceRules',
    'idpBindings',
    'orgPolicy',
    'provisioning',
  ],
} as const satisfies ControlVocabularyBlock & ControlActorVocabulary;

export const CONTROL_AUTH_SUCCEEDED_METHODS = [
  'password',
  'oidc',
  'master_key',
  'management_key',
  'invite',
  'reset',
  'bootstrap',
] as const satisfies readonly ControlAuthSucceededMethod[];

export const CONTROL_APPROVAL_OPERATIONS = ['idp_bindings'] as const satisfies readonly ControlApprovalOperation[];

export const CONTROL_APPROVAL_OUTCOMES = ['applied', 'denied', 'cancelled', 'stale', 'refused', 'expired'] as const satisfies readonly ControlApprovalOutcome[];

export const CONTROL_SESSION_REVOKED_REASONS = [
  'self',
  'admin',
  'sign_out_all',
  'sign_out_everyone',
  'user_disabled',
  'credential_rotated',
] as const satisfies readonly ControlSessionRevokedReason[];

// Public actor and credential ids, each a ULID the way an access token's keyId
// is one. A management key is recorded by its bare key id, a user by
// `usr_<ULID>`; a session is `ses_<ULID>`, and a personal token is named by its
// bare key id.
const ULID = ACCESS_TOKEN_KEY_ID;
export const CONTROL_KEY_ID_PATTERN = new RegExp(`^${ULID}$`);
export const CONTROL_USER_ID_PATTERN = new RegExp(`^usr_${ULID}$`);
export const CONTROL_SESSION_ID_PATTERN = new RegExp(`^ses_${ULID}$`);
export const CONTROL_CREDENTIAL_ID_PATTERN = new RegExp(`^(ses_${ULID}|${ULID})$`);
// An identity provider's id, as the providers file declares it.
export const CONTROL_PROVIDER_ID_PATTERN = /^[a-z0-9-]{1,32}$/;
// A workspace: `ws_<ULID>`, or the Default one.
export const CONTROL_WORKSPACE_ID_PATTERN = new RegExp(`^ws_(default|${ULID})$`);
// A staged change's random id: never a `.`, so it never shares a store key's shape.
export const CONTROL_STAGED_CHANGE_ID_PATTERN = /^stg_[A-Za-z0-9_-]{22}$/;
// end user-management

// A coalesced denial names the route TEMPLATE it was refused on, never the
// request path: a template's segments are lowercase words or `:name`
// parameters, so an email, a token or an id a caller typed cannot fit one.
// Its reason is a bounded snake_case code. The emitter checks both against
// its own route table and reason list; historical journals carry reasons
// from before either existed, so the shape is what every reader enforces.
export const CONTROL_ROUTE_TEMPLATE_PATTERN = /^(?:\/(?:[a-z0-9][a-z0-9._-]*|:[A-Za-z][A-Za-z0-9]*))+$/;
export const CONTROL_REASON_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

// The existing actor-id shape: an HMAC-SHA-256 fingerprint, lowercase hex.
export const CONTROL_FINGERPRINT_ID_PATTERN = /^[0-9a-f]{64}$/;

// --- closed enums -----------------------------------------------------------

export const CONTROL_ACTOR_KINDS: readonly ControlActorKind[] = [
  ...CONTROL_CORE_VOCABULARY.actorKinds,
  ...USER_MANAGEMENT_VOCABULARY.actorKinds,
];

export const CONTROL_AUTH_METHODS: readonly ControlAuthMethod[] = [
  ...CONTROL_CORE_VOCABULARY.authMethods,
  ...USER_MANAGEMENT_VOCABULARY.authMethods,
];

export const CONTROL_AUDIT_ACTIONS: readonly ControlAuditAction[] = [
  ...CONTROL_CORE_VOCABULARY.actions,
  ...USER_MANAGEMENT_VOCABULARY.actions,
];

export const CONTROL_CHANGED_FIELDS: readonly ControlChangedField[] = [
  ...CONTROL_CORE_VOCABULARY.changedFields,
  ...USER_MANAGEMENT_VOCABULARY.changedFields,
];

export const CONTROL_RESOURCE_TYPES: readonly ControlResourceType[] = [
  ...CONTROL_CORE_VOCABULARY.resourceTypes,
  ...USER_MANAGEMENT_VOCABULARY.resourceTypes,
];

export const CONTROL_AUDIT_EVENT_TYPES: readonly ControlEventType[] = [
  ...CONTROL_CORE_VOCABULARY.auditEventTypes,
  ...USER_MANAGEMENT_VOCABULARY.auditEventTypes,
];

export const CONTROL_OPERATIONAL_EVENT_TYPES: readonly ControlEventType[] = [
  'control.runtime.started',
  'control.runtime.ready',
  'control.runtime.stopping',
  'control.runtime.stopped',
  'control.config.loaded',
  'control.config.rejected',
  'control.prepare.started',
  'control.prepare.succeeded',
  'control.prepare.rejected',
  'control.prepare.failed',
  'control.persist.started',
  'control.persist.succeeded',
  'control.persist.failed',
  'control.activate.succeeded',
  'control.activate.failed',
  'control.journal.opened',
  'control.journal.closed',
  'control.journal.recovered',
  'control.journal.rotated',
  'control.journal.retention_pruned',
  'control.journal.degraded',
  'control.journal.recovered_health',
  'control.exporter.started',
  'control.exporter.stopped',
  'control.exporter.delivery_succeeded',
  'control.exporter.delivery_failed',
  'control.exporter.backpressure',
  'control.exporter.recovered',
  'control.projection.received',
  'control.projection.verified',
  'control.projection.applied',
  'control.projection.rejected',
  'control.cell.ready',
  'control.cell.unready',
];

export const CONTROL_EVENT_TYPES: readonly ControlEventType[] = [
  ...CONTROL_AUDIT_EVENT_TYPES,
  ...CONTROL_OPERATIONAL_EVENT_TYPES,
];

// The privacy sentinel: field names that must NEVER appear in an event's `data`
// (or anywhere nested within it). If any appears, the redactor has a bug — fail
// loudly. This is the allowlist's belt-and-suspenders partner.
export const FORBIDDEN_DATA_KEYS: readonly string[] = [
  'body',
  'argv',
  'headers',
  'header',
  'cookie',
  'cookies',
  'authorization',
  'token',
  'secret',
  'apiKey',
  'api_key',
  'password',
  'prompt',
  'prompts',
  'messages',
  'message', // freeform text; bounded reasonCode is used instead
  'completion',
  'response',
  'request',
  'tool',
  'tools',
  'toolCalls',
  'tool_calls',
  'schema',
  'attributes',
  'config',
  'diff',
  'env',
  'stack',
  'stackTrace',
  'ip',
  'url',
  'path',
];

// The allowed top-level envelope keys (strict).
const ENVELOPE_KEYS: readonly string[] = [
  'schemaVersion',
  'eventType',
  'eventVersion',
  'eventId',
  'journalId',
  'sequence',
  'occurredAt',
  'recordedAt',
  'category',
  'severity',
  'source',
  'node',
  'scope',
  'actor',
  'correlation',
  'resource',
  'revisions',
  'data',
];

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// Recursively scan a `data` value for any forbidden key. Returns the first
// offending key path, or null when clean.
export function findForbiddenDataKey(data: unknown, path = 'data'): string | null {
  if (Array.isArray(data)) {
    for (let i = 0; i < data.length; i++) {
      const hit = findForbiddenDataKey(data[i], `${path}[${i}]`);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (!isObject(data)) return null;
  for (const key of Object.keys(data)) {
    if (FORBIDDEN_DATA_KEYS.includes(key)) return `${path}.${key}`;
    const hit = findForbiddenDataKey(data[key], `${path}.${key}`);
    if (hit !== null) return hit;
  }
  return null;
}

// Throws if a forbidden key is present. Use at every append/export boundary.
export function assertNoForbiddenDataKeys(data: unknown): void {
  const hit = findForbiddenDataKey(data);
  if (hit !== null) throw new Error(`control event data carries a forbidden secret/text key: ${hit}`);
}

// Structural + allowlist + enum validation of one event envelope. Not a full
// per-variant `data` validator (the JSON Schema oneOf carries that); it enforces
// the envelope invariants, the enum membership, the strict top-level allowlist,
// and the forbidden-key privacy guard — enough for the TS conformance test and
// the server's pre-append gate.
export function validateControlEvent(value: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObject(value)) return { ok: false, errors: ['event is not an object'] };

  for (const key of Object.keys(value)) {
    if (!ENVELOPE_KEYS.includes(key)) errors.push(`unknown top-level key: ${key}`);
  }

  if (value.schemaVersion !== CONTROL_SCHEMA_VERSION) errors.push('schemaVersion must be 1');
  if (typeof value.eventVersion !== 'number' || value.eventVersion < 1) errors.push('eventVersion must be a positive number');
  requireString(value.eventId, 'eventId', errors);
  requireString(value.journalId, 'journalId', errors);
  if (typeof value.sequence !== 'number' || !Number.isInteger(value.sequence) || value.sequence < 0) {
    errors.push('sequence must be a non-negative integer');
  }
  requireString(value.occurredAt, 'occurredAt', errors);
  requireString(value.recordedAt, 'recordedAt', errors);
  requireEnum(value.eventType, CONTROL_EVENT_TYPES, 'eventType', errors);
  requireEnum(value.category, CONTROL_EVENT_CATEGORIES, 'category', errors);
  requireEnum(value.severity, CONTROL_EVENT_SEVERITIES, 'severity', errors);
  requireEnum(value.source, CONTROL_EVENT_SOURCES, 'source', errors);

  // category must agree with the event type's plane.
  if (typeof value.eventType === 'string') {
    const isAudit = CONTROL_AUDIT_EVENT_TYPES.includes(value.eventType as ControlEventType);
    const expected = isAudit ? 'audit' : 'operational';
    if (value.category !== expected) errors.push(`category ${String(value.category)} does not match eventType plane (${expected})`);
  }

  requireObject(value.node, 'node', errors);
  requireObject(value.scope, 'scope', errors);
  requireObject(value.actor, 'actor', errors);
  if (isObject(value.actor)) validateActor(value.actor, errors);
  requireObject(value.correlation, 'correlation', errors);
  if (isObject(value.correlation)) requireString(value.correlation.operationId, 'correlation.operationId', errors);

  if (!isObject(value.data)) {
    errors.push('data must be an object');
  } else {
    const forbidden = findForbiddenDataKey(value.data);
    if (forbidden !== null) errors.push(`forbidden data key: ${forbidden}`);
    // completed audit changes must carry a terminal outcome.
    if (value.eventType === 'control.change.completed') {
      requireEnum(value.data.outcome, CONTROL_TERMINAL_OUTCOMES, 'data.outcome', errors);
      requireEnum(value.data.action, CONTROL_AUDIT_ACTIONS, 'data.action', errors);
    }
    if (value.eventType === 'control.change.requested') {
      requireEnum(value.data.action, CONTROL_AUDIT_ACTIONS, 'data.action', errors);
    }
    if (value.data.staged !== undefined) validateStagedChange(value, value.data.staged, errors);
    validateSecurityEventData(value, value.data, errors);
  }

  return { ok: errors.length === 0, errors };
}

const ACTOR_KEYS: readonly string[] = ['kind', 'id', 'authMethod', 'credentialId'];

// The actor is where a public id could be mistaken for a fingerprint or the
// other way round, so each kind's id shape is checked: a management key's bare
// key id, a user's `usr_` id, and a fingerprint (or null) for the master key
// and an operator. A session names itself in `credentialId`, and a bare key id
// there is a user's personal token, which is always a bearer.
function validateActor(actor: Record<string, unknown>, errors: string[]): void {
  for (const key of Object.keys(actor)) {
    if (!ACTOR_KEYS.includes(key)) errors.push(`unknown actor key: ${key}`);
  }
  requireEnum(actor.kind, CONTROL_ACTOR_KINDS, 'actor.kind', errors);
  requireEnum(actor.authMethod, CONTROL_AUTH_METHODS, 'actor.authMethod', errors);
  const { kind, id, authMethod, credentialId } = actor;
  if (id !== null && typeof id !== 'string') errors.push('actor.id must be a string or null');
  if (kind === 'management_key' && !matches(id, CONTROL_KEY_ID_PATTERN)) errors.push('actor.id of a management_key actor must be its key id');
  if (kind === 'user' && !matches(id, CONTROL_USER_ID_PATTERN)) errors.push('actor.id of a user actor must be a usr_ id');
  if (kind === 'identity_provider' && !matches(id, CONTROL_PROVIDER_ID_PATTERN)) errors.push('actor.id of an identity_provider actor must be its provider id');
  if ((kind === 'master_key' || kind === 'operator') && id !== null && !matches(id, CONTROL_FINGERPRINT_ID_PATTERN)) {
    errors.push(`actor.id of a ${kind} actor must be null or a fingerprint`);
  }
  if (credentialId !== undefined) {
    if (!matches(credentialId, CONTROL_CREDENTIAL_ID_PATTERN)) errors.push('actor.credentialId must be a ses_ id or a key id');
    if (kind === 'operator' || kind === 'system') errors.push(`a ${String(kind)} actor carries no credentialId`);
  }
  const viaSession = matches(credentialId, CONTROL_SESSION_ID_PATTERN);
  if ((authMethod === 'session') !== viaSession) errors.push('a session actor, and only a session actor, names its ses_ credentialId');
  if (matches(credentialId, CONTROL_KEY_ID_PATTERN) && (kind !== 'user' || authMethod !== 'bearer')) {
    errors.push('a key-id credentialId is a user\'s personal token, a bearer');
  }
}

/**
 * Why an event actor would be refused, or nothing. The mutation coordinator
 * runs this on every actor it records, so a backend that does not validate
 * its appends (the database journal) still never stores one this refuses.
 */
export function controlActorProblems(actor: unknown): readonly string[] {
  if (!isObject(actor)) return ['actor must be an object'];
  const errors: string[] = [];
  validateActor(actor, errors);
  return errors;
}

const SECURITY_DATA_KEYS: Readonly<Record<string, readonly string[]>> = {
  'control.auth.denied': ['routeTemplate', 'reasonCode', 'count', 'firstAt', 'lastAt'],
  // user-management
  'control.auth.succeeded': ['method', 'providerId'],
  'control.session.revoked': ['reasonCode'],
  'control.approval.requested': ['stagedId', 'operation', 'workspaceIds', 'editCount', 'keyId'],
  'control.approval.resolved': ['stagedId', 'operation', 'outcome', 'keyId'],
  // end user-management
};

// The security events carry strict, closed data: a denial names only its route
// template and reason, a sign-in its method, and a revoked session its reason.
function validateSecurityEventData(event: Record<string, unknown>, data: Record<string, unknown>, errors: string[]): void {
  const allowed = typeof event.eventType === 'string' ? SECURITY_DATA_KEYS[event.eventType] : undefined;
  if (allowed === undefined) return;
  for (const key of Object.keys(data)) {
    if (!allowed.includes(key)) errors.push(`unknown ${String(event.eventType)} data key: ${key}`);
  }
  if (event.eventType === 'control.auth.denied') {
    if (!matches(data.routeTemplate, CONTROL_ROUTE_TEMPLATE_PATTERN)) errors.push('data.routeTemplate must be a route template, never a request path');
    if (!matches(data.reasonCode, CONTROL_REASON_CODE_PATTERN)) errors.push('data.reasonCode must be a snake_case reason code');
  }
  if (event.eventType === 'control.auth.succeeded') {
    requireEnum(data.method, CONTROL_AUTH_SUCCEEDED_METHODS, 'data.method', errors);
    if (data.providerId !== undefined) requireString(data.providerId, 'data.providerId', errors);
  }
  if (event.eventType === 'control.session.revoked') {
    requireEnum(data.reasonCode, CONTROL_SESSION_REVOKED_REASONS, 'data.reasonCode', errors);
    const resource = isObject(event.resource) ? event.resource : {};
    if (resource.type !== 'session' || !matches(resource.id, CONTROL_SESSION_ID_PATTERN)) {
      errors.push('control.session.revoked names the session it ended as its resource');
    }
  }
  if (event.eventType === 'control.approval.requested' || event.eventType === 'control.approval.resolved') {
    if (!matches(data.stagedId, CONTROL_STAGED_CHANGE_ID_PATTERN)) errors.push('data.stagedId must be a stg_ id');
    requireEnum(data.operation, CONTROL_APPROVAL_OPERATIONS, 'data.operation', errors);
    if (!matches(data.keyId, CONTROL_KEY_ID_PATTERN)) errors.push('data.keyId must be the staging token\'s key id');
    const resource = isObject(event.resource) ? event.resource : {};
    if (resource.type !== 'staged_change' || resource.id !== data.stagedId) errors.push(`${event.eventType} names its staged change as its resource`);
  }
  if (event.eventType === 'control.approval.requested') {
    const ids = data.workspaceIds;
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => matches(id, CONTROL_WORKSPACE_ID_PATTERN))) errors.push('data.workspaceIds must list ws_ ids');
    if (typeof data.editCount !== 'number' || !Number.isInteger(data.editCount) || data.editCount < 1) errors.push('data.editCount must be a positive integer');
  }
  if (event.eventType === 'control.approval.resolved') requireEnum(data.outcome, CONTROL_APPROVAL_OUTCOMES, 'data.outcome', errors);
}

export const CONTROL_STAGED_EDIT_KINDS = ['added', 'changed', 'removed'] as const satisfies readonly ControlStagedEditKind[];
const STAGED_ROLES = ['admin', 'developer', 'viewer'] as const;
const STAGED_WINDOWS = ['day', 'week', 'month'] as const;

function validateStagedBudget(budget: unknown, at: string, errors: string[]): void {
  if (budget === undefined) return;
  if (!isObject(budget) || Object.keys(budget).some((key) => key !== 'window' && key !== 'limitNanoUsd')) {
    errors.push(`${at} is { window, limitNanoUsd }`);
    return;
  }
  requireEnum(budget.window, STAGED_WINDOWS, `${at}.window`, errors);
  if (typeof budget.limitNanoUsd !== 'number' || !Number.isInteger(budget.limitNanoUsd) || budget.limitNanoUsd < 1) errors.push(`${at}.limitNanoUsd must be a positive integer`);
}

// A change event that applies a staged change names it as its resource, and
// carries ids, enums and the bindings it edits, in closed shapes.
function validateStagedChange(event: Record<string, unknown>, staged: unknown, errors: string[]): void {
  if (!isObject(staged)) {
    errors.push('data.staged must be an object');
    return;
  }
  for (const key of Object.keys(staged)) {
    if (!['id', 'by', 'workspaceIds', 'edits'].includes(key)) errors.push(`unknown data.staged key: ${key}`);
  }
  if (!matches(staged.id, CONTROL_STAGED_CHANGE_ID_PATTERN)) errors.push('data.staged.id must be a stg_ id');
  const resource = isObject(event.resource) ? event.resource : {};
  if (resource.type !== 'staged_change' || resource.id !== staged.id) errors.push('a change that applies a staged change names it as its resource');
  if (!isObject(staged.by) || Object.keys(staged.by).some((key) => key !== 'keyId') || !matches(staged.by.keyId, CONTROL_KEY_ID_PATTERN)) errors.push('data.staged.by is { keyId } of the staging token');
  const ids = staged.workspaceIds;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => matches(id, CONTROL_WORKSPACE_ID_PATTERN))) errors.push('data.staged.workspaceIds must list ws_ ids');
  if (!Array.isArray(staged.edits) || staged.edits.length === 0) {
    errors.push('data.staged.edits must list its binding edits');
    return;
  }
  staged.edits.forEach((edit: unknown, index: number) => {
    const at = `data.staged.edits[${index}]`;
    if (!isObject(edit)) {
      errors.push(`${at} must be an object`);
      return;
    }
    for (const key of Object.keys(edit)) {
      if (!['workspaceId', 'change', 'providerId', 'group', 'role', 'budget', 'before'].includes(key)) errors.push(`unknown ${at} key: ${key}`);
    }
    if (!matches(edit.workspaceId, CONTROL_WORKSPACE_ID_PATTERN) || !(Array.isArray(ids) && ids.includes(edit.workspaceId))) errors.push(`${at}.workspaceId must be one of data.staged.workspaceIds`);
    requireEnum(edit.change, CONTROL_STAGED_EDIT_KINDS, `${at}.change`, errors);
    if (!matches(edit.providerId, CONTROL_PROVIDER_ID_PATTERN)) errors.push(`${at}.providerId must be an identity provider id`);
    if (typeof edit.group !== 'string' || edit.group.length === 0) errors.push(`${at}.group must be a group name or id`);
    requireEnum(edit.role, STAGED_ROLES, `${at}.role`, errors);
    validateStagedBudget(edit.budget, `${at}.budget`, errors);
    if (edit.change === 'changed') {
      const before = edit.before;
      if (!isObject(before) || Object.keys(before).some((key) => key !== 'role' && key !== 'budget')) errors.push(`${at}.before is { role, budget? }`);
      else {
        requireEnum(before.role, STAGED_ROLES, `${at}.before.role`, errors);
        validateStagedBudget(before.budget, `${at}.before.budget`, errors);
      }
    } else if (edit.before !== undefined) errors.push(`${at}.before is only on a changed binding`);
  });
}

function matches(value: unknown, pattern: RegExp): boolean {
  return typeof value === 'string' && pattern.test(value);
}

function requireString(v: unknown, name: string, errors: string[]): void {
  if (typeof v !== 'string' || v === '') errors.push(`${name} must be a non-empty string`);
}
function requireObject(v: unknown, name: string, errors: string[]): void {
  if (!isObject(v)) errors.push(`${name} must be an object`);
}
function requireEnum(v: unknown, allowed: readonly string[], name: string, errors: string[]): void {
  if (typeof v !== 'string' || !allowed.includes(v)) errors.push(`${name} must be one of: ${allowed.join(', ')}`);
}
