import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ProviderError, type ChatRequest, type RequestContext } from '@tokedex/core';
import { lmStudio, ollama } from './index.js';

// The delegation negative, pinned by BEHAVIOUR rather than by wiring.
//
// The layer-2 coverage table records these presets as `N/A — covered
// transitively`, on the strength of reading that `ollama()` and `lmStudio()`
// hand their `apiKey` to `openAiCompatible` and define no error builders of
// their own. Both halves are true today. Only the FIRST was checked — the
// existing `lm-studio-ollama.test.ts` asserts that an `Authorization` header
// appears when `apiKey` is set, which is the pass-through and not the scrub.
// QA's ledger calls that HALF PINNED. This file is the other half.
//
// WHY NOT ASSERT THE WIRING. "`ollama` passes `apiKey` into `openAiCompatible`"
// is a claim about how the code is spelled. A refactor can satisfy that
// assertion and still add an unscrubbed error builder — or drop the delegation
// entirely while some other line keeps the field assignment alive. The coverage
// table would go on saying N/A, which is worse than an unpinned claim because it
// reads as verified.
//
// SO ASSERT THE BEHAVIOUR: drive the preset at an upstream that rejects while
// QUOTING the credential, and require the credential to be absent from the
// resulting error. That fails the moment anyone introduces an error path that
// does not scrub, however the delegation is spelled — and it keeps passing
// through any refactor that preserves the property, which is the only thing the
// table is actually claiming.
//
// MUTATION-PROVEN, and the comparison is the point. Removing the delegate's
// single scrub call — `redactSecret(…, apiKey)` at the `message:` field of
// `httpError` in `openai-compatible.ts` — while leaving every line of the
// delegation wiring byte-identical:
//
//   this file                    2 pass → 0 pass, 2 FAIL, credential visible
//   lm-studio-ollama.test.ts     9 pass → 9 pass (unchanged)
//
// That second row is the half-pin QA's ledger describes, measured rather than
// argued: the Authorization pass-through assertions cannot observe the scrub at
// all. A wiring test would have stayed green through exactly the change this
// file exists to catch.
//
// ⚠️ IF YOU RE-RUN THAT MUTATION, REBUILD BEFORE BELIEVING THE RESULT.
// `@tokedex/local-llm` imports `@tokedex/openai-compatible` through its
// package `exports`, which resolve to `dist/`, NOT `src/`. Editing the
// delegate's SOURCE and re-running these tests leaves them GREEN, because the
// mutation is not in the artifact under execution — the first attempt at this
// proof did exactly that and read as "the test does not discriminate". Run
// `pnpm build:refs` after mutating, and confirm the marker is in
// `openai-compatible/dist/openai-compatible.js` before trusting either outcome.
// Proving an edit landed on disk is NOT proving it landed in what ran.

const API_KEY = 'local-proxy-token-SENTINEL-9931';
// GUARD SHAPE 2 — a bystander planted at a REDACTION site, asserted to SURVIVE.
// (The "GUARD SHAPE n" label names one of four deliberately non-uniform guard
// shapes and adds no assertion.)
//
// Its OPPOSITE number is GUARD SHAPE 1 in
// `providers/anthropic/src/stream-credential-scrub.test.ts`, where a token of the
// same kind must VANISH because that site DROPS rather than redacts. The two are
// deliberately contradictory and must not be made to agree — see the note at the
// survival assertion below.
//
// A non-secret token in the SAME upstream prose. It must SURVIVE — that is what
// distinguishes exact-value removal from a regex eating anything key-shaped.
//
// It is also the assertion that catches a test pointed at the wrong object.
// A PRESENCE check fails loudly when you are inspecting something other than the
// provider's rejection; the credential-ABSENCE check passes silently there,
// because the key is not in an unrelated TypeError either. Python hit precisely
// that on this task.
const BYSTANDER = 'request-id-abc123';

const request: ChatRequest = {
  model: 'qwen2.5-coder-7b-instruct',
  messages: [{ role: 'user', content: 'Hi' }],
};
const context: RequestContext = { signal: new AbortController().signal };

/** A 401 whose body quotes the credential back at us — the classic BYOK leak. */
const rejectingFetch: typeof fetch = async () =>
  new Response(
    JSON.stringify({
      error: {
        message: `Incorrect API key provided: ${API_KEY}. Trace ${BYSTANDER}.`,
        type: 'invalid_request_error',
        code: 'invalid_api_key',
      },
    }),
    { status: 401, headers: { 'Content-Type': 'application/json' } }
  );

async function rejectionFrom(provider: { chat: (r: ChatRequest, c: RequestContext) => Promise<unknown> }) {
  try {
    await provider.chat(request, context);
  } catch (err) {
    return err;
  }
  return undefined;
}

function assertScrubbed(label: string, err: unknown): void {
  // ESTABLISH WHAT WE CAUGHT BEFORE INSPECTING IT. Not a broad `catch`-and-assert:
  // a construction error thrown before the provider is ever called would satisfy
  // every credential-absence assertion below and report green. So pin the type,
  // then the status, then the contents — in that order.
  assert.ok(err instanceof ProviderError, `${label}: expected a ProviderError, got ${String(err)}`);
  assert.equal(err.data.kind, 'Provider');
  assert.equal(err.data.statusCode, 401, `${label}: this must be the upstream's 401, not some earlier failure`);

  const serialized = JSON.stringify(err.data);
  for (const [surface, text] of [
    ['message', err.message],
    ['serialized data', serialized],
  ] as const) {
    assert.equal(
      text.includes(API_KEY),
      false,
      `${label}: the credential survived into the error ${surface} — this preset has an error path that does ` +
        `not scrub, so its \`N/A — covered transitively\` row in the layer-2 table is wrong: ${text}`
    );
  }

  // The bystander SURVIVES: this is an HTTP-error site, where the surrounding
  // prose is ours to keep and exact-value removal is the mechanism. (At the
  // MID-STREAM sites the opposite is asserted — the whole detail is dropped.
  // The two are deliberately contradictory; harmonising them erases the
  // distinction between redacting and dropping.)
  assert.equal(
    err.message.includes(BYSTANDER),
    true,
    `${label}: bystander text was removed too — that is pattern matching, not exact-value removal: ${err.message}`
  );
}

describe('the delegating presets inherit their delegate’s credential scrub', () => {
  it('ollama: the credential does not survive into a 401 that quoted it', async () => {
    const provider = ollama({ baseUrl: 'http://local.invalid', apiKey: API_KEY, fetch: rejectingFetch });
    assertScrubbed('ollama', await rejectionFrom(provider));
  });

  it('lm-studio: the credential does not survive into a 401 that quoted it', async () => {
    const provider = lmStudio({ baseUrl: 'http://local.invalid', apiKey: API_KEY, fetch: rejectingFetch });
    assertScrubbed('lm-studio', await rejectionFrom(provider));
  });
});
