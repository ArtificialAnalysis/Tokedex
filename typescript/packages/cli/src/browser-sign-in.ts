import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { readPrincipal } from './auth-status.js';
import { commandName } from './command-name.js';
import { canonicalOrigin, configuredHost, connection, selectedProfile, type BearerConnection, type Environment } from './connection.js';
import { CliError, usageError } from './errors.js';
import { invalidResponse, publicJson, requestJson } from './http.js';
import type { OutputStreams } from './main.js';
import { maskedOutput } from './masked-output.js';
import { openBrowser } from './open.js';
import type { ParsedCommand } from './parser.js';
import { browserKeyId, readProfile, saveProfile, type BearerProfile } from './profiles.js';

const record = (input: unknown): input is Record<string, unknown> => input !== null && typeof input === 'object' && !Array.isArray(input);
/** Every lifetime the gateway issues a browser sign-in's token for. */
export const SIGN_IN_LIFETIMES = ['1d', '7d', '30d', '90d'] as const;
const NAME_MAX = 64;
/** However long the gateway lets a request wait, the CLI stops waiting after this. */
const WAIT_LIMIT_MS = 15 * 60_000;

/** Profile-save failures that come after the profile was published: the token is saved. */
const PROFILE_COMMITTED = new Set(['PROFILE_COMMIT_UNCERTAIN', 'PROFILE_COMMITTED_CLEANUP_FAILED']);

const expired = () => new CliError(3, 'SIGN_IN_EXPIRED', 'The sign-in request expired before it was approved, or was already used.',
  `Run ${commandName} auth login again and approve the new code in the browser.`);

const unconfirmedDelivery = () => new CliError(7, 'SIGN_IN_DELIVERY_UNCONFIRMED',
  'The gateway may have issued a personal access token. This sign-in saved no token to the profile.',
  `Open Account → Access tokens on the gateway and revoke any token issued by this sign-in before running ${commandName} auth login again.`);

/** `tdx on <hostname>`, trimmed to what a token name may hold. */
function defaultName(): string {
  const host = hostname().replace(/[^\x21-\x7e]/gu, '').slice(0, 40);
  return host === '' ? `${commandName} CLI` : `${commandName} on ${host}`;
}

function tokenName(parsed: ParsedCommand): string {
  const given = parsed.values.get('name');
  if (given === undefined) return defaultName();
  if (typeof given !== 'string' || given.length < 1 || given.length > NAME_MAX || given.trim() !== given || /[\x00-\x1f\x7f]/u.test(given)) {
    throw usageError(`--name is 1 to ${NAME_MAX} characters with no control characters or surrounding spaces.`);
  }
  return given;
}

/**
 * A page the gateway names for a person to type a code on, such as its
 * /cli-sign-in, on the address browsers reach it at, which need not be the one
 * this CLI uses (single sign-on comes back only to the gateway's public URL).
 * Only an http(s) page at exactly that path, with no query or fragment that
 * could carry a code, is opened.
 */
export function namedPage(raw: unknown, pathname: string): URL | undefined {
  if (typeof raw !== 'string' || raw.length > 2048) return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== ''
    || url.pathname !== pathname || raw.includes('?') || raw.includes('#')) return undefined;
  return url;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const portOf = (url: URL) => url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80';

/**
 * Where the browser goes: the page the gateway names, unless that and the
 * CLI's own address are both this machine on different ports. Those are two
 * listeners, and only the CLI's is known to be this gateway: reached through
 * a port-forward on another port, its public URL's port may belong to a second
 * local gateway. Single sign-on cannot come back to the CLI's address, but a
 * password sign-in works there. Another name for the same port (127.0.0.1 for
 * localhost) is the same listener, and gets the public URL, where single
 * sign-on does come back.
 */
export function pageToOpen(named: URL, origin: string): string {
  const own = new URL(origin);
  const elsewhere = LOOPBACK.has(named.hostname) && LOOPBACK.has(own.hostname) && portOf(named) !== portOf(own);
  return `${elsewhere ? own.origin : named.origin}${named.pathname}`;
}

/** The page and the code on separate lines: the code is typed, never carried in the address. */
export function showCode(streams: Pick<OutputStreams, 'stderr'>, url: string, userCode: string, deadline: number): void {
  streams.stderr(`Open ${url}\nEnter this code in the browser: ${userCode}\nOnly enter a code that your own terminal shows you. The code expires in ${Math.round((deadline - Date.now()) / 60_000)} minutes.\n`);
}

/** Revoke a token this profile's browser sign-in issued, with the token itself. False when the gateway did not confirm it. */
export async function revokeBrowserToken(target: BearerConnection, keyId: string): Promise<boolean> {
  try {
    const reply = await requestJson(target, '/control/v1/me/revoke', { method: 'POST', body: {} });
    return record(reply) && reply.revoked === true && reply.id === keyId;
  } catch (error) {
    // Already revoked or expired: the gateway no longer knows the token.
    if (error instanceof CliError && error.code === 'AUTHENTICATION_FAILED') return true;
    return false;
  }
}

