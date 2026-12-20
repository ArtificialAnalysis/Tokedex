// The Compose smoke checks against stub gateways: each refusal they must make,
// and what they must leave alone, without building an image.
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { test } from 'vitest';

import { quickStartSmoke } from './quick-start.ts';
import { selfHostSmoke } from './self-host.ts';

const MASTER_KEY = 'smoke-script-test-master';
const INFERENCE_KEY = 'tokedex_ik_smoke-script-test-inference';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const GROUPS = [
  { groupId: 'openai-gpt-5-6-luna-chat', clientDialectId: 'openai.chat-completions', publicModelId: 'openai/gpt-5.6-luna', deploymentId: 'openai-responses--gpt-5.6-luna--default' },
  { groupId: 'anthropic-claude-sonnet-5-messages', clientDialectId: 'anthropic.messages', publicModelId: 'anthropic/claude-sonnet-5', deploymentId: 'anthropic-messages--claude-sonnet-5--default' },
];

function statusDocument() {
  return {
    deploymentGroups: GROUPS.map(({ groupId, clientDialectId, publicModelId }) => ({ groupId, clientDialectId, publicModelId, enabled: true, listed: true })),
    modelGroups: [{ modelGroupId: 'fast', publicModelId: 'aa/fast' }],
  };
}

function inventoryDocument() {
  return { data: GROUPS.map(({ deploymentId, ...group }, index) => ({
    ...group, configurationContentDigest: DIGEST, deploymentIds: [deploymentId], gatewayStatus: 'routeable', available: index !== 0,
  })) };
}

interface FixtureOptions {
  readonly status?: unknown;
  readonly inventory?: unknown;
  readonly traceInventory?: unknown;
  readonly models?: unknown;
  /** How many `/v1` requests answer the inference key with 401 first, as a replica that has not yet replicated it. */
  readonly keyUnknownFor?: number;
  /** What `/v1` answers the inference key with, instead of serving it. */
  readonly keyRefusedWith?: number;
  /** What minting an inference key answers, instead of a key. */
  readonly mintReply?: { readonly status: number; readonly body: string };
}

