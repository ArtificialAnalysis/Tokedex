// Store-mode server and first-run wizard, loaded after argument dispatch.

import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { accessStoresOf, coordinatorBackendOf as coordinatorBackend, createBackendsFromEnv } from './runtime/backends.js';
import { readCatalogueKeyScopes } from './config/catalogue-key-scopes.js';
import { loadDashboardAssets } from './runtime/dashboard.js';
import { startStandaloneServer } from './runtime/standalone.js';
import { readCatalogueAtBoot } from './runtime/catalogue-recovery.js';
import { serveCatalogueRecovery, withRecoverySignIn } from './runtime/catalogue-approval.js';
import { commitOfflineMutation } from './control-plane/offline-audit.js';
import { createControlCoordinatorFromEnv } from './control-plane/mutation-coordinator.js';
import { createTerminalPromptIo } from './control-plane/terminal-prompt.js';
import { adoptSuppliedMasterKey, formatMasterKeyAdoptedNotice } from './control-plane/master-key-adopt.js';
import {
  buildCompiledStateFromAnswers,
  compiledCredentials,
  formatCompiledServing,
  runFirstRunInit,
  type CompiledCredential,
  type FirstRunResult,
} from './control-plane/wizard.js';
import { PUBLIC_URL_ENV, parsePublicUrl } from './access/identity/http-guards.js';
import {
  formatKekCustodyLine,
  formatStandaloneBanner,
  formatSuppliedMasterKeyNotice,
} from './cli-output.js';
import { MASTER_KEY_ENV, assertSuppliedMasterKeyShape, canShowMasterKey } from './control-plane/master-key-provisioning.js';
import { resolveKekCustody } from './control-plane/kek-custody.js';
import { createCredentialCustody, type StagedCredential } from './control-plane/credential-custody.js';
import { setSealedKey } from './control-plane/operations.js';
import { createInstalledCompiledGatewayAuthority } from './compiled/installed-authority.js';
import { initializeAdminState } from './compiled/admin-lifecycle.js';
import { announceQuickstart, announceUnsavedMasterKey, copyToClipboard, loadQuickstartEnv } from './cli-quickstart.js';
import { formatCatalogueRecovery, formatReady, formatRequestLine, formatStartupDetails, formatWarning, resolveTerminalStyle } from './cli-terminal.js';
import { persistGatewayMasterKey, pinKeylessVerifierRoot, prepareGatewayMasterKey, prepareGatewayStateKeys, reportUnsavedMasterKeyFile, resolveGatewayStateDirectory, updateSavedGatewayMasterKey } from './control-plane/master-key-initialization.js';

const DEFAULT_PORT = 4000;

