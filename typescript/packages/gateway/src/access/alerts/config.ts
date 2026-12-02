// What a replica's spend alerts run with, from its own environment.
//
// The SMTP server is operator configuration, like the database URL: it is
// read from the process environment at boot and never set from the
// dashboard, so no administrator can point the gateway's mail at a host of
// their choosing, and the password never reaches the access store. Slack
// needs nothing here: a channel's incoming-webhook URL, and the Slack app
// channels are added through, are set from the dashboard and sealed, and a
// URL only ever names Slack's own hosts. Add to Slack needs an https
// TOKEDEX_PUBLIC_URL, which the Slack app's Redirect URL is on.
//
// A malformed value refuses the boot. Every error names the variable and
// never its value: an SMTP URL carries its password, and a boot error ends
// up in container logs.

import { GatewayError, type EnvSource } from '@tokedex/engine';
import { ALERT_ADDRESS_PATTERN, ALERT_ADDRESS_MAX } from '../../limits/entities.js';

export const SMTP_URL_ENV = 'TOKEDEX_SMTP_URL';
export const SMTP_HOST_ENV = 'TOKEDEX_SMTP_HOST';
export const SMTP_PORT_ENV = 'TOKEDEX_SMTP_PORT';
export const SMTP_USER_ENV = 'TOKEDEX_SMTP_USER';
export const SMTP_PASSWORD_ENV = 'TOKEDEX_SMTP_PASSWORD';
export const SMTP_FROM_ENV = 'TOKEDEX_SMTP_FROM';
export const SMTP_TLS_ENV = 'TOKEDEX_SMTP_TLS';
export const SPEND_ALERTS_EVALUATE_INTERVAL_ENV = 'TOKEDEX_SPEND_ALERTS_EVALUATE_INTERVAL_MS';
export const SPEND_ALERTS_DELIVERY_INTERVAL_ENV = 'TOKEDEX_SPEND_ALERTS_DELIVERY_INTERVAL_MS';

/** Every variable spend alerts read, for saying which are set where they do nothing. */
export const SPEND_ALERT_ENV_NAMES: readonly string[] = [
  SMTP_URL_ENV,
  SMTP_HOST_ENV,
  SMTP_PORT_ENV,
  SMTP_USER_ENV,
  SMTP_PASSWORD_ENV,
  SMTP_FROM_ENV,
  SMTP_TLS_ENV,
  SPEND_ALERTS_EVALUATE_INTERVAL_ENV,
  SPEND_ALERTS_DELIVERY_INTERVAL_ENV,
];

export const DEFAULT_EVALUATE_INTERVAL_MS = 15_000;
export const DEFAULT_DELIVERY_INTERVAL_MS = 5_000;
const MIN_INTERVAL_MS = 1_000;
const MAX_INTERVAL_MS = 3_600_000;
const DEFAULT_SMTP_PORT = 587;
const IMPLICIT_TLS_PORT = 465;
const FROM_NAME_MAX = 80;

/** `implicit`: TLS from the first byte (smtps, port 465). `starttls`: upgraded, and refused if the server cannot. `none`: plain. */
export type SmtpTls = 'implicit' | 'starttls' | 'none';

export interface SmtpConfig {
  readonly host: string;
  readonly port: number;
  readonly tls: SmtpTls;
  /** Never displayed or logged. */
  readonly auth: { readonly user: string; readonly password: string } | null;
  readonly from: { readonly name: string | null; readonly address: string };
}

export interface SpendAlertsConfig {
  /** Null: this replica sends no email; alerts still reach the inbox and Slack. */
  readonly smtp: SmtpConfig | null;
  /** 0: this replica does not evaluate budgets. */
  readonly evaluateIntervalMs: number;
  /** 0: this replica does not deliver. */
  readonly deliveryIntervalMs: number;
}

function refuse(message: string): never {
  throw new GatewayError('Configuration', message);
}

/** A variable's value, or undefined when it is unset or blank (an unexpanded `${VAR}` in a compose file). */
function setting(env: EnvSource, name: string): string | undefined {
  const raw = env[name];
  return raw === undefined || raw.trim() === '' ? undefined : raw.trim();
}

function interval(env: EnvSource, name: string, fallback: number): number {
  const raw = setting(env, name);
  if (raw === undefined) return fallback;
  const value = /^\d{1,7}$/.test(raw) ? Number(raw) : Number.NaN;
  if (value === 0) return 0;
  if (!(value >= MIN_INTERVAL_MS && value <= MAX_INTERVAL_MS)) {
    refuse(`${name} must be 0 (not on this replica) or a whole number of milliseconds from ${MIN_INTERVAL_MS} to ${MAX_INTERVAL_MS}`);
  }
  return value;
}

