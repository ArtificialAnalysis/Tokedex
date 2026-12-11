// The administration verbs `tokedex-gateway` takes: one table that parsing,
// help (human and `--help --json`), field selection and dispatch all read.
// Plain data only, so help is answered before any backend or state module
// loads.

export type AdminOptionKind = 'string' | 'boolean' | 'path' | 'enum';

export interface AdminOption {
  readonly name: string;
  readonly kind: AdminOptionKind;
  readonly description: string;
  readonly required?: boolean;
  readonly values?: readonly string[];
}

export interface AdminField {
  readonly name: string;
  readonly type: string;
  readonly description: string;
}

export interface AdminCommand {
  readonly kind: 'command';
  readonly path: readonly string[];
  readonly summary: string;
  /** What this command does, before the shared paragraph `description` ends with. */
  readonly about: string;
  readonly description: string;
  readonly effect: 'read' | 'write';
  readonly options: readonly AdminOption[];
  /** Each list names options of which exactly one must be given. */
  readonly exactlyOne: ReadonlyArray<readonly string[]>;
  readonly fields: readonly AdminField[];
}

export interface AdminNamespace {
  readonly kind: 'namespace';
  readonly path: readonly string[];
  readonly summary: string;
  readonly description: string;
  readonly children: ReadonlyArray<AdminCommand | AdminNamespace>;
}

export type AdminNode = AdminCommand | AdminNamespace;

export const BIN = 'tokedex-gateway';
export const SUCCESS_VERSION = 'tokedex-gateway.admin.v1';
export const HELP_VERSION = 'tokedex-gateway.admin-help.v1';

export const EXIT_CODES = [
  { code: 0, meaning: 'Success' }, { code: 1, meaning: 'Internal error, or change applied with its output withheld' }, { code: 2, meaning: 'Usage error' },
  { code: 3, meaning: 'Authentication error' }, { code: 4, meaning: 'Forbidden' }, { code: 5, meaning: 'Not found' },
  { code: 6, meaning: 'Conflict' }, { code: 7, meaning: 'Unavailable or configuration error' },
  { code: 10, meaning: '`catalogue check`: upgrade review needs approval' }, { code: 11, meaning: '`catalogue check`: refused; a person must act' },
  { code: 12, meaning: '`catalogue check`: database migrations must run first (`TOKEDEX_DATABASE_MIGRATE` is `check` or `off`)' },
] as const;

export const ERROR_SHAPE = { error: { code: 'string', hint: 'string', fix: 'string' } } as const;

export const ENVIRONMENT = [
  { name: 'TOKEDEX_DATABASE_URL', description: 'Shared Postgres connection string; unset uses embedded files. Cannot be combined with --store' },
  { name: 'TOKEDEX_REDIS_URL', description: 'Shared Redis URL for a multi-replica deployment' },
  { name: 'TOKEDEX_MASTER_KEY', description: 'Replacement key for `master-key rotate`; never displayed. Other commands read it only to mask it from output; none reads it during --dry-run' },
  { name: 'TOKEDEX_MASTER_KEY_SAVE', description: '`on` (default; also `1`, `true`, `yes`) or `off` (also `0`, `false`, `no`); with `off`, `master-key rotate` requires TOKEDEX_MASTER_KEY, never shows a key and leaves the saved master-key file alone' },
  { name: 'TOKEDEX_CONTROL_JOURNAL_MODE', description: 'Audit journal mode; the default refuses writes while a running gateway owns the store' },
  { name: 'TOKEDEX_KEK_CUSTODY', description: 'Provider credential encryption custody setting, resolved as the gateway does' },
  { name: 'TOKEDEX_CATALOGUE_UPGRADE', description: '`auto` or `review`: whether start-up adopts a catalogue upgrade that passes review; `catalogue check` uses the same setting' },
  { name: 'TOKEDEX_CATALOGUE_ACKNOWLEDGE', description: 'Review digest of one approved catalogue upgrade; `catalogue check` uses the same setting' },
  { name: 'HOME', description: 'Default embedded store at $HOME/.tokedex/config.json when --store and TOKEDEX_DATABASE_URL are unset' },
] as const;

