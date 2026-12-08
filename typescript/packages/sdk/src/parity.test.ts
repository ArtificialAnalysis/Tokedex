// The TypeScript SDK parity driver: every case of conformance/parity, replayed
// through the SDK's own transport seam (`RouterOptions.fetch`), must reproduce
// the golden curl recorded against the self-hosted gateway. Embedded, the SDK
// must send the same upstream requests and return the same normalised result;
// pointed at a gateway, it must send the golden's HTTP request and parse the
// golden's answer into that result. Python (python/tests/parity) and Rust
// (rust/crates/tokedex/tests/parity.rs) check the same goldens.
//
// The driver is several test files, which Vitest runs on separate workers.
// This one holds what spans the corpus; each parity.<driver file>.test.ts runs
// the cases of one driver file (parity.fixtures.ts, `driverFile`).
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import { DRIVER_TEST_FILE_PREFIX, corpus } from './parity-cases.fixtures.js';
import { methods } from './parity-observe.fixtures.js';
import {
  CORPUS_ROOT, checkManifest, codePointOrder, driverTestFileNames, normalizeResult, normalizeUpstreamRequest, operations, suppliedStrings,
  type Json, type RecordedUpstreamRequest, type UpstreamExchange,
} from './parity.fixtures.js';

describe('the parity corpus', () => {
  test('is current: its cases, authorities, contract and catalogue match the manifest the goldens were written with', () => {
    checkManifest();
  });

  test('the TypeScript normaliser passes the shared normalisation vectors', () => {
    const vectors = JSON.parse(readFileSync(join(CORPUS_ROOT, 'normalize/vectors.v1.json'), 'utf8')) as {
      results: { name: string; supplied: string[]; generatedClocks: string[]; input: Json; expected?: Json; error?: true }[];
      upstreamRequests: { name: string; input: RecordedUpstreamRequest; expected: Json }[];
      supplied: { name: string; upstream: UpstreamExchange[]; expected: string[] }[];
    };
    for (const vector of vectors.results) {
      const run = () => normalizeResult(vector.input, { supplied: new Set(vector.supplied), generatedClocks: vector.generatedClocks });
      if (vector.error) expect(run, vector.name).toThrow();
      else expect(run(), vector.name).toEqual(vector.expected);
    }
    for (const vector of vectors.upstreamRequests) expect(normalizeUpstreamRequest(vector.input), vector.name).toEqual(vector.expected);
    for (const vector of vectors.supplied) expect([...suppliedStrings(vector.upstream)].sort(codePointOrder), vector.name).toEqual(vector.expected);
  });

  test('every operation has an accepted and a refused case this driver runs', () => {
    for (const row of operations) {
      const cases = corpus.filter(({ kase }) => kase.steps.some((step) => step.operation === row.id));
      expect(cases.some(({ kase }) => kase.expect.accepted), `${row.id} has an accepted case`).toBe(true);
      expect(cases.some(({ kase }) => !kase.expect.accepted), `${row.id} has a refused case`).toBe(true);
    }
  });

  test('names only operations this driver can call', () => {
    expect(operations.filter((row) => methods[row.id] === undefined).map((row) => row.id)).toEqual([]);
  });

  // Each of the driver's other test files runs the driver file it is named after, so their names show that every
  // driver file runs, and runs once.
  test('every driver file has its test file', () => {
    const here = fileURLToPath(import.meta.url);
    const others = readdirSync(dirname(here)).filter((name) => name.startsWith(DRIVER_TEST_FILE_PREFIX) && name.endsWith('.test.ts') && name !== basename(here));
    expect(others.sort(codePointOrder)).toEqual(driverTestFileNames(DRIVER_TEST_FILE_PREFIX).sort(codePointOrder));
  });
});
