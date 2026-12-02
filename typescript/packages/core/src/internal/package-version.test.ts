import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import { PACKAGE_VERSION } from './package-version.js';
import { USER_AGENT } from './run-call.js';

test('the development user agent uses the package version', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(PACKAGE_VERSION, manifest.version);
  assert.equal(USER_AGENT, `tokedex/${manifest.version}`);
});
