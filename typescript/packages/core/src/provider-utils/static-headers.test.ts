import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ConfigurationError } from '../errors.js';
import { snapshotHeaders } from './index.js';

describe('snapshotHeaders', () => {
  it('copies headers as fetch sends them, without the reserved names', () => {
    const input: Record<string, string> = { 'X-Custom': ' padded-value\n', Authorization: 'Bearer caller' };
    const snapshot = snapshotHeaders('test', input, ['authorization']);
    input['X-Custom'] = 'mutated';
    assert.deepEqual(snapshot.headers, { 'x-custom': 'padded-value' });
    assert.deepEqual(snapshot.secrets, ['padded-value']);
    assert.ok(Object.isFrozen(snapshot.headers));
  });

  it('refuses invalid headers as configuration', () => {
    assert.throws(
      () => snapshotHeaders('test', { 'bad name': 'v' }),
      (error: unknown) => error instanceof ConfigurationError && error.message === 'test(): headers must be valid HTTP headers',
    );
  });
});
