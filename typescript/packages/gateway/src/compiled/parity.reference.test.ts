// The parity reference: every corpus case runs against the compiled gateway
// on loopback with the system curl, and what curl sent and received is the
// case's golden. The TypeScript, Python and Rust SDK drivers replay the same
// upstream exchanges and must reproduce these goldens.
//
// `vitest run --update --project parity:gateway` regenerates the cases,
// authorities, goldens and manifest under conformance/parity. A failing case
// prints the curl commands that reproduce it; TOKEDEX_PARITY_SERVE=<case id>
// keeps that case's gateway listening on 127.0.0.1:4590 for ten minutes.
//
// The reference is several test files, which Vitest runs on separate workers.
// This one holds what spans the corpus: it alone writes the authorities and
// the manifest and removes stale files, all from the full case list and never
// from the case files on disk, so it gives the same result alone, before or
// beside the others. Each parity.reference.<driver file>.test.ts runs the
// cases of one driver file (parity.fixtures.ts, `driverFile`) and writes only
// their case files and goldens.
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import {
  AUTHORITIES_PATH, CATALOGUE_FILES, CONTRACT_FILES, CORPUS_ROOT, MANIFEST_PATH, REPOSITORY_ROOT, canonicalJson, casePath, codePointOrder,
  corpusIds, driverTestFileNames, fileDigest, gatewayOnly, goldenPath, operations, packAuthorities, sha256, type Manifest,
} from '../../../sdk/src/parity.fixtures.js';
import { parityBindings, startParityGateway } from './parity/gateway.fixtures.js';
import { REFERENCE_TEST_FILE_PREFIX, REGENERATE, caseFiles, corpus, updating } from './parity/reference.fixtures.js';

const authorityFile = packAuthorities(corpus.authorities);

describe('the parity corpus', () => {
  test('authorities are the sealed closures the cases serve', async () => {
    await expect(authorityFile).toMatchFileSnapshot(AUTHORITIES_PATH);
  });

  test('the manifest pins the cases, authorities, contract and catalogue the goldens were written from', async () => {
    const manifest: Manifest = {
      schemaVersion: 'parity-manifest.v1',
      catalogue: Object.fromEntries(CATALOGUE_FILES.map((path) => [path, fileDigest(path)])),
      contract: Object.fromEntries(CONTRACT_FILES.map((path) => [path, fileDigest(path)])),
      cases: Object.fromEntries([...caseFiles].sort(([left], [right]) => codePointOrder(left, right)).map(([id, text]) => [id, sha256(text)])),
      authorities: sha256(authorityFile),
    };
    const text = canonicalJson(manifest);
    // A catalogue or case change makes the whole corpus stale; say how to regenerate it.
    if (!updating() && existsSync(MANIFEST_PATH) && readFileSync(MANIFEST_PATH, 'utf8') !== text) {
      throw new Error(`The parity corpus is stale: the catalogue, a case definition or the contract changed since its goldens were written. Regenerate it (catalogue:generate does this too): ${REGENERATE}`);
    }
    await expect(text).toMatchFileSnapshot(MANIFEST_PATH);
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

  // Each of the driver's other test files runs the driver file it is named after, so their names show that every
  // driver file runs, and runs once.
  test('every driver file has its test file', () => {
    const here = fileURLToPath(import.meta.url);
    const others = readdirSync(dirname(here)).filter((name) => name.startsWith(REFERENCE_TEST_FILE_PREFIX) && name.endsWith('.test.ts') && name !== basename(here));
    expect(others.sort(codePointOrder)).toEqual(driverTestFileNames(REFERENCE_TEST_FILE_PREFIX).sort(codePointOrder));
  });
});
