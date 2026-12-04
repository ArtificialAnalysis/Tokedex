import type { EnvSource } from '@tokedex/engine';
import { GatewayError } from '@tokedex/engine';
import { createBackendsFromEnv, type Backends, type BackendsOptions } from '../runtime/backends.js';
import { nextStoreState, type CatalogueRecovery, type StoreState } from '../config/store-state.js';
import { acknowledgeCatalogueReport } from './catalogue-report.js';
import { CatalogueOutOfSync, type CatalogueReplacement } from '../config/split-store.js';
import { readCatalogueKeyScopes } from '../config/catalogue-key-scopes.js';
import { createControlCoordinatorFromEnv } from '../control-plane/mutation-coordinator.js';
import { commitOfflineMutation } from '../control-plane/offline-audit.js';
import { assertInstalledAuthority, createInstalledCompiledGatewayAuthority } from './installed-authority.js';
import {
  disabledAdminEntries,
  type AdminInstalledAuthority,
} from './admin-lifecycle.js';

/**
 * Resolve `--store <absolute path>`: an explicit embedded file store, refused
 * alongside an active database backend.
 */
export function adminCommandTarget(argv: readonly string[], env: EnvSource): { argv: string[]; storePath?: string } {
  const args = [...argv];
  const index = args.indexOf('--store');
  if (index < 0) return { argv: args };
  const path = args[index + 1];
  if (!path || !path.startsWith('/') || args.lastIndexOf('--store') !== index)
    throw bad('--store requires one absolute file path');
  if (env['TOKEDEX_DATABASE_URL'])
    throw bad('--store cannot override an active database backend; select the intended backend explicitly');
  args.splice(index, 2);
  return { argv: args, storePath: path };
}

/**
 * `tokedex-gateway catalogue <command>`: the store target, then backends
 * opened for that one command. `migrate` overrides
 * TOKEDEX_DATABASE_MIGRATE for this open. Returns JSON text.
 */
export async function runCatalogueCommand(
  argv: readonly string[],
  env: EnvSource,
  warn?: (message: string) => void,
  installedOverride?: AdminInstalledAuthority,
  migrate?: BackendsOptions['migrate'],
): Promise<string> {
  if (installedOverride !== undefined) assertInstalledAuthority(installedOverride);
  const target = adminCommandTarget(argv, env);
  const backends = await createBackendsFromEnv(env, {
    ...(target.storePath === undefined ? {} : { storePath: target.storePath }),
    ...(warn === undefined ? {} : { warn }),
    ...(installedOverride === undefined ? {} : { installed: installedOverride }),
    // restore writes only the catalogue: it never migrates, so a refused restore has changed nothing.
    ...(target.argv[0] === 'restore' ? { migrate: 'off' as const } : migrate === undefined ? {} : { migrate }),
    // preview and status only read: no audit journal is opened for them.
    ...(target.argv[0] === 'preview' || target.argv[0] === 'status' ? { readOnly: true } : {}),
  });
  try { return await runAdminCommand(target.argv, backends, env, installedOverride); }
  finally { await backends.close(); }
}