function port(raw: string, name: string): number {
  const value = /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
  if (value < 1 || value > 65_535) refuse(`${name} must be a port number from 1 to 65535`);
  return value;
}

/**
 * A host in lower case, brackets off an IPv6 literal; undefined when it is
 * anything more than a host. An `smtp:` URL's host is opaque to `URL`, which
 * keeps its case, so it is lowered here.
 */
function hostOf(raw: string): string | undefined {
  const lower = raw.toLowerCase();
  const bracketed = lower.includes(':') && !lower.startsWith('[') ? `[${lower}]` : lower;
  let url: URL;
  try {
    url = new URL(`smtp://${bracketed}`);
  } catch {
    return undefined;
  }
  if (url.host !== bracketed || url.pathname !== '' || url.username !== '' || url.port !== '') return undefined;
  return url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** A plain address, its domain in lower case, held to the pattern channel addresses are. */
function mailbox(raw: string): string | undefined {
  const at = raw.lastIndexOf('@');
  if (at <= 0) return undefined;
  const address = `${raw.slice(0, at)}@${raw.slice(at + 1).toLowerCase()}`;
  return address.length <= ALERT_ADDRESS_MAX && ALERT_ADDRESS_PATTERN.test(address) ? address : undefined;
}

/** `alerts@example.com`, `Spend Alerts <alerts@example.com>` or `"Spend Alerts" <alerts@example.com>`. */
function sender(raw: string): SmtpConfig['from'] {
  const invalid = (): never => refuse(`${SMTP_FROM_ENV} must be an address, or a name and an address in angle brackets`);
  // A line break would start a header of its own.
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) invalid();
  const named = /^(?:"([^"\\]{1,80})"|([^"<>@,;:\\]{1,80}?))\s*<([^<>\s]+)>$/u.exec(raw);
  if (named === null) {
    const address = mailbox(raw);
    return address === undefined ? invalid() : { name: null, address };
  }
  const name = (named[1] ?? named[2] ?? '').trim();
  const address = mailbox(named[3] ?? '');
  if (name === '' || name.length > FROM_NAME_MAX || address === undefined) invalid();
  return { name, address: address! };
}

function tlsMode(env: EnvSource, scheme: 'smtp:' | 'smtps:', portNumber: number): SmtpTls {
  const raw = setting(env, SMTP_TLS_ENV)?.toLowerCase();
  if (raw === undefined) return scheme === 'smtps:' || portNumber === IMPLICIT_TLS_PORT ? 'implicit' : 'starttls';
  if (raw !== 'implicit' && raw !== 'starttls' && raw !== 'none') refuse(`${SMTP_TLS_ENV} must be implicit, starttls or none`);
  if (scheme === 'smtps:' && raw !== 'implicit') refuse(`${SMTP_TLS_ENV} must be implicit, or unset, for an smtps:// ${SMTP_URL_ENV}`);
  return raw;
}

