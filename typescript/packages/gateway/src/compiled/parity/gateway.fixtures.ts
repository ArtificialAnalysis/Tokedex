// The parity reference: one compiled gateway per case on loopback, its
// upstream calls served from the case's recorded exchanges, driven by the
// system curl. What curl sends and receives becomes the case's golden.
import { execFile } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { serve } from '@hono/node-server';
import { createRequestAuthorizerRegistry } from '@tokedex/core/provider-utils';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { getInstalledComposition, resolveAuthProfile, trustedBindingCredentials } from '@tokedex/provider-runtime-assets/trusted-composition';

import {
  compressRepeats, expandCase, expandRepeats, normalizeContext, normalizeResult, normalizeRules, normalizeUpstreamRequest, operation, repeatsOf, parseSseText, replayFetch, responseId, responseText, nativeCallId, nativeCallIds,
  stabilizer, streamError, streamPayloads, substituteStep,
  type GatewayRequestRecord, type GatewayResponseRecord, type GoldenOutcome, type Json, type JsonObject, type ParityCase, type ParityGolden, type RecordedUpstreamRequest,
} from '../../../../sdk/src/parity.fixtures.js';
import { Router } from '../../../../sdk/src/index.js';
import { observe, refusal, type Observation } from '../../../../sdk/src/parity-observe.fixtures.js';
import { computeMasterKeyVerifier } from '../../auth/master-key.js';
import { computeVerifier } from '../../auth/credential-verifier.js';
import type { RequestLogEntry } from '../../logging/logger.js';
import type { CompiledGatewayDeps } from '../app/gateway-inputs.js';
import { startCompiledNodeGateway } from '../node.js';
import { compiledAnthropicMessagesBinding, compiledGoogleGenerateContentBinding, compiledOpenAiChatBinding, compiledResponsesBinding } from '../standard-bindings.js';

const AUTH_ENV = { TOKEDEX_VERIFIER_ROOT: 'a'.repeat(64), TOKEDEX_FINGERPRINT_KEY: 'offline-parity-fingerprint' };
const KEY_ID = '01J00000000000000000000PAR';
/** The inference key curl presents: a fixed virtual key, so its owner scope (cache affinity) is the same every run. */
export const PARITY_API_KEY = `tokedex_vk_${KEY_ID}_${'parity-fixture-secret'.padEnd(43, '0')}`;
/** The continuation and cache owner the gateway derives from that key; the embedded SDKs are given the same. */
export const PARITY_OWNER_KEY = `virtual:${KEY_ID}`;
/** The operator key, for the gateway's operator routes. */
export const PARITY_MASTER_KEY = 'offline-parity-master';

/** The four native client dialects the gateway installs. */
export const parityBindings = () => [compiledResponsesBinding(), compiledAnthropicMessagesBinding(), compiledOpenAiChatBinding(), compiledGoogleGenerateContentBinding()];

/** Gateway composition for one case: its authority, credentials and recorded upstream. */
export function parityGatewayDeps(authority: { readonly tenantId: string; readonly deployments: readonly { readonly credentialResolverRef: { readonly reference: string } }[] }, credentials: Record<string, string>, fetchImpl: typeof fetch, logger: (entry: RequestLogEntry) => void = () => {}, nowMs?: number): CompiledGatewayDeps {
  const credentialNames = new Set([
    ...authority.deployments.map((deployment) => deployment.credentialResolverRef.reference),
    ...trustedBindingCredentials().map((binding) => binding.credential),
  ]);
  // The gateway's own authorizers, so a signed host (Bedrock's SigV4) signs as it serves; a fixed clock keeps the case deterministic.
  const now = () => nowMs ?? Date.UTC(2026, 0, 2);
  const authorizers = createRequestAuthorizerRegistry({ kinds: ['static-header', 'aws-sigv4', 'oauth2-jwt-bearer'], fetch: fetchImpl, now });
  return {
    // The gateway checks public tool reservations against the same clock as native leases.
    now,
    tenantId: authority.tenantId,
    compiled: {
      input: authority, composition: getInstalledComposition(),
      ports: {
        now,
        continuationStore: createInMemoryContinuationLeaseStore({ now }),
        fetchImpl,
        slotResolver: { resolve: ({ deployment }, slot) => (!credentialNames.has(slot.reference)
          && !slot.reference.startsWith('TOKEDEX_')
          && Object.values(deployment.slotResolverRefs ?? {}).some((ref) => ref.reference === slot.reference)
          ? credentials[slot.reference] : undefined) },
        authentication: {
          resolve: ({ tenantId, deployment }: { tenantId: string; deployment: { providerTenantId: string; credentialResolverRef: { reference: string } } }, compiledOperation: Parameters<typeof resolveAuthProfile>[0]) => {
            const reference = deployment.credentialResolverRef.reference;
            return authorizers.authorizer(resolveAuthProfile(compiledOperation), { tenantId, providerTenantId: deployment.providerTenantId, reference }, {
              candidateId: reference, read: () => credentials[reference]!, readCompanion: (name: string) => credentials[name],
            });
          },
          isReady: ({ deployment }: { deployment: { credentialResolverRef: { reference: string } } }) => Boolean(credentials[deployment.credentialResolverRef.reference]),
        },
      },
    },
    bindings: parityBindings(),
    authEnv: AUTH_ENV,
    logger,
    // Every member admission a ModelGroup request makes, for case expectations.
    modelGroupAdmissionLog: true,
    auth: {
      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(PARITY_MASTER_KEY, AUTH_ENV) },
      virtualKeys: [{ keyId: KEY_ID, verifier: computeVerifier(PARITY_API_KEY, AUTH_ENV) }],
    },
  };
}

