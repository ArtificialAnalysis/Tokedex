// Human views consume only the result after CLI field projection and masking.
import type { EnvSource } from '@tokedex/engine';
import { formatAdminPanel, type AdminTerminalPanel, type TerminalStyle } from '../cli-terminal.js';
import { gatewayAdminLauncher, quoteLauncherArgument } from './launcher.js';

type Data = Readonly<Record<string, unknown>>;
type Row = readonly [string, string];
interface View {
  readonly title: string;
  readonly check?: string;
  readonly next?: string;
  readonly details: (data: Data) => readonly Row[];
}

function object(value: unknown): Data {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
}
const list = (value: unknown): Data[] => Array.isArray(value) ? value.map(object) : [];
const names = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
/** One value as text: a string, a number, or what to say without one. */
const text = (value: unknown, missing = 'unknown'): string => typeof value === 'string' ? value : typeof value === 'number' ? String(value) : missing;
function rows(data: Data, fields: readonly Row[]): Row[] {
  return fields.flatMap(([label, key]) => {
    const value = data[key];
    if (typeof value === 'boolean') return [[label, value ? 'yes' : 'no']];
    return typeof value === 'string' ? [[label, value]] : [];
  });
}
function summary(items: readonly Data[], label: string, row: (item: Data) => string): Row[] {
  return [
    ['Count', String(items.length)],
    ...items.slice(0, 12).map((item): Row => [label, row(item)]),
    ...(items.length <= 12 ? [] : [['Full list', 'Add --json to display all entries']] as const),
  ];
}

const checkCatalogue = 'catalogue status';
const checkGroups = 'model-groups list';
const checkStrategies = 'model-group-strategies list';
const checkAddresses = 'addresses list';
const activate = 'If the check shows the intended change, start a stopped gateway or verify that shared-store replicas have refreshed.';
const views: Readonly<Record<string, View>> = {
  'catalogue.acknowledge': {
    title: 'Catalogue report acknowledged', check: checkCatalogue,
    next: 'Check the acknowledgement time for the report. Acknowledgement records that you reviewed it.',
    details: (data) => summary(list(object(data['outcome'])['reports']), 'Report', (row) =>
      `${text(row['id'])} · ${row['acknowledgedAt'] === null ? 'pending' : 'acknowledged ' + String(row['acknowledgedAt'])}`),
  },
  'keys.list': {
    title: 'Provider credential bindings',
    details: (data) => summary(list(data['bindings']), 'Binding', (row) => String(row['name'])),
  },
  'keys.set': {
    title: 'Provider credential saved', check: 'keys list', next: activate,
    details: (data) => rows(object(data['binding']), [['Binding', 'name'], ['Saved', 'set']]),
  },
  'admin.capabilities': {
    title: 'Local administration capabilities',
    details: (data) => {
      const caps = object(data['capabilities']);
      return [
        ...rows(caps, [['Addresses', 'addresses'], ['Model groups', 'modelGroups'], ['Custom models', 'customModels']]),
        ['Client dialects', names(caps['clientDialects']).join(', ') || 'none'],
        ['Reviewed strategies', String(list(caps['modelGroupStrategies']).length)],
      ];
    },
  },
  'addresses.list': {
    title: 'Address bindings',
    details: (data) => summary(list(data['addresses']), 'Address', (row) =>
      `${text(row['clientDialect'])} ${text(row['address'])} → ${text(row['modelGroup'] ?? row['group'], 'unbound')} (${text(row['origin'])})`),
  },
  'addresses.set': {
    title: 'Address binding saved', check: checkAddresses, next: activate,
    details: (data) => rows(object(data['address']), [['Dialect', 'clientDialect'], ['Address', 'address'], ['Outcome', 'outcome']]),
  },
  'addresses.remove': {
    title: 'Address edit removed', check: checkAddresses, next: activate,
    details: (data) => rows(object(data['address']), [['Dialect', 'clientDialect'], ['Address', 'address'], ['Outcome', 'outcome']]),
  },
  'model-groups.list': {
    title: 'Model groups',
    details: (data) => summary(list(data['modelGroups']), 'Group', (row) => {
      const addresses = list(row['addresses']).map((address) => `${text(address['clientDialect'])} ${text(address['address'])}`);
      const state = `${text(row['origin'])}, ${row['enabled'] === true ? 'enabled' : 'disabled'}, ${row['listed'] === true ? 'listed' : 'unlisted'}`;
      return `${text(row['id'])} (${state})${addresses.length === 0 ? '' : ' · ' + addresses.join(', ')}`;
    }),
  },
  'model-groups.put': {
    title: 'Operator model group saved', check: checkGroups, next: activate,
    details: (data) => rows(object(data['modelGroup']), [['Group', 'id'], ['Outcome', 'outcome']]),
  },
  'model-groups.edit': {
    title: 'Reviewed model group edited', check: checkGroups, next: activate,
    details: (data) => rows(object(data['modelGroup']), [['Group', 'id'], ['Enabled', 'enabled'], ['Listed', 'listed']]),
  },
  'model-groups.remove': {
    title: 'Operator model group removed', check: checkGroups, next: activate,
    details: (data) => rows(data, [['Group', 'removed']]),
  },
  'model-group-strategies.list': {
    title: 'Operator model group strategies',
    details: (data) => summary(list(object(data['strategies'])['definitions']), 'Strategy', (row) => {
      const groups = list(row['modelGroups']).map((group) => String(group['id']));
      return `${text(row['id'])} · groups: ${groups.join(', ') || 'none'}`;
    }),
  },
  'model-group-strategies.explain': {
    title: 'Model group strategy explanation',
    next: 'Add --json to inspect the full ranking and its reasons.',
    details: (data) => summary(list(data['explanations']), 'Group', (row) => {
      if (row['available'] !== true) return `${text(row['id'])} · ${text(row['problem'], 'ranking unavailable')}`;
      const members = list(object(row['explanation'])['members']);
      const ranked = members.filter((member) => member['outcome'] === 'ranked');
      const leading = ranked.slice().sort((a, b) => Number(a['position']) - Number(b['position'])).slice(0, 3).map((member) => member['model']);
      return `${text(row['id'])} · ${ranked.length} ranked, ${members.length - ranked.length} excluded${leading.length === 0 ? '' : ' · first: ' + leading.join(', ')}`;
    }),
  },
  'model-group-strategies.put': {
    title: 'Operator strategy saved', check: checkStrategies, next: activate,
    details: (data) => rows(object(data['strategy']), [['Strategy', 'id'], ['Outcome', 'outcome']]),
  },
  'model-group-strategies.remove': {
    title: 'Operator strategy removed', check: checkStrategies, next: activate,
    details: (data) => rows(data, [['Strategy', 'removed']]),
  },
  'source-edits.order': {
    title: 'Routing Group provider order saved', check: checkAddresses,
    next: 'Confirm the Group binding. The saved effective provider order is shown below. Then start a stopped gateway or verify that shared-store replicas have refreshed.',
    details: (data) => {
      const edit = object(data['sourceEdit']);
      const order = names(edit['order']);
      const override = names(edit['providerOrder']);
      return [...rows(edit, [['Group', 'id']]), ['Saved override', override.length === 0 ? 'default order' : override.join(', ')],
        ['Effective order', order.join(', ') || 'none']];
    },
  },
  'source-edits.remove': {
    title: 'Stale routing Group edit removed', check: checkCatalogue, next: activate,
    details: (data) => rows(data, [['Edit', 'removed']]),
  },
  'model-group-edits.remove': {
    title: 'Stale reviewed model group edit removed', check: checkCatalogue, next: activate,
    details: (data) => rows(data, [['Edit', 'removed']]),
  },
};