async function fixture(options: FixtureOptions = {}) {
  const requests: string[] = [];
  const failures: Error[] = [];
  const storedKeys = new Set<string>();
  const chatBodies: Record<string, unknown>[] = [];
  let inventoryReads = 0;
  let keyUnknownFor = options.keyUnknownFor ?? 0;
  let trajectory: string | undefined;
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      failures.push(error instanceof Error ? error : new Error(String(error)));
      response.writeHead(500).end('fixture rejected request');
    });
  });
  function json(response: ServerResponse, code: number, value: unknown) {
    response.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  }
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const path = new URL(request.url ?? '/', 'http://fixture').pathname;
    requests.push(`${request.method} ${path}`);
    if (path.startsWith('/control/') && request.headers.authorization !== `Bearer ${MASTER_KEY}`) {
      json(response, 401, { error: 'unauthorized' });
      return;
    }
    // User management refuses the master key on `/v1`; only the minted key gets through.
    if (path.startsWith('/v1/')) {
      if (request.headers.authorization !== `Bearer ${INFERENCE_KEY}` || keyUnknownFor-- > 0) {
        json(response, 401, { error: { type: 'authentication_error', message: 'unauthorized' } });
        return;
      }
      if (options.keyRefusedWith !== undefined) {
        json(response, options.keyRefusedWith, { error: { type: 'permission_error', message: 'refused' } });
        return;
      }
    }
    if (path === '/') {
      response.end('<div id="app-root"></div><script src="/_next/smoke.js"></script>');
    } else if (path === '/_next/smoke.js') {
      response.end('console.log("fixture asset")');
    } else if (path === '/control/status') {
      json(response, 200, options.status ?? statusDocument());
    } else if (path === '/control/v1/inference-keys') {
      assert.equal(request.method, 'POST');
      const body = await bodyOf(request);
      assert.equal(body['allowedModels'], null);
      assert.equal(body['expiresIn'], '1d');
      if (options.mintReply !== undefined) response.writeHead(options.mintReply.status, { 'Content-Type': 'application/json' }).end(options.mintReply.body);
      else json(response, 201, { object: 'inference_key', id: 'ik_smoke', token: INFERENCE_KEY });
    } else if (path === '/control/v1/catalogue/groups') {
      inventoryReads++;
      json(response, 200, (inventoryReads > 1 ? options.traceInventory : undefined) ?? options.inventory ?? inventoryDocument());
    } else if (path === '/v1/models') {
      json(response, 200, options.models ?? { data: [{ id: 'anthropic/claude-sonnet-5', client_dialect_id: 'anthropic.messages' }] });
    } else if (path === '/observability/v1/status') {
      json(response, 200, { enabled: true, captureText: false });
    } else if (path === '/observability/v1/traces') {
      // The gateway files a named trajectory as the key's session, found by
      // searching for the id the caller sent.
      const search = new URL(request.url ?? '/', 'http://fixture').searchParams.get('search');
      json(response, 200, { data: trajectory === undefined || search !== trajectory ? [] : [{ id: 'ses_fixture', clientTrajectoryId: trajectory, sessionSource: 'header', status: 'error', errors: 1 }] });
    } else if (path.startsWith('/control/keys/')) {
      const name = path.slice('/control/keys/'.length);
      assert.match(name, /^SELF_HOST_SMOKE_PROBE_[A-F0-9]+$/);
      if (request.method === 'PUT') {
        assert.deepEqual(await bodyOf(request), { value: 'self-host-smoke-placeholder' });
        storedKeys.add(name);
      } else {
        assert.equal(request.method, 'DELETE');
        assert.ok(storedKeys.delete(name), 'custody cleanup must remove its own stored probe');
      }
      json(response, 200, { ok: true });
    } else if (path === '/v1/chat/completions' || path === '/v1/messages') {
      assert.equal(request.method, 'POST');
      const body = await bodyOf(request);
      if (path === '/v1/chat/completions') chatBodies.push(body);
      const malformed = Object.keys(body).length === 0;
      const suppliedTrajectory = request.headers['x-tokedex-trajectory-id'];
      if (typeof suppliedTrajectory === 'string') trajectory = suppliedTrajectory;
      json(response, malformed ? 400 : 404, { error: path === '/v1/chat/completions' && !malformed
        // The Chat model the smoke sends has no ready key: the documented model_not_found.
        ? { type: 'invalid_request_error', code: 'model_not_found', message: 'model is not available on this gateway' }
        : { type: path === '/v1/messages' && !malformed ? 'not_found_error' : 'invalid_request_error', message: 'not found' } });
    } else {
      throw new Error(`unexpected smoke request ${request.method} ${path}`);
    }
  }
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  return {
    url: `http://127.0.0.1:${address.port}`, requests, storedKeys, chatBodies,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolveClose, reject) => server.close((error) => error === undefined ? resolveClose() : reject(error)));
      assert.deepEqual(failures, []);
    },
  };
}

async function bodyOf(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
}

type SmokeScript = 'quick-start' | 'self-host';

/** Runs one smoke against the stub gateways: exit 0 with its success line, or 1 with its refusal. */
async function runScript(script: SmokeScript, urls: readonly string[], missingCredential = '1') {
  try {
    const output = script === 'quick-start'
      ? await quickStartSmoke({ gatewayUrl: urls[0]!, masterKey: MASTER_KEY, missingCredential: missingCredential === '1' })
      : await selfHostSmoke({ urls, masterKey: MASTER_KEY });
    return { code: 0, output };
  } catch (error) {
    return { code: 1, output: error instanceof Error ? error.message : String(error) };
  }
}

