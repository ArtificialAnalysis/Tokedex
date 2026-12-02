// Many streams opened at once against a budget with room for one: check-then-
// settle admits every request the budget has room for when it is judged, so
// concurrency is how a budget is overshot. The in-flight caps bound it: at
// most the cap of a budget's scope (the key's, or the one every key under a
// workspace or the org shares) is ever admitted against it at once, so a
// budget ends at most that cap times the dearest request past its limit (the
// documented bound, per replica, before other replicas' unflushed spend).

import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { NANO_USD_PER_USD } from '../access/contract/index.js';
import { OWNER, USAGE, limitsHarness } from './limits.fixtures.js';

const usd = (value: number) => Math.round(value * NANO_USD_PER_USD);
const COST = usd(USAGE.input + USAGE.output);
const CAP = 4;
const STREAMS = 10;

const encoder = new TextEncoder();

/** A Gemini stream whose last frame carries its usage. */
function googleStream(): Response {
  const frames = [
    { responseId: 'g1', modelVersion: 'synthetic-model-version', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hi' }] } }] },
    {
      responseId: 'g1', modelVersion: 'synthetic-model-version', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: USAGE.input, candidatesTokenCount: USAGE.output, totalTokenCount: USAGE.input + USAGE.output },
    },
  ];
  return new Response(encoder.encode(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')), { headers: { 'content-type': 'text/event-stream' } });
}

describe('parallel streams at a budget\'s edge', () => {
  const wire = 'google';

  it(`admits at most ${CAP} at once, so the budget ends within the documented bound`, async () => {
    const harness = await limitsHarness({ maxInFlightPerKey: CAP });
    await harness.price('1000000');
    const { keyId, token } = await harness.key();
    const limit = usd(10);
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: limit });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    harness.upstream.answer = async () => {
      await released;
      return googleStream();
    };

    const pending = Array.from({ length: STREAMS }, () => harness.request(wire, token, { stream: true }));
    for (let waited = 0; harness.upstream.calls < CAP && waited < 2_000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(harness.upstream.calls, CAP, 'the admitted streams are all held upstream');
    assert.equal(harness.gate.inFlight(), CAP);
    release();
    const responses = await Promise.all(pending);
    const statuses = await Promise.all(responses.map(async (response) => {
      await response.text();
      return response.status;
    }));
    assert.deepEqual([...statuses].sort(), [...Array(CAP).fill(200), ...Array(STREAMS - CAP).fill(429)]);
    const refused = responses.find((response) => response.status === 429)!;
    assert.equal(refused.headers.get('retry-after'), '1');
    await new Promise((resolve) => setTimeout(resolve, 20));

    const spent = harness.ledger.spent({ kind: 'key', id: keyId }, 'day', harness.now);
    assert.equal(spent, CAP * COST, 'every admitted stream was charged its usage');
    assert.ok(spent <= limit + CAP * COST, 'within the limit plus the in-flight cap times the dearest request');
    assert.equal(harness.gate.inFlight(), 0);
    const after = await harness.request(wire, token);
    assert.equal(after.status, 402, 'and the budget is closed after');
  });

  it('holds every key under a workspace budget to that budget\'s one cap, however many keys the workspace mints', async () => {
    // Each key stays under its own cap; only the workspace's shared one binds.
    const harness = await limitsHarness({ maxInFlightPerKey: CAP, maxInFlightPerScope: CAP });
    await harness.price('1000000');
    const keys = [await harness.key(), await harness.key(), await harness.key()];
    const limit = usd(10);
    await harness.budget({ target: { kind: 'workspace', id: OWNER }, window: 'day', limitNanoUsd: limit });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    harness.upstream.answer = async () => {
      await released;
      return googleStream();
    };

    const pending = keys.flatMap(({ token }) => Array.from({ length: CAP - 1 }, () => harness.request(wire, token, { stream: true })));
    for (let waited = 0; harness.upstream.calls < CAP && waited < 2_000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(harness.upstream.calls, CAP, 'three keys together hold no more than the workspace\'s cap');
    assert.equal(harness.gate.inFlight(), CAP);
    release();
    const responses = await Promise.all(pending);
    const bodies = await Promise.all(responses.map(async (response) => ({ status: response.status, text: await response.text() })));
    assert.deepEqual(bodies.map((body) => body.status).sort(), [...Array(CAP).fill(200), ...Array(pending.length - CAP).fill(429)]);
    assert.match(bodies.find((body) => body.status === 429)!.text, /this workspace already has 4 requests in flight/);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const spent = harness.ledger.spent({ kind: 'workspace', id: OWNER }, 'day', harness.now);
    assert.equal(spent, CAP * COST);
    assert.ok(spent <= limit + CAP * COST, 'within the limit plus the workspace\'s cap times the dearest request');
    assert.equal(harness.gate.inFlight(), 0);
    assert.equal((await harness.request(wire, keys[2]!.token)).status, 402);
  });
});
