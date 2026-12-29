// Standalone runtime: boots the data plane + control plane from the mutable
// store on one Node server. The ONLY place (besides the store) that touches
// `node:`/`@hono/node-server`, keeping the rest of the package portable.
//
// Security default: binds `127.0.0.1` (local-only). The control plane manages
// secrets and must not be world-exposed by default; an explicit `host`
// override opts into wider binding. (The declarative `--config` data-plane
// path in `node.ts` is unchanged — it carries no control plane.)

import { readCatalogueKeyScopes } from '../config/catalogue-key-scopes.js';
import { isDeepStrictEqual } from 'node:util';
import { serve } from '@hono/node-server';
import { createControlPlaneApp } from '../control-plane/router.js';
import { credentialWarnings } from '../control-plane/credential-bindings.js';
import { createAdminCustomModelManager, type AdminCustomModelManager } from '../compiled/admin-custom-models.js';
import { createMutationSerialiser } from '../control-plane/mutation-serialiser.js';
import { assembleStandaloneApp } from '../control-plane/assemble.js';
import { createDashboardApp, type DashboardAssets } from '../dashboard/serve.js';
import { loadDashboardAssets } from './dashboard.js';
import { readCatalogueForStartup } from './catalogue-recovery.js';
import { createInMemoryResponseContinuationStore, GatewayError, type ReservableResponseContinuationStore } from '@tokedex/engine';
import { createInMemoryProviderFileStore } from '@tokedex/ports';
import { describeError } from '../access/contract/http.js';
import { isUnreadableCatalogue } from '../config/split-store.js';
import { unchangedStoreStateGuard, type StateStore } from '../config/store.js';
import { StoreGenerationConflictError } from '../config/store-document.js';
import { nextStoreState, storeRevisionIdentity } from '../config/store-state.js';
import { resolveMaxRequestBytes } from '../config/request-body-limit.js';
import { loadProviderKeyPools } from '../config/load.js';
import { providerKeyPoolSealNotices, type ProviderKeyPools } from '../config/provider-key-pools.js';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import type { EnvSource } from '@tokedex/engine';
import type { GatewayObservability } from '../observability/observability-recorder.js';
import type { GatewayLogger } from '../logging/logger.js';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { isGatewayCredentialToken } from '@tokedex/ports/gateway-credentials';
import { createGatewayObservabilityFromEnv } from '../observability/env.js';
import {
  createEmbeddedObservabilityFromEnv,
  createObservabilityRuntimeFromEnv,
  observabilityEnvWarning,
  resolveObservabilityEnabled,
  type ObservabilityRuntime,
} from '../observability/store/index.js';
import type { Backends } from './backends.js';
import { createHealthTracker, type HealthTracker } from '@tokedex/engine';
import { createDisabledObservabilityReadApp, createObservabilityReadApp } from '../observability/read-api/router.js';
import { AuditDisabledError, AuditUnavailableError, createControlCoordinatorFromEnv, type MutationCoordinator } from '../control-plane/mutation-coordinator.js';
import { createCredentialCustody, type CredentialCustody } from '../control-plane/credential-custody.js';
import { createKekKeyWrapper, resolveKekCustody } from '../control-plane/kek-custody.js';
import type { KeyWrapper } from '@tokedex/credential-envelope';
import { reuseAuthorityForUnchangedInputs } from '../compiled/authority-reuse.js';
import { createCompiledGatewayController, type CompiledGatewayController } from '../compiled/controller.js';
import { createProviderTransport } from './provider-transport.js';
import { workloadIdentityMinterFromEnv } from '../control-plane/identity-sources.js';
import { createCompiledGatewayDepsFromStore, createCompiledQualificationDepsFromStore, reviewedCredentialNamesOf, type CompiledGatewayAuthority, type CompiledGatewayFromStoreOptions } from '../compiled/from-store.js';
import { createCompiledGatewayApp } from '../compiled/app.js';
import type { CustomQualificationPorts } from '../compiled/custom-model-qualification.js';
import { createCompiledDocumentServices } from '../compiled/document-services.js';
import { createCompiledGroupManager, type CompiledGroupManager } from '../compiled/group-authoring.js';
import type { CompiledGatewayAuthoring, InstalledMemberRoots } from '../compiled/authoring.js';
import { assertAdminStateInitialized, prepareAdminUpdate, resolveAdminState } from '../compiled/admin-lifecycle.js';
import { AdminIntentError, publicationInputsDigest, verifyAdminPublication, type CreatedAdminConfiguration } from '../compiled/admin-configuration.js';
import { disabledAdminEntries } from '../compiled/admin-lifecycle.js';
import { createAdminGroupManager } from '../compiled/admin-groups.js';
import { createAdminAddressManager, type CompiledAddressManager } from '../compiled/admin-addresses.js';
import type { StoreState } from '../config/store-state.js';
import { bootAccessAuthority, closeAccess, startAccessRuntime, type AccessRuntime, type AccessStores, type BootedAccessAuthority } from '../access/runtime.js';
import { createAccessControlPlane, type AccessControlPlane } from '../access/control-plane.js';
import { catalogueDigest, releaseRead } from '../status/release.js';
import { createUpdateChecker, type UpdateChecker } from '../status/update-check.js';
import { releaseVersion } from '../status/release-version.js';
import { connectManagedNode } from './managed-node.js';
import { releaseIdentity } from '../status/routes.js';

export const DEFAULT_BIND_HOST = '127.0.0.1';

/** What `/readyz` lists as unavailable while this build cannot load the catalogue a shared config store holds. */
const CATALOGUE_OUT_OF_SYNC = 'catalogue_out_of_sync';

export interface StandaloneServer {
  readonly port: number;
  readonly host: string;
  /** User Management's live service and holder, for embedders and tests. */
  readonly userManagement: AccessRuntime;
  /** The startup banner's spend-alerts line: the mail server and schedule this replica runs with. */
  readonly spendAlerts: string;
  /**
   * With a config store other replicas write: one poll of it, as the interval
   * timer runs one, serialised with local mutations; resolves when it
   * finishes, successful or not.
   */
  readonly configReplication?: { poll(): Promise<void> };
  close(): Promise<void>;
}

