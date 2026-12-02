import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import { telemetryConfig } from './config.js';
import type { TelemetryConfig } from './config.js';
import { drain, emptyBuffer, enqueue, shouldFlush } from './reducer.js';
import type { BufferState } from './reducer.js';
import type { TelemetryEvent } from './schema.js';

// Pure reducer tests: no fetch, no timers, no clock. Just data in, data out.

function event(requestId: string): TelemetryEvent {
  return {
    type: 'request_start',
    requestId,
    provider: 'openai',
    model: 'gpt-4o-mini',
    startedAt: '2026-01-01T00:00:00.000Z',
    requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false },
  };
}

const cfg = (over: Partial<TelemetryConfig> = {}): TelemetryConfig => ({
  ...telemetryConfig({ endpoint: 'http://x' }),
  ...over,
});

describe('reducer — enqueue', () => {
  test('appends an event and returns a new state (input untouched)', () => {
    const s0 = emptyBuffer;
    const s1 = enqueue(cfg(), s0, event('req_1'));
    assert.equal(s0.events.length, 0, 'original state must be unchanged');
    assert.equal(s1.events.length, 1);
    assert.notEqual(s1, s0);
  });


  test('sampleRate 0 drops every event (state returned unchanged)', () => {
    const c = cfg({ sampleRate: 0 });
    const s0 = emptyBuffer;
    const s1 = enqueue(c, s0, event('req_1'));
    assert.equal(s1, s0, 'dropped event must return the identical prior state');
    assert.equal(s1.events.length, 0);
  });


});

describe('reducer — shouldFlush', () => {
  test('false below maxBatch, true at/over the threshold', () => {
    const c = cfg({ maxBatch: 2 });
    let s: BufferState = emptyBuffer;
    assert.equal(shouldFlush(c, s), false);
    s = enqueue(c, s, event('a'));
    assert.equal(shouldFlush(c, s), false);
    s = enqueue(c, s, event('b'));
    assert.equal(shouldFlush(c, s), true);
  });
});

describe('reducer — drain', () => {
  test('returns all events as the batch and resets to emptyBuffer', () => {
    let s: BufferState = emptyBuffer;
    s = enqueue(cfg(), s, event('a'));
    s = enqueue(cfg(), s, event('b'));
    const { batch, next } = drain(s);
    assert.equal(batch.length, 2);
    assert.equal(next.events.length, 0);
    assert.equal(next, emptyBuffer);
  });

  test('draining an empty buffer yields an empty batch', () => {
    const { batch, next } = drain(emptyBuffer);
    assert.equal(batch.length, 0);
    assert.equal(next.events.length, 0);
  });
});
