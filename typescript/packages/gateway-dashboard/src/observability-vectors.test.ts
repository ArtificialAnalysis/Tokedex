// Validates the shipped TypeScript observability read-API parsers + the
// canonical bounded-error sanitizer against the language-neutral conformance
// golden (conformance/vectors/observability/read-dtos.json). This is the TS
// side of the DASH0 cross-language contract: the same golden the Rust/Python
// ports consume, proven consumable here. Fixture-level (no live server): the
// golden IS the wire shape a conformant serializer must emit.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { parseTraceDetail, parseTraceList, parseUsage } from './client.js';
import { sanitizeErrorField } from './observability-serialize.js';

// src → gateway-dashboard → packages → typescript → <repo root>
const HERE = dirname(fileURLToPath(import.meta.url));
const VECTOR_PATH = join(HERE, '..', '..', '..', '..', 'conformance', 'vectors', 'observability', 'read-dtos.json');

interface ReadDtoVectors {
  readonly apiVersion: string;
  readonly errorFieldMaxLength: number;
  readonly traceList: unknown;
  readonly traceDetailCaptureOff: unknown;
  readonly traceDetailCaptureOn: unknown;
  readonly spanErrorSanitizer: ReadonlyArray<{ name: string; input: unknown; expected: string | null }>;
  readonly usageRollups: ReadonlyArray<{ groupBy: string; response: unknown }>;
  readonly storeStatus: Readonly<Record<'ok' | 'degraded' | 'disabled', unknown>>;
  readonly invalid: ReadonlyArray<{ name: string; reason: string; value: unknown }>;
}

const vectors = JSON.parse(readFileSync(VECTOR_PATH, 'utf8')) as ReadDtoVectors;

describe('observability read-DTO conformance vectors', () => {

  it('sanitizer matches the golden on every boundary case', () => {
    for (const c of vectors.spanErrorSanitizer) {
      assert.deepEqual(sanitizeErrorField(c.input), c.expected, `sanitizer case ${c.name}`);
    }
  });

  it('parseTraceList: required summary, page.next cursor, per-row counts', () => {
    const view = parseTraceList(vectors.traceList);
    const raw = vectors.traceList as { data: unknown[]; page: { next: string | null }; summary: unknown };
    assert.equal(view.data.length, raw.data.length);
    assert.equal(view.next, raw.page.next, 'echoes opaque page.next');
    assert.equal(view.hasMore, true);
    // summary is required and round-trips exactly (scope totals, not the page).
    assert.deepEqual(view.summary, raw.summary);
    // per-row toolCalls/errors are numeric (no "—").
    for (const row of view.data) {
      assert.equal(typeof row.toolCalls, 'number');
      assert.equal(typeof row.errors, 'number');
      // list rows never carry text.
      assert.ok(!('request' in row) && !('response' in row));
    }
  });

  it('parseTraceDetail capture-OFF: structured error + requestSummary present, no text', () => {
    const d = parseTraceDetail(vectors.traceDetailCaptureOff);
    assert.equal(d.captureText, false);
    const span = d.calls[0]!;
    assert.equal(span.request, undefined, 'no request text when capture off');
    assert.equal(span.response, undefined, 'no response text when capture off');
    assert.ok(span.requestSummary !== null, 'requestSummary always present');
    // Bounded error: structured fields present, freeform message redacted.
    assert.equal(span.error?.httpStatus, 429);
    assert.equal(span.error?.code, 'rate_limit_exceeded');
    assert.equal(span.error?.type, 'rate_limit_error');
    assert.equal(span.error?.retryable, true);
    assert.equal(span.error?.message, undefined, 'freeform message absent when capture off');
  });


  it('parseUsage: every groupBy variant round-trips with its summary', () => {
    assert.deepEqual(
      vectors.usageRollups.map((u) => u.groupBy),
      ['agent', 'model', 'provider', 'key', 'tag', 'project']
    );
    for (const { groupBy, response } of vectors.usageRollups) {
      const view = parseUsage(response);
      const raw = response as { data: unknown[]; summary: unknown; window: unknown };
      assert.equal(view.groupBy, groupBy);
      assert.equal(view.data.length, raw.data.length);
      assert.deepEqual(view.summary, raw.summary);
      assert.deepEqual(view.window, raw.window);
    }
  });


  it('invalid golden: the unsanitized-code negative is rejected by the shipped sanitizer', () => {
    assert.ok(vectors.invalid.length > 0);
    const badCode = vectors.invalid.find((c) => c.name === 'span-error-unsanitized-code');
    assert.ok(badCode, 'unsanitized-code negative present');
    const code = (badCode!.value as { code?: unknown }).code;
    assert.equal(sanitizeErrorField(code), null, 'freeform code sanitizes to null');
    // every negative documents a reason for the port validators.
    for (const c of vectors.invalid) assert.ok(c.reason.length > 0, `${c.name} has a reason`);
  });
});
