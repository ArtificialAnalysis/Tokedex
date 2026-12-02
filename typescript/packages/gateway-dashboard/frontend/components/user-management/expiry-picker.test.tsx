/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { expiryPresets } from '../../../src/user-management/shared.js';
import { longestAllowed } from './expiry-picker.js';

test('a start the cap disallows falls back to the longest it allows, never to a day', () => {
  const now = Date.parse('2026-10-01T00:00:00.000Z');
  assert.equal(longestAllowed(expiryPresets(now, 90)), '90d');
  assert.equal(longestAllowed(expiryPresets(now, 7)), '7d');
  assert.equal(longestAllowed(expiryPresets(now)), 'never');
  assert.equal(longestAllowed(expiryPresets(now).filter((preset) => preset.id !== 'never')), '1y');
});
