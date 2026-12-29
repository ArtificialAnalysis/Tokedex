import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { OtelCallExport } from '../otel.js';
import { sanitizeErrorToken } from '../error-fields.js';
import { toStoredCall } from './ingest.js';
import { createEmbeddedObservability } from './index.js';

// A distinctive string routed through EVERY text-bearing channel. It must never
// touch the sqlite file when text capture is off — the DASH1 allowlist contract.
const SENTINEL = 'SENTINEL_SECRET_a1b2c3_do_not_persist';

// A distinctive tool-call ARGUMENT string. Tool NAMES are identifiers (recorded
// always); tool ARGUMENTS are content (capture-gated) — this must never reach
// the file with capture off, while the name `get_weather` does.
const TOOL_ARG_SENTINEL = 'TOOL_ARG_SECRET_x9y8z7_do_not_persist';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'aa-obs-allow-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// A completed call carrying the sentinel in request text, response text, a
// trace-event data blob, and an error payload — but NOT in any operational field.
function sentinelCall(overrides: { captureText: boolean }): OtelCallExport {
  return {
    start: {
      requestId: 'req_sentinel',
      trajectoryId: 'traj_sentinel',
      endpoint: 'chat_completions',
      provider: 'openai',
      model: 'gpt-4o-mini',
      agentName: 'fast',
      startedAt: '2026-07-01T00:00:00.000Z',
      keyHash: 'key_abc',
      keyLabel: 'virtual abc',
      tags: ['prod'],
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false, toolCount: 0 },
      captureText: overrides.captureText,
    },
    terminal: {
      endedAt: '2026-07-01T00:00:01.000Z',
      durationMs: 1000,
      finishReason: 'stop',
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      costUsd: 0.001,
    },
    traceEvents: [
      { at: '2026-07-01T00:00:00.100Z', stage: 'pre-submit', provider: 'openai', model: 'gpt-4o-mini', data: { request: { messages: [{ role: 'user', content: SENTINEL }] } } },
      { at: '2026-07-01T00:00:00.900Z', stage: 'completion', provider: 'openai', model: 'gpt-4o-mini', data: { response: { text: SENTINEL } } },
    ],
  };
}

// A tool-calling completion. Under a per-call opt-in the completion event
// carries the FULL response, whose tool calls include ARGUMENTS — so with master
// capture off the store must still record the NAME (identifier) yet drop the
// argument (content). `summaryOnly` instead models the capture-off recorder path,
// where only the names-plus-count summary is emitted (no arguments anywhere).
function toolCall(opts: { captureText: boolean; summaryOnly?: boolean }): OtelCallExport {
  const completionData = opts.summaryOnly
    ? { usage: {}, finishReason: 'tool_calls', textChars: 0, toolCallCount: 2, toolCallNames: ['get_weather', 'get_weather'] }
    : { response: { text: '', toolCalls: [
        { id: 'call_1', name: 'get_weather', arguments: { city: TOOL_ARG_SENTINEL } },
        { id: 'call_2', name: 'get_weather', arguments: { city: `${TOOL_ARG_SENTINEL}_2` } },
      ] } };
  return {
    start: {
      requestId: 'req_tool',
      trajectoryId: 'traj_tool',
      endpoint: 'chat_completions',
      provider: 'openai',
      model: 'gpt-4o-mini',
      startedAt: '2026-07-01T00:00:00.000Z',
      tags: [],
      requestSummary: { messageCount: 1, hasTools: true, hasImages: false, hasReasoning: false, toolCount: 1 },
      captureText: opts.captureText,
    },
    terminal: { endedAt: '2026-07-01T00:00:01.000Z', durationMs: 1000, finishReason: 'tool_calls', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
    traceEvents: [{ at: '2026-07-01T00:00:00.900Z', stage: 'completion', provider: 'openai', model: 'gpt-4o-mini', data: completionData }],
  };
}

function fileContains(path: string, needle: string): boolean {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      if (readFileSync(`${path}${suffix}`, 'latin1').includes(needle)) return true;
    } catch {
      // sidecar may not exist
    }
  }
  return false;
}

