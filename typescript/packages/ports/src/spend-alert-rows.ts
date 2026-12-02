// What every spend-alert backend applies identically, and how alerts map onto
// the tables the embedded SQLite store and the Postgres adapter share: the
// checks a crossing, an outcome or a request passes before anything is
// written, which crossing alerts and which deliveries it carries, what a
// completion does to a row, which rows a prefilter admits, and the page
// cursors. The in-memory reference and both SQL backends call these, so a
// refusal or a transition cannot drift between them; the CHECK constraints
// are the backstop, not the contract.
//
// Validation messages name fields, never values: a display name or a
// recipient hash must not reach a log through an error. Times and money go in
// as integers and come back through `Number` (pg returns int8 as text); JSON
// columns go in as text and come back through the driver's `json` codec, as
// the spend rows do.

import { isAccessJson, isStorableText } from './access-store-support.js';
import type { RowAsRead } from './access-store-rows.js';
import { assertSpendScope, assertSpendWindow, decodeCursorJson, encodeCursorJson, spendWindowEnd, spendWindowStart } from './spend-support.js';
import type { SpendScope, SpendWindow } from './spend.js';
import {
  SPEND_ALERT_CHANNEL_KINDS,
  SPEND_ALERT_DELIVERY_ERRORS,
  SPEND_ALERT_RECIPIENT_KINDS,
  SPEND_ALERT_TARGET_KINDS,
  type ReaderSpendAlert,
  type SpendAlert,
  type SpendAlertChannelKind,
  type SpendAlertClaimRequest,
  type SpendAlertDelivery,
  type SpendAlertDeliveryDraft,
  type SpendAlertDeliveryError,
  type SpendAlertDeliveryOutcome,
  type SpendAlertDeliveryQuery,
  type SpendAlertDeliveryStatus,
  type SpendAlertDraft,
  type SpendAlertGetQuery,
  type SpendAlertGiveUp,
  type SpendAlertListQuery,
  type SpendAlertMark,
  type SpendAlertPrefilter,
  type SpendAlertPrefilterClause,
  type SpendAlertPruneRequest,
  type SpendAlertRecipientKind,
  type SpendAlertSubject,
  type SpendAlertTargetKind,
} from './spend-alerts.js';

/** Most rows one page answers. */
export const SPEND_ALERT_PAGE_LIMIT = 500;
/** Most rows one claim takes. */
export const SPEND_ALERT_CLAIM_LIMIT = 500;
/** Most deliveries one crossing carries: ten channels of fifty people and twenty addresses each fit. */
export const SPEND_ALERT_MAX_DELIVERIES = 1_000;
/** Most alert ids one `markRead` or `getAlerts` takes. */
export const SPEND_ALERT_MARK_READ_LIMIT = 1_000;
/** Most attempts a delivery may be allowed. */
export const SPEND_ALERT_MAX_ATTEMPTS = 20;

export const SPEND_ALERT_ENDPOINT_RECIPIENT = 'endpoint';

const DAY_MS = 86_400_000;
// The ids rows are keyed and filtered by (alerts, deliveries, budgets,
// channels, workspaces, users) use the spend-scope alphabet: ASCII, so JS,
// SQLite's BINARY and Postgres's "C" collation all order them alike, and
// never text a backend alters.
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const USER_RECIPIENT = /^user:([A-Za-z0-9._:-]{1,128})$/;
const ADDRESS_RECIPIENT = /^address:([0-9a-f]{64})$/;
const MAX_TEXT = 256;
// `key:` and a key id, which may be up to 256 characters.
const MAX_READER_ID = 320;
const MAX_TARGET_JSON = 2_048;
const MAX_DURATION_MS = 366 * DAY_MS;
const MAX_WINDOW_STARTS = 64;
const MAX_PRUNE_LIMIT = 10_000;
const MAX_PREFILTER_CLAUSES = 256;
const MAX_PREFILTER_IDS = 10_000;
const APPLIES_VIA: readonly SpendAlertSubject['appliesVia'][] = ['explicit', 'default'];
const TERMINAL_OUTCOMES = ['failed', 'skipped', 'cancelled'] as const;

function fail(message: string): never {
  throw new TypeError(message);
}

function isObject(value: unknown): value is { readonly [field: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkId(value: unknown, field: string): void {
  if (typeof value !== 'string' || !ID.test(value)) fail(`${field} must match ${ID.source}`);
}

function checkNullableId(value: unknown, field: string): void {
  if (value !== null) checkId(value, field);
}

function checkText(value: unknown, field: string, max = MAX_TEXT): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || !isStorableText(value)) {
    fail(`${field} must be a non-empty well-formed string of at most ${max} characters without NUL`);
  }
}

function checkNullableName(value: unknown, field: string): void {
  if (value !== null && (typeof value !== 'string' || value.length > MAX_TEXT || !isStorableText(value))) {
    fail(`${field} must be null or a well-formed string of at most ${MAX_TEXT} characters without NUL`);
  }
}

function checkInteger(value: unknown, field: string, min: number, max: number): void {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) fail(`${field} must be an integer from ${min} to ${max}`);
}

function checkInstant(value: unknown, field: string): void {
  if (!Number.isSafeInteger(value) || (value as number) < 0) fail(`${field} must be a non-negative integer of epoch milliseconds`);
}

function checkDuration(value: unknown, field: string, min: number): void {
  checkInteger(value, field, min, MAX_DURATION_MS);
}

