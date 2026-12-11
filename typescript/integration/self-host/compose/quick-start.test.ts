// The single-replica Compose stack, built from this checkout with an explicit
// local image tag. No master key is supplied: the gateway generates one.
import assert from 'node:assert/strict';

import { afterAll, afterEach, beforeAll, describe, it } from 'vitest';

import { bringUp, ComposeStack, diagnoseOnFailure } from './stack.ts';
import {
  checkControlAndObservability, checkDashboard, checkDataPlane, checkTraceRoundTrip, openSession, type QuickStartSession,
} from './smoke/quick-start.ts';

const stack = new ComposeStack('tokedex-quick-start', ['compose.yaml', 'typescript/integration/self-host/compose/compose.ci.yaml'], {
  TOKEDEX_GATEWAY_IMAGE: 'tokedex-quick-start-gateway:local',
  OPENAI_API_KEY: '',
  // An availability-only control: the smoke never dispatches an Anthropic
  // provider request, but it verifies the compiled Messages model is publicly
  // discoverable when its binding is nonempty.
  ANTHROPIC_API_KEY: 'synthetic-anthropic-readiness-key',
});

let session: QuickStartSession;

it('uses the published gateway image by default and accepts a local image tag', () => {
  const args = ['config', '--images'];
  const variables = { ...stack.variables, COMPOSE_PROFILES: '' };
  assert.equal(stack.compose(args, { ...variables, TOKEDEX_GATEWAY_IMAGE: '' }).trim(), 'tokedex/gateway:latest');
  assert.equal(stack.compose(args, variables).trim(), stack.variables['TOKEDEX_GATEWAY_IMAGE']);
});

it('forwards the update-check switch to the gateway', () => {
  const config = JSON.parse(stack.compose(['config', '--format', 'json'], { ...stack.variables, TOKEDEX_UPDATE_CHECK: 'off' }));
  assert.equal(config.services.gateway.environment.TOKEDEX_UPDATE_CHECK, 'off');
});

describe('Compose quick-start stack', () => {
  beforeAll(() => bringUp(stack, async () => {
    stack.validate({ ...stack.variables, TOKEDEX_MASTER_KEY: 'validation-only' });
    await stack.up();
    const masterKey = stack.exec('gateway', ['node', '--input-type=module', '-e',
      'import {readFileSync} from "node:fs"; process.stdout.write(readFileSync(process.env.TOKEDEX_STATE_DIR + "/master-key", "utf8").trim())']);
    assert.notEqual(masterKey, '', 'the gateway generated no master key');
    // CI's empty OpenAI credential leaves the admitted Chat Group unavailable.
    session = await openSession({ gatewayUrl: `http://${stack.port('gateway', 4000)}`, masterKey, missingCredential: true });
  }));
  afterEach(diagnoseOnFailure(stack));
  afterAll(() => stack.down());

  it('serves the exported dashboard and its assets', async () => {
    await checkDashboard(session);
  });

  it('exposes the compiled Groups and embedded observability to the master key', async () => {
    await checkControlAndObservability(session);
  });

  it('serves the data plane and refuses malformed, unknown and unready requests before egress', async () => {
    await checkDataPlane(session);
  });

  it('files a credential failure as a trace without provider egress', async () => {
    await checkTraceRoundTrip(session);
  });
});
