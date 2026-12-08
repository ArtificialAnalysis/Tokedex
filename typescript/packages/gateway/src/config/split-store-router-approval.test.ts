import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { createSplitConfigStore, exposureSummaryOf } from './split-store.js';
import { nextStoreState } from './store-state.js';
import { installedRouterMemberEdit } from './split-store.fixtures.js';
import { runAdminCommand } from '../compiled/admin-command.js';
import type { Backends } from '../runtime/backends.js';

test('saved router plan approvals bind cold and warm reads to the issuing catalogue publication', async (t) => {
  const { f, installed, before, edit, candidateDigest, catalogueBefore } = await installedRouterMemberEdit(t);
  await f.store.write(nextStoreState(before, edit), { approvedDetachedPlan: candidateDigest });
  const savedOperator = JSON.parse(await readFile(f.path, 'utf8')) as Record<string, unknown>;
  const catalogueBeforePublication = catalogueBefore.storePublicationId;
  // The approval records what the approved plan serves, so a later build compares router-scoped keys with it.
  const approvedSummary = exposureSummaryOf(installed.resolve!(edit), installed.detachedRouters!);
  assert.deepEqual((savedOperator['detachedPlanApproval'] as { exposureSummary?: unknown }).exposureSummary, approvedSummary);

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

test('an approved router member edit on a store published without an exposure summary saves without replacing the catalogue', async (t) => {
  const { f, installed, edit, candidateDigest } = await installedRouterMemberEdit(t);
  const { exposureSummary: _summary, ...legacy } = JSON.parse(await readFile(f.cataloguePath, 'utf8')) as Record<string, unknown>;
  const legacyBytes = `${JSON.stringify(legacy, null, 2)}\n`;
  await writeFile(f.cataloguePath, legacyBytes);
  const store = createSplitConfigStore(f.raw, f.env, installed);
  const state = (await store.read())!;
  await store.write(nextStoreState(state, edit), { approvedDetachedPlan: candidateDigest });
  assert.equal(await readFile(f.cataloguePath, 'utf8'), legacyBytes, 'the catalogue document is left as published');
  assert.ok(await createSplitConfigStore(f.raw, f.env, installed).read());
});

test('startup records the exposure summary a store holding this build\'s catalogue was published without, once', async (t) => {
  const { f } = await installedRouterMemberEdit(t);
  const { exposureSummary: summary, ...legacy } = JSON.parse(await readFile(f.cataloguePath, 'utf8')) as Record<string, unknown>;
  assert.ok(summary !== undefined);
  await writeFile(f.cataloguePath, `${JSON.stringify(legacy, null, 2)}\n`);
  const legacyBytes = `${JSON.stringify(legacy, null, 2)}\n`;
  const check = async (env = f.env) => JSON.parse(await runAdminCommand(['check'], { configStore: createSplitConfigStore(f.raw, env, f.installed),
    openAccessForReview: async () => ({ store: { load: async () => ({ revision: 1, keys: [], entities: [] }) }, close: async () => {} }) } as unknown as Backends, env, f.installed)) as { outcome: string; changes: boolean };
  // check says startup writes, so a pre-upgrade hook backs up first.
  expect(await check()).toMatchObject({ outcome: 'unchanged', changes: true, message: expect.stringContaining('keeping the current one as a backup') });
  // Under review, startup writes nothing on its own.
  const review = { ...f.env, TOKEDEX_CATALOGUE_UPGRADE: 'review' };
  assert.equal((await check(review)).changes, false);
  await createSplitConfigStore(f.raw, review, f.installed).readAtStartup();
  assert.equal(await readFile(f.cataloguePath, 'utf8'), legacyBytes);
  const warnings: string[] = [];
  await createSplitConfigStore(f.raw, f.env, f.installed, (message) => warnings.push(message)).readAtStartup();
  const recorded = await readFile(f.cataloguePath, 'utf8');
  assert.deepEqual(JSON.parse(recorded), { ...legacy, exposureSummary: summary }, 'only the summary is added');
  const event = warnings.map((line) => JSON.parse(line) as { event: string; backup?: string }).find(({ event }) => event === 'catalogue_exposure_summary_recorded');
  assert.equal(await readFile(event!.backup!, 'utf8'), legacyBytes, 'the document it replaced is kept as a backup');
  await createSplitConfigStore(f.raw, f.env, f.installed).readAtStartup();
  assert.equal(await readFile(f.cataloguePath, 'utf8'), recorded, 'a later start writes nothing');
  assert.equal((await check()).changes, false);
  // A summary this build cannot read, such as a newer build's, is never replaced.
  const newer = `${JSON.stringify({ ...legacy, exposureSummary: { schemaVersion: 'gateway-exposure-summary.v9' } }, null, 2)}\n`;
  await writeFile(f.cataloguePath, newer);
  assert.equal((await check()).changes, false);
});

test('restoring a catalogue backup drops the exposure summary from the router plan approval, which earlier releases refuse', async (t) => {
  const { f, installed, before, edit, candidateDigest } = await installedRouterMemberEdit(t);
  await f.store.write(nextStoreState(before, edit), { approvedDetachedPlan: candidateDigest });
  const saved = JSON.parse(await readFile(f.path, 'utf8')) as { detachedPlanApproval: Record<string, unknown> };
  assert.ok(saved.detachedPlanApproval['exposureSummary'] !== undefined);
  // A backup to restore: the catalogue a moment before, as a restore of any earlier catalogue would be.
  const current = await readFile(f.cataloguePath, 'utf8');
  const earlier = `${JSON.stringify({ ...JSON.parse(current) as object, exposureSummary: undefined }, null, 2)}\n`;
  const id = `replaced-${createHash('sha256').update(earlier).digest('hex').slice(0, 16)}`;
  await f.raw.transaction(() => ({ catalogueBackup: { id, document: earlier }, result: undefined }));
  const store = createSplitConfigStore(f.raw, f.env, installed);
  const restore = await store.prepareCatalogueRestore(f.raw.catalogueBackupLocation(id), createHash('sha256').update(current).digest('hex'));
  await restore.persist();
  const { exposureSummary: _dropped, ...approval } = saved.detachedPlanApproval;
  assert.deepEqual((JSON.parse(await readFile(f.path, 'utf8')) as typeof saved).detachedPlanApproval, approval, 'the approval stays, without its summary');
  assert.equal(await readFile(f.cataloguePath, 'utf8'), earlier);
});

test('a catalogue restore that fails before the catalogue is written leaves settings earlier releases read, and runs again with the same digest', async (t) => {
  const { f, installed, before, edit, candidateDigest } = await installedRouterMemberEdit(t);
  await f.store.write(nextStoreState(before, edit), { approvedDetachedPlan: candidateDigest });
  const current = await readFile(f.cataloguePath, 'utf8');
  const earlier = `${JSON.stringify({ ...JSON.parse(current) as object, exposureSummary: undefined }, null, 2)}\n`;
  const id = `replaced-${createHash('sha256').update(earlier).digest('hex').slice(0, 16)}`;
  await f.raw.transaction(() => ({ catalogueBackup: { id, document: earlier }, result: undefined }));
  // The catalogue write fails once, as a failed rename of catalogue.json would.
  let failures = 1;
  const failing: typeof f.raw = { ...f.raw, transaction: (operation, options) => f.raw.transaction((pair) => {
    const mutation = operation(pair);
    if (mutation.catalogue !== undefined && failures-- > 0) throw new Error('injected catalogue write failure');
    return mutation;
  }, options) };
  const digest = createHash('sha256').update(current).digest('hex');
  const store = createSplitConfigStore(failing, f.env, installed);
  await assert.rejects((await store.prepareCatalogueRestore(f.raw.catalogueBackupLocation(id), digest)).persist(), /injected catalogue write failure/u);
  const saved = JSON.parse(await readFile(f.path, 'utf8')) as { detachedPlanApproval: Record<string, unknown> };
  assert.equal(saved.detachedPlanApproval['exposureSummary'], undefined, 'the settings document no longer holds what earlier releases refuse');
  assert.equal(await readFile(f.cataloguePath, 'utf8'), current);
  await (await store.prepareCatalogueRestore(f.raw.catalogueBackupLocation(id), digest)).persist();
  assert.equal(await readFile(f.cataloguePath, 'utf8'), earlier);
});

test('catalogue check refuses, as startup does, this build\'s catalogue serving a router plan nobody approved', async (t) => {
  const { f, installed, before, edit, candidateDigest } = await installedRouterMemberEdit(t);
  await f.store.write(nextStoreState(before, edit), { approvedDetachedPlan: candidateDigest });
  const { detachedPlanApproval: _approval, ...unapproved } = JSON.parse(await readFile(f.path, 'utf8')) as Record<string, unknown>;
  await writeFile(f.path, JSON.stringify(unapproved, null, 2) + '\n');
  const store = createSplitConfigStore(f.raw, f.env, installed);
  await assert.rejects(store.readAtStartup(), /effective detached router plan was not approved/u);
  const backends = { configStore: store, openAccessForReview: async () => ({ store: { load: async () => ({ revision: 1, keys: [], entities: [] }) }, close: async () => {} }) } as unknown as Backends;
  const check = JSON.parse(await runAdminCommand(['check'], backends, f.env, installed)) as { outcome: string; changes: boolean; message: string };
  assert.deepEqual([check.outcome, check.changes], ['refused', false]);
  assert.match(check.message, /effective detached router plan was not approved/u);
});
