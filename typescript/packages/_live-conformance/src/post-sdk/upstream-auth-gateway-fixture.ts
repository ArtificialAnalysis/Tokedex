import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';

/** Every provider request is answered locally; unknown destinations fail closed. */
export function upstreamAuthPreloadSource(): string {
  return `
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  if (!['https://api.openai.com/v1/chat/completions', 'https://api.openai.com/v1/responses', 'https://api.anthropic.com/v1/messages'].includes(request.url)) throw new Error('unexpected outbound request');
  if (request.url.startsWith('https://api.openai.com/') && request.headers.get('authorization') !== 'Bearer synthetic-openai-key') throw new Error('unexpected OpenAI provider credential');
  if (request.url.startsWith('https://api.anthropic.com/') && request.headers.get('x-api-key') !== 'synthetic-anthropic-key') throw new Error('unexpected Anthropic provider credential');
  const body = await request.json();
  const permission = JSON.stringify(body).includes('fixture-permission');
  if (JSON.stringify(body).includes('fixture-committed') || JSON.stringify(body).includes('fixture-error-only')) {
    const type = permission ? 'permission_error' : 'authentication_error';
    let first;
    let last;
    if (request.url.endsWith('/messages')) {
      first = 'event: message_start\\ndata: ' + JSON.stringify({ type: 'message_start', message: { id: 'msg-fixture', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }) + '\\n\\n';
      last = 'event: error\\ndata: ' + JSON.stringify({ type: 'error', error: { type, message: 'private-fixture-upstream-diagnostic' } }) + '\\n\\n';
    } else if (request.url.endsWith('/responses')) {
      first = 'event: response.created\\ndata: ' + JSON.stringify({ type: 'response.created', sequence_number: 0, response: { id: 'resp-fixture', object: 'response', created_at: 1, model: body.model, status: 'in_progress', output: [] } }) + '\\n\\n';
      last = 'event: error\\ndata: ' + JSON.stringify({ type: 'error', sequence_number: 1, code: type, message: 'private-fixture-upstream-diagnostic', param: null }) + '\\n\\n';
    } else {
      first = 'data: ' + JSON.stringify({ id: 'chat-fixture', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'started' }, finish_reason: null }] }) + '\\n\\n';
      last = 'data: ' + JSON.stringify({ error: { type, code: type, message: 'private-fixture-upstream-diagnostic' } }) + '\\n\\n';
    }
    return new Response(new ReadableStream({ start(controller) { if (!JSON.stringify(body).includes('fixture-error-only')) controller.enqueue(new TextEncoder().encode(first)); setTimeout(() => { controller.enqueue(new TextEncoder().encode(last)); controller.close(); }, 30); } }), { headers: { 'content-type': 'text/event-stream' } });
  }
  return Response.json({ type: 'error', error: { type: permission ? 'permission_error' : 'authentication_error', message: 'synthetic upstream credential rejection' } }, { status: permission ? 403 : 401 });
};
`;
}

/**
 * Mints an inference key with the master key, which the gateway refuses on its
 * public routes. Defined here, not imported, because the image runs this
 * module as one copied file.
 */
