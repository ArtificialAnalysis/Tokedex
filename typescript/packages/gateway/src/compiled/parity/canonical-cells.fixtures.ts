// Where the SDKs' own requests are sent: to one deployment of each provider API
// through the engine, and through each provider client on its own. A provider
// answers with an error, because only the request to it is compared, unless the
// caller is to send its answer back.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { anthropic } from '@tokedex/anthropic';
import { createRouter, respond, streamResponse, type ProviderClient } from '@tokedex/core';
import { CanonicalValidationError, FidelityError, type CanonicalResponseRequest, type FidelityDecision, type FidelityPolicy, type InputItem, type OutputItem } from '@tokedex/core/ir';
import { google } from '@tokedex/google';
import { openai } from '@tokedex/openai';
import { OPENAI_COMPATIBLE_HOSTS, openAiCompatible, xai, type OpenAiCompatibleHostId } from '@tokedex/openai-compatible';
import { resolveAuthProfile } from '@tokedex/provider-runtime-assets/trusted-composition';

import { assertSingleCandidateRequest } from '../../../../engine/src/execution/single-response.js';
import { createEngineClient } from '../../../../engine/src/serving/client.fixtures.js';
import { cohere } from '../../../../providers/cohere/src/index.js';
import { CORPUS_ROOT, normalizeRules, REPOSITORY_ROOT } from '../../../../sdk/src/parity.fixtures.js';
import { fixtureCredentials, installedCatalogue, retainAuthorityClosure, servedAloneOn } from './authority.fixtures.js';
import { PARITY_OWNER_KEY } from './gateway.fixtures.js';
import type { ProviderAnswer } from './replayed-answers.fixtures.js';

const KEY = 'fixture-key';
/** A key made for the Rust engine's tests, which each SDK reads from its file to sign for an access token. */
export const SIGNING_KEY = 'rust/crates/tokedex-engine/tests/fixtures/oauth-test-key.der';
const NOW = Date.UTC(2026, 0, 2);
/** What the TypeScript SDK does with every request, which the other SDKs replay. */
export const CANONICAL_REQUESTS = join(CORPUS_ROOT, 'canonical-requests.v1.json');

export interface CanonicalCell {
  readonly provider: string;
  /** The provider API that serves the cell. */
  readonly api: string;
  readonly model: string;
  /** The deployment that serves the cell through the engine. */
  readonly deployment?: string;
  /** Whether the host frames a stream as AWS events. */
  readonly framed?: true;
  /** Present for a provider client alone: the function that builds it, and what it is given. */
  readonly client?: { readonly factory: 'openai' | 'xai' | 'anthropic' | 'google' | 'cohere' | 'openai_compatible'; readonly baseUrl?: string; readonly reviewedHost?: string };
}
export const cellName = ({ provider, api, client }: CanonicalCell): string => `${api} on ${provider}${client === undefined ? '' : ', client alone'}`;

let apis: { readonly authority: any; readonly cells: readonly CanonicalCell[]; readonly models: ReadonlyMap<string, string> } | undefined;
/**
 * A deployment of each provider API in the catalogue, each served alone by an
 * invented Group. An API keeps the deployment and the place it was last
 * recorded with, so that a new model changes nothing here. A new API takes its
 * deployment with the most behaviour, and comes last.
 */
