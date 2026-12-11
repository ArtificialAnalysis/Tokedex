// The self-host profile: `compose.self-host.yaml`, the gateway on shared
// Postgres and Redis. It went unbuilt by CI for a long time and accumulated four
// independent defects, including one that stopped it booting at all. Both modes
// are exercised, because they are published separately: a lone replica on the
// documented port, then several sharing one database and one Redis.
import assert from 'node:assert/strict';

import { afterAll, afterEach, beforeAll, describe, it } from 'vitest';

import { bringUp, ComposeStack, diagnoseOnFailure } from './stack.ts';
import { selfHostSmoke } from './smoke/self-host.ts';

// No provider credential: the smoke asserts the compiled routes are configured
// and never dispatches to a provider. No master key either: the first replica
// generates one, and every later replica reads it from the shared state volume.
const stack = new ComposeStack('tokedex-self-host', ['compose.self-host.yaml'], {
  TOKEDEX_GATEWAY_IMAGE: 'tokedex-self-host-gateway:local', OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '',
});
// Scaling needs a host port RANGE: replicas cannot share one fixed port. The
// single replica runs without it, so it proves the documented default port.
const SCALED = { ...stack.variables, TOKEDEX_GATEWAY_PORTS: '4000-4009' };
const MASTER_KEY_FILE = '/home/node/.tokedex/master-key';

let masterKey: string;

function replicaUrls(): string[] {
  return [1, 2, 3].map((index) => `http://${stack.port('gateway', 4000, index)}`);
}

// An upgrade selects the release the same way on both Compose files.
it('uses the published gateway image by default and accepts a local image tag', () => {
  const image = (variables = stack.variables) => JSON.parse(stack.compose(['config', '--format', 'json'], variables)).services.gateway.image;
  assert.equal(image({ ...stack.variables, TOKEDEX_GATEWAY_IMAGE: '' }), 'tokedex/gateway:latest');
  assert.equal(image(), stack.variables['TOKEDEX_GATEWAY_IMAGE']);
});

it('forwards the update-check switch to the gateway', () => {
  const config = JSON.parse(stack.compose(['config', '--format', 'json'], { ...stack.variables, TOKEDEX_UPDATE_CHECK: 'off' }));
  assert.equal(config.services.gateway.environment.TOKEDEX_UPDATE_CHECK, 'off');
});

describe('Compose self-host stack on shared Postgres and Redis', () => {
  beforeAll(() => bringUp(stack, async () => {
    stack.validate();
    await stack.up();
    masterKey = stack.exec('gateway', ['node', '--input-type=module', '-e',
      'import {readFileSync} from "node:fs"; process.stdout.write(readFileSync(process.env.TOKEDEX_STATE_DIR + "/master-key", "utf8").trim())']);
    assert.notEqual(masterKey, '', 'the gateway generated no master key');
  }));
  afterEach(diagnoseOnFailure(stack));
  afterAll(() => stack.down());

  // The documented quick start points at 127.0.0.1:4000, so a lone replica has
  // to land there and not merely somewhere.
  it('publishes a single replica on the documented port', () => {
    assert.equal(stack.port('gateway', 4000), '127.0.0.1:4000');
  });

  it('migrates the shared schema', () => {
    const migrations = stack.exec('postgres', ['psql', '-U', 'tokedex', '-d', 'tokedex', '-tAc', 'SELECT count(*) FROM kysely_migration']);
    assert.ok(Number(migrations.trim()) > 0, `kysely_migration holds ${migrations.trim()} rows`);
  });

  it('passes the self-host smoke on a single replica', async () => {
    await selfHostSmoke({ urls: [`http://${stack.port('gateway', 4000)}`], masterKey });
  });

  it('scales to three replicas that share state', async () => {
    await stack.up({ scale: 3, variables: SCALED });
    await selfHostSmoke({ urls: replicaUrls(), masterKey });
  });

  it('recreates the replicas, which reuse the saved master key', async () => {
    await stack.up({ scale: 3, forceRecreate: true, variables: SCALED });
    for (const index of [1, 2, 3]) {
      assert.equal(stack.exec('gateway', ['cat', MASTER_KEY_FILE], index), masterKey, `replica ${index} holds a different master key`);
      assert.equal(stack.exec('gateway', ['stat', '-c', '%a', MASTER_KEY_FILE], index).trim(), '600', `replica ${index}'s master key file is not private`);
    }
    await selfHostSmoke({ urls: replicaUrls(), masterKey });
  });

  it('enrols every replica in the shared fleet health state', () => {
    // At least three, not exactly three: scaling recreates the original
    // replica, and its predecessor's entry ages out on the staleness window
    // rather than disappearing with the container. Nought or one here would
    // mean the replicas are not sharing Redis at all, which is what this
    // guards; the smoke above already proved three answer.
    const replicas = Number(stack.exec('redis', ['redis-cli', 'ZCARD', 'tokedex:health:replicas']).trim());
    assert.ok(replicas >= 3, `tokedex:health:replicas holds ${replicas} replicas`);
  });
});
