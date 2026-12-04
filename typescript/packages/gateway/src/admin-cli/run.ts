// Runs one `tokedex-gateway` administration verb: parse it against the
// command table, answer help and --dry-run, and only then load the
// operations, which open backends and state. Every result, error and warning
// is masked whole with the shared output-mask policy and the invocation's
// known secrets before it is printed; a mask limit withholds the output.
import { maskOutput, type MaskLimit } from '@tokedex/cli/output-mask';
import type { EnvSource } from '@tokedex/engine';
import { homedir } from 'node:os';
import { ACCESS_TOKEN_TYPES, LEGACY_VIRTUAL_KEY_PREFIX } from '../auth/access-token.js';
import { formatCatalogueResult, formatTerminalHelp, formatWarning, resolveTerminalStyle, type TerminalStyle } from '../cli-terminal.js';
import {
  ADMIN_COMMANDS, BIN, ENVIRONMENT, commandLines, ERROR_SHAPE, EXIT_CODES, HELP_VERSION, SUCCESS_VERSION, operationId,
  type AdminCommand, type AdminNode, type AdminOption,
} from './commands.js';
import { AdminCliError, errorEnvelope, usageError, type AdminExitCode } from './errors.js';
import { readBody, readCredential } from './inputs.js';
import { gatewayAdminLauncher } from './launcher.js';
import { formatAdminFailure, formatAdminOperation, hasAdminView } from './terminal.js';
import type { AdminFailure, AdminInput, AdminOperation, AdminResult } from './operations.js';

export interface AdminIo {
  readonly env: EnvSource;
  readonly stdin: NodeJS.ReadStream;
  readonly stdout: NodeJS.WriteStream;
  readonly stderr: NodeJS.WriteStream;
}

const CREDENTIAL_PREFIXES = [...ACCESS_TOKEN_TYPES.map((type) => `tokedex_${type}_`), LEGACY_VIRTUAL_KEY_PREFIX];
// Read as files or stdin on real execution, so never part of the operation's input or a preview.
const INPUT_ONLY = new Set(['value-file', 'value-stdin', 'body-file']);
const HINT_LIMIT = 4096;

const GLOBAL_OPTIONS: readonly AdminOption[] = [
  { name: 'help', kind: 'boolean', description: 'Show help; with --json, machine-readable help' },
  { name: 'json', kind: 'string', description: 'Print the JSON envelope; --json=<a,b> selects declared output fields' },
];
const DRY_RUN: AdminOption = { name: 'dry-run', kind: 'boolean', description: 'Preview the requested change; opens and reads nothing' };

type LoadOperations = () => Promise<{ readonly adminOperations: Readonly<Record<string, AdminOperation>> }>;
interface TerminalSession {
  readonly style: TerminalStyle;
  store?: string;
}

/**
 * Run administration argv; resolves the exit code, having written the
 * envelope or help. `load` supplies the operations, loaded only on real
 * execution.
 */
export async function runAdministration(argv: readonly string[], io: AdminIo,
  load: LoadOperations = () => import('./operations.js')): Promise<0 | AdminExitCode> {
  const catalogue = argv[0] === 'catalogue' && ['status', 'preview', 'apply', 'rebuild'].includes(argv[1] ?? '');
  const machine = argv.some((token) => token === '--json' || token.startsWith('--json=') || token === '--dry-run');
  const style = machine ? undefined : resolveTerminalStyle(io, io.env['HOME'] ?? homedir());
  const terminal: TerminalSession | undefined = style === undefined ? undefined : { style };
  try {
    await dispatch(argv, io, load, terminal);
    return 0;
  } catch (error) {
    const safe = errorEnvelope(error);
    const { code, hint, fix } = safe.detail;
    const formatted = style === undefined || io.stderr.isTTY !== true ? undefined
      : catalogue ? formatWarning(style, `${code}  ${hint} ${fix}`)
      : formatAdminFailure(style, io.env, argv.slice(0, 2).join('.'), safe.detail, terminal?.store);
    io.stderr.write(formatted === undefined ? safe.text : `${formatted}\n`);
    return safe.exitCode;
  }
}

function resolveNode(argv: readonly string[], launcher: string): { node: AdminNode; rest: readonly string[] } {
  let node: AdminNode = ADMIN_COMMANDS;
  let index = 0;
  while (node.kind === 'namespace') {
    const token = argv[index];
    if (token === undefined || token.startsWith('-')) break;
    const child: AdminNode | undefined = node.children.find((entry) => entry.path.at(-1) === token);
    // The token is never echoed: it may be a mistyped credential.
    if (child === undefined) throw usageError('Unknown command.', `Run ${[launcher, ...node.path].join(' ')} --help for its commands.`);
    node = child;
    index++;
  }
  return { node, rest: argv.slice(index) };
}