export interface StandaloneOptions {
  readonly store: StateStore;
  readonly baseEnv: EnvSource;
  readonly host?: string;
  /** Test seam: the daily release check, in place of the one that asks GitHub. */
  readonly updateChecker?: UpdateChecker;
  readonly dataPlane?: {
    readonly warn?: (message: string) => void;
    readonly observability?: GatewayObservability;
    readonly logger?: GatewayLogger;
    readonly onTracker?: (tracker: HealthTracker) => void;
    /** Test seam: called once for every data-plane app built, the first included. */
    readonly onBuild?: () => void;
  };
  /** Sealed portable authority already admitted by the Node/Docker gateway. */
  readonly compiled?: {
    readonly now?: () => number;
    readonly authority: CompiledGatewayAuthority;
    /** Reviewed source for fresh stores and explicit admin catalogue derivation. */
    readonly authoring?: CompiledGatewayAuthoring;
    readonly memberRoots?: InstalledMemberRoots;
    /** Existing initial derivation, reused for reviewed Group hints in the Models view. */
    readonly initialAdminConfiguration?: CreatedAdminConfiguration;
    /** Must validate without touching credentials or provider factories. */
    readonly validate: () => void;
    /**
     * Recompile and admit the complete saved closure before custody or
     * activation. It must read only the state's adminConfiguration and
     * compiledAuthoring: the gateway reuses its last result while those are
     * unchanged, so a check that reads anything else would be skipped.
     */
    readonly resolve?: (state: StoreState) => CompiledGatewayAuthority;
    /** Installed authority admission for Group-management control mutations. */
    readonly admit?: (input: unknown) => CompiledGatewayAuthority;
    /** Test-only gateway transport seam; normal Node/Docker uses global fetch. */
    readonly fetchImpl?: typeof fetch;
  };
  /**
   * BYOK key custody. Defaults to the resolved tier ladder over `baseEnv`
   * (`createKekKeyWrapper`), which is what a real boot uses. Injected only by
   * tests that must not mint a `0600` KEK file — never to disable sealing, which
   * is not an option this seam offers.
   */
  readonly custody?: CredentialCustody;
  /**
   * The state backends the composition root opened (`runtime/backends.ts`).
   * Absent means the embedded defaults: the file journal beside the store, the
   * SQLite observability store, in-memory continuation and per-replica key cooling.
   */
  readonly backends?: Backends;
  /** Only the CLI's explicit --local entry point may negotiate with its parent. */
  readonly localLauncher?: boolean;
  /**
   * Test seam: with a shared store, start neither the config poll nor the
   * access store's, so the access store is polled only when the test calls
   * `userManagement.replication.poll()` or the control gate catches up before
   * a write, and the config store re-read only on a write conflict. The
   * environment cannot ask for this: the composition root refuses a shared
   * store nobody polls.
   */
  readonly manualPolls?: boolean;
  /** Runs at the end of graceful shutdown, after the server and stores close. */
  readonly onShutdown?: () => Promise<void>;
  /** What the composition root opened (`accessStoresOf`): the access, spend and spend-alert stores. */
  readonly userManagement: AccessStores;
  /** Test seam: the dashboard export, or the fallback page as when it is missing. Defaults to the built one. */
  readonly dashboardAssets?: DashboardAssets;
}

export async function startStandaloneServer(opts: StandaloneOptions): Promise<StandaloneServer> {
  // Docker and embedded hosts enter here without the Node CLI's custody preflight.
  // Validate the configured tier even when there are no credentials to open yet.
  resolveKekCustody(opts.baseEnv);
  const ingestToken = opts.baseEnv.TOKEDEX_OBSERVABILITY_INGEST_TOKEN;
  if (ingestToken !== undefined && ingestToken !== '' && !isGatewayCredentialToken(ingestToken)) {
    throw new GatewayError('Configuration', 'TOKEDEX_OBSERVABILITY_INGEST_TOKEN must be 1..512 visible ASCII characters, excluding comma');
  }
  const unavailable = await opts.backends?.readiness?.() ?? [];
  if (unavailable.length !== 0) throw new GatewayError('Configuration', `required state backends unavailable: ${unavailable.join(', ')}`);
  const initial = await readCatalogueForStartup(opts.store, () => createControlCoordinatorFromEnv(opts.baseEnv, opts.store.location, {
    ...(opts.backends === undefined ? {} : { journalDir: opts.backends.journalDir }),
    ...(opts.backends?.auditJournal === undefined ? {} : { journal: opts.backends.auditJournal }),
  }), () => readCatalogueKeyScopes(async () => ({ store: opts.userManagement.store })));
  const providerKeyPools = await loadProviderKeyPools(opts.baseEnv);
  return startStandaloneAttempt(opts, initial, 2, providerKeyPools);
}

