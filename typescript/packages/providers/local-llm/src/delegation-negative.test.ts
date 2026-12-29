import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ProviderError, type ChatRequest, type RequestContext } from '@tokedex/core';
import { lmStudio, ollama } from './index.js';

// The delegation negative, pinned by BEHAVIOUR rather than by wiring.
//
// `ollama()` and `lmStudio()` hand their `apiKey` to `openAiCompatible` and
// define no error builders of their own. A test of that wiring would stay green
// if a refactor added an error builder that does not scrub. So drive the preset
// at an upstream that rejects while QUOTING the credential, and require the
// credential to be absent from the resulting error.
//
// To check this test by breaking the delegate's scrub, run `pnpm build:refs`
// after the edit: `@tokedex/openai-compatible` resolves to `dist/`, so an edit
// to its source alone leaves these tests green.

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
// because the key is not in an unrelated TypeError either.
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