export function hasAdminView(id: string): boolean {
  return Object.hasOwn(views, id);
}

const failureTitles: Readonly<Record<string, string>> = {
  USAGE: 'Check the command arguments',
  LOCAL_REQUEST_INVALID: 'The gateway rejected the request',
  LOCAL_CONFIGURATION: 'Gateway configuration blocked the command',
  LOCAL_UNAVAILABLE: 'The gateway state is unavailable',
  LOCAL_NOT_FOUND: 'The requested resource was not found',
  LOCAL_CONFLICT: 'The command conflicts with current state',
  LOCAL_OUTPUT_MASKED: 'The command output was withheld',
  LOCAL_OUTPUT_WITHHELD: 'The command output was withheld',
};

function diagnostic(env: EnvSource, command: string, store: string | undefined, help = false): NonNullable<AdminTerminalPanel['diagnostic']> {
  const launcher = gatewayAdminLauncher(env);
  const notes = help ? [] : [
    ...(launcher.access === undefined ? [] : [launcher.access]),
    ...(store === '<absolute-store-path>' ? ['Use the same absolute --store path as the previous command.'] : []),
    ...(env['TOKEDEX_DATABASE_URL']?.trim() ? ['Opening the shared database audit journal can write audit metadata.'] : []),
  ];
  return {
    label: launcher.label,
    command: `${launcher.command} ${command}${help ? ' --help' : ` --json${store === undefined ? '' : ' --store ' + quoteLauncherArgument(store)}`}`,
    ...(help ? { purpose: 'usage' as const } : {}),
    ...(notes.length === 0 ? {} : { access: notes.join(' ') }),
  };
}

export function formatAdminOperation(style: TerminalStyle, env: EnvSource, id: string, data: Data, store?: string): string | undefined {
  if (!hasAdminView(id)) return undefined;
  const view = views[id]!;
  return formatAdminPanel(style, {
    title: view.title, tone: view.check === undefined ? 'read' : 'write',
    ...(view.check === undefined ? {} : { diagnostic: diagnostic(env, view.check, store) }),
    ...(view.next === undefined ? {} : { next: view.next }),
    details: view.details(data),
  });
}

export function formatAdminFailure(style: TerminalStyle, env: EnvSource, id: string,
  error: { code: string; hint: string; fix: string }, store?: string): string | undefined {
  // Credential input and custody refusals keep their existing presentation.
  if (!hasAdminView(id) || id === 'keys.set') return undefined;
  const view = views[id]!;
  const help = error.code === 'USAGE' || error.code === 'LOCAL_REQUEST_INVALID';
  return formatAdminPanel(style, {
    title: failureTitles[error.code] ?? 'The command could not complete', tone: 'warning',
    diagnostic: diagnostic(env, help ? id.replace('.', ' ') : view.check ?? checkCatalogue, store, help),
    next: error.fix,
    details: [['Code', error.code], ['Reason', error.hint]],
  });
}
