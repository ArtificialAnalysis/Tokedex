// What a page catches when the control plane refuses a request: the words a
// person reads, and the code and other fields of the envelope a page acts on.
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { HttpError, controlRefusal } from './gateway.js';

describe('a refused control-plane reply', () => {
  it('keeps the fields the envelope carries beside the ones it reserves', () => {
    const body = { error: { type: 'api_error', code: 'refused', message: 'the host could not be reached', param: 'url', permission: 'settings.manage', retryAfterSeconds: 9, reason: 'unreachable', left: true } };
    const error = controlRefusal(502, JSON.stringify(body));
    assert.ok(error instanceof HttpError);
    assert.deepEqual([error.status, error.message, error.code, error.extra], [502, 'the host could not be reached', 'refused', { reason: 'unreachable', left: true }]);
  });

});