// A secret on argv has already reached shell history and process listings,
// so its refusal says so, and wins over --help. Keyed by the verb, and checked
// wherever the flag sits after it, ahead of the subcommand included.
const ARGV_SECRETS: Readonly<Record<string, { readonly flags: readonly string[]; readonly hint: string; readonly fix: (launcher: string) => string }>> = {
  'master-key': {
    flags: ['key', 'value'],
    hint: 'The master key is never read from a command line: argv reaches shell history and every process listing on the box.',
    fix: (launcher) => `Drop --key/--value: on a terminal \`${launcher} master-key rotate\` generates a key and shows it once, and with no terminal it reads TOKEDEX_MASTER_KEY.`,
  },
  'keys': {
    flags: ['key', 'value'],
    hint: 'A provider credential is never read from a command line: argv reaches shell history and every process listing on the box.',
    fix: () => 'Drop --key/--value: supply the credential with --value-file <protected owner-only file> or --value-stdin.',
  },
};

async function dispatch(argv: readonly string[], io: AdminIo, load: LoadOperations, terminal?: TerminalSession): Promise<void> {
  const launcher = gatewayAdminLauncher(io.env).command;
  const secret = argv[0] !== undefined && Object.hasOwn(ARGV_SECRETS, argv[0]) ? ARGV_SECRETS[argv[0]] : undefined;
  if (secret !== undefined && argv.slice(1).some((token) => secret.flags.some((flag) => token === `--${flag}` || token.startsWith(`--${flag}=`)))) {
    throw usageError(secret.hint, secret.fix(launcher));
  }
  const { node, rest } = resolveNode(argv, launcher);
  const help = rest.some((token) => token === '--help' || token === '-h');
  const json = rest.some((token) => token === '--json' || token.startsWith('--json='));
  if (help || node.kind === 'namespace') {
    io.stdout.write(json ? `${JSON.stringify({ schemaVersion: HELP_VERSION, command: node.path.join(' '), data: machineHelp(node) }, null, 2)}\n`
      : humanHelp(node, io.env, terminal?.style));
    return;
  }
  const parsed = parseOptions(node, rest, launcher);
  const selected = selection(node, parsed.json);
  const write = node.effect === 'write';
  const input = publicInput(parsed.values);
  const store = parsed.values.get('store');
  if (terminal !== undefined && typeof store === 'string' && hasAdminView(operationId(node))) {
    const safe = mask(store, knownSecrets(io.env, []));
    const singleLine = [...store].every((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && (code < 127 || code > 159);
    });
    terminal.store = singleLine && 'value' in safe && safe.value === store ? store : '<absolute-store-path>';
  }
  if (node.path.join(' ') === 'master-key rotate' && parsed.json !== undefined && io.stdin.isTTY === true && io.stdout.isTTY === true) {
    throw new AdminCliError(2, 'MASTER_KEY_JSON_REFUSED',
      'JSON output is refused on a terminal: interactive rotation displays the new master key there, and a key never reaches JSON.',
      'Run without --json on the terminal, or supply TOKEDEX_MASTER_KEY with stdin or stdout redirected for a machine-readable result. Nothing was read or changed.');
  }
  const { data, previewSummary } = write && parsed.dryRun
    ? { data: maskedData({ preview: preview(node, input) }, [], false), previewSummary: undefined }
    : await execute(node, parsed, input, io, write, load);
  if (terminal !== undefined) {
    const { style } = terminal;
    const id = operationId(node);
    const launcher = id === 'catalogue.rebuild' ? gatewayAdminLauncher(io.env) : undefined;
    const formatted = formatCatalogueResult(style, id, data, previewSummary, launcher)
      ?? formatAdminOperation(style, io.env, id, data, terminal.store);
    if (formatted !== undefined) { io.stdout.write(`${formatted}\n`); return; }
  }
  if (previewSummary !== undefined) io.stderr.write(`${previewSummary}\n`);
  const envelope = { schemaVersion: SUCCESS_VERSION, command: node.path.join(' '), data: selected === undefined ? data
    : Object.fromEntries(selected.filter((name) => Object.hasOwn(data, name)).map((name) => [name, data[name]])) };
  io.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
}

