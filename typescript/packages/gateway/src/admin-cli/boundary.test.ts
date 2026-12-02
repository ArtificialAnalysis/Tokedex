import assert from 'node:assert/strict';
import { test } from 'vitest';
import { GatewayError } from '@tokedex/engine';
import { ResultNamesCollide, adminFailure, publicFieldNames } from './boundary.js';


test('a migration history this gateway does not recognise is a configuration refusal', () => {
  const failure = adminFailure(new Error('corrupted migrations: previously executed migration 0003_synthetic is missing'));
  assert.equal(failure.kind, 'Configuration');
  assert.match(failure.message, /does not match this gateway \(corrupted migrations: previously executed migration 0003_synthetic is missing\); nothing was migrated\./u);
});

test('an error named like a pending-migration refusal without its list stays internal', () => {
  const spoof = Object.assign(new Error('synthetic'), { name: 'PendingMigrationsError', pending: [1] });
  assert.equal(adminFailure(spoof).kind, 'Internal');
  assert.deepEqual(adminFailure(new GatewayError('NotFound', 'synthetic absent')), { kind: 'NotFound', message: 'synthetic absent' });
});

test('result fields named like secrets get public names at every depth, and a rename never overwrites a field', () => {
  assert.deepEqual(publicFieldNames({
    addressKeys: [{ publicModelId: 'synthetic-model', keyIds: ['synthetic-id'] }],
    entries: [{ keyId: 'synthetic-id', allowedModels: ['synthetic-model'] }],
    limits: { sortKeys: 3 }, policy: { credentialSources: ['environment'], credentialPrefix: 'SYNTHETIC_' },
    untouched: 'keyId',
  }), {
    scopedAddresses: [{ publicModelId: 'synthetic-model', affectedIds: ['synthetic-id'] }],
    entries: [{ id: 'synthetic-id', allowedModels: ['synthetic-model'] }],
    limits: { sortCriteria: 3 }, policy: { bindingSources: ['environment'], credentialPrefix: 'SYNTHETIC_' },
    untouched: 'keyId',
  });
  assert.throws(() => publicFieldNames({ entries: [{ keyId: 'synthetic-a', id: 'synthetic-b' }] }), ResultNamesCollide);
  assert.throws(() => publicFieldNames({ id: 'synthetic-b', keyId: 'synthetic-a' }), ResultNamesCollide);
});

test('an own __proto__ field is copied as data, never set as the prototype', () => {
  const copy = publicFieldNames(JSON.parse('{"entries":[{"__proto__":{"polluted":true},"keyId":"synthetic-id"}]}')) as { entries: Array<Record<string, unknown>> };
  const [entry] = copy.entries;
  assert.equal(Object.getPrototypeOf(entry), Object.prototype);
  assert.deepEqual(Object.keys(entry!), ['__proto__', 'id']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(entry, '__proto__'), { value: { polluted: true }, enumerable: true, writable: true, configurable: true });
  assert.equal((entry as { polluted?: unknown }).polluted, undefined);
  assert.equal(JSON.stringify(copy), '{"entries":[{"__proto__":{"polluted":true},"id":"synthetic-id"}]}');
});
