// A report sums amounts across every spend scope its reader reaches before it
// shows them, so it shows them raw only when every scope is raw.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { RAW_MONEY } from './contract/index.js';
import { combinedMoney } from './observability-access.js';

describe('money across a reader\'s scopes', () => {

  it('never shows anything beside a hidden scope', () => {
    assert.deepEqual(combinedMoney([RAW_MONEY, { mode: 'hidden' }]), { mode: 'hidden' });
    assert.deepEqual(combinedMoney([{ mode: 'hidden' }, RAW_MONEY]), { mode: 'hidden' });
  });

  it('hides amounts when no scope is reached', () => {
    assert.deepEqual(combinedMoney([]), { mode: 'hidden' });
  });
});