function checkOneOf(value: unknown, allowed: readonly string[], field: string): void {
  if (typeof value !== 'string' || !allowed.includes(value)) fail(`${field} must be one of ${allowed.join(', ')}`);
}

/** Whole percentages from 1 to 100, ascending without repeats. */
function checkThresholds(value: unknown, field: string): readonly number[] {
  if (!Array.isArray(value)) fail(`${field} must be an array`);
  let previous = 0;
  for (const threshold of value as readonly unknown[]) {
    checkInteger(threshold, `${field}[]`, 1, 100);
    if ((threshold as number) <= previous) fail(`${field} must ascend without repeats`);
    previous = threshold as number;
  }
  return value as readonly number[];
}

function checkIdList(value: unknown, field: string, max?: number): void {
  if (!Array.isArray(value)) fail(`${field} must be an array of ids`);
  if (max !== undefined && value.length > max) fail(`${field} must hold at most ${max} ids`);
  for (const id of value as readonly unknown[]) checkId(id, `${field}[]`);
}

// ── Recipients ───────────────────────────────────────────────────────────────

export function spendAlertUserRecipient(userId: string): string {
  return `user:${userId}`;
}

/** `sha256Hex` is the lowercase hex SHA-256 of the normalised address; the address itself is never stored. */
export function spendAlertAddressRecipient(sha256Hex: string): string {
  return `address:${sha256Hex}`;
}

export type ParsedSpendAlertRecipient =
  | { readonly kind: 'user'; readonly userId: string }
  | { readonly kind: 'address'; readonly sha256: string }
  | { readonly kind: 'endpoint' };

export function parseSpendAlertRecipient(recipient: string): ParsedSpendAlertRecipient | undefined {
  if (recipient === SPEND_ALERT_ENDPOINT_RECIPIENT) return { kind: 'endpoint' };
  const user = USER_RECIPIENT.exec(recipient);
  if (user !== null) return { kind: 'user', userId: user[1]! };
  const address = ADDRESS_RECIPIENT.exec(recipient);
  return address === null ? undefined : { kind: 'address', sha256: address[1]! };
}

/** A Slack channel sends to its endpoint; an email to a person or an address, each in its stored form. */
function recipientFits(channelKind: SpendAlertChannelKind, recipientKind: SpendAlertRecipientKind, recipient: string): boolean {
  const parsed = parseSpendAlertRecipient(recipient);
  return parsed?.kind === recipientKind && (channelKind === 'slack') === (recipientKind === 'endpoint');
}

// ── Crossings ────────────────────────────────────────────────────────────────

function checkSubject(subject: unknown): void {
  if (!isObject(subject)) fail('subject must be an object');
  const target = subject['target'];
  if (!isObject(target) || !isAccessJson(target)) fail('subject.target must be a JSON object');
  checkOneOf(target['kind'], SPEND_ALERT_TARGET_KINDS, 'subject.target.kind');
  if (JSON.stringify(target).length > MAX_TARGET_JSON) fail(`subject.target must be at most ${MAX_TARGET_JSON} characters of JSON`);
  checkOneOf(subject['appliesVia'], APPLIES_VIA, 'subject.appliesVia');
  checkNullableId(subject['workspaceId'], 'subject.workspaceId');
  checkNullableId(subject['budgetWorkspaceId'], 'subject.budgetWorkspaceId');
  checkNullableId(subject['keyOwnerUserId'], 'subject.keyOwnerUserId');
  const names = subject['names'];
  if (!isObject(names)) fail('subject.names must be an object');
  checkNullableName(names['workspace'], 'subject.names.workspace');
  checkNullableName(names['key'], 'subject.names.key');
  if (names['person'] !== undefined) checkNullableName(names['person'], 'subject.names.person');
}

/** The names as kept: `person` only when an alert has one, so older rows read back as they were written. */
function namesOf(names: SpendAlertSubject['names']): SpendAlertSubject['names'] {
  return { workspace: names.workspace, key: names.key, ...(names.person === undefined ? {} : { person: names.person }) };
}

function checkDeliveryDraft(delivery: unknown, field: string): void {
  if (!isObject(delivery)) fail(`${field} must be an object`);
  checkId(delivery['deliveryId'], `${field}.deliveryId`);
  checkId(delivery['channelId'], `${field}.channelId`);
  checkOneOf(delivery['channelKind'], SPEND_ALERT_CHANNEL_KINDS, `${field}.channelKind`);
  checkOneOf(delivery['recipientKind'], SPEND_ALERT_RECIPIENT_KINDS, `${field}.recipientKind`);
  const recipient = delivery['recipient'];
  if (typeof recipient !== 'string' || !recipientFits(delivery['channelKind'] as SpendAlertChannelKind, delivery['recipientKind'] as SpendAlertRecipientKind, recipient)) {
    fail(`${field}.recipient must be the stored form its recipientKind and channelKind take`);
  }
  checkInteger(delivery['minThreshold'], `${field}.minThreshold`, 0, 100);
  checkInteger(delivery['maxAttempts'], `${field}.maxAttempts`, 1, SPEND_ALERT_MAX_ATTEMPTS);
}

/**
 * Refuses a crossing before anything is recorded: its shape, a threshold
 * that is not one of the budget's or that its spend did not reach, a window
 * start that does not start its window, text a backend cannot keep (a NUL, a
 * lone surrogate), and a delivery repeated by id or by channel and recipient.
 */