interface Parsed {
  readonly values: ReadonlyMap<string, string | true>;
  readonly json: string | true | undefined;
  readonly dryRun: boolean;
}

function parseOptions(command: AdminCommand, tokens: readonly string[], launcher: string): Parsed {
  const values = new Map<string, string | true>();
  let json: string | true | undefined;
  let dryRun = false;
  const fix = `Run ${launcher} ${command.path.join(' ')} --help for accepted input.`;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (!token.startsWith('--')) throw usageError('Unexpected argument.', fix);
    const equals = token.indexOf('=');
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    const inline = equals === -1 ? undefined : token.slice(equals + 1);
    if (name === 'json') { json = inline ?? true; continue; }
    if (name === 'dry-run' && command.effect === 'write' && inline === undefined) { dryRun = true; continue; }
    const option = command.options.find((entry) => entry.name === name);
    // Neither an unknown flag nor its value is echoed.
    if (option === undefined) throw usageError('Unknown flag.', fix);
    if (values.has(name)) throw usageError(`--${name} was given more than once.`, fix);
    if (option.kind === 'boolean') {
      if (inline !== undefined) throw usageError(`--${name} takes no value.`, fix);
      values.set(name, true);
      continue;
    }
    const value = inline ?? tokens[index + 1];
    if (value === undefined || value === '' || (inline === undefined && value.startsWith('-'))) throw usageError(`--${name} needs a value.`, fix);
    if (inline === undefined) index++;
    if (option.kind === 'enum' && !option.values!.includes(value)) throw usageError(`--${name} must be one of ${option.values!.join(', ')}.`, fix);
    values.set(name, value);
  }
  for (const option of command.options) if (option.required === true && !values.has(option.name)) throw usageError(`--${option.name} is required.`, fix);
  for (const names of command.exactlyOne) {
    if (names.filter((name) => values.has(name)).length !== 1) throw usageError(`Exactly one of ${names.map((name) => `--${name}`).join(', ')} is required.`, fix);
  }
  const store = values.get('store');
  if (typeof store === 'string' && !store.startsWith('/')) throw usageError('--store requires an absolute file path.', 'Name an existing embedded store file by absolute path.');
  return { values, json, dryRun };
}

function selection(command: AdminCommand, json: string | true | undefined): readonly string[] | undefined {
  if (typeof json !== 'string') return undefined;
  const allowed = command.fields.map((field) => field.name);
  const names = json.split(',');
  if (names.some((name) => !allowed.includes(name))) throw usageError('Invalid output field selection.', `Permitted data fields: ${allowed.join(', ')}.`);
  return names;
}

/** Validated public inputs, camelCased; a credential-shaped value is refused before anything runs. */
function publicInput(values: ReadonlyMap<string, string | true>): Record<string, string | true> {
  const input: Record<string, string | true> = {};
  for (const [name, value] of values) {
    if (INPUT_ONLY.has(name)) continue;
    if (typeof value === 'string' && CREDENTIAL_PREFIXES.some((prefix) => value.startsWith(prefix))) throw usageError(
      'Command inputs must not contain credentials.', 'Use public names and ids, never a gateway token.');
    input[name.replace(/-([a-z])/gu, (_match: string, letter: string) => letter.toUpperCase())] = value;
  }
  return input;
}

function preview(command: AdminCommand, input: Record<string, string | true>) {
  return {
    applied: false, authoritative: false, basis: 'unavailable',
    request: { action: command.path.join(' '), ...input, store: input['store'] ?? null },
    diff: { before: null, after: null },
    limitations: [
      'Requested change only; the store, its current state and whether the gateway accepts the change are unobserved.',
      'No backend was opened, and no state, credential or body file, stdin or master-key environment variable was read; nothing was created.',
    ],
  };
}

