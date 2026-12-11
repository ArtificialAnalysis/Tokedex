import { inspectBearer } from './auth-status.js';
import type { Environment } from './connection.js';
import { CliError } from './errors.js';
import { bearerConnection, getJson, invalidResponse } from './http.js';
import type { ParsedCommand } from './parser.js';
import { seenNotices } from './update-notice.js';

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

const RELEASE_VERSION = /^(?:source|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u;
const ENVIRONMENT = /^[a-z][a-z0-9-]{0,31}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const DIGEST = /^sha256:[0-9a-f]{64}$/u;
const STABLE = /^\d+\.\d+\.\d+$/u;
const UPDATE_STATES = new Set(['available', 'current', 'unknown', 'off', 'source']);

/** The gateway's daily release check, checked field by field; anything else reads as unavailable. */
function updateFields(value: unknown): Record<string, unknown> {
  if (!record(value) || typeof value.state !== 'string' || !UPDATE_STATES.has(value.state)
    || (value.latest !== null && (typeof value.latest !== 'string' || !STABLE.test(value.latest)))
    || (value.url !== null && value.url !== `https://github.com/ArtificialAnalysis/Tokedex/releases/tag/v${String(value.latest)}`)
    || (value.checkedAt !== null && !Number.isSafeInteger(value.checkedAt))
    || (value.catalogue !== null && value.catalogue !== 'known' && value.catalogue !== 'check')) return { available: false };
  // A safe integer can still lie outside the range a Date holds.
  const checkedAt = value.checkedAt === null ? null : new Date(value.checkedAt as number);
  if (checkedAt !== null && Number.isNaN(checkedAt.getTime())) return { available: false };
  return { available: true, state: value.state, latest: value.latest, url: value.url, checkedAt: checkedAt?.toISOString() ?? null, catalogue: value.catalogue };
}

interface ReleaseFields {
  readonly gatewayVersion: Record<string, unknown>;
  readonly catalogueVersion: Record<string, unknown>;
}

/** `GET /control/v1/release`, checked field by field: nothing else in the reply is reported. */
function releaseFields(value: unknown, token: string): ReleaseFields {
  if (!record(value) || value.object !== 'release' || typeof value.version !== 'string' || !RELEASE_VERSION.test(value.version)
    || typeof value.environment !== 'string' || !ENVIRONMENT.test(value.environment)
    || (value.commit !== null && (typeof value.commit !== 'string' || !COMMIT.test(value.commit)))) throw invalidResponse();
  const catalogue = value.catalogue;
  if (catalogue !== null && (!record(catalogue) || typeof catalogue.revision !== 'string' || !DIGEST.test(catalogue.revision)
    || typeof catalogue.releaseRevision !== 'string' || !DIGEST.test(catalogue.releaseRevision)
    || catalogue.isReleaseCatalogue !== (catalogue.revision === catalogue.releaseRevision))) throw invalidResponse();
  // A reply that echoes the credential is not reported, whatever its shape.
  if ([value.version, value.environment, value.commit].some((field) => typeof field === 'string' && field.includes(token))) throw invalidResponse();
  return {
    gatewayVersion: { available: true, version: value.version, environment: value.environment, commit: value.commit, update: updateFields(value.update) },
    catalogueVersion: catalogue === null
      ? { available: false, revision: null, releaseRevision: null, isReleaseCatalogue: null, reason: 'The gateway runs without an installed catalogue.' }
      : { available: true, revision: catalogue.revision, releaseRevision: catalogue.releaseRevision, isReleaseCatalogue: catalogue.isReleaseCatalogue },
  };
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
  // The exact release and catalogue are behind sign-in, so this read uses the same bearer as the login check.
  let release: ReleaseFields;
  try { release = releaseFields(await getJson(connection, '/control/v1/release'), connection.token); }
  catch (error: unknown) {
    if (!(error instanceof CliError)) throw error;
    release = {
      gatewayVersion: { available: false, version: null, environment: null, commit: null, error: error.code },
      catalogueVersion: { available: false, revision: null, releaseRevision: null, isReleaseCatalogue: null, error: error.code },
    };
  }
  const { gatewayVersion, catalogueVersion } = release;
  return { connection: connectivity, login, gatewayVersion, source: connection.source, catalogueVersion, notices: seenNotices(),
    backend: { available: false, reason: 'Backend details are not exposed by these read-only checks; no backend probes were performed.' } };
}
