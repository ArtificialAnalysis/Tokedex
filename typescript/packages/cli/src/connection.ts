import { commandName } from './command-name.js';
import { CliError, usageError } from './errors.js';
import type { ParsedCommand } from './parser.js';

export type Environment = Readonly<Record<string, string | undefined>>;

export function canonicalOrigin(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') throw usageError('No gateway host is set.',
    `Sign in with: ${commandName} auth login --host https://<your-gateway> (on the server itself: ${commandName} auth login --host http://localhost:4000). Or pass --host or set TOKEDEX_HOST.`);
  const invalid = () => usageError('The gateway host is not a valid root origin.',
    'Use an HTTPS origin (HTTP only for localhost, 127.0.0.1 or [::1]); omit userinfo, paths, query and fragment.');
  // Reject alternate spellings before URL normalization can make them loopback roots.
  const match = /^(https?):\/\/(\[[0-9a-f:.]+\]|[^:/\\?#@%\s]+)(?::([0-9]+))?\/?$/iu.exec(raw);
  if (!match) throw invalid();
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid(); }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw invalid();
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(match[2]!.toLowerCase()))) throw invalid();
  return url.origin;
}

export function selectedProfile(parsed: ParsedCommand, env: Environment) {
  const profileSource = parsed.explicitOptions.has('profile') ? 'flag' : env.TOKEDEX_PROFILE !== undefined ? 'environment' : 'default';
  const profile = profileSource === 'flag' ? parsed.values.get('profile') : profileSource === 'environment' ? env.TOKEDEX_PROFILE : 'default';
  if (typeof profile !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(profile)) {
    throw usageError('Invalid profile name.', 'Use 1-64 lowercase ASCII letters, digits, dots, underscores or hyphens, starting with a lowercase letter or digit.');
  }
  return { profile, profileSource };
}

export function configuredHost(parsed: ParsedCommand, env: Environment) {
  const explicit = parsed.explicitOptions.has('host');
  if (!explicit && env.TOKEDEX_HOST === undefined) return undefined;
  return { origin: canonicalOrigin(explicit ? parsed.values.get('host') : env.TOKEDEX_HOST), hostSource: explicit ? 'flag' : 'environment' };
}

export function environmentBearerHost(parsed: ParsedCommand, env: Environment) {
  const host = configuredHost(parsed, env);
  if (!host) throw usageError('An environment bearer requires an explicitly configured host.',
    'Set --host or TOKEDEX_HOST when supplying TOKEDEX_TOKEN; saved profile origins are never used for environment bearers.');
  return host;
}

export function bearerToken(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192 || !/^[A-Za-z0-9._~+/-]+=*$/u.test(value)) {
    throw new CliError(3, 'CREDENTIAL_REQUIRED', 'A valid bearer credential is required.',
      'Supply a nonempty bearer token without whitespace, or sign in with auth login.');
  }
  return value;
}

export function requireMatchingOrigin(saved: string, requested: string | undefined): void {
  if (requested !== undefined && saved !== requested) throw new CliError(3, 'PROFILE_HOST_MISMATCH',
    'The selected profile is bound to a different origin.',
    'Select its original host or explicitly log in again with a supplied token for the intended host. No stored credential was sent.');
}

export function connection(token: string, profile: ReturnType<typeof selectedProfile>,
  host: { origin: string; hostSource: string }, credential: string, ephemeral: boolean, browserSignIn = false) {
  if (profile.profile.includes(token) || host.origin.includes(token)) throw usageError('Connection metadata must not contain the bearer credential.', 'Use a non-secret profile label and gateway origin.');
  // browserSignIn: the token came from browser sign-in rather than being supplied.
  return { token, source: { ...profile, ...host, credential, ephemeral, browserSignIn } };
}

export type BearerConnection = ReturnType<typeof connection>;
