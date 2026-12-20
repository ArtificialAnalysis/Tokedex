import assert from 'node:assert/strict';
import { test } from 'vitest';
import { predecessorStore } from './predecessor-store.fixtures.js';
import { COOLDOWN, forwardedForcedChoiceAuthoring, leastBusyAuthoring, measuredSpeedAuthoring } from './retired-catalogue-shapes.fixtures.js';
import { adminDependencyChanges, createAdminConfiguration } from '../compiled/admin-configuration.js';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

const storeOf = (old: CompiledGatewayAuthoring, knownPredecessor = true) => predecessorStore(old, { knownPredecessor });

test('a known predecessor with retired least-busy routing is compared through the retired-shape table, in memory only', async () => {
  const current = defaultTestAuthority();
  const { authoring, leastBusy } = leastBusyAuthoring(current.authoring);
  assert.throws(() => createAdminConfiguration(authoring), /cooldown/, 'this build cannot compile the retired shape directly');
  const { store, documents } = await storeOf(authoring);
  const stored = await documents.read();
  const { review } = await store.prepareCatalogueReplacement([]);
  assert.ok(review.added !== null && review.removed !== null && review.changed !== null && review.dependencyChanges !== null);
  assert.deepEqual(review.retiredBehaviour, [{ shape: 'least-busy-routing.v1', change: 'Routing changes from least-busy to ordered',
    retiredBy: 'Remove the least-busy routing strategy', groupIds: leastBusy }]);
  assert.deepEqual(await documents.read(), stored, 'the rewritten baseline is never written');
});

test('a retired shape that differs from the table in any field leaves the comparison uncomputed', async () => {
  const current = defaultTestAuthority();
  const { authoring } = leastBusyAuthoring(current.authoring, { ...COOLDOWN, cooldownMs: 30001 });
  const { store } = await storeOf(authoring);
  const { review } = await store.prepareCatalogueReplacement([]);
  assert.equal(review.added, null);
  assert.equal(review.dependencyChanges, null);
  assert.equal(review.unknownSemanticChange, true);
  assert.equal(review.retiredBehaviour, undefined);
});

test('a known predecessor that forwarded an unhonoured forced tool choice is compared without it, in memory only', async () => {
  const current = defaultTestAuthority();
  const { authoring, groups } = forwardedForcedChoiceAuthoring(current.authoring);
  assert.ok(groups.length > 0);
  assert.throws(() => createAdminConfiguration(authoring), /closed semantic feature authority/, 'this build cannot compile the retired shape directly');
  const { store, documents } = await storeOf(authoring);
  const stored = await documents.read();
  const { review } = await store.prepareCatalogueReplacement([]);
  assert.ok(review.added !== null && review.removed !== null && review.changed !== null && review.dependencyChanges !== null);
  assert.equal(review.unknownSemanticChange, false);
  assert.deepEqual(review.retiredBehaviour, [{ shape: 'forward-unhonoured-forced-tool-choice.v1',
    change: 'A required or named tool choice the model does not honour is refused instead of forwarded',
    retiredBy: 'Refuse a forced tool choice the model may not honour, under either policy', groupIds: groups }]);
  assert.deepEqual(await documents.read(), stored, 'the rewritten baseline is never written');
});

test('a forwarded forced choice that differs from the table leaves the comparison uncomputed', async () => {
  const current = defaultTestAuthority();
  const { authoring } = forwardedForcedChoiceAuthoring(current.authoring, 'provider.degradation.tools.choice_unhonoured');
  const { store } = await storeOf(authoring);
  const { review } = await store.prepareCatalogueReplacement([]);
  assert.equal(review.added, null);
  assert.equal(review.dependencyChanges, null);
  assert.equal(review.unknownSemanticChange, true);
  assert.equal(review.retiredBehaviour, undefined);
});

