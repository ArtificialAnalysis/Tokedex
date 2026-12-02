/** Offline gateway-boundary fixture: every outbound fetch must be this synthetic provider call. */
export function messagesAuthPreloadSource(): string {
  return `
let calls = 0;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  if (request.url !== 'https://api.anthropic.com/v1/messages') throw new Error('unexpected outbound request');
  if (request.headers.get('x-api-key') !== 'post-sdk-synthetic-anthropic-key' || request.headers.has('authorization')) throw new Error('public authority leaked into provider authentication');
  const body = await request.json();
  const message = { id: 'msg-auth-' + ++calls, type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'offline authentication' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: calls, output_tokens: 1 } };
  if (!body.stream) return Response.json(message);
  const frames = [
    ['message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: calls, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'offline authentication' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  return new Response(frames.map(([event, data]) => 'event: ' + event + '\\ndata: ' + JSON.stringify(data) + '\\n\\n').join(''), { headers: { 'content-type': 'text/event-stream' } });
};
`;
}

/** Grammar failures shared by the built Node/Docker and packed Workerd gateway probes. */
export function malformedMessagesAuthCarriers(token: string): readonly Record<string, string>[] {
  return [
    {}, { 'x-api-key': '' }, { authorization: '' }, { 'x-api-key': 'invalid-fake-key' },
    { 'x-api-key': token, authorization: '' },
    { 'x-api-key': token, authorization: 'Basic invalid' },
    { 'x-api-key': token, authorization: 'Bearer' },
    { 'x-api-key': token, authorization: 'Bearer invalid extra' },
    { 'x-api-key': token, authorization: `Bearer\t${token}` },
    { 'x-api-key': token, authorization: `Bearer ${' '.repeat(1018)}${token}` },
    { 'x-api-key': 'invalid key', authorization: `Bearer ${token}` },
    { 'x-api-key': 'x'.repeat(513), authorization: `Bearer ${token}` },
    { 'x-api-key': `${token}, ${token}`, authorization: `Bearer ${token}` },
    { 'x-api-key': '', authorization: `Bearer ${token}` },
    { 'x-api-key': `${token}, ${token}` },
    { 'x-api-key': token, authorization: `Bearer ${token}, Bearer ${token}` },
  ];
}

/** Valid common carrier spellings, including case and delimiter tolerance. */
export function validMessagesAuthCarriers(token: string): readonly Record<string, string>[] {
  return [
    { 'x-api-key': token },
    { authorization: `Bearer ${token}` },
    { authorization: `bEaReR   ${token}` },
    { 'x-api-key': token, authorization: `Bearer ${token}` },
  ];
}

/**
 * Self-contained so the identical public-wire assertions can run inside the
 * network-isolated image. The master key only mints the inference key under
 * test: the gateway refuses it on every public route.
 */
export async function exerciseMessagesAuthGateway(baseUrl: string, masterKey: string): Promise<string> {
  const check = (condition: boolean, message: string): void => { if (!condition) throw new Error(message); };
  const model = 'anthropic/claude-sonnet-5';
  const minted = await fetch(`${baseUrl}/control/v1/inference-keys`, {
    method: 'POST', headers: { authorization: `Bearer ${masterKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'messages-auth', allowedModels: [model], expiresIn: '1d' }),
  });
  const mintedWire = await minted.text();
  check(minted.status === 201, `inference-key creation returned ${minted.status}: ${mintedWire}`);
  const { token } = JSON.parse(mintedWire) as { token: string };
  check(typeof token === 'string', 'inference-key creation omitted token');
  const invoke = (headers: Record<string, string>, selectedModel = model, path = '/v1/messages') => fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ model: selectedModel, max_tokens: 32, messages: [{ role: 'user', content: 'hello' }] }),
  });
  for (const headers of validMessagesAuthCarriers(token)) {
    const response = await invoke(headers);
    check(response.status === 200, `accepted Messages carrier returned ${response.status}: ${await response.text()}`);
  }
  const invalid: Record<string, string>[] = [
    ...malformedMessagesAuthCarriers(token),
    { 'x-api-key': masterKey },
    { authorization: `Bearer ${masterKey}` },
    { 'x-api-key': token, authorization: `Bearer ${masterKey}` },
    { 'x-api-key': masterKey, authorization: `Bearer ${token}` },
  ];
  for (const headers of invalid) {
    const response = await invoke(headers);
    check(response.status === 401, `invalid Messages carrier returned ${response.status}`);
    const wire = await response.text();
    const body = JSON.parse(wire) as { type?: string; error?: { type?: string } };
    check(body.type === 'error' && body.error?.type === 'authentication_error', 'Messages authentication envelope changed');
    check(!wire.includes(token) && !wire.includes(masterKey), 'authentication error exposed a credential');
  }
  check((await invoke({ 'x-api-key': token }, 'gpt-5.6-luna')).status === 403, 'native header bypassed model scope');
  const discover = (headers: Record<string, string>) => fetch(`${baseUrl}/v1/models`, { headers });
  const listed = await discover({ 'x-api-key': token });
  check(listed.status === 200, `native-header discovery returned ${listed.status}`);
  const ids = ((await listed.json()) as { data: { id: string }[] }).data.map(entry => entry.id);
  check(ids.length > 0 && ids.every(id => id === model), `native-header discovery escaped model scope: ${ids.join(', ')}`);
  for (const headers of invalid) {
    const response = await discover(headers);
    check(response.status === 401, `invalid discovery carrier returned ${response.status}`);
    const wire = await response.text();
    check(!wire.includes(token) && !wire.includes(masterKey), 'discovery authentication error exposed a credential');
  }
  for (const path of ['/v1/chat/completions', '/v1/responses']) {
    check((await invoke({ 'x-api-key': token }, model, path)).status === 401, `native header escaped Messages route scope on ${path}`);
  }
  const last = await invoke({ 'x-api-key': token });
  check(last.status === 200, `final native request returned ${last.status}`);
  const result = await last.json() as { usage?: { input_tokens?: number } };
  check(result.usage?.input_tokens === validMessagesAuthCarriers(token).length + 1, 'rejected requests reached the provider boundary');
  return token;
}
