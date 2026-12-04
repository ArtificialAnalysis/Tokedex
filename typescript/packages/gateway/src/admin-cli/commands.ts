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
  { code: 0, meaning: 'success' }, { code: 1, meaning: 'internal, or applied with its output withheld' }, { code: 2, meaning: 'usage' },
  { code: 3, meaning: 'authentication' }, { code: 4, meaning: 'forbidden' }, { code: 5, meaning: 'not_found' },
  { code: 6, meaning: 'conflict' }, { code: 7, meaning: 'unavailable or configuration' },
] as const;

export const ERROR_SHAPE = { error: { code: 'string', hint: 'string', fix: 'string' } } as const;

export const ENVIRONMENT = [
  { name: 'TOKEDEX_DATABASE_URL', description: 'Shared Postgres state; unset uses embedded files. Never combined with --store' },
  { name: 'TOKEDEX_REDIS_URL', description: 'Shared Redis state for a multi-replica self-host' },
  { name: 'TOKEDEX_MASTER_KEY', description: 'Replacement key for master-key rotate; never displayed. Other verbs read it only to mask it from their output; none reads it during --dry-run' },
  { name: 'TOKEDEX_CONTROL_JOURNAL_MODE', description: 'Audit journal mode; the default local-required refuses writes while a running gateway owns the store' },
  { name: 'TOKEDEX_KEK_CUSTODY', description: 'Provider credential key custody tier, as the server resolves it' },
  { name: 'HOME', description: 'Default embedded store at $HOME/.tokedex/config.json when --store and TOKEDEX_DATABASE_URL are unset' },
] as const;

const store: AdminOption = { name: 'store', kind: 'path', description: 'Existing embedded store file by absolute path; refused with TOKEDEX_DATABASE_URL' };
const id: AdminOption = { name: 'id', kind: 'string', description: 'Public resource id; never a credential', required: true };
const text = (name: string, description: string, required = false): AdminOption => ({ name, kind: 'string', description, required });
const flag = (name: string, description: string): AdminOption => ({ name, kind: 'boolean', description });
const choice = (name: string, description: string): AdminOption => ({ name, kind: 'enum', description, values: ['true', 'false'] });
const bodyFile = (what: string): AdminOption => ({ name: 'body-file', kind: 'path', description: `${what} JSON file; UTF-8, at most 1 MiB; not read during --dry-run`, required: true });
const field = (name: string, type: string, description: string): AdminField => ({ name, type, description });
const preview = field('preview', 'write-preview|null', 'Requested non-authoritative change during --dry-run; null after execution');
const removed = [field('removed', 'string', 'Removed public id')];

const SELECTION = 'Without --store the backends come from the environment, as the server selects them.';
const READ = `Read-only: it opens the backends without applying or creating migrations and never initialises a store; an absent embedded store is refused and nothing is created. On a database, opening its audit journal may still write to it. ${SELECTION}`;
const WRITE = `Committed through the audited control coordinator as source control_cli; the default local-required journal mode refuses while a running gateway owns the store. --dry-run prints a non-authoritative preview of the request only: it opens no backend, reads no state, credential file, stdin, body file or TOKEDEX_MASTER_KEY, and creates nothing. ${SELECTION}`;
const MIGRATE = 'The embedded file stores need no migration, so it takes no --store. It is not committed through the control coordinator. --dry-run prints a non-authoritative preview only: it connects to no database, reads no TOKEDEX_MASTER_KEY and creates nothing.';

function verb(path: string, summary: string, description: string, fields: readonly AdminField[], options: readonly AdminOption[] = [],
  effect: 'read' | 'write' = 'write', exactlyOne: ReadonlyArray<readonly string[]> = []): AdminCommand {
  const words = path.split(' ');
  return {
    kind: 'command', path: words, summary, effect, exactlyOne,
    description: `${description} ${path === 'migrate' ? MIGRATE : effect === 'read' ? READ : WRITE}`,
    options: [...(path === 'migrate' ? [] : [store]), ...options],
    fields: effect === 'read' ? fields : [...fields, preview],
  };
}

function group(path: string, summary: string, children: readonly AdminNode[], description = summary): AdminNamespace {
  return { kind: 'namespace', path: path === '' ? [] : path.split(' '), summary, description, children };
}

