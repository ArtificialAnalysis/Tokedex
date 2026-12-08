// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CredentialNotice } from './credential-notice.js';

it('marks a key ignored beside a principal with a warning button its tip describes, and leaves the principal\'s row plain', () => {
  const ignored = 'Not used: OPENAI_WORKLOAD_IDENTITY is set and takes precedence. Remove this key.';
  const openai = { providers: ['openai'], providerInfo: [{ id: 'openai', displayName: 'OpenAI', apiKeyUrl: null }] };
  const html = renderToStaticMarkup(<CredentialNotice binding={{ name: 'OPENAI_API_KEY', source: 'environment', ...openai, warning: ignored, ignored: { by: 'OPENAI_WORKLOAD_IDENTITY', what: 'key' } }} />);
  const button = /<button type="button" class="tip-toggle" aria-label="Warning" aria-describedby="([^"]+)">/u.exec(html);
  assert.ok(button !== null, html);
  assert.ok(html.includes(`<span id="${button[1]}" role="tooltip" class="tip" hidden="">${ignored}</span>`), html);
  assert.equal(renderToStaticMarkup(<CredentialNotice binding={{ name: 'OPENAI_WORKLOAD_IDENTITY', source: 'environment', ...openai }} />), '');
});
