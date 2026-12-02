// The self-host profile's smoke (compose.self-host.yaml): the gateway on shared
// Postgres and Redis, with no provider credential.
//
// What it is really guarding is that the compiled image BOOTS against shared
// state at all. The runtime demands a reservable response continuation store,
// and for a long time neither the Postgres nor the Redis adapter offered one,
// so `compose.self-host.yaml` could not start — a failure nothing in CI saw,
// because no workflow ran this stack. A replica that answers here has already
// built its state ports.
//
// Every gateway URL given is checked, and the replicas are compared against
// each other: they read one configuration document out of Postgres, so a
// disagreement means they are not actually sharing state.
//
// Each replica also stores and removes a placeholder provider credential. That
// is the first write into the shared KEK volume, which a replica never touches
// at boot, so a volume the gateway cannot write passes every other check here.
// Against a stack that has never stored a credential, this creates its KEK file.
//
// Finally an inference key minted on the first replica has to authenticate on
// every replica: keys live in the shared access store, so one a replica never
// learns of means its user management is not reading Postgres.
import { randomBytes } from 'node:crypto';

export type SelfHostSmokeOptions = Readonly<{
  /** One URL per replica; the first mints the inference key. */
  urls: readonly string[];
  masterKey: string;
}>;

const TIMEOUT_MS = 5_000;
// Several default poll intervals, so a slow replica is not mistaken for one
// that never follows the shared store.
const KEY_PROPAGATION_MS = 20_000;

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Every check across every replica. Resolves to the line the former smoke script printed on success. */
export async function selfHostSmoke({ urls, masterKey }: SelfHostSmokeOptions): Promise<string> {
  if (urls.length === 0) throw new Error('the self-host smoke needs at least one gateway URL');
  const authorization = { Authorization: `Bearer ${masterKey}` };
  const fingerprints: { url: string; compiled: unknown }[] = [];
  for (const url of urls) {
    await checkDashboard(url);
    await checkControlPlaneIsGuarded(url);
    await checkCredentialCustody(url, authorization);
    fingerprints.push({ url, compiled: await checkControlStatus(url, authorization) });
  }
  checkReplicasAgree(fingerprints);
  await checkInferenceKeyReplicates(urls, authorization);
  return `Self-host smoke passed across ${urls.length} replica${urls.length === 1 ? '' : 's'} `
    + 'without calling an external model provider';
}

// A replica that accepts the connection and then says nothing would otherwise
// hang the run until its own timeout, with no indication of which replica.
async function request(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`${url} did not answer within ${TIMEOUT_MS}ms: ${describeFailure(error)}`);
  }
}

// The compiled image serves its dashboard from the standalone root. A 200 with
// the app root present means the bundle is intact, not merely that a port is
// open.
async function checkDashboard(base: string): Promise<void> {
  const response = await request(`${base}/`);
  assert(response.ok, `${base}/ returned HTTP ${response.status}`);
  const html = await response.text();
  assert(html.includes('id="app-root"'), `${base}/ dashboard HTML is missing #app-root`);
}

// The control plane is master-key gated, and the published port is loopback
// only. An unauthenticated 200 here would mean the gate is gone.
async function checkControlPlaneIsGuarded(base: string): Promise<void> {
  const response = await request(`${base}/control/status`);
  assert(response.status === 401, `${base}/control/status without a key returned HTTP ${response.status}, expected 401`);
}

// Sealing a credential creates or opens the file-tier KEK in TOKEDEX_KEK_DIR,
// the volume every replica mounts. The binding name is random: the store keeps
// credentials no route names, so a fixed name could be an operator's, and this
// PUT would overwrite it and the DELETE remove it. Nothing dispatches to it.
async function checkCredentialCustody(base: string, authorization: Readonly<Record<string, string>>): Promise<void> {
  const name = `SELF_HOST_SMOKE_PROBE_${randomBytes(8).toString('hex').toUpperCase()}`;
  const url = `${base}/control/keys/${name}`;
  const stored = await request(url, {
    method: 'PUT',
    headers: { ...authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: 'self-host-smoke-placeholder' }),
  });
  if (!stored.ok) {
    throw new Error(`${base} could not store a provider credential (HTTP ${stored.status}), so its KEK volume is not usable: `
      + (await stored.text()).slice(0, 500));
  }
  const removed = await request(url, { method: 'DELETE', headers: authorization });
  assert(removed.ok, `${base} could not remove the probe credential ${name} (HTTP ${removed.status})`);
}

