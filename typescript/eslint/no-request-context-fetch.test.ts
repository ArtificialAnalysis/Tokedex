import { test } from 'vitest';
import { RuleTester } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import rule from './no-request-context-fetch.js';

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tsParser,
    ecmaVersion: 'latest',
    sourceType: 'module',
  },
});

test('flags a fetch property on named and fresh request-context literals', () => {
  ruleTester.run('no-request-context-fetch', rule, {
    valid: [
      'const ctx = { signal };',
      'const ctx = { signal, timeoutMs: 5_000 };',
      // Factory injection is the supported pattern and must stay legal.
      'const provider = openai({ apiKey, fetch: fakeFetch });',
      'const provider = openai({ apiKey, fetch });',
      // A fetch property on a non-context object is unrelated.
      'const clientOptions = { fetch };',
      'const results = { fetch: 1, other: 2 };',
      'fetch("https://example.com");',
      'const ctx = { signal }; provider.chat(req, ctx);',
      'provider.chat(req, { signal });',
      'provider.stream(req, { signal, timeoutMs: 100 });',
      'ctx.timeoutMs = 5;',
      'options.fetch = stub;',
      'const makeCtx = (): RequestContext => ({ signal });',
      // Computed keys are out of scope — nothing this rule can know statically.
      'const ctx = { signal, ["fe" + "tch"]: stub };',
      // Resolution through a call argument is scoped to context-taking methods
      // and to the variable actually passed.
      'const opts = { fetch }; client.send(req, opts);',
      'const opts = { fetch }; provider.chat(req, other);',
      // The first argument is the request, not the context.
      'provider.chat({ fetch }, ctxLike);',
    ],
    invalid: [
      {
        // The escape the tombstone existed for: a named literal is never
        // excess-property-checked, so only this rule stands between a
        // resurrected ctx.fetch and live provider traffic from tests.
        code: 'const ctx = { signal, fetch }; provider.chat(req, ctx);',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'const ctx = { signal, fetch: myFetch };',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'const context = { signal, fetch };',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'const requestCtx = { signal, fetch: stub };',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'const contextWithFetch = { signal, fetch: stub };',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'const ctx: RequestContext = { signal, fetch: stub };',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'const anything: RequestContext = { signal, fetch: stub };',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'const c = { signal, fetch: stub } as RequestContext;',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'const c = { signal, fetch: stub } satisfies RequestContext;',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'provider.chat(req, { signal, fetch });',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'provider.stream(req, { signal, fetch: stub });',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'provider.chat(req, { ...ctx, fetch: stub });',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        // What the tombstone caught by type and the name heuristic alone does
        // not: a context bound under a name that looks nothing like a context.
        code: 'const opts = { signal, fetch }; provider.chat(req, opts);',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'const opts = { signal, fetch: stub }; provider.stream(req, opts);',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        // Destructured off the client, as the provider tests call it.
        code: 'const opts = { signal, fetch }; stream(request, opts);',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'chat(request, { signal, fetch });',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'ctx.fetch = stub;',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'requestContext.fetch = stub;',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'const ctx = { signal, "fetch": stub };',
        errors: [{ messageId: 'noCtxFetch' }],
      },
      {
        code: 'const ctx = { signal, fetch() { return stub(); } };',
        errors: [{ messageId: 'noCtxFetch' }],
      },
    ],
  });
});