export const STORE_OPTION: AdminOption = { name: 'store', kind: 'path', description: 'Existing embedded store file by absolute path; refused when TOKEDEX_DATABASE_URL is set' };
const id = (description: string): AdminOption => ({ name: 'id', kind: 'string', description, required: true });
const text = (name: string, description: string, required = false): AdminOption => ({ name, kind: 'string', description, required });
const flag = (name: string, description: string): AdminOption => ({ name, kind: 'boolean', description });
const choice = (name: string, description: string): AdminOption => ({ name, kind: 'enum', description, values: ['true', 'false'] });
const bodyFile = (what: string): AdminOption => ({ name: 'body-file', kind: 'path', description: `${what} JSON file (UTF-8, at most 1 MiB; not read during --dry-run)`, required: true });
const field = (name: string, type: string, description: string): AdminField => ({ name, type, description });
const preview = field('preview', 'write-preview|null', 'the planned request during --dry-run; `null` after execution');
const removed = [field('removed', 'string', 'removed ID')];

/** The paragraphs every command's help ends with; a reference states each once. */
export const SHARED_BEHAVIOUR = {
  store: 'Without --store, commands read the same environment variables as the gateway. `migrate` applies only to Postgres and does not take --store.',
  read: 'Never initialise a store or apply migrations; an absent embedded store is refused. On Postgres, opening the audit log may still write to it, except `catalogue check`, which skips the audit log and Redis, writes nothing, and answers first-start when nothing is stored.',
  write: 'Recorded in the audit log and refused while a running gateway owns the store under the default journal mode. Two exceptions: `migrate` is neither recorded nor refused, and runs under the database migration lock; `catalogue restore` cannot detect a running gateway, so stop every replica first. --dry-run opens no backend, reads no state, credential file, stdin, body file or TOKEDEX_MASTER_KEY, and returns `data.preview` (`null` after real execution).',
} as const;

function verb(path: string, summary: string, about: string, fields: readonly AdminField[], options: readonly AdminOption[] = [],
  effect: 'read' | 'write' = 'write', exactlyOne: ReadonlyArray<readonly string[]> = []): AdminCommand {
  const shared = effect === 'read' ? `Read commands: ${SHARED_BEHAVIOUR.read}` : `Write commands: ${SHARED_BEHAVIOUR.write}`;
  return {
    kind: 'command', path: path.split(' '), summary, about, effect, exactlyOne,
    description: `${about} ${shared} ${SHARED_BEHAVIOUR.store}`,
    options: [...(path === 'migrate' ? [] : [STORE_OPTION]), ...options],
    fields: effect === 'read' ? fields : [...fields, preview],
  };
}

function group(path: string, summary: string, children: readonly AdminNode[], description = summary): AdminNamespace {
  return { kind: 'namespace', path: path === '' ? [] : path.split(' '), summary, description, children };
}

const created = 'ID and outcome (`created` or `replaced`)';
const listed = 'Whether to show in model lists';