export async function mintInferenceKey(baseUrl: string, masterKey: string, allowedModels: readonly string[] | null): Promise<string> {
  const response = await fetch(`${baseUrl}/control/v1/inference-keys`, {
    method: 'POST', headers: { authorization: `Bearer ${masterKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'upstream-auth', allowedModels, expiresIn: '1d' }),
  });
  const text = await response.text();
  if (response.status !== 201) throw new Error(`inference key creation returned ${response.status}: ${text}`);
  const token = (JSON.parse(text) as { token?: unknown }).token;
  if (typeof token !== 'string' || token === '') throw new Error(`inference key creation returned no token: ${text}`);
  return token;
}

/**
 * A catalogued model that no row calls. The gateway refuses a key for a model
 * outside its catalogue, so a key scoped to this one is how a row gets a 403.
 */
export const OUT_OF_SCOPE_MODEL = 'google/gemini-3.5-flash-lite';

/** The models the rows call: an OpenAI model on Chat and Responses, and an Anthropic model on Messages. */
export interface UpstreamAuthCalledModels { readonly openai: string; readonly anthropic: string }

/**
 * The models the rows call, chosen from the installed catalogue: a listed
 * model whose Groups on the row's dialects each serve one deployment on the
 * provider the preload answers. A provider's refusal fails over to another host
 * of a Group, so a Group of one is what classifies it as a gateway fault; a
 * host joining one model's Groups moves the row to another such model. The
 * caller passes them in, because the image runs this module as one copied file.
 */
export function upstreamAuthCalledModels(compiled: Pick<CompiledProviderConfiguration, 'deploymentGroups' | 'deployments'>): UpstreamAuthCalledModels {
  const alone = (publicModelId: string, dialect: string, providerId: string): boolean => compiled.deploymentGroups.some((group) => (
    group.publicModelId === publicModelId && group.clientDialectId === dialect && group.operation.providerDialectId === dialect
    && group.enabled && group.discovery.listed && group.addressable !== false && group.deploymentIds.length === 1
    && compiled.deployments.some((deployment) => deployment.deploymentId === group.deploymentIds[0] && deployment.enabled && deployment.providerId === providerId)
  ));
  const models = [...new Set(compiled.deploymentGroups.map((group) => group.publicModelId))].filter((model) => model !== OUT_OF_SCOPE_MODEL);
  const openai = models.find((model) => alone(model, 'openai.chat-completions', 'openai') && alone(model, 'openai.responses', 'openai'));
  const anthropic = models.find((model) => alone(model, 'anthropic.messages', 'anthropic'));
  if (openai === undefined || anthropic === undefined) throw new Error('the installed catalogue lists no OpenAI Chat and Responses model, or no Anthropic Messages model, whose Groups each serve one deployment');
  return Object.freeze({ openai, anthropic });
}

/** Identical assertions run against built CLI and inside the network-isolated production image. */
export async function exerciseUpstreamAuthGateway(baseUrl: string, masterKey: string, called: UpstreamAuthCalledModels): Promise<void> {
  const check = (condition: boolean, message: string): void => { if (!condition) throw new Error(message); };
  const streamedError = (wire: string, flat: boolean): { readonly code?: string; readonly type?: string; readonly message?: string; readonly param?: unknown; readonly error?: unknown } => {
    const events = wire.split('\n\n').flatMap((event) => {
      const line = event.split('\n').find((candidate) => candidate.startsWith('data: '));
      if (line === undefined || line === 'data: [DONE]') return [];
      return [JSON.parse(line.slice('data: '.length)) as { code?: string; type?: string; message?: string; param?: unknown; error?: { code?: string; type?: string } }];
    });
    return flat ? events.at(-1) ?? {} : events.at(-1)?.error ?? {};
  };
  const publicKey = await mintInferenceKey(baseUrl, masterKey, null);
  const headers = { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' };
  const rows = [
    { path: '/v1/chat/completions', model: called.openai, messages: true },
    { path: '/v1/responses', model: called.openai, messages: false },
    { path: '/v1/messages', model: called.anthropic, messages: true },
  ];
  for (const row of rows) for (const permission of [false, true]) for (const stream of [false, true]) {
    const prompt = permission ? 'fixture-permission' : 'fixture-authentication';
    const body = { model: row.model, stream, ...(row.messages ? { messages: [{ role: 'user', content: prompt }], max_tokens: 32 } : { input: prompt }) };
    const response = await fetch(`${baseUrl}${row.path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    const wire = await response.text();
    const label = `${row.path} permission=${permission} stream=${stream}`;
    check(response.status === 502, `${label}: expected 502, got ${response.status}: ${wire}`);
    const parsed = JSON.parse(wire) as { error?: { code?: string; type?: string } };
    check(parsed.error?.code === 'provider_configuration_error', `${label}: wrong code: ${wire}`);
    check(parsed.error?.type === 'api_error', `${label}: wrong type: ${wire}`);
    check(!wire.includes(publicKey) && !wire.includes(masterKey), `${label}: credential exposed`);
    const rejected = await fetch(`${baseUrl}${row.path}`, { method: 'POST', headers: { ...headers, authorization: 'Bearer invalid-fake-key' }, body: JSON.stringify(body) });
    check(rejected.status === 401, `${label}: caller rejection changed to ${rejected.status}`);
    await rejected.text();
  }
  const streamFailures: string[] = [];
  for (const row of rows) for (const permission of [false, true]) for (const committed of [false, true]) {
    try {
      const prompt = `${committed ? 'fixture-committed' : 'fixture-error-only'} ${permission ? 'fixture-permission' : 'fixture-authentication'}`;
      const body = { model: row.model, stream: true, ...(row.messages ? { messages: [{ role: 'user', content: prompt }], max_tokens: 32 } : { input: prompt }) };
      const response = await fetch(`${baseUrl}${row.path}`, { method: 'POST', headers, body: JSON.stringify(body) });
      const wire = await response.text();
      const label = `${row.path} committed=${committed} permission=${permission}`;
      check(response.status === (committed ? 200 : 502), `${label}: expected ${committed ? 200 : 502}, got ${response.status}: ${wire}`);
      const flat = committed && row.path === '/v1/responses';
      const error: ReturnType<typeof streamedError> = committed ? streamedError(wire, flat) : (JSON.parse(wire) as { error?: { code?: string; type?: string } }).error ?? {};
      check(error.code === 'provider_configuration_error', `${label}: missing stable code: ${wire}`);
      if (flat) {
        check(error.type === 'error' && error.message === 'upstream provider credentials are not accepted', `${label}: unsafe Responses terminal: ${wire}`);
        check(error.param === null && !('error' in error), `${label}: incorrect flat Responses envelope: ${wire}`);
        check((wire.match(/^event: error$/gm)?.length ?? 0) === 1 && !wire.includes('[DONE]'), `${label}: incorrect Responses termination: ${wire}`);
      } else {
        check(error.type === 'api_error', `${label}: missing API error type: ${wire}`);
      }
      check(!wire.includes('private-fixture-upstream-diagnostic') && !wire.includes(publicKey) && !wire.includes(masterKey), `${label}: diagnostics exposed: ${wire}`);
    } catch (error) { streamFailures.push(String(error)); }
  }
  check(streamFailures.length === 0, streamFailures.join('\n'));
  const token = await mintInferenceKey(baseUrl, masterKey, [OUT_OF_SCOPE_MODEL]);
  for (const row of rows) {
    const response = await fetch(`${baseUrl}${row.path}`, { method: 'POST', headers: { ...headers, authorization: `Bearer ${token}` }, body: JSON.stringify({ model: row.model, ...(row.messages ? { max_tokens: 32, messages: [{ role: 'user', content: 'fixture-authentication' }] } : { input: 'fixture-authentication' }) }) });
    check(response.status === 403, `${row.path}: model policy changed to ${response.status}`);
    await response.text();
  }
}

/** Compiled Responses preserves the committed stream prefix and emits one safe terminal error. */
export async function exerciseCanonicalResponsesAuthGateway(baseUrl: string, masterKey: string, called: UpstreamAuthCalledModels): Promise<void> {
  const check = (condition: boolean, message: string): void => { if (!condition) throw new Error(message); };
  const publicKey = await mintInferenceKey(baseUrl, masterKey, null);
  const headers = { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' };
  for (const permission of [false, true]) for (const mode of ['buffered', 'stream', 'error-only', 'committed']) {
    const input = `fixture-${permission ? 'permission' : 'authentication'} fixture-${mode}`;
    const response = await fetch(`${baseUrl}/v1/responses`, { method: 'POST', headers, body: JSON.stringify({ model: called.openai, input, stream: mode !== 'buffered' }) });
    const wire = await response.text();
    const label = `canonical Responses permission=${permission} mode=${mode}`;
    check(response.status === (mode === 'committed' ? 200 : 502), `${label}: unexpected ${response.status}: ${wire}`);
    check(!wire.includes('private-fixture-upstream-diagnostic') && !wire.includes('synthetic upstream credential rejection') && !wire.includes(publicKey) && !wire.includes(masterKey), `${label}: diagnostics exposed: ${wire}`);
    if (mode === 'committed') {
      const events = wire.split('\n\n').flatMap(frame => frame.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)) as Record<string, unknown>));
      check(JSON.stringify(events.map(event => event['type'])) === JSON.stringify(['response.created', 'error']), `${label}: unexpected events: ${wire}`);
      const terminal = events.at(-1)!;
      check(terminal['code'] === 'provider_configuration_error', `${label}: missing stable code: ${wire}`);
      check(terminal['message'] === 'upstream provider credentials are not accepted', `${label}: unsafe message: ${wire}`);
      check(terminal['param'] === null && !('error' in terminal), `${label}: incorrect flat envelope: ${wire}`);
    } else {
      const parsed = JSON.parse(wire) as { error?: { code?: string; type?: string } };
      check(parsed.error?.code === 'provider_configuration_error' && parsed.error.type === 'api_error', `${label}: wrong envelope: ${wire}`);
    }
  }
  const body = JSON.stringify({ model: called.openai, input: 'fixture-authentication' });
  const rejected = await fetch(`${baseUrl}/v1/responses`, { method: 'POST', headers: { ...headers, authorization: 'Bearer invalid-fake-key' }, body });
  check(rejected.status === 401, `canonical caller rejection changed to ${rejected.status}`);
  await rejected.text();
  const token = await mintInferenceKey(baseUrl, masterKey, [OUT_OF_SCOPE_MODEL]);
  const forbidden = await fetch(`${baseUrl}/v1/responses`, { method: 'POST', headers: { ...headers, authorization: `Bearer ${token}` }, body });
  check(forbidden.status === 403, `canonical policy rejection changed to ${forbidden.status}`);
  await forbidden.text();
}
