// Sending one alert email through the operator's SMTP server.
//
// The server is operator configuration (`TOKEDEX_SMTP_*`, read at boot), so
// it is trusted the way the database URL is and has no SSRF guard. Nodemailer
// is loaded on the first send and never before: a replica that sends no
// email never loads it, and nothing on the inference path can reach it.
//
// One message per recipient, plain text, addressed in object form so no
// address parser ever reads a recipient: an address is held to the plain
// mailbox pattern channels store, and refused unsent otherwise. Its
// Message-ID is the delivery's id at the sender's domain, so every attempt of
// one delivery is the same message to a receiver that deduplicates, and it is
// marked as automatic (`Auto-Submitted`) so no vacation responder answers it.
//
// Nodemailer is handed at most as many messages at once as its pool has
// connections, so none ever waits in its queue, where a message whose caller
// stopped waiting would still go out: a send waits for a slot here instead,
// within its own time limit, and one that never got a slot was never handed
// over and never goes out (`local`: nothing reached the server). A message
// handed over keeps its slot until nodemailer settles it, even after its
// caller's limit, so the next one never queues behind it; like any send cut
// off mid-way it may still arrive, and its retry carries the same Message-ID.
// Nodemailer never resends a message on its own: whether to try again is the
// caller's.
//
// Nothing a server says is kept: an error is classified by its code and reply
// code, never by its text, which can quote the recipient or the credentials
// the server refused.

import type { SMTPPoolOptions, SendMailOptions } from 'nodemailer';
import type { SmtpConfig } from './config.js';
import { isAlertAddress } from '../../limits/entities.js';
import { abortedResult, failedResult, retryResult, type TransportResult } from './transport.js';

export interface EmailTimeouts {
  /** To open the connection. */
  readonly connectionMs: number;
  /** From connecting to the server's greeting. */
  readonly greetingMs: number;
  /** Of silence on an open connection. */
  readonly socketMs: number;
  /** For one message, from the call. */
  readonly sendMs: number;
}

export const DEFAULT_EMAIL_TIMEOUTS: EmailTimeouts = Object.freeze({ connectionMs: 10_000, greetingMs: 10_000, socketMs: 20_000, sendMs: 30_000 });

/** The options this module hands nodemailer: a pooled SMTP transport, nothing read from a URL. */
export type SmtpTransportOptions = SMTPPoolOptions & { readonly pool: true };

/** What is used of a nodemailer transport. */
export interface MailTransport {
  sendMail(message: SendMailOptions): Promise<unknown>;
  close(): void;
}

/** What is used of nodemailer itself. */
export interface Mailer {
  createTransport(options: SmtpTransportOptions): MailTransport;
}

export type LoadMailer = () => Promise<Mailer>;

const loadNodemailer: LoadMailer = async () => {
  const nodemailer = await import('nodemailer');
  return { createTransport: (options) => nodemailer.createTransport(options) };
};

export interface EmailSenderOptions {
  readonly smtp: SmtpConfig;
  /** Connections the pool may hold, and messages handed to it at once. */
  readonly maxConnections: number;
  /**
   * The name it greets the server with (EHLO): the public URL's host, else
   * the sender's domain; never this machine's own host name.
   */
  readonly ehloName: string;
  readonly timeouts?: Partial<EmailTimeouts>;
  /** Test seam: how nodemailer is loaded, on the first send. */
  readonly loadMailer?: LoadMailer;
  /** Test seam: the transport made from the options chosen here; nodemailer's own by default. */
  readonly createTransport?: (mailer: Mailer, options: SmtpTransportOptions) => MailTransport;
}

export interface AlertEmail {
  /** The delivery's id: the Message-ID's local part. */
  readonly id: string;
  /** A plain mailbox (`ALERT_ADDRESS_PATTERN`). */
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  /** Ends the send early: a caller's own limit, or a shutdown. */
  readonly signal?: AbortSignal;
}

export interface EmailSender {
  send(message: AlertEmail): Promise<TransportResult>;
  /** Closes the pool; later sends report `aborted`. */
  close(): Promise<void>;
}

/** The sender's domain, which names its Message-IDs. */
export function senderDomain(smtp: SmtpConfig): string {
  return smtp.from.address.slice(smtp.from.address.lastIndexOf('@') + 1);
}

export function smtpTransportOptions(smtp: SmtpConfig, ehloName: string, maxConnections: number, timeouts: EmailTimeouts): SmtpTransportOptions {
  return {
    pool: true,
    host: smtp.host,
    port: smtp.port,
    secure: smtp.tls === 'implicit',
    requireTLS: smtp.tls === 'starttls',
    ignoreTLS: smtp.tls === 'none',
    ...(smtp.auth === null ? {} : { auth: { user: smtp.auth.user, pass: smtp.auth.password } }),
    name: ehloName,
    maxConnections,
    maxRequeues: 0,
    connectionTimeout: timeouts.connectionMs,
    greetingTimeout: timeouts.greetingMs,
    socketTimeout: timeouts.socketMs,
    dnsTimeout: timeouts.connectionMs,
    disableFileAccess: true,
    disableUrlAccess: true,
    logger: false,
    debug: false,
    transactionLog: false,
  };
}

const AUTH_CODES = new Set(['EAUTH', 'ENOAUTH', 'EOAUTH2']);
// Refusals that come from nodemailer itself, before or without a reply.
const REFUSED_CODES = new Set(['EENVELOPE', 'EMESSAGE', 'EMAXRECIPIENTS', 'EFILEACCESS', 'EURLACCESS']);