export function assertSpendAlertDraft(draft: SpendAlertDraft): void {
  if (!isObject(draft)) fail('a crossing must be an object');
  checkId(draft.alertId, 'alertId');
  checkId(draft.budgetId, 'budgetId');
  assertSpendWindow(draft.window);
  checkInstant(draft.windowStart, 'windowStart');
  if (spendWindowStart(draft.window, draft.windowStart) !== draft.windowStart) fail('windowStart must be the start of its window');
  assertSpendScope(draft.scope);
  const budgetThresholds = checkThresholds(draft.budgetThresholds, 'budgetThresholds');
  const thresholds = checkThresholds(draft.thresholds, 'thresholds');
  if (thresholds.length === 0) fail('thresholds must name at least one threshold');
  if (!thresholds.every((threshold) => budgetThresholds.includes(threshold))) fail('thresholds must each be one of budgetThresholds');
  checkInteger(draft.spentNanoUsd, 'spentNanoUsd', 0, Number.MAX_SAFE_INTEGER);
  checkInteger(draft.limitNanoUsd, 'limitNanoUsd', 1, Number.MAX_SAFE_INTEGER);
  if (typeof draft.exhausted !== 'boolean') fail('exhausted must be a boolean');
  // What a crossing says it reached is what its spend reached: the spend the marks keep is judged against it.
  if (!draft.exhausted && thresholds.some((threshold) => spendAlertAmountUnseen(threshold, draft.limitNanoUsd, draft.spentNanoUsd))) {
    fail('thresholds must each be reached by spentNanoUsd of limitNanoUsd, unless exhausted');
  }
  checkInstant(draft.observedAt, 'observedAt');
  checkText(draft.detectedBy, 'detectedBy');
  checkSubject(draft.subject);
  if (!Array.isArray(draft.deliveries) || draft.deliveries.length > SPEND_ALERT_MAX_DELIVERIES) fail(`deliveries must be an array of at most ${SPEND_ALERT_MAX_DELIVERIES}`);
  const ids = new Set<string>();
  const recipients = new Set<string>();
  draft.deliveries.forEach((delivery, index) => {
    checkDeliveryDraft(delivery, `deliveries[${index}]`);
    const recipient = `${delivery.channelId}\u0000${delivery.recipient}`;
    if (ids.has(delivery.deliveryId) || recipients.has(recipient)) fail('deliveries must not repeat a delivery id, or a recipient of one channel');
    ids.add(delivery.deliveryId);
    recipients.add(recipient);
  });
}

/**
 * The spend a crossing stands for: what it saw, and for an exhausted one at
 * least its limit (a saturated counter means "at least this much").
 */
export function spendAlertSeen(draft: Pick<SpendAlertDraft, 'spentNanoUsd' | 'limitNanoUsd' | 'exhausted'>): number {
  return draft.exhausted ? Math.max(draft.spentNanoUsd, draft.limitNanoUsd) : draft.spentNanoUsd;
}

/** Whether the spend a threshold stands for under `limitNanoUsd` is more than `seenNanoUsd`: `limit * threshold > seen * 100`, exactly. */
export function spendAlertAmountUnseen(threshold: number, limitNanoUsd: number, seenNanoUsd: number): boolean {
  return BigInt(Math.trunc(limitNanoUsd)) * BigInt(threshold) > BigInt(Math.trunc(seenNanoUsd)) * 100n;
}

/** What a crossing writes, from the marks its group already holds. */
export interface SpendAlertCrossingPlan {
  /** Thresholds marked for the first time, at `freshNanoUsd`. */
  readonly fresh: readonly number[];
  /** What a fresh mark keeps: the crossing's spend when it alerts, otherwise only what the group was already told of. */
  readonly freshNanoUsd: number;
  /** Thresholds an alert announces, ascending (its threshold is the last); empty when it raises none. */
  readonly crossed: readonly number[];
  /** Thresholds already marked that the alert announces again: their spend rises to the crossing's. */
  readonly renewed: readonly number[];
  /** The group's `seenNanoUsd` once the crossing is written. */
  readonly seenNanoUsd: number;
}

/**
 * How a crossing is recorded. It alerts at the highest threshold it reaches
 * when that is above every threshold the group marked before, or when the
 * spend that threshold stands for under the crossing's limit is more than
 * any earlier crossing of the group saw: a raised limit's thresholds alert as
 * spend climbs past what was announced under the old one. Otherwise it only
 * marks what is new (thresholds below an earlier mark, which stay silent), so
 * a credit, or a raised limit, never repeats an alert for spend already
 * announced. An alert announces every threshold it reaches that is new, or
 * whose spend is unseen.
 */
export function planSpendAlertCrossing(draft: Pick<SpendAlertDraft, 'thresholds' | 'spentNanoUsd' | 'limitNanoUsd' | 'exhausted'>, earlier: readonly Pick<SpendAlertMark, 'threshold' | 'spentNanoUsd'>[]): SpendAlertCrossingPlan {
  const marked = new Set(earlier.map((mark) => mark.threshold));
  const highest = Math.max(0, ...marked);
  const seen = earlier.length === 0 ? undefined : Math.max(...earlier.map((mark) => mark.spentNanoUsd));
  const unseen = (threshold: number): boolean => seen === undefined || spendAlertAmountUnseen(threshold, draft.limitNanoUsd, seen);
  const fresh = draft.thresholds.filter((threshold) => !marked.has(threshold));
  const top = Math.max(0, ...draft.thresholds);
  const alerts = top > highest || unseen(top);
  const crossed = alerts ? draft.thresholds.filter((threshold) => !marked.has(threshold) || unseen(threshold)) : [];
  // A crossing with no alert told no one of its spend: it never raises what the group was told of.
  const told = alerts ? Math.max(seen ?? 0, spendAlertSeen(draft)) : seen ?? 0;
  return { fresh, freshNanoUsd: alerts ? spendAlertSeen(draft) : told, crossed, renewed: crossed.filter((threshold) => marked.has(threshold)), seenNanoUsd: told };
}

