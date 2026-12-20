import type { EnvSource } from '@tokedex/engine';
import { GatewayError } from '@tokedex/engine';
import { createBackendsFromEnv, DATABASE_MIGRATE_ENV, envMigrateMode, type Backends, type BackendsOptions } from '../runtime/backends.js';
import { nextStoreState, type CatalogueRecovery, type StoreState } from '../config/store-state.js';
import { acknowledgeCatalogueReport } from './catalogue-report.js';
import { CATALOGUE_ACKNOWLEDGE_ENV, CATALOGUE_CHECKED_FOR_APPROVAL, CATALOGUE_REVIEW_UNAVAILABLE, CATALOGUE_STOPPED_FOR_APPROVAL, CatalogueOutOfSync, type CatalogueReplacement } from '../config/split-store.js';
import { readCatalogueKeyScopes } from '../config/catalogue-key-scopes.js';
import { createControlCoordinatorFromEnv, type CoordinatorActor, type MutationCoordinator } from '../control-plane/mutation-coordinator.js';
import { commitOfflineMutation } from '../control-plane/offline-audit.js';
import { assertInstalledAuthority, createInstalledCompiledGatewayAuthority } from './installed-authority.js';
import {
  adminEntryReport,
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
  // check opens with migrations off, but startup reads the setting: a value startup refuses refuses check too.
  if (target.argv[0] === 'check') envMigrateMode(env);
  let backends: Backends;
  try { backends = await createBackendsFromEnv(env, {
    ...(target.storePath === undefined ? {} : { storePath: target.storePath }),
    ...(warn === undefined ? {} : { warn }),
    ...(installedOverride === undefined ? {} : { installed: installedOverride }),
    // restore writes only the catalogue: it never migrates, so a refused restore has changed nothing.
    ...(target.argv[0] === 'restore' ? { migrate: 'off' as const } : migrate === undefined ? {} : { migrate }),
    // preview and status only read: no audit journal is opened for them.
    ...(target.argv[0] === 'preview' || target.argv[0] === 'status' || target.argv[0] === 'check' ? { readOnly: true } : {}),
  }); }
  catch (error) {
    // A check runs before the new image migrates the database: it cannot review against an older schema, and never migrates.
    if (target.argv[0] !== 'check' || !(error instanceof Error) || error.name !== 'PendingMigrationsError') throw error;
    return JSON.stringify(pendingMigrationsCheck(env), null, 2);
  }
  try { return await runAdminCommand(target.argv, backends, env, installedOverride); }
  finally { await backends.close(); }
}

/** Publish exactly a prepared, approved catalogue review through the audited coordinator, as `catalogue apply` does. */
async function publishCatalogueReview(store: Backends['configStore'], coordinator: MutationCoordinator, prepared: CatalogueReplacement,
  who: { readonly source: 'control_cli' | 'control_http'; readonly actor?: CoordinatorActor }): Promise<void> {
  await coordinator.reconcile(prepared.beforeState);
  await commitOfflineMutation({ coordinator, store, nextState: prepared.candidate, ...who,
    ...(prepared.candidate.storePublicationId === undefined ? {} : { candidatePublicationId: prepared.candidate.storePublicationId }),
    audit: { action: 'catalogue.release.apply', resource: { type: 'config', id: 'catalogue.update' }, changedFields: ['compiledAuthoring'] },
    persistence: { kind: 'snapshot-replace', beforeState: prepared.beforeState } });
}

/**
 * Apply the pending review a signed-in person approved in catalogue recovery: the review is computed again from the
 * store and the access store's key scopes, and published only when its digest is exactly the one they saw.
 */
export async function applyApprovedCatalogueReview(backends: Pick<Backends, 'configStore' | 'openAccessForReview'>, coordinator: MutationCoordinator,
  reviewDigest: string, actor: CoordinatorActor): Promise<void> {
  const store = backends.configStore;
  const readScopes = () => readCatalogueKeyScopes(() => backends.openAccessForReview());
  const prepared = await store.prepareCatalogueReplacement(await readScopes(), undefined, reviewDigest, readScopes);
  await publishCatalogueReview(store, coordinator, prepared, { source: 'control_http', actor });
}

/** What `catalogue check` found: what this image's startup would do with the store, decided as startup decides it. */
export interface CatalogueStartupCheck {
  readonly outcome: 'first-start' | 'unchanged' | 'adopts' | 'acknowledged' | 'needs-approval' | 'refused' | 'migrates-first' | 'migrations-pending';
  /** Startup would change what is stored: a migration or a new catalogue. */
  readonly changes: boolean;
  readonly reviewDigest?: string;
  readonly impact?: { readonly added: number; readonly changed: number; readonly removed: number; readonly conflicts: number } | null;
  /** What a person reads, as the command prints it without --json: the stop message for needs-approval or refused, and what changes for an adoption. */
  readonly message: string;
}

/** `catalogue check` on a database behind this image: startup migrates first under `auto`, and refuses under `check` or `off`. */
export function pendingMigrationsCheck(env: EnvSource): CatalogueStartupCheck {
  const mode = env[DATABASE_MIGRATE_ENV]?.trim() ?? '';
  return mode === '' || mode === 'auto'
    ? { outcome: 'migrates-first', changes: true,
      message: 'Cannot check the catalogue yet: the database has migrations this image applies at startup. Startup reviews the catalogue after migrating; if that review needs approval, the gateway stays stopped until it is approved, and going back to the earlier release needs a backup taken before this upgrade.' }
    : { outcome: 'migrations-pending', changes: false,
      message: `Cannot check the catalogue yet: the database has pending migrations, and with ${DATABASE_MIGRATE_ENV}=${mode} startup refuses them. Run the migration Job (tokedex-gateway migrate) first, then check again.` };
}

