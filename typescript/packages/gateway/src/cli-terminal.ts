// Terminal layout for store-mode startup, catalogue recovery and request logs.
//
// Used only when a person is watching: stdout is a terminal and the run is not
// CI. Redirected output keeps the plain banner and one JSON object per request
// (`cli-output.ts`, `logging/logger.ts`), which is what collectors and the
// documented examples read. Catalogue commands keep their JSON envelopes
// outside an interactive terminal. Everything here is a pure function of its
// arguments, so the layout can be tested without a terminal.

import { catalogueChangeCounts, catalogueChangeLine, foldCatalogueChanges, parseCatalogueModelChanges } from '@tokedex/gateway-dashboard/client';
import type { KekCustodyResolution } from './control-plane/kek-custody.js';
import { KEK_CUSTODY_ENV } from './control-plane/kek-custody.js';
import type { RequestLogEntry } from './logging/logger.js';

export interface TerminalStyle {
  /** Emit SGR colour; off under `NO_COLOR`, where the layout alone is kept. */
  readonly color: boolean;
  /** Columns to wrap prose to. */
  readonly width: number;
  /** The home directory, shown as `~` in paths. */
  readonly home?: string;
}

interface TerminalStreams {
  readonly stdout: { readonly isTTY?: boolean | undefined; readonly columns?: number | undefined };
  readonly env: Readonly<Record<string, string | undefined>>;
}

const MAX_WIDTH = 100;
const MIN_WIDTH = 40;

/** The style for this process, or undefined when output is not going to a person's terminal. */
export function resolveTerminalStyle(streams: TerminalStreams, home?: string): TerminalStyle | undefined {
  const { stdout, env } = streams;
  if (stdout.isTTY !== true || env.CI || env.TERM === 'dumb') return undefined;
  return {
    color: !env.NO_COLOR,
    width: Math.max(MIN_WIDTH, Math.min(stdout.columns || 80, MAX_WIDTH)),
    ...(home === undefined || home === '' || home === '/' ? {} : { home }),
  };
}

const SGR = { bold: 1, dim: 2, red: 31, green: 32, yellow: 33, cyan: 36 } as const;
type Paint = keyof typeof SGR;

function paint(style: TerminalStyle, text: string, ...paints: Paint[]): string {
  if (!style.color || paints.length === 0 || text === '') return text;
  return `\x1b[${paints.map((name) => SGR[name]).join(';')}m${text}\x1b[0m`;
}

// Model names, error messages and upstream text are written by callers and
// providers. JSON escaped their control characters; a terminal would obey them.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/gu;
function printable(text: string): string {
  return text.replace(CONTROL, ' ');
}

function tilde(style: TerminalStyle, text: string): string {
  const home = style.home;
  if (home === undefined) return text;
  return text.split(' ').map((word) => (word === home ? '~' : word.startsWith(`${home}/`) ? `~${word.slice(home.length)}` : word)).join(' ');
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line !== '' && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line === '' ? word : `${line} ${word}`;
    }
  }
  if (line !== '') lines.push(line);
  return lines.length === 0 ? [''] : lines;
}

const INDENT = '  ';

/** Label and value rows with the values in one column; long values wrap under themselves. */
function rows(style: TerminalStyle, entries: ReadonlyArray<readonly [label: string, value: string, ...paints: Paint[]]>, indent = INDENT): string[] {
  const labelWidth = Math.max(...entries.map(([label]) => label.length));
  const valueWidth = Math.max(20, style.width - indent.length - labelWidth - 2);
  return entries.flatMap(([label, value, ...paints]) =>
    wrap(tilde(style, value), valueWidth).map((line, index) =>
      `${indent}${paint(style, (index === 0 ? label : '').padEnd(labelWidth), ...(paints.length === 0 ? ['dim' as const] : paints))}  ${line}`));
}

function heading(style: TerminalStyle, title: string, note?: string): string {
  return `${INDENT}${paint(style, title, 'bold')}${note === undefined ? '' : `  ${paint(style, note, 'dim')}`}`;
}

function banner(style: TerminalStyle, marker: string, title: string, color: Paint): string {
  return `${INDENT}${paint(style, marker, color)} ${color === 'cyan' ? paint(style, title, 'bold') : paint(style, title, 'bold', color)}`;
}

