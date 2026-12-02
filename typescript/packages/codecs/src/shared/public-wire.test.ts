import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInvocationSecretRegistry } from '@tokedex/core/ir';
import { encodePublicStreamRecord, publicJson, publicStreamDone, publicStreamRecord, publicStreamValue } from './public-wire.js';


test('structured public output refuses non-JSON and sensitive values before framing', () => {
  const circular: { self?: unknown } = {};
  circular.self = circular;
  const secrets = createInvocationSecretRegistry();
  for (const value of [circular, { value: Infinity }, { value: 1n }, { value: () => undefined }, { value: new Date() }, { value: secrets.store('fixture secret') }]) {
    assert.throws(() => publicJson(value));
  }
});

test('HTTP framing and in-process events share one structured projection', () => {
  const value = { type: 'message_stop', optional: undefined };
  const record = publicStreamRecord(value, 'message_stop');
  assert.deepEqual(publicStreamValue(record), { type: 'message_stop' });
  assert.equal(encodePublicStreamRecord(record), 'event: message_stop\ndata: {"type":"message_stop"}\n\n');
  assert.equal(encodePublicStreamRecord(publicStreamRecord({ choices: [] })), 'data: {"choices":[]}\n\n');
  assert.equal(encodePublicStreamRecord(publicStreamDone), 'data: [DONE]\n\n');
  assert.equal(publicStreamValue(publicStreamDone), undefined);
  for (const name of ['', 'message\nstop', 'message\rstop']) assert.throws(() => publicStreamRecord({}, name));
  for (const malformed of ['data: {}\n\n', {}, { kind: 'event' }, { kind: 'event', data: {}, event: '\n' }]) {
    assert.throws(() => publicStreamValue(malformed));
    assert.throws(() => encodePublicStreamRecord(malformed));
  }
});
