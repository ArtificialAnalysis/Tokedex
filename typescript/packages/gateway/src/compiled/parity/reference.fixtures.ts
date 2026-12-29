// What the parity reference's test files share: the corpus the installed
// catalogue generates, and the cases of one driver file, each run with curl
// against a gateway of its own.
import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, test } from 'vitest';

import {
  canonicalJson, casePath, checkWire, codePointOrder, driverFile, driverFileOfTestFile, goldenPath, sha256, type JsonObject, type ParityCase,
} from '../../../../sdk/src/parity.fixtures.js';
import { buildCorpus } from './corpus.fixtures.js';
import { runReference, runTypescriptReference, startParityGateway, stepRequest, type ReferenceRun } from './gateway.fixtures.js';

export const corpus = await buildCorpus();
/** Each case's file text by id: what the reference writes, and what each golden's `caseDigest` pins. */
export const caseFiles = new Map(corpus.cases.map((kase) => [kase.id, canonicalJson(kase)]));

export const REGENERATE = 'pnpm -C typescript exec vitest run --update --project parity:gateway';

export const updating = (): boolean => (expect.getState() as unknown as { snapshotState?: { _updateSnapshot?: string } }).snapshotState?._updateSnapshot === 'all';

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

/**
 * A golden's text with the served configuration's own digests named rather
 * than spelled. Every catalogue change moves them, and nothing else in a
 * golden. A digest that is not the served configuration's keeps its value, so
 * the golden still says the gateway reports the configuration it serves.
 */
function withoutConfigurationDigests(golden: string, { revision, contentDigest }: { readonly revision: string; readonly contentDigest: string }): string {
  return golden.replaceAll(`"${revision}"`, '"$configuration-revision"').replaceAll(`"${contentDigest}"`, '"$configuration-content-digest"');
}

/** The start of the name of each reference test file that runs one driver file's cases. */
export const REFERENCE_TEST_FILE_PREFIX = 'parity.reference.';

/**
 * Registers the cases of the driver file that the calling test file, which
 * passes its own `import.meta.url`, is named after: each writes or checks its
 * own case file and golden, and nothing else.
 */
export function describeReferenceCases(testFileUrl: string): void {
  const file = driverFileOfTestFile(testFileUrl, REFERENCE_TEST_FILE_PREFIX);
  const cases = corpus.cases.filter((kase) => driverFile(kase) === file).sort((left, right) => codePointOrder(left.id, right.id));

  describe.concurrent('curl against the self-hosted gateway', () => {
    // Each case runs from its file's text, exactly as the SDK drivers read it.
    for (const kase of cases.map((generated) => JSON.parse(caseFiles.get(generated.id)!) as ParityCase)) {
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
          const golden = canonicalJson({ ...run.golden, caseDigest: sha256(caseText) });
          await expect(withoutConfigurationDigests(golden, authority)).toMatchFileSnapshot(goldenPath(kase.id));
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
    for (const kase of cases) {
      if (!existsSync(goldenPath(kase.id))) continue;
      const golden = JSON.parse(readFileSync(goldenPath(kase.id), 'utf8')) as { caseDigest: string };
      expect(golden.caseDigest, kase.id).toBe(sha256(caseFiles.get(kase.id)!));
    }
  });
}