export const ADMIN_COMMANDS: AdminNamespace = group('', 'Administer this machine\'s gateway state', [
  verb('migrate', 'Apply or check the shared Postgres schema',
    'Apply pending migrations to the TOKEDEX_DATABASE_URL database under its migration lock, refusing a migration history this build does not recognise. With --check, apply none and refuse while any migration is pending. Does not take --store.',
    [field('migrations', 'migration-status', 'mode (`apply` or `check`), applied migrations and pending migrations')],
    [flag('check', 'Check the schema without applying migrations')]),
  group('master-key', 'Manage the master key', [
    verb('master-key rotate', 'Rotate the master key with confirmation',
      'Replace the master key of an existing store. Reads the new key from TOKEDEX_MASTER_KEY, or, when both stdin and stdout are terminals, generates one, shows it once and confirms it by hidden re-entry (never from argv, a file or piped stdin). Refuses without a terminal and without TOKEDEX_MASTER_KEY, and without TOKEDEX_MASTER_KEY whenever TOKEDEX_MASTER_KEY_SAVE is off. Refuses --json when both ends are terminals so a key never reaches JSON. Never prints a key in output. Updates an existing saved master-key file in the state directory unless TOKEDEX_MASTER_KEY_SAVE is off. A running gateway keeps the old key until restarted.',
      [field('rotation', 'rotation-outcome', 'whether rotated, whether shown on the terminal, and `restartRequired`'), field('message', 'string', 'rotation notice; never the key')]),
  ]),
  group('catalogue', 'Manage the installed catalogue', [
    verb('catalogue preview', 'Preview installing this build\'s catalogue',
      'Compare the stored catalogue with this build\'s: added, removed and changed models, scoped API key IDs and entries the update would disable.',
      [field('review', 'catalogue-review', 'catalogue replacement review with store and catalogue locations')], [], 'read'),
    verb('catalogue status', 'Inspect the stored catalogue', 'Report the store and catalogue locations, any recorded catalogue rebuild, change reports and disabled entries.',
      [field('status', 'catalogue-status', 'locations, recovery record, reports and disabled entries')], [], 'read'),
    verb('catalogue check', 'Check what start-up would do with the catalogue',
      'Decide, read-only, what this image does with the stored catalogue at start-up under the same settings: create the store, nothing to do, adopt it, wait for approval, or refuse. Exits `0` when start-up serves, `10` when the review needs approval (TOKEDEX_CATALOGUE_ACKNOWLEDGE), `11` when a person must act, and `12` when migrations must run first. Under `TOKEDEX_DATABASE_MIGRATE=auto`, pending migrations exit `0`: start-up applies them, then reviews the catalogue.',
      [field('check', 'catalogue-check', '`outcome`, `changes`, `reviewDigest` and the message start-up would log')], [], 'read'),
    verb('catalogue acknowledge', 'Dismiss a catalogue change report', 'Mark the named stored catalogue change report as acknowledged. Does not undo the catalogue upgrade.',
      [field('outcome', 'catalogue-outcome', 'reports and acknowledgement state')],
      [text('acknowledge', 'Exact report ID from `catalogue status`', true)]),
    verb('catalogue apply', 'Activate this build\'s catalogue', 'Replace the stored catalogue with this build\'s and report any entries it disables. Keeps your configuration.',
      [field('outcome', 'catalogue-outcome', 'message and disabled entries')],
      [text('acknowledge', 'Exact review digest from `catalogue preview`', true)]),
    verb('catalogue rebuild', 'Rebuild an unreadable stored catalogue',
      'Back up and replace a stored catalogue this gateway cannot load (replace a readable catalogue with `catalogue preview` and `catalogue apply` instead). Keeps settings, keys and users. Run the full command printed in the start-up log or `catalogue status`.',
      [field('outcome', 'catalogue-outcome', 'message, recovery record and disabled entries')],
      [text('acknowledge', 'Stored catalogue digest printed in the recovery command', true)]),
    verb('catalogue restore', 'Restore a saved catalogue backup',
      'Replace the stored catalogue with a backup this store saved, such as one an upgrade replaced, to go back to the release that wrote it. Keeps the current catalogue as a backup (so you can undo the restore), along with keys, users and settings. Stop every gateway replica on this store first — this command cannot detect a running gateway — then start the release that wrote the restored catalogue.',
      [field('outcome', 'catalogue-outcome', 'message, the restored and kept backups, and whether this release serves the restored catalogue')],
      [text('backup', 'Exact backup value from `catalogue status`', true), text('acknowledge', 'SHA-256 of the current stored catalogue bytes from `catalogue status`', true)]),
  ], 'Inspect, activate, rebuild or restore the stored catalogue. Ordinary upgrades need no command.'),
  group('keys', 'Manage provider credentials', [
    verb('keys list', 'List stored provider credential names', 'List stored provider credential names only, never values.',
      [field('bindings', 'binding[]', 'stored credential names only')], [], 'read'),
    verb('keys set', 'Set a provider credential from a file or stdin',
      'Store one provider credential from an owner-only file (mode `0600`, no symlink, safe parent directories) or redirected stdin, never argv or a prompt. Accepts up to 8,192 UTF-8 bytes, without whitespace unless it is one JSON object such as a service-account key (whitespace allowed inside, not around it); strips one trailing newline. Encrypts the value before writing and never prints it.',
      [field('binding', 'binding-outcome', 'credential name and set status only')],
      [text('name', 'Provider credential environment variable name', true), { name: 'value-file', kind: 'path', description: 'Owner-only credential file' },
        flag('value-stdin', 'Read the credential from redirected stdin')], 'write', [['value-file', 'value-stdin']]),
  ]),
  group('admin', 'Inspect administration capabilities', [
    verb('admin capabilities', 'Inspect installed administration capabilities', 'Report the installed catalogue\'s administration capabilities over the stored configuration, as the dashboard reads them.',
      [field('capabilities', 'admin-capabilities', 'gateway capability report')], [], 'read'),
  ]),
  group('addresses', 'Manage model ID bindings', [
    verb('addresses list', 'List model ID bindings', 'List model IDs per client API with their target and origin.',
      [field('addresses', 'address-binding[]', 'client API, model ID, model or router target, and origin')], [], 'read'),
    verb('addresses set', 'Set or release a model ID binding', 'Point a model ID at a built-in model or router, or release it.',
      [field('address', 'address-outcome', 'client API, model ID and outcome')],
      [text('client-dialect', 'Client API identifier', true), text('address', 'Model ID', true), text('group', 'Built-in model identifier'),
        text('model-group', 'Router identifier'), flag('release', 'Release the binding'), text('replaces', 'Built-in target identifier being replaced'), choice('listed', listed)],
      'write', [['group', 'model-group', 'release']]),
    verb('addresses remove', 'Restore a built-in default model ID', 'Remove a model ID edit and restore the built-in default.',
      [field('address', 'address-outcome', 'client API, model ID and outcome')], [text('client-dialect', 'Client API identifier', true), text('address', 'Model ID', true)]),
  ]),
  group('model-groups', 'Manage routers', [
    verb('model-groups list', 'List routers', 'List built-in and custom routers with their state and model IDs.',
      [field('modelGroups', 'model-group[]', 'ID, origin, enabled state, listed state and model IDs')], [], 'read'),
    verb('model-groups put', 'Create or replace a custom router', 'Create or replace a custom router from a JSON definition file.',
      [field('modelGroup', 'model-group-outcome', created)], [id('Router ID'), bodyFile('Router')]),
    verb('model-groups edit', 'Enable, disable, list or unlist a built-in router', 'Enable, disable, list or unlist a built-in router; pass --enabled, --listed or both.',
      [field('modelGroup', 'model-group-edit', 'ID and the requested changes')], [id('Router ID'), choice('enabled', 'Enabled state'), choice('listed', listed)]),
    verb('model-groups remove', 'Remove a custom router', 'Remove a custom router that no model ID targets.', removed, [id('Router ID')]),
  ]),
  group('model-group-strategies', 'Manage custom routing strategies', [
    verb('model-group-strategies list', 'List custom routing strategies', 'List custom routing strategies and the routers that reference them.',
      [field('strategies', 'strategy-view', 'custom strategy definitions')], [], 'read'),
    verb('model-group-strategies put', 'Create or replace a custom routing strategy', 'Create or replace a custom routing strategy from a JSON definition file.',
      [field('strategy', 'strategy-outcome', created)], [id('Strategy ID'), bodyFile('Strategy')]),
    verb('model-group-strategies remove', 'Remove a custom routing strategy', 'Remove a custom strategy that no router references.', removed, [id('Strategy ID')]),
    verb('model-group-strategies explain', 'Explain how a custom strategy orders members', 'Explain how a custom strategy orders the members of the routers that use it.',
      [field('explanations', 'strategy-explanation[]', 'per-router ordering explanations')], [id('Strategy ID'), text('model-group', 'Limit to one router ID')], 'read'),
  ]),
  group('source-edits', 'Manage built-in model edits', [
    verb('source-edits order', 'Set or reset a model\'s provider failover order',
      'Set or reset the provider failover order for a built-in model served by more than one provider. Providers omitted from --provider-order follow in the default order (cheapest list price, then first-party, then A–Z). Refused for a model with one provider or a provider that does not serve it. A request\'s `x-tokedex-provider-order` header still takes precedence.',
      [field('sourceEdit', 'source-edit-order', 'model identifier, saved `providerOrder` (or `null`), and the active provider order')],
      [id('Built-in model identifier'), text('provider-order', 'Comma-separated provider IDs, first tried first'), flag('default-order', 'Restore the default order')],
      'write', [['provider-order', 'default-order']]),
    verb('source-edits remove', 'Remove a stale built-in model edit',
      'Remove an edit whose built-in model is no longer in the installed catalogue.', removed, [id('Stale edit ID')]),
  ]),
  group('model-group-edits', 'Manage stale built-in router edits', [
    verb('model-group-edits remove', 'Remove a stale built-in router edit',
      'Remove an edit whose built-in router is no longer in the installed catalogue.', removed, [id('Stale edit ID')]),
  ]),
], 'Run commands directly against the gateway\'s store: database migrations, master-key rotation, the model catalogue, provider credentials, routers and model IDs. Every command answers --help (`--help --json` for JSON help) and prints a JSON envelope, except `catalogue check`, which prints plain text unless you pass --json.');