/** The full output mask with this invocation's known secrets; a limit withholds the whole value. */
function mask(value: unknown, secrets: readonly string[]): { readonly value: unknown } | { readonly limit: MaskLimit } {
  let limit: MaskLimit | undefined;
  const masked = maskOutput(value, secrets, { onLimit: (kind) => { limit ??= kind; } });
  return limit === undefined ? { value: masked } : { limit };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function withheldFix(applied: boolean): string {
  return applied ? 'The change was applied; inspect it with the matching list or status command. No result details are displayed.'
    : 'Nothing was changed. No result details are displayed.';
}

function maskedData(data: Record<string, unknown>, secrets: readonly string[], applied: boolean): Record<string, unknown> {
  const result = mask(data, secrets);
  if ('limit' in result || !record(result.value)) throw new AdminCliError(1, 'LOCAL_OUTPUT_MASKED',
    `Output masked because the ${'limit' in result ? result.limit : 'nodes'} limit was reached.`, withheldFix(applied));
  return result.value;
}

function maskedText(text: string, secrets: readonly string[], what: string): string {
  const result = mask(text, secrets);
  if ('limit' in result) return `The gateway ${what} was withheld because the ${result.limit} limit was reached.`;
  return result.value === text ? text : `${String(result.value)} (the gateway ${what} contained credential-shaped text and was masked)`;
}

const EXITS: Readonly<Record<string, readonly [AdminExitCode, string, string]>> = {
  BadRequest: [2, 'LOCAL_REQUEST_INVALID', 'Correct the request; see the command --help.'],
  PayloadTooLarge: [2, 'LOCAL_REQUEST_INVALID', 'Correct the request; see the command --help.'],
  CapabilityUnsupported: [2, 'LOCAL_REQUEST_INVALID', 'Correct the request; see the command --help.'],
  Unauthorized: [3, 'LOCAL_UNAUTHORIZED', 'Supply the credential the hint names, then retry.'],
  Forbidden: [4, 'LOCAL_FORBIDDEN', 'The gateway refused this change; see the hint.'],
  NotFound: [5, 'LOCAL_NOT_FOUND', 'Check the public id with the matching list command.'],
  ModelNotFound: [5, 'LOCAL_NOT_FOUND', 'Check the public id with the matching list command.'],
  Conflict: [6, 'LOCAL_CONFLICT', 'The store changed concurrently. Inspect it, then retry deliberately.'],
  Configuration: [7, 'LOCAL_CONFIGURATION', 'Resolve the gateway configuration or state the hint names, then retry.'],
  ServiceUnavailable: [7, 'LOCAL_UNAVAILABLE', 'Resolve what the hint names (a running gateway, the audit journal or a backend), then retry.'],
};

/** Gateway error kinds map to the exit-code registry; the masked message becomes the hint. */
function failure(error: AdminFailure, secrets: readonly string[]): AdminCliError {
  const [exitCode, code, fix] = EXITS[error.kind] ?? [1, 'LOCAL_FAILED', 'Inspect gateway state with a list or status command before repeating any write.'];
  const detail = { message: error.message, problems: error.problems ?? null };
  const result = mask(detail, secrets);
  if ('limit' in result || !record(result.value)) return new AdminCliError(exitCode, code,
    `The gateway's message was withheld because the ${'limit' in result ? result.limit : 'nodes'} limit was reached.`, fix);
  const safe = result.value;
  const text = `${String(safe['message'])}${safe['problems'] === null ? '' : `: ${JSON.stringify(safe['problems'])}`}`;
  const hint = JSON.stringify(safe) === JSON.stringify(detail) ? text : `${text} (credential-shaped text was masked)`;
  return new AdminCliError(exitCode, code, hint.length > HINT_LIMIT ? `${hint.slice(0, HINT_LIMIT)}…` : hint, fix);
}

/** Read only on real execution: never during --dry-run. */
function knownSecrets(env: EnvSource, extra: readonly string[]): string[] {
  const master = env['TOKEDEX_MASTER_KEY'];
  return [...(master ? [master, master.trim()] : []), ...extra];
}

async function execute(command: AdminCommand, parsed: Parsed, input: Record<string, string | true>, io: AdminIo, write: boolean,
  load: LoadOperations): Promise<{ data: Record<string, unknown>; previewSummary?: string }> {
  const id = operationId(command);
  const shape = SHAPES[id];
  if (shape === undefined) throw new Error(`no output shape for ${id}`);
  const { adminOperations } = await load();
  const operation = adminOperations[id];
  if (operation === undefined) throw new Error(`no operation for ${id}`);
  const prepared: Record<string, string | boolean> = { ...input };
  const extra: string[] = [];
  if (id === 'keys.set') {
    const file = parsed.values.get('value-file');
    const value = await readCredential(typeof file === 'string' ? file : undefined, io.stdin, String(input['name']));
    prepared['value'] = value;
    extra.push(value);
  }
  const body = parsed.values.get('body-file');
  if (typeof body === 'string') prepared['body'] = readBody(body);
  const secrets = knownSecrets(io.env, extra);
  const terminal = id === 'master-key.rotate' && parsed.json === undefined ? { terminal: { stdin: io.stdin, stdout: io.stdout } } : {};
  const result: AdminResult = await operation(prepared as AdminInput, {
    env: io.env, ...terminal,
    warn: (message) => { io.stderr.write(`${maskedText(String(message), secrets, 'warning')}\n`); },
  });
  // The operation finished, so a write was applied; only its result is missing.
  if (!result.ok && result.error.kind === 'ResultWithheld') throw new AdminCliError(1, 'LOCAL_OUTPUT_WITHHELD',
    'Output withheld because the gateway could not give its result public field names.', withheldFix(write));
  if (!result.ok) throw failure(result.error, secrets);
  const data = project(result.data, shape, write) as Record<string, unknown>;
  const safe = maskedData(write ? { ...data, preview: null } : data, secrets, write);
  const review = safe['review'];
  if (id === 'catalogue.preview' && record(review) && review['unknownSemanticChange'] === true && review['changed'] === null) {
    const summary = 'A detailed comparison is unavailable. Review the proposed router plan and any disabled entries. Approving installs the proposed catalogue and router plan, and model access or routing may change.';
    return { data: safe, previewSummary: maskedText(summary, secrets, 'preview summary') };
  }
  return { data: safe };
}

// A projection names every field a result may carry; anything else is dropped.
type Shape = 'string' | 'string|null' | 'boolean' | 'string[]' | 'string[]|null' | 'json' | readonly [Shape] | { readonly [field: string]: Shape };

function invalid(applied: boolean): AdminCliError {
  return new AdminCliError(1, 'LOCAL_RESULT_INVALID', 'The operation returned a result outside its declared shape.',
    applied ? withheldFix(true) : 'Nothing was changed. No result details are displayed.');
}

function project(value: unknown, shape: Shape, applied: boolean): unknown {
  if (shape === 'json') return value;
  if (shape === 'string' || shape === 'string|null') {
    if (typeof value === 'string' || (value === null && shape === 'string|null')) return value;
    throw invalid(applied);
  }
  if (shape === 'boolean') { if (typeof value === 'boolean') return value; throw invalid(applied); }
  if (shape === 'string[]' || shape === 'string[]|null') {
    if ((value === null && shape === 'string[]|null') || (Array.isArray(value) && value.every((entry) => typeof entry === 'string'))) return value;
    throw invalid(applied);
  }
  if (Array.isArray(shape)) {
    if (!Array.isArray(value)) throw invalid(applied);
    return value.map((entry: unknown) => project(entry, shape[0]!, applied));
  }
  if (!record(value)) throw invalid(applied);
  const fields: Record<string, unknown> = {};
  for (const [name, child] of Object.entries(shape)) {
    const optional = name.endsWith('?');
    const key = optional ? name.slice(0, -1) : name;
    if (!Object.hasOwn(value, key)) { if (optional) continue; throw invalid(applied); }
    fields[key] = project(value[key], child, applied);
  }
  return fields;
}

const removed = { removed: 'string' } as const;
const addressOutcome = { address: { clientDialect: 'string', address: 'string', outcome: 'string' } } as const;
const SHAPES: Readonly<Record<string, { readonly [field: string]: Shape }>> = {
  'migrate': { migrations: { mode: 'string', applied: 'string[]', pending: 'string[]' } },
  'master-key.rotate': { rotation: { rotated: 'boolean', displayed: 'boolean', restartRequired: 'boolean' }, message: 'string' },
  'catalogue.preview': { review: 'json' },
  'catalogue.status': { status: 'json' },
  'catalogue.acknowledge': { outcome: 'json' },
  'catalogue.apply': { outcome: 'json' },
  'catalogue.rebuild': { outcome: 'json' },
  'catalogue.restore': { outcome: 'json' },
  'keys.list': { bindings: [{ name: 'string' }] },
  'keys.set': { binding: { name: 'string', set: 'boolean' } },
  'admin.capabilities': { capabilities: 'json' },
  'addresses.list': { addresses: [{ clientDialect: 'string', address: 'string', modelGroup: 'string|null', group: 'string|null', origin: 'string' }] },
  'addresses.set': addressOutcome,
  'addresses.remove': addressOutcome,
  'model-groups.list': { modelGroups: [{ id: 'string', origin: 'string', enabled: 'boolean', listed: 'boolean', addresses: [{ clientDialect: 'string', address: 'string' }] }] },
  'model-groups.put': { modelGroup: { id: 'string', outcome: 'string' } },
  'model-groups.remove': removed,
  'model-groups.edit': { modelGroup: { id: 'string', 'enabled?': 'boolean', 'listed?': 'boolean' } },
  'model-group-strategies.list': { strategies: 'json' },
  'model-group-strategies.explain': { explanations: 'json' },
  'model-group-strategies.put': { strategy: { id: 'string', outcome: 'string' } },
  'model-group-strategies.remove': removed,
  'source-edits.order': { sourceEdit: { id: 'string', providerOrder: 'string[]|null', order: 'string[]' } },
  'source-edits.remove': removed,
  'model-group-edits.remove': removed,
};

function optionsOf(node: AdminNode): readonly AdminOption[] {
  return node.kind === 'command' ? [...node.options, ...GLOBAL_OPTIONS, ...(node.effect === 'write' ? [DRY_RUN] : [])] : GLOBAL_OPTIONS;
}

function usage(node: AdminNode, launcher: string = BIN): string {
  if (node.kind === 'namespace') return [launcher, ...node.path, '<command>', '[flags]'].filter(Boolean).join(' ');
  const required = node.options.filter((option) => option.required === true).map((option) => `--${option.name}${option.kind === 'boolean' ? '' : ` <${option.kind}>`}`);
  return [launcher, ...node.path, ...required, '[flags]'].join(' ');
}

function machineHelp(node: AdminNode): Record<string, unknown> {
  return {
    path: node.path.filter(Boolean), summary: node.summary, description: node.description, usage: usage(node),
    effect: node.kind === 'command' ? node.effect : null,
    options: optionsOf(node), constraints: node.kind === 'command' ? node.exactlyOne.map((options) => ({ kind: 'exactlyOne', options })) : [],
    environment: node.kind === 'command' ? ENVIRONMENT : [],
    output: { version: 1, fields: node.kind === 'command' ? node.fields : [], envelope: SUCCESS_VERSION },
    errors: ERROR_SHAPE, exitCodes: EXIT_CODES,
    children: node.kind === 'namespace' ? node.children.map((child) => ({ name: child.path.at(-1), summary: child.summary })) : [],
  };
}

function flagLine(option: AdminOption): string {
  const value = option.name === 'json' ? '[=<fields>]' : option.kind === 'boolean' ? '' : option.kind === 'enum' ? ` <${option.values!.join('|')}>` : ` <${option.kind}>`;
  return `  --${option.name}${value}  ${option.required === true ? 'required; ' : ''}${option.description}`;
}

function humanHelp(node: AdminNode, env: EnvSource, style?: TerminalStyle): string {
  const title = [BIN, ...node.path].filter(Boolean).join(' ');
  const launcher = style === undefined ? undefined : gatewayAdminLauncher(env);
  const blocks = [`Usage:\n  ${usage(node, launcher?.command)}`, node.description];
  if (launcher !== undefined) {
    const list = node.kind === 'namespace' ? node.children.find((child) =>
      child.kind === 'command' && child.effect === 'read' && child.path.at(-1) === 'list') : undefined;
    blocks.unshift(`Read-only diagnostic:\n  ${launcher.command} ${list?.path.join(' ') ?? 'catalogue status'} --json`);
  }
  if (style !== undefined && node.kind === 'command') blocks.splice(2, 0, node.effect === 'write' ? 'Writes gateway state.' : 'Read-only.');
  if (node.kind === 'namespace') blocks.push(`Commands:\n${commandLines(node, style !== undefined, launcher?.command).join('\n')}`);
  blocks.push(`Flags:\n${optionsOf(node).map(flagLine).join('\n')}`);
  if (node.kind === 'command') {
    if (node.exactlyOne.length > 0) blocks.push(`Constraints:\n${node.exactlyOne.map((names) => `  Exactly one: ${names.map((name) => `--${name}`).join(', ')}`).join('\n')}`);
    blocks.push(`Output fields (inside data):\n${node.fields.map((field) => `  ${field.name}  ${field.type}; ${field.description}`).join('\n')}`);
    blocks.push(`Environment:\n${ENVIRONMENT.map((entry) => `  ${entry.name}  ${entry.description}`).join('\n')}`);
  }
  blocks.push(style === undefined
    ? `Errors:\n  stderr carries {"error":{"code","hint","fix"}}; hints never repeat input values`
    : 'Errors:\n  Use --json for machine-readable output. Command hints omit credentials.');
  blocks.push(`Exit codes:\n  ${EXIT_CODES.map((entry) => `${entry.code} ${entry.meaning}`).join('; ')}`);
  return `${style === undefined ? [`${title} — ${node.summary}`, ...blocks].join('\n\n') : formatTerminalHelp(style, title, blocks)}\n`;
}
