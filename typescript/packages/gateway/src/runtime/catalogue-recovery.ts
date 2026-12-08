import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { CATALOGUE_PREDECESSOR_APPROVAL, CATALOGUE_REBUILD_EFFECT, CATALOGUE_REBUILD_FAILURE, CatalogueOutOfSync, catalogueApprovalSteps, type PendingCatalogueReview } from '../config/split-store.js';
import type { StateStore } from '../config/store.js';
import type { StoreState } from '../config/store-state.js';
import type { MutationCoordinator } from '../control-plane/mutation-coordinator.js';
import type { CatalogueKeyScopes } from '../config/catalogue-key-scopes.js';

/**
 * Public recovery exposes no stored identities, paths, credentials or administrative mutations. A pending review's
 * digest is shown with the settings that approve it: it names the review, and approving still needs the deployment's settings.
 */
export function createCatalogueRecoveryApp(recovery: CatalogueOutOfSync['recovery'], pending?: Pick<PendingCatalogueReview, 'reviewDigest'>, approval?: Hono) {
  const diagnosis = recovery === 'approval-required'
    ? CATALOGUE_PREDECESSOR_APPROVAL
    : 'The gateway cannot adopt the stored catalogue automatically.';
  const message = [
    diagnosis,
    'Inference and administration are unavailable.',
    ...(pending === undefined ? [] : [
      'The startup log lists what changes.',
      `Review digest: ${pending.reviewDigest}.`,
      ...catalogueApprovalSteps(pending.reviewDigest).map((line) => line.trim()),
      ...(approval === undefined ? [] : ['Or open this listener in a browser on localhost (through a port-forward, or on the machine running it), sign in as an Owner and approve it there.']),
      'Or, from the command line:',
    ]),
    'Start with the read-only `catalogue status --json` command for your launcher in the startup log.',
    ...(recovery === 'rebuild' ? [] : [
      'Run `catalogue preview` (read-only). If preview succeeds and you approve the change, stop the gateway and run `catalogue apply --acknowledge <reviewDigest>` with the exact review digest from preview (writes catalogue state).',
    ]),
    ...(recovery === 'review' ? [
      'If preview fails, use the gateway version that wrote this catalogue or restore a backup.',
    ] : recovery === 'approval-required' ? [
      'To decline the change, run the earlier release instead; this gateway changes nothing until you apply.',
    ] : [
      'If you upgraded this gateway, rebuild.',
      'Stop the gateway and use the logged launcher command for `catalogue rebuild --acknowledge <stored-catalogue-digest>` (writes catalogue state). The exact digest is printed in the startup log and comes from the stored catalogue bytes.',
      CATALOGUE_REBUILD_EFFECT,
      CATALOGUE_REBUILD_FAILURE,
    ]),
    'Restart after recovery.',
  ].join(' ');
  const app = new Hono();
  app.get('/healthz', (c) => c.json({ status: 'ok' }));
  app.get('/readyz', (c) => c.json({ status: 'unavailable', unavailable: ['catalogue_recovery_required'],
    message }, 503));
  // An Owner's sign-in and approval of the pending review, and nothing else of the control plane.
  if (approval !== undefined) app.route('/', approval);
  app.all('*', (c) => c.json({ error: { code: 'catalogue_recovery_required', message: 'Inference and administration are unavailable until catalogue recovery. Check gateway startup logs for repair instructions.' } }, 503));
  return app;
}