async function startStandaloneAttempt(opts: StandaloneOptions, durableWinner?: StoreState, publicationAttemptsRemaining = 2, providerKeyPools?: ProviderKeyPools): Promise<StandaloneServer> {
  const ingestToken = opts.baseEnv.TOKEDEX_OBSERVABILITY_INGEST_TOKEN;
  let initial = durableWinner ?? await opts.store.read();
  if (initial === undefined) {
    throw new GatewayError('Configuration', `no config store at ${opts.store.location}; run the init wizard first`);
  }
  // Startup configuration, like the observability switch: an invalid value
  // refuses the boot before anything opens, and a later store write takes
  // effect on the next restart.
  const maxRequestBytes = resolveMaxRequestBytes(opts.baseEnv, initial.config.server.maxRequestBytes);

  let startupBaseline: StoreState | undefined;
  const warn = opts.dataPlane?.warn ?? ((message: string) => console.warn(message));
  // One minter for the process, shared by inference and custom-model admission: a configuration swap never mints again.
  const workloadIdentity = workloadIdentityMinterFromEnv(opts.baseEnv, opts.compiled?.fetchImpl ?? fetch, (message) => warn(`[tokedex] ${message}`));

  let resolveCompiledAuthority: ((state: StoreState) => CompiledGatewayAuthority) | undefined;
  {
    if (opts.compiled === undefined) {
      throw new GatewayError('Configuration', 'compiled standalone runtime requires installed compiled authority');
    }
    // This is intentionally before custody.prime(). A corrupt or incomplete
    // authority must not cause credential opens or provider factory reachability.
    const compiled = opts.compiled;
    resolveCompiledAuthority = reuseAuthorityForUnchangedInputs((state) => {
      if (state.compiledAuthoring !== undefined && compiled.resolve === undefined) {
        throw new GatewayError('Configuration', 'compiled standalone runtime requires installed authoring admission');
      }
      return compiled.resolve?.(state) ?? compiled.authority;
    });
    compiled.validate();
    if (compiled.authoring !== undefined) {
      assertAdminStateInitialized(initial);
      if (compiled.admit === undefined) throw new GatewayError('Configuration', 'compiled admin lifecycle requires installed admission');
      const memberRoots = compiled.memberRoots;
      const installed = { authoring: compiled.authoring, admit: compiled.admit, ...(memberRoots === undefined ? {} : { memberRoots }), ...(compiled.resolve === undefined ? {} : { resolve: compiled.resolve }) };
      resolveCompiledAuthority = reuseAuthorityForUnchangedInputs((current) => resolveAdminState(current, installed));
      // Verify saved integrity before considering a new catalogue. A bad
      // candidate may leave an admitted old catalogue serving, never corruption.
      verifyAdminPublication(initial.adminConfiguration!, initial.compiledAuthoring!);
      // Durable split stores own lineage classification, backup and reporting
      // in readAtStartup. Never republish around that policy here.
      if (opts.store.readAtStartup === undefined && publicationInputsDigest(compiled.authoring, initial.adminConfiguration!.aliases) !== initial.adminConfiguration!.publication.inputsDigest) {
        try {
          const update = prepareAdminUpdate(initial, installed);
          if (update.changed && publicationAttemptsRemaining > 0) {
            startupBaseline = initial;
            initial = update.candidate;
          } else if (update.changed) {
            warn('[tokedex] installed catalogue publication lost its compare-and-swap retries; retaining the admitted saved catalogue for this boot. Publication retries on the next boot.');
          }
        } catch (error) {
          // Retaining old authority is permissible only if the installed trusted
          // runtime still admits it. The resolve below proves that before custody.
          const reason = error instanceof AdminIntentError ? `: ${error.message}` : '';
          warn(`[tokedex] installed catalogue update could not be admitted${reason}; attempting to retain the saved admitted catalogue. Run catalogue preview for details.`);
        }
      }
      resolveCompiledAuthority(initial);
      for (const problem of disabledAdminEntries(initial, installed)) warn(JSON.stringify({ event: 'operator_entry_disabled', ...problem }));
    } else {
      resolveCompiledAuthority(initial);
    }
  }

  // ── BYOK CREDENTIALS, OPENED AT BOOT ────────────────────────
  //
  // This is the whole restart story. `FileKeyWrapper` keeps the KEK in a 0600
  // file, so a second process can open envelopes the first one sealed — but only
  // if something actually opens them, and this is that something. It runs BEFORE
  // the controller is constructed because `createGatewayController` builds the
  // data-plane handler eagerly from the state it is handed, and a handler built
  // without the credentials would serve requests with no provider key.
  //
  // See `credential-custody.ts` for why OSS resolves here rather than leasing
  // per request, and why that is mode-scoped rather than permanent.
  //
  // FAIL-CLOSED. Nothing below is wrapped in a try: a credential that will not
  // open is a startup failure. Booting anyway would silently fall through to
  // whatever `process.env` happens to hold for that binding — which is either
  // nothing (a confusing 401 from the provider) or, worse, a DIFFERENT key.
  //
  // One key-encryption key per process, made on first use: credential custody
  // and spend-alert secrets share it, so a file-tier key is loaded once and an
  // install that seals nothing never makes one.
  let kek: KeyWrapper | undefined;
  const keyWrapper = (): KeyWrapper => (kek ??= createKekKeyWrapper(opts.baseEnv));
  const custody = opts.custody ?? createCredentialCustody(opts.baseEnv, { keyWrapper });
  await custody.prime(initial);

  let state = initial;

  // The global observability switch, resolved ONCE here (env > config file >
  // built-in default, which is ON). `source` is what decides whether a
  // failed store open is fatal below, so keep the whole enablement, not just the
  // boolean.
  const configEnabled = state.config.server.observability?.enabled;
  const enablement = resolveObservabilityEnabled(opts.baseEnv, configEnabled);
  // A typo'd env value resolves to DISABLED; say so once, loudly, since the
  // default is otherwise on.
  const envWarning = observabilityEnvWarning(opts.baseEnv);
  if (envWarning !== undefined) warn(envWarning);

  // The embedded observability store (ON by default). Its in-process drain
  // composes ALONGSIDE the env-configured OTLP drains, and its read plane mounts
  // beside the control router below. Only wired when the caller didn't inject its
  // own observability override (which owns its full lifecycle).
  //
  // Because the store now opens on every fresh boot it can fail for reasons that
  // have nothing to do with intent (read-only rootfs, no `$HOME`, a hostile
  // umask, no `node:sqlite`). So: FAIL OPEN on the implicit default — boot must
  // succeed — and FAIL LOUD when an operator asked for observability by name via
  // env or config, where silently degrading would hide a misconfiguration.
  let embedded: ObservabilityRuntime | undefined;
  let envObservability: ReturnType<typeof createGatewayObservabilityFromEnv> | undefined;
  // The shared-state ports from the composition root reach the data plane
  // here, and the tracker is captured so shutdown can stop its replication.
  const backends = opts.backends;
  // The engine builds one tracker per app build, and a build happens at
  // prepare, before persist and activate. The live tracker is replaced only
  // when a prepared build is activated (below); a build that never activates
  // is closed when the next one is prepared, or at shutdown.
  let tracker: HealthTracker | undefined;
  let controller: CompiledGatewayController;
  let closeCompiledController: (() => Promise<void>) | undefined;
  const providerTransport = createProviderTransport();
  // Startup configuration, like the provider transport: one guarded document fetch per gateway.
  const documents = createCompiledDocumentServices();
  let compiledGroups: CompiledGroupManager | undefined;
  let compiledAddresses: CompiledAddressManager | undefined;
  let customModels: AdminCustomModelManager | undefined;
  let createQualificationCandidate: CustomQualificationPorts['createCandidate'] | undefined;
  const auditShutdown = new AbortController();
  let closeQualifications: (() => Promise<void>) | undefined;
  // Startup configuration only: the admin store can never widen operator egress.
  const operatorPolicy = { allowPrivateNetworkOrigins: opts.baseEnv.TOKEDEX_ALLOW_PRIVATE_NETWORK_ORIGINS === 'true' };
  let coordinator: MutationCoordinator | undefined;
  let configPoll: ReturnType<typeof setInterval> | undefined;
  let updates: UpdateChecker | undefined;
  let restartAfterDrain: () => void;
  let configReplication: StandaloneServer['configReplication'];
  // Whether the last read of a shared config store found a catalogue this build cannot load. `/readyz` reports it.
  let catalogueOutOfSync = false;
  const backendReadiness = backends?.readiness;
  const readiness = backendReadiness === undefined ? undefined : async (): Promise<readonly string[]> => {
    const unavailable = await backendReadiness();
    return catalogueOutOfSync ? [...unavailable, CATALOGUE_OUT_OF_SYNC] : unavailable;
  };
  // User Management: the holder exists before the gateway is built, and the
  // service once the coordinator does. The stores belong to the composition root.
  let accessBoot: BootedAccessAuthority | undefined;
  let accessRuntime: AccessRuntime | undefined;
  let accessPlane: AccessControlPlane | undefined;
  // Releases what this attempt owns, running every step. Caller-owned backends,
  // journals and observability are left to their owners.
  const disposeAttempt = async (): Promise<unknown[]> => {
    if (configPoll !== undefined) clearInterval(configPoll);
    updates?.stop();
    const failures: unknown[] = [];
    for (const close of [
      // Abort private suites and revoke their keys before access/ledger close.
      () => closeQualifications?.(),
      // First: a leak report answered 202 before the server closed is still
      // revoking its key, and must land before what it writes to closes.
      () => accessPlane?.leakReport.settled(),
      // Spend alerts stop raising and delivering before the stores they use close.
      () => accessPlane?.alerts.close(),
      // Then: the access runtime stops polling and sweeping, and the last key
      // uses are written before the stores close. A start that failed before
      // the runtime existed still closes the ledger and gate the boot opened.
      () => closeAccess(accessBoot, accessRuntime),
      () => envObservability?.forceFlush?.(),
      () => envObservability?.shutdown?.(),
      // Flush the embedded store's queue, stop its timers, and close the DB so
      // buffered spans aren't lost and file handles don't leak across restarts.
      () => embedded?.close(),
      // Release the control-journal ownership marker + stop its heartbeat so the
      // next writer acquires immediately.
      () => coordinator?.close(),
      () => tracker?.close(),
      // Last, so an operator upstream that holds its close open delays nothing above.
      () => closeCompiledController?.(),
      () => providerTransport.close(),
      () => documents.close(),
    ]) {
      try { await close(); } catch (failure) { failures.push(failure); }
    }
    return failures;
  };
  // The original failure stays first when cleanup also fails.
  const disposeFailedStartup = async (error: unknown): Promise<void> => {
    const failures = await disposeAttempt();
    if (failures.length > 0) throw new AggregateError([error, ...failures], 'startup cleanup failed');
  };
  try {
    // Before the gateway is built, and before anything listens: an access
    // store that cannot be claimed or read fails the boot rather than serving
    // without its revocations.
    const boot = await bootAccessAuthority(opts.userManagement, Date.now(), { env: opts.baseEnv, warn });
    accessBoot = boot;
    // The holder and the budget and rate gate, gateway-owned: every build of
    // the gateway is handed the same pair.
    const userManagement = { access: boot.holder, limits: boot.limits.gate };
    if (opts.dataPlane?.observability === undefined && enablement.enabled) {
      try {
        embedded =
          opts.backends?.observability !== undefined
            ? await createObservabilityRuntimeFromEnv(opts.baseEnv, opts.backends.observability, configEnabled)
            : await createEmbeddedObservabilityFromEnv(opts.baseEnv, configEnabled);
      } catch (error) {
        // A schema the store cannot use (a newer gateway's, or a failed
        // migration) fails open like any other cause (spec §6).
        if (enablement.source !== 'default') throw error;
        const detail = error instanceof Error ? error.message : String(error);
        warn(
          `[tokedex] observability store unavailable (${detail}) — continuing without it; ` +
            `set TOKEDEX_OBSERVABILITY=0 to silence`
        );
      }
    }

    // Keep the env-built flush/shutdown handle reachable in SDK mode
    // (`TOKEDEX_OTEL_MODE=sdk`) so the BatchSpanProcessor is flushed on exit.
    // A caller-injected observability override owns its own lifecycle.
    envObservability =
      opts.dataPlane?.observability === undefined
        ? createGatewayObservabilityFromEnv(opts.baseEnv, embedded !== undefined ? [embedded.drain] : [])
        : undefined;
    const observability = opts.dataPlane?.observability ?? envObservability;
    {
      const compiled = opts.compiled;
      if (state.compiledAuthoring !== undefined && compiled.admit !== undefined) {
        const memberRoots = compiled.memberRoots;
        const installedRoots = memberRoots === undefined ? {} : { memberRoots };
        compiledGroups = compiled.authoring === undefined
          ? createCompiledGroupManager(compiled.admit)
          : createAdminGroupManager({ authoring: compiled.authoring, admit: compiled.admit, resolve: resolveCompiledAuthority, ...installedRoots });
        if (compiled.authoring !== undefined) {
          const initialAdminConfiguration = compiled.initialAdminConfiguration;
          compiledAddresses = createAdminAddressManager({
            authoring: compiled.authoring,
            admit: compiled.admit,
            resolve: resolveCompiledAuthority,
            ...installedRoots,
            ...(initialAdminConfiguration === undefined ? {} : { initialAdminConfiguration }),
          });
          customModels = createAdminCustomModelManager({ authoring: compiled.authoring, admit: compiled.admit, resolve: resolveCompiledAuthority, ...installedRoots }, {
            policy: operatorPolicy,
            reservedCredentialNames: reviewedCredentialNamesOf(compiled.authority),
            providerCredentials: {
              baseEnv: opts.baseEnv,
              ...(providerKeyPools === undefined ? {} : { providerKeyPools }),
              resolveSealedKey: (current, name) => custody.resolveBinding(current, name),
              isSealedKeyReady: (current, name) => custody.isBindingReady(current, name),
              ...(workloadIdentity === undefined ? {} : { workloadIdentity }),
            },
          });
        }
      }
      // These ports belong to the GATEWAY, not a compiled candidate. Keeping one
      // instance across prepare/activate preserves continuation replay while
      // auth/config snapshots hot-swap.
      const continuationStore = backends?.continuationLeaseStore ?? createInMemoryContinuationLeaseStore();
      const configuredResponseStore = backends?.responseContinuationStore;
      if (configuredResponseStore !== undefined && typeof (configuredResponseStore as Partial<ReservableResponseContinuationStore>).reserveWrite !== 'function') {
        throw new GatewayError('Configuration', 'compiled standalone runtime requires a reservable response continuation store');
      }
      const responseContinuationStore: ReservableResponseContinuationStore = configuredResponseStore === undefined
        ? createInMemoryResponseContinuationStore(backends?.contract.continuationCapacity ?? {})
        : configuredResponseStore;
      const providerFileStore = backends?.providerFileStore ?? createInMemoryProviderFileStore(backends?.contract.providerFileCapacity ?? {});
      const compiledTracker = createHealthTracker({
        ...(backends?.healthReplication === undefined ? {} : { replication: backends.healthReplication }),
      });
      tracker = compiledTracker;
      opts.dataPlane?.onTracker?.(compiledTracker);
      const fromStoreOptions = (next: StoreState): CompiledGatewayFromStoreOptions => ({
            state: next,
            baseEnv: opts.baseEnv,
            ...(providerKeyPools === undefined ? {} : { providerKeyPools }),
            authority: resolveCompiledAuthority(next),
            installed: compiled.authority,
            resolveSealedKey: (current, name) => custody.resolveBinding(current, name),
            isSealedKeyReady: (current, name) => custody.isBindingReady(current, name),
            continuationStore,
            responseContinuationStore,
            providerFileStore,
            maxRequestBytes,
            ...(readiness === undefined ? {} : { readiness }),
            ...(backends === undefined ? {} : { continuationTtlMs: backends.contract.continuationTtlMs }),
            ...(compiled.fetchImpl === undefined ? {} : { fetchImpl: compiled.fetchImpl }),
            ...(workloadIdentity === undefined ? {} : { workloadIdentity }),
            documentFetch: documents.documentFetch,
            ...(observability === undefined ? {} : { observability }),
            health: compiledTracker,
            observabilityEnabled: enablement.enabled,
            traceByDefault: enablement.enabled,
            ...(opts.dataPlane?.logger === undefined ? {} : { logger: opts.dataPlane.logger }),
            operatorModels: {
              policy: operatorPolicy,
              selfPorts: [next.config.server.port],
              onDisabled: (problem) => console.warn(JSON.stringify({ event: 'custom_model_disabled', publicModelId: problem.publicModelId, code: problem.code, message: problem.message })),
            },
            userManagement,
      });
      createQualificationCandidate = async (next, claim) => {
        const deps = await createCompiledQualificationDepsFromStore(fromStoreOptions(next), claim);
        try { return createCompiledGatewayApp(providerTransport.compose(deps)); }
        catch (error) { await deps.operator?.close?.(); throw error; }
      };
      const compiledController = createCompiledGatewayController(state, {
        createDeps: (next) => {
          opts.dataPlane?.onBuild?.();
          const deps = createCompiledGatewayDepsFromStore(fromStoreOptions(next));
          // The embedded engine's fixture clock must not change sign-in or session expiry.
          if (compiled.now === undefined) return providerTransport.compose(deps);
          return providerTransport.compose({
            ...deps, compiled: { ...deps.compiled, ports: { ...deps.compiled.ports, now: compiled.now } },
          });
        },
      });
      controller = compiledController;
      closeCompiledController = () => compiledController.close();
    }
    // The audited mutation authority. Every control-plane mutation routes
    // through it: intent→terminal events around the prepare→persist→activate seam.
    // Default mode local-required (fail-closed). Reconcile incomplete intents at
    // startup BEFORE the control plane starts accepting mutations.
    coordinator = createControlCoordinatorFromEnv(opts.baseEnv, opts.store.location, {
      ...(backends === undefined ? {} : { journalDir: backends.journalDir }),
      ...(backends?.auditJournal === undefined ? {} : { journal: backends.auditJournal }),
    });
    // An access-store intent is resolved by its commit nonce against the store,
    // a budget adjustment by whether the spend store holds its settlement.
    await coordinator.reconcile(startupBaseline ?? state, {
      access: { storeId: boot.initial.storeId, committed: (nonce) => boot.stores.store.committed(nonce) },
      adjustments: {
        settled: async (settlementId) => (await boot.stores.spend.settlements({ requestId: settlementId, limit: 1 })).some((entry) => entry.settlementId === settlementId),
      },
    });
    accessRuntime = await startAccessRuntime(boot, {
      env: opts.baseEnv,
      coordinator,
      shared: backends?.contract.configShared === true,
      pollIntervalMs: backends?.contract.configPollIntervalMs ?? 0,
      ...(opts.manualPolls === true ? { manualPolls: true } : {}),
      warn,
    });
  } catch (error) {
    // Fatal, never retain-and-serve.
    await disposeFailedStartup(error);
    throw error;
  }
  const runtime = accessRuntime;
  if (startupBaseline !== undefined) {
    let lostCompareAndSwap = false;
    let candidatePrepared = false;
    let persistEntered = false;
    try {
      const candidate = nextStoreState(startupBaseline, state);
      const preparedPublication = controller.prepare(candidate);
      candidatePrepared = true;
      await coordinator.runMutation({
        action: 'catalogue.release.apply', source: 'runtime',
        actor: { kind: 'operator', authMethod: 'none' },
        changedFields: ['compiledAuthoring', 'adminConfiguration'],
        beforeRevision: storeRevisionIdentity(startupBaseline),
        candidateRevision: storeRevisionIdentity(candidate),
      }, {
        prepare: () => preparedPublication,
        persist: () => {
          persistEntered = true;
          return opts.store.write(candidate, { guard: (durable) => {
            try { unchangedStoreStateGuard(startupBaseline)(durable); }
            catch (error) { lostCompareAndSwap = true; throw error; }
          } });
        },
        activate: () => controller.activate(preparedPublication),
      });
      state = candidate;
    } catch (error) {
      if (persistEntered && error instanceof StoreGenerationConflictError) lostCompareAndSwap = true;
      await disposeFailedStartup(error);
      const auditRefusedBeforePersist = candidatePrepared && !persistEntered &&
        (error instanceof AuditUnavailableError || error instanceof AuditDisabledError);
      if (!lostCompareAndSwap && !auditRefusedBeforePersist) throw error;
      if (auditRefusedBeforePersist) {
        warn('[tokedex] automatic catalogue publication refused before persistence by audit policy; retaining fresh admitted durable state with automatic publication disabled for this boot.');
      } else if (publicationAttemptsRemaining <= 1) {
        warn('[tokedex] automatic catalogue publication lost both compare-and-swap attempts; retaining the fresh admitted durable winner with no further catalogue writes this boot.');
      }
      const winner = await opts.store.read();
      if (winner === undefined) throw new GatewayError('Configuration', 'config store disappeared during catalogue startup publication');
      resolveCompiledAuthority(winner);
      // Reevaluate every complete winner, including when publication is disabled.
      // Rebuild auth, telemetry and routing and prime its exact credentials.
      return startStandaloneAttempt(opts, winner, auditRefusedBeforePersist ? 0 : publicationAttemptsRemaining - 1, providerKeyPools);
    }
  }

  const host = opts.host ?? DEFAULT_BIND_HOST;
  let app: ReturnType<typeof assembleStandaloneApp>;
  let startupNotices: readonly string[] = [];
  try {
    if (providerKeyPools !== undefined) startupNotices = providerKeyPoolSealNotices(providerKeyPools,
      (resolveCompiledAuthority(state).input as CompiledProviderConfiguration).deployments,
      new Set(Object.keys(state.sealedKeys ?? {})));
    // A key ignored beside a workload identity principal, or a principal this gateway cannot use, is said once at startup.
    startupNotices = [...startupNotices, ...credentialWarnings(state, opts.baseEnv, { unseal: custody.resolveBinding, sealedReady: (current, name) => custody.isBindingReady(current, name),
      ...(providerKeyPools === undefined ? {} : { pooledReferences: new Set(providerKeyPools.slots.map(({ slot }) => slot)) }) }).map((line) => `[tokedex] ${line}`)];
    // A single-writer restart cannot resume the previous process's suite or
    // infer success from its settlements. Persist compact failure before any
    // control route accepts a new run. Shared stores may have a live owner on
    // another replica; qualification is not offered there.
    if (customModels !== undefined && backends?.contract.configShared !== true && opts.userManagement.spendShared !== true) {
      const before = controller.state();
      const interrupted = customModels.interruptQualifications(before, Date.now());
      if (interrupted !== before) {
        const candidate = nextStoreState(before, interrupted);
        const prepared = controller.prepare(candidate);
        await coordinator.runMutation({
          action: 'provider.update', source: 'runtime', actor: { kind: 'operator', authMethod: 'none' },
          changedFields: ['adminConfiguration'], beforeRevision: storeRevisionIdentity(before), candidateRevision: storeRevisionIdentity(candidate),
        }, {
          prepare: () => prepared,
          persist: () => opts.store.write(candidate, { guard: unchangedStoreStateGuard(before) }),
          activate: () => controller.activate(prepared),
        });
        state = candidate;
      }
    }
    // CONFIG REPLICATION. With a shared store, another replica's control-plane
    // write must reach this one: poll the store's revision and re-read on
    // change, priming any new sealed credential before the new handler is built.
    const mutationSerialiser = createMutationSerialiser();
    const sharedConfig = backends?.contract.configShared === true;
    // The store may advance while custody/controller construction awaits. No
    // revision is acknowledged until that exact refresh has been activated.
    let lastRevision: string | undefined;
    // Adopt another writer's document: re-read on a revision change, prime any
    // new sealed credential, then swap, unless the store moved again while the
    // credentials were priming (a local mutation persisted meanwhile), in which
    // case the snapshot is behind and the next round picks the newer one up.
    const refreshFromStore = async (): Promise<void> => {
      const revision = await opts.store.revision();
      if (revision === lastRevision) {
        catalogueOutOfSync = false;
        return;
      }
      let next: StoreState | undefined;
      try {
        next = await opts.store.read();
      } catch (error) {
        // Only a stored catalogue this build cannot load says so; any other failure leaves what the last read found.
        if (isUnreadableCatalogue(error)) catalogueOutOfSync = true;
        throw error;
      }
      if (next === undefined) return;
      const active = controller.state();
      if (isDeepStrictEqual({ ...next, sealedKeys: next.sealedKeys ?? {} }, { ...active, sealedKeys: active.sealedKeys ?? {} })) {
        if (await opts.store.revision() === revision) {
          lastRevision = revision;
          catalogueOutOfSync = false;
        }
        return;
      }
      // Reject a candidate outside the fixed installed composition before any
      // credential envelope is opened. A shared-store writer must not turn an
      // unadmitted sealed closure into a credential-read side effect on replicas.
      {
        resolveCompiledAuthority(next);
      }
      await custody.prime(next);
      if ((await opts.store.revision()) !== revision) return;
      controller.apply(next);
      lastRevision = revision;
      catalogueOutOfSync = false;
    };
    const pollConfig = (): Promise<void> => mutationSerialiser.run(refreshFromStore)
      .catch((error: unknown) => {
        warn(`[tokedex] config replication poll failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    if (sharedConfig) configReplication = { poll: pollConfig };
    // Whole-document writes validate durable authority before preparing a mutation.
    // The reply names no path or digest, so the store's own words go to the log.
    const refreshForWrite = async (): Promise<void> => {
      try {
        await refreshFromStore();
      } catch (error) {
        if (!isUnreadableCatalogue(error)) throw error;
        warn(`[tokedex] control-plane mutation refused: ${describeError(error)}`);
        throw new GatewayError('ServiceUnavailable', 'this gateway cannot load the stored catalogue, so it changed nothing; its log has the detail.');
      }
      if (catalogueOutOfSync) throw new GatewayError('ServiceUnavailable', 'this gateway cannot load the stored catalogue, so it changed nothing; its log has the detail.');
    };
    // The access runtime refused a shared store without a positive interval.
    if (sharedConfig && opts.manualPolls !== true) {
      let polling = false;
      configPoll = setInterval(() => {
        if (polling) return;
        polling = true;
        void pollConfig().finally(() => {
          polling = false;
        });
      }, backends.contract.configPollIntervalMs);
      configPoll.unref?.();
    }

    // The daily check for a newer release; nothing waits for it.
    const checker = opts.updateChecker ?? createUpdateChecker({
      version: releaseVersion(),
      // What a new release's start-up compares: the catalogue this replica serves.
      storedRevision: () => {
        const served = controller.state().catalogueAuthoring ?? opts.compiled?.authoring;
        return served === undefined ? undefined : catalogueDigest(served);
      },
      env: opts.baseEnv,
      log: warn,
    });
    updates = checker;
    checker.start();

    // User management's single gate, its foundation routes, the `/auth/v1`
    // plane, cookie sessions and the leak report.
    const managedNode = opts.localLauncher && host === DEFAULT_BIND_HOST && backends?.mode === 'embedded' && !opts.baseEnv.TOKEDEX_PUBLIC_URL
      ? await connectManagedNode(releaseVersion(), coordinator, () => restartAfterDrain()) : undefined;
    const plane = await createAccessControlPlane(runtime, {
      ...(managedNode === undefined ? {} : { managedNode }),
      masterKeyVerifier: state.config.server.masterKeyVerifier,
      env: opts.baseEnv,
      bindHost: host,
      catalogue: (workspaceId?: string) => controller.catalogue?.(workspaceId),
      release: async (verify) => {
        // A separate /readyz could land on another replica. On demand, use its probes here, then read
        // the live catalogue and degraded components together without yielding between them.
        const unavailable = verify ? await readiness?.() : undefined;
        const installed = opts.compiled?.authoring;
        const release = releaseRead(releaseVersion(), releaseIdentity(opts.baseEnv), controller.state().catalogueAuthoring ?? installed, installed, checker.read());
        if (!verify) return release;
        return { ...release, readiness: unavailable?.length || catalogueOutOfSync ? 'unavailable' : controller.degraded().length ? 'degraded' : 'ready' };
      },
      coordinator,
      warn,
      traces: () => embedded?.write,
      // In a shared deployment, deliveries this replica holds carry its id.
      alerts: {
        keyWrapper,
        ...(backends === undefined ? {} : { replicaId: backends.contract.replicaId }),
      },
    });
    accessPlane = plane;
    const qualificationBackend = sharedConfig && (backends?.mode === 'postgres' || backends?.mode === 'postgres+redis')
      ? await backends.openAccess() : undefined;
    const sharedQualification = qualificationBackend?.backend === 'postgres' && backends?.configStore === opts.store
      && qualificationBackend.store === opts.userManagement.store && qualificationBackend.spend === opts.userManagement.spend
      && opts.userManagement.spendShared === true;
    const controlPlane = createControlPlaneApp({
      auditShutdown: auditShutdown.signal,
      controller,
      masterKeyVerifier: state.config.server.masterKeyVerifier,
      persist: (next, options) => opts.store.write(next, options),
      refresh: refreshForWrite,
      mutationSerialiser,
      coordinator,
      custody,
      // ONE env per plane: the control plane resolves the verifier root
      // under the SAME map the controller builds the data plane from.
      env: opts.baseEnv,
      ...(providerKeyPools === undefined ? {} : { pooledReferences: new Set(providerKeyPools.slots.map(({ slot }) => slot)) }),
      ...(compiledGroups === undefined ? {} : { compiledGroups }),
      ...(compiledAddresses === undefined ? {} : { compiledAddresses }),
      ...(customModels === undefined ? {} : { customModels }),
      ...(((!sharedConfig && opts.userManagement.spendShared !== true) || sharedQualification) && createQualificationCandidate !== undefined
        ? { qualification: { access: runtime, createCandidate: createQualificationCandidate,
          ...(sharedQualification ? { shared: { readState: async () => {
            const durable = await opts.store.read();
            if (durable === undefined) throw new GatewayError('ServiceUnavailable', 'shared qualification configuration is unavailable');
            return durable;
          } } } : {}) } } : {}),
      warn,
      access: { api: plane.api, actor: plane.actor, stillAuthorized: plane.stillAuthorized, readsCredentials: plane.readsCredentials,
        sessionIdleDeadline: (c) => plane.sessionIdleDeadline(c) },
    });
    closeQualifications = () => controlPlane.closeQualifications();
    // The dashboard is served under a strict CSP and only to this gateway's own hosts.
    const dashboardAssets = opts.dashboardAssets ?? loadDashboardAssets();
    const dashboard = createDashboardApp(dashboardAssets, plane.dashboard(dashboardAssets));
    // The dedicated write-only ingest token (opt-in). When set, the read API also
    // mounts POST /observability/v1/traces so direct-SDK callers can store traces
    // in the same embedded store. It is a LOWER-privilege credential than the
    // master key — write-only, and never accepted on the read routes.
    const observabilityApp =
      embedded === undefined
        ? // The disabled read app reads the LIVE config toggle on every /status poll
          // so a `PUT /control/observability` shows "restart pending" without a restart.
          createDisabledObservabilityReadApp(state.config.server.masterKeyVerifier, opts.baseEnv, () =>
            // The RESOLVED global flag, not the raw config boolean: with the store
            // down, `{ state: 'disabled', configEnabled: true }` means "enabled but
            // not up" — a pending restart after `PUT /control/observability`, or a
            // store that failed to open.
            resolveObservabilityEnabled(opts.baseEnv, controller.state().config.server.observability?.enabled).enabled,
            true,
          )
        : createObservabilityReadApp({
            masterKeyVerifier: state.config.server.masterKeyVerifier,
            env: opts.baseEnv,
            readModel: embedded.readModel,
            captureText: embedded.captureText,
            status: () => embedded.status(),
            ...(ingestToken !== undefined && ingestToken !== ''
              ? { ingest: { token: ingestToken, captureText: embedded.captureText, record: (calls) => embedded.write.recordBatch(calls) } }
              : {}),
            attribution: { readModel: embedded.readModel, access: plane.observability },
          });
    app = assembleStandaloneApp(controller, controlPlane, {
      dashboard,
      ...(observabilityApp !== undefined ? { observability: observabilityApp } : {}),
      gate: plane.gate.middleware,
      auth: plane.auth,
      scim: plane.scim,
      leakReport: plane.leakReport.app,
      updateNotice: () => checker.header(),
    });
  } catch (error) {
    await disposeFailedStartup(error);
    throw error;
  }

  return new Promise((resolveServer, rejectStartup) => {
    // A listen error (e.g. EADDRINUSE) fails startup instead of going uncaught.
    const failListen = (error: unknown): void => {
      void disposeFailedStartup(error).then(() => rejectStartup(error), rejectStartup);
    };
    let server: ReturnType<typeof serve>;
    try {
      server = serve({ fetch: app.fetch, port: state.config.server.port, hostname: host }, (info) => {
        server.off('error', failListen);
        for (const notice of startupNotices) warn(notice);
        let shutdownPromise: Promise<void> | undefined;

        const closeServer = (): Promise<void> =>
          new Promise<void>((done, fail) => {
            server.close((err) => (err !== undefined && err !== null ? fail(err) : done()));
          });

        // Idempotent graceful shutdown: stop accepting connections, then flush the
        // span buffer. Removes the signal handlers so repeated start/close cycles
        // in one process (e.g. tests) don't leak listeners.
        // Every cleanup runs even after HTTP close or disposal fails; aggregate
        // the original failures once, in order, after onShutdown has run.
        const shutdown = (): Promise<void> => {
          if (shutdownPromise === undefined) {
            process.off('SIGTERM', onSignal);
            process.off('SIGINT', onSignal);
            shutdownPromise = (async () => {
              const failures: unknown[] = [];
              // Continuous audit follows have no natural end. Ordinary requests still drain through HTTP close.
              auditShutdown.abort();
              try { await closeQualifications?.(); } catch (error) { failures.push(error); }
              try { await closeServer(); } catch (error) { failures.push(error); }
              failures.push(...await disposeAttempt());
              try { await opts.onShutdown?.(); } catch (error) { failures.push(error); }
              if (failures.length > 0) throw new AggregateError(failures, 'gateway shutdown did not complete cleanly');
            })();
          }
          return shutdownPromise;
        };

        // Container stop (SIGTERM) / Ctrl-C (SIGINT): flush buffered spans before
        // the process exits.
        const exitAfterDrain = (code: 0 | 76): void => {
          void shutdown().then(
            () => process.exit(code),
            (error: unknown) => {
              console.error('[tokedex] shutdown did not complete cleanly:', error);
              process.exit(1);
            },
          );
        };
        const onSignal = (): void => exitAfterDrain(0);
        // Let Hono send the acceptance response. A signal or an existing shutdown always wins.
        restartAfterDrain = () => {
          setImmediate(() => { if (!shutdownPromise) exitAfterDrain(76); });
        };
        process.once('SIGTERM', onSignal);
        process.once('SIGINT', onSignal);

        // Background work begins once the gateway serves, never in a boot that may still fail.
        const alerts = accessPlane.alerts;
        alerts.start();
        resolveServer({ port: info.port, host, userManagement: runtime, spendAlerts: alerts.describe(), ...(configReplication === undefined ? {} : { configReplication }), close: shutdown });
      });
    } catch (error) {
      failListen(error);
      return;
    }
    server.once('error', failListen);
  });
}
