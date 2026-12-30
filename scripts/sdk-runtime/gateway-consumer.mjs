import { getInstalledComposition, resolveAuthProfile, trustedBindingCredentials } from '@tokedex/provider-runtime-assets/trusted-composition';
import { authorizationReady, createRequestAuthorizerRegistry } from '@tokedex/core/provider-utils';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { startCompiledNodeGateway } from '@tokedex/gateway/compiled/node';
import {
  createCompiledGatewayApp,
  compiledAnthropicMessagesBinding,
  compiledOpenAiChatBinding,
  compiledGoogleGenerateContentBinding,
  compiledResponsesBinding,
  computeMasterKeyVerifier,
  mintVirtualKey,
} from '@tokedex/gateway';
import { dispatch, hasInsufficientBalance } from './consumer-runner.mjs';
import { nativeCallIds, substituteNativeCallId } from './native-history.mjs';
import { parseSse } from '@tokedex/codecs/anthropic';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * One request with the system curl, answered as a fetch Response: what a
 * person with curl sees, through the gateway's real HTTP server. The caller's
 * signal kills curl, which closes the connection and so cancels the upstream call.
 */
export async function curlFetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'live-curl-'));
  try {
    const args = ['--silent', '--show-error', '--no-buffer', '--http1.1', '--request', method, '--dump-header', join(directory, 'headers'),
      '--output', join(directory, 'body'), '--write-out', '%{http_code}'];
    for (const [name, value] of Object.entries(headers)) args.push('--header', `${name}: ${value}`);
    if (body !== undefined) {
      await writeFile(join(directory, 'request'), body);
      args.push('--data-binary', `@${join(directory, 'request')}`);
    }
    args.push(url);
    const status = await new Promise((resolve, reject) => {
      execFile('curl', args, { signal, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(signal?.aborted ? signal.reason : Object.assign(new Error(`curl failed: ${stderr.trim() || error.message}`), { kind: 'Network' }));
        else resolve(Number(stdout.trim()));
      });
    });
    // The last header block: curl dumps any interim (100 Continue) responses first.
    const blocks = (await readFile(join(directory, 'headers'), 'utf8')).split(/\r?\n\r?\n/u).filter((block) => block.trim() !== '');
    const responseHeaders = new Headers();
    for (const line of (blocks.at(-1) ?? '').split(/\r?\n/u).slice(1)) {
      const colon = line.indexOf(':');
      if (colon > 0) responseHeaders.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    const bytes = await readFile(join(directory, 'body'));
    return new Response([204, 304].includes(status) ? null : bytes, { status, headers: responseHeaders });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * The last provider failure the engine saw, typed, beside the public error the
 * gateway answered: that answer alone tells neither a provider's error event
 * from a stream cut short, nor a connection that failed from a refusal.
 */
const lastProviderFailure = (providerFailures) => {
  const failure = providerFailures.at(-1);
  return failure === undefined ? {} : { providerError: { kind: failure.kind, subkind: failure.subkind, message: failure.message } };
};

const firstProviderBillingEvidence = ([failure]) =>
  failure?.kind === 'Provider' && hasInsufficientBalance(failure) ? { firstProviderBillingUnavailable: true } : {};

function gatewayConfiguration(command) {
  // What the command being served sends and sees. Each provider failure the engine saw, typed (kind,
  // subkind, the client's message): the public error the gateway answers cannot tell a provider's
  // error event from a stream cut short.
  const begin = (current) => ({ command: current, requests: [], providerFailures: [], fixtureIndex: 0, pending: new Set() });
  const serving = begin(command);
  const transport = (url, init) => {
    const { pending } = serving;
    const read = dispatch(url, init, serving.command, serving.requests, () => serving.fixtureIndex++);
    pending.add(read);
    return read.finally(() => pending.delete(read));
  };
  const credentials = command.credentials ?? {};
  const credentialNames = new Set([
    ...command.authority.deployments.map((deployment) => deployment.credentialResolverRef.reference),
    ...trustedBindingCredentials().map((binding) => binding.credential),
  ]);
  const env = { TOKEDEX_VERIFIER_ROOT: 'a'.repeat(64), TOKEDEX_FINGERPRINT_KEY: 'offline-native-differential-fingerprint' };
  const virtual = mintVirtualKey(0, env);
  // A host that exchanges its key for a token (Vertex) calls its token endpoint through the same recorded transport.
  const authorizers = createRequestAuthorizerRegistry({ kinds: ['static-header', 'aws-sigv4', 'oauth2-jwt-bearer'], fetch: transport });
  const now = command.routingTimeMs === undefined ? Date.now : () => command.routingTimeMs;
  const deps = {
    now,
    tenantId: command.authority.tenantId,
    compiled: {
      input: command.authority, composition: getInstalledComposition(),
      ports: {
        now,
        continuationStore: createInMemoryContinuationLeaseStore({ now }),
        fetchImpl: transport,
        slotResolver: { resolve: ({ deployment }, slot) => !credentialNames.has(slot.reference)
          && !slot.reference.startsWith('TOKEDEX_')
          && Object.values(deployment.slotResolverRefs ?? {}).some((ref) => ref.reference === slot.reference)
          ? credentials[slot.reference] : undefined },
        authentication: {
          // The gateway's own authorizers, so a host that signs each request (Bedrock's SigV4) signs, and one that exchanges its key exchanges it, as it serves.
          resolve: ({ tenantId, deployment }, operation) => {
            const reference = deployment.credentialResolverRef.reference;
            return authorizers.authorizer(resolveAuthProfile(operation), { tenantId, providerTenantId: deployment.providerTenantId, reference }, {
              candidateId: reference, read: () => credentials[reference], readCompanion: (name) => credentials[name],
            });
          },
          // As the gateway decides it (from-store.ts): the credential with its required companions, or a SigV4 profile's Bedrock API key alone.
          isReady: ({ deployment }) => {
            const credentialSet = Boolean(credentials[deployment.credentialResolverRef.reference]);
            return deployment.operations.length === 0 ? credentialSet
              : deployment.operations.every((operation) => authorizationReady(resolveAuthProfile(operation), credentialSet, (name) => Boolean(credentials[name])));
          },
        },
      },
    },
    bindings: [compiledResponsesBinding(), compiledAnthropicMessagesBinding(), compiledOpenAiChatBinding(), compiledGoogleGenerateContentBinding()],
    authEnv: env,
    logger: () => {},
    sinks: [{ onError: ({ data }) => { serving.providerFailures.push(data); } }],
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('offline-native-differential-master', env) }, virtualKeys: [virtual.entry] },
  };
  return { deps, serve: (next) => Object.assign(serving, begin(next)), requests: serving.requests, apiKey: virtual.token, ownerKey: `virtual:${virtual.entry.keyId}` };
}