/**
 * What a failed send means, by its code and the server's reply code:
 * credentials refused (`smtp_auth`) is the operator's to fix and worth
 * another attempt once they have; a permanent refusal (5xx) is final; a
 * temporary one (4xx), a lost connection and a timeout are worth another.
 */
export function smtpErrorResult(error: unknown): TransportResult {
  const fault = typeof error === 'object' && error !== null ? (error as { code?: unknown; responseCode?: unknown }) : {};
  const code = typeof fault.code === 'string' ? fault.code : undefined;
  const reply = typeof fault.responseCode === 'number' && Number.isInteger(fault.responseCode) && fault.responseCode >= 100 && fault.responseCode <= 999 ? fault.responseCode : null;
  if ((code !== undefined && AUTH_CODES.has(code)) || reply === 530 || reply === 534 || reply === 535) return retryResult('smtp_auth', reply);
  if (reply !== null && reply >= 500 && reply < 600) return failedResult('smtp_rejected', reply);
  if (reply !== null && reply >= 400 && reply < 500) return retryResult('smtp_unavailable', reply);
  if (code !== undefined && REFUSED_CODES.has(code)) return failedResult('smtp_rejected', reply);
  return retryResult('smtp_unavailable', reply);
}

// A subject is one header line: nothing that could end it or hide in it.
const NOT_IN_A_SUBJECT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

export function createEmailSender(options: EmailSenderOptions): EmailSender {
  const timeouts: EmailTimeouts = { ...DEFAULT_EMAIL_TIMEOUTS, ...options.timeouts };
  const { smtp } = options;
  const domain = senderDomain(smtp);
  const loadMailer = options.loadMailer ?? loadNodemailer;
  const build = options.createTransport ?? ((mailer: Mailer, transportOptions: SmtpTransportOptions) => mailer.createTransport(transportOptions));
  let transport: Promise<MailTransport> | undefined;
  let closed = false;
  /** Messages handed to nodemailer and not yet settled. */
  let busy = 0;
  /** Sends waiting for one of them to settle, first come first served. */
  const waiting: (() => void)[] = [];

  /** A slot for one message: true once it is this send's, false when the signal ended the wait first. */
  function slot(signal: AbortSignal): Promise<boolean> {
    if (busy < options.maxConnections) {
      busy += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const take = (): void => {
        signal.removeEventListener('abort', giveUp);
        resolve(true);
      };
      const giveUp = (): void => {
        const at = waiting.indexOf(take);
        if (at >= 0) waiting.splice(at, 1);
        resolve(false);
      };
      waiting.push(take);
      signal.addEventListener('abort', giveUp, { once: true });
    });
  }

  /** A settled message's slot passes to the next send waiting, if any. */
  function freeSlot(): void {
    const next = waiting.shift();
    if (next === undefined) busy -= 1;
    else next();
  }

  function opened(): Promise<MailTransport> {
    if (transport === undefined) {
      const loading = loadMailer().then((mailer) => build(mailer, smtpTransportOptions(smtp, options.ehloName, options.maxConnections, timeouts)));
      transport = loading;
      // A failed load is tried again by the next send rather than remembered.
      loading.catch(() => {
        if (transport === loading) transport = undefined;
      });
    }
    return transport;
  }

  return {
    async send(message) {
      if (closed) return retryResult('aborted');
      if (!isAlertAddress(message.to)) return failedResult('recipient_invalid');
      let mail: MailTransport;
      try {
        mail = await opened();
      } catch {
        // Nothing reached the server: this replica could not load the library.
        return { kind: 'retry', error: 'smtp_unavailable', status: null, local: true };
      }
      if (closed) return retryResult('aborted');
      const signal = AbortSignal.any([AbortSignal.timeout(timeouts.sendMs), ...(message.signal === undefined ? [] : [message.signal])]);
      if (signal.aborted) return abortedResult(signal);
      if (!(await slot(signal))) {
        // Never handed over, so it can never go out later. A limit spent
        // waiting for this replica's own connections is a fault of its own.
        const waited = abortedResult(signal);
        return waited.kind === 'retry' && waited.error === 'timeout' ? { ...waited, local: true } : waited;
      }
      let sending: Promise<unknown>;
      try {
        sending = mail.sendMail({
          from: { name: smtp.from.name ?? '', address: smtp.from.address },
          to: { name: '', address: message.to },
          subject: message.subject.replace(NOT_IN_A_SUBJECT, ' ').trim(),
          text: message.text,
          messageId: `<${message.id}@${domain}>`,
          headers: { 'Auto-Submitted': 'auto-generated' },
          disableFileAccess: true,
          disableUrlAccess: true,
        });
      } catch (error) {
        freeSlot();
        return smtpErrorResult(error);
      }
      // Its slot is held until it settles, whoever still waits for it; and
      // whatever it settles to, it never surfaces as an unhandled rejection.
      sending.then(freeSlot, freeSlot);
      let stop: (() => void) | undefined;
      const stopped = new Promise<'stopped'>((resolve) => {
        stop = () => resolve('stopped');
        signal.addEventListener('abort', stop, { once: true });
      });
      try {
        const settled = await Promise.race([sending.then(() => 'sent' as const), stopped]);
        return settled === 'sent' ? { kind: 'sent', status: null } : abortedResult(signal);
      } catch (error) {
        return smtpErrorResult(error);
      } finally {
        if (stop !== undefined) signal.removeEventListener('abort', stop);
      }
    },
    async close() {
      closed = true;
      const held = transport;
      transport = undefined;
      if (held === undefined) return;
      try {
        (await held).close();
      } catch {
        // Never opened: nothing to close.
      }
    },
  };
}
