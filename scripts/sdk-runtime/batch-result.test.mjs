import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createHash } from 'node:crypto';
import { batchJsonDigest, validateBatchResult, verifyBatchTransport } from './batch-result.mjs';

const response = { status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'READY' }] }], usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } };
const row = (body, status = 200) => ({ custom_id: 'probe', response: { status_code: status, body } });
const file = (body) => ({ kind: 'file', body: `${JSON.stringify(body)}\n` });

test('SDK results preserve provider bytes and signed URLs before semantic validation', () => {
  const result = file(row(response));
  const upstream = { responseBodySha256: createHash('sha256').update(result.body).digest('hex') };
  assert.deepEqual(verifyBatchTransport(result, upstream), { providerBytesPreserved: true });
  assert.throws(() => verifyBatchTransport({ ...result, body: result.body.trim() }, upstream));
  const urls = { second: 'https://results.example.test/second?signature=fixture', first: 'https://results.example.test/first?signature=fixture' };
  const downloads = { downloadUrlsSha256: batchJsonDigest(urls) };
  assert.deepEqual(verifyBatchTransport({ kind: 'downloads', urls: { first: urls.first, second: urls.second } }, downloads), { providerUrlsPreserved: true });
  assert.throws(() => verifyBatchTransport({ kind: 'downloads', urls: { ...urls, first: `${urls.first}-changed` } }, downloads));
  assert.throws(() => verifyBatchTransport(result, undefined));
});

test('file qualification checks the selected item, terminal response and usage', () => {
  const result = validateBatchResult(file(row(response)), 'file', 'probe');
  assert.equal(result.ready, true);
  assert.deepEqual(result.usage, { input_tokens: 2, output_tokens: 3, total_tokens: 5 });
  assert.throws(() => validateBatchResult(file(row(response)), 'file', 'another-item'));
  assert.throws(() => validateBatchResult(file(row(response, 400)), 'file', 'probe'));
  assert.throws(() => validateBatchResult(file(row({ ...response, status: 'incomplete' })), 'file', 'probe'));
  assert.throws(() => validateBatchResult(file(row({ ...response, usage: undefined })), 'file', 'probe'));
  assert.throws(() => validateBatchResult(file(row({ ...response, usage: { ...response.usage, output_tokens: -1 } })), 'file', 'probe'));
  assert.throws(() => validateBatchResult(file(row({ ...response, output: [{ ...response.output[0], role: 'user' }] })), 'file', 'probe'));
  assert.throws(() => validateBatchResult(file(row({ ...response, output: [{ ...response.output[0], status: 'in_progress' }] })), 'file', 'probe'));
  const message = { type: 'message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'READY' }], usage: { input_tokens: 2, output_tokens: 1 } };
  assert.equal(validateBatchResult(file({ custom_id: 'probe', result: { type: 'succeeded', message } }), 'file', 'probe').ready, true);
  assert.throws(() => validateBatchResult(file({ custom_id: 'probe', result: { type: 'succeeded', message: { ...message, stop_reason: 'max_tokens' } } }), 'file', 'probe'));
});

test('readiness in echoed input, errors or thinking cannot qualify assistant output', () => {
  assert.throws(() => validateBatchResult(file(row({ status: 'completed', input: 'READY' })), 'file', 'probe'));
  assert.throws(() => validateBatchResult(file({ ...row(response), error: { message: 'READY' } }), 'file', 'probe'));
  const inline = { kind: 'inline', data: [{ metadata: { key: 'probe' }, response: { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ thought: true, text: 'READY' }, { text: 'wrong' }] } }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 } } }] };
  assert.throws(() => validateBatchResult(inline, 'inline', 'probe'));
});

test('inline result hashing preserves meaningful order and ignores object key order', () => {
  const first = { kind: 'inline', data: [{ metadata: { key: 'probe' }, response: { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'READY' }] } }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 } } }] };
  const reordered = { kind: 'inline', data: [{ response: first.data[0].response, metadata: { key: 'probe' } }] };
  assert.equal(validateBatchResult(first, 'inline', 'probe').resultSha256, validateBatchResult(reordered, 'inline', 'probe').resultSha256);
  assert.throws(() => validateBatchResult({ kind: 'inline', data: [...first.data, ...first.data] }, 'inline', 'probe'));
});