export interface AdminTerminalPanel {
  readonly title: string;
  readonly tone: 'read' | 'write' | 'warning';
  readonly diagnostic?: { readonly command: string; readonly label: string; readonly access?: string; readonly purpose?: 'usage' };
  readonly next?: string;
  readonly details?: ReadonlyArray<readonly [string, string]>;
}

export function formatAdminPanel(style: TerminalStyle, panel: AdminTerminalPanel): string {
  const { title, tone, diagnostic, next, details } = panel;
  const prose = (text: string) => wrap(printable(text), style.width - INDENT.length).map((line) => INDENT + line);
  const mark = tone === 'read' ? banner(style, '◆', title, 'cyan') :
    tone === 'write' ? banner(style, '●', title, 'green') : banner(style, '▲', title, 'yellow');
  return [
    '', mark,
    ...(tone === 'read' ? [] : prose(tone === 'warning' ? 'Gateway serving state unknown.' :
      'Write command completed. Gateway serving state unknown.')),
    ...(diagnostic === undefined ? [] : [
      '', heading(style, diagnostic.purpose === 'usage' ? '1. Check usage' : '1. Check state (read-only)'), ...prose(diagnostic.label),
      ...(diagnostic.access === undefined ? [] : prose(diagnostic.access)),
      `    ${printable(diagnostic.command)}`,
    ]),
    ...(next === undefined ? [] : ['', heading(style, diagnostic === undefined ? 'Next step' : '2. Next step'), ...prose(next)]),
    ...(details === undefined || details.length === 0 ? [] : [
      '', heading(style, 'Details'), ...rows(style, details.map(([label, value]) => [printable(label), printable(value)])),
    ]),
  ].join('\n');
}

/** The help content still comes from the command table and startup help. */
export function formatTerminalHelp(style: TerminalStyle, title: string, blocks: readonly string[]): string {
  return ['', banner(style, '◆', title, 'cyan'), ...blocks.flatMap((block) => [
    '', ...block.split('\n').flatMap((line) => {
      const text = printable(line.trim());
      if (!line.startsWith(' ') && text.endsWith(':')) return [heading(style, text.slice(0, -1))];
      if (line.startsWith('  ') && /^(?:node|docker compose|tokedex-gateway) /u.test(text)) return [`    ${text}`];
      const indent = line.startsWith('  ') ? '    ' : INDENT;
      return wrap(text, style.width - indent.length).map((value) => indent + value);
    }),
  ])].join('\n');
}

/** Keeps the authored guidance used by logs and JSON, with commands intact on their own lines. */
export function formatCatalogueRecovery(style: TerminalStyle, message: string): string {
  const lines = message.split('\n').flatMap((line) => {
    if (line === '') return [''];
    const text = printable(line.trim());
    if (line === 'Details') return [heading(style, text)];
    const indent = INDENT + (line.startsWith(' ') ? INDENT : '');
    if (/^ {2,3}(?:node|docker compose|tokedex-gateway|kubectl|ssh) /u.test(line)) return [indent + text];
    const step = /^\d+[a-z]?\. /u.test(line);
    return wrap(tilde(style, text), style.width - indent.length).map((part) => indent + paint(style, part, ...(step ? ['bold' as const] : [])));
  });
  return ['', banner(style, '▲', 'Catalogue recovery', 'yellow'), '', ...lines].join('\n');
}

