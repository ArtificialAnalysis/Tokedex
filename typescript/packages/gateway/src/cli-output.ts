// Startup output is split by sensitivity. The ordinary banner has no secret
// parameter, so callers cannot accidentally restore repeated master-key
// disclosure while changing its formatting.

import { SPEND_ALERT_ENV_NAMES } from './access/alerts/config.js';
import { describeError } from './access/contract/http.js';
import { parsePublicUrl } from './access/identity/http-guards.js';
import { KEK_CUSTODY_ENV, type KekCustodyResolution } from './control-plane/kek-custody.js';

/**
 * The ONE moment the master key is displayed. Deliberately loud and indented on
 * its own line: the store holds only a verifier, so this is
 * not "here is a value you can look up later" — it is the only copy that will
 * ever exist outside the operator's password manager. It is printed by
 * `confirmMasterKeyRetained`, immediately before the re-entry that proves it was
 * captured (`control-plane/master-key-provisioning.ts`).
 */
export function formatBootstrapMasterKeyNotice(masterKey: string): string {
  return [
    '',
    'Master key — record this in a password manager now.',
    'It is shown ONCE and cannot be recovered: the gateway stores only a one-way verifier.',
    '',
    `    ${masterKey}`,
    '',
  ].join('\n');
}

/**
 * The non-interactive counterpart. The operator supplied the key themselves, so
 * there is nothing to reveal and nowhere safe to reveal it — a key echoed into
 * container logs is a disclosure that buys nothing.
 */
export function formatSuppliedMasterKeyNotice(envName: string): string {
  return `Master key: taken from ${envName} (not displayed).`;
}

/**
 * What `master-key rotate` says after the store write lands.
 *
 * THE SECOND LINE IS THE HONEST ONE, and it is unconditional. A running gateway
 * does NOT pick up an offline rotate: `startStandaloneServer` reads the store
 * once and the verifier is captured at boot in four places (the data-plane app,
 * the control-plane app, and both observability read apps). Nothing re-reads the
 * store per request, and an offline CLI write never triggers the controller's
 * `activate()`. So "rotated" without "restart it" would be a claim the process
 * cannot honour — the operator would test the new key against a live gateway,
 * get a 401, and conclude the rotate silently failed.
 *
 * In the default `local-required` journal mode the case is largely hypothetical
 * (a running server owns the single-writer lock, so the rotate is refused
 * outright), but the line is printed unconditionally rather than only in
 * best-effort mode: a message that appears only in the mode nobody runs is a
 * message nobody has read when they need it.
 */
export function formatMasterKeyRotatedNotice(): string {
  return [
    'Master key rotated. The old key no longer authenticates.',
    'Takes effect for gateways started from now on. If a gateway is currently running it keeps',
    'verifying with the key it booted with — restart it.',
  ].join('\n');
}

/**
 * The BYOK key-custody line. Printed at every store-mode boot so an operator can
 * never be wrong about which tier they are on — custody requires the
 * resolved tier to be unmissable, and requires no tier to be named without its
 * limits. Hence `does NOT defend` is on the line rather than in a doc: "encrypted
 * at rest" without the caveat is the claim this project is not willing to make.
 *
 * Everything here is non-secret by construction: a tier name, a file path or a
 * key ARN, and two fixed sentences. No key material passes through this function
 * — the resolution it takes carries none, which is why it takes a resolution
 * rather than a wrapper.
 */
export function formatKekCustodyLine(resolution: KekCustodyResolution): string {
  return [
    `  BYOK key custody: ${resolution.tier}${resolution.source === 'default' ? ' (default)' : ` (from ${KEK_CUSTODY_ENV})`}`,
    `    key: ${resolution.location}`,
    `    defends against:      ${resolution.defends}`,
    `    does NOT defend against: ${resolution.doesNotDefend}`,
  ].join('\n');
}

export function formatStandaloneBanner(host: string, port: number, publicUrl?: string): string {
  const base = `http://${host}:${port}`;
  // Where a browser can open the dashboard, which the Host check in
  // `http-guards.ts` decides: a wildcard bind is not an address it would answer at.
  const browserHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const dashboard = parsePublicUrl(publicUrl)?.origin ?? `http://${browserHost}:${port}`;
  return [
    '',
    `tokedex-gateway listening on ${base}`,
    `  data plane:    ${base}/v1`,
    `  control plane: ${base}/control  (a dashboard session, an admin key, a personal access token or the master key)`,
    '  master key: configured (not displayed)',
    `  dashboard:     ${dashboard}/  (sign in with your account, or with the master key on a new install or for recovery)`,
  ].join('\n');
}

/**
 * Said when a `--config` gateway is started with spend-alert settings: it has
 * no budgets and no control plane, so they do nothing, and an operator who set
 * a mail server should hear that rather than wait for email. Names the
 * variables, never their values.
 */
export function formatDeclarativeSpendAlertsNotice(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const set = SPEND_ALERT_ENV_NAMES.filter((name) => (env[name] ?? '').trim() !== '');
  if (set.length === 0) return undefined;
  return `[tokedex] ${set.join(', ')} ${set.length === 1 ? 'is' : 'are'} set, but a --config gateway has no budgets, so it sends no spend alerts; start it without --config to use them`;
}

/**
 * Why the gateway did not start, for stderr: the error with every cause
 * behind it, and each failure an aggregate gathered (a failed start whose
 * cleanup failed too keeps the original first). A wrapper such as "the
 * access store could not be opened" says nothing an operator can act on
 * without the error it wraps.
 */
export function formatStartupFailure(error: unknown): string {
  const lines = [`gateway: ${describeError(error)}`];
  if (error instanceof AggregateError) for (const inner of error.errors as unknown[]) lines.push(`  ${describeError(inner)}`);
  return lines.join('\n');
}
