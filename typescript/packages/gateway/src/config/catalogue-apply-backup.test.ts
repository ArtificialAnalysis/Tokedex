import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'vitest';
import { createInMemoryAuditJournal } from '@tokedex/ports';
import { CatalogueArtifactSchema, sealArtifact } from '@tokedex/provider-configuration';
import { predecessorStore } from './predecessor-store.fixtures.js';
import { leastBusyAuthoring } from './retired-catalogue-shapes.fixtures.js';
import { authoringDigest } from '../compiled/admin-configuration.js';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { disabledAdminEntries } from '../compiled/admin-lifecycle.js';
import { runAdminCommand } from '../compiled/admin-command.js';
import type { Backends } from '../runtime/backends.js';

/** Apply this build's catalogue over a store holding `old`, with the exact review digest, and return the new report. */
async function apply(old: CompiledGatewayAuthoring, current: ReturnType<typeof defaultTestAuthority>) {
  const f = await predecessorStore(old, { current });
  const replaced = (await f.documents.read()).catalogue!;
  const backends = { configStore: f.open(), auditJournal: createInMemoryAuditJournal() } as unknown as Backends;
  const preview = JSON.parse(await runAdminCommand(['preview'], backends, f.env, current)) as { reviewDigest: string; changed: unknown };
  await runAdminCommand(['apply', '--acknowledge', preview.reviewDigest], backends, f.env, current);
  const report = (await f.open().read())!.catalogueReports!.at(-1)!;
  assert.equal(report.backup, `/synthetic/replaced-${createHash('sha256').update(replaced).digest('hex').slice(0, 16)}`);
  assert.equal(f.backups.get(report.backup), replaced, 'the backup holds the exact replaced bytes');
  assert.equal(report.source, authoringDigest(old));
  assert.equal(report.target, authoringDigest(current.authoring));
  assert.equal(report.acknowledgedAt, null);
  return { report, preview };
}

function withCatalogue(current: ReturnType<typeof defaultTestAuthority>, edit: (catalogue: Record<string, unknown> & { models: Record<string, unknown>[] }) => void) {
  const { revision: _revision, contentDigest: _digest, ...catalogue } = CatalogueArtifactSchema.parse(current.authoring.catalogue);
  edit(catalogue as never);
  return { ...current.authoring, catalogue: sealArtifact('catalogue.v1', catalogue as never) } as CompiledGatewayAuthoring;
}

test('catalogue apply saves the replaced catalogue document and its report names the backup', async () => {
  const current = defaultTestAuthority();
  const old = withCatalogue(current, (catalogue) => { catalogue.models.push({ modelId: 'synthetic-retired-model', displayName: 'Synthetic retired model' }); });
  const { report } = await apply(old, current);
  assert.deepEqual(report.modelsRemoved, ['synthetic-retired-model']);
  assert.equal(report.comparisonUnavailable, undefined);
});

test('catalogue apply over a retired routing shape reports through the rewrite and names the backup', async () => {
  const current = defaultTestAuthority();
  const { report, preview } = await apply(leastBusyAuthoring(current.authoring).authoring, current);
  assert.notEqual(preview.changed, null, 'the retired shape is compared');
  assert.equal(report.comparisonUnavailable, undefined);
  assert.deepEqual(report.modelsRemoved, []);
});

test('catalogue apply over a catalogue this build cannot read still names the backup in a minimal report', async () => {
  const current = defaultTestAuthority();
  const old = withCatalogue(current, (catalogue) => { catalogue.models[0] = { ...catalogue.models[0], retiredField: true }; });
  const { report, preview } = await apply(old, current);
  assert.equal(preview.changed, null, 'no comparison is computed');
  assert.equal(report.comparisonUnavailable, true);
  assert.deepEqual([report.modelsAdded, report.modelsRemoved, report.priceChanges], [[], [], []]);
});

test('a minimal report counts detached routers in its disabled entries, as a full report does', async () => {
  const current = createInstalledCompiledGatewayAuthority();
  const old = withCatalogue(current, (catalogue) => { catalogue.models[0] = { ...catalogue.models[0], retiredField: true }; });
  const f = await predecessorStore(old, { current });
  const backends = { configStore: f.open(), auditJournal: createInMemoryAuditJournal() } as unknown as Backends;
  const preview = JSON.parse(await runAdminCommand(['preview'], backends, f.env, current)) as { reviewDigest: string };
  await runAdminCommand(['apply', '--acknowledge', preview.reviewDigest], backends, f.env, current);
  const state = (await f.open().read())!;
  const report = state.catalogueReports!.at(-1)!;
  assert.equal(report.comparisonUnavailable, true);
  assert.deepEqual(report.disabled, disabledAdminEntries(state, current).map(({ kind, id, message }) => ({ kind, id, reason: message })));
});

