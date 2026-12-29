import { spawn } from 'node:child_process';
import { CliError, errorOutput, usageError } from './errors.js';
import { cliVersion, commandName } from './command-name.js';
import type { ExitCode } from './errors.js';
import { completionScript } from './completion.js';
import { humanHelp, machineHelp } from './help.js';
import { parseCommand } from './parser.js';
import type { ParsedCommand } from './parser.js';
import { commandSchema, optionsFor, publicSchema, walkCommands } from './schema.js';
import type { OutputField } from './schema/types.js';
import { authStatus } from './auth-status.js';
import { authLogin, authLogout } from './auth.js';
import { runGateway } from './gateway-run.js';
import { guide } from './guide.js';
import { openDashboard } from './open.js';
import { qualify, qualifyCancel } from './qualification.js';
import { api } from './api.js';
import { doctor } from './doctor.js';
import * as catalogue from './catalogue.js';
import { alertsList, alertsMarkRead, alertsUnreadCount } from './alerts.js';
import { apiKeysCreate, apiKeysEdit, apiKeysList, apiKeysRevoke, apiKeysRotate, apiKeysToggle, apiKeysView, providerKeysList, providerKeysRemove, providerKeysSet } from './keys.js';
import { budgetsAdjust, budgetsCreate, budgetsEdit, budgetsList, budgetsMembers, budgetsRemove, budgetsView, limits, spendSeries, spendSettlements, spendSubject, usageReport, usageSeries } from './spend.js';
import { people } from './people.js';
import * as workspaces from './workspaces.js';
import { idpBindingsStage, stagedChangesCancel, stagedChangesWait, workspacesIdpBindings } from './staged-changes.js';
import { configAuth, configObservability, configShow, profileIdentities, profileShow, statusControl, statusObservability } from './gateway-info.js';
import { identitySettingsShow, ssoProvidersCheck, ssoProvidersList, ssoProvidersScimList } from './identity.js';
import { callsList, eventsList, eventsShow, eventsStream, tracesList, tracesShow } from './observability.js';
import { configureRequestDeadline, withRequestDeadlines } from './deadline.js';
import { printUpdateNotice, withUpdateNotices } from './update-notice.js';

export interface OutputStreams {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Streamed lines: settles once written, and rejects once stdout is closed. Defaults to stdout. */
  stdoutLine?: (text: string) => Promise<void>;
}

type Data = Record<string, unknown>;
// A streaming operation returns its records one by one, each printed as one line, until `stopped` aborts.
type RecordStream = AsyncIterable<Data> & { readonly stopped: AbortSignal };
// Stdout carries only what the run prints from an operation's result, so an operation is given stderr alone,
// for text a person at the terminal has to read while it waits.
type Operation = (parsed: ParsedCommand, environment: Readonly<Record<string, string | undefined>>, streams: Pick<OutputStreams, 'stderr'>) => Data | RecordStream | Promise<Data | RecordStream>;
const notImplemented: Operation = (parsed) => {
  if (parsed.node.operation?.id === 'api-keys.pickup') throw new CliError(7, 'SESSION_REQUIRED',
    'Key pickup requires the holder\'s interactive dashboard session; this CLI is bearer-only.',
    'Use the gateway dashboard as the holder. No request was sent; bearer credentials cannot bypass session-only authorization.');
  throw new CliError(7, 'NOT_IMPLEMENTED', 'Runtime execution is not implemented yet.',
    'Use --help, schema or completion to inspect the planned interface.');
};

// Refused before any connection, profile or credential is resolved. Dry-run
// refuses too: no reachable change exists to preview. The message names the
// schema's route pattern, never argv values.
const sessionOnly: Operation = (parsed) => {
  const http = parsed.node.operation?.http;
  const route = http?.kind === 'fixed' ? http.routes.join(', ') : 'this route';
  throw new CliError(7, 'SESSION_REQUIRED',
    `The gateway serves ${route} only to an interactive dashboard sign-in (session-only); this CLI is bearer-only.`,
    `See ${[commandName, ...parsed.path].join(' ')} --help for its requirements and use the gateway dashboard. No request was sent and no credential, profile or file was read; bearer credentials cannot bypass session-only authorization.`);
};

// Unavailable operations never authenticate, open profiles or load local state.
const operations = new Map<string, Operation>([...walkCommands()].flatMap(({ node }) =>
  node.operation?.availability === 'not-implemented' ? [[node.operation.id, notImplemented] as const]
    : node.operation?.availability === 'session-only' ? [[node.operation.id, sessionOnly] as const] : []));