// Reading the status exercises the Postgres-backed configuration store, so a
// replica that answers has a working database round trip and not just a
// listening socket.
async function checkControlStatus(base: string, authorization: Readonly<Record<string, string>>): Promise<unknown> {
  const response = await request(`${base}/control/status`, { headers: authorization });
  assert(response.ok, `${base}/control/status returned HTTP ${response.status}`);
  const status = await response.json() as Json;
  assert(Array.isArray(status['deploymentGroups']), `${base}/control/status has no compiled DeploymentGroups`);
  assert(Array.isArray(status['modelGroups']), `${base}/control/status has no compiled ModelGroups`);
  const deploymentGroups = status['deploymentGroups'] as Json[];
  const modelGroups = status['modelGroups'] as Json[];
  assert(deploymentGroups.length > 0, `${base}/control/status reported no configured DeploymentGroups`);
  for (const group of deploymentGroups) {
    assert([group?.['groupId'], group?.['clientDialectId'], group?.['publicModelId']].every(nonemptyString) &&
      typeof group['enabled'] === 'boolean' && typeof group['listed'] === 'boolean',
    `${base} reported an incomplete configured DeploymentGroup`);
  }
  for (const group of modelGroups) {
    assert([group?.['modelGroupId'], group?.['publicModelId']].every(nonemptyString), `${base} reported an incomplete configured ModelGroup`);
  }
  const inventoryResponse = await request(`${base}/control/v1/catalogue/groups`, { headers: authorization });
  assert(inventoryResponse.ok, `${base}/control/v1/catalogue/groups returned HTTP ${inventoryResponse.status}`);
  const inventory = await inventoryResponse.json() as Json;
  assert(Array.isArray(inventory['data']) && inventory['data'].length > 0, `${base} reported no admitted compiled Groups`);
  // Include member identities and the admitted content digest, even though no
  // provider credential is ready in this stack.
  return {
    deploymentGroups: deploymentGroups.map((group) => JSON.stringify([
      group['groupId'], group['clientDialectId'], group['publicModelId'], group['enabled'], group['listed'],
    ])).sort(),
    modelGroups: modelGroups.map((group) => JSON.stringify([group['modelGroupId'], group['publicModelId']])).sort(),
    admitted: (inventory['data'] as Json[]).map((group) => {
      assert([group?.['groupId'], group?.['clientDialectId'], group?.['publicModelId']].every(nonemptyString) &&
        typeof group['configurationContentDigest'] === 'string' && /^sha256:[a-f0-9]{64}$/.test(group['configurationContentDigest']) &&
        Array.isArray(group['deploymentIds']) && group['deploymentIds'].length > 0 && group['deploymentIds'].every(nonemptyString),
      `${base} reported an incomplete compiled Group identity`);
      return JSON.stringify([group['groupId'], group['clientDialectId'], group['publicModelId'],
        group['configurationContentDigest'], [...(group['deploymentIds'] as string[])].sort()]);
    }).sort(),
  };
}

// The master key is refused on `/v1`, so the data plane is reached with an
// inference key, minted once and expiring in a day. The replica that minted it
// wrote it, so it serves it at once. Every other replica polls the shared
// access store on its own interval (TOKEDEX_CONFIG_POLL_INTERVAL_MS, 2 s by
// default), so until it has polled it answers the key with 401.
async function checkInferenceKeyReplicates([first, ...others]: readonly string[], authorization: Readonly<Record<string, string>>): Promise<void> {
  const minted = await request(`${first}/control/v1/inference-keys`, {
    method: 'POST',
    headers: { ...authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'self-host-smoke', allowedModels: null, expiresIn: '1d' }),
  });
  const text = await minted.text();
  assert(minted.status === 201, `${first} could not mint an inference key (HTTP ${minted.status}): ${text.slice(0, 500)}`);
  const { token } = JSON.parse(text) as { token?: unknown };
  assert(typeof token === 'string' && token !== '', `${first} minted an inference key but returned no token: ${text.slice(0, 500)}`);
  const inference = { Authorization: `Bearer ${token}` };
  const own = await request(`${first}/v1/models`, { headers: inference });
  await own.arrayBuffer();
  assert(own.status === 200, `${first}/v1/models answered the inference key it had just minted with HTTP ${own.status}`);
  for (const base of others) {
    const deadline = Date.now() + KEY_PROPAGATION_MS;
    let status: number;
    while (true) {
      const response = await request(`${base}/v1/models`, { headers: inference });
      status = response.status;
      await response.arrayBuffer();
      if (status !== 401 || Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert(
      status === 200,
      `${base}/v1/models answered the inference key minted on ${first} with HTTP ${status}`
      + (status === 401 ? ` for ${KEY_PROPAGATION_MS / 1000} s, so it is not following the shared access store` : ''),
    );
  }
}

function nonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function checkReplicasAgree(seen: readonly { url: string; compiled: unknown }[]): void {
  if (seen.length < 2) return;
  const [first, ...rest] = seen;
  for (const replica of rest) {
    assert(
      JSON.stringify(replica.compiled) === JSON.stringify(first!.compiled),
      'replicas disagree on the configuration document, so they are not sharing Postgres state:\n'
      + `  ${first!.url} -> ${JSON.stringify(first!.compiled)}\n`
      + `  ${replica.url} -> ${JSON.stringify(replica.compiled)}`,
    );
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** A failed fetch's message with its cause, which names the socket error. */
function describeFailure(error: unknown): string {
  const { message, cause } = error as Error & { cause?: { code?: string; message?: string } };
  return cause === undefined ? message : `${message} (${cause.code ?? cause.message ?? String(cause)})`;
}
