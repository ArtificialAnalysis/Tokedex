// Validates the TypeScript compiled control-event vectors and schema.
// The prior shared-port artifacts remain frozen until those ports migrate.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import type {
  ControlActorKind,
  ControlAuditAction,
  ControlAuditEventType,
  ControlAuthMethod,
  ControlAuthSucceededMethod,
  ControlChangedField,
  ControlResourceType,
  ControlSessionRevokedReason,
} from './control-events-dto.js';

import {
  CONTROL_ACTOR_KINDS,
  CONTROL_AUDIT_ACTIONS,
  CONTROL_AUTH_METHODS,
  CONTROL_AUTH_SUCCEEDED_METHODS,
  CONTROL_CHANGED_FIELDS,
  CONTROL_CORE_VOCABULARY,
  CONTROL_CREDENTIAL_ID_PATTERN,
  CONTROL_EVENT_CATEGORIES,
  CONTROL_EVENT_SEVERITIES,
  CONTROL_EVENT_SOURCES,
  CONTROL_EVENT_TYPES,
  CONTROL_FINGERPRINT_ID_PATTERN,
  CONTROL_KEY_ID_PATTERN,
  CONTROL_REASON_CODE_PATTERN,
  CONTROL_RESOURCE_TYPES,
  CONTROL_ROUTE_TEMPLATE_PATTERN,
  CONTROL_SESSION_ID_PATTERN,
  CONTROL_SESSION_REVOKED_REASONS,
  CONTROL_APPROVAL_OPERATIONS,
  CONTROL_APPROVAL_OUTCOMES,
  CONTROL_STAGED_CHANGE_ID_PATTERN,
  CONTROL_WORKSPACE_ID_PATTERN,
  CONTROL_TERMINAL_OUTCOMES,
  CONTROL_USER_ID_PATTERN,
  FORBIDDEN_DATA_KEYS,
  USER_MANAGEMENT_VOCABULARY,
  findForbiddenDataKey,
  validateControlEvent,
} from './control-events-validate.js';

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Core = typeof CONTROL_CORE_VOCABULARY;
type UserManagement = typeof USER_MANAGEMENT_VOCABULARY;
type BlockValues<K extends keyof Core & keyof UserManagement> = Core[K][number] | UserManagement[K][number];

// Test typechecking rejects any drift between DTO unions and validator values.
const TYPE_PROOFS = {
  actions: true satisfies Same<ControlAuditAction, BlockValues<'actions'>>,
  changedFields: true satisfies Same<ControlChangedField, BlockValues<'changedFields'>>,
  resourceTypes: true satisfies Same<ControlResourceType, BlockValues<'resourceTypes'>>,
  actorKinds: true satisfies Same<ControlActorKind, BlockValues<'actorKinds'>>,
  authMethods: true satisfies Same<ControlAuthMethod, BlockValues<'authMethods'>>,
  auditEventTypes: true satisfies Same<ControlAuditEventType, BlockValues<'auditEventTypes'>>,
  authSucceededMethods: true satisfies Same<ControlAuthSucceededMethod, (typeof CONTROL_AUTH_SUCCEEDED_METHODS)[number]>,
  sessionRevokedReasons: true satisfies Same<ControlSessionRevokedReason, (typeof CONTROL_SESSION_REVOKED_REASONS)[number]>,
};

void TYPE_PROOFS;