operations.set('schema', () => ({ schema: publicSchema }));
operations.set('completion', (parsed) => ({ script: completionScript(parsed.arguments[0]!) }));
operations.set('auth.status', authStatus);
operations.set('auth.login', authLogin);
operations.set('auth.logout', authLogout);
operations.set('guide', guide);
operations.set('gateway.run', runGateway);
operations.set('open', openDashboard);
operations.set('api', api);
operations.set('doctor', doctor);
operations.set('api-keys.create', apiKeysCreate);
operations.set('api-keys.edit', apiKeysEdit);
operations.set('api-keys.list', apiKeysList);
operations.set('api-keys.revoke', apiKeysRevoke);
operations.set('api-keys.view', apiKeysView);
operations.set('api-keys.disable', apiKeysToggle);
operations.set('api-keys.enable', apiKeysToggle);
operations.set('api-keys.rotate', apiKeysRotate);
operations.set('providers.keys.set', providerKeysSet);
operations.set('providers.keys.list', providerKeysList);
operations.set('providers.keys.remove', providerKeysRemove);
operations.set('alerts.list', alertsList);
operations.set('alerts.unread-count', alertsUnreadCount);
operations.set('alerts.mark-read', alertsMarkRead);
operations.set('audit.status', statusControl);
operations.set('observability.status', statusObservability);
operations.set('config.show', configShow);
operations.set('auth.methods', configAuth);
operations.set('observability.set', configObservability);
operations.set('profile.show', profileShow);
operations.set('profile.identities', profileIdentities);
operations.set('sso-providers.list', ssoProvidersList);
operations.set('sso-providers.check', ssoProvidersCheck);
operations.set('sso-providers.scim.list', ssoProvidersScimList);
operations.set('identity-settings.show', identitySettingsShow);
operations.set('budgets.list', budgetsList);
operations.set('budgets.view', budgetsView);
operations.set('budgets.create', budgetsCreate);
operations.set('budgets.edit', budgetsEdit);
operations.set('budgets.remove', budgetsRemove);
operations.set('budgets.members', budgetsMembers);
operations.set('budgets.adjust', budgetsAdjust);
operations.set('usage.report', usageReport);
operations.set('usage.series', usageSeries);
operations.set('spend.subject', spendSubject);
operations.set('spend.series', spendSeries);
operations.set('spend.settlements', spendSettlements);
operations.set('limits', limits);
operations.set('observability.traces.list', tracesList);
operations.set('observability.traces.show', tracesShow);
operations.set('observability.calls.list', callsList);
operations.set('audit.list', eventsList);
operations.set('audit.show', eventsShow);
operations.set('audit.stream', eventsStream);
for (const id of ['users.list', 'users.show', 'users.role', 'users.disable', 'users.enable', 'users.remove',
  'invites.list', 'invites.create', 'invites.regenerate', 'invites.revoke', 'sessions.list', 'sessions.revoke']) operations.set(id, people);