/** One catalogue command over opened backends; no prompts or providers. Returns JSON text. */
export async function runAdminCommand(
  argv: readonly string[],
  backends: Backends,
  env: EnvSource,
  installedOverride?: AdminInstalledAuthority,
): Promise<string> {
  const installed = installedOverride === undefined ? createInstalledCompiledGatewayAuthority() : assertInstalledAuthority(installedOverride);
  const command = argv[0];
  if (!['preview', 'status', 'acknowledge', 'apply', 'rebuild', 'restore'].includes(command!)) throw bad('unknown catalogue command');
  let acknowledgment: string | undefined;
  let backup: string | undefined;
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw bad('catalogue options require an explicit value');
    if (flag === '--acknowledge' && acknowledgment === undefined) acknowledgment = value;
    else if (flag === '--backup' && command === 'restore' && backup === undefined) backup = value;
    else throw bad('unknown or duplicate catalogue option');
  }
  const preview = command === 'preview';
  if (preview && acknowledgment !== undefined) throw bad('preview does not accept acknowledgment');
  if (command !== 'rebuild' && command !== 'restore' && command !== 'acknowledge' && command !== 'apply' && acknowledgment !== undefined) throw bad('--acknowledge is only valid for catalogue rebuild, restore, apply and acknowledge');
  const store = backends.configStore;
  if (command === 'restore') {
    if (backup === undefined || acknowledgment === undefined) throw bad('catalogue restore requires --backup <backup from catalogue status> and --acknowledge <current stored catalogue digest>');
    const prepared = await store.prepareCatalogueRestore(backup, acknowledgment);
    const coordinator = createControlCoordinatorFromEnv(env, store.location, {
      journalDir: backends.journalDir,
      ...(backends.auditJournal === undefined ? {} : { journal: backends.auditJournal }),
    });
    try {
      // Settle an earlier interrupted change first, as apply does, but only against state this build can read. The
      // stored catalogue is often one it cannot (a newer release adopted it, or it is damaged); then open changes stay
      // open, since settling without durable state would close a newer release's interrupted write as unknown for good.
      let before: StoreState | undefined;
      try { before = await store.read(); } catch { before = undefined; }
      if (before !== undefined) await coordinator.reconcile(before);
      // Every catalogue write records this action and names itself by resource id; the dashboard's action list
      // is closed. The restored catalogue is usually one only an earlier release serves, so no candidate revision.
      await coordinator.runMutation({
        action: 'catalogue.release.apply', source: 'control_cli', actor: { kind: 'operator', authMethod: 'none' },
        resource: { type: 'config', id: 'catalogue.restore' }, changedFields: ['compiledAuthoring'],
      }, { prepare: () => prepared, persist: (plan) => plan.persist(), activate: () => {} });
      return JSON.stringify({
        message: prepared.servedByThisBuild
          ? 'Catalogue restored. Keys, users and settings retained. Start the release that wrote it.'
          : 'Catalogue restored. Keys, users and settings retained. This release does not serve it: start the release that wrote it. Starting this release again reviews its upgrade again.',
        restored: backup, restoredDigest: prepared.restoredDigest, kept: prepared.kept, servedByThisBuild: prepared.servedByThisBuild,
      }, null, 2);
    } finally { await coordinator.close(); }
  }
  if (command === 'rebuild') {
    if (acknowledgment === undefined) throw bad('catalogue rebuild requires --acknowledge <stored-catalogue-digest> from the startup error');
    const prepared = await store.prepareCatalogueRebuild(acknowledgment);
    const coordinator = createControlCoordinatorFromEnv(env, store.location, {
      journalDir: backends.journalDir,
      ...(backends.auditJournal === undefined ? {} : { journal: backends.auditJournal }),
    });
    try {
      // Recovery cannot use the old publication as an admitted startup baseline.
      // Reconcile earlier intents once startup can read the repaired state.
      let recovery: CatalogueRecovery | undefined;
      await coordinator.runMutation({
        action: 'catalogue.release.apply', source: 'control_cli', actor: { kind: 'operator', authMethod: 'none' },
        resource: { type: 'config', id: 'catalogue.rebuild' }, changedFields: ['compiledAuthoring'],
        candidateRevision: prepared.candidateRevision,
        ...(prepared.detachedPlan === undefined ? {} : { correlationId: prepared.detachedPlan.digest }),
      }, { prepare: () => prepared, persist: async (plan) => { recovery = (await plan.persist()).recovery; }, activate: () => {} });
      return JSON.stringify({ message: 'Catalogue rebuilt from the installed catalogue. Keys, users and settings retained. Start or restart this gateway.', recovery, disabled: prepared.disabled,
        ...(prepared.detachedPlan === undefined ? {} : { detachedPlan: prepared.detachedPlan }) }, null, 2);
    } finally { await coordinator.close(); }
  }
  if (command === 'status') {
    let state: StoreState | undefined;
    try { state = await store.read(); }
    catch (error) {
      if (!(error instanceof CatalogueOutOfSync)) throw error;
      const inspection = await store.inspectCatalogueStartup?.(await readCatalogueKeyScopes(() => backends.openAccessForReview()));
      return JSON.stringify({ recoveryRequired: true, message: inspection?.refusal?.message ?? error.message, catalogueHash: await store.storedCatalogueHash?.() ?? null,
        ...((inspection?.refusal?.reasons ?? []).length === 0 ? {} : { reasons: inspection!.refusal!.reasons }) }, null, 2);
    }
    if (state === undefined) throw bad('no saved configuration');
    const inspection = await store.inspectCatalogueStartup?.(await readCatalogueKeyScopes(() => backends.openAccessForReview()));
    return JSON.stringify({ store: store.location, catalogue: store.catalogueLocation, catalogueHash: await store.storedCatalogueHash?.() ?? null, recovery: state.catalogueRecovery,
      ...(inspection?.kind === 'refused' ? { recoveryRequired: true, message: inspection.refusal!.message,
        ...(inspection.refusal!.reasons.length === 0 ? {} : { reasons: inspection.refusal!.reasons }) } : {}),
      reports: state.catalogueReports ?? [],
      disabled: disabledAdminEntries(state, { authoring: state.catalogueAuthoring ?? installed.authoring, admit: installed.admit,
        ...(installed.detachedRouters === undefined ? {} : { detachedRouters: installed.detachedRouters }),
        ...(installed.memberRoots === undefined ? {} : { memberRoots: installed.memberRoots }) }) }, null, 2);
  }
  if (command === 'acknowledge') {
    if (acknowledgment === undefined) throw bad('catalogue acknowledge requires --acknowledge <exact-report-id> from catalogue status');
    const state = await store.read();
    if (state === undefined) throw bad('no saved configuration');
    const candidate = nextStoreState(state, acknowledgeCatalogueReport(state, acknowledgment));
    const coordinator = createControlCoordinatorFromEnv(env, store.location, {
      journalDir: backends.journalDir, ...(backends.auditJournal === undefined ? {} : { journal: backends.auditJournal }),
    });
    try {
      await coordinator.reconcile(state);
      await commitOfflineMutation({ coordinator, store, nextState: candidate, source: 'control_cli',
        audit: { action: 'catalogue.release.apply', resource: { type: 'config', id: `catalogue.report.${acknowledgment}` }, changedFields: ['adminConfiguration'] },
        persistence: { kind: 'snapshot-replace', beforeState: state } });
    } finally { await coordinator.close(); }
    return JSON.stringify({ reports: candidate.catalogueReports }, null, 2);
  }
  // Every backend has an access store holding the API keys (embedded SQLite or Postgres); preview and apply
  // compare its key scopes as startup does, through a read-only open.
  const readScopes = () => readCatalogueKeyScopes(() => backends.openAccessForReview());
  const prepared = await store.prepareCatalogueReplacement(await readScopes(), undefined, acknowledgment, readScopes);
  if (preview) return JSON.stringify({ ...catalogueReviewOutput(prepared.review), store: store.location, catalogue: store.catalogueLocation }, null, 2);
  // An apply publishes exactly the reviewed change: the digest binds the stored catalogue, the candidate and the key scopes.
  if (acknowledgment === undefined) throw bad('catalogue apply requires --acknowledge <reviewDigest> from catalogue preview; nothing was changed');
  const coordinator = createControlCoordinatorFromEnv(env, store.location, {
    journalDir: backends.journalDir,
    ...(backends.auditJournal === undefined ? {} : { journal: backends.auditJournal }),
  });
  try {
    await coordinator.reconcile(prepared.beforeState);
    await commitOfflineMutation({ coordinator, store, nextState: prepared.candidate, source: 'control_cli',
      ...(prepared.candidate.storePublicationId === undefined ? {} : { candidatePublicationId: prepared.candidate.storePublicationId }),
      audit: { action: 'catalogue.release.apply', resource: { type: 'config', id: 'catalogue.update' }, changedFields: ['compiledAuthoring'] },
      persistence: { kind: 'snapshot-replace', beforeState: prepared.beforeState } });
  } finally { await coordinator.close(); }
  return JSON.stringify({ message: 'Catalogue document replaced. Operator configuration retained. Restart this gateway or wait for shared-store replica refresh.', disabled: prepared.review.disabled }, null, 2);
}