describe('ingest allowlist mapping (pure)', () => {
  it('preserves terminal usage absence as null rather than a zero estimate', () => {
    const call = sentinelCall({ captureText: false });
    const terminal = call.terminal;
    assert.ok(!('error' in terminal));
    const stored = toStoredCall({ ...call, terminal: { endedAt: terminal.endedAt, durationMs: terminal.durationMs, finishReason: terminal.finishReason } }, { masterCapture: false });
    assert.deepEqual(stored.usage, {
      inputTokens: null, outputTokens: null, totalTokens: null,
      cachedInputTokens: null, cacheCreationInputTokens: null,
      reasoningOutputTokens: null, costUsd: null,
    });
  });


  it('preserves an independently reported cost when terminal usage is absent', () => {
    const call = sentinelCall({ captureText: false });
    const terminal = call.terminal;
    assert.ok(!('error' in terminal));
    const stored = toStoredCall({
      ...call,
      terminal: { endedAt: terminal.endedAt, durationMs: terminal.durationMs, finishReason: terminal.finishReason, costUsd: 0.25 },
    }, { masterCapture: false });
    assert.equal(stored.usage.costUsd, 0.25);
    assert.equal(stored.usage.totalTokens, null);
  });

  it('drops all text when master capture is off, even if the call opted in', () => {
    const stored = toStoredCall(sentinelCall({ captureText: true }), { masterCapture: false });
    assert.equal(stored.captureText, false);
    assert.equal(stored.requestJson, null);
    assert.equal(stored.responseJson, null);
    assert.equal(stored.events[0]!.dataJson, null);
    // Operational fields survive.
    assert.equal(stored.provider, 'openai');
    assert.equal(stored.usage.totalTokens, 150);
    assert.deepEqual(stored.requestShape, { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false, toolCount: 0 });
  });


  it('retains text only when master capture AND the per-call opt-in are both on', () => {
    const stored = toStoredCall(sentinelCall({ captureText: true }), { masterCapture: true });
    assert.equal(stored.captureText, true);
    assert.ok(stored.requestJson?.includes(SENTINEL));
    assert.ok(stored.responseJson?.includes(SENTINEL));
    assert.ok(stored.events[0]!.dataJson?.includes(SENTINEL));
  });


  it('derives emitted tool-call NAMES capture-independently, from the names-only summary', () => {
    // The capture-off recorder path: only `{ toolCallCount, toolCallNames }` — no
    // arguments — reaches the store. Names + count survive; order/repeats kept.
    const stored = toStoredCall(toolCall({ captureText: false, summaryOnly: true }), { masterCapture: false });
    assert.deepEqual(stored.toolCallNames, ['get_weather', 'get_weather']);
    assert.equal(stored.toolCalls, 2);
    assert.equal(stored.toolCallNames.length, stored.toolCalls, 'names length tracks the count metric');
  });

  it('derives NAMES from response.toolCalls[].name but NEVER the arguments (capture off)', () => {
    const stored = toStoredCall(toolCall({ captureText: true }), { masterCapture: false });
    assert.deepEqual(stored.toolCallNames, ['get_weather', 'get_weather']);
    // The name is retained; the ARGUMENT string is dropped from every channel.
    assert.equal(JSON.stringify(stored).includes(TOOL_ARG_SENTINEL), false, 'tool argument must not survive capture-off mapping');
    assert.equal(stored.responseJson, null);
    assert.equal(stored.events[0]!.dataJson, null);
  });

});

describe('ingest allowlist: sentinel never reaches the sqlite file (capture off)', () => {
  it('writes the call but no channel leaks the secret onto disk', async () => {
    const path = join(dir, 'capture-off.sqlite');
    const emb = await createEmbeddedObservability({ path, captureText: false });
    try {
      await emb.drain.export({ resourceSpans: [] }, sentinelCall({ captureText: true }));
      emb.flush();
      emb.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');

      // The call WAS persisted (operational data present)...
      assert.equal((await emb.status()).stats.spans, 1);
      const span = emb.store.db.prepare('SELECT provider, request_json, response_json FROM spans WHERE id = ?').get('req_sentinel') as Record<string, unknown>;
      assert.equal(span['provider'], 'openai');
      assert.equal(span['request_json'], null);
      assert.equal(span['response_json'], null);

      // ...but the secret is nowhere in the file bytes.
      assert.equal(fileContains(path, SENTINEL), false, 'sentinel must not appear anywhere in the sqlite file');
    } finally {
      await emb.close();
    }
  });
});



// F2 bounded error: the sentinel lives in a provider ERROR body.
function errorCall(captureText: boolean): OtelCallExport {
  return {
    start: {
      requestId: 'req_err',
      trajectoryId: 'traj_err',
      endpoint: 'chat_completions',
      provider: 'openai',
      model: 'gpt-4o-mini',
      startedAt: '2026-07-01T00:00:00.000Z',
      tags: [],
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false, toolCount: 0 },
      captureText,
    },
    // OpenAI-shaped provider error: structured code/type + freeform message that
    // echoes the sentinel (as a real provider message could echo prompt content).
    terminal: { endedAt: '2026-07-01T00:00:01.000Z', error: { status: 429, error: { message: `upstream refused: ${SENTINEL}`, code: 'rate_limited', type: 'rate_limit_error' } } },
    traceEvents: [],
  };
}

