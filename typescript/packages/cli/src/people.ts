import { domainToASCII } from 'node:url';
import { configuredHost, selectedProfile } from './connection.js';
import type { Environment } from './connection.js';
import { CliError, usageError } from './errors.js';
import { bearerConnection, invalidResponse, requestJson } from './http.js';
import { maskOutput } from './output-mask.js';
import type { ParsedCommand } from './parser.js';
import { reserveTokenFile } from './profiles.js';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function publicId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(value);
}
function safe(value: Record<string, unknown>, secrets: readonly string[], response?: unknown, request?: Record<string, unknown>): Record<string, unknown> {
  // Inspect the request, full response and output before selection: omitted
  // secret fields must still protect their echoes inside public list entries.
  const masked = maskOutput({ output: value, response, request }, secrets, request === undefined ? {} : { requestRoot: request });
  return record(masked) && record(masked.output) ? masked.output : { notice: 'Output withheld by the CLI masking safety limit.' };
}
function publicInput(value: unknown): string {
  if (!publicId(value)) throw usageError(
    'Invalid public identifier.', 'Use a public id containing ASCII letters, digits, dots, underscores or hyphens, never a credential.');
  return value;
}
function publicRequest(value: Record<string, unknown>, secrets: readonly string[]): void {
  if (JSON.stringify(maskOutput(value, secrets)) !== JSON.stringify(value)) throw usageError(
    'Public request fields must not contain credential material.', 'Use public ids, recipient addresses and non-secret role targets only.');
}
function sessionRequired(): CliError {
  return new CliError(7, 'SESSION_REQUIRED', 'This operation requires an interactive dashboard session and is unavailable to this bearer-only CLI.',
    'Use the gateway dashboard; removal and administrative session revocation also require step-up. No request, credential/profile read or authorization bypass was attempted.');
}
function preview(parsed: ParsedCommand, env: Environment, method: string, path: string, body: unknown, unavailable: boolean) {
  const request = { method, path, body };
  const secrets = env.TOKEDEX_TOKEN ? [env.TOKEDEX_TOKEN] : [];
  publicRequest(request, secrets);
  return safe({ preview: { applied: false, authoritative: false, basis: 'unavailable', request,
    origin: configuredHost(parsed, env)?.origin ?? null, profile: selectedProfile(parsed, env).profile,
    diff: { before: null, after: null }, limitations: [
      'No requests, profile or credential reads, file creation or locks. Current state and gateway authorization are unobserved.',
      ...(unavailable ? ['Execution requires an interactive dashboard session. A null deprovision body is unavailable reviewed decisions, not a valid offboarding request.'] : []),
    ] } }, secrets);
}
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
function nullableText(value: unknown): boolean { return value === null || typeof value === 'string'; }
function oneOf(value: unknown, values: readonly string[]): boolean { return typeof value === 'string' && values.includes(value); }
function timestamp(value: unknown): boolean {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) && Number.isFinite(Date.parse(value));
}
function nullableTime(value: unknown): boolean { return value === null || timestamp(value); }
function actor(value: unknown): boolean {
  return record(value) && oneOf(value.kind, ['master_key', 'operator', 'system', 'management_key', 'user']) &&
    (value.id === null || nonempty(value.id));
}
function scope(value: unknown): boolean {
  return record(value) && Object.keys(value).every((key) => key === 'workspaceId') &&
    (value.workspaceId === undefined || publicId(value.workspaceId));
}
const sessionMethods = ['password', 'oidc', 'master_key', 'management_key', 'invite', 'reset', 'bootstrap'];
export function user(value: unknown): asserts value is Record<string, unknown> {
  if (!record(value) || value.object !== 'user' || !publicId(value.id) || !nonempty(value.displayName) || !nonempty(value.email) ||
    typeof value.emailVerified !== 'boolean' || !oneOf(value.status, ['active', 'disabled', 'deprovisioned']) ||
    !nullableTime(value.statusChangedAt) || typeof value.breakGlass !== 'boolean' || !oneOf(value.via, ['bootstrap', 'invite', 'jit', 'scim']) ||
    !timestamp(value.createdAt) || !actor(value.createdBy) || typeof value.manageable !== 'boolean' || typeof value.signInManageable !== 'boolean' ||
    !Array.isArray(value.assignments) || value.assignments.some((entry) => !record(entry) || !publicId(entry.id) || !publicId(entry.role) ||
      !scope(entry.scope) || !oneOf(entry.source, ['manual', 'idp', 'invite', 'bootstrap']) || !nullableText(entry.providerId) ||
      !nullableTime(entry.expiresAt) || !timestamp(entry.createdAt) || typeof entry.changeable !== 'boolean') ||
    (value.lastSignInAt !== undefined && !nullableTime(value.lastSignInAt)) ||
    (value.lastSignInMethod !== undefined && value.lastSignInMethod !== null && !oneOf(value.lastSignInMethod, sessionMethods)) ||
    (value.identities !== undefined && (!Array.isArray(value.identities) || value.identities.some((entry) => !record(entry) ||
      !publicId(entry.id) || !nonempty(entry.providerId) || !nonempty(entry.issuerHost) || !timestamp(entry.linkedAt) ||
      !oneOf(entry.status, ['linked', 'deprovisioned']))))) throw invalidResponse();
}
function invitation(value: unknown): asserts value is Record<string, unknown> {
  if (!record(value) || value.object !== 'invite' || !publicId(value.id) || (value.email !== null && !nonempty(value.email)) || !nonempty(value.targetLabel) ||
    !record(value.target) || !publicId(value.target.role) ||
    (value.target.workspaceId !== undefined && !publicId(value.target.workspaceId)) ||
    (value.target.accessEndsAt !== undefined && value.target.accessEndsAt !== null &&
      (typeof value.target.accessEndsAt !== 'string' || !Number.isFinite(Date.parse(value.target.accessEndsAt)))) || typeof value.adminGrade !== 'boolean' ||
    !record(value.methods) || typeof value.methods.password !== 'boolean' || !Array.isArray(value.methods.providers) ||
    value.methods.providers.some((provider) => !nonempty(provider)) || !oneOf(value.status, ['pending', 'used', 'expired', 'revoked']) ||
    !timestamp(value.createdAt) || !actor(value.createdBy) || !timestamp(value.expiresAt) || !nullableTime(value.consumedAt) ||
    (value.consumedBy !== null && !publicId(value.consumedBy))) throw invalidResponse();
}
function session(value: unknown): void {
  if (!record(value) || value.object !== 'session' || !publicId(value.id) || !oneOf(value.kind, ['master', 'management_key', 'user']) ||
    !oneOf(value.method, sessionMethods) || !timestamp(value.createdAt) || !timestamp(value.authenticatedAt) || !timestamp(value.lastSeenAt) ||
    !timestamp(value.idleExpiresAt) || !timestamp(value.absoluteExpiresAt) || !nullableTime(value.stepUpUntil) ||
    !record(value.client) || !nullableText(value.client.agent) || !nullableText(value.client.ipPrefix)) throw invalidResponse();
}
function list(value: unknown): asserts value is { object: 'list'; data: unknown[]; page?: unknown } {
  if (!record(value) || value.object !== 'list' || !Array.isArray(value.data)) throw invalidResponse();
}
function inviteTarget(raw: unknown): Record<string, unknown> {
  let target: unknown;
  try { target = JSON.parse(String(raw)) as unknown; } catch { throw usageError('Invalid invitation target JSON.'); }
  if (!record(target) || Object.keys(target).some((key) => !['role', 'workspaceId', 'accessEndsAt'].includes(key))) throw usageError(
    'Invalid invitation target.', 'Use {role} for install scope or {workspaceId, role, accessEndsAt?} for a workspace.');
  publicInput(target.role);
  if (target.workspaceId === undefined) {
    if (Object.keys(target).length !== 1) throw usageError('An install invitation target contains only role.');
  } else {
    publicInput(target.workspaceId);
    if (target.accessEndsAt !== undefined && target.accessEndsAt !== null && (typeof target.accessEndsAt !== 'string' ||
      !timestamp(target.accessEndsAt) || Date.parse(target.accessEndsAt) <= Date.now())) throw usageError(
      'Invalid invitation access end.', 'Use a future zoned ISO-8601 time or null.');
  }
  return target;
}
function deliveryFailure(): CliError {
  return new CliError(1, 'INVITE_CREATED_DELIVERY_FAILED', 'The gateway accepted invitation creation or regeneration, but link delivery failed or could not be confirmed.',
    'Do not repeat the write blindly. Inspect the destination privately and the gateway invitation list; revoke the invitation if its link was not retained. No link is displayed as a fallback.');
}
function invitationLink(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192 || /[\s\x00-\x1f\x7f]/u.test(value)) throw deliveryFailure();
  let url: URL;
  try { url = new URL(value); } catch { throw deliveryFailure(); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search ||
    !/^#invite=tokedex_iv_[A-Za-z0-9_-]+$/u.test(url.hash)) throw deliveryFailure();
  return value;
}

