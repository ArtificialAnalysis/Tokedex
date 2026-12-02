import assert from 'node:assert/strict';
import { responseText } from './fixtures.mjs';

/** Typed output must match the retained native assistant response. */
export function assertParsedAnswer({ response, output_parsed }) {
  assert.equal(response.object, 'response');
  assert.equal(response.status, 'completed');
  assert.deepEqual(output_parsed, { ready: true });
  assert.deepEqual(JSON.parse(responseText(response)), output_parsed);
}

/** Only generated identities and clock values may differ between executions. */
export function normalizeGenerated(value, generatedClockFields = []) {
  const generated = new Map();
  const opaqueChild = (parent, key) => ['extensions', 'providerState'].includes(key) || (parent.type === 'opaque' && key === 'data');
  const remember = (id) => { if (typeof id === 'string' && !generated.has(id)) generated.set(id, `$generated-${generated.size}`); };
  const collect = (node) => {
    if (Array.isArray(node)) { node.forEach(collect); return; }
    if (node === null || typeof node !== 'object') return;
    if (node.object === 'response') remember(node.id);
    if (node.idSource === 'router') remember(node.id);
    remember(node.assistantMessageId);
    if (node.callIdSource === 'router') remember(node.callId);
    for (const [key, child] of Object.entries(node).sort(([left],[right]) => left.localeCompare(right))) if (!opaqueChild(node, key)) collect(child);
  };
  collect(value);
  const transform = (node) => {
    if (typeof node === 'string') return generated.get(node) ?? node;
    if (Array.isArray(node)) return node.map((child) => transform(child));
    if (node !== null && typeof node === 'object') return Object.fromEntries(Object.entries(node).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, opaqueChild(node, key) ? child : node.object === 'response' && generatedClockFields.includes(key) && typeof child === 'number' ? '$clock' : transform(child)]));
    return node;
  };
  return transform(value);
}

/** Only clocks absent from the native fixture can be runtime-generated. */
export function generatedClockFields(dialect, fixtures) {
  if (!['openai.responses', 'openai.chat-completions', 'anthropic.messages', 'google.generate-content'].includes(dialect)) return [];
  const fields = new Set(['createdAt', 'completedAt']);
  const inspect = (payload) => {
    if (payload === null || typeof payload !== 'object') return;
    if (dialect === 'openai.responses') {
      if (typeof payload.created_at === 'number') fields.delete('createdAt');
      if (typeof payload.completed_at === 'number') fields.delete('completedAt');
      if (payload.response !== undefined) inspect(payload.response);
    } else if (dialect === 'openai.chat-completions' && typeof payload.created === 'number') fields.delete('createdAt');
  };
  for (const fixture of fixtures) {
    if (fixture.json !== undefined) inspect(fixture.json);
    else if (fixture.headers?.['content-type'] === 'application/json' && typeof fixture.text === 'string') {
      try { inspect(JSON.parse(fixture.text)); } catch { /* Invalid buffered provider reply. */ }
    }
    for (const record of (fixture.text ?? '').replace(/\r\n/gu, '\n').split('\n\n')) {
      const data = record.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /u, '')).join('\n');
      try { inspect(JSON.parse(data)); } catch { /* Malformed-stream controls provide no clock. */ }
    }
  }
  return [...fields];
}

export function compareExecution(reference, native, operation) {
  assert.equal(native.request.method, reference.request.method, 'native request method matches the reference');
  assert.deepEqual(native.request.body, reference.request.body, 'upstream request body must match the unchanged reference');
  assert.equal(native.request.url, reference.request.url, 'upstream URL must match');
  assert.deepEqual(normalizeGenerated(native.result, reference.generatedClockFields), normalizeGenerated(reference.result, reference.generatedClockFields), `${operation} preserves canonical fields, ordering and replay state`);
}

export function compareReport(report) {
  const references = new Map(report.results.filter((result) => result.passed && result.id.startsWith('typescript/')).map((result) => [result.id.slice('typescript/'.length), result]));
  const failures = [];
  for (const result of report.results) {
    if (result.id.startsWith('typescript/') || !result.passed || result.request === undefined) continue;
    const [, ...path] = result.id.split('/');
    const reference = references.get(path.join('/'));
    if (reference === undefined) continue;
    try { compareExecution(reference, result, path.at(-1)); }
    catch (error) { failures.push({ id: result.id, message: error.message }); }
  }
  return failures;
}
