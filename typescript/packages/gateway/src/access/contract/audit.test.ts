import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  CONTROL_ACTOR_KINDS,
  CONTROL_AUDIT_ACTIONS,
  CONTROL_AUDIT_EVENT_TYPES,
  CONTROL_AUTH_METHODS,
  CONTROL_CHANGED_FIELDS,
  CONTROL_CORE_VOCABULARY,
  CONTROL_CREDENTIAL_ID_PATTERN,
  CONTROL_REASON_CODE_PATTERN,
  CONTROL_RESOURCE_TYPES,
  USER_MANAGEMENT_VOCABULARY,
} from '@tokedex/gateway-dashboard/control-events';
import { AUTH_DENIED_REASON_CODES, CHANGE_REASON_CODES, USER_MANAGEMENT_AUDIT } from './audit.js';
import { isControlErrorCode } from './errors.js';
import { SIGN_IN_ERROR_CODES } from './identity.js';

describe('audit vocabulary', () => {


  it('makes the closed enums today\'s values plus User Management\'s, each value once and none redefined', () => {
    const added = USER_MANAGEMENT_VOCABULARY;
    assert.deepEqual([...CONTROL_AUDIT_ACTIONS], [...CONTROL_CORE_VOCABULARY.actions, ...added.actions]);
    assert.deepEqual([...CONTROL_RESOURCE_TYPES], [...CONTROL_CORE_VOCABULARY.resourceTypes, ...added.resourceTypes]);
    assert.deepEqual([...CONTROL_CHANGED_FIELDS], [...CONTROL_CORE_VOCABULARY.changedFields, ...added.changedFields]);
    assert.deepEqual([...CONTROL_ACTOR_KINDS], [...CONTROL_CORE_VOCABULARY.actorKinds, ...added.actorKinds]);
    assert.deepEqual([...CONTROL_AUTH_METHODS], [...CONTROL_CORE_VOCABULARY.authMethods, ...added.authMethods]);
    assert.deepEqual([...CONTROL_AUDIT_EVENT_TYPES], [...CONTROL_CORE_VOCABULARY.auditEventTypes, ...added.auditEventTypes]);
    for (const list of [CONTROL_AUDIT_ACTIONS, CONTROL_RESOURCE_TYPES, CONTROL_CHANGED_FIELDS, CONTROL_ACTOR_KINDS, CONTROL_AUTH_METHODS, CONTROL_AUDIT_EVENT_TYPES]) {
      assert.equal(new Set(list).size, list.length, 'every value appears exactly once');
    }
  });


  it('holds the identity, key and workspace vocabulary', () => {
    for (const action of ['inference_key.rotate', 'inference_key.pickup', 'management_key.create', 'user.roles_set', 'invite.create', 'invite.accept', 'session.revoke', 'budget.update', 'price_override.set', 'workspace.create', 'policy.apply']) {
      assert.ok(USER_MANAGEMENT_AUDIT.actions.includes(action), action);
    }
    assert.ok(!USER_MANAGEMENT_AUDIT.actions.includes('invite.regenerate'), 'regenerate is revoke plus create by the current actor');
  });

  it('records every sign-in failure and every gate refusal as a denial reason', () => {
    const reasons: readonly string[] = AUTH_DENIED_REASON_CODES;
    for (const code of SIGN_IN_ERROR_CODES) assert.ok(reasons.includes(code), code);
    for (const code of ['reauth_identity_mismatch', 'sso_deprovisioned', 'sso_groups_overage', 'session_required', 'reauthentication_required', 'personal_token_not_accepted', 'csrf_failed']) {
      assert.ok(reasons.includes(code), code);
    }
    assert.equal(new Set(reasons).size, reasons.length);
    for (const code of reasons) assert.ok(isControlErrorCode(code) || (SIGN_IN_ERROR_CODES as readonly string[]).includes(code), `${code} is a registered code`);
  });

  it('journals a revocation a leak report made with its own reason, in the shape every reader accepts', () => {
    assert.ok((CHANGE_REASON_CODES as readonly string[]).includes('leak_reported'));
    for (const code of CHANGE_REASON_CODES) assert.match(code, CONTROL_REASON_CODE_PATTERN);
  });

  it('names the new actor vocabulary', () => {
    assert.deepEqual([...USER_MANAGEMENT_VOCABULARY.actorKinds], ['management_key', 'user', 'identity_provider']);
    assert.deepEqual([...USER_MANAGEMENT_VOCABULARY.authMethods], ['session']);
    assert.match('ses_01J9ZX0000000000000000ABCD', CONTROL_CREDENTIAL_ID_PATTERN);
    assert.match('01J9ZX0000000000000000ABCD', CONTROL_CREDENTIAL_ID_PATTERN);
    assert.doesNotMatch('usr_01J9ZX0000000000000000ABCD', CONTROL_CREDENTIAL_ID_PATTERN);
  });
});