export const ADMIN_COMMANDS: AdminNamespace = group('', 'Administer this machine\'s gateway state', [
  verb('migrate', 'Apply or check the shared database schema',
    'Apply pending migrations to the TOKEDEX_DATABASE_URL database under its migration lock, refusing a migration history this build does not recognise. With --check, apply none and refuse while any is pending.',
    [field('migrations', 'migration-status', 'Mode apply or check, and applied and pending migration names')],
    [flag('check', 'Check the schema without applying migrations')]),
  group('master-key', 'Manage the master key', [
    verb('master-key rotate', 'Rotate the master key with retention confirmation',
      'Replace the master key of an existing store. The new key comes only from TOKEDEX_MASTER_KEY, or, when both stdin and stdout are terminals, is generated, shown once and confirmed by hidden re-entry; it never comes from argv, a file or piped stdin. Without a terminal and without TOKEDEX_MASTER_KEY it refuses. --json is refused whenever both ends are terminals, before any key is resolved, so a key never reaches JSON. The result never contains a key. A running gateway keeps the old key until restarted.',
      [field('rotation', 'rotation-outcome', 'Rotated, whether a key was displayed on the terminal, and restartRequired'), field('message', 'string', 'Rotation notice; never the key')]),
  ]),
  group('catalogue', 'Manage the installed catalogue', [
    verb('catalogue preview', 'Preview installing this build\'s catalogue',
      'Compare the stored catalogue with this build\'s: added, removed and changed public models, scoped key ids and entries the update would disable.',
      [field('review', 'catalogue-review', 'Catalogue replacement review with store and catalogue locations')], [], 'read'),
    verb('catalogue status', 'Inspect the stored catalogue', 'Report the store and catalogue locations, any recorded catalogue rebuild and the disabled entries.',
      [field('status', 'catalogue-status', 'Locations, recovery record and disabled entries')], [], 'read'),
    verb('catalogue acknowledge', 'Acknowledge a catalogue change report', 'Mark exactly the named stored report acknowledged. This does not undo the catalogue upgrade.',
      [field('outcome', 'catalogue-outcome', 'Reports and acknowledgement state')],
      [text('acknowledge', 'Exact report ID from catalogue status', true)]),
    verb('catalogue apply', 'Activate this build\'s catalogue', 'Replace the stored catalogue with this build\'s and report the entries it disables. Operator configuration is retained.',
      [field('outcome', 'catalogue-outcome', 'Message and disabled entries')],
      [text('acknowledge', 'Exact review digest from catalogue preview', true)]),
    verb('catalogue rebuild', 'Rebuild an out-of-sync stored catalogue',
      'Back up and replace a stored catalogue this gateway cannot load. A readable catalogue is replaced only through catalogue preview and catalogue apply. Keep operator settings, keys and users. Use the full command printed in the startup log or catalogue status.',
      [field('outcome', 'catalogue-outcome', 'Message, recovery record and disabled entries')],
      [text('acknowledge', 'Stored catalogue digest printed in the recovery command', true)]),
    verb('catalogue restore', 'Put a saved catalogue back',
      'Replace the stored catalogue with a backup this store saved, such as the one an upgrade replaced, to go back to the release that wrote it. The current catalogue is kept as a backup, so a restore can be undone. Keys, users and settings are retained. Stop every gateway on this store first, every replica on a shared Postgres store: this command cannot detect a running gateway. Then start the release that wrote the restored catalogue.',
      [field('outcome', 'catalogue-outcome', 'Message, the restored and kept backups, and whether this release serves the restored catalogue')],
      [text('backup', 'Exact backup value from catalogue status', true), text('acknowledge', 'SHA-256 of the current stored catalogue bytes, as catalogue status shows', true)]),
  ], 'Inspect, activate, rebuild or restore the stored catalogue. Ordinary upgrades need no command.'),
  group('keys', 'Manage provider credential bindings', [
    verb('keys list', 'List provider credential binding names', 'List the provider credential bindings stored in this gateway\'s state by name only, never values.',
      [field('bindings', 'binding[]', 'Stored binding names only')], [], 'read'),
    verb('keys set', 'Set a provider credential from a file or stdin',
      'Read one credential from a protected owner-only file (mode 0600, no symlink, safe parent directories) or bounded redirected stdin, never argv or a prompt. At most 8192 UTF-8 bytes without whitespace, unless it is one JSON object such as a service-account key, which may hold whitespace inside but none around it; one final newline is removed. It is sealed under the same custody as PUT /control/keys/:name before anything is written; no value appears in output.',
      [field('binding', 'binding-outcome', 'Public binding name and set status only')],
      [text('name', 'Credential binding environment-variable name', true), { name: 'value-file', kind: 'path', description: 'Protected owner-only credential file' },
        flag('value-stdin', 'Read the credential from redirected stdin')], 'write', [['value-file', 'value-stdin']]),
  ]),
  group('admin', 'Inspect administration capabilities', [
    verb('admin capabilities', 'Inspect installed capabilities', 'Report the installed catalogue\'s administration capabilities over the stored configuration, as the dashboard reads them.',
      [field('capabilities', 'admin-capabilities', 'Gateway capability report')], [], 'read'),
  ]),
  group('addresses', 'Manage address edits', [
    verb('addresses list', 'List address bindings', 'List public model addresses per client dialect with their target and origin.',
      [field('addresses', 'address-binding[]', 'Client dialect, address, model group or routing Group target, and origin')], [], 'read'),
    verb('addresses set', 'Set an address binding', 'Point a public model address at a routing Group or model group, or release it.',
      [field('address', 'address-outcome', 'Client dialect, address and outcome')],
      [text('client-dialect', 'Client dialect id', true), text('address', 'Public model address', true), text('group', 'Catalogue routing Group id'),
        text('model-group', 'Model group id'), flag('release', 'Release the binding'), text('replaces', 'Reviewed holder id'), choice('listed', 'Listing state')],
      'write', [['group', 'model-group', 'release']]),
    verb('addresses remove', 'Restore a reviewed default address', 'Remove an address edit, restoring the reviewed default.',
      [field('address', 'address-outcome', 'Client dialect, address and outcome')], [text('client-dialect', 'Client dialect id', true), text('address', 'Public model address', true)]),
  ]),
  group('model-groups', 'Manage model groups', [
    verb('model-groups list', 'List model groups', 'List reviewed and operator model groups with their state and addresses.',
      [field('modelGroups', 'model-group[]', 'Id, origin, enabled, listed and addresses')], [], 'read'),
    verb('model-groups put', 'Create or replace an operator model group', 'Create or replace an operator model group from a ModelGroup JSON file.',
      [field('modelGroup', 'model-group-outcome', 'Public id and outcome created or replaced')], [id, bodyFile('ModelGroup')]),
    verb('model-groups edit', 'Edit a reviewed model group', 'Enable, disable, list or unlist a reviewed model group; supply --enabled, --listed or both.',
      [field('modelGroup', 'model-group-edit', 'Public id and the requested changes')], [id, choice('enabled', 'Enabled state'), choice('listed', 'Listing state')]),
    verb('model-groups remove', 'Remove an operator model group', 'Remove an operator model group no address targets.', removed, [id]),
  ]),
  group('model-group-strategies', 'Manage operator strategies', [
    verb('model-group-strategies list', 'List operator strategies', 'List operator strategy definitions and their references.',
      [field('strategies', 'strategy-view', 'Operator strategy definitions')], [], 'read'),
    verb('model-group-strategies put', 'Create or replace an operator strategy', 'Create or replace an operator strategy from a StrategyTree JSON file.',
      [field('strategy', 'strategy-outcome', 'Public id and outcome created or replaced')], [id, bodyFile('StrategyTree')]),
    verb('model-group-strategies remove', 'Remove an operator strategy', 'Remove an operator strategy no model group references.', removed, [id]),
    verb('model-group-strategies explain', 'Explain an operator strategy', 'Explain how an operator strategy orders the members of the model groups that use it.',
      [field('explanations', 'strategy-explanation[]', 'Per model group explanations')], [id, text('model-group', 'Public model group id')], 'read'),
  ]),
  group('source-edits', 'Manage routing Group edits', [
    verb('source-edits order', "Set or clear a routing Group's provider order",
      'Save the order a routing Group with more than one provider tries its providers in. --provider-order lists catalogue provider ids, comma-separated, first tried first; providers it leaves out follow in the default order (cheapest list price, then first-party, then A-Z). --default-order removes the saved order. Refused for a Group with one provider, or an id that does not serve it. A request\'s x-tokedex-provider-order header still wins over this order.',
      [field('sourceEdit', 'source-edit-order', 'Group id, the saved providerOrder or null, and the providers in the order the Group now tries them')],
      [id, text('provider-order', 'Comma-separated catalogue provider ids, first tried first'), flag('default-order', 'Restore the default order')],
      'write', [['provider-order', 'default-order']]),
    verb('source-edits remove', 'Remove a stale catalogue edit',
      'Remove an edit whose reviewed routing Group is no longer in the installed catalogue.', removed, [id]),
  ]),
  group('model-group-edits', 'Manage stale model-group-edits', [
    verb('model-group-edits remove', 'Remove a stale catalogue edit',
      'Remove an edit whose reviewed model group is no longer in the installed catalogue.', removed, [id]),
  ]),
], 'Administer this machine\'s gateway state directly: migrations, master-key rotation, the installed catalogue, provider credentials, model groups, strategies and addresses. Every verb answers --help (add --json for machine help) and prints a JSON envelope; --json=<fields> selects declared fields; every write takes --dry-run.');

/** The top-level verbs, which `tokedex-gateway` dispatches before any server mode. */
export const ADMIN_VERBS: ReadonlySet<string> = new Set(ADMIN_COMMANDS.children.map((child) => child.path[0]!));

/** The operation id of a command: its path joined with `.`. */
export const operationId = (command: AdminCommand): string => command.path.join('.');

export function* walkAdminCommands(node: AdminNode = ADMIN_COMMANDS): Generator<AdminCommand> {
  if (node.kind === 'command') yield node;
  else for (const child of node.children) yield* walkAdminCommands(child);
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