test('Compose smoke traverses compiled discovery, public refusals and embedded trace delivery', async () => {
  const gateway = await fixture();
  try {
    const result = await runScript('quick-start', [gateway.url]);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /Compose stack smoke test passed/);
    assert.ok(gateway.requests.includes('GET /observability/v1/traces'));
    assert.equal(gateway.requests.filter((request) => request === 'POST /v1/messages').length, 3);
    assert.equal(gateway.requests.filter((request) => request === 'POST /v1/chat/completions').length, 3);
    assert.equal(gateway.requests.filter((request) => request === 'POST /control/v1/inference-keys').length, 1);
    assert.ok(!gateway.requests.some((request) => request.includes('/control/providers')));
  } finally { await gateway.close(); }
});

test('Compose smoke rejects retired status models even when they describe expected providers', async () => {
  const gateway = await fixture({ status: { models: GROUPS.map((group) => ({ name: group.publicModelId })) } });
  try {
    const result = await runScript('quick-start', [gateway.url]);
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /control status has no compiled DeploymentGroups/);
  } finally { await gateway.close(); }
});

test('Compose smoke rejects a wrong admitted deployment and falsely ready missing credential', async () => {
  for (const change of ['deployment', 'availability'] as const) {
    const inventory = inventoryDocument();
    const first = inventory.data[0]!;
    if (change === 'deployment') first.deploymentIds = ['wrong-deployment'];
    else first.available = true;
    const gateway = await fixture({ inventory });
    try {
      const result = await runScript('quick-start', [gateway.url]);
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, change === 'deployment' ? /does not bind .* to its reviewed deployment/ : /credential readiness is incorrect/);
    } finally { await gateway.close(); }
  }
});

test('Compose smoke admits a reviewed Group that another host has joined', async () => {
  const joined = () => {
    const inventory = inventoryDocument();
    for (const group of inventory.data) group.deploymentIds = [...group.deploymentIds, `${group.groupId}-hypothetical-host`];
    return inventory;
  };
  const gateway = await fixture({ inventory: joined(), traceInventory: joined() });
  try {
    const result = await runScript('quick-start', [gateway.url]);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /Compose stack smoke test passed/);
  } finally { await gateway.close(); }
});

test('Compose trace smoke refuses a ready OpenAI Group before issuing inference outside the missing-key lane', async () => {
  const inventory = inventoryDocument();
  inventory.data[0]!.available = true;
  const gateway = await fixture({
    inventory,
    models: { data: GROUPS.map(({ publicModelId, clientDialectId }) => ({ id: publicModelId, client_dialect_id: clientDialectId })) },
  });
  try {
    const result = await runScript('quick-start', [gateway.url], '0');
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /zero-egress trace smoke requires .* no ready credential/);
    assert.deepEqual(gateway.chatBodies, [{}], 'only malformed parsing may run before the trace guard rejects readiness');
  } finally { await gateway.close(); }
});

test('Compose trace smoke rechecks the exact admitted deployment identity before inference', async () => {
  const traceInventory = inventoryDocument();
  traceInventory.data[0]!.deploymentIds = ['different-deployment'];
  const gateway = await fixture({ traceInventory });
  try {
    const result = await runScript('quick-start', [gateway.url]);
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /zero-egress trace smoke requires the sealed OpenAI Chat Group identity/);
    assert.equal(gateway.chatBodies.length, 2, 'the trace inference must not run after an identity change');
  } finally { await gateway.close(); }
});

test('self-host smoke proves custody cleanup and compiled configuration agreement across three replicas', async () => {
  const gateways = await Promise.all([fixture(), fixture(), fixture()]);
  try {
    const result = await runScript('self-host', gateways.map((gateway) => gateway.url));
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /Self-host smoke passed across 3 replicas/);
    for (const gateway of gateways) {
      assert.equal(gateway.requests.filter((request) => request.startsWith('PUT /control/keys/')).length, 1);
      assert.equal(gateway.requests.filter((request) => request.startsWith('DELETE /control/keys/')).length, 1);
      assert.equal(gateway.storedKeys.size, 0);
      assert.equal(gateway.requests.filter((request) => request === 'GET /control/status').length, 2);
      assert.ok(gateway.requests.includes('GET /control/v1/catalogue/groups'));
      assert.ok(gateway.requests.includes('GET /v1/models'));
    }
    assert.deepEqual(gateways.map((gateway) => gateway.requests.filter((request) => request === 'POST /control/v1/inference-keys').length), [1, 0, 0],
      'one key, minted on the first replica');
  } finally { await Promise.all(gateways.map((gateway) => gateway.close())); }
});