export function providerApis() {
  if (apis !== undefined) return apis;
  const { compiled } = installedCatalogue();
  const recorded = existsSync(CANONICAL_REQUESTS) ? Object.entries<CanonicalCell>(JSON.parse(readFileSync(CANONICAL_REQUESTS, 'utf8')).cells) : [];
  const place = new Map(recorded.map(([name, { deployment }], index) => [name, { deployment, index }]));
  const behaviours = (group: any): number => group.operations[0].effectiveBehaviorBindings.length;
  const chosen = new Map<string, { readonly deployment: any; readonly group: any; readonly cell: CanonicalCell }>();
  for (const deployment of compiled.deployments.filter((row: any) => row.enabled)) {
    const group = servedAloneOn(compiled, 'openai.responses', deployment.deploymentId);
    if (group === undefined) continue;
    const provider = deployment.providerId as string, api = deployment.operations[0].providerDialectId as string;
    const cell: CanonicalCell = { provider, api, model: `fixture-${provider}-${api.replace('.', '-')}`, deployment: deployment.deploymentId as string,
      ...(deployment.nativeTransport?.messagesEnvelope?.streamFraming === 'aws-event-stream' ? { framed: true } : {}) };
    const name = cellName(cell), kept = place.get(name)?.deployment, rival = chosen.get(name);
    if (rival === undefined || deployment.deploymentId === kept || (rival.cell.deployment !== kept && behaviours(group) > behaviours(rival.group))) chosen.set(name, { deployment, group, cell });
  }
  const order = (name: string): number => place.get(name)?.index ?? place.size;
  const served = [...chosen].sort(([left, a], [right, b]) => order(left) - order(right) || behaviours(b.group) - behaviours(a.group) || (left < right ? -1 : 1))
    .map(([, { deployment, group, cell }]) => ({ cell, upstreamModelId: deployment.upstreamModelId as string, group: { ...group, groupId: cell.model, publicModelId: cell.model, discovery: { listed: true } } }));
  return apis = {
    authority: retainAuthorityClosure({ ...compiled, deploymentGroups: [...compiled.deploymentGroups, ...served.map(({ group }) => group)] }, served.map(({ group }) => group.groupId)),
    cells: served.map(({ cell }) => cell),
    models: new Map(served.map(({ cell, upstreamModelId }) => [`${cell.provider} ${cell.api}`, upstreamModelId])),
  };
}

/** Each provider client the SDKs build, on every API it has, and the compatible client on each host it knows. */
export function providerClients(): readonly CanonicalCell[] {
  const { models } = providerApis();
  const alone = (factory: NonNullable<CanonicalCell['client']>['factory'], api: string, served = `${factory} ${api}`): CanonicalCell => ({ provider: factory, api, model: models.get(served)!, client: { factory } });
  return [
    alone('openai', 'openai.responses'), alone('openai', 'openai.chat-completions', 'openai openai.responses'),
    alone('xai', 'openai.responses'), alone('xai', 'openai.chat-completions', 'xai openai.responses'),
    alone('anthropic', 'anthropic.messages'), alone('google', 'google.generate-content'), alone('cohere', 'cohere.chat'),
    { provider: 'fixture-host', api: 'openai.chat-completions', model: 'fixture-model', client: { factory: 'openai_compatible', baseUrl: 'https://host.fixture.invalid' } },
    // An account's own host is served only through the catalogue.
    ...OPENAI_COMPATIBLE_HOSTS.filter((host) => !host.origin.includes('{') && models.has(`${host.providerId} openai.chat-completions`))
      .map((host): CanonicalCell => ({ provider: host.providerId, api: 'openai.chat-completions', model: models.get(`${host.providerId} openai.chat-completions`)!, client: { factory: 'openai_compatible', baseUrl: host.origin, reviewedHost: host.providerId } })),
  ];
}

/** Fixture credentials for every deployment, and those that hold a service account, whose private key is added when it is used. */
export function canonicalCredentials(): { readonly credentials: Readonly<Record<string, string>>; readonly serviceAccounts: readonly string[] } {
  const { authority } = providerApis();
  const serviceAccounts = authority.deployments.filter(({ operations }: any) => operations.some((operation: any) => resolveAuthProfile(operation).type === 'oauth2-jwt-bearer')).map(({ credentialResolverRef }: any) => credentialResolverRef.reference);
  return { credentials: fixtureCredentials(authority, KEY), serviceAccounts: [...new Set<string>(serviceAccounts)] };
}
const keyLine = (edge: 'BEGIN' | 'END'): string => `-----${edge} PRIVATE KEY-----`;
const serviceAccount = (): string => JSON.stringify({ type: 'service_account', client_email: 'robot@fixture.invalid', private_key_id: 'fixture',
  private_key: [keyLine('BEGIN'), readFileSync(join(REPOSITORY_ROOT, SIGNING_KEY)).toString('base64'), keyLine('END')].join('\n') });

