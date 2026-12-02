// The spend-alert store port.
//
// Interfaces, closed unions and the error class. The checks, transitions and
// row mapping every backend shares are in spend-alert-rows.ts, the reference
// in in-memory-spend-alert-store.ts, and the suite the embedded SQLite store
// and the Postgres adapter pass in conformance/spend-alerts.ts.
//
// A budget crossing a threshold is recorded in one atomic write: the marks
// that deduplicate it, at most one alert, and that alert's deliveries. Marks
// are the dedup authority, one per (budget, affected scope, window start,
// threshold), each with the spend of the alert that made it or last
// announced it again. A crossing alerts at the highest threshold it reaches, and
// only when that is above every earlier mark of its group, or when the spend
// it stands for under the crossing's limit is more than any earlier crossing
// of the group saw: so a jump from 40% to 95% is one alert at 90, replicas
// racing on one counter can split a jump between them but never repeat a
// threshold, a credit or a raised limit never repeats what was already
// announced, and the thresholds of a raised limit still alert as spend
// reaches them.
//
// Deliveries are rows leased on the store clock. A claim counts the attempt,
// hands back a fencing token, and first gives up rows that have used their
// attempts or outlived the give-up age, whatever kinds the claimer sends, and
// says how many it gave up, so the replica that did can log them; a
// completion whose token no longer holds the row is discarded. Every duration
// is a parameter, never a literal in a store, so a database-clock store passes
// the conformance suite with short real waits.
//
// No recipient address is ever stored: a recipient is `user:<usr id>`,
// `address:<sha256 hex of the normalised address>` or `endpoint`.

import type { AccessJson } from './access-store.js';
import type { SpendScope, SpendWindow } from './spend.js';

export const SPEND_ALERT_CHANNEL_KINDS = ['email', 'slack'] as const;
export type SpendAlertChannelKind = (typeof SPEND_ALERT_CHANNEL_KINDS)[number];

/** A Slack channel delivers to its `endpoint` (its incoming webhook); an email to a gateway person (`user`) or an external `address`. */
export const SPEND_ALERT_RECIPIENT_KINDS = ['user', 'address', 'endpoint'] as const;
export type SpendAlertRecipientKind = (typeof SPEND_ALERT_RECIPIENT_KINDS)[number];

export const SPEND_ALERT_DELIVERY_STATUSES = ['pending', 'sending', 'sent', 'failed', 'skipped', 'cancelled'] as const;
export type SpendAlertDeliveryStatus = (typeof SPEND_ALERT_DELIVERY_STATUSES)[number];

/**
 * Why a delivery is waiting, or why it ended without being sent. Codes only:
 * a response body, an address or a URL never reaches the store.
 */
export const SPEND_ALERT_DELIVERY_ERRORS = [
  'timeout', 'aborted', 'dns', 'connect', 'tls', 'destination_refused', 'redirect_refused',
  'http_rejected', 'http_gone', 'http_throttled', 'http_unavailable',
  'smtp_auth', 'smtp_rejected', 'smtp_unavailable', 'secret_unavailable',
  'not_visible', 'recipient_inactive', 'recipient_removed', 'recipient_invalid',
  'channel_disabled', 'channel_deleted', 'filter_changed',
  // Set by the store's give-up sweep: a send cut off at its last attempt, and a row past the give-up age.
  'interrupted', 'expired',
] as const;
export type SpendAlertDeliveryError = (typeof SPEND_ALERT_DELIVERY_ERRORS)[number];

/** The `kind` of a budget's target, kept beside the target for the inbox prefilter. */
export const SPEND_ALERT_TARGET_KINDS = ['org', 'workspace', 'key', 'each', 'user', 'model'] as const;
export type SpendAlertTargetKind = (typeof SPEND_ALERT_TARGET_KINDS)[number];

/**
 * Who an alert is about, as it was when it was detected. Readers are judged
 * against it on every read and again at send, so it is kept beside the alert
 * rather than looked up live: a key moved to another workspace, or purged,
 * still shows its alert to exactly the readers it was raised for.
 */
