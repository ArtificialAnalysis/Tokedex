// The spend-alert inbox under `/control/v1`: the alerts a reader may see,
// newest first, how many of them are unread, and marking them read.
//
// Rows come from the alert store, narrowed first by `alertPrefilter` and then
// judged one by one (`alertVisible`), as the reader's grants say now. A read
// judges at most a few thousand rows over a bounded number of store calls,
// letting requests in between them, so a reader who may see few alerts pages
// on: a page can come back short, or empty, with a cursor that goes on from
// where the scan stopped, however many rows they may not see it walked past.
// A cursor is sealed (AES-256-GCM under a subkey of the verifier root, bound
// to its reader and to whether it walks every alert or only unread ones), so
// it never says when an alert the reader may not see was raised, and opens
// only for the reader and kind of walk it was issued to, on any replica. One
// position always seals alike, so a page read again offers the same cursor.
//
// Read state is per reader: a person's sessions and personal tokens share
// theirs, a service key has its own, and the master key's sessions share one.
// An alert older than thirty days reads as read, and so does one its budget
// does not tell the reader of (`alertToldTo`): its admins, its person, both or
// neither, as the budget says now. The unread count is what the
// dashboard's badge polls, on a passive row, so its handler reads the
// principal from the gate's decision and never resolves the session again;
// it counts to a hundred. Only `POST /alerts/read` writes, and only read
// state for alerts the reader may see now: ids it may not see, or that do not
// exist, are ignored alike, so the answer tells nothing about them. Marking
// every unread alert is bounded the same way: a call marks the newest of them
// up to `MARK_ALL_LIMIT`, says whether more may remain, and goes on after the
// cursor it answers with: after the last unread alert it reached, or where
// its scan stopped.

import { createCipheriv, createDecipheriv, createHmac, hkdfSync } from 'node:crypto';
import type { Context, Hono } from 'hono';
import type { AlertReadView, AlertUnreadView, AlertView as DashboardAlertView } from '@tokedex/gateway-dashboard/user-management';
import {
  SpendAlertStoreUnavailableError,
  decodeSpendAlertCursor,
  encodeSpendAlertCursor,
  type ReaderSpendAlert,
  type SpendAlertPrefilter,
  type SpendAlertStore,
} from '@tokedex/ports';
import {
  AccessApiError,
  RAW_MONEY,
  describeError,
  invalid,
  isEntityId,
  iso,
  isoOrNull,
  jsonBody,
  moneyOf,
  onlyFields,
  send,
  type BudgetTarget,
  type Money,
} from '../contract/index.js';
import { gateDecision } from '../control-gate.js';
import type { AccessService } from '../service.js';
import type { AccessModel } from '../snapshot-builder.js';
import { percentOf } from '../../limits/budget-evaluation.js';
import { alertLinks } from './links.js';
import { alertPrefilter, alertRecipientsIn, alertToldTo, alertVisible, readerIdOf, readerOf, type AlertReader } from './visibility.js';

/** An alert older than this reads as read. */
export const UNREAD_HORIZON_MS = 30 * 86_400_000;
/** The unread count stops here (`capped`). */
export const UNREAD_COUNT_CAP = 100;
/** Most stored rows one read judges. */
export const INBOX_SCAN_LIMIT = 2_000;
/**
 * Most store calls one read makes. A store may answer a call short after
 * walking a bounded number of rows (the embedded one does, so its walk never
 * holds the event loop long); requests run in between calls.
 */
export const INBOX_STORE_CALLS = 40;
/**
 * Most unread alerts `{ all: true }` marks in one call. Its reply says
 * whether more may remain (`more`) and, when it does, where the next call
 * goes on (`nextCursor`): after the last unread alert it reached, even when
 * another session of the reader's marked them first, or where its scan
 * stopped.
 */
export const MARK_ALL_LIMIT = 5_000;
export const MARK_READ_IDS_MAX = 200;

