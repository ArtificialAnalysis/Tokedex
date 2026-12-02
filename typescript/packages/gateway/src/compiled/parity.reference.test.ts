// The parity reference: every corpus case runs against the compiled gateway
// on loopback with the system curl, and what curl sent and received is the
// case's golden. The TypeScript, Python and Rust SDK drivers replay the same
// upstream exchanges and must reproduce these goldens.
//
// `vitest run --update --project parity:gateway` regenerates the cases,
// authorities, goldens and manifest under conformance/parity. A failing case
// prints the curl commands that reproduce it; TOKEDEX_PARITY_SERVE=<case id>
// keeps that case's gateway listening on 127.0.0.1:4590 for ten minutes.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { relative } from 'node:path';

import { describe, expect, test } from 'vitest';

import {
  AUTHORITIES_PATH, CATALOGUE_FILES, CONTRACT_FILES, CORPUS_ROOT, MANIFEST_PATH, REPOSITORY_ROOT, canonicalJson, casePath, checkWire, codePointOrder,
  corpusIds, fileDigest, gatewayOnly, goldenPath, operations, packAuthorities, parityShard, sha256, shardOf, type Json, type JsonObject, type Manifest, type ParityCase,
} from '../../../sdk/src/parity.fixtures.js';
import { buildCorpus } from './parity/corpus.fixtures.js';
import { parityBindings, runReference, runTypescriptReference, startParityGateway, stepRequest, type ReferenceRun } from './parity/gateway.fixtures.js';

const corpus = buildCorpus();
const caseFiles = new Map(corpus.cases.map((kase) => [kase.id, canonicalJson(kase)]));
const authorityFile = packAuthorities(corpus.authorities);

const REGENERATE = 'pnpm -C typescript exec vitest run --update --project parity:gateway';

const updating = (): boolean => (expect.getState() as unknown as { snapshotState?: { _updateSnapshot?: string } }).snapshotState?._updateSnapshot === 'all';

/** The gateway-side expectations each case states, checked before its golden is compared. */
function checkReference(kase: ParityCase, run: ReferenceRun): void {
  const { outcome } = run.golden;
  const expected = kase.expect;
  expect(outcome.accepted, `gateway outcome: ${JSON.stringify(outcome.accepted ? null : outcome.error)}`).toBe(expected.accepted);
  expect(run.upstream.length, 'gateway upstream dispatch count').toBe(expected.dispatches);
  if (!outcome.accepted) {
    const error = outcome.error as JsonObject;
    const message = String(error.message ?? '');
    if (expected.status !== undefined) expect(outcome.status, 'gateway HTTP status').toBe(expected.status);
    if (expected.streamErrorCode !== undefined) {
      expect(outcome.status, 'an in-stream refusal follows HTTP success').toBe(200);
      expect(error.code).toBe(expected.streamErrorCode);
    }
    for (const fragment of [expected.issuePath, expected.messageIncludes]) if (fragment !== undefined) expect(message).toContain(fragment);
  } else {
    kase.steps.forEach((step, index) => checkWire(step.operation, run.results[index]));
  }
  if (expected.upstreamBody !== undefined) {
    const body = run.upstream[0]?.body as JsonObject;
    for (const [key, value] of Object.entries(expected.upstreamBody as JsonObject)) expect(body[key], `upstream ${key}`).toEqual(value);
  }
}

// A CI leg runs one slice of the cases (PARITY_SHARD); the corpus-wide checks run in the first.
const shard = parityShard();
const firstShard = shard.index === 1;

describe.runIf(firstShard)('the parity corpus', () => {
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
});

describe.concurrent('curl against the self-hosted gateway', () => {
  // Each case runs from its file's text, exactly as the SDK drivers read it.
  for (const kase of shardOf(corpus.cases).map((generated) => JSON.parse(caseFiles.get(generated.id)!) as ParityCase)) {
    const serve = process.env.TOKEDEX_PARITY_SERVE === kase.id;
    test(kase.id, async ({ expect }) => {
      const authority = corpus.authorities.get(kase.authority) as never;
      const caseText = caseFiles.get(kase.id)!;
      await expect(caseText).toMatchFileSnapshot(casePath(kase.id));
      if (serve) {
        const gateway = await startParityGateway(kase, authority, 4590);
        console.log(`Serving ${kase.id} on ${gateway.baseUrl}; its first step:\n${JSON.stringify(stepRequest(kase.steps[0]!, kase.steps[0]!.body ?? {}), null, 2)}`);
        await new Promise((resolve) => setTimeout(resolve, 600_000));
        await gateway.close();
        return;
      }
      const run = kase.reference === 'typescript' ? await runTypescriptReference(kase, authority) : await runReference(kase, authority);
      try {
        checkReference(kase, run);
        await corpus.referenceChecks.get(kase.id)?.(run);
        const golden = { ...run.golden, caseDigest: sha256(caseText) };
        await expect(canonicalJson(golden)).toMatchFileSnapshot(goldenPath(kase.id));
      } catch (error) {
        if (error instanceof Error) {
          error.message += `\n\nIf the catalogue or the case definition changed, regenerate the corpus: ${REGENERATE}`;
          error.message += `\n\nReproduce with curl (TOKEDEX_PARITY_SERVE=${kase.id} serves this case on 127.0.0.1:4590):\n${run.commands.join('\n')}`;
        }
        throw error;
      }
    });
  }
});

// A golden written for an older case file is stale even when its own content still matches.
test('no golden was written from a different case file', () => {
  if (updating()) return;
  for (const kase of shardOf(corpus.cases)) {
    if (!existsSync(goldenPath(kase.id))) continue;
    const golden = JSON.parse(readFileSync(goldenPath(kase.id), 'utf8')) as { caseDigest: string };
    expect(golden.caseDigest, kase.id).toBe(sha256(caseFiles.get(kase.id)!));
  }
});