for (const [id, operation] of Object.entries({
  'models.providers.list': catalogue.groupsList, 'models.providers.show': catalogue.groupsShow, 'models.providers.enable': catalogue.groupsToggle, 'models.providers.disable': catalogue.groupsToggle,
  'models.providers.edit': catalogue.groupsEdit, 'models.providers.edits.remove': catalogue.sourceEditsRemove,
  'models.list': catalogue.modelsList, 'models.toggle': catalogue.modelsToggle,
  'models.custom.list': catalogue.customModelsList, 'models.custom.status': catalogue.customModelsStatus,
  'models.custom.providers': catalogue.customModelProviders,
  'models.custom.pools': catalogue.customModelPools,
  'models.custom.create': catalogue.customModelsCreate, 'models.custom.remove': catalogue.customModelsRemove,
  'models.custom.edit': catalogue.customModelsEdit, 'models.custom.visibility': catalogue.customModelsSetVisibility,
  'models.custom.qualify': qualify, 'models.custom.qualify.cancel': qualifyCancel,
  'admin.capabilities': catalogue.adminCapabilities, 'models.aliases.list': catalogue.addressesList,
  'models.aliases.set': catalogue.addressesEdit, 'models.aliases.remove': catalogue.addressesEdit, 'models.aliases.preview': catalogue.addressesPreview,
  'models.routers.list': catalogue.modelGroupsList, 'models.routers.set': catalogue.modelGroupsPut,
  'models.routers.preview': catalogue.modelGroupsPreview,
  'models.routers.remove': catalogue.modelGroupsRemove, 'models.routers.edit': catalogue.modelGroupsEdit,
  'models.routers.edits.remove': catalogue.modelGroupEditsRemove, 'models.routers.strategies.list': catalogue.strategiesList,
  'models.routers.strategies.explain': catalogue.strategiesExplain, 'models.routers.strategies.set': catalogue.strategiesPut,
  'models.routers.strategies.remove': catalogue.strategiesRemove, 'pricing.list': catalogue.pricingList,
  'pricing.overrides.set': catalogue.overridesSet, 'pricing.overrides.edit': catalogue.overridesEdit,
  'pricing.unpriced.list': catalogue.unpricedList, 'pricing.unpriced.price': catalogue.unpricedPrice,
  'pricing.overrides.remove': catalogue.overridesRemove,
})) operations.set(id, operation);
for (const [id, operation] of Object.entries({
  'workspaces.list': workspaces.workspacesList, 'workspaces.create': workspaces.workspacesCreate, 'workspaces.show': workspaces.workspacesShow,
  'workspaces.edit': workspaces.workspacesEdit, 'workspaces.guardrail.set': workspaces.workspacesGuardrailSet,
  'workspaces.rules.set': workspaces.workspacesRulesSet, 'workspaces.pause': workspaces.workspacesStatus,
  'workspaces.resume': workspaces.workspacesStatus, 'workspaces.archive': workspaces.workspacesStatus,
  'workspaces.restore': workspaces.workspacesStatus, 'workspaces.key-preview': workspaces.workspacesKeyPreview,
  'workspaces.keys.provenance': workspaces.workspacesKeyProvenance, 'workspaces.availability': workspaces.workspacesAvailability,
  'workspaces.spend-report': workspaces.workspacesSpendReport, 'workspaces.templates': workspaces.workspacesTemplates,
  'workspaces.idp-bindings.add': workspacesIdpBindings, 'workspaces.idp-bindings.remove': workspacesIdpBindings,
  'workspaces.idp-bindings.set': workspacesIdpBindings, 'idp-bindings.stage': idpBindingsStage,
  'staged-changes.wait': stagedChangesWait, 'staged-changes.cancel': stagedChangesCancel,
})) operations.set(id, operation);

function validateSchema(): void {
  const ids = new Set<string>();
  for (const { node } of walkCommands()) {
    if (node.operation === null && node.children.length === 0) throw new Error('Empty command namespace');
    if (node.operation !== null) {
      if (ids.has(node.operation.id) || !operations.has(node.operation.id) ||
        (node.operation.availability === 'session-only' && operations.get(node.operation.id) !== sessionOnly)) throw new Error('Command dispatch mismatch');
      ids.add(node.operation.id);
    }
    const names = new Set<string>();
    for (const option of optionsFor(node)) for (const name of [option.name, ...option.aliases]) {
      if (names.has(name)) throw new Error('Duplicate command flag');
      names.add(name);
    }
    if (new Set(node.children.map((c) => c.name)).size !== node.children.length) throw new Error('Duplicate command child');
  }
  if ([...operations.keys()].some((id) => !ids.has(id))) throw new Error('Unregistered command implementation');
}

function selectData(data: Record<string, unknown>, fields: readonly OutputField[], selection: unknown): Record<string, unknown> {
  const allowed = fields.map((f) => f.name);
  const selected = typeof selection === 'string' ? selection.split(',') : allowed;
  if (selected.some((name) => !allowed.includes(name))) throw usageError('Invalid output field selection.',
    `Permitted data fields: ${allowed.join(', ') || '(none; public runtime contract pending)'}.`);
  return Object.fromEntries(selected.filter((name) => Object.hasOwn(data, name)).map((name) => [name, data[name]]));
}