const DEFAULT_PAGE = 50;
const MAX_PAGE = 100;
const STORE_PAGE = 200;
/** Ids one store write marks; the store takes up to a thousand. */
const MARK_BATCH = 500;

/**
 * A visible alert, built to the shape the dashboard reads it as
 * (`@tokedex/gateway-dashboard/user-management`, where its fields are
 * described), with its money in the control plane's own form.
 */
export interface AlertView extends DashboardAlertView {
  readonly object: 'spend_alert';
  readonly spent: Money;
  readonly budget: DashboardAlertView['budget'] & { readonly target: BudgetTarget; readonly limit: Money };
}

/** `capped`: the count is a floor, and there may be more. */
export interface AlertUnreadCountView extends AlertUnreadView {
  readonly object: 'alert_unread_count';
}

export interface AlertReadReplyView extends AlertReadView {
  readonly object: 'alert_read';
}

export interface SpendAlertInboxOptions {
  readonly service: AccessService;
  readonly store: SpendAlertStore;
  /** Seals the cursors the inbox issues (`inboxCursorKey`); read at the first one. */
  readonly cursorKey: () => InboxCursorKey;
  readonly now: () => number;
  readonly warn: (message: string) => void;
}

/** The subkeys inbox cursors are sealed with: every replica sharing the verifier root opens the others'. */
export interface InboxCursorKey {
  readonly seal: Buffer;
  /** Makes each cursor's IV from what it seals. */
  readonly iv: Buffer;
}

export function inboxCursorKey(root: string): InboxCursorKey {
  const derive = (purpose: string) => Buffer.from(hkdfSync('sha256', Buffer.from(root, 'hex'), Buffer.alloc(0), `tokedex/alerts/inbox-cursor/${purpose}/v1`, 32));
  return { seal: derive('seal'), iv: derive('iv') };
}

/**
 * Who a cursor is for, and which walk: one issued for unread alerts would skip
 * read ones if it went on a walk of every alert, and one issued for a
 * workspace would skip the others'.
 */
export interface InboxCursorBinding {
  readonly readerId: string;
  readonly unreadOnly: boolean;
  /** The workspace the walk is narrowed to; null for every workspace. */
  readonly workspaceId: string | null;
}

function bindingOf(binding: InboxCursorBinding): Buffer {
  return Buffer.from(`${binding.unreadOnly ? 'unread' : 'all'}\u0000${binding.workspaceId ?? ''}\u0000${binding.readerId}`, 'utf8');
}

/**
 * A store cursor as the reader is given it: sealed, and bound to them and the
 * walk. Its IV is a MAC of the binding and the position, so one position
 * always seals alike (a page read again offers the same cursor) and no two
 * share an IV.
 */
