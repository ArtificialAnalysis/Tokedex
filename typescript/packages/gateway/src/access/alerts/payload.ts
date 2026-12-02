// What a spend alert says, worked out once (`describeAlert`) and written two
// ways: as an email's subject and plain text, and as a Slack message.
//
// What it says is built fact by fact from a list, never by spreading a
// record, so only what is listed here leaves the gateway: the budget's
// window, the threshold, the spend against the limit, the period, when it was
// seen, and what the alert is about, by name. A budget's note, a key holder's
// name or address, a token, prompt text and how the spend was made up never
// do. Names are display text whoever named the key or workspace chose, so
// each is stripped of control, format and line-separator characters and
// capped. Links are absolute only when the gateway knows its public URL
// (`TOKEDEX_PUBLIC_URL`).
//
// The subject (an email's, and a Slack message's header and notification)
// names only what an administrator named: a workspace, or the whole gateway.
// A key's name, which any developer chooses, appears among the facts alone,
// quoted, shorter, and with anything that reads as a link broken, so a key
// named like an instruction cannot speak from a subject line the
// organisation's own address sends, or from a Slack notification.
//
// A Slack message is Block Kit written in `plain_text` alone, never `mrkdwn`,
// so no name can mention anyone (`<!channel>`), make a link or format
// anything; its notification text, which Slack does parse, has `&`, `<` and
// `>` escaped as Slack asks. Each part is held to Slack's limits. An email's
// footer, and a Slack message's last line, say which connection sent it.
//
// A test send says it is one and carries no spend.

import type { SpendAlert, SpendWindow } from '@tokedex/ports';
import { generateKeyId } from '../../auth/key-id.js';
import { percentOf } from '../../limits/budget-evaluation.js';
import { formatUsdAmount } from '../contract/index.js';

/** The longest name an alert stores. */
export const ALERT_NAME_MAX = 120;
/** The longest name a message shows. */
export const MESSAGE_NAME_MAX = 60;
/** Slack's limit on a header block's text. */
export const SLACK_HEADER_MAX = 150;
/** Slack's limit on a button's link. */
const SLACK_URL_MAX = 3_000;

const DAY_MS = 86_400_000;

// Never displayed: a format character (a bidi override, a zero-width one) is
// dropped; a control character or a line or paragraph separator reads as a
// space, so words it separated stay apart.
const FORMAT = /\p{Cf}/gu;
const BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;

function visibleText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(FORMAT, '').replace(BREAKING, ' ').replace(/\s+/gu, ' ').trim();
  return text === '' ? null : text;
}

function capped(text: string, max: number): string {
  const characters = [...text];
  return characters.length <= max ? text : `${characters.slice(0, max - 1).join('')}…`;
}

/** A name as it may be shown: visible text, single-spaced, at most `max` characters; null when nothing is left. */
export function displayName(raw: unknown, max: number): string | null {
  const text = visibleText(raw);
  return text === null ? null : capped(text, max);
}

/**
 * A name among an alert's facts: displayable, short, its double quotes
 * turned single so it stays inside the quotes around it, and every dot that
 * would make a host name broken (`evil[.]example`), with any `scheme://`, so
 * neither a mail client nor Slack makes a link of it.
 */