function object(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function fieldRows(data: Readonly<Record<string, unknown>>, fields: ReadonlyArray<readonly [string, string]>): [string, string][] {
  return fields.flatMap(([label, key]) => {
    const value = data[key];
    if (Array.isArray(value)) return [[label, String(value.length)]];
    return typeof value === 'string' ? [[label, printable(value)]] : [];
  });
}

/** Human-readable catalogue results, built solely from the masked CLI projection. */
export function formatCatalogueResult(style: TerminalStyle, command: string, data: Readonly<Record<string, unknown>>, previewSummary?: string,
  launcher?: { readonly restart: string; readonly restartNote?: string }): string | undefined {
  const status = object(data['status']);
  if (command === 'catalogue.status' && status['recoveryRequired'] === true && typeof status['message'] === 'string') {
    return formatCatalogueRecovery(style, status['message']);
  }

  const prose = (message: string) => wrap(printable(message), style.width - INDENT.length).map((line) => INDENT + line);
  const section = (label: string, entries: ReadonlyArray<readonly [string, string]>) =>
    entries.length === 0 ? [] : ['', heading(style, label), ...rows(style, entries)];
  const disabled = (value: unknown): string[] => !Array.isArray(value) ? [] : [
    '', heading(style, 'Disabled entries', String(value.length)),
    ...value.flatMap((entry: unknown) => {
      const message = object(entry)['message'];
      return typeof message === 'string' ? wrap(printable(message), style.width - 4).map((line, index) => `  ${index === 0 ? '·' : ' '} ${line}`) : [];
    }),
  ];
  const shadowed = (value: unknown): string[] => !Array.isArray(value) || value.length === 0 ? [] : [
    '', heading(style, 'Custom models the catalogue serves instead', String(value.length)),
    ...value.filter((id): id is string => typeof id === 'string').map((id) => `  · ${printable(id)}`),
    ...prose('Requests for these IDs reach the catalogue model. Delete each custom model, or declare it under another ID.'),
  ];
  // Each model's change in words, when the review described it; parsed as a report field so a malformed one shows nothing.
  const describe = (value: unknown): string[] => {
    const changes = parseCatalogueModelChanges(value);
    if (changes === undefined) return [];
    const { listed, requestHandlingOnly } = foldCatalogueChanges(changes);
    const item = (text: string) => wrap(printable(text), style.width - 4).map((line, index) => `  ${index === 0 ? '·' : ' '} ${line}`);
    return ['', heading(style, 'What changes for each model', String(listed.length)), ...listed.flatMap((change) => item(catalogueChangeLine(change))),
      ...(requestHandlingOnly.length === 0 ? [] : ['', heading(style, 'Changed only in request handling, not in hosts, prices, limits or capabilities', String(requestHandlingOnly.length)),
        ...item(requestHandlingOnly.join(', '))])];
  };
  switch (command) {
    case 'catalogue.status':
      return [
        '', banner(style, '◆', 'Catalogue status', 'cyan'), heading(style, 'Read-only'),
        ...section('State', fieldRows(status, [['Store', 'store'], ['Catalogue', 'catalogue'], ['Catalogue SHA-256', 'catalogueHash'], ['Reports', 'reports']])),
        ...section('Last recovery', fieldRows(object(status['recovery']), [['Reason', 'reason'], ['Backup', 'backup']])),
        ...disabled(status['disabled']),
        ...shadowed(status['customModelsShadowed']),
      ].join('\n');
    case 'catalogue.preview': {
      const review = object(data['review']);
      const plan = object(review['detachedPlan']);
      const digest = review['reviewDigest'];
      // The model counts the check, the banner and the adoption log give; without a description, the review's address counts, named as such.
      const described = parseCatalogueModelChanges(review['modelChanges']);
      const counts = described === undefined ? undefined : catalogueChangeCounts(described);
      return [
        '', banner(style, '◆', 'Catalogue preview', 'cyan'), heading(style, 'Read-only'),
        ...(previewSummary === undefined ? [] : ['', formatWarning(style, previewSummary)]),
        ...(counts === undefined ? section('Address changes (model on a protocol)', fieldRows(review, [['Added', 'added'], ['Removed', 'removed'], ['Changed', 'changed']]))
          : section('Model changes', [['Added', String(counts.added)], ['Changed', String(counts.changed)], ['Removed', String(counts.removed)]])),
        ...describe(review['modelChanges']),
        ...section('Router plan', typeof plan['candidateDigest'] !== 'string' ? [] :
          [['Detached plan', plan['previousDigest'] === plan['candidateDigest'] ? 'unchanged' : 'changed']]),
        ...disabled(review['disabled']),
        ...(typeof digest !== 'string' ? [] : ['', heading(style, 'Review digest'), `    ${printable(digest)}`]),
        ...section('State', fieldRows(review, [['Store', 'store'], ['Catalogue', 'catalogue']])),
        '', ...prose('Run catalogue preview --json to inspect the full review before approving.'),
      ].join('\n');
    }
    case 'catalogue.restore': {
      const outcome = object(data['outcome']);
      return [
        '', banner(style, '●', 'Catalogue restored', 'green'), heading(style, 'Catalogue state written'),
        ...(typeof outcome['message'] === 'string' ? ['', ...prose(outcome['message'])] : []),
        ...section('Backups', fieldRows(outcome, [['Restored', 'restored'], ['Kept', 'kept']])),
      ].join('\n');
    }
    case 'catalogue.apply': {
      const outcome = object(data['outcome']);
      return [
        '', banner(style, '●', 'Catalogue applied', 'green'), heading(style, 'Catalogue state written'),
        ...(typeof outcome['message'] === 'string' ? ['', ...prose(outcome['message'])] : []),
        ...disabled(outcome['disabled']),
        ...shadowed(outcome['customModelsShadowed']),
      ].join('\n');
    }
    case 'catalogue.rebuild': {
      const outcome = object(data['outcome']);
      const recovery = object(outcome['recovery']);
      const plan = object(outcome['detachedPlan']);
      const routers = Array.isArray(plan['routers']) ? plan['routers'].filter((router): router is string => typeof router === 'string') : [];
      return [
        '', banner(style, '●', 'Catalogue rebuilt', 'green'), heading(style, 'Catalogue state written'),
        '', ...prose('Operator settings, keys and users were kept.'),
        ...(launcher === undefined ? [] : [
          '', heading(style, 'Start the gateway'),
          ...(launcher.restartNote === undefined ? [] : prose(launcher.restartNote)),
          `    ${printable(launcher.restart)}`,
        ]),
        ...disabled(outcome['disabled']),
        ...section('Routers re-planned', routers.map((router) => ['Router', printable(router)])),
        ...section('Backup and digests', [
          ...fieldRows(recovery, [['Backup', 'backup'], ['File digest for rebuild', 'hash']]),
          ...(recovery['backup'] === null ? [['Backup', 'No stored catalogue existed'] as const] : []),
          ...fieldRows(plan, [['New plan digest', 'digest']]),
        ]),
      ].join('\n');
    }
    default: return undefined;
  }
}

export interface StartupDetails {
  readonly custody: KekCustodyResolution;
  /** `formatSpendAlertsLine`'s line. */
  readonly spendAlerts: string;
  readonly backendMode: string;
  /** `Backends.describe()`'s `label: value` lines. */
  readonly backends: ReadonlyArray<string>;
}

/**
 * The configuration this gateway booted with. The custody block keeps both of
 * its sentences: the tier is never named without what it does not defend
 * against (see `formatKekCustodyLine`).
 */
export function formatStartupDetails(style: TerminalStyle, details: StartupDetails): string {
  const { custody } = details;
  const alerts = details.spendAlerts.replace(/^spend alerts: /u, '').split('; ');
  const backends = details.backends.map((line): readonly [string, string] => {
    const cut = line.indexOf(': ');
    return cut === -1 ? ['', line] : [line.slice(0, cut), line.slice(cut + 2)];
  });
  return [
    '',
    banner(style, '◆', 'tokedex gateway', 'cyan'),
    '',
    heading(style, 'Key custody', `${custody.tier}${custody.source === 'default' ? ' (default)' : ` (from ${KEK_CUSTODY_ENV})`}`),
    ...rows(style, [
      ['key', custody.location],
      ['defends against', custody.defends],
      ['does NOT defend against', custody.doesNotDefend, 'yellow'],
    ]),
    '',
    heading(style, 'Spend alerts'),
    ...alerts.flatMap((part) => wrap(part, style.width - 4).map((line, index) => `${INDENT}${paint(style, index === 0 ? '·' : ' ', 'dim')} ${line}`)),
    '',
    heading(style, 'State', details.backendMode),
    ...rows(style, backends),
  ].join('\n');
}

/** A startup warning, with the `[tokedex]` prefix every plain warning carries replaced by a marker. */
export function formatWarning(style: TerminalStyle, message: string): string {
  // A structured event (`{"event":...}`) is for a machine to read; it stays whole.
  if (message.startsWith('{')) return message;
  const lines = wrap(printable(message.replace(/^\[tokedex\] /u, '')), style.width - 4);
  return lines.map((line, index) => `${INDENT}${index === 0 ? paint(style, '▲', 'yellow') : ' '} ${paint(style, line, 'yellow')}`).join('\n');
}

export interface ReadyDetails {
  /** `http://host:port` as bound. */
  readonly base: string;
  /** Where a browser opens the dashboard. */
  readonly dashboard: string;
  /** Present on a quickstart run, which shows its saved key. */
  readonly masterKey?: { readonly value: string; readonly location: string; readonly copied: boolean };
}

/** The last block before requests: where the gateway answers and how to sign in. */
export function formatReady(style: TerminalStyle, ready: ReadyDetails): string {
  const key = ready.masterKey;
  const lines = [
    '',
    banner(style, '●', 'Gateway is up', 'green'),
    '',
    ...rows(style, [
      ['Dashboard', `${ready.dashboard}/`],
      ['API', `${ready.base}/v1`],
      ['Control', `${ready.base}/control`],
    ]),
    '',
  ];
  if (key === undefined) {
    lines.push(
      ...rows(style, [['Master key', 'configured (not displayed)']]),
      ...wrap('Sign in with your account, or with the master key on a new install or for recovery.', style.width - 2).map((line) => `${INDENT}${paint(style, line, 'dim')}`),
    );
  } else {
    lines.push(
      heading(style, 'Master key', key.copied ? 'copied to your clipboard' : undefined),
      '',
      // Alone on its line and uncoloured, so selecting the line copies the key and nothing else.
      `    ${key.value}`,
      '',
      ...wrap(`Saved as ${tilde(style, key.location)}. Sign in with it, then follow the Quick start on Home.`, style.width - 2).map((line) => `${INDENT}${paint(style, line, 'dim')}`),
    );
  }
  lines.push('', heading(style, 'Requests', 'Ctrl+C to stop'), '');
  return lines.join('\n');
}

function clock(date: Date): string {
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, '0')).join(':');
}

