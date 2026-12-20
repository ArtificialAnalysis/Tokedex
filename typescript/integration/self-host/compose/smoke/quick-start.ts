// The quick-start stack's smoke (compose.yaml): dashboard, control plane,
// observability, data-plane refusals and a trace round trip, without calling an
// external model provider. Each check throws an Error naming what is wrong.

export type QuickStartSmokeOptions = Readonly<{
  gatewayUrl: string;
  masterKey: string;
  /** The stack runs with an empty OpenAI credential, so its Chat Group must be unavailable. */
  missingCredential: boolean;
}>;

// The operator's compiled inventory, which the control plane serves to the master key.
const INVENTORY_PATH = '/control/v1/catalogue/groups';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Every check, in order. Resolves to the line the former smoke script printed on success. */
export async function quickStartSmoke(options: QuickStartSmokeOptions): Promise<string> {
  const session = await openSession(options);
  await checkDashboard(session);
  await checkControlAndObservability(session);
  await checkDataPlane(session);
  await checkTraceRoundTrip(session);
  return 'Compose stack smoke test passed without calling an external model provider';
}

export type QuickStartSession = QuickStartSmokeOptions & Readonly<{
  authorization: Readonly<Record<string, string>>;
  inference: Readonly<Record<string, string>>;
}>;

/**
 * The master key runs the control plane but is refused on `/v1`, so the data
 * plane is called with an inference key it mints.
 */
export async function openSession(options: QuickStartSmokeOptions): Promise<QuickStartSession> {
  const authorization = { Authorization: `Bearer ${options.masterKey}` };
  return { ...options, authorization, inference: { Authorization: `Bearer ${await mintInferenceKey(options.gatewayUrl, authorization)}` } };
}

export async function checkDashboard({ gatewayUrl }: QuickStartSession): Promise<void> {
  const html = await text('/ gateway dashboard', `${gatewayUrl}/`);
  assert(html.includes('id="app-root"'), 'gateway dashboard HTML is missing #app-root');

  const assets = [...html.matchAll(/(?:src|href)="(\/_next\/[^"]+)"/g)].map((match) => match[1]!);
  assert(assets.length > 0, 'dashboard references no exported assets');
  for (const asset of new Set(assets)) {
    const body = await text(asset, `${gatewayUrl}${asset}`);
    assert(body.trim() !== '', `${asset} returned an empty body`);
  }
}

export async function checkControlAndObservability({ gatewayUrl, authorization, missingCredential }: QuickStartSession): Promise<void> {
  const status = await json('/control/status', `${gatewayUrl}/control/status`, { headers: authorization });
  assert(Array.isArray(status['deploymentGroups']), 'control status has no compiled DeploymentGroups');
  assert(Array.isArray(status['modelGroups']), 'control status has no compiled ModelGroups');
  const inventory = await json(INVENTORY_PATH, `${gatewayUrl}${INVENTORY_PATH}`, { headers: authorization });
  assert(Array.isArray(inventory['data']), 'compiled inventory has no data array');
  for (const expected of [
    { groupId: 'openai-gpt-5-6-luna-chat', clientDialectId: 'openai.chat-completions', publicModelId: 'openai/gpt-5.6-luna', deploymentId: 'openai-responses--gpt-5.6-luna--default' },
    { groupId: 'anthropic-claude-sonnet-5-messages', clientDialectId: 'anthropic.messages', publicModelId: 'anthropic/claude-sonnet-5', deploymentId: 'anthropic-messages--claude-sonnet-5--default' },
  ]) {
    const group = (status['deploymentGroups'] as Json[]).find((candidate) =>
      candidate['groupId'] === expected.groupId && candidate['clientDialectId'] === expected.clientDialectId &&
      candidate['publicModelId'] === expected.publicModelId && candidate['enabled'] === true && candidate['listed'] === true);
    assert(group !== undefined, `control status does not expose the compiled ${expected.groupId} Group`);
    const admitted = (inventory['data'] as Json[]).find((candidate) => candidate['groupId'] === group['groupId']);
    assert(admitted?.['clientDialectId'] === expected.clientDialectId && admitted?.['publicModelId'] === expected.publicModelId &&
      // Its reviewed deployment, whatever other hosts later join the Group.
      admitted?.['gatewayStatus'] === 'routeable' && Array.isArray(admitted['deploymentIds']) &&
      admitted['deploymentIds'].includes(expected.deploymentId),
    `compiled inventory does not bind ${expected.groupId} to its reviewed deployment`);
    const expectedAvailable = expected.clientDialectId !== 'openai.chat-completions' || !missingCredential;
    assert(admitted['available'] === expectedAvailable, `compiled ${expected.groupId} credential readiness is incorrect`);
  }

  const observability = await json('/observability/v1/status', `${gatewayUrl}/observability/v1/status`, { headers: authorization });
  assert(observability['enabled'] === true, 'embedded observability is not enabled');
  assert(observability['captureText'] === false, 'embedded text capture must stay disabled');

  const traces = await json('/observability/v1/traces', `${gatewayUrl}/observability/v1/traces`, { headers: authorization });
  assert(Array.isArray(traces['data']), 'embedded trace API did not return a data array');
}