export function messageName(raw: unknown): string | null {
  const name = visibleText(raw);
  if (name === null) return null;
  return capped(name.replace(/"/gu, '\'').replace(/:\/\//gu, '[:]//').replace(/(?<=[\p{L}\p{N}_-])\.(?=\p{L})/gu, '[.]'), MESSAGE_NAME_MAX);
}

/** A name in a subject or a channel's line: displayable, short, its double quotes turned single. */
function quotable(raw: unknown): string | null {
  return displayName(raw, MESSAGE_NAME_MAX)?.replace(/"/gu, '\'') ?? null;
}

/** The id a test email goes out under: its Message-ID's local part. */
export function newTestSendId(now: number): string {
  return `test_${generateKeyId(now)}`;
}

// ── What an alert says ───────────────────────────────────────────────────────

const WINDOW_WORDS: Readonly<Record<SpendWindow, string>> = { day: 'daily', week: 'weekly', month: 'monthly', total: 'lifetime' };

function dollars(nanoUsd: number): string {
  const [whole = '0', fraction = ''] = formatUsdAmount(Math.max(0, Math.trunc(nanoUsd))).split('.');
  const cents = fraction.replace(/0+$/u, '').padEnd(2, '0');
  return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/gu, ',')}.${cents}`;
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function utcMinute(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function periodText(alert: SpendAlert): string {
  if (alert.window === 'total' || alert.windowEnd === null) return 'since the budget was set';
  const last = utcDay(alert.windowEnd - DAY_MS);
  return alert.window === 'day' ? `${utcDay(alert.windowStart)} (UTC)` : `${utcDay(alert.windowStart)} to ${last} (UTC)`;
}

function budgetWords(alert: SpendAlert): string {
  const window = WINDOW_WORDS[alert.window];
  if (alert.subject.appliesVia !== 'default') return `${window} budget`;
  return `${window} per-key budget`;
}

/** One line of what an alert says: `Spent`, `$0.60 of $1.00 (60%)`. */
export interface AlertFact {
  readonly label: string;
  readonly value: string;
}

export interface AlertSummary {
  /** Names a workspace, a model or the whole gateway, never a key or a person. */
  readonly subject: string;
  /** The sentence a message opens with. */
  readonly opening: string;
  /** Spent, crossed, period and detected, then the key's name for a key's alert. */
  readonly facts: readonly AlertFact[];
}

export function describeAlert(alert: SpendAlert): AlertSummary {
  const workspace = messageName(alert.subject.names.workspace);
  const subjectWorkspace = quotable(alert.subject.names.workspace);
  let who: string;
  let subjectWho: string;
  switch (alert.scope.kind) {
    case 'key':
      who = workspace === null ? 'A key' : `A key in the workspace "${workspace}"`;
      subjectWho = subjectWorkspace === null ? 'a key' : `a key in "${subjectWorkspace}"`;
      break;
    case 'workspace':
      who = workspace === null ? 'A workspace' : `The workspace "${workspace}"`;
      subjectWho = subjectWorkspace === null ? 'a workspace' : `workspace "${subjectWorkspace}"`;
      break;
    case 'user':
    case 'member': {
      // A person's spend: across the organisation, or in the budget's workspace.
      // The subject names only what an administrator named (the workspace); the
      // person's own name, which they chose, stays among the facts, links broken.
      const person = messageName(alert.subject.names.person ?? null);
      const where = alert.scope.kind === 'member' && workspace !== null ? ` in the workspace "${workspace}"` : '';
      const subjectWhere = alert.scope.kind === 'member' && subjectWorkspace !== null ? ` in "${subjectWorkspace}"` : '';
      who = `${person === null ? 'A person' : `"${person}"`}${where}`;
      subjectWho = `a person${subjectWhere}`;
      break;
    }
    case 'model': {
      // Every call to one model: in the budget's workspace, or across the
      // organisation. The operator named the model, so the subject may too.
      const modelId = alert.subject.target['id'];
      const named = messageName(modelId);
      const subjectNamed = quotable(modelId);
      const where = workspace !== null && alert.subject.workspaceId !== null ? ` in the workspace "${workspace}"` : '';
      const subjectWhere = subjectWorkspace !== null && alert.subject.workspaceId !== null ? ` in "${subjectWorkspace}"` : '';
      who = `${named === null ? 'A model' : `The model "${named}"`}${where}`;
      subjectWho = `${subjectNamed === null ? 'a model' : `model "${subjectNamed}"`}${subjectWhere}`;
      break;
    }
    default:
      who = 'The whole gateway';
      subjectWho = 'the whole gateway';
  }
  const reached = alert.exhausted ? 'used all of' : `reached ${alert.threshold}% of`;
  const budget = budgetWords(alert);
  const facts: AlertFact[] = [
    { label: 'Spent', value: `${dollars(alert.spentNanoUsd)} of ${dollars(alert.limitNanoUsd)} (${percentOf(alert.spentNanoUsd, alert.limitNanoUsd)}%)` },
    { label: 'Crossed', value: alert.crossed.map((threshold) => `${threshold}%`).join(', ') },
    { label: 'Period', value: periodText(alert) },
    { label: 'Detected', value: utcMinute(alert.observedAt) },
  ];
  if (alert.scope.kind === 'key') {
    const key = messageName(alert.subject.names.key);
    facts.push({ label: 'Key', value: key === null ? alert.scope.id : `"${key}" (${alert.scope.id})` });
  }
  if (alert.scope.kind === 'user' || alert.scope.kind === 'member') {
    const person = messageName(alert.subject.names.person ?? null);
    if (person !== null) facts.push({ label: 'Person', value: `"${person}"` });
  }
  if (alert.scope.kind === 'model') {
    const model = messageName(alert.subject.target['id']);
    if (model !== null) facts.push({ label: 'Model', value: `"${model}"` });
  }
  const whose = alert.scope.kind === 'user' || alert.scope.kind === 'member' ? 'their' : 'its';
  return { subject: `Budget alert: ${subjectWho} ${reached} ${whose} ${budget}`, opening: `${who} has ${reached} ${whose} ${budget}.`, facts };
}

/** What a test says of itself, wherever it is sent. */
function describeTest(channelName: string, gatewayOrigin: string | null, recipient: string): { readonly subject: string; readonly lines: readonly string[] } {
  const gateway = gatewayOrigin === null ? 'a Tokedex gateway' : `the Tokedex gateway at ${gatewayOrigin}`;
  return {
    subject: `Test alert from the connection "${quotable(channelName) ?? 'an alert connection'}"`,
    lines: [
      `This is a test from the spend alerts of ${gateway}. No budget has crossed a threshold, and this message carries no spend.`,
      `When a budget crosses one of its alert thresholds, ${recipient} is sent a message like this one: what crossed it, how much of the limit was spent, and in which period.`,
    ],
  };
}

// ── Email ────────────────────────────────────────────────────────────────────

export interface EmailContent {
  readonly subject: string;
  readonly text: string;
}

function footer(channelName: string, gatewayOrigin: string | null): string {
  return [
    '-- ',
    `You receive this as a recipient of the alert connection "${quotable(channelName) ?? 'an alert connection'}"${gatewayOrigin === null ? '' : ` on ${gatewayOrigin}`}.`,
    'To stop receiving these alerts, ask an administrator of the gateway to remove you from the connection.',
  ].join('\n');
}

export interface AlertEmailInput {
  readonly alert: SpendAlert;
  /** The channel the recipient is on, named in the footer. */
  readonly channelName: string;
  /** This recipient's absolute link to the spend, or null when there is none to give. */
  readonly link: string | null;
  /** `TOKEDEX_PUBLIC_URL`'s origin, named in the footer; null when unset. */
  readonly gatewayOrigin: string | null;
}

export function alertEmailContent(input: AlertEmailInput): EmailContent {
  const summary = describeAlert(input.alert);
  const lines = [summary.opening, '', ...summary.facts.map((fact) => `${`${fact.label}:`.padEnd(12)}${fact.value}`)];
  if (input.link !== null) lines.push('', `View the spend: ${input.link}`);
  lines.push('', footer(input.channelName, input.gatewayOrigin));
  return { subject: summary.subject, text: `${lines.join('\n')}\n` };
}

export interface TestMessageInput {
  readonly channelName: string;
  readonly gatewayOrigin: string | null;
}

export function testEmailContent(input: TestMessageInput): EmailContent {
  const test = describeTest(input.channelName, input.gatewayOrigin, 'this address');
  return { subject: test.subject, text: `${[test.lines.join('\n\n'), '', footer(input.channelName, input.gatewayOrigin)].join('\n')}\n` };
}

// ── Slack ────────────────────────────────────────────────────────────────────

/** Slack's text object, only ever plain: no mention, link or formatting is parsed in it. */
export interface SlackPlainText {
  readonly type: 'plain_text';
  readonly text: string;
  /** Off, so a name's `:shortcode:` reads as written. */
  readonly emoji: false;
}

export type SlackBlock =
  | { readonly type: 'header'; readonly text: SlackPlainText }
  | { readonly type: 'section'; readonly text: SlackPlainText }
  | { readonly type: 'section'; readonly fields: readonly SlackPlainText[] }
  | { readonly type: 'actions'; readonly elements: readonly [{ readonly type: 'button'; readonly action_id: string; readonly text: SlackPlainText; readonly url: string }] }
  | { readonly type: 'context'; readonly elements: readonly SlackPlainText[] };

/** The JSON an incoming webhook is posted: `text` is the notification, `blocks` what the channel shows. */
export interface SlackMessage {
  readonly text: string;
  readonly blocks: readonly SlackBlock[];
}

function plain(text: string): SlackPlainText {
  return { type: 'plain_text', text, emoji: false };
}

/** Slack's escaping for text it parses: without it, `<!channel>` in a name would notify a whole channel. */
export function slackEscape(text: string): string {
  return text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

function slackChannelLine(channelName: string, gatewayOrigin: string | null): SlackBlock {
  const gateway = gatewayOrigin === null ? 'a Tokedex gateway' : `the Tokedex gateway at ${gatewayOrigin}`;
  return { type: 'context', elements: [plain(`Sent through the alert connection "${quotable(channelName) ?? 'an alert connection'}" of ${gateway}.`)] };
}

function slackMessage(subject: string, blocks: readonly SlackBlock[]): SlackMessage {
  return { text: slackEscape(subject), blocks: [{ type: 'header', text: plain(capped(subject, SLACK_HEADER_MAX)) }, ...blocks] };
}

export interface AlertSlackInput {
  readonly alert: SpendAlert;
  /** The channel it is sent through, named on its last line. */
  readonly channelName: string;
  /** The absolute link to the spend, or null when there is none to give. */
  readonly link: string | null;
  /** `TOKEDEX_PUBLIC_URL`'s origin, named on its last line; null when unset. */
  readonly gatewayOrigin: string | null;
}

export function alertSlackMessage(input: AlertSlackInput): SlackMessage {
  const summary = describeAlert(input.alert);
  const blocks: SlackBlock[] = [
    { type: 'section', text: plain(summary.opening) },
    { type: 'section', fields: summary.facts.map((fact) => plain(`${fact.label}\n${fact.value}`)) },
  ];
  if (input.link !== null && input.link.length <= SLACK_URL_MAX) {
    blocks.push({ type: 'actions', elements: [{ type: 'button', action_id: 'view_spend', text: plain('View spend'), url: input.link }] });
  }
  blocks.push(slackChannelLine(input.channelName, input.gatewayOrigin));
  return slackMessage(summary.subject, blocks);
}

export function testSlackMessage(input: TestMessageInput): SlackMessage {
  const test = describeTest(input.channelName, input.gatewayOrigin, 'this Slack channel');
  return slackMessage(test.subject, [...test.lines.map((line): SlackBlock => ({ type: 'section', text: plain(line) })), slackChannelLine(input.channelName, input.gatewayOrigin)]);
}
