// What store-mode startup and the request log look like in a terminal.
//
// Used only when a person is watching: stdout is a terminal and the run is not
// CI. Redirected output keeps the plain banner and one JSON object per request
// (`cli-output.ts`, `logging/logger.ts`), which is what collectors and the
// documented examples read. Everything here is a pure function of its
// arguments, so the layout can be tested without a terminal.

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
    `${INDENT}${paint(style, '◆', 'cyan')} ${paint(style, 'tokedex gateway', 'bold')}`,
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
    `${INDENT}${paint(style, '●', 'green')} ${paint(style, 'Gateway is up', 'bold', 'green')}`,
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