/** Where a policy was set, and whether the answer was asked for as a stream: `call=strict`, or `request=best_effort stream`. */
export interface Run { readonly request?: FidelityPolicy; readonly call?: FidelityPolicy; readonly stream?: true }
export const runName = ({ request, call, stream }: Run): string => [...(request === undefined ? [] : [`request=${request}`]), ...(call === undefined ? [] : [`call=${call}`]), ...(stream === undefined ? [] : ['stream'])].join(' ');

/** What one request did: what the provider was sent and the caller was told, or the paths the request was refused at. With an answer, the request that sends it back. */
export type CanonicalOutcome =
  | { readonly sent: Readonly<Record<string, unknown>>; readonly headers?: Readonly<Record<string, string>>; readonly told?: readonly string[] }
  | { readonly refused: readonly string[] }
  /** An error that isn't Tokedex's own. */
  | { readonly crashed: true }
  /** The provider's answer was never asked for, or the caller never got it. */
  | { readonly unasked: true } | { readonly unanswered: true };

/** Where a refusal says the request is wrong. One that names no field has no path. */
function refusal(error: unknown): CanonicalOutcome {
  for (let at = error; at instanceof Error; at = at.cause) {
    if (at instanceof FidelityError) return { refused: [...new Set(at.issues.map(({ path }) => path))].toSorted() };
    if (at instanceof CanonicalValidationError) return { refused: [at.path] };
    if (at instanceof TypeError || at instanceof ReferenceError || at instanceof RangeError) return { crashed: true };
  }
  return { refused: [] };
}

/** Headers that carry part of a request. */
const HEADERS = normalizeRules.upstreamRequest.headerValues.filter((name) => name !== 'content-type');
const sorted = (values: readonly string[]): readonly string[] => [...new Set(values)].toSorted();

function providerClient({ client, api, provider }: CanonicalCell & { readonly client: object }, fetchImpl: typeof fetch): ProviderClient {
  const common = { apiKey: KEY, fetch: fetchImpl, inputModalities: ['image', 'file', 'audio', 'video'] } as const;
  switch (client.factory) {
    case 'openai': return openai({ ...common, api: api === 'openai.responses' ? 'responses' : 'chat_completions' });
    case 'xai': return xai({ ...common, api: api === 'openai.responses' ? 'responses' : 'chat_completions' });
    case 'anthropic': return anthropic(common);
    case 'google': return google(common);
    case 'cohere': return cohere(common);
    case 'openai_compatible': return openAiCompatible({ ...common, name: provider, baseUrl: client.baseUrl!, ...(client.reviewedHost === undefined ? {} : { reviewedHost: client.reviewedHost as OpenAiCompatibleHostId }) });
  }
}

/** The request a row sends a cell: to its model, and naming its provider where the row names whichever provider it is sent to. */
const addressed = (fields: Readonly<Record<string, unknown>>, { model, provider }: CanonicalCell, fidelity: FidelityPolicy | undefined): CanonicalResponseRequest =>
  JSON.parse(JSON.stringify({ model, ...fields, fidelity }).replaceAll('"$provider"', JSON.stringify(provider)));

