import assert from 'node:assert/strict';
import { test } from 'vitest';
import { readFile } from 'node:fs/promises';
import { createSplitConfigStore, exposureSummaryOf } from './split-store.js';
import { nextStoreState } from './store-state.js';
import { installedRouterMemberEdit } from './split-store.fixtures.js';

test('an operator source edit that changes installed router membership publishes only its exactly approved plan', async (t) => {
  const { f, installed, before, edit, member, candidateDigest, catalogueBytes, catalogueBefore, readPlanDigest } = await installedRouterMemberEdit(t);

  // Unapproved or stale approvals leave both documents untouched.
  const pair = await f.raw.read();
  for (const approvedDetachedPlan of [undefined, catalogueBefore.detachedPlanDigest]) {
    await assert.rejects(f.store.write(nextStoreState(before, edit), approvedDetachedPlan === undefined ? undefined : { approvedDetachedPlan }),
      /effective detached router plan changed without approval/);
    assert.deepEqual(await f.raw.read(), pair);
  }
  // A catalogue replacement still cannot carry an operator change, approved or not.
  const replacement = await f.store.prepareCatalogueReplacement([]);
  const mixed = { ...replacement.candidate, adminConfiguration: edit.adminConfiguration!, compiledAuthoring: edit.compiledAuthoring! };
  await assert.rejects(f.store.write(mixed, { approvedDetachedPlan: candidateDigest }), /without approval|cannot change operator configuration/);
  assert.deepEqual(await f.raw.read(), pair);
  await f.store.read();

  await f.store.write(nextStoreState(before, edit), { approvedDetachedPlan: candidateDigest });
  assert.equal(await readFile(f.cataloguePath, 'utf8'), catalogueBytes, 'the catalogue publication is untouched');
  const savedOperator = JSON.parse(await readFile(f.path, 'utf8')) as Record<string, unknown>;
  const catalogueBeforePublication = catalogueBefore.storePublicationId;
  assert.deepEqual(savedOperator['detachedPlanApproval'], { cataloguePublicationId: catalogueBeforePublication, planDigest: candidateDigest,
    exposureSummary: exposureSummaryOf(installed.resolve!(edit), installed.detachedRouters!) });

  // A fresh gateway adopts the settings and the approved plan at startup and on reload.
  const restarted = createSplitConfigStore(f.raw, f.env, installed);
  for (const read of [await restarted.readAtStartup(), await restarted.read()]) {
    assert.deepEqual(read!.adminConfiguration!.aliases.sourceEdits, { [member]: { enabled: false } });
    assert.equal(readPlanDigest(read!), candidateDigest);
  }
});