/** Startup's catalogue decision, read-only: nothing is written and no lock is taken. */
async function checkCatalogueStartup(store: Backends['configStore'], keyScopes: () => ReturnType<typeof readCatalogueKeyScopes>): Promise<CatalogueStartupCheck> {
  if (store.decideCatalogueStartup === undefined) throw bad('catalogue check needs the split catalogue store');
  const decision = await store.decideCatalogueStartup(keyScopes);
  switch (decision.kind) {
    // A first install that migrates before its first start; startup creates the store.
    case 'empty': return { outcome: 'first-start', changes: false, message: 'Nothing is stored yet; startup creates the store with this image\'s catalogue.' };
    case 'serve': return decision.recordsSummary === true
      ? { outcome: 'unchanged', changes: true, message: 'The stored catalogue is this image\'s. Startup adds what its router plan serves to the catalogue document, keeping the current one as a backup; releases before that summary was added cannot read the result.' }
      : { outcome: 'unchanged', changes: false, impact: { added: 0, changed: 0, removed: 0, conflicts: 0 }, message: 'The stored catalogue is this image\'s; startup changes nothing.' };
    case 'rebuild': return { outcome: 'adopts', changes: true, message: decision.created
      ? 'The catalogue document is missing; startup writes this image\'s catalogue beside the saved settings.'
      : 'Startup rebuilds the stored catalogue, which this gateway cannot read, from this image\'s catalogue, keeping the unreadable one as a backup.' };
    case 'adopt': {
      const stale = decision.staleAcknowledgment === undefined ? ''
        : ` ${CATALOGUE_ACKNOWLEDGE_ENV} is ${decision.staleAcknowledgment}, which approves another review; it approves nothing here.`;
      // What changes, as a stop message lists it: an upgrade that needs no person is still described before it happens.
      const changes = ['', 'What changes:', ...decision.changes.map((line) => `  - ${line}`)].join('\n');
      return { outcome: decision.acknowledged ? 'acknowledged' : 'adopts', changes: true, reviewDigest: decision.reviewDigest, impact: decision.impact,
        message: decision.acknowledged ? `Startup adopts this image's catalogue: ${CATALOGUE_ACKNOWLEDGE_ENV} approves review ${decision.reviewDigest}.\n${changes}`
          : `Startup adopts this image's catalogue: its review finds nothing that needs a person.${stale}\n${changes}` };
    }
    case 'refuse': {
      const { refusal } = decision;
      if (refusal.recovery === 'approval-required' && !refusal.pending) {
        return { outcome: 'refused', changes: false,
          message: `${CATALOGUE_REVIEW_UNAVAILABLE} The installation is unchanged. Keep the current release and check the saved settings before retrying.` };
      }
      return refusal.pending === undefined ? { outcome: 'refused', changes: false, message: refusal.message }
        : { outcome: 'needs-approval', changes: false, reviewDigest: refusal.pending.reviewDigest,
          impact: refusal.pending.impact.counts && { ...refusal.pending.impact.counts, conflicts: refusal.pending.impact.conflicts.length },
          message: refusal.message.replace(CATALOGUE_STOPPED_FOR_APPROVAL, CATALOGUE_CHECKED_FOR_APPROVAL) };
    }
  }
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
  if (!['preview', 'status', 'check', 'acknowledge', 'apply', 'rebuild', 'restore'].includes(command!)) throw bad('unknown catalogue command');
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
  if ((preview || command === 'check') && acknowledgment !== undefined) throw bad(`${command} does not accept acknowledgment`);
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
  if (command === 'check') return JSON.stringify(await checkCatalogueStartup(store, () => readCatalogueKeyScopes(() => backends.openAccessForReview())), null, 2);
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
      ...adminEntryReport(state, { authoring: state.catalogueAuthoring ?? installed.authoring, admit: installed.admit,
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
  if (preview) return JSON.stringify({ ...catalogueReviewOutput(prepared.review), ...(prepared.modelChanges === undefined ? {} : { modelChanges: prepared.modelChanges }), store: store.location, catalogue: store.catalogueLocation }, null, 2);
  // An apply publishes exactly the reviewed change: the digest binds the stored catalogue, the candidate and the key scopes.
  if (acknowledgment === undefined) throw bad('catalogue apply requires --acknowledge <reviewDigest> from catalogue preview; nothing was changed');
  const coordinator = createControlCoordinatorFromEnv(env, store.location, {
    journalDir: backends.journalDir,
    ...(backends.auditJournal === undefined ? {} : { journal: backends.auditJournal }),
  });
  try { await publishCatalogueReview(store, coordinator, prepared, { source: 'control_cli' }); }
  finally { await coordinator.close(); }
  // The custom models the applied catalogue serves instead, whether this apply or an earlier one shadowed them.
  const { customModelsShadowed } = adminEntryReport(prepared.candidate, installed);
  return JSON.stringify({ message: 'Catalogue document replaced. Operator configuration retained. Restart this gateway or wait for shared-store replica refresh.',
    disabled: prepared.review.disabled, customModelsShadowed }, null, 2);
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
