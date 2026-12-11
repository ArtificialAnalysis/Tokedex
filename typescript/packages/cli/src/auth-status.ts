import type { HttpResponseBody, HttpRoute } from '@tokedex/gateway/http-types';
import type { ParsedCommand } from './parser.js';
import { bearerConnection, getJson, invalidResponse } from './http.js';
import type { BearerConnection } from './connection.js';
import { maskedOutput } from './masked-output.js';
import { seenNotices } from './update-notice.js';

type Me = HttpResponseBody<'GET /control/v1/me'>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validate the raw reply exactly as before; callers mask its projection together with the whole reply. */
export async function readPrincipal(connection: BearerConnection) {
  const route = 'GET /control/v1/me' satisfies HttpRoute;
  const path = route.slice(4);
  const value = await getJson(connection, path);
  const text = (input: unknown): input is string => typeof input === 'string' && input.length > 0 && input.length <= 4096 &&
    !/[\x00-\x1f\x7f]/u.test(input) && !input.includes(connection.token);
  const strings = (input: unknown): input is string[] => Array.isArray(input) && input.length <= 10_000 && input.every(text);
  if (!record(value) || value.object !== 'principal' || (value.via !== 'bearer' && value.via !== 'pat') ||
    (value.kind !== 'master' && value.kind !== 'management_key' && value.kind !== 'user') ||
    (value.id !== null && !text(value.id)) || (value.kind === 'master' ? value.id !== null : value.id === null) || !text(value.name) ||
    typeof value.breakGlass !== 'boolean' || (value.kind !== 'master' && value.breakGlass) ||
    !strings(value.permissions) || !strings(value.installPermissions)) throw invalidResponse();
  // When the presenting key ends; null when it never does (the master key, an admin key without an expiry).
  const expiresAt = value.expiresAt ?? null;
  if (expiresAt !== null && (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)))) throw invalidResponse();
  const principal = { kind: value.kind, id: value.id, name: value.name } satisfies Pick<Me, 'kind' | 'id' | 'name'>;
  return {
    request: { method: 'GET', path }, response: value, kind: value.kind, breakGlass: value.breakGlass satisfies Me['breakGlass'],
    expiresAt: expiresAt satisfies Me['expiresAt'] | null,
    output: { principal, permissions: value.permissions satisfies Me['permissions'],
      installPermissions: value.installPermissions satisfies Me['installPermissions'] },
  };
}

/** Validate, then mask the public projection with the whole reply before selection or jq; provenance stays CLI-owned. */
export async function inspectBearer(connection: BearerConnection): Promise<Record<string, unknown>> {
  const read = await readPrincipal(connection);
  const output = maskedOutput(read, [connection.token]);
  return { ...output, breakGlass: read.breakGlass, expiresAt: read.expiresAt, source: connection.source };
}

export async function authStatus(parsed: ParsedCommand, env: Readonly<Record<string, string | undefined>>): Promise<Record<string, unknown>> {
  return { ...await inspectBearer(bearerConnection(parsed, env)), notices: seenNotices() };
}
