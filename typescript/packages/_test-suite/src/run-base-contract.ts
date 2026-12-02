import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatResponse } from '@tokedex/core';
import type { MethodBearingCapability, ProviderCapability } from '@tokedex/core/provider-utils';

import type { BaseFixtures } from './fixtures.js';
import {
  deepFreezeRequest,
  getRouterErrorData,
  isObject,
  makeCtx,
  makeRecordingFetch,
  serveRecorded,
  type ProviderFactory,
} from './internal/helpers.js';

// `MethodBearingCapability` imported from `@tokedex/core/provider-utils`
// — single source of truth.

const METHOD_KEY_FOR_CAP = {
  streaming: 'stream',
  cacheControlHints: 'applyCacheBreakpoints',
  contextRecovery: 'recoverFromContextOverflow',
  tokenEstimation: 'estimateInputTokens',
  emptyContentPatching: 'patchEmptyContent',
  reasoningEffortMap: 'mapReasoningEffort',
} satisfies Record<MethodBearingCapability, keyof RequiredMethodNames>;

// Narrow alias so accessing METHOD_KEY_FOR_CAP[cap] returns the right
// key literal type without an `as` cast at the call site.
interface RequiredMethodNames {
  readonly stream: true;
  readonly applyCacheBreakpoints: true;
  readonly recoverFromContextOverflow: true;
  readonly estimateInputTokens: true;
  readonly patchEmptyContent: true;
  readonly mapReasoningEffort: true;
}

const METHOD_LOOKUP: Partial<Record<ProviderCapability, keyof RequiredMethodNames>> = METHOD_KEY_FOR_CAP;

/**
 * Base contract suite — every provider runs this. Covers non-streaming
 * chat round-trip plus the closed-vocabulary error taxonomy. Capability-
 * gated invariants (vision, streaming, tool streaming) live in their own
 * `run<X>Contract` runners.
 */
