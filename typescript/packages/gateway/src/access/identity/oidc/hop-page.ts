// How an SSO callback hands the browser back to the dashboard.
//
// Not a redirect: a 200 page that moves on by `<meta http-equiv="refresh">`,
// with a Continue link for a browser that does not. The callback is a
// cross-site navigation from the provider, and some browsers (WebKit) would
// not send, or keep, a SameSite=Strict session cookie across a redirect
// chain that began elsewhere; the page's own navigation is same-site, so the
// dashboard it loads sees the new session. There is no script, so the page
// needs nothing from the dashboard's CSP, and it carries a CSP of its own
// that allows nothing at all.
//
// Where it goes is never the caller's to choose freely: `returnTo` is a
// same-origin path from an allow-list shape, judged as the path the browser
// will actually load (dot segments resolved, `%2e` included), HTML-escaped,
// and an error is one enum value in the fragment, never the provider's
// `error_description`.

const RETURN_TO = /^\/[A-Za-z0-9/_\-?=&.%]*$/;
const API_PREFIXES = ['/auth/', '/control/', '/v1/', '/observability/v1/'];
const RESOLVE_BASE = 'http://return-to.invalid';

/** A same-origin dashboard path, or `/`. */
export function safeReturnTo(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 512 || !RETURN_TO.test(raw) || raw.startsWith('//') || raw.includes('\\')) return '/';
  let resolved: URL;
  let decoded: string;
  try {
    // The browser resolves `.` and `..` segments, spelled plainly or as
    // `%2e`, before it asks for the path: judge that path, not the string.
    resolved = new URL(raw, RESOLVE_BASE);
    decoded = decodeURIComponent(resolved.pathname);
  } catch {
    return '/';
  }
  if (resolved.origin !== RESOLVE_BASE) return '/';
  // An encoded `//` or backslash is the same escape in another spelling, and
  // a dot segment left encoded (`%2e%2e%2f`) might yet be resolved by a proxy.
  if (decoded.startsWith('//') || decoded.includes('\\') || decoded.includes('\0') || /(^|\/)\.\.?(\/|$)/.test(decoded)) return '/';
  if (API_PREFIXES.some((prefix) => decoded === prefix.slice(0, -1) || decoded.startsWith(prefix))) return '/';
  return `${resolved.pathname}${resolved.search}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

export const HOP_PAGE_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

export function hopPage(target: string): string {
  const href = escapeHtml(target);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="referrer" content="no-referrer" />
    <meta http-equiv="refresh" content="0;url=${href}" />
    <title>Signing in…</title>
  </head>
  <body>
    <p><a href="${href}">Continue</a></p>
  </body>
</html>
`;
}

/**
 * The dashboard reads `#auth_error=<code>` and shows its own words for it: the
 * sign-in card while signed out, a notice on `returnTo` (already a
 * `safeReturnTo` path) while signed in.
 */
export function errorTarget(code: string, returnTo = '/'): string {
  return `${returnTo}#auth_error=${encodeURIComponent(code)}`;
}

/** A step-up confirmed: the dashboard asks the person to make their change again. */
export function stepUpConfirmedTarget(returnTo: string): string {
  return `${returnTo}#step_up=confirmed`;
}