/** The top-level verbs, which `tokedex-gateway` dispatches before any server mode. */
export const ADMIN_VERBS: ReadonlySet<string> = new Set(ADMIN_COMMANDS.children.map((child) => child.path[0]!));

/** The operation id of a command: its path joined with `.`. */
export const operationId = (command: AdminCommand): string => command.path.join('.');

export function* walkAdminCommands(node: AdminNode = ADMIN_COMMANDS): Generator<AdminCommand> {
  if (node.kind === 'command') yield node;
  else for (const child of node.children) yield* walkAdminCommands(child);
}

/** Whether argv names a read-only command, which must write nothing: not even state keys or their lock. */
export function isReadOnlyAdminCommand(argv: readonly string[]): boolean {
  const words = argv.filter((token) => !token.startsWith('-'));
  for (const command of walkAdminCommands()) {
    if (command.path.every((word, index) => words[index] === word)) return command.effect === 'read';
  }
  return false;
}

export const GLOBAL_OPTIONS: readonly AdminOption[] = [
  { name: 'help', kind: 'boolean', description: 'Show help; add --json for machine-readable help' },
  { name: 'json', kind: 'string', description: 'Print the JSON envelope; --json=<a,b> keeps only those fields inside `data`' },
];
export const DRY_RUN: AdminOption = { name: 'dry-run', kind: 'boolean', description: 'Print the planned request in `data.preview` without opening the store or reading files, stdin or TOKEDEX_MASTER_KEY' };

