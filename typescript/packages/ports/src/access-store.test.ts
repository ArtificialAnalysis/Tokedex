import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  AccessRecordConflictError,
  AccessUniqueConflictError,
  SpendAmountError,
} from './index.js';

// Callers branch on these with `instanceof` and read their fields to decide
// between retrying, answering 409 and failing closed, so every adapter must
// throw these classes and not look-alikes.
describe('access and spend port errors', () => {
  it('carry the record and unique key their callers act on', () => {
    const conflict = new AccessRecordConflictError('access/user/usr_1');
    assert.ok(conflict instanceof Error);
    assert.equal(conflict.name, 'AccessRecordConflictError');
    assert.equal(conflict.record, 'access/user/usr_1');

    const unique = new AccessUniqueConflictError('identity', 'user', 'email:priya@example.test');
    assert.equal(unique.uniqueKey, 'email:priya@example.test');
    assert.doesNotMatch(unique.message, /priya/, 'the message never echoes the unique value');
  });


  it('reject amounts as range errors naming the settlement', () => {
    const amount = new SpendAmountError('req_1:0', 'cost is not a safe integer');
    assert.ok(amount instanceof RangeError);
    assert.equal(amount.settlementId, 'req_1:0');
    assert.match(amount.message, /^settlement req_1:0: /);
  });
});