type RankingOrder = { readonly order: readonly string[] };
type RouterRanking = {
  readonly id: string;
  readonly ranking: RankingOrder;
  readonly efforts?: {
    readonly offered: readonly string[];
    readonly best: RankingOrder;
    readonly disabled: RankingOrder;
    readonly other: RankingOrder;
    readonly byEffort: readonly { readonly effort: string; readonly ranking: RankingOrder }[];
  };
};

// The approval digest above this boundary binds the full plan. The CLI shows
// every router row and ranking order, while the admission diagnostics stay
// internal. Repeated explanations for every model and effort can exhaust the
// output masker's node budget even when the plan has not changed.
function catalogueReviewOutput(review: CatalogueReplacement['review']) {
  const { detachedPlan } = review;
  if (detachedPlan === undefined) return review;
  const effective = detachedPlan.effective as { readonly closureDigest: string; readonly routers: readonly {
    readonly id: string;
    readonly status: string;
    readonly row?: object;
    readonly reason?: string;
    readonly rankings?: readonly RouterRanking[];
  }[] };
  const order = ({ order }: RankingOrder): RankingOrder => ({ order });
  const routers = effective.routers.map(({ rankings, ...router }) => ({ ...router,
    ...(rankings === undefined ? {} : { rankings: rankings.map(({ id, ranking, efforts }) => ({ id, ranking: order(ranking),
      ...(efforts === undefined ? {} : { efforts: {
        offered: efforts.offered, best: order(efforts.best), disabled: order(efforts.disabled), other: order(efforts.other),
        byEffort: efforts.byEffort.map((entry) => ({ effort: entry.effort, ranking: order(entry.ranking) })),
      } }),
    })) }),
  }));
  return { ...review, detachedPlan: { ...detachedPlan, effective: { ...effective, routers } } };
}

function bad(message: string): GatewayError {
  return new GatewayError('Configuration', message);
}