export function sealInboxCursor(key: InboxCursorKey, binding: InboxCursorBinding, cursor: string): string {
  const aad = bindingOf(binding);
  const iv = createHmac('sha256', key.iv).update(aad).update('\u0000').update(cursor, 'utf8').digest().subarray(0, 12);
  const cipher = createCipheriv('aes-256-gcm', key.seal, iv);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(cursor, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** The store cursor a sealed one holds, or undefined when an inbox under this key did not issue it for this reader and walk, or it was altered. */
export function openInboxCursor(key: InboxCursorKey, binding: InboxCursorBinding, sealed: string): string | undefined {
  try {
    const raw = Buffer.from(sealed, 'base64url');
    if (raw.length < 29 || raw.toString('base64url') !== sealed) return undefined;
    const decipher = createDecipheriv('aes-256-gcm', key.seal, raw.subarray(0, 12));
    decipher.setAAD(bindingOf(binding));
    decipher.setAuthTag(raw.subarray(12, 28));
    const cursor = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    decodeSpendAlertCursor(cursor);
    return cursor;
  } catch {
    return undefined;
  }
}

/** A list's `limit`: absent, the default page; otherwise a whole number up to the largest page. */
export function pageLimit(raw: string | null): number {
  if (raw === null) return DEFAULT_PAGE;
  const value = /^\d{1,3}$/.test(raw) ? Number(raw) : 0;
  if (value < 1 || value > MAX_PAGE) throw invalid('limit', `limit is a whole number from 1 to ${MAX_PAGE}`);
  return value;
}

/** An alert store that cannot be reached, as a route answers it (warned about); anything else as it was thrown. */
export function alertStoreError(error: unknown, warn: (message: string) => void): unknown {
  if (!(error instanceof SpendAlertStoreUnavailableError)) return error;
  warn(`[tokedex] spend alerts: the alert store could not be read: ${describeError(error)}`);
  return Object.assign(new AccessApiError('alert_store_unavailable', 'the spend-alert store could not be read'), { cause: error });
}

function alertIdsOf(raw: unknown): ReadonlySet<string> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MARK_READ_IDS_MAX) throw invalid('alertIds', `alertIds is a list of 1 to ${MARK_READ_IDS_MAX} alert ids`);
  raw.forEach((id: unknown, index) => {
    if (typeof id !== 'string' || !isEntityId('alr', id)) throw invalid(`alertIds[${index}]`, `alertIds[${index}] is an alert id (alr_…)`);
  });
  return new Set(raw as string[]);
}

function money(nanoUsd: number): Money {
  return moneyOf(nanoUsd, RAW_MONEY)!;
}

/**
 * A visible alert as a reader is shown it. The reader was judged against the
 * workspace and key holder the alert was raised for, so a workspace is named
 * as it is now, and a key only while it is still where it was: one moved to
 * another workspace or holder since keeps the name it had, never showing the
 * reader a name chosen where they may not look.
 */
export function alertView(alert: ReaderSpendAlert, reader: AlertReader, model: AccessModel, budgets: ReadonlySet<string>): AlertView {
  const { scope, subject } = alert;
  const workspaceName = (id: string): string | null => model.snapshot.workspaces.workspaces.get(id)?.name ?? (id === subject.workspaceId ? subject.names.workspace : null);
  let affected: AlertView['affected'];
  if (scope.kind === 'key') {
    const workspace = subject.workspaceId === null ? null : { id: subject.workspaceId, name: workspaceName(subject.workspaceId) };
    const record = model.records.get(scope.id);
    const unmoved = record !== undefined && record.owner.workspaceId === subject.workspaceId && record.owner.userId === subject.keyOwnerUserId;
    affected = { kind: 'key', id: scope.id, name: unmoved ? record.name : subject.names.key, workspace };
  } else if (scope.kind === 'workspace') {
    const name = workspaceName(scope.id);
    affected = { kind: 'workspace', id: scope.id, name, workspace: { id: scope.id, name } };
  } else if ((scope.kind === 'user' || scope.kind === 'member') && subject.keyOwnerUserId !== null) {
    const workspace = subject.workspaceId === null ? null : { id: subject.workspaceId, name: workspaceName(subject.workspaceId) };
    const name = model.identity.users.get(subject.keyOwnerUserId)?.displayName ?? subject.names.person ?? null;
    affected = { kind: 'person', id: subject.keyOwnerUserId, name, workspace };
  } else if (scope.kind === 'model' && subject.target.kind === 'model' && typeof subject.target['id'] === 'string') {
    const workspace = subject.workspaceId === null ? null : { id: subject.workspaceId, name: workspaceName(subject.workspaceId) };
    affected = { kind: 'model', id: subject.target['id'], name: subject.target['id'], workspace };
  } else {
    affected = { kind: 'org', id: scope.id, name: null, workspace: null };
  }
  return {
    object: 'spend_alert',
    id: alert.alertId,
    createdAt: iso(alert.createdAt),
    observedAt: iso(alert.observedAt),
    read: !alert.unread,
    threshold: alert.threshold,
    crossed: alert.crossed,
    percent: percentOf(alert.spentNanoUsd, alert.limitNanoUsd),
    exhausted: alert.exhausted,
    spent: money(alert.spentNanoUsd),
    period: alert.window === 'total' ? { start: null, end: null } : { start: iso(alert.windowStart), end: isoOrNull(alert.windowEnd) },
    budget: {
      id: alert.budgetId,
      window: alert.window,
      target: subject.target as unknown as BudgetTarget,
      appliesVia: subject.appliesVia,
      limit: money(alert.limitNanoUsd),
      thresholds: alert.budgetThresholds,
      exists: budgets.has(alert.budgetId),
    },
    affected,
    links: alertLinks(alert, reader),
  };
}

