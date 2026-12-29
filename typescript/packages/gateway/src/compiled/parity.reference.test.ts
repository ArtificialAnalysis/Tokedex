// The parity reference: every corpus case runs against the compiled gateway
// on loopback with the system curl, and what curl sent and received is the
// case's golden. The TypeScript, Python and Rust SDK drivers replay the same
// upstream exchanges and must reproduce these goldens.
//
// `vitest run --update --project parity:gateway` regenerates the cases,
// authorities and goldens under conformance/parity. A failing case
// prints the curl commands that reproduce it; TOKEDEX_PARITY_SERVE=<case id>
// keeps that case's gateway listening on 127.0.0.1:4590 for ten minutes.
//
// The reference is several test files, which Vitest runs on separate workers.
// This one holds what spans the corpus: it alone writes the authorities and
// removes stale files, both from the full case list and never from the case
// files on disk, so it gives the same result alone, before or beside the
// others. Each parity.reference.<driver file>.test.ts runs the
// cases of one driver file (parity.fixtures.ts, `driverFile`) and writes only
// their case files and goldens.
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import {
  AUTHORITIES_PATH, CORPUS_ROOT, REPOSITORY_ROOT, casePath, codePointOrder, corpusIds, driverTestFileNames, gatewayOnly, goldenPath, operations,
} from '../../../sdk/src/parity.fixtures.js';
import { parityBindings, startParityGateway } from './parity/gateway.fixtures.js';
import { authoritiesFile } from './parity/authorities.fixtures.js';
import { REFERENCE_TEST_FILE_PREFIX, REGENERATE, caseFiles, corpus, updating } from './parity/reference.fixtures.js';

describe('the parity corpus', () => {
  test('authorities are the sealed closures the cases serve', async () => {
    const text = authoritiesFile(corpus.authorities);
    // A catalogue change makes them stale; say how to write them again.
    if (!updating() && existsSync(AUTHORITIES_PATH) && readFileSync(AUTHORITIES_PATH, 'utf8') !== text) {
      throw new Error(`The parity authorities are stale: the catalogue or a case definition changed since they were written. Write them again: ${REGENERATE}`);
    }
    await expect(text).toMatchFileSnapshot(AUTHORITIES_PATH);
  });

  test('every gateway route is an SDK operation or a gateway-only route with a curl case', async () => {
    const native = corpus.cases.find((kase) => kase.authority === 'native')!;
    const gateway = await startParityGateway({ ...native, upstream: [] }, corpus.authorities.get('native') as never);
    try {
      const pattern = (path: string): string => path.replace(/\{\w+\+\}/gu, '*').replace(/\{(\w+)\}/gu, ':$1'); // `{model+}`, an id with slashes, is a wildcard.
      // Inference routes are matched by the dialect bindings behind one catch-all POST.
      const bindings = parityBindings().flatMap((binding) => (binding.routes ?? [{ kind: 'literal' as const, path: binding.path! }]).flatMap((route) => (route.kind === 'literal'
        ? [route.path, ...(binding.countTokens === true ? [`${route.path}/count_tokens`] : [])]
        : [`${route.prefix}{model}${route.suffix}`, ...(route.countSuffix === undefined ? [] : [`${route.prefix}{model}${route.countSuffix}`])])));
      const served = new Set([
        ...gateway.routes.filter(({ method, path }) => path !== '/*' || !['ALL', 'POST'].includes(method)).map(({ method, path }) => `${method} ${path}`),
        ...bindings.map((path) => `POST ${pattern(path)}`),
      ]);
      const declared = [...operations.filter((row) => row.requires === undefined), ...gatewayOnly].map((row) => `${row.route.method} ${pattern(row.route.path)}`);
      expect([...served].sort(codePointOrder)).toEqual([...new Set(declared)].sort(codePointOrder));
      for (const row of gatewayOnly) expect(corpus.cases.some((kase) => kase.steps.some((step) => step.operation === row.id)), `${row.id} has a curl case`).toBe(true);
    } finally {
      await gateway.close();
    }
  });

  test('every recorded skip labels the difference and says why', () => {
    for (const kase of corpus.cases) for (const [language, skip] of Object.entries(kase.skip ?? {})) {
      expect(skip.ledger.trim(), `${kase.id} ${language}: ledger label`).not.toBe('');
      expect(skip.reason.trim(), `${kase.id} ${language}: reason`).not.toBe('');
    }
  });

  test('case ids are unique and every step names an operation', () => {
    expect(new Set(corpus.cases.map((kase) => kase.id)).size).toBe(corpus.cases.length);
    const known = new Set([...operations, ...gatewayOnly].map((row) => row.id));
    for (const kase of corpus.cases) for (const step of kase.steps) expect(known.has(step.operation), `${kase.id}: ${step.operation}`).toBe(true);
  });

  test('every corpus file under cases and goldens belongs to a current case', () => {
    const stale = [...corpusIds('cases'), ...corpusIds('goldens')].filter((id) => !caseFiles.has(id));
    if (updating()) {
      for (const id of new Set(stale)) for (const path of [casePath(id), goldenPath(id)]) if (existsSync(path)) rmSync(path);
      return;
    }
    expect(stale.map((id) => relative(REPOSITORY_ROOT, `${CORPUS_ROOT}/${id}`))).toEqual([]);
  });

  // The endpoint suite reviews the names in the recorded whole answers. These are the recorded streams.
  test('no recorded conversation holds a member nobody has named inside what the model said', () => {
    const noted = corpusIds('goldens').filter((id) => id.startsWith('agentic/') && readFileSync(goldenPath(id), 'utf8').includes('provider.answer.unknown_members'));
    expect(noted, 'Read the member if it holds content or labels some. Its golden names it.').toEqual([]);
  });

  // Each of the driver's other test files runs the driver file it is named after, so their names show that every
  // driver file runs, and runs once.
  test('every driver file has its test file', () => {
    const here = fileURLToPath(import.meta.url);
    const others = readdirSync(dirname(here)).filter((name) => name.startsWith(REFERENCE_TEST_FILE_PREFIX) && name.endsWith('.test.ts') && name !== basename(here));
    expect(others.sort(codePointOrder)).toEqual(driverTestFileNames(REFERENCE_TEST_FILE_PREFIX).sort(codePointOrder));
  });
});
