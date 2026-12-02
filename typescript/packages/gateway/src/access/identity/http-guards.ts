// What a browser request must prove before an ambient credential (a session
// cookie) or a public sign-in route acts on it. User management only: without
// it none of this is composed, so no response gains a header or a refusal.
//
// Three checks, each against a different attack:
//
// - Host allow-list (DNS rebinding). A page on an attacker's name that
//   resolves to this gateway still sends its own Host. Allowed: the host of
//   TOKEDEX_PUBLIC_URL and, while it is unset (or the gateway or the URL is
//   loopback), localhost, 127.0.0.1 and [::1]. Anything else is 421.
// - Exact Origin on every unsafe request (CSRF, login CSRF). SameSite=Strict
//   does not separate ports, so two gateways on 127.0.0.1 are "same site":
//   only the exact origin, and the session's X-TOKEDEX-CSRF token, tell a request
//   from :4101's own page apart from one :4103's page sent. A missing Origin
//   is refused, and `Sec-Fetch-Site` must be absent or `same-origin`, never
//   `same-site`.
// - Strict CSP and the usual hardening headers on the dashboard.
//
// The expected origin is the public URL's for its host, because a proxy that
// terminates TLS hands the gateway an http URL while the browser's Origin
// says https. On a loopback host it is the request's own origin, which the
// Host allow-list has already vouched for.

import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import { GatewayError, type EnvSource } from '@tokedex/engine';
import type { DashboardAssets } from '../../dashboard/serve.js';

export const PUBLIC_URL_ENV = 'TOKEDEX_PUBLIC_URL';

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A bind address or URL hostname that only this machine can reach. */
export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return LOOPBACK_HOSTNAMES.has(lower) || lower === '::1';
}

export interface PublicUrl {
  readonly origin: string;
  /** `hostname[:port]`, lower case, as `URL.host` spells it. */
  readonly host: string;
  readonly https: boolean;
  readonly loopback: boolean;
}

/**
 * The URL browsers use to reach this gateway, or undefined when unset. It
 * names an origin only: a path, query, fragment or credentials would suggest
 * the gateway lives somewhere it does not.
 */
export function parsePublicUrl(raw: string | undefined): PublicUrl | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const refuse = (why: string): never => {
    throw new GatewayError('Configuration', `${PUBLIC_URL_ENV} must be the http(s) origin browsers use to reach this gateway, such as https://gateway.example.com: ${why}`);
  };
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return refuse('it is not a URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') refuse(`the scheme ${url.protocol} is not http or https`);
  if (url.username !== '' || url.password !== '') refuse('it carries credentials');
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') refuse('it has a path, query or fragment');
  return { origin: url.origin, host: url.host, https: url.protocol === 'https:', loopback: isLoopbackHostname(url.hostname) };
}

export const MISDIRECTED_MESSAGE =
  `this gateway answers browsers only at ${PUBLIC_URL_ENV}, or at localhost while it is unset; set ${PUBLIC_URL_ENV} to the URL you open it at`;

/**
 * The 421 page a browser sees on a host this gateway does not answer to. It
 * never echoes the requested host, so nothing a request says reaches the page.
 */
