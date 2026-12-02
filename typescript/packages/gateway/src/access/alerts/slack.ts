// Where a Slack channel may send, and the send itself.
//
// A Slack channel is one Slack incoming webhook: an administrator adds one to
// a Slack app ("Incoming Webhooks", then "Add New Webhook to Workspace", and
// a Slack channel to post to) and pastes its URL here, or picks the Slack
// channel in Slack through Add to Slack, and Slack hands the gateway the URL
// (`slack-api.ts`). Either way the URL is the only Slack credential a channel
// keeps, and the whole of it, since anyone who holds it can post to that
// Slack channel. So it is sealed, never shown, not even in part, and a
// refusal here names the field and the rule it broke, never the URL. The bot
// token Slack also answers Add to Slack with is dropped unread; the Slack
// app's Client Secret is sealed as a URL is. Everyone who collaborates on
// that app in Slack can see the URLs of the channels added through it, there.
//
// It must be one of Slack's own: https on `hooks.slack.com` (or GovSlack's
// `hooks.slack-gov.com`), with Slack's `/services/…/…/…` path and nothing
// else. It is judged when it is written and again before every send. The
// host is Slack's, fixed and public, so there is no private network to guard
// and no setting that opens one.
//
// A send is one POST of a Block Kit message through a connection pool of the
// sender's own, passed explicitly so no environment proxy is used. It never
// follows a redirect and never reads the reply's body: only its status
// decides the result, so nothing Slack says reaches a log or the store.

import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { invalid } from '../contract/index.js';
import type { SlackMessage } from './payload.js';
import { abortedResult, failedResult, retryResult, type TransportResult } from './transport.js';

export const SLACK_WEBHOOK_URL_MAX = 512;
/** Slack's incoming-webhook hosts: Slack's own, and GovSlack's. */
export const SLACK_WEBHOOK_HOSTS: readonly string[] = ['hooks.slack.com', 'hooks.slack-gov.com'];

const PRINTABLE_ASCII = /^[\x21-\x7e]+$/u;
const SLACK_WEBHOOK_PATH = /^\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+$/u;

/**
 * The URL as written, once it passed every check; throws `validation_failed`
 * on `url`, with a message that never repeats it.
 */
