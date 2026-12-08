// The operations behind `tokedex-gateway`'s administration verbs: this
// machine's gateway state, opened through the same backends, custody and
// audited coordinator as the server. Every operation resolves to an
// `AdminResult`: plain data under public field names, or a refusal as a
// `GatewayErrorKind` and a message. Results never carry a credential.

import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { GatewayError, type EnvSource } from '@tokedex/engine';
import { COMPILED_GATEWAY_AUTHORING } from '@tokedex/provider-runtime-assets/compiled-authority';
import { formatMasterKeyRotatedNotice } from '../cli-output.js';
import { adminCommandTarget, runCatalogueCommand } from '../compiled/admin-command.js';
import { verifyAdminState } from '../compiled/admin-lifecycle.js';
import type { AdminInstalledAuthority } from '../compiled/admin-lifecycle.js';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';
import type { StoreState } from '../config/store-state.js';
import { CatalogueOutOfSync } from '../config/split-store.js';
import { dispatchVerb, setProviderCredential, type VerbResult } from '../control-plane/cli-verbs.js';
import { createCredentialCustody, type CredentialCustody } from '../control-plane/credential-custody.js';
import { assertSuppliedMasterKeyShape, canShowMasterKey } from '../control-plane/master-key-provisioning.js';
import { runMasterKeyRotate, type MasterKeyRotateResult } from '../control-plane/master-key-rotate.js';
import { runMasterKeyRotateOrchestration } from '../control-plane/master-key-rotate-orchestration.js';
import { configureGatewayStatePaths, GATEWAY_STATE_DIR_ENV, prepareGatewayStateKeys, resolveGatewayStateDirectory, updateSavedGatewayMasterKey } from '../control-plane/master-key-initialization.js';
import { createControlCoordinatorFromEnv } from '../control-plane/mutation-coordinator.js';
import { commitOfflineMutation } from '../control-plane/offline-audit.js';
import { createTerminalPromptIo, type TerminalStreams } from '../control-plane/terminal-prompt.js';
import type { PromptIo } from '../control-plane/wizard.js';
import { adminFailure, publicFieldNames, type AdminFailure } from './boundary.js';
import { gatewayAdminLauncher, quoteLauncherArgument } from './launcher.js';
import { coordinatorBackendOf, createBackendsFromEnv, resolveBackendsContract, type Backends, type BackendsOptions } from '../runtime/backends.js';

export interface AdminContext {
  readonly env: EnvSource;
  /**
   * The terminal for `master-key rotate` only. Without one, or when
   * either end is not a terminal, a rotation never prompts and never displays
   * a key: it takes TOKEDEX_MASTER_KEY or refuses.
   */
  readonly terminal?: TerminalStreams;
  /** Backend warnings; never carries a credential. */
  readonly warn?: (message: string) => void;
  /** The authority every operation runs on; the shipped one unless a test gives another. */
  readonly installed?: AdminInstalledAuthority;
}

export type AdminInput = Readonly<Record<string, string | boolean | undefined>>;

export type { AdminFailure } from './boundary.js';

export type AdminResult =
  | { readonly ok: true; readonly data: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly error: AdminFailure };

export type AdminOperation = (input: AdminInput, context: AdminContext) => Promise<AdminResult>;

function operation(run: (input: AdminInput, context: AdminContext) => Promise<Readonly<Record<string, unknown>>>): AdminOperation {
  return async (input, context) => {
    try {
      const env = { ...context.env };
      if (env[GATEWAY_STATE_DIR_ENV]?.trim()) {
        const options = storeOptions(input, env, context, false);
        configureGatewayStatePaths(env, options.storePath === undefined ? resolveGatewayStateDirectory(env) : dirname(options.storePath));
      }
      return { ok: true, data: publicFieldNames(await run(input, { ...context, env })) as Readonly<Record<string, unknown>> };
    } catch (error) {
      return { ok: false, error: adminFailure(error) };
    }
  };
}