export const MISDIRECTED_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Misdirected request</title>
  </head>
  <body>
    <h1>This gateway does not answer to that address</h1>
    <p>
      Browsers reach this gateway's dashboard and sign-in only at the URL in
      <code>${PUBLIC_URL_ENV}</code>, or at localhost while it is unset.
    </p>
    <p>
      Set <code>${PUBLIC_URL_ENV}</code> to the URL you open the gateway at
      (for example <code>https://gateway.example.com</code>) and restart it,
      or open it on localhost.
    </p>
  </body>
</html>
`;

/**
 * The dashboard's policy: its own scripts, styles, images and API only, never
 * framed, never a plugin, and no inline script or style (the exported assets
 * carry none; `exported-html-csp-clean` holds them to it). Next's static
 * export emits no executable inline script, only the `__NEXT_DATA__` JSON
 * data block, which CSP does not govern, so `script-src 'self'` needs no
 * hashes.
 */
export const DASHBOARD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export const DASHBOARD_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': DASHBOARD_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

/**
 * The dashboard's headers for the assets this gateway found. The export gets
 * `DASHBOARD_SECURITY_HEADERS`. The fallback page shown while it is missing is
 * shared with the Python and Rust gateways, unchanged, and carries its
 * presentation in one inline `<style>`: its policy allows exactly that element
 * by its sha256, and no other inline style.
 */
export function dashboardSecurityHeaders(assets: DashboardAssets): Readonly<Record<string, string>> {
  if (assets.files !== undefined) return DASHBOARD_SECURITY_HEADERS;
  const hashes = [...assets.html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => `'sha256-${createHash('sha256').update(match[1] ?? '', 'utf8').digest('base64')}'`);
  if (hashes.length === 0) return DASHBOARD_SECURITY_HEADERS;
  const policy = DASHBOARD_CSP.replace("style-src 'self'", `style-src 'self' ${hashes.join(' ')}`);
  return { ...DASHBOARD_SECURITY_HEADERS, 'Content-Security-Policy': policy };
}

/** Every `/auth/v1` response: nothing there is for a cache, and it varies with the session cookie. */
export const AUTH_PLANE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  Vary: 'Cookie',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

export type CrossSiteReason = 'origin_missing' | 'origin_mismatch' | 'fetch_site';

export interface HttpGuards {
  readonly publicUrl: PublicUrl | undefined;
  /** The Host this request names is this gateway's public host or an allowed loopback host. */
  hostAllowed(url: URL): boolean;
  /** The Origin this gateway's own page sends to `url`. */
  expectedOrigin(url: URL): string;
  /** Whether a session cookie set for `url` is marked Secure. */
  secure(url: URL): boolean;
  /** Why an unsafe request did not come from this gateway's own page, or undefined when it did. */
  crossSite(c: Context): CrossSiteReason | undefined;
  /** `crossSite(c) === undefined`. */
  sameOrigin(c: Context): boolean;
}

export interface HttpGuardOptions {
  readonly env: EnvSource;
  /** The address the server binds; a loopback bind keeps loopback hosts allowed beside the public URL. */
  readonly bindHost: string;
  readonly warn?: (message: string) => void;
}

export function createHttpGuards(options: HttpGuardOptions): HttpGuards {
  const publicUrl = parsePublicUrl(options.env[PUBLIC_URL_ENV]);
  const warn = options.warn ?? ((message: string) => console.warn(message));
  if (publicUrl === undefined) {
    // Once, at composition: loopback-only keeps Docker's published
    // 127.0.0.1 port working while refusing every other name.
    warn(`[tokedex] ${PUBLIC_URL_ENV} is unset: the dashboard, sign-in and session cookies answer only localhost, 127.0.0.1 and [::1]. Set it to the URL browsers use to reach this gateway.`);
  }
  // Only a public URL on another name, served from a non-loopback bind, turns
  // loopback names away: then nothing on this machine should be reaching it
  // under them.
  const loopbackAllowed = publicUrl === undefined || publicUrl.loopback || isLoopbackHostname(options.bindHost);

  function hostAllowed(url: URL): boolean {
    if (publicUrl !== undefined && url.host.toLowerCase() === publicUrl.host) return true;
    return loopbackAllowed && isLoopbackHostname(url.hostname);
  }

  function expectedOrigin(url: URL): string {
    return publicUrl !== undefined && url.host.toLowerCase() === publicUrl.host ? publicUrl.origin : url.origin;
  }

  function crossSite(c: Context): CrossSiteReason | undefined {
    const site = c.req.header('sec-fetch-site');
    // `same-site` is another port or subdomain: exactly what SameSite cannot
    // tell apart, so it is refused with `cross-site` and `none`.
    if (site !== undefined && site.toLowerCase() !== 'same-origin') return 'fetch_site';
    const origin = c.req.header('origin');
    if (origin === undefined || origin === '' || origin === 'null') return 'origin_missing';
    return origin === expectedOrigin(new URL(c.req.url)) ? undefined : 'origin_mismatch';
  }

  return {
    publicUrl,
    hostAllowed,
    expectedOrigin,
    secure: (url) => publicUrl?.https === true || url.protocol === 'https:',
    crossSite,
    sameOrigin: (c) => crossSite(c) === undefined,
  };
}

/** The 421 a browser page gets, with the dashboard's own headers. */
export function misdirectedPage(headers: Readonly<Record<string, string>> = {}): Response {
  return new Response(MISDIRECTED_PAGE, { status: 421, headers: { 'Content-Type': 'text/html; charset=utf-8', ...headers } });
}
