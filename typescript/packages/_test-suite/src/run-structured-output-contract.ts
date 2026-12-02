import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { StructuredOutputFixtures } from './fixtures.js';
import {
  deepFreezeRequest,
  isObject,
  makeCtx,
  makeRecordingFetch,
  serveRecorded,
  type ProviderFactory,
} from './internal/helpers.js';

/**
 * Structured-output contract suite — gated on `structuredOutput`.
 *
 * Providers reach structured output by wildly different routes: OpenAI
 * (and OpenAI-compatible local hosts) emit a native `response_format`
 * with a JSON schema; Anthropic has no strict-JSON mode and instead
 * synthesizes a forced tool call, then unwraps the tool's `input` back
 * into text. The contract deliberately does NOT try to unify the wire
 * shape — it pins the two canonical guarantees `structured()` depends on:
 *
 *   1. the request's JSON schema actually reaches the wire body, and
 *   2. the response surfaces as JSON-in-text (`JSON.parse(text)` yields
 *      the object), presented as an ordinary completed turn — no leaked
 *      tool calls, `finishReason: 'stop'`.
 *
 * (2) is what lets `structured()` do `schema.parse(JSON.parse(raw.text))`
 * uniformly across providers. The request shape in (1) is provider-
 * specific and supplied per fixture, subset-matched the same way
 * `base.basicNativeRequest` is.
 */
export function runStructuredOutputContract(
  name: string,
  makeProvider: ProviderFactory,
  fixtures: StructuredOutputFixtures
): void {
  describe(`provider contract (structured output): ${name}`, () => {
    // Invariant 1: the response-format schema reaches the wire body. The
    // shape is provider-specific (response_format vs. forced tool), so we
    // subset-match against the fixture's recorded native request per
    // top-level key — extra keys the client adds aren't pinned.
    test('responseFormat schema reaches the native request body', async () => {
      const { fetch: f, calls } = makeRecordingFetch(() =>
        serveRecorded({ status: 200, body: fixtures.structuredNativeResponse })
      );
      const provider = makeProvider(f);
      await provider.chat(fixtures.structuredRequest, makeCtx());

      const bodyText = calls[0]?.bodyText;
      assert.ok(bodyText, 'expected request to have a body');
      const sentBody: unknown = JSON.parse(bodyText);
      assert.ok(isObject(sentBody), 'request body should be a JSON object');
      const expectedNative = fixtures.structuredNativeRequest;
      assert.ok(isObject(expectedNative), 'structuredNativeRequest fixture should be an object');
      for (const key of Object.keys(expectedNative)) {
        assert.deepEqual(
          sentBody[key],
          expectedNative[key],
          `structured-output wire body field "${key}" diverged from fixture`
        );
      }
    });

    // Invariant 2: structured output round-trips as JSON-in-text. This is
    // the contract `structured()` leans on — regardless of whether the
    // provider used a native schema or the tool-call hack, the caller sees
    // a plain completed turn whose `text` parses to the structured object.
    test('response surfaces structured output as JSON-parseable text', async () => {
      const { fetch: f } = makeRecordingFetch(() =>
        serveRecorded({ status: 200, body: fixtures.structuredNativeResponse })
      );
      const provider = makeProvider(f);
      const response = await provider.chat(fixtures.structuredRequest, makeCtx());

      let parsed: unknown;
      try {
        parsed = JSON.parse(response.text);
      } catch (e) {
        assert.fail(
          `response.text is not valid JSON (structured() would throw): ${e instanceof Error ? e.message : String(e)} — got ${JSON.stringify(response.text)}`
        );
      }
      assert.deepEqual(parsed, fixtures.expectedParsed, 'parsed structured output diverged from fixture');

      // The tool-call hack must be invisible to the caller: no leaked
      // tool calls, and the turn reads as a normal completion.
      assert.equal(response.toolCalls.length, 0, 'structured output must not leak tool calls to the caller');
      assert.equal(response.finishReason, 'stop', 'structured output should present as a completed turn');
    });

    // Invariant 3: the structured request is not mutated. The Anthropic
    // path builds a synthetic tools array off `responseFormat`, so this is
    // exactly where an in-place mutation could sneak in.
    test('does not mutate the input ChatRequest', async () => {
      const frozen = deepFreezeRequest(fixtures.structuredRequest);
      const originalMessageRefs = frozen.messages;
      const { fetch: f } = makeRecordingFetch(() =>
        serveRecorded({ status: 200, body: fixtures.structuredNativeResponse })
      );
      const provider = makeProvider(f);
      await provider.chat(frozen, makeCtx());
      assert.equal(frozen.messages, originalMessageRefs);
    });
  });
}
