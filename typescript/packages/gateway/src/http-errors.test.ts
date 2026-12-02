import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { INTERNAL_ERROR_MESSAGE, errorResponse } from './http-errors.js';

describe('the control error reply', () => {
  it('keeps a fault\'s detail for the log, out of the reply', () => {
    const logged: string[] = [];
    const detail = 'connect ECONNREFUSED db.internal.example.test:5432';
    const { status, body } = errorResponse(new Error('the store failed', { cause: new Error(detail) }), (message) => logged.push(message));

    assert.equal(status, 500);
    assert.deepEqual(body, { error: { message: INTERNAL_ERROR_MESSAGE, type: 'server_error', code: 'Internal' } });
    assert.ok(!JSON.stringify(body).includes(detail));
    assert.equal(logged.length, 1);
    assert.match(logged[0] ?? '', /the store failed/);
    assert.match(logged[0] ?? '', /db\.internal\.example\.test/);
  });

});