async function jqOutput(input: string, filter: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // Leading whitespace is valid for every jq program and prevents its option
    // parser from interpreting a filter starting with a dash as a CLI option.
    // Do not inherit credentials into jq's env builtin. Never forward stderr.
    const child = spawn('jq', [` ${filter}`], {
      stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '' },
    });
    let stdout = '';
    let size = 0;
    let exceeded = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      size += Buffer.byteLength(chunk);
      if (size > 4 * 1024 * 1024) { exceeded = true; child.kill(); }
      else stdout += chunk;
    });
    child.stderr.resume();
    child.stdin.on('error', () => { /* A rejected filter can close stdin early. */ });
    child.on('error', (error: NodeJS.ErrnoException) => reject(error.code === 'ENOENT'
      ? new CliError(7, 'JQ_UNAVAILABLE', 'The installed jq executable was not found.', 'Install jq and make it available on PATH.')
      : new CliError(1, 'JQ_FAILED', 'Unable to start jq.', 'Check the local jq installation.')));
    child.on('close', (code) => code === 0 && !exceeded ? resolve(stdout)
      : reject(usageError('jq rejected the filter or exceeded the output limit.', 'Use a valid jq filter with bounded output.')));
    child.stdin.end(input);
  });
}

let outputErrorsHandled = false;
// A closed pipe reports its error to the write and then as an event; without a listener that event would crash,
// on stderr too, as with 2>&1 | head -1.
function handleOutputErrors(): void {
  if (!outputErrorsHandled) { outputErrorsHandled = true; process.stdout.on('error', () => {}); process.stderr.on('error', () => {}); }
}
class StdoutClosed extends Error {}
// Waits for each write, which is the stream's backpressure.
function stdoutLine(text: string): Promise<void> {
  handleOutputErrors();
  return new Promise((resolve, reject) => {
    if (process.stdout.destroyed || !process.stdout.writable) { reject(new StdoutClosed()); return; }
    try { process.stdout.write(text, (error) => { if (error) reject(error); else resolve(); }); } catch (error: unknown) { reject(error); }
  });
}

// Only a consumer closing stdout ends a stream quietly; any other write failure is reported.
function consumerClosed(error: unknown): boolean {
  return error instanceof StdoutClosed || (error as { code?: unknown } | null)?.code === 'EPIPE';
}

// A reader that closes stdout early, such as head, ends whole output quietly with the command's exit code.
function stdoutText(text: string): void {
  handleOutputErrors();
  process.stdout.write(text, (error) => {
    if (!error || consumerClosed(error)) return;
    process.exitCode = 1;
    process.stderr.write(errorOutput(new CliError(1, 'OUTPUT_WRITE_FAILED', 'Writing the output to standard output failed.',
      'Output may be incomplete. Check the output destination; a write command still completed, so inspect gateway state before repeating it.')).text);
  });
}

let abandoned = false;
/** Whether a stopped stream left a line write pending, which would otherwise keep the process alive. */
export function outputAbandoned(): boolean {
  return abandoned;
}

/** Run the public CLI without terminating the process; environment inputs may be supplied explicitly. */
export async function run(argv: readonly string[], streams: OutputStreams = {
  stdout: stdoutText, stderr: (text) => { handleOutputErrors(); process.stderr.write(text); }, stdoutLine,
}, environment: Readonly<Record<string, string | undefined>> = process.env): Promise<ExitCode> {
  return withRequestDeadlines(() => withUpdateNotices(() => runCommand(argv, streams, environment)));
}

