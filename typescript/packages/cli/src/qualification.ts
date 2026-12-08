import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { QualificationFailure } from '@tokedex/gateway/http-types';
import { configuredHost, requireMatchingOrigin, selectedProfile, type Environment } from './connection.js';
import { CliError, usageError } from './errors.js';
import { invalidResponse, qualificationJson } from './http.js';
import type { OutputStreams } from './main.js';
import { maskedOutput } from './masked-output.js';
import { assertPublicStrings } from './keys.js';
import type { ParsedCommand } from './parser.js';
import { readQualificationProfile, saveQualificationProfile } from './profiles.js';
import { openBrowser } from './open.js';

const record = (input: unknown): input is Record<string, unknown> => input !== null && typeof input === 'object' && !Array.isArray(input);
const humanRequired = () => new CliError(3, 'HUMAN_APPROVAL_REQUIRED', 'Qualification requires a dashboard-approved human device session, never a management, inference or master key.', 'Unset TOKEDEX_TOKEN and run models custom qualify again with --host <gateway-origin>: it opens dashboard approval. Approve again after expiry or browser sign-out.');

/** Establish only qualification authority, independently of any bearer profile. */
async function qualificationLogin(parsed: ParsedCommand, env: Environment, streams: Pick<OutputStreams, 'stderr'>, savedOrigin?: string): Promise<Record<string, unknown>> {
  if (env.TOKEDEX_TOKEN !== undefined || parsed.values.has('value-file') || parsed.values.get('value-stdin') === true) throw humanRequired();
  const host = configuredHost(parsed, env) ?? (savedOrigin === undefined ? undefined : { origin: savedOrigin });
  if (host === undefined) throw usageError('Device approval requires an explicit --host or TOKEDEX_HOST.');
  const profile = selectedProfile(parsed, env).profile;
  if (parsed.values.get('dry-run')) return { profile: { name: profile, origin: host.origin }, principal: null, breakGlass: false, warning: null, preview: { applied: false } };
  const secret = randomBytes(32).toString('base64url');
  const started = await qualificationJson(host.origin, null, '/control/v1/qualification-device/start', { method: 'POST', body: { secret } });
  if (!record(started) || typeof started.code !== 'string' || !/^[a-f0-9]{24}$/u.test(started.code) || typeof started.expiresAt !== 'string') throw invalidResponse();
  const deadline = Math.min(Date.now() + 5 * 60_000, Date.parse(started.expiresAt));
  if (!Number.isFinite(deadline) || deadline <= Date.now()) throw invalidResponse();
  // The challenge is public. The proof never appears in URLs, diagnostics or output.
  const url = new URL('/?qualification-device=1', host.origin).href;
  streams.stderr(`Open ${url}\nSign in as a human administrator and approve challenge: ${started.code}\nOnly approve a challenge shown by your own CLI.\n`);
  await openBrowser(url, env, parsed.values.get('no-browser') === true).catch(() => false);
  while (Date.now() < deadline) {
    await delay(7000);
    const reply = await qualificationJson(host.origin, null, '/control/v1/qualification-device/redeem', { method: 'POST', body: { code: started.code, secret }, mutating: true });
    if (!record(reply) || typeof reply.pending !== 'boolean') throw invalidResponse();
    if (reply.pending) continue;
    if (typeof reply.expiresAt !== 'string' || !Number.isFinite(Date.parse(reply.expiresAt))) throw invalidResponse();
    saveQualificationProfile(env, profile, { version: 1, kind: 'qualification-device', origin: host.origin, token: `${started.code}.${secret}` });
    return { profile: { name: profile, origin: host.origin }, principal: { kind: 'human-qualification-session' }, breakGlass: false, warning: 'Qualification-only authority expires with the original fresh sign-in or browser session, whichever ends first.', preview: null };
  }
  throw humanRequired();
}