export async function checkDataPlane(session: QuickStartSession): Promise<void> {
  const { gatewayUrl, inference, missingCredential } = session;
  const models = await json('/v1/models', `${gatewayUrl}/v1/models`, { headers: inference });
  const data = Array.isArray(models['data']) ? (models['data'] as Json[]) : undefined;
  const openaiLunaListed = data !== undefined && data.some((model) => model?.['id'] === 'openai/gpt-5.6-luna' && model?.['client_dialect_id'] === 'openai.chat-completions');
  if (missingCredential) {
    assert(!openaiLunaListed, "data plane exposes gpt-5.6-luna despite CI's empty OpenAI credential");
  } else {
    assert(openaiLunaListed, 'data plane does not expose the credential-ready gpt-5.6-luna OpenAI Chat model');
  }
  assert(
    data !== undefined && data.some((model) => model?.['id'] === 'anthropic/claude-sonnet-5' && model?.['client_dialect_id'] === 'anthropic.messages'),
    'data plane does not expose the claude-sonnet-5 Anthropic Messages model',
  );

  // Exercise request parsing and authenticated data-plane routing without
  // issuing a paid or externally networked provider request.
  const malformed = await request(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...inference, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert(malformed.status === 400, `malformed completion returned HTTP ${malformed.status}`);

  const malformedMessages = await request(`${gatewayUrl}/v1/messages`, {
    method: 'POST',
    headers: { ...inference, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const malformedMessagesBody = await responseJson('/v1/messages malformed request', malformedMessages);
  assert(malformedMessages.status === 400, `malformed Messages returned HTTP ${malformedMessages.status}`);
  assert(malformedMessagesBody?.['error']?.type === 'invalid_request_error', 'malformed Messages did not fail with invalid_request_error');

  const unknownAnthropicModel = `compose-smoke-unknown-${crypto.randomUUID()}`;
  for (const stream of [false, true]) {
    const unknown = await request(`${gatewayUrl}/v1/messages`, {
      method: 'POST',
      headers: { ...inference, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: unknownAnthropicModel,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'Reject this unknown model before egress.' }],
        stream,
      }),
    });
    const unknownBody = await responseJson('/v1/messages unknown model', unknown);
    assert(unknown.status === 404, `unknown Messages model returned HTTP ${unknown.status}`);
    assert(unknownBody?.['error']?.type === 'not_found_error', 'unknown Messages model did not fail with not_found_error');
  }

  if (missingCredential) await checkGuaranteedMissingCredential(session);
}

export async function checkTraceRoundTrip({ gatewayUrl, authorization, inference }: QuickStartSession): Promise<void> {
  const inventory = await json(INVENTORY_PATH, `${gatewayUrl}${INVENTORY_PATH}`, { headers: authorization });
  const group = (inventory['data'] as Json[] | undefined)?.find((candidate) => candidate['groupId'] === 'openai-gpt-5-6-luna-chat');
  assert(group?.['clientDialectId'] === 'openai.chat-completions' &&
    group?.['publicModelId'] === 'openai/gpt-5.6-luna' &&
    group?.['gatewayStatus'] === 'routeable' &&
    Array.isArray(group?.['deploymentIds']) && group['deploymentIds'].includes('openai-responses--gpt-5.6-luna--default'),
  'zero-egress trace smoke requires the sealed OpenAI Chat Group identity');
  // No member ready, however many hosts the Group spans: nothing can egress.
  assert(group['available'] === false, 'zero-egress trace smoke requires the OpenAI Chat Group to have no ready credential');
  const trajectoryId = `trajectory-${crypto.randomUUID()}`;
  const completion = await request(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      ...inference,
      'Content-Type': 'application/json',
      'x-tokedex-trajectory-id': trajectoryId,
      'x-tokedex-tags': 'compose-smoke',
    },
    body: JSON.stringify({
      model: 'openai/gpt-5.6-luna',
      messages: [{ role: 'user', content: 'Exercise compiled credential-failure telemetry without provider egress.' }],
    }),
  });
  const failure = await responseJson('compiled smoke completion', completion);
  assert(completion.status === 404, `compiled smoke completion returned HTTP ${completion.status}`);
  assert(failure?.['error']?.type === 'invalid_request_error', 'compiled smoke credential failure is not an invalid_request_error');
  // A model none of whose providers has a key is the documented model_not_found.
  assert(failure?.['error']?.code === 'model_not_found', 'compiled smoke credential failure is not model_not_found');
  assert(failure?.['error']?.message === 'model is not available on this gateway', 'compiled smoke credential failure leaked internal configuration detail');

  // The trajectory an authenticated caller names is filed as its key's
  // session, which keeps the id the caller sent and is found by it.
  await eventually('embedded trace', async () => {
    const traces = await json('embedded trace API', `${gatewayUrl}/observability/v1/traces?search=${encodeURIComponent(trajectoryId)}`, { headers: authorization });
    return Array.isArray(traces['data']) && (traces['data'] as Json[]).some(
      (trace) => trace?.['clientTrajectoryId'] === trajectoryId && trace?.['sessionSource'] === 'header' && trace?.['status'] === 'error' && trace?.['errors'] === 1,
    );
  });
}