test('self-host smoke waits for a replica to learn the key minted on another', async () => {
  const gateways = await Promise.all([fixture(), fixture({ keyUnknownFor: 3 })]);
  try {
    const result = await runScript('self-host', gateways.map((gateway) => gateway.url));
    assert.equal(result.code, 0, result.output);
    assert.equal(gateways[1]!.requests.filter((request) => request === 'GET /v1/models').length, 4);
  } finally { await Promise.all(gateways.map((gateway) => gateway.close())); }
});

test('self-host smoke fails at once when the replica that minted the key refuses it, which no replication delay explains', async () => {
  const gateways = await Promise.all([fixture({ keyUnknownFor: 1 }), fixture()]);
  try {
    const result = await runScript('self-host', gateways.map((gateway) => gateway.url));
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /answered the inference key it had just minted with HTTP 401/);
    assert.deepEqual(gateways.map((gateway) => gateway.requests.filter((request) => request === 'GET /v1/models').length), [1, 0]);
  } finally { await Promise.all(gateways.map((gateway) => gateway.close())); }
});

test('every smoke script stops at a mint that returns no token, before calling the data plane', async () => {
  for (const script of ['quick-start', 'self-host'] as const) {
    const gateway = await fixture({ mintReply: { status: 201, body: JSON.stringify({ object: 'inference_key', id: 'ik_smoke' }) } });
    try {
      const result = await runScript(script, [gateway.url]);
      assert.equal(result.code, 1, `${script}: ${result.output}`);
      assert.match(result.output, /inference key/, script);
      assert.deepEqual(gateway.requests.filter((request) => request.includes(' /v1/')), [], `${script} called the data plane`);
    } finally { await gateway.close(); }
  }
});

test('self-host smoke fails at once when a replica refuses the minted key outright', async () => {
  const gateways = await Promise.all([fixture(), fixture({ keyRefusedWith: 403 })]);
  try {
    const result = await runScript('self-host', gateways.map((gateway) => gateway.url));
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /answered the inference key minted on .* with HTTP 403/);
    assert.equal(gateways[1]!.requests.filter((request) => request === 'GET /v1/models').length, 1);
  } finally { await Promise.all(gateways.map((gateway) => gateway.close())); }
});

test('self-host smoke rejects incomplete configured and admitted group identities', async () => {
  const status = statusDocument();
  const inventory = inventoryDocument();
  for (const [options, expected] of [
    [{ status: { ...status, deploymentGroups: [{ ...status.deploymentGroups[0], groupId: undefined }] } }, /incomplete configured DeploymentGroup/],
    [{ status: { ...status, modelGroups: [{ modelGroupId: 'fast' }] } }, /incomplete configured ModelGroup/],
    [{ inventory: { data: [{ ...inventory.data[0], clientDialectId: undefined }] } }, /incomplete compiled Group identity/],
    [{ inventory: { data: [{ ...inventory.data[0], configurationContentDigest: 'invalid-digest' }] } }, /incomplete compiled Group identity/],
    [{ inventory: { data: [{ ...inventory.data[0], deploymentIds: [null] }] } }, /incomplete compiled Group identity/],
  ] as const) {
    const gateway = await fixture(options);
    try {
      const result = await runScript('self-host', [gateway.url]);
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, expected);
    } finally { await gateway.close(); }
  }
});

test('self-host smoke rejects replica authority digest disagreement despite matching names', async () => {
  const inventory = inventoryDocument();
  inventory.data[0]!.configurationContentDigest = `sha256:${'b'.repeat(64)}`;
  const gateways = await Promise.all([fixture(), fixture({ inventory })]);
  try {
    const result = await runScript('self-host', gateways.map((gateway) => gateway.url));
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /replicas disagree on the configuration document/);
  } finally { await Promise.all(gateways.map((gateway) => gateway.close())); }
});