/** Execute the bearer-reachable people routes; session-only actions remain explicit no-dispatch refusals. */
export async function people(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const op = parsed.node.operation!.id;
  const id = parsed.values.has('id') ? publicInput(parsed.values.get('id')) : undefined;
  const userId = parsed.values.has('user-id') ? publicInput(parsed.values.get('user-id')) : undefined;
  let method = 'GET'; let path = ''; let body: Record<string, unknown> | undefined;
  let unavailable = false;
  const mint = op === 'invites.create' || op === 'invites.regenerate';
  switch (op) {
    case 'users.list': path = '/control/v1/users'; break;
    case 'users.show': path = `/control/v1/users/${id!}`; break;
    case 'users.role': {
      const workspaceId = parsed.values.has('workspace-id') ? publicInput(parsed.values.get('workspace-id')) : undefined;
      const scope = workspaceId === undefined ? {} : { workspaceId };
      method = 'PUT'; path = `/control/v1/users/${id!}/role-assignments`;
      body = { assignments: [{ role: publicInput(parsed.values.get('role-id')), scope }], places: [scope] }; break;
    }
    case 'users.disable': case 'users.enable':
      method = 'POST'; path = `/control/v1/users/${id!}/${op.split('.')[1]!}`; body = {}; break;
    case 'users.remove': method = 'POST'; path = `/control/v1/users/${id!}/deprovision`; unavailable = true; break;
    case 'invites.list': path = '/control/v1/invites'; break;
    case 'invites.create': case 'invites.regenerate': {
      method = 'POST'; path = op === 'invites.create' ? '/control/v1/invites' : `/control/v1/invites/${id!}/regenerate`;
      body = op === 'invites.create' ? { target: inviteTarget(parsed.values.get('target')) } : {};
      const hours = parsed.values.get('expires-in-hours');
      if (hours !== undefined) {
        if (typeof hours !== 'number' || hours < 1 || hours > 168) throw usageError('Invitation lifetime must be an integer from 1 to 168 hours.');
        body.expiresInHours = hours;
      }
      const email = parsed.values.get('email');
      if (email !== undefined) {
        if (typeof email !== 'string') throw usageError('Invalid recipient email address.');
        // Match the gateway's recipient normalization before any custody or HTTP access.
        const text = email.normalize('NFKC').trim().toLowerCase();
        const at = text.lastIndexOf('@');
        if (at <= 0 || at === text.length - 1) throw usageError('Invalid recipient email address.');
        const local = text.slice(0, at);
        const domain = domainToASCII(text.slice(at + 1));
        const normalized = `${local}@${domain}`;
        if (!/^[^\s@\p{Cc}]+$/u.test(local) || domain === '' || !domain.includes('.') ||
          domain.split('.').some((label) => label === '') || normalized.length > 254) throw usageError('Invalid recipient email address.');
        body.email = normalized;
      }
      break;
    }
    case 'invites.revoke': method = 'DELETE'; path = `/control/v1/invites/${id!}`; break;
    case 'sessions.list': path = userId ? `/control/v1/users/${userId}/sessions` : '/control/v1/sessions'; unavailable = !userId; break;
    case 'sessions.revoke':
      method = 'DELETE'; path = userId ? `/control/v1/users/${userId}/sessions` : '/control/v1/sessions';
      if (id) path += `/${id}`; unavailable = true; break;
    default: throw new Error('Unknown people operation');
  }
  const request = { method, path, body: body ?? null };
  publicRequest(request, env.TOKEDEX_TOKEN ? [env.TOKEDEX_TOKEN] : []);
  if (method !== 'GET' && parsed.values.get('dry-run') === true) return preview(parsed, env, method, path, body ?? null, unavailable);
  if (unavailable) throw sessionRequired();
  const connection = bearerConnection(parsed, env);
  publicRequest(request, [connection.token]);
  const file = parsed.values.get('token-file');
  const destination = mint && typeof file === 'string' ? reserveTokenFile(file, connection.token) : undefined;
  let accepted = false;
  try {
    const value = await requestJson(connection, path, { method, ...(body === undefined ? {} : { body }) });
    accepted = method !== 'GET';
    if (mint) {
      // Deliver the only link before optional metadata checks. A masked URL is not a usable link.
      if (!record(value)) { if (destination) throw deliveryFailure(); throw invalidResponse(); }
      let link: string;
      try { link = invitationLink(value.url); } catch (error: unknown) { if (destination) throw error; throw invalidResponse(); }
      try { destination?.deliver(link); } catch { throw deliveryFailure(); }
      invitation(value);
      // Regeneration returns a NEW invitation; replaces binds the requested resource.
      if (op === 'invites.regenerate' && (value.replaces !== id || value.id === id)) throw invalidResponse();
      // Include the entire response in masking so secret-bearing fields protect innocent echoes too.
      return safe({ invite: value, delivery: { delivered: !!destination, destination: destination ? 'token-file' : 'none' }, preview: null }, [connection.token, link], value, request);
    }
    if (op === 'users.list') {
      list(value); value.data.forEach(user);
      if (!record(value.page) || (value.page.next !== null && !publicId(value.page.next)) || value.page.hasMore !== (value.page.next !== null)) throw invalidResponse();
      return safe({ users: value.data, hasMore: value.page.hasMore, nextCursor: value.page.next }, [connection.token], value, request);
    }
    if (op.startsWith('users.')) {
      user(value); if (value.id !== id) throw invalidResponse();
      return safe({ user: value, ...(accepted ? { preview: null } : {}) }, [connection.token], value, request);
    }
    if (op === 'invites.list') { list(value); value.data.forEach(invitation); return safe({ invites: value.data }, [connection.token], value, request); }
    if (op === 'invites.revoke') {
      invitation(value); if (value.id !== id) throw invalidResponse();
      return safe({ invite: value, preview: null }, [connection.token], value, request);
    }
    list(value);
    value.data.forEach(session);
    return safe({ sessions: value.data }, [connection.token], value, request);
  } catch (error: unknown) {
    if (mint && !accepted && error instanceof CliError && error.code === 'CHANGE_APPLIED_RESPONSE_INVALID') throw new CliError(1,
      'INVITE_CREATED_RESPONSE_INVALID', 'The gateway accepted invitation creation or regeneration, but its link could not be read safely. No link was retained.',
      'Inspect gateway invitation state and revoke the invitation if its link was lost. Do not repeat the write blindly; no automatic retry or secret fallback was attempted.');
    if (accepted && mint) {
      if (error instanceof CliError && error.code === 'INVITE_CREATED_DELIVERY_FAILED') throw error;
      throw new CliError(1, 'INVITE_CREATED_RESPONSE_INVALID', destination
        ? 'The invitation was created or regenerated and link delivery completed, but its public metadata was invalid.'
        : 'The invitation was created or regenerated, but its response was invalid. No link was retained (--secretless).',
      'Inspect gateway state before repeating the write. Retained link custody, if any, is unchanged; no link is displayed as a fallback.');
    }
    if (accepted) throw new CliError(1, 'CHANGE_APPLIED_RESPONSE_INVALID', 'The gateway accepted the write, but its response was invalid.',
      'Inspect gateway state before repeating the write. No automatic retry was attempted.');
    throw error;
  } finally {
    try { destination?.close(); } catch {
      if (accepted) throw deliveryFailure();
      throw new CliError(1, 'TOKEN_FILE_CLEANUP_UNCERTAIN', 'Cleanup of the unused invitation destination could not be confirmed.',
        'Inspect the destination privately and gateway state before further action. The write may have an unknown outcome; no cleanup or gateway retry was attempted.');
    }
  }
}
