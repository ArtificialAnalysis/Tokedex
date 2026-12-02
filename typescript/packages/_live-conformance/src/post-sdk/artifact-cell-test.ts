// How the gateway-artifact part files register their cells: one at a time by
// default, or several at once when AA_ARTIFACT_CELL_CONCURRENCY is above 1, at
// most that many (the projects' maxConcurrency caps them). Overlap only pays
// on a runner with cores to spare: a cell spends most of its time starting its
// own gateway child. CI runs two Node cells together and six Docker cells.
//
// A cell that may overlap others cannot rely on Vitest's one current test to
// name it, so its body runs in a read-tracing harness's case scope when one is
// installed; without one the body runs directly.
import { test, type TestContext } from 'vitest';

/** The configured cell concurrency: 1 when unset, otherwise a positive integer. */
export function artifactCellConcurrency(value: string | undefined): number {
  if (value === undefined || value === '') return 1;
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error(`AA_ARTIFACT_CELL_CONCURRENCY must be a positive integer, not ${JSON.stringify(value)}`);
  return count;
}

/** How many cells of one part file run at once. */
export const ARTIFACT_CELL_CONCURRENCY = artifactCellConcurrency(process.env.AA_ARTIFACT_CELL_CONCURRENCY);

type CaseScope = { run<T>(task: TestContext['task'], body: () => T): T };
const CASE_SCOPE = Symbol.for('aa-router.shipped-reads.case-scope');

/** Runs a cell's body as its own case for a read-tracing harness, when one is installed. */
export function inArtifactCellScope<T>(context: TestContext, body: () => T): T {
  const scope = (globalThis as Record<symbol, CaseScope | undefined>)[CASE_SCOPE];
  return scope === undefined ? body() : scope.run(context.task, body);
}

/** Registers one artifact cell, concurrent with its neighbours when the concurrency is above 1. */
export function artifactCellTest(name: string, body: () => Promise<unknown>): void {
  const run = async (context: TestContext) => { await inArtifactCellScope(context, body); };
  if (ARTIFACT_CELL_CONCURRENCY > 1) test.concurrent(name, run);
  else test(name, run);
}
