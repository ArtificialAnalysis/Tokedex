import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { AccessApiError, CONTROL_ERROR_CODES } from './errors.js';

describe('control error registry', () => {
  it('derives the status from the code', () => {
    assert.equal(new AccessApiError('permission_denied', 'no').status, 403);
    assert.equal(new AccessApiError('key_revoked', 'no').status, 409);
    assert.equal(new AccessApiError('misdirected_request', 'no').status, 421);
    assert.equal(new AccessApiError('workspace_archived', 'no').status, 409);
    for (const [code, spec] of Object.entries(CONTROL_ERROR_CODES)) {
      assert.match(code, /^[a-z][a-z0-9_]*$/);
      assert.ok(spec.status >= 400 && spec.status < 600, code);
    }
    assert.throws(() => new AccessApiError('unregistered_code' as never, 'x'), /unregistered/);
  });

  it('serialises in the control plane\'s envelope without letting extras override it', () => {
    const error = new AccessApiError('permission_denied', 'needs users.manage', {
      permission: 'users.manage',
      extra: { code: 'forged', currentRevision: 7 },
    });
    assert.deepEqual(error.toBody(), {
      error: { currentRevision: 7, message: 'needs users.manage', type: 'invalid_request_error', code: 'permission_denied', permission: 'users.manage' },
    });
    assert.equal(new AccessApiError('too_many_attempts', 'slow down').toBody().error.type, 'rate_limit_error');
    assert.equal(new AccessApiError('access_store_unavailable', 'down').toBody().error.type, 'api_error');
  });

  it('answers Add to Slack\'s refusals with their own statuses: an expired round trip is gone, and Slack\'s refusal a bad gateway', () => {
    assert.deepEqual(
      ['slack_install_unavailable', 'slack_app_not_connected', 'slack_app_changed', 'slack_install_expired', 'slack_install_failed'].map((code) => [code, CONTROL_ERROR_CODES[code as keyof typeof CONTROL_ERROR_CODES].status]),
      [['slack_install_unavailable', 409], ['slack_app_not_connected', 409], ['slack_app_changed', 409], ['slack_install_expired', 410], ['slack_install_failed', 502]],
    );
    assert.equal(new AccessApiError('slack_install_failed', 'Slack refused it', { extra: { reason: 'refused' } }).toBody().error.type, 'api_error');
    assert.match(CONTROL_ERROR_CODES.secret_storage_unavailable.description, /alert secrets/, 'a channel\'s URL and the Slack app\'s secret alike');
  });


});