interface Scan {
  /** The visible rows, in page order. */
  readonly rows: readonly ReaderSpendAlert[];
  /** The scan stopped at its limit before the store ran out: a count is only a floor. */
  readonly truncated: boolean;
  /** When it was truncated, the store cursor after the last row it examined, where the next read goes on. */
  readonly stoppedAt?: string;
}

/** The workspace an alert was raised in: a workspace budget's, its key's, or a person's or a model's within it; none for the organisation's. */
export function alertWorkspaceId(alert: Pick<ReaderSpendAlert, 'scope' | 'subject'>): string | null {
  if (alert.scope.kind === 'workspace') return alert.scope.id;
  if (alert.scope.kind === 'key' || alert.scope.kind === 'member' || alert.scope.kind === 'model') return alert.subject.workspaceId;
  return null;
}

/** `?workspaceId=`: narrows a walk to the alerts raised in one workspace. */
function workspaceFilter(raw: string | null): string | null {
  if (raw === null) return null;
  if (!isEntityId('ws', raw)) throw invalid('workspaceId', 'workspaceId is a workspace id (ws_…)');
  return raw;
}

/** The store cursor after an alert: where a read that goes on from it starts. */
function cursorAfter(alert: ReaderSpendAlert): string {
  return encodeSpendAlertCursor({ createdAt: alert.createdAt, id: alert.alertId });
}