/** The deliveries an alert at `threshold` carries: those whose channel's minimum it reaches. */
export function spendAlertDeliveriesAt(draft: SpendAlertDraft, threshold: number): readonly SpendAlertDeliveryDraft[] {
  return draft.deliveries.filter((delivery) => delivery.minThreshold <= threshold);
}

/**
 * The alert a crossing creates, built field by field so every backend keeps
 * exactly the same record whatever else a caller's object carries.
 */
export function spendAlertOf(draft: SpendAlertDraft, crossing: { readonly crossed: readonly number[]; readonly createdAt: number }): SpendAlert {
  const crossed = [...crossing.crossed].sort((left, right) => left - right);
  const { subject } = draft;
  return {
    alertId: draft.alertId,
    budgetId: draft.budgetId,
    window: draft.window,
    windowStart: draft.windowStart,
    windowEnd: spendWindowEnd(draft.window, draft.windowStart),
    scope: { kind: draft.scope.kind, id: draft.scope.id },
    threshold: crossed[crossed.length - 1]!,
    crossed,
    budgetThresholds: [...draft.budgetThresholds],
    spentNanoUsd: draft.spentNanoUsd,
    limitNanoUsd: draft.limitNanoUsd,
    exhausted: draft.exhausted,
    observedAt: draft.observedAt,
    detectedBy: draft.detectedBy,
    subject: {
      target: JSON.parse(JSON.stringify(subject.target)) as SpendAlertSubject['target'],
      appliesVia: subject.appliesVia,
      workspaceId: subject.workspaceId,
      budgetWorkspaceId: subject.budgetWorkspaceId,
      keyOwnerUserId: subject.keyOwnerUserId,
      names: namesOf(subject.names),
    },
    createdAt: crossing.createdAt,
  };
}

/** The row a crossing inserts for one of its deliveries: pending, due at once, at the alert's store time. */
export function pendingSpendAlertDelivery(alert: SpendAlert, draft: SpendAlertDeliveryDraft): SpendAlertDelivery {
  return {
    deliveryId: draft.deliveryId,
    alertId: alert.alertId,
    channelId: draft.channelId,
    channelKind: draft.channelKind,
    recipientKind: draft.recipientKind,
    recipient: draft.recipient,
    status: 'pending',
    attempts: 0,
    maxAttempts: draft.maxAttempts,
    createdAt: alert.createdAt,
    updatedAt: alert.createdAt,
    nextAttemptAt: alert.createdAt,
    finishedAt: null,
    lastError: null,
    lastStatus: null,
  };
}

// ── Deliveries ───────────────────────────────────────────────────────────────

export function assertSpendAlertClaimRequest(request: SpendAlertClaimRequest): void {
  if (!isObject(request)) fail('a claim must be an object');
  checkText(request.owner, 'owner');
  if (!Array.isArray(request.kinds)) fail('kinds must be an array');
  for (const kind of request.kinds) checkOneOf(kind, SPEND_ALERT_CHANNEL_KINDS, 'kinds[]');
  checkInteger(request.limit, 'limit', 1, SPEND_ALERT_CLAIM_LIMIT);
  checkInteger(request.perChannelLimit, 'perChannelLimit', 1, SPEND_ALERT_CLAIM_LIMIT);
  checkDuration(request.leaseMs, 'leaseMs', 1);
  checkDuration(request.giveUpAfterMs, 'giveUpAfterMs', 1);
  if (request.heldPerChannel !== undefined) {
    if (!isObject(request.heldPerChannel)) fail('heldPerChannel must be an object of channel ids and counts when present');
    const held = Object.entries(request.heldPerChannel);
    if (held.length > SPEND_ALERT_CLAIM_LIMIT) fail(`heldPerChannel must name at most ${SPEND_ALERT_CLAIM_LIMIT} channels`);
    for (const [channelId, count] of held) {
      checkId(channelId, 'heldPerChannel[]');
      checkInteger(count, 'heldPerChannel[]', 0, SPEND_ALERT_CLAIM_LIMIT);
    }
  }
}

/** How many of a channel's rows a claim may still take: its cap, less what the claimer holds. */
export function spendAlertChannelRoom(request: Pick<SpendAlertClaimRequest, 'perChannelLimit' | 'heldPerChannel'>, channelId: string): number {
  const held = request.heldPerChannel !== undefined && Object.hasOwn(request.heldPerChannel, channelId) ? request.heldPerChannel[channelId]! : 0;
  return Math.max(0, request.perChannelLimit - held);
}