export interface SpendAlertSubject {
  /** The budget's target as stored; a budget's target never changes. */
  readonly target: { readonly kind: SpendAlertTargetKind; readonly [field: string]: AccessJson };
  /** `default` when the budget is a per-member default (`each`) applied to the affected scope. */
  readonly appliesVia: 'explicit' | 'default';
  /** The affected scope's container: the key's workspace, or the workspace itself. */
  readonly workspaceId: string | null;
  /** The workspace the budget binds, when it binds one. */
  readonly budgetWorkspaceId: string | null;
  /** The affected key's holder, or the person a person's budget binds. */
  readonly keyOwnerUserId: string | null;
  /**
   * Display names, already sanitised for display. `person` is the name of the
   * person a person's budget binds; alerts raised before it existed have none.
   */
  readonly names: { readonly workspace: string | null; readonly key: string | null; readonly person?: string | null };
}

export interface SpendAlertDeliveryDraft {
  readonly deliveryId: string;
  readonly channelId: string;
  readonly channelKind: SpendAlertChannelKind;
  readonly recipientKind: SpendAlertRecipientKind;
  /** `user:<usr id>` or `address:<sha256 hex>` for email, `endpoint` for Slack. */
  readonly recipient: string;
  /** The delivery is created only when the alert's threshold is at least this (the channel's filter). */
  readonly minThreshold: number;
  /** Attempts are counted at claim; a row that has used them all is given up. */
  readonly maxAttempts: number;
}

/** One observation of a counter against a budget: what the evaluator saw. */
export interface SpendAlertDraft {
  readonly alertId: string;
  readonly budgetId: string;
  readonly window: SpendWindow;
  /** `spendWindowStart(window, …)`; 0 for `total`. The window's end is derived from it. */
  readonly windowStart: number;
  /** The counter that crossed. */
  readonly scope: SpendScope;
  /** Every threshold this observation has reached: ascending, distinct, each one of `budgetThresholds`. */
  readonly thresholds: readonly number[];
  /** The budget's thresholds when it was observed. */
  readonly budgetThresholds: readonly number[];
  readonly spentNanoUsd: number;
  readonly limitNanoUsd: number;
  readonly exhausted: boolean;
  /** The detecting replica's clock. */
  readonly observedAt: number;
  /** The detecting replica, for diagnosis. */
  readonly detectedBy: string;
  readonly subject: SpendAlertSubject;
  /** Every delivery the alert would carry; those whose `minThreshold` it does not reach are dropped. */
  readonly deliveries: readonly SpendAlertDeliveryDraft[];
}

export interface SpendAlert extends Omit<SpendAlertDraft, 'thresholds' | 'deliveries'> {
  /** Exclusive; null for `total`. */
  readonly windowEnd: number | null;
  /** The highest threshold the crossing newly marked. */
  readonly threshold: number;
  /** Every threshold the crossing newly marked, ascending. */
  readonly crossed: readonly number[];
  /** Store clock. */
  readonly createdAt: number;
}

export interface SpendAlertMark {
  readonly budgetId: string;
  readonly scope: SpendScope;
  readonly windowStart: number;
  readonly threshold: number;
  /**
   * The spend of the alert that made the mark, or last announced it again
   * (`spendAlertSeen`); a mark made without an alert keeps what the group
   * was already told of.
   */
  readonly spentNanoUsd: number;
}

export interface RecordCrossingResult {
  /** Absent when nothing was new, or only thresholds below an earlier mark were (marked, not alerted). */
  readonly alert?: SpendAlert;
  /** Every threshold now marked for the crossing's (budget, scope, window start), ascending. */
  readonly marked: readonly number[];
  /** The most spend an alert of the group told of: no threshold of any limit alerts again for spend up to it. */
  readonly seenNanoUsd: number;
}

/**
 * One conjunctive clause over an alert's subject. A field left out does not
 * constrain; a list admits a row whose column is one of its entries, so an
 * empty list, or a column that is null, admits nothing.
 */
export interface SpendAlertPrefilterClause {
  readonly targetKinds?: readonly SpendAlertTargetKind[];
  readonly workspaceIds?: readonly string[];
  readonly budgetWorkspaceIds?: readonly string[];
  readonly keyOwnerUserIds?: readonly string[];
}

