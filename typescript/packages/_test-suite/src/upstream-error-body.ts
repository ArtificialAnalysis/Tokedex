// The shared assertion for `ProviderErrorData.upstream`: every value
// the client SENT (credential, static header values) is gone, while
// provider prose we did not send (the bystanders) survives, proving exact-value
// removal rather than pattern matching or dropping.
import assert from 'node:assert/strict';

import { ProviderError, type UpstreamErrorBody } from '@tokedex/core';

export interface UpstreamErrorBodyExpectation {
  readonly status: number;
  /** Values the client sent; none may appear in the body or message. */
  readonly sent: readonly string[];
  /** Upstream-authored tokens that must survive in the body and message. */
  readonly bystanders: readonly string[];
}

export function assertScrubbedUpstream(
  upstream: UpstreamErrorBody | undefined,
  expected: UpstreamErrorBodyExpectation,
): void {
  assert.ok(upstream !== undefined, 'the provider error carries the upstream body');
  assert.equal(upstream.status, expected.status);
  assert.equal(typeof upstream.message, 'string', 'the upstream error.message is lifted');
  for (const text of [upstream.body, upstream.message ?? '']) {
    for (const value of expected.sent) {
      assert.equal(text.includes(value), false, `upstream text quotes a value the client sent: ${value}`);
    }
    for (const value of expected.bystanders) {
      assert.equal(text.includes(value), true, `upstream text lost provider prose: ${value}`);
    }
  }
}

/**
 * A client snapshots its static headers at construction, as fetch sends
 * them (trimmed): mutating the caller's object afterwards changes neither
 * what is sent nor what is scrubbed. `create` builds the client over `headers` and returns one call.
 */
export async function assertHeaderSnapshotScrubbed(
  apiKey: string,
  create: (headers: Record<string, string>, fetchImpl: typeof fetch) => () => Promise<unknown>,
): Promise<void> {
  const original = 'custom-auth-original-value';
  const rotated = 'custom-auth-rotated-value';
  const headers: Record<string, string> = { 'X-Custom-Auth': ` ${original}\n` };
  const sent: Array<string | null> = [];
  const call = create(headers, async (_input, init) => {
    sent.push(new Headers(init?.headers).get('x-custom-auth'));
    return new Response(JSON.stringify({
      error: { message: `rejected ${original} after ${rotated}`, type: 'invalid_request_error', param: original },
    }), { status: 400, headers: { 'content-type': 'application/json' } });
  });
  headers['X-Custom-Auth'] = rotated;
  const error = await call().then(() => undefined, (caught: unknown) => caught);
  assert.deepEqual(sent, [original]);
  assert.ok(error instanceof ProviderError, 'the 400 surfaces as a ProviderError');
  assertScrubbedUpstream(error.data.upstream, { status: 400, sent: [apiKey, original], bystanders: [rotated] });
}