export interface StartedParityGateway {
  readonly baseUrl: string;
  readonly requests: RecordedUpstreamRequest[];
  /** The request log, admissions included. */
  readonly logs: readonly RequestLogEntry[];
  readonly routes: readonly { readonly method: string; readonly path: string }[];
  /** The inference key this gateway accepts. */
  readonly apiKey: string;
  close(): Promise<void>;
}

/**
 * A gateway with user management on, as the limits harness composes it: one
 * inference key limited to 60 requests a minute, with a total key budget and
 * a monthly organisation budget, on a fixed clock.
 */
async function startManagedGateway(): Promise<StartedParityGateway> {
  const { limitsHarness } = await import('../../limits/limits.fixtures.js');
  const harness = await limitsHarness();
  const { keyId, token } = await harness.key({ allowedModels: [harness.model.model], limits: { rpm: 60 } });
  await harness.price('1000000');
  await harness.budget({ target: { kind: 'key', id: keyId }, window: 'total', limitNanoUsd: 20e9 });
  await harness.budget({ target: { kind: 'org' }, window: 'month', limitNanoUsd: 500e9 });
  const server = serve({ fetch: harness.app.fetch, hostname: '127.0.0.1', port: 0 });
  if (!server.listening) await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests: [], logs: [], apiKey: token,
    routes: harness.app.routes.map(({ method, path }) => ({ method, path })),
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await harness.runtime.close();
    },
  };
}

export async function startParityGateway(kase: ParityCase, authority: never, port = 0): Promise<StartedParityGateway> {
  if (kase.gateway === 'user-management') return startManagedGateway();
  const requests: RecordedUpstreamRequest[] = [];
  const logs: RequestLogEntry[] = [];
  const started = await startCompiledNodeGateway(parityGatewayDeps(authority, kase.credentials, replayFetch(kase.upstream, requests), (entry) => { logs.push(entry); }, kase.router?.nowMs), { port, hostname: '127.0.0.1' });
  return {
    baseUrl: `http://127.0.0.1:${started.port}`, requests, logs, apiKey: PARITY_API_KEY,
    routes: started.gateway.app.routes.map(({ method, path }) => ({ method, path })),
    close: started.close,
  };
}

/** The HTTP request a step makes: its route, its body and its headers. */
export function stepRequest(step: ParityCase['steps'][number], body: JsonObject, apiKey = PARITY_API_KEY): { method: string; path: string; headers: Record<string, string>; body: JsonObject | undefined } {
  const op = operation(step.operation);
  // Gemini's routes take Google's key header, as its clients send it.
  const gemini = /\}:|^\/(?:upload\/)?v1beta\//u.test(op.route.path);
  const payload: JsonObject = { ...body };
  let path = step.path ?? op.route.path;
  // Path parameters (`{model}`, `{id}`, a rest-of-path `{model+}` or Hono's `:id`) come from the body.
  path = path.replace(/\{(\w+)\+?\}|(?<=\/):(\w+)(?=\/|$)/gu, (_match, braced: string | undefined, colon: string | undefined) => {
    const name = (braced ?? colon)!;
    const value = encodeURIComponent(String(payload[name]));
    delete payload[name];
    return value;
  });
  const query = new URLSearchParams(op.route.query);
  // A GET's remaining fields are its query, as the SDK clients send them.
  if (op.route.method === 'GET') for (const [key, value] of Object.entries(payload)) query.append(key, String(value));
  if (query.size > 0) path += `?${query}`;
  if (op.route.body !== undefined) Object.assign(payload, op.route.body);
  // A request whose fields all went to its path (a Batch cancel) has no body, as the SDK clients send it.
  const sendsBody = op.route.method !== 'GET' && op.route.method !== 'DELETE' && Object.keys(payload).length > 0;
  const headers: Record<string, string> = {
    ...(sendsBody ? { 'content-type': 'application/json' } : {}),
    ...(gemini ? { 'x-goog-api-key': apiKey } : { authorization: `Bearer ${apiKey}` }),
    ...step.headers,
    ...step.curlHeaders,
  };
  return { method: op.route.method, path, headers, body: sendsBody ? payload : undefined };
}