function duration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(2)}s`;
  return `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1_000)).padStart(2, '0')}s`;
}

function count(tokens: number): string {
  return tokens < 1_000 ? String(tokens) : tokens < 1_000_000 ? `${(tokens / 1_000).toFixed(1)}k` : `${(tokens / 1_000_000).toFixed(2)}M`;
}

/**
 * One request as a line a person can scan: when, status, how long, what was
 * asked for and what served it. A failure adds a second line with its
 * classification and message; a stream that failed after its first byte keeps
 * status 200, so the line is marked failed whenever `error` is present.
 */
export function formatRequestLine(style: TerminalStyle, entry: RequestLogEntry, at: Date): string {
  const failed = entry.error !== undefined;
  // A refusal the caller caused is yellow; red is for the gateway, a provider or a stream that broke.
  const statusPaint: Paint = entry.status >= 500 || (failed && entry.status < 400) ? 'red' : entry.status >= 400 ? 'yellow' : 'green';
  const served = entry.deploymentId ?? entry.groupId ?? entry.provider;
  const notes = [
    printable(entry.route.replace(/^compiled:/u, '')),
    ...(entry.stream ? ['stream'] : []),
    ...(entry.usage === undefined ? [] : [`${count(entry.usage.inputTokens)} in, ${count(entry.usage.outputTokens)} out`]),
    ...(entry.trust === undefined ? [] : [entry.trust]),
    ...(entry.fidelityDegradations === undefined ? [] : [`degraded: ${printable(entry.fidelityDegradations.join(', '))}`]),
    ...(entry.auditFailed === true ? ['audit sink failed'] : []),
  ];
  const line = [
    `${INDENT}${paint(style, clock(at), 'dim')}`,
    paint(style, `${failed && entry.status < 400 ? '✗' : ' '}${entry.status}`, statusPaint, 'bold'),
    duration(entry.latencyMs).padStart(7),
    // A request refused before its body was read names no model.
    ...(entry.model === '' && served === undefined ? [] : [`${paint(style, printable(entry.model), 'bold')}${served === undefined ? '' : ` ${paint(style, `→ ${printable(served)}`, 'dim')}`}`]),
    paint(style, notes.join(' · '), 'dim'),
  ].join('  ');
  if (entry.error === undefined) return line;
  const { kind, subkind, code, message, requestId } = entry.error;
  const detail = `${kind}${subkind === undefined ? '' : `/${subkind}`} ${code}: ${message}${requestId === undefined ? '' : ` (request ${requestId})`}`;
  const indent = ' '.repeat(INDENT.length + 10);
  return [line, ...wrap(printable(detail), Math.max(20, style.width - indent.length)).map((text) => `${indent}${paint(style, text, statusPaint)}`)].join('\n');
}