const HERE = dirname(fileURLToPath(import.meta.url));
// src → gateway-dashboard → packages → typescript → <repo root>
const ROOT = join(HERE, '..', '..', '..', '..');
const GOLDEN = JSON.parse(readFileSync(join(ROOT, 'conformance', 'vectors', 'ts-compiled', 'control-events', 'events.json'), 'utf8')) as {
  valid: ReadonlyArray<{ name: string; event: unknown }>;
  invalid: ReadonlyArray<{ name: string; reason: string; event: unknown }>;
  status: Record<'local_required_ok' | 'degraded' | 'off' | 'writer_conflict', {
    mode: string; local: string; mutationReady: boolean; unsafeOverride: boolean;
    writer: { owned: boolean; conflict: boolean; ownerLanguage: string | null };
  }>;
  auditActions: string[];
  changedFields: string[];
  auditEventTypes: string[];
  terminalOutcomes: string[];
};
const USER_MANAGEMENT = JSON.parse(readFileSync(join(ROOT, 'conformance', 'vectors', 'ts-compiled', 'control-events', 'user-management.json'), 'utf8')) as {
  valid: ReadonlyArray<{ name: string; event: { actor: Record<string, unknown>; data: Record<string, unknown> } }>;
  invalid: ReadonlyArray<{ name: string; reason: string; event: unknown }>;
  vocabulary: Record<string, unknown>;
  idPatterns: Record<string, string>;
};
interface SchemaNode {
  enum?: string[];
  oneOf?: SchemaNode[];
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  pattern?: string;
}
const SCHEMA = JSON.parse(readFileSync(join(ROOT, 'conformance', 'schemas', 'ts-compiled', 'control-events', 'control-event.schema.json'), 'utf8')) as {
  additionalProperties: boolean;
  properties: Record<string, SchemaNode>;
};