/** A row matches when any clause does; no clauses match no row. The gateway still judges every row it is handed. */
export type SpendAlertPrefilter = readonly SpendAlertPrefilterClause[];

/**
 * A page of the inbox, newest first. A store may stop after examining a
 * bounded number of stored rows, so a page can hold fewer than `limit` alerts,
 * or none, and still have a `nextCursor`: the cursor then resumes after the
 * last row it examined. A caller pages on while there is a cursor.
 */
export interface SpendAlertListQuery {
  /** Whose read state: `usr_…`, `key:<keyId>` or `master`. */
  readonly readerId: string;
  /** A superset of what the reader may see; absent, every row. */
  readonly prefilter?: SpendAlertPrefilter;
  readonly unreadOnly?: boolean;
  /** An alert older than this reads as read. */
  readonly unreadHorizonMs: number;
  /** Opaque; newest first, by store time and then id. */
  readonly cursor?: string;
  readonly limit: number;
}

/** Named alerts, however far down the inbox they sit. */
export interface SpendAlertGetQuery {
  /** Whose read state: `usr_…`, `key:<keyId>` or `master`. */
  readonly readerId: string;
  readonly alertIds: readonly string[];
  /** An alert older than this reads as read. */
  readonly unreadHorizonMs: number;
}

export interface ReaderSpendAlert extends SpendAlert {
  readonly readAt: number | null;
  readonly unread: boolean;
}

export interface SpendAlertPage {
  readonly alerts: readonly ReaderSpendAlert[];
  readonly nextCursor?: string;
}

export interface SpendAlertDelivery {
  readonly deliveryId: string;
  readonly alertId: string;
  readonly channelId: string;
  readonly channelKind: SpendAlertChannelKind;
  readonly recipientKind: SpendAlertRecipientKind;
  readonly recipient: string;
  readonly status: SpendAlertDeliveryStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  /** The alert's store time. */
  readonly createdAt: number;
  readonly updatedAt: number;
  /** When a pending row is due, or a sending row's lease runs out. */
  readonly nextAttemptAt: number;
  readonly finishedAt: number | null;
  readonly lastError: SpendAlertDeliveryError | null;
  /** The last HTTP status or SMTP reply code. */
  readonly lastStatus: number | null;
}

export interface SpendAlertClaimRequest {
  /** The claiming replica, kept on the rows it holds. */
  readonly owner: string;
  /** The channel kinds this replica can send; the give-up sweep ignores it. */
  readonly kinds: readonly SpendAlertChannelKind[];
  readonly limit: number;
  /** At most this many rows of one channel per claim, so one slow channel cannot take every slot. */
  readonly perChannelLimit: number;
  /**
   * Rows of each channel the claimer is still sending: a channel is given at
   * most `perChannelLimit` less these, so the cap holds across claims and not
   * only within one. Absent, it holds none.
   */
  readonly heldPerChannel?: { readonly [channelId: string]: number };
  /** How long a claim holds its rows before another replica may take them. */
  readonly leaseMs: number;
  /** A row this old is given up (`expired`), claimed or not. */
  readonly giveUpAfterMs: number;
}

/** Rows one claim's give-up sweep ended, per channel and reason. */
export interface SpendAlertGiveUp {
  readonly channelId: string;
  readonly channelKind: SpendAlertChannelKind;
  readonly error: Extract<SpendAlertDeliveryError, 'interrupted' | 'expired'>;
  readonly count: number;
}

export interface SpendAlertClaim {
  /** The rows claimed, longest due first. */
  readonly claimed: readonly ClaimedSpendAlertDelivery[];
  /**
   * What the sweep before it gave up, by channel id and then reason; nothing
   * else reports these. Best-effort: a claim that fails after its sweep loses
   * the count, though the rows stay given up, with their reason, and listed.
   */
  readonly gaveUp: readonly SpendAlertGiveUp[];
}

export interface ClaimedSpendAlertDelivery {
  readonly delivery: SpendAlertDelivery;
  readonly alert: SpendAlert;
  /** Fences the completion: a later claim of the row issues another. Its lease runs out at the delivery's `nextAttemptAt`. */
  readonly token: string;
}

