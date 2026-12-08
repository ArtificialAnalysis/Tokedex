import { readPrincipal } from './auth-status.js';
import { bearerToken, canonicalOrigin, configuredHost, connection, environmentBearerHost, requireMatchingOrigin, selectedProfile } from './connection.js';
import { commandName } from './command-name.js';
import type { Environment } from './connection.js';
import { CliError, usageError } from './errors.js';
import type { OutputStreams } from './main.js';
import { maskedOutput } from './masked-output.js';
import type { ParsedCommand } from './parser.js';
import { readProfile, readTokenFile, removeProfile, saveProfile } from './profiles.js';
import { browserLogin, revokeBrowserToken } from './browser-sign-in.js';

// Dry runs mask only the requested label and origin, with the environment
// bearer when present; they never read custody to find a bearer to compare.
function preview(action: string, profile: ReturnType<typeof selectedProfile>, host: ReturnType<typeof configuredHost>, env: Environment) {
  const request = { action, profile: profile.profile, origin: host?.origin ?? null };
  const masked = maskedOutput({ request, output: { name: request.profile, origin: request.origin } }, [env.TOKEDEX_TOKEN]);
  return {
    profile: masked,
    preview: {
      applied: false, basis: 'unavailable', authoritative: false,
      request: { action, profile: masked.name, origin: masked.origin, credential: 'bearer' },
      diff: { before: null, after: null },
      limitations: [
        'Existing custody, secret files and stdin were not read; TOKEDEX_TOKEN, when set, only masks this preview; no comparison was made.',
        'No server request, filesystem write, lock or parent creation was performed.',
        'A missing requested origin remains unobserved until live profile resolution.',
        'This preview does not establish authentication, permissions or current profile existence.',
      ],
    },
  };
}

function inputError(): CliError {
  return new CliError(2, 'CREDENTIAL_INPUT_INVALID', 'The credential input is unavailable or exceeds its limit.',
    'Redirect one UTF-8 bearer token with at most one final newline; input is limited to 8194 bytes and stdin to 3 seconds. No interactive prompt is used.');
}

export async function readSecretStdin(): Promise<string> {
  if (process.stdin.isTTY) throw inputError();
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    const cleanup = () => {
      clearTimeout(timer); process.stdin.pause();
      process.stdin.off('data', data); process.stdin.off('end', end); process.stdin.off('error', error);
    };
    const error = () => { cleanup(); reject(inputError()); };
    const data = (chunk: Buffer | string) => {
      size += Buffer.byteLength(chunk);
      if (size > 8194) error(); else chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    };
    const end = () => {
      cleanup();
      try { resolve(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { reject(inputError()); }
    };
    const timer = setTimeout(error, 3000);
    process.stdin.on('data', data); process.stdin.once('end', end); process.stdin.once('error', error);
    process.stdin.resume();
  });
}

/**
 * Browser sign-in unless a token was supplied. With neither --method nor a
 * token, a run with no terminal to show the code in is refused rather than
 * left waiting for an approval nobody can give.
 */
function loginMethod(parsed: ParsedCommand, env: Environment): 'browser' | 'token' {
  const given = parsed.values.get('method');
  if (given === 'browser' || given === 'token') return given;
  if (env.TOKEDEX_TOKEN !== undefined || parsed.values.has('value-file') || parsed.values.get('value-stdin') === true) return 'token';
  if (parsed.values.get('dry-run') !== true && !process.stderr.isTTY) throw usageError('There is no terminal to show a sign-in code in.',
    `Pass --method browser to sign in with the browser anyway, or save a token: ${commandName} auth login --method token --host https://<your-gateway> --value-file <token-file>.`);
  return 'browser';
}