describe('control-event conformance vectors', () => {
  it('every valid golden passes the validator', () => {
    for (const c of GOLDEN.valid) {
      const r = validateControlEvent(c.event);
      assert.ok(r.ok, `${c.name} should be valid: ${r.errors.join('; ')}`);
    }
  });

  it('admits the dedicated operator strategy audit resource in the schema and validator', () => {
    const event = { ...GOLDEN.valid[0]!.event as Record<string, unknown>, resource: { type: 'model_group_strategy', id: 'measured' } };
    assert.equal(validateControlEvent(event).ok, true);
    const resource = SCHEMA.properties['resource'] as unknown as { properties: { type: { enum: string[] } } };
    assert.ok(resource.properties.type.enum.includes('model_group_strategy'));
    assert.equal(resource.properties.type.enum.includes('unknown_strategy'), false);
  });

  it('every invalid golden is rejected, with a documented reason', () => {
    for (const c of GOLDEN.invalid) {
      const r = validateControlEvent(c.event);
      assert.ok(!r.ok, `${c.name} should be rejected`);
      assert.ok(c.reason.length > 0, `${c.name} documents a reason`);
    }
  });

  it('the forbidden-data-key golden leaks a sentinel key the guard catches', () => {
    const leaky = GOLDEN.invalid.find((c) => c.name === 'forbidden-data-key-headers');
    assert.ok(leaky, 'forbidden-key negative present');
    const data = (leaky!.event as { data: unknown }).data;
    assert.ok(findForbiddenDataKey(data) !== null, 'nested forbidden key detected');
  });

  it('schema is a strict allowlist with a data oneOf', () => {
    assert.equal(SCHEMA.additionalProperties, false, 'envelope rejects unknown keys');
    assert.ok(Array.isArray(SCHEMA.properties.data?.oneOf), 'data is a discriminated oneOf');
  });

  // Drift guard: the generated schema's enums are BUILT from the TS const arrays,
  // so they must be identical — this catches any accidental divergence.
  it('schema enums match the shipped TS enums exactly', () => {
    assert.deepEqual(SCHEMA.properties.eventType?.enum, [...CONTROL_EVENT_TYPES]);
    assert.deepEqual(SCHEMA.properties.category?.enum, [...CONTROL_EVENT_CATEGORIES]);
    assert.deepEqual(SCHEMA.properties.severity?.enum, [...CONTROL_EVENT_SEVERITIES]);
    assert.deepEqual(SCHEMA.properties.source?.enum, [...CONTROL_EVENT_SOURCES]);
  });

  // Every enum site in the schema carries the whole vocabulary, User
  // Management's blocks included: the actor, the resource type, and the action
  // and changed fields of the three change variants.
  it('every schema enum site carries the full vocabulary', () => {
    const actor = SCHEMA.properties.actor?.properties;
    assert.deepEqual(actor?.kind?.enum, [...CONTROL_ACTOR_KINDS]);
    assert.deepEqual(actor?.authMethod?.enum, [...CONTROL_AUTH_METHODS]);
    assert.equal(actor?.credentialId?.pattern, CONTROL_CREDENTIAL_ID_PATTERN.source);
    assert.deepEqual(SCHEMA.properties.resource?.properties?.type?.enum, [...CONTROL_RESOURCE_TYPES]);
    const variants = SCHEMA.properties.data?.oneOf ?? [];
    const actionSites = variants.filter((variant) => variant.properties?.action !== undefined);
    assert.equal(actionSites.length, 3, 'requested, completed and reconciled');
    for (const variant of actionSites) assert.deepEqual(variant.properties?.action?.enum, [...CONTROL_AUDIT_ACTIONS]);
    const fieldSites = variants.filter((variant) => variant.properties?.changedFields !== undefined);
    assert.equal(fieldSites.length, 2, 'requested and completed');
    for (const variant of fieldSites) assert.deepEqual(variant.properties?.changedFields?.items?.enum, [...CONTROL_CHANGED_FIELDS]);
    const readSensitive = variants.find((variant) => variant.properties?.resourceType !== undefined);
    assert.deepEqual(readSensitive?.properties?.resourceType?.enum, [...CONTROL_RESOURCE_TYPES]);
    const signIn = variants.find((variant) => variant.properties?.method !== undefined);
    assert.deepEqual(signIn?.properties?.method?.enum, [...CONTROL_AUTH_SUCCEEDED_METHODS]);
    const denied = variants.find((variant) => variant.properties?.routeTemplate !== undefined);
    assert.equal(denied?.properties?.routeTemplate?.pattern, CONTROL_ROUTE_TEMPLATE_PATTERN.source);
    assert.equal(denied?.properties?.reasonCode?.pattern, CONTROL_REASON_CODE_PATTERN.source);
  });

  // ts-compiled events.json keeps the core vocabulary; User Management's is in
  // user-management.json, and the ports read the frozen control-events/events.json.
  it('events.json publishes the core vocabulary', () => {
    assert.deepEqual(GOLDEN.auditActions, [...CONTROL_CORE_VOCABULARY.actions]);
    assert.deepEqual(GOLDEN.changedFields, [...CONTROL_CORE_VOCABULARY.changedFields]);
    assert.deepEqual(GOLDEN.auditEventTypes, [...CONTROL_CORE_VOCABULARY.auditEventTypes]);
    assert.deepEqual(GOLDEN.terminalOutcomes, [...CONTROL_TERMINAL_OUTCOMES]);
    assert.equal(GOLDEN.valid.length, 15);
    assert.equal(GOLDEN.invalid.length, 6);
  });

  it('the exact core audit-action enum is pinned', () => {
    assert.deepEqual([...CONTROL_CORE_VOCABULARY.actions], [
      'provider.create', 'provider.update', 'provider.enable', 'provider.disable', 'provider.delete',
      'compiled_group.create', 'compiled_group.enable', 'compiled_group.disable', 'compiled_group.update', 'compiled_group.delete',
      'gateway.upgrade.request', 'catalogue.release.apply', 'catalogue.release.rollback',
      'credential.set', 'credential.rotate', 'credential.delete',
      'virtual_key.create', 'virtual_key.delete',
      'observability.enable', 'observability.disable', 'config.initialize',
      'master_key.rotate',
    ]);
    assert.deepEqual([...CONTROL_TERMINAL_OUTCOMES], ['committed', 'rejected', 'failed', 'partial', 'cancelled']);
    assert.deepEqual([...CONTROL_CORE_VOCABULARY.changedFields], [
      'enabled', 'modelId', 'originId', 'credentialBindingId', 'allowedModelIds', 'compiledAuthoring', 'adminConfiguration', 'virtualKeys', 'observabilityEnabled',
      'masterKeyVerifier',
    ]);
    assert.deepEqual(CONTROL_AUDIT_ACTIONS.slice(0, CONTROL_CORE_VOCABULARY.actions.length), [...CONTROL_CORE_VOCABULARY.actions], 'the core leads the closed enum');
  });

  it('every master-key actor in the core golden carries a fingerprint', () => {
    for (const c of GOLDEN.valid) {
      const actor = (c.event as { actor: { kind: string; id: string | null } }).actor;
      if (actor.kind === 'master_key' && actor.id !== null) assert.match(actor.id, CONTROL_FINGERPRINT_ID_PATTERN, c.name);
    }
  });

  // The rotate golden exists to pin ONE property the ports cannot infer
  // from the enum alone: `revisionInput` elides `masterKeyVerifier` from the
  // config digest in all three languages, so a rotate's before and candidate
  // revisions are IDENTICAL. `changedFields` is therefore the only in-event
  // signal that anything changed — and a port that "fixed" the coincidence by
  // hashing the verifier would put credential-derived material into an event
  // that travels. Both halves are asserted here so neither can drift silently.
  it('the master-key rotate golden carries coinciding revisions and a secret-free resource', () => {
    const rotate = GOLDEN.valid.find((c) => c.name === 'change-completed-committed-master-key-rotate');
    assert.ok(rotate, 'the rotate golden is present');
    const event = rotate.event as {
      resource: { type: string; id: string };
      revisions: { before?: string; candidate?: string };
      data: { action: string; outcome: string; changedFields?: string[] };
    };
    assert.equal(event.data.action, 'master_key.rotate');
    assert.equal(event.data.outcome, 'committed');
    assert.deepEqual(event.data.changedFields, ['masterKeyVerifier']);
    assert.deepEqual(event.resource, { type: 'master_key', id: 'server.masterKeyVerifier' });
    assert.ok(event.revisions.before !== undefined && event.revisions.candidate !== undefined, 'both revisions present');
    assert.equal(event.revisions.before, event.revisions.candidate, 'a rotate cannot move the revision hash');
  });

  it('control-status golden covers the three banner states with the right invariants', () => {
    // OFF is an unsafe operator override: no mutations, banner shown.
    assert.equal(GOLDEN.status.off.mode, 'off');
    assert.equal(GOLDEN.status.off.unsafeOverride, true);
    assert.equal(GOLDEN.status.off.mutationReady, false);
    // Degraded journal in local-required: mutations read-only, not an unsafe override.
    assert.equal(GOLDEN.status.degraded.local, 'degraded');
    assert.equal(GOLDEN.status.degraded.mutationReady, false);
    assert.equal(GOLDEN.status.degraded.unsafeOverride, false);
    // Healthy: mutations accepted and this process owns the single-writer lock.
    assert.equal(GOLDEN.status.local_required_ok.mutationReady, true);
    assert.equal(GOLDEN.status.local_required_ok.local, 'on');
    assert.equal(GOLDEN.status.local_required_ok.writer.owned, true);
    // Single-writer conflict: another live process owns the store → mutations refused.
    const c = GOLDEN.status.writer_conflict;
    assert.equal(c.writer.owned, false);
    assert.equal(c.writer.conflict, true);
    assert.equal(c.mutationReady, false);
    assert.equal(c.local, 'on', 'reads still served during a writer conflict');
    assert.equal(c.writer.ownerLanguage, 'rust', 'owner identity surfaced (cross-language)');
  });

  it('the privacy sentinel forbids body/argv/headers/prompt/response/config/attributes', () => {
    for (const k of ['body', 'argv', 'headers', 'prompt', 'response', 'config', 'attributes', 'messages', 'token', 'secret']) {
      assert.ok(FORBIDDEN_DATA_KEYS.includes(k), `${k} is forbidden`);
    }
  });
});