/** The rows a give-up sweep ended, counted per channel and reason, in the order a claim reports them. */
export function spendAlertGiveUps(rows: Iterable<{ readonly channelId: string; readonly channelKind: SpendAlertChannelKind; readonly error: SpendAlertGiveUp['error'] }>): readonly SpendAlertGiveUp[] {
  const counted = new Map<string, { channelId: string; channelKind: SpendAlertChannelKind; error: SpendAlertGiveUp['error']; count: number }>();
  for (const row of rows) {
    const key = `${row.channelId}\u0000${row.error}`;
    const entry = counted.get(key);
    if (entry === undefined) counted.set(key, { channelId: row.channelId, channelKind: row.channelKind, error: row.error, count: 1 });
    else entry.count += 1;
  }
  const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...counted.values()].sort((left, right) => text(left.channelId, right.channelId) || text(left.error, right.error));
}

export function assertSpendAlertCompletion(claim: { readonly deliveryId: string; readonly token: string }, outcome: SpendAlertDeliveryOutcome): void {
  if (!isObject(claim)) fail('a claim must be an object');
  checkId(claim.deliveryId, 'deliveryId');
  checkText(claim.token, 'token', 128);
  if (!isObject(outcome)) fail('an outcome must be an object');
  switch (outcome.kind) {
    case 'release':
      checkDuration(outcome.delayMs, 'delayMs', 0);
      return;
    case 'retry':
      checkDuration(outcome.delayMs, 'delayMs', 0);
      break;
    case 'sent':
      break;
    default:
      checkOneOf(outcome.kind, TERMINAL_OUTCOMES, 'outcome.kind');
  }
  if (outcome.kind !== 'sent') checkOneOf(outcome.error, SPEND_ALERT_DELIVERY_ERRORS, 'error');
  if (outcome.status !== undefined) checkInteger(outcome.status, 'status', 100, 999);
}

/** What a completion does to a sending row, before the attempt cap applies. */
export interface SpendAlertDeliveryTransition {
  /** A retry and a release return the row to `pending`. */
  readonly status: Exclude<SpendAlertDeliveryStatus, 'sending'>;
  /** How long a pending row waits, from the completion's store time. */
  readonly delayMs: number;
  /** A release gives the claim's attempt back. */
  readonly refund: boolean;
  /** A retry from a row that has used its last attempt fails instead, with its error. */
  readonly failsAtCap: boolean;
  /** A release keeps the row's last error and status; every other outcome sets both. */
  readonly keepsLast: boolean;
  readonly lastError: SpendAlertDeliveryError | null;
  readonly lastStatus: number | null;
}

export function spendAlertDeliveryTransition(outcome: SpendAlertDeliveryOutcome): SpendAlertDeliveryTransition {
  switch (outcome.kind) {
    case 'sent':
      return { status: 'sent', delayMs: 0, refund: false, failsAtCap: false, keepsLast: false, lastError: null, lastStatus: outcome.status ?? null };
    case 'retry':
      return { status: 'pending', delayMs: outcome.delayMs, refund: false, failsAtCap: true, keepsLast: false, lastError: outcome.error, lastStatus: outcome.status ?? null };
    case 'release':
      return { status: 'pending', delayMs: outcome.delayMs, refund: true, failsAtCap: false, keepsLast: true, lastError: null, lastStatus: null };
    default:
      return { status: outcome.kind, delayMs: 0, refund: false, failsAtCap: false, keepsLast: false, lastError: outcome.error, lastStatus: outcome.status ?? null };
  }
}

/**
 * A sending row after its holder's completion at store time `at`: the claim
 * is cleared by the caller, a pending row is due `delayMs` later, and any
 * other status is final.
 */
export function completeSpendAlertDelivery(delivery: SpendAlertDelivery, outcome: SpendAlertDeliveryOutcome, at: number): SpendAlertDelivery {
  const transition = spendAlertDeliveryTransition(outcome);
  const status = transition.failsAtCap && delivery.attempts >= delivery.maxAttempts ? 'failed' : transition.status;
  const pending = status === 'pending';
  return {
    ...delivery,
    status,
    attempts: transition.refund ? Math.max(0, delivery.attempts - 1) : delivery.attempts,
    updatedAt: at,
    nextAttemptAt: pending ? at + transition.delayMs : delivery.nextAttemptAt,
    finishedAt: pending ? null : at,
    lastError: transition.keepsLast ? delivery.lastError : transition.lastError,
    lastStatus: transition.keepsLast ? delivery.lastStatus : transition.lastStatus,
  };
}

export function assertSpendAlertDeliveryQuery(query: SpendAlertDeliveryQuery): void {
  if (!isObject(query)) fail('a delivery query must be an object');
  if (query.alertId !== undefined) checkId(query.alertId, 'alertId');
  if (query.channelId !== undefined) checkId(query.channelId, 'channelId');
  if (query.cursor !== undefined) decodeSpendAlertCursor(query.cursor);
  checkInteger(query.limit, 'limit', 1, SPEND_ALERT_PAGE_LIMIT);
}

// ── The inbox ────────────────────────────────────────────────────────────────

/** Each prefilter field and the alert column it constrains. */
export const SPEND_ALERT_PREFILTER_COLUMNS = {
  targetKinds: 'target_kind',
  workspaceIds: 'workspace_id',
  budgetWorkspaceIds: 'budget_workspace_id',
  keyOwnerUserIds: 'key_owner_user_id',
} as const satisfies { readonly [F in keyof Required<SpendAlertPrefilterClause>]: keyof SpendAlertRowValues };

const PREFILTER_FIELDS = Object.keys(SPEND_ALERT_PREFILTER_COLUMNS) as readonly (keyof SpendAlertPrefilterClause)[];

