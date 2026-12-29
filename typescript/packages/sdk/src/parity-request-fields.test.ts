// Every field of every client API through the TypeScript SDK: each request in
// conformance/parity/request-fields.v1.json sends the provider what the gateway
// sent, reports the same changes, or is refused where the gateway refused it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { Router } from './index.js';
import { methods } from './parity-observe.fixtures.js';
import { CORPUS_ROOT, loadAuthority, replayFetch, type Json, type JsonObject, type RecordedUpstreamRequest } from './parity.fixtures.js';

interface FieldRow { readonly fields: JsonObject; readonly fidelity?: 'strict' | 'best_effort'; readonly differs?: readonly string[]; readonly refused?: true; readonly sent?: Json; readonly told?: readonly string[] }
interface FieldCell { readonly operation: string; readonly model: string; readonly base: JsonObject; readonly answer: Json; readonly rows: readonly FieldRow[] }
interface FieldFile { readonly authority: string; readonly ownerKey: string; readonly credentials: Record<string, string>; readonly cells: Readonly<Record<string, FieldCell>> }

const { authority, ownerKey, credentials, cells } = JSON.parse(readFileSync(join(CORPUS_ROOT, 'request-fields.v1.json'), 'utf8')) as FieldFile;

/** The gateway sends one report; the SDK gives the route's changes and the reply's to a callback each. */
interface Named { readonly code: string; readonly path: string }
interface Report { readonly degradations: readonly Named[]; readonly issues?: readonly Named[] }

describe.each(Object.entries(cells))('%s', (_name, { operation, model, base, answer, rows }) => {
  test('every field reaches the provider as the gateway sends it', async () => {
    let upstream: RecordedUpstreamRequest[] = [];
    const router = new Router({ now: () => Date.UTC(2026, 0, 2), authority: loadAuthority(authority), credentials, continuation: { ownerKey }, fetch: (...request) => replayFetch([{ json: answer }], upstream)(...request) });
    const actual: unknown[] = [], expected: unknown[] = [];
    // The gateway and this SDK share one engine, so neither has a gap to record.
    expect(rows.filter(({ differs }) => differs?.includes('typescript') === true)).toEqual([]);
    for (const { fields, fidelity, differs: _others, ...outcome } of rows) for (const policy of fidelity === undefined ? ['strict', 'best_effort'] as const : [fidelity]) {
      upstream = [];
      let changed: string[] = [], projected: string[] = [], error: unknown;
      const named = ({ degradations, issues = [] }: Report): string[] => [...degradations, ...issues].map(({ code, path }) => `${path} ${code}`);
      try {
        await methods[operation]!(router, { model, ...base, ...fields }, { fidelity: policy,
          onFidelityDecision: (report: Report) => { changed = named(report); }, onResponseProjectionReport: (report: Report) => { projected = named(report); } });
      } catch (thrown) {
        error = thrown;
      }
      const request = { fields, policy };
      actual.push({ ...request, ...(error === undefined ? { sent: upstream[0]?.body, ...(changed.length + projected.length === 0 ? {} : { told: [...new Set([...changed, ...projected])].toSorted() }) } : upstream.length === 0 ? { refused: true } : { failed: String(error) }) });
      expected.push({ ...request, ...outcome });
    }
    expect(actual).toEqual(expected);
  });
});
