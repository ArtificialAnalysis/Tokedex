// A catalogue report's acknowledgement against an operator-approved router
// plan: split from split-store-router-members.test.ts, whose other case is the
// split-store suite's heaviest, so neither file runs both.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { readFile } from 'node:fs/promises';
import { ModelGroupStrategyRegistrySnapshotSchema, sealArtifact, TenantConfigurationSchema } from '@tokedex/provider-configuration';
import { getInstalledRouterPlan } from '@tokedex/provider-runtime-assets/trusted-composition';
import { createSplitConfigStore, detachedRouterPlanDigest } from './split-store.js';
import { nextStoreState, type StoreState } from './store-state.js';
import { prepareAdminAliasEdit } from '../compiled/admin-lifecycle.js';
import { authoringDigest } from '../compiled/admin-configuration.js';
import { testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { acknowledgeCatalogueReport } from '../compiled/catalogue-report.js';
import { fixture } from './split-store.fixtures.js';

// The report reapply and acknowledgement repeatedly resolve the full catalogue
// and persist document pairs. Give this case room for those operations under CI load.
test('catalogue report acknowledgement never promotes an operator plan approval without catalogue review', async (t) => {
  const installed = createInstalledCompiledGatewayAuthority();
  // A known inline predecessor's upgrade publishes the report to acknowledge.
  const { revision: _revision, contentDigest: _digest, ...tenant } = TenantConfigurationSchema.parse(installed.authoring.tenantConfiguration);
  const [reviewed] = ModelGroupStrategyRegistrySnapshotSchema.parse(installed.authoring.modelGroupStrategyRegistry).strategies;
  const modelGroups = getInstalledRouterPlan().modelGroups.map(({ clientDialects: _dialects, strategySource: _source, modelGroupStrategy: _strategy, ...row }) => ({
    ...row, strategyRef: { modelGroupStrategyId: reviewed!.id, modelGroupStrategyVersion: reviewed!.version },
  }));
  const old = testAuthorityOver({ ...installed.authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, modelGroups }) });
  const f = await fixture(t, old);
  const store = createSplitConfigStore(f.raw, f.env, { ...installed, cataloguePredecessors: {
    target: authoringDigest(installed.authoring), predecessors: [{ digest: authoringDigest(old.authoring) }],
  } }, () => {});
  const upgraded = (await store.readAtStartup(({ persist }) => persist(), async () => []))!;
  const [report] = upgraded.catalogueReports!;
  assert.ok(report);

  // The operator approves the plan a source edit produces.
  const plan = (state: StoreState) => installed.resolve!(state).composition.admittedPlan!;
  const member = installed.memberRoots!.members.find((id) => id.endsWith('-messages'))!;
  const edit = prepareAdminAliasEdit(upgraded, installed, { sourceEdits: { [member]: { enabled: false } }, addresses: {} });
  const approvedDetachedPlan = detachedRouterPlanDigest(plan(edit).detachedRouterReview!);
  await store.write(nextStoreState(upgraded, edit), { approvedDetachedPlan });
  const approved = (await store.read())!;

  // Acknowledging the report rewrites the catalogue document, so it cannot
  // carry the operator approval into a newly published catalogue digest.
  const pair = await f.raw.read();
  await assert.rejects(store.write(nextStoreState(approved, acknowledgeCatalogueReport(approved, report.id))),
    /effective detached router plan changed without approval/);
  assert.deepEqual(await f.raw.read(), pair);

  // After a reviewed reapply records that plan, the acknowledgement publishes.
  const preview = await store.prepareCatalogueReplacement([]);
  assert.equal(preview.review.detachedPlan?.candidateDigest, approvedDetachedPlan);
  await store.write((await store.prepareCatalogueReplacement([], undefined, preview.review.reviewDigest)).candidate);
  const reapplied = (await store.read())!;
  await store.write(nextStoreState(reapplied, acknowledgeCatalogueReport(reapplied, report.id)));
  const acknowledged = (await createSplitConfigStore(f.raw, f.env, installed).readAtStartup())!;
  assert.equal(typeof acknowledged.catalogueReports?.find(({ id }) => id === report.id)?.acknowledgedAt, 'string');
  assert.equal(detachedRouterPlanDigest(plan(acknowledged).detachedRouterReview!), approvedDetachedPlan);
  assert.equal((JSON.parse(await readFile(f.cataloguePath, 'utf8')) as { detachedPlanDigest: string }).detachedPlanDigest, approvedDetachedPlan);
});
