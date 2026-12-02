import { inspectBearer } from './auth-status.js';
import type { Environment } from './connection.js';
import { CliError } from './errors.js';
import { bearerConnection, getJson, invalidResponse } from './http.js';
import type { ParsedCommand } from './parser.js';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function check(operation: () => Promise<Record<string, unknown>>, unavailable: Record<string, unknown>) {
  try { return await operation(); }
  catch (error: unknown) {
    if (!(error instanceof CliError)) throw error;
    return { ...unavailable, error: error.code };
  }
}

/** Diagnostic failures are independent report fields, never provider or backend probes. */
export async function doctor(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const connection = bearerConnection(parsed, env);
  const connectivity = await check(async () => {
    const value = await getJson(connection, '/healthz');
    if (!record(value) || value.ok !== true || value.service !== 'tokedex') throw invalidResponse();
    return { ok: true, service: 'tokedex' };
  }, { ok: false });
  const login = await check(async () => ({ ok: true, ...await inspectBearer(connection) }), { ok: false });
  const gatewayVersion = await check(async () => {
    const value = await getJson(connection, '/version');
    if (!record(value) || value.service !== 'tokedex' || !record(value.release) ||
      typeof value.release.environment !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/u.test(value.release.environment) ||
      (value.release.commit_sha !== undefined && (typeof value.release.commit_sha !== 'string' || !/^[0-9a-f]{40}$/u.test(value.release.commit_sha)))) throw invalidResponse();
    if (value.release.environment.includes(connection.token) ||
      (typeof value.release.commit_sha === 'string' && value.release.commit_sha.includes(connection.token))) throw invalidResponse();
    return { available: true, environment: value.release.environment, commit: value.release.commit_sha ?? null };
  }, { available: false, environment: null, commit: null });
  return { connection: connectivity, login, gatewayVersion, source: connection.source,
    catalogueVersion: { available: false, version: null, reason: 'The gateway does not expose an authoritative catalogue version.' },
    backend: { available: false, reason: 'Backend details are not exposed by these read-only checks; no backend probes were performed.' } };
}