export async function authLogin(parsed: ParsedCommand, env: Environment, streams: Pick<OutputStreams, 'stderr'>): Promise<Record<string, unknown>> {
  if (loginMethod(parsed, env) === 'browser') return browserLogin(parsed, env, streams);
  const profile = selectedProfile(parsed, env);
  const requested = configuredHost(parsed, env);
  if (parsed.values.get('dry-run') === true) {
    const planned = preview('replace-local-bearer-profile-after-validation', profile, requested, env);
    return { profile: planned.profile, principal: null, breakGlass: null, warning: null, expiresAt: null, preview: planned.preview };
  }
  const file = parsed.values.get('value-file'); const stdin = parsed.values.get('value-stdin') === true;
  const ephemeral = env.TOKEDEX_TOKEN;
  if (Number(typeof file === 'string') + Number(stdin) + Number(ephemeral !== undefined) !== 1) throw usageError(
    'Token login requires exactly one credential source.', 'Use only --value-file, --value-stdin or TOKEDEX_TOKEN. Passwords and existing profiles are never token login inputs.');
  const suppliedHost = ephemeral !== undefined ? environmentBearerHost(parsed, env) : requested;
  const saved = readProfile(env, profile.profile);
  const host = suppliedHost ?? { origin: canonicalOrigin(saved?.origin), hostSource: 'profile' };
  const input = typeof file === 'string' ? readTokenFile(file) : stdin ? await readSecretStdin() : ephemeral;
  const token = bearerToken(typeof file === 'string' || stdin ? input?.replace(/\r?\n$/u, '') : input);
  const read = await readPrincipal(connection(token, profile, host,
    typeof file === 'string' ? 'value-file' : stdin ? 'value-stdin' : 'TOKEDEX_TOKEN', false));
  // Mask before the custody save so a masking refusal leaves no profile written.
  const masked = maskedOutput({ request: { ...read.request, profile: profile.profile, origin: host.origin }, response: read.response,
    output: { profile: { name: profile.profile, origin: host.origin }, principal: read.output.principal } }, [token]);
  saveProfile(env, profile.profile, { version: 1, kind: 'bearer', origin: host.origin, token });
  // A token this profile's browser sign-in issued is nobody else's: it goes
  // once the profile holds the new one.
  const previousRevoked = saved?.browserSignIn === undefined || saved.token === token ? null
    : await revokeBrowserToken(connection(saved.token, profile, { origin: saved.origin, hostSource: 'profile' }, 'profile', false, true), saved.browserSignIn.keyId);
  return {
    profile: masked.profile, principal: masked.principal, breakGlass: read.breakGlass, expiresAt: read.expiresAt,
    warning: read.kind === 'master' ? 'Master keys are break-glass credentials, not an escalation fallback.'
      : previousRevoked === false ? 'The token from this profile\'s previous browser sign-in could not be revoked; revoke it under Account → Access tokens.' : null,
    preview: null,
  };
}

export async function authLogout(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const profile = selectedProfile(parsed, env);
  const requested = configuredHost(parsed, env);
  if (parsed.values.get('dry-run') === true) {
    const planned = preview('remove-selected-local-bearer-profile', profile, requested, env);
    return { profile: planned.profile, removed: false, remoteRevoked: false, warning: null, preview: planned.preview };
  }
  // Logout selects local custody by name, never by an ephemeral environment bearer.
  // A token browser sign-in issued for this profile alone is revoked on the
  // gateway first; one the person supplied may be in use elsewhere, so it stays.
  const saved = readProfile(env, profile.profile);
  if (saved !== undefined) requireMatchingOrigin(saved.origin, requested?.origin);
  const remoteRevoked = saved?.browserSignIn === undefined ? false
    : await revokeBrowserToken(connection(saved.token, profile, { origin: saved.origin, hostSource: 'profile' }, 'profile', false, true), saved.browserSignIn.keyId);
  // Masking runs before the unlink, so a refusal leaves the profile in place.
  let masked: { name: string; origin: string } | undefined;
  removeProfile(env, profile.profile, (current) => {
    requireMatchingOrigin(current.origin, requested?.origin);
    masked = maskedOutput({ request: { action: 'remove-selected-local-bearer-profile', profile: profile.profile, origin: current.origin },
      output: { name: profile.profile, origin: current.origin } }, [current.token, env.TOKEDEX_TOKEN]);
  });
  const warning = saved?.browserSignIn !== undefined && !remoteRevoked
    ? 'The gateway did not confirm the revocation: the token stays valid until it expires or is revoked under Account → Access tokens.' : null;
  return { profile: masked!, removed: true, remoteRevoked, warning, preview: null };
}
