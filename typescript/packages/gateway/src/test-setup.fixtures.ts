// Preloaded by the package `test` script and the workspace root `test` script
// (`node --import tsx --import ./src/test-setup.fixtures.ts`).
//
// Two hermeticity guards live here. Both exist because a test that quietly
// touches the real world fails in a way that looks like something else.

import type { Dispatcher } from 'undici';

import {
  POISON_VERIFIER_ROOT_DIR,
  TEST_VERIFIER_ROOT,
  VERIFIER_ROOT_DIR_ENV,
  VERIFIER_ROOT_ENV,
} from './test-env.fixtures.js';

// ── 1. Fingerprint key ───────────────────────────────────────────────────────
// The telemetry key fingerprint is an HMAC under a per-install key
// loaded (or created) from `~/.tokedex/events/fingerprint.key`. Any test that
// fingerprints a bearer token — every gateway request test does — would otherwise
// read, or on a fresh machine create, the operator's real key file. Pinning an
// explicit key keeps the suite hermetic.
//
// `fingerprint-key.test.ts` deletes this variable per case, so the real
// load-or-create path is still exercised (against throwaway temp directories).
process.env.TOKEDEX_FINGERPRINT_KEY ??= 'tokedex-suite-fingerprint-key';

// ── 2. Verifier root ─────────────────────────────────────────────────────────
// The same hazard, one credential up. The MASTER key is also
// stored as a verifier, so essentially every request test in this package now
// resolves the verifier root — and an unpinned root is load-or-CREATE against
// `~/.tokedex/auth/verifier-root.key`, i.e. the operator's real key file, or
// a new one written into their home directory on a clean machine.
//
// Pinning it also makes the suite's master keys computable: a test writes
// `masterKeyVerifier: computeMasterKeyVerifier('master')` and authenticates with
// `Bearer master`, and both sides resolve THIS root.
//
// `verifier-root.ts`'s own tests delete this variable per case, so the real
// load-or-create path is still exercised against throwaway temp directories.
//
// The value lives in `test-env.fixtures.ts`, which is also where a suite gets it
// for the env maps it INJECTS — one root, one definition.
process.env[VERIFIER_ROOT_ENV] ??= TEST_VERIFIER_ROOT;

// ── 2b. Verifier-root fallback trap ──────────────────────────────────────────
// The pin above stops the load-or-create path from being reached WHEN THE ROOT IS
// PRESENT. This pin makes the path unreachable when it is not: the directory
// cannot be created (`/dev/null` is a character device, not a directory, so
// `mkdirSync` under it is ENOTDIR everywhere POSIX), so a resolution that gets
// this far raises `VerifierRootUnavailableError` naming the path instead of
// writing a key into the operator's home directory.
//
// HONEST LIMITATION, recorded rather than implied: both pins live in
// `process.env`, and the auth env is INJECTED. A suite that passes
// a literal `{}` bypasses both of them — with neither pin in its map, the root
// falls through to load-or-create against the operator's REAL
// `~/.tokedex/auth/verifier-root.key` (its requests then 401, because the
// fixture's verifiers were computed under `TEST_VERIFIER_ROOT`). Not
// hypothetical: `master-key-provisioning.test.ts` did exactly this until the
// same change that added this pin. The primary guard against it is not here: it
// is that `env` is a REQUIRED parameter on every auth primitive (so an omission
// is a type error) plus the `testEnv()` convention in `test-env.fixtures.ts`,
// which is what an injected map should be built with. This trap covers the
// process-env half.
process.env[VERIFIER_ROOT_DIR_ENV] ??= POISON_VERIFIER_ROOT_DIR;

// ── 3. Network egress trap ───────────────────────────────────────────────────
// EVERY provider factory takes an optional `fetch` and falls back to the global
// one when it is absent:
//
//     const fetchImpl = opts.fetch ?? globalThis.fetch;
//
// So a test that forgets the injection — or MISSPELLS the option, which is how
// this was found: `fetchImpl:` passed to a factory that wants `fetch:` is
// silently ignored, because an unknown property on an optional-field type is not
// an error at the call sites we use — reaches the real API.
//
// The consequences are worse than a slow test: real egress from CI, flakiness
// that tracks somebody else's uptime, a provider key leaving the box, and a
// failure that does not look like what it is. The instance that prompted this
// guard was especially confusing because OpenAI masks keys in its own 401 prose,
// so the escape surfaced as a puzzling assertion mismatch rather than an obvious
// "you just called the internet".
//
// The trap makes the whole class impossible however the injection is spelled:
// any non-loopback fetch throws, loudly, naming the URL.
const realFetch = globalThis.fetch;

// Loopback only. Several suites legitimately stand up a local HTTP server, so
// the boundary being enforced is "nothing leaves this machine", not "no sockets".
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0']);

function isLocal(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return LOOPBACK_HOSTS.has(hostname) || hostname.endsWith('.localhost');
  } catch {
    // A relative or unparseable URL cannot reach the network on its own.
    return true;
  }
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url ?? '';
}

export class TestNetworkEgressError extends Error {
  constructor(url: string) {
    super(
      `Blocked live network egress to ${url} during tests. ` +
        `Something fell through to global fetch, which means an injected fetch is missing or misspelled ` +
        `(provider factories take \`fetch\`, not \`fetchImpl\`; the wrong name is silently ignored). ` +
        `Inject a fake — openai({ apiKey: 'test', fetch: myFake }) — or, if the test genuinely needs a socket, ` +
        `bind a local server and call it on 127.0.0.1.`
    );
    this.name = 'TestNetworkEgressError';
  }
}

/** Checks every hop: `fetch` follows redirects itself, so the first URL is not the only one dispatched. */
function localOnly(chosen: Dispatcher | undefined): Dispatcher {
  const dispatch: Dispatcher['dispatch'] = (options, handler) => {
    // Only the origin picks the host: a path such as `//localhost/` would resolve to another one.
    const origin = String(options.origin);
    if (!isLocal(origin)) throw new TestNetworkEgressError(`${origin}${options.path}`);
    // Read at dispatch: Node sets its default dispatcher when `fetch` first loads.
    const inner = chosen ?? (Reflect.get(globalThis, Symbol.for('undici.globalDispatcher.1')) as Dispatcher);
    return inner.dispatch(options, handler);
  };
  return { dispatch } as Dispatcher;
}

// Ordinary tests have no ambient escape hatch. The separately authorized paid
// entrypoint is exact and does not import this test setup module.
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = urlOf(input);
  if (!isLocal(url)) throw new TestNetworkEgressError(url);
  const { dispatcher } = (init ?? {}) as { readonly dispatcher?: Dispatcher };
  return realFetch(input, { ...init, dispatcher: localOnly(dispatcher) } as RequestInit);
});
