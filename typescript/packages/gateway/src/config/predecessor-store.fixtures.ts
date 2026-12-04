// A split store as an earlier build left it: this build's operator document
// beside an earlier catalogue, held in memory with every catalogue backup a
// write saves.
import type { ConfigDocumentPair, ConfigDocumentPairStore, LockedAccessKeyScope } from '@tokedex/ports';
import { createSplitConfigStore, detachedRouterPlanDigest } from './split-store.js';
import { initialStoreState, type StoreState } from './store-state.js';
import { authoringDigest, createAdminConfiguration } from '../compiled/admin-configuration.js';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';
import { defaultTestAuthority, testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';

export async function predecessorStore(old: CompiledGatewayAuthoring, options: {
  readonly knownPredecessor?: boolean;
  /** The router plan digest the earlier build stored, when it is not the one this build derives; null stores none. */
  readonly storedPlanDigest?: string | null;
  /** An operator approval of a router plan, bound to the stored catalogue's publication: 'derived' approves the one this build derives. */
  readonly planApproval?: string;
  /** Stands for a store that reads API keys inside its publication lock, as Postgres does. */
  readonly lockedKeys?: () => Promise<readonly LockedAccessKeyScope[]>;
  readonly current?: ReturnType<typeof defaultTestAuthority>;
  readonly state?: (state: StoreState) => StoreState;
  /** Operator intent saved by the earlier build; the store is then written with the earlier catalogue's authority. */
  readonly aliases?: Parameters<typeof initializeAdminState>[2];
  readonly customModels?: readonly unknown[];
  readonly warn?: (message: string) => void;
  /** Settings the started gateway reads beside the test environment. */
  readonly env?: Record<string, string>;
} = {}) {
  const current = options.current ?? defaultTestAuthority();
  let pair: ConfigDocumentPair = {};
  const backups = new Map<string, string>();
  const documents: ConfigDocumentPairStore = {
    location: '/synthetic/config.json', catalogueLocation: '/synthetic/catalogue.json', catalogueBackupLocation: (id) => `/synthetic/${id}`,
    async readCatalogueBackup(id) { return backups.get(`/synthetic/${id}`); },
    read: async () => ({ ...pair }),
    async transaction(operation, transactionOptions) {
      await transactionOptions?.underAccessLock?.(options.lockedKeys);
      const mutation = operation(pair);
      if (mutation.catalogueBackup) backups.set(this.catalogueBackupLocation(mutation.catalogueBackup.id), mutation.catalogueBackup.document);
      pair = { ...pair, ...(mutation.operator === undefined ? {} : { operator: mutation.operator }), ...(mutation.catalogue === undefined ? {} : { catalogue: mutation.catalogue }) };
      return mutation.result;
    },
  };
  const env = testEnv();
  const writer = options.aliases === undefined && options.customModels === undefined ? current : testAuthorityOver(old);
  const initial = initialStoreState(initializeAdminState({
    config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } } }, writer, options.aliases, options.customModels));
  await createSplitConfigStore(documents, env, writer).createIfAbsent(options.state?.(initial) ?? initial);
  const { detachedPlanDigest, ...catalogue } = JSON.parse(pair.catalogue!) as Record<string, unknown>;
  // The earlier build stored the router plan its catalogue served, as this build derives it where it can.
  let oldPlanDigest: string | undefined;
  if (current.detachedRouters !== undefined) {
    try {
      const review = current.admit(createAdminConfiguration(old, options.aliases, options.customModels, current.memberRoots).compiled, old).composition.admittedPlan?.detachedRouterReview;
      oldPlanDigest = review === undefined ? undefined : detachedRouterPlanDigest(review);
    } catch { oldPlanDigest = detachedPlanDigest as string | undefined; /* a catalogue this build cannot admit: some other build's plan */ }
  }
  pair = { ...pair, catalogue: `${JSON.stringify({ ...catalogue, ...((options.storedPlanDigest === undefined ? oldPlanDigest : options.storedPlanDigest ?? undefined) === undefined ? {}
    : { detachedPlanDigest: options.storedPlanDigest === undefined ? oldPlanDigest : options.storedPlanDigest }), authoring: old, digest: authoringDigest(old) }, null, 2)}\n` };
  if (options.planApproval !== undefined) {
    const planDigest = options.planApproval === 'derived' ? oldPlanDigest : options.planApproval;
    pair = { ...pair, operator: JSON.stringify({ ...JSON.parse(pair.operator!) as Record<string, unknown>,
      detachedPlanApproval: { cataloguePublicationId: catalogue['storePublicationId'], planDigest } }) };
  }
  const installed = { authoring: current.authoring, admit: current.admit,
    ...(current.detachedRouters === undefined ? {} : { detachedRouters: current.detachedRouters }),
    ...(current.memberRoots === undefined ? {} : { memberRoots: current.memberRoots }), cataloguePredecessors: {
    target: authoringDigest(current.authoring), predecessors: options.knownPredecessor === false ? [] : [{ digest: authoringDigest(old) }],
  } };
  const open = () => createSplitConfigStore(documents, { ...env, ...options.env }, installed, options.warn ?? (() => {}));
  return { store: open(), open, documents, backups, current, installed, env };
}
