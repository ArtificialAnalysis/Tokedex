import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])]));
  return value;
}

export const batchJsonDigest = (value) => createHash('sha256').update(JSON.stringify(ordered(value))).digest('hex');

/** Verify transport preservation before interpreting the provider's result. */
export function verifyBatchTransport(result, upstream) {
  if (result.kind === 'file') {
    assert.equal(createHash('sha256').update(result.body).digest('hex'), upstream?.responseBodySha256, 'SDK must preserve the exact provider result bytes');
    return { providerBytesPreserved: true };
  }
  if (result.kind === 'downloads') {
    assert.equal(batchJsonDigest(result.urls), upstream?.downloadUrlsSha256, 'SDK must preserve the exact provider download URLs');
    return { providerUrlsPreserved: true };
  }
  return {};
}

/** Validate actual assistant output, independently of echoed input and job metadata. */
export function validateBatchResult(result, expectedKind, customId) {
  assert.equal(result.kind, expectedKind);
  const data = expectedKind === 'file' ? result.body.trim().split('\n').map((line) => JSON.parse(line)) : result.data;
  assert.ok(Array.isArray(data) && data.length === 1, 'expected one completed Batch item');
  const item = data[0];
  assert.equal(item.custom_id ?? item.metadata?.key ?? item.key, customId, 'Batch item identity must survive');
  assert.ok(item.error === undefined || item.error === null, 'Batch item returned an error');
  if (item.response?.status_code !== undefined) assert.ok(item.response.status_code >= 200 && item.response.status_code < 300);
  if (item.result?.type !== undefined) assert.equal(item.result.type, 'succeeded');
  const wire = item.response?.body ?? item.response ?? item.result?.message ?? item.result ?? item;
  assert.ok(wire.error === undefined || wire.error === null, 'Batch response returned an error');
  const families = ['choices', 'output', 'content', 'candidates'].filter((key) => Array.isArray(wire[key]));
  assert.equal(families.length, 1, 'expected one native response family');
  const usage = wire.usage ?? wire.usageMetadata;
  assert.ok(usage !== null && typeof usage === 'object', 'native token usage is required');
  const count = (name, optional = false) => {
    const value = usage[name];
    if (optional && value === undefined) return 0;
    assert.ok(Number.isSafeInteger(value) && value >= 0, `invalid usage counter ${name}`);
    return value;
  };
  let texts;
  if (families[0] === 'choices') {
    assert.equal(count('prompt_tokens') + count('completion_tokens'), count('total_tokens'));
    texts = wire.choices.map((choice) => {
      assert.equal(choice.finish_reason, 'stop');
      assert.equal(choice.message.role, 'assistant');
      return choice.message.content;
    });
  } else if (families[0] === 'output') {
    assert.equal(wire.status, 'completed');
    assert.equal(count('input_tokens') + count('output_tokens'), count('total_tokens'));
    texts = wire.output.filter((output) => output.type === 'message').flatMap((output) => {
      assert.equal(output.role, 'assistant');
      assert.equal(output.status, 'completed');
      return (output.content ?? []).filter((part) => part.type === 'output_text').map((part) => part.text);
    });
  } else if (families[0] === 'content') {
    assert.equal(wire.type, 'message');
    assert.equal(wire.role, 'assistant');
    assert.equal(wire.stop_reason, 'end_turn');
    count('input_tokens'); count('output_tokens');
    texts = wire.content.filter((part) => part.type === 'text').map((part) => part.text);
  } else {
    const minimum = count('promptTokenCount') + count('candidatesTokenCount') + count('thoughtsTokenCount', true);
    assert.ok(count('totalTokenCount') >= minimum, 'inconsistent Google token usage');
    texts = wire.candidates.flatMap((candidate) => {
      assert.equal(candidate.finishReason, 'STOP');
      assert.equal(candidate.content?.role, 'model');
      return (candidate.content?.parts ?? []).filter((part) => part.thought !== true).map((part) => part.text);
    });
  }
  texts = texts.filter((text) => typeof text === 'string');
  const text = texts.join('');
  assert.match(text, /^\s*READY[.!]?\s*$/u, 'assistant must return the bounded readiness answer');
  return {
    items: data.length, ready: true, usage,
    ...(typeof (wire.model ?? wire.modelVersion) === 'string' ? { upstreamModel: wire.model ?? wire.modelVersion } : {}),
    resultSha256: batchJsonDigest(data),
  };
}