test('a known predecessor that stored the measured speed under its earlier name is reviewed as it would be under today\'s, in memory only', async () => {
  const current = defaultTestAuthority();
  const earlier = measuredSpeedAuthoring(current.authoring, ['medianAnswerOutputTokensPerSecond']);
  assert.throws(() => createAdminConfiguration(earlier), /medianAnswerOutputTokensPerSecond/, 'this build cannot compile the earlier name directly');
  const { store, documents } = await storeOf(earlier);
  const stored = await documents.read();
  const { review } = await store.prepareCatalogueReplacement([]);
  const today = (await (await storeOf(measuredSpeedAuthoring(current.authoring, ['outputTokensPerSecond']))).store.prepareCatalogueReplacement([])).review;
  assert.ok(review.added !== null && review.dependencyChanges !== null);
  const outcome = ({ verdict, reasons, added, removed, changed, unknownSemanticChange, dependencyChanges }: typeof review) =>
    ({ verdict, reasons, added, removed, changed, unknownSemanticChange, dependencyChanges });
  assert.deepEqual(outcome(review), outcome(today));
  assert.equal(review.verdict, 'automatic');
  assert.deepEqual(review.retiredBehaviour, [], 'a rename retires no behaviour');
  assert.deepEqual(await documents.read(), stored, 'the rewritten baseline is never written');
});

test('a variant that stored the measured speed under both names leaves the comparison uncomputed', async () => {
  const current = defaultTestAuthority();
  const { store } = await storeOf(measuredSpeedAuthoring(current.authoring, ['medianAnswerOutputTokensPerSecond', 'outputTokensPerSecond']));
  const { review } = await store.prepareCatalogueReplacement([]);
  assert.equal(review.added, null);
  assert.equal(review.unknownSemanticChange, true);
  assert.equal(review.retiredBehaviour, undefined);
});

test('dependency changes outside the exposure rows are listed by path and record', async () => {
  const current = defaultTestAuthority();
  const { authoring } = leastBusyAuthoring(current.authoring);
  const { store } = await storeOf(authoring);
  const { review } = await store.prepareCatalogueReplacement([]);
  const routing = review.dependencyChanges!.find((change) => change.path === 'routingStrategyRegistry.strategies');
  assert.equal(routing, undefined, 'the rewritten baseline routes with the installed ordered strategy');
  const unchanged = await storeOf(current.authoring);
  assert.deepEqual((await unchanged.store.prepareCatalogueReplacement([])).review.dependencyChanges, []);
});

test('a catalogue document carrying a later build\'s exposure summary is read', async () => {
  const current = defaultTestAuthority();
  const { store, documents } = await storeOf(current.authoring);
  const pair = await documents.read();
  const catalogue = JSON.parse(pair.catalogue!) as Record<string, unknown>;
  await documents.transaction(() => ({ catalogue: `${JSON.stringify({ ...catalogue, exposureSummary: { schemaVersion: 'later.v1' } }, null, 2)}\n`, result: undefined }));
  assert.ok(await store.read());
});

test('a retired shape in a catalogue that is not a known predecessor is refused without consulting the table', async () => {
  const current = defaultTestAuthority();
  const { authoring } = leastBusyAuthoring(current.authoring);
  const { store, documents } = await storeOf(authoring, false);
  const stored = await documents.read();
  await assert.rejects(store.prepareCatalogueReplacement([]), /out of sync/);
  assert.deepEqual(await documents.read(), stored);
});

test('a changed dependency that is not a record collection lists its changed fields', () => {
  const current = defaultTestAuthority().authoring;
  const withManifests = (manifests: object) => ({ ...current, adapterRegistry: { ...(current.adapterRegistry as object), manifests } }) as unknown as CompiledGatewayAuthoring;
  assert.deepEqual(adminDependencyChanges(withManifests({ kept: 1, changed: 1, dropped: 1 }), withManifests({ kept: 1, changed: 2 })),
    [{ path: 'adapterRegistry.manifests', count: 2, ids: ['changed', 'dropped'] }]);
});