/** The flags a node takes: its own, then the global ones, then --dry-run on a write. */
export function optionsOf(node: AdminNode): readonly AdminOption[] {
  return node.kind === 'command' ? [...node.options, ...GLOBAL_OPTIONS, ...(node.effect === 'write' ? [DRY_RUN] : [])] : GLOBAL_OPTIONS;
}

export function usage(node: AdminNode, launcher: string = BIN): string {
  if (node.kind === 'namespace') return [launcher, ...node.path, '<command>', '[flags]'].filter(Boolean).join(' ');
  const required = node.options.filter((option) => option.required === true).map((option) => `--${option.name}${option.kind === 'boolean' ? '' : ` <${option.kind}>`}`);
  return [launcher, ...node.path, ...required, '[flags]'].join(' ');
}

/** The command list under a namespace, one line per command with its full path. */
export function commandLines(namespace: AdminNamespace, effects = false, launcher = BIN): string[] {
  const lines: string[] = [];
  const walk = (node: AdminNode) => {
    if (node.kind === 'command') lines.push(`  ${[launcher, ...node.path].join(' ')}  ${node.summary}${effects ? (node.effect === 'write' ? ' (writes state)' : ' (read-only)') : ''}`);
    else node.children.forEach(walk);
  };
  namespace.children.forEach(walk);
  return lines;
}
