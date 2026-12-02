// Test doubles for spend-alert delivery: Slack's incoming-webhook hosts, and
// slack.com where Add to Slack redeems its code, mocked in-process so nothing
// reaches the network, recording what each post carried and answering as a
// test tells it to; and an SMTP server on loopback that speaks just enough of
// the protocol to take, refuse or ignore a message.

import { once } from 'node:events';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { MockAgent } from 'undici';
import type { SlackMessage } from './payload.js';
import { SLACK_WEBHOOK_HOSTS } from './slack.js';
import { SLACK_API_HOST } from './slack-api.js';

// ── Slack ────────────────────────────────────────────────────────────────────

/** A URL of the shape Slack issues: what a test channel is created with. */
export function slackHookUrl(tail = 'canaryHookSecret', host = 'hooks.slack.com'): string {
  return `https://${host}/services/T0000CANARY/B0000CANARY/${tail}`;
}

export interface ReceivedSlackPost {
  /** `https://hooks.slack.com` or GovSlack's, or `https://slack.com`. */
  readonly origin: string;
  /** `/services/…` or `/api/oauth.v2.access`, as posted to. */
  readonly path: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** `hang`: take the post and never answer; `after`: answer once it settles, as a slow server would. */
export type SlackReply =
  | { readonly status: number; readonly headers?: Readonly<Record<string, string>>; readonly body?: string; readonly after?: Promise<unknown> }
  | 'hang';

export interface SlackMock {
  /** What the alerts send through in place of their own pool (`slackDispatcher`, `slackApiDispatcher`); it never opens a connection. */
  readonly dispatcher: MockAgent;
  readonly received: ReceivedSlackPost[];
  /** How each post is answered; as Slack answers one that worked, unless a test says otherwise. */
  respond: (post: ReceivedSlackPost) => SlackReply;
  close(): Promise<void>;
}

/** A post's message, parsed. */
export function slackMessageOf(post: ReceivedSlackPost): SlackMessage {
  return JSON.parse(post.body) as SlackMessage;
}

/** How long a hanging reply holds out: longer than any send waits. */
const HANG_MS = 120_000;

function headersOf(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  const pairs: [string, string][] = Array.isArray(raw)
    ? Array.from({ length: raw.length / 2 }, (_, index) => [String(raw[index * 2]), String(raw[index * 2 + 1])])
    : typeof (raw as Headers).entries === 'function' ? [...(raw as Headers).entries()] : Object.entries(raw as Record<string, string>);
  return Object.fromEntries(pairs.map(([name, value]) => [name.toLowerCase(), value]));
}

function bodyOf(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw).toString('utf8');
  return raw === undefined || raw === null ? '' : String(raw);
}

/**
 * What `oauth.v2.access` answers an app granted the bot scopes Add to Slack
 * asks for (`SLACK_BOT_SCOPES`): the webhook, and beside it a bot token, a
 * user and the Slack workspace's id and a configuration URL, which carry the
 * webhook URL's T and B parts.
 */
export function slackOauthAccess(webhookUrl = slackHookUrl(), botToken = 'xoxb-0000-canaryBotToken'): Record<string, unknown> {
  return {
    ok: true,
    app_id: 'A0CANARYAPP',
    authed_user: { id: 'U0CANARY', scope: '', token_type: 'user' },
    scope: 'incoming-webhook,team:read',
    token_type: 'bot',
    access_token: botToken,
    bot_user_id: 'U0CANARYBOT',
    team: { id: 'T0000CANARY', name: 'Canary Team' },
    enterprise: null,
    is_enterprise_install: false,
    incoming_webhook: { channel: '#alerts', channel_id: 'C0CANARY', configuration_url: 'https://canary.slack.com/services/B0000CANARY', url: webhookUrl },
  };
}

/** A JSON reply, as Slack's Web API sends one. */
export function slackJsonReply(body: unknown, status = 200): SlackReply {
  return { status, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) };
}

/** Slack's incoming-webhook hosts, answering `200 ok` as Slack answers a post it took. */
export function startSlackMock(): SlackMock {
  return mockSlackOrigins(SLACK_WEBHOOK_HOSTS.map((host) => `https://${host}`), () => ({ status: 200, body: 'ok' }));
}

/** slack.com, answering a code exchange with `slackOauthAccess()`. */
export function startSlackApiMock(): SlackMock {
  return mockSlackOrigins([`https://${SLACK_API_HOST}`], () => slackJsonReply(slackOauthAccess()));
}