function checkPrefilter(prefilter: unknown): void {
  if (!Array.isArray(prefilter) || prefilter.length > MAX_PREFILTER_CLAUSES) fail(`prefilter must be an array of at most ${MAX_PREFILTER_CLAUSES} clauses`);
  (prefilter as readonly unknown[]).forEach((clause, index) => {
    const field = `prefilter[${index}]`;
    if (!isObject(clause)) fail(`${field} must be an object`);
    if (Object.keys(clause).some((key) => !Object.hasOwn(SPEND_ALERT_PREFILTER_COLUMNS, key))) fail(`${field} has a field that is not ${PREFILTER_FIELDS.join(', ')}`);
    for (const name of PREFILTER_FIELDS) {
      const list = clause[name];
      if (list === undefined) continue;
      if (name !== 'targetKinds') {
        checkIdList(list, `${field}.${name}`, MAX_PREFILTER_IDS);
        continue;
      }
      if (!Array.isArray(list)) fail(`${field}.targetKinds must be an array`);
      for (const kind of list as readonly unknown[]) checkOneOf(kind, SPEND_ALERT_TARGET_KINDS, `${field}.targetKinds[]`);
    }
  });
}

/** Whether a prefilter admits an alert, judged on its row's columns exactly as the SQL backends judge it. */
export function spendAlertMatchesPrefilter(alert: SpendAlert, prefilter: SpendAlertPrefilter | undefined): boolean {
  if (prefilter === undefined) return true;
  const row = spendAlertRowValues(alert);
  return prefilter.some((clause) => PREFILTER_FIELDS.every((field) => {
    const list = clause[field] as readonly string[] | undefined;
    if (list === undefined) return true;
    const value = row[SPEND_ALERT_PREFILTER_COLUMNS[field]];
    return typeof value === 'string' && list.includes(value);
  }));
}

export function assertSpendAlertListQuery(query: SpendAlertListQuery): void {
  if (!isObject(query)) fail('an alert query must be an object');
  checkText(query.readerId, 'readerId', MAX_READER_ID);
  if (query.prefilter !== undefined) checkPrefilter(query.prefilter);
  if (query.unreadOnly !== undefined && typeof query.unreadOnly !== 'boolean') fail('unreadOnly must be a boolean when present');
  checkDuration(query.unreadHorizonMs, 'unreadHorizonMs', 0);
  if (query.cursor !== undefined) decodeSpendAlertCursor(query.cursor);
  checkInteger(query.limit, 'limit', 1, SPEND_ALERT_PAGE_LIMIT);
}

export function assertSpendAlertGetQuery(query: SpendAlertGetQuery): void {
  if (!isObject(query)) fail('an alert query must be an object');
  checkText(query.readerId, 'readerId', MAX_READER_ID);
  checkIdList(query.alertIds, 'alertIds', SPEND_ALERT_MARK_READ_LIMIT);
  checkDuration(query.unreadHorizonMs, 'unreadHorizonMs', 0);
}

export function assertSpendAlertMarkRead(readerId: string, alertIds: readonly string[]): void {
  checkText(readerId, 'readerId', MAX_READER_ID);
  checkIdList(alertIds, 'alertIds', SPEND_ALERT_MARK_READ_LIMIT);
}

/** An alert is unread until its reader reads it, or it is older than the horizon. */
export function isSpendAlertUnread(createdAt: number, readAt: number | null, now: number, unreadHorizonMs: number): boolean {
  return readAt === null && createdAt >= now - unreadHorizonMs;
}

export function readerSpendAlert(alert: SpendAlert, readAt: number | null, now: number, unreadHorizonMs: number): ReaderSpendAlert {
  return { ...alert, readAt, unread: isSpendAlertUnread(alert.createdAt, readAt, now, unreadHorizonMs) };
}

/**
 * The sort key of the last row a page returned. Alert and delivery pages both
 * run newest first: by store time, then by id, both descending.
 */
export interface SpendAlertPageCursor {
  readonly createdAt: number;
  readonly id: string;
}

export function encodeSpendAlertCursor(row: SpendAlertPageCursor): string {
  return encodeCursorJson({ createdAt: row.createdAt, id: row.id });
}

export function decodeSpendAlertCursor(cursor: string): SpendAlertPageCursor {
  const parsed = typeof cursor === 'string' ? decodeCursorJson(cursor) : undefined;
  if (parsed !== undefined && Number.isSafeInteger(parsed['createdAt']) && typeof parsed['id'] === 'string' && ID.test(parsed['id'])) {
    return { createdAt: parsed['createdAt'] as number, id: parsed['id'] };
  }
  return fail('cursor is not one this store issued');
}

/** Whether a row comes after the cursor's row in page order: older, or as old with a lower id. */
export function afterSpendAlertCursor(createdAt: number, id: string, cursor: SpendAlertPageCursor): boolean {
  return createdAt < cursor.createdAt || (createdAt === cursor.createdAt && id < cursor.id);
}

/** Page order: newest first, by store time and then id. */
export function compareSpendAlertPageRows(left: SpendAlertPageCursor, right: SpendAlertPageCursor): number {
  return right.createdAt - left.createdAt || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0);
}

// ── Marks and pruning ────────────────────────────────────────────────────────