async function checkGuaranteedMissingCredential({ gatewayUrl, inference }: QuickStartSession): Promise<void> {
  // CI supplies an empty OpenAI credential. The admitted Chat Group must
  // refuse before any provider network attempt.
  const response = await request(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...inference, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'openai/gpt-5.6-luna',
      messages: [{ role: 'user', content: 'This request must stop before provider egress.' }],
    }),
  });
  const body = await responseJson('/v1/chat/completions missing credential', response);
  assert(response.status === 404, `missing credential returned HTTP ${response.status}`);
  assert(body?.['error']?.type === 'invalid_request_error', 'missing credential is not an invalid_request_error');
  // Public compiled errors intentionally do not disclose internal error kinds
  // or credential-binding names. The admitted model plus CI's empty key make
  // this a deterministic pre-egress availability failure: the documented
  // model_not_found, whose message names no key.
  assert(body?.['error']?.code === 'model_not_found', 'missing credential is not model_not_found');
  assert(body?.['error']?.message === 'model is not available on this gateway', 'missing credential leaked internal configuration detail');
}

// A key for every model, expiring in a day, so a smoke run against a long-lived
// stack leaves no lasting key behind.
async function mintInferenceKey(gatewayUrl: string, authorization: Readonly<Record<string, string>>): Promise<string> {
  const response = await request(`${gatewayUrl}/control/v1/inference-keys`, {
    method: 'POST',
    headers: { ...authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'compose-smoke', allowedModels: null, expiresIn: '1d' }),
  });
  const body = await responseJson('/control/v1/inference-keys', response);
  assert(response.status === 201 && typeof body?.['token'] === 'string' && body['token'] !== '',
    `minting an inference key returned HTTP ${response.status}: ${JSON.stringify(body).slice(0, 500)}`);
  return body['token'] as string;
}

async function text(label: string, url: string, init: RequestInit = {}): Promise<string> {
  const response = await request(url, init);
  if (!response.ok) throw await responseError(label, response);
  return response.text();
}

async function json(label: string, url: string, init: RequestInit = {}): Promise<Json> {
  const response = await request(url, init);
  if (!response.ok) throw await responseError(label, response);
  return await response.json() as Json;
}

async function request(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
}

async function responseError(label: string, response: Response): Promise<Error> {
  const body = await response.text();
  return new Error(`${label} failed with HTTP ${response.status}: ${body.slice(0, 1_000)}`);
}

async function responseJson(label: string, response: Response): Promise<Json> {
  const body = await response.text();
  try {
    return JSON.parse(body) as Json;
  } catch {
    throw new Error(`${label} returned non-JSON HTTP ${response.status}: ${body.slice(0, 1_000)}`);
  }
}

async function eventually(label: string, probe: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await probe()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const detail = lastError instanceof Error ? ` Last error: ${lastError.message}` : '';
  throw new Error(`${label} did not appear within 20 seconds.${detail}`);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