function mockSlackOrigins(origins: readonly string[], respond: SlackMock['respond']): SlackMock {
  const received: ReceivedSlackPost[] = [];
  const dispatcher = new MockAgent();
  // A post the mock does not take fails as a connection would, rather than reaching out.
  dispatcher.disableNetConnect();
  const mock = { respond } as { respond: SlackMock['respond'] };
  // A hanging reply holds a timer, as a real connection would hold its socket:
  // the send's own time limits do not keep the process alive.
  const hanging = new Set<NodeJS.Timeout>();
  const hang = (): Promise<string> => new Promise((resolve) => {
    const timer = setTimeout(() => {
      hanging.delete(timer);
      resolve('');
    }, HANG_MS);
    hanging.add(timer);
  });
  for (const origin of origins) {
    dispatcher.get(origin).intercept({ path: () => true, method: () => true }).reply((options) => {
      const post: ReceivedSlackPost = { origin, path: options.path, method: options.method, headers: headersOf(options.headers), body: bodyOf(options.body) };
      received.push(post);
      const reply = mock.respond(post);
      if (reply === 'hang') {
        // A reply that comes only once the mock closes: undici waits on it until the send is aborted.
        return { statusCode: 200, data: hang as unknown as string };
      }
      const body = reply.body ?? '';
      const { after } = reply;
      // A reply undici waits on until it settles, as it waits on a hanging one.
      const data = after === undefined ? body : ((() => after.then(() => body)) as unknown as string);
      return { statusCode: reply.status, data, responseOptions: { headers: { ...reply.headers } } };
    }).persist();
  }
  return Object.assign(mock, {
    dispatcher,
    received,
    close: async () => {
      for (const timer of hanging) clearTimeout(timer);
      hanging.clear();
      await dispatcher.close();
    },
  });
}

// ── SMTP ─────────────────────────────────────────────────────────────────────

export interface StubSmtpMessage {
  /** The name the client greeted with. */
  readonly ehlo: string;
  readonly from: string;
  /** Recipients it accepted. */
  readonly to: readonly string[];
  /** The message as sent, headers and body. */
  readonly data: string;
}

export interface StubSmtpOptions {
  /** The credentials it accepts; it offers AUTH only with them, and refuses others with a 535 that quotes them back. */
  readonly credentials?: { readonly user: string; readonly pass: string };
  /** Its reply to each `RCPT TO`; `250 2.1.5 ok` by default. */
  readonly rcpt?: (address: string) => string;
  /** Accept connections and never say a word. */
  readonly silent?: boolean;
}

export interface StubSmtp {
  readonly port: number;
  readonly messages: StubSmtpMessage[];
  /** Everything clients sent it, AUTH lines included, for asserting what reached the server. */
  readonly transcript: string[];
  close(): Promise<void>;
}

function addressIn(line: string): string {
  return /<([^>]*)>/u.exec(line)?.[1] ?? '';
}

export async function startStubSmtp(options: StubSmtpOptions = {}): Promise<StubSmtp> {
  const messages: StubSmtpMessage[] = [];
  const transcript: string[] = [];
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    if (options.silent === true) return;
    const say = (line: string): void => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };
    let ehlo = '';
    let from = '';
    let to: string[] = [];
    let data: string[] | undefined;
    // An AUTH exchange in progress: what it still waits for.
    let auth: { readonly method: 'PLAIN' | 'LOGIN'; user?: string } | undefined;
    let buffered = '';
    const authenticate = (user: string, pass: string): void => {
      const ok = options.credentials !== undefined && user === options.credentials.user && pass === options.credentials.pass;
      say(ok ? '235 2.7.0 Authentication successful' : `535 5.7.8 Authentication failed for ${user} with ${pass}`);
    };
    const line = (text: string): void => {
      transcript.push(text);
      if (data !== undefined) {
        if (text === '.') {
          messages.push({ ehlo, from, to, data: data.join('\r\n') });
          data = undefined;
          to = [];
          say('250 2.0.0 queued');
        } else {
          data.push(text.startsWith('..') ? text.slice(1) : text);
        }
        return;
      }
      if (auth !== undefined) {
        const decoded = Buffer.from(text, 'base64').toString('utf8');
        if (auth.method === 'PLAIN') {
          const [, user = '', pass = ''] = decoded.split('\u0000');
          auth = undefined;
          authenticate(user, pass);
        } else if (auth.user === undefined) {
          auth.user = decoded;
          say('334 UGFzc3dvcmQ6');
        } else {
          const user = auth.user;
          auth = undefined;
          authenticate(user, decoded);
        }
        return;
      }
      const verb = text.slice(0, 4).toUpperCase();
      if (verb === 'EHLO' || verb === 'HELO') {
        ehlo = text.slice(5).trim();
        say('250-stub.test');
        if (options.credentials !== undefined) say('250-AUTH PLAIN LOGIN');
        say('250 8BITMIME');
      } else if (verb === 'AUTH') {
        const [, method = '', initial] = text.split(' ');
        if (method.toUpperCase() === 'PLAIN') {
          if (initial === undefined) {
            auth = { method: 'PLAIN' };
            say('334 ');
          } else {
            const [, user = '', pass = ''] = Buffer.from(initial, 'base64').toString('utf8').split('\u0000');
            authenticate(user, pass);
          }
        } else {
          auth = { method: 'LOGIN' };
          say('334 VXNlcm5hbWU6');
        }
      } else if (verb === 'MAIL') {
        from = addressIn(text);
        say('250 2.1.0 ok');
      } else if (verb === 'RCPT') {
        const address = addressIn(text);
        const reply = options.rcpt?.(address) ?? '250 2.1.5 ok';
        if (reply.startsWith('2')) to.push(address);
        say(reply);
      } else if (verb === 'DATA') {
        data = [];
        say('354 go ahead');
      } else if (verb === 'QUIT') {
        say('221 2.0.0 bye');
        socket.end();
      } else {
        say('250 2.0.0 ok');
      }
    };
    socket.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      for (let end = buffered.indexOf('\r\n'); end !== -1; end = buffered.indexOf('\r\n')) {
        const text = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        line(text);
      }
    });
    say('220 stub.test ESMTP');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    port,
    messages,
    transcript,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