export type SpendAlertDeliveryOutcome =
  | { readonly kind: 'sent'; readonly status?: number }
  /** Due again after `delayMs`; one that has used its last attempt fails with `error` instead. */
  | { readonly kind: 'retry'; readonly error: SpendAlertDeliveryError; readonly status?: number; readonly delayMs: number }
  | { readonly kind: 'failed' | 'skipped' | 'cancelled'; readonly error: SpendAlertDeliveryError; readonly status?: number }
  /**
   * Not an attempt: nothing was sent (a fault local to this replica, a
   * shutdown, a lease too short to start in), so the claim's attempt is given
   * back. The give-up age still bounds a row that is released forever.
   */
  | { readonly kind: 'release'; readonly delayMs: number };

export interface SpendAlertDeliveryQuery {
  readonly alertId?: string;
  readonly channelId?: string;
  /** Opaque; newest first, by store time and then id. */
  readonly cursor?: string;
  readonly limit: number;
}

export interface SpendAlertDeliveryPage {
  readonly deliveries: readonly SpendAlertDelivery[];
  readonly nextCursor?: string;
}

export interface SpendAlertPruneRequest {
  /** Alerts created before this go, with their deliveries and read state. */
  readonly alertsCreatedBefore: number;
  /** Marks whose window ended before this go. */
  readonly marksWindowEndedBefore: number;
  /** Every budget that still exists: a `total` window never ends, so its marks go only with their budget. */
  readonly liveBudgetIds: readonly string[];
  /**
   * A `total` mark of a budget not in `liveBudgetIds` goes only when it was
   * made before this: the list was read at some moment, and a budget created
   * since, with marks of its own, is missing from it. Give it a margin for a
   * store clock ahead of the caller's.
   */
  readonly orphanedMarksCreatedBefore: number;
  /** At most this many alerts, ended marks and orphaned `total` marks each. */
  readonly limit: number;
}

export interface SpendAlertStoreMeta {
  /** When the store was created (store clock): no window that ended before it is ever judged. */
  readonly installedAt: number;
}

export interface SpendAlertStore {
  readonly location: string;
  /**
   * One atomic write, all of it or none: insert the marks, and raise the
   * spend of those an alert announces again; create the alert as
   * `planSpendAlertCrossing` decides; insert its qualifying deliveries,
   * pending and due at once. Every row of one crossing carries one store time.
   */
  recordCrossing(draft: SpendAlertDraft): Promise<RecordCrossingResult>;
  /** Every mark at these window starts, in key order: a replica's cache of what is already marked. */
  marks(windowStarts: readonly number[]): Promise<readonly SpendAlertMark[]>;
  listAlerts(query: SpendAlertListQuery): Promise<SpendAlertPage>;
  /** The named alerts as the reader reads them, newest first; ids of alerts that do not exist (or were pruned) are left out. */
  getAlerts(query: SpendAlertGetQuery): Promise<readonly ReaderSpendAlert[]>;
  /** Idempotent; ids of alerts that do not exist (or were pruned) are ignored. Answers how many were newly read. */
  markRead(readerId: string, alertIds: readonly string[]): Promise<number>;
  /** Gives up stale rows of every kind, then claims due rows of `kinds`; concurrent callers get disjoint sets. */
  claimDeliveries(request: SpendAlertClaimRequest): Promise<SpendAlertClaim>;
  /** False, changing nothing, when the token no longer holds the row. */
  completeDelivery(claim: { readonly deliveryId: string; readonly token: string }, outcome: SpendAlertDeliveryOutcome): Promise<boolean>;
  listDeliveries(query: SpendAlertDeliveryQuery): Promise<SpendAlertDeliveryPage>;
  meta(): Promise<SpendAlertStoreMeta>;
  /** Batched and idempotent; answers how many alerts and marks it removed, so a caller repeats while that is positive. */
  prune(request: SpendAlertPruneRequest): Promise<number>;
  close(): Promise<void>;
}

/** The backend could not be reached, or is closed. Alert work stops for the pass; `/v1` never waits on it. */
export class SpendAlertStoreUnavailableError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message);
    this.name = 'SpendAlertStoreUnavailableError';
    if (options?.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}