async function runCommand(argv: readonly string[], streams: OutputStreams,
  environment: Readonly<Record<string, string | undefined>>): Promise<ExitCode> {
  try {
    validateSchema();
    const parsed = parseCommand(argv);
    // Before any connection; help and --version send no request.
    if (!parsed.help && parsed.values.get('version') !== true && parsed.node.operation?.id !== 'gateway.run') configureRequestDeadline(parsed, environment);
    const json = parsed.values.has('json');
    const version = parsed.values.get('version') === true;
    const fields = version ? commandSchema.versionOutput.fields : parsed.help ? commandSchema.helpOutput.fields : parsed.node.output.fields;
    // Validate selection before dispatch; field names never select envelope keys.
    selectData({}, fields, parsed.values.get('json'));
    const filter = parsed.values.get('jq');
    // Before any credential, profile or connection read.
    if (!parsed.help && parsed.node.output.format === 'ndjson' && filter !== undefined) throw usageError(
      '--jq does not apply to streamed output.', `Drop --jq and pipe the JSON lines to jq -c instead, for example: ${commandName} ${parsed.path.join(' ')} | jq -c .data.event`);
    const effect = parsed.node.operation?.effect;
    // A foreground gateway refuses output filters before starting any process.
    const foreground = parsed.node.operation?.id === 'gateway.run' && !parsed.values.get('dry-run');
    const nonRead = !parsed.help && !foreground && effect !== 'read' &&
      !(effect === 'http-method' && ['GET', 'HEAD', 'OPTIONS'].includes(parsed.arguments[0]!));
    // Empty input compiles jq without evaluating the filter or touching state.
    // Session-only commands refuse before anything else, so they skip it.
    if (nonRead && typeof filter === 'string' && parsed.node.operation?.availability !== 'session-only') await jqOutput('', filter);
    const result = version ? { version: cliVersion } : parsed.help ? machineHelp(parsed.node, parsed.path)
      : await operations.get(parsed.node.operation!.id)!(parsed, environment, streams);
    if (Symbol.asyncIterator in result) {
      const write = streams.stdoutLine ?? ((text: string) => { streams.stdout(text); return Promise.resolve(); });
      const { stopped } = result;
      // A signal must stop the command even while a line waits for a consumer that is not reading.
      const stop = new Promise<'stopped'>((resolve) => {
        if (stopped.aborted) resolve('stopped'); else stopped.addEventListener('abort', () => { resolve('stopped'); }, { once: true });
      });
      // Leaving the loop closes the connection.
      for await (const record of result) {
        const line = `${JSON.stringify({ schemaVersion: commandSchema.successVersion, command: parsed.path.join(' '),
          data: selectData(record, fields, parsed.values.get('json')) })}\n`;
        const written = write(line).then(() => 'written' as const);
        let outcome: 'written' | 'stopped';
        try { outcome = await Promise.race([written, stop]); }
        catch (error: unknown) {
          if (consumerClosed(error)) return 0;
          throw new CliError(1, 'OUTPUT_WRITE_FAILED', 'Writing the event stream to standard output failed.',
            'Earlier lines may be incomplete. Check the output destination, then resume with --cursor=<cursor> set to the cursor of the last line that was durably written. The connection was closed and no automatic retry was made.');
        }
        if (outcome === 'stopped') {
          // The pending line is left unflushed.
          written.catch(() => {});
          abandoned = true;
          return 0;
        }
        if (stopped.aborted) return 0;
      }
      return 0;
    }
    if (!version && !parsed.help && parsed.node.operation?.id === 'gateway.run' && !parsed.values.get('dry-run')) return 0;
    const data = result;
    const envelope = {
      schemaVersion: parsed.help && !version ? commandSchema.helpVersion : commandSchema.successVersion,
      command: parsed.path.join(' '), data: selectData(data, fields, parsed.values.get('json')),
    };
    let output: string;
    if (typeof filter === 'string') {
      try { output = await jqOutput(JSON.stringify(envelope), filter); }
      catch (error: unknown) {
        if (!nonRead) throw error;
        // Dispatch completed. Never obscure its safe outcome with partial jq output.
        streams.stdout(`${JSON.stringify(envelope, null, 2)}\n`);
        throw parsed.values.get('dry-run') === true
          ? new CliError(1, 'PREVIEW_JQ_FAILED', 'The dry-run completed without applying changes, but jq output failed.',
            'The unfiltered safe JSON preview is on stdout. Correct the filter before trying again.')
          : new CliError(1, 'CHANGE_APPLIED_JQ_FAILED', 'The command completed and its changes were applied, but jq output failed.',
            'The unfiltered safe JSON outcome is on stdout. Inspect it before repeating any write; correct the filter separately.');
      }
    }
    else if (version && !json) output = `${commandName} ${cliVersion}\n`;
    else if (parsed.help && !json) output = humanHelp(parsed.node, parsed.path);
    else if (parsed.node.operation?.id === 'completion' && !json) output = String(data.script);
    else if (parsed.node.operation?.id === 'guide' && !json) output = `${String(data.content).trimEnd()}\n\nLive documentation: ${String(data.url)}\n`;
    else if (parsed.node.operation?.id === 'open' && !json) output = `${String(data.url)}\n`;
    else output = `${JSON.stringify(envelope, null, 2)}\n`;
    streams.stdout(output);
    // Doctor and auth status report the notice in their output, every time.
    if (!parsed.help && !['doctor', 'auth.status'].includes(parsed.node.operation?.id ?? '')) printUpdateNotice(environment, streams.stderr);
    if (!parsed.help && parsed.node.operation?.id === 'doctor' &&
      ((data.connection as { ok?: unknown }).ok !== true || (data.login as { ok?: unknown }).ok !== true)) return 1;
    return 0;
  } catch (error: unknown) {
    const safe = errorOutput(error);
    streams.stderr(safe.text);
    return safe.exitCode;
  }
}