// The REAL provider-error shape at ingest is a core ProviderErrorData (see
// error-path.test.ts for the end-to-end proof). This models it directly.
function providerErrorDataCall(errorData: Record<string, unknown>): OtelCallExport {
  return {
    start: {
      requestId: 'req_pe',
      trajectoryId: 'traj_pe',
      endpoint: 'chat_completions',
      provider: 'openai',
      model: 'gpt-4o-mini',
      startedAt: '2026-07-01T00:00:00.000Z',
      tags: [],
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false, toolCount: 0 },
      captureText: true,
    },
    terminal: { endedAt: '2026-07-01T00:00:01.000Z', error: errorData },
    traceEvents: [],
  };
}

describe('ingest bounded error (F2 / F2-a): structured signal always, freeform message capture-gated', () => {

  it('falls back to subkind for type when the upstream gave no structured type', () => {
    const errorData = { kind: 'Provider', subkind: 'ServerError', provider: 'openai', model: 'm', statusCode: 500, message: 'oops' };
    const stored = toStoredCall(providerErrorDataCall(errorData), { masterCapture: false }).error;
    assert.equal(stored?.type, 'ServerError', 'bounded subkind is the last-resort type');
    assert.equal(stored?.code, null, 'no structured code → null (never scraped)');
    assert.equal(stored?.httpStatus, 500);
    assert.equal(stored?.retryable, true);
  });

  it('SANITIZER: an over-long / non-token code or type is dropped to null (anti-smuggling)', () => {
    const longCode = 'x'.repeat(65);
    const smuggled = `here is the user prompt: ${SENTINEL} and a secret key`;
    const errorData = { kind: 'Provider', subkind: 'BadRequest', provider: 'openai', model: 'm', statusCode: 400, providerCode: longCode, providerType: smuggled, message: 'bad' };
    const stored = toStoredCall(providerErrorDataCall(errorData), { masterCapture: false }).error;
    assert.equal(stored?.code, null, 'over-length code rejected');
    assert.equal(stored?.type, null, 'code/type with spaces + free text rejected — no smuggling');
    assert.equal(stored?.retryable, false, 'structured signal still derived (400 → not retryable)');
  });

  it('FOREIGN-SHAPE FALLBACK: an OpenAI-envelope object ({ error: { code, type } }) still parses', () => {
    const off = toStoredCall(errorCall(true), { masterCapture: false });
    assert.deepEqual(off.error, { httpStatus: 429, code: 'rate_limited', type: 'rate_limit_error', retryable: true, message: null });

    const on = toStoredCall(errorCall(true), { masterCapture: true });
    assert.equal(on.error?.message, `upstream refused: ${SENTINEL}`);
    assert.equal(on.error?.code, 'rate_limited'); // structured signal unchanged by capture
  });

  it('the sentinel in a provider error body never reaches the sqlite file with capture off', async () => {
    const path = join(dir, 'error-off.sqlite');
    const emb = await createEmbeddedObservability({ path, captureText: false });
    try {
      await emb.drain.export({ resourceSpans: [] }, errorCall(true));
      emb.flush();
      emb.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');

      // Structured signal persisted (secret-free)...
      const span = emb.store.db.prepare('SELECT status, error_http_status, error_code, error_type, error_retryable, error_message FROM spans WHERE id = ?').get('req_err') as Record<string, unknown>;
      assert.equal(span['status'], 'error');
      assert.equal(span['error_http_status'], 429);
      assert.equal(span['error_code'], 'rate_limited');
      assert.equal(span['error_type'], 'rate_limit_error');
      assert.equal(span['error_retryable'], 1);
      assert.equal(span['error_message'], null, 'freeform message redacted with capture off');

      // ...but the sentinel-bearing freeform text is nowhere on disk.
      assert.equal(fileContains(path, SENTINEL), false, 'sentinel in the error body must not reach the file');
    } finally {
      await emb.close();
    }
  });
});

// Drift guard (task consolidation): the ingest sanitizer keeps a LOCAL copy of the
// canonical bounded-token rule (@tokedex/gateway-dashboard `sanitizeErrorField`)
// to avoid a store→dashboard runtime dependency. Run the SHARED conformance golden
// (`spanErrorSanitizer`) against our copy so any divergence fails CI.
describe('bounded-error sanitizer parity with the conformance golden', () => {
  interface SanitizerCase {
    readonly name: string;
    readonly input: unknown;
    readonly expected: string | null;
  }
  const vectors = JSON.parse(
    readFileSync(new URL('../../../../../../conformance/vectors/observability/read-dtos.json', import.meta.url), 'utf8')
  ) as { spanErrorSanitizer: ReadonlyArray<SanitizerCase> };

  it('matches sanitizeErrorField for every spanErrorSanitizer case (charset / 64-boundary / no-trim / non-string)', () => {
    assert.ok(vectors.spanErrorSanitizer.length >= 8, 'golden cases are present');
    for (const c of vectors.spanErrorSanitizer) {
      assert.equal(sanitizeErrorToken(c.input), c.expected, `case "${c.name}" (input=${JSON.stringify(c.input)})`);
    }
  });
});
