// The built Docker image's startup and admission: default task metadata and
// request and upstream authentication, each with no network. The observability
// store migration is in built-docker-image.store-migration.gateway-artifact.ts;
// the other built Docker image cases are in the sibling
// built-docker-image.*.gateway-artifact.ts files.
import { messagesAuthPreloadSource } from './messages-auth-gateway-fixture.js';
import assert from "node:assert/strict";
import { DEFAULT_TASK_TYPE_GATEWAY_CELLS, createDefaultTaskTypeGatewayFixture } from './default-task-type-gateway-fixture.js';
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import {
  MASTER_KEY,
  SYNTHETIC_GATEWAY_ENV,
  SYNTHETIC_GATEWAY_SECRETS,
  assertDockerCallEvidenceV2,
  buildDockerSuiteImageV2,
  cleanupDockerCellStateV2,
  createDockerCellControllerV2,
  dockerCellFailureV2,
  dockerEnvFlagsV2,
  exerciseBuiltDockerUpstreamAuth,
  prepareDockerCellStateV2,
  removeDockerSuiteImageV2,
  runDockerCellTurnsV2,
  runtimeBinding,
  tagDockerSuiteImageV2,
} from "./built-docker-image-artifact.js";
import type { PostSdkOfflineGatewayCellV2 } from "./cohort-v2.js";
import {
  postSdkResourceIdV2,
  waitForDockerGatewayV2,
  assertEnvSecretsRedactedV2,
  createBuiltDockerGatewayExecutionV2,
  runDockerCellWithDiagnosticsV2,
  runDockerCommandV2,
} from "./built-docker-gateway-v2.js";
import { createFinalEvidenceV2 } from "./run-controller-v2.js";

beforeAll(buildDockerSuiteImageV2);
afterAll(removeDockerSuiteImageV2);

for (const row of DEFAULT_TASK_TYPE_GATEWAY_CELLS) test(`built Docker gateway admits Sonnet default task metadata for ${row.clientDialectId}`, async () => {
  const cell = row as unknown as PostSdkOfflineGatewayCellV2;
  const fixture = await runtimeBinding(cell, 2, ['behavior.chat.history.v1']);
  const tag = `tokedex-post-sdk-default-task-docker:${postSdkResourceIdV2()}`;
  const network = `tokedex-post-sdk-default-task-internal-${postSdkResourceIdV2()}`;
  const qa = await mkdtemp(join(tmpdir(), 'tokedex-post-sdk-default-task-docker-'));
  let gateway: ReturnType<typeof createBuiltDockerGatewayExecutionV2> | undefined;
  return await runDockerCellWithDiagnosticsV2({
    failure: error => dockerCellFailureV2(error, gateway),
    run: async () => {
      const state = await prepareDockerCellStateV2({ tag, network, qa });
      const custom = createDefaultTaskTypeGatewayFixture(row);
      gateway = createBuiltDockerGatewayExecutionV2({ cell, tag, network, qa, state, masterKey: MASTER_KEY, failureDiagnostics: { secrets: SYNTHETIC_GATEWAY_SECRETS } }, custom.session);
      const controller = createDockerCellControllerV2(fixture, {
        compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding,
        nativeStream: false, relay: { bindHost: '0.0.0.0', advertisedHost: 'post-sdk-relay' }, gateway, rawFetch: custom.rawFetch,
      });
      await runDockerCellTurnsV2(controller, fixture, [1, 2]);
      custom.assertComplete();
      const evidence = createFinalEvidenceV2(controller);
      assertDockerCallEvidenceV2(evidence, 2);
    },
    cleanup: async () => {
      await cleanupDockerCellStateV2({ gateway, tag, network, qa });
    },
  });
});

test('built Docker gateway authenticates native Messages carriers with no network', async (t) => {
  const tag = `tokedex-messages-auth:${process.pid}-${Date.now()}`;
  const container = `tokedex-messages-auth-${process.pid}-${Date.now()}`;
  const qa = await mkdtemp(join(tmpdir(), 'tokedex-messages-auth-docker-'));
  return await runDockerCellWithDiagnosticsV2({
    failure: error => dockerCellFailureV2(error, undefined, { gateway: container }),
    run: async () => {
      // Linux bind mounts preserve mkdtemp's 0700; the image runs as non-root.
      await chmod(qa, 0o755);
      await writeFile(join(qa, 'preload.mjs'), messagesAuthPreloadSource());
      // Consume the built fixture so source runners cannot serialize transpiler helpers.
      await writeFile(join(qa, 'fixture.mjs'), await readFile(new URL('../../dist/post-sdk/messages-auth-gateway-fixture.js', import.meta.url)));
      await writeFile(join(qa, 'exercise.mjs'), `import { exerciseMessagesAuthGateway } from './fixture.mjs'; await exerciseMessagesAuthGateway('http://127.0.0.1:4000', ${JSON.stringify(MASTER_KEY)}); console.log('Messages auth matrix passed');`);
      await tagDockerSuiteImageV2(tag);
      await t.annotate(`Docker image: ${(await runDockerCommandV2(['image', 'inspect', '--format', '{{.Id}}', tag])).trim()}`);
      const gatewayArgs = ['run', '--detach', '--no-healthcheck', '--name', container, '--network', 'none', '--mount', `type=bind,src=${qa},dst=/qa,readonly`,
        ...dockerEnvFlagsV2({ TOKEDEX_MASTER_KEY: SYNTHETIC_GATEWAY_ENV.TOKEDEX_MASTER_KEY, ANTHROPIC_API_KEY: SYNTHETIC_GATEWAY_ENV.ANTHROPIC_API_KEY }),
        '--env', 'TOKEDEX_OBSERVABILITY=off', '--env', 'NODE_OPTIONS=--import=/qa/preload.mjs', tag];
      assertEnvSecretsRedactedV2(gatewayArgs, SYNTHETIC_GATEWAY_SECRETS);
      await runDockerCommandV2(gatewayArgs);
      await waitForDockerGatewayV2({ container, signal: new AbortController().signal });
      const output = await runDockerCommandV2(['exec', '--env', 'NODE_OPTIONS=', container, 'node', '/qa/exercise.mjs']);
      assert.match(output, /Messages auth matrix passed/u);
    },
    cleanup: async () => {
      await runDockerCommandV2(['rm', '--force', container]).catch(() => undefined);
      await runDockerCommandV2(['image', 'rm', '--force', tag]).catch(() => undefined);
      await rm(qa, { recursive: true, force: true });
    },
  });
});

test('built Docker gateway classifies upstream authentication and permission failures with no network', async (t) => {
  await exerciseBuiltDockerUpstreamAuth(t, 'exerciseUpstreamAuthGateway');
});

test('built Docker gateway classifies canonical Responses upstream authentication and permission failures with no network', async (t) => {
  await exerciseBuiltDockerUpstreamAuth(t, 'exerciseCanonicalResponsesAuthGateway');
});