/** Bind an isolated gateway to loopback so remote SDKs exercise their actual HTTP transport. */
export async function startNativeGateway(command) {
  const { deps, requests, apiKey, ownerKey } = gatewayConfiguration(command);
  const gateway = await startCompiledNodeGateway(deps, { port: 0, hostname: '127.0.0.1' });
  return { baseUrl: `http://127.0.0.1:${gateway.port}`, apiKey, ownerKey, requests, close: gateway.close };
}

/**
 * Execute the gateway HTTP handler with the same authority and upstream fixtures as the SDK.
 * With `transport: 'curl'` the gateway serves on loopback and each request is the system curl's.
 */
export async function consumeGateway(command) {
  const gateway = await openGateway(command);
  try { return await gateway.consume(command); } finally { await gateway.close(); }
}

/** A gateway that keeps its state between commands, as one that serves a conversation does. */
export async function openGateway(command) {
  const configured = gatewayConfiguration(command);
  const { deps } = configured;
  let send;
  let close;
  if (command.transport === 'curl') {
    const gateway = await startCompiledNodeGateway(deps, { port: 0, hostname: '127.0.0.1' });
    send = (path, init) => curlFetch(`http://127.0.0.1:${gateway.port}${path}`, init);
    close = () => gateway.close();
  } else {
    const { app, runtime } = createCompiledGatewayApp(deps);
    send = (path, init) => app.request(path, init);
    close = () => runtime.close();
  }
  return { consume: (next) => serveCommand(next, send, configured), close };
}

