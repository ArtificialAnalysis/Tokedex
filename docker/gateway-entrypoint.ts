import { PUBLIC_URL_ENV } from '../typescript/packages/gateway/src/access/identity/http-guards.js';
import type { ConfigStore } from '../typescript/packages/gateway/src/config/store.js';
import { accessStoresOf, coordinatorBackendOf, createBackendsFromEnv } from '../typescript/packages/gateway/src/runtime/backends.js';
import { adoptSuppliedMasterKey, formatMasterKeyAdoptedNotice } from '../typescript/packages/gateway/src/control-plane/master-key-adopt.js';
import { createControlCoordinatorFromEnv } from '../typescript/packages/gateway/src/control-plane/mutation-coordinator.js';
import type { StoreState } from '../typescript/packages/gateway/src/config/store-state.js';
import { GatewayError, isGatewayError } from '../typescript/packages/engine/src/errors.js';
import { ADMIN_VERBS, isReadOnlyAdminCommand } from '../typescript/packages/gateway/src/admin-cli/commands.js';
import { runAdministration } from '../typescript/packages/gateway/src/admin-cli/run.js';
import { describeError, errorCauses } from '../typescript/packages/gateway/src/access/contract/http.js';
import { computeMasterKeyVerifier, verifyMasterKey } from '../typescript/packages/gateway/src/auth/master-key.js';
import { loadDashboardAssets } from '../typescript/packages/gateway/src/runtime/dashboard.js';
import { startStandaloneServer } from '../typescript/packages/gateway/src/runtime/standalone.js';
import { readCatalogueAtBoot } from '../typescript/packages/gateway/src/runtime/catalogue-recovery.js';
import { serveCatalogueRecovery, withRecoverySignIn } from '../typescript/packages/gateway/src/runtime/catalogue-approval.js';
import { readCatalogueKeyScopes } from '../typescript/packages/gateway/src/config/catalogue-key-scopes.js';
import { createInstalledCompiledGatewayAuthority } from '../typescript/packages/gateway/src/compiled/installed-authority.js';
import { initializeAdminState, assertAdminStateInitialized } from '../typescript/packages/gateway/src/compiled/admin-lifecycle.js';
import { announceQuickstart, announceUnsavedMasterKey } from '../typescript/packages/gateway/src/cli-quickstart.js';
import { formatCatalogueRecovery, formatWarning, resolveTerminalStyle } from '../typescript/packages/gateway/src/cli-terminal.js';
import { persistGatewayMasterKey, pinKeylessVerifierRoot, prepareGatewayMasterKey, prepareGatewayStateKeys, readGatewayStateKeys, reportUnsavedMasterKeyFile, resolveGatewayStateDirectory } from '../typescript/packages/gateway/src/control-plane/master-key-initialization.js';
import { join } from 'node:path';
import { homedir } from 'node:os';

const MASTER_KEY_ENV = 'TOKEDEX_MASTER_KEY';
const BIND_HOST = '0.0.0.0';
const CONTAINER_ENV = process.env;
const localRun = CONTAINER_ENV.TOKEDEX_LOCAL_RUN === '1';
const publishedPort = 4000;

// The CLI publishes one fixed container port. Never rewrite a restored store.
function checkPublishedPort(port: number): void {
  if (localRun && port !== publishedPort) {
    throw new Error('The saved gateway port does not match the local Docker mapping. Run Docker directly with the same volume and a mapping to the saved port. Port 0 requires a fixed listener first.');
  }
}

