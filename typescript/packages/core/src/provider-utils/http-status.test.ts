import assert from 'node:assert/strict';
import { test } from 'vitest';
import { isRetainedRedirect } from '@tokedex/core/provider-utils';

test('the public retained-redirect predicate includes exactly HTTP 300 through 399', () => {
  for (let status = 0; status <= 599; status++) {
    assert.equal(isRetainedRedirect(status), status >= 300 && status <= 399, String(status));
  }
});
