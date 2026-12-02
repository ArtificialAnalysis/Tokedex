// Spend alerts beside the control plane: the routes that read and configure
// them, and the background work that raises, delivers and prunes them.
//
// Composed once at boot by `createAccessControlPlane`, which reads this
// replica's environment first (`readSpendAlertsConfig`), so a malformed SMTP
// or interval setting refuses the boot rather than the first send. Nothing
// here runs on the inference path, and nothing runs at all until `start()`,
// which only the standalone runtime calls once it is listening: a test
// harness or an embedder that composes the control plane starts no timers,
// and drives a pass with `evaluateNow`, `settleUpNow` and `deliverNow`.
//
// Once started, every replica evaluates (every 15 s by default, the first a
// few seconds after it starts, then a settle-up pass after each while a
// window that just ended is still settling), delivers (every 5 s, and at once
// when it raises an alert) and prunes (hourly: alerts after 180 days, marks
// 35 days after their window ended, and lifetime marks of deleted budgets),
// each unless its interval is 0 on this replica. Every timer is unref'd.
//
// The senders are made here, once: a Slack sender, whose connection pool is
// opened on its first send, and on a replica with a mail server two email
// senders, which load nodemailer only on their first send: one for
// deliveries, as wide as the sends the dispatcher runs, and one of its own
// for test sends, so a test to a long list never makes a delivery wait. So
// is Add to Slack's client for slack.com, whose pool is opened on its first
// code exchange. `close()` stops the timers, lets the pass in flight end at
// its next group, hands back every row a send still holds and ends what every
// sender and that client have in flight, within five seconds; the standalone
// runtime awaits it before the stores close.

import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { isIP } from 'node:net';
import type { Hono } from 'hono';
import type { Dispatcher } from 'undici';
import type { KeyWrapper } from '@tokedex/credential-envelope';
import type { EnvSource } from '@tokedex/engine';
import type { SpendAlertStore, SpendStore } from '@tokedex/ports';
import { verifierRoot } from '../../auth/verifier-root.js';
import { createKekKeyWrapper } from '../../control-plane/kek-custody.js';
import { describeError } from '../contract/index.js';
import type { PublicUrl } from '../identity/http-guards.js';
import type { AccessService } from '../service.js';
import { BUDGET_KIND, LIMITS_NAMESPACE } from '../../limits/entities.js';
import type { SpendLedger } from '../../limits/ledger.js';
import { formatSpendAlertsLine, type SmtpConfig, type SpendAlertsConfig } from './config.js';
import { DELIVERY_CONCURRENCY, createSpendAlertDispatcher } from './dispatcher.js';
import { DEFAULT_EMAIL_TIMEOUTS, createEmailSender, senderDomain, type EmailTimeouts, type LoadMailer } from './email.js';
import { createSpendAlertEvaluator, type SpendAlertPassResult } from './evaluator.js';
import { inboxCursorKey, registerSpendAlertInbox } from './inbox.js';
import { registerSpendAlertRoutes } from './routes.js';
import { DEFAULT_SLACK_TIMEOUTS, createSlackSender, type SlackTimeouts } from './slack.js';
import { createSlackApiClient } from './slack-api.js';
import { registerSlackAppRoutes } from './slack-app-routes.js';
import { registerSlackInstallRoutes } from './slack-install-routes.js';

const DAY_MS = 86_400_000;
/** The first evaluation after `start()`, so a booting replica serves first. */
const FIRST_EVALUATION_MS = 5_000;
const FIRST_DELIVERY_MS = 1_000;
const FIRST_PRUNE_MS = 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;
export const ALERT_RETENTION_MS = 180 * DAY_MS;
/** How long marks are kept after their window ended: long past any settle-up. */
export const MARK_RETENTION_MS = 35 * DAY_MS;
const PRUNE_BATCH = 1_000;
const PRUNE_ROUNDS = 50;
/**
 * How far before the list of live budgets was read a lifetime mark of a
 * budget missing from it must be to go: a budget created since is missing
 * too, and a store's clock may run ahead of this replica's.
 */