function initialState(masterKey: string): StoreState {
  return initializeAdminState({
    config: { server: {
      port: publishedPort,
      masterKeyVerifier: computeMasterKeyVerifier(masterKey, CONTAINER_ENV),
      observability: { enabled: true },
    } },
  }, createInstalledCompiledGatewayAuthority());
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length > 0) {
    // An administration verb runs in this process, through the same
    // dispatcher as `tokedex-gateway <verb>`; anything else is refused
    // before anything opens, and is never echoed.
    const first = args[0]!;
    if (!ADMIN_VERBS.has(first) && first !== '--help' && first !== '-h') {
      throw new GatewayError('BadRequest', `the container takes an administration verb (${[...ADMIN_VERBS].join(', ')}) or no arguments to serve; see \`docker run <image> --help\``);
    }
    process.exitCode = await runAdministration(args, {
      env: CONTAINER_ENV, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr,
    }, async () => {
      // A read writes nothing: it reads the state keys that exist and creates none, and takes no lock. A write
      // prepares them as startup does.
      if (isReadOnlyAdminCommand(args)) readGatewayStateKeys(CONTAINER_ENV);
      else prepareGatewayStateKeys(CONTAINER_ENV);
      return import('../typescript/packages/gateway/src/admin-cli/operations.js');
    });
    return;
  }
  // The matching CLI starts forwarding stderr here, after Docker's own diagnostics.
  if (localRun) console.error('TOKEDEX_LOCAL_ENTRYPOINT_V1');
  const stateDirectory = resolveGatewayStateDirectory(CONTAINER_ENV);
  reportUnsavedMasterKeyFile(CONTAINER_ENV, stateDirectory);
  prepareGatewayStateKeys(CONTAINER_ENV, stateDirectory);
  // Before catalogue recovery or the stores can create a verifier root.
  pinKeylessVerifierRoot(CONTAINER_ENV);
  const backends = await createBackendsFromEnv(CONTAINER_ENV, {
    ...(!CONTAINER_ENV.TOKEDEX_DATABASE_URL ? { storePath: join(stateDirectory, 'config.json') } : {}),
    warn: (message) => console.warn(`gateway: ${message}`),
  });
  const store = backends.configStore;
  const existing = await readCatalogueAtBoot(store, async (port, error, masterKeyVerifier) => {
    checkPublishedPort(port);
    const style = process.stderr.isTTY ? resolveTerminalStyle({ stdout: process.stdout, env: CONTAINER_ENV }, homedir()) : undefined;
    const show = (text: string) => console.error(style === undefined ? text : formatCatalogueRecovery(style, text));
    // A listener that cannot start still leaves the review in the log.
    const { listener, restart } = await serveCatalogueRecovery({ port, error, masterKeyVerifier, backends, env: CONTAINER_ENV, host: BIND_HOST,
      openCoordinator: () => createControlCoordinatorFromEnv(CONTAINER_ENV, store.location, coordinatorBackendOf(backends)), warn: (line) => console.warn(`gateway: ${line}`) }).catch((failure: unknown) => { show(error.message); throw failure; });
    checkPublishedPort(listener.port);
    // The browser path only once the listener serves it: a schema the sign-in would migrate turns it off.
    show(restart === undefined ? error.message : withRecoverySignIn(error.message, port, CONTAINER_ENV));
    const notice = 'catalogue recovery listener is live; repair the catalogue using the command above, then restart. Readiness and inference remain unavailable.';
    console.warn(style === undefined ? `gateway: ${notice}` : formatWarning(style, notice));
    if (restart === undefined) return;
    // Approved in the browser: startup carries on in this process and adopts the approved catalogue. An exit would
    // leave the gateway down where the container restarts only on failure.
    const outcome = await restart;
    await listener.closeListener();
    console.warn(`gateway: ${outcome === 'approved' ? 'the catalogue review was approved; starting the gateway.' : 'the store changed during catalogue recovery; reviewing it again.'}`);
    return 'restart';
  }, () => createControlCoordinatorFromEnv(CONTAINER_ENV, store.location, coordinatorBackendOf(backends)), () => readCatalogueKeyScopes(() => backends.openAccessForReview()));
  if (existing === null) return;
  if (existing) checkPublishedPort(existing.config.server.port);
  const prepared = prepareGatewayMasterKey({
    env: CONTAINER_ENV,
    stateDirectory,
    ...(existing === undefined ? {} : { existingStore: {
      location: CONTAINER_ENV.TOKEDEX_DATABASE_URL ? 'the configured PostgreSQL database' : store.location,
      masterKeyVerifier: existing.config.server.masterKeyVerifier,
    } }),
  });
  const masterKey = prepared.masterKey;
  if (masterKey !== undefined) CONTAINER_ENV[MASTER_KEY_ENV] = masterKey;
  const initialized = await ensureStore(store, masterKey);
  // A changed TOKEDEX_MASTER_KEY is how an operator replaces the master key:
  // set any text of at least 32 characters (no spaces or commas), restart, and
  // it is the key.
  if (
    !initialized && prepared.supplied &&
    (await adoptSuppliedMasterKey({
      store,
      env: CONTAINER_ENV,
      openCoordinator: () => createControlCoordinatorFromEnv(CONTAINER_ENV, store.location, coordinatorBackendOf(backends)),
    }))
  ) {
    console.log(`gateway: ${formatMasterKeyAdoptedNotice()}`);
  }
  if (prepared.supplied) persistGatewayMasterKey(prepared);
  const compiled = createInstalledCompiledGatewayAuthority();
  console.log(`${initialized ? 'Initialized' : 'Using'} compiled container gateway store at ${store.location} (authority tenant ${compiled.authority.tenantId})`);
  const server = await startStandaloneServer({
    store,
    baseEnv: CONTAINER_ENV,
    ...(localRun ? { dashboardAssets: loadDashboardAssets({ required: true }) } : {}),
    host: BIND_HOST,
    backends,
    compiled,
    userManagement: await accessStoresOf(backends),
    onShutdown: () => backends.close(),
  });
  checkPublishedPort(server.port);
  console.log(`  ${server.spendAlerts}`);
  console.log(`State backends (${backends.mode}):`);
  for (const line of backends.describe()) console.log(`  ${line}`);
  if (prepared.location === undefined) {
    announceUnsavedMasterKey(CONTAINER_ENV[PUBLIC_URL_ENV]);
    return;
  }
  if (localRun) {
    console.log('Gateway is up at http://127.0.0.1:4000. In a private terminal with the same Docker context and environment, run docker exec tokedex-gateway cat /home/node/.tokedex/master-key');
    return;
  }
  announceQuickstart(CONTAINER_ENV[PUBLIC_URL_ENV], prepared.masterKey, {
    keyLocation: prepared.location,
    showKey: !CONTAINER_ENV.CI && !CONTAINER_ENV.PRODUCTION,
    copyKey: false,
  });
}