export function assertSpendAlertWindowStarts(windowStarts: readonly number[]): void {
  if (!Array.isArray(windowStarts) || windowStarts.length > MAX_WINDOW_STARTS) fail(`windowStarts must be an array of at most ${MAX_WINDOW_STARTS}`);
  for (const start of windowStarts) checkInstant(start, 'windowStarts[]');
}

export function assertSpendAlertPruneRequest(request: SpendAlertPruneRequest): void {
  if (!isObject(request)) fail('a prune request must be an object');
  checkInstant(request.alertsCreatedBefore, 'alertsCreatedBefore');
  checkInstant(request.marksWindowEndedBefore, 'marksWindowEndedBefore');
  checkIdList(request.liveBudgetIds, 'liveBudgetIds');
  checkInstant(request.orphanedMarksCreatedBefore, 'orphanedMarksCreatedBefore');
  checkInteger(request.limit, 'limit', 1, MAX_PRUNE_LIMIT);
}

/** Primary-key order of marks: the order `marks` answers in, and the order a crossing inserts them. */
export function compareSpendAlertMarks(left: SpendAlertMark, right: SpendAlertMark): number {
  const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return text(left.budgetId, right.budgetId) || text(left.scope.kind, right.scope.kind) || text(left.scope.id, right.scope.id)
    || left.windowStart - right.windowStart || left.threshold - right.threshold;
}

// ── Rows ─────────────────────────────────────────────────────────────────────

export interface SpendAlertMarkRowValues {
  readonly budget_id: string;
  readonly scope_kind: SpendScope['kind'];
  readonly scope_id: string;
  readonly window_start: number;
  readonly threshold: number;
  readonly spent_nano_usd: number;
  readonly window_end: number | null;
  readonly created_at: number;
}

export interface SpendAlertRowValues {
  readonly alert_id: string;
  readonly created_at: number;
  readonly observed_at: number;
  readonly detected_by: string;
  readonly budget_id: string;
  readonly budget_window: SpendWindow;
  readonly window_start: number;
  readonly window_end: number | null;
  readonly scope_kind: SpendScope['kind'];
  readonly scope_id: string;
  readonly threshold: number;
  /** JSON array. */
  readonly crossed: string;
  /** JSON array. */
  readonly budget_thresholds: string;
  readonly spent_nano_usd: number;
  readonly limit_nano_usd: number;
  /** 0 or 1: node:sqlite binds no booleans, and Postgres reads `'1'` as true. */
  readonly exhausted: 0 | 1;
  readonly applies_via: SpendAlertSubject['appliesVia'];
  readonly target_kind: SpendAlertTargetKind;
  /** JSON object. */
  readonly target: string;
  readonly workspace_id: string | null;
  readonly budget_workspace_id: string | null;
  readonly key_owner_user_id: string | null;
  /** JSON object. */
  readonly names: string;
}

export interface SpendAlertDeliveryRowValues {
  readonly delivery_id: string;
  readonly alert_id: string;
  readonly channel_id: string;
  readonly channel_kind: SpendAlertChannelKind;
  readonly recipient_kind: SpendAlertRecipientKind;
  readonly recipient: string;
  readonly status: SpendAlertDeliveryStatus;
  readonly attempts: number;
  readonly max_attempts: number;
  readonly created_at: number;
  readonly updated_at: number;
  readonly next_attempt_at: number;
  readonly claim_owner: string | null;
  readonly claim_token: string | null;
  readonly last_error: SpendAlertDeliveryError | null;
  readonly last_status: number | null;
  readonly finished_at: number | null;
}

/** Every column in table order: the primary key, then the spend, the window's end and the store time. */
export const SPEND_ALERT_MARK_COLUMNS = [
  'budget_id', 'scope_kind', 'scope_id', 'window_start', 'threshold', 'spent_nano_usd', 'window_end', 'created_at',
] as const satisfies readonly (keyof SpendAlertMarkRowValues)[];
export const SPEND_ALERT_COLUMNS = [
  'alert_id', 'created_at', 'observed_at', 'detected_by', 'budget_id', 'budget_window', 'window_start', 'window_end',
  'scope_kind', 'scope_id', 'threshold', 'crossed', 'budget_thresholds', 'spent_nano_usd', 'limit_nano_usd', 'exhausted',
  'applies_via', 'target_kind', 'target', 'workspace_id', 'budget_workspace_id', 'key_owner_user_id', 'names',
] as const satisfies readonly (keyof SpendAlertRowValues)[];
export const SPEND_ALERT_DELIVERY_COLUMNS = [
  'delivery_id', 'alert_id', 'channel_id', 'channel_kind', 'recipient_kind', 'recipient', 'status', 'attempts', 'max_attempts',
  'created_at', 'updated_at', 'next_attempt_at', 'claim_owner', 'claim_token', 'last_error', 'last_status', 'finished_at',
] as const satisfies readonly (keyof SpendAlertDeliveryRowValues)[];

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** The mark a crossing inserts for one threshold, at its store time, keeping `spentNanoUsd` (`SpendAlertCrossingPlan.freshNanoUsd`). */
export function spendAlertMarkRowValues(draft: SpendAlertDraft, threshold: number, createdAt: number, spentNanoUsd = spendAlertSeen(draft)): SpendAlertMarkRowValues {
  return {
    budget_id: draft.budgetId,
    scope_kind: draft.scope.kind,
    scope_id: draft.scope.id,
    window_start: draft.windowStart,
    threshold,
    spent_nano_usd: spentNanoUsd,
    window_end: spendWindowEnd(draft.window, draft.windowStart),
    created_at: createdAt,
  };
}