/**
 * `auth login --method browser`: start a sign-in request, show its code, wait
 * for the person to approve it in the dashboard, then save the personal access
 * token the gateway issues, as token login saves one.
 */
export async function browserLogin(parsed: ParsedCommand, env: Environment, streams: Pick<OutputStreams, 'stderr'>): Promise<Record<string, unknown>> {
  const tokenSupplied = () => usageError('Browser sign-in takes no token: it asks the gateway for one.',
    'Unset TOKEDEX_TOKEN and drop --value-file or --value-stdin, or use --method token to save the token you have.');
  if (parsed.values.has('value-file') || parsed.values.get('value-stdin') === true) throw tokenSupplied();
  const profile = selectedProfile(parsed, env);
  const name = tokenName(parsed);
  const expiresIn = parsed.values.get('expires-in') ?? '30d';
  if (typeof expiresIn !== 'string' || !(SIGN_IN_LIFETIMES as readonly string[]).includes(expiresIn)) throw usageError(`--expires-in is one of ${SIGN_IN_LIFETIMES.join(', ')}.`);
  const requested = configuredHost(parsed, env);
  if (parsed.values.get('dry-run') === true) {
    return {
      profile: { name: profile.profile, origin: requested?.origin ?? null }, principal: null, breakGlass: null, warning: null, expiresAt: null,
      preview: {
        applied: false, basis: 'unavailable', authoritative: false,
        request: { action: 'browser-sign-in', profile: profile.profile, origin: requested?.origin ?? null, credential: 'personal-access-token', name, expiresIn },
        diff: { before: null, after: null },
        limitations: ['No saved profile was read, no request was sent and no browser was opened.', 'Approval, permissions and the saved origin are unchecked.'],
      },
    };
  }
  // Checked after the dry run, which reads no environment bearer, as token login's does.
  if (env.TOKEDEX_TOKEN !== undefined) throw tokenSupplied();
  const saved = readProfile(env, profile.profile);
  const localDefault = process.stderr.isTTY && profile.profileSource === 'default'
    ? { origin: 'http://localhost:4000', hostSource: 'default' } : undefined;
  const host = requested ?? (saved === undefined ? localDefault : { origin: canonicalOrigin(saved.origin), hostSource: 'profile' });
  if (host === undefined) throw usageError('Browser sign-in needs the gateway address.', `Pass --host https://<your-gateway> or set TOKEDEX_HOST, for example: ${commandName} auth login --host https://gateway.example.com`);

  // The secret never leaves this process except to the gateway, which keeps a digest.
  const secret = randomBytes(32).toString('base64url');
  if (host === localDefault) {
    streams.stderr(`Signing in to ${host.origin}\n`);
    // Accept explicit local exclusions only. Leave general proxy matching to Undici.
    const proxy = process.env.http_proxy ?? process.env.HTTP_PROXY;
    const exclusions = process.env.no_proxy ?? process.env.NO_PROXY ?? '';
    if (proxy && exclusions !== '*' && !exclusions.split(/[,\s]+/u).some((entry) => /^(?:\*?\.)?localhost(?::4000)?$/iu.test(entry))) {
      throw usageError('Automatic localhost sign-in requires a direct connection.',
        'Add localhost to NO_PROXY (or no_proxy if set), keeping existing exclusions, or pass --host explicitly.');
    }
  }
  let started: unknown;
  try {
    started = await publicJson(host, '/control/v1/cli-sign-in/start', { method: 'POST', body: { secret, name, expiresIn }, mutating: false });
  } catch (error) {
    if (host !== localDefault || !(error instanceof CliError)) throw error;
    if (error.code === 'GATEWAY_UNAVAILABLE' || error.code === 'INVALID_RESPONSE') {
      throw new CliError(error.exitCode, error.code, `${host.origin} responded but could not start browser sign-in.`, error.fix);
    }
    if (error.code !== 'TRANSPORT_FAILED' && error.code !== 'REQUEST_TIMEOUT') throw error;
    const hint = error.code === 'REQUEST_TIMEOUT' ? `Sign-in at ${host.origin} timed out.` : `Could not reach ${host.origin}.`;
    throw new CliError(error.exitCode, error.code, hint,
      `Start the local gateway or check its port. For a remote gateway, set TOKEDEX_HOST or run ${commandName} auth login --host https://gateway.example.com.`);
  }
  const named = record(started) ? namedPage(started.verificationUri, '/cli-sign-in') : undefined;
  if (!record(started) || started.object !== 'cli_sign_in_start' || typeof started.userCode !== 'string' || !/^[A-Z]{4}-[A-Z]{4}$/u.test(started.userCode)
    || named === undefined || typeof started.expiresIn !== 'number' || !Number.isInteger(started.expiresIn) || started.expiresIn < 1
    || typeof started.interval !== 'number' || !Number.isInteger(started.interval) || started.interval < 1 || started.interval > 60) throw invalidResponse();
  const userCode = started.userCode;
  // An unsolicited local listener cannot choose a different browser origin.
  const url = host === localDefault ? `${host.origin}/cli-sign-in` : pageToOpen(named, host.origin);
  // Timed on this machine's clock from the relative expiry: the gateway's may differ.
  const deadline = Date.now() + Math.min(WAIT_LIMIT_MS, started.expiresIn * 1000);
  showCode(streams, url, userCode, deadline);
  const opened = await openBrowser(url, env, parsed.values.get('no-browser') === true).catch(() => false);
  streams.stderr(opened ? 'Opened your browser. Waiting for approval… (Ctrl-C to cancel)\n' : 'Waiting for approval… (Ctrl-C to cancel)\n');

  let issued: { token: string; keyId: string; expiresAt: string } | undefined;
  let redemptionUncertain = false;
  while (issued === undefined) {
    if (Date.now() >= deadline) throw redemptionUncertain ? unconfirmedDelivery() : expired();
    await delay(started.interval * 1000);
    let reply: unknown;
    try {
      reply = await publicJson(host, '/control/v1/cli-sign-in/redeem', { method: 'POST', body: { userCode, secret }, mutating: true, timeoutMs: 10_000 });
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      if (error.code === 'CHANGE_APPLIED_RESPONSE_INVALID') throw unconfirmedDelivery();
      if (error.code === 'AUTHENTICATION_FAILED') throw redemptionUncertain ? unconfirmedDelivery() : expired();
      // A used code looks like an expired one. Keep polling after a transport
      // failure, but remember that a request may have redeemed the code.
      if (['GATEWAY_UNAVAILABLE', 'REQUEST_TIMEOUT', 'TRANSPORT_FAILED'].includes(error.code)) {
        redemptionUncertain = true;
        continue;
      }
      throw error;
    }
    if (!record(reply) || reply.object !== 'cli_sign_in_redemption') throw unconfirmedDelivery();
    if (reply.status === 'pending') {
      redemptionUncertain = false;
      continue;
    }
    if (reply.status === 'denied') throw new CliError(3, 'SIGN_IN_DENIED', 'The sign-in was denied in the browser.', `Run ${commandName} auth login again if that was a mistake.`);
    if (reply.status !== 'approved' || typeof reply.token !== 'string' || !/^tokedex_mk_[A-Za-z0-9._~+/-]+=*$/u.test(reply.token) || reply.token.length > 8192
      || !browserKeyId(reply.id) || typeof reply.expiresAt !== 'string' || !Number.isFinite(Date.parse(reply.expiresAt))) throw unconfirmedDelivery();
    issued = { token: reply.token, keyId: reply.id, expiresAt: reply.expiresAt };
  }

  const issuedConnection = connection(issued.token, profile, host, 'browser-sign-in', false, true);
  let masked: { profile: unknown; principal: unknown };
  try {
    const read = await readPrincipal(issuedConnection);
    // Mask before saving, so a masking refusal leaves no profile written.
    masked = maskedOutput({ request: { ...read.request, profile: profile.profile, origin: host.origin }, response: read.response,
      output: { profile: { name: profile.profile, origin: host.origin }, principal: read.output.principal } }, [issued.token, ...(saved === undefined ? [] : [saved.token])]);
    const next: BearerProfile = { version: 1, kind: 'bearer', origin: host.origin, token: issued.token, browserSignIn: { keyId: issued.keyId } };
    saveProfile(env, profile.profile, next);
  } catch (error) {
    // The request is spent, so a token that never reached the profile could
    // not be recovered by signing in again: it is revoked here. One the
    // profile did take (its durability or lock cleanup is what failed) stays.
    if (error instanceof CliError && PROFILE_COMMITTED.has(error.code)) throw error;
    const revoked = await revokeBrowserToken(issuedConnection, issued.keyId);
    if (!(error instanceof CliError)) throw error;
    throw new CliError(error.exitCode, error.code, error.hint, revoked
      ? `${error.fix} The token this sign-in issued was revoked; run ${commandName} auth login again.`
      : `${error.fix} The token this sign-in issued could not be revoked: revoke it under Account → Access tokens.`);
  }
  // The token this profile's last browser sign-in issued is revoked once the
  // new one is saved, so signing in again never piles up tokens.
  const previousRevoked = saved?.browserSignIn === undefined ? null
    : await revokeBrowserToken(connection(saved.token, profile, { origin: saved.origin, hostSource: 'profile' }, 'profile', false, true), saved.browserSignIn.keyId);
  return {
    profile: masked.profile, principal: masked.principal, breakGlass: false, expiresAt: issued.expiresAt,
    warning: previousRevoked === false ? 'The token from this profile\'s previous browser sign-in could not be revoked; revoke it under Account → Access tokens.' : null,
    preview: null,
  };
}