/** `masterKey` is undefined only for a store found at boot, whose verifier then checks sign-ins. */
async function ensureStore(store: ConfigStore, masterKey: string | undefined): Promise<boolean> {
  const existing = await (store.readAtStartup?.() ?? store.read());
  if (existing !== undefined) {
    // A key that differs from the store's is adopted after this returns.
    assertAdminStateInitialized(existing);
    return false;
  }
  if (masterKey === undefined) throw new Error(`gateway store "${store.location}" disappeared during container bootstrap`);
  // createIfAbsent is atomic, including when replicas share a database.
  if (await store.createIfAbsent(initialState(masterKey))) return true;
  const concurrent = await store.read();
  if (concurrent === undefined) throw new Error(`gateway store "${store.location}" disappeared during container bootstrap`);
  assertAdminStateInitialized(concurrent);
  assertMasterKey(concurrent, masterKey, store.location);
  return false;
}

function assertMasterKey(state: StoreState, masterKey: string, path: string): void {
  // Only for a store another replica created at the same moment: two replicas
  // starting a new install with different keys is a conflict to settle, not a
  // change to adopt. Constant-time, and against the stored verifier.
  if (!verifyMasterKey(masterKey, state.config.server.masterKeyVerifier, CONTAINER_ENV)) {
    throw new Error(
      `${MASTER_KEY_ENV} does not match the gateway store another replica created at "${path}" just now; ` +
        'start every replica with the same value.'
    );
  }
}

main().catch((error: unknown) => {
  console.error('gateway: startup failed');
  if (isGatewayError(error)) {
    console.error(
      `GatewayError ${error.kind} (HTTP ${error.status}, code ${error.code}): ${describeError(error)}`
    );
  } else if (error instanceof Error) {
    // A stack names where the wrapper was thrown, never what it wraps.
    console.error(error.stack ?? `${error.name}: ${error.message}`);
    for (const cause of errorCauses(error)) console.error(`caused by: ${cause}`);
    if (error instanceof AggregateError) for (const inner of error.errors as unknown[]) console.error(`  ${describeError(inner)}`);
  } else {
    console.error(String(error));
  }
  process.exit(1);
});
