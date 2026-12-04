import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { requestIdIn, sessionSourceLabel } from './request-lookup.js';

describe('finding a request id in what was pasted', () => {
  const id = '3f2a91c0-7b1e-4c2d-9a4f-0e8d6c5b4a39';

  it('takes the bare id, or the id out of an SDK error line, lower-cased', () => {
    assert.equal(requestIdIn(id), id);
    assert.equal(requestIdIn(`  ${id.toUpperCase()}\n`), id);
    assert.equal(requestIdIn(`openai.NotFoundError: Error code: 404 - {'error': {...}} request_id: ${id}`), id);
  });


  it('keeps the namespace of a request imported over OTLP, as it was recorded', () => {
    const imported = `ingest:${id}`;
    assert.equal(requestIdIn(imported), imported);
    assert.equal(requestIdIn(`  ${imported}\n`), imported);
    assert.equal(requestIdIn(`Request id ${imported} (copied)`), imported);
    // A sender names its own ids, which need not be UUIDs, and keeps their case.
    assert.equal(requestIdIn('ingest:00F067AA0BA902B7'), 'ingest:00F067AA0BA902B7');
    // A span that names no request id is filed by its trace and span ids.
    assert.equal(requestIdIn('ingest:11111111111111111111111111111111:3333333333333333'), 'ingest:11111111111111111111111111111111:3333333333333333');
  });

  it('finds none in text without one', () => {
    assert.equal(requestIdIn('ses_0123456789abcdef'), null);
    assert.equal(requestIdIn('3f2a91c0-7b1e-4c2d-9a4f'), null);
  });

});

describe('where a session\'s grouping came from', () => {

  it('names the client or header each session source stands for', () => {
    const sources = ['claude-code', 'codex', 'opencode', 'goose', 'litellm', 'helicone', 'session-header', 'header', 'otlp'];
    assert.deepEqual(sources.map(sessionSourceLabel), [
      'Claude Code', 'Codex', 'OpenCode', 'goose', 'LiteLLM header', 'Helicone header', 'Session ID header', 'Trajectory header', 'Sent over OTLP',
    ]);
    assert.equal(sessionSourceLabel(undefined), 'Several requests');
  });

});