const ORPHAN_MARGIN_MS = 60 * 60_000;
/** Connections test sends have to the mail server. */
const TEST_SEND_CONNECTIONS = 2;
const BUDGET_PAGE = 500;
/** The whole of `close()`, and the evaluator's share of it. */
const CLOSE_EVALUATOR_MS = 4_000;

export interface SpendAlertsOptions {
  /**
   * The key-encryption key alert secrets are sealed with: the standalone
   * runtime hands over the one credential custody uses, so a process holds
   * one. Absent, the environment's tier, made on first use, so an install
   * that never creates a Slack channel or connects a Slack app never makes a
   * key file for one.
   */
  readonly keyWrapper?: () => KeyWrapper;
  /** This replica on the alerts it raises and the deliveries it holds; `TOKEDEX_REPLICA_ID` in a shared deployment. */
  readonly replicaId?: string;
  /** Test seam: what Slack posts go through in place of the sender's own pool (a `MockAgent`); the caller closes it. */
  readonly slackDispatcher?: Dispatcher;
  /** Test seam: shorter Slack limits. */
  readonly slackTimeouts?: Partial<SlackTimeouts>;
  /** Test seam: what Add to Slack's code exchanges with slack.com go through in place of the client's own pool (a `MockAgent`); the caller closes it. */
  readonly slackApiDispatcher?: Dispatcher;
  /** Test seam: shorter limits for those exchanges. */
  readonly slackApiTimeouts?: Partial<SlackTimeouts>;
  /** Test seam: shorter SMTP limits. */
  readonly emailTimeouts?: Partial<EmailTimeouts>;
  /** Test seam: how nodemailer is loaded. */
  readonly loadMailer?: LoadMailer;
  /** Test seam: how long a test send may take. */
  readonly testSendCapMs?: number;
  /** Test seam: a delivery's lease, and how much of it a send must have left to start. */
  readonly lease?: { readonly leaseMs: number; readonly marginMs: number };
  /** Test seam: the backoff's spread. */
  readonly random?: () => number;
}

export interface SpendAlertsPlaneInput {
  readonly service: AccessService;
  readonly store: SpendAlertStore;
  /** The ledger the live passes read: the gate's own view. */
  readonly ledger: Pick<SpendLedger, 'spent' | 'health'>;
  /** The spend store settle-up passes read ended windows from. */
  readonly spend: Pick<SpendStore, 'changedSince'>;
  /** How far behind the store this replica's model may be (`AccessRuntime.propagationBoundMs`). */
  readonly propagationBoundMs: number;
  readonly config: SpendAlertsConfig;
  /** The environment the default key-encryption key is read from. */
  readonly env: EnvSource;
  /** `TOKEDEX_PUBLIC_URL`; undefined when unset. */
  readonly publicUrl: PublicUrl | undefined;
  readonly now: () => number;
  readonly warn: (message: string) => void;
  readonly options?: SpendAlertsOptions;
}

export interface SpendAlertsPlane {
  readonly config: SpendAlertsConfig;
  /** The routes, on the `/control/v1` app, after the limits routes. */
  register(app: Hono): void;
  /** The background work; the standalone runtime calls it once it listens. */
  start(): void;
  /** Stops what `start` began and ends every send in flight within five seconds; the standalone runtime awaits it before the stores close. */
  close(): Promise<void>;
  /** One live pass now. */
  evaluateNow(): Promise<SpendAlertPassResult>;
  /** One settle-up pass now. */
  settleUpNow(): Promise<SpendAlertPassResult>;
  /** Claims and sends until nothing is due; resolves with how many deliveries it completed. */
  deliverNow(): Promise<number>;
  /** One prune now; resolves with how many alerts and marks it removed. */
  pruneNow(): Promise<number>;
  /** The startup banner's line. */
  describe(): string;
}

/**
 * The name the mail server is greeted with: the public URL's host when it is
 * a name the world can know, else the sender's domain. Never this machine's
 * own host name, which says more about the deployment than a recipient's
 * server needs to know.
 */
export function ehloName(publicOrigin: string | null, smtp: SmtpConfig): string {
  if (publicOrigin !== null) {
    const host = new URL(publicOrigin).hostname;
    const local = host === 'localhost' || host.endsWith('.localhost');
    if (!local && isIP(host.replace(/^\[|\]$/gu, '')) === 0) return host;
  }
  return senderDomain(smtp);
}