export async function runStoreMode(mode: 'local' | 'quickstart' | 'wizard'): Promise<void> {
  const quickstart = mode !== 'wizard';
  if (mode === 'quickstart') loadQuickstartEnv();
  const stateDirectory = resolveGatewayStateDirectory(process.env);
  reportUnsavedMasterKeyFile(process.env, stateDirectory);
  if (quickstart) prepareGatewayStateKeys(process.env, stateDirectory);
  // Before catalogue recovery or the stores can create a verifier root.
  pinKeylessVerifierRoot(process.env);
  // RESOLVED BEFORE ANYTHING ELSE HAPPENS, and deliberately before the wizard:
  // a misconfigured custody tier is a startup failure, and finding it out after
  // an operator has typed a provider key into the init wizard is finding it out
  // too late. Resolution is pure — it reads env and creates nothing — so the
  // KEK file itself is not materialised until BYOK is actually used.
  //
  // Store mode only. Declarative mode (`--config`) has no control plane, and
  // custody is a control-plane concern.
  const custody = resolveKekCustody(process.env);
  // A supplied master key spelled like an access token is refused before the
  // wizard or the stores open.
  assertSuppliedMasterKeyShape(process.env);

  // The state backends, from the environment: embedded files by default,
  // Postgres and Redis when their URLs are set. Opened once and closed at
  // shutdown.
  const backends = await createBackendsFromEnv(process.env, quickstart && !process.env.TOKEDEX_DATABASE_URL?.trim()
    ? { storePath: join(stateDirectory, 'config.json') } : {});
  const store = backends.configStore;
  let state = await readCatalogueAtBoot(store, async (port, error, masterKeyVerifier) => {
    const style = process.stderr.isTTY ? resolveTerminalStyle({ stdout: process.stdout, env: process.env }, homedir()) : undefined;
    const show = (text: string) => console.error(style === undefined ? text : formatCatalogueRecovery(style, text));
    // A listener that cannot start still leaves the review in the log.
    const { listener, restart } = await serveCatalogueRecovery({ port, error, masterKeyVerifier, backends, env: process.env,
      openCoordinator: () => createControlCoordinatorFromEnv(process.env, store.location, coordinatorBackend(backends)), warn: (line) => console.warn(line) }).catch((failure: unknown) => { show(error.message); throw failure; });
    // The browser path only once the listener serves it: a schema the sign-in would migrate turns it off.
    show(restart === undefined ? error.message : withRecoverySignIn(error.message, port, process.env));
    const notice = '[tokedex] catalogue recovery listener is live; readiness and inference remain unavailable. Repair the catalogue using the command above, then restart.';
    console.warn(style === undefined ? notice : formatWarning(style, notice));
    if (restart === undefined) return;
    // Approved in the browser: this local run carries on into startup, which adopts the approved catalogue.
    const outcome = await restart;
    await listener.closeListener();
    console.warn(outcome === 'approved' ? '[tokedex] the catalogue review was approved; starting the gateway.' : '[tokedex] the store changed during catalogue recovery; reviewing it again.');
    return 'restart';
  }, () => createControlCoordinatorFromEnv(process.env, store.location, coordinatorBackend(backends)), () => readCatalogueKeyScopes(() => backends.openAccessForReview()));
  if (state === null) return;
  const compiled = createInstalledCompiledGatewayAuthority();
  const preparedKey = quickstart ? prepareGatewayMasterKey({
    env: process.env,
    stateDirectory,
    ...(state === undefined ? {} : { existingStore: {
      location: backends.contract.configShared ? 'the PostgreSQL database configured by TOKEDEX_DATABASE_URL' : store.location,
      masterKeyVerifier: state.config.server.masterKeyVerifier,
    } }),
  }) : undefined;
  const quickstartKey = preparedKey?.masterKey;
  if (quickstartKey !== undefined) process.env[MASTER_KEY_ENV] = quickstartKey;

  if (state === undefined) {
    compiled.validate();
    const bootstrap = quickstartKey === undefined
      ? await runInitWizard(compiledCredentials(compiled.authoring))
      : { state: buildCompiledStateFromAnswers({ port: DEFAULT_PORT, masterKey: quickstartKey }, process.env), credentials: {}, masterKeyDisplayed: false };
    state = initializeAdminState(bootstrap.state, compiled);
    // SEALED BEFORE THE FIRST WRITE: pasted provider keys never reach the store
    // in the clear. Staged, not cached — committed below, after the write lands,
    // so there is ONE rule across every client of the custody seam.
    const custody = createCredentialCustody(process.env);
    const staged: StagedCredential[] = [];
    for (const [name, value] of Object.entries(bootstrap.credentials)) {
      const sealed = await custody.seal(state, name, value);
      state = setSealedKey(state, name, sealed.stored, sealed.credentialVersion);
      staged.push(sealed);
    }
    // First-run init is audited as `config.initialize` through a
    // short-lived coordinator that persists the store, THEN releases the
    // single-writer lock so the standalone server below can open its own. The
    // wizard never records answers or pasted keys — only the secret-free config
    // revision hash rides the event.
    const coordinator = createControlCoordinatorFromEnv(process.env, store.location, coordinatorBackend(backends));
    try {
      // A previous initializer can have died after its intent was journalled
      // but before it created the document. Reconcile that explicit
      // config.initialize candidate against absence before recording another
      // initializer, rather than leaving an orphan forever.
      await coordinator.reconcile(undefined);
      await commitOfflineMutation({
        coordinator,
        store,
        nextState: state,
        source: quickstart ? 'control_cli' : 'wizard',
        audit: { action: 'config.initialize' },
        persistence: { kind: 'initialize-if-absent' },
      });
      staged.forEach((entry) => entry.commit());
    } catch (error) {
      staged.forEach((entry) => entry.discard());
      throw error;
    } finally {
      await coordinator.close();
    }
    console.log(`\nSaved config to ${store.location}`);
    // The key itself was shown (and confirmed) BEFORE this write, so that a
    // failed confirmation costs a re-run rather than leaving a saved config
    // whose master key nobody holds. All that is left to report here is where it
    // came from — and only in the one case where nothing was displayed at all
    // (a non-interactive run against a supplied key).
    if (!quickstart) {
      if (!bootstrap.masterKeyDisplayed) console.log(formatSuppliedMasterKeyNotice(MASTER_KEY_ENV));
      console.log(formatCompiledServing(state, process.env));
    }
  } else if ((!quickstart || preparedKey?.supplied) &&
    await adoptSuppliedMasterKey({
      store,
      env: process.env,
      openCoordinator: () => createControlCoordinatorFromEnv(process.env, store.location, coordinatorBackend(backends)),
    })
  ) {
    console.log(formatMasterKeyAdoptedNotice());
  }
  if (preparedKey !== undefined) persistGatewayMasterKey(preparedKey);
  else if (process.env[MASTER_KEY_ENV]?.trim()) {
    updateSavedGatewayMasterKey(process.env[MASTER_KEY_ENV], process.env,
      backends.contract.configShared ? stateDirectory : dirname(store.location));
  }

  // In a terminal the banner and the request log are laid out for a person;
  // redirected output keeps the plain banner and JSON lines (`cli-terminal.ts`).
  const style = resolveTerminalStyle({ stdout: process.stdout, env: process.env }, homedir());
  // Startup warnings are held until the banner so they read as part of it.
  // They are printed at once if startup fails, and as they happen afterwards.
  let heldWarnings: string[] | undefined = [];
  const flushWarnings = (): void => {
    const held = heldWarnings ?? [];
    heldWarnings = undefined;
    if (style !== undefined) for (const message of held) console.warn(formatWarning(style, message));
  };
  const server = await startStandaloneServer({
    store,
    baseEnv: process.env,
    ...(mode === 'local' ? { dashboardAssets: loadDashboardAssets({ required: true }) } : {}),
    backends,
    compiled,
    userManagement: await accessStoresOf(backends),
    onShutdown: () => backends.close(),
    ...(style === undefined ? {} : { dataPlane: {
      warn: (message: string) => {
        if (heldWarnings === undefined) console.warn(formatWarning(style, message));
        else heldWarnings.push(message);
      },
      logger: (entry) => console.log(formatRequestLine(style, entry, new Date())),
    } }),
  }).catch((error: unknown) => {
    flushWarnings();
    throw error;
  });
  if (style !== undefined) {
    const base = `http://${server.host}:${server.port}`;
    // A wildcard bind is not an address the dashboard's Host check answers at.
    const browserHost = server.host === '0.0.0.0' || server.host === '::' ? '127.0.0.1' : server.host;
    console.log(formatStartupDetails(style, { custody, spendAlerts: server.spendAlerts, backendMode: backends.mode, backends: backends.describe() }));
    if (heldWarnings.length > 0) console.log('');
    flushWarnings();
    console.log(formatReady(style, {
      base,
      dashboard: parsePublicUrl(process.env[PUBLIC_URL_ENV])?.origin ?? `http://${browserHost}:${server.port}`,
      ...(mode === 'local' || preparedKey?.location === undefined ? {} : { masterKey: { value: preparedKey.masterKey, location: preparedKey.location, copied: copyToClipboard(preparedKey.masterKey) } }),
    }));
    if (mode === 'local' && preparedKey?.location !== undefined) console.log(`Read the master key privately from ${preparedKey.location}.`);
    return;
  }
  if (preparedKey === undefined) console.log(formatStandaloneBanner(server.host, server.port, process.env[PUBLIC_URL_ENV]));
  console.log(formatKekCustodyLine(custody));
  console.log(`  ${server.spendAlerts}`);
  console.log(`State backends (${backends.mode}):`);
  for (const line of backends.describe()) console.log(`  ${line}`);

  if (preparedKey?.location !== undefined) {
    announceQuickstart(`http://${server.host}:${server.port}`, preparedKey.masterKey, { keyLocation: preparedKey.location,
      ...(mode === 'local' ? { showKey: false, copyKey: false } : {}) });
  } else if (preparedKey !== undefined) announceUnsavedMasterKey(`http://${server.host}:${server.port}`);
}


