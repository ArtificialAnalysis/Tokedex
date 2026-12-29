import tsParser from '@typescript-eslint/parser';
import { RuleTester } from 'eslint';
import { test } from 'vitest';
import rule from './fetch-declares-redirect.js';

const ruleTester = new RuleTester({ languageOptions: { parser: tsParser, ecmaVersion: 'latest', sourceType: 'module' } });

test('flags a request that leaves its redirects to the default', () => {
  ruleTester.run('fetch-declares-redirect', rule, {
    valid: [
      "await fetch(url, { method: 'POST', redirect: 'manual' });",
      "await fetchImpl(url, { redirect: 'error', signal });",
      // A wrapper passes its caller's options on.
      'const send = (input, init) => fetch(input, init);',
      'const send = (url, init) => undiciFetch(url, { ...(init as Init), dispatcher });',
      "await fetch('/version', { signal });",
      // Neither sends a request.
      'await app.fetch(request);',
      'await store.fetch(replicaId, at);',
    ],
    invalid: [
      { code: "await fetch(url, { method: 'POST', body });", errors: [{ messageId: 'missing' }] },
      { code: 'await fetch(`https://${host}/v1`);', errors: [{ messageId: 'missing' }] },
      { code: 'await fetchImpl(url, { headers, signal });', errors: [{ messageId: 'missing' }] },
      { code: 'await globalThis.fetch(url, { headers });', errors: [{ messageId: 'missing' }] },
      { code: 'class A { #fetch; send() { return this.#fetch(url, { headers }); } }', errors: [{ messageId: 'missing' }] },
      { code: 'await documentFetch(url, { ...common, signal });', errors: [{ messageId: 'missing' }] },
      { code: 'await config.fetch(config.endpoint, { body });', errors: [{ messageId: 'missing' }] },
    ],
  });
});