function unrefd<T extends { unref?: () => unknown }>(timer: T): T {
  timer.unref?.();
  return timer;
}

export function createSpendAlertsPlane(input: SpendAlertsPlaneInput): SpendAlertsPlane {
  const { service, config, warn } = input;
  const options = input.options ?? {};
  const clock = input.now;
  /** The origin emails and Slack messages link to; null when unset. */
  const publicOrigin = input.publicUrl?.origin ?? null;
  const replicaId = options.replicaId ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  let wrapper: KeyWrapper | undefined;
  const keyWrapper = options.keyWrapper ?? ((): KeyWrapper => (wrapper ??= createKekKeyWrapper(input.env)));
  const shutdown = new AbortController();
  const slackTimeouts: SlackTimeouts = { ...DEFAULT_SLACK_TIMEOUTS, ...options.slackTimeouts };
  const emailTimeouts: EmailTimeouts = { ...DEFAULT_EMAIL_TIMEOUTS, ...options.emailTimeouts };
  const slack = createSlackSender({
    timeouts: slackTimeouts,
    now: clock,
    ...(options.slackDispatcher === undefined ? {} : { dispatcher: options.slackDispatcher }),
  });
  const slackApi = createSlackApiClient({
    warn,
    ...(options.slackApiTimeouts === undefined ? {} : { timeouts: options.slackApiTimeouts }),
    ...(options.slackApiDispatcher === undefined ? {} : { dispatcher: options.slackApiDispatcher }),
  });
  const emailSender = (maxConnections: number) => (config.smtp === null ? null : createEmailSender({
    smtp: config.smtp,
    maxConnections,
    ehloName: ehloName(publicOrigin, config.smtp),
    timeouts: emailTimeouts,
    ...(options.loadMailer === undefined ? {} : { loadMailer: options.loadMailer }),
  }));
  const email = emailSender(DELIVERY_CONCURRENCY);
  const testEmail = emailSender(TEST_SEND_CONNECTIONS);
  let started = false;
  let closing: Promise<void> | undefined;
  const timers: NodeJS.Timeout[] = [];
  const delivering = config.deliveryIntervalMs > 0;

  const dispatcher = createSpendAlertDispatcher({
    service,
    store: input.store,
    keyWrapper,
    slack,
    email,
    owner: replicaId,
    publicOrigin,
    propagationBoundMs: input.propagationBoundMs,
    sendCapMs: { slack: slackTimeouts.totalMs, email: emailTimeouts.sendMs },
    ...(options.lease === undefined ? {} : { leaseMs: options.lease.leaseMs, leaseMarginMs: options.lease.marginMs }),
    ...(options.random === undefined ? {} : { random: options.random }),
    now: clock,
    warn,
  });
  const evaluator = createSpendAlertEvaluator({
    service,
    store: input.store,
    ledger: input.ledger,
    spend: input.spend,
    replicaId,
    now: clock,
    warn,
    // Sent at once by a replica that delivers; otherwise by one that does, on its own timer.
    onAlert: () => {
      if (started && delivering && closing === undefined) dispatcher.kick();
    },
  });

  /** Every budget the access store holds now: a lifetime mark outlives only a deleted budget. */
  async function liveBudgetIds(): Promise<readonly string[]> {
    const ids: string[] = [];
    let afterId: string | undefined;
    for (;;) {
      const page = await service.store.listEntities(LIMITS_NAMESPACE, BUDGET_KIND, { limit: BUDGET_PAGE, ...(afterId === undefined ? {} : { afterId }) });
      ids.push(...page.map((entity) => entity.id));
      if (page.length < BUDGET_PAGE) return ids;
      afterId = page[page.length - 1]!.id;
    }
  }

  let pruneWarned = false;
  async function prune(): Promise<number> {
    const now = clock();
    let removed = 0;
    try {
      // Read from the store, not this replica's model, which may not have a
      // budget created a moment ago; one created after this read is spared by
      // the cutoff, whatever it marks while the prune runs.
      const budgets = await liveBudgetIds();
      for (let round = 0; round < PRUNE_ROUNDS && closing === undefined; round += 1) {
        const batch = await input.store.prune({
          alertsCreatedBefore: now - ALERT_RETENTION_MS,
          marksWindowEndedBefore: now - MARK_RETENTION_MS,
          liveBudgetIds: budgets,
          orphanedMarksCreatedBefore: Math.max(0, now - ORPHAN_MARGIN_MS),
          limit: PRUNE_BATCH,
        });
        removed += batch;
        if (batch === 0) break;
        // The embedded store deletes synchronously: let requests in between.
        await new Promise((resolve) => setImmediate(resolve));
      }
      pruneWarned = false;
    } catch (error) {
      if (!pruneWarned) warn(`[tokedex] spend alerts: old alerts could not be pruned; trying again within the hour: ${describeError(error)}`);
      pruneWarned = true;
    }
    return removed;
  }

  /** A timer's pass: skipped while one runs, and never a rejection. */
  async function tick(): Promise<void> {
    if (evaluator.busy() || closing !== undefined) return;
    await evaluator.evaluate();
    if (closing === undefined) await evaluator.settleUp();
  }

  return {
    config,
    register(app) {
      registerSpendAlertInbox(app, { service, store: input.store, cursorKey: () => inboxCursorKey(verifierRoot(input.env)), now: clock, warn });
      registerSpendAlertRoutes(app, {
        service,
        store: input.store,
        config,
        publicUrl: input.publicUrl,
        keyWrapper,
        slack,
        email: testEmail,
        shutdown: shutdown.signal,
        ...(options.testSendCapMs === undefined ? {} : { testSendCapMs: options.testSendCapMs }),
        now: clock,
        warn,
      });
      registerSlackAppRoutes(app, { service, publicUrl: input.publicUrl, keyWrapper, now: clock, warn });
      registerSlackInstallRoutes(app, { service, publicUrl: input.publicUrl, keyWrapper, slackApi, now: clock, warn });
    },
    start() {
      if (started || closing !== undefined) return;
      started = true;
      // A replica without a mail server sends no email, whatever channels say:
      // said once here, where the operator reads the boot.
      const count = service.model().limitsRecords.alertChannels.filter((channel) => channel.kind === 'email' && channel.enabled).length;
      if (count > 0 && config.smtp === null && delivering) {
        warn(`[tokedex] spend alerts: ${count} email channel${count === 1 ? '' : 's'} ${count === 1 ? 'is' : 'are'} enabled, but TOKEDEX_SMTP_* is not set on this replica, so it sends none of their email`);
      }
      const evaluating = config.evaluateIntervalMs > 0;
      const run = (): void => {
        void tick().catch((error: unknown) => warn(`[tokedex] spend alerts: an evaluation pass failed: ${describeError(error)}`));
      };
      if (evaluating) {
        timers.push(unrefd(setTimeout(run, Math.min(FIRST_EVALUATION_MS, config.evaluateIntervalMs))));
        timers.push(unrefd(setInterval(run, config.evaluateIntervalMs)));
      }
      if (delivering) {
        timers.push(unrefd(setTimeout(() => dispatcher.kick(), FIRST_DELIVERY_MS)));
        timers.push(unrefd(setInterval(() => dispatcher.kick(), config.deliveryIntervalMs)));
      }
      if (evaluating || delivering) {
        const pruneNow = (): void => void prune();
        timers.push(unrefd(setTimeout(pruneNow, FIRST_PRUNE_MS)));
        timers.push(unrefd(setInterval(pruneNow, PRUNE_EVERY_MS)));
      }
    },
    close() {
      closing ??= (async () => {
        for (const timer of timers) clearTimeout(timer);
        shutdown.abort();
        // Both end within four seconds; the senders close after, so a send in flight is handed back first.
        await Promise.all([evaluator.close(CLOSE_EVALUATOR_MS), dispatcher.close()]);
        await Promise.allSettled([slack.close(), slackApi.close(), email?.close(), testEmail?.close()]);
      })();
      return closing;
    },
    evaluateNow: () => evaluator.evaluate(),
    settleUpNow: () => evaluator.settleUp(),
    deliverNow: () => dispatcher.deliverNow(),
    pruneNow: () => prune(),
    describe: () => formatSpendAlertsLine(config, { addToSlack: input.publicUrl?.https === true }),
  };
}
