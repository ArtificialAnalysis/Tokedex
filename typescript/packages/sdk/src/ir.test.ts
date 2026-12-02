import assert from 'node:assert/strict';
import { test } from 'vitest';
import * as sdk from './index.js';
import { emptyAuthority } from './empty-authority.fixtures.js';

test('the application facade exposes resources without core execution or compatibility aliases', () => {
  for (const name of ['ir', 'chat', 'respond', 'streamResponse', 'openai', 'anthropic', 'aaTelemetry', 'isRouterReasoningId']) {
    assert.equal(name in sdk, false, name);
  }
  const router = new sdk.Router({ authority: emptyAuthority(), credentials: {} });
  assert.equal('canonical' in router, false);
  assert.deepEqual(Object.keys(router.chat), ['completions']);
  assert.equal(typeof sdk.tokedexTelemetry, 'function');
});
