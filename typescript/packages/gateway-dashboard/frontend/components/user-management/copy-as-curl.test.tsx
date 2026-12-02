// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { controlRequests, sessionOnly } from '../../../src/user-management/shared.js';
import { CopyAsCurl } from './copy-as-curl.js';

describe('Copy as curl', () => {
  const page = globalThis as { window?: unknown };
  beforeAll(() => {
    page.window = { location: { origin: 'http://gateway.test' } };
  });
  afterAll(() => {
    delete page.window;
  });


  it('offers no command for a change only a signed-in session may make, which every key is refused', () => {
    for (const spec of [controlRequests.updateIdentitySettings({ sessionIdleMinutes: 45 }), controlRequests.createManagementKey({ name: 'cli', personal: true, preset: 'viewer', expiry: { expiresIn: '30d' } }), sessionOnly(controlRequests.renameUser('usr_bob', 'Bob Baker'))]) {
      const html = renderToStaticMarkup(<CopyAsCurl spec={spec} />);
      assert.equal(html, '', spec.url);
    }
  });
});