/**
 * The terminal half of first-run init: a readline-backed `PromptIo` and this
 * process's environment, handed to `runFirstRunInit`, which owns the order that
 * matters (resolve the master key before prompting; confirm it before the caller
 * persists anything). The plaintext key never comes back out — `state.config`
 * carries only its verifier.
 *
 * `canShowMasterKey(process)` is the ONE thing that cannot be decided in the
 * library: it is how "there is an operator here to show a key to" is spelled.
 * It reads BOTH stream flags — a first run whose stdout is a file or a pipe has
 * nowhere to show a generated key that the operator would ever look at, so it
 * takes the same non-interactive arm a run with no terminal at all does (supply
 * `TOKEDEX_MASTER_KEY`, or get the loud refusal). The wizard's other prompts
 * are unaffected: only the master-key decision reads this.
 */
async function runInitWizard(credentials: ReadonlyArray<CompiledCredential>): Promise<FirstRunResult> {
  console.log('No gateway config found — let’s set one up.\n');
  const terminal = createTerminalPromptIo(process);
  try {
    return await runFirstRunInit(terminal.io, {
      env: process.env,
      interactive: canShowMasterKey(process),
      generateMasterKey: () => randomUUID(),
      defaultPort: DEFAULT_PORT,
      print: (line) => console.log(line),
      compiledCredentials: credentials,
    });
  } finally {
    terminal.close();
  }
}
