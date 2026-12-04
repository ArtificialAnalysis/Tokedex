import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'vitest';
import { createSplitConfigStore } from './split-store.js';
import { nextStoreState } from './store-state.js';
import { installedRouterMemberEdit } from './split-store.fixtures.js';

test('republishing the catalogue retires an operator router approval until the new plan is reviewed', async (t) => {
  const { f, installed, before, edit, candidateDigest, catalogueBytes, catalogueBefore, readPlanDigest } = await installedRouterMemberEdit(t);
  await f.store.write(nextStoreState(before, edit), { approvedDetachedPlan: candidateDigest });
  const approvedOperator = await readFile(f.path, 'utf8');

  // A newer publication of the same catalogue authoring retires the approval:
  // it never survives or revives across a catalogue republication.
  const republished = { ...(JSON.parse(catalogueBytes) as Record<string, unknown>), storeGeneration: (JSON.parse(catalogueBytes) as { storeGeneration: number }).storeGeneration + 1,
    storePublicationId: '11111111-1111-4111-8111-111111111111' };
  await writeFile(f.cataloguePath, JSON.stringify(republished, null, 2) + '\n');
  await assert.rejects(createSplitConfigStore(f.raw, f.env, installed).read(), /effective detached router plan was not approved/);
  await assert.rejects(createSplitConfigStore(f.raw, f.env, installed).readAtStartup(), /effective detached router plan was not approved/);
  await writeFile(f.cataloguePath, catalogueBytes);

  // A reviewed reapply of the same authoring records the plan as reviewed, and
  // the operator approval it outlives no longer counts.
  const reviewer = createSplitConfigStore(f.raw, f.env, installed);
  await reviewer.read();
  const preview = await reviewer.prepareCatalogueReplacement([]);
  assert.equal(preview.review.detachedPlan?.previousDigest, catalogueBefore.detachedPlanDigest);
  assert.equal(preview.review.detachedPlan?.candidateDigest, candidateDigest);
  const reapply = await reviewer.prepareCatalogueReplacement([], undefined, preview.review.reviewDigest);
  await reviewer.write(reapply.candidate);
  const reapplied = JSON.parse(await readFile(f.cataloguePath, 'utf8')) as { storePublicationId: string; detachedPlanDigest: string };
  assert.notEqual(reapplied.storePublicationId, catalogueBefore.storePublicationId);
  assert.equal(reapplied.detachedPlanDigest, candidateDigest);
  assert.equal(await readFile(f.path, 'utf8'), approvedOperator, 'a catalogue apply keeps the operator bytes');
  assert.equal(readPlanDigest((await createSplitConfigStore(f.raw, f.env, installed).readAtStartup())!), candidateDigest);
});