export interface CurlExchange {
  readonly command: string;
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** Run one request with the system curl; the returned command reproduces it against a gateway serving this case. */
export async function curl(baseUrl: string, request: ReturnType<typeof stepRequest>): Promise<CurlExchange> {
  const directory = await mkdtemp(join(tmpdir(), 'parity-curl-'));
  try {
    const headerFile = join(directory, 'headers');
    const bodyFile = join(directory, 'body');
    const requestFile = join(directory, 'request.json');
    const args = ['--silent', '--show-error', '--http1.1', '--no-buffer', '--max-time', '60', '--request', request.method,
      ...Object.entries(request.headers).flatMap(([name, value]) => ['--header', `${name}: ${value}`])];
    const shown = [...args];
    if (request.body !== undefined) {
      const json = JSON.stringify(request.body);
      await writeFile(requestFile, json);
      args.push('--data-binary', `@${requestFile}`);
      shown.push('--data-binary', json);
    }
    args.push('--dump-header', headerFile, '--output', bodyFile, '--write-out', '%{http_code}', `${baseUrl}${request.path}`);
    shown.push(`${baseUrl}${request.path}`);
    const command = ['curl', ...shown.map(shellQuote)].join(' ');
    const status = await new Promise<string>((resolve, reject) => {
      execFile('curl', args, { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`curl failed (${error.message.trim()}): ${stderr}\n${command}`));
        else resolve(stdout);
      });
    });
    const headers: Record<string, string> = {};
    for (const line of (await readFile(headerFile, 'utf8')).split(/\r?\n/u).slice(1)) {
      const colon = line.indexOf(':');
      if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    return { command, status: Number(status), headers, body: await readFile(bodyFile, 'utf8') };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const responseHeaders = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(normalizeRules.gatewayResponse.headerValues.filter((name) => headers[name] !== undefined).map((name) => [name, headers[name]!]));

const requestRecord = (request: ReturnType<typeof stepRequest>): GatewayRequestRecord => {
  const rules = normalizeRules.gatewayRequest;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (rules.credentialHeaders.includes(lower)) headers[lower] = lower === 'authorization' ? `Bearer ${rules.credentialPlaceholder}` : rules.credentialPlaceholder;
    else if (rules.headerValues.includes(lower)) headers[lower] = value;
  }
  return { method: request.method, path: request.path, headers, body: request.body ?? null };
};

const responseRecord = (exchange: CurlExchange): GatewayResponseRecord => {
  const headers = responseHeaders(exchange.headers);
  const type = exchange.headers['content-type'] ?? '';
  if (type.includes('text/event-stream')) return { status: exchange.status, headers, events: parseSseText(exchange.body) };
  if (type.includes('application/json')) return { status: exchange.status, headers, body: JSON.parse(exchange.body) as Json };
  return { status: exchange.status, headers, text: exchange.body };
};

/** The native result or the refusal of one gateway answer, as the SDKs report it. */
export function answerOutcome(operationId: string, response: GatewayResponseRecord): { readonly ok: true; readonly result: Json } | { readonly ok: false; readonly status: number; readonly error: Json } {
  if (response.status < 200 || response.status >= 300) {
    const body = response.body as JsonObject | undefined;
    return { ok: false, status: response.status, error: body?.error ?? (body as Json | undefined) ?? { message: response.text ?? '' } };
  }
  if (response.events !== undefined) {
    for (const record of response.events) {
      const error = streamError(record);
      if (error !== undefined) return { ok: false, status: response.status, error };
    }
    return { ok: true, result: streamPayloads(response.events) };
  }
  let result = response.body ?? response.text ?? null;
  const op = operation(operationId);
  if (op.result === 'data') result = (result as JsonObject).data ?? null;
  if (operationId === 'messages.count_tokens') {
    const header = response.headers['x-tokedex-fidelity-v1'];
    result = { ...(result as JsonObject), estimated: response.headers['x-tokedex-token-count'] === 'estimated',
      ...(header === undefined ? {} : { fidelity: JSON.parse(header) as Json }) };
  }
  if (op.parsed === true) result = { response: result, output_parsed: JSON.parse(responseText(result)) as Json };
  if (op.result === 'batch-results' && response.text !== undefined) result = { kind: 'file', body: response.text };
  return { ok: true, result };
}

export interface ReferenceRun {
  readonly golden: Omit<ParityGolden, 'caseDigest'>;
  readonly commands: readonly string[];
  /** The upstream requests before normalisation, for case expectations. */
  readonly upstream: readonly RecordedUpstreamRequest[];
  /** Each accepted step's native result as the SDKs parse it, before normalisation. */
  readonly results: readonly Json[];
  /** The gateway's request log; empty for a case the TypeScript SDK references. */
  readonly logs: readonly RequestLogEntry[];
}

/** Run a case's steps with curl and build its golden. */
export async function runReference(declared: ParityCase, authority: never): Promise<ReferenceRun> {
  // Bodies and answers run written out; what the golden records folds them back.
  const repeats = repeatsOf([declared.steps, declared.upstream]);
  const kase = expandCase(declared);
  const gateway = await startParityGateway(kase, authority);
  const commands: string[] = [];
  const exchanges: { request: ReturnType<typeof stepRequest>; response: GatewayResponseRecord }[] = [];
  try {
    let previous: { responseId?: string; nativeCallId?: string; batchId?: string } = {};
    for (const step of kase.steps) {
      const request = stepRequest(step, substituteStep(step.body, previous), gateway.apiKey);
      const exchange = await curl(gateway.baseUrl, request);
      commands.push(exchange.command);
      const response = responseRecord(exchange);
      exchanges.push({ request, response });
      const answer = answerOutcome(step.operation, response);
      if (!answer.ok) break;
      previous = {
        ...previous,
        ...(responseId(answer.result) === undefined ? {} : { responseId: responseId(answer.result)! }),
        ...(nativeCallId(step.operation, answer.result) === undefined ? {} : { nativeCallId: nativeCallId(step.operation, answer.result)!, nativeCallIds: nativeCallIds(step.operation, answer.result) }),
        ...(step.operation.startsWith('batches.') && typeof (answer.result as JsonObject | null)?.id === 'string' ? { batchId: (answer.result as JsonObject).id as string } : {}),
      };
    }
  } finally {
    await gateway.close();
  }
  const context = normalizeContext(kase);
  const stable = stabilizer(context);
  for (const { response } of exchanges) stable.collect(response.body ?? response.events?.map((record) => record.data) ?? null);
  const records = compressRepeats(exchanges.map(({ request, response }) => {
    const recorded = stable.apply(requestRecord(request));
    return { request: { ...recorded, path: stable.path(recorded.path) }, response: stable.apply(response) };
  }), repeats);
  const results: Json[] = [];
  let outcome: GoldenOutcome | undefined;
  for (const [index, { response }] of records.entries()) {
    const answer = answerOutcome(kase.steps[index]!.operation, response);
    if (!answer.ok) { outcome = { accepted: false, status: answer.status, error: answer.error }; break; }
    results.push(answer.result);
  }
  outcome ??= { accepted: true, result: normalizeResult(kase.steps.length > 1 ? results : results[0], context) };
  return {
    golden: { schemaVersion: 'parity-golden.v1', case: kase.id, exchanges: records, upstream: compressRepeats(gateway.requests.map(normalizeUpstreamRequest), repeats), outcome },
    commands, upstream: gateway.requests, results: expandRepeats(results), logs: gateway.logs,
  };
}

/**
 * A case marked `"reference": "typescript"` has no gateway counterpart: its
 * golden is what the TypeScript SDK, embedded, sends upstream and returns, and
 * Python and Rust must do the same. A Router the SDK refuses to build is that
 * case's refusal.
 */
export async function runTypescriptReference(declared: ParityCase, authority: never): Promise<ReferenceRun> {
  const repeats = repeatsOf([declared.steps, declared.upstream]);
  const kase = expandCase(declared);
  const requests: RecordedUpstreamRequest[] = [];
  let observation: Observation;
  try {
    const router = new Router({ authority, credentials: kase.credentials, fetch: replayFetch(kase.upstream, requests),
      ...(kase.router?.ownerKey === undefined ? {} : { continuation: { ownerKey: kase.router.ownerKey } }),
      ...(kase.router?.batch === undefined ? {} : { batch: kase.router.batch }),
      ...(kase.router?.customModels === undefined ? {} : { customModels: kase.router.customModels as never }),
      ...(kase.router?.providerOrder === undefined ? {} : { providerOrder: kase.router.providerOrder }),
    });
    observation = await observe(router, kase);
  } catch (thrown) {
    observation = refusal(thrown);
  }
  const results = compressRepeats(observation.results as Json[], repeats);
  const { error } = observation;
  const outcome: GoldenOutcome = observation.ok
    ? { accepted: true, result: normalizeResult(kase.steps.length > 1 ? results : results[0], normalizeContext(kase)) }
    : { accepted: false, status: error?.status ?? 0, error: JSON.parse(JSON.stringify(error)) as Json };
  return {
    golden: { schemaVersion: 'parity-golden.v1', case: kase.id, exchanges: [], upstream: compressRepeats(requests.map(normalizeUpstreamRequest), repeats), outcome },
    commands: [], upstream: requests, results: observation.results as Json[], logs: [],
  };
}
