// The pair of split-store documents the split-store suites start from:
// an operator document and its catalogue, seeded with one sealed provider
// credential, in a throwaway directory removed when the case ends.
import assert from 'node:assert/strict';
import { onTestFinished } from 'vitest';
import type { TestContext } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { memberOnlyGroupId } from '@tokedex/provider-configuration';
import { createFileDocumentPairStore } from './file-document-pair.js';
import { createSplitConfigStore, detachedRouterPlanDigest } from './split-store.js';
import { initialStoreState } from './store-state.js';
import { compactInstalledAuthority } from '../compiled/admin-authoring.fixtures.js';
import { initializeAdminState, prepareAdminAliasEdit } from '../compiled/admin-lifecycle.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import { builtInRouterTestAuthority, reviewedSourceGroupPair, defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

let splitStoreAuthority: ReturnType<typeof compactInstalledAuthority> | undefined;

/** The authority a fixture runs on unless its case names one: two Responses Groups and one reviewed ModelGroup. */
function splitStoreTestAuthority() {
  return splitStoreAuthority ??= compactInstalledAuthority(
    reviewedSourceGroupPair(defaultTestAuthority(), 'openai.responses').map((group) => group.groupId), ['aa-fast'],
  );
}

export async function fixture(t: TestContext, installed = splitStoreTestAuthority(), aliases?: Parameters<typeof initializeAdminState>[2]) {
  const dir = await mkdtemp('/tmp/catalogue-split-');
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const cataloguePath = join(dir, 'catalogue.json');
  const env = testEnv();
  const raw = createFileDocumentPairStore(path);
  const store = createSplitConfigStore(raw, env, installed);
  const state = initialStoreState(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } }, sealedKeys: { RETAINED_CREDENTIAL: {
    schemaVersion: 1, ciphertext: 'c3ludGhldGlj', nonce: 'c3ludGhldGlj', algorithm: 'AES-256-GCM', wrappedDek: 'c3ludGhldGlj',
    kekId: 'urn:synthetic:test-kek', kekVersion: 1,
    aad: { tenantId: 'oss-single-tenant', credentialBindingId: 'RETAINED_CREDENTIAL', providerSlot: 'gateway/env-binding', credentialVersion: 9, schemaVersion: 1 },
    createdAt: '2026-01-01T00:00:00.000Z', rewrappedAt: null,
  } }, credentialVersions: { RETAINED_CREDENTIAL: 9 } }, installed, aliases));
  await store.createIfAbsent(state);
  return { path, cataloguePath, store, installed, env, raw, state };
}

/** A source edit that removes one member from every installed router, with the exact approval it needs. */
export async function installedRouterMemberEdit(t: TestContext) {
  const installed = builtInRouterTestAuthority();
  const f = await fixture(t, installed);
  const before = (await f.store.read())!;
  const routers = new Set(installed.detachedRouters!.map(({ modelGroupId }) => modelGroupId));
  const plan = (state: typeof before) => installed.resolve!(state).composition.admittedPlan!;
  const routerRows = (admitted: ReturnType<typeof plan>) => admitted.modelGroups.filter(({ modelGroupId }) => routers.has(modelGroupId));
  const hasSource = ({ models }: ReturnType<typeof routerRows>[number], id: string) => {
    const memberOnly = memberOnlyGroupId(id);
    return models.some(({ deploymentGroups }) => deploymentGroups.some(({ groupId }) => groupId === id || groupId === memberOnly));
  };
  // Find a shared source in the already admitted plan. Recompiling the whole
  // catalogue for each potential member makes this selection quadratic.
  const installedRouters = routerRows(plan(before));
  assert.ok(installedRouters.length > 0);
  const member = installed.memberRoots!.members.find((id) => id.endsWith('-messages') &&
    installedRouters.every((router) => hasSource(router, id)));
  assert.ok(member, 'the installed routers need a shared Messages member');
  const edit = prepareAdminAliasEdit(before, installed, { sourceEdits: { [member]: { enabled: false } }, addresses: {} });
  const editedPlan = plan(edit);
  const editedRouters = routerRows(editedPlan);
  assert.deepEqual(editedRouters.map(({ modelGroupId }) => modelGroupId), installedRouters.map(({ modelGroupId }) => modelGroupId));
  assert.ok(editedRouters.every((router) => !hasSource(router, member)), 'the disabled source must leave every router');
  const candidateDigest = detachedRouterPlanDigest(editedPlan.detachedRouterReview!);
  const catalogueBytes = await readFile(f.cataloguePath, 'utf8');
  const catalogueBefore = JSON.parse(catalogueBytes) as { detachedPlanDigest: string; storePublicationId: string };
  assert.notEqual(candidateDigest, catalogueBefore.detachedPlanDigest);
  return { f, installed, before, edit, member, candidateDigest, catalogueBytes, catalogueBefore,
    readPlanDigest: (state: typeof before) => detachedRouterPlanDigest(plan(state).detachedRouterReview!) };
}