/** Sends requests to a cell, one at a time, from the SDKs' TypeScript reference. */
export function canonicalSender(): (cell: CanonicalCell) => (request: Readonly<Record<string, unknown>>, run: Run, answer?: ProviderAnswer) => Promise<CanonicalOutcome> {
  let answers: Response[] = [];
  let sent: { readonly body: Readonly<Record<string, unknown>>; readonly headers: Headers }[] = [];
  const provider = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    if (new URL(request.url).hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'fixture', expires_in: 3600, token_type: 'Bearer' });
    sent.push({ body: await request.json() as Readonly<Record<string, unknown>>, headers: request.headers });
    return answers.shift() ?? Response.json({ error: { message: 'stop', type: 'invalid_request_error' } }, { status: 400 });
  };
  const { credentials, serviceAccounts } = canonicalCredentials();
  const engine = createEngineClient({ authority: providerApis().authority, credentials: { ...credentials, ...Object.fromEntries(serviceAccounts.map((name) => [name, serviceAccount()])) },
    fetch: provider, now: () => NOW, continuation: { ownerKey: PARITY_OWNER_KEY } });
  return (cell) => {
    const { client } = cell;
    const alone = client === undefined ? undefined : createRouter({ routes: [{ provider: providerClient({ ...cell, client }, provider), model: cell.model }] });
    return async (fields, { request: inRequest, call, stream }, answer) => {
      sent = [];
      answers = [];
      const told: string[] = [];
      const request = addressed(fields, cell, inRequest);
      const report = ({ degradations, issues = [] }: FidelityDecision): void => { told.push(...[...degradations, ...issues].map(({ path, code }) => `${path} ${code}`)); };
      const options = { ...(call === undefined ? {} : { fidelity: call }), ...(alone === undefined ? { onFidelityDecision: report } : { admitFidelity: report }) };
      /** The items of the answer. */
      const ask = async (request: CanonicalResponseRequest): Promise<readonly OutputItem[] | undefined> => {
        // The SDK's Router checks this before it asks the engine.
        if (alone === undefined) assertSingleCandidateRequest(request);
        if (stream === undefined) return alone === undefined ? (await engine.respond(request, options)).output : (await respond(alone, request, options)).responses[0]?.output;
        let output: readonly OutputItem[] | undefined;
        const ended = (event: { readonly type: string; readonly response?: { readonly output: readonly OutputItem[] } }): void => { if (event.type === 'response.completed') output = event.response?.output; };
        if (alone === undefined) for await (const event of engine.streamResponse(request, options)) ended(event);
        else for await (const { event } of streamResponse(alone, request, options)) ended(event);
        return output;
      };
      let next = request;
      if (answer !== undefined) {
        answers = [stream === undefined ? Response.json(answer.body)
          : new Response(typeof answer.stream === 'string' ? answer.stream : Buffer.from(answer.stream.base64, 'base64'), { headers: { 'content-type': typeof answer.stream === 'string' ? 'text/event-stream' : 'application/vnd.amazon.eventstream' } })];
        const output = await ask(request).catch(() => undefined);
        if (sent.length === 0) return { unasked: true };
        if (output === undefined) return { unanswered: true };
        sent = [];
        told.length = 0;
        // A caller answers only the calls it was given.
        const given = new Set(output.flatMap((item) => 'callId' in item ? [item.callId] : []));
        const then = (answer.then as readonly unknown[] as readonly InputItem[]).filter((item) => !('callId' in item) || given.has(item.callId));
        next = { ...request, input: [...request.input as readonly InputItem[], ...output, ...then] };
      }
      try {
        await ask(next);
      } catch (error) {
        if (sent.length === 0) return refusal(error);
      }
      if (sent.length !== 1) throw new Error(`${cellName(cell)}: ${sent.length} requests reached the provider for ${JSON.stringify(fields)}`);
      const [{ body, headers }] = sent as [typeof sent[number]];
      const carried = Object.fromEntries(HEADERS.flatMap((name) => { const value = headers.get(name); return value === null ? [] : [[name, value]]; }));
      return { sent: body, ...(Object.keys(carried).length === 0 ? {} : { headers: carried }), ...(told.length === 0 ? {} : { told: sorted(told) }) };
    };
  };
}