export function spendAlertMarkFromRow(row: RowAsRead<Pick<SpendAlertMarkRowValues, 'budget_id' | 'scope_kind' | 'scope_id' | 'window_start' | 'threshold' | 'spent_nano_usd'>>): SpendAlertMark {
  return {
    budgetId: String(row.budget_id),
    scope: { kind: String(row.scope_kind) as SpendScope['kind'], id: String(row.scope_id) },
    windowStart: Number(row.window_start),
    threshold: Number(row.threshold),
    spentNanoUsd: Number(row.spent_nano_usd),
  };
}

export function spendAlertRowValues(alert: SpendAlert): SpendAlertRowValues {
  return {
    alert_id: alert.alertId,
    created_at: alert.createdAt,
    observed_at: alert.observedAt,
    detected_by: alert.detectedBy,
    budget_id: alert.budgetId,
    budget_window: alert.window,
    window_start: alert.windowStart,
    window_end: alert.windowEnd,
    scope_kind: alert.scope.kind,
    scope_id: alert.scope.id,
    threshold: alert.threshold,
    crossed: JSON.stringify(alert.crossed),
    budget_thresholds: JSON.stringify(alert.budgetThresholds),
    spent_nano_usd: alert.spentNanoUsd,
    limit_nano_usd: alert.limitNanoUsd,
    exhausted: alert.exhausted ? 1 : 0,
    applies_via: alert.subject.appliesVia,
    target_kind: alert.subject.target.kind,
    target: JSON.stringify(alert.subject.target),
    workspace_id: alert.subject.workspaceId,
    budget_workspace_id: alert.subject.budgetWorkspaceId,
    key_owner_user_id: alert.subject.keyOwnerUserId,
    names: JSON.stringify(namesOf(alert.subject.names)),
  };
}

/** `json` reads a JSON column as the driver returns it (text for SQLite, parsed for pg). */
export function spendAlertFromRow(row: RowAsRead<SpendAlertRowValues>, json: (value: unknown) => unknown): SpendAlert {
  const names = json(row.names) as { readonly workspace?: unknown; readonly key?: unknown; readonly person?: unknown };
  return {
    alertId: String(row.alert_id),
    budgetId: String(row.budget_id),
    window: String(row.budget_window) as SpendWindow,
    windowStart: Number(row.window_start),
    windowEnd: nullableNumber(row.window_end),
    scope: { kind: String(row.scope_kind) as SpendScope['kind'], id: String(row.scope_id) },
    threshold: Number(row.threshold),
    crossed: (json(row.crossed) as readonly unknown[]).map(Number),
    budgetThresholds: (json(row.budget_thresholds) as readonly unknown[]).map(Number),
    spentNanoUsd: Number(row.spent_nano_usd),
    limitNanoUsd: Number(row.limit_nano_usd),
    // pg hands back a boolean, SQLite an integer: Number() reads both.
    exhausted: Number(row.exhausted) === 1,
    observedAt: Number(row.observed_at),
    detectedBy: String(row.detected_by),
    subject: {
      target: json(row.target) as SpendAlertSubject['target'],
      appliesVia: String(row.applies_via) as SpendAlertSubject['appliesVia'],
      workspaceId: nullableText(row.workspace_id),
      budgetWorkspaceId: nullableText(row.budget_workspace_id),
      keyOwnerUserId: nullableText(row.key_owner_user_id),
      names: { workspace: nullableText(names.workspace), key: nullableText(names.key), ...(names.person === undefined ? {} : { person: nullableText(names.person) }) },
    },
    createdAt: Number(row.created_at),
  };
}

/** A delivery's row; a sending row also carries its holder and token. */
export function spendAlertDeliveryRowValues(delivery: SpendAlertDelivery, claim: { readonly owner: string; readonly token: string } | null = null): SpendAlertDeliveryRowValues {
  return {
    delivery_id: delivery.deliveryId,
    alert_id: delivery.alertId,
    channel_id: delivery.channelId,
    channel_kind: delivery.channelKind,
    recipient_kind: delivery.recipientKind,
    recipient: delivery.recipient,
    status: delivery.status,
    attempts: delivery.attempts,
    max_attempts: delivery.maxAttempts,
    created_at: delivery.createdAt,
    updated_at: delivery.updatedAt,
    next_attempt_at: delivery.nextAttemptAt,
    claim_owner: claim?.owner ?? null,
    claim_token: claim?.token ?? null,
    last_error: delivery.lastError,
    last_status: delivery.lastStatus,
    finished_at: delivery.finishedAt,
  };
}

export function spendAlertDeliveryFromRow(row: RowAsRead<Omit<SpendAlertDeliveryRowValues, 'claim_owner' | 'claim_token'>>): SpendAlertDelivery {
  return {
    deliveryId: String(row.delivery_id),
    alertId: String(row.alert_id),
    channelId: String(row.channel_id),
    channelKind: String(row.channel_kind) as SpendAlertChannelKind,
    recipientKind: String(row.recipient_kind) as SpendAlertRecipientKind,
    recipient: String(row.recipient),
    status: String(row.status) as SpendAlertDeliveryStatus,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    nextAttemptAt: Number(row.next_attempt_at),
    finishedAt: nullableNumber(row.finished_at),
    lastError: nullableText(row.last_error) as SpendAlertDeliveryError | null,
    lastStatus: nullableNumber(row.last_status),
  };
}