async function credential(parsed: ParsedCommand, env: Environment, streams: Pick<OutputStreams, 'stderr'>) {
  if (env.TOKEDEX_TOKEN !== undefined) throw humanRequired();
  let saved = readQualificationProfile(env, selectedProfile(parsed, env).profile);
  if (saved !== undefined) {
    requireMatchingOrigin(saved.origin, configuredHost(parsed, env)?.origin);
    try {
      // Safe pre-start read: only a definitive authentication refusal may ask
      // for new approval. No spending start is ever retried or replayed.
      await qualificationJson(saved.origin, saved.token, '/control/compiled/custom-models', { method: 'GET' });
      return saved;
    } catch (error) {
      if (!(error instanceof CliError) || !['AUTHENTICATION_FAILED', 'FORBIDDEN'].includes(error.code)) throw error;
    }
  }
  await qualificationLogin(parsed, env, streams, saved?.origin);
  saved = readQualificationProfile(env, selectedProfile(parsed, env).profile);
  if (saved === undefined) throw humanRequired();
  return saved;
}

function cap(value: unknown): string {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)(?:\.\d{1,9})?$/u.test(value)) throw usageError('Qualification requires 0 < --cap-usd <= 0.10, with at most 9 decimal places.');
  const [whole, fraction = ''] = value.split('.');
  const nano = BigInt(whole!) * 1_000_000_000n + BigInt(fraction.padEnd(9, '0'));
  if (nano <= 0n || nano > 100_000_000n) throw usageError('Qualification requires 0 < --cap-usd <= 0.10.');
  return value;
}

function selectedProvider(parsed: ParsedCommand): string | undefined {
  const provider = parsed.values.get('provider');
  if (provider === undefined) return undefined;
  if (typeof provider !== 'string' || provider.length > 128 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(provider)) throw usageError('--provider must name a provider ID.');
  assertPublicStrings(provider);
  return provider;
}

async function readModel(origin: string, token: string, publicModelId: string, provider?: string): Promise<Record<string, unknown>> {
  const reply = await qualificationJson(origin, token, '/control/compiled/custom-models', { method: 'GET' });
  if (!record(reply) || !Array.isArray(reply.customModels)) throw invalidResponse();
  const matches = reply.customModels.filter((value: unknown) => record(value) && value.publicModelId === publicModelId && (provider === undefined || value.provider === provider));
  if (matches.length > 1) throw usageError('Several providers serve this model. Choose the provider to qualify with --provider.');
  const model: unknown = matches[0];
  if (!record(model) || typeof model.revision !== 'string') throw invalidResponse();
  return model;
}