export function parseSlackWebhookUrl(raw: unknown): string {
  const refuse = (why: string): never => {
    throw invalid('url', `url ${why}`);
  };
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > SLACK_WEBHOOK_URL_MAX || !PRINTABLE_ASCII.test(raw)) {
    refuse(`must be a Slack incoming webhook URL of at most ${SLACK_WEBHOOK_URL_MAX} printable ASCII characters`);
  }
  const text = raw as string;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return refuse('must be an absolute URL');
  }
  if (url.protocol !== 'https:') refuse('must use https');
  if (url.username !== '' || url.password !== '') refuse('must not carry a user name or password');
  if (!SLACK_WEBHOOK_HOSTS.includes(url.hostname)) refuse(`must be a Slack incoming webhook URL, on ${SLACK_WEBHOOK_HOSTS.join(' or ')}`);
  // `URL` drops a default port, so the authority as written is read too.
  if (url.port !== '' || /^[a-z]+:\/\/[^/?#]*:/iu.test(text)) refuse('must not carry a port');
  if (url.search !== '' || text.includes('?')) refuse('must not carry a query');
  if (url.hash !== '' || text.includes('#')) refuse('must not carry a fragment');
  // As Slack gives it: nothing `URL` would rewrite (case, dot segments, a backslash) and Slack's own path.
  if (text !== `https://${url.hostname}${url.pathname}` || !SLACK_WEBHOOK_PATH.test(url.pathname)) {
    refuse(`must be written as Slack gives it: https://${url.hostname}/services/ and three parts of letters and digits`);
  }
  return text;
}

// ── Sending ──────────────────────────────────────────────────────────────────

export const SLACK_USER_AGENT = 'tokedex-gateway';

/** Slack's limits: for a send, and for Add to Slack's code exchange with slack.com (`slack-api.ts`). */
export interface SlackTimeouts {
  /** To open the connection, TLS included. */
  readonly connectMs: number;
  /** From the request to the reply's status line and headers. */
  readonly headersMs: number;
  /** Between chunks of a reply's body: a send never reads it, so there this only bounds a pool's cleanup. */
  readonly bodyMs: number;
  /** The whole send or exchange, whatever it waits on. */
  readonly totalMs: number;
}

export const DEFAULT_SLACK_TIMEOUTS: SlackTimeouts = Object.freeze({ connectMs: 5_000, headersMs: 10_000, bodyMs: 10_000, totalMs: 15_000 });

/** Connections to each Slack host: a replica's sends, and test sends beside them. */
const CONNECTIONS = 8;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1_000;

export interface SlackPost {
  /** The URL as sealed, opened just now for this send. */
  readonly url: string;
  readonly message: SlackMessage;
  /** Ends the send early: a caller's own limit, or a shutdown. */
  readonly signal?: AbortSignal;
}

export interface SlackSenderOptions {
  readonly timeouts?: Partial<SlackTimeouts>;
  /** For `Retry-After` given as a date. */
  readonly now?: () => number;
  /** Test seam: what a send goes through in place of the sender's own pool (a `MockAgent`); the caller closes it. */
  readonly dispatcher?: Dispatcher;
}

export interface SlackSender {
  send(post: SlackPost): Promise<TransportResult>;
  /** Ends every connection and every send in flight; later sends report `aborted`. */
  close(): Promise<void>;
}

/**
 * What a reply's status means: 2xx sent; a redirect is refused; 404 and 410
 * are how Slack says the webhook was removed or its channel archived or
 * deleted (`http_gone`); 408, 425, 429 and 5xx are worth another attempt,
 * after the reply's `Retry-After` when it gives one; any other 4xx is an
 * answer another attempt would get again.
 */
export function slackStatusResult(status: number, retryAfter: string | null, now: number): TransportResult {
  if (status >= 200 && status < 300) return { kind: 'sent', status };
  if (status >= 300 && status < 400) return failedResult('redirect_refused', status);
  if (status === 404 || status === 410) return failedResult('http_gone', status);
  if (status === 429 || status === 408 || status === 425 || status >= 500) {
    const wait = retryAfterMs(retryAfter, now);
    return retryResult(status === 429 ? 'http_throttled' : 'http_unavailable', status, wait);
  }
  return failedResult('http_rejected', status);
}

// An HTTP date as servers send it now (IMF-fixdate); `Date.parse` alone would take almost anything for one.
const HTTP_DATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u;

/** `Retry-After` as delay-seconds or an HTTP date, at most a day; undefined when absent or unreadable. */
export function retryAfterMs(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  let wait: number;
  if (/^\d{1,10}$/u.test(text)) {
    wait = Number(text) * 1_000;
  } else if (HTTP_DATE.test(text)) {
    wait = Date.parse(text) - now;
  } else {
    return undefined;
  }
  return Number.isFinite(wait) ? Math.min(Math.max(0, wait), MAX_RETRY_AFTER_MS) : undefined;
}

// What a lookup fails with: Node reports a name that does not exist as ENOTFOUND, and getaddrinfo's other failures as EAI_*.
const DNS_CODES = new Set(['ENOTFOUND']);
const TIMEOUT_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ETIMEDOUT']);
const TLS_CODES = /^(CERT_|ERR_TLS_|ERR_SSL_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT_IN_CHAIN$|UNABLE_TO_|HOSTNAME_MISMATCH$|EPROTO$)/u;

/** The first `code` down an error's cause chain. */
export function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** What a send that got no reply means, by the code of what stopped it; never by its message, which can name the address. */
export function slackErrorResult(error: unknown): TransportResult {
  const code = errorCode(error);
  if (code !== undefined && (DNS_CODES.has(code) || code.startsWith('EAI_'))) return retryResult('dns');
  if (code !== undefined && TIMEOUT_CODES.has(code)) return retryResult('timeout');
  if (code !== undefined && TLS_CODES.test(code)) return retryResult('tls');
  return retryResult('connect');
}

export function createSlackSender(options: SlackSenderOptions = {}): SlackSender {
  const timeouts: SlackTimeouts = { ...DEFAULT_SLACK_TIMEOUTS, ...options.timeouts };
  const now = options.now ?? Date.now;
  const shutdown = new AbortController();
  /** Made on the first send, so a gateway with no Slack channel opens no pool. */
  let pool: Agent | undefined;

  function dispatcher(): Dispatcher {
    if (options.dispatcher !== undefined) return options.dispatcher;
    pool ??= new Agent({
      connect: { timeout: timeouts.connectMs },
      headersTimeout: timeouts.headersMs,
      bodyTimeout: timeouts.bodyMs,
      maxResponseSize: MAX_RESPONSE_BYTES,
      connections: CONNECTIONS,
    });
    return pool;
  }

  return {
    async send(post) {
      if (shutdown.signal.aborted) return retryResult('aborted');
      // Judged again at every send: a URL stored by another build may not pass this one's rules.
      try {
        parseSlackWebhookUrl(post.url);
      } catch {
        return failedResult('destination_refused');
      }
      const signal = AbortSignal.any([AbortSignal.timeout(timeouts.totalMs), shutdown.signal, ...(post.signal === undefined ? [] : [post.signal])]);
      let response: Awaited<ReturnType<typeof undiciFetch>>;
      try {
        response = await undiciFetch(post.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8', 'user-agent': SLACK_USER_AGENT },
          body: JSON.stringify(post.message),
          redirect: 'manual',
          dispatcher: dispatcher(),
          signal,
        });
      } catch (error) {
        return signal.aborted ? abortedResult(signal) : slackErrorResult(error);
      }
      // Never read: what Slack says goes nowhere.
      await response.body?.cancel().catch(() => undefined);
      return slackStatusResult(response.status, response.headers.get('retry-after'), now());
    },
    async close() {
      shutdown.abort();
      const held = pool;
      pool = undefined;
      await held?.destroy().catch(() => undefined);
    },
  };
}