function smtpFromUrl(env: EnvSource, raw: string): Omit<SmtpConfig, 'from'> {
  const invalid = (why: string): never => refuse(`${SMTP_URL_ENV} must be smtp://[user:password@]host[:port] or smtps://…: ${why}`);
  for (const name of [SMTP_HOST_ENV, SMTP_PORT_ENV, SMTP_USER_ENV, SMTP_PASSWORD_ENV]) {
    if (setting(env, name) !== undefined) refuse(`${name} goes with ${SMTP_HOST_ENV}; set either ${SMTP_URL_ENV} or the ${SMTP_HOST_ENV} variables, not both`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return invalid('it is not a URL');
  }
  if (url.protocol !== 'smtp:' && url.protocol !== 'smtps:') invalid('the scheme is not smtp or smtps');
  // A mail library reads options from the query (`?debug`, `?tls.*`); none is honoured here.
  if (url.search !== '' || url.hash !== '' || raw.includes('?') || raw.includes('#')) invalid('it carries a query or fragment');
  if (url.pathname !== '' && url.pathname !== '/') invalid('it has a path');
  const host = (url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname).toLowerCase();
  if (host === '') invalid('it names no host');
  const scheme = url.protocol as 'smtp:' | 'smtps:';
  const portNumber = url.port === '' ? (scheme === 'smtps:' ? IMPLICIT_TLS_PORT : DEFAULT_SMTP_PORT) : port(url.port, SMTP_URL_ENV);
  let auth: SmtpConfig['auth'] = null;
  if (url.username !== '' || url.password !== '') {
    if (url.username === '' || url.password === '') invalid('a user name and a password go together');
    try {
      auth = { user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
    } catch {
      invalid('its user name or password is not percent-encoded correctly');
    }
  }
  return { host, port: portNumber, tls: tlsMode(env, scheme, portNumber), auth };
}

function smtpFromParts(env: EnvSource, rawHost: string): Omit<SmtpConfig, 'from'> {
  const host = hostOf(rawHost);
  if (host === undefined) refuse(`${SMTP_HOST_ENV} must be a host name or an IP address, without a scheme, port or path`);
  const rawPort = setting(env, SMTP_PORT_ENV);
  const portNumber = rawPort === undefined ? DEFAULT_SMTP_PORT : port(rawPort, SMTP_PORT_ENV);
  const user = env[SMTP_USER_ENV];
  const password = env[SMTP_PASSWORD_ENV];
  const hasUser = user !== undefined && user !== '';
  const hasPassword = password !== undefined && password !== '';
  if (hasUser !== hasPassword) refuse(`${SMTP_USER_ENV} and ${SMTP_PASSWORD_ENV} go together`);
  return { host: host!, port: portNumber, tls: tlsMode(env, 'smtp:', portNumber), auth: hasUser ? { user: user!, password: password! } : null };
}

/** Throws `GatewayError('Configuration')` naming the variable at fault, never its value. */
export function readSpendAlertsConfig(env: EnvSource): SpendAlertsConfig {
  const url = setting(env, SMTP_URL_ENV);
  const host = setting(env, SMTP_HOST_ENV);
  let smtp: SmtpConfig | null = null;
  if (url !== undefined || host !== undefined) {
    const server = url !== undefined ? smtpFromUrl(env, url) : smtpFromParts(env, host!);
    // Credentials in the clear cross only this machine.
    if (server.tls === 'none' && server.auth !== null && !isLoopback(server.host)) {
      refuse(`${SMTP_TLS_ENV}=none would send the SMTP password in the clear; it is allowed with credentials only to a loopback host`);
    }
    const from = setting(env, SMTP_FROM_ENV);
    if (from === undefined) refuse(`${SMTP_FROM_ENV} is required when ${url !== undefined ? SMTP_URL_ENV : SMTP_HOST_ENV} is set`);
    smtp = { ...server, from: sender(from!) };
  } else {
    const stray = [SMTP_PORT_ENV, SMTP_USER_ENV, SMTP_PASSWORD_ENV, SMTP_FROM_ENV, SMTP_TLS_ENV].find((name) => setting(env, name) !== undefined);
    if (stray !== undefined) refuse(`${stray} is set, but no SMTP server is: set ${SMTP_URL_ENV} or ${SMTP_HOST_ENV} too, or unset it`);
  }
  return {
    smtp,
    evaluateIntervalMs: interval(env, SPEND_ALERTS_EVALUATE_INTERVAL_ENV, DEFAULT_EVALUATE_INTERVAL_MS),
    deliveryIntervalMs: interval(env, SPEND_ALERTS_DELIVERY_INTERVAL_ENV, DEFAULT_DELIVERY_INTERVAL_MS),
  };
}

function seconds(ms: number): string {
  return ms % 1_000 === 0 ? `${ms / 1_000} s` : `${ms} ms`;
}

/**
 * The startup banner's line. It names the server, the sender, how Slack
 * channels are added and the schedule, and never a credential: an SMTP user
 * name is often an address of its own, and the password is never shown
 * anywhere.
 */
export function formatSpendAlertsLine(config: SpendAlertsConfig, slack: { readonly addToSlack: boolean }): string {
  const parts: string[] = [];
  const smtp = config.smtp;
  if (smtp === null) {
    parts.push('in-app inbox; email off (TOKEDEX_SMTP_* unset)');
  } else {
    const host = smtp.host.includes(':') ? `[${smtp.host}]` : smtp.host;
    const tls = smtp.tls === 'none' ? 'NO TLS' : smtp.tls;
    parts.push(`email via ${host}:${smtp.port} (${tls}) from ${smtp.from.address}${smtp.auth === null ? '' : ', credentials not displayed'}`);
  }
  parts.push(slack.addToSlack ? 'Slack by pasted webhook or Add to Slack' : 'Slack by pasted webhook only (Add to Slack needs an https TOKEDEX_PUBLIC_URL)');
  parts.push(config.evaluateIntervalMs === 0 ? 'this replica does not evaluate budgets' : `evaluates every ${seconds(config.evaluateIntervalMs)}`);
  parts.push(config.deliveryIntervalMs === 0 ? 'this replica does not deliver' : `delivers every ${seconds(config.deliveryIntervalMs)}`);
  return `spend alerts: ${parts.join('; ')}`;
}