function text(input: AdminInput, name: string): string | undefined {
  const value = input[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new GatewayError('BadRequest', `${name} must be text`);
  return value;
}

/**
 * How a read opens the database: `off` verifies the schema and refuses
 * pending migrations, without taking the migration lock or creating the
 * schema as `check` does, and never applies one as `auto` does. Writes keep
 * TOKEDEX_DATABASE_MIGRATE, as the server does.
 */
const READ_MIGRATE = 'off' as const;

function storeOptions(input: AdminInput, env: EnvSource, { warn, installed }: Pick<AdminContext, 'warn' | 'installed'>, read: boolean): BackendsOptions {
  const store = text(input, 'store');
  const { storePath } = store === undefined ? {} : adminCommandTarget(['--store', store], env);
  const selectedPath = storePath ?? (env[GATEWAY_STATE_DIR_ENV]?.trim() && !env.TOKEDEX_DATABASE_URL?.trim()
    ? join(resolveGatewayStateDirectory(env), 'config.json') : undefined);
  return {
    ...(selectedPath === undefined ? {} : { storePath: selectedPath }), ...(warn === undefined ? {} : { warn }),
    ...(installed === undefined ? {} : { installed }), ...(read ? { migrate: READ_MIGRATE, readOnly: true } : {}),
  };
}

/** Internal argument vector for `dispatchVerb`; `--flag=value` so a value starting with `-` stays a value. */
function verbArgv(path: readonly string[], input: AdminInput, flags: Readonly<Record<string, string>>): string[] {
  const argv = [...path];
  for (const [field, flag] of Object.entries(flags)) {
    const value = input[field];
    if (value === true) argv.push(`--${flag}`);
    else if (typeof value === 'string') argv.push(`--${flag}=${value}`);
  }
  return argv;
}

/**
 * Open the backends, verify the stored state, run one verb, and commit a
 * mutation through the audited coordinator (source `control_cli`): journalled,
 * and refused by `local-required` when a running server owns the
 * single-writer lock. Read-only verbs touch neither.
 */
async function runVerb(
  input: AdminInput,
  context: AdminContext,
  read: boolean,
  verb: (state: StoreState | undefined, custody: CredentialCustody) => Promise<VerbResult>
): Promise<Readonly<Record<string, unknown>>> {
  const { env } = context;
  const backends = await createBackendsFromEnv(env, storeOptions(input, env, context, read));
  try {
    return await runVerbWith(backends, context, verb);
  } finally {
    await backends.close();
  }
}

async function runVerbWith(
  backends: Backends,
  { env, installed }: AdminContext,
  verb: (state: StoreState | undefined, custody: CredentialCustody) => Promise<VerbResult>
): Promise<Readonly<Record<string, unknown>>> {
  const authoring = installed?.authoring ?? (COMPILED_GATEWAY_AUTHORING as CompiledGatewayAuthoring);
  const store = backends.configStore;
  const state = await store.read();
  if (state !== undefined) {
    verifyAdminState(state, { authoring });
  }
  // The SAME custody the server uses, resolved from the same env — so a local
  // credential set and `PUT /control/keys/:name` produce the same envelope
  // under the same KEK. Sealing under a different key would write rows the
  // server could not open.
  const result = await verb(state, createCredentialCustody(env));
  if (result.nextState !== undefined && result.audit !== undefined) {
    // Every verb refuses an absent store. Keep that invariant explicit at the
    // persistence boundary so an offline verb can never fall back to a
    // first-install replacement write.
    if (state === undefined) throw new GatewayError('Configuration', 'cannot mutate an absent configuration store');
    const coordinator = createControlCoordinatorFromEnv(env, store.location, coordinatorBackendOf(backends));
    try {
      // Reconcile any incomplete intent at open, before this mutation.
      await coordinator.reconcile(state);
      verifyAdminState(result.nextState, { authoring });
      await commitOfflineMutation({
        coordinator,
        store,
        nextState: result.nextState,
        source: 'control_cli',
        audit: result.audit,
        persistence: {
          kind: 'snapshot-replace',
          beforeState: state,
          ...(result.writeGuard === undefined ? {} : { writeGuard: result.writeGuard }),
        },
      });
      // Cache-after-commit — see `VerbResult.staged`.
      result.staged?.commit();
    } catch (error) {
      result.staged?.discard();
      throw error;
    } finally {
      await coordinator.close();
    }
  }
  return result.data;
}

const verbOperation = (path: readonly string[], flags: Readonly<Record<string, string>> = {}, effect: 'read' | 'write' = 'write'): AdminOperation =>
  operation((input, context) => runVerb(input, context, effect === 'read', (state) => dispatchVerb(state, verbArgv(path, input, flags), context.installed, context.env)));
const verbRead = (path: readonly string[], flags: Readonly<Record<string, string>> = {}): AdminOperation => verbOperation(path, flags, 'read');

/**
 * Apply the shared database schema, or with `check` report and refuse when it
 * is behind or incompatible. Only meaningful with TOKEDEX_DATABASE_URL; the
 * embedded stores need no migration.
 */
const migrate = operation(async (input, context) => {
  const { env } = context;
  const check = input['check'] === true;
  const mode = check ? 'check' : 'auto';
  if (resolveBackendsContract(env, { migrate: mode }).databaseUrl === undefined) {
    throw new GatewayError('Configuration', 'migrate needs TOKEDEX_DATABASE_URL; the embedded stores need no migration.');
  }
  // Opening the backends runs the migrations in the requested mode; `check`
  // refuses pending migrations.
  const backends = await createBackendsFromEnv(env, {
    migrate: mode, ...(context.warn === undefined ? {} : { warn: context.warn }), ...(context.installed === undefined ? {} : { installed: context.installed }),
  });
  try {
    const status = await backends.migrate('off');
    return { migrations: { mode: check ? 'check' : 'apply', applied: status.applied, pending: status.pending } };
  } finally {
    await backends.close();
  }
});

/**
 * Replace the master key on an existing store, under the audited coordinator's
 * single-writer ownership. The new key comes from TOKEDEX_MASTER_KEY, or is
 * generated, shown once and confirmed only when both ends of `terminal` are
 * terminals. The plaintext never reaches the result.
 */
const masterKeyRotate = operation(async (input, context) => {
  const env = { ...context.env };
  // Refuse a key spelled like an access token before the store is even opened.
  assertSuppliedMasterKeyShape(env);
  const options = storeOptions(input, env, context, false);
  const stateDirectory = options.storePath === undefined ? resolveGatewayStateDirectory(env) : dirname(options.storePath);
  // Existing quick-start installations keep their verifier root beside the saved key.
  if (env[GATEWAY_STATE_DIR_ENV]?.trim()) prepareGatewayStateKeys(env, stateDirectory);
  const backends = await createBackendsFromEnv(env, options);
  try {
    let confirmedMasterKey: string | undefined;
    const rotation = await runMasterKeyRotateOrchestration({
      store: backends.configStore,
      env,
      openCoordinator: () => createControlCoordinatorFromEnv(env, backends.configStore.location, coordinatorBackendOf(backends)),
      rotate: (state) => rotatePrompt(state, env, context.terminal, (masterKey) => { confirmedMasterKey = masterKey; }),
      committed: () => {
        if (confirmedMasterKey !== undefined) updateSavedGatewayMasterKey(confirmedMasterKey, env, stateDirectory);
      },
    });
    return {
      rotation: { rotated: true, displayed: rotation.masterKeyDisplayed, restartRequired: true },
      // Result text is masked whole, and the mask reads a variable name such
      // as the master key's as credential-shaped, so this names none.
      message: [...(rotation.masterKeyDisplayed ? [] : ['The master key was taken from the environment and was not displayed.']), formatMasterKeyRotatedNotice()].join('\n'),
    };
  } finally {
    await backends.close();
  }
});

/**
 * The terminal half of a rotate. BOTH stream flags, not just stdin's: with
 * stdout redirected the rotation must take the non-interactive arm rather than
 * print a generated master key into a file or pipe. See `canShowMasterKey`.
 */
async function rotatePrompt(state: StoreState, env: EnvSource, terminal: TerminalStreams | undefined, confirmedMasterKey: (masterKey: string) => void): Promise<MasterKeyRotateResult> {
  if (terminal === undefined || !canShowMasterKey(terminal)) {
    return runMasterKeyRotate(NO_PROMPT, state, { env, interactive: false, generate: () => randomUUID(), print: () => {}, confirmedMasterKey });
  }
  const prompt = createTerminalPromptIo(terminal);
  try {
    return await runMasterKeyRotate(prompt.io, state, {
      env,
      interactive: true,
      generate: () => randomUUID(),
      print: (line) => { terminal.stdout.write(`${line}\n`); },
      confirmedMasterKey,
    });
  } finally {
    prompt.close();
  }
}

/** The non-interactive arm never prompts; this refuses if that ever changes. */
const NO_PROMPT: PromptIo = {
  ask: () => Promise.reject(new GatewayError('Configuration', 'no terminal to prompt on')),
  askHidden: () => Promise.reject(new GatewayError('Configuration', 'no terminal to prompt on')),
};

const catalogueOperation = (command: string, field: 'review' | 'status' | 'check' | 'outcome'): AdminOperation => operation(async (input, context) => {
  const acknowledge = text(input, 'acknowledge');
  const backup = text(input, 'backup');
  const read = field !== 'outcome';
  const { storePath } = storeOptions(input, context.env, context, read);
  const argv = [
    command,
    ...(acknowledge === undefined ? [] : ['--acknowledge', acknowledge]),
    ...(backup === undefined ? [] : ['--backup', backup]),
    ...(storePath === undefined ? [] : ['--store', storePath]),
  ];
  try {
    return { [field]: JSON.parse(await runCatalogueCommand(argv, context.env, context.warn, context.installed, read ? READ_MIGRATE : undefined)) as unknown };
  } catch (error) {
    if ((command !== 'preview' && command !== 'apply') || !(error instanceof CatalogueOutOfSync) || error.recovery !== 'rebuild') throw error;
    const launcher = gatewayAdminLauncher(context.env);
    const store = text(input, 'store');
    const target = store === undefined ? '' : ` --store ${quoteLauncherArgument(store)}`;
    throw new GatewayError('Configuration', 'This gateway cannot read the stored catalogue for preview or apply. ' +
      `First run the read-only command \`${launcher.command} catalogue status --json${target}\`. ` +
      'Stop the gateway, then copy the exact catalogue rebuild --acknowledge command from data.status.message. Rebuild writes catalogue state.');
  }
});

const providerKeysSet = operation((input, context) => {
  const name = text(input, 'name') ?? '';
  const value = text(input, 'value') ?? '';
  return runVerb(input, context, false, (state, custody) => setProviderCredential(state, name, value, custody));
});

/** Every administration operation, by its command path joined with `.`. */
export const adminOperations: Readonly<Record<string, AdminOperation>> = Object.freeze({
  'migrate': migrate,
  'master-key.rotate': masterKeyRotate,
  'catalogue.preview': catalogueOperation('preview', 'review'),
  'catalogue.status': catalogueOperation('status', 'status'),
  'catalogue.check': catalogueOperation('check', 'check'),
  'catalogue.acknowledge': catalogueOperation('acknowledge', 'outcome'),
  'catalogue.apply': catalogueOperation('apply', 'outcome'),
  'catalogue.rebuild': catalogueOperation('rebuild', 'outcome'),
  'catalogue.restore': catalogueOperation('restore', 'outcome'),
  'keys.list': verbRead(['keys', 'list']),
  'keys.set': providerKeysSet,
  'admin.capabilities': verbRead(['admin', 'capabilities']),
  'addresses.list': verbRead(['addresses', 'list']),
  'addresses.set': verbOperation(['addresses', 'set'], {
    clientDialect: 'client-dialect', address: 'address', group: 'group', modelGroup: 'model-group', release: 'release', replaces: 'replaces', listed: 'listed',
  }),
  'addresses.remove': verbOperation(['addresses', 'remove'], { clientDialect: 'client-dialect', address: 'address' }),
  'model-groups.list': verbRead(['model-groups', 'list']),
  'model-groups.put': verbOperation(['model-groups', 'put'], { id: 'id', body: 'json' }),
  'model-groups.remove': verbOperation(['model-groups', 'remove'], { id: 'id' }),
  'model-groups.edit': verbOperation(['model-groups', 'edit'], { id: 'id', enabled: 'enabled', listed: 'listed' }),
  'model-group-strategies.list': verbRead(['model-group-strategies', 'list']),
  'model-group-strategies.explain': verbRead(['model-group-strategies', 'explain'], { id: 'id', modelGroup: 'model-group' }),
  'model-group-strategies.put': verbOperation(['model-group-strategies', 'put'], { id: 'id', body: 'json' }),
  'model-group-strategies.remove': verbOperation(['model-group-strategies', 'remove'], { id: 'id' }),
  'source-edits.order': verbOperation(['source-edits', 'order'], { id: 'id', providerOrder: 'provider-order', defaultOrder: 'default-order' }),
  'source-edits.remove': verbOperation(['source-edits', 'remove'], { id: 'id' }),
  'model-group-edits.remove': verbOperation(['model-group-edits', 'remove'], { id: 'id' }),
});