export function runBaseContract(name: string, makeProvider: ProviderFactory, fixtures: BaseFixtures): void {
  describe(`provider contract (base): ${name}`, () => {
    // Invariant 1: the request encoder preserves model + message count on the wire.
    test('the request encoder preserves model and message count on the wire', async () => {
      const { fetch: f, calls } = makeRecordingFetch(() =>
        serveRecorded({ status: 200, body: fixtures.basicNativeResponse })
      );
      const provider = makeProvider(f);
      await provider.chat(fixtures.basicRequest, makeCtx());
      assert.equal(calls.length, 1);
      const bodyText = calls[0]?.bodyText;
      assert.ok(bodyText, 'expected request to have a body');
      const sentBody: unknown = JSON.parse(bodyText);
      assert.ok(isObject(sentBody), 'request body should be a JSON object');
      // Most providers carry the model in the body; some (Google) put it in
      // the URL path instead. The messages array is `messages` for OpenAI/
      // Anthropic, `contents` for Google.
      if (fixtures.modelInWireBody ?? true) {
        assert.equal(sentBody['model'], fixtures.basicRequest.model);
      }
      const messagesKey = fixtures.wireMessagesKey ?? 'messages';
      const sentMessages = sentBody[messagesKey];
      assert.ok(Array.isArray(sentMessages), `wire body should carry a "${messagesKey}" array`);
      assert.equal(sentMessages.length, fixtures.basicRequest.messages.length);
    });

    // Invariant 1b: wire body deep-matches the fixture's basicNativeRequest
    // for the keys the fixture specifies. Future fields (e.g. `stream:
    // false`) the client adds aren't fixed by the contract.
    test('the wire body matches recorded native request (subset)', async () => {
      const { fetch: f, calls } = makeRecordingFetch(() =>
        serveRecorded({ status: 200, body: fixtures.basicNativeResponse })
      );
      const provider = makeProvider(f);
      await provider.chat(fixtures.basicRequest, makeCtx());
      const bodyText = calls[0]?.bodyText;
      assert.ok(bodyText);
      const sentBody: unknown = JSON.parse(bodyText);
      assert.ok(isObject(sentBody));
      const expectedNative = fixtures.basicNativeRequest;
      assert.ok(isObject(expectedNative));
      for (const key of Object.keys(expectedNative)) {
        assert.deepEqual(sentBody[key], expectedNative[key], `wire body field "${key}" diverged from fixture`);
      }
    });

    // Invariant 2: the response decoder populates usage.inputTokens > 0 from a
    // recorded happy-path response. Non-zero assertion only — exact
    // counts shift with model/tokenizer drift.
    test('the response decoder populates usage.inputTokens > 0', async () => {
      const { fetch: f } = makeRecordingFetch(() => serveRecorded({ status: 200, body: fixtures.basicNativeResponse }));
      const provider = makeProvider(f);
      const response = await provider.chat(fixtures.basicRequest, makeCtx());
      assert.ok(response.usage.inputTokens > 0, `expected usage.inputTokens > 0, got ${response.usage.inputTokens}`);
      // If the fixture pins expected fields, verify them too.
      assertPartialResponseMatch(response, fixtures.basicExpectedResponse);
    });

    // Invariant 3: 401 body → Authentication subkind.
    test('401 body maps to Provider.Authentication', async () => {
      const { fetch: f } = makeRecordingFetch(() => serveRecorded(fixtures.auth401Response));
      const provider = makeProvider(f);
      let caught: unknown;
      try {
        await provider.chat(fixtures.basicRequest, makeCtx());
      } catch (e) {
        caught = e;
      }
      const data = getRouterErrorData(caught);
      assert.equal(data.kind, 'Provider');
      if (data.kind !== 'Provider') return;
      assert.equal(data.subkind, 'Authentication');
      assert.equal(data.statusCode, 401);
    });

    // Invariant 3b: a call past its deadline is never sent. The router checks
    // the deadline before it hands a call over, but the client's own
    // credential and serialization work can outlast it while the deadline's
    // timer cannot fire, so the client reads the time left once more.
    test('a call whose deadline has passed is never sent, and fails as Network.Timeout', async () => {
      const { fetch: f, calls } = makeRecordingFetch(() => serveRecorded({ status: 200, body: fixtures.basicNativeResponse }));
      const provider = makeProvider(f);
      let caught: unknown;
      try {
        await provider.chat(fixtures.basicRequest, { ...makeCtx(), remainingMs: () => 0 });
      } catch (e) {
        caught = e;
      }
      const data = getRouterErrorData(caught);
      assert.equal(data.kind, 'Network');
      if (data.kind !== 'Network') return;
      assert.equal(data.subkind, 'Timeout');
      assert.equal(calls.length, 0);
    });

    // Invariant 4: 429 + Retry-After → RateLimit with retryAfterMs.
    test('429 + Retry-After maps to Provider.RateLimit with retryAfterMs', async () => {
      const { fetch: f } = makeRecordingFetch(() => serveRecorded(fixtures.rateLimit429Response));
      const provider = makeProvider(f);
      let caught: unknown;
      try {
        await provider.chat(fixtures.basicRequest, makeCtx());
      } catch (e) {
        caught = e;
      }
      const data = getRouterErrorData(caught);
      assert.equal(data.kind, 'Provider');
      if (data.kind !== 'Provider') return;
      assert.equal(data.subkind, 'RateLimit');
      assert.equal(data.statusCode, 429);
      const retryAfterHeader =
        fixtures.rateLimit429Response.headers?.['Retry-After'] ??
        fixtures.rateLimit429Response.headers?.['retry-after'];
      if (retryAfterHeader !== undefined) {
        const expectedMs = Math.round(Number(retryAfterHeader) * 1000);
        assert.equal(data.retryAfterMs, expectedMs);
      }
    });

    // Invariant 5: context-overflow-shaped error maps to
    // ContextWindowExceeded.
    test('context-overflow response maps to Provider.ContextWindowExceeded', async () => {
      const { fetch: f } = makeRecordingFetch(() => serveRecorded(fixtures.contextOverflowResponse));
      const provider = makeProvider(f);
      let caught: unknown;
      try {
        await provider.chat(fixtures.basicRequest, makeCtx());
      } catch (e) {
        caught = e;
      }
      const data = getRouterErrorData(caught);
      assert.equal(data.kind, 'Provider');
      if (data.kind !== 'Provider') return;
      assert.equal(data.subkind, 'ContextWindowExceeded');
    });

    // Invariant 5b: an untyped 400 stays a bad request, whatever its prose.
    const untypedBadRequest = fixtures.untypedBadRequestResponse;
    if (untypedBadRequest !== undefined) {
      test('an untyped 400 maps to Provider.BadRequest', async () => {
        const { fetch: f } = makeRecordingFetch(() => serveRecorded(untypedBadRequest));
        const provider = makeProvider(f);
        let caught: unknown;
        try {
          await provider.chat(fixtures.basicRequest, makeCtx());
        } catch (e) {
          caught = e;
        }
        const data = getRouterErrorData(caught);
        assert.equal(data.kind, 'Provider');
        if (data.kind !== 'Provider') return;
        assert.equal(data.subkind, 'BadRequest');
        assert.equal(data.statusCode, 400);
      });
    }

    // Invariant 6: every declared capability has its required strategy
    // method. Mirror of the createRouter() backstop, asserted at the
    // provider layer so a regression is visible before any router wiring.
    test('declared capabilities have required strategy methods', () => {
      // The factory's mock fetch is unused here — we only inspect the
      // capability set + methods on the provider object.
      const provider = makeProvider(globalThis.fetch);
      for (const cap of provider.capabilities) {
        const methodKey = METHOD_LOOKUP[cap];
        if (methodKey === undefined) continue;
        const method = provider[methodKey];
        assert.equal(
          typeof method,
          'function',
          `provider "${provider.name}" declares "${cap}" but ${methodKey}() is not a function`
        );
      }
    });

    // Invariant 7: the request encoder does not mutate input. Freeze the request,
    // run a happy-path call, assert no throw + identity preserved.
    test('the request encoder does not mutate the input ChatRequest', async () => {
      const frozen = deepFreezeRequest(fixtures.basicRequest);
      const originalMessageRefs = frozen.messages;
      const { fetch: f } = makeRecordingFetch(() => serveRecorded({ status: 200, body: fixtures.basicNativeResponse }));
      const provider = makeProvider(f);
      await provider.chat(frozen, makeCtx());
      // Re-assert identity — frozen objects throw on assignment, but
      // some encoders may try push/sort which also throws. Reaching
      // this line means nothing tried to mutate.
      assert.equal(frozen.messages, originalMessageRefs);
    });
  });
}

function assertPartialResponseMatch(actual: ChatResponse, expected: Partial<ChatResponse>): void {
  if (expected.text !== undefined) assert.equal(actual.text, expected.text);
  if (expected.finishReason !== undefined) {
    assert.equal(actual.finishReason, expected.finishReason);
  }
  if (expected.provider !== undefined) {
    assert.equal(actual.provider, expected.provider);
  }
  if (expected.model !== undefined) assert.equal(actual.model, expected.model);
  if (expected.usage !== undefined) {
    const u = expected.usage;
    if (u.inputTokens !== undefined) {
      assert.equal(actual.usage.inputTokens, u.inputTokens);
    }
    if (u.outputTokens !== undefined) {
      assert.equal(actual.usage.outputTokens, u.outputTokens);
    }
    if (u.totalTokens !== undefined) {
      assert.equal(actual.usage.totalTokens, u.totalTokens);
    }
  }
}