async function serveCommand(command, send, { serve, apiKey, ownerKey }) {
  const { requests, providerFailures, pending } = serve(command);
  try {
    const results = [];
    let previous;
    let previousNativeCallId;
    let fidelityReport;
    let servedDeployment;
    let servedProvider;
    for (const step of command.calls ?? [command]) {
      const resource = step.operation.split('.').slice(1, -1).join('.');
      const gemini = resource === 'generate_content';
      const stream = step.operation.endsWith('.stream');
      const discovery = step.operation.startsWith('models.');
      const limits = step.operation === 'limits.retrieve';
      const body = { ...substituteNativeCallId(step.input ?? {}, previousNativeCallId) };
      const path = discovery ? '/v1/models' : limits ? '/v1/limits' : step.operation === 'batches.create' ? '/v1/batches'
        : gemini ? `/v1/models/${encodeURIComponent(body.model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`
          : step.operation === 'native.messages.count_tokens' ? '/v1/messages/count_tokens'
            : { responses: '/v1/responses', messages: '/v1/messages', 'chat.completions': '/v1/chat/completions' }[resource];
      if (!path) throw new Error(`unsupported gateway differential operation ${step.operation}`);
      if (gemini) delete body.model;
      else if (stream) body.stream = true;
      if (body.previous_response_id === '$previous') body.previous_response_id = previous;
      const headers = { 'content-type': 'application/json', ...(gemini ? { 'x-goog-api-key': apiKey } : { authorization: `Bearer ${apiKey}` }),
        ...(step.nativeHeaders ?? command.nativeHeaders),
        // A pin is the request header, as curl and the vendor SDKs send it.
        ...((step.providers ?? command.providers) === undefined ? {} : { 'x-tokedex-provider': (step.providers ?? command.providers).join(', ') }),
        // So is a caller's provider order.
        ...((step.providerOrder ?? command.providerOrder) === undefined ? {} : { 'x-tokedex-provider-order': (step.providerOrder ?? command.providerOrder).join(', ') }) };
      // A caller's signal (live-ci's deadline) cancels the request, and with it the upstream call.
      const signal = command.signal === undefined ? {} : { signal: command.signal };
      const response = await send(path, discovery || limits ? { headers, ...signal } : { method: 'POST', headers, body: JSON.stringify(body), ...signal });
      if (!response.ok) {
        const error = response.headers.get('content-type')?.includes('application/json') ? (await response.json()).error : { message: await response.text() };
        return { ok: false, status: response.status, error: { ...error, ...lastProviderFailure(providerFailures) }, requests, ...firstProviderBillingEvidence(providerFailures) };
      }
      fidelityReport = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? 'null');
      servedDeployment = response.headers.get('x-tokedex-deployment') ?? servedDeployment;
      servedProvider = response.headers.get('x-tokedex-provider') ?? servedProvider;
      let result;
      if (response.headers.get('content-type')?.includes('text/event-stream')) {
        result = [];
        for await (const { data, event } of parseSse(response.body)) {
          if (data === '[DONE]') continue;
          const packet = JSON.parse(data);
          if (event === 'error' || packet.error != null || packet.type === 'error' || packet.type === 'response.failed') {
            const report = packet['x-tokedex-fidelity-v1'];
            const error = packet.error ?? packet.response?.error ?? packet;
            return { ok: false, error: { ...error, ...lastProviderFailure(providerFailures), ...(report ? { projectionReport: report } : {}) }, requests };
          }
          result.push(packet);
        }
      } else result = await response.json();
      if (step.operation === 'native.messages.count_tokens') result.estimated = response.headers.get('x-tokedex-token-count') === 'estimated';
      previous = result.id ?? (Array.isArray(result) ? result.findLast((event) => event.response)?.response?.id : undefined) ?? previous;
      previousNativeCallId = nativeCallIds(step.operation, result).length > 0 ? nativeCallIds(step.operation, result) : previousNativeCallId;
      results.push(step.operation === 'models.list' ? result.data : result);
    }
    return { ok: true, result: command.calls ? results : results[0], requests, ownerKey, fidelityReport, servedDeployment, servedProvider,
      ...firstProviderBillingEvidence(providerFailures) };
  } catch (error) {
    return { ok: false, harnessError: true, error: { kind: error.kind ?? error.name, message: error.message }, requests };
  } finally {
    // Killing curl can reject the client call before the server observes the
    // disconnect. Let the captured reads report their actual outcome before
    // the caller snapshots transport events or starts the next command.
    if (command.signal?.aborted) await Promise.allSettled(pending);
  }
}