/** One start only. A lost acknowledgement never becomes a second spending attempt. */
export async function qualify(parsed: ParsedCommand, env: Environment, streams: Pick<OutputStreams, 'stderr'>): Promise<Record<string, unknown>> {
  const capUsd = cap(parsed.values.get('cap-usd'));
  if (parsed.values.get('consent') !== true) throw usageError('Explicit --consent is required: at most four calls, each up to 128 output tokens, charged to a temporary model-restricted key with total budget equal to --cap-usd.');
  const publicModelId = parsed.arguments[0]!;
  const requestedProvider = selectedProvider(parsed);
  const workspaceId = parsed.values.get('workspace');
  if (parsed.values.get('dry-run')) return { publicModelId, ...(requestedProvider === undefined ? {} : { provider: requestedProvider }),
    runId: null, status: 'not-started', failure: null, preview: { applied: false, capUsd, workspaceId, maxCalls: 4, maxOutputTokens: 128 } };
  const saved = await credential(parsed, env, streams);
  const model = await readModel(saved.origin, saved.token, publicModelId, requestedProvider);
  const provider = typeof model.provider === 'string' ? model.provider : undefined;
  assertPublicStrings(provider, saved.token);
  const target = provider === undefined ? {} : { provider };
  const previousRunId = record(model.qualification) ? model.qualification.runId : undefined;
  if (previousRunId !== undefined && typeof previousRunId !== 'string') throw invalidResponse();
  streams.stderr(`Approved fixed test: at most 4 calls, 128 output tokens per call; total budget USD ${capUsd}. Transport interruption does not cancel it.\n`);
  const accepted = await qualificationJson(saved.origin, saved.token, `/control/compiled/custom-models/${encodeURIComponent(publicModelId)}/qualification${provider === undefined ? '' : `?provider=${encodeURIComponent(provider)}`}`, {
    method: 'POST', body: { revision: model.revision, ...(previousRunId === undefined ? {} : { previousRunId }), workspaceId, capUsd, consent: true },
  });
  if (!record(accepted) || accepted.publicModelId !== publicModelId || accepted.provider !== provider || typeof accepted.runId !== 'string' || !/^[a-f0-9-]{36}$/u.test(accepted.runId) || accepted.status !== 'testing') {
    throw new CliError(7, 'QUALIFICATION_ACK_UNKNOWN', 'Qualification may have started, but no safe accepted run handle was received.', 'Inspect dashboard state; never repeat this start blindly. No retry or cancellation was sent.');
  }
  const runId = accepted.runId;
  streams.stderr(`testing: run ${runId}. Cancel only with qualify cancel <publicModelId> --run-id ${runId}.\n`);
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    const current = await readModel(saved.origin, saved.token, publicModelId, provider);
    const progress = current.qualification;
    if (!record(progress) || progress.runId !== runId) throw new CliError(6, 'QUALIFICATION_CHANGED', 'The accepted qualification run is no longer the model\'s current run.', 'Inspect the dashboard; no new start or cancellation was sent.');
    if (progress.status === 'enabled' || progress.status === 'failed') {
      // Exhaustive against the existing server DTO, erased from the CLI release.
      const reasons = { missing_credential: true, upstream_auth: true, upstream_not_found: true, upstream_rate_limited: true, upstream_error: true, timeout: true, protocol_mismatch: true, cap_exceeded: true, cancelled: true, stale: true, incompatible: true, interrupted: true } satisfies Record<QualificationFailure, true>;
      const failure = typeof progress.failure === 'string' && Object.hasOwn(reasons, progress.failure) ? progress.failure : null;
      return maskedOutput({ request: { publicModelId, ...target, capUsd, workspaceId }, response: current, output: { publicModelId, ...target, runId, status: progress.status, failure, preview: null } }, [saved.token]);
    }
    if (progress.status !== 'testing') throw invalidResponse();
    await delay(1000);
  }
  return { publicModelId, ...target, runId, status: 'testing', failure: null, preview: null };
}

export async function qualifyCancel(parsed: ParsedCommand, env: Environment, streams: Pick<OutputStreams, 'stderr'>): Promise<Record<string, unknown>> {
  const publicModelId = parsed.arguments[0]!;
  const provider = selectedProvider(parsed);
  const target = provider === undefined ? {} : { provider };
  const runId = parsed.values.get('run-id');
  if (typeof runId !== 'string' || !/^[a-f0-9-]{36}$/u.test(runId)) throw usageError('Cancellation requires the exact accepted --run-id.');
  if (parsed.values.get('dry-run')) return { publicModelId, ...target, runId, cancelled: false, preview: { applied: false } };
  const saved = await credential(parsed, env, streams);
  const reply = await qualificationJson(saved.origin, saved.token, `/control/compiled/custom-models/${encodeURIComponent(publicModelId)}/qualification/cancel${provider === undefined ? '' : `?provider=${encodeURIComponent(provider)}`}`, { method: 'POST', body: { runId } });
  if (!record(reply) || reply.cancelled !== true) throw invalidResponse();
  return maskedOutput({ request: { publicModelId, ...target, runId }, response: reply, output: { publicModelId, ...target, runId, cancelled: true, preview: null } }, [saved.token]);
}