describe('user-management control-event vectors', () => {
  it('every valid golden passes the validator', () => {
    for (const c of USER_MANAGEMENT.valid) {
      const r = validateControlEvent(c.event);
      assert.ok(r.ok, `${c.name} should be valid: ${r.errors.join('; ')}`);
    }
  });

  it('every invalid golden is rejected, with a documented reason', () => {
    for (const c of USER_MANAGEMENT.invalid) {
      const r = validateControlEvent(c.event);
      assert.ok(!r.ok, `${c.name} should be rejected`);
      assert.ok(c.reason.length > 0, `${c.name} documents a reason`);
    }
  });

  it('covers the new actors, and a key and a workspace action', () => {
    const actors = USER_MANAGEMENT.valid.map((c) => c.event.actor);
    assert.ok(actors.some((actor) => actor.kind === 'management_key'), 'a management-key actor');
    assert.ok(actors.some((actor) => actor.kind === 'user' && actor.authMethod === 'session' && typeof actor.credentialId === 'string'), 'a user session with its credential');
    assert.ok(actors.some((actor) => actor.kind === 'user' && actor.authMethod === 'bearer' && typeof actor.credentialId === 'string'), 'a personal token');
    const declared: readonly string[] = USER_MANAGEMENT_VOCABULARY.actions;
    const actions = USER_MANAGEMENT.valid.map((c) => String(c.event.data.action)).filter((action) => declared.includes(action));
    assert.ok(actions.some((action) => /^(inference|management)_key\./.test(action)), 'a key action');
    assert.ok(actions.some((action) => action.startsWith('workspace.')), 'a workspace action');
  });

  it('publishes the vocabulary and id patterns the validator uses', () => {
    assert.deepEqual(USER_MANAGEMENT.vocabulary, JSON.parse(JSON.stringify({
      actorKinds: USER_MANAGEMENT_VOCABULARY.actorKinds,
      authMethods: USER_MANAGEMENT_VOCABULARY.authMethods,
      auditEventTypes: USER_MANAGEMENT_VOCABULARY.auditEventTypes,
      authSucceededMethods: CONTROL_AUTH_SUCCEEDED_METHODS,
      sessionRevokedReasons: CONTROL_SESSION_REVOKED_REASONS,
      approvalOperations: CONTROL_APPROVAL_OPERATIONS,
      approvalOutcomes: CONTROL_APPROVAL_OUTCOMES,
      resourceTypes: USER_MANAGEMENT_VOCABULARY.resourceTypes,
      actions: USER_MANAGEMENT_VOCABULARY.actions,
      changedFields: USER_MANAGEMENT_VOCABULARY.changedFields,
    })));
    assert.deepEqual(USER_MANAGEMENT.idPatterns, {
      managementKeyId: CONTROL_KEY_ID_PATTERN.source,
      userId: CONTROL_USER_ID_PATTERN.source,
      sessionId: CONTROL_SESSION_ID_PATTERN.source,
      workspaceId: CONTROL_WORKSPACE_ID_PATTERN.source,
      stagedChangeId: CONTROL_STAGED_CHANGE_ID_PATTERN.source,
      credentialId: CONTROL_CREDENTIAL_ID_PATTERN.source,
      fingerprint: CONTROL_FINGERPRINT_ID_PATTERN.source,
    });
  });

  it('keeps an email out of every sign-in and actor', () => {
    const leaky = USER_MANAGEMENT.invalid.filter((c) => c.name.includes('email'));
    assert.equal(leaky.length, 3);
    for (const c of USER_MANAGEMENT.invalid) assert.ok(!validateControlEvent(c.event).ok, c.name);
  });
});
