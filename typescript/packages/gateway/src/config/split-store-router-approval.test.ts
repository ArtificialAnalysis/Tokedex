import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'vitest';
import { createSplitConfigStore } from './split-store.js';
import { nextStoreState } from './store-state.js';
import { installedRouterMemberEdit } from './split-store.fixtures.js';

test('saved router plan approvals bind cold and warm reads to the issuing catalogue publication', async (t) => {
  const { f, installed, before, edit, candidateDigest, catalogueBefore } = await installedRouterMemberEdit(t);
  await f.store.write(nextStoreState(before, edit), { approvedDetachedPlan: candidateDigest });
  const savedOperator = JSON.parse(await readFile(f.path, 'utf8')) as Record<string, unknown>;
  const catalogueBeforePublication = catalogueBefore.storePublicationId;

  // An unrelated settings save on the approving store must not leave it trusting
  // the reviewed plan for these routing settings: a replayed operator document
  // without its approval, or with another publication's, is refused by that
  // warm store as by a cold one.
  const warm = (await f.store.read())!;
  await f.store.write(nextStoreState(warm, { ...warm, config: { ...warm.config, upstreamErrorMessages: !warm.config.upstreamErrorMessages } }));
  const unrelated = JSON.parse(await readFile(f.path, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(unrelated['detachedPlanApproval'], savedOperator['detachedPlanApproval'], 'an unrelated save keeps the bound approval');
  const unrelatedBytes = await readFile(f.path, 'utf8');
  const { detachedPlanApproval: _kept, ...replayed } = unrelated;
  for (const replay of [replayed, { ...unrelated, detachedPlanApproval: { cataloguePublicationId: '00000000-0000-4000-8000-000000000000', planDigest: candidateDigest } }]) {
    await writeFile(f.path, JSON.stringify(replay, null, 2) + '\n');
    await assert.rejects(f.store.read(), /effective detached router plan was not approved/);
    await assert.rejects(createSplitConfigStore(f.raw, f.env, installed).read(), /effective detached router plan was not approved/);
  }
  await writeFile(f.path, unrelatedBytes);
  await f.store.read();

  // The saved settings fail closed without their approval, with an approval of
  // another catalogue publication or plan, or with an invalid one.
  const { detachedPlanApproval: _approval, ...unapproved } = savedOperator;
  for (const [operatorDocument, refusal] of [
    [unapproved, /effective detached router plan was not approved/],
    [{ ...savedOperator, detachedPlanApproval: { cataloguePublicationId: '00000000-0000-4000-8000-000000000000', planDigest: candidateDigest } }, /effective detached router plan was not approved/],
    [{ ...savedOperator, detachedPlanApproval: { cataloguePublicationId: catalogueBeforePublication, planDigest: catalogueBefore.detachedPlanDigest } }, /effective detached router plan was not approved/],
    [{ ...savedOperator, detachedPlanApproval: { cataloguePublicationId: 'not-a-publication', planDigest: candidateDigest } }, /invalid detached plan approval/],
    [{ ...savedOperator, detachedPlanApproval: { cataloguePublicationId: catalogueBeforePublication, planDigest: candidateDigest, extra: true } }, /unexpected field/],
  ] as const) {
    await writeFile(f.path, JSON.stringify(operatorDocument, null, 2) + '\n');
    await assert.rejects(createSplitConfigStore(f.raw, f.env, installed).read(), refusal);
    await assert.rejects(createSplitConfigStore(f.raw, f.env, installed).readAtStartup(), refusal);
  }
});