export function registerSpendAlertInbox(app: Hono, options: SpendAlertInboxOptions): void {
  const { service, store, warn } = options;
  const clock = options.now;
  let key: InboxCursorKey | undefined;
  const cursorKey = (): InboxCursorKey => (key ??= options.cursorKey());
  const bindingFor = (c: Context, unreadOnly: boolean, workspaceId: string | null): InboxCursorBinding => ({ readerId: readerIdOf(gateDecision(c).principal), unreadOnly, workspaceId });

  /**
   * The reader's visible alerts after `cursor`, newest first, until `want`
   * are found, `examine` stored rows were judged or `INBOX_STORE_CALLS` calls
   * were made.
   */
  async function scan(c: Context, query: { readonly unreadOnly: boolean; readonly workspaceId: string | null; readonly cursor?: string; readonly want: number; readonly examine: number }): Promise<Scan> {
    const principal = gateDecision(c).principal;
    const reader = readerOf(principal);
    const readerId = readerIdOf(principal);
    const model = service.model();
    const now = clock();
    const prefilter: SpendAlertPrefilter | undefined = alertPrefilter(reader, model.snapshot.workspaces, now);
    const recipients = alertRecipientsIn(model);
    const rows: ReaderSpendAlert[] = [];
    let cursor = query.cursor;
    let examined = 0;
    try {
      for (let calls = 0; ; calls += 1) {
        const limit = Math.min(STORE_PAGE, query.examine - examined);
        if (limit <= 0 || calls === INBOX_STORE_CALLS) return { rows, truncated: true, ...(cursor === undefined ? {} : { stoppedAt: cursor }) };
        if (calls > 0) await new Promise((resolve) => setImmediate(resolve));
        const page = await store.listAlerts({
          readerId,
          ...(prefilter === undefined ? {} : { prefilter }),
          unreadOnly: query.unreadOnly,
          unreadHorizonMs: UNREAD_HORIZON_MS,
          ...(cursor === undefined ? {} : { cursor }),
          limit,
        });
        for (const stored of page.alerts) {
          examined += 1;
          if (!alertVisible(reader, stored, model, now)) continue;
          if (query.workspaceId !== null && alertWorkspaceId(stored) !== query.workspaceId) continue;
          // One its budget does not tell this reader of reads as read.
          const alert = stored.unread && !alertToldTo(reader, stored, recipients(stored)) ? { ...stored, unread: false } : stored;
          if (query.unreadOnly && !alert.unread) continue;
          rows.push(alert);
          if (rows.length >= query.want) return { rows, truncated: false };
        }
        if (page.nextCursor === undefined) return { rows, truncated: false };
        cursor = page.nextCursor;
      }
    } catch (error) {
      throw alertStoreError(error, warn);
    }
  }

  /** Of the named alerts, those the reader may see and has not read, looked up by id wherever they sit in the inbox. */
  async function unreadNamed(c: Context, alertIds: ReadonlySet<string>): Promise<readonly string[]> {
    const principal = gateDecision(c).principal;
    const reader = readerOf(principal);
    const model = service.model();
    const now = clock();
    let named: readonly ReaderSpendAlert[];
    try {
      named = await store.getAlerts({ readerId: readerIdOf(principal), alertIds: [...alertIds], unreadHorizonMs: UNREAD_HORIZON_MS });
    } catch (error) {
      throw alertStoreError(error, warn);
    }
    const recipients = alertRecipientsIn(model);
    return named.filter((alert) => alert.unread && alertVisible(reader, alert, model, now) && alertToldTo(reader, alert, recipients(alert))).map((alert) => alert.alertId);
  }

  /** The store cursor a reader's sealed one holds; refused when it is not one the inbox issued them for this walk. */
  function readCursor(c: Context, raw: string | null, unreadOnly: boolean, workspaceId: string | null): string | undefined {
    if (raw === null) return undefined;
    const cursor = openInboxCursor(cursorKey(), bindingFor(c, unreadOnly, workspaceId), raw);
    if (cursor === undefined) throw new AccessApiError('invalid_cursor', 'cursor is not one this list issued', { param: 'cursor' });
    return cursor;
  }

  /**
   * Where the next read goes on, sealed for the reader: after the last row
   * handed back when a row they may see follows it, or where the scan stopped
   * when it stopped short; none when the store ran out.
   */
  function nextCursor(c: Context, unreadOnly: boolean, workspaceId: string | null, found: Scan, last: ReaderSpendAlert | undefined, follows: boolean): { readonly nextCursor?: string } {
    const cursor = follows && last !== undefined ? cursorAfter(last) : found.truncated ? found.stoppedAt : undefined;
    return cursor === undefined ? {} : { nextCursor: sealInboxCursor(cursorKey(), bindingFor(c, unreadOnly, workspaceId), cursor) };
  }

  // Static paths first, so `/alerts/:alertId/deliveries` never shadows one.
  app.get('/alerts', async (c) => {
    const search = new URL(c.req.url).searchParams;
    const filter = search.get('filter') ?? 'all';
    if (filter !== 'all' && filter !== 'unread') throw invalid('filter', 'filter is unread or all');
    const limit = pageLimit(search.get('limit'));
    const unreadOnly = filter === 'unread';
    const workspaceId = workspaceFilter(search.get('workspaceId'));
    const cursor = readCursor(c, search.get('cursor'), unreadOnly, workspaceId);
    // One row past the page, so a next page is offered only when a row this
    // reader may see follows (or the scan stopped short of knowing).
    const found = await scan(c, { unreadOnly, workspaceId, ...(cursor === undefined ? {} : { cursor }), want: limit + 1, examine: INBOX_SCAN_LIMIT });
    const rows = found.rows.slice(0, limit);
    const reader = readerOf(gateDecision(c).principal);
    const model = service.model();
    const budgets = new Set(model.limitsRecords.budgets.map((budget) => budget.budgetId));
    return send(c, {
      object: 'list',
      data: rows.map((alert) => alertView(alert, reader, model, budgets)),
      ...nextCursor(c, unreadOnly, workspaceId, found, rows.at(-1), found.rows.length > limit),
    });
  });

  app.get('/alerts/unread-count', async (c) => {
    const workspaceId = workspaceFilter(new URL(c.req.url).searchParams.get('workspaceId'));
    const found = await scan(c, { unreadOnly: true, workspaceId, want: UNREAD_COUNT_CAP + 1, examine: INBOX_SCAN_LIMIT });
    const view: AlertUnreadCountView = {
      object: 'alert_unread_count',
      count: Math.min(found.rows.length, UNREAD_COUNT_CAP),
      capped: found.rows.length > UNREAD_COUNT_CAP || found.truncated,
    };
    return send(c, view);
  });

  app.post('/alerts/read', async (c) => {
    const body = await jsonBody(c);
    onlyFields(body, ['alertIds', 'all', 'cursor', 'workspaceId']);
    const all = body['all'];
    const ids = body['alertIds'];
    const after = body['cursor'];
    const rawWorkspace = body['workspaceId'];
    if ((all === undefined) === (ids === undefined)) throw invalid('alertIds', 'name the alerts to mark read (alertIds), or all: true');
    if (all !== undefined && all !== true) throw invalid('all', 'all is true, to mark every unread alert read');
    if (after !== undefined && (all !== true || typeof after !== 'string')) throw invalid('cursor', "cursor goes with all: true; pass back a reply's nextCursor");
    if (rawWorkspace !== undefined && (all !== true || typeof rawWorkspace !== 'string')) throw invalid('workspaceId', 'workspaceId goes with all: true, to mark one workspace\'s unread alerts read');
    const workspaceId = workspaceFilter(typeof rawWorkspace === 'string' ? rawWorkspace : null);
    const wanted = ids === undefined ? undefined : alertIdsOf(ids);
    const cursor = readCursor(c, typeof after === 'string' ? after : null, true, workspaceId);
    // Only what the reader may see and has not read: anything else is ignored, unknown ids alike.
    let matched: readonly string[];
    let more = false;
    let next: { readonly nextCursor?: string } = {};
    if (wanted === undefined) {
      // One past the batch, so `more` says an unread alert this reader may see follows (or the scan stopped short of knowing).
      const found = await scan(c, { unreadOnly: true, workspaceId, ...(cursor === undefined ? {} : { cursor }), want: MARK_ALL_LIMIT + 1, examine: MARK_ALL_LIMIT + 1 });
      const batch = found.rows.slice(0, MARK_ALL_LIMIT);
      matched = batch.map((alert) => alert.alertId);
      more = found.rows.length > MARK_ALL_LIMIT || found.truncated;
      next = nextCursor(c, true, workspaceId, found, batch.at(-1), found.rows.length > MARK_ALL_LIMIT);
    } else {
      matched = await unreadNamed(c, wanted);
    }
    const readerId = readerIdOf(gateDecision(c).principal);
    let marked = 0;
    try {
      for (let start = 0; start < matched.length; start += MARK_BATCH) {
        marked += await store.markRead(readerId, matched.slice(start, start + MARK_BATCH));
        // The embedded store writes synchronously: let requests in between.
        if (start + MARK_BATCH < matched.length) await new Promise((resolve) => setImmediate(resolve));
      }
    } catch (error) {
      throw alertStoreError(error, warn);
    }
    const view: AlertReadReplyView = { object: 'alert_read', marked, more, ...next };
    return send(c, view);
  });
}
