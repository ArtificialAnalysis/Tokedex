/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NativeBatchCapabilities } from './native-batch-capabilities.js';

it('shows supported operations, readiness, and actionable Batch unavailability without job controls', () => {
  const html = renderToStaticMarkup(<NativeBatchCapabilities capabilities={[
    { operation: 'chat.completions', status: 'supported', available: true },
    { operation: 'responses', status: 'unverified', available: false, unavailableReason: 'unverified' },
    { operation: 'messages', status: 'supported', available: false, unavailableReason: 'credentials-unavailable' },
  ]} />);
  assert.match(html, /chat.completions.*supported.*ready/u);
  assert.match(html, /responses.*unverified.*has not been verified/u);
  assert.match(html, /messages.*provider credentials are unavailable/u);
  assert.doesNotMatch(html, /<button|<input|<select/u);
  assert.match(renderToStaticMarkup(<NativeBatchCapabilities />), /Unavailable on this route/u);
});