/** Apply only a prepared known upgrade, through the existing audit policy before any durable write. */
export async function readCatalogueForStartup(store: StateStore, openCoordinator?: () => MutationCoordinator, keyScopes?: () => Promise<CatalogueKeyScopes>): Promise<StoreState | undefined> {
  if (store.readAtStartup === undefined) return store.read();
  return store.readAtStartup(async (upgrade) => {
    if (openCoordinator === undefined) throw new Error('catalogue adoption requires an audited startup coordinator');
    const coordinator = openCoordinator();
    let state: StoreState | undefined;
    try {
      // An unreadable catalogue has no trusted predecessor; reconciliation proves a rebuild only by its exact publication.
      await coordinator.runMutation({ action: 'catalogue.release.apply', source: 'runtime',
        actor: { kind: 'operator', authMethod: 'none' }, resource: { type: 'config', id: upgrade.beforeRevision === undefined ? 'catalogue.rebuild' : 'catalogue.upgrade' },
        changedFields: ['compiledAuthoring', 'adminConfiguration'], candidateRevision: upgrade.candidateRevision,
        ...(upgrade.beforeRevision === undefined ? {} : { beforeRevision: upgrade.beforeRevision }),
        ...(upgrade.planDigest === undefined ? {} : { correlationId: upgrade.planDigest }),
      }, { prepare: () => upgrade, persist: async (prepared) => { state = await prepared.persist(); }, activate: () => {} });
      return state!;
    } finally { await coordinator.close(); }
  }, keyScopes);
}

/**
 * The real boot owner calls this before access stores, provider pools and credential custody. `recover` serves the
 * refusal; when it resolves `restart` (a pending review was approved in recovery) startup reads the store again.
 */
export async function readCatalogueAtBoot(store: StateStore, recover: (port: number, error: CatalogueOutOfSync, masterKeyVerifier: string) => Promise<void | 'restart'>, openCoordinator?: () => MutationCoordinator, keyScopes?: () => Promise<CatalogueKeyScopes>): Promise<StoreState | undefined | null> {
  for (;;) {
    try { return await readCatalogueForStartup(store, openCoordinator, keyScopes); }
    catch (error) {
      if (!(error instanceof CatalogueOutOfSync) || store.readStartupServer === undefined) throw error;
      const { port, masterKeyVerifier } = await store.readStartupServer();
      if (await recover(port, error, masterKeyVerifier) !== 'restart') return null;
    }
  }
}

export interface CatalogueRecoveryListener {
  readonly port: number;
  /** Stop serving and close the backends, as at shutdown. */
  close(): Promise<void>;
  /** Stop serving and release the approval's access runtime, leaving the backends open for startup to continue. */
  closeListener(): Promise<void>;
}

/**
 * The recovery listener: health and readiness only, unless `approval` is given for a pending review, which adds the
 * dashboard's sign-in and the review's approval for an Owner.
 */
export async function startCatalogueRecoveryServer(port: number, recovery: CatalogueOutOfSync['recovery'], onShutdown: () => Promise<void>,
  options: { readonly host?: string; readonly pending?: PendingCatalogueReview; readonly approval?: { readonly app: Hono; close(): Promise<void> } } = {}): Promise<CatalogueRecoveryListener> {
  const app = createCatalogueRecoveryApp(recovery, options.pending, options.approval?.app);
  return new Promise<CatalogueRecoveryListener>((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port, hostname: options.host ?? '127.0.0.1' }, (info) => {
      server.off('error', reject);
      let closing: Promise<void> | undefined;
      // Once only: a signal during the hand-off to startup closes nothing twice.
      const closeListener = () => closing ??= (async () => {
        process.off('SIGTERM', shutdown);
        process.off('SIGINT', shutdown);
        const closed = new Promise<void>((done, fail) => server.close((error) => error ? fail(error) : done()));
        // Idle keep-alive connections would hold the port the gateway is about to serve on.
        (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
        await closed;
        await options.approval?.close();
      })();
      let shuttingDown: Promise<void> | undefined;
      const close = () => shuttingDown ??= (async () => {
        await closeListener();
        await onShutdown();
      })();
      const shutdown = () => { void close(); };
      process.once('SIGTERM', shutdown);
      process.once('SIGINT', shutdown);
      resolve({ port: info.port, close, closeListener });
    });
    server.once('error', reject);
  });
}
